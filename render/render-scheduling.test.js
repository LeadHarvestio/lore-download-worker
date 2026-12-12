import test from "node:test";
import assert from "node:assert/strict";
import { faceScanMayStart, renderStartDecision } from "./render-scheduling.js";

test("renders come before face scans and never wait more than 45 s for one", () => {
  // No scan running: start now.
  assert.deepEqual(renderStartDecision({ faceScanActive: false, oldestQueuedAt: 1000, now: 1000 }), { start: true });
  // A scan is running: wait, but only up to 45 s from when the render was queued.
  assert.deepEqual(renderStartDecision({ faceScanActive: true, oldestQueuedAt: 0, now: 10000 }), { start: false, retryInMs: 35050 });
  assert.deepEqual(renderStartDecision({ faceScanActive: true, oldestQueuedAt: 0, now: 45000 }), { start: true });
  // A face scan starts only when no render runs or waits (before: a render queued behind a row of speaker scans).
  assert.equal(faceScanMayStart({ activeRenders: 0, queuedRenders: 0 }), true);
  assert.equal(faceScanMayStart({ activeRenders: 0, queuedRenders: 1 }), false);
  assert.equal(faceScanMayStart({ activeRenders: 1, queuedRenders: 0 }), false);
});
