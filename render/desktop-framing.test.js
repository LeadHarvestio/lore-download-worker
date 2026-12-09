import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { desktopLayoutFilter, desktopSpans } from "./desktop-framing.js";
import { resolveStyle } from "./styles.js";

const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
const dir = mkdtempSync(path.join(tmpdir(), "desktop-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

// A 640×360 "desktop": blue screen, the webcam a red box in the bottom-left corner.
const SW = 640, SH = 360, W = 270, H = 480;
const cam = { x: .05, y: .6, w: .3, h: .3 };
const source = path.join(dir, "desktop.mp4");
execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=0x2040e0:s=${SW}x${SH}:r=30:d=4`, "-vf",
  `drawbox=x=${cam.x * SW}:y=${cam.y * SH}:w=${cam.w * SW}:h=${cam.h * SH}:c=0xe02020:t=fill`, "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "12", source]);

/** Renders the framing and returns RGB frames at the given output times. */
function render(style, edit, times) {
  const script = path.join(dir, "graph.txt"), out = path.join(dir, "out.mp4");
  writeFileSync(script, desktopLayoutFilter(style, W, H, SW, SH, {}, edit));
  execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-i", source, "-filter_complex_script", script, "-map", "[base]", "-t", "4",
    "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", out]);
  return times.map(t => execFileSync(ffmpeg, ["-loglevel", "error", "-ss", String(t), "-i", out, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]));
}
const at = (frame, x, y) => { const i = (Math.round(y) * W + Math.round(x)) * 3; return [frame[i], frame[i + 1], frame[i + 2]]; };
const kind = ([r, g, b]) => r > 150 && b < 100 ? "cam" : b > 150 && r < 100 ? "screen" : r < 40 && g < 40 && b < 40 ? "black" : `rgb(${r},${g},${b})`;
/** The first row (from the top) that is no longer the cam, down the middle column. */
const camBottom = frame => { for (let y = 0; y < H; y++) if (kind(at(frame, W / 2, y)) !== "cam") return y; return H; };

const style = shot => ({ desktop: { cam, shot } });
const edit = shots => {
  let t = 0;
  return { segments: shots.map(([seconds, shot]) => { const s = { srcStart: t, srcEnd: t + seconds, transform: { desktop: shot } }; t += seconds; return s; }) };
};

test("cam on top: the webcam strip over the screen, at each size", { timeout: 120_000 }, () => {
  for (const [size, share] of [["small", .36], ["medium", .42], ["large", .5]]) {
    const [frame] = render(style({ layout: "camTop", size }), undefined, [1]);
    assert.ok(Math.abs(camBottom(frame) - H * share) <= 3, `${size}: cam strip ends at ${camBottom(frame)} (want ≈${H * share})`);
    assert.equal(kind(at(frame, W / 2, H - 5)), "screen");
    assert.equal(kind(at(frame, 3, 3)), "cam", "the strip fills the width");
  }
});

test("the cam strip glides smoothly to full screen on the next shot", { timeout: 120_000 }, () => {
  const frames = render(style({ layout: "camTop", size: "small" }), edit([[1, { layout: "camTop", size: "small" }], [3, { layout: "face" }]]),
    [.9, 1.1, 1.2, 1.3, 1.6]);
  const bottoms = frames.map(camBottom);
  assert.ok(Math.abs(bottoms[0] - H * .36) <= 3, `before: ${bottoms[0]}`);
  for (let i = 1; i < bottoms.length; i++) assert.ok(bottoms[i] >= bottoms[i - 1], `the strip only grows: ${bottoms}`);
  assert.ok(bottoms[2] > bottoms[0] + 10 && bottoms[2] < H - 10, `mid-glide it is part way: ${bottoms}`);
  assert.equal(bottoms.at(-1), H, `after the glide the face fills the frame: ${bottoms}`);
});

test("1:1 on black with the cam in a box; over blur shows the whole screen", { timeout: 120_000 }, () => {
  const [square] = render(style({ layout: "square", size: "medium" }), undefined, [1]);
  assert.equal(kind(at(square, W / 2, 5)), "black");
  assert.equal(kind(at(square, W / 2, H / 2)), "screen");
  assert.equal(kind(at(square, W / 2, H - 5)), "black");
  // The box straddles the square's top edge at the left.
  const top = (H - W) / 2;
  assert.equal(kind(at(square, W * .15, top)), "cam");
  const [blur] = render(style({ layout: "overBlur" }), undefined, [1]);
  assert.equal(kind(at(blur, W / 2, H / 2 - 5)), "screen");
  assert.notEqual(kind(at(blur, 2, H / 2 + 20)), "black", "the blurred copy fills behind");
});

test("box looks render (rounded corners are see-through)", { timeout: 120_000 }, () => {
  for (const look of ["rounded", "border", "shadow", "feather"]) {
    const [frame] = render(style({ layout: "camTop", cam: "box", look, size: "large" }), undefined, [1]);
    assert.equal(kind(at(frame, W / 2, H * .25)), "cam", look);
  }
});

test("spans: each shot glides from the one before; gaps keep the clip's framing", () => {
  const spans = desktopSpans({ desktop: { cam, shot: { layout: "camTop" } } },
    { version: 2, segments: [{ srcStart: 0, srcEnd: 1, outputStart: 0, instanceId: "a" }, { srcStart: 2, srcEnd: 3, outputStart: 1.5, instanceId: "b", transform: { desktop: { layout: "face" } } }] });
  assert.deepEqual(spans.map(s => [s.start, s.end, s.shot.layout, s.previous?.layout ?? null]),
    [[0, 1, "camTop", null], [1, 1.5, "camTop", "camTop"], [1.5, 2.5, "face", "camTop"]]);
});

test("styles accept desktop settings and refuse bad ones", () => {
  assert.doesNotThrow(() => resolveStyle("boxed_red", { desktop: { cam, shot: { layout: "square", look: "shadow" } } }));
  assert.throws(() => resolveStyle("boxed_red", { desktop: { cam: { x: .9, y: 0, w: .3, h: .3 }, shot: { layout: "camTop" } } }));
  assert.throws(() => resolveStyle("boxed_red", { desktop: { cam, shot: { layout: "sideways" } } }));
});

test("zoom effects (the intro slam) push into the whole desktop frame", { timeout: 120_000 }, () => {
  const slam = { type: "zoom", startSeconds: 0, endSeconds: .7, fromScale: 5, toScale: 1, easing: "slam", anchor: { x: .5, y: 0 } };
  const [early, settled] = render({ ...style({ layout: "camTop", size: "small" }), effects: [slam] }, undefined, [.05, 1]);
  assert.ok(camBottom(early) > H * .6, `pushed in at the start: the cam reaches ${camBottom(early)}`);
  assert.ok(Math.abs(camBottom(settled) - H * .36) <= 3, `settled: ${camBottom(settled)}`);
});

test("cam over screen: the screen fills the 9:16 frame behind the cam box; the screen can be sized", { timeout: 120_000 }, () => {
  const [frame] = render(style({ layout: "camOver", size: "medium" }), undefined, [1]);
  assert.equal(kind(at(frame, W / 2, H * .9)), "screen", "screen at the bottom");
  assert.equal(kind(at(frame, 4, H * .5)), "screen", "screen at the side");
  assert.equal(kind(at(frame, W / 2, H * .15)), "cam", "the cam box at the top");
  // Zoomed into the cam corner of the frame (left, bottom): the cam fills most of the picture behind.
  const zoomed = { desktop: { cam, shot: { layout: "camOver", size: "small" }, content: { x: 0, y: 0, w: 1, h: 1 }, screen: { zoom: 3, x: .2, y: .75 } } };
  const [behind] = render(zoomed, undefined, [1]);
  assert.equal(kind(at(behind, W / 2, H * .7)), "cam", "the zoomed screen shows the corner it was moved to");
});
