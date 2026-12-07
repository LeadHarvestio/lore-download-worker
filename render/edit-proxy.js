import fs from "node:fs/promises";
import { createReadStream, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const namePattern = /^[A-Za-z0-9._-]{1,180}\.(mp4|mov|m4v|webm)$/i;
const identityPattern = /^[a-f0-9]{64}$/;
const fail = (message, status = 400) => Object.assign(new Error(message), { status, safe: true });
async function probe(file, signal) {
  const { stdout } = await exec("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe",
    "-show_streams", "-show_format", "-of", "json", file],
  { signal, timeout: 15000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });
  const data = JSON.parse(stdout), video = data.streams?.find(stream => stream.codec_type === "video");
  const duration = Number(data.format?.duration || video?.duration);
  if (!video || !Number.isFinite(duration) || duration <= 0 || duration > 1800 ||
      !Number.isFinite(video.width) || !Number.isFinite(video.height) || video.width < 2 || video.height < 2)
    throw fail("Edit proxy requires a valid video no longer than 30 minutes.");
  return { duration, video, audio: data.streams.some(stream => stream.codec_type === "audio") };
}
async function digest(file, signal) {
  const value = crypto.createHash("sha256");
  for await (const chunk of createReadStream(file, { signal })) value.update(chunk);
  return value.digest("hex");
}
const publicJob = job => ({
  jobId: job.id, clipFilename: job.filename, status: job.status,
  ...(job.proxy ? { proxy: job.proxy } : {}), ...(job.error ? { error: job.error } : {}),
});

