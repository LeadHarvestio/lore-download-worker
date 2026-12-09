// Finds a platform frame around the video (Kick's clip frame: black edges and a bottom bar with the green KICK logo and
// the channel URL; also plain letterbox bars) so the app can crop it off. The frame never changes while the stream
// behind it does, so it is found by how still each row and column is across frames sampled from the whole clip.
// A still edge is only cropped when it also looks like a frame: dark, or (at the bottom) carrying Kick's green.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";

export const BORDER_RULES = {
  frames: 10, width: 192,
  stillBelow: 1.2,      // a frame row or column barely changes (mean luma deviation across frames)
  movingAbove: 2.5,     // the picture inside must move this much, or the clip is too still to judge
  minPct: .5, maxPct: 30, // ignore slivers; never crop more than this from one side
  darkEdge: 40, darkBar: 60,
  kickGreenShare: .002,  // share of a band's pixels in Kick green (#53FC18)
  marginPct: .6,         // extra crop past a found edge (rounded corners, soft edges)
};

const isKickGreen = (r, g, b) => g > 200 && r < 140 && b < 110 && g - r > 90;

/**
 * Pure analysis of sampled frames (RGB24, all w×h). Returns crop percentages of the source per side, whether the
 * Kick frame was recognised, or null when nothing should be cropped.
 */
export function analyseBorders(frames, w, h, rules = BORDER_RULES) {
  if (frames.length < 4) return null;
  const n = frames.length, size = w * h;
  const luma = frames.map(f => { const out = new Float32Array(size); for (let i = 0; i < size; i++) out[i] = .2126 * f[i * 3] + .7152 * f[i * 3 + 1] + .0722 * f[i * 3 + 2]; return out; });
  const mean = new Float32Array(size), dev = new Float32Array(size);
  for (const l of luma) for (let i = 0; i < size; i++) mean[i] += l[i] / n;
  for (const l of luma) for (let i = 0; i < size; i++) dev[i] += Math.abs(l[i] - mean[i]) / n;
  const rowMotion = y => { let s = 0; for (let x = 0; x < w; x++) s += dev[y * w + x]; return s / w; };
  const colMotion = (x, y0, y1) => { let s = 0; for (let y = y0; y < y1; y++) s += dev[y * w + x]; return s / Math.max(1, y1 - y0); };
  let top = 0, bottom = 0;
  while (top < h / 2 && rowMotion(top) < rules.stillBelow) top++;
  while (bottom < h / 2 && rowMotion(h - 1 - bottom) < rules.stillBelow) bottom++;
  const y0 = top, y1 = h - bottom;
  let left = 0, right = 0;
  while (left < w / 2 && colMotion(left, y0, y1) < rules.stillBelow) left++;
  while (right < w / 2 && colMotion(w - 1 - right, y0, y1) < rules.stillBelow) right++;
  // The picture inside has to move, or every row looks still.
  const inside = []; for (let y = y0; y < y1; y++) inside.push(rowMotion(y));
  inside.sort((a, b) => a - b);
  if (!inside.length || inside[Math.floor(inside.length / 2)] < rules.movingAbove) return null;
  // What each band looks like.
  const band = (xa, xb, ya, yb) => {
    let sum = 0, count = 0, green = 0;
    for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) {
      const i = y * w + x, f = frames[0];
      sum += mean[i]; count++;
      if (isKickGreen(f[i * 3], f[i * 3 + 1], f[i * 3 + 2])) green++;
    }
    return { luma: count ? sum / count : 255, green: count ? green / count : 0 };
  };
  const bands = { top: band(0, w, 0, top), bottom: band(0, w, h - bottom, h), left: band(0, left, y0, y1), right: band(w - right, w, y0, y1) };
  const kick = bands.bottom.green >= rules.kickGreenShare || bands.top.green >= rules.kickGreenShare;
  const keep = {
    top: top && (bands.top.luma < rules.darkEdge || bands.top.green >= rules.kickGreenShare),
    bottom: bottom && (bands.bottom.luma < rules.darkBar || bands.bottom.green >= rules.kickGreenShare),
    left: left && bands.left.luma < rules.darkEdge,
    right: right && bands.right.luma < rules.darkEdge,
  };
  const pct = (px, total, side) => {
    const value = px / total * 100;
    if (!keep[side] || value < rules.minPct || value > rules.maxPct) return 0;
    return Math.round(Math.min(rules.maxPct, value + rules.marginPct) * 100) / 100;
  };
  const result = { topPct: pct(top, h, "top"), bottomPct: pct(bottom, h, "bottom"), leftPct: pct(left, w, "left"), rightPct: pct(right, w, "right"), kick };
  return result.topPct || result.bottomPct || result.leftPct || result.rightPct ? result : null;
}

/** Samples frames across the clip (key frames only, so a long clip stays quick) and analyses them. */
export async function detectBorders(file, { durationSeconds, width, height }, rules = BORDER_RULES) {
  if (!(durationSeconds > 0) || !(width > 0) || !(height > 0)) return null;
  const w = rules.width, h = Math.max(2, Math.round(rules.width * height / width / 2) * 2);
  const every = Math.max(.2, durationSeconds / (rules.frames + 1));
  // Long clips decode key frames only (quick); short ones need every frame to get enough different samples.
  const { stdout } = await execFileAsync(ffmpeg, ["-v", "error", ...(durationSeconds > 60 ? ["-skip_frame", "nokey"] : []), "-i", file, "-an",
    "-vf", `fps=1/${every.toFixed(3)},scale=${w}:${h}:flags=area`, "-frames:v", String(rules.frames),
    "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { encoding: "buffer", maxBuffer: 64 << 20, timeout: 60_000 });
  const frameSize = w * h * 3, frames = [];
  for (let at = 0; at + frameSize <= stdout.length; at += frameSize) frames.push(stdout.subarray(at, at + frameSize));
  return analyseBorders(frames, w, h, rules);
}
