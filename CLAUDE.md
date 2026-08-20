# streamclip — project context for AI sessions

This repo has **two parallel ways to run the pipeline**:
1. **CLI + n8n** (original) — documented in [README.md](README.md). Requires manual
   Python venv / ffmpeg / yt-dlp / tesseract / Ollama / n8n setup on each machine.
2. **`desktop-app/`** (Electron, actively developed) — the point of it is that a user
   pastes a VOD URL and gets a highlight reel out with **zero manual setup**. This file
   documents that effort's state, decisions, and gotchas so a future session (with no
   memory of building it) can pick up correctly instead of re-deriving or re-breaking
   things.

Target: **Windows only** (matches the machine with the RTX 5070 Ti that actually runs
this). Development happens on macOS, so anything GPU/Windows-binary-specific can only be
structurally verified here (syntax checks, unit tests against synthetic data, a headless
Electron screenshot harness — see "How to verify UI changes" below) — real end-to-end
proof needs the Windows box. Don't claim something works end-to-end unless it's actually
been run there.

## Status

- **Phase 1 (MVP)** — done. Electron app, Settings screen replaces `.env`, job history
  with live per-stage progress.
- **Phase 2 (self-installing bundle)** — done. App bundles/downloads its own Python
  3.12 (embeddable), ffmpeg, yt-dlp, Tesseract — no system installs needed. Setup view
  in the app drives this.
- **Phase 3 (Powder-style redefinition)** — done. Raw scored-events data model,
  Highlights view with real per-moment thumbnails, Automontage wizard, concurrent
  Transcribe(GPU)+Score(CPU) execution, NVENC-aware rendering, UI visually rebuilt to
  match a reference app's screenshots (see "UI reference" below).
- **Phase 4 (Ollama auto-install/sidecar)** — not started. Ollama is still expected to
  be already running on `localhost:11434`; the app doesn't manage it.
- **Phase 5 (packaging — electron-builder installer)** — not started. App only runs via
  `npm start` from a checkout, no distributable installer yet.

## Architecture

```
scripts/                  Python pipeline (shared by both the CLI path and desktop-app)
  run_pipeline.py          orchestrator: download -> [transcribe ∥ score] -> select -> render -> notify
  transcribe.py            faster-whisper; WHISPER_DEVICE=auto tries CUDA, falls back to CPU
  score_highlights.py      audio RMS peak-picking + OCR keyword hits -> events.json + candidates.json
  select_and_write_copy.py Ollama picks highlight_segments/shorts + writes title/description
  render_clips.py          ffmpeg cuts clips; RENDER_ENCODER=auto tries NVENC, falls back to libx264
  common.py                shared paths/state, reads DATA_DIR env var

desktop-app/
  src/main/
    index.js               BrowserWindow (frame:false, custom titlebar), all ipcMain handlers
    jobRunner.js            spawns run_pipeline.py, parses stdout into job state, drives progress
    jobStore.js             JSON-file job history (userData/job-history.json)
    settingsStore.js        JSON-file settings (userData/config.json), replaces .env
    resourcePaths.js        resolves bundled Python/ffmpeg/yt-dlp/Tesseract paths
    setup.js                downloads/installs the bundled resources, checks readiness
    preload.js              contextBridge API surface exposed to the renderer
  src/renderer/
    index.html / styles.css / renderer.js   plain HTML/CSS/vanilla JS, no framework
```

No database anywhere — job history, settings, and per-video pipeline outputs are all
flat JSON files. Keep it that way at this scale.

## Key decisions (and why)

- **No n8n in the app.** The desktop app runs `run_pipeline.py` directly and shows
  progress itself; n8n/the workflow JSONs stay in the repo untouched as the advanced/
  self-hosted path, just unused by the app.
- **Windows-only, self-installing.** CUDA wheels are bundled by default (not lazy) since
  this targets one known machine — no hardware matrix to hedge against.
- **No manual timeline editor.** Scoped out deliberately — a real NLE UI is a
  multi-session undertaking on its own. The app only does the automated flow: Import →
  Analyze → review Highlights → Automontage wizard → Export.
- **No fake detection capabilities.** The audio signal is honestly labeled
  `loudness-peak` (RMS peak-picking) — no "laughter"/"screaming" detection, since that
  needs a trained audio-emotion classifier this project doesn't have. Don't add UI that
  implies detection capabilities the pipeline doesn't actually have.
- **Transcribe and Score run concurrently**, not sequentially — Score doesn't depend on
  Transcribe's output (only needs `media_path`), so one runs on GPU (Whisper) and one on
  CPU (librosa + Tesseract) at the same time. This is real "balance CPU and GPU" per an
  explicit user ask, not just an encoder-backend choice.
