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
import subprocess
import sys
from pathlib import Path

from common import video_dir


def run(cmd: list[str]) -> None:
    subprocess.run(cmd, check=True)


def cut_segment(media_path: str, start: float, end: float, out_path: Path, vertical: bool = False) -> None:
    cmd = ["ffmpeg", "-y", "-ss", str(start), "-to", str(end), "-i", media_path]
    if vertical:
        cmd += ["-vf", "crop=ih*9/16:ih,scale=1080:1920"]
    cmd += ["-c:v", "libx264", "-preset", "fast", "-crf", "20", "-c:a", "aac", str(out_path)]
    run(cmd)


def concat_clips(clip_paths: list[Path], out_path: Path, list_file: Path) -> None:
    list_file.write_text("\n".join(f"file '{p}'" for p in clip_paths))
    run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(list_file),
         "-c", "copy", str(out_path)])


def main() -> None:
    video_id, media_path = sys.argv[1], sys.argv[2]
    vdir = video_dir(video_id)
    selection = json.loads((vdir / "selection.json").read_text())

    segments_dir = vdir / "_segments"
    segments_dir.mkdir(exist_ok=True)
    shorts_dir = vdir / "shorts"
    shorts_dir.mkdir(exist_ok=True)

    seg_paths = []
    for i, seg in enumerate(selection["highlight_segments"]):
        seg_path = segments_dir / f"seg_{i:02d}.mp4"
        cut_segment(media_path, seg["start"], seg["end"], seg_path)
        seg_paths.append(seg_path)

    highlight_path = vdir / "highlight.mp4"
    concat_clips(seg_paths, highlight_path, segments_dir / "concat_list.txt")

    short_paths = []
    for i, short in enumerate(selection.get("shorts", [])):
        short_path = shorts_dir / f"short_{i:02d}.mp4"
        cut_segment(media_path, short["start"], short["end"], short_path, vertical=True)
        short_paths.append(str(short_path))

    thumb_path = vdir / "thumbnail.jpg"
    first_seg = selection["highlight_segments"][0]
    mid = (first_seg["start"] + first_seg["end"]) / 2
    run(["ffmpeg", "-y", "-ss", str(mid), "-i", media_path, "-frames:v", "1",
         "-q:v", "2", str(thumb_path)])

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
