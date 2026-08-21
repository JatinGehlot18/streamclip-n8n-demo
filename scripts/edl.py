"""Shared edit-decision-list logic: turns picked segments into a Video editor project
(the user-editable EDL), and turns a Video editor project into an Automontage Config
(the flattened, single-file render job spec `render_montage.py` consumes).

Used by both select_and_write_copy.py (the fully-automated flow — builds a default EDL
right after the LLM picks segments) and build_automontage_config.py (the manual Editor's
export action — converts whatever the user last saved, no LLM involved).

The heuristics here (which cuts get a transition, which get a speed bump, which get an
effect) are our own — we only have Powder's *output* samples, not its algorithm, so this
does not claim to reproduce Powder's actual pacing logic. See CLAUDE.md's "Powder's
on-disk data model" section for what we do and don't know.
"""
from __future__ import annotations

import json
import uuid
from pathlib import Path
from typing import Any

from common import video_editor_project_path

BASE_DIR = Path(__file__).resolve().parent.parent
GAMES_CONFIG = json.loads((BASE_DIR / "config" / "games.json").read_text())

# Effects render_montage.py's effects_filters.py knows how to approximate with ffmpeg
# filters. Kept here (not just in effects_filters.py) so the EDL builder only ever
# assigns effect names that are actually renderable — never a name with no filter behind
# it. Order matters: it's the round-robin assignment order below.
EFFECT_CATALOG = [
    "grayscale",
    "saturation",
    "shake",
    "flash",
    "zoom_in",
]

TRANSITION_TYPE = "zoom_blur"
TRANSITION_DURATION_SEC = 0.5
SPEED_BUMP_BOUNDARY_SEC = 0.5
SPEED_BUMP_MIN_SECTION_SEC = 4.0
SPEED_BUMP_FACTOR = 2
EFFECT_EVERY_N_SECTIONS = 3
EFFECT_DURATION_SEC = 0.6


def _new_id() -> str:
    return uuid.uuid4().hex[:12]


