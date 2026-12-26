"""Webcam-box finding on synthetic frames; no model or media needed."""
import importlib.util
from pathlib import Path
import unittest

import cv2
import numpy as np

spec = importlib.util.spec_from_file_location("detect_facecam", Path(__file__).with_name("detect-facecam.py"))
detect = importlib.util.module_from_spec(spec)
spec.loader.exec_module(detect)

W, H = 640, 360


def frames(box, border=True, n=12, seed=1):
    """Moving 'screen' content with a cam box: still room plus a moving head blob inside it."""
    rng = np.random.default_rng(seed)
    # Screen content is smooth, like video (white noise would have no related neighbours at all).
    base = cv2.GaussianBlur(rng.integers(0, 255, (H * 2, W * 2)).astype(np.float32), (0, 0), 5) * 6 - 640
    room = cv2.GaussianBlur(rng.integers(40, 200, (box[3], box[2])).astype(np.float32), (0, 0), 3) * 3 - 240
    out = []
    for i in range(n):
        dx, dy = int(140 + 120 * np.sin(i)), int(80 + 60 * np.cos(i * 1.3))
        frame = base[dy:dy + H, dx:dx + W].copy()
        cam = room.copy()
        cy, cx = box[3] // 2 + int(4 * np.sin(i)), box[2] // 2 + int(5 * np.cos(i))
        yy, xx = np.ogrid[:box[3], :box[2]]
        cam[(yy - cy) ** 2 + (xx - cx) ** 2 < (box[3] // 5) ** 2] = 30 + 20 * (i % 3)
        x, y, w, h = box
        frame[y:y + h, x:x + w] = cam
        if border:
            frame[y - 2:y + h + 2, x - 2:x] = frame[y - 2:y + h + 2, x + w:x + w + 2] = 90
            frame[y - 2:y, x - 2:x + w + 2] = frame[y + h:y + h + 2, x - 2:x + w + 2] = 90
        out.append(np.clip(frame, 0, 255).astype(np.uint8))
    return out


def face_for(box, n=12):
    x, y, w, h = box
    return [[(x + w / 2 - 12, y + h / 2 - 14, 24.0, 28.0, .9)] for _ in range(n)]


class FacecamTest(unittest.TestCase):
    def check(self, result, box, tolerance=6):  # a 2 px border may be in or out
        self.assertTrue(result["desktop"], result)
        self.assertFalse(result["guessed"], result)
        got = result["cam"]
        for key, value in zip("xywh", (box[0] / W, box[1] / H, box[2] / W, box[3] / H)):
            self.assertAlmostEqual(got[key], value, delta=tolerance / (W if key in "xw" else H), msg=(key, result))

    def test_bordered_box_bottom_left(self):
        box = (20, 210, 200, 130)
        self.check(detect.analyse(frames(box), face_for(box)), box)

    def test_borderless_box_flush_with_a_corner(self):
        box = (W - 200, 0, 200, 140)
        self.check(detect.analyse(frames(box, border=False), face_for(box)), box)

    def test_no_face_is_not_desktop(self):
        self.assertEqual(detect.analyse(frames((20, 210, 200, 130)), [[] for _ in range(12)])["reason"], "no steady face")

    def test_big_face_is_not_desktop(self):
        dets = [[(200.0, 60.0, 180.0, 220.0, .95)] for _ in range(12)]
        self.assertEqual(detect.analyse(frames((20, 210, 200, 130)), dets)["reason"], "face fills the shot")

    def test_vertical_source_is_not_desktop(self):
        tall = [np.zeros((640, 360), np.uint8) for _ in range(4)]
        self.assertEqual(detect.analyse(tall, [[] for _ in range(4)])["reason"], "vertical source")

    def test_no_edges_pads_the_face(self):
        flat = [np.full((H, W), 100, np.uint8) for _ in range(12)]
        result = detect.analyse(flat, face_for((300, 100, 120, 90)))
        self.assertTrue(result["desktop"] and result["guessed"])
        cam = result["cam"]
        self.assertTrue(cam["x"] <= 360 / W <= cam["x"] + cam["w"], result)

    def test_reaction_finds_the_webcam_behind_the_watched_video(self):
        # A reaction: the video being watched has a big face in every frame, moving around; the streamer's webcam face
        # is small and still in its box. The webcam is still found.
        # The webcam face is missed in some frames (he looks down), so the watched face is on screen more.
        box = (W - 200, H - 130, 190, 120)
        cam_face = [f if i % 3 else [] for i, f in enumerate(face_for(box))]
        watched = [[(150.0 + 30 * np.sin(i), 60.0 + 20 * np.cos(i), 170.0, 200.0, .97)] for i in range(12)]
        dets = [watched[i] + cam_face[i] for i in range(12)]
        self.check(detect.analyse(frames(box), dets), box)

    def test_reaction_with_a_moving_small_face_still_finds_the_webcam(self):
        # Small faces in the watched video wander; the still one in the box is the webcam.
        box = (20, 210, 200, 130)
        cam_face = [f if i % 4 else [] for i, f in enumerate(face_for(box))]
        wander = [[(250.0 + 60 * i % 300, 40.0 + 25 * (i % 4), 40.0, 46.0, .9)] for i in range(12)]
        dets = [wander[i] + cam_face[i] for i in range(12)]
        self.check(detect.analyse(frames(box), dets), box)

    def test_a_still_photo_in_the_watched_video_does_not_hide_the_webcam(self):
        # A big face that does not move (a photo or a paused video) is not a webcam: it fills too much of the shot.
        box = (20, 210, 200, 130)
        cam_face = [f if i % 3 else [] for i, f in enumerate(face_for(box))]
        photo = [[(300.0, 40.0, 160.0, 190.0, .98)] for _ in range(12)]
        self.check(detect.analyse(frames(box), [photo[i] + cam_face[i] for i in range(12)]), box)


if __name__ == "__main__":
    unittest.main()
