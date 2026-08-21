#!/usr/bin/env python3
"""Usage: score_highlights.py <video_id> <media_path>

Scores the VOD using two local, free signals:
  - audio RMS energy (streamer excitement/reaction, independent of chat)
  - OCR keyword hits in a configurable screen region (kill-feed / victory banners)

Writes one Extraction Project file (Feature Storage/Extraction Projects/<video_id>.json):
  - rawResult: raw, individually-timestamped detections ({audioEvents, videoEvents}),
    each {eventName, score, startTimeMs, suggestedStartContextMs, suggestedEndContextMs},
    plus loudnessData ({subwindowSec, curve}) — a normalized RMS curve the Editor's
    timeline draws as a waveform
  - candidates: merged top-scoring windows padded into clip-length moments, each
    carrying a hypeScore and the events[] that fall inside it
(transcript.json stays a separate file — see common.py's TRANSCRIPTS_DIR comment.)

No emotion/laughter detection here — that needs a trained audio classifier we don't have.
The audio signal stays honestly labeled `loudness-peak`, from RMS peak-picking only.
"""
from __future__ import annotations

import datetime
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

from common import extraction_project_path, thumbnails_dir

WINDOW_SEC = float(os.environ.get("SCORE_WINDOW_SEC", 15))
OCR_INTERVAL_SEC = float(os.environ.get("OCR_INTERVAL_SEC", 10))
HIGHLIGHT_COUNT = int(os.environ.get("HIGHLIGHT_COUNT", 8))
PAD_SEC = float(os.environ.get("HIGHLIGHT_PAD_SEC", 6))
AUDIO_WEIGHT = float(os.environ.get("AUDIO_WEIGHT", 0.6))
OCR_WEIGHT = float(os.environ.get("OCR_WEIGHT", 0.4))

# Finer-grained than WINDOW_SEC — used only for picking discrete loudness-peak events,
# not the composite candidate-window scoring below (which stays on WINDOW_SEC bins).
LOUDNESS_SUBWINDOW_SEC = float(os.environ.get("LOUDNESS_SUBWINDOW_SEC", 1.0))
LOUDNESS_PEAK_MIN_GAP_SEC = float(os.environ.get("LOUDNESS_PEAK_MIN_GAP_SEC", 8))
LOUDNESS_PEAK_THRESHOLD_STD = float(os.environ.get("LOUDNESS_PEAK_THRESHOLD_STD", 1.5))

GAMES_CONFIG = json.loads((Path(__file__).resolve().parent.parent / "config" / "games.json").read_text())
DEFAULT_REGION = GAMES_CONFIG["default"]["region"]  # [x, y, w, h] as fractions of frame
KEYWORDS = [k.upper() for k in GAMES_CONFIG["default"]["keywords"]]
EVENT_MAP = {k.upper(): v for k, v in GAMES_CONFIG["default"].get("eventMap", {}).items()}


def run(cmd: list[str]) -> None:
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def get_duration(media_path: str) -> float:
    out = subprocess.run(
        [
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "csv=p=0", media_path,
        ],
        capture_output=True, text=True, check=True,
    )
    return float(out.stdout.strip())


def context_window(t: float, duration: float) -> tuple[int, int]:
    return (
        int(max(0.0, t - PAD_SEC) * 1000),
        int(min(duration, t + PAD_SEC) * 1000),
    )


def pick_peaks(values: np.ndarray, min_gap: int, threshold: float) -> list[int]:
    """Local maxima above `threshold`, at least `min_gap` samples apart (keeping the
    taller of two peaks that fall within the gap window of each other)."""
    peaks: list[int] = []
    for i in range(1, len(values) - 1):
        if values[i] < threshold:
            continue
        if values[i] >= values[i - 1] and values[i] >= values[i + 1]:
            if peaks and (i - peaks[-1]) < min_gap:
                if values[i] > values[peaks[-1]]:
                    peaks[-1] = i
                continue
            peaks.append(i)
    return peaks


