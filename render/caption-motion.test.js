import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildAss } from "./captions.js";
import { resolveStyle } from "./styles.js";
import { FONT_DIR } from "./headline.js";
import { launchCaptionMotion, captionLineHeight } from "./caption-motion.js";

const W = 540, H = 960, FPS = 50, START = .4;
// Burn the captions onto black and measure the text's box on every frame.
function boxes(animation) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "caption-motion-"));
  try {
    const style = { ...resolveStyle("boxed_red", { caption: { animation, shadowBlurPct: 0, glow: { enabled: false } } }).caption, shadowPct: 0 };
    const file = path.join(dir, "c.ass");
    fs.writeFileSync(file, buildAss({ words: [{ word: "HOLD", start: START, end: 1.4 }], width: W, height: H, style }));
    const raw = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=c=black:s=${W}x${H}:r=${FPS}:d=1.2`,
      "-vf", `ass='${file}':fontsdir='${FONT_DIR}'`, "-pix_fmt", "gray", "-f", "rawvideo", "-"], { maxBuffer: 1e9 });
    const frames = raw.length / (W * H), out = [];
    for (let f = 0; f < frames; f++) {
      let x0 = W, x1 = -1, y0 = H, y1 = -1;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (raw[f * W * H + y * W + x] > 60) {
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      out.push(x1 < 0 ? null : { t: f / FPS, w: x1 - x0 + 1, h: y1 - y0 + 1, cy: (y0 + y1) / 2 });
    }
    return { out, fontSize: Math.round(W * style.sizePct / 100) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

for (const animation of ["squeeze", "popIn", "squash"]) test(`${animation}: the rendered word follows Launch's curve, then holds still`, () => {
  const { out } = boxes(animation), settled = out.find(b => b && b.t >= START + .5);
  for (const b of out.filter(b => b && b.t >= START + .02 && b.t < START + .3)) {
    const m = launchCaptionMotion(animation, (b.t - START) * 1000);
    // The outline does not scale with the glyphs, so compare with a little slack.
    assert.ok(Math.abs(b.w / settled.w - m.sx) < .09, `${animation} width at ${Math.round((b.t - START) * 1000)} ms: ${(b.w / settled.w).toFixed(3)} vs ${m.sx.toFixed(3)}`);
    assert.ok(Math.abs(b.h / settled.h - m.sy) < .09, `${animation} height at ${Math.round((b.t - START) * 1000)} ms: ${(b.h / settled.h).toFixed(3)} vs ${m.sy.toFixed(3)}`);
  }
  for (const b of out.filter(b => b && b.t >= START + .32)) assert.deepEqual([b.w, b.h], [settled.w, settled.h], "no exit animation");
});

test("bounce: the word drops in from below, overshoots up and settles on the line", () => {
  const { out, fontSize } = boxes("bounce"), settled = out.find(b => b && b.t >= START + .5);
  for (const b of out.filter(b => b && b.t >= START + .02 && b.t < START + .3)) {
    const m = launchCaptionMotion("bounce", (b.t - START) * 1000), expected = m.dy * captionLineHeight(fontSize);
    assert.ok(Math.abs((b.cy - settled.cy) - expected) < fontSize * .12, `offset at ${Math.round((b.t - START) * 1000)} ms: ${(b.cy - settled.cy).toFixed(1)} vs ${expected.toFixed(1)}`);
  }
  assert.ok(out.some(b => b && b.cy < settled.cy - 2), "it overshoots above the line");
});
