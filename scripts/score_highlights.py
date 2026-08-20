#!/usr/bin/env python3
"""Usage: score_highlights.py <video_id> <media_path>

Scores the VOD in fixed-size time windows using two local, free signals:
  - audio RMS energy (streamer excitement/reaction, independent of chat)
  - OCR keyword hits in a configurable screen region (kill-feed / victory banners)

Writes candidates.json: merged top-scoring windows, padded into clip-length ranges.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import librosa
import pytesseract
from PIL import Image

from common import video_dir

WINDOW_SEC = float(os.environ.get("SCORE_WINDOW_SEC", 15))
OCR_INTERVAL_SEC = float(os.environ.get("OCR_INTERVAL_SEC", 10))
HIGHLIGHT_COUNT = int(os.environ.get("HIGHLIGHT_COUNT", 8))
PAD_SEC = float(os.environ.get("HIGHLIGHT_PAD_SEC", 6))
AUDIO_WEIGHT = float(os.environ.get("AUDIO_WEIGHT", 0.6))
OCR_WEIGHT = float(os.environ.get("OCR_WEIGHT", 0.4))

GAMES_CONFIG = json.loads((Path(__file__).resolve().parent.parent / "config" / "games.json").read_text())
DEFAULT_REGION = GAMES_CONFIG["default"]["region"]  # [x, y, w, h] as fractions of frame
KEYWORDS = [k.upper() for k in GAMES_CONFIG["default"]["keywords"]]


def run(cmd: list[str]) -> None:
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def get_duration(media_path: str) -> float:
    out = subprocess.run(
         [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "csv=p=0",
        media_path,
    ],
        capture_output=True, text=True, check=True,
    )
    return float(out.stdout.strip())


def audio_scores(media_path: str, duration: float, n_windows: int, tmp_dir: Path) -> np.ndarray:
    wav_path = tmp_dir / "audio.wav"
    run(["ffmpeg", "-y", "-i", media_path, "-ac", "1", "-ar", "16000", str(wav_path)])

    y, sr = librosa.load(str(wav_path), sr=16000, mono=True)
    samples_per_window = int(sr * WINDOW_SEC)
    scores = np.zeros(n_windows)

    for i in range(n_windows):
        start = i * samples_per_window
        end = min(start + samples_per_window, len(y))
        if end <= start:
            continue
        chunk = y[start:end]
        scores[i] = np.sqrt(np.mean(chunk ** 2)) if len(chunk) else 0.0

    if scores.max() > 0:
        scores = scores / scores.max()
    return scores


def ocr_scores(media_path: str, duration: float, n_windows: int, tmp_dir: Path) -> np.ndarray:
    scores = np.zeros(n_windows)
    frame_path = tmp_dir / "frame.jpg"
    t = 0.0
    last_reported_pct = -1

    # This loop (one ffmpeg frame grab + Tesseract call per interval) is the dominant
    # cost of scoring, so `t / duration` is a reasonable real progress signal for the
    # whole stage — audio_scores() above it is comparatively fast.
    while t < duration:
        window_idx = min(int(t // WINDOW_SEC), n_windows - 1)
        try:
            run(["ffmpeg", "-y", "-ss", str(t), "-i", media_path,
                 "-frames:v", "1", "-q:v", "3", str(frame_path)])
            img = Image.open(frame_path)
            w, h = img.size
            rx, ry, rw, rh = DEFAULT_REGION
            crop = img.crop((int(rx * w), int(ry * h), int((rx + rw) * w), int((ry + rh) * h)))
            text = pytesseract.image_to_string(crop).upper()
            hits = sum(1 for kw in KEYWORDS if kw in text)
            scores[window_idx] += hits
        except Exception:
            pass
        t += OCR_INTERVAL_SEC
        if duration > 0:
            pct = min(100, int(t / duration * 100))
            if pct != last_reported_pct:
                print(f"PROGRESS {pct}", flush=True)
                last_reported_pct = pct

    if scores.max() > 0:
        scores = scores / scores.max()
    return scores


def merge_windows(top_indices: list[int], duration: float) -> list[dict]:
    merged: list[dict] = []
    for idx in sorted(top_indices):
        start = max(0.0, idx * WINDOW_SEC - PAD_SEC)
        end = min(duration, (idx + 1) * WINDOW_SEC + PAD_SEC)
        if merged and start <= merged[-1]["end"]:
            merged[-1]["end"] = max(merged[-1]["end"], end)
        else:
            merged.append({"start": start, "end": end})
    return merged


def main() -> None:
    video_id, media_path = sys.argv[1], sys.argv[2]
    duration = get_duration(media_path)
    n_windows = max(1, int(np.ceil(duration / WINDOW_SEC)))

    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        a_scores = audio_scores(media_path, duration, n_windows, tmp_dir)
        o_scores = ocr_scores(media_path, duration, n_windows, tmp_dir)

    composite = AUDIO_WEIGHT * a_scores + OCR_WEIGHT * o_scores
    ranked = np.argsort(-composite)
    top = ranked[:min(HIGHLIGHT_COUNT, n_windows)].tolist()

    candidates = merge_windows(top, duration)
    for c in candidates:
        idx = min(int(c["start"] // WINDOW_SEC), n_windows - 1)
        c["score"] = round(float(composite[idx]), 3)
    candidates.sort(key=lambda c: -c["score"])

    out_path = video_dir(video_id) / "candidates.json"
    out_path.write_text(json.dumps(candidates, indent=2))
    print(json.dumps({"candidates_path": str(out_path), "count": len(candidates)}))


if __name__ == "__main__":
    main()
