# streamclip — project context for AI sessions

This repo has **two parallel ways to run the pipeline**:
1. **CLI + n8n** (original) — documented in [README.md](README.md). Requires manual
   Python venv / ffmpeg / yt-dlp / tesseract / Ollama / n8n setup on each machine.
2. **`desktop-app/`** (Electron, actively developed) — the point of it is that a user
   pastes a VOD URL (or selects an already-recorded local video file) and gets a
   highlight reel out with **zero manual setup**. This file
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
- **Phase 6 (Powder-parity data model, editor, and render engine)** — done, 2026-08-21.
  Full switch to Powder's on-disk file layout (`Feature Storage/`, `Auto Montages/`),
  a manual Editor view (reverses the old "No manual timeline editor" decision — see
  Key decisions), and a single-pass `render_montage.py` with speed-ramping, transitions,
  a 5-effect visual-effects catalog, and per-game crop templates. See "Powder's on-disk
  data model" below for the full design and what's still simplified vs. Powder's actual
  engine (secondary HUD-overlay compositing, the other 6 Powder effect names, etc).

## Architecture

```
scripts/                  Python pipeline (shared by both the CLI path and desktop-app)
  run_pipeline.py          orchestrator: download -> [transcribe ∥ score] -> select -> render -> notify
  transcribe.py            faster-whisper; WHISPER_DEVICE=auto tries CUDA, falls back to CPU
  score_highlights.py      audio RMS peak-picking + OCR keyword hits -> Extraction Project JSON
  select_and_write_copy.py Ollama picks segments -> edl.py builds the Video editor project +
                            Automontage Config(s) for the fully-automated flow
  edl.py                   shared: montageSections heuristics, EDL -> Automontage Config flattening
  effects_filters.py       effect name -> ffmpeg filter fragment (5-effect catalog, see below)
  build_automontage_config.py  CLI wrapping edl.py for the manual Editor's ad-hoc export
  render_montage.py        single ffmpeg -filter_complex pass per Automontage Config;
                            RENDER_ENCODER=auto tries NVENC, falls back to libx264
  export_premiere_xml.py   Video editor project -> FCP7 XML/XMEML, for the Editor's
                            "Open in Premiere Pro" button (cuts/order/in-out only, see
                            that section — NOT modern FCPXML, see the section for why)
  common.py                shared paths/state, reads DATA_DIR env var (see data layout below)

desktop-app/
  src/main/
    index.js               BrowserWindow (frame:false, custom titlebar), all ipcMain handlers
    jobRunner.js            spawns run_pipeline.py / render_montage.py, parses stdout, drives progress
    jobStore.js             JSON-file job history (userData/job-history.json)
    montageExportStore.js   JSON-file history for ad-hoc Editor exports (userData/montage-exports.json)
    dataPaths.js            JS-side mirror of common.py's path helpers — keep both in sync by hand
    settingsStore.js        JSON-file settings (userData/config.json), replaces .env
    resourcePaths.js        resolves bundled Python/ffmpeg/yt-dlp/Tesseract paths
    setup.js                downloads/installs the bundled resources, checks readiness
    preload.js              contextBridge API surface exposed to the renderer
  src/renderer/            plain HTML/CSS/vanilla JS, no framework, no bundler
    index.html              one per-view <section>, loads styles/*.css + js/main.js as an ES module
    styles/                 base.css (tokens/titlebar/sidebar/generic buttons+forms/job-row+modal
                             primitives shared across views) + one file per view (sources/highlights/
                             editor/setup/wizard.css) — split 2026-08-21, see Key decisions
    js/
      utils.js               el()/toFileUrl()/formatTimestamp() etc — no state
      constants.js            STAGES/SETTINGS_FIELDS/EFFECT_CATALOG/... — no state
      state.js                the only cross-module mutable state (jobs, setupStatus,
                               highlightsJobId), as live-binding exports + setter functions;
                               everything else stays module-local to the view that owns it
      navigation.js           switchView()
      views/sources.js, highlights.js, editor.js, automontageWizard.js, setup.js,
        settings.js, autoMontages.js
                              one module per view; each exports an initX() that wires its own
                              DOM listeners, called from main.js
      main.js                 entry point — <script type="module">, wires sidebar/titlebar +
                               calls each view's initX(), then the initial data loads
```

