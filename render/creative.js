import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { lookup } from "node:dns/promises";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { sourceVideoFilter } from "./video-filters.js";
import { affineFilter } from "./affine-transform.js";
import { flashOpacity, LAUNCH_WIPE, LAUNCH_PAN, launchWipeSeconds } from "./director-motion.js";
import { flashOpacityAt, isFlashV2 } from "./flash.js";
import { buildSmoothFlashFilters } from "./flash-filter.js";
import { chatCardSchema, renderChatCard } from "./chat-card.js";

const CHAT_ASSET = "00000000-0000-4000-8000-00000000c4a7";
const easeExpr = p => `(${p})*(${p})*(3-2*(${p}))`;
// Launch's transition timings (seconds), shared with the editor preview (launchWipePanel / panShift).
const WIPE = { ...LAUNCH_WIPE, total: launchWipeSeconds }, PAN = LAUNCH_PAN;

const ROOT = path.resolve("uploads", "context-assets");
const UUID = /^[a-f0-9-]{36}$/;
const HEX = /^#[a-f0-9]{6}$/i;
const pending = new Map();
const active = (start, end, offset) => `between(t+${offset},${start},${end})`;
/**
 * Where the app serves its editing assets: Replit and Railway app domains, plus any custom domain listed in
 * ASSET_HOSTS (comma-separated host names, e.g. "clips.example.com"). Only the exact asset path is ever fetched.
 */
export function allowedAssetHost(hostname, extra = process.env.ASSET_HOSTS) {
  const host = String(hostname || "").toLowerCase();
  if (/\.(replit\.app|replit\.dev|up\.railway\.app)$/.test(host)) return true;
  return String(extra || "").split(",").map(h => h.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter(Boolean).includes(host);
}
export function validateAssetUrl(value, assetId) {
  const url = new URL(value);
  const entries = [...url.searchParams];
  const signedMediaQuery = entries.length === 2 &&
    entries.filter(([name]) => name === "mediaExpires").length === 1 &&
    entries.filter(([name]) => name === "mediaSignature").length === 1 &&
    /^\d{10}$/.test(url.searchParams.get("mediaExpires") || "") &&
    /^[a-f0-9]{64}$/.test(url.searchParams.get("mediaSignature") || "");
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") ||
      !allowedAssetHost(url.hostname) ||
      url.pathname !== `/api/editing-assets/${assetId}/file` || url.hash ||
      (url.search && !signedMediaQuery)) throw new Error("Invalid context asset URL.");
  return url;
}
const privateIP = ip => /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|224\.|255\.|::|f[cd]|fe80)/i.test(ip) ||
  ip.includes("::ffff:") || /^(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|198\.(18|19)\.)/.test(ip);
async function downloadAsset(layer) {
  if (!UUID.test(layer.assetId)) throw new Error("Invalid context asset identity.");
  let url = validateAssetUrl(layer.assetUrl, layer.assetId);
  const key = createHash("sha256").update(url.href).digest("hex");
  const dest = path.join(ROOT, `${key}.${layer.kind === "audio" ? "mp3" : layer.kind !== "video" ? "png" : "mp4"}`);
  await fs.mkdir(ROOT, { recursive: true });
  if (await fs.stat(dest).catch(() => null)) return dest;
  if (pending.has(key)) return pending.get(key);
  const task = (async () => {
    const temp = `${dest}.${randomUUID()}.tmp`;
    try {
      for (let redirects = 0; redirects <= 3; redirects++) {
        const addresses = await lookup(url.hostname, { all: true });
        if (!addresses.length || addresses.some(a => privateIP(a.address))) throw new Error("Context asset resolved to a private network.");
        const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(180000) });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          url = validateAssetUrl(new URL(response.headers.get("location"), url).href, layer.assetId);
          continue;
        }
        if (!response.ok || !response.body) throw new Error(`Context asset download failed (${response.status}).`);
        await pipeline(Readable.fromWeb(response.body), (await import("node:fs")).createWriteStream(temp));
        await fs.rename(temp, dest);
        return dest;
      }
      throw new Error("Too many context asset redirects.");
    } finally { await fs.rm(temp, { force: true }); }
  })();
  pending.set(key, task);
  try { return await task; } finally { pending.delete(key); }
}

