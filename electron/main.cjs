const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, clipboard, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');

let mainWindow = null;
let tray = null;
let engine = null;
let allowCloseWindow = false;
let didShutdown = false;

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    handleArgvTorrents(argv);
  });
}

function handleArgvTorrents(argv) {
  if (!engine || !Array.isArray(argv)) return;
  for (const arg of argv) {
    if (!arg || arg.startsWith('-')) continue;
    if (/^magnet:/i.test(arg) || (/\.torrent$/i.test(arg) && fs.existsSync(arg))) {
      engine.addTorrent(arg).catch((err) => {
        sendToast('error', err.message || 'Failed to add torrent from argument');
      });
    }
  }
}

function sendToast(type, message) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:toast', { type, message });
  }
}

function createWindow() {
  const iconPath = path.join(__dirname, '..', 'download_icon.png');
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#0b0f17',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    title: 'DayLight Torrent',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0e1420',
      symbolColor: '#cbd5e1',
      height: 40
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'src', 'index.html'));

  mainWindow.on('close', (event) => {
    if (!allowCloseWindow && engine?.settings?.minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function createTray() {
  try {
    const iconPath = path.join(__dirname, '..', 'download_icon.png');
    const icon = fs.existsSync(iconPath)
      ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
      : nativeImage.createEmpty();

    tray = new Tray(icon);
    tray.setToolTip('DayLight Torrent');

    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Open DayLight Torrent',
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          }
        }
      },
      { type: 'separator' },
      {
        label: 'Resume All',
        click: () => engine?.resumeAll()
      },
      {
        label: 'Pause All',
        click: () => engine?.pauseAll()
      },
      { type: 'separator' },
      {
        label: 'Quit DayLight Torrent',
        click: () => {
          allowCloseWindow = true;
          app.quit();
        }
      }
    ]);

    tray.setContextMenu(contextMenu);
    tray.on('click', () => {
      if (mainWindow) {
        if (mainWindow.isVisible()) {
          mainWindow.focus();
        } else {
          mainWindow.show();
          mainWindow.focus();
        }
      }
    });
  } catch (err) {
    console.warn('Tray unavailable:', err?.message || err);
    tray = null;
  }
}

function applyAutoStart(enabled) {
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      args: [path.resolve(__dirname, '..')]
    });
  } catch (err) {
    console.error('Failed to update login item settings:', err);
  }
}

