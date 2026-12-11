import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { faceLabels, glance, shotSheet, GLANCE_LIMITS } from "./glance.js";

/** The pixel at (x, y) of a JPEG, as [r, g, b]. */
async function pixel(jpeg, x, y) {
  const img = await loadImage(Buffer.from(jpeg, "base64"));
  const canvas = createCanvas(img.width, img.height), ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  return [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
}

test("face labels: only well-formed boxes, at most 4000", () => {
  assert.deepEqual(faceLabels([[1, "face-1", .1, .2, .1, .2], [1, "bad id!", .1, .2, .1, .2], [1, "f", .1, .2, 0, .2], "x", [1, "f", .1]]),
    [{ t: 1, id: "face-1", x: .1, y: .2, w: .1, h: .2 }]);
  assert.equal(faceLabels(Array.from({ length: 5000 }, (_, i) => [i / 10, "f", .1, .1, .1, .1])).length, 4000);
  assert.deepEqual(faceLabels(undefined), []);
});

test("glance boxes the faces; the framing check draws what the Short keeps on each shot", { timeout: 120000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "shot-check-test-"));
  try {
    // Mid-gray picture, so the drawn colours stand out.
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=0x808080:s=640x360:rate=25:duration=6",
      "-f", "lavfi", "-i", "sine=frequency=300:duration=6", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", path.join(dir, "clip.mp4")]);
    const faces = [];
    for (let t = 0; t < 6; t += .1) faces.push([Math.round(t * 10) / 10, "face1", .2, .3, .2, .4]);
    const look = await glance(dir, { clipFilename: "clip.mp4", fps: 2, faces });
    const W = GLANCE_LIMITS.tileWidth, H = 180;
    // The first tile has face1's box: its left edge at x = .2 of the tile, in the first face colour (cyan).
    const [r, g, b] = await pixel(look.sheets[0].jpeg, Math.round(.2 * W), Math.round(.5 * H));
    assert.ok(r < 90 && g > 170 && b > 170, `cyan box edge, got ${r},${g},${b}`);
    // Without faces, the same spot is plain gray.
    const plain = await glance(dir, { clipFilename: "clip.mp4", fps: 2 });
    const [pr, pg, pb] = await pixel(plain.sheets[0].jpeg, Math.round(.2 * W), Math.round(.5 * H));
    assert.ok(Math.abs(pr - pg) < 20 && Math.abs(pg - pb) < 20, "gray without faces");

    const sheet = await shotSheet(dir, { clipFilename: "clip.mp4", faces, shots: [
      { t: 1, label: "close-up", boxes: [{ x: .1, y: 0, w: .3, h: 1 }] },
      { t: 3, label: "split", boxes: [{ x: 0, y: 0, w: .4, h: 1 }, { x: .6, y: 0, w: .4, h: 1 }] },
      { t: 5, label: "wide", boxes: [] },
      { t: 99999 }, { t: "x" }] });
    assert.equal(sheet.shots, 3);
    const img = await loadImage(Buffer.from(sheet.jpeg, "base64"));
    assert.equal(img.width, GLANCE_LIMITS.columns * W);
    // Shot 1: inside the kept part stays gray, outside it is dimmed, and its edge is yellow.
    const inside = await pixel(sheet.jpeg, Math.round(.3 * W), 60), outside = await pixel(sheet.jpeg, Math.round(.7 * W), 60);
    assert.ok(inside[0] > 110 && outside[0] < 90, `kept ${inside} vs dimmed ${outside}`);
    const edge = await pixel(sheet.jpeg, Math.round(.4 * W), 60);
    assert.ok(edge[0] > 200 && edge[1] > 180 && edge[2] < 90, `yellow edge, got ${edge}`);
    // Shot 3 (wide) is not dimmed.
    const wide = await pixel(sheet.jpeg, 2 * W + Math.round(.7 * W), 60);
    assert.ok(wide[0] > 110, `wide shot not dimmed, got ${wide}`);
    await assert.rejects(shotSheet(dir, { clipFilename: "clip.mp4", shots: [] }), /No shots/);
    await assert.rejects(shotSheet(dir, { clipFilename: "../x.mp4", shots: [{ t: 1 }] }), /Invalid source/);
    await assert.rejects(shotSheet(dir, { clipFilename: "gone.mp4", shots: [{ t: 1 }] }), e => e.status === 404);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
