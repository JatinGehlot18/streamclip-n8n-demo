# Powder — on-disk data model & internal architecture

Analyzed directly from a real Powder Electron `userData` directory
(`Desktop/powder-desktop/`, provided by the user on 2026-08-22 — not part of this repo).
This supersedes/extends the "Powder's on-disk data model" section in [CLAUDE.md](CLAUDE.md),
which was written from memory after an earlier sample was lost. Keep this file as the
durable record; the raw directory may not be available in a future session.

Powder is a Windows Electron app: paste/import a VOD → it auto-detects highlight moments
→ user curates/edits them → exports a rendered montage. Everything below is inferred from
real JSON written by the app during normal use — no source code was available, only its
on-disk state.

## Pipeline overview

```
Import  →  Analyze  →  Curate ("cart")  →  (optional) manual Editor  →  Export/Render
```

Each stage has its own file type under `Feature Storage/`:

```
Feature Storage/
  Extraction Projects/<uuid>.json      one per imported video — analysis output + curated moments
  Video editor projects/<uuid>.json    one per manual-edit session, seeded from an Extraction Project
  Automontage Configs/<name>.json      one per render job (the actual ffmpeg-equivalent spec)
  verticalCrops.json                   global per-game default vertical-crop templates
  lastGameAnalyzed.json                last-picked game, used as a UI default
  onboarding.json                      per-video-id onboarding funnel checklist
  recordings_sections.json             which import source types the user has ever opened
  announcements.json / notifications.json   in-app nudge/toast throttle state (name/lastShownAt/counter)
  updater.json                         last app version that ran (update-prompt logic)
```

No database — same flat-JSON-files approach streamclip already uses.

---

## 1. Import

`recordings_sections.json` is a flat set of booleans for source types the user has opened:
`TWITCH` / `YOUTUBE` / `IMPORTED` / `POWDER` (the last presumably being Powder's own
cloud-recorded VODs). Every project sampled here used local file import:

```json
{ "source": "local-file-import", "videoPath": "C:\\Users\\Owner\\Videos\\2026-07-06 11-01-43.mp4" }
```

`onboarding.json` is keyed by user id, then tracks per-video-id booleans
(`clipBookmarked`, `videoAnalyzerStarted`, `clipVerticalizedSaved`,
`videoEditorProjectCreated`, `videoEditorProjectExported`) — drives onboarding tooltips,
not pipeline data.

---

## 2. Analyze — `Extraction Projects/<uuid>.json`

One file per imported video. Top-level shape (real keys observed):

```
id, userId, videoPath, source, status, unwatched, recordingSessionId,
createdAt, updatedAt, startSec, endSec, durationAtCreation,
powderGameId, analyzedLanguage, audioModelsEnabled, twitchEventsEnabled,
keywordsAndFilter: { events: [{ id, checked }] },
rawResult: { audioEvents, videoEvents, loudnessData, transcript },
cartMomentsById: { <hash>: {...} },
verticalTemplate: [{...}],
autoMontageDescriptionRecord: { TWITTER: [...], YOUTUBE: [...], YOUTUBE_SHORTS: [...] },
lastBookmarkAt
```

### Lifecycle
`status` transitions `"ANALYZING"` → `"ANALYZED"`. Caught one project mid-analysis:
`rawResult` is simply absent/empty while `"ANALYZING"`, confirming it's written once, at
completion — no partial/incremental writes.

### Game detection gates OCR
`powderGameId` is either a real game code (`CODMW3`, `LDNRG`, `HLDV2` seen in samples) or
the literal sentinel string `"<< no game >>"`. This isn't cosmetic — it gates behavior:
every project with a real game id has non-empty `rawResult.videoEvents`; every
`"<< no game >>"` project has `videoEvents: []` but still has non-empty `audioEvents`
(audio analysis is game-agnostic, OCR-based video analysis is not).

