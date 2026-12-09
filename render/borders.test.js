import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectBorders } from "./borders.js";

const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
// The owner's screenshot of a Kick clip (530×407): black edges (top 12 px, left 4, right 8), the picture down to
// y≈351, then the bar with the green KICK logo and kick.com/<channel>, then black.
const kickFrame = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "kick-frame.png");
const dir = mkdtempSync(path.join(tmpdir(), "borders-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const make = (name, args) => { const file = path.join(dir, name); execFileSync(ffmpeg, ["-y", "-loglevel", "error", ...args, "-t", "6", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "23", file]); return file; };
// Moving content with camera-like noise.
const moving = (w, h) => `testsrc2=s=${w}x${h}:r=30,noise=alls=12:allf=t`;

test("finds the Kick clip frame (edges and the logo bar) and recognises Kick", { timeout: 60_000 }, async () => {
  // The screenshot at 2× (1060×814), its picture area replaced by moving video.
  const file = make("kick.mp4", ["-loop", "1", "-i", kickFrame, "-f", "lavfi", "-i", moving(1036, 678), "-filter_complex",
    "[0:v]scale=1060:814[frame];[frame][1:v]overlay=8:24:shortest=1[out]", "-map", "[out]"]);
  const result = await detectBorders(file, { durationSeconds: 6, width: 1060, height: 814 });
  assert.ok(result, "a frame was found");
  assert.equal(result.kick, true);
  // Picture: y 24–702 of 814, x 8–1044 of 1060.
  const near = (value, want, tol, label) => assert.ok(Math.abs(value - want) <= tol, `${label} ${value} (want ≈${want.toFixed(1)})`);
  near(result.topPct, 24 / 814 * 100, 1.5, "top");
  near(result.bottomPct, (814 - 702) / 814 * 100, 1.5, "bottom");
  near(result.leftPct, 8 / 1060 * 100, 1, "left");
  near(result.rightPct, 16 / 1060 * 100, 1, "right");
});

test("crops all of Kick's logo where it stands over the picture, not just the bar under it", { timeout: 60_000 }, async () => {
  // The video runs down to y=760 (into the logo, which spans y≈712–786 at 2×) and the logo is drawn over it, as in
  // Kick's newer clips: the rows from 712 down still show the logo over moving video.
  const file = make("kick-logo-over.mp4", ["-loop", "1", "-i", kickFrame, "-f", "lavfi", "-i", moving(1036, 736), "-filter_complex",
    "[0:v]scale=1060:814,split=2[frame][logo0];[logo0]crop=240:80:70:710[logo];[frame][1:v]overlay=8:24:shortest=1[video];[video][logo]overlay=70:710[out]",
    "-map", "[out]"]);
  const result = await detectBorders(file, { durationSeconds: 6, width: 1060, height: 814 });
  assert.ok(result?.kick, JSON.stringify(result));
  // Everything from the top of the logo down goes.
  assert.ok(result.bottomPct >= (814 - 712) / 814 * 100, `bottom ${result.bottomPct}% (want ≥ ${((814 - 712) / 814 * 100).toFixed(1)}%)`);
  assert.ok(result.bottomPct <= (814 - 690) / 814 * 100, `not much more: ${result.bottomPct}%`);
});

test("leaves a clip without a frame alone", { timeout: 60_000 }, async () => {
  const file = make("plain.mp4", ["-f", "lavfi", "-i", moving(1080, 1920)]);
  assert.equal(await detectBorders(file, { durationSeconds: 6, width: 1080, height: 1920 }), null);
});

test("finds plain black letterbox bars", { timeout: 60_000 }, async () => {
  const file = make("letterbox.mp4", ["-f", "lavfi", "-i", moving(1280, 540), "-vf", "pad=1280:720:0:90:black"]);
  const result = await detectBorders(file, { durationSeconds: 6, width: 1280, height: 720 });
  assert.ok(result && Math.abs(result.topPct - 12.5) < 1.5 && Math.abs(result.bottomPct - 12.5) < 1.5, JSON.stringify(result));
  assert.equal(result.kick, false);
});

test("does not crop a clip that barely moves (too still to tell frame from picture)", { timeout: 60_000 }, async () => {
  const file = make("still.mp4", ["-loop", "1", "-i", kickFrame, "-vf", "scale=1060:814"]);
  assert.equal(await detectBorders(file, { durationSeconds: 6, width: 1060, height: 814 }), null);
});

test("keeps a dark part of the picture that still has camera grain", { timeout: 60_000 }, async () => {
  // A dark room at the top of the picture: dark, mostly still, but with sensor noise.
  const file = make("dark-top.mp4", ["-f", "lavfi", "-i", moving(1080, 1920), "-vf",
    "drawbox=x=0:y=0:w=1080:h=400:color=0x101010:t=fill,noise=alls=10:allf=t"]);
  const result = await detectBorders(file, { durationSeconds: 6, width: 1080, height: 1920 });
  assert.ok(!result || result.topPct === 0, JSON.stringify(result));
});
