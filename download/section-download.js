// Every download is capped to its first maxDuration seconds (300 by default). That cap used to be passed with
// --force-keyframes-at-cuts, which makes yt-dlp's FFmpeg re-encode the whole post (no "-c copy") on two threads:
// at 0.2-0.4x real time, any post over about a minute outlived the 5-minute limit and was killed partway, leaving
// only FFmpeg's progress log as the error. A cut from 0 starts on a keyframe anyway, so it is copied, not encoded;
// it may end a moment past the cap at the next keyframe. Only a cut with a real start (startTrim) re-encodes, and
// it gets time for its length.
const MIN_TIMEOUT_MS = 300_000;
// The app stops waiting on an active download after 10 minutes; finish first so its plain error is what shows.
const MAX_TIMEOUT_MS = 570_000;

export function sectionDownloadPlan(startTrim, endTrim, maxDuration) {
  if (startTrim !== undefined && endTrim !== undefined && endTrim > startTrim) {
    const seconds = endTrim - startTrim;
    if (startTrim > 0) return { sectionArgs: ["--download-sections", "*" + startTrim + "-" + endTrim, "--force-keyframes-at-cuts"],
      // Budget for the slowest encode seen (about 0.2x) plus the time to fetch the post and start.
      timeoutMs: Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round((120 + seconds * 6) * 1000))), seconds, encodes: true };
    return { sectionArgs: ["--download-sections", "*0-" + endTrim], timeoutMs: MIN_TIMEOUT_MS, seconds, encodes: false };
  }
  if (maxDuration && maxDuration < 600) return { sectionArgs: ["--download-sections", "*0-" + maxDuration], timeoutMs: MIN_TIMEOUT_MS, seconds: maxDuration, encodes: false };
  return { sectionArgs: [], timeoutMs: MIN_TIMEOUT_MS, seconds: null, encodes: false };
}

// execFile's timeout kills the process (killed: true, SIGTERM). Say so plainly instead of showing FFmpeg's progress log.
export function downloadTimeoutMessage(err, plan) {
  if (!err || !(err.killed || err.signal === "SIGTERM")) return null;
  const minutes = Math.round(plan.timeoutMs / 60000);
  return `The download took longer than ${minutes} minutes and was stopped. Press Download to try again.`;
}
