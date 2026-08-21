// JS-side mirror of scripts/common.py's path helpers — kept in sync by hand since one
// side is Python and the other Electron; both must agree on DATA_DIR's layout.
const { app } = require('electron');
const path = require('path');

function dataDir() {
  return path.join(app.getPath('userData'), 'data');
}

function extractionProjectPath(videoId) {
  return path.join(dataDir(), 'Feature Storage', 'Extraction Projects', `${videoId}.json`);
}

function videoEditorProjectPath(projectId) {
  return path.join(dataDir(), 'Feature Storage', 'Video editor projects', `${projectId}.json`);
}

function automontageConfigPath(exportId) {
  return path.join(dataDir(), 'Feature Storage', 'Automontage Configs', `${exportId}.json`);
}

function automontageConfigsDir() {
  return path.join(dataDir(), 'Feature Storage', 'Automontage Configs');
}

function transcriptPath(videoId) {
  return path.join(dataDir(), 'transcripts', `${videoId}.json`);
}

function autoMontageDir(exportId) {
  return path.join(dataDir(), 'Auto Montages', exportId);
}

module.exports = {
  dataDir,
  extractionProjectPath,
  videoEditorProjectPath,
  automontageConfigPath,
  automontageConfigsDir,
  transcriptPath,
  autoMontageDir,
};
