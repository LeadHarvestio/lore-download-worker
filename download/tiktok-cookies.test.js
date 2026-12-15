import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tiktokCookieArgs, tiktokCookieText, tiktokLoginHint } from "./tiktok-cookies.js";

const JAR = [
  "# Netscape HTTP Cookie File",
  ".tiktok.com\tTRUE\t/\tTRUE\t1893456000\tsessionid\tabc123",
  "#HttpOnly_.www.tiktok.com\tTRUE\t/\tTRUE\t1893456000\tsid_tt\tdef456",
  ".google.com\tTRUE\t/\tTRUE\t1893456000\tSID\tnot-for-tiktok",
].join("\n");

test("TIKTOK_COOKIES: cookies.txt as is or base64, only TikTok's cookies kept", () => {
  for (const value of [JAR, Buffer.from(JAR).toString("base64")]) {
    const text = tiktokCookieText(value);
    assert.match(text, /^# Netscape HTTP Cookie File\n/);
    assert.match(text, /sessionid\tabc123/); assert.match(text, /sid_tt\tdef456/);
    assert.doesNotMatch(text, /google|not-for-tiktok/);
  }
  for (const value of [undefined, "", "   ", "not cookies", Buffer.from("hello").toString("base64"), ".google.com\tTRUE\t/\tTRUE\t1\tSID\tx"])
    assert.equal(tiktokCookieText(value), undefined);
});

test("each download gets a private cookie file that is removed afterwards", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-cookies-"));
  try {
    const { args, cleanup } = tiktokCookieArgs(JAR, dir);
    assert.equal(args[0], "--cookies");
    const file = args[1];
    assert.equal(path.dirname(file), dir);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(file, "utf8"), /sessionid/);
    cleanup(); cleanup();
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(tiktokCookieArgs(undefined, dir).args, []);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("TikTok's 'log in for access' refusal says what to do", () => {
  const raw = "Downloader exited with code 1. ERROR: [TikTok] 7633110779796999454: This post may not be comfortable for some audiences. Log in for access.";
  assert.match(tiktokLoginHint(raw, false), /^TikTok only shows this post to signed-in users .*Add TIKTOK_COOKIES.*upload the MP4/);
  assert.match(tiktokLoginHint(raw, true), /may have expired/);
  assert.ok(tiktokLoginHint(raw, false).endsWith(raw));
  assert.equal(tiktokLoginHint("ERROR: Unable to download webpage: HTTP Error 404", false), "ERROR: Unable to download webpage: HTTP Error 404");
});