No database anywhere — job history, settings, and per-video pipeline outputs are all
flat JSON files. Keep it that way at this scale.

**On-disk data layout** (under `DATA_DIR`, i.e. `userData/data` in the app) — mirrors
Powder's on-disk model, see that section below for the full reasoning:

```
raw/                                        downloaded source VODs (unchanged)
transcripts/<video_id>.json                 kept separate from the Extraction Project —
                                             Transcribe and Score run concurrently against
                                             two different files on purpose, see edl.py's
                                             sibling note in common.py
thumbnails/<video_id>/moment_NN.jpg         per-candidate Highlights thumbnails
Feature Storage/
  Extraction Projects/<video_id>.json       score_highlights.py's output — rawResult
                                             (events + loudnessData curve, for the
                                             Editor's waveform) + candidates
  Video editor projects/<project_id>.json   the EDL — project_id == video_id (1:1, deliberately
                                             simpler than Powder's many-projects-per-video)
  Automontage Configs/<export_id>.json      one per render; auto flow uses
                                             `<video_id>_reel` / `<video_id>_short_NN`,
                                             manual Editor exports use `<video_id>_<random>`
Auto Montages/<export_id>/
  output.mp4 (+ shorts/short_NN.mp4)        render_montage.py's output
  output_metadata.json                      title/description/output path — notify_discord.py reads this
  output_thumbnail.jpg
```

## Key decisions (and why)

- **"Select a recorded video" — a local-file alternative to pasting a VOD URL —
  2026-08-22.** Sources view has a video-camera icon button next to the URL input
  (`#pick-video-btn`) that opens a native file picker and submits the chosen path
  through the exact same `job:submit` IPC as a pasted URL. `common.py` gained
  `resolve_source(source)`, used by `run_pipeline.py` in place of a bare
  `extract_video_id()` call: if `source` is an existing local file it returns
  `(video_id, "local", resolved_path)` instead of downloading anything —
  `video_id` is `local-<sanitized-filename>-<8-char sha1 of the absolute path>`, stable
  across re-runs of the same file (retries/`--from` still work) without colliding on
  same-named files from different folders. **The local file is read in place, never
  copied into `data/raw/`** — unlike a downloaded VOD, the source is already a durable
  local file, and these can be large (raw OBS recordings), so duplicating it would be
  pure waste; every downstream stage already takes `media_path` as an opaque string
  (confirmed by reading score_highlights.py/select_and_write_copy.py/edl.py — none of
  them assume it lives under `RAW_DIR`), so this needed no changes outside
  `run_pipeline.py`'s own `media_path` construction. The download stage is skipped
  entirely for a local source — no `=== Download VOD ===` marker gets printed, so
  `jobRunner.js` can't use its usual "next stage started = this one finished" inference;
  instead it marks `stages.download` done directly the moment it sees `platform=local`
  on the `video_id=...` line, which is both simpler and more honest than faking a
  0→100% progress bar for a copy that never happens. Renderer-side, a job's `videoId` for
  a local source is just that hash — not meaningful to show — so `utils.js`'s new
  `formatJobTitle(job)` shows the original filename instead whenever `job.platform ===
  'local'`; used by Sources/Editor-list/Highlights-title so the display is consistent
  everywhere a job title appears. **Verified with the offscreen-Electron harness** (see
  "How to verify UI changes"): full click flow of picking a file, submitting, and the
  download pip flipping to done — not verified against a real recording or real
  `run_pipeline.py` invocation end to end (needs the Windows machine + an actual local
  video file — see "Verification still outstanding").
