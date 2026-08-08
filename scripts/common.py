from __future__ import annotations

import json
import os
import re
from pathlib import Path

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")

DATA_DIR = Path(os.environ.get("DATA_DIR", BASE_DIR / "data"))
RAW_DIR = DATA_DIR / "raw"
OUTPUT_DIR = DATA_DIR / "output"
STATE_FILE = DATA_DIR / "state.json"

RAW_DIR.mkdir(parents=True, exist_ok=True)
OUTPUT_DIR.mkdir(parents=True, exist_ok=True)


def load_state() -> dict:
    if STATE_FILE.exists():
        return json.loads(STATE_FILE.read_text())
    return {}


def save_state(state: dict) -> None:
    STATE_FILE.write_text(json.dumps(state, indent=2))


def video_dir(video_id: str) -> Path:
    d = OUTPUT_DIR / video_id
    d.mkdir(parents=True, exist_ok=True)
    return d


def extract_video_id(url: str) -> tuple[str, str]:
    """Returns (video_id, platform) for a YouTube or Twitch VOD URL."""
    m = re.search(r"(?:youtube\.com/watch\?v=|youtu\.be/|youtube\.com/live/)([A-Za-z0-9_-]{11})", url)
    if m:
        return m.group(1), "youtube"

    m = re.search(r"twitch\.tv/videos/(\d+)", url)
    if m:
        return m.group(1), "twitch"

    raise ValueError(f"Could not extract a video id from URL: {url}")
