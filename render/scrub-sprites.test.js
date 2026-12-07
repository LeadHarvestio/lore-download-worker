import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { createScrubSpriteService, spriteGeometry } from "./scrub-sprites.js";

const ffmpeg = args => execFileSync("ffmpeg", ["-hide_banner", "-v", "error", "-nostdin", "-y", "-filter_threads", "1", ...args], { timeout: 30000 });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function done(service, id) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const job = await service.get(id);
    if (job.status === "failed") throw Error(job.error);
    if (job.status === "ready") return job;
    await wait(30);
  }
  throw Error("Synthetic sprite generation timed out.");
}
test("source sprites: real JPEG bytes, time accuracy, orientation, cache, limits and cleanup", { timeout: 90000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scrub-test-")), downloadDir = path.join(root, "sources"), cache = path.join(root, "sprites");
  await fs.mkdir(downloadDir);
  const file = path.join(downloadDir, "source.mp4");
  ffmpeg(["-f", "lavfi", "-i", "nullsrc=s=180x100:r=30:d=2.3,geq=lum='16+N*3':cb=128:cr=128",
    "-threads", "1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", file]);
  const service = createScrubSpriteService({ downloadDir, directory: cache });
  try {
    await t.test("geometry respects rotation and the 2048px sheet ceiling", () => {
      assert.deepEqual(spriteGeometry(1920, 1080), { tileWidth: 180, tileHeight: 100, columns: 11, rows: 20, capacity: 220 });
      assert.equal(spriteGeometry(180, 100, 90).tileHeight, 324);
      assert.throws(() => spriteGeometry(NaN, 100));
    });
    let job;
    await t.test("duplicate submissions coalesce and yield real indexed frame pixels", async () => {
      const requests = await Promise.all(Array.from({ length: 12 }, () => service.request("source.mp4")));
      assert.equal(new Set(requests.map(job => job.jobId)).size, 1);
      assert(service.stats.active <= 1); assert.equal(service.stats.queued, 0);
      job = await done(service, requests[0].jobId);
      assert.equal(job.index.timebase, "source"); assert.equal(job.index.rate, 10);
      assert.equal(job.index.frames.length, 23); assert.equal(job.index.sheets.length, 1);
      const lease = await service.acquireSheet(job.jobId, job.index.sheets[0].id);
      try {
        const bytes = await fs.readFile(lease.file); assert.deepEqual([...bytes.subarray(0, 2)], [255, 216]);
        const image = await loadImage(bytes), canvas = createCanvas(image.width, image.height), context = canvas.getContext("2d");
        context.drawImage(image, 0, 0);
        assert(image.width <= 2048 && image.height <= 2048);
        for (const frame of job.index.frames) {
          assert(frame.x + job.index.tileWidth <= image.width && frame.y + job.index.tileHeight <= image.height);
          const gray = context.getImageData(frame.x + 40, frame.y + 40, 1, 1).data[0];
          const inferredTime = gray * 219 / 255 / 3 / 30;
          assert(Math.abs(inferredTime - frame.t) <= .1, `Decoded pixel time ${inferredTime} differs from ${frame.t}`);
        }
        assert.equal((await service.get(job.jobId)).status, "ready");
      } finally { lease.release(); }
    });
    await t.test("canonical bytes share cached sheets across recovered filenames", async () => {
      await fs.copyFile(file, path.join(downloadDir, "recovered.mp4"));
      const recovered = await done(service, (await service.request("recovered.mp4")).jobId);
      assert.notEqual(recovered.jobId, job.jobId);
      assert.equal(recovered.index.id, job.index.id); assert.deepEqual(recovered.index.frames, job.index.frames);
    });
    await t.test("rotated footage uses displayed orientation", async () => {
      const help = execFileSync("ffmpeg", ["-hide_banner", "-h", "full"], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
      const target = path.join(downloadDir, "rotated.mp4");
      ffmpeg(help.includes("-display_rotation")
        ? ["-display_rotation", "90", "-i", file, "-c", "copy", target]
        : ["-i", file, "-c", "copy", "-metadata:s:v:0", "rotate=90", target]);
      const metadata = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream_side_data=rotation", "-of", "json", target], { encoding: "utf8" }));
      assert.equal(Math.abs(metadata.streams[0].side_data_list?.[0]?.rotation || 0), 90, "The fixture must really contain a display rotation");
      const rotated = await done(service, (await service.request("rotated.mp4")).jobId);
      assert.equal(rotated.index.tileWidth, 180); assert.equal(rotated.index.tileHeight, 324);
      assert(rotated.index.sheets.every(sheet => sheet.width <= 2048 && sheet.height <= 2048));
    });
    await t.test("long sources use 6fps and final partial sheets remain bounded", async () => {
      ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=32x32:r=1:d=91", "-threads", "1", "-c:v", "libx264", "-preset", "ultrafast", path.join(downloadDir, "long.mp4")]);
      const long = await done(service, (await service.request("long.mp4")).jobId);
      assert.equal(long.index.rate, 6); assert.equal(long.index.frames.length, 546);
      assert.equal(long.index.sheets.length, Math.ceil(546 / 121));
      assert(Math.abs(long.index.frames.at(-1).t - (91 - 1 / 6)) < .001);
    });
    await t.test("rejects traversal, symlinks, URLs and unknown sheets", async () => {
      for (const name of ["../source.mp4", "/source.mp4", "https://example.com/a.mp4", ".mp4"])
        await assert.rejects(service.request(name));
      await fs.symlink(file, path.join(root, "external.mp4"));
      await fs.symlink(path.join(root, "external.mp4"), path.join(downloadDir, "escape.mp4"));
      // A symlink resolving back into the source directory is harmless; an
      // actual file outside it is not permitted.
      await fs.copyFile(file, path.join(root, "outside.mp4"));
      await fs.symlink(path.join(root, "outside.mp4"), path.join(downloadDir, "outside.mp4"));
      await assert.rejects(service.request("outside.mp4"), /outside/);
      await assert.rejects(service.acquireSheet(job.jobId, "../index.json"));
    });
    await t.test("missing sheets recover lazily without touching originals", async () => {
      const lease = await service.acquireSheet(job.jobId, job.index.sheets[0].id), sheet = lease.file; lease.release();
      await fs.unlink(sheet);
      await assert.rejects(service.get(job.jobId), /expired/);
      const regenerated = await done(service, (await service.request("source.mp4")).jobId);
      assert.equal(regenerated.index.id, job.index.id); assert((await fs.stat(file)).size > 0);
    });
    await t.test("TTL cleanup removes only owned derived directories", async () => {
      const folder = path.join(cache, job.index.id), old = new Date(Date.now() - 5 * 3600000);
      await fs.utimes(folder, old, old);
      await fs.writeFile(path.join(cache, "unrelated-original.mp4"), "retain");
      await service.prune();
      await assert.rejects(fs.stat(folder));
      assert((await fs.stat(file)).size > 0); assert.equal(await fs.readFile(path.join(cache, "unrelated-original.mp4"), "utf8"), "retain");
    });
    await t.test("bounded deferred queue rejects excess work and never starts paid work", async () => {
      const waiting = createScrubSpriteService({ downloadDir, directory: path.join(root, "queued"), isBusy: () => true, maxQueued: 1 });
      try {
        assert.equal((await waiting.request("source.mp4")).status, "queued");
        await assert.rejects(waiting.request("recovered.mp4"), error => error.status === 429);
        assert.deepEqual(waiting.stats, { active: 0, queued: 1, submitting: 0 });
      } finally { waiting.dispose(); }
    });
  } finally { service.dispose(); await fs.rm(root, { recursive: true, force: true }); }
});