### Event vocabulary (real values observed)
Every event (audio or video) has the same shape:
```json
{
  "eventName": "kill",
  "score": 10,
  "startTimeMs": 1351000,
  "suggestedStartContextMs": 1346000,
  "suggestedEndContextMs": 1354000
}
```
`suggestedStart/EndContextMs` is a precomputed padding window around the raw timestamp —
distinct from the event's own instant — presumably what seeds a candidate moment's
initial trim before the user (or an LLM, in streamclip's case) adjusts it.

- **Audio, game-agnostic:** `loudness-peak` (peak-picking, same idea as streamclip's
  RMS approach) **and `screaming`** — a real audio-emotion classifier output, seen firing
  dozens of times across a single 3-hour VOD with `score: 10`. This is a genuine detection
  capability, not a placeholder — see "vs streamclip" below.
- **Video/OCR, per game:**
  - `CODMW3` → `kill`, `defeat`
  - `LDNRG` → `bossKill`, `death`, `deathByBoss`
- **Twitch-only** (present in `keywordsAndFilter.events` as togglable filter options, but
  empty in every sampled local-file-import project): `chat-event`, `community-clip`,
  `bookmark`, `keyword`, `recap`, `areaSecured`, `killStreak`, `missionComplete`,
  `objectiveComplete`, `laughing`.

`rawResult.loudnessData` is `{ loudness: [...], loudnessMax: [...], timestampsInSeconds: [...] }`
— parallel arrays, one point roughly every ~50ms (284,501 points for an ~3.9-hour video) —
the source for a waveform-style UI, same purpose as streamclip's Editor waveform.
`rawResult.transcript` is a flat list of `{ offsets: { from, to }, text }` in milliseconds.

### `autoMontageDescriptionRecord`
Keyed by platform (`TWITTER`, `YOUTUBE`, `YOUTUBE_SHORTS`), each an array (empty in
samples) — implies past-export records are kept per platform, presumably for
auto-generated title/description/caption text tailored per platform on export.

---

## 3. Curate — the "cart" (`cartMomentsById`)

Not previously documented anywhere. Keyed by an opaque hash id, each entry:

```json
{
  "id": "2f83f0a83e4d48bcac20362664fb023c",
  "startTimeMs": 3143440,
  "endTimeMs": 3173440,
  "customStartTimeMs": 3143440,
  "customEndTimeMs": 3178310.9375,
  "hypeScore": 56.00000083446503,
  "events": [ { "eventName": "loudness-peak", "score": 10, ... } ],
  "transcript": [ { "offsets": {...}, "text": " (upbeat music)" } ]
}
```

This is the backing store for whatever "review your highlights" UI Powder has —
directly analogous to streamclip's `candidates` list in `score_highlights.py`'s output,
but with real, user-facing extras:
- `startTimeMs`/`endTimeMs` (auto-detected) are kept **separate** from
  `customStartTimeMs`/`customEndTimeMs` (user-dragged trim) — same "preserve the
  original, edit a copy" pattern seen again in the Editor's captions (below).
- `hypeScore` — a single computed ranking number per moment (not just the raw event
  `score`), presumably what sorts/filters the review UI.
- The moment's transcript snippet is denormalized directly onto it, so the review UI
  doesn't need to re-slice the full video transcript.

---

## 4. Vertical reframe — two-tier template system

Confirms the fractional in/out-box convention streamclip already mirrors
(`config/games.json`'s `cropTemplate`), and shows it is **two-tier**, not one:

1. **Global per-game defaults** — `verticalCrops.json`:
   ```json
   { "default": { "id": "default", "name": "default",
       "crops": [ { "in": [0.342, 0, 0.316, 1], "out": [0,0,1,1], "cover": true } ] } }
   ```
2. **Per-project override** — Extraction Project's own top-level `verticalTemplate`
   array, same `in`/`out`/`cover` shape plus UI-only fields: `name` (user-editable
   label, e.g. `"Untitled"`), `locked` (bool), `color` (e.g. `"red"` — for a
   draggable-crop-box editor where each region gets a distinct color).
3. **Per-clip override** — each `montageSections[]` entry in a Video editor project
   carries its *own* `verticalTemplate`, so crop framing can vary clip-by-clip within
   one montage, not just once per source video.

`cover: true` marks the primary/full-frame crop region; additional entries (not present
in these samples, but implied by the schema and by the Automontage Config's `croppings`
field seen in earlier analysis) would be secondary HUD-overlay regions (health/weapon/map
style PiP elements).

---

## 5. Manual Editor — `Video editor projects/<uuid>.json`

```
{ projectId, name, createdAt,
  state: {
    montageSections: [...],
    videoAssetsById: { <shortId>: { path, durationSec, width, height, events: [...] } },
    effects: [ [...], [...] ],           // parallel array-of-arrays, one per section
    creationSource,                       // e.g. "auto-montage-edit-button"
    format, currentTab, displayCaptions, captionsGlobalStyle, captionsInit,
    musics, musicAssets, overlays, localOverlayAssets
  }
}
```

`creationSource: "auto-montage-edit-button"` confirms editor projects are typically
seeded by clicking "Edit" on an already-auto-generated montage, not built from an empty
timeline.

### Captions are real, not a placeholder
Each `montageSections[]` entry has:
```json
{
  "videoAsset": "7b673ce1cd69c154895093f9c2f64a6f",
  "assetStartTimeSec": 665.755, "assetEndTimeSec": 695.755,
  "playbackSpeed": 1,
  "verticalTemplate": [...],
  "initialCaptions": [ { "offsets": {"from":665755,"to":683240}, "text": "whoa", "position": null, "scale": 1, "id": "..." } ],
  "captions": [ /* same shape, user-editable copy */ ]
}
```
`initialCaptions` (preserved auto-generated output) vs `captions` (the user-edited
working copy) is the same "keep the original, edit a copy" pattern as
`cartMomentsById`'s custom-vs-auto timestamps. Sample caption text — `"whoa"`,
`"Bro that's crazy"`, `"What the heck?"` — reads like transcribed **mic/reaction audio**,
not in-game dialogue or OCR text, implying a separate commentary-track transcript feeds
auto-captioning. Each caption also carries `position`/`scale`, i.e. captions are
individually drag-positioned and resizable on screen, not just burned in at a fixed
location.

### Fields present in schema but unpopulated in both samples
`format`, `currentTab`, `displayCaptions`, `captionsGlobalStyle`, `captionsInit`,
`musics`, `musicAssets`, `overlays`, `localOverlayAssets`, and both sampled projects'
`effects` arrays were empty — these slots exist in the schema (a music library, overlay/
logo assets, global caption styling, an output-format picker) but weren't exercised in
either captured session. Treat as "not yet used", not "doesn't exist."

---

## 6. Export/Render — `Automontage Configs/<timestamp>.json`

The actual render-job spec, one file per export:

```
{
  format: "horizontal", output_resolution: {width,height}, output_framerate: 60,
  outputPath: "C:\\Users\\Owner\\Videos\\Powder Auto Montages\\...\.mp4",
  musicAttenuation: true,
  clips: [ { path, inputTimeRange:{beginInSec,endInSec}, montageTimeRange:{beginInSec,endInSec},
             playbackSpeed, audioGain, croppings? } ],
  transitions: [ { type, durationInSec } ],   // parallel to clips, one per gap
  visualEffects: [ { beginInSec, durationInSec, effectName } ],
  musics: [...],
  videos: [ { path, gameId, events: { videoEvents, audioEvents, chatEvents, communityClipsEvents, keywordEvents } } ]
}
```

Confirmed from a real 162-clip / 161-transition / 112-effect export:

- **`clips[].path` always points at the original source file** — every clip is an
  in/out pair into the one raw video, matching streamclip's existing design (no
  pre-cut intermediates even at 162 clips).
- **`audioGain` per clip** (e.g. `1.18134343624115`) — not previously documented.
  Confirms Powder does automatic per-clip loudness normalization at render time, which
  `render_montage.py` doesn't currently do.
- **All 11 documented `visualEffects` names actually appear in one real render**:
  `grayscale`, `saturation`, `shake`, `flash`, `bokeh_blur`, `hold_zoom_and_release`,
  `screen_distortion`, `screen_distortion_crop`, `shake_color_distortion`,
  `elastic_zoom`, `lens_distortion` — this is real usage, not a theoretical catalog.
- **Transitions**: `{ "type": "", "durationInSec": 0 }` = a hard cut; a named type like
  `"zoom_blur"` with a nonzero duration is an actual transition. Empty-string type is the
  common case (most clip boundaries in this sample were hard cuts).
- **`videos[].events` re-embeds the full source event lists** (video/audio/chat/
  community-clip/keyword, all denormalized) directly into the export file — same
  self-contained-job-spec pattern seen in the Editor's `videoAssetsById`. A render job
  never needs to re-read the Extraction Project once created.
- `croppings` (per-clip, vertical-format only) was `null` throughout this sample because
  the export was `format: "horizontal"` — consistent with croppings being a
  vertical-reframe-only concern.

---

## 7. Growth/engagement plumbing (not pipeline — app behavior)

- `announcements.json` / `notifications.json` — identical shape,
  `{ stats: { <name>: { name, lastShownAt, counter } } }` — throttle state for in-app
  nudges. Observed names: `engagement-discord`, `incentive-automontage`,
  `store-rating-modal` (announcements); `notifProjectAnalyzed`, `did-export-montage`,
  `notifPowderOnStandby`, `did-create-automontage` (notifications/toasts).
- `updater.json` — `{ "lastRunVersion": "8.0.2" }`, used for "what's new" / update-prompt
  logic.
- `lastGameAnalyzed.json` — `{ powderGameId, date }`, a single global "last game picked"
  convenience default for the next import, independent of any one project's own
  `powderGameId`.

---

## 8. The real Editor UI (confirmed from a screen recording, 2026-08-22)

The on-disk JSON above is inferred structure; a user-provided 35s screen recording
(`Recording 2026-08-21 131806.mp4`, 2560×1392 desktop capture) shows the actual Editor
UI live, confirming/extending several points above with real pixels rather than
inference from JSON alone.

### Chrome
Custom frameless titlebar: `POWDER` logo top-left, Discord + `?` help icons and native
min/max/close top-right. Below that, a header row: back-arrow + **"Video editor"**
title on the left; on the right, in order — a **duplicate-project icon**, **undo** and
**redo** arrows (both present and independently enabled/disabled — see "vs. streamclip"
correction below), a **"Save project as"** button, and the lime-green **"Export"**
button (confirms the lime-green-CTA / dark-chrome decision already documented).

### Left tool rail — 7 tabs, not 4
The rail documented so far as "Clips/Transitions/Effects/Musics" is actually **7 icon
tabs**: `Clips`, `Layout`, `Captions`, `Overlays`, `Transitions`, `Effects`, `Musics`
(top to bottom), with `Settings` pinned at the bottom of the *outer* app sidebar, separate
from this rail. Only `Clips`, `Transitions`, `Effects`, and `Musics` were actually opened
in the recording — `Layout` and `Overlays` are visible as tabs but weren't clicked, so
their panel contents are still unconfirmed.

- **`Clips` tab has two states.** With no timeline section selected, it shows the
  **project's source-video library**: one row per imported file (thumbnail, filename,
  duration, an "Added" pill), each row carrying four count badges — 💀 **59** (kill
  events), a second skull-ish icon **34** (defeat events), an audio-waveform icon **26**
  (audio events: loudness-peak + screaming), and a **flag icon 2** (manual bookmarks —
  not a shopping-cart icon; see correction below). With a timeline section selected, the
  same tab switches to a singular **`Clip`** inspector: just a **Playback speed** slider
  (numeric box showing the current multiplier, e.g. `1`).
