import { layoutFilter } from "./framing.js";
import { pieceSource, splitHeights, splitPaneSource } from "./face-tracking-core.js";

export function segmentFramingFilter(layout, width, height, sw, sh, source, look, edit, previewAt,
  frame = (layout, w, h, sw, sh, settings, look, at, origin) => layoutFilter(layout, w, h, sw, sh, settings, look, at, false, origin),
  dynamicPunch = false) {
  if (!edit?.segments?.some(segment => segment.transform || !dynamicPunch && segment.punchScale !== undefined)) return frame(layout, width, height, sw, sh, source, look, previewAt);
  let cursor = 0;
  const spans = [];
  for (const segment of edit.segments) {
    const start = edit.version === 2 ? segment.outputStart : cursor;
    if (start > cursor) spans.push({ start: cursor, end: start });
    cursor = start + (segment.srcEnd - segment.srcStart) / (segment.speed ?? 1);
    spans.push({ start, end: cursor, transform: segment.transform, punchScale: segment.punchScale });
  }
  // "follow" / followFaceId are instructions, not source settings: they decide which face path stays on (pieceSource).
  const settings = span => {
    const s = span.transform ? pieceSource(source, span.transform) : source;
    return !dynamicPunch && span.punchScale !== undefined ? { ...s, zoom: Math.min(3,
      Math.max(s.zoom ?? 1, s.tracking?.enabled ? s.tracking.zoom : 1) * span.punchScale) } : s;
  };
  const rename = (graph, index, input, output) => graph.replace(/\[([^\]]+)\]/g, (_match, label) =>
    label === "0:v" ? `[${input}]` : label === "base" ? `[${output}]` : `[${label}_${index}]`);
  // A split-screen shot: two Fill panes stacked, each on its own person (the app's splitPaneSource).
  const splitGraph = (split, input, output, tag, at, origin) => {
    const [top, bottom] = splitHeights(height, split.topPct);
    const pane = (key, h) => rename(frame("fill", width, h, sw, sh, splitPaneSource(source, split[key]), look, at, origin), `${tag}${key[0]}`, `split${tag}${key[0]}in`, `split${tag}${key[0]}out`);
    return `[${input}]split=2[split${tag}tin][split${tag}bin];${pane("top", top)};${pane("bottom", bottom)};` +
      `[split${tag}tout][split${tag}bout]vstack=inputs=2,setsar=1[${output}]`;
  };
  if (previewAt !== undefined) {
    const span = spans.find(span => previewAt >= span.start && previewAt < span.end) || {};
    return span.transform?.split ? splitGraph(span.transform.split, "0:v", "base", "p", previewAt) : frame(layout, width, height, sw, sh, settings(span), look, previewAt);
  }
  // Trim BEFORE scaling, and concatenate sequential intervals. An overlay
  // waiting for a late manual interval buffers the entire full-resolution
  // default stream; stacking many such overlays can exhaust worker memory.
  const visible = spans.filter(span => Math.ceil(span.end * 30 - 1e-7) > Math.ceil(span.start * 30 - 1e-7));
  if (!visible.length) return frame(layout, width, height, sw, sh, source, look);
  const filters = [`[0:v]fps=30:start_time=0,split=${visible.length}${visible.map((_, i) => `[manualin${i}]`).join("")}`];
  visible.forEach((span, index) => {
    const first = Math.ceil(span.start * 30 - 1e-7), last = Math.ceil(span.end * 30 - 1e-7);
    filters.push(`[manualin${index}]trim=start_frame=${first}:end_frame=${last},setpts=PTS-STARTPTS[partin${index}]`);
    filters.push(span.transform?.split ? splitGraph(span.transform.split, `partin${index}`, `framed${index}`, String(index), undefined, first / 30)
      : rename(frame(layout, width, height, sw, sh, settings(span), look, undefined, first / 30), index, `partin${index}`, `framed${index}`));
    // Each interval owns an exact range of the global 30fps clock. Local fps
    // filters can drop a final frame at EOF; pad and bound it without cumulative
    // splice drift or changing audio/caption clocks.
    filters.push(`[framed${index}]tpad=stop_mode=clone:stop=-1,trim=end_frame=${last-first},settb=1/30,setpts=N,setsar=1,format=yuv420p[normalized${index}]`);
  });
  filters.push(`${visible.map((_, index) => `[normalized${index}]`).join("")}concat=n=${visible.length}:v=1:a=0,settb=1/30,setpts=N[base]`);
  return filters.join(";");
}
