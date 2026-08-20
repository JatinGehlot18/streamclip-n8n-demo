const { app } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const { paths: resourcePaths, tesseractInstallDir } = require('./resourcePaths');
const { checkResourcesReady, updateYtDlp, syncScriptsPath } = require('./setup');

const STAGES = ['download', 'transcribe', 'score', 'select', 'render', 'notify'];

// Matches the "=== <label> ===" lines printed by run_pipeline.py's run() helper.
const STAGE_LABELS = {
  'Download VOD': 'download',
  Transcribe: 'transcribe',
  'Score Highlights': 'score',
  'Select & Write Copy': 'select',
  'Render Clips': 'render',
  'Notify Discord': 'notify',
};

function extractVideoId(url) {
  let m = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/live\/)([A-Za-z0-9_-]{11})/);
  if (m) return { videoId: m[1], platform: 'youtube' };
  m = url.match(/twitch\.tv\/videos\/(\d+)/);
  if (m) return { videoId: m[1], platform: 'twitch' };
  return null;
}

function createJob(url) {
  const parsed = extractVideoId(url);
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    url,
    videoId: parsed ? parsed.videoId : null,
    platform: parsed ? parsed.platform : null,
    status: 'queued',
    currentStage: null,
    stages: Object.fromEntries(STAGES.map((s) => [s, { status: 'pending' }])),
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    error: null,
    outputDir: null,
  };
}

function markStageDone(job, status) {
  if (job.currentStage && job.stages[job.currentStage].status === 'running') {
    job.stages[job.currentStage].status = status;
    job.stages[job.currentStage].endedAt = new Date().toISOString();
    if (status === 'done') job.stages[job.currentStage].pct = 100;
  }
}

// Dedup on the rounded integer so a stream of near-identical percentages (this fires per
// yt-dlp update or per transcribed segment) doesn't trigger an IPC send + disk write on
// every single one.
function updateStagePct(job, stageKey, rawPct, onUpdate) {
  const stage = job.stages[stageKey];
  if (!stage) return;
  const pct = Math.max(0, Math.min(100, Math.round(rawPct)));
  if (stage.pct === pct) return;
  stage.pct = pct;
  onUpdate(job);
}

// The first stage that isn't 'done' is where a failed (or interrupted) run stopped
// making progress — resuming from there (via run_pipeline.py's --from) skips redoing
// already-finished stages, which matters most for the slow ones (transcribe).
function firstIncompleteStage(job) {
  return STAGES.find((s) => job.stages[s].status !== 'done') || STAGES[0];
}

// Mutates `job` in place for a retry: stages before `fromStage` are left as they were
// (already 'done'), `fromStage` onward are reset to 'pending' so the UI doesn't keep
// showing the previous attempt's error/running state on a stage about to re-run.
function prepareRetry(job, fromStage) {
  const idx = STAGES.indexOf(fromStage);
  STAGES.forEach((stage, i) => {
    if (i >= idx) job.stages[stage] = { status: 'pending' };
  });
  job.currentStage = null;
  job.status = 'queued';
  job.error = null;
  job.finishedAt = null;
  return job;
}

