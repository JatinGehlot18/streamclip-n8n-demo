const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');

const { getSettings, saveSettings } = require('./settingsStore');
const { loadJobs, saveJobs, upsertJob } = require('./jobStore');
const { createJob, runJob } = require('./jobRunner');

let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 980,
    height: 720,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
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

  ipcMain.handle('job:submit', async (_event, url) => {
    const settings = getSettings();
    const job = createJob(url);
    upsertJob(job);
    runJob(job, settings, broadcastJob);
    return job;
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
