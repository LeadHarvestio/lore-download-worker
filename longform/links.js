// Where a long video can come from. Never YouTube: the owner gives us the file or a shared link to it.
const YOUTUBE = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i;

/** The URL to fetch the file from, or an error the owner can act on. */
export function longformFetchUrl(raw) {
  let url;
  try { url = new URL(String(raw || "").trim()); } catch { return { error: "Paste a Google Drive, Dropbox or direct MP4 link." }; }
  if (!/^https?:$/.test(url.protocol)) return { error: "Paste a Google Drive, Dropbox or direct MP4 link." };
  const host = url.hostname.toLowerCase();
  if (YOUTUBE.test(host)) return { error: "YouTube links aren't downloaded. Upload the MP4, or share it from Google Drive or Dropbox." };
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
