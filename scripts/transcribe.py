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
COMPUTE_TYPE = os.environ.get("WHISPER_COMPUTE_TYPE", "int8")


def main() -> None:
    video_id, media_path = sys.argv[1], sys.argv[2]
    model = WhisperModel(MODEL_SIZE, compute_type=COMPUTE_TYPE)

    segments, _info = model.transcribe(media_path, vad_filter=True)
    result = [
        {"start": seg.start, "end": seg.end, "text": seg.text.strip()}
        for seg in segments
    ]

    out_path = video_dir(video_id) / "transcript.json"
    out_path.write_text(json.dumps(result, indent=2))
    print(json.dumps({"transcript_path": str(out_path), "segments": len(result)}))


if __name__ == "__main__":
    main()
