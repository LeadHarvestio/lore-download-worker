import test from "node:test";
import assert from "node:assert/strict";
import { parseFacecam, detectFacecam } from "./facecam.js";

test("parses a found webcam box and drops bad ones", () => {
  const found = parseFacecam(JSON.stringify({ desktop: true, cam: { x: .02, y: .6, w: .3, h: .36 }, face: { x: .17, y: .75, w: .04, h: .08 }, confidence: .95, guessed: false }));
  assert.deepEqual(found, { cam: { x: .02, y: .6, w: .3, h: .36 }, face: { x: .17, y: .75, w: .04, h: .08 }, confidence: .95, guessed: false });
  assert.equal(parseFacecam(JSON.stringify({ desktop: false, reason: "vertical source" })), null);
  assert.equal(parseFacecam(JSON.stringify({ desktop: true, cam: { x: .9, y: 0, w: .3, h: .3 } })), null, "box past the frame");
  assert.equal(parseFacecam(JSON.stringify({ desktop: true, cam: { x: 0, y: 0, w: 0, h: .3 } })), null, "empty box");
});

test("only landscape clips are checked, and a failure is just no box", async () => {
  let calls = 0;
  const execute = (_bin, _args, _options, done) => { calls++; done(new Error("boom")); };
  assert.equal(await detectFacecam("x.mp4", { width: 1080, height: 1920 }, execute), null);
  assert.equal(calls, 0);
  process.env.FACE_MODEL_PATH = new URL(import.meta.url).pathname; // any existing file stands in for the model
  assert.equal(await detectFacecam("x.mp4", { width: 1920, height: 1080 }, execute), null);
  assert.equal(calls, 1);
  const ok = (_bin, _args, _options, done) => done(null, JSON.stringify({ desktop: true, cam: { x: .7, y: 0, w: .3, h: .38 }, confidence: .9 }));
  assert.deepEqual((await detectFacecam("x.mp4", { width: 1920, height: 1080 }, ok)).cam, { x: .7, y: 0, w: .3, h: .38 });
  delete process.env.FACE_MODEL_PATH;
});
