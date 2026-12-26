"""Finds a streamer's webcam box in a desktop capture (a small, fixed rectangle with a face, over a screen).

Local-only YuNet face detection, no recognition. Prints one JSON object:
  {"desktop": false, "reason": ...}  or
  {"desktop": true, "cam": {"x","y","w","h"}, "face": {...}, "confidence": 0..1, "guessed": bool}
Boxes are fractions of the source frame. "guessed" means no clear edges were found and the box is the face, padded.
"""
import json
import os
import sys

os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("OMP_NUM_THREADS", "1")
import cv2
import numpy as np

cv2.setNumThreads(1)

RULES = {
    "frames": 12, "width": 640,
    "max_face_w": .2,        # a bigger face fills the shot: an IRL or full-screen cam, not a desktop capture
    "min_presence": .5,      # the face is seen in at least half the frames
    "max_drift": .06,        # and stays put (median distance from its usual place, fraction of the frame width)
    "edge": 14,              # a box edge: luma step this big in at least 3 of 4 frames
    "coverage": .62,         # a box side must be an edge along this share of its length
    "max_area": .5,          # a box never covers more than half the frame
}


def persistent_edges(grays, threshold):
    """Where the cam's picture meets the screen, as two masks (vertical, horizontal edges).

    Two kinds of evidence: a step that stays put (the 25th percentile over frames of the luma step, so a moving edge
    drops out: a border, a frame graphic), and two neighbouring pixels that change unrelatedly over time (a borderless
    cam over moving content: the two sides are different videos)."""
    stack = np.stack(grays).astype(np.float32)
    centred = stack - stack.mean(axis=0)
    spread = np.sqrt((centred ** 2).mean(axis=0)) + 1e-3

    def unrelated(axis):
        a = np.take(centred, range(0, centred.shape[axis + 1] - 1), axis=axis + 1)
        b = np.take(centred, range(1, centred.shape[axis + 1]), axis=axis + 1)
        sa = np.take(spread, range(0, spread.shape[axis] - 1), axis=axis)
        sb = np.take(spread, range(1, spread.shape[axis]), axis=axis)
        corr = (a * b).mean(axis=0) / (sa * sb)
        # Both sides must move for the comparison to mean anything; a still side is judged by its steps.
        return (corr < .25) & (np.maximum(sa, sb) > 12)

    vertical = np.abs(np.diff(stack, axis=2))  # step between columns x and x+1 -> shape (n, h, w-1)
    horizontal = np.abs(np.diff(stack, axis=1))
    v = (np.percentile(vertical, 25, axis=0) >= threshold) | unrelated(1)
    h = (np.percentile(horizontal, 25, axis=0) >= threshold) | unrelated(0)
    # A box edge can be soft over two pixels: count a neighbour too.
    v = v | np.pad(v[:, 1:], ((0, 0), (0, 1))) | np.pad(v[:, :-1], ((0, 0), (1, 0)))
    h = h | np.pad(h[1:, :], ((0, 1), (0, 0))) | np.pad(h[:-1, :], ((1, 0), (0, 0)))
    return v, h


