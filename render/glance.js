import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { loadFonts } from "./headline.js";

const run = promisify(execFile);
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
export const GLANCE_LIMITS = { maxSeconds: 300, maxFrames: 160, perSheet: 16, columns: 4, tileWidth: 320, hopSeconds: .1 };

/**
 * A quick look at a source for Deep edit: frames on timestamped contact sheets (JPEG) and a loudness curve.
 * One decode, no files kept, at most 160 frames. Light work: no rendering, no models.
 */
export async function glance(directory, input, deps = {}) {
  const ffmpeg = deps.ffmpeg || process.env.FFMPEG_BIN || "ffmpeg", ffprobe = deps.ffprobe || process.env.FFPROBE_BIN || "ffprobe";
  const name = input?.clipFilename;
  if (typeof name !== "string" || !/^[A-Za-z0-9_.-]+\.mp4$/i.test(name) || name.includes("..")) fail(400, "Invalid source filename.");
  const file = path.join(directory, name);
  if (!await fs.stat(file).catch(() => null)) fail(404, "Source is not on the worker. Restore it first.");
  const { stdout } = await run(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  const duration = Number(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) fail(422, "Source duration could not be read.");
  if (duration > GLANCE_LIMITS.maxSeconds) fail(422, "Deep edit watches sources up to 5 minutes.");
  const wanted = Math.min(4, Math.max(.25, Number(input.fps) || 2));
  const fps = Math.min(wanted, GLANCE_LIMITS.maxFrames / duration);
  const faces = faceLabels(input.faces);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "glance-"));
  try {
    const W = GLANCE_LIMITS.tileWidth;
    // Frames sampled at the middle of each interval, so tile i shows (i + .5) / fps seconds.
    await run(ffmpeg, ["-v", "error", "-threads", "2", "-i", file, "-an", "-vf", `fps=${fps},scale=${W}:-2`, "-q:v", "5", path.join(dir, "%05d.jpg")],
      { timeout: 120000 });
    const frames = (await fs.readdir(dir)).filter(f => f.endsWith(".jpg")).sort();
    if (!frames.length) fail(422, "No frames could be read from the source.");
    loadFonts();
    const sheets = [];
    for (let k = 0; k < frames.length; k += GLANCE_LIMITS.perSheet) {
      const batch = frames.slice(k, k + GLANCE_LIMITS.perSheet);
      const images = await Promise.all(batch.map(f => fs.readFile(path.join(dir, f)).then(loadImage)));
      const h = images[0].height, cols = GLANCE_LIMITS.columns, rows = Math.ceil(images.length / cols);
      const canvas = createCanvas(cols * W, rows * h), ctx = canvas.getContext("2d");
      ctx.fillStyle = "#000"; ctx.fillRect(0, 0, canvas.width, canvas.height);
      images.forEach((img, i) => {
        const x = (i % cols) * W, y = Math.floor(i / cols) * h, t = (k + i + .5) / fps;
        ctx.drawImage(img, x, y, W, h);
        drawFaces(ctx, faces, t, x, y, W, h);
        // Time label, large and boxed so it reads at any scale.
        const label = `${t.toFixed(1)}s`;
        ctx.font = '22px "Archivo Black"'; const tw = ctx.measureText(label).width;
        ctx.fillStyle = "rgba(0,0,0,0.75)"; ctx.fillRect(x + 4, y + 4, tw + 12, 28);
        ctx.fillStyle = "#FFE600"; ctx.fillText(label, x + 10, y + 26);
      });
      sheets.push({ from: (k + .5) / fps, to: (k + batch.length - .5) / fps, jpeg: (await canvas.encode("jpeg", 72)).toString("base64") });
    }
    // Loudness: RMS every 0.1 s of mono 8 kHz audio.
    const pcm = await run(ffmpeg, ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "8000", "-f", "f32le", "-"],
      { encoding: "buffer", maxBuffer: 16 * 1024 * 1024, timeout: 60000 }).then(r => r.stdout).catch(() => Buffer.alloc(0));
    const hop = 800, samples = Math.floor(pcm.length / 4), rms = [];
    for (let i = 0; i + hop <= samples; i += hop) {
      let sum = 0;
      for (let j = i; j < i + hop; j++) { const v = pcm.readFloatLE(j * 4); if (Number.isFinite(v)) sum += v * v; }
      rms.push(Math.round(Math.sqrt(sum / hop) * 10000) / 10000);
    }
    return { duration, fps, frames: frames.length, sheets, loudness: { hopSeconds: GLANCE_LIMITS.hopSeconds, rms } };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Face boxes to label on the frames: [t, id, x, y, w, h] in source-normalised units, at most 4000. */
