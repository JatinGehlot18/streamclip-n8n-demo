#!/usr/bin/env python3
"""Run the full highlight pipeline for one VOD URL, outside of n8n.

Runs the exact same steps/scripts the n8n "Process Highlight" workflow does,
in the same order, so a clean pass here means the workflow will behave the
same. Useful for testing against an already-ended stream, or for debugging a
single stage without opening the n8n UI.

Usage:
  python scripts/run_pipeline.py "<youtube_or_twitch_vod_url>"
  python scripts/run_pipeline.py "<url>" --skip-download   (reuse data/raw/<id>.mp4)
  python scripts/run_pipeline.py "<url>" --skip-notify      (skip Discord post)
  python scripts/run_pipeline.py "<url>" --only transcribe  (run one stage only)
  python scripts/run_pipeline.py "<url>" --from render      (resume from a stage onward,
                                                               reusing earlier outputs)
"""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

from common import BASE_DIR, RAW_DIR, extract_video_id, video_dir

PYTHON = sys.executable
SCRIPTS_DIR = Path(__file__).resolve().parent

STAGES = ["download", "transcribe", "score", "select", "render", "notify"]


def run(cmd: list[str], label: str) -> None:
    print(f"\n=== {label} ===")
    print(" ".join(cmd))
    subprocess.run(cmd, check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("video_url", help="Full YouTube or Twitch VOD URL")
    parser.add_argument("--skip-download", action="store_true", help="Reuse an already-downloaded file in data/raw/")
    parser.add_argument("--skip-notify", action="store_true", help="Skip the Discord notification step")
    parser.add_argument("--only", choices=STAGES, help="Run a single stage only (assumes earlier stages already ran)")
    parser.add_argument("--from", dest="from_stage", choices=STAGES,
                         help="Resume from this stage onward, reusing earlier stages' outputs already on disk")
    args = parser.parse_args()

    video_id, platform = extract_video_id(args.video_url)
    media_path = RAW_DIR / f"{video_id}.mp4"
    video_dir(video_id)  # create data/output/<id>/ up front so "open output folder" works immediately
    print(f"video_id={video_id} platform={platform} media_path={media_path}")

    if args.only:
        stages_to_run = [args.only]
    elif args.from_stage:
        stages_to_run = STAGES[STAGES.index(args.from_stage):]
    else:
        stages_to_run = STAGES

    if "download" in stages_to_run and not args.skip_download:
        run([
            # --newline: yt-dlp normally overwrites its progress line with '\r', which
            # only makes sense on a real terminal. Piped through a GUI (no tty), that
            # collapses into one unparseable line instead of live per-percent updates.
            "yt-dlp", "--newline", "-f", "bv*+ba/b", "--merge-output-format", "mp4",
            "-o", str(RAW_DIR / "%(id)s.%(ext)s"), args.video_url,
        ], "Download VOD")
    elif not media_path.exists():
        print(f"error: {media_path} doesn't exist — run without --skip-download / --only first", file=sys.stderr)
        sys.exit(1)

    if "transcribe" in stages_to_run:
        run([PYTHON, str(SCRIPTS_DIR / "transcribe.py"), video_id, str(media_path)], "Transcribe")

    if "score" in stages_to_run:
        run([PYTHON, str(SCRIPTS_DIR / "score_highlights.py"), video_id, str(media_path)], "Score Highlights")

    if "select" in stages_to_run:
        run([PYTHON, str(SCRIPTS_DIR / "select_and_write_copy.py"), video_id], "Select & Write Copy")

    if "render" in stages_to_run:
        run([PYTHON, str(SCRIPTS_DIR / "render_clips.py"), video_id, str(media_path)], "Render Clips")

    if "notify" in stages_to_run and not args.skip_notify:
        run([PYTHON, str(SCRIPTS_DIR / "notify_discord.py"), video_id], "Notify Discord")

    print(f"\nDone. Output in: {BASE_DIR / 'data' / 'output' / video_id}")


if __name__ == "__main__":
    main()
