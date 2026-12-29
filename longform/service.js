// Long videos (stream VODs, vlogs, interviews): their own queue, one at a time, so live clips never wait behind a
// 2-hour interview. Each video lives in its own folder with a state file, and each step writes its own output, so a
// failed or interrupted job picks up from the step that failed. The scan is free: our own Whisper, ffmpeg and numpy.
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { spawn } from "child_process";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { fileURLToPath } from "url";
import { longformFetchUrl } from "./links.js";
import { youtubeArgs, youtubeCookieJar, youtubeError } from "./youtube.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LONGFORM_MAX_BYTES = Number(process.env.LONGFORM_MAX_BYTES || 12 * 1024 ** 3);
export const LONGFORM_MAX_SECONDS = Number(process.env.LONGFORM_MAX_SECONDS || 6 * 3600);
// A YouTube download at 720p is about 1.5 GB an hour, and joining its picture and sound briefly needs room for both.
export const LONGFORM_MIN_FREE_BYTES = Number(process.env.LONGFORM_MIN_FREE_BYTES || 2.5 * 1024 ** 3);
const GB = bytes => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
/** Free and total bytes on the disk that holds dir (null where the platform can't say). */
export function diskSpace(dir) {
  try { const s = fs.statfsSync(dir); return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize }; } catch { return null; }
}
const DISK_FULL = /No space left|Errno 28|ENOSPC|Disk quota/i;
export const STEPS = ["fetch", "probe", "audio", "text", "signals", "scenes"];
const STEP_LABEL = { fetch: "Getting the video", probe: "Checking the video", audio: "Taking out the sound", text: "Writing rough text",
  signals: "Finding loud moments and silences", scenes: "Finding scene changes" };

