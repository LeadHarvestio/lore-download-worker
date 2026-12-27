import importlib.util
import os
import unittest

spec = importlib.util.spec_from_file_location("rough_text", os.path.join(os.path.dirname(__file__), "rough-text.py"))
rough = importlib.util.module_from_spec(spec); spec.loader.exec_module(rough)


class SplitTest(unittest.TestCase):
    def test_long_segment_becomes_short_lines_at_pauses_and_sentence_ends(self):
        # 20 s of talk in one Whisper segment: a sentence end at 3 s, a pause at 9-10 s, then steady words to 20 s.
        words = [(0.0, 0.4, " So"), (0.5, 1.0, " he"), (1.1, 2.9, " pulled forty."), (3.0, 3.5, " Then"), (3.6, 9.0, " the calls"),
                 (10.0, 10.5, " Fourteen")] + [(10.6 + i * .5, 10.9 + i * .5, " word") for i in range(19)]
        lines = rough.split_lines(words)
        self.assertEqual(lines[0], {"start": 0.0, "end": 2.9, "text": "So he pulled forty."})
        self.assertEqual(lines[1]["start"], 3.0)
        self.assertEqual(lines[2]["start"], 10.0)
        self.assertTrue(all(l["end"] - l["start"] <= 6.5 for l in lines))
        self.assertEqual(lines[-1]["end"], round(10.9 + 18 * .5, 2))


if __name__ == "__main__":
    unittest.main()