- **UI visually matches a reference app (internally referred to in past sessions as
  "Powder")** — dark near-black background, lime-green accent for primary/active state,
  purple gradient for the Automontage CTA, icon sidebar (Sources/Bookmarks/Editor/Auto
  Montages/Setup/Settings — only Sources/Setup/Settings are wired up; the rest are shown
  dimmed/disabled rather than faked). The reference screenshots and its on-disk data
  format were analyzed in a past session but **were not saved into this repo** (they
  came from a user-provided zip in a scratchpad that no longer exists) — this file's
  descriptions here are the durable record of what was extracted from them. If asked to
  match the reference UI more closely again, there's no source material left to
  re-inspect; work from this doc and the current implementation instead.

## Non-obvious bugs already found and fixed (don't reintroduce these)

- **Python stdout buffering.** Python fully block-buffers stdout when not attached to a
  real terminal (exactly the case when Electron pipes a child process) — without
  `PYTHONUNBUFFERED=1` in `jobRunner.js`'s spawn env, progress markers sit in a buffer
  instead of arriving live. This is set; don't remove it.
- **Embeddable Python doesn't auto-add the script's own directory to `sys.path`**
  (unlike a normal install) because of how its `._pth` file works. `run_pipeline.py`'s
  `from common import ...` depends on that. Fixed via `setup.syncScriptsPath()`, which
  writes a `streamclip.pth` file into the bundled interpreter's `site-packages` pointing
  at `scripts/` — `jobRunner.js` calls it before every run (cheap, idempotent) so it
  self-heals even for installs that predate the fix.
- **yt-dlp progress needs `--newline`.** Without it, yt-dlp overwrites its progress line
  with `\r` (fine on a real terminal, useless piped through Electron — collapses into one
  unparseable line). Already added to the `yt-dlp` invocation in `run_pipeline.py`.
- **yt-dlp 403s from YouTube's bot-detection drift back over time.** `jobRunner.js` runs
  `yt-dlp -U` before every download stage (not just once at setup) to stay current.
- **Concurrent subprocess output needs tagging, not just careful buffering.** Since
  Transcribe and Score run at the same time, their stdout interleaves unpredictably.
  `run_pipeline.py`'s `run_parallel()` prefixes every forwarded line with `[transcribe]`/
  `[score]` under a shared lock; `jobRunner.js` resolves the tag straight to a stage key
  instead of inferring from a single "current stage." Each concurrent stage also emits an
  explicit `__STAGE_DONE__ <code>` line on completion — don't rely on "next stage started
  = previous one finished" for these two, that inference only holds for the strictly
  sequential stages (download/select/render/notify).
- **`setAttribute('checked', null)` doesn't do what it looks like.** It stringifies to
  the literal text `"null"`, which is still a truthy attribute (checkbox ends up
  checked). Set boolean DOM properties (`.checked`, `.disabled`, etc.) directly, not
  through the generic `el()` attribute-setting helper.
- **A bare `label { flex-direction: column }` rule leaks into any custom `<label>`-based
  component** that doesn't explicitly set its own `flex-direction`. Found via the
  screenshot harness (see below) on `.events-filter-row`. If a new `<label>`-based
  component ends up stacking vertically when it shouldn't, check for this first.

## How to verify UI changes (no real display needed)

`screencapture`/normal screenshot tools don't work in this sandboxed environment (no
screen-recording permission). What does work: Electron's **offscreen rendering** mode.
Write a throwaway script (see past session for the pattern) that:
1. Creates a `BrowserWindow` with `webPreferences: { offscreen: true }`, `show: false`.
2. Registers `ipcMain.handle` stubs for whatever channels `preload.js` exposes, with
   realistic fake data (sample jobs, candidates, events).
3. Loads the real `index.html`, waits for a `paint` event, then
   `await win.webContents.capturePage()` and write the PNG to disk.
4. Optionally drives interaction between shots via
   `win.webContents.executeJavaScript("someRendererFunction()")` — renderer.js's
   top-level functions are directly callable this way since it's a plain `<script>`, not
   a module.

This caught a real layout bug (the checkbox flex-direction one above) that static code
review missed. Prefer this over guessing when a UI change is claimed to be verified.

## Verification still outstanding (needs the Windows machine)

- Full Import → Analyze → Highlights → Automontage → Export run producing real output.
- Concurrent Transcribe(GPU)/Score(CPU) actually overlapping in `nvidia-smi`/Task
  Manager, not just correctly parsed if it did.
- NVENC detection/encoding actually working (vs. falling back to CPU silently).
- Tesseract silent-install UAC flow, bundled-resource download/setup flow end to end.
- Real video thumbnails/preview rendering from actual downloaded media.

## Dev commands

```bash
cd desktop-app
npm install
npm start
```

Settings → confirm `pipelineDir` points at the repo root (auto-detected in dev). Setup
tab → "Run setup" installs bundled Python/ffmpeg/yt-dlp; "Install OCR engine" for
Tesseract (one UAC prompt on Windows).

## Roadmap (not built yet)

- **Phase 4** — bundle/download the `ollama` CLI, manage `ollama serve` as a child
  process, first-run wizard step to `POST /api/pull` a default model with progress.
- **Phase 5** — electron-builder NSIS installer, app icon/versioning. Code signing is a
  deliberate non-goal unless this is ever distributed beyond the current machine/user.
