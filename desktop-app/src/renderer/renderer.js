const STAGES = [
  { key: 'download', label: 'Download' },
  { key: 'transcribe', label: 'Transcribe' },
  { key: 'score', label: 'Score' },
  { key: 'select', label: 'Select' },
  { key: 'render', label: 'Render' },
  { key: 'notify', label: 'Notify' },
];

const SETTINGS_FIELDS = [
  'pipelineDir', 'discordWebhookUrl', 'ollamaHost', 'ollamaModel',
  'whisperModel', 'whisperDevice', 'scoreWindowSec', 'ocrIntervalSec',
  'highlightCount', 'highlightPadSec', 'audioWeight', 'ocrWeight',
];

// `key` matches checkResourcesReady()'s field names; `progressKey` matches the
// `component` string setup.js sends over setup:progress — they differ for yt-dlp.
const SETUP_COMPONENTS = [
  { key: 'python', progressKey: 'python', label: 'Python + packages' },
  { key: 'ffmpeg', progressKey: 'ffmpeg', label: 'ffmpeg' },
  { key: 'ytDlp', progressKey: 'yt-dlp', label: 'yt-dlp' },
  { key: 'tesseract', progressKey: 'tesseract', label: 'Tesseract (OCR)' },
];

let jobs = [];
let setupStatus = { python: false, ffmpeg: false, ytDlp: false, tesseract: false, allReady: false };

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  Object.entries(attrs).forEach(([key, value]) => {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  });
  (Array.isArray(children) ? children : [children]).forEach((child) => {
    if (child == null) return;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  });
  return node;
}

function stagePipClass(stage) {
  const status = stage && stage.status;
  return `pip ${status === 'done' || status === 'running' || status === 'error' ? status : 'pending'}`;
}

// Current stage's own pct, when the pipeline reports one (download %, transcribe %, score
// %, render %) — null for stages with no granular signal (select/notify, single network
// calls with nothing meaningful to report mid-flight).
function runningStagePct(job) {
  if (job.status !== 'running' || !job.currentStage) return null;
  const stage = job.stages[job.currentStage];
  return stage && typeof stage.pct === 'number' ? stage.pct : null;
}

function currentStageLabel(job) {
  const stage = STAGES.find((s) => s.key === job.currentStage);
  if (job.status === 'queued') return 'Queued';
  if (job.status === 'done') return 'Done';
  if (job.status === 'error') return stage ? `Failed at ${stage.label}` : 'Failed';
  if (!stage) return 'Starting…';
  const pct = runningStagePct(job);
  return pct === null ? `Running: ${stage.label}` : `Running: ${stage.label} (${pct}%)`;
}

// Overall job completion: completed stages count fully, and the in-progress stage uses
// its own real percentage when the pipeline reports one, otherwise falls back to half
// credit — still an honest fraction either way, never a fabricated smooth number.
function stageProgress(job) {
  const total = STAGES.length;
  let done = 0;
  let partial = 0;
  STAGES.forEach((s) => {
    const st = job.stages && job.stages[s.key];
    if (!st) return;
    if (st.status === 'done') done += 1;
    else if (st.status === 'running') partial = typeof st.pct === 'number' ? st.pct / 100 : 0.5;
  });
  const pct = Math.min(100, Math.round(((done + partial) / total) * 100));
  return { done, total, pct };
}

async function retryJob(id) {
  if (!setupStatus.allReady) return;
  const job = await window.api.retryJob(id);
  upsertJobLocal(job);
}

function removeJobLocal(id) {
  jobs = jobs.filter((j) => j.id !== id);
  renderJobs();
}

async function deleteJobRow(id) {
  try {
    await window.api.deleteJob(id);
    removeJobLocal(id);
  } catch (err) {
    alert(err.message || 'Could not delete this job.');
  }
}

