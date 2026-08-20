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

# Set by the Automontage wizard; unset means "use the old best-6 default."
MAX_MONTAGE_SEC = os.environ.get("MAX_MONTAGE_SEC")
CLIP_ORDERING = os.environ.get("CLIP_ORDERING", "chronological")

ORDERING_INSTRUCTIONS = {
    "chronological": "Keep the picked segments in chronological order (sort by start time).",
    "best_start_finish": (
        "Order the picked segments to put your single strongest moment first and your "
        "second-strongest last, with the rest in between — a strong open and a strong close."
    ),
    "randomized": "Order the picked segments in a shuffled, non-chronological order for a more dynamic viewing experience.",
}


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
    candidates.sort(key=lambda c: -c.get("hypeScore", 0))

    # Trim to just what the LLM needs — candidates.json also carries full event dicts
    # (for the Highlights UI), which would bloat the prompt for no benefit here.
    prompt_candidates = [
        {
            "start": c["start"],
            "end": c["end"],
            "hypeScore": c.get("hypeScore", 0),
            "triggeredBy": sorted({e["eventName"] for e in c.get("events", [])}),
            "transcript": transcript_excerpt(transcript, c["start"], c["end"]),
        }
        for c in candidates
    ]

    length_instruction = (
        f"Keep the total duration of picked highlight_segments under {MAX_MONTAGE_SEC} seconds."
        if MAX_MONTAGE_SEC else
        f"Pick the best {min(6, len(prompt_candidates))} moments for a highlight reel."
    )
    ordering_instruction = ORDERING_INSTRUCTIONS.get(CLIP_ORDERING, ORDERING_INSTRUCTIONS["chronological"])

    prompt = f"""You are editing a gaming stream VOD into a highlight reel.
Below are candidate moments detected by audio/visual excitement scoring (hypeScore, higher
is more exciting), what triggered each one, and a rough transcript excerpt (transcripts may
contain minor errors from local speech-to-text).

{length_instruction} {ordering_instruction}
Separately pick up to 3 of the strongest individual moments as standalone vertical "Shorts"
(each should work alone, 20-60s, punchy hook in the first 2 seconds).

Candidates (JSON):
{json.dumps(prompt_candidates, indent=2)}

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
