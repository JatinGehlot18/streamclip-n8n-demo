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

from common import video_dir

WEBHOOK_URL = os.environ.get("DISCORD_WEBHOOK_URL")


def main() -> None:
    if not WEBHOOK_URL:
        print(json.dumps({"notified": False, "reason": "DISCORD_WEBHOOK_URL not set, skipping"}))
        return

    video_id = sys.argv[1]
    vdir = video_dir(video_id)
    metadata = json.loads((vdir / "metadata.json").read_text())

    content = (
        f"**Highlight ready:** {metadata['title']}\n"
        f"{metadata['description']}\n\n"
        f"Video: `{metadata['highlight_video']}`\n"
        f"Shorts: {len(metadata['shorts'])} clip(s) in `{vdir / 'shorts'}`\n"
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
