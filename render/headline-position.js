/** Shared native-overlay X position. Missing xPct keeps legacy centering. */
export function headlineOverlayX(headline, width, imageWidth) {
  if (headline.xPct !== undefined && (!Number.isFinite(headline.xPct) || headline.xPct < 0 || headline.xPct > 100))
    throw new Error("Headline horizontal position must be between 0 and 100.");
  if (headline.coverBox) return Math.max(0, Math.min(width - imageWidth, width * headline.coverBox.xPct / 100 - imageWidth / 2));
  return headline.xPct === undefined ? (width - imageWidth) / 2 : width * headline.xPct / 100 - imageWidth / 2;
}