- **Renderer split into per-view CSS/JS modules, still no bundler — 2026-08-21.** The
  original `index.html`/`styles.css`/`renderer.js` (384/1000/1117 lines, all global
  functions) worked but didn't read like a modern project. Split into `styles/*.css`
  (one file per view + a `base.css` for shared tokens/primitives — see Architecture)
  and native ES modules under `js/` (`<script type="module" src="js/main.js">`), not a
  webpack/vite build — this is a single-machine Electron app with no build step today,
  and adding a bundler just to organize code would be a lot of new surface area for
  little benefit at this size. **Confirmed ES module `import`/`export` across files
  works loaded via `file://` in this Electron version (43 / recent Chromium)** — this
  was a real risk going in (older Chromium blocked cross-file ES module loads over
  `file://`), verified with the offscreen-Electron harness (see "How to verify UI
  changes") clicking through Sources → Highlights → Editor → wizard with zero console
  errors, not just by reading the code. Cross-module mutable state (`jobs`,
  `setupStatus`, `highlightsJobId` — the only state genuinely read from more than one
  view) lives in `state.js` as live-binding exports + setter functions; everything else
  stays a module-local `let` in the view that owns it. No behavior change — every CSS
  selector and function body moved verbatim; a same-content diff confirmed no rules were
  dropped or duplicated across the split.
- **No n8n in the app.** The desktop app runs `run_pipeline.py` directly and shows
  progress itself; n8n/the workflow JSONs stay in the repo untouched as the advanced/
  self-hosted path, just unused by the app.
- **Windows-only, self-installing.** CUDA wheels are bundled by default (not lazy) since
  this targets one known machine — no hardware matrix to hedge against.
- **Manual timeline editor — reversed 2026-08-21.** Originally scoped out deliberately as
  a multi-session undertaking on its own; reversed once Powder's actual `Video editor
  projects` file was inspected directly (user request, with the real data model in hand
  instead of guessing at one). The app now has both flows: the automated Import → Analyze
  → review Highlights → Automontage wizard → Export path (unchanged), and a manual
  Editor (sidebar, or "Open in Editor" from Highlights) that opens the same
  auto-generated EDL for hand-editing before an explicit Export. Its UI matches Powder's
  own editor layout (left tool rail: Clips/Transitions/Effects/Musics tabs feeding an
  inspector panel; a zoomable px-per-second timeline with drag-to-trim clip edges and a
  waveform drawn from the Extraction Project's `loudnessData` curve). Still simplified:
  no undo/redo, the playhead only tracks the *selected* clip's local position (preview
  plays the original source file, not a stitched render — there's no single continuous
  timecode across clips without actually rendering), Musics tab is an honest "not
  supported yet" placeholder, and there is still no "add a new section from an arbitrary
  timeline scrub" — only the auto-selected sections are editable, not created from
  scratch. See "Powder's on-disk data model" below for what else is deliberately
  simplified vs. Powder's real editor.
- **"Open in Premiere Pro" (Editor export) — deliberately conservative, unverified, and
  already got the format wrong once.** `export_premiere_xml.py` writes an **FCP7 XML
  Interchange file (XMEML, `<xmeml version="5">`, plain integer frame counts)** —
  correct as of 2026-08-21, after a first attempt generated modern **FCPXML** (Final Cut
  Pro X's format, `<fcpxml>` root) instead and a user reported Premiere not recognizing
  the file at all. These are two unrelated schemas that happen to share a name-prefix:
  Premiere Pro's native File → Import "Final Cut Pro XML" support is for the older FCP7
  XMEML format, not FCPXML — reading FCPXML natively needs a third-party bridge tool
  (e.g. X2Pro), a known industry interchange gap this session didn't know about
  going in. Output extension is `.xml`, not `.fcpxml`.

  Second round-trip bug, also found by the user: after fixing the format, the XML
  imported as a real sequence but every clip showed **red "Media Offline"**. Cause:
  `pathurl` wasn't URI-percent-encoded — a literal space in the path (a Windows username
  with a space, a VOD filename with one, etc.) is invalid inside a `file://` URI, so
  Premiere's resolver silently failed to link the file instead of erroring visibly.
  Fixed with `urllib.parse.quote(path, safe="/:")` in `file_url()`. If media still shows
  offline after this fix, that's the next thing to suspect — try Premiere's own
  right-click → "Link Media" on an offline clip to see exactly what path it's looking
  for and compare against the `<pathurl>` the export actually wrote.

  Only clip order and in/out points are carried over, as hard cuts — no speed ramps, no
  transitions, no effects. This isn't a scope choice like the ones above so much as a
  risk one: encoding a real retime or a cross-dissolve transition in XMEML needs exact
  in/out/start/end arithmetic (transitions specifically carve an overlap window out of
  both neighboring clipitems) that's much easier to get subtly wrong without a way to
  test the result. The export itself was checked for well-formed XML and correct
  frame-aligned cumulative offsets (via `xml.etree.ElementTree` + arithmetic checks
  against a real generated project), **not** by actually importing into Premiere Pro —
  if a user reports the import still failing or behaving oddly, that's the first place
  to look, and don't assume this fix is the last word on it either.
- **No fake detection capabilities.** The audio signal is honestly labeled
  `loudness-peak` (RMS peak-picking) — no "laughter"/"screaming" detection, since that
  needs a trained audio-emotion classifier this project doesn't have. Don't add UI that
  implies detection capabilities the pipeline doesn't actually have. This now also covers
  vertical-format `croppings`: they come from a **per-game config lookup**
  (`config/games.json`'s `cropTemplate`, same fractional-box convention as the existing
  OCR `region` field), never from detecting anything in the frame — same pattern as the
  loudness-peak/OCR-keyword honesty line, just extended to reframing. **Confirmed against
  real Powder data, 2026-08-22:** Powder's own `rawResult.audioEvents` does contain a real
  `screaming` event type (fires independently of `loudness-peak`, dozens of times across a
  sampled VOD) — so this is a genuine capability gap versus Powder, not a defensive guess.
  Validates the honesty-over-faking call rather than changing it. See
  [POWDER_ARCHITECTURE.md](POWDER_ARCHITECTURE.md) §2.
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

## Powder's on-disk data model (analyzed 2026-08-21, extended 2026-08-22)

A user-provided sample of Powder's actual on-disk JSON was inspected directly across two
sessions — first a partial sample (2026-08-21, files lost afterward), then a fuller
`userData` directory (2026-08-22, at `~/Desktop/powder-desktop/`, **still not saved into
this repo** — it's an additional working directory, not a repo path, and may not persist
to a future session). **The full writeup — every field, real sample values, per-game
event vocab, and a "vs. streamclip" comparison — lives in
[POWDER_ARCHITECTURE.md](POWDER_ARCHITECTURE.md).** This section stays a condensed
summary; go to that file for detail instead of re-deriving it from a future sample.

Four related file types/models, forming a pipeline:

1. **`Extraction Projects/<uuid>.json`** — one per imported/analyzed video. `status`
   goes `"ANALYZING"` → `"ANALYZED"` (confirmed: `rawResult` is simply absent while
   analyzing, written once at completion, no partial writes). Holds `rawResult`
   (`audioEvents`, `videoEvents`, `loudnessData`, `transcript` — detected-event lists
   with `startTimeMs`/`score`/`eventName`, plus `suggestedStartContextMs`/
   `suggestedEndContextMs` as a precomputed padding window distinct from the raw
   timestamp), `keywordsAndFilter` (which event types are enabled), and
   `powderGameId` — either a real game code or the literal sentinel
   `"<< no game >>"`, which **gates OCR**: every project with a real game id has
   non-empty `videoEvents`, every sentinel project has `videoEvents: []` but nonzero
   `audioEvents` (audio analysis is game-agnostic, OCR isn't). Event vocab is real and
   per-game — `loudness-peak` + **`screaming`** (a genuine audio-emotion classifier
   output, not a placeholder — see the "No fake detection capabilities" decision above)
   for audio; `kill`/`defeat` for CODMW3, `bossKill`/`death`/`deathByBoss` for LDNRG for
   OCR. **No video cutting happens here** — direct analogue of our
   `events.json`/`candidates.json`, confirming Analyze-time behavior already matches
   (see "Confirms our architecture" below). Also carries `autoMontageDescriptionRecord`
   (a record of past exports, same shape as file type 4) and, new this session,
   **`cartMomentsById`** (below) and a top-level `verticalTemplate` (below).
2. **`cartMomentsById`** (a field on the Extraction Project, not a separate file) — the
   moment-curation/review-UI backing store, keyed by opaque hash id:
   `{ startTimeMs, endTimeMs, customStartTimeMs, customEndTimeMs, hypeScore, events: [...],
   transcript: [...] }`. Auto-detected `startTimeMs`/`endTimeMs` are kept **separate**
   from user-dragged `customStartTimeMs`/`customEndTimeMs` — preserve-original/edit-a-copy,
   the same pattern repeated in the Editor's captions below. `hypeScore` is a single
   computed ranking number per moment (distinct from the raw event `score`) — richer than
   our current flat `candidates` list; worth borrowing this shape if Highlights grows more
   editing affordances.
3. **`Video editor projects/<uuid>.json`** — the user-editable EDL: a flat list of
   `montageSections`, each `{ videoAsset, assetStartTimeSec, assetEndTimeSec,
   playbackSpeed, transition: {type, durationInSec}, captions: [], initialCaptions: [],
   verticalTemplate: [] }`. Pure interval data referencing the original source file.
   **Captions are real, not a placeholder** — confirmed this session: `initialCaptions`
   (preserved auto-generated output) vs. `captions` (user-edited working copy), each
   entry `{ offsets: {from, to}, text, position, scale, id }` — individually
   drag-positioned/resizable on screen. Sample text (`"whoa"`, `"Bro that's crazy"`)
   reads like transcribed mic/reaction audio, not game dialogue — implying a separate
   commentary-track transcript feeds auto-captioning, distinct from the game-audio
   transcript. `playbackSpeed` varies per section (0.5×/1×/2×/2.5×) — pacing/speed-ramping
   is precomputed as data on the EDL, not applied at cut time. `verticalTemplate` here is
   per-*section* — the third tier of a two-tier-plus system: global per-game default
   (`verticalCrops.json`) → per-project override (Extraction Project's own top-level
   `verticalTemplate`) → per-clip override (here). Same `in`/`out`/`cover` fractional-box
   shape at every tier, plus UI-only `name`/`locked`/`color` fields for a draggable
   crop-box editor. `state` also carries: `videoAssetsById` (denormalized source
   `{path, durationSec, width, height, events: [...]}`, so the editor project is
   self-contained); `effects` as an array-of-arrays parallel to `montageSections`;
   `creationSource: "auto-montage-edit-button"` on sampled projects (seeded from an
   already-auto-generated montage); and `format`/`musics`/`musicAssets`/`overlays`/
   `localOverlayAssets`/`captionsGlobalStyle` — present in the schema but `null` in every
   sampled project (unused in those sessions, not confirmed absent as features).
4. **`Automontage Configs/PowderAutoMontage<timestamp>.json`** — the actual render job
   spec, one file written per export. Shape:
   `{ clips: [{ audioGain, inputTimeRange: {beginInSec, endInSec}, montageTimeRange:
   {beginInSec, endInSec}, path, playbackSpeed, croppings? }], transitions[], musics[],
   musicAttenuation, visualEffects: [{ beginInSec, durationInSec, effectName }], format,
   output_resolution, output_framerate, outputPath, videos }`. `clips[].path` always
   points at the **original** source file (never a pre-cut intermediate) — confirmed
   again at 162 clips in one real export. New this session: **`clips[].audioGain`** is a
   real per-clip float (e.g. `1.18134343624115`) — Powder does automatic per-clip
   loudness normalization at render time; `render_montage.py` doesn't do this yet (see
   Roadmap). `transitions[]` confirmed: `{type: "", durationInSec: 0}` = hard cut,
   nonzero duration + named type (e.g. `"zoom_blur"`) = real transition — most boundaries
   in the sampled 161-transition export were hard cuts. `visualEffects` names seen (all
   11, confirmed actually used in one real render, not just theoretical):
   `hold_zoom_and_release`, `grayscale`, `screen_distortion`, `shake`, `bokeh_blur`,
   `saturation`, `shake_color_distortion`, `elastic_zoom`, `flash`, `lens_distortion`,
   `screen_distortion_crop`. `croppings` (when present, vertical formats only) is a *set
   of named regions per clip* — `Main View` (marked `cover:true`, the primary
   reframe-to-vertical crop) plus overlay regions like `Health`/`Weapon`/`Map` each with
   their own `in`→`out` fractional bounding box — i.e. HUD elements get individually
   detected and repositioned as PiP overlays in the vertical crop, not just a single
   centered reframe. `videos[].events` re-embeds the full source event lists
   (video/audio/chat/community-clip/keyword) directly into the export file — same
   self-contained-job-spec pattern as `videoAssetsById` above.

**Confirms our architecture:** analysis never touches ffmpeg for cutting (matches our
`score_highlights.py` — thumbnails are single frame-grabs via `grab_thumbnail`, not clip
renders), and actual rendering happens exactly once, at explicit export time, driven
entirely by one interval-based job description (matches our Automontage wizard's Export
step invoking `select` → `render`, not something that runs during Analyze).

**Implemented, 2026-08-21** (Phase 6 — see Status): our own three-file split
(`edl.py`/`render_montage.py`, file layout in Architecture above) now mirrors this
end to end — `render_clips.py`'s N-separate-ffmpeg-encodes approach is gone, replaced by
one `-filter_complex` pass per Automontage Config (trim + speed-ramp `atempo`/`setpts` +
crop + effects + `xfade`/`acrossfade` transitions + `concat`, all in one ffmpeg
invocation). Verified by actually rendering synthetic ffmpeg test clips through the new
code (not just reading it) — see "Non-obvious bugs" below for four real filter-graph
bugs that only surfaced that way.

**Deliberately simplified vs. Powder's real engine** (not a gap to silently close later
— these are considered scope boundaries, revisit only on explicit ask):
- **Effect catalog is 5 names, not 11** (`edl.EFFECT_CATALOG`: `grayscale`, `saturation`,
  `shake`, `flash`, `zoom_in`). Powder's other six (`hold_zoom_and_release`,
  `screen_distortion`, `bokeh_blur`, `shake_color_distortion`, `elastic_zoom`,
  `lens_distortion`, `screen_distortion_crop`) don't have a clean ffmpeg equivalent worth
  faking — `effects_filters.py`'s docstring has the reasoning.
