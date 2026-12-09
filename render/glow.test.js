import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { glowFilter, glowSettings } from "./glow.js";
import { sourceVideoFilter, VIDEO_FILTER_PRESETS } from "./video-filters.js";

const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
/** One RGB frame (w×h) from a filter graph on a synthetic source. */
function frame(source, graph, w, h) {
  const out = execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", source, "-filter_complex", graph, "-map", "[out]",
    "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 64 << 20 });
  assert.equal(out.length, w * h * 3);
  return (x, y) => [...out.subarray((y * w + x) * 3, (y * w + x) * 3 + 3)];
}

test("glow is off unless set, and checks its value", () => {
  assert.equal(glowFilter("base", "glowed", undefined, 1080, 1920), "");
  assert.equal(glowFilter("base", "glowed", { strength: 0 }, 1080, 1920), "");
  assert.equal(glowSettings(undefined), undefined);
  assert.deepEqual(glowSettings({ strength: .4 }), { strength: .4 });
  assert.throws(() => glowSettings({ strength: 2 }));
  assert.throws(() => glowSettings({ strength: .4, extra: 1 }));
});

test("glow brightens next to a bright area and leaves dark and mid-grey alone", () => {
  const w = 216, h = 384;
  // Black frame, a white block in the middle, a mid-grey block in a corner.
  const source = `color=black:s=${w}x${h}:d=1,drawbox=x=88:y=172:w=40:h=40:color=white:t=fill,drawbox=x=8:y=8:w=40:h=40:color=0x808080:t=fill`;
  const plain = frame(source, `[0:v]format=yuv420p[out]`, w, h);
  const glowed = frame(source, glowFilter("0:v", "out", { strength: 1 }, w, h), w, h);
  const near = (p) => p.reduce((a, b) => a + b, 0) / 3;
  // Just outside the white block (2 px on this small frame): lit by the glow.
  assert.ok(near(glowed(86, 192)) > near(plain(86, 192)) + 12, `glow beside white: ${glowed(86, 192)} vs ${plain(86, 192)}`);
  // Far from it: still black. Mid-grey (under the 140 threshold) is not lifted.
  assert.ok(near(glowed(200, 20)) < 6, `far corner ${glowed(200, 20)}`);
  assert.ok(Math.abs(near(glowed(28, 28)) - near(plain(28, 28))) < 6, `grey ${glowed(28, 28)} vs ${plain(28, 28)}`);
});

test("the new looks match the app's colour math (tint, fade)", () => {
  // The app's colorRgb, with the same table (shared/video-filters.ts).
  const expected = (rgb, preset) => {
    const [b, c, s, , warm, tint, fade] = VIDEO_FILTER_PRESETS[preset];
    const clip = v => Math.max(0, Math.min(255, v));
    const adj = rgb.map((v, i) => Math.floor(clip(((v - 127.5) * c * (1 + (i === 0 ? tint : i === 2 ? -tint : 0)) + 127.5
      + 255 * (b + (i === 0 ? warm : i === 2 ? -warm : 0))) * (1 - fade) + 255 * fade)));
    const gray = adj[0] * .2126 + adj[1] * .7152 + adj[2] * .0722;
    return adj.map(v => Math.round(clip(gray + (v - gray) * s)));
  };
  const worst = {};
  for (const preset of ["vivid", "punchy", "tealOrange", "moody", "noir"]) {
    for (const rgb of [[40, 60, 90], [200, 150, 120], [128, 128, 128], [10, 10, 10]]) {
      const hex = rgb.map(v => v.toString(16).padStart(2, "0")).join("");
      // Sharpening is left out: on a flat colour it changes nothing.
      const look = sourceVideoFilter({ preset }).replace(/,$/, "");
      // The synthetic source passes through YUV first: measure what actually enters the look.
      const input = frame(`color=0x${hex}:s=16x16:d=1`, `[0:v]format=gbrp,format=rgb24[out]`, 16, 16)(8, 8);
      const got = frame(`color=0x${hex}:s=16x16:d=1`, `[0:v]format=gbrp,${look}[pre];[pre]format=rgb24[out]`, 16, 16)(8, 8);
      const want = expected(input, preset);
      worst[preset] = Math.max(worst[preset] ?? 0, ...got.map((v, i) => Math.abs(v - want[i])));
    }
  }
  // The export and the preview round at different steps (the existing Vivid already differs by 2 levels):
  // within 4 of 255, invisible.
  for (const [preset, gap] of Object.entries(worst)) assert.ok(gap <= 4, `${preset} differs by ${gap} levels`);
});

test("a full 1080p render with glow and a new look finishes, and glows the bright parts", { timeout: 180_000 }, async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = (await import("node:path")).default;
  const { processClip } = await import("./process.js");
  const { resolveStyle } = await import("./styles.js");
  const dir = mkdtempSync(path.join(tmpdir(), "glow-render-"));
  try {
    const input = path.join(dir, "source.mp4");
    // Dark frame with a bright block in the middle.
    execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "lavfi", "-i",
      "color=c=0x101418:size=320x180:rate=30:duration=0.3,drawbox=x=140:y=70:w=40:h=40:color=white:t=fill", "-threads", "1", input]);
    const centre = {};
    for (const glow of [undefined, { strength: 1 }]) {
      const output = path.join(dir, `${glow ? "glow" : "plain"}.mp4`);
      await processClip({ inputPath: input, workDir: path.join(dir, glow ? "g" : "p"), outputPath: output,
        headline: { text: "GLOW TEST", highlight: [] }, words: [{ word: "HI", start: 0, end: .3 }],
        style: resolveStyle("boxed_red", { layout: "fill", headline: { enabled: false }, caption: { enabled: false },
          videoFilter: { preset: "tealOrange" }, ...(glow ? { glow } : {}) }) });
      // A band just outside the bright block (with Fill the block spans about x 327–754 at 1080 wide).
      const rgb = execFileSync(ffmpeg, ["-loglevel", "error", "-ss", "0.15", "-i", output, "-frames:v", "1", "-vf",
        "crop=30:200:770:860", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
      centre[glow ? "glow" : "plain"] = rgb.reduce((sum, value) => sum + value, 0) / rgb.length;
    }
    assert.ok(centre.glow > centre.plain + 4, `beside the bright block: ${centre.glow.toFixed(1)} with glow, ${centre.plain.toFixed(1)} without`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
