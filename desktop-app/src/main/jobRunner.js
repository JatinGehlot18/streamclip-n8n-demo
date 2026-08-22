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
  'Render Montage': 'render',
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
    mediaPath: null,
  };
}

// Finalizes any stage still 'running' — used both when a new sequential stage starts
// (only one can legitimately be running at that point) and when the whole process exits
// (a safety net in case a concurrent stage's own completion signal never arrived).
function finalizeAnyRunningStages(job, status) {
  STAGES.forEach((key) => {
    if (job.stages[key].status === 'running') {
      job.stages[key].status = status;
      job.stages[key].endedAt = new Date().toISOString();
      if (status === 'done') job.stages[key].pct = 100;
    }
  });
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

// Shared by runJob (the full pipeline) and runMontageExport (the manual Editor's ad-hoc
// export, which spawns scripts/build_automontage_config.py + render_montage.py directly
// instead of going through run_pipeline.py's stage machine) — both need the same bundled
// resource paths and settings-derived env vars.
function buildPipelineEnv(settings) {
  const resources = resourcePaths();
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
    RENDER_ENCODER: settings.renderEncoder || 'auto',
  };

  return { env, resources, dataDir };
}

async function runJob(job, settings, onUpdate, options = {}) {
  const pipelineDir = settings.pipelineDir;
  const scriptPath = path.join(pipelineDir, 'scripts', 'run_pipeline.py');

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
    const { env: baseEnv, resources, dataDir } = buildPipelineEnv(settings);
    const env = {
      ...baseEnv,
      ...(options.wizard && options.wizard.maxMontageSec ? { MAX_MONTAGE_SEC: String(options.wizard.maxMontageSec) } : {}),
      ...(options.wizard && options.wizard.clipOrdering ? { CLIP_ORDERING: options.wizard.clipOrdering } : {}),
      ...(options.wizard && options.wizard.orientation ? { RENDER_ORIENTATION: options.wizard.orientation } : {}),
    };

    const args = [scriptPath, job.url];
    if (options.onlyStage) args.push('--only', options.onlyStage);
    if (options.fromStage) args.push('--from', options.fromStage);
    if (options.throughStage) args.push('--through', options.throughStage);
    const wantsNotify = options.wizard ? options.wizard.notify : true;
    if (!settings.discordWebhookUrl || !wantsNotify) args.push('--skip-notify');

    job.status = 'running';
    job.startedAt = new Date().toISOString();
    onUpdate(job);

    const child = spawn(resources.pythonExe, args, { cwd: pipelineDir, env });

    let stdoutBuf = '';
    let stderrTail = '';

    // transcribe/score run concurrently (see run_pipeline.py's run_parallel) and forward
    // their output prefixed with "[transcribe] "/"[score] " so it can never be confused
    // with an unprefixed sequential-stage line even though the two processes' output
    // interleaves unpredictably.
    const TAG_LINE_RE = /^\[(transcribe|score)\]\s?(.*)$/;

    function handleTaggedLine(stageKey, rest) {
      const doneMatch = rest.match(/^__STAGE_DONE__\s+(-?\d+)$/);
      if (doneMatch) {
        const code = parseInt(doneMatch[1], 10);
        const stage = job.stages[stageKey];
        stage.status = code === 0 ? 'done' : 'error';
        stage.endedAt = new Date().toISOString();
        if (code === 0) stage.pct = 100;
        onUpdate(job);
        return;
      }

      const startMatch = rest.match(/^=== (.+) ===$/);
      if (startMatch) {
        job.currentStage = stageKey;
        job.stages[stageKey].status = 'running';
        job.stages[stageKey].startedAt = new Date().toISOString();
        job.stages[stageKey].pct = 0;
        onUpdate(job);
        return;
      }

      const progressMatch = rest.match(/^PROGRESS\s+(\d+(?:\.\d+)?)$/);
      if (progressMatch) {
        updateStagePct(job, stageKey, parseFloat(progressMatch[1]), onUpdate);
      }
    }

    function handleLine(line) {
      const videoMatch = line.match(/^video_id=(\S+) platform=(\S+) media_path=(.+)$/);
      if (videoMatch) {
        [, job.videoId, job.platform, job.mediaPath] = videoMatch;
        job.outputDir = path.join(dataDir, 'Auto Montages', job.videoId);
        // A local recording (see common.py's resolve_source) never prints a "=== Download
        // VOD ===" marker — there's nothing to download — so the usual stage-transition
        // inference never fires for it. Mark it done explicitly here instead of leaving
        // the pip stuck on 'pending' for a stage that was honestly never needed.
        if (job.platform === 'local' && job.stages.download.status === 'pending') {
          job.stages.download.status = 'done';
          job.stages.download.pct = 100;
          job.stages.download.startedAt = new Date().toISOString();
          job.stages.download.endedAt = new Date().toISOString();
        }
        onUpdate(job);
        return;
      }

      const tagMatch = line.match(TAG_LINE_RE);
      if (tagMatch) {
        handleTaggedLine(tagMatch[1], tagMatch[2]);
        return;
      }

      // Unprefixed lines only ever belong to a sequential stage (download/select/render/
      // notify never overlap with anything), so the old "new stage starting means the
      // previous one just finished" inference still holds here.
      const stageMatch = line.match(/^=== (.+) ===$/);
      if (stageMatch) {
        const stageKey = STAGE_LABELS[stageMatch[1]];
        if (stageKey) {
          finalizeAnyRunningStages(job, 'done');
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

      // Our own scripts' "PROGRESS <pct>" convention (render_montage.py, and any other
      // sequential stage with a real, cheap-to-compute progress signal).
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
      finalizeAnyRunningStages(job, code === 0 ? 'done' : 'error');
      job.finishedAt = new Date().toISOString();
      if (code === 0) {
        // An on-demand single-stage run (e.g. `onlyStage: 'select'` when Open in Editor
        // builds the EDL without rendering) never runs render/notify, so it can't count
        // as 'done' — leave the job as 'analyzed' either way.
        job.status = (options.throughStage === 'score' || options.onlyStage) ? 'analyzed' : 'done';
      } else {
        job.status = 'error';
        job.error = stderrTail.trim() || `python exited with code ${code}`;
      }
      onUpdate(job);
      resolve(job);
    });
  });
}

