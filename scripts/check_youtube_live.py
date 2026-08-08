#!/usr/bin/env python3
"""Polled by n8n every few minutes. Prints a JSON event to stdout:
   {"event": "none"}  or  {"event": "stream_ended", "video_id": ..., "video_url": ..., ...}
"""
from __future__ import annotations

import json
import os

import requests

from common import load_state, save_state

API_KEY = os.environ["YOUTUBE_API_KEY"]
CHANNEL_ID = os.environ["YOUTUBE_CHANNEL_ID"]
API_BASE = "https://www.googleapis.com/youtube/v3"


def api_get(path: str, params: dict) -> dict:
    params = {**params, "key": API_KEY}
    resp = requests.get(f"{API_BASE}/{path}", params=params, timeout=15)
    resp.raise_for_status()
    return resp.json()


def is_live() -> bool:
    data = api_get("search", {
        "part": "id",
        "channelId": CHANNEL_ID,
        "eventType": "live",
        "type": "video",
    })
    return len(data.get("items", [])) > 0


def latest_video() -> dict | None:
    data = api_get("search", {
        "part": "id,snippet",
        "channelId": CHANNEL_ID,
        "order": "date",
        "type": "video",
        "maxResults": 1,
    })
    items = data.get("items", [])
    if not items:
        return None
    item = items[0]
    return {"video_id": item["id"]["videoId"], "title": item["snippet"]["title"]}


def main() -> None:
    state = load_state()
    yt_state = state.get("youtube", {"was_live": False, "last_processed_id": None})

    currently_live = is_live()
    result = {"event": "none"}

    if yt_state["was_live"] and not currently_live:
        video = latest_video()
        if video and video["video_id"] != yt_state.get("last_processed_id"):
            result = {
                "event": "stream_ended",
                "platform": "youtube",
                "video_id": video["video_id"],
                "video_url": f"https://www.youtube.com/watch?v={video['video_id']}",
                "title": video["title"],
            }
            yt_state["last_processed_id"] = video["video_id"]

    yt_state["was_live"] = currently_live
    state["youtube"] = yt_state
    save_state(state)

    print(json.dumps(result))


if __name__ == "__main__":
    main()
