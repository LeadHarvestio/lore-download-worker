/**
 * A cut whose last piece ends a little past the downloaded file (up to `tolerance` seconds) is trimmed to the file
 * instead of refused. The app plans against the stored length, which is rounded up to a whole second and can be
 * longer than the file by a fraction of a second; the owner's renders failed with "A source segment extends beyond
 * the original video." A cut further past the end is left alone (and still refused by validation).
 */
export function clampSourceEditToDuration(edit, duration, tolerance = 2) {
  if (!edit || !Array.isArray(edit.segments) || !Number.isFinite(duration) || duration <= 0) return edit;
  const end = Math.max(...edit.segments.map(s => Number(s?.srcEnd) || 0));
  if (end <= duration + .001 || end - duration > tolerance) return edit;
  const segments = edit.segments
    .filter(s => Number(s?.srcStart) < duration - .05)
    .map(s => s.srcEnd > duration ? { ...s, srcEnd: Math.floor(duration * 1000) / 1000 } : s);
  return segments.length ? { ...edit, segments } : edit;
}
