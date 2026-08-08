#!/usr/bin/env python3
"""Usage: select_and_write_copy.py <video_id>

Feeds candidate highlight windows (with their transcript excerpts) to a local
Ollama model. The model picks the best segments for the full highlight reel,
picks a subset as standalone Shorts, and writes the title/description.
Writes selection.json.
"""
from __future__ import annotations

import json
import os
import sys

import requests

from common import video_dir

OLLAMA_HOST = os.environ.get("OLLAMA_HOST", "http://localhost:11434")
OLLAMA_MODEL = os.environ.get("OLLAMA_MODEL", "llama3.1:8b")


def transcript_excerpt(transcript: list[dict], start: float, end: float) -> str:
    parts = [seg["text"] for seg in transcript if seg["end"] >= start and seg["start"] <= end]
    return " ".join(parts).strip()


def call_ollama(prompt: str) -> dict:
    resp = requests.post(
        f"{OLLAMA_HOST}/api/generate",
        json={"model": OLLAMA_MODEL, "prompt": prompt, "format": "json", "stream": False},
        timeout=300,
    )
    resp.raise_for_status()
    return json.loads(resp.json()["response"])


def main() -> None:
    video_id = sys.argv[1]
    vdir = video_dir(video_id)
    transcript = json.loads((vdir / "transcript.json").read_text())
    candidates = json.loads((vdir / "candidates.json").read_text())

    for c in candidates:
        c["transcript"] = transcript_excerpt(transcript, c["start"], c["end"])

    prompt = f"""You are editing a gaming stream VOD into a highlight reel.
Below are candidate moments detected by audio/visual excitement scoring, each with a
rough transcript excerpt (transcripts may contain minor errors from local speech-to-text).

Pick the best {min(6, len(candidates))} moments for a highlight reel, keep them in
chronological order (sort by start time). Separately pick up to 3 of the strongest
individual moments as standalone vertical "Shorts" (each should work alone, 20-60s,
punchy hook in the first 2 seconds).

Candidates (JSON):
{json.dumps(candidates, indent=2)}

Respond ONLY with JSON in this exact shape, no extra commentary:
{{
  "title": "catchy YouTube title for the full highlight video",
  "description": "2-3 sentence YouTube description",
  "highlight_segments": [{{"start": <float>, "end": <float>, "reason": "<short reason>"}}],
  "shorts": [{{"start": <float>, "end": <float>, "title": "<short-specific catchy title>"}}]
}}"""

    selection = call_ollama(prompt)
    (vdir / "selection.json").write_text(json.dumps(selection, indent=2))
    print(json.dumps({"selection_path": str(vdir / "selection.json")}))


if __name__ == "__main__":
    main()
