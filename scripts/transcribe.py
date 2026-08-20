#!/usr/bin/env python3
"""Usage: transcribe.py <video_id> <media_path>
Transcribes with faster-whisper (fully local) and writes transcript.json."""
from __future__ import annotations

import json
import os
import sys

from faster_whisper import WhisperModel

from common import video_dir


MODEL_SIZE = os.environ.get("WHISPER_MODEL", "base.en")
DEVICE = os.environ.get("WHISPER_DEVICE", "auto")  # auto | cuda | cpu


def load_model() -> WhisperModel:
    if DEVICE == "cpu":
        print("Starting Whisper in CPU mode...")
        return WhisperModel(MODEL_SIZE, device="cpu", compute_type="int8")

    if DEVICE == "cuda":
        print("Starting Whisper in NVIDIA CUDA GPU mode...")
        return WhisperModel(MODEL_SIZE, device="cuda", compute_type="float16")

    try:
        print("Starting Whisper in NVIDIA CUDA GPU mode...")
        return WhisperModel(MODEL_SIZE, device="cuda", compute_type="float16")
    except Exception as exc:
        print(f"CUDA unavailable ({exc}); falling back to CPU mode...")
        return WhisperModel(MODEL_SIZE, device="cpu", compute_type="int8")


def main() -> None:
    video_id = sys.argv[1]
    media_path = sys.argv[2]

    model = load_model()

    segments, info = model.transcribe(
        media_path,
        vad_filter=True,
    )

    # `segments` is a lazy generator — faster-whisper already knows the total audio
    # duration (`info.duration`) before transcribing any of it, so each segment's end
    # time as a fraction of that gives a real "how much of the video is transcribed"
    # percentage, not just a stage-is-running guess.
    duration = info.duration or 0
    result = []
    last_reported_pct = -1
    for seg in segments:
        result.append({
            "start": seg.start,
            "end": seg.end,
            "text": seg.text.strip(),
        })
        if duration > 0:
            pct = min(100, int(seg.end / duration * 100))
            if pct != last_reported_pct:
                print(f"PROGRESS {pct}", flush=True)
                last_reported_pct = pct

    out_path = video_dir(video_id) / "transcript.json"

    out_path.write_text(
        json.dumps(result, indent=2),
        encoding="utf-8",
    )

    print(
        json.dumps(
            {
                "transcript_path": str(out_path),
                "segments": len(result),
            }
        )
    )


if __name__ == "__main__":
    main()