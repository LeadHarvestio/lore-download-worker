import { clampSourceEditToDuration } from "./clamp-edit.js";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs";
import path from "path";
import { renderHeadlinePng, FONT_DIR } from "./headline.js";
import { headlineOverlayX } from "./headline-position.js";
import { buildAss } from "./captions.js";
import { glowFilter } from "./glow.js";
import { resolveStyle } from "./styles.js";
import { validateSourceEdit, encodeSourceEdit, sourceEditDuration } from "./source-edit.js";
import { muteVolumeFilter } from "./censorship.js";
import { headlinePosition, previewWords } from "./placement.js";
import { layoutFilter, sourceSettings } from "./framing.js";
import { segmentFramingFilter } from "./segment-framing.js";
import { prepareStackedCreative } from "./stacked-creative.js";
import { createRenderCache, fileFingerprint, contentFingerprint } from "./cache.js";
import { prepareCreativeInputs } from "./creative.js";
import { prepareSoundEffects } from "./sound-effects.js";
import { directorLayoutFilter, validateDirectorLayout } from "./director-layout.js";
import { prepareNameTags } from "./name-tags.js";
import { validateAffineUsage } from "./affine-transform.js";

const run = promisify(execFile);
const cache = createRenderCache();
// Final exports and interactive/static previews remain 1080p.
// Geometry, headline rasterization and ASS captions use the selected dimensions.
export const OUT_W = 1080, OUT_H = 1920, FPS = 30;
export const PREVIEW_W = 1080, PREVIEW_H = 1920;

