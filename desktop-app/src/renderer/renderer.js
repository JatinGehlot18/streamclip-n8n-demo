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

let jobs = [];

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

function renderJobRow(job) {
  const pips = STAGES.map((s) => el('span', { class: stagePipClass(job.stages && job.stages[s.key]), title: s.label }));
  const title = job.videoId ? `${job.platform || ''} · ${job.videoId}` : job.url;

  const row = el('div', { class: 'job-row' }, [
    el('div', { class: 'job-main' }, [
      el('span', { class: 'job-title', title: job.url }, title),
      el('div', { class: 'pips' }, pips),
      el('span', { class: `badge ${job.status}` }, job.status),
    ]),
  ]);

  if (job.status === 'error' && job.error) {
    row.appendChild(el('div', { class: 'job-error' }, job.error));
  }

  if (job.outputDir) {
    row.appendChild(el('div', { class: 'job-actions' }, [
      el('button', { onclick: () => window.api.openPath(job.outputDir) }, 'Open output folder'),
    ]));
  }

  return row;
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
  const input = document.getElementById('url-input');
  const url = input.value.trim();
  if (!url) return;
  input.value = '';
  const job = await window.api.submitJob(url);
  upsertJobLocal(job);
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
  document.getElementById('tabbtn-settings').addEventListener('click', () => switchTab('settings'));

  window.api.onJobProgress((job) => upsertJobLocal(job));

  refreshJobs();
  loadSettingsForm();
});
