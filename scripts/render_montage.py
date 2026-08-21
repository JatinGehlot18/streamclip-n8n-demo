#!/usr/bin/env python3
"""Usage: render_montage.py <automontage_config.json> [<config.json> ...]

Renders each given Automontage Config (see edl.py / CLAUDE.md's "Powder's on-disk data
model") in ONE ffmpeg pass per config — a single -filter_complex graph that trims,
speed-ramps, crops, applies effects, and transitions/concats every clip, instead of the
old render_clips.py's N separate per-segment ffmpeg encodes + a concat-demuxer copy.
Replaces render_clips.py.

Writes, per config, config["outputPath"] plus a sibling metadata.json (title/description/
output path/thumbnail) that notify_discord.py reads.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

from effects_filters import filter_for_effect

RENDER_ENCODER = os.environ.get("RENDER_ENCODER", "auto")  # auto | nvenc | cpu

# ffmpeg's `xfade` has no literal "zoom_blur" transition preset — this is a documented
# approximation, not a claim of matching Powder's actual transition rendering. Unknown
# transition types also fall back to "fade" rather than erroring.
XFADE_MAP = {"zoom_blur": "fade", "fade": "fade"}


def detect_encoder() -> str:
    if RENDER_ENCODER in ("nvenc", "cpu"):
        return RENDER_ENCODER
    try:
        out = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True, check=True)
        if "h264_nvenc" in out.stdout:
            return "nvenc"
    except Exception:
        pass
    return "cpu"


def video_codec_args(encoder: str) -> list[str]:
    if encoder == "nvenc":
        return ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "20"]
    return ["-c:v", "libx264", "-preset", "fast", "-crf", "20"]


def atempo_chain(speed: float) -> list[float]:
    """ffmpeg's atempo filter only accepts 0.5-2.0 per instance — chain several to reach
    an arbitrary speed (e.g. 2.5x -> atempo=2.0,atempo=1.25)."""
    if speed == 1:
        return []
    stages: list[float] = []
    remaining = speed
    while remaining > 2.0:
        stages.append(2.0)
        remaining /= 2.0
    while remaining < 0.5:
        stages.append(0.5)
        remaining /= 0.5
    stages.append(round(remaining, 6))
    return stages


def crop_filter(croppings: list[dict] | None, format_: str) -> str | None:
    """Only the primary ("cover") region is composited in this version — secondary
    HUD-overlay regions (Health/Weapon/Map style) are carried in the config schema for
    forward-compatibility but not yet rendered. See CLAUDE.md.

    Falls back to a plain centered 9:16 crop for vertical output when no cropTemplate
    is configured (matches render_clips.py's old default — non-regressive) so a
    16:9 source isn't squashed into a 9:16 canvas by scale alone."""
    if croppings:
        region = next((c for c in croppings if c.get("cover")), croppings[0])
        x, y, w, h = region["in"]
        return f"crop=w=iw*{w}:h=ih*{h}:x=iw*{x}:y=ih*{y}"
    if format_ == "vertical":
        return "crop=ih*9/16:ih"
    return None


class FilterGraphBuilder:
    def __init__(self, clips: list[dict], output_w: int, output_h: int, format_: str, framerate: int = 30):
        self.clips = clips
        self.output_w = output_w
        self.output_h = output_h
        self.format = format_
        self.framerate = framerate
        self.inputs: list[str] = []  # -i args, in order; clip -> input index via _input_index
        self.lines: list[str] = []
        self._label_n = 0

    def _input_index(self, path: str) -> int:
        if path not in self.inputs:
            self.inputs.append(path)
        return self.inputs.index(path)

    def _label(self) -> str:
        self._label_n += 1
        return f"s{self._label_n}"

    def _settb(self, label: str, filter_name: str) -> str:
        out = self._label()
        self.lines.append(f"[{label}]{filter_name}[{out}]")
        return out

    def _clip_chain(self, clip: dict, i: int) -> tuple[str, str, float]:
        in_idx = self._input_index(clip["path"])
        start = clip["inputTimeRange"]["beginInSec"]
        end = clip["inputTimeRange"]["endInSec"]
        speed = clip.get("playbackSpeed", 1) or 1
        out_duration = clip["montageTimeRange"]["endInSec"] - clip["montageTimeRange"]["beginInSec"]

        v_filters = [f"trim=start={start}:end={end}", "setpts=PTS-STARTPTS"]
        if speed != 1:
            v_filters.append(f"setpts=PTS/{speed}")
        crop = crop_filter(clip.get("croppings"), self.format)
        if crop:
            v_filters.append(crop)
        v_filters.append(f"scale={self.output_w}:{self.output_h}")

        for effect in self._effects_for_clip(clip, i, out_duration):
            frag = filter_for_effect(
                effect["effectName"], effect["_local_start"], effect["_local_end"],
                self.output_w, self.output_h,
            )
            if frag is None:
                print(f"render_montage: no filter mapping for effect '{effect['effectName']}', skipping", file=sys.stderr)
                continue
            v_filters.append(frag)

        # concat's output timebase doesn't match a fresh trim's, and xfade errors
        # ("do not match ... timebase") when its two inputs disagree — forcing every
        # clip onto the same fixed frame rate here (which also resets PTS/timebase)
        # before it ever reaches concat/xfade keeps the whole graph consistent. Found by
        # actually running this against a synthetic clip, not by inspection.
        v_filters.append(f"fps={self.framerate}")
        # Same category of bug, also only found by actually running ffmpeg: a clip whose
        # chain includes an odd-pixel crop+scale (e.g. the `shake` effect) can come out
        # with a slightly non-square SAR, and concat refuses to join inputs whose SAR
        # doesn't match. Force square pixels on every clip so this can't happen.
        v_filters.append("setsar=1")

        v_label = self._label()
        self.lines.append(f"[{in_idx}:v]{','.join(v_filters)}[{v_label}]")

        a_filters = [f"atrim=start={start}:end={end}", "asetpts=PTS-STARTPTS"]
        for stage in atempo_chain(speed):
            a_filters.append(f"atempo={stage}")
        gain = clip.get("audioGain", 1)
        if gain != 1:
            a_filters.append(f"volume={gain}")
        a_label = self._label()
        self.lines.append(f"[{in_idx}:a]{','.join(a_filters)}[{a_label}]")

        return v_label, a_label, out_duration

    def _effects_for_clip(self, clip: dict, i: int, out_duration: float) -> list[dict]:
        result = []
        for e in getattr(self, "_visual_effects", []):
            local_start = e["beginInSec"] - clip["montageTimeRange"]["beginInSec"]
            local_end = local_start + e["durationInSec"]
            if local_end < 0 or local_start > out_duration:
                continue
            result.append({**e, "_local_start": max(0.0, local_start), "_local_end": min(out_duration, local_end)})
        return result

    def build(self, visual_effects: list[dict], transitions: list[dict]) -> tuple[str, str, float]:
        self._visual_effects = visual_effects
        v_label, a_label, duration = self._clip_chain(self.clips[0], 0)

        for i in range(1, len(self.clips)):
            next_v, next_a, next_duration = self._clip_chain(self.clips[i], i)
            trans = transitions[i - 1] if i - 1 < len(transitions) else None
            td = float(trans["durationInSec"]) if trans else 0.0

            if td > 0:
                td = min(td, duration, next_duration)
                offset = duration - td
                xfade_type = XFADE_MAP.get(trans.get("type"), "fade")
                # xfade/acrossfade require both inputs to share a timebase — a stream
                # coming out of an earlier concat carries a different one (AV_TIME_BASE)
                # than a freshly-trimmed clip, even after `fps=` above; `settb=AVTB`
                # forces both sides onto the same one right before the fade. Found the
                # same way as the fps= fix: an actual ffmpeg run raised
                # "input link ... timebase ... do not match", not a guess.
                v_label = self._settb(v_label, "settb=AVTB")
                next_v = self._settb(next_v, "settb=AVTB")
                a_label = self._settb(a_label, "asettb=AVTB")
                next_a = self._settb(next_a, "asettb=AVTB")
                v_out = self._label()
                self.lines.append(
                    f"[{v_label}][{next_v}]xfade=transition={xfade_type}:duration={td}:offset={offset}[{v_out}]"
                )
                a_out = self._label()
                self.lines.append(f"[{a_label}][{next_a}]acrossfade=d={td}[{a_out}]")
                duration = duration + next_duration - td
            else:
                v_out = self._label()
                a_out = self._label()
                self.lines.append(
                    f"[{v_label}][{a_label}][{next_v}][{next_a}]concat=n=2:v=1:a=1[{v_out}][{a_out}]"
                )
                duration += next_duration

            v_label, a_label = v_out, a_out

        return v_label, a_label, duration


def parse_out_time_seconds(value: str) -> float | None:
    m = re.match(r"^(\d+):(\d+):(\d+)\.(\d+)$", value.strip())
    if not m:
        return None
    h, mnt, s, frac = m.groups()
    return int(h) * 3600 + int(mnt) * 60 + int(s) + int(frac) / (10 ** len(frac))


def render_one(config_path: Path, progress_base: float, progress_span: float) -> dict:
    config = json.loads(config_path.read_text())
    clips = config["clips"]
    if not clips:
        raise ValueError(f"{config_path}: no clips to render")

    out_w, out_h = config["output_resolution"]["width"], config["output_resolution"]["height"]
    framerate = config.get("output_framerate", 30)
    builder = FilterGraphBuilder(clips, out_w, out_h, config.get("format", "horizontal"), framerate)
    v_label, a_label, total_duration = builder.build(config.get("visualEffects", []), config.get("transitions", []))

    output_path = Path(config["outputPath"])
    output_path.parent.mkdir(parents=True, exist_ok=True)

    encoder = detect_encoder()
    cmd = ["ffmpeg", "-y"]
    for path in builder.inputs:
        cmd += ["-i", path]
    cmd += [
        "-filter_complex", ";".join(builder.lines),
        "-map", f"[{v_label}]", "-map", f"[{a_label}]",
        "-r", str(config.get("output_framerate", 30)),
        *video_codec_args(encoder), "-c:a", "aac",
        "-progress", "pipe:1", "-nostats",
        str(output_path),
    ]

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1)
    assert proc.stdout is not None
    last_pct = -1
    for line in proc.stdout:
        line = line.strip()
        if line.startswith("out_time="):
            t = parse_out_time_seconds(line.split("=", 1)[1])
            if t is not None and total_duration > 0:
                local_pct = min(1.0, t / total_duration)
                pct = int(progress_base + local_pct * progress_span)
                if pct != last_pct:
                    print(f"PROGRESS {pct}", flush=True)
                    last_pct = pct
    code = proc.wait()
    if code != 0:
        raise subprocess.CalledProcessError(code, cmd)

    thumb_path = output_path.parent / f"{output_path.stem}_thumbnail.jpg"
    mid = total_duration / 2
    subprocess.run(
        ["ffmpeg", "-y", "-ss", str(mid), "-i", str(output_path), "-frames:v", "1", "-q:v", "2", str(thumb_path)],
        check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    thumb_path_str = str(thumb_path) if thumb_path.exists() else None

    metadata = {
        "exportId": config.get("exportId"),
        "videoId": config.get("videoId"),
        "title": config.get("title", ""),
        "description": config.get("description", ""),
        "outputPath": str(output_path),
        "thumbnail": thumb_path_str,
    }
    (output_path.parent / f"{output_path.stem}_metadata.json").write_text(json.dumps(metadata, indent=2))
    return metadata


def main() -> None:
    config_paths = [Path(p) for p in sys.argv[1:]]
    if not config_paths:
        print("usage: render_montage.py <config.json> [<config.json> ...]", file=sys.stderr)
        sys.exit(1)

    results = []
    span = 100.0 / len(config_paths)
    for i, path in enumerate(config_paths):
        results.append(render_one(path, progress_base=i * span, progress_span=span))
    print(f"PROGRESS 100", flush=True)
    print(json.dumps({"outputs": results}))


if __name__ == "__main__":
    main()
