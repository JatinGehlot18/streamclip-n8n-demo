const { app } = require('electron');
const fs = require('fs');
const path = require('path');

function storePath() {
  return path.join(app.getPath('userData'), 'montage-exports.json');
}

function loadExports() {
  const p = storePath();
  if (fs.existsSync(p)) {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf-8'));
    } catch (err) {
      return [];
    }
  }
  return [];
}

function saveExports(exports_) {
  fs.writeFileSync(storePath(), JSON.stringify(exports_, null, 2));
}

function upsertExport(record) {
  const exports_ = loadExports();
  const idx = exports_.findIndex((e) => e.id === record.id);
  if (idx >= 0) exports_[idx] = record;
  else exports_.unshift(record);
  saveExports(exports_);
  return record;
}

module.exports = { loadExports, saveExports, upsertExport };
