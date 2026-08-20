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
  'highlightCount', 'highlightPadSec', 'audioWeight', 'ocrWeight', 'renderEncoder',
];

const AUDIO_EVENT_NAMES = new Set(['loudness-peak']);

const WIZARD_STEPS = ['orientation', 'length', 'ordering', 'export'];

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

function toFileUrl(p) {
  if (!p) return null;
  const normalized = p.replace(/\\/g, '/');
  return `file:///${normalized.replace(/^\/+/, '')}`;
}

function stagePipClass(stage) {
  const status = stage && stage.status;
  return `pip ${status === 'done' || status === 'running' || status === 'error' ? status : 'pending'}`;
}

// transcribe+score can run concurrently (see run_pipeline.py's run_parallel), so more
// than one stage can be 'running' at once — everything below returns/renders a list
// instead of assuming a single "current" stage.
function runningStages(job) {
  if (job.status !== 'running') return [];
  return STAGES.filter((s) => job.stages[s.key] && job.stages[s.key].status === 'running');
}

// A single running stage's own pct (download %, transcribe %, score %, render %) — null
// for stages with no granular signal (select/notify, single network calls with nothing
// meaningful to report mid-flight). Only meaningful when exactly one stage is running.
function runningStagePct(job) {
  const running = runningStages(job);
  if (running.length !== 1) return null;
  const stage = job.stages[running[0].key];
  return stage && typeof stage.pct === 'number' ? stage.pct : null;
}

function currentStageLabel(job) {
  if (job.status === 'queued') return 'Queued';
  if (job.status === 'analyzed') return 'Analyzed — ready to review';
  if (job.status === 'done') return 'Done';
  if (job.status === 'error') {
    // Look for the stage that actually has status 'error', not just job.currentStage —
    // when transcribe/score ran concurrently, the one that failed isn't necessarily the
    // one that started last.
    const failedStage = STAGES.find((s) => job.stages[s.key] && job.stages[s.key].status === 'error');
    return failedStage ? `Failed at ${failedStage.label}` : 'Failed';
  }
  const running = runningStages(job);
  if (running.length === 0) return 'Starting…';
  return `Running: ${running.map((s) => {
    const pct = job.stages[s.key].pct;
    return typeof pct === 'number' ? `${s.label} (${pct}%)` : s.label;
  }).join(', ')}`;
}

