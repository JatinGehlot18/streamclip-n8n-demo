#!/usr/bin/env python3
"""Run the full highlight pipeline for one VOD URL or local recorded video, outside n8n.

Runs the exact same steps/scripts the n8n "Process Highlight" workflow does,
in the same order, so a clean pass here means the workflow will behave the
same. Useful for testing against an already-ended stream, or for debugging a
single stage without opening the n8n UI.

`source` is either a YouTube/Twitch VOD URL, or a path to an already-recorded local video
file (e.g. an OBS recording) — see common.py's resolve_source(). A local source skips the
download stage entirely and reads directly from wherever the file already lives; nothing
gets copied into data/raw/.

Usage:
  python scripts/run_pipeline.py "<youtube_or_twitch_vod_url>"
  python scripts/run_pipeline.py "<path/to/local-recording.mkv>"
  python scripts/run_pipeline.py "<url>" --skip-download   (reuse data/raw/<id>.mp4)
  python scripts/run_pipeline.py "<url>" --skip-notify      (skip Discord post)
  python scripts/run_pipeline.py "<url>" --only transcribe  (run one stage only)
  python scripts/run_pipeline.py "<url>" --from render      (resume from a stage onward,
                                                               reusing earlier outputs)
  python scripts/run_pipeline.py "<url>" --through score    (Import + Analyze only, stop
                                                               before Select/Render/Notify)

Transcribe and Score don't depend on each other (Score only needs media_path, not the
transcript) and run one on GPU (Whisper) / one on CPU (audio+OCR) — so when both are in
the stage list, they run concurrently instead of back to back.
"""
from __future__ import annotations

import argparse
import subprocess
import sys
import threading
from pathlib import Path

from common import AUTOMONTAGE_CONFIGS_DIR, BASE_DIR, RAW_DIR, auto_montage_dir, resolve_source

PYTHON = sys.executable
SCRIPTS_DIR = Path(__file__).resolve().parent

STAGES = ["download", "transcribe", "score", "select", "render", "notify"]

PRINT_LOCK = threading.Lock()


def run(cmd: list[str], label: str) -> None:
    print(f"\n=== {label} ===")
    print(" ".join(cmd))
    subprocess.run(cmd, check=True)


def _stream_output(proc: subprocess.Popen, tag: str) -> None:
    assert proc.stdout is not None
    for line in proc.stdout:
        with PRINT_LOCK:
            print(f"[{tag}] {line.rstrip()}", flush=True)


def run_parallel(jobs: list[tuple[list[str], str, str]]) -> None:
    """Runs each (cmd, label, tag) concurrently. Every forwarded line is prefixed with
    `[tag]` — since two processes' stdout interleaves unpredictably, the tag is what lets
    jobRunner.js attribute progress to the right stage instead of guessing from ordering."""
    procs: list[tuple[subprocess.Popen, str]] = []
    threads: list[threading.Thread] = []

    for cmd, label, tag in jobs:
        with PRINT_LOCK:
            print(f"\n[{tag}] === {label} ===", flush=True)
            print(f"[{tag}] {' '.join(cmd)}", flush=True)
        proc = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace", bufsize=1,
        )
        thread = threading.Thread(target=_stream_output, args=(proc, tag))
        thread.start()
        procs.append((proc, label))
        threads.append(thread)

    for thread in threads:
        thread.join()
    for proc, label in procs:
        code = proc.wait()
        if code != 0:
            raise subprocess.CalledProcessError(code, label)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source", help="Full YouTube or Twitch VOD URL, or a path to a local recorded video file")
    parser.add_argument("--skip-download", action="store_true", help="Reuse an already-downloaded file in data/raw/")
    parser.add_argument("--skip-notify", action="store_true", help="Skip the Discord notification step")
    parser.add_argument("--only", choices=STAGES, help="Run a single stage only (assumes earlier stages already ran)")
    parser.add_argument("--from", dest="from_stage", choices=STAGES,
                         help="Resume from this stage onward, reusing earlier stages' outputs already on disk")
    parser.add_argument("--through", dest="through_stage", choices=STAGES,
                         help="Run all stages up to and including this one, then stop (e.g. --through score for Import + Analyze only)")
    args = parser.parse_args()

    video_id, platform, local_path = resolve_source(args.source)
    media_path = local_path if local_path else RAW_DIR / f"{video_id}.mp4"
    auto_montage_dir(video_id)  # create Auto Montages/<id>/ up front so "open output folder" works immediately
    print(f"video_id={video_id} platform={platform} media_path={media_path}")

    if args.only:
        stages_to_run = [args.only]
    elif args.from_stage:
        stages_to_run = STAGES[STAGES.index(args.from_stage):]
    elif args.through_stage:
        stages_to_run = STAGES[:STAGES.index(args.through_stage) + 1]
    else:
        stages_to_run = STAGES

    if platform == "local":
        # Nothing to download — read straight from wherever the recording already lives.
        # No "=== Download VOD ===" marker here: jobRunner.js marks this stage done the
        # moment it sees platform=local on the video_id= line above, instead of inferring
        # it from a stage transition that never happens for a local source.
        print(f"local recording selected — skipping download, using {media_path} in place")
    elif "download" in stages_to_run and not args.skip_download:
        run([
            # --newline: yt-dlp normally overwrites its progress line with '\r', which
            # only makes sense on a real terminal. Piped through a GUI (no tty), that
            # collapses into one unparseable line instead of live per-percent updates.
            "yt-dlp", "--newline", "-f", "bv*+ba/b", "--merge-output-format", "mp4",
            "-o", str(RAW_DIR / "%(id)s.%(ext)s"), args.source,
        ], "Download VOD")
    elif not media_path.exists():
        print(f"error: {media_path} doesn't exist — run without --skip-download / --only first", file=sys.stderr)
        sys.exit(1)

    transcribe_cmd = [PYTHON, str(SCRIPTS_DIR / "transcribe.py"), video_id, str(media_path)]
    score_cmd = [PYTHON, str(SCRIPTS_DIR / "score_highlights.py"), video_id, str(media_path)]
    run_transcribe = "transcribe" in stages_to_run
    run_score = "score" in stages_to_run

    if run_transcribe and run_score:
        run_parallel([
            (transcribe_cmd, "Transcribe", "transcribe"),
            (score_cmd, "Score Highlights", "score"),
        ])
    elif run_transcribe:
        run(transcribe_cmd, "Transcribe")
    elif run_score:
        run(score_cmd, "Score Highlights")

    if "select" in stages_to_run:
        run([PYTHON, str(SCRIPTS_DIR / "select_and_write_copy.py"), video_id], "Select & Write Copy")

    if "render" in stages_to_run:
        configs = sorted(AUTOMONTAGE_CONFIGS_DIR.glob(f"{video_id}_*.json"))
        if not configs:
            print(f"error: no Automontage Configs found for {video_id} — did the select stage run?", file=sys.stderr)
            sys.exit(1)
        run([PYTHON, str(SCRIPTS_DIR / "render_montage.py"), *[str(c) for c in configs]], "Render Montage")

    if "notify" in stages_to_run and not args.skip_notify:
        run([PYTHON, str(SCRIPTS_DIR / "notify_discord.py"), video_id], "Notify Discord")

    print(f"\nDone. Output in: {BASE_DIR / 'data' / 'output' / video_id}")


if __name__ == "__main__":
    main()
