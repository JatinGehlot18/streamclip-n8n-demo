const { app } = require('electron');
const fs = require('fs');
const path = require('path');

function storePath() {
  return path.join(app.getPath('userData'), 'job-history.json');
}

function loadJobs() {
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

function saveJobs(jobs) {
  fs.writeFileSync(storePath(), JSON.stringify(jobs, null, 2));
}

function upsertJob(job) {
  const jobs = loadJobs();
  const idx = jobs.findIndex((j) => j.id === job.id);
  if (idx >= 0) jobs[idx] = job;
  else jobs.unshift(job);
  saveJobs(jobs);
  return job;
}

function deleteJob(id) {
  const jobs = loadJobs().filter((j) => j.id !== id);
  saveJobs(jobs);
  return jobs;
}

module.exports = { loadJobs, saveJobs, upsertJob, deleteJob };
