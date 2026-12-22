import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layoutFilter, sourceSettings } from "./framing.js";
import { sourceEditSchema, sourcePanRange } from "./source-timing.js";

// A 16:9 source: a red band on its left edge, a blue band on its right edge, grey between.
const dir = mkdtempSync(join(tmpdir(), "pan-"));
const src = join(dir, "src.mp4");
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=1920x1080:d=0.2:r=30",
  "-vf", "drawbox=x=0:y=0:w=120:h=1080:color=red:t=fill,drawbox=x=1800:y=0:w=120:h=1080:color=blue:t=fill", "-pix_fmt", "yuv420p", src]);
const frame = (filter) => execFileSync("ffmpeg", ["-v", "error", "-i", src, "-filter_complex", filter, "-map", "[base]", "-frames:v", "1",
  "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 64 << 20 });
const px = (buf, x, y) => { const i = (y * 1080 + x) * 3; return [buf[i], buf[i + 1], buf[i + 2]]; };
const isRed = ([r, g, b]) => r > 180 && g < 80 && b < 80, isBlue = ([r, g, b]) => b > 180 && r < 80 && g < 80;

test("the picture's centre may pass the frame (widePan), and nowhere past the limits", () => {
  assert.equal(sourceSettings({ xPct: -58 }).xPct, -58);
  assert.equal(sourceSettings({ xPct: 158 }).xPct, 158);
  assert.throws(() => sourceSettings({ xPct: 801 }), /Invalid source setting/);
  assert.ok(sourceEditSchema.safeParse({ segments: [{ srcStart: 0, srcEnd: 1, transform: { xPct: -115, zoom: 3.3 } }] }).success);
  assert.ok(!sourceEditSchema.safeParse({ segments: [{ srcStart: 0, srcEnd: 1, transform: { xPct: -701 } }] }).success);
});

test("Full screen slid all the way shows each edge of the source on the frame's edge, with no gap", () => {
  // 16:9 filling 9:16 is 1920/1080·1920 ≈ 3413 px wide: its centre runs from -58% to 158% of the frame.
  const range = sourcePanRange(3413, 1920, 1080, 1920);
  assert.ok(Math.abs(range.xMin + 58) < .1 && Math.abs(range.xMax - 158) < .1, JSON.stringify(range));
  const right = frame(layoutFilter("fill", 1080, 1920, 1920, 1080, { xPct: range.xMin }));
  assert.ok(isBlue(px(right, 1070, 960)), "the source's right edge (blue) is on the frame's right edge");
  assert.ok(!isBlue(px(right, 800, 960)) && !px(right, 5, 960).every(c => c < 20), "no gap: grey picture across, not black");
  const left = frame(layoutFilter("fill", 1080, 1920, 1920, 1080, { xPct: range.xMax }));
  assert.ok(isRed(px(left, 10, 960)), "the source's left edge (red) is on the frame's left edge");
  // Inside 0–100 neither edge band can be reached (the old limit).
  const old = frame(layoutFilter("fill", 1080, 1920, 1920, 1080, { xPct: 100 }));
  assert.ok(!isRed(px(old, 10, 960)));
});
