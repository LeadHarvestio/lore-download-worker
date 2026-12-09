// Desktop framing in FFmpeg: the streamer's webcam box and their screen, laid out per shot (desktop-layout.js, shared
// with the editor preview), gliding between shots. Every item is one fixed crop of the source, scaled once to its
// biggest size during the shot, shaped (box looks), then scaled and placed per frame while it glides.
import { desktopStyleSchema, desktopShotSchema, shotTransition, itemRectExpression, itemRect, itemMaxSize, itemMoves,
  lookMaskExpression, frameOfCrop, desktopSpans as sharedSpans, desktopSpanAt, DESKTOP_MOVE, BORDER_WIDTH, SHADOW, LOOK } from "./desktop-layout.js";
import { sourceVideoFilter } from "./video-filters.js";
import { zoomExpression } from "./motion-effects.js";

const even = n => Math.max(2, Math.round(n / 2) * 2);
const num = n => Number(n.toFixed(4));

export function validateDesktop(style = {}, edit) {
  if (style.desktop) desktopStyleSchema.parse(style.desktop);
  for (const segment of edit?.segments || []) if (segment.transform?.desktop) desktopShotSchema.parse(segment.transform.desktop);
}

/** The shots of the cut (shared desktopSpans), from a resolved style. */
export const desktopSpans = (style, edit) => sharedSpans(desktopStyleSchema.parse(style.desktop), edit);

/**
 * One shot's graph: [<input>] (its frames, local time from 0) to [<output>]. `at` (local seconds) renders a still.
 * Labels are prefixed with `tag` so several shots share one filter graph.
 */
export function desktopShotGraph(context, items, input, output, tag, look, at) {
  const { width: W, height: H } = context, out = [];
  const P = at === undefined ? `min(1,max(0,t/${DESKTOP_MOVE}))` : String(Math.min(1, Math.max(0, at / DESKTOP_MOVE)));
  out.push(`[${input}]${sourceVideoFilter(look)}split=${items.length + 1}[${tag}canvasin]${items.map((_, i) => `[${tag}i${i}]`).join("")}`);
  out.push(`[${tag}canvasin]scale=${W}:${H},drawbox=c=black:t=fill,setsar=1,format=yuv420p[${tag}c]`);
  let current = `${tag}c`, n = 0;
  const place = (layer, w, h, x, y, animated, fade) => {
    const scaled = `${tag}s${n}`, next = `${tag}c${n}`; n++;
    out.push(animated ? `[${layer}]scale=w='${w}':h='${h}':eval=frame${fade}[${scaled}]` : `[${layer}]scale=${w}:${h}${fade}[${scaled}]`);
    out.push(`[${current}][${scaled}]overlay=x='${x}':y='${y}'${animated ? ":eval=frame" : ""}:shortest=1[${next}]`);
    current = next;
  };
  items.forEach((item, i) => {
    const max = itemMaxSize(item, W), moves = itemMoves(item) && at === undefined;
    const still = itemRect(item, at === undefined ? 1 : Math.min(1, at / DESKTOP_MOVE), W), end = itemRect(item, 1, W);
    const e = itemRectExpression(item, P, W);
    const fading = item.alphaFrom !== item.alphaTo;
    let chain = `[${tag}i${i}]crop=${item.src.w}:${item.src.h}:${item.src.x}:${item.src.y},`;
    if (item.kind === "blur") {
      // Blur small, then grow: cheap, and the same soft look as the preview's blur.
      chain += `scale=${even(max.w / 4)}:${even(max.h / 4)},gblur=sigma=${num(item.blur / 4)},eq=brightness=-0.08:saturation=1.1,scale=${max.w}:${max.h}`;
    } else chain += `scale=${max.w}:${max.h}`;
    chain += `,setsar=1${item.kind === "box" || fading ? ",format=rgba" : ""}`;
    let picture = `${tag}p${i}`;
    out.push(`${chain}[${picture}]`);
    const layers = [];
    if (item.kind === "box") {
      // The look's opacity mask, made once and repeated (geq on every frame would be slow).
      const once = "trim=end_frame=1,loop=loop=-1:size=1:start=0";
      out.push(`color=black:s=${max.w}x${max.h}:r=30,format=gray,geq=lum='${lookMaskExpression(item.look)}',${once}[${tag}m${i}]`);
      out.push(`[${picture}][${tag}m${i}]alphamerge[${tag}a${i}]`); picture = `${tag}a${i}`;
      const k = max.w / Math.max(1, end.w); // output pixels to this item's working pixels
      if (item.look === "border") {
        // A white rim inside the box edge: the mask minus the mask of a box inset by the rim.
        const b = Math.max(2, Math.round(W * BORDER_WIDTH * k)), outer = lookMaskExpression(item.look);
        const inner = outer.replace(/\bX\b/g, `(X-${b})`).replace(/\bY\b/g, `(Y-${b})`).replace(/\bW\b/g, `(W-${2 * b})`).replace(/\bH\b/g, `(H-${2 * b})`);
        out.push(`color=white:s=${max.w}x${max.h}:r=30,format=rgba,geq=r=255:g=255:b=255:a='max(0,(${outer})-if(gte(X,${b})*gte(Y,${b})*lt(X,W-${b})*lt(Y,H-${b}),${inner},0))',${once}[${tag}rim${i}]`);
        out.push(`[${picture}][${tag}rim${i}]overlay=0:0[${tag}b${i}]`); picture = `${tag}b${i}`;
      }
      if (item.look === "shadow") {
        // A soft dark copy of the box below it.
        const s = Math.max(1, Math.round(W * SHADOW.blur * k)), pad = 2 * s, sw = max.w + 2 * pad, sh = max.h + 2 * pad;
        const r = Math.min(max.w, max.h) * LOOK.radiusPct * .5;
        const dx = `max(max(${r}-(X-${pad})-0.5,(X-${pad})+0.5-(${max.w}-${r})),0)`, dy = `max(max(${r}-(Y-${pad})-0.5,(Y-${pad})+0.5-(${max.h}-${r})),0)`;
        out.push(`color=black:s=${sw}x${sh}:r=30,format=rgba,geq=r=0:g=0:b=0:a='${Math.round(255 * SHADOW.opacity)}*min(max(${r}+0.5-hypot(${dx},${dy}),0),1)',gblur=sigma=${s},${once}[${tag}sh${i}]`);
        layers.push({ label: `${tag}sh${i}`, pad, ratio: sw / max.w, offsetY: W * SHADOW.offsetY });
      }
    }
    layers.push({ label: picture, pad: 0, ratio: 1, offsetY: 0 });
    const fade = !fading ? "" : at === undefined
      ? `,fade=t=${item.alphaTo > item.alphaFrom ? "in" : "out"}:st=0:d=${DESKTOP_MOVE}:alpha=1` : `,colorchannelmixer=aa=${num(still.alpha)}`;
    for (const layer of layers) {
      if (moves) {
        const scale = `(${e.w})/${max.w}`;
        place(layer.label, `max(2,trunc((${e.w})*${num(layer.ratio)}/2)*2)`, `max(2,trunc((${e.h})*${num(layer.ratio)}/2)*2)`,
          `(${e.x})-${layer.pad}*${scale}`, `(${e.y})-${layer.pad}*${scale}+${num(layer.offsetY)}`, true, fade);
      } else {
        const scale = still.w / max.w;
        place(layer.label, even(still.w * layer.ratio), even(still.h * layer.ratio),
          Math.round(still.x - layer.pad * scale), Math.round(still.y - layer.pad * scale + layer.offsetY), false, fade);
      }
    }
  });
  out.push(`[${current}]format=yuv420p,setsar=1[${output}]`);
  return out.join(";");
}
/** The whole source framing for a desktop clip: [0:v] to [base]. `previewAt` (output seconds) renders one still.
 * Zoom effects (the intro slam) push into the whole composed frame round their anchor, as the preview does. */
