// Entry point: wires up sidebar navigation, titlebar controls, and each view module's
// own event listeners, then kicks off the initial data loads.

import { switchView } from './navigation.js';
import { refreshJobs, upsertJobLocal, initSources } from './views/sources.js';
import { initHighlights } from './views/highlights.js';
import { initAutomontageWizard } from './views/automontageWizard.js';
import { renderEditorList, handleMontageProgress, initEditor } from './views/editor.js';
import { refreshSetupStatus, handleSetupProgress, initSetup } from './views/setup.js';
import { loadSettingsForm, initSettings } from './views/settings.js';
import { loadAutoMontages } from './views/autoMontages.js';

function initSidebar() {
  document.getElementById('nav-sources').addEventListener('click', () => switchView('home'));
  document.getElementById('nav-setup').addEventListener('click', () => switchView('setup'));
  document.getElementById('nav-settings').addEventListener('click', () => switchView('settings'));
  document.getElementById('nav-editor').addEventListener('click', () => { renderEditorList(); switchView('editor-list'); });
  document.getElementById('nav-auto-montages').addEventListener('click', () => { loadAutoMontages(); switchView('auto-montages'); });
}

function initTitlebar() {
  document.getElementById('win-min').addEventListener('click', () => window.api.windowMinimize());
  document.getElementById('win-max').addEventListener('click', () => window.api.windowMaximizeToggle());
  document.getElementById('win-close').addEventListener('click', () => window.api.windowClose());
}

window.addEventListener('DOMContentLoaded', () => {
  initSidebar();
  initTitlebar();
  initSources();
  initHighlights();
  initAutomontageWizard();
  initEditor();
  initSetup();
  initSettings();

  window.api.onJobProgress((job) => upsertJobLocal(job));
  window.api.onSetupProgress(handleSetupProgress);
  window.api.onMontageProgress(handleMontageProgress);

  refreshJobs();
  loadSettingsForm();
  refreshSetupStatus();
});
