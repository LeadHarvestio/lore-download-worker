"""Rough text for a long video: faster-whisper (base.en by default) on our own server, sentence segments with times.
Only good enough to follow what's happening; clean words come later, per kept clip. Writes JSON to the output path."""
import json
import os
import sys
import wave

import numpy as np

from faster_whisper import WhisperModel


def main():
    if len(sys.argv) != 3:
        raise SystemExit("Usage: rough-text.py <audio.wav> <out.json>")
    model_name = os.environ.get("LONGFORM_WHISPER_MODEL", "base.en")
    threads = max(1, int(os.environ.get("LONGFORM_WHISPER_THREADS", "2")))
    model = WhisperModel(model_name, device="cpu", compute_type="int8", cpu_threads=threads)
    # The WAV is already 16 kHz mono: hand Whisper the samples (no second decode).
    with wave.open(sys.argv[1], "rb") as w:
        audio = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
    segments, info = model.transcribe(audio, beam_size=1, vad_filter=True, condition_on_previous_text=False,
                                      language="en" if model_name.endswith(".en") else None)
    out = []
    for s in segments:
        text = s.text.strip()
        if text:
            out.append({"start": round(s.start, 2), "end": round(s.end, 2), "text": text})
    tmp = sys.argv[2] + ".tmp"
    with open(tmp, "w") as f:
        json.dump({"model": model_name, "duration": round(info.duration, 2), "segments": out}, f)
    os.replace(tmp, sys.argv[2])


if __name__ == "__main__":
    main()
