import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * YouTube downloads for long videos, the owner's choice (Dec 27). yt-dlp, at most 720p MP4 (enough to scan and cut
 * Shorts from, and far smaller than 4K). YouTube now needs a JavaScript runtime to read its player: node is in the
 * image, and the challenge solver comes from yt-dlp's GitHub. YouTube often asks cloud servers to sign in ("confirm
 * you're not a bot"); with YOUTUBE_COOKIES set on Railway (a cookies.txt export, as is or base64) yt-dlp signs in
 * with them. They go to a private temporary file for one download and are never logged.
 */
export function youtubeCookieText(value = process.env.YOUTUBE_COOKIES) {
  const raw = String(value || "").trim();
  if (!raw) return undefined;
  const isCookies = t => /(^|\n)(#HttpOnly_)?\.?([a-z0-9-]+\.)*(youtube|google)\.com\t/i.test(t);
  const text = isCookies(raw) ? raw : (() => { try { return Buffer.from(raw, "base64").toString("utf8").trim(); } catch { return ""; } })();
  if (!isCookies(text)) return undefined;
  const lines = text.split(/\r?\n/).filter(l => /^(#HttpOnly_)?\.?([a-z0-9-]+\.)*(youtube|google)\.com\t/i.test(l));
  return lines.length ? ["# Netscape HTTP Cookie File", ...lines].join("\n") + "\n" : undefined;
}

export function youtubeArgs(url, outputBase, { cookies = youtubeCookieText(), dir = os.tmpdir(), maxBytes } = {}) {
  let file;
  const args = ["--no-playlist", "--no-progress", "--newline", "--retries", "5", "--fragment-retries", "10", "--socket-timeout", "30",
    "--js-runtimes", "node", "--remote-components", "ejs:github",
    "-f", "bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[height<=720]+ba/b[height<=720]/b",
    "--merge-output-format", "mp4", "-o", `${outputBase}.%(ext)s`];
  if (maxBytes) args.push("--max-filesize", String(maxBytes));
  if (cookies) { file = path.join(dir, `youtube-cookies-${randomUUID()}.txt`); fs.writeFileSync(file, cookies, { mode: 0o600 }); args.push("--cookies", file); }
  args.push(url);
  return { args, cleanup: () => { if (file) try { fs.unlinkSync(file); } catch {} } };
}

/** yt-dlp's refusal in words the owner can act on. */
export function youtubeError(message, cookiesSet = Boolean(youtubeCookieText())) {
  const m = String(message || "");
  if (/not a bot|sign in to confirm|429|too many requests/i.test(m))
    return cookiesSet
      ? "YouTube blocked the render server's download even with the saved sign-in (YOUTUBE_COOKIES may have expired: export fresh cookies). Use a Drive or Dropbox link meanwhile."
      : "YouTube blocked the render server's download (it asks cloud servers to sign in). Add YOUTUBE_COOKIES to the render server on Railway, or use a Drive or Dropbox link.";
  if (/private video|members-only|join this channel/i.test(m)) return "That YouTube video is private or members-only.";
  if (/age|inappropriate/i.test(m)) return "YouTube only shows that video to signed-in adults. Add YOUTUBE_COOKIES to the render server, or use a Drive link.";
  if (/unavailable|removed|does not exist/i.test(m)) return "YouTube says that video isn't available.";
  if (/larger than max-filesize|File is larger/i.test(m)) return "That video is too big for the render server.";
  return "YouTube download failed: " + m.split("\n").filter(Boolean).slice(-2).join(" ").slice(0, 300);
}
