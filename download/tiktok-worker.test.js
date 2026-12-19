import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { downloadErrorMessage } from "./errors.js";
import { tiktokLoginHint } from "./tiktok-cookies.js";
import { sectionDownloadPlan, downloadTimeoutMessage } from "./section-download.js";

const source = fs.readFileSync(new URL("../server.js", import.meta.url), "utf8");
const start = source.indexOf("async function downloadWithYtDlp(");
const end = source.indexOf("\nvar PORT =", start);
assert.ok(start >= 0 && end > start, "Find the actual worker downloader, not a test approximation.");
function downloader({ execute, exists = false, resolve = async () => "https://www.tiktok.com/@creator/video/123", cookies = { args: [], cleanup() {} } }) {
  return vm.runInNewContext("(" + source.slice(start, end).trim() + ")", {
    path, URL, DOWNLOAD_DIR: "/tmp/test-downloads", console: { log() {} },
    fs: { existsSync: () => exists }, findOutputFile: () => null,
    resolveTikTokVideoUrl: resolve,
    execFileAsync: execute, downloadErrorMessage, sectionDownloadPlan, downloadTimeoutMessage,
    tiktokCookieArgs: () => cookies, tiktokLoginHint: message => tiktokLoginHint(message, cookies.args.length > 0),
  });
}
test("worker passes the resolved full TikTok URL to the extractor", async () => {
  let passed;
  const run = downloader({ exists: true, execute: async (_binary, args) => { passed = args; return { stdout: "" }; } });
  assert.equal(await run("test", "https://tiktok.com/t/ABC"), "/tmp/test-downloads/test.mp4");
  assert.equal(passed.at(-1), "https://www.tiktok.com/@creator/video/123");
  assert.equal(passed[passed.indexOf("--impersonate") + 1], "chrome");
  assert.match(passed[passed.indexOf("--user-agent") + 1], /Chrome\/140/);
});
test("non-TikTok downloads keep their existing request profile", async () => {
  let passed;
  const run = downloader({ exists: true, resolve: async value => value, execute: async (_binary, args) => { passed = args; return { stdout: "" }; } });
  await run("test", "https://x.com/creator/status/123");
  assert.equal(passed.includes("--impersonate"), false);
  assert.equal(passed.includes("--user-agent"), false);
});
test("generic extractor query identifiers do not leak playback signatures", () => {
  const message = downloadErrorMessage({ stderr: "ERROR: [generic] ?signature=secret&expire=123: HTTP Error 403: Forbidden" });
  assert.match(message, /403/);
  assert.doesNotMatch(message, /signature|secret|expire=123/);
});
test("extractor failures surface useful errors and never accept partial output", async () => {
  const run = downloader({ exists: true, execute: async () => { throw { code: 1, stderr: "ERROR: [TikTok] Unexpected response from webpage request https://example.com/private?token=secret" }; } });
  await assert.rejects(run("test", "https://tiktok.com/t/ABC"), error => {
    assert.match(error.message, /Unexpected response/);
    assert.doesNotMatch(error.message, /secret|Files in dir/);
    return true;
  });
});
test("a successful command without footage never dumps unrelated files", async () => {
  const run = downloader({ execute: async () => ({ stdout: "" }) });
  await assert.rejects(run("test", "https://tiktok.com/t/ABC"), /no playable video file was produced/);
});

test("TikTok sign-in cookies (TIKTOK_COOKIES) are passed to the extractor and removed after, success or not", async () => {
  for (const fails of [false, true]) {
    let passed, cleaned = 0;
    const cookies = { args: ["--cookies", "/tmp/tiktok-cookies-test.txt"], cleanup() { cleaned++; } };
    const run = downloader({ exists: true, cookies, execute: async (_binary, args) => {
      passed = args;
      if (fails) throw Object.assign(new Error("exit"), { code: 1, stderr: "ERROR: [TikTok] 1: This post may not be comfortable for some audiences. Log in for access." });
      return { stdout: "" };
    } });
    if (fails) await assert.rejects(run("test", "https://tiktok.com/t/ABC"), /may have expired/);
    else await run("test", "https://tiktok.com/t/ABC");
    assert.equal(passed[passed.indexOf("--cookies") + 1], "/tmp/tiktok-cookies-test.txt");
    assert.equal(cleaned, 1);
  }
  // Not for other sites.
  let passed;
  const run = downloader({ exists: true, resolve: async value => value, cookies: { args: ["--cookies", "/x"], cleanup() {} }, execute: async (_b, args) => { passed = args; return { stdout: "" }; } });
  await run("test", "https://x.com/creator/status/123");
  assert.equal(passed.includes("--cookies"), false);
});

test("the default 5-minute cap is copied, not re-encoded; only a real start trim re-encodes, with time for its length", async () => {
  let passed, options;
  const run = downloader({ exists: true, resolve: async value => value, execute: async (_binary, args, opts) => { passed = args; options = opts; return { stdout: "" }; } });
  const section = () => passed[passed.indexOf("--download-sections") + 1];
  await run("test", "https://x.com/creator/status/123", undefined, undefined, 300);
  assert.equal(section(), "*0-300");
  assert.equal(passed.includes("--force-keyframes-at-cuts"), false);
  assert.equal(options.timeout, 300000);
  await run("test", "https://x.com/creator/status/123", 0, 90);
  assert.equal(section(), "*0-90");
  assert.equal(passed.includes("--force-keyframes-at-cuts"), false);
  await run("test", "https://x.com/creator/status/123", 30, 60);
  assert.equal(passed.includes("--force-keyframes-at-cuts"), true);
  assert.equal(options.timeout, 300000);
  await run("test", "https://x.com/creator/status/123", 30, 150);
  assert.equal(section(), "*30-150");
  assert.equal(options.timeout, 570000); // capped under the app's 10-minute wait
  await run("test", "https://x.com/creator/status/123");
  assert.equal(passed.includes("--download-sections"), false);
  const killed = downloader({ exists: true, resolve: async value => value, execute: async () => {
    throw { killed: true, signal: "SIGTERM", stderr: "frame= 3206 fps= 12 q=31.0 size= 44288kB time=00:00:52.66 bitrate=6889.3kbits/s speed=0.203x" }; } });
  await assert.rejects(killed("test", "https://x.com/creator/status/123", undefined, undefined, 300), error => {
    assert.match(error.message, /took longer than 5 minutes/);
    assert.doesNotMatch(error.message, /frame=|bitrate/);
    return true;
  });
});
