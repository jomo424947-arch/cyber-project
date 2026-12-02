const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  isPackaged: () => ipcRenderer.invoke('is-packaged'),
  getMachineId: () => ipcRenderer.invoke('get-machine-id'),
  isOfflineEditionSync: () => ipcRenderer.sendSync('is-offline-edition-sync'),
  getServerUrlSync: () => ipcRenderer.sendSync('get-server-url-sync'),

  // LAN Host / Client management & Auto-Discovery
  getNetworkConfig: () => ipcRenderer.invoke('get-network-config'),
  updateNetworkConfig: (patch, opts) => ipcRenderer.invoke('update-network-config', patch, opts),
  discoverLanHosts: () => ipcRenderer.invoke('discover-lan-hosts'),
  probeLanHost: (url) => ipcRenderer.invoke('probe-lan-host', url),
  getLanIps: () => ipcRenderer.invoke('get-lan-ips'),
  relaunchApp: () => ipcRenderer.invoke('relaunch-app'),

  // Auto LAN Mirror Backup (Secondary PCs) & Disaster Recovery
  syncMirrorBackup: (authToken) => ipcRenderer.invoke('sync-mirror-backup', authToken),
  listMirrorBackups: () => ipcRenderer.invoke('list-mirror-backups'),
  promoteMirrorToHost: () => ipcRenderer.invoke('promote-mirror-to-host'),
  openBackupsFolder: () => ipcRenderer.invoke('open-backups-folder'),

  // Listen for seamless host IP auto-follow reconnections on LAN
  onLanHostReconnected: (callback) => {
    const handler = (_event, info) => callback(info);
    ipcRenderer.on('lan-host-reconnected', handler);
    return () => ipcRenderer.removeListener('lan-host-reconnected', handler);
  },

  // Auto-updater (Standard Edition only — disabled in Offline Edition)
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  quitAndInstall: () => ipcRenderer.invoke('quit-and-install'),
  onUpdateAvailable: (callback) => {
    const handler = (_event, info) => callback(info);
    ipcRenderer.on('update-available', handler);
    return () => ipcRenderer.removeListener('update-available', handler);
  },
  onUpdateDownloaded: (callback) => {
    const handler = (_event, info) => callback(info);
    ipcRenderer.on('update-downloaded', handler);
    return () => ipcRenderer.removeListener('update-downloaded', handler);
  },
  onDownloadProgress: (callback) => {
    const handler = (_event, progress) => callback(progress);
    ipcRenderer.on('update-download-progress', handler);
    return () => ipcRenderer.removeListener('update-download-progress', handler);
  },
});
