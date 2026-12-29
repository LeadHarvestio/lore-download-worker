import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { longformFetchUrl } from "./links.js";
import { createLongformService, parseScenes, STEPS } from "./service.js";
import { youtubeArgs, youtubeCookieText, youtubeError } from "./youtube.js";

test("links: Drive and Dropbox become direct downloads, YouTube links become a plain watch link", () => {
  assert.equal(longformFetchUrl("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing").url,
    "https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download&confirm=t");
  assert.equal(longformFetchUrl("https://www.dropbox.com/scl/fi/abc/vlog.mp4?rlkey=x&dl=0").url, "https://www.dropbox.com/scl/fi/abc/vlog.mp4?rlkey=x&dl=1");
  assert.equal(longformFetchUrl("https://cdn.example.com/v.mp4").kind, "direct");
  assert.deepEqual(longformFetchUrl("https://youtu.be/7oTBtm1PboE?si=abc"), { url: "https://www.youtube.com/watch?v=7oTBtm1PboE", kind: "youtube" });
  assert.equal(longformFetchUrl("https://m.youtube.com/watch?v=Jp36eV9LIqA&t=5&list=PL1").url, "https://www.youtube.com/watch?v=Jp36eV9LIqA");
  assert.equal(longformFetchUrl("https://www.youtube.com/live/abcdEFGH123").url, "https://www.youtube.com/watch?v=abcdEFGH123");
  assert.match(longformFetchUrl("https://www.youtube.com/@DukeDennis").error, /doesn't point at a video/);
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

test("service: a link is fetched; a web page instead of a video says what to do", async () => {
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
  assert.throws(() => svc.fromLink("https://youtube.com/@someone"), /doesn't point at a video/);
  assert.equal(fs.readdirSync(path.join(dir, "longform")).length, 1);
});

test("service: a YouTube link is downloaded with yt-dlp, and YouTube's refusal says what to do", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-"));
  const { steps } = fakeSteps(dir, new Set());
  let blocked = true;
  const seen = [];
  const ytdlp = async (url, base) => { seen.push(url); if (blocked) throw new Error("ERROR: [youtube] x: Sign in to confirm you're not a bot"); fs.writeFileSync(base + ".mp4", "yt"); };
  const svc = createLongformService({ dir, steps, ytdlp });
  const id = svc.fromLink("https://youtu.be/Jp36eV9LIqA");
  assert.match((await until(svc, id, "failed")).error, /YouTube blocked the render server's download[\s\S]*YOUTUBE_COOKIES/);
  blocked = false; svc.resume(id);
  await until(svc, id, "done");
  assert.equal(fs.readFileSync(svc.videoPath(id), "utf8"), "yt");
  assert.deepEqual(seen, ["https://www.youtube.com/watch?v=Jp36eV9LIqA", "https://www.youtube.com/watch?v=Jp36eV9LIqA"]);
});

test("youtube: 720p MP4 at most, a JS runtime, cookies only when set and removed after", () => {
  const { args, cleanup } = youtubeArgs("https://www.youtube.com/watch?v=x", "/tmp/a/download", { cookies: undefined });
  assert.ok(args.includes("--no-playlist")); assert.ok(args.join(" ").includes("height<=720"));
  assert.ok(!args.includes("--cookies")); cleanup();
  const cookies = youtubeCookieText(".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tabc\n.tiktok.com\tTRUE\t/\tTRUE\t0\tx\ty");
  assert.match(cookies, /youtube\.com/); assert.doesNotMatch(cookies, /tiktok/);
  const signed = youtubeArgs("u", "/tmp/a/download", { cookies });
  const file = signed.args[signed.args.indexOf("--cookies") + 1];
  assert.ok(fs.existsSync(file)); signed.cleanup(); assert.ok(!fs.existsSync(file));
  assert.equal(youtubeCookieText(Buffer.from(".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tabc").toString("base64")).includes("SID"), true);
  assert.match(youtubeError("ERROR: Private video. Sign in if you've been granted access"), /private/);
  assert.match(youtubeError("HTTP Error 429: Too Many Requests", true), /may have expired/);
  // "webpage" or "message" is not an age check (it was read as one).
  const page = youtubeError("WARNING: [youtube] Unable to download webpage: timed out\nERROR: [youtube] Jp36eV9LIqA: Requested format is not available. Use --list-formats", true);
  assert.doesNotMatch(page, /adults/);
  assert.match(page, /^YouTube download failed: ERROR: \[youtube\] Jp36eV9LIqA: Requested format is not available\. Use --list-formats · WARNING: \[youtube\] Unable to download webpage: timed out/);
  assert.deepEqual(args.filter((a, i) => args[i - 1] === "--js-runtimes"), ["deno", "node"]);
  assert.match(youtubeError("ERROR: [youtube] x: Sign in to confirm your age. This video may be inappropriate for some users."), /signed-in adults[\s\S]*YouTube said: ERROR/);
  const bot = youtubeError("ERROR: [youtube] x: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication. See  https://github.com/yt-dlp/yt-dlp/wiki/FAQ for how", false);
  assert.match(bot, /blocked the render server's download/); assert.doesNotMatch(bot, /github\.com/);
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

test("frames: stills at the asked seconds, inside the video, at most 48", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-"));
  const svc = createLongformService({ dir, steps: { async probe(s) { fs.writeFileSync(path.join(dir, "longform", s.id, "probe.json"), JSON.stringify({ duration: 40 })); },
    audio: async () => {}, text: async () => {}, signals: async () => {}, scenes: async () => {} } });
  const id = await svc.fromUpload(fs.createReadStream("/tmp/lf.mp4"), "lf.mp4");
  await until(svc, id, "done");
  const frames = await svc.frames(id, ["1", "20.04", "20", "39", "55", "x"], 320);
  assert.deepEqual(frames.map(f => f.t), [1, 20, 39]);
  assert.ok(frames.every(f => Buffer.from(f.jpeg, "base64").subarray(0, 2).toString("hex") === "ffd8"));
  assert.equal(await svc.frames("0b7c9a8e-1111-4222-8333-944455556666", ["1"]), null);
});

test("cut: a kept pick becomes its own H.264 MP4 of that stretch; out of range and lost copies say so", async () => {
  const { longformCutSource } = await import("./links.js");
  assert.deepEqual(longformCutSource("longform://0B7C9A8E-1111-4222-8333-944455556666?start=12.5&end=30&video=x"), { id: "0b7c9a8e-1111-4222-8333-944455556666", start: 12.5, end: 30 });
  assert.equal(longformCutSource("https://x.com/a"), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-"));
  const svc = createLongformService({ dir, steps: { async probe(s) { fs.writeFileSync(path.join(dir, "longform", s.id, "probe.json"), JSON.stringify({ duration: 40 })); },
    audio: async () => {}, text: async () => {}, signals: async () => {}, scenes: async () => {} } });
  const id = await svc.fromUpload(fs.createReadStream("/tmp/lf.mp4"), "lf.mp4");
  await until(svc, id, "done");
  const out = path.join(dir, "cut.mp4");
  await svc.cut(id, 18, 26, out);
  const { execFileSync } = await import("child_process");
  const info = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_name", "-of", "json", out]).toString());
  assert.ok(Math.abs(Number(info.format.duration) - 8) < .3, info.format.duration);
  assert.equal(info.streams[0].codec_name, "h264");
  await assert.rejects(svc.cut(id, 50, 60, out), /isn.t inside the video/);
  await assert.rejects(svc.cut("0b7c9a8e-1111-4222-8333-944455556666", 1, 5, out), /no longer has this long video/);
});

test("youtube cookies: one kept file yt-dlp can update, seeded again only when YOUTUBE_COOKIES changes", async () => {
  const { youtubeCookieJar, youtubeArgs: args } = await import("./youtube.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yc-"));
  const first = ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tfirst";
  const jar = youtubeCookieJar(dir, first);
  assert.match(fs.readFileSync(jar, "utf8"), /SID\tfirst/);
  assert.equal((fs.statSync(jar).mode & 0o777).toString(8), "600");
  // yt-dlp swaps in YouTube's new cookies after a download: they're kept for the next one.
  fs.writeFileSync(jar, "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\trotated\n");
  assert.equal(youtubeCookieJar(dir, first), jar);
  assert.match(fs.readFileSync(jar, "utf8"), /SID\trotated/);
  // Fresh cookies pasted into Railway replace them.
  youtubeCookieJar(dir, ".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tfresh");
  assert.match(fs.readFileSync(jar, "utf8"), /SID\tfresh/);
  assert.equal(youtubeCookieJar(dir, ""), undefined);
  // The kept file is passed as is and never deleted.
  const a = args("u", "/tmp/x/download", { cookieFile: jar });
  assert.equal(a.args[a.args.indexOf("--cookies") + 1], jar); a.cleanup(); assert.ok(fs.existsSync(jar));
});

test("disk: a full disk stops a YouTube download with a plain message, its pieces are removed, and low space is caught before starting", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-"));
  const { steps } = fakeSteps(dir, new Set());
  let free = 10 * 1024 ** 3, full = true;
  const disk = () => ({ freeBytes: free, totalBytes: 5 * 1024 ** 3 });
  const ytdlp = async (_url, base) => {
    fs.writeFileSync(base + ".f136.mp4.part", "half"); fs.writeFileSync(base + ".f140.m4a", "sound");
    if (full) { free = 1024 ** 2; throw new Error('File "yt_dlp/downloader/common.py", line 480, in download OSError: [Errno 28] No space left on device'); }
    fs.writeFileSync(base + ".mp4", "yt");
  };
  const svc = createLongformService({ dir, steps, ytdlp, disk, minFreeBytes: 2 * 1024 ** 3 });
  const id = svc.fromLink("https://youtu.be/Jp36eV9LIqA");
  const failed = await until(svc, id, "failed");
  assert.match(failed.error, /disk is full: 0\.0 GB free of 5\.0 GB[\s\S]*Done picking/);
  assert.deepEqual(fs.readdirSync(path.join(dir, "longform", id)).filter(f => f.startsWith("download.")), [], "the half download is gone");
  // Still short of room: refused before yt-dlp runs.
  full = false; svc.resume(id);
  assert.match((await until(svc, id, "failed")).error, /disk is full/);
  free = 10 * 1024 ** 3; svc.resume(id);
  const done = await until(svc, id, "done");
  assert.ok(!fs.existsSync(path.join(dir, "longform", id, "audio.wav")), "the scan's sound copy is removed once it's done");
  assert.ok(done.stepsDone.includes("audio"));
  // Conversion failures with no room left read as a full disk too.
  const svc2 = createLongformService({ dir: fs.mkdtempSync(path.join(os.tmpdir(), "lf-")), steps, disk: () => ({ freeBytes: 100, totalBytes: 5 * 1024 ** 3 }),
    minFreeBytes: 0, ytdlp: async () => { throw new Error("ERROR: Postprocessing: Conversion failed!"); } });
  const id2 = svc2.fromLink("https://youtu.be/Jp36eV9LIqA");
  await until(svc2, id2, "failed");
  assert.match(svc2.state(id2).error, /YouTube|Conversion|disk/i);
});

test("disk: the report lists each long video's size, and a sweep removes folders the app no longer has", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-"));
  const { steps } = fakeSteps(dir, new Set());
  const svc = createLongformService({ dir, steps, disk: () => ({ freeBytes: 3, totalBytes: 9 }) });
  const keep = await svc.fromUpload(Readable.from([Buffer.from("keep me")]), "a.mp4");
  const lost = await svc.fromUpload(Readable.from([Buffer.from("orphan")]), "b.mp4");
  await until(svc, keep, "done"); await until(svc, lost, "done");
  const report = svc.disk();
  assert.equal(report.freeBytes, 3); assert.equal(report.totalBytes, 9);
  assert.deepEqual(report.videos.map(v => v.id).sort(), [keep, lost].sort());
  assert.ok(report.videos.find(v => v.id === keep).bytes >= 7);
  assert.deepEqual(svc.sweep([keep]), [], "a folder made in the last hour stays");
  assert.deepEqual(svc.sweep([keep], Date.now() + 2 * 3600_000), [lost]);
  assert.ok(svc.videoPath(keep)); assert.equal(svc.state(lost), null);
});