/** Runs a command at low priority; resolves with stdout and stderr, rejects with the end of stderr. */
export function run(cmd, args, { timeoutMs = 6 * 3600_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("nice", ["-n", "15", cmd, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", d => { out += d; if (out.length > 64 * 1024 * 1024) child.kill("SIGKILL"); });
    child.stderr.on("data", d => { err = (err + d).slice(-256 * 1024); });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", e => { clearTimeout(timer); reject(e); });
    child.on("close", code => { clearTimeout(timer); code === 0 ? resolve({ out, err }) : reject(new Error(err.trim().split("\n").slice(-3).join(" ") || `${cmd} exited ${code}`)); });
  });
}

/** Scene changes from ffmpeg's own scene score, on a small 4 fps copy (cheap, no extra dependency). */
export function parseScenes(stderr) {
  const out = [];
  for (const m of stderr.matchAll(/pts_time:([\d.]+)/g)) {
    const t = Math.round(Number(m[1]) * 10) / 10;
    if (Number.isFinite(t) && (!out.length || t - out.at(-1) >= 1)) out.push(t);
  }
  return out;
}

/** yt-dlp for one YouTube video, at low priority, up to 3 hours. */
export async function runYtdlp(url, base) {
  const { args, cleanup } = youtubeArgs(url, base, { maxBytes: LONGFORM_MAX_BYTES, cookieFile: youtubeCookieJar() });
  try { await run(process.env.YTDLP_BIN || "yt-dlp", args, { timeoutMs: 3 * 3600_000 }); } finally { cleanup(); }
}

export function createLongformService({ dir, python = process.env.PYTHON_BIN || "python3", fetchImpl = fetch, steps = {}, ytdlp = runYtdlp,
  disk = diskSpace, minFreeBytes = LONGFORM_MIN_FREE_BYTES }) {
  const root = path.join(dir, "longform");
  fs.mkdirSync(root, { recursive: true });
  const queue = [];
  let running = null;
  const folder = id => path.join(root, id.replace(/[^a-f0-9-]/gi, ""));
  const file = (id, name) => path.join(folder(id), name);
  const read = id => { try { return JSON.parse(fs.readFileSync(file(id, "state.json"), "utf8")); } catch { return null; } };
  const write = state => { const p = file(state.id, "state.json"); fs.writeFileSync(p + ".tmp", JSON.stringify(state)); fs.renameSync(p + ".tmp", p); return state; };
  const update = (id, patch) => write({ ...read(id), ...patch, updatedAt: new Date().toISOString() });
  const has = (id, name) => fs.existsSync(file(id, name));
  const dropPartials = id => { try { for (const f of fs.readdirSync(folder(id))) if (/^download\.|\.part(\.|$)/.test(f)) fs.rmSync(file(id, f), { force: true }); } catch {} };
  const roomMessage = space => `The render server's disk is full: ${space ? `${GB(space.freeBytes)} free of ${GB(space.totalBytes)}` : "no room left"}. ` +
    "Press Done picking on long videos you've finished (that deletes their long files), then Carry on.";

  const work = {
    async fetch(state) {
      if (has(state.id, "video.mp4")) return;
      const target = longformFetchUrl(state.source?.url);
      if (target.error) throw new Error(target.error);
      if (target.kind === "youtube") {
        const base = file(state.id, "download");
        dropPartials(state.id);
        const before = disk(folder(state.id));
        if (before && before.freeBytes < minFreeBytes) throw new Error(roomMessage(before));
        try { await ytdlp(target.url, base); }
        catch (error) {
          // A failed download leaves its pieces behind: take them off the disk so they don't block the next one.
          dropPartials(state.id);
          const message = String(error?.message || error), after = disk(folder(state.id));
          if (DISK_FULL.test(message) || /Conversion failed/i.test(message) && after && after.freeBytes < minFreeBytes) throw new Error(roomMessage(after));
          throw new Error(youtubeError(message));
        }
        const got = fs.readdirSync(folder(state.id)).find(f => /^download\.(mp4|mkv|webm)$/.test(f));
        if (!got) throw new Error("YouTube download finished without a video file.");
        fs.renameSync(file(state.id, got), file(state.id, "video.mp4"));
        return;
      }
      const response = await fetchImpl(target.url, { redirect: "follow" });
      if (!response.ok || !response.body) throw new Error(`The link answered ${response.status}. Check that it's shared with anyone who has the link.`);
      if (/text\/html/i.test(response.headers.get("content-type") || ""))
        throw new Error("The link opened a web page, not a video. Share the file with anyone who has the link, or upload the MP4.");
      const size = Number(response.headers.get("content-length") || 0);
      if (size > LONGFORM_MAX_BYTES) throw new Error("That file is too big for the render server.");
      const part = file(state.id, "video.mp4.part");
      let bytes = 0;
      await pipeline(Readable.fromWeb(response.body), async function* (chunks) {
        for await (const chunk of chunks) { bytes += chunk.length; if (bytes > LONGFORM_MAX_BYTES) throw new Error("That file is too big for the render server."); yield chunk; }
      }, fs.createWriteStream(part));
      fs.renameSync(part, file(state.id, "video.mp4"));
    },
    async probe(state) {
      if (has(state.id, "probe.json")) return;
      const { out } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height", "-of", "json", file(state.id, "video.mp4")], { timeoutMs: 120_000 });
      const info = JSON.parse(out), duration = Number(info.format?.duration);
      const video = info.streams?.find(s => s.codec_type === "video"), audio = info.streams?.some(s => s.codec_type === "audio");
      if (!video) throw new Error("That file has no video in it.");
      if (!audio) throw new Error("That video has no sound, so there's nothing to follow.");
      if (!(duration > 0)) throw new Error("Couldn't read the video's length.");
      if (duration > LONGFORM_MAX_SECONDS) throw new Error(`That video is over ${LONGFORM_MAX_SECONDS / 3600} hours.`);
      fs.writeFileSync(file(state.id, "probe.json"), JSON.stringify({ duration, width: video.width, height: video.height, videoCodec: video.codec_name || null }));
    },
    async audio(state) {
      if (has(state.id, "audio.wav")) return;
      const part = file(state.id, "audio.part.wav");
      await run("ffmpeg", ["-y", "-v", "error", "-threads", "2", "-i", file(state.id, "video.mp4"), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", part]);
      fs.renameSync(part, file(state.id, "audio.wav"));
    },
    async text(state) {
      if (has(state.id, "text.json")) return;
      await run(python, [path.join(HERE, "rough-text.py"), file(state.id, "audio.wav"), file(state.id, "text.json")]);
    },
    async signals(state) {
      if (has(state.id, "signals.json")) return;
      await run(python, [path.join(HERE, "signals.py"), file(state.id, "audio.wav"), file(state.id, "signals.json")], { timeoutMs: 1800_000 });
    },
    async scenes(state) {
      if (has(state.id, "scenes.json")) return;
      const { err } = await run("ffmpeg", ["-v", "info", "-threads", "2", "-skip_frame", "nokey", "-i", file(state.id, "video.mp4"), "-an",
        "-vf", "scale=160:-2,select='gt(scene,0.4)',showinfo", "-vsync", "vfr", "-f", "null", "-"]);
      fs.writeFileSync(file(state.id, "scenes.json"), JSON.stringify({ scenes: parseScenes(err), keyframesOnly: true }));
    },
    ...steps,
  };

  async function next() {
    if (running || !queue.length) return;
    const id = queue.shift();
    let state = read(id);
    if (!state || state.status === "done") return next();
    running = id;
    try {
      for (const step of STEPS) {
        state = update(id, { status: "running", step, stepLabel: STEP_LABEL[step], error: null });
        await work[step](state);
      }
      // The scan has read the sound; the 16 kHz copy (about 115 MB an hour) isn't needed after it.
      fs.rmSync(file(id, "audio.wav"), { force: true });
      update(id, { status: "done", step: null, stepLabel: "Done", finishedAt: new Date().toISOString() });
    } catch (error) {
      // The step that failed is kept, and the outputs before it stay: Resume starts again from that step.
      update(id, { status: "failed", error: String(error?.message || error).slice(0, 400) });
    } finally {
      running = null;
      setImmediate(next);
    }
  }
  const enqueue = id => { if (!queue.includes(id) && running !== id) queue.push(id); setImmediate(next); };

  function create(source) {
    const id = crypto.randomUUID();
    fs.mkdirSync(folder(id), { recursive: true });
    write({ id, status: "queued", step: null, stepLabel: "Waiting its turn", error: null, source, createdAt: new Date().toISOString() });
    return id;
  }
  function publicState(id, withScan = false) {
    const state = read(id);
    if (!state) return null;
    const json = name => { try { return JSON.parse(fs.readFileSync(file(id, name), "utf8")); } catch { return undefined; } };
    const out = { ...state, source: state.source?.kind === "upload" ? { kind: "upload", name: state.source.name } : state.source,
      position: queue.indexOf(id) + 1 || (running === id ? 0 : null), probe: json("probe.json"), stepsDone: STEPS.filter(s => stepDone(id, s)) };
    if (withScan && state.status === "done") Object.assign(out, { text: json("text.json"), signals: json("signals.json"), scenes: json("scenes.json") });
    return out;
  }
  const outputs = { fetch: "video.mp4", probe: "probe.json", audio: "audio.wav", text: "text.json", signals: "signals.json", scenes: "scenes.json" };
  const stepDone = (id, step) => has(id, outputs[step]) || step === "audio" && has(id, "signals.json") && has(id, "text.json");

  // After a restart, unfinished videos go back in the queue and carry on from their last finished step.
  for (const name of fs.readdirSync(root)) {
    const state = read(name);
    if (state && (state.status === "queued" || state.status === "running")) enqueue(state.id);
  }

  return {
    root,
    fromLink(url) {
      const target = longformFetchUrl(url);
      if (target.error) { const e = new Error(target.error); e.status = 400; throw e; }
      const id = create({ kind: target.kind, url: String(url).trim() });
      enqueue(id); return id;
    },
    /** A raw MP4 upload, streamed straight to disk. */
    async fromUpload(stream, name) {
      const id = create({ kind: "upload", name: String(name || "video.mp4").slice(0, 200) });
      const part = file(id, "video.mp4.part");
      let bytes = 0;
      try {
        await pipeline(stream, async function* (chunks) {
          for await (const chunk of chunks) { bytes += chunk.length; if (bytes > LONGFORM_MAX_BYTES) throw Object.assign(new Error("That file is too big for the render server."), { status: 413 }); yield chunk; }
        }, fs.createWriteStream(part));
      } catch (error) { fs.rmSync(folder(id), { recursive: true, force: true }); throw error; }
      if (bytes === 0) { fs.rmSync(folder(id), { recursive: true, force: true }); throw Object.assign(new Error("The upload was empty."), { status: 400 }); }
      fs.renameSync(part, file(id, "video.mp4"));
      enqueue(id); return id;
    },
    state: publicState,
    resume(id) { const s = read(id); if (!s) return false; if (s.status !== "done") { update(id, { status: "queued", stepLabel: "Waiting its turn", error: null }); enqueue(id); } return true; },
    videoPath: id => has(id, "video.mp4") ? file(id, "video.mp4") : null,
    /** A kept pick: start to end cut from the long video into its own H.264 MP4 (frame-accurate, at most 3 minutes). */
    async cut(id, start, end, outPath) {
      const video = has(id, "video.mp4") ? file(id, "video.mp4") : null;
      if (!video) throw Object.assign(new Error("The render server no longer has this long video. Get it again on the Long form page."), { status: 404 });
      const duration = (() => { try { return JSON.parse(fs.readFileSync(file(id, "probe.json"), "utf8")).duration; } catch { return Infinity; } })();
      const a = Math.max(0, Number(start)), b = Math.min(Number(end), duration);
      if (!Number.isFinite(a) || !Number.isFinite(b) || b - a < 1 || b - a > 180) throw Object.assign(new Error("That stretch isn't inside the video, or is longer than 3 minutes."), { status: 400 });
      const part = outPath + ".part.mp4";
      await run("ffmpeg", ["-y", "-v", "error", "-threads", "2", "-ss", a.toFixed(2), "-i", video, "-t", (b - a).toFixed(2), "-map", "0:v:0", "-map", "0:a:0?",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", part], { timeoutMs: 15 * 60_000 });
      fs.renameSync(part, outPath);
      return outPath;
    },
    /** Small JPEG stills at the given seconds (at most 48, 2 at a time), for Claude to look at. */
    async frames(id, times, width = 512) {
      const video = has(id, "video.mp4") ? file(id, "video.mp4") : null;
      if (!video) return null;
      const duration = (() => { try { return JSON.parse(fs.readFileSync(file(id, "probe.json"), "utf8")).duration; } catch { return Infinity; } })();
      const ts = [...new Set(times.map(Number).filter(t => Number.isFinite(t) && t >= 0 && t < duration).map(t => Math.round(t * 10) / 10))].slice(0, 48);
      const w = Math.max(160, Math.min(768, Math.round(width) || 512));
      const one = async t => {
        const out = file(id, `frame-${crypto.randomUUID()}.jpg`);
        try {
          await run("ffmpeg", ["-v", "error", "-ss", String(t), "-i", video, "-frames:v", "1", "-vf", `scale=${w}:-2`, "-q:v", "6", "-y", out], { timeoutMs: 60_000 });
          return { t, jpeg: fs.readFileSync(out).toString("base64") };
        } catch { return { t, jpeg: null }; } finally { fs.rmSync(out, { force: true }); }
      };
      const results = [];
      for (let i = 0; i < ts.length; i += 2) results.push(...await Promise.all(ts.slice(i, i + 2).map(one)));
      return results.filter(r => r.jpeg);
    },
    remove(id) { const i = queue.indexOf(id); if (i >= 0) queue.splice(i, 1); if (running === id) return false; fs.rmSync(folder(id), { recursive: true, force: true }); return true; },
    stats: () => ({ running, waiting: queue.length }),
    /** Free space and each long video's size on disk, for the Long form page. */
    disk() {
      const videos = [];
      for (const name of fs.readdirSync(root)) {
        let bytes = 0;
        try { for (const f of fs.readdirSync(folder(name))) bytes += fs.statSync(file(name, f)).size; } catch { continue; }
        const state = read(name);
        videos.push({ id: name, bytes, status: state?.status ?? null, hasVideo: has(name, "video.mp4") });
      }
      return { ...(disk(root) || { freeBytes: null, totalBytes: null }), minFreeBytes, videos };
    },
    /** Deletes the long-video folders the app no longer knows (kept lists every id it still has). Never the one running,
     * nor one made in the last hour (the app saves a new video's id just after the render server makes it). */
    sweep(keep, now = Date.now()) {
      const known = new Set(keep.map(String)), removed = [];
      for (const name of fs.readdirSync(root)) {
        if (known.has(name) || running === name) continue;
        let born = 0; try { born = fs.statSync(folder(name)).birthtimeMs || fs.statSync(folder(name)).mtimeMs; } catch {}
        const created = Date.parse(read(name)?.createdAt || "") || born;
        if (now - created < 3600_000) continue;
        const i = queue.indexOf(name); if (i >= 0) queue.splice(i, 1);
        fs.rmSync(folder(name), { recursive: true, force: true }); removed.push(name);
      }
      return removed;
    },
  };
}
