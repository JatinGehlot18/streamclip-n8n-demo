// Automontage wizard modal — 4-step orientation/length/ordering/export flow.

import { el, formatMinutesSeconds } from '../utils.js';
import { WIZARD_STEPS } from '../constants.js';
import { highlightsJobId } from '../state.js';
import { switchView } from '../navigation.js';
import { upsertJobLocal } from './sources.js';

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

export function initAutomontageWizard() {
  document.getElementById('open-automontage-btn').addEventListener('click', openAutomontageWizard);
  document.getElementById('automontage-close-btn').addEventListener('click', closeAutomontageWizard);
  document.getElementById('wizard-back-btn').addEventListener('click', handleWizardBack);
  document.getElementById('wizard-next-btn').addEventListener('click', handleWizardNext);
  const maxLengthInput = document.getElementById('wizard-max-length');
  maxLengthInput.addEventListener('input', () => {
    document.getElementById('wizard-max-length-label').textContent = formatMinutesSeconds(Number(maxLengthInput.value));
  });
}