def find_box(v, h, face, rules=RULES):
    """The rectangle round the face whose sides are edges (or the frame's own edge). Pixel box or None.

    v[y, x] marks an edge between columns x and x+1; h[y, x] between rows y and y+1. face = (x, y, w, h) in pixels.
    """
    height, width = v.shape[0], h.shape[1]
    fx, fy, fw, fh = face
    vcum = np.vstack([np.zeros((1, v.shape[1])), np.cumsum(v, axis=0)])  # rows run down a vertical line
    hcum = np.hstack([np.zeros((h.shape[0], 1)), np.cumsum(h, axis=1)])  # columns run along a horizontal line

    def peaks(profile, low, high, edge_value):
        """Candidate lines: the strongest positions in [low, high], at least 4 px apart, plus the frame edge."""
        low, high = max(0, int(low)), min(len(profile) - 1, int(high))
        if high < low:
            return [edge_value]
        order = np.argsort(profile[low:high + 1])[::-1]
        picked = []
        for i in order:
            pos = low + int(i)
            if profile[pos] <= 0 or len(picked) >= 14:
                break
            if all(abs(pos - p) >= 4 for p in picked):
                picked.append(pos)
        return picked + [edge_value]

    # Where lines could be: a box is at least a little wider than the face and at most about 8 faces wide.
    span_y = slice(int(fy), int(fy + fh))
    span_x = slice(int(fx), int(fx + fw))
    col_profile = v[span_y].sum(axis=0) if fh >= 1 else v.sum(axis=0)
    row_profile = h[:, span_x].sum(axis=1) if fw >= 1 else h.sum(axis=1)
    lefts = peaks(col_profile, fx - 6 * fw, fx - .15 * fw, -1)               # -1: the frame's left edge
    rights = peaks(col_profile, fx + 1.15 * fw - 1, fx + 7 * fw, width - 1)  # width-1: the right edge
    tops = peaks(row_profile, fy - 4 * fh, fy - .1 * fh, -1)
    bottoms = peaks(row_profile, fy + 1.4 * fh - 1, fy + 5 * fh, height - 1)

    def vside(x, top, bottom):
        if x < 0 or x >= v.shape[1]:
            return None  # on the frame edge
        a, b = top + 1, bottom + 1
        return (vcum[b, x] - vcum[a, x]) / max(1, b - a)

    def hside(y, left, right):
        if y < 0 or y >= h.shape[0]:
            return None
        a, b = left + 1, right + 1
        return (hcum[y, b] - hcum[y, a]) / max(1, b - a)

    best, best_key = None, None
    for left in lefts:
        for right in rights:
            bw = right - left
            if bw < fw * 1.3:
                continue
            for top in tops:
                for bottom in bottoms:
                    bh = bottom - top
                    if bh < fh * 1.5 or not .5 <= bw / bh <= 2.6 or bw * bh > rules["max_area"] * width * height:
                        continue
                    sides = [vside(left, top, bottom), vside(right, top, bottom), hside(top, left, right), hside(bottom, left, right)]
                    real = [s for s in sides if s is not None]
                    # At least two real edges (a box flush with a corner still has two), each mostly an edge.
                    if len(real) < 2 or min(real) < rules["coverage"]:
                        continue
                    score = sum(real) / len(real)
                    # Each real edge side counts (a side on the frame's edge proves nothing); then, at near-equal
                    # scores, the bigger box (an outer frame graphic round the picture, rather than lines in the room).
                    key = (round((score + .08 * len(real)) * 20), bw * bh)
                    if best_key is None or key > best_key:
                        best_key, best = key, (left + 1, top + 1, right - left, bottom - top, score)
    return best


def pick_faces(detections, frames, width):
    """Every face seen, most present first (detections: per frame [(x,y,w,h,conf)]), each with its usual box, presence and
    drift. The webcam's face is there most of the time and does not move, but in a reaction clip the video being watched
    can have a face on screen just as long (bigger and moving), so the caller checks each in turn."""
    points = [(i, d) for i, ds in enumerate(detections) for d in ds]
    if not points:
        return []
    groups = []
    for i, d in points:
        cx, cy = d[0] + d[2] / 2, d[1] + d[3] / 2
        for g in groups:
            gx, gy = g["center"]
            if abs(cx - gx) < max(d[2], g["w"]) and abs(cy - gy) < max(d[3], g["h"]):
                g["items"].append((i, d))
                break
        else:
            groups.append({"center": (cx, cy), "w": d[2], "h": d[3], "items": [(i, d)]})
    def summary(g):
        arr = np.array([d[:4] for _, d in g["items"]], dtype=np.float32)
        box = np.median(arr, axis=0)
        centers = arr[:, :2] + arr[:, 2:4] / 2
        drift = float(np.median(np.linalg.norm(centers - (box[:2] + box[2:4] / 2), axis=1))) / width
        return {"box": box, "presence": len({i for i, _ in g["items"]}) / frames, "drift": drift}
    return sorted((summary(g) for g in groups), key=lambda s: (s["presence"], -s["drift"]), reverse=True)