function renderJobRow(job) {
  const pips = STAGES.map((s) => el('span', { class: stagePipClass(job.stages && job.stages[s.key]), title: s.label }));
  const title = job.videoId ? `${job.platform || ''} · ${job.videoId}` : job.url;
  const progress = stageProgress(job);
  const stagePct = runningStagePct(job);

  const isFinished = job.status === 'done' || job.status === 'error';

  const row = el('div', { class: 'job-row' }, [
    el('div', { class: 'job-main' }, [
      el('span', { class: 'job-title', title: job.url }, title),
      el('div', { class: 'pips' }, pips),
      el('span', { class: `badge ${job.status}` }, job.status),
      isFinished
        ? el('button', {
          class: 'job-delete-btn',
          title: 'Remove from history',
          onclick: () => deleteJobRow(job.id),
        }, '×')
        : null,
    ]),
    el('div', { class: 'progress-track' }, [
      el('div', { class: `progress-fill ${job.status}`, style: `width:${progress.pct}%` }),
    ]),
    el('div', { class: 'job-stage-label' }, `${currentStageLabel(job)} — ${progress.done}/${progress.total} stages (${progress.pct}%)`),
    // Separate, finer-grained bar for the currently-running stage's own percentage (real
    // download %, real transcribed %, etc.) — only shown when the pipeline reports one.
    stagePct !== null
      ? el('div', { class: 'stage-progress-track' }, [
        el('div', { class: 'stage-progress-fill', style: `width:${stagePct}%` }),
      ])
      : null,
  ]);

  if (job.status === 'error' && job.error) {
    row.appendChild(el('div', { class: 'job-error' }, job.error));
  }

  const actions = [];
  if (job.status === 'error') {
    actions.push(el('button', { onclick: () => retryJob(job.id) }, `Retry from ${STAGES.find((s) => s.key === firstIncompleteStageKey(job))?.label || 'start'}`));
  }
  // Gated on download being done: the output folder is created up front now, but there's
  // nothing in it worth opening until at least the download has finished.
  if (job.outputDir && job.stages.download && job.stages.download.status === 'done') {
    actions.push(el('button', { onclick: () => window.api.openPath(job.outputDir) }, 'Open output folder'));
  }
  if (actions.length) {
    row.appendChild(el('div', { class: 'job-actions' }, actions));
  }

  return row;
}

function firstIncompleteStageKey(job) {
  const found = STAGES.find((s) => !job.stages || !job.stages[s.key] || job.stages[s.key].status !== 'done');
  return found ? found.key : STAGES[0].key;
}

function renderJobs() {
  const list = document.getElementById('job-list');
  list.innerHTML = '';
  if (jobs.length === 0) {
    list.appendChild(el('div', { class: 'job-title' }, 'No jobs yet — paste a VOD URL above.'));
    return;
  }
  jobs.forEach((job) => list.appendChild(renderJobRow(job)));
}

async function refreshJobs() {
  jobs = await window.api.listJobs();
  renderJobs();
}

function upsertJobLocal(job) {
  const idx = jobs.findIndex((j) => j.id === job.id);
  if (idx >= 0) jobs[idx] = job;
  else jobs.unshift(job);
  renderJobs();
}

async function submitUrl() {
  if (!setupStatus.allReady) return;
  const input = document.getElementById('url-input');
  const url = input.value.trim();
  if (!url) return;
  input.value = '';
  const job = await window.api.submitJob(url);
  upsertJobLocal(job);
}

function updateProcessGating() {
  document.getElementById('process-btn').disabled = !setupStatus.allReady;
  document.getElementById('setup-nudge').hidden = setupStatus.allReady;
}

function renderSetupComponents() {
  const container = document.getElementById('setup-components');
  container.innerHTML = '';
  SETUP_COMPONENTS.forEach((c) => {
    const ready = !!setupStatus[c.key];
    container.appendChild(el('div', { class: 'setup-component', 'data-progress-key': c.progressKey }, [
      el('span', { class: 'name' }, c.label),
      el('span', { class: `status ${ready ? 'ready' : ''}` }, ready ? 'Ready' : 'Not installed'),
    ]));
  });
}

function appendSetupLog(text) {
  const log = document.getElementById('setup-log');
  log.textContent += `${text}\n`;
  log.scrollTop = log.scrollHeight;
}

async function refreshSetupStatus() {
  setupStatus = await window.api.getSetupStatus();
  renderSetupComponents();
  updateProcessGating();
}

