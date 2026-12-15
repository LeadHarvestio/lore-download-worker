import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { sourceVideoFilter, saturationMixers } from "./video-filters.js";

const weightsOf = mixer => mixer.replace("colorchannelmixer=", "").split(":").map(kv => Number(kv.split("=")[1]));

test("every color mixer weight stays inside FFmpeg's [-2, 2] range", () => {
  for (const saturation of [0, .5, 1.35, 2, 2.08, 2.13, 2.7, 4]) {
    for (const mixer of saturationMixers(saturation)) {
      for (const w of weightsOf(mixer)) assert.ok(w >= -2 && w <= 2, `${saturation}: ${w}`);
    }
  }
});

test("split steps multiply back to the requested saturation", () => {
  for (const saturation of [2.13, 2.7]) {
    const mixers = saturationMixers(saturation);
    assert.equal(mixers.length, 2);
    const s = (weightsOf(mixers[0])[0] - .2126) / (1 - .2126); // rr = .2126(1-s)+s
    assert.ok(Math.abs(s * s - saturation) < 1e-9);
  }
  assert.equal(saturationMixers(1.35).length, 1);
});

test("the failing render's look (punchy at full saturation) builds a filter FFmpeg accepts", () => {
  const filter = sourceVideoFilter({ preset: "punchy", saturation: 2 });
  assert.match(filter, /colorchannelmixer=.*colorchannelmixer=/);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:d=0.2", "-vf", filter.replace(/,$/, ""), "-f", "null", "-"]);
});
