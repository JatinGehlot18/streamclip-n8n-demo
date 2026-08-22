#!/usr/bin/env python3
"""Usage: select_and_write_copy.py <video_id>

Feeds candidate highlight windows (with their transcript excerpts) to a local
Ollama model. The model picks the best segments for the full highlight reel,
picks a subset as standalone Shorts, and writes the title/description.

Then builds the fully-automated EDL and render spec (see edl.py): a Video editor
project (Feature Storage/Video editor projects/<video_id>.json — the user-editable
EDL a manual Editor session would open) and one Automontage Config per output
(Feature Storage/Automontage Configs/<video_id>_reel.json, `_short_00.json`, ...),
so the `render` stage has everything it needs without re-deriving anything.
"""
from __future__ import annotations

import json
import os
import sys

import requests

import edl
from common import auto_montage_dir, automontage_config_path, extraction_project_path, transcript_path

OLLAMA_HOST = os.environ.get("OLLAMA_HOST", "http://localhost:11434")
OLLAMA_MODEL = os.environ.get("OLLAMA_MODEL", "llama3.1:8b")
GAME_ID = os.environ.get("GAME_ID")  # None -> config/games.json "default"; see CLAUDE.md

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


def _valid_segments(items: object) -> list[dict]:
    """Ollama's `format: "json"` only guarantees syntactically valid JSON, not that the
    model actually followed the `{start, end, ...}` shape asked for in the prompt — a
    smaller local model can return e.g. a list of plain strings instead. Drop anything
    that doesn't have numeric start/end here rather than let it crash deep inside
    edl.build_montage_sections() with an opaque TypeError."""
    if not isinstance(items, list):
        return []
    valid = []
    for item in items:
        if not isinstance(item, dict):
            continue
        try:
            float(item["start"])
            float(item["end"])
        except (KeyError, TypeError, ValueError):
            continue
        valid.append(item)
    return valid


def main() -> None:
    video_id = sys.argv[1]
    project = json.loads(extraction_project_path(video_id).read_text())
    transcript = json.loads(transcript_path(video_id).read_text())
    media_path = project["videoPath"]
    candidates = list(project["candidates"])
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
    highlight_segments = _valid_segments(selection.get("highlight_segments"))

    if not highlight_segments:
        # Ollama is stochastic — a malformed response shape is often a one-off, so a
        # second try before giving up loudly is worth it rather than failing on the
        # first bad roll.
        print("warning: Ollama's highlight_segments weren't usable, retrying once...", file=sys.stderr)
        selection = call_ollama(prompt)
        highlight_segments = _valid_segments(selection.get("highlight_segments"))

    if not highlight_segments:
        raise RuntimeError(
            f"Ollama ({OLLAMA_MODEL}) didn't return any usable highlight_segments after 2 attempts "
            "(response wasn't shaped like [{start, end, reason}, ...], or was empty). Try again, "
            "or try a different OLLAMA_MODEL if this keeps happening."
        )
    shorts = _valid_segments(selection.get("shorts"))

    orientation = os.environ.get("RENDER_ORIENTATION", "horizontal")
    mdir = auto_montage_dir(video_id)

    editor_project = edl.build_video_editor_project(
        project_id=video_id,
        video_id=video_id,
        video_path=media_path,
        duration_sec=project["durationSec"],
        highlight_segments=highlight_segments,
        shorts=shorts,
        title=selection.get("title") or "Highlight Reel",
        description=selection.get("description") or "",
        format_=orientation,
    )
    edl.save_video_editor_project(editor_project)

    reel_config = edl.build_automontage_config(
        editor_project,
        export_id=f"{video_id}_reel",
        output_path=mdir / "output.mp4",
        orientation=orientation,
        game_id=GAME_ID,
    )
    edl.save_automontage_config(reel_config, automontage_config_path(f"{video_id}_reel"))

    reel_title = selection.get("title") or "Highlight Reel"
    reel_description = selection.get("description") or ""
    config_paths = [str(automontage_config_path(f"{video_id}_reel"))]
    for i, short in enumerate(shorts):
        short_id = f"{video_id}_short_{i:02d}"
        short_config = edl.build_single_clip_config(
            video_path=media_path,
            start=short["start"],
            end=short["end"],
            export_id=short_id,
            output_path=mdir / "shorts" / f"short_{i:02d}.mp4",
            title=short.get("title") or reel_title,
            description=reel_description,
            game_id=GAME_ID,
        )
        edl.save_automontage_config(short_config, automontage_config_path(short_id))
        config_paths.append(str(automontage_config_path(short_id)))

    print(json.dumps({
        "video_editor_project_path": str(edl.video_editor_project_path(video_id)),
        "config_paths": config_paths,
    }))


if __name__ == "__main__":
    main()
