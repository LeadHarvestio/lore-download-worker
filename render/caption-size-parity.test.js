// The editor preview draws captions with canvas sizes (size = the em); libass burns them in. These must draw the same
// letters in the same place, or exported captions come out smaller and lower than the preview (Anton was 58%).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { FONTS } from "./styles.js";
import { FONT_DIR, loadFonts } from "./headline.js";
import { buildAss, buildCaptionCues } from "./captions.js";
import { assCenterDrop, assFontScale } from "./font-metrics.js";

test("reads each font's libass scale from its own metrics", () => {
  assert.ok(Math.abs(assFontScale(FONTS.Anton.file) - 3550 / 2048) < 1e-9);
  assert.equal(assFontScale(FONTS["Integral CF Extra Bold"].file), 1.2);
  assert.equal(assFontScale(FONTS["Block Stamp"].file), .825);
  assert.ok(assCenterDrop(FONTS.Anton.file) > .1);
  assert.equal(assFontScale("missing.ttf"), 1);
});

const W = 1080, H = 1920;
const ink = (pixel, w, h) => {
  let top = h, bottom = -1, left = w, right = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (pixel(x, y) > 128) {
    top = Math.min(top, y); bottom = Math.max(bottom, y); left = Math.min(left, x); right = Math.max(right, x);
  }
  return { width: right - left + 1, height: bottom - top + 1, middle: (top + bottom) / 2 };
};
for (const key of ["Anton", "Integral CF Extra Bold", "Bebas Neue", "Archivo Black", "Block Stamp"]) {
  test(`${key}: an exported caption matches the preview's size and place`, () => {
    loadFonts();
    const style = { font: key, sizePct: 11.5, maxWidthPct: 90, uppercase: true, textColor: "#FFFFFF", highlightColor: "#FFFFFF",
      outlineColor: "#000000", outlinePct: 0, shadowColor: "#000000", shadowPct: 0, blurPct: 0, yPct: 50,
      wordsPerChunk: 1, maxCharsPerChunk: 14, pop: false, animation: "none" };
    const words = [{ word: "stop", start: 0, end: 2 }];
    // Preview: the cue's canvas size, centred on the caption line ("middle" baseline), as drawCaption does.
    const cue = buildCaptionCues({ words, width: W, style })[0];
    const canvas = createCanvas(W, H), context = canvas.getContext("2d");
    context.fillStyle = "#000"; context.fillRect(0, 0, W, H);
    context.fillStyle = "#fff"; context.font = `400 ${cue.fontSize}px "${FONTS[key].family}"`;
    context.textAlign = "center"; context.textBaseline = "middle"; context.fillText("STOP", W / 2, H / 2);
    const data = context.getImageData(0, 0, W, H).data;
    const preview = ink((x, y) => data[(y * W + x) * 4], W, H);
    // Export: the worker's ASS through libass.
    const dir = mkdtempSync(path.join(os.tmpdir(), "caption-size-"));
    writeFileSync(path.join(dir, "c.ass"), buildAss({ words, width: W, height: H, style }));
    const raw = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=black:s=${W}x${H}:d=2`,
      "-vf", `ass=${path.join(dir, "c.ass")}:fontsdir=${FONT_DIR}`, "-ss", "1", "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-"], { maxBuffer: 1e9 });
    const exported = ink((x, y) => raw[y * W + x], W, H);
    assert.ok(Math.abs(exported.height / preview.height - 1) < .03, `height ${exported.height} vs preview ${preview.height}`);
    assert.ok(Math.abs(exported.width / preview.width - 1) < .04, `width ${exported.width} vs preview ${preview.width}`);
    assert.ok(Math.abs(exported.middle - preview.middle) <= .02 * cue.fontSize + 1, `middle ${exported.middle} vs preview ${preview.middle}`);
  });
}
