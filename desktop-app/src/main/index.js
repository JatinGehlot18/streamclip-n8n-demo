const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

const { getSettings, saveSettings } = require('./settingsStore');
const { loadJobs, saveJobs, upsertJob, deleteJob } = require('./jobStore');
const { createJob, runJob, firstIncompleteStage, prepareRetry } = require('./jobRunner');
const { checkResourcesReady, runAutoSetup, installTesseract } = require('./setup');

let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 860,
    minHeight: 560,
    frame: false,
    backgroundColor: '#0c0c0e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.on('maximize', () => mainWindow.webContents.send('window:state', { maximized: true }));
  mainWindow.on('unmaximize', () => mainWindow.webContents.send('window:state', { maximized: false }));
}

function reconcileInterruptedJobs() {
  const jobs = loadJobs();
  let changed = false;
  jobs.forEach((job) => {
    if (job.status === 'queued' || job.status === 'running') {
      job.status = 'error';
      job.error = 'App was closed while this job was running.';
      changed = true;
    }
  });
  if (changed) saveJobs(jobs);
}

function broadcastJob(job) {
  upsertJob(job);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('job:progress', job);
  }
}

function broadcastSetupProgress(progress) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('setup:progress', progress);
  }
}

app.whenReady().then(() => {
  reconcileInterruptedJobs();
  createWindow();

  ipcMain.handle('settings:get', () => getSettings());
  ipcMain.handle('settings:set', (_event, partial) => saveSettings(partial));
  ipcMain.handle('job:list', () => loadJobs());
  ipcMain.handle('shell:openPath', (_event, targetPath) => shell.openPath(targetPath));
  ipcMain.handle('dialog:pickFolder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  });

  // Custom title bar (frame: false) needs the window chrome buttons wired by hand.
  ipcMain.handle('window:minimize', () => mainWindow.minimize());
  ipcMain.handle('window:maximizeToggle', () => {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.handle('window:close', () => mainWindow.close());
  ipcMain.handle('window:isMaximized', () => mainWindow.isMaximized());

  ipcMain.handle('job:submit', async (_event, url) => {
    const settings = getSettings();
    const job = createJob(url);
    upsertJob(job);
    // Import + Analyze only (download/transcribe/score) — stops before Select/Render/
    // Notify. The user reviews Highlights, then explicitly triggers an Automontage.
    runJob(job, settings, broadcastJob, { throughStage: 'score' });
    return job;
  });

  ipcMain.handle('job:automontage', async (_event, jobId, wizard) => {
    const settings = getSettings();
    const jobs = loadJobs();
    const job = jobs.find((j) => j.id === jobId);
    if (!job) throw new Error(`Job ${jobId} not found`);

    runJob(job, settings, broadcastJob, { fromStage: 'select', wizard });
    return job;
  });

  ipcMain.handle('job:highlights', (_event, jobId) => {
    const job = loadJobs().find((j) => j.id === jobId);
    if (!job || !job.outputDir) return { events: null, candidates: null, mediaPath: null };

    const readJson = (filename) => {
      const filePath = path.join(job.outputDir, filename);
      if (!fs.existsSync(filePath)) return null;
      try {
        return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      } catch (err) {
        return null;
      }
    };

    const candidates = readJson('candidates.json');
    const transcript = readJson('transcript.json');
    // Attach a transcript excerpt per moment here (not in score_highlights.py) — score
    // now runs concurrently with transcribe, so transcript.json isn't guaranteed to exist
    // yet at score's own runtime; by the time a job is 'analyzed', both are done.
    if (candidates && transcript) {
      candidates.forEach((c) => {
        const parts = transcript
          .filter((seg) => seg.end >= c.start && seg.start <= c.end)
          .map((seg) => seg.text);
        c.transcript = parts.join(' ').trim();
      });
    }

    return {
      events: readJson('events.json'),
      candidates,
      mediaPath: job.mediaPath,
    };
  });

  ipcMain.handle('job:retry', async (_event, jobId) => {
    const settings = getSettings();
    const jobs = loadJobs();
    const job = jobs.find((j) => j.id === jobId);
    if (!job) throw new Error(`Job ${jobId} not found`);

    const fromStage = firstIncompleteStage(job);
    prepareRetry(job, fromStage);
    upsertJob(job);
    runJob(job, settings, broadcastJob, { fromStage });
    return job;
  });

  ipcMain.handle('job:delete', (_event, jobId) => {
    const job = loadJobs().find((j) => j.id === jobId);
    if (job && (job.status === 'running' || job.status === 'queued')) {
      throw new Error('Can\'t delete a job that\'s still running.');
    }
    return deleteJob(jobId);
  });

  ipcMain.handle('setup:status', () => checkResourcesReady());

  ipcMain.handle('setup:run', async () => {
    const settings = getSettings();
    const requirementsPath = path.join(settings.pipelineDir, 'requirements.txt');
    try {
      await runAutoSetup(requirementsPath, broadcastSetupProgress);
    } catch (err) {
      broadcastSetupProgress({ component: 'setup', status: 'error', message: err.message });
    }
    return checkResourcesReady();
  });

  ipcMain.handle('setup:installTesseract', async () => {
    try {
      await installTesseract(broadcastSetupProgress);
    } catch (err) {
      broadcastSetupProgress({ component: 'tesseract', status: 'error', message: err.message });
    }
    return checkResourcesReady();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
