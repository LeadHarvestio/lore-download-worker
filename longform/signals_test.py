import importlib.util
import os
import unittest

import numpy as np

spec = importlib.util.spec_from_file_location("signals", os.path.join(os.path.dirname(__file__), "signals.py"))
signals = importlib.util.module_from_spec(spec); spec.loader.exec_module(signals)


class SignalsTest(unittest.TestCase):
    def test_spikes_and_silences(self):
        rate = 16000
        rng = np.random.default_rng(1)
        talk = (rng.standard_normal(rate * 30) * 1500).astype(np.int16)
        talk[rate * 10: rate * 11] = (rng.standard_normal(rate) * 20000).clip(-32000, 32000).astype(np.int16)  # a yell at 10 s
        talk[rate * 20: rate * 23] = 0  # 3 s of silence
        out = signals.analyse(talk, rate)
        self.assertEqual(len(out["db"]), 60)
        self.assertEqual([round(s["t"]) for s in out["spikes"]], [10])
        self.assertEqual(out["silences"], [{"start": 20.0, "end": 23.0}])


if __name__ == "__main__":
    unittest.main()
