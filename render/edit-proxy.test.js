import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import express from "express";
import { createEditProxyService } from "./edit-proxy.js";
import { registerEditProxyRoutes } from "./edit-proxy-routes.js";
const exec = promisify(execFile);
let root, template;
const owned = [], services = [];
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "edit-proxy-test-")); template = path.join(root, "synthetic.mp4");
  await exec("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=2.2",
    "-f", "lavfi", "-i", "aevalsrc='if(between(t,0.45,0.55)+between(t,1.45,1.55),0.8*sin(2*PI*700*t),0)':s=48000:d=2.2",
    "-c:v", "libx264", "-threads", "1", "-g", "120", "-bf", "2", "-pix_fmt", "yuv420p", "-c:a", "aac", template]);
});
after(async () => { services.forEach(service => service.dispose()); await fs.rm(root, { recursive: true, force: true }); });
async function harness(options = {}) {
  const home = await fs.mkdtemp(path.join(root, "case-")), downloadDir = path.join(home, "originals"), directory = path.join(home, "derived");
  await fs.mkdir(downloadDir); await fs.copyFile(template, path.join(downloadDir, "source.mp4"));
  const service = createEditProxyService({ downloadDir, directory, ...options });
  services.push(service); owned.push(home);
  return { service, home, directory, downloadDir };
}
async function settle(service, job, wanted = "ready") {
  for (let n = 0; n < 600; n++) {
    const current = await service.get(job.jobId);
    if (current.status === wanted) return current;
    if (current.status === "failed") throw Error(current.error);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error("Timed out waiting for a disposable proxy.");
}
const fileHash = async file => crypto.createHash("sha256").update(await fs.readFile(file)).digest("hex");
async function frame(file, at) {
  const result = await exec("ffmpeg", ["-nostdin", "-v", "error", "-threads", "1", "-i", file,
    "-an", "-filter_threads", "1", "-vf", `select='lte(t,${at + .00001})',scale=32:18`, "-fps_mode", "vfr",
    "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
  { encoding: "buffer", maxBuffer: 1024 * 1024 });
  return result.stdout.subarray(-32 * 18 * 3);
}
async function firstPulse(file) {
  const result = await exec("ffmpeg", ["-nostdin", "-v", "error", "-threads", "1", "-i", file,
    "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"], { encoding: "buffer", maxBuffer: 1024 * 1024 });
  for (let offset = 0; offset + 1920 <= result.stdout.length; offset += 1920) {
    let energy = 0;
    for (let i = 0; i < 480; i++) energy += result.stdout.readFloatLE(offset + i * 4) ** 2;
    if (Math.sqrt(energy / 480) > .1) return offset / 4 / 48000;
  }
  throw Error("Synthetic audio pulse was lost.");
}
test("real proxy has 0.5s keyframes, no B frames, faststart, bounded geometry and source-clock pixels", async () => {
  const { service, directory, downloadDir } = await harness(), source = path.join(downloadDir, "source.mp4"), beforeHash = await fileHash(source);
  const job = await settle(service, await service.request("source.mp4")), file = path.join(directory, job.proxy.id, "preview.mp4");
  assert.equal(job.proxy.width, 540); assert.ok(job.proxy.height <= 1920);
  assert.equal(job.proxy.fps, 30); assert.ok(Math.abs(job.proxy.duration - 2.2) < .04);
  const { stdout } = await exec("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_streams",
    "-show_frames", "-show_entries", "frame=key_frame,best_effort_timestamp_time,pict_type", "-of", "json", file]);
  const data = JSON.parse(stdout), keys = data.frames.filter(frame => frame.key_frame).map(frame => Number(frame.best_effort_timestamp_time));
  assert.equal(data.streams[0].has_b_frames, 0); assert.ok(keys.length >= 5); assert.equal(keys[0], 0);
  for (let i = 1; i < keys.length; i++) assert.ok(keys[i] - keys[i - 1] <= .50001);
  assert.ok(data.frames.every(frame => frame.pict_type !== "B"));
  const bytes = await fs.readFile(file);
  assert.ok(bytes.indexOf("moov") > 0 && bytes.indexOf("moov") < bytes.indexOf("mdat"));
  for (const at of [0, .5, 1, 1.5, 2]) {
    const [original, proxy] = await Promise.all([frame(source, at), frame(file, at)]);
    assert.equal(proxy.length, original.length);
    const error = proxy.reduce((total, value, index) => total + Math.abs(value - original[index]), 0) / proxy.length;
    assert.ok(error < 16, `Source-clock frame ${at}s changed: mean RGB delta ${error}`);
  }
  const [originalPulse, proxyPulse] = await Promise.all([firstPulse(source), firstPulse(file)]);
  assert.ok(Math.abs(originalPulse - proxyPulse) <= 1 / 30, "Proxy audio drifted outside one frame.");
  assert.equal(await fileHash(source), beforeHash);
});
test("content cache is reused across source filenames without re-encoding", async () => {
  const { service, directory, downloadDir } = await harness();
  await fs.copyFile(path.join(downloadDir, "source.mp4"), path.join(downloadDir, "alias.mp4"));
  const first = await settle(service, await service.request("source.mp4")), file = path.join(directory, first.proxy.id, "preview.mp4");
  const before = (await fs.stat(file)).mtimeMs, second = await settle(service, await service.request("alias.mp4"));
  assert.notEqual(first.jobId, second.jobId); assert.equal(first.proxy.id, second.proxy.id); assert.equal((await fs.stat(file)).mtimeMs, before);
});
test("background work waits while foreground queues are busy and bounds queued work", async () => {
  let busy = true;
  const { service, downloadDir } = await harness({ isBusy: () => busy, maxQueued: 1 });
  const jobs = await Promise.all([service.request("source.mp4"), service.request("source.mp4")]);
  assert.equal(jobs[0].jobId, jobs[1].jobId); assert.equal(service.stats.active, 0); assert.equal(service.stats.queued, 1);
  await fs.copyFile(path.join(downloadDir, "source.mp4"), path.join(downloadDir, "other.mp4"));
  await assert.rejects(service.request("other.mp4"), error => error.status === 429);
  busy = false; await settle(service, jobs[0]); assert.equal(service.stats.queued, 0);
});
test("source path traversal, URLs and symlink escapes are rejected", async () => {
  const { service, home, downloadDir } = await harness();
  for (const filename of ["../outside.mp4", "https://example.com/video.mp4", null])
    await assert.rejects(service.request(filename), error => error.status === 400);
  const outside = path.join(home, "outside.mp4"); await fs.copyFile(template, outside);
  await fs.symlink(outside, path.join(downloadDir, "escape.mp4"));
  await assert.rejects(service.request("escape.mp4"), error => error.status === 400);
});
test("leased files survive cleanup; expired derived files are removed without touching originals", async () => {
  const { service, directory, downloadDir } = await harness();
  const job = await settle(service, await service.request("source.mp4")), lease = await service.acquireFile(job.jobId);
  assert.equal(service.stats.inflight, 1);
  await fs.utimes(path.join(directory, job.proxy.id), new Date(0), new Date(0));
  await service.prune(); await fs.access(lease.file);
  lease.release(); lease.release(); assert.equal(service.stats.inflight, 0); await service.prune();
  await assert.rejects(fs.access(lease.file)); await fs.access(path.join(downloadDir, "source.mp4"));
  await assert.rejects(service.get(job.jobId), error => error.status === 404);
});
test("replaced originals invalidate an existing source-bound job", async () => {
  let busy = true;
  const { service, downloadDir } = await harness({ isBusy: () => busy });
  const job = await service.request("source.mp4"), file = path.join(downloadDir, "source.mp4");
  await fs.utimes(file, new Date(), new Date(Date.now() + 2000));
  await assert.rejects(service.get(job.jobId), error => error.status === 409);
  service.dispose(); busy = false;
});
test("HTTP proxy files require bearer auth and support exact byte ranges", async () => {
  const { service } = await harness(), job = await settle(service, await service.request("source.mp4"));
  const app = express(); app.use(express.json({ limit: "1kb" })); let enabled = true;
  registerEditProxyRoutes(app, { service, enabled: () => enabled,
    auth: (req, res, next) => req.headers.authorization === "Bearer fixture-only" ? next() : res.status(401).end() });
  const server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`, headers = { Authorization: "Bearer fixture-only" };
  try {
    assert.equal((await fetch(`${base}/api/edit-proxies/${job.jobId}/preview.mp4`)).status, 401);
    const partial = await fetch(`${base}/api/edit-proxies/${job.jobId}/preview.mp4`, { headers: { ...headers, Range: "bytes=0-31" } });
    assert.equal(partial.status, 206); assert.equal((await partial.arrayBuffer()).byteLength, 32);
    assert.match(partial.headers.get("content-range"), /^bytes 0-31\/\d+$/);
    assert.equal((await fetch(`${base}/api/edit-proxies/bad`, { headers })).status, 400);
    const invalid = await fetch(`${base}/api/edit-proxies`, { method: "POST",
      headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ clipFilename: "source.mp4", url: "https://example.com" }) });
    assert.equal(invalid.status, 400);
    enabled = false; assert.equal((await fetch(`${base}/api/edit-proxies/${job.jobId}`, { headers })).status, 503);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
test("variable-rate source frames retain their source-time identity", async () => {
  const { service, directory, downloadDir } = await harness(), source = path.join(downloadDir, "vfr.mp4");
  await exec("ffmpeg", ["-nostdin", "-v", "error", "-y", "-threads", "1", "-i", template, "-an",
    "-filter_threads", "1", "-vf", "select='not(mod(n,3))+eq(mod(n,3),1)*lt(t,1)'",
    "-fps_mode", "vfr", "-c:v", "libx264", "-threads", "1", source]);
  const job = await settle(service, await service.request("vfr.mp4")), file = path.join(directory, job.proxy.id, "preview.mp4");
  for (const at of [.55, 1.05, 1.55, 1.95]) {
    const [original, proxy] = await Promise.all([frame(source, at), frame(file, at)]);
    const error = proxy.reduce((sum, value, index) => sum + Math.abs(value - original[index]), 0) / proxy.length;
    assert.ok(error < 16, `VFR source frame ${at}s changed: ${error}`);
  }
});
test("cleanup refuses an original-media directory and removes only stale owned partials", async () => {
  const { service, directory, downloadDir, home } = await harness();
  for (const cache of [downloadDir, home, path.join(downloadDir, "derived")])
    assert.throws(() => createEditProxyService({ downloadDir, directory: cache }), /separate from original/);
  const stale = path.join(directory, `${"a".repeat(64)}.partial`), unknown = path.join(directory, "keep-this");
  await fs.mkdir(stale); await fs.writeFile(path.join(stale, "preview.mp4"), "incomplete");
  await fs.utimes(stale, new Date(0), new Date(0)); await fs.mkdir(unknown);
  await service.prune(); await assert.rejects(fs.access(stale)); await fs.access(unknown);
  await fs.access(path.join(downloadDir, "source.mp4"));
});
test("an encoder timeout fails explicitly without changing the original or retaining partial output", async () => {
  const { service, directory, downloadDir } = await harness({ timeoutMs: 1 });
  const source = path.join(downloadDir, "source.mp4"), beforeHash = await fileHash(source);
  const job = await settle(service, await service.request("source.mp4"), "failed");
  assert.match(job.error, /Use Original|use Original/);
  for (let n = 0; n < 100 && service.stats.active; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(service.stats.active, 0); assert.equal(await fileHash(source), beforeHash);
  assert.deepEqual(await fs.readdir(directory), []);
});
