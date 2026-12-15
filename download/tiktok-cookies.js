import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * TikTok shows some posts only to signed-in users ("This post may not be comfortable for some audiences. Log in for
 * access."). With TIKTOK_COOKIES set on Railway (a cookies.txt export from a browser signed in to TikTok, pasted as is
 * or base64-encoded), yt-dlp downloads those as that user. The cookies are written to a private temporary file for one
 * download and removed after; they are never logged or sent anywhere but TikTok.
 */
export function tiktokCookieText(value = process.env.TIKTOK_COOKIES) {
  const raw = String(value || "").trim();
  if (!raw) return undefined;
  const text = looksLikeCookies(raw) ? raw : (() => {
    try { return Buffer.from(raw, "base64").toString("utf8").trim(); } catch { return ""; }
  })();
  if (!looksLikeCookies(text)) return undefined;
  // Netscape cookies.txt lines are tab-separated: domain, flag, path, secure, expiry, name, value.
  const lines = text.split(/\r?\n/).filter(line => line && (!line.startsWith("#") || line.startsWith("#HttpOnly_")));
  const tiktok = lines.filter(line => /^(#HttpOnly_)?\.?([a-z0-9-]+\.)*tiktok\.com\t/i.test(line));
  if (!tiktok.length) return undefined;
  return ["# Netscape HTTP Cookie File", ...tiktok].join("\n") + "\n";
}
function looksLikeCookies(text) {
  return /(^|\n)(#HttpOnly_)?\.?([a-z0-9-]+\.)*tiktok\.com\t/i.test(text);
}

/** yt-dlp arguments for one TikTok download, and a cleanup to call afterwards (always). */
export function tiktokCookieArgs(value = process.env.TIKTOK_COOKIES, dir = os.tmpdir()) {
  const text = tiktokCookieText(value);
  if (!text) return { args: [], cleanup: () => {} };
  const file = path.join(dir, `tiktok-cookies-${randomUUID()}.txt`);
  fs.writeFileSync(file, text, { mode: 0o600 });
  return { args: ["--cookies", file], cleanup: () => { try { fs.unlinkSync(file); } catch {} } };
}

/** A plainer message for TikTok's "log in" refusal, with what to do about it. */
export function tiktokLoginHint(message, cookiesSet = Boolean(tiktokCookieText())) {
  if (!/log in for access|login required|comfortable for some audiences|age[- ]restricted/i.test(message)) return message;
  return (cookiesSet
    ? "TikTok only shows this post to signed-in users and refused the saved TikTok sign-in (TIKTOK_COOKIES may have expired: export fresh cookies)."
    : "TikTok only shows this post to signed-in users (age-restricted or sensitive). Add TIKTOK_COOKIES to the render server on Railway to download these, or upload the MP4 here.")
    + " " + message;
}
