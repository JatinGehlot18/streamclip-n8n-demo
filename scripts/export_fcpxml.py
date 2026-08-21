#!/usr/bin/env python3
"""Usage: export_fcpxml.py <project_id> <output_path>

Exports a Video editor project as FCPXML (Final Cut Pro XML, version 1.9) — an open
interchange format Premiere Pro imports via File > Import. This is the "Open in
Premiere Pro" action in the manual Editor.

Deliberately conservative, and NOT verified against a real Premiere Pro install (none
available in this dev environment — see CLAUDE.md's "don't claim something works
end-to-end unless it's actually been run" policy, extended here since the same
uncertainty applies to any app we can't run). Only clip order and in/out points are
carried over, as hard cuts:
  - Speed ramps are dropped — every clip is placed at its natural (1x) length. Encoding
    a real retime in FCPXML needs a <timeMap> with keyframes; the exact required nesting
    varies by version and app, and a malformed one risks the whole import failing rather
    than degrading gracefully, so this was skipped rather than risk shipping something
    untestable.
  - Transitions are dropped — same reasoning: FCPXML's <transition> element requires an
    overlap window between two adjacent clips with version-sensitive structure.
  - The effects catalog isn't in FCPXML's vocabulary at all (those are our own ffmpeg
    filter names, not Premiere/FCP effect UIDs).
A user who wants those needs to re-apply them by hand in Premiere after import — the
export gives them the right clips, in the right order, trimmed correctly, as a starting
point.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from xml.sax.saxutils import escape

import edl

FRAME_RATE = 30  # matches render_montage.py's default output_framerate


def frames(t: float) -> int:
    return round(t * FRAME_RATE)


def rational(t: float) -> str:
    return f"{frames(t)}/{FRAME_RATE}s"


def file_url(path: str) -> str:
    # Windows paths (C:\...) need forward slashes and a leading slash after the scheme;
    # this only has to survive being written into the XML, not resolve on this machine.
    normalized = path.replace("\\", "/")
    if not normalized.startswith("/"):
        normalized = f"/{normalized}"
    return f"file://{normalized}"


def build_fcpxml(project: dict) -> str:
    state = project["state"]
    sections = state["montageSections"]
    video_path = state["videoAssetPath"]
    asset_duration = state.get("videoAssetDurationSec", 0)
    vertical = state.get("format") == "vertical"
    width, height = (608, 1080) if vertical else (1920, 1080)

    clips_xml = []
    offset_sec = 0.0
    for i, section in enumerate(sections):
        start = section["assetStartTimeSec"]
        end = section["assetEndTimeSec"]
        duration = end - start
        clips_xml.append(
            f'<asset-clip ref="asset1" name="Clip {i + 1}" '
            f'offset="{rational(offset_sec)}" start="{rational(start)}" '
            f'duration="{rational(duration)}"/>'
        )
        offset_sec += duration

    project_name = escape(project.get("name") or project.get("videoId") or "streamclip export")

    return f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.9">
  <resources>
    <format id="format1" name="FFVideoFormatCustom" frameDuration="1/{FRAME_RATE}s" width="{width}" height="{height}"/>
    <asset id="asset1" name="{escape(Path(video_path).name)}" src="{escape(file_url(video_path))}"
           start="0s" duration="{rational(asset_duration)}" hasVideo="1" hasAudio="1" format="format1"/>
  </resources>
  <library>
    <event name="streamclip">
      <project name="{project_name}">
        <sequence format="format1" duration="{rational(offset_sec)}" tcStart="0s">
          <spine>
            {chr(10).join(clips_xml)}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
"""


def main() -> None:
    project_id, output_path = sys.argv[1], Path(sys.argv[2])
    project = edl.load_video_editor_project(project_id)
    xml = build_fcpxml(project)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(xml, encoding="utf-8")
    print(json.dumps({"output_path": str(output_path)}))


if __name__ == "__main__":
    main()
