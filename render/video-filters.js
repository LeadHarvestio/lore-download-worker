// Curated native looks, not proprietary CapCut presets. No-op by default.
// [brightness, contrast, saturation, sharpness, warmth, tint, fade]. tint: more red and less blue contrast (orange
// highlights, teal shadows); fade lifts the blacks. Same table and math as the app's shared/video-filters.ts.
export const VIDEO_FILTER_PRESETS = {
  none: [0, 1, 1, 0, 0, 0, 0], clean: [.01, 1.07, 1.04, .35, 0, 0, 0],
  vivid: [0, 1.1, 1.25, .25, 0, 0, 0], punchy: [.015, 1.14, 1.35, .3, .01, 0, 0],
  warm: [.01, 1.04, 1.08, 0, .06, 0, 0], cool: [0, 1.06, 1.03, 0, -.06, 0, 0],
  cinematic: [-.015, 1.16, .85, .15, .02, 0, 0], tealOrange: [0, 1.08, 1.12, .15, .015, .12, 0],
  moody: [-.02, .92, .8, 0, .02, .04, .07], mono: [0, 1.1, 0, .2, 0, 0, 0],
  noir: [-.01, 1.35, 0, .3, 0, 0, 0],
};
export function videoFilterSettings(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("videoFilter must be an object.");
  const result = { preset: "none", strength: 1, brightness: 0, contrast: 1, saturation: 1, sharpness: 0 };
  const bounds = { strength: [0, 1], brightness: [-.2, .2], contrast: [.5, 1.5], saturation: [0, 2], sharpness: [0, 1] };
  for (const [key, val] of Object.entries(value)) {
    if (key === "preset") {
      if (typeof val !== "string" || !Object.hasOwn(VIDEO_FILTER_PRESETS, val)) throw new Error("Unknown video filter preset.");
    } else if (!bounds[key] || typeof val !== "number" || !Number.isFinite(val) || val < bounds[key][0] || val > bounds[key][1]) {
      throw new Error(`Invalid video filter setting: ${key}`);
    }
    result[key] = val;
  }
  return result;
}
export function sourceVideoFilter(value = {}) {
  const p = videoFilterSettings(value), [b, c, s, sharp, warm, tintBase, fadeBase] = VIDEO_FILTER_PRESETS[p.preset], a = p.strength;
  const tint = tintBase * a || 0, fade = fadeBase * a || 0;
  const brightness = b * a + p.brightness, contrast = (1 + (c - 1) * a) * p.contrast;
  const saturation = (1 + (s - 1) * a) * p.saturation, sharpness = sharp * a + p.sharpness;
  if (brightness === 0 && contrast === 1 && saturation === 1 && !(warm * a) && !sharpness && !tint && !fade) return "";
  // Version 2, shared with browser WebGL: full-range RGB throughout the look.
  // Brightness is additive, contrast is centered, warmth is a channel offset.
  // Per channel: contrast (red up, blue down by tint), brightness and warmth, then the faded black lift.
  const lut = (offset, k) => fade
    ? `'clip(((val-127.5)*${contrast * (1 + k)}+127.5+${255 * offset})*${1 - fade}+${255 * fade},0,255)'`
    : `'clip((val-127.5)*${contrast * (1 + k)}+127.5+${255 * offset},0,255)'`;
  const filters = ["format=gbrp", `lutrgb=r=${lut(brightness + warm * a, tint)}:g=${lut(brightness, 0)}:b=${lut(brightness - warm * a, -tint)}`];
  if (saturation !== 1) filters.push(...saturationMixers(saturation));
  const amount = Math.round(Math.min(1.5, Math.max(0, sharpness)) * 256);
  if (amount) {
    const matrix = `0 ${-amount} 0 ${-amount} ${256+4*amount} ${-amount} 0 ${-amount} 0`;
    filters.push(`convolution=0m='${matrix}':1m='${matrix}':2m='${matrix}':0rdiv=0.00390625:1rdiv=0.00390625:2rdiv=0.00390625`);
  }
  filters.push("format=yuv420p");
  return filters.join(",") + ",";
}

// FFmpeg's colorchannelmixer refuses any weight outside [-2, 2], which a single mixer passes once saturation is
// above about 2.08 (preset x slider can reach 2.7). Saturation matrices compose by multiplying (S(a)S(b) = S(ab)),
// so a high value is split into equal steps that each stay inside the range.
const SATURATION_STEP_MAX = 2;
export function saturationMixers(saturation) {
  const weights = [.2126, .7152, .0722];
  const keys = [["rr","rg","rb"],["gr","gg","gb"],["br","bg","bb"]];
  const steps = saturation > SATURATION_STEP_MAX ? Math.ceil(Math.log(saturation) / Math.log(SATURATION_STEP_MAX)) : 1;
  const step = steps === 1 ? saturation : saturation ** (1 / steps);
  const mixer = "colorchannelmixer=" + keys.flatMap((row,i) => row.map((key,j) => `${key}=${weights[j]*(1-step)+(i===j?step:0)}`)).join(":");
  return Array(steps).fill(mixer);
}
