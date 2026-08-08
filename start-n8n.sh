#!/usr/bin/env bash
# Start n8n with STREAMCLIP_DIR/STREAMCLIP_PYTHON set automatically, so the
# committed workflow JSON (which references {{$env.STREAMCLIP_DIR}} etc.)
# works unchanged on any machine — no path editing needed after `git pull`.
set -euo pipefail

export STREAMCLIP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export STREAMCLIP_PYTHON="$STREAMCLIP_DIR/.venv/bin/python"

if [ ! -x "$STREAMCLIP_PYTHON" ]; then
  echo "error: $STREAMCLIP_PYTHON not found — run: python3 -m venv .venv && .venv/bin/pip install -r requirements.txt" >&2
  exit 1
fi

exec n8n start
