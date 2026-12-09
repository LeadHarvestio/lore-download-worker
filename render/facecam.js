// Finds a streamer's webcam box in a desktop capture (detect-facecam.py), so the app can offer the Desktop layouts.
// Best effort: null when the face model is missing, the clip is not a desktop capture, or anything fails.
import fs from "node:fs";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./detect-facecam.py", import.meta.url));
const model = () => process.env.FACE_MODEL_PATH || "/app/render/yunet.onnx";

/** Parses the script's answer; only a well-formed box inside the frame counts. */
export function parseFacecam(stdout) {
  const result = JSON.parse(stdout);
  if (result?.desktop !== true) return null;
  const { cam, face } = result, ok = box => box && ["x", "y", "w", "h"].every(k => Number.isFinite(box[k]) && box[k] >= 0 && box[k] <= 1) &&
    box.w > .02 && box.h > .02 && box.x + box.w <= 1.001 && box.y + box.h <= 1.001;
  if (!ok(cam)) return null;
  return { cam, ...(ok(face) ? { face } : {}), confidence: Math.max(0, Math.min(1, Number(result.confidence) || 0)), guessed: result.guessed === true };
}

export function detectFacecam(file, { width, height }, execute = execFile) {
  if (!(width > height) || !fs.existsSync(model())) return Promise.resolve(null);
  return new Promise(resolve => execute(process.env.PYTHON_BIN || "python3", ["-I", script, file], {
    timeout: 45000, maxBuffer: 1 << 20, env: { ...process.env, OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1" },
  }, (error, stdout) => {
    if (error) return resolve(null);
    try { resolve(parseFacecam(String(stdout))); } catch { resolve(null); }
  }));
}