async function runJob(job, settings, onUpdate, options = {}) {
  const pipelineDir = settings.pipelineDir;
  const scriptPath = path.join(pipelineDir, 'scripts', 'run_pipeline.py');
  const resources = resourcePaths();

  const resourceStatus = checkResourcesReady();
  if (!resourceStatus.allReady) {
    job.status = 'error';
    job.error = 'Bundled Python/ffmpeg/yt-dlp/Tesseract aren\'t installed yet — finish Setup first.';
    onUpdate(job);
    return job;
  }
  if (!fs.existsSync(scriptPath)) {
    job.status = 'error';
    job.error = `scripts/run_pipeline.py not found under ${pipelineDir} — check "Pipeline directory" in Settings.`;
    onUpdate(job);
    return job;
  }

  // Keep the bundled interpreter's sys.path pointed at this pipelineDir's scripts/ folder
  // (see syncScriptsPath's own comment) — cheap and idempotent, so it self-heals even for
  // an install that already finished Setup before this existed, and stays correct if
  // pipelineDir is ever changed in Settings.
  syncScriptsPath(path.join(pipelineDir, 'scripts'));

  // Keep yt-dlp current before every run — this is the actual fix for YouTube's
  // bot-detection 403s, which drift back as YouTube changes its checks. Best-effort:
  // ignore failures (offline, rate-limited, etc.) and proceed with whatever's bundled.
  await updateYtDlp();

  return new Promise((resolve) => {
    const dataDir = path.join(app.getPath('userData'), 'data');
    const tesseractDir = tesseractInstallDir();

    const resourceBinDirs = [
      resources.binDir,
      resources.ytDlpDir,
      tesseractDir,
      resources.nvidiaCublasBin,
      resources.nvidiaCudnnBin,
    ];

    const env = {
      ...process.env,
      PATH: [...resourceBinDirs, process.env.PATH].join(path.delimiter),
      // Python fully block-buffers stdout when it isn't attached to a real terminal
      // (exactly the case here, piped from Electron) — without this, the "=== Stage ==="
      // markers we depend on for live progress can sit in Python's internal buffer and
      // only surface all at once when it flushes, instead of as each stage starts.
      PYTHONUNBUFFERED: '1',
      TESSDATA_PREFIX: path.join(tesseractDir, 'tessdata'),
      DATA_DIR: dataDir,
      DISCORD_WEBHOOK_URL: settings.discordWebhookUrl || '',
      OLLAMA_HOST: settings.ollamaHost,
      OLLAMA_MODEL: settings.ollamaModel,
      WHISPER_MODEL: settings.whisperModel,
      WHISPER_DEVICE: settings.whisperDevice,
      SCORE_WINDOW_SEC: String(settings.scoreWindowSec),
      OCR_INTERVAL_SEC: String(settings.ocrIntervalSec),
      HIGHLIGHT_COUNT: String(settings.highlightCount),
      HIGHLIGHT_PAD_SEC: String(settings.highlightPadSec),
      AUDIO_WEIGHT: String(settings.audioWeight),
      OCR_WEIGHT: String(settings.ocrWeight),
    };

    const args = [scriptPath, job.url];
    if (options.fromStage) args.push('--from', options.fromStage);
    if (!settings.discordWebhookUrl) args.push('--skip-notify');

    job.status = 'running';
    job.startedAt = new Date().toISOString();
    onUpdate(job);

    const child = spawn(resources.pythonExe, args, { cwd: pipelineDir, env });

    let stdoutBuf = '';
    let stderrTail = '';

    function handleLine(line) {
      const videoMatch = line.match(/^video_id=(\S+) platform=(\S+) media_path=(.+)$/);
      if (videoMatch) {
        [, job.videoId, job.platform] = videoMatch;
        job.outputDir = path.join(dataDir, 'output', job.videoId);
        onUpdate(job);
        return;
      }

      const stageMatch = line.match(/^=== (.+) ===$/);
      if (stageMatch) {
        const stageKey = STAGE_LABELS[stageMatch[1]];
        if (stageKey) {
          markStageDone(job, 'done');
          job.currentStage = stageKey;
          job.stages[stageKey].status = 'running';
          job.stages[stageKey].startedAt = new Date().toISOString();
          job.stages[stageKey].pct = 0;
          onUpdate(job);
        }
        return;
      }

      // yt-dlp's own "[download]  NN.N% of ..." progress (requires --newline, set in
      // run_pipeline.py, so these arrive as real lines instead of \r-overwritten ones).
      if (job.currentStage === 'download') {
        const dlMatch = line.match(/^\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (dlMatch) {
          updateStagePct(job, 'download', parseFloat(dlMatch[1]), onUpdate);
          return;
        }
      }

      // Our own scripts' "PROGRESS <pct>" convention (transcribe.py, score_highlights.py,
      // render_clips.py) for stages that have a real, cheap-to-compute progress signal.
      const progressMatch = line.match(/^PROGRESS\s+(\d+(?:\.\d+)?)$/);
      if (progressMatch && job.currentStage) {
        updateStagePct(job, job.currentStage, parseFloat(progressMatch[1]), onUpdate);
      }
    }

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString();
      let idx = stdoutBuf.indexOf('\n');
      while (idx >= 0) {
        const line = stdoutBuf.slice(0, idx).trimEnd();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line) handleLine(line);
        idx = stdoutBuf.indexOf('\n');
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-4000);
    });

    child.on('error', (err) => {
      job.status = 'error';
      job.error = err.message;
      onUpdate(job);
      resolve(job);
    });

    child.on('close', (code) => {
      markStageDone(job, code === 0 ? 'done' : 'error');
      job.finishedAt = new Date().toISOString();
      if (code === 0) {
        job.status = 'done';
      } else {
        job.status = 'error';
        job.error = stderrTail.trim() || `python exited with code ${code}`;
      }
      onUpdate(job);
      resolve(job);
    });
  });
}

module.exports = { STAGES, createJob, runJob, firstIncompleteStage, prepareRetry };
