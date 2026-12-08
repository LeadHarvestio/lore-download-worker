import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createFlash, flashOpacityAt } from "./flash.js";
import { effectSchema, zoomExpression } from "./motion-effects.js";
import { prepareCreativeInputs } from "./creative.js";
import { zoomScale, monoSaturation } from "./director-motion.js";
import { segmentFramingFilter } from "./segment-framing.js";
import { validateSourceEdit } from "./source-edit.js";

const ffmpeg = args => execFileSync("ffmpeg", ["-v", "error", "-filter_complex_threads", "1", ...args], { maxBuffer: 32e6 });
const input = ["-f", "lavfi", "-i", "color=c=0x3080c0:s=64x64:r=30:d=3"];
const output = ["-pix_fmt", "rgb24", "-f", "rawvideo", "-"];
async function render(effects) {
  const graph = await prepareCreativeInputs({ style: { effects }, args: [], nextIndex: 1, width: 64, height: 64, duration: 3, initialLabel: "0:v" });
  const raw = ffmpeg([...input, "-filter_complex", graph.filters.join(";"), "-map", `[${graph.label}]`, ...output]);
  return { graph, pixel: frame => [...raw.subarray(frame * 64 * 64 * 3 + (32 * 64 + 32) * 3, frame * 64 * 64 * 3 + (32 * 64 + 32) * 3 + 3)] };
}

test("slow push: a zoom with rampSeconds moves over its whole length", () => {
  const push = { type: "zoom", startSeconds: 1, endSeconds: 3, fromScale: 1, toScale: 1.12, easing: "linear", anchor: { x: .5, y: .38 }, rampSeconds: 2 };
  assert.equal(effectSchema.safeParse(push).success, true);
  assert.ok(Math.abs(zoomScale(push, 2) - 1.06) < 1e-9, "halfway through the piece, halfway through the push");
  const classic = { ...push, rampSeconds: undefined };
  assert.ok(Math.abs(zoomScale(classic, 1.5) - 1.12) < 1e-9, "without rampSeconds it still arrives in 0.25 s");
  assert.match(zoomExpression([push], "t"), /\/2,0\),1\)/);
  assert.equal(effectSchema.safeParse({ ...push, type: "shake", fromScale: undefined, toScale: undefined, easing: undefined, anchor: undefined }).success, false,
    "rampSeconds belongs to zooms and black-and-white only");
});

test("solid hits lay the colour over the picture (normal blend), not a lighten", async () => {
  const hit = { ...createFlash(.5, "negative"), color: "#EB0A0A", peakOpacity: .92, blend: "normal" };
  assert.equal(effectSchema.safeParse(hit).success, true);
  const { graph, pixel } = await render([hit]);
  assert.ok(!graph.filters.some(f => f.includes("smoothflash")), "solid hits skip the screen pass");
  const peakFrame = Math.round((hit.startSeconds + hit.rampInFrames / hit.fps) * 30) + 2;
  const [r, g, b] = pixel(peakFrame), base = [0x30, 0x80, 0xc0], a = flashOpacityAt(hit, peakFrame / 30);
  const expected = [0xEB, 0x0A, 0x0A].map((c, i) => c * a + base[i] * (1 - a));
  assert.ok(Math.abs(r - expected[0]) <= 6 && Math.abs(g - expected[1]) <= 6 && Math.abs(b - expected[2]) <= 6,
    `expected about ${expected.map(Math.round)}, got ${[r, g, b]}`);
  assert.ok(b < 60, "a blue picture turns red, it does not just get lighter");
  assert.deepEqual(pixel(2), [0x30, 0x80, 0xc0].map((v, i) => pixel(2)[i]), "untouched before the hit");
  assert.ok(Math.abs(pixel(2)[2] - 0xc0) <= 3);
});

test("black and white drains smoothly and snaps back to colour at the end", async () => {
  const mono = { type: "mono", startSeconds: .5, endSeconds: 2.5, rampSeconds: 1 };
  assert.equal(effectSchema.safeParse(mono).success, true);
  assert.equal(monoSaturation(mono, 1), .5);
  const { pixel } = await render([mono]);
  const spread = p => Math.max(...p) - Math.min(...p);
  assert.ok(spread(pixel(5)) > 120, "colour before");
  assert.ok(spread(pixel(30)) > 20 && spread(pixel(30)) < spread(pixel(5)) - 30, "half drained after half the ramp");
  assert.ok(spread(pixel(60)) <= 6, "grey once drained");
  assert.ok(spread(pixel(80)) > 120, "colour again after the end");
});

