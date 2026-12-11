import test from "node:test";
import assert from "node:assert/strict";
import { createLimiter } from "./limiter.js";

const sleep = ms => new Promise(r => setTimeout(r, ms));
test("limiter: jobs wait their turn instead of being refused", async () => {
  const limit = createLimiter({ concurrency: 1, maxQueue: 4, maxWaitMs: 2000 });
  const order = [];
  let running = 0, most = 0;
  const job = id => async () => { running++; most = Math.max(most, running); order.push(`start ${id}`); await sleep(30); running--; order.push(`end ${id}`); return id; };
  assert.deepEqual(await Promise.all([1, 2, 3].map(id => limit.run(job(id)))), [1, 2, 3]);
  assert.equal(most, 1);
  assert.deepEqual(order, ["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
  assert.deepEqual(limit.stats, { active: 0, waiting: 0 });
});
test("limiter: two at once, a failure frees its slot, a full queue and a long wait are refused with 429", async () => {
  const limit = createLimiter({ concurrency: 2, maxQueue: 1, maxWaitMs: 50 });
  let running = 0, most = 0;
  const slow = ms => async () => { running++; most = Math.max(most, running); await sleep(ms); running--; };
  const a = limit.run(slow(200)), b = limit.run(slow(200));
  const c = limit.run(slow(10), "busy c"), d = limit.run(slow(10), "busy d");
  await assert.rejects(d, e => e.status === 429 && e.message === "busy d"); // queue full
  await assert.rejects(c, e => e.status === 429 && e.message === "busy c"); // waited too long
  await Promise.all([a, b]);
  assert.equal(most, 2);
  await assert.rejects(limit.run(async () => { throw new Error("boom"); }), /boom/);
  assert.equal(await limit.run(async () => "ok"), "ok");
  assert.deepEqual(limit.stats, { active: 0, waiting: 0 });
});