- **`xfade` has no "zoom_blur" preset** — `render_montage.py`'s `XFADE_MAP` approximates
  it with ffmpeg's `fade`. Labeled as an approximation in code, not a claim of matching
  Powder's actual transition rendering.
- **Only the primary ("cover") crop region is composited** — secondary HUD-overlay
  regions (Health/Weapon/Map style) are carried in the Automontage Config schema
  (`clips[].croppings`, a full list) for forward compatibility, but `render_montage.py`'s
  `crop_filter()` only ever reads the first/`cover` entry. Multi-region `overlay`
  compositing was scoped out of this pass — see Roadmap.
- **`config/games.json` only has a `"default"` `cropTemplate`** (a centered 9:16 crop,
  numerically equivalent to the old hardcoded fallback — non-regressive). No curated
  per-game HUD layout exists yet, and nothing in the UI lets a job pick a `gameId` —
  `select_and_write_copy.py` reads it from a `GAME_ID` env var that's never set by
  `jobRunner.js` today, so every job effectively uses `"default"`. The mechanism is real;
  wiring a game picker into the UI is not done.
- **No "add a new section from scratch"** in the Editor — see Key decisions above.
- **No per-clip audio normalization.** Powder's real Automontage Configs carry a
  per-clip `audioGain` float applied at render time so loudness is consistent across
  clips pulled from different moments of a VOD; `render_montage.py`'s filter graph has
  no equivalent gain stage today. See Roadmap.