export function faceLabels(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 4000).flatMap(p => {
    if (!Array.isArray(p) || p.length !== 6) return [];
    const [t, id, x, y, w, h] = p;
    const ok = [t, x, y, w, h].every(Number.isFinite) && typeof id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(id) && w > 0 && h > 0;
    return ok ? [{ t, id, x, y, w, h }] : [];
  });
}
const COLORS = ["#00E5FF", "#FF4FD8", "#7CFF4F", "#FFB020", "#B18CFF", "#FF5A5A"];
/** Each face seen within 0.3 s of the tile's time: a thin box and its id, so Claude can say which face is which. */
export function drawFaces(ctx, faces, t, x0, y0, W, H) {
  if (!faces.length) return;
  const ids = [...new Set(faces.map(f => f.id))];
  const near = new Map();
  for (const f of faces) {
    const d = Math.abs(f.t - t);
    if (d <= .3 && (!near.has(f.id) || d < near.get(f.id).d)) near.set(f.id, { ...f, d });
  }
  for (const f of near.values()) {
    const color = COLORS[ids.indexOf(f.id) % COLORS.length];
    ctx.strokeStyle = color; ctx.lineWidth = 2;
    ctx.strokeRect(x0 + f.x * W, y0 + f.y * H, f.w * W, f.h * H);
    ctx.font = '16px "Archivo Black"';
    const tw = ctx.measureText(f.id).width, lx = x0 + f.x * W, ly = Math.max(y0 + 34, y0 + f.y * H - 4);
    ctx.fillStyle = "rgba(0,0,0,0.7)"; ctx.fillRect(lx, ly - 16, tw + 8, 19);
    ctx.fillStyle = color; ctx.fillText(f.id, lx + 4, ly);
  }
}

/**
 * The framing check: one frame from the middle of each planned shot (at most 16), with the part the Short shows drawn
 * on it (one box for a close-up, two for a split, none for the wide shot) and the shot number. Claude compares it with
 * who is talking.
 */
export async function shotSheet(directory, input, deps = {}) {
  const ffmpeg = deps.ffmpeg || process.env.FFMPEG_BIN || "ffmpeg";
  const name = input?.clipFilename;
  if (typeof name !== "string" || !/^[A-Za-z0-9_.-]+\.mp4$/i.test(name) || name.includes("..")) fail(400, "Invalid source filename.");
  const file = path.join(directory, name);
  if (!await fs.stat(file).catch(() => null)) fail(404, "Source is not on the worker. Restore it first.");
  const box = b => b && [b.x, b.y, b.w, b.h].every(Number.isFinite) ? { x: clamp01(b.x), y: clamp01(b.y), w: clamp01(b.w), h: clamp01(b.h) } : null;
  const shots = (Array.isArray(input.shots) ? input.shots : []).slice(0, 16).flatMap(s => Number.isFinite(s?.t) && s.t >= 0 && s.t <= GLANCE_LIMITS.maxSeconds
    ? [{ t: s.t, label: String(s.label ?? "").slice(0, 40), boxes: (Array.isArray(s.boxes) ? s.boxes : []).slice(0, 2).map(box).filter(Boolean) }] : []);
  if (!shots.length) fail(400, "No shots to check.");
  const faces = faceLabels(input.faces);
  const W = GLANCE_LIMITS.tileWidth;
  const images = [];
  for (const shot of shots) {
    const { stdout } = await run(ffmpeg, ["-v", "error", "-ss", shot.t.toFixed(3), "-i", file, "-frames:v", "1", "-vf", `scale=${W}:-2`, "-f", "image2pipe", "-vcodec", "mjpeg", "-"],
      { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
    images.push(await loadImage(stdout));
  }
  loadFonts();
  const h = images[0].height, cols = GLANCE_LIMITS.columns, rows = Math.ceil(images.length / cols);
  const canvas = createCanvas(cols * W, rows * h), ctx = canvas.getContext("2d");
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, canvas.width, canvas.height);
  images.forEach((img, i) => {
    const x = (i % cols) * W, y = Math.floor(i / cols) * h, shot = shots[i];
    ctx.drawImage(img, x, y, W, h);
    drawFaces(ctx, faces, shot.t, x, y, W, h);
    // What the Short shows: dim the rest, outline the kept part in yellow.
    if (shot.boxes.length) {
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, W, h);
      for (const b of shot.boxes) ctx.rect(x + b.x * W, y + b.y * h, b.w * W, b.h * h);
      ctx.fillStyle = "rgba(0,0,0,0.45)"; ctx.fill("evenodd"); ctx.restore();
      ctx.strokeStyle = "#FFE600"; ctx.lineWidth = 3;
      for (const b of shot.boxes) ctx.strokeRect(x + b.x * W, y + b.y * h, b.w * W, b.h * h);
    }
    const label = `#${i + 1} ${shot.t.toFixed(1)}s ${shot.label}`.trim();
    ctx.font = '18px "Archivo Black"'; const tw = ctx.measureText(label).width;
    ctx.fillStyle = "rgba(0,0,0,0.8)"; ctx.fillRect(x + 4, y + h - 30, tw + 12, 26);
    ctx.fillStyle = "#FFE600"; ctx.fillText(label, x + 10, y + h - 11);
  });
  return { shots: shots.length, jpeg: (await canvas.encode("jpeg", 75)).toString("base64") };
}
const clamp01 = v => Math.max(0, Math.min(1, v));
