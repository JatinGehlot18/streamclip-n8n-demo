const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (partial) => ipcRenderer.invoke('settings:set', partial),
  listJobs: () => ipcRenderer.invoke('job:list'),
  submitJob: (url) => ipcRenderer.invoke('job:submit', url),
  retryJob: (jobId) => ipcRenderer.invoke('job:retry', jobId),
  deleteJob: (jobId) => ipcRenderer.invoke('job:delete', jobId),
  openPath: (targetPath) => ipcRenderer.invoke('shell:openPath', targetPath),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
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
