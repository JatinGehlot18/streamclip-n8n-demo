from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")

DATA_DIR = Path(os.environ.get("DATA_DIR", BASE_DIR / "data"))
RAW_DIR = DATA_DIR / "raw"
STATE_FILE = DATA_DIR / "state.json"

# Powder-style on-disk layout (see CLAUDE.md's "Powder's on-disk data model"). Analysis
# output and the render-job spec live under Feature Storage as pure JSON, mirroring
# Powder's Extraction Projects / Video editor projects / Automontage Configs split.
# Rendered video output lives separately under Auto Montages, one folder per export.
FEATURE_STORAGE_DIR = DATA_DIR / "Feature Storage"
EXTRACTION_PROJECTS_DIR = FEATURE_STORAGE_DIR / "Extraction Projects"
VIDEO_EDITOR_PROJECTS_DIR = FEATURE_STORAGE_DIR / "Video editor projects"
AUTOMONTAGE_CONFIGS_DIR = FEATURE_STORAGE_DIR / "Automontage Configs"
AUTO_MONTAGES_DIR = DATA_DIR / "Auto Montages"
# transcript.json is kept out of the Extraction Project file (unlike Powder's rawResult,
# which inlines a transcript) because Transcribe and Score run concurrently against two
# separate output files on purpose — folding them into one file would race two processes
# writing the same path. See run_pipeline.py's run_parallel().
TRANSCRIPTS_DIR = DATA_DIR / "transcripts"
THUMBNAILS_DIR = DATA_DIR / "thumbnails"

for _d in (RAW_DIR, EXTRACTION_PROJECTS_DIR, VIDEO_EDITOR_PROJECTS_DIR,
           AUTOMONTAGE_CONFIGS_DIR, AUTO_MONTAGES_DIR, TRANSCRIPTS_DIR, THUMBNAILS_DIR):
    _d.mkdir(parents=True, exist_ok=True)


def load_state() -> dict:
    if STATE_FILE.exists():
        return json.loads(STATE_FILE.read_text())
    return {}


def save_state(state: dict) -> None:
    STATE_FILE.write_text(json.dumps(state, indent=2))


def transcript_path(video_id: str) -> Path:
    return TRANSCRIPTS_DIR / f"{video_id}.json"


def thumbnails_dir(video_id: str) -> Path:
    d = THUMBNAILS_DIR / video_id
    d.mkdir(parents=True, exist_ok=True)
    return d


def extraction_project_path(video_id: str) -> Path:
    return EXTRACTION_PROJECTS_DIR / f"{video_id}.json"


# One Video editor project per video_id, deterministically — a real Powder installation
# allows several named editor projects per source video; we deliberately keep a 1:1
# mapping (video_id doubles as project_id) since nothing here needs more than one, and it
# keeps the Editor's "open the project for this job" IPC call a direct lookup.
def video_editor_project_path(project_id: str) -> Path:
    return VIDEO_EDITOR_PROJECTS_DIR / f"{project_id}.json"


def automontage_config_path(export_id: str) -> Path:
    return AUTOMONTAGE_CONFIGS_DIR / f"{export_id}.json"


def auto_montage_dir(export_id: str) -> Path:
    d = AUTO_MONTAGES_DIR / export_id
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


def resolve_source(source: str) -> tuple[str, str, Path | None]:
    """Returns (video_id, platform, local_path) for either a YouTube/Twitch VOD URL or a
    path to an already-recorded local video file (e.g. an OBS recording) — the desktop
    app's "select a recorded video" option feeds a raw filesystem path in here instead of
    a URL. `local_path` is the resolved Path when `source` is one, else None (the
    existing URL-download path). video_id is a stable hash of the file's absolute path
    (not just its name) so re-processing the same file always resolves to the same id
    (retries/resume keep working) while two different files that happen to share a name
    don't collide."""
    local_path = Path(source).expanduser()
    if local_path.is_file():
        stem = re.sub(r"[^A-Za-z0-9_-]+", "-", local_path.stem).strip("-") or "local"
        digest = hashlib.sha1(str(local_path.resolve()).encode()).hexdigest()[:8]
        video_id = f"local-{stem[:48]}-{digest}"
        return video_id, "local", local_path.resolve()

    video_id, platform = extract_video_id(source)
    return video_id, platform, None