- **`Captions` tab**: two sub-tabs, **`Captions`** and **`Design`**, plus a gear/settings
  icon. Only one control is shown until captions exist: a single **"Generate
  captions"** button — captioning is an explicit, opt-in, one-click action per project,
  not always-on. The separate `Design` sub-tab is presumably where
  `captionsGlobalStyle` (found `null` in both sampled JSON projects) gets set.
- **`Transitions` tab**: "Drag and drop a transition on the timeline" plus a named
  library: **Fade in/Fade out, Zoom in out, Pixel, Zoom blur, Saturation Fade** (at
  least these 5 were visible without scrolling — `zoom_blur` matches the transition
  `type` value confirmed earlier in a real Automontage Config).
- **`Effects` tab**: same drag-and-drop pattern, with a **12-item** grid catalog:
  Bokeh blur, Elastic zoom, Flash, **Gaussian blur**, Grayscale, Hold zoom, Lens
  distortion, Saturation, Screen distortion, Screen distortion crop, Shake, Shake color
  distortion. **`Gaussian blur` is new** — it wasn't among the 11 `effectName` values
  seen actually used in the one sampled Automontage Config export, so the UI catalog is
  at least 12 effects even though only 11 were confirmed exercised on disk.
- **`Musics` tab**: "From Library" / "Import" buttons over a real, populated stock-music
  list — cover art, title, artist, duration per track (e.g. *Controwla – Predator* by
  LEXOFLEX, 01:48; *Cyberpunk 2088* by TAZDEV; *Cyberpunk Powerful (loop)* by
  ALEXZAVESA). This is a genuine curated library, not a stub — contrast with
  streamclip's own Musics tab, which is an honest "not supported yet" placeholder.

