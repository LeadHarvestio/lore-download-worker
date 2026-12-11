/**
 * At most `concurrency` jobs at once; the rest wait their turn (first come, first served) instead of being refused.
 * A job that waits longer than `maxWaitMs`, or arrives when `maxQueue` are already waiting, is refused with status 429.
 * Several people can run Auto-edit at the same time: each one's quick look waits for a free slot.
 */
export function createLimiter({ concurrency = 1, maxQueue = 8, maxWaitMs = 120000 } = {}) {
  let active = 0;
  const waiting = [];
  const next = () => {
    while (active < concurrency && waiting.length) {
      const entry = waiting.shift();
      clearTimeout(entry.timer);
      active++;
      entry.start();
    }
  };
  const busy = message => Object.assign(new Error(message), { status: 429 });
  return {
    get stats() { return { active, waiting: waiting.length }; },
    run(job, message = "The worker is busy. Try again in a moment.") {
      return new Promise((resolve, reject) => {
        // The slot is free before the caller hears back, so the next job can start right away.
        const done = () => { active--; next(); };
        const start = () => Promise.resolve().then(job).then(value => { done(); resolve(value); }, error => { done(); reject(error); });
        if (active < concurrency) { active++; start(); return; }
        if (waiting.length >= maxQueue) { reject(busy(message)); return; }
        const entry = { start, timer: setTimeout(() => {
          const i = waiting.indexOf(entry);
          if (i >= 0) waiting.splice(i, 1);
          reject(busy(message));
        }, maxWaitMs) };
        entry.timer.unref?.();
        waiting.push(entry);
      });
    },
  };
}
