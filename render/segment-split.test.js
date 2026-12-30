import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { segmentFramingFilter } from "./segment-framing.js";
import { validateSourceEdit } from "./source-edit.js";

const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
// A 16:9 source: red on the left half, blue on the right (two "people").
const W = 432, H = 768, SW = 640, SH = 360;
function render(edit, at) {
  const dir = mkdtempSync(path.join(tmpdir(), "split-"));
  try {
    const input = path.join(dir, "in.mp4"), script = path.join(dir, "graph.txt");
    execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `color=red:s=${SW}x${SH}:r=30:d=4,drawbox=x=${SW / 2}:y=0:w=${SW / 2}:h=${SH}:color=blue:t=fill`, "-pix_fmt", "yuv420p", input]);
    writeFileSync(script, segmentFramingFilter("blurfit", W, H, SW, SH, { xPct: 50, yPct: 50 }, {}, edit));
    const out = execFileSync(ffmpeg, ["-loglevel", "error", "-i", input, "-filter_complex_script", script, "-map", "[base]",
      "-ss", String(at), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 64 << 20 });
    assert.equal(out.length, W * H * 3, "1080×1920-shaped output");
    return (x, y) => [...out.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const red = ([r, , b]) => r > 150 && b < 100, blue = ([r, , b]) => b > 150 && r < 100;

test("a split-screen shot stacks two Fill panes, each on its own side; the other shots are unchanged", { timeout: 60_000 }, () => {
  const edit = validateSourceEdit({ segments: [
    { srcStart: 0, srcEnd: 2 },
    { srcStart: 2, srcEnd: 4, transform: { split: { topPct: 50, top: { xPct: 79 }, bottom: { xPct: 21 } } } },
  ] }, 4);
  const plain = render(edit, 1), split = render(edit, 3);
  // Shot 1 (blur fit): the whole picture in the middle, red left, blue right.
  assert.ok(red(plain(W * .3 | 0, H / 2)) && blue(plain(W * .7 | 0, H / 2)), `blur fit: ${plain(W * .3 | 0, H / 2)} ${plain(W * .7 | 0, H / 2)}`);
  // Shot 2: the top pane is on the left side, the bottom pane on the right. A half-height pane shows 63 % of a 16:9
  // source's width (more than one side), so each pane's outer edge still reaches across the middle.
  for (const x of [W * .1 | 0, W / 2 | 0]) assert.ok(red(split(x, H * .25 | 0)), `top pane at ${x}: ${split(x, H * .25 | 0)}`);
  for (const x of [W / 2 | 0, W * .9 | 0]) assert.ok(blue(split(x, H * .75 | 0)), `bottom pane at ${x}: ${split(x, H * .75 | 0)}`);
});

test("split shots are a valid cut; a bad split is refused", () => {
  assert.throws(() => validateSourceEdit({ segments: [{ srcStart: 0, srcEnd: 2, transform: { split: { topPct: 90, top: {}, bottom: {} } } }] }, 4));
  assert.throws(() => validateSourceEdit({ segments: [{ srcStart: 0, srcEnd: 2, transform: { split: { topPct: 50, top: { xPct: 50, extra: 1 }, bottom: {} } } }] }, 4));
});

test("a full 1080p render with a split-screen shot and a zoom effect finishes", { timeout: 180_000 }, async () => {
  const { processClip } = await import("./process.js");
  const { resolveStyle } = await import("./styles.js");
  const dir = mkdtempSync(path.join(tmpdir(), "split-render-"));
  try {
    const input = path.join(dir, "source.mp4"), output = path.join(dir, "out.mp4");
    execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `color=red:s=${SW}x${SH}:r=30:d=1.2,drawbox=x=${SW / 2}:y=0:w=${SW / 2}:h=${SH}:color=blue:t=fill`, "-pix_fmt", "yuv420p", input]);
    const sourceEdit = { segments: [{ srcStart: 0, srcEnd: .6 }, { srcStart: .6, srcEnd: 1.2, transform: { split: { topPct: 50, top: { xPct: 79 }, bottom: { xPct: 21 } } } }] };
    await processClip({ inputPath: input, workDir: path.join(dir, "w"), outputPath: output, sourceEdit,
      headline: { text: "SPLIT", highlight: [] }, words: [{ word: "HI", start: 0, end: 1 }],
      style: resolveStyle("boxed_red", { layout: "blurfit", headline: { enabled: false }, caption: { enabled: false },
        effects: [{ type: "zoom", startSeconds: 0, endSeconds: .5, fromScale: 1, toScale: 1.1, easing: "easeOut", anchor: { x: .5, y: .4 } }] }) });
    const rgb = execFileSync(ffmpeg, ["-loglevel", "error", "-ss", "0.9", "-i", output, "-frames:v", "1", "-vf", "scale=108:192",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    const at = (x, y) => [...rgb.subarray((y * 108 + x) * 3, (y * 108 + x) * 3 + 3)];
    assert.ok(red(at(54, 48)), `top ${at(54, 48)}`); assert.ok(blue(at(54, 144)), `bottom ${at(54, 144)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a pane's picture may slide past the pane (panePan): zoomed in, each pane reaches its own outer edge", { timeout: 60_000 }, () => {
  // A 16:9 source with a green band on its left edge and a yellow one on its right: someone at the far edge of a
  // two-shot. A half-height pane (432x384 here) at 2.4x holds a 1638 px wide picture: centred at 185 % (799 px) its
  // left edge is at -20 px, so the green band shows; at -85 % the right edge is at 452 px and the yellow band shows.
  const dir = mkdtempSync(path.join(tmpdir(), "split-pan-"));
  try {
    const input = path.join(dir, "in.mp4"), script = path.join(dir, "graph.txt");
    execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `color=gray:s=${SW}x${SH}:r=30:d=1,drawbox=x=0:y=0:w=40:h=${SH}:color=green:t=fill,drawbox=x=${SW - 40}:y=0:w=40:h=${SH}:color=yellow:t=fill`, "-pix_fmt", "yuv420p", input]);
    const edit = validateSourceEdit({ segments: [{ srcStart: 0, srcEnd: 1, transform: { split: { topPct: 50,
      top: { xPct: 185, yPct: 50, zoom: 2.4 }, bottom: { xPct: -85, yPct: 50, zoom: 2.4 } } } }] }, 1);
    writeFileSync(script, segmentFramingFilter("blurfit", W, H, SW, SH, { xPct: 50, yPct: 50 }, {}, edit));
    const out = execFileSync(ffmpeg, ["-loglevel", "error", "-i", input, "-filter_complex_script", script, "-map", "[base]",
      "-ss", "0.5", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 64 << 20 });
    const at = (x, y) => [...out.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
    const green = ([r, g, b]) => g > 80 && r < 80 && b < 80, yellow = ([r, g, b]) => r > 150 && g > 150 && b < 80;
    const top = H * .25 | 0, bottom = H * .75 | 0;
    assert.ok(green(at(20, top)), `top pane shows the source's left edge: ${at(20, top)}`);
    assert.ok(yellow(at(W - 20, bottom)), `bottom pane shows the source's right edge: ${at(W - 20, bottom)}`);
    for (const y of [top, bottom]) for (const x of [2, W - 3]) assert.ok(!at(x, y).every(c => c < 20), `no gap at ${x},${y}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.throws(() => validateSourceEdit({ segments: [{ srcStart: 0, srcEnd: 1, transform: { split: { topPct: 50, top: { xPct: 801 }, bottom: {} } } }] }, 1));
});