## Non-obvious bugs already found and fixed (don't reintroduce these)

- **`select_and_write_copy.py` trusted Ollama's response shape completely — found via a
  real crash on the Windows machine, 2026-08-22.** Ollama's `format: "json"` only
  guarantees syntactically valid JSON, not that the model actually followed the
  `{start, end, reason}` shape asked for in the prompt — a small/local model
  (`llama3.1:8b`) returned `highlight_segments` as a list of plain **strings**, which
  crashed deep inside `edl.build_montage_sections()` with an opaque
  `TypeError: string indices must be integers, not 'str'`, surfacing all the way up
  through `run_pipeline.py`/`runJob`/`editor:get` as a raw Python traceback in an alert
  box — looked like "the Editor won't open" even though every actual local-file code
  path (see the Key decisions entry below) worked correctly right up to this point. Not
  specific to local sources at all — `project["candidates"]` (what gets sent to the LLM)
  never differs by source type; a URL-sourced job could hit this exact same crash under
  the same bad LLM roll. Fixed with `_valid_segments()`: filters `highlight_segments`/
  `shorts` down to dict items with numeric `start`/`end`, retries the whole Ollama call
  once if nothing survives (cheap, since the model is stochastic — a second roll often
  just works), and raises a clear `RuntimeError` naming the actual problem if it's still
  empty after that, instead of whatever KeyError/TypeError would've come from using the
  raw response. `title`/`description` also softened with `.get(...) or <default>` for
  the same reason (unconfirmed to crash, but same trust assumption). Verified with a
  scripted fake `call_ollama` covering both the retry-then-succeeds and the
  both-attempts-fail paths — not just read, actually run.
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
- **An element's own `display` declaration silently beats the browser's default
  `[hidden] { display: none }` rule at equal specificity** — `.setup-nudge { display:
  inline-block; ... }` meant toggling `setup-nudge.hidden = true/false` in JS had no
  visual effect at all (confirmed pre-existing back to at least the "bug fix for
  premiere" commit, found while verifying the 2026-08-22 local-file gating with the
  offscreen harness — computed `display` stayed `inline-block` even with the attribute
  set). Fixed with an explicit `.setup-nudge[hidden] { display: none; }` override
  (`styles/sources.css`). If a future element that both sets its own `display` and gets
  toggled via the `hidden` attribute doesn't visually hide, check for this same tie
  first — grep for `[hidden]` overrides before assuming the JS is wrong.