function formatSetupProgress(progress) {
  const parts = [progress.component, progress.status];
  if (progress.total) {
    const pct = Math.round((progress.received / progress.total) * 100);
    parts.push(`${pct}%`);
  }
  if (progress.message) parts.push(progress.message);
  return parts.join(' — ');
}

function handleSetupProgress(progress) {
  const row = document.querySelector(`.setup-component[data-progress-key="${progress.component}"]`);
  if (row) {
    const statusEl = row.querySelector('.status');
    let text = progress.status;
    if (progress.total) {
      text += ` (${Math.round((progress.received / progress.total) * 100)}%)`;
    }
    statusEl.textContent = text;
    statusEl.className = `status ${progress.status === 'error' ? 'error' : 'working'}`;
  }

  // Downloading fires per-chunk — logging every event would flood the log, so only the
  // start/end of each phase gets a line there; live percentage lives on the row above.
  if (progress.status !== 'downloading' || !progress.received) {
    appendSetupLog(formatSetupProgress(progress));
  }

  if (['ready', 'installer-ready', 'error'].includes(progress.status)) {
    refreshSetupStatus();
  }
}

async function runSetup() {
  const btn = document.getElementById('run-setup-btn');
  btn.disabled = true;
  appendSetupLog('Starting setup...');
  try {
    await window.api.runSetup();
    appendSetupLog('Setup finished.');
  } catch (err) {
    appendSetupLog(`Setup failed: ${err.message || err}`);
  }
  btn.disabled = false;
  await refreshSetupStatus();
}

async function runInstallTesseract() {
  const btn = document.getElementById('install-tesseract-btn');
  btn.disabled = true;
  appendSetupLog('Installing Tesseract (watch for a Windows permission prompt)...');
  try {
    await window.api.installTesseract();
    appendSetupLog('Tesseract install finished.');
  } catch (err) {
    appendSetupLog(`Tesseract install failed: ${err.message || err}`);
  }
  btn.disabled = false;
  await refreshSetupStatus();
}

async function loadSettingsForm() {
  const settings = await window.api.getSettings();
  SETTINGS_FIELDS.forEach((field) => {
    const input = document.getElementById(`setting-${field}`);
    if (input) input.value = settings[field];
  });
}

async function saveSettingsForm(event) {
  event.preventDefault();
  const partial = {};
  SETTINGS_FIELDS.forEach((field) => {
    const input = document.getElementById(`setting-${field}`);
    if (!input) return;
    partial[field] = input.type === 'number' ? Number(input.value) : input.value;
  });
  await window.api.setSettings(partial);
  const savedMsg = document.getElementById('settings-saved');
  savedMsg.textContent = 'Saved.';
  setTimeout(() => { savedMsg.textContent = ''; }, 2000);
}

function switchTab(tab) {
  document.querySelectorAll('.tab-panel').forEach((panel) => panel.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach((btn) => btn.classList.remove('active'));
  document.getElementById(`tab-${tab}`).classList.add('active');
  document.getElementById(`tabbtn-${tab}`).classList.add('active');
}

window.addEventListener('DOMContentLoaded', () => {
  document.getElementById('process-btn').addEventListener('click', submitUrl);
  document.getElementById('url-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') submitUrl();
  });
  document.getElementById('settings-form').addEventListener('submit', saveSettingsForm);
  document.getElementById('pick-folder-btn').addEventListener('click', async () => {
    const dir = await window.api.pickFolder();
    if (dir) document.getElementById('setting-pipelineDir').value = dir;
  });
  document.getElementById('tabbtn-home').addEventListener('click', () => switchTab('home'));
  document.getElementById('tabbtn-setup').addEventListener('click', () => switchTab('setup'));
  document.getElementById('tabbtn-settings').addEventListener('click', () => switchTab('settings'));
  document.getElementById('run-setup-btn').addEventListener('click', runSetup);
  document.getElementById('install-tesseract-btn').addEventListener('click', runInstallTesseract);

  window.api.onJobProgress((job) => upsertJobLocal(job));
  window.api.onSetupProgress(handleSetupProgress);

  refreshJobs();
  loadSettingsForm();
  refreshSetupStatus();
});