def pick_face(detections, frames, width):
    """The most present face (kept for callers that want one)."""
    ranked = pick_faces(detections, frames, width)
    return ranked[0] if ranked else None


def analyse(grays, detections, rules=RULES):
    """Pure decision on sampled grey frames (all the same size) and their face detections."""
    if not grays:
        return {"desktop": False, "reason": "no frames"}
    height, width = grays[0].shape
    if height >= width:
        return {"desktop": False, "reason": "vertical source"}
    faces = pick_faces(detections, len(grays), width)
    present = [f for f in faces if f["presence"] >= rules["min_presence"]]
    if not present:
        return {"desktop": False, "reason": "no steady face"}
    # A webcam face is small and stays put. Faces in the video being watched (a reaction) are often as present but
    # bigger or moving: skip those and keep looking, instead of judging the clip by them.
    usable = [f for f in present if f["box"][2] / width <= rules["max_face_w"] and f["drift"] <= rules["max_drift"]]
    if not usable:
        top = present[0]
        return {"desktop": False, "reason": "face fills the shot" if top["box"][2] / width > rules["max_face_w"] else "face moves around"}
    v, h = persistent_edges(grays, rules["edge"])
    # The first usable face with a clear box round it is the webcam; with none, the most present one, padded.
    face, box = usable[0], None
    for candidate in usable[:4]:
        found = find_box(v, h, tuple(float(n) for n in candidate["box"]), rules)
        if found:
            face, box = candidate, found
            break
    fx, fy, fw, fh = [float(n) for n in face["box"]]
    face_out = {"x": fx / width, "y": fy / height, "w": fw / width, "h": fh / height}
    if box:
        x, y, w, hh, score = box
        cam = {"x": x / width, "y": y / height, "w": w / width, "h": hh / height}
        guessed, confidence = False, float(score)
    else:
        # No clear edges: pad the face to a typical webcam framing (head and shoulders, 16:9).
        cw, ch = fw * 3.4, fw * 3.4 * 9 / 16
        cx, cy = fx + fw / 2, fy + fh * .75
        x0 = min(max(0, cx - cw / 2), width - cw); y0 = min(max(0, cy - ch / 2), height - ch)
        cam = {"x": max(0, x0) / width, "y": max(0, y0) / height, "w": min(cw, width) / width, "h": min(ch, height) / height}
        guessed, confidence = True, .3
    cam = {k: round(min(1, max(0, n)), 4) for k, n in cam.items()}
    return {"desktop": True, "cam": cam, "face": {k: round(n, 4) for k, n in face_out.items()},
            "confidence": round(confidence, 3), "guessed": guessed}


def main(path):
    model = os.environ.get("FACE_MODEL_PATH", "/app/render/yunet.onnx")
    capture = cv2.VideoCapture(path)
    if not capture.isOpened():
        raise ValueError("Cannot open the source video.")
    fps = capture.get(cv2.CAP_PROP_FPS) or 30
    count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    wanted = RULES["frames"]
    stops = sorted({int(count * (i + .5) / wanted) for i in range(wanted)}) if count else []
    detector = None
    grays, detections = [], []
    for stop in stops:
        capture.set(cv2.CAP_PROP_POS_FRAMES, stop)
        ok, frame = capture.read()
        if not ok:
            continue
        h, w = frame.shape[:2]
        scale = RULES["width"] / max(w, h)
        small = cv2.resize(frame, (max(32, round(w * scale)), max(32, round(h * scale))), interpolation=cv2.INTER_AREA)
        sh, sw = small.shape[:2]
        if detector is None:
            detector = cv2.FaceDetectorYN.create(model, "", (sw, sh), .7, .3, 50)
        detector.setInputSize((sw, sh))
        _, faces = detector.detect(small)
        detections.append([tuple(float(n) for n in f[:4]) + (float(f[-1]),) for f in (faces if faces is not None else [])])
        grays.append(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY))
    print(json.dumps(analyse(grays, detections)))


if __name__ == "__main__":
    main(sys.argv[1])