// Overall job completion: completed stages count fully, each in-progress stage uses its
// own real percentage when the pipeline reports one (summed, since more than one can be
// running at once), otherwise falls back to half credit — still an honest fraction
// either way, never a fabricated smooth number.
function stageProgress(job) {
  const total = STAGES.length;
  let done = 0;
  let partial = 0;
  STAGES.forEach((s) => {
    const st = job.stages && job.stages[s.key];
    if (!st) return;
    if (st.status === 'done') done += 1;
    else if (st.status === 'running') partial += typeof st.pct === 'number' ? st.pct / 100 : 0.5;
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

  const isFinished = job.status === 'done' || job.status === 'error' || job.status === 'analyzed';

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
  if (job.status === 'analyzed' || job.status === 'done') {
    actions.push(el('button', { onclick: () => openHighlights(job.id) }, 'View Highlights'));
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
  // Keep an open Highlights view in sync with live job updates (e.g. an Automontage
  // that was triggered from here finishing while the user is still looking at it).
  if (highlightsJobId) {
    const job = jobs.find((j) => j.id === highlightsJobId);
    if (job) updateAutomontageButtonState(job);
  }
}

function upsertJobLocal(job) {
  const idx = jobs.findIndex((j) => j.id === job.id);
  if (idx >= 0) jobs[idx] = job;
  else jobs.unshift(job);
  renderJobs();
}

// --- Highlights view ---

let highlightsJobId = null;
let highlightsData = { events: null, candidates: null, mediaPath: null };
let highlightsSearchTerm = '';
let highlightsSort = 'hype';
let disabledEventNames = new Set();

function classifyEvent(eventName) {
  return AUDIO_EVENT_NAMES.has(eventName) ? 'audio' : 'video';
}

function formatTimestamp(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function collectEventCounts() {
  const counts = {};
  (highlightsData.candidates || []).forEach((c) => {
    (c.events || []).forEach((e) => { counts[e.eventName] = (counts[e.eventName] || 0) + 1; });
  });
  return counts;
}

function renderEventsFilterPopover() {
  const counts = collectEventCounts();
  const audioNames = Object.keys(counts).filter((n) => classifyEvent(n) === 'audio').sort();
  const videoNames = Object.keys(counts).filter((n) => classifyEvent(n) === 'video').sort();

  const buildRow = (name) => {
    // `checked` is a boolean DOM property, not an attribute — el()'s setAttribute would
    // stringify `null` to the literal text "null" (still truthy), so set it directly.
    const checkbox = el('input', {
      type: 'checkbox',
      onchange: (e) => {
        if (e.target.checked) disabledEventNames.delete(name);
        else disabledEventNames.add(name);
        renderHighlightsList();
        updateEventsCountBadge();
      },
    });
    checkbox.checked = !disabledEventNames.has(name);
    return el('label', { class: 'events-filter-row' }, [checkbox, name, el('span', { class: 'count-badge' }, String(counts[name]))]);
  };

  const audioList = document.getElementById('events-filter-audio-list');
  audioList.innerHTML = '';
  audioNames.forEach((n) => audioList.appendChild(buildRow(n)));
  if (audioNames.length === 0) audioList.appendChild(el('div', { class: 'hint' }, 'none detected'));

  const videoList = document.getElementById('events-filter-video-list');
  videoList.innerHTML = '';
  videoNames.forEach((n) => videoList.appendChild(buildRow(n)));
  if (videoNames.length === 0) videoList.appendChild(el('div', { class: 'hint' }, 'none detected'));
}

function updateEventsCountBadge() {
  const total = (highlightsData.candidates || []).reduce((sum, c) => sum + (c.events || []).length, 0);
  document.getElementById('events-count-badge').textContent = String(total);
}

function renderHighlightsList() {
  const list = document.getElementById('highlights-list');
  list.innerHTML = '';
  let candidates = [...(highlightsData.candidates || [])];

  if (highlightsSort === 'time') candidates.sort((a, b) => a.start - b.start);
  else candidates.sort((a, b) => (b.hypeScore || 0) - (a.hypeScore || 0));

  if (candidates.length === 0) {
    list.appendChild(el('div', { class: 'hint' }, 'No highlights yet.'));
    return;
  }

  const term = highlightsSearchTerm.trim().toLowerCase();
  let shown = 0;

  candidates.forEach((c) => {
    const events = c.events || [];
    const visibleEvents = events.filter((e) => !disabledEventNames.has(e.eventName));
    if (events.length > 0 && visibleEvents.length === 0) return; // every event on this moment got filtered out
    if (term && !(c.transcript || '').toLowerCase().includes(term)) return;

    shown += 1;
    const counts = {};
    visibleEvents.forEach((e) => { counts[e.eventName] = (counts[e.eventName] || 0) + 1; });
    const chips = Object.entries(counts).map(([name, count]) =>
      el('span', { class: `event-chip ${classifyEvent(name)}` }, [name, el('span', { class: 'count-badge' }, String(count))]));

    const duration = Math.round(c.end - c.start);
    const thumbUrl = toFileUrl(c.thumbnail);

    list.appendChild(el('div', { class: 'highlight-card' }, [
      el('div', {
        class: 'highlight-thumb',
        style: thumbUrl ? `background-image:url('${thumbUrl}')` : '',
      }, [
        el('span', { class: 'highlight-thumb-time' }, formatTimestamp(c.start)),
        el('span', { class: 'highlight-thumb-duration' }, `${duration}s`),
      ]),
      el('div', { class: 'highlight-card-body' }, [
        el('div', { class: 'highlight-card-top' }, [
          el('span', { class: 'hype-score' }, `Hype ${Math.round(c.hypeScore || 0)}`),
        ]),
        c.transcript ? el('div', { class: 'highlight-transcript' }, `"${c.transcript}"`) : null,
        el('div', { class: 'event-chips' }, chips),
      ]),
    ]));
  });

  if (shown === 0) {
    list.appendChild(el('div', { class: 'hint' }, 'No moments match the current filters.'));
  }
}

function updateAutomontageButtonState(job) {
  const btn = document.getElementById('open-automontage-btn');
  btn.disabled = !(job && (job.status === 'analyzed' || job.status === 'done'));
}

async function openHighlights(jobId) {
  highlightsJobId = jobId;
  disabledEventNames = new Set();
  highlightsSearchTerm = '';
  document.getElementById('highlights-search').value = '';
  const job = jobs.find((j) => j.id === jobId);
  document.getElementById('highlights-title').textContent = job ? (job.videoId || job.url) : 'Highlights';
  updateAutomontageButtonState(job);

  highlightsData = await window.api.getHighlights(jobId);
  renderEventsFilterPopover();
  updateEventsCountBadge();
  renderHighlightsList();

  const video = document.getElementById('highlights-video');
  const emptyMsg = document.getElementById('highlights-preview-empty');
  const mediaUrl = toFileUrl(highlightsData.mediaPath);
  if (mediaUrl) {
    video.src = mediaUrl;
    video.hidden = false;
    emptyMsg.hidden = true;
  } else {
    video.removeAttribute('src');
    video.hidden = true;
    emptyMsg.hidden = false;
  }

  switchView('highlights');
}

// --- Automontage wizard ---

let wizardStepIndex = 0;
let wizardJobId = null;

function renderWizardDots() {
  const dots = document.getElementById('wizard-step-dots');
  dots.innerHTML = '';
  WIZARD_STEPS.forEach((_, i) => {
    dots.appendChild(el('span', { class: i === wizardStepIndex ? 'active' : '' }));
  });
}

function showWizardStep(index) {
  wizardStepIndex = index;
  WIZARD_STEPS.forEach((_, i) => {
    document.getElementById(`wizard-step-${i + 1}`).hidden = i !== index;
  });
  document.getElementById('wizard-back-btn').disabled = index === 0;
  document.getElementById('wizard-next-btn').textContent = index === WIZARD_STEPS.length - 1 ? 'Export' : 'Next';
  renderWizardDots();
}

function formatMinutesSeconds(totalSec) {
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function openAutomontageWizard() {
  if (!highlightsJobId) return;
  wizardJobId = highlightsJobId;
  showWizardStep(0);
  document.getElementById('automontage-modal').hidden = false;
}

function closeAutomontageWizard() {
  document.getElementById('automontage-modal').hidden = true;
}

async function submitAutomontage() {
  const orientation = document.querySelector('input[name="orientation"]:checked').value;
  const maxMontageSec = Number(document.getElementById('wizard-max-length').value);
  const clipOrdering = document.querySelector('input[name="ordering"]:checked').value;
  const notify = document.getElementById('wizard-notify').checked;

  closeAutomontageWizard();
  const job = await window.api.runAutomontage(wizardJobId, { orientation, maxMontageSec, clipOrdering, notify });
  upsertJobLocal(job);
  switchView('home');
}

async function handleWizardNext() {
  if (wizardStepIndex === WIZARD_STEPS.length - 1) {
    await submitAutomontage();
    return;
  }
  showWizardStep(wizardStepIndex + 1);
}

function handleWizardBack() {
  if (wizardStepIndex > 0) showWizardStep(wizardStepIndex - 1);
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

// --- View switching (sidebar-driven; Highlights is reached from a job row, not the nav) ---

function switchView(view) {
  document.querySelectorAll('.view').forEach((panel) => panel.classList.remove('active'));
  document.getElementById(`view-${view}`).classList.add('active');
  document.querySelectorAll('.sidebar-item[id^="nav-"]').forEach((btn) => btn.classList.remove('active'));
  const navId = { home: 'nav-sources', setup: 'nav-setup', settings: 'nav-settings' }[view];
  if (navId) document.getElementById(navId).classList.add('active');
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

  document.getElementById('nav-sources').addEventListener('click', () => switchView('home'));
  document.getElementById('nav-setup').addEventListener('click', () => switchView('setup'));
  document.getElementById('nav-settings').addEventListener('click', () => switchView('settings'));
  document.getElementById('run-setup-btn').addEventListener('click', runSetup);
  document.getElementById('install-tesseract-btn').addEventListener('click', runInstallTesseract);

  document.getElementById('highlights-back-btn').addEventListener('click', () => switchView('home'));
  document.getElementById('open-automontage-btn').addEventListener('click', openAutomontageWizard);
  document.getElementById('highlights-search').addEventListener('input', (event) => {
    highlightsSearchTerm = event.target.value;
    renderHighlightsList();
  });
  document.getElementById('highlights-sort').addEventListener('change', (event) => {
    highlightsSort = event.target.value;
    renderHighlightsList();
  });
  const eventsFilterBtn = document.getElementById('events-filter-btn');
  const eventsFilterPopover = document.getElementById('events-filter-popover');
  eventsFilterBtn.addEventListener('click', () => { eventsFilterPopover.hidden = !eventsFilterPopover.hidden; });
  document.addEventListener('click', (event) => {
    if (!eventsFilterPopover.hidden && !event.target.closest('.events-filter')) eventsFilterPopover.hidden = true;
  });

  document.getElementById('automontage-close-btn').addEventListener('click', closeAutomontageWizard);
  document.getElementById('wizard-back-btn').addEventListener('click', handleWizardBack);
  document.getElementById('wizard-next-btn').addEventListener('click', handleWizardNext);
  const maxLengthInput = document.getElementById('wizard-max-length');
  maxLengthInput.addEventListener('input', () => {
    document.getElementById('wizard-max-length-label').textContent = formatMinutesSeconds(Number(maxLengthInput.value));
  });

  document.getElementById('win-min').addEventListener('click', () => window.api.windowMinimize());
  document.getElementById('win-max').addEventListener('click', () => window.api.windowMaximizeToggle());
  document.getElementById('win-close').addEventListener('click', () => window.api.windowClose());

  window.api.onJobProgress((job) => upsertJobLocal(job));
  window.api.onSetupProgress(handleSetupProgress);

  refreshJobs();
  loadSettingsForm();
  refreshSetupStatus();
});
