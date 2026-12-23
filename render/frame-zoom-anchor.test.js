import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { validateStyleInput } from "../video-processor.js";
import { resolveStyle } from "./styles.js";
import { directorLayoutFilter } from "./director-layout.js";
import { directorForegroundGeometry } from "./director-geometry.js";

// The owner's run log: a zoom pushed Kai half out of frame. Full screen shows a 16:9 picture about 3.2× wider than the
// frame, and a zoom's anchor was a point of that whole picture, so a person framed at 35% across moved off to the side.
// anchorSpace "frame" keeps the point of the finished frame still: whoever is framed stays framed.
const run = (args) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-threads", "1", ...args], { timeout: 120000, maxBuffer: 30 * 1024 * 1024 });
const SW = 640, SH = 360, W = 216, H = 384, PERSON = .35;
// Centre the person (source x 0.35) in the frame: the Full screen picture is fw wide; its centre sits at xPct.
const fw = Math.round(SW * H / SH / 2) * 2, xPct = (W / 2 - PERSON * fw + fw / 2) / W * 100;
const zoom = space => ({ id: "11111111-1111-4111-8111-111111111111", type: "zoom", startSeconds: 0, endSeconds: 2, fromScale: 1.5, toScale: 1.5,
  easing: "linear", anchor: { x: .5, y: .5 }, ...(space ? { anchorSpace: space } : {}) });

function personAt(ctx) {
  let sum = 0, n = 0;
  const row = ctx.getImageData(0, H / 2, W, 1).data;
  for (let x = 0; x < W; x++) { const [r, g, b] = row.slice(x * 4, x * 4 + 3); if (g > 160 && r < 90 && b < 90) { sum += x; n++; } }
  return n ? sum / n : NaN;
}

test("a frame-anchored zoom keeps the framed person in place; the old picture anchor pushed them aside", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "frame-zoom-"));
  try {
    const c = createCanvas(SW, SH), ctx = c.getContext("2d");
    ctx.fillStyle = "#303030"; ctx.fillRect(0, 0, SW, SH);
    ctx.fillStyle = "#10d020"; ctx.fillRect(PERSON * SW - 6, SH / 2 - 40, 12, 80);   // the "person", a green bar at 35%
    fs.writeFileSync(path.join(dir, "s.png"), c.toBuffer("image/png"));
    const source = path.join(dir, "s.mp4");
    run(["-loop", "1", "-i", path.join(dir, "s.png"), "-t", "1", "-r", "30", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", source]);
    const results = {};
    for (const space of [undefined, "frame"]) {
      const overrides = { layout: "fill", source: { xPct, yPct: 50 }, effects: [zoom(space)] };
      validateStyleInput("boxed_red", overrides);   // the render server accepts the new field
      const style = resolveStyle("boxed_red", overrides);
      const script = path.join(dir, `${space || "picture"}.txt`), out = path.join(dir, `${space || "picture"}.mp4`);
      fs.writeFileSync(script, directorLayoutFilter(style, W, H, SW, SH, style.source));
      run(["-filter_complex_threads", "1", "-i", source, "-filter_complex_script", script, "-map", "[base]", "-t", "0.5", "-an",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-pix_fmt", "yuv420p", out]);
      const png = run(["-ss", "0.3", "-i", out, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"]);
      const image = await loadImage(png), canvas = createCanvas(image.width, image.height), cx = canvas.getContext("2d");
      cx.drawImage(image, 0, 0);
      results[space || "picture"] = personAt(cx);
      // The preview's geometry (shared code) agrees with the render.
      const g = directorForegroundGeometry(SW, SH, W, H, "fill", { xPct, yPct: 50, zoom: 1 }, [zoom(space)], .3);
      assert.ok(Math.abs(g.foregroundX + PERSON * g.foregroundWidth - results[space || "picture"]) < 3, `${space || "picture"}: preview geometry matches the render`);
    }
    assert.ok(Math.abs(results.frame - W / 2) < 3, `frame anchor keeps the person centred (x ${results.frame.toFixed(1)} of ${W})`);
    assert.ok(Math.abs(results.picture - W / 2) > 30, `the old anchor pushed them aside (x ${results.picture.toFixed(1)})`);
    console.log(JSON.stringify({ frameWidth: W, centre: W / 2, personX: { oldPictureAnchor: +results.picture.toFixed(1), frameAnchor: +results.frame.toFixed(1) } }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
