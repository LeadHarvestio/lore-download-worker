/**
 * Renders and face scans share the worker's CPU, so they take turns. Renders come first: no new face scan starts
 * while a render runs or waits, and a render waits for a running scan at most `waitMs`, then runs alongside it.
 * Returns whether queued renders may start now, or how long until they may.
 */
export function renderStartDecision({ faceScanActive, oldestQueuedAt, now = Date.now(), waitMs = 45000 }) {
  if (!faceScanActive || !Number.isFinite(oldestQueuedAt)) return { start: true };
  const waited = now - oldestQueuedAt;
  return waited >= waitMs ? { start: true } : { start: false, retryInMs: waitMs - waited + 50 };
}
/** A face scan may start only when no render is running or waiting. */
export const faceScanMayStart = ({ activeRenders, queuedRenders }) => activeRenders === 0 && queuedRenders === 0;