function registerIpc() {
  ipcMain.handle('torrent:get-snapshot', () => {
    return engine.getSnapshot();
  });

  ipcMain.handle('torrent:inspect', async (_event, input) => {
    const { resolveTorrentInput } = await import('./trackers.mjs');
    const parseTorrentMod = await import('parse-torrent');
    const parseTorrent = parseTorrentMod.default;
    const lines = String(input || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const results = [];
    for (const line of lines) {
      const resolved = await resolveTorrentInput(line);
      const parsed = await parseTorrent(resolved.torrentInput);
      results.push({
        sourceType: resolved.sourceType,
        sourceLabel: resolved.fileName,
        infoHash: parsed.infoHash,
        name: parsed.name || resolved.fileName || parsed.infoHash,
        totalSize: parsed.length || 0,
        files: Array.isArray(parsed.files)
          ? parsed.files.map((f, index) => ({
              index,
              name: f.name,
              path: f.path,
              length: f.length
            }))
          : []
      });
    }
    return results;
  });

  ipcMain.handle('torrent:add', async (_event, input, options) => {
    return await engine.addTorrent(input, options);
  });

  ipcMain.handle('torrent:add-buffer', async (_event, byteArray, fileName, options) => {
    const buf = Buffer.from(byteArray);
    return await engine.addTorrent(buf, { ...(options || {}), fileName });
  });

  ipcMain.handle('torrent:pause', async (_event, infoHash) => {
    await engine.pauseTorrent(infoHash);
  });

  ipcMain.handle('torrent:resume', async (_event, infoHash) => {
    await engine.resumeTorrent(infoHash);
  });

  ipcMain.handle('torrent:pause-all', async () => {
    await engine.pauseAll();
  });

  ipcMain.handle('torrent:resume-all', async () => {
    await engine.resumeAll();
  });

  ipcMain.handle('torrent:remove', async (_event, infoHash, deleteFiles) => {
    await engine.removeTorrent(infoHash, { deleteFiles: Boolean(deleteFiles) });
  });

  ipcMain.handle('torrent:clear-completed', async () => {
    await engine.clearCompleted();
  });

  ipcMain.handle('torrent:clear-history', () => {
    engine.clearHistory();
  });

  ipcMain.handle('torrent:remove-history-item', (_event, id) => {
    engine.removeHistoryItem(id);
  });

  ipcMain.handle('torrent:reannounce', (_event, infoHash) => {
    const ok = engine.reannounceTorrent(infoHash);
    if (ok) sendToast('info', 'Re-announced to trackers & DHT to boost peer discovery.');
    return ok;
  });

  ipcMain.handle('torrent:verify', async (_event, infoHash) => {
    await engine.verifyTorrent(infoHash);
    sendToast('info', 'File integrity verification finished.');
  });

  ipcMain.handle('torrent:add-trackers', (_event, infoHash, trackersList) => {
    const arr = Array.isArray(trackersList)
      ? trackersList
      : String(trackersList || '').split(/\r?\n/);
    engine.addCustomTrackers(infoHash, arr);
    sendToast('success', 'Trackers updated & re-announced.');
  });

  ipcMain.handle('torrent:set-sequential', (_event, infoHash, enabled) => {
    engine.setSequential(infoHash, enabled);
  });

  ipcMain.handle('torrent:set-file-selection', (_event, infoHash, fileIndex, selected) => {
    engine.setFileSelection(infoHash, fileIndex, selected);
  });

  ipcMain.handle('torrent:create', async (_event, opts) => {
    const first = Array.isArray(opts?.sourcePath) ? opts.sourcePath[0] : opts?.sourcePath;
    const saveRes = await dialog.showSaveDialog(mainWindow, {
      title: 'Save .torrent File (Optional)',
      defaultPath: `${opts?.name || path.basename(first || 'created')}.torrent`,
      filters: [{ name: 'Torrent File', extensions: ['torrent'] }]
    });
    const saveTorrentTo = saveRes.canceled ? null : saveRes.filePath;
    return await engine.createAndSeedTorrent(opts.sourcePath, {
      name: opts.name,
      saveTorrentTo
    });
  });

  ipcMain.handle('torrent:open-folder', async (_event, targetPath) => {
    if (!targetPath) return;
    if (fs.existsSync(targetPath)) {
      const stat = fs.statSync(targetPath);
      if (stat.isDirectory()) {
        await shell.openPath(targetPath);
      } else {
        shell.showItemInFolder(targetPath);
      }
    } else {
      const parent = path.dirname(targetPath);
      if (fs.existsSync(parent)) {
        await shell.openPath(parent);
      }
    }
  });

  ipcMain.handle('torrent:open-file', async (_event, targetPath) => {
    if (!targetPath || !fs.existsSync(targetPath)) {
      sendToast('error', 'File is not available on disk yet.');
      return;
    }
    await shell.openPath(targetPath);
  });

  ipcMain.handle('dialog:pick-torrent-file', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Select .torrent File(s)',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Torrent Files', extensions: ['torrent'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });
    if (result.canceled) return [];
    return result.filePaths;
  });

  ipcMain.handle('dialog:pick-download-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose Download Folder',
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('dialog:pick-seed-source', async (_event, mode) => {
    const props = mode === 'folder' ? ['openDirectory'] : ['openFile', 'multiSelections'];
    const result = await dialog.showOpenDialog(mainWindow, {
      title: mode === 'folder' ? 'Choose Folder to Share' : 'Choose File(s) to Share',
      properties: props
    });
    if (result.canceled || !result.filePaths.length) return null;
    return mode === 'folder' ? result.filePaths[0] : result.filePaths;
  });

  ipcMain.handle('settings:update', async (_event, partial) => {
    const prevAutoStart = engine.settings.autoStartOnBoot;
    const updated = await engine.updateSettings(partial);
    if (prevAutoStart !== updated.autoStartOnBoot) {
      applyAutoStart(updated.autoStartOnBoot);
    }
    return updated;
  });

  ipcMain.handle('clipboard:read-text', () => {
    return clipboard.readText() || '';
  });

  ipcMain.handle('clipboard:write-text', (_event, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });
}

app.whenReady().then(async () => {
  const { TorrentEngine } = await import('./torrentEngine.mjs');
  const defaultDownloadPath = path.join(app.getPath('downloads'), 'DayLight Torrents');
  fs.mkdirSync(defaultDownloadPath, { recursive: true });

  engine = new TorrentEngine({
    userDataPath: app.getPath('userData'),
    defaultDownloadPath
  });

  engine.on('snapshot', (snapshot) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('torrent:state', snapshot);
    }
  });

  engine.on('torrent-completed', (rec) => {
    sendToast('success', `Download completed: ${rec.name}`);
  });

  registerIpc();
  createWindow();
  createTray();

  await engine.init();
  handleArgvTorrents(process.argv);

  if (process.argv.includes('--smoke-test')) {
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        const result = await mainWindow.webContents.executeJavaScript(`
          (async () => {
            const snap = await window.daylightAPI.getSnapshot();
            return {
              title: document.title,
              hasAPI: Boolean(window.daylightAPI),
              torrentsCount: Array.isArray(snap.torrents) ? snap.torrents.length : -1,
              navItems: document.querySelectorAll('.nav-item').length,
              quickInput: Boolean(document.getElementById('quick-link-input'))
            };
          })()
        `);
        console.log('SMOKE_TEST_OK', JSON.stringify(result));
        allowCloseWindow = true;
        app.quit();
      } catch (err) {
        console.error('SMOKE_TEST_FAILED', err);
        allowCloseWindow = true;
        app.exit(1);
      }
    });
  }
});

app.on('before-quit', async (event) => {
  if (didShutdown) return;
  event.preventDefault();
  allowCloseWindow = true;
  didShutdown = true;
  if (tray) {
    tray.destroy();
    tray = null;
  }
  if (engine) {
    await engine.shutdown();
  }
  app.quit();
});

app.on('window-all-closed', () => {
  if (!engine?.settings?.minimizeToTray && process.platform !== 'darwin') {
    app.quit();
  }
});