export async function probe(file) {
  const { stdout } = await run(process.env.FFPROBE_BIN || "ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file]);
  const j = JSON.parse(stdout);
  const v = j.streams.find((s) => s.codec_type === "video");
  const a = j.streams.find((s) => s.codec_type === "audio");
  return { width: v?.width, height: v?.height, duration: parseFloat(j.format.duration) || 0, hasAudio: !!a };
}

// Convert any audio (5.1, 5.1(side), quad, mono, unknown layout...) to plain stereo 44.1 kHz WAV
// so the filter graph never has to negotiate an unusual channel layout.
async function normalizeAudio(src, dest, voice = false, signal, startSeconds = 0) {
  await run(process.env.FFMPEG_BIN || "ffmpeg",
    ["-y", "-hide_banner", "-loglevel", "error", "-threads", "2",
      ...(startSeconds > 0 ? ["-ss", String(startSeconds)] : []), "-i", src, "-vn", "-map", "0:a:0",
      ...(voice ? ["-af", "aformat=sample_rates=44100:channel_layouts=stereo,loudnorm=I=-16:TP=-1.5:LRA=11,aformat=sample_rates=44100:channel_layouts=stereo"] : []),
      "-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le", dest],
    { timeout: 5 * 60 * 1000, signal, maxBuffer: 10 * 1024 * 1024 });
  return dest;
}

function esc(p) { return p.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'"); }

/**
 * @param {object} p
 * @param p.inputPath      downloaded source clip
 * @param p.outputPath     where to write the finished mp4
 * @param p.workDir        scratch dir
 * @param p.headline       { text, highlight: string[] }
 * @param p.words          Whisper words [{word,start,end}]
 * @param p.style          resolved style (see styles.js)
 * @param p.musicPath      optional local music file
 * @param p.musicDb        music gain in dB (default -15)
 * @param p.previewAt      if set, render a single PNG frame at this time instead of a video
 */
export async function processClip(p) {
  const begin = performance.now();
  // All preparation/encoding share one budget; sequential stages cannot each
  // spend ten minutes while the app believes the whole render has timed out.
  const deadline = AbortSignal.timeout(10 * 60 * 1000);
  const leases = [];
  const hits = { background: false, voice: false, music: false };
  try {
  let info = await probe(p.inputPath);
  if (p.sourceEdit !== undefined) {
    const sourceEdit = validateSourceEdit(clampSourceEditToDuration(p.sourceEdit, info.duration), info.duration);
    const timingOnly = { ...(sourceEdit.version ? { version: sourceEdit.version } : {}), segments: sourceEdit.segments.map(({ srcStart, srcEnd, speed, instanceId, outputStart }) => ({ srcStart, srcEnd, speed, ...(sourceEdit.version === 2 ? { instanceId, outputStart } : {}) })) };
    const edited = await cache.acquire("source-instances-clock-v3", { original: await fileFingerprint(p.inputPath), sourceEdit: timingOnly }, "mp4",
      dest => encodeSourceEdit(p.inputPath, dest, sourceEdit, info.hasAudio, deadline));
    leases.push(edited);
    p = { ...p, inputPath: edited.file };
    info = { ...await probe(p.inputPath), duration: sourceEditDuration(sourceEdit) };
  }
  const style = p.style;
  validateAffineUsage(style, p.sourceEdit);
  validateDirectorLayout(style);
  const source = sourceSettings(style.source);
  const preview = typeof p.previewAt === "number";
  const width = preview ? PREVIEW_W : OUT_W;
  const height = preview ? PREVIEW_H : OUT_H;
  fs.mkdirSync(p.workDir, { recursive: true });
  const hl = renderHeadlinePng({ text: p.headline.text, highlight: p.headline.highlight, width, height, style: style.headline });
  const hlPath = path.join(p.workDir, "headline.png");
  fs.writeFileSync(hlPath, hl.buffer);

  const assWords = preview ? previewWords(p.words || [], p.previewAt) : p.words || [];
  const assText = buildAss({ words: assWords, width, height, style: style.caption });
  const assPath = path.join(p.workDir, "captions.ass");
  fs.writeFileSync(assPath, assText);

  const dur = preview ? 1 : info.duration;
  const yTop = headlinePosition({ sourceWidth: info.width, sourceHeight: info.height,
    width, height, headline: hl, style });
  const secs = style.headline.seconds;
  const headlineStart = style.headline.startSeconds ?? 0;
  const enable = secs || headlineStart ? `:enable='between(t,${headlineStart - (preview ? p.previewAt : 0)},${(secs || info.duration) - (preview ? p.previewAt : 0)})'` : "";

  // Clean stereo copies of the source audio and the music (see normalizeAudio)
  let voiceWav = null, musicWav = null;
  if (!preview) {
    if (info.hasAudio) {
      try {
        const voice = await cache.acquire("voice-loudnorm-v1", fileFingerprint(p.inputPath), "wav", dest => normalizeAudio(p.inputPath, dest, true, deadline));
        leases.push(voice); voiceWav = voice.file; hits.voice = voice.hit;
      }
      catch (e) { throw new Error("Source audio could not be decoded: " + String(e.stderr || e.message).slice(0, 200)); }
    }
    if (p.musicPath) {
      try {
        const offset = style.musicStartSeconds ?? 0;
        const song = await probe(p.musicPath);
        if (offset >= song.duration) throw new Error("Music start time is beyond the end of the selected song.");
        const fingerprint = await contentFingerprint(p.musicPath);
        // Loop only the selected tail; never bring the skipped intro back.
        const music = await cache.acquire(offset ? "music-stereo-offset-v1" : "music-stereo-v1",
          offset ? { input: fingerprint, startSeconds: offset } : fingerprint, "wav",
          dest => normalizeAudio(p.musicPath, dest, false, deadline, offset));
        leases.push(music); musicWav = music.file; hits.music = music.hit;
      }
      catch (e) { throw new Error("Music file could not be decoded: " + String(e.stderr || e.message).slice(0, 200)); }
    }
  }
  let backgroundPath = p.inputPath;
  if (!preview) {
    const { muteAudio, ...geometry } = source;
    const background = await cache.acquire("background-1080p-sequential-v2", { input: fileFingerprint(p.inputPath), width, height, fps: FPS, layout: style.layout, sourcePanes: style.sourcePanes, desktop: style.desktop || undefined, source: geometry, videoFilter: style.videoFilter, segmentPlacement: p.sourceEdit,
      zooms: style.effects?.filter(e => e.type === "zoom") }, "mp4", async dest => {
      const framingScript = path.join(p.workDir, "source-framing.txt");
      fs.writeFileSync(framingScript, directorLayoutFilter(style, width, height, info.width, info.height, source, p.sourceEdit));
      await run(process.env.FFMPEG_BIN || "ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "2", "-filter_complex_threads", "1", "-i", p.inputPath,
        "-filter_complex_script", framingScript,
        "-map", "[base]", "-an", "-t", dur.toFixed(2), "-c:v", "libx264", "-threads", "2", "-preset", "veryfast",
        "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart", dest,
      ], { timeout: 10 * 60 * 1000, signal: deadline, maxBuffer: 20 * 1024 * 1024 });
    });
    leases.push(background); backgroundPath = background.file; hits.background = background.hit;
  }
  const prepared = performance.now();

  // Bound filter threading: concurrent PNG previews otherwise exhaust worker resources.
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-threads", "2", "-filter_complex_threads", "1"];
  if (preview) args.push("-ss", String(p.previewAt));
  args.push("-i", backgroundPath, "-loop", "1", "-t", String(dur), "-i", hlPath);
  let nextIdx = 2, musicIdx = null, voiceIdx = null;
  if (musicWav) { args.push("-stream_loop", "-1", "-i", musicWav); musicIdx = nextIdx++; }
  if (voiceWav) { args.push("-i", voiceWav); voiceIdx = nextIdx++; }

  const creative = await prepareStackedCreative({ style, args, nextIndex: nextIdx, width, height, duration: info.duration,
    sourceWidth: info.width, sourceHeight: info.height, source, sourceEdit: p.sourceEdit, workDir: p.workDir,
    previewAt: preview ? p.previewAt : undefined, originalPath: p.inputPath, originalIndex: preview ? 0 : undefined });
  const sounds = await prepareSoundEffects({ effects: style.soundEffects, args, nextIndex: creative.nextIndex,
    duration: info.duration, preview, words: p.speechWords ?? p.words });
  const tags = prepareNameTags({ style, args, nextIndex: sounds.nextIndex, width, height, sw: info.width, sh: info.height,
    edit: p.sourceEdit, duration: info.duration, workDir: p.workDir, at: preview ? p.previewAt : undefined, label: creative.label });
  const f = [
    preview ? directorLayoutFilter(style, width, height, info.width, info.height, source, p.sourceEdit, p.previewAt) : "[0:v]setsar=1[base]",
    ...creative.filters,
    ...tags.filters,
    // Glow on the footage and its effects, before the headline and captions (text stays crisp).
    ...(glowFilter(tags.label, "glowed", style.glow, width, height) ? [glowFilter(tags.label, "glowed", style.glow, width, height)] : []),
    `[1:v]format=rgba[hl]`,
    `[${glowFilter(tags.label, "glowed", style.glow, width, height) ? "glowed" : tags.label}][hl]overlay=x=${headlineOverlayX(style.headline, width, hl.width)}:y=${yTop}${enable}[withhl]`,
    `[withhl]ass='${esc(assPath)}':fontsdir='${esc(FONT_DIR)}',format=yuv420p[outv]`,
  ];

  const STEREO = "aformat=sample_rates=44100:channel_layouts=stereo";
  // Muting is applied only to the normalized voice, before mixing music.
  const mute = muteVolumeFilter(p.muteRanges || []);
  const voiceFilters = `${STEREO}${mute ? "," + mute : ""}${source.muteAudio ? ",volume=0" : ""}`;
  let mapAudio = [];
  if (!preview) {
    const gain = typeof p.musicDb === "number" ? p.musicDb : -15;
    const window = style.musicWindow;
    const musicDuration = window ? Math.max(.1, Math.min(dur, window.endSeconds) - window.startSeconds) : dur;
    // Launch's song bed: in over 0.5 s, out over 1.5 s (shorter windows fade over a third of their length).
    const fadeOut = Math.min(1.5, musicDuration / 3), fadeOutAt = Math.max(0, musicDuration - fadeOut).toFixed(2);
    const music = `[${musicIdx}:a]atrim=0:${musicDuration.toFixed(2)},asetpts=PTS-STARTPTS,afade=t=in:d=0.5,afade=t=out:st=${fadeOutAt}:d=${fadeOut.toFixed(2)}${window ? `,adelay=${Math.round(window.startSeconds * 1000)}:all=1,apad=whole_dur=${dur.toFixed(2)}` : ""}`;
    if (musicWav && voiceWav) {
      f.push(`[${voiceIdx}:a]${voiceFilters}[voice]`);
      f.push(`${music},volume=${gain}dB,${STEREO}[mus]`);
      f.push(`[voice][mus]amix=inputs=2:duration=first:dropout_transition=0,volume=2,alimiter=limit=0.95,${STEREO}[outa]`);
      mapAudio = ["-map", "[outa]"];
    } else if (musicWav) {
      f.push(`${music},volume=${gain + 9}dB,${STEREO}[outa]`);
      mapAudio = ["-map", "[outa]"];
    } else if (voiceWav) {
      f.push(`[${voiceIdx}:a]${voiceFilters}[outa]`);
      mapAudio = ["-map", "[outa]"];
    }
  }

  if (!preview && (creative.audioLabels.length || sounds.labels.length)) {
    f.push(...creative.audioFilters, ...sounds.filters);
    const inputs = [...(mapAudio.length ? ["outa"] : []), ...creative.audioLabels, ...sounds.labels];
    f.push(`${inputs.map(label => `[${label}]`).join("")}amix=inputs=${inputs.length}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95:level=0,${STEREO}[withcontextaudio]`);
    mapAudio = ["-map", "[withcontextaudio]"];
  }
  const compositionScript = path.join(p.workDir, "composition-filters.txt");
  fs.writeFileSync(compositionScript, f.join(";"));
  args.push("-filter_complex_script", compositionScript, "-map", "[outv]", ...mapAudio);
  if (preview) {
    args.push("-frames:v", "1", "-threads", "1", p.outputPath);
  } else {
    args.push("-t", dur.toFixed(2), "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ac", "2", "-ar", "44100", "-b:a", "192k", "-movflags", "+faststart", p.outputPath);
  }

  await run(process.env.FFMPEG_BIN || "ffmpeg", args, { timeout: 10 * 60 * 1000, signal: deadline, maxBuffer: 20 * 1024 * 1024 });
  const renderStats = { preparationMs: Math.round(prepared - begin), encodeMs: Math.round(performance.now() - prepared), totalMs: Math.round(performance.now() - begin), cacheHits: hits };
  if (!preview) console.log("[RenderTiming] " + JSON.stringify(renderStats));
  return { duration: dur, width, height, headlineLines: hl.lines, headlineFontSize: hl.fontSize, renderStats };
  } finally {
    for (const lease of leases.reverse()) lease.release();
  }
}

export { resolveStyle };
