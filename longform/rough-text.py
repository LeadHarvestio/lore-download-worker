"""Rough text for a long video: faster-whisper (base.en by default) on our own server, in short lines with times.
Word times are used to break Whisper's long segments (often 10-30 s) into lines of at most ~6 s, broken at pauses
and sentence ends, so a pick can start and end within a second or two of a line, not a whole segment. Only good
enough to follow what's happening; clean words come later, per kept clip. Writes JSON to the output path."""
import json
import os
import sys
import wave

MAX_LINE = 6.0   # seconds
PAUSE = 0.6      # a gap this long between words starts a new line


def split_lines(words, max_line=MAX_LINE, pause=PAUSE):
    """words: [(start, end, text)] in order. Returns [{start, end, text}] lines."""
    lines, cur = [], []
    def flush():
        if cur:
            text = "".join(w[2] for w in cur).strip()
            if text:
                lines.append({"start": round(cur[0][0], 2), "end": round(cur[-1][1], 2), "text": text})
        cur.clear()
    for w in words:
        if cur:
            gap = w[0] - cur[-1][1]
            long = w[1] - cur[0][0] > max_line
            sentence_end = cur[-1][2].rstrip().endswith((".", "?", "!")) and w[1] - cur[0][0] > 1.5
            if gap >= pause or long or sentence_end:
                flush()
        cur.append(w)
    flush()
    return lines


def main():
    if len(sys.argv) != 3:
        raise SystemExit("Usage: rough-text.py <audio.wav> <out.json>")
    import numpy as np
    from faster_whisper import WhisperModel
    model_name = os.environ.get("LONGFORM_WHISPER_MODEL", "base.en")
    threads = max(1, int(os.environ.get("LONGFORM_WHISPER_THREADS", "2")))
    model = WhisperModel(model_name, device="cpu", compute_type="int8", cpu_threads=threads)
    # The WAV is already 16 kHz mono: hand Whisper the samples (no second decode).
    with wave.open(sys.argv[1], "rb") as w:
        audio = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
    segments, info = model.transcribe(audio, beam_size=1, vad_filter=True, condition_on_previous_text=False, word_timestamps=True,
                                      language="en" if model_name.endswith(".en") else None)
    out = []
    for s in segments:
        words = [(w.start, w.end, w.word) for w in (s.words or []) if w.word.strip()]
        if words:
            out.extend(split_lines(words))
        elif s.text.strip():
            out.append({"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip()})
    tmp = sys.argv[2] + ".tmp"
    with open(tmp, "w") as f:
        json.dump({"model": model_name, "duration": round(info.duration, 2), "segments": out, "lines": "words"}, f)
    os.replace(tmp, sys.argv[2])


if __name__ == "__main__":
    main()
