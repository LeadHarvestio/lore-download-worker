// Glow (the app's Look → Glow): the bright parts of the picture, blurred, screened over it. Applied to the footage and
// its effects before the headline and captions, so text stays crisp. Same numbers as the app's shared/video-filters.ts
// GLOW (threshold 140, gain 1.6, blur sigma 18 at 1080 wide, at most 60 % opacity); off unless set.
export const GLOW = { threshold: 140, gain: 1.6, sigmaAt1080: 18, maxOpacity: .6 };
export function glowSettings(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => key !== "strength") ||
    typeof value.strength !== "number" || !Number.isFinite(value.strength) || value.strength < 0 || value.strength > 1)
    throw new Error("glow must be { strength: 0–1 }.");
  return { strength: value.strength };
}
/** The filter from [input] to [output], or "" when glow is off. The blur runs at quarter size (same look, cheaper). */
export function glowFilter(input, output, glow, width, height) {
  const opacity = Math.max(0, Math.min(1, glow?.strength ?? 0)) * GLOW.maxOpacity;
  if (!opacity) return "";
  const lut = `'clip((val-${GLOW.threshold})*${GLOW.gain},0,255)'`;
  const sigma = +(GLOW.sigmaAt1080 * width / 1080 / 4).toFixed(2);
  return `[${input}]format=gbrp,split=2[glowbase][glowsrc];` +
    `[glowsrc]scale=trunc(iw/8)*2:trunc(ih/8)*2,lutrgb=r=${lut}:g=${lut}:b=${lut},gblur=sigma=${sigma},scale=${width}:${height},format=gbrp[glowsoft];` +
    `[glowbase][glowsoft]blend=all_mode=screen:all_opacity=${opacity.toFixed(4)},format=yuv420p[${output}]`;
}
