#!/usr/bin/env python3
"""Usage: render_clips.py <video_id> <media_path>

Cuts the selected segments (from selection.json) with ffmpeg:
  - highlight.mp4      concatenated full highlight reel
  - shorts/short_NN.mp4  individual 9:16 vertical clips
  - thumbnail.jpg       frame grabbed from the top-scored moment
Writes metadata.json with title/description/output paths.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

from common import video_dir

RENDER_ENCODER = os.environ.get("RENDER_ENCODER", "auto")  # auto | nvenc | cpu
RENDER_ORIENTATION = os.environ.get("RENDER_ORIENTATION", "horizontal")  # horizontal | vertical


def run(cmd: list[str]) -> None:
    subprocess.run(cmd, check=True)


def detect_encoder() -> str:
    """One upfront probe, not a per-clip retry — NVENC is a fixed-function hardware
    block separate from CUDA cores, so it doesn't contend with Whisper's GPU compute."""
    if RENDER_ENCODER in ("nvenc", "cpu"):
        return RENDER_ENCODER
    try:
        out = subprocess.run(
            ["ffmpeg", "-hide_banner", "-encoders"],
            capture_output=True, text=True, check=True,
        )
        if "h264_nvenc" in out.stdout:
            return "nvenc"
    except Exception:
        pass
    return "cpu"


def video_codec_args(encoder: str) -> list[str]:
    if encoder == "nvenc":
        return ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "20"]
    return ["-c:v", "libx264", "-preset", "fast", "-crf", "20"]


def cut_segment(media_path: str, start: float, end: float, out_path: Path, encoder: str, vertical: bool = False) -> None:
    cmd = ["ffmpeg", "-y", "-ss", str(start), "-to", str(end), "-i", media_path]
    if vertical:
        cmd += ["-vf", "crop=ih*9/16:ih,scale=1080:1920"]
    cmd += video_codec_args(encoder) + ["-c:a", "aac", str(out_path)]
    run(cmd)


def concat_clips(clip_paths: list[Path], out_path: Path, list_file: Path) -> None:
    list_file.write_text("\n".join(f"file '{p}'" for p in clip_paths))
    run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(list_file),
         "-c", "copy", str(out_path)])


def main() -> None:
    video_id, media_path = sys.argv[1], sys.argv[2]
    vdir = video_dir(video_id)
    selection = json.loads((vdir / "selection.json").read_text())

    encoder = detect_encoder()
    print(f"Using {encoder} encoder for rendering", flush=True)

    segments_dir = vdir / "_segments"
    segments_dir.mkdir(exist_ok=True)
    shorts_dir = vdir / "shorts"
    shorts_dir.mkdir(exist_ok=True)

    highlight_segments = selection["highlight_segments"]
    shorts_list = selection.get("shorts", [])
    # +1 for the concat step, +1 for the thumbnail grab.
    total_steps = len(highlight_segments) + len(shorts_list) + 2
    done_steps = 0

    def report_progress() -> None:
        nonlocal done_steps
        done_steps += 1
        pct = min(100, int(done_steps / total_steps * 100))
        print(f"PROGRESS {pct}", flush=True)

    main_reel_vertical = RENDER_ORIENTATION == "vertical"

    seg_paths = []
    for i, seg in enumerate(highlight_segments):
        seg_path = segments_dir / f"seg_{i:02d}.mp4"
        cut_segment(media_path, seg["start"], seg["end"], seg_path, encoder, vertical=main_reel_vertical)
        seg_paths.append(seg_path)
        report_progress()

    highlight_path = vdir / "highlight.mp4"
    concat_clips(seg_paths, highlight_path, segments_dir / "concat_list.txt")
    report_progress()

    short_paths = []
    for i, short in enumerate(shorts_list):
        short_path = shorts_dir / f"short_{i:02d}.mp4"
        cut_segment(media_path, short["start"], short["end"], short_path, encoder, vertical=True)
        short_paths.append(str(short_path))
        report_progress()

    thumb_path = vdir / "thumbnail.jpg"
    first_seg = highlight_segments[0]
    mid = (first_seg["start"] + first_seg["end"]) / 2
    run(["ffmpeg", "-y", "-ss", str(mid), "-i", media_path, "-frames:v", "1",
         "-q:v", "2", str(thumb_path)])
    report_progress()

    metadata = {
        "title": selection["title"],
        "description": selection["description"],
        "highlight_video": str(highlight_path),
        "thumbnail": str(thumb_path),
        "shorts": short_paths,
    }
    (vdir / "metadata.json").write_text(json.dumps(metadata, indent=2))
    print(json.dumps(metadata))


if __name__ == "__main__":
    main()
