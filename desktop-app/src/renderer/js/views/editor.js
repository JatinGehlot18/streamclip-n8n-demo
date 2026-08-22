// Editor (manual EDL editing — see CLAUDE.md's "reverses No manual timeline editor").
//
// Timeline is Premiere-style: zoomable px-per-second, drag-to-trim, waveform, tool-tab
// inspector. Simplifications vs. a real NLE, still deliberate given this is plain
// HTML/CSS/vanilla JS with no canvas/timeline library: no undo/redo, and the playhead
// only tracks the *selected* clip's local position (the preview plays the original
// source file, not a rendered montage, so there's no single continuous timecode to show
// a playhead against across clips).

import { el, toFileUrl, formatTimestamp, formatJobTitle } from '../utils.js';
import { EFFECT_CATALOG, EDITOR_MIN_SECTION_SEC } from '../constants.js';
import { jobs } from '../state.js';
import { switchView } from '../navigation.js';

let editorProject = null;
let editorJobId = null;
let selectedSectionIdx = null;
let activeEditorTool = 'clips';
let editorZoomPxPerSec = null; // null = "zoom to fit" (recomputed from container width)
let editorWaveform = null; // { subwindowSec, curve } | null — loaded once per openEditor()
let pendingExportId = null;

export function renderEditorList() {
  const list = document.getElementById('editor-project-list');
  list.innerHTML = '';
  const candidates = jobs.filter((j) => j.status === 'analyzed' || j.status === 'done');
  if (candidates.length === 0) {
    list.appendChild(el('div', { class: 'job-title' }, 'No analyzed sources yet — Process a VOD first.'));
    return;
  }
  candidates.forEach((job) => {
    list.appendChild(el('div', { class: 'job-row' }, [
      el('div', { class: 'job-main' }, [
        el('span', { class: 'job-title' }, formatJobTitle(job)),
        el('button', { onclick: (e) => openEditor(job.id, e.target) }, 'Open'),
      ]),
    ]));
  });
}

function sectionDuration(section) {
  return (section.assetEndTimeSec - section.assetStartTimeSec) / (section.playbackSpeed || 1);
}

function totalEditorDuration() {
  return (editorProject.state.montageSections || []).reduce((sum, s) => sum + sectionDuration(s), 0);
}

function updateEditorDurationLabel() {
  document.getElementById('editor-total-duration').textContent = `Total: ${formatTimestamp(totalEditorDuration())}`;
}

function currentPxPerSec(totalSec) {
  if (editorZoomPxPerSec) return editorZoomPxPerSec;
  const scroll = document.getElementById('editor-timeline-scroll');
  const width = (scroll && scroll.clientWidth) || 800;
  return totalSec > 0 ? width / totalSec : 1;
}

function renderEditorRuler(totalSec, pxPerSec) {
  const ruler = document.getElementById('editor-ruler');
  ruler.innerHTML = '';
  ruler.style.width = `${Math.max(totalSec * pxPerSec, 1)}px`;
  // One label roughly every 80px, snapped to a "nice" seconds interval so labels don't
  // crowd together at high zoom or thin out to nothing when zoomed to fit a long reel.
  const niceSteps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900];
  const stepSec = niceSteps.find((s) => s >= 80 / pxPerSec) || niceSteps[niceSteps.length - 1];
  for (let t = 0; t <= totalSec; t += stepSec) {
    ruler.appendChild(el('span', { style: `left:${t * pxPerSec}px` }, formatTimestamp(t)));
  }
}

function drawClipWaveform(canvas, section) {
  if (!editorWaveform || !editorWaveform.curve || !editorWaveform.curve.length) return;
  const { subwindowSec, curve } = editorWaveform;
  const startIdx = Math.max(0, Math.floor(section.assetStartTimeSec / subwindowSec));
  const endIdx = Math.min(curve.length, Math.ceil(section.assetEndTimeSec / subwindowSec));
  const slice = curve.slice(startIdx, endIdx);
  if (!slice.length) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#c8f22d';
  const barW = w / slice.length;
  slice.forEach((v, i) => {
    const barH = Math.max(1, Math.min(1, v) * h);
    ctx.fillRect(i * barW, (h - barH) / 2, Math.max(1, barW - 0.5), barH);
  });
}

