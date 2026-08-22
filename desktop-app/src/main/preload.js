const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (partial) => ipcRenderer.invoke('settings:set', partial),
  listJobs: () => ipcRenderer.invoke('job:list'),
  submitJob: (url) => ipcRenderer.invoke('job:submit', url),
  retryJob: (jobId) => ipcRenderer.invoke('job:retry', jobId),
  deleteJob: (jobId) => ipcRenderer.invoke('job:delete', jobId),
  runAutomontage: (jobId, wizard) => ipcRenderer.invoke('job:automontage', jobId, wizard),
  getHighlights: (jobId) => ipcRenderer.invoke('job:highlights', jobId),
  getEditorProject: (jobId) => ipcRenderer.invoke('editor:get', jobId),
  saveEditorProject: (project) => ipcRenderer.invoke('editor:save', project),
  exportFromEditor: (projectId, exportSettings) => ipcRenderer.invoke('editor:export', projectId, exportSettings),
  getEditorWaveform: (jobId) => ipcRenderer.invoke('editor:waveform', jobId),
  exportPremiere: (projectId) => ipcRenderer.invoke('editor:exportPremiere', projectId),
  listAutoMontages: () => ipcRenderer.invoke('automontage:list'),
  onMontageProgress: (callback) => {
    const listener = (_event, record) => callback(record);
    ipcRenderer.on('montage:progress', listener);
    return () => ipcRenderer.removeListener('montage:progress', listener);
  },
  windowMinimize: () => ipcRenderer.invoke('window:minimize'),
  windowMaximizeToggle: () => ipcRenderer.invoke('window:maximizeToggle'),
  windowClose: () => ipcRenderer.invoke('window:close'),
  windowIsMaximized: () => ipcRenderer.invoke('window:isMaximized'),
  onWindowState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('window:state', listener);
    return () => ipcRenderer.removeListener('window:state', listener);
  },
  openPath: (targetPath) => ipcRenderer.invoke('shell:openPath', targetPath),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  pickVideoFile: () => ipcRenderer.invoke('dialog:pickVideoFile'),
  onJobProgress: (callback) => {
    const listener = (_event, job) => callback(job);
    ipcRenderer.on('job:progress', listener);
    return () => ipcRenderer.removeListener('job:progress', listener);
  },
  getSetupStatus: () => ipcRenderer.invoke('setup:status'),
  runSetup: () => ipcRenderer.invoke('setup:run'),
  installTesseract: () => ipcRenderer.invoke('setup:installTesseract'),
  onSetupProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('setup:progress', listener);
    return () => ipcRenderer.removeListener('setup:progress', listener);
  },
});
