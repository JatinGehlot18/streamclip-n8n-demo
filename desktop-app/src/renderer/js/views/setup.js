// Setup view — bundled Python/ffmpeg/yt-dlp/Tesseract install status and progress log.

import { el } from '../utils.js';
import { SETUP_COMPONENTS } from '../constants.js';
import { setupStatus, setSetupStatus } from '../state.js';
import { updateProcessGating } from './sources.js';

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

export async function refreshSetupStatus() {
  setSetupStatus(await window.api.getSetupStatus());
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

export function handleSetupProgress(progress) {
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

export function initSetup() {
  document.getElementById('run-setup-btn').addEventListener('click', runSetup);
  document.getElementById('install-tesseract-btn').addEventListener('click', runInstallTesseract);
}