function updatePlayheadPosition() {
  const track = document.getElementById('editor-track');
  let playhead = track.querySelector('.editor-playhead');
  if (!playhead) {
    playhead = el('div', { class: 'editor-playhead' });
    track.appendChild(playhead);
  }
  const total = totalEditorDuration();
  const sections = editorProject.state.montageSections;
  if (selectedSectionIdx === null || total <= 0) {
    playhead.style.display = 'none';
    return;
  }
  const pxPerSec = currentPxPerSec(total);
  const section = sections[selectedSectionIdx];
  let leftAccum = 0;
  for (let i = 0; i < selectedSectionIdx; i += 1) leftAccum += sectionDuration(sections[i]);
  const video = document.getElementById('editor-video');
  const clipAssetDuration = section.assetEndTimeSec - section.assetStartTimeSec;
  const localAssetT = Math.min(Math.max(video.currentTime - section.assetStartTimeSec, 0), clipAssetDuration);
  const leftSec = leftAccum + localAssetT / (section.playbackSpeed || 1);
  playhead.style.display = 'block';
  playhead.style.left = `${leftSec * pxPerSec}px`;
}

function selectSection(idx) {
  selectedSectionIdx = idx;
  const section = editorProject.state.montageSections[idx];
  if (section) document.getElementById('editor-video').currentTime = section.assetStartTimeSec;
  renderEditorTimeline();
  renderEditorToolPanel();
}

