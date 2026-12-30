"""YuNet + conservative within-video association; dense evidence stays on disk."""
import argparse
import base64
import gzip
import json
import os
import sys
import time
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("OMP_NUM_THREADS", "1")
import cv2
from identity_tracker import IdentityTracker, VERSION, compact_track

cv2.setNumThreads(1)
MAX_DURATION = 180  # Explicit bounded work; never silently reduce evidence fps.
# Dense tracking takes about half the source length on one core (41 s for 82 s): budget for the 180 s maximum.
BUDGET = 150
# Face scan and speaker model together, inside face-analysis.js's 330 s process limit.
SPEAKER_DEADLINE = 310


EXTRA_TRACKS = 16
EXTRA_POINTS = 300


def extra_tracks(rest):
    """Faces past the 12 biggest, longest seen first: in a 20v1 the two small faces of the wide two-shot lose to
    every close-up on size, so they never made the 12. Seen for at least half a second; no thumbnails."""
    out = []
    for points in sorted((p for p in rest if len(p) >= 5), key=len, reverse=True):
        try:
            out.append(compact_track(points, EXTRA_POINTS))
        except ValueError:
            continue
        if len(out) == EXTRA_TRACKS:
            break
    return out


def analyze(filename, model, evidence_file=None, speakers=False):
    started = time.monotonic()
    detector = cv2.FaceDetectorYN.create(model, "", (320, 320), .65, .3, 2000)
    recognizer = cv2.FaceRecognizerSF.create(os.environ.get("FACE_APPEARANCE_MODEL_PATH", "/app/render/sface.onnx"), "")
    capture = cv2.VideoCapture(filename)
    try:
        fps = capture.get(cv2.CAP_PROP_FPS)
        count = capture.get(cv2.CAP_PROP_FRAME_COUNT)
        duration = count / fps if fps else 0
        if not capture.isOpened() or not 0 < duration <= MAX_DURATION:
            raise ValueError("Dense face analysis supports sources up to 180 seconds. Split longer sources before analysis.")
        if fps < 10:
            raise ValueError("Source frame rate is below the required 10 fps evidence rate.")
        tracker, tracks, thumbnails, evidence = IdentityTracker(), {}, {}, []
        next_t, frame_index, last_t, next_appearance_t = 0., 0, -1., 0.
        appearance_evaluations = 0
        while True:
            ok, frame = capture.read()
            if not ok:
                break
            # Decoder timestamps preserve canonical VFR time; index/fps only if
            # the decoder supplies a missing/non-increasing timestamp.
            timestamp = capture.get(cv2.CAP_PROP_POS_MSEC) / 1000
            t = timestamp if timestamp >= 0 and timestamp > last_t else frame_index / fps
            frame_index += 1
            last_t = t
            if t + 1e-6 < next_t:
                continue
            next_t = (int((t + 1e-6) * 10) + 1) / 10
            if time.monotonic() - started > BUDGET:
                raise TimeoutError(f"Face analysis exceeded its {BUDGET}-second active budget. No partial result was accepted.")
            h, w = frame.shape[:2]
            scale = min(1, 480 / max(w, h))
            small = cv2.resize(frame, (max(32, round(w * scale)), max(32, round(h * scale))))
            sh, sw = small.shape[:2]
            detector.setInputSize((sw, sh))
            _, faces = detector.detect(small)
            detections, landmarks, embeddings = [], [], []
            # Face boxes + landmarks remain 10 fps. Expensive appearance inference
            # is keyframe evidence (2 Hz), not a mouth-evidence sampling clock.
            appearance_keyframe = t + 1e-6 >= next_appearance_t
            if appearance_keyframe:
                next_appearance_t = t + .5
            for face in sorted(faces if faces is not None else [], key=lambda f: f[2] * f[3], reverse=True)[:8]:
                x, y, fw, fh = [float(n) for n in face[:4]]
                point = {"t": round(t, 4), "x": min(1, max(0, x / sw)), "y": min(1, max(0, y / sh)),
                         "w": min(1, fw / sw), "h": min(1, fh / sh), "confidence": float(face[-1])}
                point["w"], point["h"] = min(point["w"], 1 - point["x"]), min(point["h"], 1 - point["y"])
                if point["w"] <= 0 or point["h"] <= 0:
                    continue
                detections.append(point)
                landmarks.append([[round(float(face[i]) / sw, 6), round(float(face[i + 1]) / sh, 6)]
                                  for i in range(4, 14, 2)])
                # Detect on a bounded preview, but align from the original pixels:
                # a 15px preview face destroys the distinguishing appearance.
                embedding = None
                if appearance_keyframe or tracker.needs_appearance(t, point):
                    original_face = face.copy()
                    original_face[:14:2] *= w / sw
                    original_face[1:14:2] *= h / sh
                    vector = recognizer.feature(recognizer.alignCrop(frame, original_face)).flatten()
                    norm = float(cv2.norm(vector))
                    embedding = vector / norm if norm > 0 else None
                    appearance_evaluations += 1
                embeddings.append(embedding)
            points = tracker.update(t, detections, small, embeddings=embeddings)
            evidence.append({"t": round(t, 4), "scene": tracker.scene, "faces":
                             [{**p, "landmarks": lm} for p, lm in zip(points, landmarks)]})
            for p in points:
                identity = p["faceId"]
                tracks.setdefault(identity, []).append(p)
                if identity not in thumbnails:
                    x, y, bw, bh = [p[k] for k in ("x", "y", "w", "h")]
                    crop = small[int(y * sh):max(int(y * sh) + 1, int((y + bh) * sh)),
                                 int(x * sw):max(int(x * sw) + 1, int((x + bw) * sw))]
                    if crop.size:
                        ok, encoded = cv2.imencode(".jpg", cv2.resize(crop, (96, 96)), [cv2.IMWRITE_JPEG_QUALITY, 75])
                        if ok:
                            thumbnails[identity] = base64.b64encode(encoded).decode("ascii")
        if frame_index < count * .95:
            raise ValueError("Source decoding ended early; no incomplete face result was accepted.")
        ranked = sorted((points for points in tracks.values() if len(points) >= 3),
                        key=lambda p: sum(q["w"] * q["h"] for q in p), reverse=True)
        valid = ranked[:12]
        compact = [compact_track(points) for points in valid]
        ids = {p[0]["faceId"] for p in compact}
        extra = extra_tracks(ranked[12:])
        scene_cuts = [b["t"] for a, b in zip(evidence, evidence[1:]) if b["scene"] != a["scene"]]
        manifest = {"version": VERSION, "sampleFps": 10, "frames": len(evidence),
                    "maxSampleGapSeconds": round(max((b["t"] - a["t"] for a, b in zip(evidence, evidence[1:])), default=0), 4),
                    "duration": duration}
        if evidence_file:
            temporary = evidence_file + ".tmp"
            with gzip.open(temporary, "wt", encoding="utf8") as out:
                json.dump({"manifest": manifest, "frames": evidence}, out, separators=(",", ":"))
            os.replace(temporary, evidence_file)
        elapsed = time.monotonic() - started
        if elapsed > BUDGET:
            if evidence_file:
                os.remove(evidence_file)
            raise TimeoutError(f"Face analysis exceeded its {BUDGET}-second active budget. No partial result was accepted.")
        speaker_evidence, speaker_error = None, None
        if speakers:
            from active_speaker import analyze_speakers
            # The speaker model gets the time left before the process limit (SPEAKER_DEADLINE seconds in all).
            # When it fails or runs out of time, the face tracks still come back, with no speaker evidence.
            try:
                budget = max(30, SPEAKER_DEADLINE - (time.monotonic() - started))
                speaker_evidence = analyze_speakers(filename, evidence, duration, os.environ.get("ACTIVE_SPEAKER_MODEL_PATH", "/app/render/light-asd.onnx"), budget=budget)
            except Exception as error:  # noqa: BLE001 - reported, never fatal to the face scan
                speaker_error = str(error)[:300]
        # tracks stays exactly as before (the 12 biggest faces); the extras and the angle cuts are new fields that
        # only the 20v1 framing reads.
        return {"tracks": compact, "extraTracks": extra, "sceneCuts": scene_cuts[:400], **({"speakerEvidence": speaker_evidence} if speakers else {}),
                **({"speakerError": speaker_error} if speaker_error else {}),
                "thumbnails": [{"faceId": k, "jpegBase64": v} for k, v in thumbnails.items() if k in ids],
                "duration": duration, "analysisSeconds": round(time.monotonic() - started, 3),
                "detector": "YuNet-2023mar/" + VERSION, "sampleFps": 10,
                "evidence": manifest, "ambiguousAssociationsRejected": tracker.ambiguous,
                "appearanceEvaluations": appearance_evaluations,
                "appearanceKeyframeFps": 2,
                "appearanceBootstrapSamples": 3,
                "identityVerified": False}
    finally:
        capture.release()


if __name__ == "__main__":
    model = os.environ.get("FACE_MODEL_PATH", "/app/render/yunet.onnx")
    if len(sys.argv) > 1 and sys.argv[1] == "--check":
        cv2.FaceDetectorYN.create(model, "", (320, 320), .65, .3, 2000)
        cv2.FaceRecognizerSF.create(os.environ.get("FACE_APPEARANCE_MODEL_PATH", "/app/render/sface.onnx"), "")
        print('{"ready":true}')
    else:
        parser = argparse.ArgumentParser()
        parser.add_argument("source")
        parser.add_argument("--evidence")
        parser.add_argument("--speakers", action="store_true")
        args = parser.parse_args()
        try:
            print(json.dumps(analyze(args.source, model, args.evidence, args.speakers)))
        except Exception as error:
            print(str(error), file=sys.stderr)
            sys.exit(1)
