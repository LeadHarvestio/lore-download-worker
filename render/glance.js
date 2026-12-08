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
