#!/usr/bin/env python3
"""Usage: build_automontage_config.py <project_id> <export_id> [--orientation vertical|horizontal]

Used by the manual Editor's "Export" action (see desktop-app/src/main/index.js's
`editor:export` handler): flattens whatever the user last saved in a Video editor
project into a fresh Automontage Config, ready for render_montage.py. Distinct from
select_and_write_copy.py, which builds both files together right after the LLM picks
segments for the fully-automated flow — this script only does the second half, since a
manual export has no LLM step and may re-flatten the same (possibly hand-edited)
project multiple times with different settings.
"""
from __future__ import annotations

import argparse
import json

import edl
from common import auto_montage_dir, automontage_config_path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project_id")
    parser.add_argument("export_id")
    parser.add_argument("--orientation", choices=["horizontal", "vertical"], default=None)
    parser.add_argument("--game-id", default=None)
    args = parser.parse_args()

    project = edl.load_video_editor_project(args.project_id)
    orientation = args.orientation or project["state"].get("format", "horizontal")

    config = edl.build_automontage_config(
        project,
        export_id=args.export_id,
        output_path=auto_montage_dir(args.export_id) / "output.mp4",
        orientation=orientation,
        game_id=args.game_id,
    )
    path = automontage_config_path(args.export_id)
    edl.save_automontage_config(config, path)
    print(json.dumps({"config_path": str(path)}))


if __name__ == "__main__":
    main()