def audio_scores_and_events(
    media_path: str, duration: float, n_windows: int, tmp_dir: Path
) -> tuple[np.ndarray, list[dict], list[float]]:
    wav_path = tmp_dir / "audio.wav"
    run(["ffmpeg", "-y", "-i", media_path, "-ac", "1", "-ar", "16000", str(wav_path)])

    y, sr = librosa.load(str(wav_path), sr=16000, mono=True)

    # Coarse per-window RMS for the composite candidate-window score (unchanged behavior).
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

    # Finer per-second RMS curve, used to pick discrete loudness-peak events.
    samples_per_sub = max(1, int(sr * LOUDNESS_SUBWINDOW_SEC))
    n_sub = max(1, int(np.ceil(len(y) / samples_per_sub)))
    curve = np.zeros(n_sub)
    for i in range(n_sub):
        start = i * samples_per_sub
        end = min(start + samples_per_sub, len(y))
        chunk = y[start:end]
        curve[i] = np.sqrt(np.mean(chunk ** 2)) if len(chunk) else 0.0

    curve_max = curve.max()
    # Normalized 0..1 curve, kept at the same LOUDNESS_SUBWINDOW_SEC resolution already
    # being computed for peak-picking below — this is what the Editor's timeline draws
    # as a waveform, so no second pass over the audio is needed just for that.
    normalized_curve = (curve / curve_max if curve_max > 0 else curve).round(4).tolist()

    if curve_max <= 0:
        return scores, [], normalized_curve

    threshold = curve.mean() + LOUDNESS_PEAK_THRESHOLD_STD * curve.std()
    min_gap = max(1, int(LOUDNESS_PEAK_MIN_GAP_SEC / LOUDNESS_SUBWINDOW_SEC))
    peak_indices = pick_peaks(curve, min_gap, threshold)

    events = []
    for idx in peak_indices:
        t = idx * LOUDNESS_SUBWINDOW_SEC
        start_ms, end_ms = context_window(t, duration)
        events.append({
            "eventName": "loudness-peak",
            "score": round(float(curve[idx] / curve_max) * 10, 2),
            "startTimeMs": int(t * 1000),
            "suggestedStartContextMs": start_ms,
            "suggestedEndContextMs": end_ms,
        })

    return scores, events, normalized_curve


def ocr_scores_and_events(
    media_path: str, duration: float, n_windows: int, tmp_dir: Path
) -> tuple[np.ndarray, list[dict]]:
    scores = np.zeros(n_windows)
    events: list[dict] = []
    frame_path = tmp_dir / "frame.jpg"
    t = 0.0
    last_reported_pct = -1

    # This loop (one ffmpeg frame grab + Tesseract call per interval) is the dominant
    # cost of scoring, so `t / duration` is a reasonable real progress signal for the
    # whole stage — the audio pass above it is comparatively fast.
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
            hits = [kw for kw in KEYWORDS if kw in text]
            scores[window_idx] += len(hits)
            start_ms, end_ms = context_window(t, duration)
            for kw in hits:
                events.append({
                    "eventName": EVENT_MAP.get(kw, kw.lower().replace(" ", "-")),
                    "score": 1,
                    "startTimeMs": int(t * 1000),
                    "suggestedStartContextMs": start_ms,
                    "suggestedEndContextMs": end_ms,
                })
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
    return scores, events


def grab_thumbnail(media_path: str, t: float, out_path: Path) -> bool:
    try:
        subprocess.run(
            ["ffmpeg", "-y", "-ss", str(t), "-i", media_path, "-frames:v", "1", "-q:v", "4", str(out_path)],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        return out_path.exists()
    except Exception:
        return False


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
        a_scores, audio_events, loudness_curve = audio_scores_and_events(media_path, duration, n_windows, tmp_dir)
        o_scores, video_events = ocr_scores_and_events(media_path, duration, n_windows, tmp_dir)

    all_events = sorted(audio_events + video_events, key=lambda e: e["startTimeMs"])

    composite = AUDIO_WEIGHT * a_scores + OCR_WEIGHT * o_scores
    ranked = np.argsort(-composite)
    top = ranked[:min(HIGHLIGHT_COUNT, n_windows)].tolist()

    candidates = merge_windows(top, duration)
    for c in candidates:
        idx = min(int(c["start"] // WINDOW_SEC), n_windows - 1)
        c["hypeScore"] = round(float(composite[idx]) * 100, 1)
        c["events"] = [
            e for e in all_events
            if c["start"] * 1000 <= e["startTimeMs"] <= c["end"] * 1000
        ]
    candidates.sort(key=lambda c: -c["hypeScore"])

    # A small frame grab per moment — the Highlights view shows these instead of a
    # placeholder box, matching the reference UI's thumbnailed moment cards.
    thumbs_dir = thumbnails_dir(video_id)
    for i, c in enumerate(candidates):
        thumb_path = thumbs_dir / f"moment_{i:02d}.jpg"
        if grab_thumbnail(media_path, c["start"], thumb_path):
            c["thumbnail"] = str(thumb_path)

    project_path = extraction_project_path(video_id)
    project = {
        "id": video_id,
        "videoPath": str(media_path),
        "durationSec": duration,
        "status": "ANALYZED",
        "createdAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "rawResult": {
            "audioEvents": audio_events,
            "videoEvents": video_events,
            # Normalized 0..1 RMS curve at LOUDNESS_SUBWINDOW_SEC resolution — the
            # Editor timeline's waveform draws directly from this; not part of Powder's
            # rawResult.loudnessData shape (we don't know its internal format), just
            # named the same for consistency.
            "loudnessData": {"subwindowSec": LOUDNESS_SUBWINDOW_SEC, "curve": loudness_curve},
        },
        "candidates": candidates,
    }
    project_path.write_text(json.dumps(project, indent=2))
    print(json.dumps({
        "extraction_project_path": str(project_path),
        "count": len(candidates),
    }))


if __name__ == "__main__":
    main()