def build_montage_sections(highlight_segments: list[dict]) -> list[dict]:
    """Turns the LLM's flat [{start, end, reason}] picks into editable montageSections
    with our default heuristic pacing (see module docstring) — the auto-generated
    starting point a user can then tweak in the Editor."""
    sections = []
    for i, seg in enumerate(highlight_segments):
        start, end = float(seg["start"]), float(seg["end"])
        duration = end - start

        effects = []
        if duration > SPEED_BUMP_MIN_SECTION_SEC * 2 and i % EFFECT_EVERY_N_SECTIONS == 1:
            effect_name = EFFECT_CATALOG[(i // EFFECT_EVERY_N_SECTIONS) % len(EFFECT_CATALOG)]
            effects.append({
                "effectName": effect_name,
                "assetStartTimeSec": round(duration / 2 - EFFECT_DURATION_SEC / 2, 3),
                "durationInSec": EFFECT_DURATION_SEC,
            })

        section = {
            "id": _new_id(),
            "assetStartTimeSec": start,
            "assetEndTimeSec": end,
            # A short 2x sliver right at the tail of longer sections — a bounded, honest
            # pacing tightener, not a claim of reproducing Powder's exact speed-ramp
            # placement (see module docstring).
            "playbackSpeed": 1,
            "transition": {"type": "", "durationInSec": 0},
            "captions": [],
            "effects": effects,
        }
        sections.append(section)

        if duration > SPEED_BUMP_MIN_SECTION_SEC:
            boundary_start = end - SPEED_BUMP_BOUNDARY_SEC
            section["assetEndTimeSec"] = boundary_start
            sections.append({
                "id": _new_id(),
                "assetStartTimeSec": boundary_start,
                "assetEndTimeSec": end,
                "playbackSpeed": SPEED_BUMP_FACTOR,
                "transition": {"type": "", "durationInSec": 0},
                "captions": [],
                "effects": [],
            })

        if i < len(highlight_segments) - 1:
            sections[-1]["transition"] = {"type": TRANSITION_TYPE, "durationInSec": TRANSITION_DURATION_SEC}

    return sections


def build_video_editor_project(
    project_id: str,
    video_id: str,
    video_path: str,
    duration_sec: float,
    highlight_segments: list[dict],
    shorts: list[dict],
    title: str,
    description: str,
    format_: str = "horizontal",
    creation_source: str = "auto-select",
) -> dict:
    return {
        "projectId": project_id,
        "videoId": video_id,
        "name": title,
        "createdAt": _now_iso(),
        "state": {
            "montageSections": build_montage_sections(highlight_segments),
            "videoAssetPath": video_path,
            "videoAssetDurationSec": duration_sec,
            "format": format_,
            "title": title,
            "description": description,
            "shorts": shorts,  # not individually editable in the Editor UI yet — see plan
            "creationSource": creation_source,
        },
    }


def _now_iso() -> str:
    import datetime
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def save_video_editor_project(project: dict) -> Path:
    path = video_editor_project_path(project["projectId"])
    path.write_text(json.dumps(project, indent=2))
    return path


def load_video_editor_project(project_id: str) -> dict:
    return json.loads(video_editor_project_path(project_id).read_text())


def _crop_template_for_game(game_id: str | None) -> list[dict] | None:
    games = GAMES_CONFIG.get(game_id or "default", GAMES_CONFIG["default"])
    return games.get("cropTemplate")


def _sections_to_clips_and_effects(
    sections: list[dict], video_path: str, format_: str, game_id: str | None,
) -> tuple[list[dict], list[dict], list[dict]]:
    clips: list[dict] = []
    transitions: list[dict] = []
    visual_effects: list[dict] = []
    montage_t = 0.0
    crop_template = _crop_template_for_game(game_id) if format_ == "vertical" else None

    for section in sections:
        start, end = section["assetStartTimeSec"], section["assetEndTimeSec"]
        speed = section.get("playbackSpeed", 1) or 1
        out_duration = (end - start) / speed

        clip = {
            "audioGain": 1,
            "inputTimeRange": {"beginInSec": start, "endInSec": end},
            "montageTimeRange": {"beginInSec": montage_t, "endInSec": montage_t + out_duration},
            "path": video_path,
            "playbackSpeed": speed,
        }
        if crop_template:
            clip["croppings"] = crop_template
        clips.append(clip)

        for effect in section.get("effects", []):
            visual_effects.append({
                "beginInSec": montage_t + effect["assetStartTimeSec"] / speed,
                "durationInSec": effect["durationInSec"] / speed,
                "effectName": effect["effectName"],
            })

        transitions.append(section.get("transition") or {"type": "", "durationInSec": 0})
        montage_t += out_duration

    return clips, transitions, visual_effects


def build_automontage_config(
    project: dict,
    export_id: str,
    output_path: Path,
    orientation: str = "horizontal",
    game_id: str | None = None,
    output_resolution: dict | None = None,
    output_framerate: int = 30,
) -> dict:
    """Flattens a Video editor project's montageSections into the render job spec
    render_montage.py consumes — the equivalent of clicking Export."""
    state = project["state"]
    video_path = state["videoAssetPath"]
    clips, transitions, visual_effects = _sections_to_clips_and_effects(
        state["montageSections"], video_path, orientation, game_id,
    )

    if output_resolution is None:
        output_resolution = {"width": 608, "height": 1080} if orientation == "vertical" else {"width": 1920, "height": 1080}

    return {
        "exportId": export_id,
        "videoId": project["videoId"],
        # title/description aren't part of Powder's Automontage Config shape — added so
        # render_montage.py can write a metadata.json notify_discord.py can read without
        # a second file lookup.
        "title": state.get("title", ""),
        "description": state.get("description", ""),
        "clips": clips,
        "transitions": transitions,
        "visualEffects": visual_effects,
        "musics": [],
        "musicAttenuation": False,
        "format": orientation,
        "output_resolution": output_resolution,
        "output_framerate": output_framerate,
        "outputPath": str(output_path),
    }


def build_single_clip_config(
    video_path: str,
    start: float,
    end: float,
    export_id: str,
    output_path: Path,
    title: str = "",
    description: str = "",
    game_id: str | None = None,
    output_resolution: dict | None = None,
    output_framerate: int = 30,
) -> dict:
    """A minimal one-clip Automontage Config — used for Shorts, which are always a
    single standalone vertical moment, not a multi-section montage."""
    if output_resolution is None:
        output_resolution = {"width": 608, "height": 1080}
    crop_template = _crop_template_for_game(game_id)
    clip = {
        "audioGain": 1,
        "inputTimeRange": {"beginInSec": start, "endInSec": end},
        "montageTimeRange": {"beginInSec": 0, "endInSec": end - start},
        "path": video_path,
        "playbackSpeed": 1,
    }
    if crop_template:
        clip["croppings"] = crop_template
    return {
        "exportId": export_id,
        "title": title,
        "description": description,
        "clips": [clip],
        "transitions": [],
        "visualEffects": [],
        "musics": [],
        "musicAttenuation": False,
        "format": "vertical",
        "output_resolution": output_resolution,
        "output_framerate": output_framerate,
        "outputPath": str(output_path),
    }


def save_automontage_config(config: dict, path: Path) -> Path:
    path.write_text(json.dumps(config, indent=2))
    return path