// Alpha-silhouette dilation produces a clean white edge; the blurred halo is
// separate, so a glow never turns into a rectangular PNG border.
export async function edgedCutout(file, width, glow, cacheDir = ROOT) {
  if (!glow?.enabled) return file;
  const hash = createHash("sha256").update(JSON.stringify([file, width, glow])).digest("hex");
  const dest = path.join(cacheDir, `${hash}.png`);
  if (await fs.stat(dest).catch(() => null)) return dest;
  const image = await loadImage(file);
  const height = Math.round(image.height * width / image.width);
  const edge = Math.max(0, Number(glow.widthPct) || 0) * 1080 / 100;
  const blur = Math.max(0, Number(glow.blurPct) || 0) * 1080 / 100;
  const padding = Math.ceil(edge + blur * 2 + 2);
  const silhouette = createCanvas(width, height), mask = silhouette.getContext("2d");
  mask.drawImage(image, 0, 0, width, height); mask.globalCompositeOperation = "source-in";
  mask.fillStyle = HEX.test(glow.color) ? glow.color : "#FFFFFF"; mask.fillRect(0, 0, width, height);
  const output = createCanvas(width + padding * 2, height + padding * 2), ctx = output.getContext("2d");
  ctx.shadowColor = mask.fillStyle; ctx.shadowBlur = blur;
  ctx.drawImage(silhouette, padding, padding); ctx.shadowBlur = 0;
  for (let i = 0; i < 24 && edge > 0; i++) {
    const angle = i * Math.PI / 12;
    ctx.drawImage(silhouette, padding + Math.cos(angle) * edge, padding + Math.sin(angle) * edge);
  }
  ctx.drawImage(image, padding, padding, width, height);
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(dest, output.toBuffer("image/png"));
  return dest;
}

