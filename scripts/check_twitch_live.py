#!/usr/bin/env python3
"""Polled by n8n every few minutes. Prints a JSON event to stdout, same shape as
check_youtube_live.py."""
from __future__ import annotations

import json
import os

import requests

from common import load_state, save_state

CLIENT_ID = os.environ["TWITCH_CLIENT_ID"]
CLIENT_SECRET = os.environ["TWITCH_CLIENT_SECRET"]
BROADCASTER_ID = os.environ["TWITCH_BROADCASTER_ID"]


def get_app_token() -> str:
    resp = requests.post("https://id.twitch.tv/oauth2/token", data={
        "client_id": CLIENT_ID,
        "client_secret": CLIENT_SECRET,
        "grant_type": "client_credentials",
    }, timeout=15)
    resp.raise_for_status()
    return resp.json()["access_token"]


def helix_get(path: str, params: dict, token: str) -> dict:
    resp = requests.get(
        f"https://api.twitch.tv/helix/{path}",
        params=params,
        headers={"Client-Id": CLIENT_ID, "Authorization": f"Bearer {token}"},
        timeout=15,
    )
    resp.raise_for_status()
    return resp.json()


def main() -> None:
    token = get_app_token()
    state = load_state()
    tw_state = state.get("twitch", {"was_live": False, "last_processed_id": None})

    streams = helix_get("streams", {"user_id": BROADCASTER_ID}, token)
    currently_live = len(streams.get("data", [])) > 0

    result = {"event": "none"}

    if tw_state["was_live"] and not currently_live:
        videos = helix_get("videos", {"user_id": BROADCASTER_ID, "type": "archive", "first": 1}, token)
        items = videos.get("data", [])
        if items and items[0]["id"] != tw_state.get("last_processed_id"):
            video = items[0]
            result = {
                "event": "stream_ended",
                "platform": "twitch",
                "video_id": video["id"],
                "video_url": video["url"],
                "title": video["title"],
            }
            tw_state["last_processed_id"] = video["id"]

    tw_state["was_live"] = currently_live
    state["twitch"] = tw_state
    save_state(state)

    print(json.dumps(result))


if __name__ == "__main__":
    main()
