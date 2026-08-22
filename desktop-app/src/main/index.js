const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

const { getSettings, saveSettings } = require('./settingsStore');
const { loadJobs, saveJobs, upsertJob, deleteJob } = require('./jobStore');
const {
  createJob, runJob, firstIncompleteStage, prepareRetry, createMontageExport, runMontageExport,
  runPythonScript,
} = require('./jobRunner');
const { upsertExport } = require('./montageExportStore');
const { checkResourcesReady, runAutoSetup, installTesseract } = require('./setup');
const dataPaths = require('./dataPaths');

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

function broadcastMontageExport(record) {
  upsertExport(record);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('montage:progress', record);
  }
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (err) {
    return null;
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
  // "Select a recorded video" — an alternate Source input to pasting a VOD URL. The
  // picked path is submitted through the same job:submit as a URL would be; run_pipeline.py's
  // resolve_source() tells the two apart and skips the download stage for a local file.
  ipcMain.handle('dialog:pickVideoFile', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [
        { name: 'Video files', extensions: ['mp4', 'mkv', 'mov', 'flv', 'webm', 'avi', 'ts', 'm4v', 'wmv'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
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
    if (!job || !job.videoId) return { events: null, candidates: null, mediaPath: null };

    const project = readJsonSafe(dataPaths.extractionProjectPath(job.videoId));
    const transcript = readJsonSafe(dataPaths.transcriptPath(job.videoId));
    const candidates = project ? project.candidates : null;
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
      events: project ? project.rawResult : null,
      candidates,
      mediaPath: job.mediaPath,
    };
  });

  ipcMain.handle('editor:get', async (_event, jobId) => {
    const job = loadJobs().find((j) => j.id === jobId);
    if (!job || !job.videoId) return null;

    // 1:1 video_id<->project_id mapping (see common.py's video_editor_project_path) —
    // the auto-generated project for this job's video, written by the select stage.
    let project = readJsonSafe(dataPaths.videoEditorProjectPath(job.videoId));
    if (project) return project;

    // Nothing yet: a job that only finished Analyze (download/transcribe/score) never
    // ran select, since that's normally deferred to the Automontage wizard. Build the
    // EDL on demand here — LLM pick + heuristic pacing, no render — so Editor doesn't
    // require exporting an Automontage first just to get something to edit.
    if (job.status !== 'analyzed' && job.status !== 'done') return null;
    const settings = getSettings();
    const result = await runJob(job, settings, broadcastJob, { onlyStage: 'select' });
    if (result.status === 'error') {
      throw new Error(result.error || 'Could not build the editor project (select stage failed).');
    }
    project = readJsonSafe(dataPaths.videoEditorProjectPath(job.videoId));
    return project;
  });

  ipcMain.handle('editor:save', (_event, project) => {
    if (!project || !project.projectId) throw new Error('editor:save requires a project with a projectId');
    project.updatedAt = new Date().toISOString();
    fs.writeFileSync(dataPaths.videoEditorProjectPath(project.projectId), JSON.stringify(project, null, 2));
    return project;
  });

  ipcMain.handle('editor:waveform', (_event, jobId) => {
    const job = loadJobs().find((j) => j.id === jobId);
    if (!job || !job.videoId) return null;
    const project = readJsonSafe(dataPaths.extractionProjectPath(job.videoId));
    return (project && project.rawResult && project.rawResult.loudnessData) || null;
  });

  ipcMain.handle('editor:export', async (_event, projectId, exportSettings = {}) => {
    const project = readJsonSafe(dataPaths.videoEditorProjectPath(projectId));
    if (!project) throw new Error(`Video editor project ${projectId} not found`);

    const settings = getSettings();
    const orientation = exportSettings.orientation || project.state.format || 'horizontal';
    const record = createMontageExport(projectId, project.videoId, orientation);
    broadcastMontageExport(record);
    runMontageExport(record, settings, broadcastMontageExport);
    return record;
  });

  ipcMain.handle('editor:exportPremiere', async (_event, projectId) => {
    const project = readJsonSafe(dataPaths.videoEditorProjectPath(projectId));
    if (!project) throw new Error(`Video editor project ${projectId} not found`);

    const settings = getSettings();
    // .xml, not .fcpxml — this is FCP7 XMEML (Premiere's actual native "Final Cut Pro
    // XML" import format), not modern FCPXML. See export_premiere_xml.py's docstring.
    const fileName = `${projectId}.xml`;
    const outputPath = path.join(dataPaths.dataDir(), 'Premiere Exports', fileName);
    const result = await runPythonScript(settings, 'export_premiere_xml.py', [projectId, outputPath]);
    return { folder: path.dirname(result.output_path), fileName, filePath: result.output_path };
  });

  ipcMain.handle('automontage:list', () => {
    const dir = dataPaths.automontageConfigsDir();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const config = readJsonSafe(path.join(dir, f));
        if (!config) return null;
        const stat = fs.statSync(path.join(dir, f));
        return {
          exportId: config.exportId,
          videoId: config.videoId,
          title: config.title || '',
          format: config.format,
          outputPath: config.outputPath,
          createdAt: stat.mtime.toISOString(),
        };
      })
      .filter(Boolean)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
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