- **`render_montage.py`'s filter graph — four real ffmpeg bugs, all found by actually
  running ffmpeg against a synthetic test clip, none of them visible from reading the
  code:**
  - `xfade`/`acrossfade` require both inputs to share a timebase. A stream coming out of
    `concat` carries a different one (`AV_TIME_BASE`, `1/1000000`) than a freshly
    `trim`med clip (even after adding `fps=`) — fixed with an explicit `settb=AVTB`
    (video) / `asettb=AVTB` (audio) on both sides right before every `xfade`/
    `acrossfade`. See `FilterGraphBuilder._settb()`.
  - `concat` refuses to join clips whose SAR (sample aspect ratio) doesn't match. A clip
    whose chain includes an odd-pixel crop+scale (e.g. the `shake` effect's
    `crop=iw-10:ih-10`) can come out with a non-square SAR. Fixed with `setsar=1` as the
    last video filter on every clip, unconditionally.
  - `crop` has **no `eval` option** (unlike `scale`) — its `w`/`h` are only evaluated
    once at init, so a naive time-varying crop size (for an animated zoom) silently never
    animates, or errors ("Option not found") if you try `crop=...:eval=frame` anyway.
    `effects_filters.py`'s `_zoom_in` works around this: `scale` (which *does* support
    `eval=frame`) grows the frame over time, then `crop` back down to a **fixed constant**
    `output_w`/`output_h` — only `x`/`y` need to move to stay centered, and those *are*
    re-evaluated every frame by default.
  - An effect that changes a clip's frame size (the `shake` crop above) breaks any
    **later** effect in the same clip's chain that assumes a fixed frame size (`zoom_in`
    crops back down to a literal `output_w`/`output_h` — wrong if an earlier filter
    already shrank the frame). Fixed by making `shake` restore the exact original size
    itself (`scale=iw+10:ih+10` right after its crop) instead of leaving it to whatever
    comes next. If a new effect is added to `effects_filters.py`, keep this invariant:
    every effect's output frame size must equal its input frame size.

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

