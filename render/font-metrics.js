import { readFileSync } from "node:fs";
import path from "node:path";
import { FONT_DIR } from "./headline.js";

/**
 * How much bigger an ASS font size must be than a canvas (CSS px) one to draw the same letters.
 *
 * The editor preview and the caption fitting measure fonts the way a browser does: size = the em. libass (which burns
 * the captions into the video) sizes a font so its Windows ascent + descent (OS/2 usWinAscent + usWinDescent) equals
 * the size, as VSFilter did. For Anton that line is 1.73 em, so the same number drew captions at 58% of the preview's
 * size; Integral CF at 83%; Block Stamp (0.83 em) at 122%. Multiplying by this ratio makes the two match.
 */
const cache = new Map();
export function assFontScale(file) { return metrics(file).scale; }
/**
 * How far below the canvas position libass draws a line, as a share of the (canvas) font size. libass centres the
 * Windows ascent/descent box on the position (\an5); a canvas "middle" baseline centres the ascent/descent box of the
 * hhea table. For Anton that put exported captions 12% of their size lower than the preview.
 */
export function assCenterDrop(file) { return metrics(file).drop; }
function metrics(file) {
  if (!file) return { scale: 1, drop: 0 };
  if (cache.has(file)) return cache.get(file);
  let scale = 1, drop = 0;
  try {
    const font = readFileSync(path.isAbsolute(file) ? file : path.join(FONT_DIR, file));
    const tables = new Map();
    const count = font.readUInt16BE(4);
    for (let i = 0; i < count; i++) {
      const at = 12 + i * 16;
      tables.set(font.toString("latin1", at, at + 4), font.readUInt32BE(at + 8));
    }
    const head = tables.get("head"), os2 = tables.get("OS/2");
    if (head !== undefined && os2 !== undefined) {
      const unitsPerEm = font.readUInt16BE(head + 18);
      const winAscent = font.readUInt16BE(os2 + 74), winDescent = font.readUInt16BE(os2 + 76);
      if (unitsPerEm > 0 && winAscent + winDescent > 0) scale = (winAscent + winDescent) / unitsPerEm;
      const hhea = tables.get("hhea");
      if (unitsPerEm > 0 && hhea !== undefined) {
        const ascent = font.readInt16BE(hhea + 4), descent = font.readInt16BE(hhea + 6);
        drop = ((winAscent - winDescent) - (ascent + descent)) / 2 / unitsPerEm;
      }
    }
  } catch { /* An unreadable font keeps the old sizing. */ }
  const result = { scale, drop };
  cache.set(file, result);
  return result;
}
