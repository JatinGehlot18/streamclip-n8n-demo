# streamclip

Local, no-API-cost pipeline: watches a YouTube/Twitch channel, and when a stream ends,
downloads the VOD, finds highlight moments, cuts a highlight reel + vertical Shorts,
writes a title/description with a local LLM, and pings Discord for manual review.

n8n is the orchestrator. It runs **natively** (not Docker) so its Execute Command nodes
can call ffmpeg/yt-dlp/Ollama directly on your Mac with GPU acceleration.

## Architecture

```
Stream Watcher (n8n, cron every 5 min)
  -> check_youtube_live.py / check_twitch_live.py   (detect stream just ended)
  -> Process Highlight (n8n sub-workflow)
       -> yt-dlp                     download VOD
       -> transcribe.py              faster-whisper, local
       -> score_highlights.py        audio energy + OCR kill-feed scoring
       -> select_and_write_copy.py   local Ollama ranks segments, writes title/description
       -> render_clips.py            ffmpeg cuts highlight reel + shorts + thumbnail
       -> notify_discord.py          Discord webhook, thumbnail attached
```

All processing is local. The only network calls out are: YouTube Data API / Twitch Helix
(free, just to check live status — no cost), your local Ollama server, and your Discord
webhook.

## 1. Install dependencies

```bash
brew install ffmpeg yt-dlp tesseract ollama node
```

```bash
cd /Users/jatin/Documents/codes/streamclip
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

```bash
npm install -g n8n
```

Pull a local model for Ollama (this downloads several GB — run when you're ready):

```bash
brew services start ollama
ollama pull llama3.1:8b
```

## 2. Configure

```bash
cd /Users/jatin/Documents/codes/streamclip
cp .env.example .env
```

Fill in `.env`:
- `YOUTUBE_API_KEY` / `YOUTUBE_CHANNEL_ID` — free key from [Google Cloud Console](https://console.cloud.google.com/apis/credentials), enable "YouTube Data API v3". Channel ID is on the channel's "About" page.
- `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` — register a free app at [dev.twitch.tv/console/apps](https://dev.twitch.tv/console/apps). `TWITCH_BROADCASTER_ID` is the numeric user ID (look it up with a tool like streamweasels' user-id lookup, or via the Helix `users` endpoint).
- `DISCORD_WEBHOOK_URL` — in your Discord server: Server Settings > Integrations > Webhooks > New Webhook > Copy URL.
- `OLLAMA_MODEL` — defaults to `llama3.1:8b`. Use a smaller model (e.g. `llama3.2:3b`) if generation is too slow on your hardware.

## 3. Start n8n

```bash
n8n start
```

Open http://localhost:5678, create your owner account (local only, stays on your machine).

## 4. Import the workflows

In the n8n UI: **Workflows > Import from File**, import both:
- `n8n/workflows/process-highlight.json`
- `n8n/workflows/stream-watcher.json`

Then, one manual reconnect step (n8n assigns a new internal workflow ID on import, so the
link between workflows can't be baked into the JSON ahead of time):

1. Open **Stream Watcher**.
2. Open the **Process Highlight (YouTube)** node → in the workflow picker, re-select
   "Process Highlight" from the list.
3. Do the same for the **Process Highlight (Twitch)** node.
4. Save, then **Activate** the Stream Watcher workflow (toggle top-right).

## 5. Tuning highlight detection

`config/games.json` has a `default` OCR region (`[x, y, w, h]` as fractions of the frame,
default is the top-right quadrant where most FPS kill-feeds live — Valorant, CS2, Apex)
and a generic keyword list (`ACE`, `MULTIKILL`, `VICTORY`, etc). This is a heuristic, not
a trained model — for a specific game, tighten the region to where that game actually
draws its kill-feed/victory banner, and add its exact on-screen wording.

Audio-vs-OCR weighting and window sizes are env vars in `.env` (see the commented-out
block at the bottom of `.env.example`) if you want to tune without editing code.

## Folder layout

```
data/
  raw/{video_id}.mp4              downloaded VOD (kept — delete manually if disk fills up)
  output/{video_id}/
    transcript.json
    candidates.json
    selection.json
    highlight.mp4                 the finished highlight reel
    thumbnail.jpg
    shorts/short_00.mp4, ...
    metadata.json                 title, description, output paths
  state.json                      tracks live/offline state per platform, avoids reprocessing
```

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
