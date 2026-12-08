import { z } from "zod";
import { motionEffectFields, validMotionFields } from "./director-motion.js";
import { flashFields, validFlashFields } from "./flash.js";

const time = () => z.number().finite().min(0).max(1800);
const unit = () => z.number().finite().min(0).max(1);
// Additive only: do not normalize/default old effect fields.
export const effectSchema = z.object({
  id: z.string().max(80).optional(),
  type: z.enum(["flash", "zoom", "shake", "flicker", "mono", "wipe", "pan"]),
  startSeconds: time(), endSeconds: time(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  opacity: unit().optional(), strengthPct: z.number().finite().min(0).max(3).optional(),
  speedHz: z.number().finite().min(.1).max(2).optional(),
  amount: z.number().finite().min(0).max(.08).optional(), glow: unit().optional(),
  ...motionEffectFields,
  ...flashFields,
}).strict().refine(e => e.endSeconds > e.startSeconds).refine(validMotionFields).refine(validFlashFields);

export function validateMotionEffects(style = {}) {
  if (style.effects !== undefined) z.array(effectSchema).max(30).parse(style.effects);
}

export function zoomExpression(effects, time) {
  let expression = "1";
  for (const e of effects.filter(e => e.type === "zoom")) {
    // rampSeconds: a slow push over the whole piece; without it the classic 0.25 s move.
    const p = `min(max((${time}-${e.startSeconds})/${Math.min(e.rampSeconds ?? .25, e.endSeconds-e.startSeconds)},0),1)`;
    const ease = e.easing === "easeOut" ? `(1-pow(1-${p},3))` :
      e.easing === "easeInOut" ? `(${p}*${p}*(3-2*${p}))` :
      // Launch's push: still, fast through the middle, settles (matches zoomEase in director-motion).
      e.easing === "peakMiddle" ? `if(lt(${p},0.5),16*pow(${p},5),1-16*pow(1-${p},5))` :
      e.easing === "sineOut" ? `sin(PI/2*${p})` : p;
    // The intro slam: from far in to full size, to·(from/to)^((1-p)³).
    const value = e.easing === "slam" ? `${e.toScale}*pow(${e.fromScale / e.toScale},pow(1-${p},3))` : `${e.fromScale}+${e.toScale-e.fromScale}*${ease}`;
    expression = `if(gte(${time},${e.startSeconds})*lt(${time},${e.endSeconds}),${value},${expression})`;
  }
  return expression;
}
