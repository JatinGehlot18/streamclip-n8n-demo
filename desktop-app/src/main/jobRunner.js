const { app } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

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

function pythonExecutable(pipelineDir) {
  return process.platform === 'win32'
    ? path.join(pipelineDir, '.venv', 'Scripts', 'python.exe')
    : path.join(pipelineDir, '.venv', 'bin', 'python');
}

function markStageDone(job, status) {
  if (job.currentStage && job.stages[job.currentStage].status === 'running') {
    job.stages[job.currentStage].status = status;
    job.stages[job.currentStage].endedAt = new Date().toISOString();
  }
}

function runJob(job, settings, onUpdate) {
  return new Promise((resolve) => {
    const pipelineDir = settings.pipelineDir;
    const pythonExe = pythonExecutable(pipelineDir);
    const scriptPath = path.join(pipelineDir, 'scripts', 'run_pipeline.py');

    if (!fs.existsSync(pythonExe)) {
      job.status = 'error';
      job.error = `Python not found at ${pythonExe} — check "Pipeline directory" in Settings (expects a .venv there, per the README setup).`;
      onUpdate(job);
      resolve(job);
      return;
    }
    if (!fs.existsSync(scriptPath)) {
      job.status = 'error';
      job.error = `scripts/run_pipeline.py not found under ${pipelineDir} — check "Pipeline directory" in Settings.`;
      onUpdate(job);
      resolve(job);
      return;
    }

    const dataDir = path.join(app.getPath('userData'), 'data');
    const env = {
      ...process.env,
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
    if (!settings.discordWebhookUrl) args.push('--skip-notify');

    job.status = 'running';
    job.startedAt = new Date().toISOString();
    onUpdate(job);

    const child = spawn(pythonExe, args, { cwd: pipelineDir, env });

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
          onUpdate(job);
        }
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

module.exports = { STAGES, createJob, runJob };
