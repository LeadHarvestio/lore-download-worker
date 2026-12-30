"""Cadence/resource regressions; no model download or source media required."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cv2
import numpy as np

script = Path(__file__).with_name("analyze-faces-candidate.py")
if not script.exists():
    script = Path(__file__).with_name("analyze-faces.py")
spec = importlib.util.spec_from_file_location("candidate_analyzer", script)
analyzer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(analyzer)


class Capture:
    def __init__(self, fps=30, count=30):
        self.fps, self.count, self.index = fps, count, 0

    def get(self, key):
        return {cv2.CAP_PROP_FPS: self.fps, cv2.CAP_PROP_FRAME_COUNT: self.count,
                cv2.CAP_PROP_POS_MSEC: (self.index - 1) * 1000 / self.fps}.get(key, 0)

    def isOpened(self):
        return True

    def read(self):
        self.index += 1
        return (self.index <= self.count, np.full((100, 100, 3), 128, np.uint8))

    def release(self):
        pass


class Detector:
    def setInputSize(self, size):
        pass

    def detect(self, frame):
        return None, np.array([[20, 20, 40, 40, 28, 30, 48, 30, 38, 40, 30, 50, 46, 50, .95]], np.float32)


class Recognizer:
    def __init__(self):
        self.evaluations = 0

    def alignCrop(self, frame, face):
        return frame

    def feature(self, crop):
        self.evaluations += 1
        return np.array([[1., 0.]], np.float32)


class AnalyzerTests(unittest.TestCase):
    def run_analysis(self, capture):
        recognizer = Recognizer()
        with patch.object(analyzer.cv2, "VideoCapture", return_value=capture), \
             patch.object(analyzer.cv2, "FaceDetectorYN", SimpleNamespace(create=lambda *args: Detector())), \
             patch.object(analyzer.cv2, "FaceRecognizerSF", SimpleNamespace(create=lambda *args: recognizer)):
            result = analyzer.analyze("fixture.mp4", "fixture.onnx")
        return result, recognizer

    def test_dense_clock_stays_10fps_with_bounded_appearance_bootstrap(self):
        result, recognizer = self.run_analysis(Capture())
        self.assertEqual(result["evidence"]["frames"], 10)
        self.assertEqual(result["sampleFps"], 10)
        self.assertEqual(result["evidence"]["maxSampleGapSeconds"], .1)
        self.assertEqual(recognizer.evaluations, 4)  # .0/.1/.2 bootstrap, then .5 keyframe
        self.assertEqual(result["appearanceEvaluations"], 4)
        self.assertEqual(result["appearanceKeyframeFps"], 2)
        self.assertFalse(result["identityVerified"])

    def test_explicit_limits_do_not_silently_reduce_evidence_cadence(self):
        with self.assertRaisesRegex(ValueError, "180 seconds"):
            self.run_analysis(Capture(count=30 * 181))
        with self.assertRaisesRegex(ValueError, "10 fps"):
            self.run_analysis(Capture(fps=5))

    def test_last_frame_cannot_finish_over_budget_and_return_success(self):
        with patch.object(analyzer.time, "monotonic", side_effect=[0.] * 11 + [analyzer.BUDGET + 1.]):
            with self.assertRaisesRegex(TimeoutError, f"{analyzer.BUDGET}-second active budget"):
                self.run_analysis(Capture())

    def test_result_keeps_its_tracks_and_adds_empty_extras_and_cuts(self):
        result, _ = self.run_analysis(Capture())
        self.assertEqual(len(result["tracks"]), 1)
        self.assertEqual(result["extraTracks"], [])
        self.assertEqual(result["sceneCuts"], [])

    def test_extra_tracks_are_the_longest_small_faces_past_the_twelve(self):
        face = lambda i, n: [{"t": k / 10, "x": .3, "y": .3, "w": .04, "h": .07, "confidence": .8, "faceId": f"f{i}"}
                             for k in range(n)]
        rest = [face(1, 4), face(2, 40), face(3, 90)] + [face(10 + i, 6) for i in range(20)]
        extra = analyzer.extra_tracks(rest)
        self.assertEqual(len(extra), analyzer.EXTRA_TRACKS)
        self.assertEqual([t[0]["faceId"] for t in extra[:2]], ["f3", "f2"])
        self.assertNotIn("f1", [t[0]["faceId"] for t in extra])
        long = analyzer.extra_tracks([face(5, 1000)])
        self.assertLessEqual(len(long[0]), analyzer.EXTRA_POINTS)


if __name__ == "__main__":
    unittest.main()
