'use strict';

const api = window.daylightAPI;

const state = {
  snapshot: {
    torrents: [],
    history: [],
    settings: {},
    stats: {
      downloadSpeed: 0,
      uploadSpeed: 0,
      totalPeers: 0,
      activeCount: 0
    }
  },
  currentView: 'all', // all | downloading | completed | paused | seeding | history | settings
  searchQuery: '',
  historySearch: '',
  sortBy: 'newest',
  selectedInfoHash: null,
  inspectorTab: 'overview',
  pendingRemoveHash: null,
  settingsDirty: false,
  speedHistoryDown: new Array(40).fill(0),
  speedHistoryUp: new Array(40).fill(0)
};

// ---------- Formatting Helpers ----------
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const val = n / Math.pow(1024, idx);
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

function formatSpeed(bps) {
  return `${formatBytes(bps)}/s`;
}

function formatEta(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return `${h}h ${rm}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

function formatDate(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

function joinPath(base, rel) {
  if (!base) return rel || '';
  if (!rel) return base;
  const sep = base.includes('\\') ? '\\' : '/';
  const normalizedRel = rel.replace(/[\\/]+/g, sep);
  return base.endsWith(sep) ? `${base}${normalizedRel}` : `${base}${sep}${normalizedRel}`;
}

function showToast(type, message) {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type || 'info'}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 4200);
}

// ---------- Sparkline ----------
function updateSparkline(downSpeed, upSpeed) {
  state.speedHistoryDown.push(downSpeed || 0);
  state.speedHistoryDown.shift();
  state.speedHistoryUp.push(upSpeed || 0);
  state.speedHistoryUp.shift();

  const maxVal = Math.max(1024, ...state.speedHistoryDown, ...state.speedHistoryUp);
  document.getElementById('spark-peak').textContent = `Peak: ${formatSpeed(maxVal)}`;

  const width = 200;
  const height = 56;
  const padY = 4;

  const toPoints = (arr) =>
    arr.map((v, i) => {
      const x = (i / (arr.length - 1)) * width;
      const y = height - padY - ((v / maxVal) * (height - padY * 2));
      return [x, y];
    });

  const downPts = toPoints(state.speedHistoryDown);
  const upPts = toPoints(state.speedHistoryUp);

  const linePath = (pts) => pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
  const downLine = linePath(downPts);
  const downArea = `${downLine} L${width},${height} L0,${height} Z`;

  document.getElementById('spark-down-line').setAttribute('d', downLine);
  document.getElementById('spark-down-area').setAttribute('d', downArea);
  document.getElementById('spark-up-line').setAttribute('d', linePath(upPts));
}

// ---------- Rendering ----------
function getFilteredTorrents() {
  const list = state.snapshot.torrents || [];
  const q = state.searchQuery.trim().toLowerCase();

  const filtered = list.filter((t) => {
    if (state.currentView === 'downloading' && !['downloading', 'checking', 'queued'].includes(t.status)) {
      return false;
    }
    if (state.currentView === 'completed' && !['completed', 'seeding'].includes(t.status)) {
      return false;
    }
    if (state.currentView === 'paused' && t.status !== 'paused') {
      return false;
    }
    if (state.currentView === 'seeding' && t.status !== 'seeding') {
      return false;
    }
    if (q) {
      const matchName = (t.name || '').toLowerCase().includes(q);
      const matchHash = (t.infoHash || '').toLowerCase().includes(q);
      if (!matchName && !matchHash) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    switch (state.sortBy) {
      case 'name':
        return (a.name || '').localeCompare(b.name || '');
      case 'progress':
        return (b.progress || 0) - (a.progress || 0);
      case 'speed':
        return (b.downloadSpeed || 0) - (a.downloadSpeed || 0);
      case 'size':
        return (b.totalSize || 0) - (a.totalSize || 0);
      case 'newest':
      default:
        return (b.addedAt || 0) - (a.addedAt || 0);
    }
  });

  return filtered;
}

function renderSidebarBadges() {
  const torrents = state.snapshot.torrents || [];
  const history = state.snapshot.history || [];

  const counts = {
    all: torrents.length,
    downloading: torrents.filter(t => ['downloading', 'checking', 'queued'].includes(t.status)).length,
    completed: torrents.filter(t => ['completed', 'seeding'].includes(t.status)).length,
    paused: torrents.filter(t => t.status === 'paused').length,
    seeding: torrents.filter(t => t.status === 'seeding').length,
    history: history.length
  };

  for (const [k, v] of Object.entries(counts)) {
    const el = document.getElementById(`badge-${k}`);
    if (el) el.textContent = String(v);
  }
}

function renderGlobalTelemetry() {
  const stats = state.snapshot.stats || state.snapshot.globalStats || {};
  const dl = stats.downloadSpeed || 0;
  const ul = stats.uploadSpeed || 0;
  document.getElementById('global-down-speed').textContent = formatSpeed(dl);
  document.getElementById('global-up-speed').textContent = formatSpeed(ul);
  document.getElementById('global-peers').textContent = String(stats.totalPeers || 0);
  document.getElementById('global-active').textContent = String(stats.activeCount || 0);
  updateSparkline(dl, ul);
}

function renderTorrentsList() {
  const container = document.getElementById('torrent-list');
  const emptyEl = document.getElementById('empty-torrents');
  const items = getFilteredTorrents();

  if (items.length === 0) {
    container.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  container.innerHTML = items.map((t) => {
    const pct = Math.min(100, Math.max(0, (t.progress || 0) * 100));
    const pctStr = `${pct.toFixed(1)}%`;
    const isPausedOrErr = t.status === 'paused' || t.status === 'error' || t.status === 'completed';
    const isSelected = state.selectedInfoHash === t.infoHash;
    const ratio = t.totalSize > 0 ? ((t.uploaded || 0) / t.totalSize).toFixed(2) : '0.00';

    return `
      <div class="torrent-card ${isSelected ? 'selected' : ''}" data-hash="${escapeHtml(t.infoHash)}">
        <div class="tc-top">
          <div class="tc-title-wrap">
            <span class="status-pill status-${escapeHtml(t.status)}">${escapeHtml(t.status)}</span>
            <span class="tc-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>
            <span class="source-tag">${escapeHtml(t.sourceType || 'magnet')}</span>
          </div>
          <div class="tc-actions">
            ${isPausedOrErr
              ? `<button class="tc-btn" data-action="resume" data-hash="${escapeHtml(t.infoHash)}" title="Resume">▶ Resume</button>`
              : `<button class="tc-btn" data-action="pause" data-hash="${escapeHtml(t.infoHash)}" title="Pause">⏸ Pause</button>`
            }
            ${t.status === 'downloading'
              ? `<button class="tc-btn" data-action="boost" data-hash="${escapeHtml(t.infoHash)}" title="Re-announce & Boost Peers">⚡ Boost</button>`
              : ''
            }
            <button class="tc-btn" data-action="folder" data-hash="${escapeHtml(t.infoHash)}" title="Open Download Folder">📁 Folder</button>
            <button class="tc-btn danger" data-action="remove" data-hash="${escapeHtml(t.infoHash)}" title="Remove">✕</button>
          </div>
        </div>

        <div class="tc-progress-row">
          <div class="progress-track">
            <div class="progress-fill ${escapeHtml(t.status)}" style="width: ${pct.toFixed(2)}%"></div>
          </div>
          <div class="progress-pct">${pctStr}</div>
        </div>

        <div class="tc-meta">
          <span>Size: <strong>${formatBytes(t.downloaded)} / ${formatBytes(t.totalSize)}</strong></span>
          <span>↓ <strong>${formatSpeed(t.downloadSpeed)}</strong></span>
          <span>↑ <strong>${formatSpeed(t.uploadSpeed)}</strong></span>
          <span>Peers: <strong>${t.numPeers || 0}</strong></span>
          <span>ETA: <strong>${t.status === 'downloading' ? formatEta(t.timeRemaining) : '—'}</strong></span>
          <span>Ratio: <strong>${ratio}</strong></span>
        </div>
      </div>
    `;
  }).join('');
}

function renderHistory() {
  const container = document.getElementById('history-list');
  const emptyEl = document.getElementById('empty-history');
  const q = state.historySearch.trim().toLowerCase();
  const list = (state.snapshot.history || []).filter((h) => {
    if (!q) return true;
    return (h.name || '').toLowerCase().includes(q) ||
      (h.infoHash || '').toLowerCase().includes(q) ||
      (h.eventType || '').toLowerCase().includes(q);
  });

  if (list.length === 0) {
    container.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  container.innerHTML = list.map((h) => `
    <div class="history-row">
      <div class="history-left">
        <span class="status-pill status-${h.eventType === 'completed' ? 'completed' : h.eventType === 'error' ? 'error' : h.eventType === 'paused' ? 'paused' : 'downloading'}">
          ${escapeHtml(h.eventType)}
        </span>
        <span class="history-name" title="${escapeHtml(h.name)}">${escapeHtml(h.name)}</span>
      </div>
      <div class="history-meta">
        <span>${formatBytes(h.totalSize)}</span>
        <span>${formatDate(h.timestamp)}</span>
      </div>
      <div class="tc-actions">
        ${h.magnetURI ? `<button class="tc-btn" data-hist-action="redownload" data-magnet="${escapeHtml(h.magnetURI)}">↻ Download</button>` : ''}
        ${h.downloadPath ? `<button class="tc-btn" data-hist-action="folder" data-path="${escapeHtml(h.downloadPath)}">📁 Folder</button>` : ''}
        <button class="tc-btn danger" data-hist-action="delete" data-id="${escapeHtml(h.id)}">✕</button>
      </div>
    </div>
  `).join('');
}

function renderInspector() {
  const drawer = document.getElementById('inspector');
  if (!state.selectedInfoHash || state.currentView === 'history' || state.currentView === 'settings') {
    drawer.classList.add('hidden');
    return;
  }

  const t = (state.snapshot.torrents || []).find(item => item.infoHash === state.selectedInfoHash);
  if (!t) {
    state.selectedInfoHash = null;
    drawer.classList.add('hidden');
    return;
  }

  drawer.classList.remove('hidden');
  document.getElementById('insp-name').textContent = t.name;
  const hashEl = document.getElementById('insp-hash');
  hashEl.textContent = t.infoHash;

  const files = t.files || [];
  const trackers = t.trackers || [];
  document.getElementById('insp-files-count').textContent = String(files.length);
  document.getElementById('insp-trackers-count').textContent = String(trackers.length);

  // Overview
  document.getElementById('ov-status').textContent = t.status.toUpperCase();
  document.getElementById('ov-size').textContent = formatBytes(t.totalSize);
  document.getElementById('ov-downloaded').textContent = formatBytes(t.downloaded);
  document.getElementById('ov-uploaded').textContent = formatBytes(t.uploaded);
  document.getElementById('ov-ratio').textContent = t.totalSize > 0 ? (t.uploaded / t.totalSize).toFixed(2) : '0.00';
  document.getElementById('ov-peers').textContent = String(t.numPeers || 0);
  document.getElementById('ov-added').textContent = formatDate(t.addedAt);
  const ovPath = document.getElementById('ov-path');
  ovPath.textContent = t.downloadPath || '—';
  ovPath.title = t.downloadPath || '';
  document.getElementById('ov-sequential').checked = Boolean(t.sequential);

  const errBanner = document.getElementById('ov-error-banner');
  if (t.lastError) {
    errBanner.textContent = `Error: ${t.lastError}`;
    errBanner.classList.remove('hidden');
  } else {
    errBanner.classList.add('hidden');
  }

  // Files tab
  const filesListEl = document.getElementById('insp-files-list');
  if (files.length === 0) {
    filesListEl.innerHTML = `<div class="muted">Waiting for torrent metadata to list files...</div>`;
  } else {
    filesListEl.innerHTML = files.map((f) => {
      const fpct = Math.min(100, Math.max(0, (f.progress || 0) * 100));
      const fullPath = joinPath(t.downloadPath, f.path || f.name);
      return `
        <div class="file-row">
          <input type="checkbox" class="file-select-cb" data-hash="${escapeHtml(t.infoHash)}" data-index="${f.index}" ${f.selected !== false ? 'checked' : ''} />
          <span class="file-name" title="${escapeHtml(f.path || f.name)}">${escapeHtml(f.path || f.name)}</span>
          <span class="muted">${formatBytes(f.length)}</span>
          <div class="progress-track">
            <div class="progress-fill ${fpct >= 100 ? 'completed' : ''}" style="width:${fpct.toFixed(1)}%"></div>
          </div>
          <button class="tc-btn" data-file-open="${escapeHtml(fullPath)}">Open</button>
        </div>
      `;
    }).join('');
  }

  // Trackers tab
  const trackersListEl = document.getElementById('insp-trackers-list');
  if (trackers.length === 0) {
    trackersListEl.innerHTML = `<div class="muted">No trackers listed (using DHT/PEX).</div>`;
  } else {
    trackersListEl.innerHTML = trackers.map(tr => `<div class="tracker-row" title="${escapeHtml(tr)}">${escapeHtml(tr)}</div>`).join('');
  }
}

function populateSettingsForm(force = false) {
  if (state.settingsDirty && !force) return;
  const s = state.snapshot.settings || {};
  document.getElementById('set-download-path').value = s.downloadPath || '';
  document.getElementById('set-autostart').checked = Boolean(s.autoStartOnBoot);
  document.getElementById('set-minimize-tray').checked = s.minimizeToTray !== false;
  document.getElementById('set-max-conns').value = s.maxConns || 150;
  document.getElementById('val-max-conns').textContent = String(s.maxConns || 150);
  document.getElementById('set-max-active').value = s.maxActiveDownloads || 5;
  document.getElementById('set-seed-ratio').value = s.seedRatioLimit ?? 0;
  document.getElementById('set-dl-limit').value = s.downloadLimitKB ?? 0;
  document.getElementById('set-ul-limit').value = s.uploadLimitKB ?? 0;
  document.getElementById('set-extra-trackers').checked = s.extraTrackersEnabled !== false;
  document.getElementById('set-seed-complete').checked = s.seedAfterComplete !== false;
  document.getElementById('set-sequential-default').checked = Boolean(s.sequentialByDefault);
}

function renderAll() {
  renderGlobalTelemetry();
  renderSidebarBadges();
  if (state.currentView === 'history') {
    renderHistory();
  } else if (state.currentView === 'settings') {
    populateSettingsForm(false);
  } else {
    renderTorrentsList();
  }
  renderInspector();
}

// ---------- Navigation ----------
function switchView(view) {
  state.currentView = view;
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });

  const isTransfers = !['history', 'settings'].includes(view);
  document.getElementById('view-transfers').classList.toggle('active', isTransfers);
  document.getElementById('view-history').classList.toggle('active', view === 'history');
  document.getElementById('view-settings').classList.toggle('active', view === 'settings');
  document.getElementById('transfers-toolbar').classList.toggle('hidden', !isTransfers);

  if (view === 'settings') {
    populateSettingsForm(true);
    state.settingsDirty = false;
  }
  renderAll();
}

// ---------- Actions ----------
async function handleQuickAdd() {
  const inputEl = document.getElementById('quick-link-input');
  const val = inputEl.value.trim();
  if (!val) {
    showToast('info', 'Paste a magnet link, .torrent URL, info hash, or file path first.');
    inputEl.focus();
    return;
  }
  try {
    await api.addTorrent(val, {});
    inputEl.value = '';
    if (['history', 'settings'].includes(state.currentView)) {
      switchView('all');
    }
    showToast('success', 'Torrent added to queue.');
  } catch (err) {
    showToast('error', err.message || 'Could not add torrent.');
  }
}

async function handlePickTorrentFiles() {
  try {
    const filePaths = await api.pickTorrentFiles();
    if (!filePaths || filePaths.length === 0) return;
    for (const fp of filePaths) {
      await api.addTorrent(fp, {});
    }
    showToast('success', `Added ${filePaths.length} .torrent file(s).`);
  } catch (err) {
    showToast('error', err.message || 'Failed to open .torrent file.');
  }
}

function openModal(id) {
  document.getElementById(id).classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
}

// ---------- Event Listeners ----------
function bindEvents() {
  // Sidebar navigation
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // Quick Add
  document.getElementById('btn-quick-add').addEventListener('click', handleQuickAdd);
  document.getElementById('quick-link-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleQuickAdd();
  });

  document.getElementById('btn-paste').addEventListener('click', async () => {
    const text = await api.readClipboard();
    if (text) {
      document.getElementById('quick-link-input').value = text.trim();
    }
  });

  document.getElementById('btn-open-file').addEventListener('click', handlePickTorrentFiles);

  // Advanced Add Modal
  document.getElementById('btn-advanced-add').addEventListener('click', () => {
    document.getElementById('adv-input').value = document.getElementById('quick-link-input').value.trim();
    document.getElementById('adv-save-path').value = state.snapshot.settings?.downloadPath || '';
    document.getElementById('adv-sequential').checked = Boolean(state.snapshot.settings?.sequentialByDefault);
    document.getElementById('adv-paused').checked = false;
    document.getElementById('adv-preview-box').classList.add('hidden');
    openModal('modal-add');
  });

  document.getElementById('adv-browse-path').addEventListener('click', async () => {
    const folder = await api.pickDownloadFolder();
    if (folder) document.getElementById('adv-save-path').value = folder;
  });

  document.getElementById('adv-inspect-btn').addEventListener('click', async () => {
    const input = document.getElementById('adv-input').value.trim();
    if (!input) return;
    const previewBox = document.getElementById('adv-preview-box');
    previewBox.classList.remove('hidden');
    previewBox.innerHTML = 'Inspecting torrent metadata...';
    try {
      const items = await api.inspectTorrent(input);
      previewBox.innerHTML = items.map(it => {
        const fileSummary = it.files.length > 0
          ? it.files.map(f => `<div>• ${escapeHtml(f.path || f.name)} (${formatBytes(f.length)})</div>`).join('')
          : '<div class="muted">Magnet metadata will load from peers once started.</div>';
        return `<div style="margin-bottom:8px;"><strong>${escapeHtml(it.name)}</strong> (${formatBytes(it.totalSize)})</div>${fileSummary}`;
      }).join('');
    } catch (err) {
      previewBox.innerHTML = `<span style="color:#f87171">${escapeHtml(err.message)}</span>`;
    }
  });

  document.getElementById('adv-confirm-btn').addEventListener('click', async () => {
    const input = document.getElementById('adv-input').value.trim();
    if (!input) {
      showToast('error', 'Please enter a torrent source.');
      return;
    }
    try {
      await api.addTorrent(input, {
        downloadPath: document.getElementById('adv-save-path').value || undefined,
        sequential: document.getElementById('adv-sequential').checked,
        startPaused: document.getElementById('adv-paused').checked
      });
      document.getElementById('quick-link-input').value = '';
      closeModal('modal-add');
      showToast('success', 'Torrent added.');
    } catch (err) {
      showToast('error', err.message || 'Failed to add torrent.');
    }
  });

  // Search & Sort
  document.getElementById('search-input').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderTorrentsList();
  });

  document.getElementById('sort-select').addEventListener('change', (e) => {
    state.sortBy = e.target.value;
    renderTorrentsList();
  });

  // Bulk actions
  document.getElementById('btn-create-torrent').addEventListener('click', async () => {
    try {
      const picked = await api.pickSeedSource('file');
      if (!picked || (Array.isArray(picked) && picked.length === 0)) return;
      const created = await api.createTorrent({ sourcePath: picked });
      if (created?.infoHash) {
        state.selectedInfoHash = created.infoHash;
        showToast('success', `Created & seeding: ${created.name}`);
      }
    } catch (err) {
      showToast('error', err.message || 'Failed to create torrent.');
    }
  });
  document.getElementById('btn-resume-all').addEventListener('click', () => api.resumeAll());
  document.getElementById('btn-pause-all').addEventListener('click', () => api.pauseAll());
  document.getElementById('btn-clear-completed').addEventListener('click', async () => {
    await api.clearCompleted();
    showToast('info', 'Cleared completed torrents from list (kept in History).');
  });

  // Torrent Card Delegation
  document.getElementById('torrent-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (btn) {
      e.stopPropagation();
      const action = btn.dataset.action;
      const hash = btn.dataset.hash;
      const t = (state.snapshot.torrents || []).find(item => item.infoHash === hash);
      if (action === 'pause') await api.pauseTorrent(hash);
      else if (action === 'resume') await api.resumeTorrent(hash);
      else if (action === 'boost') await api.reannounceTorrent(hash);
      else if (action === 'folder' && t) await api.openFolder(t.downloadPath);
      else if (action === 'remove' && t) {
        state.pendingRemoveHash = hash;
        document.getElementById('remove-torrent-name').textContent = t.name;
        document.getElementById('remove-delete-files').checked = false;
        openModal('modal-remove');
      }
      return;
    }

    const card = e.target.closest('.torrent-card');
    if (card) {
      state.selectedInfoHash = card.dataset.hash;
      renderTorrentsList();
      renderInspector();
    }
  });

  // Remove Modal Confirm
  document.getElementById('remove-confirm-btn').addEventListener('click', async () => {
    if (!state.pendingRemoveHash) return;
    const delFiles = document.getElementById('remove-delete-files').checked;
    const hash = state.pendingRemoveHash;
    state.pendingRemoveHash = null;
    if (state.selectedInfoHash === hash) state.selectedInfoHash = null;
    closeModal('modal-remove');
    await api.removeTorrent(hash, delFiles);
    showToast('info', delFiles ? 'Torrent and downloaded files removed.' : 'Torrent removed from list.');
  });

  // Close Modals
  document.querySelectorAll('.modal-close').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });

  // History actions
  document.getElementById('history-search').addEventListener('input', (e) => {
    state.historySearch = e.target.value;
    renderHistory();
  });
  document.getElementById('btn-clear-history').addEventListener('click', async () => {
    await api.clearHistory();
    showToast('info', 'History cleared.');
  });
  document.getElementById('history-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-hist-action]');
    if (!btn) return;
    const act = btn.dataset.histAction;
    if (act === 'delete') {
      await api.removeHistoryItem(btn.dataset.id);
    } else if (act === 'folder') {
      await api.openFolder(btn.dataset.path);
    } else if (act === 'redownload') {
      await api.addTorrent(btn.dataset.magnet, {});
      switchView('all');
      showToast('success', 'Torrent re-added.');
    }
  });

  // Settings
  document.getElementById('view-settings').addEventListener('input', () => {
    state.settingsDirty = true;
    document.getElementById('val-max-conns').textContent = document.getElementById('set-max-conns').value;
  });

  document.getElementById('btn-pick-folder').addEventListener('click', async () => {
    const folder = await api.pickDownloadFolder();
    if (folder) {
      document.getElementById('set-download-path').value = folder;
      state.settingsDirty = true;
    }
  });

  document.getElementById('btn-open-default-folder').addEventListener('click', () => {
    const p = document.getElementById('set-download-path').value;
    if (p) api.openFolder(p);
  });

  document.getElementById('btn-save-settings').addEventListener('click', async () => {
    const partial = {
      downloadPath: document.getElementById('set-download-path').value,
      autoStartOnBoot: document.getElementById('set-autostart').checked,
      minimizeToTray: document.getElementById('set-minimize-tray').checked,
      maxConns: Number(document.getElementById('set-max-conns').value) || 150,
      maxActiveDownloads: Number(document.getElementById('set-max-active').value) || 5,
      seedRatioLimit: Number(document.getElementById('set-seed-ratio').value) || 0,
      downloadLimitKB: Number(document.getElementById('set-dl-limit').value) || 0,
      uploadLimitKB: Number(document.getElementById('set-ul-limit').value) || 0,
      extraTrackersEnabled: document.getElementById('set-extra-trackers').checked,
      seedAfterComplete: document.getElementById('set-seed-complete').checked,
      sequentialByDefault: document.getElementById('set-sequential-default').checked
    };
    await api.updateSettings(partial);
    state.settingsDirty = false;
    showToast('success', 'Settings saved and applied.');
  });

  // Inspector
  document.getElementById('btn-close-inspector').addEventListener('click', () => {
    state.selectedInfoHash = null;
    renderTorrentsList();
    renderInspector();
  });

  document.querySelectorAll('.insp-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      state.inspectorTab = tab.dataset.tab;
      document.querySelectorAll('.insp-tab').forEach(b => b.classList.toggle('active', b === tab));
      document.querySelectorAll('.insp-pane').forEach(p => {
        p.classList.toggle('active', p.id === `insp-pane-${state.inspectorTab}`);
      });
    });
  });

  document.getElementById('insp-hash').addEventListener('click', async () => {
    if (!state.selectedInfoHash) return;
    await api.writeClipboard(state.selectedInfoHash);
    showToast('info', 'InfoHash copied to clipboard.');
  });

  document.getElementById('ov-sequential').addEventListener('change', (e) => {
    if (state.selectedInfoHash) {
      api.setSequential(state.selectedInfoHash, e.target.checked);
    }
  });

  document.getElementById('ov-verify').addEventListener('click', () => {
    if (state.selectedInfoHash) api.verifyTorrent(state.selectedInfoHash);
  });

  document.getElementById('ov-verify').addEventListener('click', () => {
    if (state.selectedInfoHash) api.verifyTorrent(state.selectedInfoHash);
  });

  document.getElementById('ov-boost-peers').addEventListener('click', () => {
    if (state.selectedInfoHash) api.reannounceTorrent(state.selectedInfoHash);
  });

  document.getElementById('ov-copy-magnet').addEventListener('click', async () => {
    const t = (state.snapshot.torrents || []).find(i => i.infoHash === state.selectedInfoHash);
    if (t?.magnetURI) {
      await api.writeClipboard(t.magnetURI);
      showToast('info', 'Magnet URI copied to clipboard.');
    }
  });

  document.getElementById('ov-open-folder').addEventListener('click', () => {
    const t = (state.snapshot.torrents || []).find(i => i.infoHash === state.selectedInfoHash);
    if (t?.downloadPath) api.openFolder(t.downloadPath);
  });

  document.getElementById('insp-files-list').addEventListener('change', (e) => {
    const cb = e.target.closest('.file-select-cb');
    if (!cb) return;
    api.setFileSelection(cb.dataset.hash, Number(cb.dataset.index), cb.checked);
  });

  document.getElementById('insp-files-list').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-file-open]');
    if (!btn) return;
    api.openFile(btn.dataset.fileOpen);
  });

  document.getElementById('btn-add-trackers').addEventListener('click', async () => {
    if (!state.selectedInfoHash) return;
    const text = document.getElementById('custom-trackers-input').value.trim();
    if (!text) return;
    await api.addTrackers(state.selectedInfoHash, text);
    document.getElementById('custom-trackers-input').value = '';
  });

  // Drag & Drop .torrent files anywhere on window
  let dragDepth = 0;
  const overlay = document.getElementById('drop-overlay');
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    overlay.classList.remove('hidden');
  });
  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) overlay.classList.add('hidden');
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    overlay.classList.add('hidden');

    const files = Array.from(e.dataTransfer?.files || []);
    let added = 0;
    for (const file of files) {
      try {
        const filePath = api.getPathForFile(file);
        if (filePath) {
          await api.addTorrent(filePath, {});
        } else {
          const buf = await file.arrayBuffer();
          await api.addTorrentBuffer(buf, file.name, {});
        }
        added++;
      } catch (err) {
        showToast('error', `${file.name}: ${err.message}`);
      }
    }
    if (added > 0) {
      showToast('success', `Added ${added} torrent file(s).`);
    }
  });

  // Escape closes modals
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModal('modal-add');
      closeModal('modal-remove');
    }
  });
}

// ---------- Bootstrap ----------
async function init() {
  bindEvents();

  api.onStateUpdate((snapshot) => {
    state.snapshot = snapshot;
    renderAll();
  });

  api.onToast((toast) => {
    showToast(toast.type, toast.message);
  });

  const initial = await api.getSnapshot();
  if (initial) {
    state.snapshot = initial;
    populateSettingsForm(true);
    renderAll();
  }
}

init();
