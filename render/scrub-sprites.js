import fs from "node:fs/promises";
import { createReadStream, mkdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const validName = name => typeof name === "string" && /^[A-Za-z0-9._-]{1,180}\.(mp4|mov|m4v|webm)$/i.test(name);
const failure = (message, status = 400) => Object.assign(new Error(message), { status });
export function spriteGeometry(width, height, rotation = 0) {
  if (![width, height, rotation].every(Number.isFinite) || width < 1 || height < 1) throw failure("Invalid source geometry.");
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width];
  const scale = Math.min(180 / width, 2048 / height);
  const tileWidth = Math.max(2, Math.floor(width * scale / 2) * 2);
  const tileHeight = Math.max(2, Math.floor(height * scale / 2) * 2);
  const columns = Math.floor(2048 / tileWidth), rows = Math.floor(2048 / tileHeight);
  return { tileWidth, tileHeight, columns, rows, capacity: columns * rows };
}
function hash(value) { return crypto.createHash("sha256").update(value).digest("hex"); }
async function fingerprint(file) {
  const digest = crypto.createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}
async function exists(file) { try { await fs.access(file); return true; } catch { return false; } }
async function encodeSheets(file, directory, geometry, rate, timeoutMs) {
  const { tileWidth, tileHeight, columns, rows, capacity } = geometry;
  const times = [];
  await new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "info", "-y", "-threads", "1", "-i", file,
      "-an", "-sn", "-dn", "-filter_threads", "1", "-vf",
      `setpts=PTS-STARTPTS,fps=fps=${rate}:start_time=0,scale=${tileWidth}:${tileHeight},setsar=1,showinfo,tile=${columns}x${rows}:nb_frames=${capacity}`,
      "-fps_mode", "vfr", "-q:v", "7", "-threads", "1", path.join(directory, "sheet-%04d.jpg")],
    { stdio: ["ignore", "ignore", "pipe"] });
    let pending = "", tail = "", finished = false, exceeded = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const finish = error => {
      if (finished) return;
      finished = true; clearTimeout(timer); error ? reject(error) : resolve();
    };
    child.stderr.on("data", chunk => {
      const text = chunk.toString(); tail = (tail + text).slice(-1500); pending += text;
      const lines = pending.split(/\r?\n/); pending = lines.pop().slice(-4096);
      for (const line of lines) {
        const found = /Parsed_showinfo.*\bn:\s*(\d+).*\bpts:\s*(\d+).*\bpts_time:([0-9.e+-]+)/.exec(line);
        if (found) {
          // fps sets a 1/rate timebase. Use its integer PTS instead of the
          // human-readable pts_time, which loses precision on long sources.
          const t = Number(found[2]) / rate;
          times.push(Number(found[1]) === times.length && Number(found[2]) === times.length &&
            Math.abs(t - Number(found[3])) <= .02 ? t : NaN);
        }
      }
      if (times.length > 18001) { exceeded = true; child.kill("SIGKILL"); }
    });
    child.once("error", finish);
    child.once("close", (code, signal) => finish(code === 0 ? null :
      failure(exceeded ? "Scrub source exceeds the frame budget." : signal ? "Scrub preparation exceeded its time budget." :
        `Scrub preparation failed: ${tail.replaceAll(file, "[source]").slice(-450)}`, 503)));
  });
  if (!times.length || times.some((t, i) => !Number.isFinite(t) || t < 0 || i > 0 && t <= times[i - 1]))
    throw failure("Scrub preparation returned invalid frame times.", 503);
  return times;
}

/**
 * Disposable, source-clock JPEGs only. Never downloads, transcribes or renders
 * finals. Only this service's digest directories are eligible for cleanup.
 */
