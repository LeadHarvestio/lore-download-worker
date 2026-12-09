// Generated from app shared/desktop-layout.ts; keep in parity (preview and render draw the same desktop frame).
// shared/desktop-layout.ts
import { z } from "zod";
var DESKTOP_LAYOUTS = ["camTop", "camOver", "overBlur", "square", "face"];
var DESKTOP_LOOKS = ["border", "feather", "shadow", "rounded"];
var DESKTOP_SIZES = ["small", "medium", "large"];
var fraction = () => z.number().finite().min(0).max(1);
var sourceRectSchema = z.object({ x: fraction(), y: fraction(), w: z.number().finite().min(0.02).max(1), h: z.number().finite().min(0.02).max(1) }).strict().refine((r) => r.x + r.w <= 1.001 && r.y + r.h <= 1.001, "The box must stay inside the frame.");
var desktopShotSchema = z.object({
  layout: z.enum(DESKTOP_LAYOUTS),
  /** Cam on top: the cam full width, or in a box over the blurred screen. */
  cam: z.enum(["full", "box"]).optional(),
  look: z.enum(DESKTOP_LOOKS).optional(),
  size: z.enum(DESKTOP_SIZES).optional(),
  blur: z.enum(["subtle", "balanced", "strong"]).optional()
}).strict();
var desktopStyleSchema = z.object({
  /** The webcam box, as fractions of the source frame. */
  cam: sourceRectSchema,
  /** The screen part to show; by default the biggest part of the frame beside the cam. */
  content: sourceRectSchema.optional(),
  /** Where the face sits (centres the full-screen face). */
  face: sourceRectSchema.optional(),
  /** Every shot's framing unless the shot has its own (segment transform.desktop). */
  shot: desktopShotSchema,
  /** Mix: the Director grows the cam on big moments and cuts to the face on the biggest. */
  mix: z.boolean().optional(),
  /** The screen's size and position: zoom (1 = as framed) round a focus point (fractions of the screen part). */
  screen: z.object({ zoom: z.number().finite().min(1).max(4), x: fraction(), y: fraction() }).strict().optional()
}).strict();
var SCREEN_DEFAULT = { zoom: 1, x: 0.5, y: 0.5 };
var DESKTOP_MOVE = 0.45;
var CAM_TOP_HEIGHT = { small: 0.36, medium: 0.42, large: 0.5 };
var CAM_BOX_WIDTH = { small: 0.62, medium: 0.76, large: 0.9 };
var SQUARE_BOX_WIDTH = { small: 0.36, medium: 0.46, large: 0.58 };
var CAM_OVER_WIDTH = { small: 0.5, medium: 0.64, large: 0.8 };
var BLUR_SIGMA = { subtle: 10, balanced: 18, strong: 30 };
var OVER_BLUR_PUSH = 1.07;
var FACE_PUSH = 1.12;
var even = (n) => Math.max(2, Math.round(n / 2) * 2);
var clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
var px = (r, sw, sh) => {
  const x = Math.floor(r.x * sw / 2) * 2, y = Math.floor(r.y * sh / 2) * 2;
  return { x, y, w: Math.min(sw - x, even(r.w * sw)), h: Math.min(sh - y, even(r.h * sh)) };
};
function defaultContent(cam) {
  const options = [
    { x: 0, y: 0, w: cam.x, h: 1 },
    { x: cam.x + cam.w, y: 0, w: 1 - cam.x - cam.w, h: 1 },
    { x: 0, y: 0, w: 1, h: cam.y },
    { x: 0, y: cam.y + cam.h, w: 1, h: 1 - cam.y - cam.h }
  ];
  const best = options.reduce((a, b) => b.w * b.h > a.w * a.h ? b : a);
  return best.w * best.h >= 0.45 ? best : { x: 0, y: 0, w: 1, h: 1 };
}
function atLeastAspect(rect, aspect, focusY) {
  if (rect.w / rect.h >= aspect) return rect;
  const h = even(rect.w / aspect), y = rect.y + Math.floor(clamp(focusY * rect.h - h / 2, 0, rect.h - h) / 2) * 2;
  return { ...rect, y, h };
}
function screenCrop(rect, screen = SCREEN_DEFAULT) {
  const w = Math.min(rect.w, even(rect.w / screen.zoom)), h = Math.min(rect.h, even(rect.h / screen.zoom));
  const cx = rect.x + screen.x * rect.w, cy = rect.y + screen.y * rect.h;
  const x = rect.x + Math.floor(clamp(cx - w / 2 - rect.x, 0, rect.w - w) / 2) * 2, y = rect.y + Math.floor(clamp(cy - h / 2 - rect.y, 0, rect.h - h) / 2) * 2;
  return { rect: { x, y, w, h }, fx: clamp((cx - x) / w, 0, 1), fy: clamp((cy - y) / h, 0, 1) };
}
function focusedCrop(rect, aspect, fx, fy) {
  if (Math.abs(rect.w / rect.h - aspect) < 1e-3) return rect;
  if (rect.w / rect.h > aspect) {
    const w = even(rect.h * aspect);
    return { ...rect, x: rect.x + Math.floor(clamp(fx * rect.w - w / 2, 0, rect.w - w) / 2) * 2, w };
  }
  const h = even(rect.w / aspect);
  return { ...rect, y: rect.y + Math.floor(clamp(fy * rect.h - h / 2, 0, rect.h - h) / 2) * 2, h };
}
var frameOfCrop = (s) => {
  const l = (s?.cropLeftPct ?? 0) / 100, r = (s?.cropRightPct ?? 0) / 100, t = (s?.cropTopPct ?? 0) / 100, b = (s?.cropBottomPct ?? 0) / 100;
  return { x: l, y: t, w: Math.max(0.02, 1 - l - r), h: Math.max(0.02, 1 - t - b) };
};
var withDefaults = (shot) => ({ cam: "full", look: "rounded", size: "medium", blur: "balanced", ...shot });
function shotItems(c, input) {
  const shot = withDefaults(input), { sw, sh, width: W, height: H } = c;
  const cam = px(c.style.cam, sw, sh), content = px(c.style.content ?? defaultContent(c.style.cam), sw, sh);
  const face = c.style.face;
  const focusX = face ? clamp((face.x + face.w / 2 - c.style.cam.x) / c.style.cam.w, 0, 1) : 0.5;
  const focusY = face ? clamp((face.y + face.h / 2 - c.style.cam.y) / c.style.cam.h, 0, 1) : 0.4;
  const camMin = H * CAM_TOP_HEIGHT.small, contentMin = H * (1 - CAM_TOP_HEIGHT.large);
  const screen = screenCrop(content, c.style.screen);
  const contentBand = atLeastAspect(screen.rect, W / contentMin, screen.fy);
  const contentFx = clamp((screen.fx * screen.rect.w - (contentBand.x - screen.rect.x)) / contentBand.w, 0, 1);
  const camBand = atLeastAspect(cam, W / camMin, focusY);
  const band = (key, src, pane, minH, anchor, fx = 0.5, fy = 0.5, kind = "band", blur) => ({ key, kind, src, from: pane, to: pane, alphaFrom: 1, alphaTo: 1, minH, anchor, focusX: fx, focusY: fy, ...blur ? { blur } : {} });
  const box = (key, src, rect, look) => ({ key, kind: "box", src, from: rect, to: rect, alphaFrom: 1, alphaTo: 1, ...look ? { look } : {} });
  const sigma = BLUR_SIGMA[shot.blur] * W / 1080;
  const camFocusY = clamp((focusY * cam.h - (camBand.y - cam.y)) / camBand.h, 0, 1);
  switch (shot.layout) {
    case "camTop": {
      const top = even(H * CAM_TOP_HEIGHT[shot.size]);
      const below = band("content", contentBand, { y: top, h: H - top, z: 1 }, contentMin, "bottom", contentFx);
      if (shot.cam === "full") return [below, band("cam", camBand, { y: 0, h: top, z: 1 }, camMin, "top", focusX, camFocusY)];
      const bw = W * CAM_BOX_WIDTH[shot.size], bh = bw * cam.h / cam.w, fit = Math.min(1, top * 0.86 / bh);
      const w = even(bw * fit), h = even(w * cam.h / cam.w);
      return [
        band("topBlur", contentBand, { y: 0, h: top, z: 1 }, contentMin, "top", contentFx, 0.5, "blur", sigma),
        below,
        box("camBox", cam, { x: (W - w) / 2, y: (top - h) / 2, w, h }, shot.look)
      ];
    }
    case "camOver": {
      const w = even(W * CAM_OVER_WIDTH[shot.size]), h = even(w * cam.h / cam.w);
      return [
        band("content", contentBand, { y: 0, h: H, z: 1 }, contentMin, "bottom", contentFx),
        box("camBox", cam, { x: (W - w) / 2, y: H * 0.12, w, h }, shot.look)
      ];
    }
    case "overBlur": {
      const whole = screenCrop(px(c.frame ?? { x: 0, y: 0, w: 1, h: 1 }, sw, sh), c.style.screen).rect;
      const w = even(W * OVER_BLUR_PUSH), h = even(w * whole.h / whole.w);
      return [
        band("screenBlur", whole, { y: 0, h: H, z: 1 }, H, "top", 0.5, 0.5, "blur", sigma),
        box("screen", whole, { x: (W - w) / 2, y: (H - h) / 2, w, h })
      ];
    }
    case "square": {
      const side = even(W), top = (H - side) / 2;
      const w = even(W * SQUARE_BOX_WIDTH[shot.size]), h = even(w * cam.h / cam.w);
      return [
        box("square", focusedCrop(screen.rect, 1, screen.fx, screen.fy), { x: 0, y: top, w: side, h: side }),
        box("camBox", cam, { x: W * 0.05, y: Math.max(W * 0.05, top - h * 0.5), w, h }, shot.look)
      ];
    }
    case "face":
      return [band("cam", camBand, { y: 0, h: H, z: FACE_PUSH }, camMin, "top", focusX, camFocusY)];
  }
}
var isPane = (r) => !("x" in r);
function collapsed(item, H, camBoth) {
  return camBoth && item.key === "content" ? { y: H, h: 0, z: 1 } : null;
}
function shotTransition(c, previous, shot) {
  const next = shotItems(c, shot);
  if (!previous || JSON.stringify(withDefaults(previous)) === JSON.stringify(withDefaults(shot))) return next;
  const before = shotItems(c, previous), out = [];
  const camBoth = [before, next].every((list) => list.some((i) => i.key === "cam"));
  for (const old of before) {
    if (next.some((n) => n.key === old.key && n.kind === old.kind)) continue;
    const fold = collapsed(old, c.height, camBoth);
    out.push(fold ? { ...old, to: fold } : { ...old, alphaTo: 0 });
  }
  for (const item of next) {
    const old = before.find((o) => o.key === item.key && o.kind === item.kind && o.src.w === item.src.w && o.src.h === item.src.h);
    if (old) {
      out.push({ ...item, src: item.src, from: old.to });
      continue;
    }
    const fold = collapsed(item, c.height, camBoth);
    out.push(fold ? { ...item, from: fold } : { ...item, alphaFrom: 0 });
  }
  return out;
}
var itemMoves = (item) => JSON.stringify(item.from) !== JSON.stringify(item.to) || item.alphaFrom !== item.alphaTo;
function ease(p) {
  const q = clamp(p, 0, 1);
  return q < 0.5 ? 4 * q * q * q : 1 - (2 - 2 * q) ** 3 / 2;
}
var easeExpression = (p) => `if(lt(${p},0.5),4*${p}*${p}*${p},1-pow(2-2*${p},3)/2)`;
function itemRect(item, p, W) {
  const e = ease(p), alpha = item.alphaFrom + (item.alphaTo - item.alphaFrom) * clamp(p, 0, 1);
  if (!isPane(item.to)) {
    const f2 = item.from, t2 = item.to;
    const w = f2.w + (t2.w - f2.w) * e, h2 = w * item.src.h / item.src.w;
    const cx = f2.x + f2.w / 2 + (t2.x + t2.w / 2 - f2.x - f2.w / 2) * e, cy = f2.y + f2.h / 2 + (t2.y + t2.h / 2 - f2.y - f2.h / 2) * e;
    return { x: cx - w / 2, y: cy - h2 / 2, w, h: h2, alpha };
  }
  const f = item.from, t = item.to;
  const y = f.y + (t.y - f.y) * e, h = f.h + (t.h - f.h) * e, z2 = f.z + (t.z - f.z) * e;
  const base = Math.max(h, item.minH), ih = base * z2, iw = ih * item.src.w / item.src.h;
  const x = clamp(W / 2 - iw * item.focusX, W - iw, 0);
  const iy = item.anchor === "top" ? y - (ih - base) * item.focusY : y + h - base - (ih - base) * item.focusY;
  return { x, y: iy, w: iw, h: ih, alpha };
}
function itemRectExpression(item, P, W) {
  const E = easeExpression(`(${P})`);
  const lerp = (a, b) => a === b ? `${a}` : `(${a}+(${b - a})*(${E}))`;
  const alpha = item.alphaFrom === item.alphaTo ? `${item.alphaFrom}` : `(${item.alphaFrom}+(${item.alphaTo - item.alphaFrom})*(${P}))`;
  if (!isPane(item.to)) {
    const f2 = item.from, t2 = item.to;
    const w = lerp(f2.w, t2.w), h2 = `(${w})*${item.src.h / item.src.w}`;
    const cx = lerp(f2.x + f2.w / 2, t2.x + t2.w / 2), cy = lerp(f2.y + f2.h / 2, t2.y + t2.h / 2);
    return { x: `(${cx})-(${w})/2`, y: `(${cy})-(${h2})/2`, w, h: h2, alpha };
  }
  const f = item.from, t = item.to;
  const y = lerp(f.y, t.y), h = lerp(f.h, t.h), z2 = lerp(f.z, t.z);
  const base = `max(${h},${item.minH})`, ih = `(${base})*(${z2})`, iw = `(${ih})*${item.src.w / item.src.h}`;
  const x = `min(max(${W / 2}-(${iw})*${item.focusX},${W}-(${iw})),0)`;
  const iy = item.anchor === "top" ? `(${y})-((${ih})-(${base}))*${item.focusY}` : `(${y})+(${h})-(${base})-((${ih})-(${base}))*${item.focusY}`;
  return { x, y: iy, w: iw, h: ih, alpha };
}
function itemMaxSize(item, W) {
  const a = itemRect(item, 0, W), b = itemRect(item, 1, W);
  return { w: even(Math.max(a.w, b.w)), h: even(Math.max(a.h, b.h)) };
}
var LOOK = { radiusPct: 0.06, featherPct: 0.08, borderPct: 0.012 };
function lookMask(look, x, y, w, h) {
  if (!look || look === "shadow") return roundedAlpha(x, y, w, h, Math.min(w, h) * LOOK.radiusPct * 0.5);
  if (look === "feather") {
    const f = Math.min(w, h) * LOOK.featherPct;
    return clamp(Math.min(x + 0.5, y + 0.5, w - x - 0.5, h - y - 0.5) / f, 0, 1);
  }
  return roundedAlpha(x, y, w, h, Math.min(w, h) * (look === "rounded" ? LOOK.radiusPct : LOOK.radiusPct * 0.5));
}
function roundedAlpha(x, y, w, h, r) {
  const dx = Math.max(r - x - 0.5, x + 0.5 - (w - r), 0), dy = Math.max(r - y - 0.5, y + 0.5 - (h - r), 0);
  return clamp(r + 0.5 - Math.hypot(dx, dy), 0, 1);
}
function lookMaskExpression(look) {
  const c = (v, lo, hi) => `min(max(${v},${lo}),${hi})`;
  if (look === "feather")
    return `255*${c(`min(min(X+0.5,Y+0.5),min(W-X-0.5,H-Y-0.5))/(min(W,H)*${LOOK.featherPct})`, "0", "1")}`;
  const r = `(min(W,H)*${look === "rounded" ? LOOK.radiusPct : LOOK.radiusPct * 0.5})`;
  const dx = `max(max(${r}-X-0.5,X+0.5-(W-${r})),0)`, dy = `max(max(${r}-Y-0.5,Y+0.5-(H-${r})),0)`;
  return `255*${c(`${r}+0.5-hypot(${dx},${dy})`, "0", "1")}`;
}
var BORDER_WIDTH = 8e-3;
var SHADOW = { blur: 0.02, offsetY: 0.012, opacity: 0.55 };
function shotFramingOf(style, transform) {
  return transform?.desktop ?? style.shot;
}
function desktopSeam(shot) {
  const s = withDefaults(shot);
  return s.layout === "camTop" ? CAM_TOP_HEIGHT[s.size] : s.layout === "camOver" ? 0.62 : null;
}
function desktopSpans(style, edit) {
  if (!edit?.segments?.length) return [{ start: 0, end: Infinity, shot: style.shot, previous: null }];
  const spans = [];
  let cursor = 0;
  for (const segment of edit.segments) {
    const start = edit.version === 2 ? segment.outputStart ?? cursor : cursor;
    if (start > cursor + 1e-6) spans.push({ start: cursor, end: start, shot: style.shot, previous: null });
    cursor = start + (segment.srcEnd - segment.srcStart) / (segment.speed ?? 1);
    spans.push({ start, end: cursor, shot: segment.transform?.desktop ?? style.shot, previous: null });
  }
  spans.forEach((span, i) => {
    span.previous = i ? spans[i - 1].shot : null;
  });
  return spans;
}
function desktopSpanAt(spans, at) {
  return spans.find((s) => at >= s.start && at < s.end) ?? spans[spans.length - 1];
}
var glideProgress = (span, at) => clamp((at - span.start) / DESKTOP_MOVE, 0, 1);
function screenItem(c, shot) {
  return shotItems(c, shot).find((i) => i.key === "content" || i.key === "square" || i.key === "screen");
}
function panScreen(c, shot, start, dx, dy) {
  const item = screenItem(c, shot);
  if (!item) return start;
  const rect = itemRect(item, 1, c.width), layout = withDefaults(shot).layout;
  const base = layout === "overBlur" ? px(c.frame ?? { x: 0, y: 0, w: 1, h: 1 }, c.sw, c.sh) : px(c.style.content ?? defaultContent(c.style.cam), c.sw, c.sh);
  const perPx = item.src.w / rect.w;
  const visW = Math.min(item.src.w, c.width * perPx), visH = Math.min(item.src.h, c.height * perPx);
  const x = clamp(start.x - dx * perPx / base.w, visW / 2 / base.w, 1 - visW / 2 / base.w);
  const y = clamp(start.y - dy * perPx / base.h, visH / 2 / base.h, 1 - visH / 2 / base.h);
  return { zoom: start.zoom, x: Math.round(x * 1e3) / 1e3, y: Math.round(y * 1e3) / 1e3 };
}
export {
  BORDER_WIDTH,
  CAM_TOP_HEIGHT,
  DESKTOP_LAYOUTS,
  DESKTOP_LOOKS,
  DESKTOP_MOVE,
  DESKTOP_SIZES,
  FACE_PUSH,
  LOOK,
  OVER_BLUR_PUSH,
  SCREEN_DEFAULT,
  SHADOW,
  defaultContent,
  desktopSeam,
  desktopShotSchema,
  desktopSpanAt,
  desktopSpans,
  desktopStyleSchema,
  ease,
  easeExpression,
  frameOfCrop,
  glideProgress,
  itemMaxSize,
  itemMoves,
  itemRect,
  itemRectExpression,
  lookMask,
  lookMaskExpression,
  panScreen,
  screenCrop,
  screenItem,
  shotFramingOf,
  shotItems,
  shotTransition,
  sourceRectSchema
};
