// Highlights view — per-candidate moment list, events filter, search/sort, and the
// local video preview.

import { el, toFileUrl, formatTimestamp, formatJobTitle } from '../utils.js';
import { AUDIO_EVENT_NAMES } from '../constants.js';
import { jobs, highlightsJobId, setHighlightsJobId } from '../state.js';
import { switchView } from '../navigation.js';
import { openEditor } from './editor.js';

let highlightsData = { events: null, candidates: null, mediaPath: null };
let highlightsSearchTerm = '';
let highlightsSort = 'hype';
let disabledEventNames = new Set();

function classifyEvent(eventName) {
  return AUDIO_EVENT_NAMES.has(eventName) ? 'audio' : 'video';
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

export function updateAutomontageButtonState(job) {
  const ready = !!(job && (job.status === 'analyzed' || job.status === 'done'));
  document.getElementById('open-automontage-btn').disabled = !ready;
  document.getElementById('open-editor-btn').disabled = !ready;
}

export async function openHighlights(jobId) {
  setHighlightsJobId(jobId);
  disabledEventNames = new Set();
  highlightsSearchTerm = '';
  document.getElementById('highlights-search').value = '';
  const job = jobs.find((j) => j.id === jobId);
  document.getElementById('highlights-title').textContent = job ? formatJobTitle(job) : 'Highlights';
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

export function initHighlights() {
  document.getElementById('highlights-back-btn').addEventListener('click', () => switchView('home'));
  document.getElementById('open-editor-btn').addEventListener('click', (e) => {
    if (highlightsJobId) openEditor(highlightsJobId, e.currentTarget);
  });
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
}
