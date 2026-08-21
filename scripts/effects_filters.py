"""Maps our visual-effect catalog (edl.EFFECT_CATALOG) to ffmpeg filter fragments.

Powder's sample data names 11 effects (hold_zoom_and_release, grayscale,
screen_distortion, shake, bokeh_blur, saturation, shake_color_distortion,
elastic_zoom, flash, lens_distortion, screen_distortion_crop — see CLAUDE.md). We only
implement the subset with a clean, honest ffmpeg equivalent — grayscale, saturation,
shake, flash, zoom_in. The rest (blur/distortion/elastic-zoom effects) don't have a
faithful ffmpeg filter behind them; rather than ship a mislabeled approximation, edl.py
never assigns them in the first place (EFFECT_CATALOG only lists what's implemented
here), and `filter_for_effect` returns None — with a caller-visible warning — for any
name it doesn't recognize, e.g. one hand-added later in the Editor UI beyond this list.

Each function takes clip-local start/end (seconds, already offset so 0 = the clip's own
start after trim+setpts — see render_montage.py) and returns one ffmpeg filter fragment
(no leading/trailing comma, no stream labels) to splice into that clip's filter chain.
"""
from __future__ import annotations


def _between(start: float, end: float) -> str:
    return f"between(t\\,{start:.3f}\\,{end:.3f})"


def _grayscale(start: float, end: float) -> str:
    return f"hue=s=0:enable='{_between(start, end)}'"


def _saturation(start: float, end: float) -> str:
    return f"eq=saturation=2.4:enable='{_between(start, end)}'"


def _flash(start: float, end: float) -> str:
    mid = (start + end) / 2
    # Brightness ramps up to the effect's midpoint then back down — a single ffmpeg `eq`
    # filter takes a constant, so we approximate the ramp with two time-scoped stages.
    return (
        f"eq=brightness=0.5:enable='between(t\\,{start:.3f}\\,{mid:.3f})',"
        f"eq=brightness=0.5:enable='between(t\\,{mid:.3f}\\,{end:.3f})'"
    )


def _shake(start: float, end: float) -> str:
    # Small oscillating crop offset for the effect's duration, held at 0 offset outside
    # it via the `if(between(...), <shake expr>, <center>)` pattern ffmpeg expressions
    # support directly (no `enable=` option on crop, so this is baked into x/y instead).
    # The trailing `scale=iw+10:ih+10` undoes the 10px the crop shrinks the frame by —
    # without it, this filter silently changes the clip's frame size, which broke a
    # *different* effect (zoom_in) stacked after it in testing: zoom_in crops back down
    # to a fixed output_w/output_h it assumes is still the current frame size.
    cond = _between(start, end)
    x = f"if({cond}\\,(iw-ow)/2+4*sin(2*PI*t*10)\\,(iw-ow)/2)"
    y = f"if({cond}\\,(ih-oh)/2+4*cos(2*PI*t*10)\\,(ih-oh)/2)"
    return f"crop=w=iw-10:h=ih-10:x='{x}':y='{y}',scale=w=iw+10:h=ih+10"


def _zoom_in(start: float, end: float, output_w: int, output_h: int) -> str:
    # `crop` has no `eval` option (unlike `scale`) — its w/h are only ever evaluated
    # once at init, so a time-varying crop size silently never animates. Found by
    # actually running this: ffmpeg errored "Option not found" on crop's eval, and
    # even with that removed the effect wouldn't have moved. Instead: `scale` (which
    # does support `eval=frame`) grows the frame over time, and `crop` back down to a
    # FIXED, constant output_w/output_h — only crop's x/y need to move to stay
    # centered as the input grows, and x/y *are* re-evaluated every frame by default.
    cond = _between(start, end)
    zoom = f"if({cond}\\,1+0.15*(t-{start:.3f})/{max(end - start, 0.01):.3f}\\,1)"
    return (
        f"scale=w='iw*({zoom})':h='ih*({zoom})':eval=frame,"
        f"crop=w={output_w}:h={output_h}:x='(in_w-{output_w})/2':y='(in_h-{output_h})/2'"
    )


_EFFECTS = {
    "grayscale": _grayscale,
    "saturation": _saturation,
    "flash": _flash,
    "shake": _shake,
    # zoom_in isn't here — it needs output_w/output_h, so filter_for_effect special-
    # cases it below instead of going through this signature.
}


def filter_for_effect(effect_name: str, start: float, end: float, output_w: int = 0, output_h: int = 0) -> str | None:
    """Returns an ffmpeg filter fragment for `effect_name` scoped to [start, end)
    (clip-local seconds), or None if we don't have a mapping — caller is expected to
    print a warning and skip, never fake it. output_w/output_h are only used by
    `zoom_in`, which needs a fixed pixel target to crop back down to."""
    if effect_name == "zoom_in":
        return _zoom_in(start, end, output_w, output_h)
    builder = _EFFECTS.get(effect_name)
    if builder is None:
        return None
    return builder(start, end)
