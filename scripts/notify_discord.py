#!/usr/bin/env python3
"""Usage: notify_discord.py <video_id>

Posts a "highlight ready" message with the thumbnail attached to a Discord
webhook, pointing at the local output folder for manual review/upload.
"""
from __future__ import annotations

import json
import os
import sys

import requests

from common import auto_montage_dir

WEBHOOK_URL = os.environ.get("DISCORD_WEBHOOK_URL")


def main() -> None:
    if not WEBHOOK_URL:
        print(json.dumps({"notified": False, "reason": "DISCORD_WEBHOOK_URL not set, skipping"}))
        return

    video_id = sys.argv[1]
    mdir = auto_montage_dir(video_id)
    # render_montage.py writes one <output_stem>_metadata.json per config it renders —
    # "output" is always the reel's own stem (see select_and_write_copy.py's outputPath).
    metadata = json.loads((mdir / "output_metadata.json").read_text())
    shorts_dir = mdir / "shorts"
    shorts_count = len(list(shorts_dir.glob("*.mp4"))) if shorts_dir.exists() else 0

    content = (
        f"**Highlight ready:** {metadata['title']}\n"
        f"{metadata['description']}\n\n"
        f"Video: `{metadata['outputPath']}`\n"
        f"Shorts: {shorts_count} clip(s) in `{shorts_dir}`\n"
        f"Review the files locally, then upload manually when ready."
    )

    with open(metadata["thumbnail"], "rb") as f:
        resp = requests.post(
            WEBHOOK_URL,
            data={"content": content},
            files={"file": (os.path.basename(metadata["thumbnail"]), f, "image/jpeg")},
            timeout=30,
        )
    resp.raise_for_status()
    print(json.dumps({"notified": True}))


if __name__ == "__main__":
    main()
