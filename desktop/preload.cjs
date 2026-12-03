const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('whaleDesktop', {
  isElectron: true,
  platform: process.platform,
  openVerifyWindow: (verifyUrl) => ipcRenderer.invoke('whale:open-verify-window', verifyUrl),
  focusMainWindow: () => ipcRenderer.invoke('whale:focus-main-window'),
  getDesktopInfo: () => ipcRenderer.invoke('whale:get-desktop-info'),
  getDesktopSettings: () => ipcRenderer.invoke('whale:get-desktop-settings'),
  setDesktopSettings: (patch) => ipcRenderer.invoke('whale:set-desktop-settings', patch),
  openDataDir: () => ipcRenderer.invoke('whale:open-data-dir'),
  openExternal: (url) => ipcRenderer.invoke('whale:open-external', url),
  exportDesktopLogs: () => ipcRenderer.invoke('whale:export-desktop-logs'),
  quitApp: () => ipcRenderer.invoke('whale:quit-app'),
  onNavigate: (handler) => {
    if (typeof handler !== 'function') return () => {};
    const wrapped = (_ev, payload) => handler(payload);
    ipcRenderer.on('whale:navigate', wrapped);
    return () => ipcRenderer.removeListener('whale:navigate', wrapped);
  }
});