// Runs a python script to completion and returns its buffered stdout — used for the
// short-lived build_automontage_config.py step, which has no progress to report.
function runPythonBuffered(pythonExe, args, cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonExe, args, { cwd, env });
    let stdout = '';
    let stderrTail = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderrTail.trim() || `python exited with code ${code}`));
    });
  });
}

// Runs render_montage.py and forwards its "PROGRESS N" lines — same convention as the
// full pipeline's stages, just for a single ad-hoc render outside run_pipeline.py.
function runPythonWithProgress(pythonExe, args, cwd, env, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonExe, args, { cwd, env });
    let buf = '';
    let stderrTail = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        const m = line.match(/^PROGRESS\s+(\d+(?:\.\d+)?)$/);
        if (m) onProgress(Math.max(0, Math.min(100, Math.round(parseFloat(m[1])))));
        idx = buf.indexOf('\n');
      }
    });
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderrTail.trim() || `python exited with code ${code}`));
    });
  });
}

function createMontageExport(projectId, videoId, orientation) {
  return {
    id: `${videoId}_${Date.now().toString(36)}`,
    projectId,
    videoId,
    orientation: orientation || 'horizontal',
    status: 'queued',
    pct: 0,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    error: null,
    outputDir: null,
  };
}

// The manual Editor's "Export" action: build_automontage_config.py flattens the
// (possibly hand-edited) Video editor project into a fresh Automontage Config, then
// render_montage.py renders it — two sequential python calls, run directly rather than
// through run_pipeline.py's stage machine, since this is a one-off render outside the
// Import/Analyze/Automontage job flow.
async function runMontageExport(record, settings, onUpdate) {
  const pipelineDir = settings.pipelineDir;
  const { env: baseEnv, resources, dataDir } = buildPipelineEnv(settings);
  const env = { ...baseEnv, RENDER_ORIENTATION: record.orientation };

  syncScriptsPath(path.join(pipelineDir, 'scripts'));

  record.status = 'running';
  record.startedAt = new Date().toISOString();
  onUpdate(record);

  try {
    const buildScript = path.join(pipelineDir, 'scripts', 'build_automontage_config.py');
    const buildOut = await runPythonBuffered(
      resources.pythonExe,
      [buildScript, record.projectId, record.id, '--orientation', record.orientation],
      pipelineDir, env,
    );
    const lastLine = buildOut.trim().split('\n').pop();
    const { config_path: configPath } = JSON.parse(lastLine);

    const renderScript = path.join(pipelineDir, 'scripts', 'render_montage.py');
    await runPythonWithProgress(resources.pythonExe, [renderScript, configPath], pipelineDir, env, (pct) => {
      record.pct = pct;
      onUpdate(record);
    });

    record.status = 'done';
    record.outputDir = path.join(dataDir, 'Auto Montages', record.id);
  } catch (err) {
    record.status = 'error';
    record.error = err.message || String(err);
  }
  record.finishedAt = new Date().toISOString();
  onUpdate(record);
  return record;
}

// One-off python script invocations outside both the pipeline stage machine and the
// montage-export flow — e.g. export_premiere_xml.py, which just reads a Video editor project
// and writes one file, no progress to report.
async function runPythonScript(settings, scriptName, args) {
  const pipelineDir = settings.pipelineDir;
  const { env, resources } = buildPipelineEnv(settings);
  syncScriptsPath(path.join(pipelineDir, 'scripts'));
  const scriptPath = path.join(pipelineDir, 'scripts', scriptName);
  const stdout = await runPythonBuffered(resources.pythonExe, [scriptPath, ...args], pipelineDir, env);
  const lastLine = stdout.trim().split('\n').pop();
  return JSON.parse(lastLine);
}

module.exports = {
  STAGES, createJob, runJob, firstIncompleteStage, prepareRetry,
  createMontageExport, runMontageExport, runPythonScript,
};
