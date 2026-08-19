const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (partial) => ipcRenderer.invoke('settings:set', partial),
  listJobs: () => ipcRenderer.invoke('job:list'),
  submitJob: (url) => ipcRenderer.invoke('job:submit', url),
  openPath: (targetPath) => ipcRenderer.invoke('shell:openPath', targetPath),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  onJobProgress: (callback) => {
    const listener = (_event, job) => callback(job);
    ipcRenderer.on('job:progress', listener);
    return () => ipcRenderer.removeListener('job:progress', listener);
  },
});