## How to verify render_montage.py / ffmpeg filter-graph changes

`ffmpeg` isn't preinstalled on this Mac but **is installable via `brew install ffmpeg`**
(discovered/done this session) — since filter-graph correctness (as opposed to
NVENC/CUDA-specific behavior) isn't Windows-specific, this is real, not just structural,
verification. The pattern that found all four bugs listed under "Non-obvious bugs":
1. Generate a synthetic test clip: `ffmpeg -f lavfi -i "testsrc2=size=1280x720:rate=30:
   duration=60" -f lavfi -i "sine=frequency=440:duration=60" -c:v libx264 -pix_fmt
   yuv420p -c:a aac -shortest test.mp4`.
2. Build a real Automontage Config against it via `edl.py`'s functions directly (not
   through Ollama/select_and_write_copy.py's LLM call — mock or skip that part), exercising
   whatever combination of speed/transitions/effects/croppings the change touches.
3. Run `render_montage.py <config.json>` for real and check the exit code, not just that
   the filter string "looks right" — several of these bugs only manifest as an ffmpeg
   runtime error (wrong filter option, mismatched stream parameters), never a Python
   exception, so reading the code or even printing the constructed filter string will not
   catch them.

## Verification still outstanding (needs the Windows machine)

- Full Import → Analyze → Highlights → Automontage → Export run producing real output.
- Concurrent Transcribe(GPU)/Score(CPU) actually overlapping in `nvidia-smi`/Task
  Manager, not just correctly parsed if it did.
