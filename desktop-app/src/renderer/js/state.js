// Centralized mutable app state shared across view modules. Each piece of state is
// owned by one view module (which calls the matching setter); every other module only
// reads the live binding, never mutates it directly.

export let jobs = [];
export function setJobs(next) { jobs = next; }

export let setupStatus = { python: false, ffmpeg: false, ytDlp: false, tesseract: false, allReady: false };
export function setSetupStatus(next) { setupStatus = next; }

// Owned by views/highlights.js; read by views/sources.js (refreshJobs) and
// views/automontageWizard.js (which job the wizard is currently targeting).
export let highlightsJobId = null;
export function setHighlightsJobId(id) { highlightsJobId = id; }
