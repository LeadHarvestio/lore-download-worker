// Where a long video can come from: a Google Drive, Dropbox or direct MP4 link, or a YouTube link (downloaded with yt-dlp).
const YOUTUBE = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i;

/** The URL to fetch the file from, or an error the owner can act on. */
export function longformFetchUrl(raw) {
  let url;
  try { url = new URL(String(raw || "").trim()); } catch { return { error: "Paste a Google Drive, Dropbox or direct MP4 link." }; }
  if (!/^https?:$/.test(url.protocol)) return { error: "Paste a Google Drive, Dropbox or direct MP4 link." };
  const host = url.hostname.toLowerCase();
  if (YOUTUBE.test(host)) {
    const id = host.endsWith("youtu.be") ? url.pathname.slice(1).split("/")[0] : url.searchParams.get("v") || url.pathname.match(/\/(?:shorts|live|embed)\/([\w-]{6,})/)?.[1];
    if (!id || !/^[\w-]{6,20}$/.test(id)) return { error: "That YouTube link doesn't point at a video." };
    return { url: `https://www.youtube.com/watch?v=${id}`, kind: "youtube" };
  }
  if (/(^|\.)drive\.google\.com$|(^|\.)docs\.google\.com$/.test(host)) {
    const id = url.pathname.match(/\/d\/([\w-]{10,})/)?.[1] || url.searchParams.get("id");
    if (!id) return { error: "That Google Drive link doesn't point at a file. Open the file and copy its share link." };
    return { url: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`, kind: "drive" };
  }
  if (/(^|\.)dropbox\.com$/.test(host)) {
    url.searchParams.delete("dl"); url.searchParams.set("dl", "1");
    return { url: url.toString(), kind: "dropbox" };
  }
  return { url: url.toString(), kind: "direct" };
}

/** A kept long-form pick as a download source: longform://<video id>?start=12.5&end=48 (the app's clip download job). */
export function longformCutSource(raw) {
  const m = String(raw || "").match(/^longform:\/\/([0-9a-f-]{36})\?(.+)$/i);
  if (!m) return null;
  const q = new URLSearchParams(m[2]), start = Number(q.get("start")), end = Number(q.get("end"));
  return Number.isFinite(start) && Number.isFinite(end) ? { id: m[1].toLowerCase(), start, end } : null;
}
