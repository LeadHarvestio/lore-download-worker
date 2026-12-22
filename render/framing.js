import { sourceVideoFilter } from "./video-filters.js";
import { affineTransformSchema, affineFilter } from "./affine-transform.js";
import { z } from "zod";
import { faceTrackingSchema } from "./face-tracking-core.js";
import { trackedLayoutFilter } from "./tracking-framing.js";
const PAN_MIN = -700, PAN_MAX = 800;
// Keep source editing identical between style frames and finished MP4s.
export function sourceSettings(source = {}) {
  if (!source || typeof source !== "object" || Array.isArray(source)) throw new Error("source must be an object.");
  const result = { cropLeftPct: 0, cropRightPct: 0, cropTopPct: 0, cropBottomPct: 0, zoom: 1, muteAudio: false, xPct: 50, yPct: 50 };
  for (const key of Object.keys(source)) {
    if (key === "affine") { result.affine = affineTransformSchema.parse(source.affine); continue; }
    if (key === "tracking") { result.tracking = faceTrackingSchema.parse(source.tracking); continue; }
    // One path per person a close-up follows; pieces pick theirs with followFaceId (see pieceSource).
    if (key === "followTracks") { result.followTracks = z.array(faceTrackingSchema).max(4).parse(source.followTracks); continue; }
    if (!Object.hasOwn(result, key)) throw new Error(`Unknown source setting: ${key}`);
    const value = source[key];
    if (key === "muteAudio") {
      if (typeof value !== "boolean") throw new Error("muteAudio must be a boolean.");
    } else if (typeof value !== "number" || !Number.isFinite(value) ||
      // The picture's centre may pass the frame (-700–800 %) so a wide shot slides edge to edge (widePan).
      value < (key === "zoom" ? 1 : key === "xPct" || key === "yPct" ? PAN_MIN : 0) ||
      value > (key === "zoom" ? 5 : key === "xPct" || key === "yPct" ? PAN_MAX : 40)) {
      throw new Error(`Invalid source setting: ${key}`);
    }
    result[key] = value;
  }
  return result;
}

const even = value => Math.max(2, Math.round(value / 2) * 2);
export function foregroundGeometry(sourceWidth, sourceHeight, width, height, source = {}, layout = "blurfit") {
  const settings = sourceSettings(source);
  const croppedWidth = Math.max(2, Math.floor(sourceWidth * (1 - (settings.cropLeftPct + settings.cropRightPct) / 100) / 2) * 2);
  const croppedHeight = Math.max(2, Math.floor(sourceHeight * (1 - (settings.cropTopPct + settings.cropBottomPct) / 100) / 2) * 2);
  const scale = (layout === "fill" ? Math.max(width / croppedWidth, height / croppedHeight) : Math.min(width / croppedWidth, height / croppedHeight)) * settings.zoom;
  return { croppedWidth, croppedHeight, width: even(croppedWidth * scale), height: even(croppedHeight * scale) };
}

export function layoutFilter(layout, width, height, sourceWidth, sourceHeight, source = {}, videoFilter = {}, previewAt, mask = false, origin = 0) {
  const settings = sourceSettings(source);
  if (settings.tracking?.enabled) return trackedLayoutFilter(layout, width, height, sourceWidth, sourceHeight, settings, videoFilter, previewAt, origin);
  const look = sourceVideoFilter(videoFilter);
  if (layout === "fill") {
    if (settings.affine || mask || settings.zoom !== 1 || settings.cropLeftPct || settings.cropRightPct || settings.cropTopPct || settings.cropBottomPct) {
      const geometry = foregroundGeometry(sourceWidth, sourceHeight, width, height, settings, "fill");
      const x = Math.floor(sourceWidth * settings.cropLeftPct / 100 / 2) * 2;
      const y = Math.floor(sourceHeight * settings.cropTopPct / 100 / 2) * 2;
      return `color=c=black:s=${width}x${height}:r=30[canvas];[0:v]fps=30,crop=${geometry.croppedWidth}:${geometry.croppedHeight}:${x}:${y},${look}scale=${geometry.width}:${geometry.height},setsar=1${affineFilter(settings.affine)}[fg];[canvas][fg]overlay=x=W*${settings.xPct / 100}-w/2:y=H*${settings.yPct / 100}-h/2:shortest=1[base]`;
    }
    if (settings.xPct === 50 && settings.yPct === 50) return `[0:v]fps=30,${look}scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1[base]`;
    return `color=c=black:s=${width}x${height}:r=30[canvas];[0:v]fps=30,${look}scale=${width}:${height}:force_original_aspect_ratio=increase,setsar=1[fg];[canvas][fg]overlay=x=W*${settings.xPct / 100}-w/2:y=H*${settings.yPct / 100}-h/2:shortest=1[base]`;
  }
  const geometry = foregroundGeometry(sourceWidth, sourceHeight, width, height, settings);
  const cropped = ["cropLeftPct", "cropRightPct", "cropTopPct", "cropBottomPct"].some(key => settings[key] !== 0);
  const crop = cropped ? `crop=w=${geometry.croppedWidth}:h=${geometry.croppedHeight}:x=${Math.floor(sourceWidth * settings.cropLeftPct / 100 / 2) * 2}:y=${Math.floor(sourceHeight * settings.cropTopPct / 100 / 2) * 2},` : "";
  if (mask) return `color=c=black:s=${width}x${height}:r=30[bg];[0:v]fps=30,${crop}scale=${geometry.width}:${geometry.height},setsar=1${affineFilter(settings.affine)}[fg];[bg][fg]overlay=x=W*${settings.xPct / 100}-w/2:y=H*${settings.yPct / 100}-h/2:shortest=1[base]`;
  return [
    `[0:v]fps=30,${crop}split=2[va][vb]`,
    `[va]scale=${even(width / 4)}:${even(height / 4)}:force_original_aspect_ratio=increase,crop=${even(width / 4)}:${even(height / 4)},boxblur=${Math.round(10 * width / 1080)}:6,eq=brightness=-0.12:saturation=1.1,scale=${width}:${height}[bg]`,
    `[vb]${look}scale=${geometry.width}:${geometry.height},setsar=1${affineFilter(settings.affine)}[fg]`,
    `[bg][fg]overlay=x=W*${settings.xPct / 100}-w/2:y=H*${settings.yPct / 100}-h/2[base]`,
  ].join(";");
}
