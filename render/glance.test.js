import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadImage } from "@napi-rs/canvas";
import { glance, GLANCE_LIMITS } from "./glance.js";

test("glance: timestamped contact sheets and a loudness curve that finds a loud moment", { timeout: 120000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "glance-test-"));
  try {
    // 20 s of picture; quiet tone with a loud burst at 12-13 s.
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=20",
      "-f", "lavfi", "-i", "sine=frequency=300:duration=20,volume='if(between(t,12,13),1,0.05)':eval=frame",
      "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", path.join(dir, "clip.mp4")]);
    const result = await glance(dir, { clipFilename: "clip.mp4", fps: 2 });
    assert.equal(result.fps, 2);
    assert.ok(Math.abs(result.frames - 40) <= 1, `about 40 frames, got ${result.frames}`);
    assert.equal(result.sheets.length, Math.ceil(result.frames / GLANCE_LIMITS.perSheet));
    assert.ok(Math.abs(result.sheets[0].from - .25) < 1e-6 && result.sheets[1].from > result.sheets[0].to);
    const img = await loadImage(Buffer.from(result.sheets[0].jpeg, "base64"));
    assert.equal(img.width, GLANCE_LIMITS.columns * GLANCE_LIMITS.tileWidth);
    // Loudness every 0.1 s, loudest inside the burst.
    const rms = result.loudness.rms, loudest = rms.indexOf(Math.max(...rms)) * result.loudness.hopSeconds;
    assert.ok(rms.length >= 195 && rms.length <= 201, `${rms.length} loudness values`);
    assert.ok(loudest >= 12 && loudest < 13.1, `loudest at ${loudest}s`);
    // Long sources take fewer frames per second, never more than 160.
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=320x180:rate=10:duration=200", "-c:v", "libx264", "-preset", "ultrafast", path.join(dir, "long.mp4")]);
    const long = await glance(dir, { clipFilename: "long.mp4", fps: 4 });
    assert.ok(long.frames <= GLANCE_LIMITS.maxFrames + 1 && long.fps < 1, `${long.frames} frames at ${long.fps} fps`);
    await assert.rejects(glance(dir, { clipFilename: "../etc/passwd.mp4" }), /Invalid source filename/);
    await assert.rejects(glance(dir, { clipFilename: "missing.mp4" }), /not on the worker/);
    await fs.writeFile(path.join(dir, "sheet.jpg"), Buffer.from(result.sheets[1].jpeg, "base64"));
    await fs.copyFile(path.join(dir, "sheet.jpg"), "/tmp/shots/glance-sheet.jpg").catch(() => {});
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
