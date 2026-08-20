const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  pipelineDir: path.resolve(__dirname, '..', '..', '..'),
  discordWebhookUrl: '',
  ollamaHost: 'http://localhost:11434',
  ollamaModel: 'llama3.1:8b',
  whisperModel: 'base.en',
  whisperDevice: 'auto',
  scoreWindowSec: 15,
  ocrIntervalSec: 10,
  highlightCount: 8,
  highlightPadSec: 6,
  audioWeight: 0.6,
  ocrWeight: 0.4,
  renderEncoder: 'auto',
};

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function getSettings() {
  const p = configPath();
  if (fs.existsSync(p)) {
    try {
      const saved = JSON.parse(fs.readFileSync(p, 'utf-8'));
      return { ...DEFAULTS, ...saved };
    } catch (err) {
      return { ...DEFAULTS };
    }
  }
  return { ...DEFAULTS };
}

function saveSettings(partial) {
  const merged = { ...getSettings(), ...partial };
  fs.writeFileSync(configPath(), JSON.stringify(merged, null, 2));
  return merged;
}

module.exports = { getSettings, saveSettings, DEFAULTS };
