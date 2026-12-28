import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

/**
 * YouTube downloads for long videos, the owner's choice (Dec 27). yt-dlp, at most 720p MP4 (enough to scan and cut
 * Shorts from, and far smaller than 4K). YouTube now needs a JavaScript runtime to read its player: node is in the
 * image, and the challenge solver comes from yt-dlp's GitHub. YouTube often asks cloud servers to sign in ("confirm
 * you're not a bot"); with YOUTUBE_COOKIES set on Railway (a cookies.txt export, as is or base64) yt-dlp signs in
 * with them. They're never logged.
 *
 * YouTube swaps sign-in cookies as they're used, and yt-dlp writes the new ones back into its cookie file. So the
 * cookies live in one private file on the long-video volume (youtubeCookieJar), which yt-dlp keeps up to date; a
 * temporary copy per download threw the new cookies away, and the next download sent retired ones. The file is
 * seeded from YOUTUBE_COOKIES, and seeded again whenever that variable changes.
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

export function youtubeCookieJar(dir = process.env.LONGFORM_DIR || os.tmpdir(), value = process.env.YOUTUBE_COOKIES) {
  const text = youtubeCookieText(value);
  const jar = path.join(dir, ".youtube-cookies.txt"), seed = path.join(dir, ".youtube-cookies.seed");
  if (!text) return undefined;
  const hash = createHash("sha256").update(text).digest("hex");
  const seeded = (() => { try { return fs.readFileSync(seed, "utf8").trim(); } catch { return ""; } })();
  if (seeded !== hash || !fs.existsSync(jar)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(jar, text, { mode: 0o600 });
    fs.writeFileSync(seed, hash, { mode: 0o600 });
  }
  return jar;
}

export function youtubeArgs(url, outputBase, { cookies, cookieFile, dir = os.tmpdir(), maxBytes } = {}) {
  let file;
  const args = ["--no-playlist", "--no-progress", "--newline", "--retries", "5", "--fragment-retries", "10", "--socket-timeout", "30",
    // Deno is yt-dlp's default runtime (installed in the image); node stays as a fallback. The solver scripts come
    // from yt-dlp's GitHub (the single-file yt-dlp doesn't carry them).
    "--js-runtimes", "deno", "--js-runtimes", "node", "--remote-components", "ejs:github",
    // H.264 first: iPhones and most browsers can't play YouTube's AV1 or VP9 copies, and the owner checks picks on a phone.
    "-f", "bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/b[height<=720][vcodec^=avc1]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[height<=720]+ba/b[height<=720]/b",
    "-S", "vcodec:h264,res:720,acodec:m4a",
    "--merge-output-format", "mp4", "-o", `${outputBase}.%(ext)s`];
  if (maxBytes) args.push("--max-filesize", String(maxBytes));
  // The kept cookie file (yt-dlp updates it in place); a one-off copy only when cookie text is passed in (tests).
  if (cookieFile) args.push("--cookies", cookieFile);
  else if (cookies) { file = path.join(dir, `youtube-cookies-${randomUUID()}.txt`); fs.writeFileSync(file, cookies, { mode: 0o600 }); args.push("--cookies", file); }
  args.push(url);
  return { args, cleanup: () => { if (file) try { fs.unlinkSync(file); } catch {} } };
}

/** The last lines yt-dlp printed, without its advice links (they're long and say the same for every error). */
export function ytdlpDetail(message) {
  const lines = String(message || "").split("\n").map(l => l.replace(/\s*(Also see|See|For more det\w*,? refer to)\s+https?:\/\/\S+.*$/i, "")
    .replace(/\s*For more details.*$/i, "").replace(/\s+/g, " ").trim()).filter(Boolean);
  // The error that stopped it first, then the warning before it (often the cause).
  const errors = lines.filter(l => /^ERROR/i.test(l)), warnings = lines.filter(l => /^WARNING/i.test(l));
  const picked = [errors.at(-1), warnings.at(-1)].filter(Boolean);
  return (picked.length ? picked.join(" · ") : lines.at(-1) || "").slice(0, 320);
}

/** yt-dlp's refusal in words the owner can act on, with YouTube's own reason after it. */
export function youtubeError(message, cookiesSet = Boolean(youtubeCookieText())) {
  const m = String(message || ""), said = ytdlpDetail(m), why = said ? ` (YouTube said: ${said})` : "";
  if (/not a bot|HTTP Error 429|too many requests/i.test(m))
    return (cookiesSet
      ? "YouTube blocked the render server's download even with the saved sign-in (YOUTUBE_COOKIES may have expired: export fresh cookies). Use a Drive or Dropbox link meanwhile."
      : "YouTube blocked the render server's download (it asks cloud servers to sign in). Add YOUTUBE_COOKIES to the render server on Railway, or use a Drive or Dropbox link.") + why;
  if (/private video|members[- ]only|join this channel/i.test(m)) return "That YouTube video is private or members-only." + why;
  if (/age[- ]restricted|confirm your age|inappropriate for some users/i.test(m))
    return (cookiesSet ? "YouTube only shows that video to signed-in adults, and the saved sign-in wasn't accepted for it." : "YouTube only shows that video to signed-in adults. Add YOUTUBE_COOKIES to the render server, or use a Drive link.") + why;
  if (/video unavailable|has been removed|does not exist/i.test(m)) return "YouTube says that video isn't available." + why;
  if (/larger than max-filesize|File is larger/i.test(m)) return "That video is too big for the render server.";
  return "YouTube download failed" + (said ? `: ${said}` : ".");
}