- NVENC detection/encoding actually working (vs. falling back to CPU silently) —
  including through the new `render_montage.py` filter-graph path specifically, not just
  the old per-segment one.
- Tesseract silent-install UAC flow, bundled-resource download/setup flow end to end.
- Real video thumbnails/preview rendering from actual downloaded media.
- **The "select a recorded video" local-file flow — now confirmed working end-to-end on
  the real Windows machine, 2026-08-22.** `resolve_source()`/the renderer/the score
  stage were checked here on macOS first (see this file's history if needed); the user
  then actually ran it for real on Windows — Import → Analyze reached `analyzed` status
  correctly (download skipped, transcribe+score ran against the local file directly),
  confirming every local-file-specific code path (`resolve_source`, the download-skip
  branch, `jobRunner.js`'s stage tracking) works for real, not just structurally. The one
  real failure found this way was **not** local-file-specific — see the
  `select_and_write_copy.py` / Ollama-response-shape entry above. **Still not
  exercised**: the render/notify stages, and NVENC/Tesseract/etc. (see the other bullets
  in this section — those gaps are pre-existing, not particular to local sources).
- The manual Editor and Auto Montages views against a real analyzed job (verified this
  session with the offscreen screenshot harness + fake IPC data only — layout is
  confirmed, not real end-to-end behavior against a real video). Drag-to-trim and zoom
  *were* verified functionally (synthetic `MouseEvent`s dispatched at the real DOM,
  confirmed the underlying data actually changed, not just that it looked right).
- **Not Windows-specific, but still unverified: the XMEML export actually importing
  into real Premiere Pro.** No Premiere Pro install available this session — see the
  "Open in Premiere Pro" decision above. The first version of this (modern FCPXML) was
  confirmed *not* to work by a user; XMEML is the fix, still unconfirmed.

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
- **Secondary HUD-overlay crop compositing** — `render_montage.py` only renders the
  primary/`cover` crop region; rendering the rest of a `croppings` list as `overlay`-
  composited PiP elements (Health/Weapon/Map style) is designed for in the schema but not
  implemented. See "Powder's on-disk data model" above.
- **Per-game crop templates + a `gameId` picker in the UI** — `config/games.json`'s
  `cropTemplate` mechanism only has a `"default"` entry; no UI lets a user pick/set a
  game, so `GAME_ID` is never set and everything uses `"default"`.
- **Manual Editor: no way to add a section from scratch** — only reorder/trim/retime/
  delete/add-effects on the sections the automated `select` stage already produced.
- **Per-clip audio loudness normalization** — Powder computes and applies a per-clip
  `audioGain` at render time (see "Powder's on-disk data model" above /
  [POWDER_ARCHITECTURE.md](POWDER_ARCHITECTURE.md) §6); `edl.py`/`render_montage.py`
  have no equivalent, so clips pulled from louder/quieter parts of a VOD keep their
  original relative levels in the output.
