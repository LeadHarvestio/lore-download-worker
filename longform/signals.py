"""Free sound signals for a long video from its 16 kHz mono WAV: loudness every half second (dB), loud spikes and
silences. Laughter and yelling show up as spikes well over the video's usual level. Writes JSON to the output path."""
import json
import os
import sys
import wave

import numpy as np

HOP = 0.5


def analyse(samples, rate):
    hop = int(rate * HOP)
    n = len(samples) // hop
    if n == 0:
        return {"hopSeconds": HOP, "db": [], "spikes": [], "silences": []}
    frames = samples[: n * hop].astype(np.float32).reshape(n, hop) / 32768.0
    rms = np.sqrt(np.mean(frames ** 2, axis=1)) + 1e-6
    db = 20 * np.log10(rms)
    median = float(np.median(db))
    spikes = []
    # A spike: 12 dB over the usual level, the loudest point in its 3 seconds.
    for i in range(n):
        v = db[i]
        if v < median + 12:
            continue
        lo, hi = max(0, i - 3), min(n, i + 4)
        if v < db[lo:hi].max():
            continue
        if spikes and i * HOP - spikes[-1]["t"] < 3:
            continue
        spikes.append({"t": round(i * HOP, 1), "db": round(float(v - median), 1)})
    silences, start = [], None
    quiet = db < min(median - 18, -45)
    for i, q in enumerate(list(quiet) + [False]):
        if q and start is None:
            start = i
        elif not q and start is not None:
            if (i - start) * HOP >= 1.5:
                silences.append({"start": round(start * HOP, 1), "end": round(i * HOP, 1)})
            start = None
    return {"hopSeconds": HOP, "medianDb": round(median, 1), "db": [round(float(v), 1) for v in db], "spikes": spikes, "silences": silences}


def main():
    if len(sys.argv) != 3:
        raise SystemExit("Usage: signals.py <audio.wav> <out.json>")
    with wave.open(sys.argv[1], "rb") as w:
        rate = w.getframerate()
        samples = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
    result = analyse(samples, rate)
    tmp = sys.argv[2] + ".tmp"
    with open(tmp, "w") as f:
        json.dump(result, f)
    os.replace(tmp, sys.argv[2])


if __name__ == "__main__":
    main()
