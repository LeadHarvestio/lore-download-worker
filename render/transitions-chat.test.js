import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { effectSchema } from "./motion-effects.js";
import { prepareCreativeInputs } from "./creative.js";
import { renderChatCard, chatCardSchema } from "./chat-card.js";
import { loadImage } from "@napi-rs/canvas";

const ffmpeg = args => execFileSync("ffmpeg", ["-v", "error", "-filter_complex_threads", "1", ...args], { maxBuffer: 64e6 });
// Left half red, right half blue, so a horizontal move is easy to see.
const input = ["-f", "lavfi", "-i", "color=c=red:s=64x64:r=30:d=2[l];color=c=blue:s=64x64:r=30:d=2[r];[l][r]hstack"];
async function frames(style, width = 128, height = 64) {
  const args = [];
  const graph = await prepareCreativeInputs({ style, args, nextIndex: 2, width, height, duration: 2, initialLabel: "0:v" });
  const raw = ffmpeg(["-f", "lavfi", "-i", `color=c=red:s=${width / 2}x${height}:r=30:d=2`, "-f", "lavfi", "-i", `color=c=blue:s=${width / 2}x${height}:r=30:d=2`,
    ...args, "-filter_complex", `[0:v][1:v]hstack[src];${graph.filters.join(";").replaceAll("[0:v]", "[src]")}`, "-map", `[${graph.label}]`,
    "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
  const size = width * height * 3;
  return (frame, x, y) => [...raw.subarray(frame * size + (y * width + x) * 3, frame * size + (y * width + x) * 3 + 3)];
}
void input;

test("wipe: a panel sweeps across and covers the frame at the cut", async () => {
  const wipe = { type: "wipe", startSeconds: .5, endSeconds: 1.1, color: "#000000" };
  assert.equal(effectSchema.safeParse(wipe).success, true);
  const at = await frames({ effects: [wipe] });
  assert.ok(at(5, 10, 32)[0] > 200, "red before");
  const mid = Math.round(.8 * 30);
  for (const x of [5, 64, 120]) assert.ok(Math.max(...at(mid, x, 32)) < 40, `covered at the cut (x=${x})`);
  assert.ok(at(45, 10, 32)[0] > 200 && at(45, 120, 32)[2] > 200, "picture back after");
});

test("pan: the picture slides out and back in, wrapping, and is untouched outside the window", async () => {
  const pan = { type: "pan", startSeconds: .5, endSeconds: .9 };
  assert.equal(effectSchema.safeParse(pan).success, true);
  const at = await frames({ effects: [pan] });
  assert.ok(at(5, 10, 32)[0] > 200 && at(5, 120, 32)[2] > 200, "unchanged before");
  // Just before the middle the picture has moved about half a frame left, so blue now sits on the left side.
  const moved = at(Math.round(.66 * 30), 20, 32);
  assert.ok(moved[2] > moved[0], `moved left with wrap, got ${moved}`);
  assert.ok(at(40, 10, 32)[0] > 200 && at(40, 120, 32)[2] > 200, "back in place after");
});

test("chat card: drawn once per message, placed like an image layer, with a pop", async () => {
  const card = { startSeconds: 0, endSeconds: 1.5, author: "27club_fan", text: "bro said that twice 💀 no way he means it", platform: "twitch" };
  assert.equal(chatCardSchema.safeParse(card).success, true);
  const file = await renderChatCard(card, 1080);
  assert.equal(await renderChatCard(card, 1080), file, "cached by content");
  const image = await loadImage(file);
  assert.ok(Math.abs(image.width - Math.round(1080 * .86)) <= 1 && image.height > 80 && image.height < 400);
  const args = [];
  const graph = await prepareCreativeInputs({ style: { chatCards: [card] }, args, nextIndex: 1, width: 1080, height: 1920, duration: 2, initialLabel: "0:v" });
  assert.ok(args.includes(file), "the card image is an input");
  assert.ok(graph.filters.some(f => f.includes("overlay=x=W*0.5-w/2:y=H*0.64-h/2")), "placed on the cam line");
  await assert.rejects(prepareCreativeInputs({ style: { chatCards: [card, card, card, card] }, args: [], nextIndex: 1, width: 1080, height: 1920, duration: 2, initialLabel: "0:v" }));
});

test("full 1080p render with a chat card, a wipe and a pan", { timeout: 120000 }, async () => {
  const fs = await import("node:fs/promises"), os = await import("node:os"), path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "chat-render-"));
  const oldCache = process.env.RENDER_CACHE_DIR;
  process.env.RENDER_CACHE_DIR = path.join(dir, "cache");
  try {
    const source = path.join(dir, "source.mp4"), out = path.join(dir, "out.mp4");
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=4", "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", source]);
    const { processVideo } = await import("../video-processor.js");
    const result = await processVideo({ jobId: "chat-render", clipPath: source, outputPath: out, headline: "", highlightWords: [], words: [],
      styleOverrides: { headline: { enabled: false }, layout: "blurfit",
        chatCards: [{ startSeconds: 0, endSeconds: 1.5, author: "27club_fan", text: "read this one out loud", platform: "kick" }],
        effects: [{ type: "wipe", startSeconds: 1.8, endSeconds: 2.3, color: "#000000" }, { type: "pan", startSeconds: 2.8, endSeconds: 3.2 }] },
      transcribeWords: () => { throw new Error("Paid transcription is forbidden in this test"); } });
    assert.equal(result.outputWidth, 1080);
    const raw = ffmpeg(["-i", out, "-vf", "scale=18:32", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
    const px = (n, x, y) => [...raw.subarray(n * 18 * 32 * 3 + (y * 18 + x) * 3, n * 18 * 32 * 3 + (y * 18 + x) * 3 + 3)];
    assert.ok(Math.max(...px(Math.round(2.05 * 30), 9, 16)) < 40, "the wipe covers the frame at its middle");
    // Across the card's row the dark card (with its green Kick name and white text) replaces the bright test pattern.
    const row = n => Array.from({ length: 12 }, (_, i) => px(n, 3 + i, Math.round(32 * .64))).flat();
    const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
    assert.ok(mean(row(20)) < mean(row(75)) - 25, `the chat card darkens its row, ${Math.round(mean(row(20)))} vs ${Math.round(mean(row(75)))}`);
  } finally {
    if (oldCache === undefined) delete process.env.RENDER_CACHE_DIR; else process.env.RENDER_CACHE_DIR = oldCache;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
