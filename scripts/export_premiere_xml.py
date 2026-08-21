#!/usr/bin/env python3
"""Usage: export_premiere_xml.py <project_id> <output_path>

Exports a Video editor project as a Final Cut Pro 7 XML Interchange file (XMEML,
<xmeml version="5">) — the format Premiere Pro actually reads natively via
File > Import. This is the "Open in Premiere Pro" action in the manual Editor.

Replaces an earlier attempt that generated modern FCPXML (Final Cut Pro X's format,
<fcpxml> root) instead — a real mistake, not a naming nuance: those are two unrelated
schemas. Premiere Pro's built-in "Final Cut Pro XML" import supports the older FCP7
XMEML format below; it does NOT read FCPXML from Final Cut Pro X without a third-party
bridge tool (e.g. Intelligent Assistance's X2Pro) — a known, longstanding interchange
gap in the industry, confirmed the hard way when a user reported Premiere not
recognizing the .fcpxml file at all. XMEML is also simpler to generate correctly: plain
integer frame counts throughout, no rational-time-fraction math.

Still deliberately conservative, and still NOT verified against a real Premiere Pro
install (none available in this dev environment — see CLAUDE.md's "don't claim
something works end-to-end unless it's actually been run" policy, extended here since
the same uncertainty applies to any app we can't run). Only clip order and in/out points
are carried over, as hard cuts:
  - Speed ramps are dropped — every clip is placed at its natural (1x) length. XMEML can
    express a speed change via a clipitem's <rate>/<speed> and a mismatched in/out vs.
    start/end span, but getting that arithmetic exactly right without being able to test
    the result risks a subtly desynced cut rather than a clean simplification, so this
    was skipped.
  - Transitions are dropped — XMEML's <transitionitem> needs an overlap window carved
    out of both neighboring clipitems' start/end; same reasoning as above.
  - The effects catalog isn't in XMEML's vocabulary at all (those are our own ffmpeg
    filter names, not Premiere/FCP effect UIDs).
A user who wants those needs to re-apply them by hand in Premiere after import — the
export gives them the right clips, in the right order, trimmed correctly, as a starting
point.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from urllib.parse import quote
from xml.sax.saxutils import escape

import edl

FRAME_RATE = 30  # matches render_montage.py's default output_framerate


def frames(t: float) -> int:
    return round(t * FRAME_RATE)


def file_url(path: str) -> str:
    # Windows paths (C:\...) need forward slashes; XMEML's convention is a
    # "file://localhost/" prefix (seen in real FCP7 exports), not bare "file://".
    # The path segment must be a valid URI, not a raw filesystem path — a literal space
    # (a Windows username with a space, a VOD filename with one, etc.) is invalid in a
    # URI and can make Premiere's resolver silently fail to link the file, showing
    # "Media Offline" instead of an error. quote(..., safe="/:") percent-encodes
    # everything that needs it while leaving path separators and the drive-letter colon
    # readable.
    normalized = path.replace("\\", "/")
    if not normalized.startswith("/"):
        normalized = f"/{normalized}"
    return f"file://localhost{quote(normalized, safe='/:')}"


def rate_block(indent: str) -> str:
    return f"{indent}<rate>\n{indent}  <timebase>{FRAME_RATE}</timebase>\n{indent}  <ntsc>FALSE</ntsc>\n{indent}</rate>"


def file_block(video_path: str, asset_duration_frames: int, width: int, height: int) -> str:
    name = escape(Path(video_path).name)
    url = escape(file_url(video_path))
    return f"""<file id="file-1">
              <name>{name}</name>
              <pathurl>{url}</pathurl>
{rate_block("              ")}
              <duration>{asset_duration_frames}</duration>
              <media>
                <video>
                  <samplecharacteristics>
                    <width>{width}</width>
                    <height>{height}</height>
                  </samplecharacteristics>
                </video>
                <audio>
                  <samplecharacteristics>
                    <depth>16</depth>
                    <samplerate>48000</samplerate>
                  </samplecharacteristics>
                </audio>
              </media>
            </file>"""


def clipitem_block(clip_id: str, name: str, start_f: int, end_f: int, in_f: int, out_f: int, file_inner: str) -> str:
    return f"""<clipitem id="{clip_id}">
            <name>{name}</name>
            <duration>{end_f - start_f}</duration>
{rate_block("            ")}
            <start>{start_f}</start>
            <end>{end_f}</end>
            <in>{in_f}</in>
            <out>{out_f}</out>
            {file_inner}
          </clipitem>"""


def build_xmeml(project: dict) -> str:
    state = project["state"]
    sections = state["montageSections"]
    video_path = state["videoAssetPath"]
    asset_duration_frames = frames(state.get("videoAssetDurationSec", 0))
    vertical = state.get("format") == "vertical"
    width, height = (608, 1080) if vertical else (1920, 1080)
    sequence_name = escape(project.get("name") or project.get("videoId") or "streamclip export")

    video_clips = []
    audio_clips = []
    offset_f = 0
    for i, section in enumerate(sections):
        in_f = frames(section["assetStartTimeSec"])
        out_f = frames(section["assetEndTimeSec"])
        duration_f = out_f - in_f
        start_f, end_f = offset_f, offset_f + duration_f
        name = f"Clip {i + 1}"

        # Full <file> detail only on the very first reference; every later clipitem
        # (video or audio) just points at the same file id — standard XMEML dedup, and
        # what real FCP7 exports do for multiple clips off one source.
        if i == 0:
            file_inner = file_block(video_path, asset_duration_frames, width, height)
        else:
            file_inner = '<file id="file-1"/>'
        video_clips.append(clipitem_block(f"clipitem-{i + 1}", name, start_f, end_f, in_f, out_f, file_inner))
        audio_clips.append(clipitem_block(f"clipitem-{i + 1}-a", name, start_f, end_f, in_f, out_f, '<file id="file-1"/>'))

        offset_f = end_f

    video_track = "\n          ".join(video_clips)
    audio_track = "\n          ".join(audio_clips)

    return f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="5">
  <sequence>
    <name>{sequence_name}</name>
    <duration>{offset_f}</duration>
{rate_block("    ")}
    <media>
      <video>
        <format>
          <samplecharacteristics>
{rate_block("            ")}
            <width>{width}</width>
            <height>{height}</height>
          </samplecharacteristics>
        </format>
        <track>
          {video_track}
        </track>
      </video>
      <audio>
        <track>
          {audio_track}
        </track>
      </audio>
    </media>
  </sequence>
</xmeml>
"""


def main() -> None:
    project_id, output_path = sys.argv[1], Path(sys.argv[2])
    project = edl.load_video_editor_project(project_id)
    xml = build_xmeml(project)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(xml, encoding="utf-8")
    print(json.dumps({"output_path": str(output_path)}))


if __name__ == "__main__":
    main()
