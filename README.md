# streamclip

Local, no-API-cost pipeline: watches a YouTube/Twitch channel, and when a stream ends,
downloads the VOD, finds highlight moments, cuts a highlight reel + vertical Shorts,
writes a title/description with a local LLM, and pings Discord for manual review.

This README covers the CLI + n8n path below. There's also a self-installing Windows
desktop app in [`desktop-app/`](desktop-app/) with no manual setup required — see
[CLAUDE.md](CLAUDE.md) for its architecture, decisions, and current status.

n8n is the orchestrator. It runs **natively** (not Docker) so its Execute Command nodes
can call ffmpeg/yt-dlp/Ollama directly on the host with GPU acceleration.

**Portable by design:** the committed workflow JSON has no machine-specific paths baked
in — every Execute Command node references `{{$env.STREAMCLIP_DIR}}` and
`{{$env.STREAMCLIP_PYTHON}}`, which `start-n8n.sh` (macOS/Linux) or `start-n8n.bat`
(Windows) set automatically by locating themselves. That means `git clone` /
`git pull` + running the start script for your OS is enough — no path editing, on
either machine.

## Architecture

```
Stream Watcher (n8n, cron every 5 min)
  -> check_youtube_live.py / check_twitch_live.py   (detect stream just ended)
  -> Process Highlight (n8n sub-workflow)
       -> yt-dlp                     download VOD
       -> transcribe.py              faster-whisper, local
       -> score_highlights.py        audio energy + OCR kill-feed scoring
       -> select_and_write_copy.py   local Ollama ranks segments, writes title/description
       -> render_montage.py          ffmpeg cuts highlight reel + shorts + thumbnail
       -> notify_discord.py          Discord webhook, thumbnail attached
```

All processing is local. The only network calls out are: YouTube Data API / Twitch Helix
(free, just to check live status — no cost), your local Ollama server, and your Discord
webhook.

## 1. Install dependencies

Every machine running this repo needs its own venv and its own n8n install — those
aren't portable across OSes, only the workflow JSON and scripts are.

**macOS:**
```bash
brew install ffmpeg yt-dlp tesseract ollama node
```
```bash
cd streamclip
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
npm install -g n8n
```
```bash
brew services start ollama
ollama pull llama3.1:8b   # several GB — run when you're ready
```

**Windows** (Command Prompt — not PowerShell, to avoid execution-policy friction with npm):
```cmd
winget install Gyan.FFmpeg
winget install yt-dlp.yt-dlp
winget install UB-Mannheim.TesseractOCR
winget install Ollama.Ollama
winget install Python.Python.3.12
```
Close and reopen the terminal after this (PATH updates need a fresh session), then:
```cmd
cd streamclip
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
npm install -g n8n
```
```cmd
ollama pull llama3.1:8b
```
With an RTX 5070 Ti, faster-whisper and Ollama will both use CUDA automatically — see
the GPU note in `.env.example` for bumping the Whisper model size/precision.

## 2. Configure

macOS/Linux: `cp .env.example .env` — Windows (cmd): `copy .env.example .env`

