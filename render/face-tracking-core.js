// Generated from app shared/face-tracking.ts; keep smoothing/geometry in parity.
// shared/face-tracking.ts
import { z } from "zod";
var facePointSchema = z.object({
  t: z.number().finite().min(0).max(1800),
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
  w: z.number().finite().positive().max(1),
  h: z.number().finite().positive().max(1),
  confidence: z.number().finite().min(0).max(1),
  faceId: z.string().min(1).max(40)
}).strict().refine((p) => p.x + p.w <= 1.001 && p.y + p.h <= 1.001, "Face bounds leave the source frame.");
var faceTrackingSchema = z.object({
  enabled: z.boolean(),
  mode: z.enum(["autoFace", "selectedFace"]),
  zoom: z.number().finite().min(1).max(5),
  smoothness: z.number().finite().min(0).max(1),
  followSpeed: z.number().finite().min(0.5).max(2.5).optional(),
  // "steady": Launch's head lock path (zero-lag averaging, still when he is still). Without it, the classic spring.
  smoothing: z.enum(["spring", "steady"]).optional(),
  deadZonePct: z.number().finite().min(0).max(20),
  faceId: z.string().max(40).optional(),
  startSeconds: z.number().finite().min(0).max(1800),
  endSeconds: z.number().finite().positive().max(1800),
  track: z.array(facePointSchema).max(600)
}).strict().superRefine((value, ctx) => {
  if (value.endSeconds <= value.startSeconds) ctx.addIssue({ code: "custom", message: "Tracking end must follow its start." });
  value.track.forEach((p, i) => {
    if (i && p.t <= value.track[i - 1].t) ctx.addIssue({ code: "custom", message: "Tracking times must strictly increase." });
  });
});
function increasingTrack(points) {
  const sorted = [...points].sort((a, b) => a.t - b.t);
  return sorted.filter((p, i) => i === 0 || p.t > sorted[i - 1].t + 1e-6);
}
var clamp = (n, a, b) => Math.max(a, Math.min(b, n));
function preferredFace(tracks) {
  return tracks.filter((t) => t.length).map((track) => ({
    id: track[0].faceId,
    score: track.reduce((sum, p) => sum + p.w * p.h * p.confidence * (1 - Math.min(0.8, Math.hypot(p.x + p.w / 2 - 0.5, p.y + p.h / 2 - 0.5))), 0) / track.length
  })).sort((a, b) => b.score - a.score)[0]?.id;
}
function smoothFaceTrack(settings, duration, manual = { x: 0.5, y: 0.5 }) {
  if (settings.smoothing === "steady") return steadyFaceTrack(settings, duration, manual);
  const input = settings.track.filter((p) => p.confidence >= 0.5 && p.t <= duration);
  if (!input.length) return [{ t: 0, ...manual }, { t: duration, ...manual }];
  const result = [], step = Math.max(0.1, duration / 599);
  let previous = input[0].t <= 0 && settings.startSeconds <= 0 ? { x: input[0].x + input[0].w / 2, y: input[0].y + input[0].h / 2 } : { ...manual }, index = 0;
  const velocity = { x: 0, y: 0 };
  const dead = settings.deadZonePct / 100;
  const speed = clamp(settings.followSpeed ?? 1, 0.5, 2.5);
  const response = (0.18 + settings.smoothness * 0.65) / speed;
  const cuts = new Set(faceTrackCuts(input));
  let lastIndex = -1;
  for (let t = 0; t <= duration + 1e-5 && result.length < 600; t += step) {
    while (index + 1 < input.length && input[index + 1].t <= t) index++;
    const a = input[index], b = input[index + 1], age = t - a.t;
    const cutHere = index !== lastIndex && cuts.has(a.t) && t >= a.t;
    lastIndex = index;
    const crossesCut = !!b && cuts.has(b.t);
    let target = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
    if (cutHere && t >= input[0].t && t >= settings.startSeconds && t <= settings.endSeconds) {
      previous = { ...target };
      velocity.x = 0;
      velocity.y = 0;
    }
    if (b && b.t - a.t <= 1 && t >= a.t && !crossesCut) {
      const f = clamp((t - a.t) / (b.t - a.t), 0, 1);
      target = { x: target.x + (b.x + b.w / 2 - target.x) * f, y: target.y + (b.y + b.h / 2 - target.y) * f };
    } else if (age > 0.8) {
      const f = clamp((age - 0.8) / 0.7, 0, 1);
      target = { x: target.x + (manual.x - target.x) * f, y: target.y + (manual.y - target.y) * f };
    }
    if (t < input[0].t || t < settings.startSeconds || t > settings.endSeconds) target = manual;
    if (t > 0) {
      const iterations = Math.ceil(step * 60), dt = step / iterations;
      for (let n = 0; n < iterations; n++) {
        for (const key of ["x", "y"]) {
          const delta = target[key] - previous[key];
          const error = Math.sign(delta) * Math.max(0, Math.abs(delta) - dead);
          const acceleration = clamp(error / (response * response) - 2 * velocity[key] / response, -1.2 * speed * speed, 1.2 * speed * speed);
          velocity[key] = clamp(velocity[key] + acceleration * dt, -0.45 * speed, 0.45 * speed);
          previous[key] = clamp(previous[key] + velocity[key] * dt, 0, 1);
        }
      }
    }
    result.push({ t: Math.min(duration, t), x: clamp(previous.x, 0, 1), y: clamp(previous.y, 0, 1) });
  }
  if (result.at(-1).t < duration) result[result.length - 1] = { ...result.at(-1), t: duration };
  return result;
}
function faceTrackCuts(points) {
  const centre = (p) => ({ x: p.x + p.w / 2, y: p.y + p.h / 2 });
  const cuts = [];
  for (let i = 1; i < points.length; i++) {
    const a = centre(points[i - 1]), b = centre(points[i]), dt = points[i].t - points[i - 1].t;
    if (dt > 0.5) continue;
    if (Math.hypot(b.x - a.x, b.y - a.y) > Math.min(0.35, 0.15 + 0.6 * dt)) cuts.push(points[i].t);
  }
  return cuts;
}
function steadyFaceTrack(settings, duration, manual = { x: 0.5, y: 0.5 }) {
  const centre = (p) => ({ x: p.x + p.w / 2, y: p.y + p.h / 2 });
  const raw = settings.track.filter((p) => p.confidence >= 0.5 && p.t <= duration).sort((a, b) => a.t - b.t);
  const input = [];
  for (let i = 0; i < raw.length; i++) {
    const last = input.at(-1);
    if (!last) {
      input.push(raw[i]);
      continue;
    }
    const a = centre(last), b = centre(raw[i]);
    if (Math.hypot(b.x - a.x, b.y - a.y) <= Math.min(0.35, 0.15 + 0.6 * (raw[i].t - last.t))) {
      input.push(raw[i]);
      continue;
    }
    const next = raw.slice(i + 1, i + 4);
    if (next.length === 3 && next.every((p) => Math.hypot(centre(p).x - b.x, centre(p).y - b.y) < 0.08)) input.push(raw[i]);
  }
  if (!input.length) return [{ t: 0, ...manual }, { t: duration, ...manual }];
  const step = Math.max(1 / 30, duration / 599), count = Math.min(600, Math.floor(duration / step) + 1);
  const cuts = faceTrackCuts(input);
  const scene = (t) => {
    let n = 0;
    while (n < cuts.length && cuts[n] <= t + 1e-9) n++;
    return n;
  };
  let index = 0;
  const target = Array.from({ length: count }, (_, k) => {
    const t = Math.min(duration, k * step);
    if (t < input[0].t || t < settings.startSeconds || t > settings.endSeconds) return { ...manual };
    while (index + 1 < input.length && input[index + 1].t <= t) index++;
    const a = input[index], b = input[index + 1], ca = centre(a);
    if (b && b.t - a.t <= 1 && scene(a.t) === scene(b.t)) {
      const f2 = clamp((t - a.t) / (b.t - a.t), 0, 1), cb = centre(b);
      return { x: ca.x + (cb.x - ca.x) * f2, y: ca.y + (cb.y - ca.y) * f2 };
    }
    if (b && scene(a.t) !== scene(b.t)) return ca;
    const f = clamp((t - a.t - 0.8) / 0.7, 0, 1);
    return { x: ca.x + (manual.x - ca.x) * f, y: ca.y + (manual.y - ca.y) * f };
  });
  const shotOf = Array.from({ length: count }, (_, k) => scene(Math.min(duration, k * step)));
  const gaussian = (values, sigma) => {
    const reach2 = Math.ceil(3 * sigma / step), weights = Array.from({ length: reach2 + 1 }, (_, k) => Math.exp(-((k * step) ** 2) / (2 * sigma * sigma)));
    return values.map((_, i) => {
      let w = 0, x = 0, y = 0;
      for (let k = -reach2; k <= reach2; k++) {
        const j = i + k;
        if (j < 0 || j >= values.length || shotOf[j] !== shotOf[i]) continue;
        const g = weights[Math.abs(k)];
        w += g;
        x += g * values[j].x;
        y += g * values[j].y;
      }
      return { x: x / w, y: y / w };
    });
  };
  const short = gaussian(target, 0.1 + 0.28 * settings.smoothness);
  const dead = Math.max(0.01, settings.deadZonePct / 100 / 2), minHold = Math.round(0.8 / step);
  const hold = Array(count).fill(null);
  for (let i = 0; i < count; ) {
    let j = i + 1, lo = { x: short[i].x, y: short[i].y }, hi = { ...lo };
    while (j < count && shotOf[j] === shotOf[i]) {
      const p = short[j], nlo = { x: Math.min(lo.x, p.x), y: Math.min(lo.y, p.y) }, nhi = { x: Math.max(hi.x, p.x), y: Math.max(hi.y, p.y) };
      if (nhi.x - nlo.x > 2 * dead || nhi.y - nlo.y > 2 * dead) break;
      lo = nlo;
      hi = nhi;
      j++;
    }
    if (j - i >= minHold) {
      const mid = (values) => values.sort((u, v) => u - v)[values.length >> 1];
      const at = { x: mid(short.slice(i, j).map((p) => p.x)), y: mid(short.slice(i, j).map((p) => p.y)) };
      for (let k = i; k < j; k++) hold[k] = at;
      i = j;
    } else i++;
  }
  const piecewise = short.map((p, i) => hold[i] ?? p), eased = gaussian(piecewise, 0.12), reach = Math.ceil(0.36 / step);
  return eased.map((p, i) => {
    const h = hold[i], interior = !!h && hold.slice(Math.max(0, i - reach), i + reach + 1).every((q) => q === h) && i - reach >= 0 && i + reach < count;
    const v = interior ? h : p;
    return { t: i === count - 1 ? duration : Math.min(duration, i * step), x: clamp(v.x, 0, 1), y: clamp(v.y, 0, 1) };
  });
}
function pieceSource(source, transform) {
  if (!transform) return source;
  const { follow, followFaceId, split: _split, desktop: _desktop, ...placement } = transform;
  const own = follow && followFaceId ? source.followTracks?.find((t) => t.faceId === followFaceId && t.enabled) : void 0;
  const tracking = own ?? (source.tracking && !follow ? { ...source.tracking, enabled: false } : source.tracking);
  return { ...source, ...placement, ...tracking ? { tracking } : {} };
}
function splitPaneSource(source, pane) {
  const { tracking: _clipPath, ...manual } = source;
  const own = pane.faceId ? source.followTracks?.find((t) => t.faceId === pane.faceId && t.enabled) : void 0;
  return { ...manual, xPct: pane.xPct ?? 50, yPct: pane.yPct ?? 40, zoom: pane.zoom ?? 1, ...own ? { tracking: own } : {} };
}
function splitHeights(height, topPct) {
  const top = Math.max(2, Math.round(height * topPct / 100 / 2) * 2);
  return [top, height - top];
}
function trackedForegroundGeometry(sw, sh, width, height, layout, source, tracking, camera) {
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const left = source.cropLeftPct ?? 0, top = source.cropTopPct ?? 0;
  const cropWidth = Math.max(2, Math.floor(sw * (1 - (left + (source.cropRightPct ?? 0)) / 100) / 2) * 2);
  const cropHeight = Math.max(2, Math.floor(sh * (1 - (top + (source.cropBottomPct ?? 0)) / 100) / 2) * 2);
  const cropX = Math.floor(sw * left / 100 / 2) * 2, cropY = Math.floor(sh * top / 100 / 2) * 2;
  const zoom = Math.max(source.zoom ?? 1, tracking.zoom);
  const fit = layout === "fill" ? Math.max(width / cropWidth, height / cropHeight) : Math.min(width / cropWidth, height / cropHeight);
  const foregroundWidth = even(cropWidth * fit * zoom), foregroundHeight = even(cropHeight * fit * zoom);
  const focusX = (camera.x * sw - cropX) / cropWidth, focusY = (camera.y * sh - cropY) / cropHeight;
  const viewportHeight = layout === "fill" || foregroundHeight >= height ? height : Math.min(height, foregroundHeight / zoom);
  const minX = Math.min(0, width - foregroundWidth), maxX = Math.max(0, (width - foregroundWidth) / 2);
  const minY = (height - viewportHeight) / 2 + viewportHeight - foregroundHeight, maxY = (height - viewportHeight) / 2;
  const foregroundX = clamp(width / 2 - foregroundWidth * focusX, minX, maxX);
  const foregroundY = clamp(height / 2 - foregroundHeight * focusY, minY, maxY);
  return {
    cropX,
    cropY,
    cropWidth,
    cropHeight,
    foregroundWidth,
    foregroundHeight,
    foregroundX,
    foregroundY,
    centerX: foregroundX + foregroundWidth / 2,
    centerY: foregroundY + foregroundHeight / 2
  };
}
function cameraAt(track, t) {
  if (!track.length) return { t, x: 0.5, y: 0.5 };
  const i = track.findIndex((p) => p.t >= t);
  if (i <= 0) return { ...i === -1 ? track.at(-1) : track[0], t };
  const a = track[i - 1], b = track[i], f = clamp((t - a.t) / Math.max(1e-3, b.t - a.t), 0, 1);
  return { t, x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
}
export {
  cameraAt,
  facePointSchema,
  faceTrackCuts,
  faceTrackingSchema,
  increasingTrack,
  pieceSource,
  preferredFace,
  smoothFaceTrack,
  splitHeights,
  splitPaneSource,
  steadyFaceTrack,
  trackedForegroundGeometry
};
