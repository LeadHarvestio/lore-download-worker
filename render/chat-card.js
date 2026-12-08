import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { createCanvas } from "@napi-rs/canvas";
import { z } from "zod";
import { loadFonts } from "./headline.js";

/** A chat message shown as a card while the streamer reads it out (Launch's "chat card"). */
export const chatCardSchema = z.object({
  id: z.string().max(80).optional(),
  startSeconds: z.number().finite().min(0).max(1800), endSeconds: z.number().finite().min(0).max(1800),
  author: z.string().trim().min(1).max(40), text: z.string().trim().min(1).max(220),
  platform: z.enum(["twitch", "youtube", "kick"]).default("twitch"),
  yPct: z.number().finite().min(10).max(90).default(64), widthPct: z.number().finite().min(40).max(96).default(86),
  hideCaptions: z.boolean().optional(),
}).strict().refine(c => c.endSeconds > c.startSeconds, "Chat card end must follow its start.");
export const CHAT_COLORS = { twitch: "#A970FF", youtube: "#FF4E45", kick: "#53FC18" };
const ROOT = path.resolve("uploads", "chat-cards");

function wrap(ctx, text, maxWidth, maxLines) {
  const words = text.split(/\s+/), lines = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width <= maxWidth || !line) line = next;
    else { lines.push(line); line = word; }
    if (lines.length === maxLines) break;
  }
  if (lines.length < maxLines && line) lines.push(line);
  if (lines.length === maxLines && words.join(" ").length > lines.join(" ").length) lines[maxLines - 1] = lines[maxLines - 1].replace(/\s*\S*$/, "…");
  return lines;
}

/** Layout shared with the editor preview: sizes are fractions of the card width. */
export function chatCardLayout(width) {
  return { pad: Math.round(width * .045), radius: Math.round(width * .045), author: Math.round(width * .058),
    body: Math.round(width * .062), line: Math.round(width * .078), badge: Math.round(width * .05) };
}

/** Draws the card to a PNG once per content and size; returns the file path. */
export async function renderChatCard(card, frameWidth) {
  const parsed = chatCardSchema.parse(card);
  const width = Math.max(120, Math.round(frameWidth * parsed.widthPct / 100));
  const key = createHash("sha256").update(JSON.stringify([parsed.author, parsed.text, parsed.platform, width, 2])).digest("hex");
  const file = path.join(ROOT, `${key}.png`);
  if (await fs.stat(file).catch(() => null)) return file;
  loadFonts();
  const L = chatCardLayout(width);
  const measure = createCanvas(10, 10).getContext("2d");
  measure.font = `${L.body}px "Archivo Black"`;
  // The card font has no emoji; drop them rather than draw empty boxes.
  const text = parsed.text.replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "").replace(/\s+/g, " ").trim() || "…";
  const lines = wrap(measure, text, width - L.pad * 2, 3);
  const height = L.pad * 2 + L.author + Math.round(L.line * .35) + lines.length * L.line;
  const canvas = createCanvas(width, height), ctx = canvas.getContext("2d");
  ctx.fillStyle = "rgba(14,14,16,0.92)";
  ctx.beginPath(); ctx.roundRect(0, 0, width, height, L.radius); ctx.fill();
  ctx.strokeStyle = "rgba(255,255,255,0.10)"; ctx.lineWidth = Math.max(1, width * .003); ctx.stroke();
  const color = CHAT_COLORS[parsed.platform];
  ctx.fillStyle = color;
  ctx.beginPath(); ctx.arc(L.pad + L.badge / 2, L.pad + L.author * .55, L.badge / 2, 0, Math.PI * 2); ctx.fill();
  ctx.textBaseline = "alphabetic";
  ctx.font = `${L.author}px "Archivo Black"`; ctx.fillStyle = color;
  ctx.fillText(parsed.author, L.pad + L.badge + L.pad * .5, L.pad + L.author * .9);
  ctx.font = `${L.body}px "Archivo Black"`; ctx.fillStyle = "#FFFFFF";
  lines.forEach((text, i) => ctx.fillText(text, L.pad, L.pad + L.author + Math.round(L.line * .35) + (i + 1) * L.line - L.line * .22));
  await fs.mkdir(ROOT, { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, await canvas.encode("png"));
  await fs.rename(temp, file);
  return file;
}