export function createScrubSpriteService({
  downloadDir, directory = path.join(os.tmpdir(), "clip-scrub-sprites-v1"),
  isBusy = () => false, ttlMs = 4 * 60 * 60 * 1000,
  maxBytes = 256 * 1024 * 1024, maxQueued = 16, timeoutMs = 120000,
} = {}) {
  const jobs = new Map(), queue = [], leases = new Map();
  let active = 0, submitting = 0, retryTimer, disposed = false;
  mkdirSync(directory, { recursive: true });
  const ready = Promise.resolve();
  async function source(name) {
    if (!validName(name) || name !== path.basename(name)) throw failure("Provide a downloaded video filename.");
    const root = await fs.realpath(downloadDir);
    const candidate = path.join(root, name);
    let resolved, stat;
    try { resolved = await fs.realpath(candidate); stat = await fs.stat(resolved); }
    catch { throw failure("Downloaded source expired; restore the original and retry.", 404); }
    if (path.dirname(resolved) !== root || !stat.isFile()) throw failure("Source is outside the download directory.");
    return { file: resolved, stamp: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` };
  }
  async function cached(identity) {
    const folder = path.join(directory, identity);
    try {
      const index = JSON.parse(await fs.readFile(path.join(folder, "index.json"), "utf8"));
      if (index.version !== 1 || index.id !== identity || !index.sheets?.length) return null;
      const stat = await fs.stat(folder);
      if (Date.now() - stat.mtimeMs > ttlMs) return null;
      for (const sheet of index.sheets) {
        if (!/^sheet-\d{4,5}\.jpg$/.test(sheet.id) || !await exists(path.join(folder, sheet.id))) return null;
      }
      await fs.utimes(folder, new Date(), new Date());
      return index;
    } catch { return null; }
  }
  async function prune() {
    await ready;
    const entries = [];
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && /^[a-f0-9]{64}\.[a-f0-9-]{36}\.part$/.test(entry.name)) {
        const abandoned = path.join(directory, entry.name);
        const stat = await fs.stat(abandoned).catch(() => null);
        if (stat && Date.now() - stat.mtimeMs > Math.max(ttlMs, timeoutMs * 2))
          await fs.rm(abandoned, { recursive: true, force: true });
        continue;
      }
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const folder = path.join(directory, entry.name), stat = await fs.stat(folder).catch(() => null);
      if (!stat) continue;
      let bytes = 0;
      for (const name of await fs.readdir(folder))
        bytes += (await fs.stat(path.join(folder, name)).catch(() => null))?.size || 0;
      entries.push({ folder, identity: entry.name, used: stat.mtimeMs, bytes });
    }
    let total = entries.reduce((n, entry) => n + entry.bytes, 0);
    for (const entry of entries.sort((a, b) => a.used - b.used)) {
      if (leases.has(entry.identity)) continue;
      if (Date.now() - entry.used <= ttlMs && total <= maxBytes) continue;
      await fs.rm(entry.folder, { recursive: true, force: true }); total -= entry.bytes;
    }
  }
  function publicJob(job) {
    return { jobId: job.id, status: job.status, clipFilename: job.filename,
      ...(job.error ? { error: job.error } : {}), ...(job.index ? { index: job.index } : {}) };
  }
  async function generate(job) {
    await ready;
    const before = await source(job.filename);
    if (before.stamp !== job.stamp) throw failure("Source changed before scrub preparation. Retry with the current original.", 409);
    const sourceFingerprint = await fingerprint(before.file);
    if ((await source(job.filename)).stamp !== job.stamp) throw failure("Source changed while fingerprinting. Retry.", 409);
    const identity = hash(JSON.stringify([1, sourceFingerprint, 180, "10-or-6fps", 7]));
    job.identity = identity;
    const hit = await cached(identity);
    if (hit) return hit;
    const { stdout } = await exec("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries",
      "stream=width,height:stream_tags=rotate:stream_side_data=rotation:format=duration", "-of", "json", before.file],
    { timeout: 15000, maxBuffer: 65536 });
    const probe = JSON.parse(stdout), video = probe.streams?.[0], durationSeconds = Number(probe.format?.duration);
    if (!video || !Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 1800)
      throw failure("Scrub sources must have a video track and last up to 30 minutes.");
    const rate = durationSeconds > 90 ? 6 : 10;
    const geometry = spriteGeometry(Number(video.width), Number(video.height),
      Number(video.side_data_list?.find(item => item.rotation !== undefined)?.rotation ?? video.tags?.rotate ?? 0));
    const temp = path.join(directory, `${identity}.${crypto.randomUUID()}.part`);
    await fs.mkdir(temp);
    try {
      const times = await encodeSheets(before.file, temp, geometry, rate, timeoutMs);
      const sheets = (await fs.readdir(temp)).sort().filter(name => /^sheet-\d{4,5}\.jpg$/.test(name));
      if (sheets.length !== Math.ceil(times.length / geometry.capacity)) throw failure("Incomplete scrub sheet output.", 503);
      const sheetInfo = [];
      let bytes = 0;
      for (const id of sheets) {
        const size = (await fs.stat(path.join(temp, id))).size; bytes += size;
        if (size < 4 || size > 8 * 1024 * 1024 || bytes > maxBytes) throw failure("Scrub assets exceed their storage budget.", 503);
        const image = await fs.open(path.join(temp, id));
        try { const signature = Buffer.alloc(2); await image.read(signature, 0, 2, 0); if (signature[0] !== 255 || signature[1] !== 216) throw failure("Invalid scrub JPEG.", 503); }
        finally { await image.close(); }
        sheetInfo.push({ id, width: geometry.columns * geometry.tileWidth, height: geometry.rows * geometry.tileHeight, bytes: size });
      }
      if ((await source(job.filename)).stamp !== job.stamp) throw failure("Source changed during scrub preparation.", 409);
      const index = {
        version: 1, id: identity, sourceFingerprint, timebase: "source", normalizedStart: true,
        timestampMode: "normalized-sampling-pts", durationSeconds, rate,
        tileWidth: geometry.tileWidth, tileHeight: geometry.tileHeight, sheets: sheetInfo,
        frames: times.map((t, i) => ({ t, s: Math.floor(i / geometry.capacity),
          x: i % geometry.columns * geometry.tileWidth,
          y: Math.floor(i % geometry.capacity / geometry.columns) * geometry.tileHeight })),
      };
      await fs.writeFile(path.join(temp, "index.json"), JSON.stringify(index));
      await fs.rm(path.join(directory, identity), { recursive: true, force: true });
      await fs.rename(temp, path.join(directory, identity));
      return index;
    } finally { await fs.rm(temp, { recursive: true, force: true }); }
  }
  function drain() {
    if (disposed || active || !queue.length) return;
    if (isBusy()) {
      if (!retryTimer) retryTimer = setTimeout(() => { retryTimer = undefined; drain(); }, 500);
      retryTimer?.unref(); return;
    }
    const job = queue.shift(); active = 1; job.status = "preparing";
    void generate(job).then(index => { job.index = index; job.status = "ready"; })
      .catch(error => { job.status = "failed"; job.error = String(error.message).slice(0, 500); })
      .finally(async () => { job.completedAt = Date.now(); await prune().catch(() => {}); active = 0; drain(); });
  }
  return {
    get stats() { return { active, queued: queue.length, submitting }; },
    async request(filename, retry = false) {
      submitting++;
      try {
      const input = await source(filename), id = hash(JSON.stringify([filename, input.stamp]));
      const prior = jobs.get(id);
      if (prior && !(retry && prior.status === "failed")) {
        if (prior.status !== "ready" || await cached(prior.identity)) return publicJob(prior);
        if (jobs.get(id) !== prior) return publicJob(jobs.get(id));
        jobs.delete(id);
      }
      if (queue.length >= maxQueued) throw failure("Scrub preparation queue is full. Retry shortly.", 429);
      for (const [key, job] of jobs) if (job.completedAt && Date.now() - job.completedAt > ttlMs) jobs.delete(key);
      if (jobs.size >= 128) {
        const oldest = [...jobs.values()].filter(job => job.completedAt).sort((a, b) => a.completedAt - b.completedAt)[0];
        if (!oldest) throw failure("Scrub preparation is busy. Retry shortly.", 429);
        jobs.delete(oldest.id);
      }
      const job = { id, filename, stamp: input.stamp, status: "queued" };
      jobs.set(id, job); queue.push(job); drain(); return publicJob(job);
      } finally { submitting--; }
    },
    async get(id) {
      const job = jobs.get(id);
      if (!job) throw failure("Scrub job expired. Request preparation again.", 404);
      if ((await source(job.filename)).stamp !== job.stamp) throw failure("Scrub source version changed. Request preparation again.", 409);
      if (job.status === "ready" && !await cached(job.identity)) throw failure("Scrub cache expired. Request preparation again.", 404);
      return publicJob(job);
    },
    async acquireSheet(id, name) {
      const job = jobs.get(id);
      if (!job || job.status !== "ready" || !job.index.sheets.some(sheet => sheet.id === name))
        throw failure("Scrub sheet was not found.", 404);
      if ((await source(job.filename)).stamp !== job.stamp) throw failure("Scrub source version changed. Request preparation again.", 409);
      const folder = path.join(directory, job.identity);
      leases.set(job.identity, (leases.get(job.identity) || 0) + 1);
      let released = false;
      const release = () => { if (released) return; released = true; const count = leases.get(job.identity) - 1; count ? leases.set(job.identity, count) : leases.delete(job.identity); };
      try {
        const file = path.join(folder, name);
        if (!await exists(file)) throw failure("Scrub sheet expired. Request preparation again.", 404);
        await fs.utimes(folder, new Date(), new Date());
        return { file, release };
      } catch (error) { release(); throw error; }
    },
    prune,
    dispose() { disposed = true; clearTimeout(retryTimer); },
  };
}
