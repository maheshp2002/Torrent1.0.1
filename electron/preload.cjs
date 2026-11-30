const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('daylightAPI', {
  getSnapshot: () => ipcRenderer.invoke('torrent:get-snapshot'),
  inspectTorrent: (input) => ipcRenderer.invoke('torrent:inspect', input),
  addTorrent: (input, options) => ipcRenderer.invoke('torrent:add', input, options),
  addTorrentBuffer: (arrayBuffer, fileName, options) =>
    ipcRenderer.invoke('torrent:add-buffer', Array.from(new Uint8Array(arrayBuffer)), fileName, options),
  pauseTorrent: (infoHash) => ipcRenderer.invoke('torrent:pause', infoHash),
  resumeTorrent: (infoHash) => ipcRenderer.invoke('torrent:resume', infoHash),
  pauseAll: () => ipcRenderer.invoke('torrent:pause-all'),
  resumeAll: () => ipcRenderer.invoke('torrent:resume-all'),
  removeTorrent: (infoHash, deleteFiles) => ipcRenderer.invoke('torrent:remove', infoHash, deleteFiles),
  clearCompleted: () => ipcRenderer.invoke('torrent:clear-completed'),
  clearHistory: () => ipcRenderer.invoke('torrent:clear-history'),
  removeHistoryItem: (id) => ipcRenderer.invoke('torrent:remove-history-item', id),
  reannounceTorrent: (infoHash) => ipcRenderer.invoke('torrent:reannounce', infoHash),
  verifyTorrent: (infoHash) => ipcRenderer.invoke('torrent:verify', infoHash),
  addTrackers: (infoHash, trackersList) => ipcRenderer.invoke('torrent:add-trackers', infoHash, trackersList),
  setSequential: (infoHash, enabled) => ipcRenderer.invoke('torrent:set-sequential', infoHash, enabled),
  setFileSelection: (infoHash, fileIndex, selected) =>
    ipcRenderer.invoke('torrent:set-file-selection', infoHash, fileIndex, selected),
  createTorrent: (opts) => ipcRenderer.invoke('torrent:create', opts),
  openFolder: (targetPath) => ipcRenderer.invoke('torrent:open-folder', targetPath),
  openFile: (targetPath) => ipcRenderer.invoke('torrent:open-file', targetPath),
  pickTorrentFiles: () => ipcRenderer.invoke('dialog:pick-torrent-file'),
  pickDownloadFolder: () => ipcRenderer.invoke('dialog:pick-download-folder'),
  pickSeedSource: (mode) => ipcRenderer.invoke('dialog:pick-seed-source', mode),
  updateSettings: (partial) => ipcRenderer.invoke('settings:update', partial),
  readClipboard: () => ipcRenderer.invoke('clipboard:read-text'),
  writeClipboard: (text) => ipcRenderer.invoke('clipboard:write-text', text),
  getPathForFile: (file) => webUtils.getPathForFile(file),

  onStateUpdate: (cb) => {
    const handler = (_event, state) => cb(state);
    ipcRenderer.on('torrent:state', handler);
    return () => ipcRenderer.removeListener('torrent:state', handler);
  },
  onToast: (cb) => {
    const handler = (_event, toast) => cb(toast);
    ipcRenderer.on('app:toast', handler);
    return () => ipcRenderer.removeListener('app:toast', handler);
  }
});
