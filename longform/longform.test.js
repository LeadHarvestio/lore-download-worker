import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { longformFetchUrl } from "./links.js";
import { createLongformService, parseScenes, STEPS } from "./service.js";

test("links: Drive and Dropbox become direct downloads, YouTube is refused", () => {
  assert.equal(longformFetchUrl("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing").url,
    "https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download&confirm=t");
  assert.equal(longformFetchUrl("https://www.dropbox.com/scl/fi/abc/vlog.mp4?rlkey=x&dl=0").url, "https://www.dropbox.com/scl/fi/abc/vlog.mp4?rlkey=x&dl=1");
  assert.equal(longformFetchUrl("https://cdn.example.com/v.mp4").kind, "direct");
  for (const u of ["https://youtu.be/7oTBtm1PboE", "https://www.youtube.com/watch?v=Jp36eV9LIqA", "https://m.youtube.com/watch?v=x"])
    assert.match(longformFetchUrl(u).error, /YouTube links aren't downloaded/);
  assert.match(longformFetchUrl("ftp://x/y.mp4").error, /Paste/);
  assert.match(longformFetchUrl("https://drive.google.com/drive/folders").error, /doesn't point at a file/);
});

test("scenes: times from ffmpeg showinfo, at least a second apart", () => {
  assert.deepEqual(parseScenes("[Parsed_showinfo_2] n:0 pts:1 pts_time:12.04 x\n n:1 pts_time:12.5 \n pts_time:30.0 "), [12, 30]);
});

const until = async (svc, id, status) => { for (let i = 0; i < 200; i++) { const s = svc.state(id); if (s.status === status) return s; await new Promise(r => setTimeout(r, 5)); } throw new Error("timeout " + JSON.stringify(svc.state(id))); };
function fakeSteps(dir, failOn) {
  const calls = [];
  const steps = Object.fromEntries(STEPS.filter(s => s !== "fetch").map(step => [step, async state => {
    calls.push(step);
    const out = path.join(dir, "longform", state.id, { probe: "probe.json", audio: "audio.wav", text: "text.json", signals: "signals.json", scenes: "scenes.json" }[step]);
    if (fs.existsSync(out)) return;
    if (failOn.has(step)) { failOn.delete(step); throw new Error(`${step} broke`); }
    fs.writeFileSync(out, step === "text" ? JSON.stringify({ segments: [{ start: 1, end: 2, text: "hi" }] }) : "{}");
  }]));
  return { calls, steps };
}

test("service: an upload is scanned one step after another, and a failed step resumes from where it stopped", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-"));
  const { calls, steps } = fakeSteps(dir, new Set(["signals"]));
  const svc = createLongformService({ dir, steps });
  const id = await svc.fromUpload(Readable.from([Buffer.from("video")]), "vlog.mp4");
  const failed = await until(svc, id, "failed");
  assert.equal(failed.step, "signals"); assert.match(failed.error, /signals broke/);
  assert.deepEqual(failed.stepsDone, ["fetch", "probe", "audio", "text"]);
  svc.resume(id);
  const done = await until(svc, id, "done");
  assert.deepEqual(done.stepsDone, STEPS);
  assert.deepEqual(svc.state(id, true).text.segments, [{ start: 1, end: 2, text: "hi" }]);
  assert.equal(svc.state(id).source.name, "vlog.mp4");
  assert.ok(svc.videoPath(id));
  assert.equal(svc.remove(id), true); assert.equal(svc.state(id), null);
});

test("service: videos wait their turn, one at a time", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-"));
  let active = 0, most = 0;
  const { steps } = fakeSteps(dir, new Set());
  const slow = { ...steps, async probe(state) { active++; most = Math.max(most, active); await new Promise(r => setTimeout(r, 20)); active--; return steps.probe(state); } };
  const svc = createLongformService({ dir, steps: slow });
  const ids = await Promise.all([1, 2, 3].map(n => svc.fromUpload(Readable.from([Buffer.from("v" + n)]), `v${n}.mp4`)));
  for (const id of ids) await until(svc, id, "done");
  assert.equal(most, 1);
});

test("service: a link is fetched; a web page instead of a video says what to do; YouTube is refused before anything is saved", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-"));
  const { steps } = fakeSteps(dir, new Set());
  let page = true;
  const fetchImpl = async () => page ? new Response("<html>", { headers: { "content-type": "text/html" } })
    : new Response("videobytes", { headers: { "content-type": "video/mp4" } });
  const svc = createLongformService({ dir, fetchImpl, steps });
  const id = svc.fromLink("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view");
  assert.match((await until(svc, id, "failed")).error, /opened a web page/);
  page = false; svc.resume(id);
  await until(svc, id, "done");
  assert.equal(fs.readFileSync(svc.videoPath(id), "utf8"), "videobytes");
  assert.throws(() => svc.fromLink("https://youtu.be/abc"), /YouTube/);
  assert.equal(fs.readdirSync(path.join(dir, "longform")).length, 1);
});

test("service: after a restart, unfinished videos carry on", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-"));
  const id = "0b7c9a8e-1111-4222-8333-944455556666", folder = path.join(dir, "longform", id);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "video.mp4"), "v");
  fs.writeFileSync(path.join(folder, "state.json"), JSON.stringify({ id, status: "running", step: "audio", source: { kind: "upload" } }));
  const { calls, steps } = fakeSteps(dir, new Set());
  const svc = createLongformService({ dir, steps });
  await until(svc, id, "done");
  assert.ok(calls.includes("audio"));
});