/** Disposable preview files only. Original sources and final renders are never modified. */
export function createEditProxyService({
  downloadDir, directory = path.join(os.tmpdir(), "clip-edit-proxies-v1"),
  isBusy = () => false, ttlMs = 4 * 60 * 60 * 1000,
  maxBytes = 512 * 1024 * 1024, maxFileBytes = 128 * 1024 * 1024,
  maxQueued = 16, timeoutMs = 300000,
} = {}) {
  mkdirSync(directory, { recursive: true });
  const root = realpathSync(directory), jobs = new Map(), queue = [], leases = new Map();
  const originalRoot = realpathSync(downloadDir);
  if (root === originalRoot || root.startsWith(originalRoot + path.sep) || originalRoot.startsWith(root + path.sep))
    throw fail("Edit proxy cache must be separate from original media.", 500);
  let active = 0, submitting = 0, timer, disposed = false, controller;
  async function source(filename) {
    if (typeof filename !== "string" || !namePattern.test(filename)) throw fail("Invalid source filename.");
    const inputRoot = await fs.realpath(downloadDir);
    let file, stat;
    try { file = await fs.realpath(path.join(inputRoot, filename)); stat = await fs.stat(file, { bigint: true }); }
    catch { throw fail("Edit proxy source is not cached. Open the source and retry.", 404); }
    if (path.dirname(file) !== inputRoot || !stat.isFile()) throw fail("Invalid source location.");
    return { file, stamp: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` };
  }
  async function cached(id) {
    if (!identityPattern.test(id || "")) return null;
    const folder = path.join(root, id), file = path.join(folder, "preview.mp4");
    try {
      if (await fs.realpath(file) !== file) return null;
      if (Date.now() - (await fs.stat(folder)).mtimeMs > ttlMs) return null;
      const metadataFile = path.join(folder, "proxy.json"), metadataStat = await fs.stat(metadataFile);
      if (await fs.realpath(metadataFile) !== metadataFile) return null;
      if (metadataStat.size > 65536) return null;
      const metadata = JSON.parse(await fs.readFile(metadataFile, "utf8")), stat = await fs.stat(file);
      if (metadata.version !== 1 || metadata.id !== id || metadata.fps !== 30 ||
          !Number.isInteger(metadata.width) || !Number.isInteger(metadata.height) ||
          metadata.width < 2 || metadata.width > 540 || metadata.height < 2 || metadata.height > 1920 ||
          !Number.isFinite(metadata.duration) || !Number.isFinite(metadata.sourceDuration) ||
          metadata.duration <= 0 || Math.abs(metadata.duration - metadata.sourceDuration) > .12 ||
          metadata.bytes !== stat.size || stat.size > Math.min(maxFileBytes, maxBytes)) return null;
      return metadata;
    } catch { return null; }
  }
  async function prune(protectedId) {
    const entries = [];
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}(?:\.partial)?$/.test(entry.name)) continue;
      const folder = path.join(root, entry.name);
      try {
        const stat = await fs.stat(folder), files = await fs.readdir(folder);
        const partial = entry.name.endsWith(".partial");
        if (partial && Date.now() - stat.mtimeMs > timeoutMs * 2) {
          await fs.rm(folder, { recursive: true, force: true }); continue;
        }
        const bytes = (await Promise.all(files.map(name => fs.stat(path.join(folder, name))))).reduce((n, file) => n + file.size, 0);
        entries.push({ id: entry.name, folder, bytes, at: stat.mtimeMs, partial });
      } catch { /* A concurrent lease release or cleanup can remove an expired cache. */ }
    }
    let total = entries.reduce((n, entry) => n + entry.bytes, 0);
    for (const entry of entries.sort((a, b) => a.at - b.at)) {
      if (entry.partial || entry.id === protectedId || leases.has(entry.id)) continue;
      if (Date.now() - entry.at <= ttlMs && total <= maxBytes) continue;
      await fs.rm(entry.folder, { recursive: true, force: true }); total -= entry.bytes;
    }
    return total;
  }
  async function run(job, signal) {
    const input = await source(job.filename), temp = path.join(root, `${job.id}.partial`);
    if (input.stamp !== job.stamp) throw fail("Source changed. Request its edit proxy again.", 409);
    try {
      await prune();
      const fingerprint = await digest(input.file, signal);
      const identity = hash(`edit-proxy-v1:540x1920:30fps:g15:bf0:crf23:aac128:${fingerprint}`);
      let proxy = await cached(identity);
      if (!proxy) {
        const original = await probe(input.file, signal);
        await fs.rm(temp, { recursive: true, force: true }); await fs.mkdir(temp);
        const file = path.join(temp, "preview.mp4");
        const tail = Math.max(1, original.duration - (Number(original.video.duration) || original.duration) + 1 / 30);
        await exec("ffmpeg", ["-nostdin", "-hide_banner", "-v", "error", "-y", "-threads", "1",
          "-protocol_whitelist", "file,pipe", "-i", input.file, "-map", "0:v:0", "-map", "0:a:0?",
          "-map_metadata", "-1", "-sn", "-dn", "-filter_threads", "1", "-vf",
          `tpad=stop_mode=clone:stop_duration=${tail},fps=30,scale=w='min(540,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1`,
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
          "-profile:v", "main", "-g", "15", "-keyint_min", "15", "-sc_threshold", "0", "-bf", "0",
          "-threads", "1", "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
          "-t", String(original.duration), "-fs", String(Math.min(maxFileBytes, maxBytes)),
          "-movflags", "+faststart", file],
        { signal, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });
        const encoded = await probe(file, signal), stat = await fs.stat(file);
        if (Math.abs(encoded.duration - original.duration) > .12 || encoded.video.has_b_frames !== 0 ||
            encoded.video.width > 540 || encoded.video.height > 1920 || stat.size > Math.min(maxFileBytes, maxBytes))
          throw fail("Proxy timing or size validation failed. Use Original.", 422);
        proxy = { version: 1, id: identity, width: encoded.video.width, height: encoded.video.height,
          fps: 30, duration: encoded.duration, sourceDuration: original.duration, bytes: stat.size };
        await fs.writeFile(path.join(temp, "proxy.json"), JSON.stringify(proxy));
        if (leases.has(identity)) throw fail("Preview cache is in use. Retry shortly.", 429);
        await fs.rm(path.join(root, identity), { recursive: true, force: true });
        await fs.rename(temp, path.join(root, identity));
      }
      if ((await source(job.filename)).stamp !== job.stamp) throw fail("Source changed. Request its edit proxy again.", 409);
      await fs.utimes(path.join(root, identity), new Date(), new Date());
      if (await prune(identity) > maxBytes) {
        if (!leases.has(identity)) await fs.rm(path.join(root, identity), { recursive: true, force: true });
        throw fail("Preview cache is full while other previews are in use. Retry shortly.", 429);
      }
      job.proxy = proxy; job.status = "ready";
    } finally { await fs.rm(temp, { recursive: true, force: true }); }
  }
  function drain() {
    if (disposed || active || !queue.length) return;
    if (isBusy()) { clearTimeout(timer); timer = setTimeout(drain, 250); timer.unref?.(); return; }
    const job = queue.shift();
    if (Date.now() - job.queuedAt > 10 * 60 * 1000) {
      job.status = "failed"; job.error = "Proxy preparation waited too long. Use Original or retry."; job.completedAt = Date.now(); drain(); return;
    }
    active = 1; job.status = "preparing"; controller = new AbortController();
    void run(job, controller.signal).catch(error => {
      job.status = "failed"; job.error = error.safe ? error.message : "Could not prepare an edit proxy. Use Original or retry.";
    }).finally(() => { job.completedAt = Date.now(); active = 0; controller = undefined; drain(); });
  }
  return {
    get stats() { return { active, queued: queue.length, submitting,
      inflight: [...leases.values()].reduce((total, count) => total + count, 0) }; },
    async request(filename, retry = false) {
      if (disposed) throw fail("Edit proxy service is closed.", 503);
      if (submitting >= 16) throw fail("Preview preparation is busy. Retry shortly.", 429);
      submitting++;
      try {
        const input = await source(filename), id = hash(`edit-proxy-job-v1:${filename}:${input.stamp}`);
        const prior = jobs.get(id);
        if (prior && !(retry && prior.status === "failed")) {
          if (prior.status !== "ready" || await cached(prior.proxy.id)) return publicJob(prior);
        }
        if (queue.length >= maxQueued) throw fail("Edit proxy queue is full. Retry shortly.", 429);
        for (const [key, job] of jobs) if (job.completedAt && Date.now() - job.completedAt > ttlMs) jobs.delete(key);
        if (jobs.size >= 128) {
          const oldest = [...jobs.values()].filter(job => job.completedAt).sort((a, b) => a.completedAt - b.completedAt)[0];
          if (!oldest) throw fail("Preview preparation is busy. Retry shortly.", 429);
          jobs.delete(oldest.id);
        }
        const job = { id, filename, stamp: input.stamp, status: "queued", queuedAt: Date.now() };
        jobs.set(id, job); queue.push(job); drain(); return publicJob(job);
      } finally { submitting--; }
    },
    async get(id) {
      const job = jobs.get(id);
      if (!job) throw fail("Edit proxy job expired. Request it again.", 404);
      if ((await source(job.filename)).stamp !== job.stamp) throw fail("Source changed. Request its edit proxy again.", 409);
      if (job.status === "ready" && !await cached(job.proxy.id)) throw fail("Edit proxy expired. Request it again.", 404);
      return publicJob(job);
    },
    async acquireFile(id) {
      const job = jobs.get(id);
      if (!job || job.status !== "ready") throw fail("Edit proxy is not ready.", 404);
      // Pin before awaiting validation: cleanup may never unlink a response in flight.
      leases.set(job.proxy.id, (leases.get(job.proxy.id) || 0) + 1);
      let released = false;
      const release = () => { if (released) return; released = true; const count = leases.get(job.proxy.id) - 1;
        count ? leases.set(job.proxy.id, count) : leases.delete(job.proxy.id); };
      try {
        await this.get(id);
        await fs.utimes(path.join(root, job.proxy.id), new Date(), new Date());
        return { file: path.join(root, job.proxy.id, "preview.mp4"), release };
      } catch (error) { release(); throw error; }
    },
    prune: () => prune(),
    dispose() { disposed = true; clearTimeout(timer); controller?.abort(); },
  };
}
