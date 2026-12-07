import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { loadImage } from "@napi-rs/canvas";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
test("assembled authenticated worker: scrub queue, source version, real sheets and restart recovery", { timeout: 60000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "scrub-http-")), downloads = path.join(directory, "downloads");
  await fs.mkdir(downloads);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-filter_threads", "1", "-f", "lavfi", "-i",
    "testsrc2=s=160x284:r=30:d=2.3", "-threads", "1", "-c:v", "libx264", "-preset", "ultrafast", path.join(downloads, "fixture.mp4")]);
  let child, root;
  const headers = { Authorization: "Bearer disposable-scrub-test", "Content-Type": "application/json" };
  const request = async (url, options = {}) => fetch(root + url, { ...options, headers: { ...headers, ...options.headers } });
  async function start() {
    child = spawn(process.execPath, [fileURLToPath(new URL("../server.js", import.meta.url))], {
      env: { ...process.env, PORT: "0", API_KEY: "disposable-scrub-test", DOWNLOAD_DIR: downloads,
        SCRUB_SPRITE_DIR: path.join(directory, "cache"), EDIT_PROXY_DIR: path.join(directory, "proxies"), ENABLE_FACE_TRACKING: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = ""; child.stdout.on("data", text => { output += text; }); child.stderr.on("data", text => { output += text; });
    const deadline = Date.now() + 15000;
    while (!/running on port (\d+)/.test(output) && Date.now() < deadline && child.exitCode === null) await wait(30);
    const match = /running on port (\d+)/.exec(output); assert(match, output);
    root = `http://127.0.0.1:${match[1]}`;
  }
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const process = child;
    await new Promise(resolve => { process.once("exit", resolve); process.kill("SIGTERM"); });
  }
  async function prepare() {
    const response = await request("/api/scrub-sprites", { method: "POST", body: JSON.stringify({ clipFilename: "fixture.mp4" }) });
    assert([200, 202].includes(response.status)); let job = await response.json();
    const deadline = Date.now() + 20000;
    while (job.status !== "ready" && job.status !== "failed" && Date.now() < deadline) {
      await wait(30); const result = await request(`/api/scrub-sprites/${job.jobId}`); assert.equal(result.status, 200); job = await result.json();
    }
    assert.equal(job.status, "ready", JSON.stringify(job)); return job;
  }
  async function prepareProxy() {
    const response = await request("/api/edit-proxies", { method: "POST", body: JSON.stringify({ clipFilename: "fixture.mp4" }) });
    assert([200, 202].includes(response.status)); let job = await response.json();
    const deadline = Date.now() + 20000;
    while (!["ready", "failed"].includes(job.status) && Date.now() < deadline) {
      await wait(30); const result = await request(`/api/edit-proxies/${job.jobId}`); assert.equal(result.status, 200); job = await result.json();
    }
    assert.equal(job.status, "ready", JSON.stringify(job)); return job;
  }
  try {
    await start();
    assert.equal((await fetch(root + "/api/runtime/queues")).status, 401);
    assert.equal((await fetch(root + "/api/scrub-sprites", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
    const catalog = await (await request("/api/styles")).json();
    assert.equal(catalog.capabilities.scrubSprites, 1); assert.equal(catalog.capabilities.headlinePosition, 1);
    const initial = await (await request("/api/runtime/queues")).json();
    assert.equal(initial.idle, true);
    assert.deepEqual(Object.keys(initial.queues).sort(), ["downloads", "renders", "faces", "thumbnails", "previews", "audioSamples", "scrubSprites", "editProxies"].sort());
    assert.equal(catalog.capabilities.editProxy, 1);
    for (const body of [{ clipFilename: "../fixture.mp4" }, { clipFilename: "https://example.com/clip.mp4" }, { clipFilename: "fixture.mp4", retry: "yes" }])
      assert.equal((await request("/api/scrub-sprites", { method: "POST", body: JSON.stringify(body) })).status, 400);
    const job = await prepare();
    const url = `/api/scrub-sprites/${job.jobId}/sheets/${job.index.sheets[0].id}`;
    assert.equal((await fetch(root + url)).status, 401);
    const response = await request(url); assert.equal(response.status, 200); assert.match(response.headers.get("content-type"), /image\/jpeg/);
    const bytes = Buffer.from(await response.arrayBuffer()), image = await loadImage(bytes);
    assert(image.width <= 2048 && image.height <= 2048);
    assert.equal(image.width, job.index.sheets[0].width); assert.equal(image.height, job.index.sheets[0].height);
    assert.equal((await request(`/api/scrub-sprites/${job.jobId}/sheets/unknown.jpg`)).status, 404);
    const proxy = await prepareProxy(), proxyUrl = `/api/edit-proxies/${proxy.jobId}/preview.mp4`;
    assert.equal(proxy.proxy.width, 160, "Do not upscale small originals");
    assert.equal((await fetch(root + proxyUrl)).status, 401);
    const range = await request(proxyUrl, { headers: { Range: "bytes=0-63" } });
    assert.equal(range.status, 206); assert.equal((await range.arrayBuffer()).byteLength, 64);
    assert.equal((await (await request("/api/runtime/queues")).json()).idle, true);
    await stop(); await start();
    assert.equal((await request(`/api/scrub-sprites/${job.jobId}`)).status, 404, "In-memory jobs expire across worker restarts");
    const recovered = await prepare();
    assert.equal(recovered.index.id, job.index.id); assert.deepEqual(recovered.index.frames, job.index.frames);
    assert.equal((await request(`/api/edit-proxies/${proxy.jobId}`)).status, 404);
    assert.equal((await prepareProxy()).proxy.id, proxy.proxy.id, "Restart reuses validated proxy content");
    // A rewritten source must never receive an old index merely because its
    // disposable worker filename was reused.
    const future = new Date(Date.now() + 2000); await fs.utimes(path.join(downloads, "fixture.mp4"), future, future);
    assert.equal((await request(`/api/scrub-sprites/${recovered.jobId}`)).status, 409);
    assert.equal((await request(`/api/scrub-sprites/${recovered.jobId}/sheets/${recovered.index.sheets[0].id}`)).status, 409);
    assert.equal((await request(proxyUrl)).status, 409);
  } finally { await stop(); await fs.rm(directory, { recursive: true, force: true }); }
});
