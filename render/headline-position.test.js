import test from "node:test";
import assert from "node:assert/strict";
import { headlineOverlayX } from "./headline-position.js";
import fs from "node:fs";

test("legacy centering is unchanged", () => assert.equal(headlineOverlayX({},1080,400),340));
test("explicit centers move in either direction", () => {
  assert.equal(headlineOverlayX({xPct:25},1080,400),70);
  assert.equal(headlineOverlayX({xPct:75},1080,400),610);
});
test("cover box keeps established priority", () =>
  assert.equal(headlineOverlayX({xPct:75,coverBox:{xPct:25}},1080,400),70));
test("invalid coordinates fail explicitly", () => {
  for (const xPct of [NaN,Infinity,-1,101,"25",null]) assert.throws(()=>headlineOverlayX({xPct},1080,400));
});
test("final renderer uses position helper and recipe advertises support", () => {
  const process = fs.readFileSync(new URL("./process.js",import.meta.url),"utf8");
  assert.match(process,/headlineOverlayX\(style\.headline, width, hl\.width\)/);
  assert.match(fs.readFileSync(new URL("./live-preview.js",import.meta.url),"utf8"),/headlinePosition: 1/);
  assert.match(fs.readFileSync(new URL("../server.js",import.meta.url),"utf8"),/headlinePosition: 1/);
});