### Timeline
Three rows, stacked:
1. **A multi-lane effects/events track** (7 stacked lanes in the capture, to avoid
   overlapping blocks) — each block is a small pill with an icon + truncated name
   (`hold ...`, `g...` for grayscale, etc.), positioned and sized by `beginInSec`/
   `durationInSec`, matching `visualEffects[]`. Very short blocks render with no visible
   label (e.g. `flash`, `shake`, too narrow for text). At least one lane's blocks
   instead render as a plain text label (**`Kill`**) with no icon — this reads as a
   distinct **raw-event reference lane** underneath the effect lanes, separate from the
   effects themselves.
2. **A single continuous filmstrip** — real per-frame thumbnails sampled from the
   source, densely packed edge-to-edge (not one thumbnail per section). Overlaid
   directly on the filmstrip: lime-green **event badges** (a skull/alien-face glyph
   marking a kill/detected-event instant) and **dark circular divider thumbnails** at
   clip boundaries, each with a small icon — the transition preview between two
   sections, rendered as a small round frame rather than a straight cut line. The
   currently-selected section is outlined with a thick lime-green rounded rectangle
   spanning however many thumbnail frames that section covers.
3. **A lime-green scroll/zoom bar** beneath the filmstrip, spanning a fraction of the
   full width — the horizontal-zoom/pan control for the timeline.

