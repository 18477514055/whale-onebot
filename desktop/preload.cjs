const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('whaleDesktop', {
  isElectron: true,
  platform: process.platform,
  openDeviceWindow: (peerId, title) => ipcRenderer.invoke('whale:open-device-window', { peerId, title }),
  openVerifyWindow: (verifyUrl) => ipcRenderer.invoke('whale:open-verify-window', verifyUrl),
  focusMainWindow: () => ipcRenderer.invoke('whale:focus-main-window'),
  getDesktopInfo: () => ipcRenderer.invoke('whale:get-desktop-info')
});