Fill in `.env`:
- `YOUTUBE_API_KEY` / `YOUTUBE_CHANNEL_ID` — free key from [Google Cloud Console](https://console.cloud.google.com/apis/credentials), enable "YouTube Data API v3". Channel ID is on the channel's "About" page.
- `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` — register a free app at [dev.twitch.tv/console/apps](https://dev.twitch.tv/console/apps). `TWITCH_BROADCASTER_ID` is the numeric user ID (look it up with a tool like streamweasels' user-id lookup, or via the Helix `users` endpoint).
- `DISCORD_WEBHOOK_URL` — in your Discord server: Server Settings > Integrations > Webhooks > New Webhook > Copy URL.
- `OLLAMA_MODEL` — defaults to `llama3.1:8b`. Use a smaller model (e.g. `llama3.2:3b`) if generation is too slow on your hardware.

## 3. Start n8n

Always use the start script for your OS — it sets `STREAMCLIP_DIR`/`STREAMCLIP_PYTHON`
automatically so the workflow JSON can find your scripts and venv. Running `n8n start`
directly will leave those unset and every Execute Command node will fail.

macOS/Linux:
```bash
./start-n8n.sh
```
Windows (double-click, or from cmd):
```cmd
start-n8n.bat
```

Open http://localhost:5678, create your owner account (local only, stays on this machine).

## 4. Import the workflows

In the n8n UI: **Workflows > Import from File**, import both:
- `n8n/workflows/process-highlight.json`
- `n8n/workflows/stream-watcher.json`

If nodes come in disconnected, drag the `.json` file straight from your file manager onto
the empty canvas instead of using the menu importer — that path preserves connections
more reliably. Worst case, wire them by hand; both workflows are a straight chain (see
the node list below), except the two IF nodes in Stream Watcher, where only the **true**
output (top dot) should connect onward.

Then, one manual reconnect step every time you import fresh (n8n assigns a new internal
workflow ID on import, so the link between workflows can't be baked into the JSON ahead
of time):

1. Open **Stream Watcher**.
2. Open the **Process Highlight (YouTube)** node → in the workflow picker, re-select
   "Process Highlight" from the list.
3. Do the same for the **Process Highlight (Twitch)** node.
4. Save, then **Activate** the Stream Watcher workflow (toggle top-right).

If an Execute Command node errors with something like "environment variable access is
disabled," your n8n instance restricts `$env` in expressions — restart it with
`N8N_BLOCK_ENV_ACCESS_IN_NODE=false` set before calling `n8n start` (already the
default on self-hosted community edition in most versions, but worth knowing if you hit it).

## 5. Test-run against an already-ended stream

You don't need to wait for Stream Watcher's polling to try the pipeline — two options,
both bypass live-detection entirely and just need a VOD URL:

**A. Pure command line (no n8n, easiest for debugging one stage at a time):**
```bash
.venv/bin/python scripts/run_pipeline.py "https://www.youtube.com/watch?v=XXXXXXXXXXX"
```
```cmd
.venv\Scripts\python.exe scripts\run_pipeline.py "https://www.youtube.com/watch?v=XXXXXXXXXXX"
```
Flags: `--skip-download` (reuse a file already in `data/raw/`), `--skip-notify` (skip the
Discord post), `--only transcribe|score|select|render|notify` (rerun just one stage after
fixing something — e.g. `--only render` after hand-editing a Video editor project JSON
under `data/Feature Storage/Video editor projects/` and rebuilding its Automontage
Config with `scripts/build_automontage_config.py`).

**B. Inside n8n (exercises the actual workflow you'll run in production):**
The **Process Highlight** workflow has a second entry point, **Manual Test Trigger →
Parse Test URL**, alongside the normal one from Stream Watcher. Open the **Parse Test
URL** node, edit the `TEST_URL` constant at the top to the VOD you want to test, save,
then click **Test workflow**. It runs through the exact same nodes — Download VOD →
Transcribe → Score Highlights → Select & Write Copy → Render Montage → Notify Discord —
that Stream Watcher would trigger automatically.

## 6. Tuning highlight detection

`config/games.json` has a `default` OCR region (`[x, y, w, h]` as fractions of the frame,
default is the top-right quadrant where most FPS kill-feeds live — Valorant, CS2, Apex)
and a generic keyword list (`ACE`, `MULTIKILL`, `VICTORY`, etc). This is a heuristic, not
a trained model — for a specific game, tighten the region to where that game actually
draws its kill-feed/victory banner, and add its exact on-screen wording.

Audio-vs-OCR weighting and window sizes are env vars in `.env` (see the commented-out
block at the bottom of `.env.example`) if you want to tune without editing code.

## Folder layout

Mirrors the reference app "Powder"'s on-disk model — see
[CLAUDE.md](CLAUDE.md)'s "Powder's on-disk data model" for the full reasoning. Analysis
output and the render job spec are separate small JSON files; only the render step
touches video:

```
data/
  raw/{video_id}.mp4                        downloaded VOD (kept — delete manually if disk fills up)
  transcripts/{video_id}.json
  thumbnails/{video_id}/moment_00.jpg, ...   per-highlight-moment thumbnails
  Feature Storage/
    Extraction Projects/{video_id}.json      scoring output: rawResult + candidates
    Video editor projects/{video_id}.json    the editable EDL (montageSections)
    Automontage Configs/{export_id}.json     one per render (reel/short/manual export)
  Auto Montages/{export_id}/
    output.mp4                               the finished highlight reel (or a short)
    output_thumbnail.jpg
    output_metadata.json                     title, description, output paths
    shorts/short_00.mp4, ...
  state.json                                 tracks live/offline state per platform, avoids reprocessing
```

`.venv/` and `data/` are gitignored — each machine builds its own venv and accumulates
its own local output, `git pull` never touches either.

## Known limitations (read before relying on this)

- **YouTube has no "stream ended" webhook** for regular channels — detection is 5-minute
  polling, so there's up to a 5-minute delay before processing starts.
- **OCR kill-feed detection is a heuristic**, not a trained model. It'll miss moments and
  occasionally score irrelevant frames. Audio energy is the more reliable of the two
  signals and is weighted higher by default.
- **No visual/vision-model scoring yet** (e.g. a local vision-language model watching
  frames) — this was intentionally left out of v1 to keep the pipeline fast and simple.
  Can be added later as a fallback scorer for games without a clean kill-feed.
- **Manual review only** — Discord gets a notification + thumbnail + local file paths.
  Nothing is uploaded automatically; you decide when/what to publish.