Toolbar above the timeline: three icons only — **select/pointer**, **scissors (split)**,
**trash (delete)**. A minimal cut/trim/delete toolset, no other timeline tools visible.

### Corrections / additions to earlier sections
- **Undo/redo exists in Powder's real editor.** [CLAUDE.md](CLAUDE.md)'s "no undo/redo"
  line describes streamclip's *own* Editor limitation, not Powder's — worth being
  precise about this distinction, since it reads ambiguously out of context. Powder's
  header has working undo/redo arrows (redo was greyed out/disabled at the point
  captured, undo was enabled — ordinary history-stack behavior).
- **The "cart" is not a literal UI cart icon.** `cartMomentsById`'s per-video badge in
  the UI is a **flag/bookmark** icon with a count, not a shopping-cart glyph — "cart" is
  purely an internal/JSON-level name for the moment-curation list, not a literal
  metaphor carried into the UI.
- **Effects catalog is at least 12 named effects in the UI**, not 11 — add `Gaussian
  blur` to the list recorded in §6/§4 above.

## vs. streamclip — what this confirms or changes

- **Architecture match, confirmed again**: analysis never touches ffmpeg for cutting;
  actual rendering happens exactly once, at explicit export time, driven by one
  interval-based job description. Same as streamclip's `score_highlights.py` /
  Automontage wizard split.
- **`screaming` is a real detector in Powder.** streamclip's CLAUDE.md documents a
  deliberate choice not to fake laughter/screaming detection since it has no trained
  audio-emotion classifier. This data confirms that's a genuine capability gap versus
  Powder, not a guess — and validates streamclip's honesty-over-faking stance as the
  right call rather than overcaution.
- **Per-clip `audioGain` loudness normalization** is real in Powder's render pipeline and
  not yet present in `render_montage.py` — candidate for the roadmap if audio consistency
  across clips becomes a complaint.
- **The "cart" curation model (`cartMomentsById`, `hypeScore`, custom-vs-auto timestamps)**
  is richer than streamclip's current `candidates` list — worth borrowing the
  preserve-original/edit-a-copy pattern and a single ranking score if the Highlights view
  grows more editing affordances.
- **Two-tier crop templates (global default + per-project + per-clip override)** matches
  the direction `config/games.json`'s `cropTemplate` mechanism is already headed, just
  confirms the per-clip granularity is worth eventually supporting (currently
  streamclip only has one crop per game, applied uniformly).
- **Captions are driven by a separate commentary/mic transcript**, not the game-audio
  transcript — relevant if streamclip ever adds auto-captioning, since it implies two
  distinct transcript sources are needed (reaction audio vs. game audio) rather than one.

## Caveats

All of this is inferred from on-disk JSON state of one real (but limited) Powder
installation — no source code, no UI observed directly this session. Field names and
literal sentinel values (`"<< no game >>"`) are exact copies from the real files, but
their *purpose* (e.g. what exactly drives `hypeScore`'s computation) is inference from
context, not confirmed logic. The source directory
(`~/Desktop/powder-desktop`) is outside this repo and may not persist to a future
session — this file is the durable record.
