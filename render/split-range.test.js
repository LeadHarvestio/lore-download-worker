import test from "node:test";
import assert from "node:assert/strict";

test("split shots accept a top pane from 25 % to 75 % of the frame", async () => {
  const { validateSourceEdit } = await import("./source-timing.js");
  const split = topPct => ({ segments: [{ srcStart: 0, srcEnd: 2, transform: { split: { topPct, top: {}, bottom: {} } } }] });
  assert.doesNotThrow(() => validateSourceEdit(split(25), 10));
  assert.doesNotThrow(() => validateSourceEdit(split(75), 10));
  assert.throws(() => validateSourceEdit(split(80), 10));
});