export { downloadAsset };
export async function prepareCreativeInputs({ style, args, nextIndex, width, height, duration, previewAt, originalPath, originalIndex, initialLabel = "base" }, resolver = downloadAsset) {
  const offset = previewAt ?? 0;
  const rawLayers = style.layers || [], effects = style.effects || [];
  if (!Array.isArray(rawLayers) || rawLayers.length > 13 || !Array.isArray(effects) || effects.length > 30) throw new Error("Invalid creative layer count.");
  // Chat cards are drawn here as images and then placed like any other image layer.
  const cards = Array.isArray(style.chatCards) ? style.chatCards.map(card => chatCardSchema.parse(card)) : [];
  if (cards.length > 3) throw new Error("At most 3 chat cards.");
  const chatLayers = await Promise.all(cards.map(async card => ({ kind: "image", assetId: CHAT_ASSET, chatFile: await renderChatCard(card, width),
    startSeconds: card.startSeconds, endSeconds: card.endSeconds, xPct: 50, yPct: card.yPct, widthPct: card.widthPct, heightPct: 45,
    mode: "overlay", enterAnimation: "pop" })));
  const layers = [...rawLayers.map(layer => {
    if (layer.anchor === undefined) return layer;
    if (layer.anchor !== "end" || !Number.isFinite(layer.mediaDurationSeconds) || layer.mediaDurationSeconds <= 0 || layer.mediaDurationSeconds > 10) throw new Error("Invalid end-anchored animation.");
    return { ...layer, startSeconds: Math.max(0, duration - layer.mediaDurationSeconds), endSeconds: duration };
  }), ...chatLayers];
  let index = nextIndex, mainIndex = originalIndex;
  if (layers.some(l => l.mode !== "overlay") && mainIndex === undefined) {
    mainIndex = index++; if (previewAt !== undefined) args.push("-ss", String(previewAt));
    args.push("-i", originalPath);
  }
  const entries = [];
  for (const layer of layers) {
    if (layer.placement !== undefined && !["over-video", "under-video"].includes(layer.placement)) throw new Error("Invalid layer placement.");
    if (!["cutout", "video", "image"].includes(layer.kind) || !UUID.test(layer.assetId) ||
        !Number.isFinite(layer.startSeconds) || !Number.isFinite(layer.endSeconds) || layer.endSeconds <= layer.startSeconds) throw new Error("Invalid timed context layer.");
    if (previewAt !== undefined && (previewAt < layer.startSeconds || previewAt >= layer.endSeconds)) continue;
    let file = layer.chatFile || await resolver(layer);
    let targetWidth = Math.max(2, Math.round(width * layer.widthPct / 100));
    if (layer.affine && layer.kind === "cutout" && layer.glow?.enabled) {
      const image = await loadImage(file);
      targetWidth = Math.max(2, Math.round(Math.min(targetWidth, height * layer.heightPct / 100 * image.width / image.height)));
    }
    if (layer.kind === "cutout") file = await edgedCutout(file, targetWidth, layer.glow);
    if (layer.kind !== "video") args.push("-loop", "1", "-t", String(layer.endSeconds - layer.startSeconds), "-i", file);
    else {
      const seek = (layer.trimStartSeconds || 0) + (previewAt === undefined ? 0 : previewAt - layer.startSeconds);
      args.push("-ss", String(seek), "-t", String(layer.endSeconds - layer.startSeconds), "-i", file);
    }
    entries.push({ layer, index: index++, edged: layer.kind === "cutout" && layer.glow?.enabled, targetWidth });
  }
  const filters = [], audioFilters = [], audioLabels = []; let current = initialLabel;
  for (const [n, entry] of entries.entries()) {
    const { layer: l, index: input } = entry;
    const label = `context${n}`, output = `contextbase${n}`, start = previewAt === undefined ? l.startSeconds : 0;
    const enable = active(l.startSeconds, l.endSeconds, offset);
    if (l.audio === true && previewAt === undefined) {
      const audioLabel = `contextaudio${n}`;
      audioFilters.push(`[${input}:a]atrim=duration=${l.endSeconds - l.startSeconds},asetpts=PTS-STARTPTS,adelay=${Math.round(l.startSeconds * 1000)}:all=1,apad,atrim=duration=${duration},aformat=sample_rates=44100:channel_layouts=stereo[${audioLabel}]`);
      audioLabels.push(audioLabel);
    }
    const split = l.kind !== "cutout" && l.mode !== "overlay";
    const w = split ? width : Math.round(width * l.widthPct / 100);
    const h = split ? Math.round(height / 2) : Math.round(height * l.heightPct / 100);
    let size = l.kind === "image"
      ? split ? `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,`
        : `scale=${w}:${h}:force_original_aspect_ratio=decrease,`
      : l.kind === "cutout"
      ? entry.edged ? "" : `scale=${w}:-1,`
      : `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},`;
    // Versioned affine overlays use the same contain fit as the browser, for
    // images, cutouts and video alike. Legacy recipes retain their old fit.
    if (l.affine) size = entry.edged ? "" : `scale=${w}:${h}:force_original_aspect_ratio=decrease,`;
    if (l.affine) size += affineFilter(l.affine).slice(1) + ",";
    const elapsed = previewAt === undefined ? 0 : previewAt - l.startSeconds;
    const entryDuration = .15;
    let animation = "";
    if (l.enterAnimation === "fade") animation = previewAt === undefined
      ? `fade=t=in:st=0:d=${entryDuration}:alpha=1,`
      : `colorchannelmixer=aa=${Math.min(1, elapsed / entryDuration)},`;
    if (l.enterAnimation === "pop") {
      const factor = previewAt === undefined ? `(.82+.18*min(t/${entryDuration}\\,1))` : String(.82 + .18 * Math.min(elapsed / entryDuration, 1));
      animation = `scale=w='iw*${factor}':h='ih*${factor}':eval=frame,`;
    }
    filters.push(`[${input}:v]${size}format=rgba,${animation}setpts=PTS-STARTPTS+${start}/TB[${label}]`);
    if (split) {
      const source = style.layout === "fill" ? {} : style.source || {};
      const left = (source.cropLeftPct || 0) / 100, top = (source.cropTopPct || 0) / 100;
      const cw = 1 - left - (source.cropRightPct || 0) / 100, ch = 1 - top - (source.cropBottomPct || 0) / 100;
      const zoom = source.zoom || 1;
      const mainW = Math.ceil(w * zoom / 2) * 2, mainH = Math.ceil(h * zoom / 2) * 2;
      filters.push(`[${mainIndex}:v]crop=iw*${cw}:ih*${ch}:iw*${left}:ih*${top},${sourceVideoFilter(style.videoFilter)}scale=${mainW}:${mainH}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1[splitmain${n}]`);
      const mainY = l.mode === "split-top" ? h : 0, contextY = l.mode === "split-top" ? 0 : h;
      filters.push(`[${current}][splitmain${n}]overlay=0:${mainY}:enable='${enable}'[splitbase${n}]`);
      filters.push(`[splitbase${n}][${label}]overlay=0:${contextY}:eof_action=pass:enable='${enable}'[${output}]`);
    } else {
      filters.push(`[${current}][${label}]overlay=x=W*${l.xPct / 100}-w/2:y=H*${l.yPct / 100}-h/2:eof_action=pass:enable='${enable}'[${output}]`);
    }
    current = output;
  }
  const shakes = effects.filter(effect => effect.type === "shake");
  if (shakes.length) {
    for (const effect of shakes) if (!Number.isFinite(effect.strengthPct) || effect.strengthPct < 0 || effect.strengthPct > 3 ||
      !Number.isFinite(effect.startSeconds) || !Number.isFinite(effect.endSeconds) || effect.endSeconds <= effect.startSeconds) throw new Error("Invalid shake interval or strength.");
    // Classic shakes: an even shake at the strongest active strength. Impact shakes (Launch's hit): each one hits within
    // 0.06 s and dies away by its end, 7 Hz across and 8 Hz up and down (impactShake in director-motion).
    const classic = shakes.filter(e => e.shape !== "impact"), impact = shakes.filter(e => e.shape === "impact");
    const impactSize = e => ({ x: .012 * width * e.strengthPct / 1.2, y: .01 * height * e.strengthPct / 1.2 });
    const maximum = Math.max(0, ...classic.map(e => width * e.strengthPct / 100), ...impact.map(e => Math.max(impactSize(e).x, impactSize(e).y)));
    const amplitude = classic.length ? classic.map(e => `${width * e.strengthPct / 100}*${active(e.startSeconds, e.endSeconds, offset)}`).reduce((a, b) => `max(${a},${b})`) : "0";
    const tau = e => `(t+${offset}-${e.startSeconds})`;
    const envelope = e => `${active(e.startSeconds, e.endSeconds, offset)}*sin(PI/2*min(1,${tau(e)}/0.06))*pow(1-${tau(e)}/${e.endSeconds - e.startSeconds},2)`;
    const impactX = impact.map(e => `+${impactSize(e).x}*${envelope(e)}*sin(2*PI*7*${tau(e)})`).join("");
    const impactY = impact.map(e => `+${impactSize(e).y}*${envelope(e)}*sin(2*PI*8*${tau(e)}+1.2)`).join("");
    const enable = shakes.map(e => active(e.startSeconds, e.endSeconds, offset)).join("+");
    const margin = Math.ceil(maximum + 2);
    filters.push(`[${current}]split=2[still][shakeinput]`);
    filters.push(`[shakeinput]scale=${width + margin * 2}:${height + margin * 2},crop=${width}:${height}:x='${margin}+(${amplitude})*sin((t+${offset})*53)${impactX}':y='${margin}+(${amplitude})*cos((t+${offset})*47)${impactY}'[shaken]`);
    filters.push(`[still][shaken]overlay=0:0:enable='${enable}'[shakesbase]`);
    current = "shakesbase";
  }
  // Canvas composites regular flicker before the new blended flash pass.
  // Keep the legacy order byte-for-byte when no blended flash was authored.
  const blendedFlash = e => e.type === "flash" && (e.blend !== undefined || e.envelope !== undefined);
  // Solid (normal-blend) smooth hits are painted like blended flashes; screen hits keep the shared pass.
  const solidHit = e => isFlashV2(e) && e.blend === "normal";
  const legacyEffects = effects.filter(e => !isFlashV2(e) || solidHit(e));
  // Black & white drains the picture first, so a white flash after it lands on colour.
  const orderedEffects = [...legacyEffects.filter(e => e.type === "mono"),
    ...legacyEffects.filter(e => e.type !== "mono" && !blendedFlash(e)), ...legacyEffects.filter(blendedFlash)];
  for (const [n, effect] of orderedEffects.entries()) {
    if (effect.type === "shake" || effect.type === "zoom") continue;
    if (!Number.isFinite(effect.startSeconds) || !Number.isFinite(effect.endSeconds) || effect.endSeconds <= effect.startSeconds) throw new Error("Invalid effect interval.");
    const output = `effect${n}`, enable = active(effect.startSeconds, effect.endSeconds, offset);
    if (effect.type === "mono") {
      const ramp = Math.min(effect.rampSeconds ?? 1, effect.endSeconds - effect.startSeconds);
      if (!(ramp > 0)) throw new Error("Invalid black-and-white drain.");
      // Saturation per frame: smooth drain to grey over the ramp, held, colour back at the end.
      const p = `min(max((t+${offset}-${effect.startSeconds})/${ramp},0),1)`;
      const saturation = previewAt === undefined
        ? `if(between(t+${offset},${effect.startSeconds},${effect.endSeconds}),1-${p}*${p}*(3-2*${p}),1)`
        : String((() => { const q = Math.min(1, Math.max(0, (offset - effect.startSeconds) / ramp)); return offset >= effect.startSeconds && offset < effect.endSeconds ? 1 - q * q * (3 - 2 * q) : 1; })());
      filters.push(`[${current}]hue=s='${saturation}'[${output}]`);
    } else if (effect.type === "flash") {
      const solid = isFlashV2(effect);
      if (!HEX.test(effect.color) || !(solid ? effect.peakOpacity >= 0 && effect.peakOpacity <= 1 : effect.opacity >= 0 && effect.opacity <= 1))
        throw new Error("Invalid flash color or strength.");
      if (effect.blend === undefined && effect.envelope === undefined) {
        filters.push(`[${current}]drawbox=x=0:y=0:w=iw:h=ih:color=${effect.color.replace("#", "0x")}@${effect.opacity}:t=fill:enable='${enable}'[${output}]`);
      } else {
        const commands = [];
        const strength = t => solid ? flashOpacityAt(effect, t) : flashOpacity(effect, t);
        const opacity = t => (effect.blend ?? "normal") === "normal" ? 1-strength(t) : strength(t);
        if (previewAt === undefined) for (let frame = Math.max(0, Math.ceil(effect.startSeconds*30));
          frame <= Math.ceil(Math.min(duration,effect.endSeconds)*30); frame++) {
          const t = frame/30;
          // sendcmd uses microseconds; rounding UP delays a command one frame.
          commands.push(`${(Math.floor(t*1e6)/1e6).toFixed(6)} blend@directorflash${n} all_opacity ${opacity(t).toFixed(8)}`);
        }
        const clock = commands.length ? `sendcmd=c='${commands.join(";")}',` : "";
        const rgb = [1,3,5].map(i=>parseInt(effect.color.slice(i,i+2),16));
        filters.push(`[${current}]${clock}format=gbrp,split=2[flashbase${n}][flashcolorin${n}]`);
        filters.push(`[flashcolorin${n}]lutrgb=r=${rgb[0]}:g=${rgb[1]}:b=${rgb[2]}[flashcolor${n}]`);
        filters.push(`[flashbase${n}][flashcolor${n}]blend@directorflash${n}=all_mode=${effect.blend ?? "normal"}:all_opacity=${opacity(offset)}:enable='gte(t+${offset},${effect.startSeconds})*lt(t+${offset},${effect.endSeconds})'[${output}]`);
      }
    } else if (effect.type === "wipe" && effect.shape === "launch") {
      // Launch's wipe: a white panel with a soft 25 % edge rises from the bottom (cover), holds white over the cut,
      // then clears upward (reveal), on 2.2-power curves; the cut sits where the cover ends (launchWipePanel).
      const L = effect.endSeconds - effect.startSeconds, f = WIPE.feather, PH = Math.ceil(height * (1 + 2 * f) / 2) * 2;
      const a = WIPE.cover / WIPE.total, h = WIPE.hold / WIPE.total, r = WIPE.reveal / WIPE.total;
      const tau = previewAt === undefined ? `min(max((t+${offset}-${effect.startSeconds})/${L},0),1)` : String(Math.min(1, Math.max(0, (offset - effect.startSeconds) / L)));
      const edge = I => `(${1 + f}-(${I})*${1 + 2 * f})`;
      const y = `if(lt(${tau},${a}),${height}*${edge(`pow(${tau}/${a},2.2)`)},if(lt(${tau},${a + h}),${-f * height},${height}*${edge(`1-pow(1-min(1,(${tau}-${a + h})/${r}),2.2)`)}-${(1 + 2 * f) * height}))`;
      const fh = Math.max(1, Math.round(f * height));
      // The panel is drawn once (one frame, looped): white with alpha ramps of f·H at its top and bottom.
      filters.push(`color=c=white:s=${width}x${PH}:r=30:d=1,format=rgba,geq=r=255:g=255:b=255:a='255*min(1,min(Y/${fh},(${PH}-1-Y)/${fh}))',trim=end_frame=1,loop=loop=-1:size=1,setpts=N/30/TB[wipepanel${n}]`);
      filters.push(`[${current}][wipepanel${n}]overlay=x=0:y='${y}':eval=frame:shortest=1:enable='${enable}'[${output}]`);
    } else if (effect.type === "wipe") {
      // A panel sweeps across and covers the frame exactly at the middle of the window (the cut).
      const color = HEX.test(effect.color ?? "") ? effect.color : "#000000";
      const length = effect.endSeconds - effect.startSeconds;
      const p = previewAt === undefined ? `min(max((t+${offset}-${effect.startSeconds})/${length},0),1)`
        : String(Math.min(1, Math.max(0, (offset - effect.startSeconds) / length)));
      filters.push(`color=c=${color.replace("#", "0x")}:s=${width}x${height}:r=30:d=${Math.max(.1, duration)}[wipepanel${n}]`);
      filters.push(`[${current}][wipepanel${n}]overlay=x='-W+2*W*(${easeExpr(p)})':y=0:eval=frame:enable='${enable}'[${output}]`);
    } else if (effect.type === "pan") {
      // A whip pan: the picture slides out to the left and back in from the right, blurred, wrapping around.
      const half = (effect.endSeconds - effect.startSeconds) / 2, mid = effect.startSeconds + half;
      const time = previewAt === undefined ? `(t+${offset})` : String(offset);
      const a = `min(max((${time}-${effect.startSeconds})/${half},0),1)`, b = `min(max((${time}-${mid})/${half},0),1)`;
      // Launch's whip: half a frame out on a cubic in 0.14 s, the cut, then the rest of the way on a damped spring
      // that overshoots a little and settles (0.34 s); the picture wraps around (panShift).
      const lead = PAN.out / (PAN.out + PAN.in), u = `min(max((${time}-${effect.startSeconds})/${effect.endSeconds - effect.startSeconds},0),1)`;
      const q = `max(0,(${u}-${lead})/${1 - lead})`;
      const spring = `(1-exp(-5*${q})*cos(1.8*PI*${q})*(1-pow(${q},4)))`;
      const travel = `if(lt(${u},${lead}),0.5*pow(${u}/${lead},3),0.5+0.5*${spring})`;
      // Wrapped into (-W, 0]: the picture slides left, the next copy follows it in from the right.
      const shift = effect.shape === "launch" ? `-${width}*(${travel}-floor(${travel}))`
        : `if(lt(${time},${mid}),-${width}*pow(${a},3),${width}*pow(1-${b},3))`;
      filters.push(`[${current}]split=2[panbase${n}][panmove${n}]`);
      filters.push(`[panmove${n}]gblur=sigma=${Math.round(width * .03)}:sigmaV=0.01:enable='${enable}',split=2[pana${n}][panb${n}]`);
      filters.push(`color=c=black:s=${width}x${height}:r=30:d=${Math.max(.1, duration)}[pancanvas${n}]`);
      filters.push(`[pancanvas${n}][pana${n}]overlay=x='${shift}':y=0:eval=frame[panone${n}]`);
      filters.push(`[panone${n}][panb${n}]overlay=x='if(gt(${shift},0),${shift}-${width},${shift}+${width})':y=0:eval=frame[panned${n}]`);
      filters.push(`[panbase${n}][panned${n}]overlay=0:0:enable='${enable}'[${output}]`);
    } else if (effect.type === "flicker") {
      const speed = effect.speedHz ?? .8, amount = effect.amount ?? .025, glow = effect.glow ?? .2;
      if (!Number.isFinite(speed) || speed < .1 || speed > 2 ||
          !Number.isFinite(amount) || amount < 0 || amount > .08 ||
          !Number.isFinite(glow) || glow < 0 || glow > 1) throw new Error("Invalid subtle flicker controls.");
      // Source layers only: text/caption composition happens after this stage.
      // Evaluate the pulse once per output frame, not millions of times per
      // pixel. Native screen blends implement the same white lift + bloom.
      const pulseAt = time => time < effect.startSeconds || time >= effect.endSeconds ? 0 :
        amount * (.5 - .5 * Math.cos(2 * Math.PI * speed * (time - effect.startSeconds)));
      const initial = pulseAt(offset);
      const commands = [];
      if (previewAt === undefined) {
        if (!Number.isFinite(duration) || duration < 0) throw new Error("Invalid flicker duration.");
        for (let frame = Math.max(0, Math.ceil(effect.startSeconds * 30));
             frame <= Math.ceil(Math.min(duration, effect.endSeconds) * 30); frame++) {
          const time = frame / 30, pulse = pulseAt(time);
          commands.push(`${time.toFixed(6)} blend@flickerflash${n} all_opacity ${pulse.toFixed(8)}, blend@flickerbloom${n} all_opacity ${(pulse * glow).toFixed(8)}`);
        }
      }
      const clock = commands.length ? `sendcmd=c='${commands.join(";")}',` : "";
      filters.push(`[${current}]${clock}format=gbrp,split=3[flickerbase${n}][flickerbloom${n}][flickerwhiteinput${n}]`);
      filters.push(`[flickerwhiteinput${n}]lutrgb=r=255:g=255:b=255[flickerwhite${n}]`);
      filters.push(`[flickerbloom${n}]gblur=sigma=${2 + glow * 10}[flickerglow${n}]`);
      filters.push(`[flickerbase${n}][flickerwhite${n}]blend@flickerflash${n}=all_mode=screen:all_opacity=${initial}:enable='${enable}'[flickerlift${n}]`);
      filters.push(`[flickerlift${n}][flickerglow${n}]blend@flickerbloom${n}=all_mode=screen:all_opacity=${initial * glow}:enable='${enable}'[${output}]`);
    } else throw new Error("Unsupported video effect.");
    current = output;
  }
  const smooth = buildSmoothFlashFilters(current, "smoothflashout", effects.filter(e => isFlashV2(e) && !solidHit(e)), width, height, offset);
  filters.push(...smooth.filters);
  current = smooth.label;
  return { filters, label: current, nextIndex: index, audioFilters, audioLabels };
}
