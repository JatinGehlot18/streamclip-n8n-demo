// Sources (Home) view — URL submission and the job history list.

import { el, formatJobTitle } from '../utils.js';
import { STAGES } from '../constants.js';
import { jobs, setJobs, setupStatus, highlightsJobId } from '../state.js';
import { openHighlights, updateAutomontageButtonState } from './highlights.js';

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

function firstIncompleteStageKey(job) {
  const found = STAGES.find((s) => !job.stages || !job.stages[s.key] || job.stages[s.key].status !== 'done');
  return found ? found.key : STAGES[0].key;
}

async function retryJob(id) {
  if (!setupStatus.allReady) return;
  const job = await window.api.retryJob(id);
  upsertJobLocal(job);
}

function removeJobLocal(id) {
  setJobs(jobs.filter((j) => j.id !== id));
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
  const title = formatJobTitle(job);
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

function renderJobs() {
  const list = document.getElementById('job-list');
  list.innerHTML = '';
  if (jobs.length === 0) {
    list.appendChild(el('div', { class: 'job-title' }, 'No jobs yet — paste a VOD URL above.'));
    return;
  }
  jobs.forEach((job) => list.appendChild(renderJobRow(job)));
}

export async function refreshJobs() {
  setJobs(await window.api.listJobs());
  renderJobs();
  // Keep an open Highlights view in sync with live job updates (e.g. an Automontage
  // that was triggered from here finishing while the user is still looking at it).
  if (highlightsJobId) {
    const job = jobs.find((j) => j.id === highlightsJobId);
    if (job) updateAutomontageButtonState(job);
  }
}

export function upsertJobLocal(job) {
  const idx = jobs.findIndex((j) => j.id === job.id);
  if (idx >= 0) jobs[idx] = job;
  else jobs.unshift(job);
  renderJobs();
}

export async function submitUrl() {
  if (!setupStatus.allReady) return;
  const input = document.getElementById('url-input');
  const url = input.value.trim();
  if (!url) return;
  input.value = '';
  const job = await window.api.submitJob(url);
  upsertJobLocal(job);
}

// "Select a recorded video" — an alternate Source input for an already-recorded local
// file (e.g. an OBS export) instead of pasting a VOD URL. Submitted through the same
// job:submit as a URL; run_pipeline.py's resolve_source() tells the two apart and skips
// the download stage entirely for a local path.
async function pickVideoFile() {
  if (!setupStatus.allReady) return;
  const filePath = await window.api.pickVideoFile();
  if (!filePath) return;
  const job = await window.api.submitJob(filePath);
  upsertJobLocal(job);
}

export function updateProcessGating() {
  document.getElementById('process-btn').disabled = !setupStatus.allReady;
  document.getElementById('pick-video-btn').disabled = !setupStatus.allReady;
  document.getElementById('setup-nudge').hidden = setupStatus.allReady;
}

export function initSources() {
  document.getElementById('process-btn').addEventListener('click', submitUrl);
  document.getElementById('url-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') submitUrl();
  });
  document.getElementById('pick-video-btn').addEventListener('click', pickVideoFile);
}