test("a piece marked follow keeps the face-follow path at its own zoom", () => {
  const tracking = { enabled: true, mode: "selectedFace", faceId: "a", zoom: 1.15, smoothness: .6, deadZonePct: 3, startSeconds: 0, endSeconds: 4,
    track: [0, 1, 2, 3, 4].map(t => ({ t, x: .2 + t * .1, y: .3, w: .1, h: .2, confidence: .9, faceId: "a" })) };
  const edit = validateSourceEdit({ segments: [{ srcStart: 0, srcEnd: 2, transform: { zoom: 3, follow: true } }, { srcStart: 2, srcEnd: 4, transform: { zoom: 1, xPct: 50, yPct: 50 } }] }, 4);
  const graph = segmentFramingFilter("blurfit", 108, 192, 320, 180, { tracking, xPct: 50, yPct: 50, zoom: 1 }, {}, edit);
  const parts = graph.split("[framed");
  assert.match(parts[0] + parts[1], /if\(lt\(/, "the followed piece moves with the face");
  assert.ok(!/if\(lt\(/.test(parts.slice(2).join("[framed")), "the fixed piece does not");
  assert.throws(() => validateSourceEdit({ segments: [{ srcStart: 0, srcEnd: 1, transform: { follow: "yes" } }] }, 4));
});

test("full 1080p render with Launch's effects together", { timeout: 120000 }, async () => {
  const fs = await import("node:fs/promises"), os = await import("node:os"), path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "launch-render-"));
  const oldCache = process.env.RENDER_CACHE_DIR;
  process.env.RENDER_CACHE_DIR = path.join(dir, "cache");
  try {
    const source = path.join(dir, "source.mp4"), out = path.join(dir, "out.mp4");
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=4", "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", source]);
    const tracking = { enabled: true, mode: "selectedFace", faceId: "a", zoom: 1.15, smoothness: .6, deadZonePct: 3, startSeconds: 0, endSeconds: 3.6,
      track: [0, .9, 1.8, 2.7, 3.6].map(t => ({ t, x: .3 + t * .05, y: .3, w: .1, h: .2, confidence: .9, faceId: "a" })) };
    const { processVideo } = await import("../video-processor.js");
    const result = await processVideo({ jobId: "launch-render", clipPath: source, outputPath: out, headline: "", highlightWords: [], words: [],
      sourceEdit: { segments: [{ srcStart: 0, srcEnd: 1.8, transform: { zoom: 3, follow: true } }, { srcStart: 2, srcEnd: 3.8, transform: { zoom: 1, xPct: 50, yPct: 50 } }] },
      styleOverrides: { headline: { enabled: false }, layout: "blurfit", source: { tracking },
        effects: [
          { type: "zoom", startSeconds: 0, endSeconds: 1.8, fromScale: 1, toScale: 1.12, easing: "easeInOut", anchor: { x: .5, y: .38 }, rampSeconds: 1.8 },
          { ...createFlash(.6, "negative"), color: "#EB0A0A", peakOpacity: .92, blend: "normal" },
          { type: "mono", startSeconds: 1.8, endSeconds: 3.2, rampSeconds: .8 },
          { ...createFlash(3.15, "positive", "snap"), color: "#FFFFFF", peakOpacity: .9 },
        ] },
      transcribeWords: () => { throw new Error("Paid transcription is forbidden in this test"); } });
    assert.equal(result.outputWidth, 1080);
    assert.ok(Math.abs(result.durationSeconds - 3.6) < 1 / 30 + .001);
    const raw = ffmpeg(["-i", out, "-vf", "scale=18:32", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
    const centre = n => [...raw.subarray(n * 18 * 32 * 3 + (16 * 18 + 9) * 3, n * 18 * 32 * 3 + (16 * 18 + 9) * 3 + 3)];
    const red = centre(Math.round((.6 + 15 / 30) * 30) + 3);
    assert.ok(red[0] > 180 && red[1] < 70 && red[2] < 70, `solid red at the hit, got ${red}`);
    const grey = centre(Math.round(2.9 * 30));
    assert.ok(Math.max(...grey) - Math.min(...grey) <= 12, `black and white once drained, got ${grey}`);
  } finally {
    if (oldCache === undefined) delete process.env.RENDER_CACHE_DIR; else process.env.RENDER_CACHE_DIR = oldCache;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("impact shake: hits at once, shakes about 7 Hz across, dies away by its end (Launch's hit shake)", async () => {
  const { impactShake } = await import("./director-motion.js");
  const shake = { type: "shake", startSeconds: .5, endSeconds: .9, strengthPct: 1.2, shape: "impact" };
  assert.equal(effectSchema.safeParse(shake).success, true);
  assert.equal(effectSchema.safeParse({ ...shake, type: "flicker" }).success, false, "shape belongs to shakes only");
  const W = 400, H = 400;
  const graph = await prepareCreativeInputs({ style: { effects: [shake] }, args: [], nextIndex: 1, width: W, height: H, duration: 1.2, initialLabel: "0:v" });
  const raw = ffmpeg(["-f", "lavfi", "-i", `nullsrc=s=${W}x${H}:r=30:d=1.2,geq=r='if(lt(X,${W / 2}),255,0)':g=0:b='if(lt(X,${W / 2}),0,255)'`,
    "-filter_complex", graph.filters.join(";"), "-map", `[${graph.label}]`, ...output]);
  // Where red turns blue on the middle row: the picture moves left by the shake's dx.
  const edge = f => { const row = f * W * H * 3 + (H / 2) * W * 3; for (let x = 1; x < W; x++) if (raw[row + x * 3 + 2] > raw[row + x * 3]) return x; return -1; };
  let moved = 0;
  for (let f = 0; f < 36; f++) {
    const expected = W / 2 - impactShake(shake, f / 30).dx * W;
    assert.ok(Math.abs(edge(f) - expected) <= 2.5, `frame ${f}: edge ${edge(f)}, expected ${expected.toFixed(1)}`);
    if (Math.abs(edge(f) - W / 2) > 1) moved++;
  }
  assert.ok(moved >= 5, "it visibly shakes");
  assert.equal(edge(28), W / 2, "still again after it dies away");
});