export function desktopLayoutFilter(style, width, height, sw, sh, source, edit, previewAt) {
  const zooms = (style.effects || []).filter(e => e.type === "zoom");
  const framed = framedDesktop(style, width, height, sw, sh, source, edit, previewAt);
  if (!zooms.length) return framed;
  const time = previewAt === undefined ? "t" : String(previewAt);
  // Big slams are capped so FFmpeg never makes a giant frame (those first frames sit under the intro's white flash).
  const z = `min(${zoomExpression(zooms, time)},8192/${Math.max(width, height)})`;
  let ax = ".5", ay = ".35";
  for (const e of zooms) {
    const active = `gte(${time},${e.startSeconds})*lt(${time},${e.endSeconds})`;
    ax = `if(${active},${e.anchor?.x ?? .5},${ax})`; ay = `if(${active},${e.anchor?.y ?? .35},${ay})`;
  }
  return framed.replace(/\[base\]$/, "[deskunzoomed]") +
    `;[deskunzoomed]split=2[deskzc][deskzs];[deskzc]drawbox=c=black:t=fill[deskzcanvas];` +
    `[deskzs]scale=w='max(${width},trunc(${width}*(${z})/2)*2)':h='max(${height},trunc(${height}*(${z})/2)*2)':eval=frame[deskzscaled];` +
    `[deskzcanvas][deskzscaled]overlay=x='-(w-W)*(${ax})':y='-(h-H)*(${ay})':eval=frame[base]`;
}

function framedDesktop(style, width, height, sw, sh, source, edit, previewAt) {
  const desktop = desktopStyleSchema.parse(style.desktop);
  const context = { sw, sh, width, height, style: desktop, frame: frameOfCrop(source) };
  const spans = desktopSpans(style, edit);
  const look = style.videoFilter || {};
  if (previewAt !== undefined) {
    const span = desktopSpanAt(spans, previewAt);
    return desktopShotGraph(context, shotTransition(context, span.previous, span.shot), "0:v", "base", "d", look, Math.max(0, previewAt - span.start));
  }
  if (spans.length === 1 && spans[0].end === Infinity)
    return `[0:v]fps=30[din];` + desktopShotGraph(context, shotTransition(context, null, spans[0].shot), "din", "base", "d", look);
  // Trim before framing and join the shots on the 30 fps clock (as the other framings do).
  const visible = spans.filter(s => Math.ceil(s.end * 30 - 1e-7) > Math.ceil(s.start * 30 - 1e-7));
  const filters = [`[0:v]fps=30:start_time=0,split=${visible.length}${visible.map((_, i) => `[deskin${i}]`).join("")}`];
  visible.forEach((span, i) => {
    const first = Math.ceil(span.start * 30 - 1e-7), last = Math.ceil(span.end * 30 - 1e-7);
    filters.push(`[deskin${i}]trim=start_frame=${first}:end_frame=${last},setpts=PTS-STARTPTS[deskpart${i}]`);
    filters.push(desktopShotGraph(context, shotTransition(context, span.previous, span.shot), `deskpart${i}`, `deskframed${i}`, `d${i}`, look));
    filters.push(`[deskframed${i}]tpad=stop_mode=clone:stop=-1,trim=end_frame=${last - first},settb=1/30,setpts=N,setsar=1,format=yuv420p[desknorm${i}]`);
  });
  filters.push(`${visible.map((_, i) => `[desknorm${i}]`).join("")}concat=n=${visible.length}:v=1:a=0,settb=1/30,setpts=N[base]`);
  return filters.join(";");
}