// Drag-to-trim: mousedown on an edge handle starts a document-level mousemove/mouseup
// drag (not HTML5 dnd — that's reserved for reordering whole blocks). pxPerSec is
// captured once at drag start so "zoom to fit" recomputing mid-drag (as duration
// shrinks/grows) can't make the drag nonlinear.
function attachTrimHandle(handleEl, section, idx, edge) {
  handleEl.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startValue = edge === 'start' ? section.assetStartTimeSec : section.assetEndTimeSec;
    const pxPerSec = currentPxPerSec(totalEditorDuration());
    const maxDuration = editorProject.state.videoAssetDurationSec || Infinity;
    handleEl.classList.add('active');

    function onMove(ev) {
      const deltaSec = (ev.clientX - startX) / pxPerSec;
      let newValue = startValue + deltaSec;
      if (edge === 'start') {
        newValue = Math.max(0, Math.min(newValue, section.assetEndTimeSec - EDITOR_MIN_SECTION_SEC));
        section.assetStartTimeSec = newValue;
      } else {
        newValue = Math.min(maxDuration, Math.max(newValue, section.assetStartTimeSec + EDITOR_MIN_SECTION_SEC));
        section.assetEndTimeSec = newValue;
      }
      renderEditorTimeline();
      if (activeEditorTool === 'clips' && selectedSectionIdx === idx) renderEditorToolPanel();
    }
    function onUp() {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

function renderEditorTimeline() {
  const track = document.getElementById('editor-track');
  track.innerHTML = '';
  const sections = editorProject.state.montageSections;
  if (selectedSectionIdx !== null && selectedSectionIdx >= sections.length) selectedSectionIdx = null;
  const total = totalEditorDuration();
  const pxPerSec = currentPxPerSec(total);
  track.style.width = `${Math.max(total * pxPerSec, 1)}px`;
  renderEditorRuler(total, pxPerSec);

  sections.forEach((section, idx) => {
    const duration = sectionDuration(section);
    const widthPx = Math.max(duration * pxPerSec, 4);
    const speed = section.playbackSpeed || 1;
    const classes = ['editor-clip-block'];
    if (idx === selectedSectionIdx) classes.push('selected');
    if (speed !== 1) classes.push('speed-boost');

    const block = el('div', {
      class: classes.join(' '),
      style: `width:${widthPx}px`,
      draggable: 'true',
      title: `${formatTimestamp(section.assetStartTimeSec)} → ${formatTimestamp(section.assetEndTimeSec)}${speed !== 1 ? ` · ${speed}x` : ''}`,
      onclick: () => selectSection(idx),
    }, [el('span', { class: 'editor-clip-label' }, formatTimestamp(section.assetStartTimeSec))]);

    if (editorWaveform) {
      const canvas = document.createElement('canvas');
      canvas.className = 'editor-clip-waveform';
      canvas.width = Math.max(1, Math.round(widthPx));
      canvas.height = 64;
      block.insertBefore(canvas, block.firstChild);
      drawClipWaveform(canvas, section);
    }

    (section.effects || []).forEach((effect) => {
      const localPct = duration > 0 ? Math.min(100, Math.max(0, ((effect.assetStartTimeSec / speed) / duration) * 100)) : 0;
      block.appendChild(el('span', { class: 'editor-clip-effect-dot', style: `left:${localPct}%`, title: effect.effectName }));
    });

    if (section.transition && section.transition.type && idx < sections.length - 1) {
      block.appendChild(el('span', { class: 'editor-clip-transition-marker', title: section.transition.type }));
    }

    const leftHandle = el('div', { class: 'editor-trim-handle left', draggable: 'false' });
    const rightHandle = el('div', { class: 'editor-trim-handle right', draggable: 'false' });
    attachTrimHandle(leftHandle, section, idx, 'start');
    attachTrimHandle(rightHandle, section, idx, 'end');
    block.appendChild(leftHandle);
    block.appendChild(rightHandle);

    block.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', String(idx)); });
    block.addEventListener('dragover', (e) => e.preventDefault());
    block.addEventListener('drop', (e) => {
      e.preventDefault();
      const from = Number(e.dataTransfer.getData('text/plain'));
      if (from === idx) return;
      const [moved] = sections.splice(from, 1);
      sections.splice(idx, 0, moved);
      if (selectedSectionIdx === from) selectedSectionIdx = idx;
      renderEditorTimeline();
      renderEditorToolPanel();
    });

    track.appendChild(block);
  });

  updateEditorDurationLabel();
  updatePlayheadPosition();
}

function renderEditorToolPanel() {
  const panel = document.getElementById('editor-tool-panel');
  panel.innerHTML = '';
  const sections = editorProject.state.montageSections;
  const section = selectedSectionIdx !== null ? sections[selectedSectionIdx] : null;

  if (activeEditorTool === 'clips') {
    panel.appendChild(el('h3', {}, 'Clip'));
    if (!section) {
      panel.appendChild(el('div', { class: 'editor-panel-hint' }, 'Click a clip on the timeline to edit it.'));
      return;
    }
    panel.appendChild(el('label', {}, ['Start', el('input', {
      type: 'number', step: '0.1', value: section.assetStartTimeSec,
      onchange: (e) => { section.assetStartTimeSec = Number(e.target.value); renderEditorTimeline(); },
    })]));
    panel.appendChild(el('label', {}, ['End', el('input', {
      type: 'number', step: '0.1', value: section.assetEndTimeSec,
      onchange: (e) => { section.assetEndTimeSec = Number(e.target.value); renderEditorTimeline(); },
    })]));
    panel.appendChild(el('label', {}, ['Speed', el('select', {
      onchange: (e) => { section.playbackSpeed = Number(e.target.value); renderEditorTimeline(); },
    }, [0.5, 1, 2, 2.5].map((v) => {
      // `selected` only ever added when true — never pass null/undefined into el()'s
      // generic setAttribute path (see CLAUDE.md's checkbox-attribute bug note).
      const attrs = { value: v };
      if (v === section.playbackSpeed) attrs.selected = 'selected';
      return el('option', attrs, `${v}x`);
    }))]));
    panel.appendChild(el('button', {
      class: 'sec-delete',
      onclick: () => {
        sections.splice(selectedSectionIdx, 1);
        selectedSectionIdx = null;
        renderEditorTimeline();
        renderEditorToolPanel();
      },
    }, 'Delete clip'));
  } else if (activeEditorTool === 'transitions') {
    panel.appendChild(el('h3', {}, 'Transition (into next clip)'));
    if (!section) {
      panel.appendChild(el('div', { class: 'editor-panel-hint' }, 'Click a clip on the timeline to edit its outgoing transition.'));
      return;
    }
    if (selectedSectionIdx === sections.length - 1) {
      panel.appendChild(el('div', { class: 'editor-panel-hint' }, 'This is the last clip — no outgoing transition.'));
      return;
    }
    panel.appendChild(el('label', {}, ['Type', el('select', {
      onchange: (e) => {
        section.transition = { type: e.target.value, durationInSec: e.target.value ? 0.5 : 0 };
        renderEditorTimeline();
      },
    }, ['', 'zoom_blur'].map((v) => {
      const attrs = { value: v };
      if (v === (section.transition && section.transition.type)) attrs.selected = 'selected';
      return el('option', attrs, v || 'none');
    }))]));
  } else if (activeEditorTool === 'effects') {
    panel.appendChild(el('h3', {}, 'Effects'));
    if (!section) {
      panel.appendChild(el('div', { class: 'editor-panel-hint' }, 'Click a clip on the timeline to add effects to it.'));
      return;
    }
    const current = el('div', { class: 'editor-current-effects' });
    (section.effects || []).forEach((effect, effectIdx) => {
      current.appendChild(el('span', { class: 'event-chip video' }, [
        effect.effectName,
        el('button', {
          class: 'chip-remove',
          onclick: () => { section.effects.splice(effectIdx, 1); renderEditorTimeline(); renderEditorToolPanel(); },
        }, '×'),
      ]));
    });
    if (!(section.effects || []).length) current.appendChild(el('div', { class: 'editor-panel-hint' }, 'No effects on this clip.'));
    panel.appendChild(current);

    const catalog = el('div', { class: 'editor-panel-catalog' });
    EFFECT_CATALOG.forEach((name) => {
      catalog.appendChild(el('button', {
        onclick: () => {
          section.effects = section.effects || [];
          section.effects.push({ effectName: name, assetStartTimeSec: 0, durationInSec: 0.6 });
          renderEditorTimeline();
          renderEditorToolPanel();
        },
      }, `+ ${name}`));
    });
    panel.appendChild(catalog);
  } else if (activeEditorTool === 'musics') {
    panel.appendChild(el('h3', {}, 'Musics'));
    panel.appendChild(el('div', { class: 'editor-panel-hint' }, "Background music isn't supported yet."));
  }
}

export async function openEditor(jobId, triggerBtn) {
  // If this job never ran the select stage (only Analyze finished), editor:get builds
  // the EDL on demand — an LLM call, so this can take a few seconds. Show that instead
  // of leaving the button looking inert.
  const originalText = triggerBtn ? triggerBtn.textContent : null;
  if (triggerBtn) { triggerBtn.disabled = true; triggerBtn.textContent = 'Opening…'; }

  let project;
  try {
    project = await window.api.getEditorProject(jobId);
  } catch (err) {
    alert(err.message || 'Could not open the editor for this source.');
    return;
  } finally {
    if (triggerBtn) { triggerBtn.disabled = false; triggerBtn.textContent = originalText; }
  }

  if (!project) {
    alert('No editor project yet for this source — Analyze has to finish first.');
    return;
  }
  editorJobId = jobId;
  editorProject = project;
  selectedSectionIdx = null;
  activeEditorTool = 'clips';
  editorZoomPxPerSec = null;
  document.getElementById('editor-zoom-slider').value = 60;
  document.querySelectorAll('.editor-tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === 'clips'));
  document.getElementById('editor-title').textContent = project.name || project.videoId;
  document.getElementById('editor-format').value = project.state.format || 'horizontal';
  const video = document.getElementById('editor-video');
  const mediaUrl = toFileUrl(project.state.videoAssetPath);
  if (mediaUrl) video.src = mediaUrl;

  editorWaveform = null;
  try {
    editorWaveform = await window.api.getEditorWaveform(jobId);
  } catch (err) {
    editorWaveform = null; // no waveform data (older Extraction Project, or job predates this feature) — draw without it
  }

  renderEditorTimeline();
  renderEditorToolPanel();
  switchView('editor');
}

async function saveEditorProject() {
  if (!editorProject) return;
  editorProject = await window.api.saveEditorProject(editorProject);
  const btn = document.getElementById('editor-save-btn');
  const original = btn.textContent;
  btn.textContent = 'Saved';
  setTimeout(() => { btn.textContent = original; }, 1200);
}

function openEditorExportModal() {
  document.getElementById('editor-export-orientation').value = editorProject.state.format || 'horizontal';
  document.getElementById('editor-export-progress').textContent = '';
  document.getElementById('editor-export-modal').hidden = false;
}

function closeEditorExportModal() {
  document.getElementById('editor-export-modal').hidden = true;
}

async function confirmEditorExport() {
  await saveEditorProject();
  const orientation = document.getElementById('editor-export-orientation').value;
  const record = await window.api.exportFromEditor(editorProject.projectId, { orientation });
  pendingExportId = record.id;
  document.getElementById('editor-export-progress').textContent = 'Exporting… 0%';
}

export function handleMontageProgress(record) {
  if (record.id !== pendingExportId) return;
  const progressEl = document.getElementById('editor-export-progress');
  if (record.status === 'running') progressEl.textContent = `Exporting… ${record.pct || 0}%`;
  else if (record.status === 'done') {
    progressEl.textContent = 'Done.';
    pendingExportId = null;
  } else if (record.status === 'error') {
    progressEl.textContent = `Failed: ${record.error || 'unknown error'}`;
    pendingExportId = null;
  }
}

async function exportToPremiere() {
  if (!editorProject) return;
  await saveEditorProject();
  const btn = document.getElementById('editor-premiere-btn');
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Exporting…';
  try {
    const result = await window.api.exportPremiere(editorProject.projectId);
    await window.api.openPath(result.folder);
    alert(`Exported ${result.fileName} — in Premiere, use File → Import and select it (this is FCP7 XML/XMEML, Premiere's native "Final Cut Pro XML" import format — not modern FCPXML).\n\nCarried over: clip order and in/out points, as hard cuts.\nNot carried over: speed ramps (clips are 1x), transitions, and the effects catalog — re-apply those by hand if you need them. This hasn't been tested against a real Premiere Pro install — if the import still fails or looks wrong, let me know exactly what happened.`);
  } catch (err) {
    alert(err.message || 'Could not export for Premiere Pro.');
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

export function initEditor() {
  document.getElementById('editor-back-btn').addEventListener('click', () => { renderEditorList(); switchView('editor-list'); });
  document.getElementById('editor-save-btn').addEventListener('click', saveEditorProject);
  document.getElementById('editor-export-btn').addEventListener('click', openEditorExportModal);
  document.getElementById('editor-export-close-btn').addEventListener('click', closeEditorExportModal);
  document.getElementById('editor-export-confirm-btn').addEventListener('click', confirmEditorExport);
  document.getElementById('editor-format').addEventListener('change', (e) => { if (editorProject) editorProject.state.format = e.target.value; });
  document.getElementById('editor-video').addEventListener('timeupdate', () => { if (editorProject) updatePlayheadPosition(); });
  document.querySelectorAll('.editor-tool').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.editor-tool').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      activeEditorTool = btn.dataset.tool;
      if (editorProject) renderEditorToolPanel();
    });
  });
  document.getElementById('editor-zoom-slider').addEventListener('input', (e) => {
    editorZoomPxPerSec = Number(e.target.value);
    if (editorProject) renderEditorTimeline();
  });
  document.getElementById('editor-zoom-fit-btn').addEventListener('click', () => {
    editorZoomPxPerSec = null;
    if (editorProject) renderEditorTimeline();
  });
  document.getElementById('editor-premiere-btn').addEventListener('click', exportToPremiere);
}
