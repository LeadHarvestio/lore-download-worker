import test from "node:test";
import assert from "node:assert/strict";
import { clampSourceEditToDuration } from "./clamp-edit.js";
import { validateSourceEdit } from "./source-edit.js";

test("a cut ending a little past the file is trimmed to it; one far past is left for validation to refuse", () => {
  const edit = { segments: [{ srcStart: 3.67, srcEnd: 20 }, { srcStart: 40.39, srcEnd: 41.85, transform: { zoom: 2 } }] };
  const trimmed = clampSourceEditToDuration(edit, 41.23);
  assert.deepEqual(trimmed.segments.at(-1), { srcStart: 40.39, srcEnd: 41.23, transform: { zoom: 2 } });
  assert.equal(validateSourceEdit(trimmed, 41.23).segments.length, 2);
  // A last piece that starts at the very end is dropped.
  assert.deepEqual(clampSourceEditToDuration({ segments: [{ srcStart: 0, srcEnd: 10 }, { srcStart: 10.98, srcEnd: 11.5 }] }, 11).segments, [{ srcStart: 0, srcEnd: 10 }]);
  // Inside the file: unchanged. Far past: unchanged (and refused).
  assert.equal(clampSourceEditToDuration(edit, 45), edit);
  const far = { segments: [{ srcStart: 0, srcEnd: 50 }] };
  assert.equal(clampSourceEditToDuration(far, 41.23), far);
  assert.throws(() => validateSourceEdit(far, 41.23), /beyond the original video/);
});
