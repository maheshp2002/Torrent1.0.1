import EventEmitter from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import WebTorrent from 'webtorrent';
import parseTorrent, { toMagnetURI } from 'parse-torrent';
import { PUBLIC_TRACKERS, resolveTorrentInput } from './trackers.mjs';

const DEFAULT_SETTINGS = {
  downloadPath: '',
  maxConns: 150,
  downloadLimitKB: 0, // 0 = unlimited
  uploadLimitKB: 0,   // 0 = unlimited
  maxActiveDownloads: 5,
  seedAfterComplete: true,
  seedRatioLimit: 0,  // 0 = unlimited
  sequentialByDefault: false,
  extraTrackersEnabled: true,
  autoStartOnBoot: false,
  minimizeToTray: true
};

export class TorrentEngine extends EventEmitter {
  constructor({ userDataPath, defaultDownloadPath }) {
    super();
    this.userDataPath = userDataPath;
    this.statePath = path.join(userDataPath, 'daylight-state.json');
    this.torrentsDir = path.join(userDataPath, 'torrents');

    this.settings = {
      ...DEFAULT_SETTINGS,
      downloadPath: defaultDownloadPath
    };

    /** @type {Map<string, object>} keyed by lowercase infoHash */
    this.records = new Map();
    /** @type {Array<object>} */
    this.history = [];
    /** @type {Map<string, any>} active WebTorrent Torrent instances */
    this.activeTorrents = new Map();

    this.client = null;
    this._tickTimer = null;
    this._saveTimer = null;
    this._shuttingDown = false;
  }

  async init() {
    await fs.promises.mkdir(this.userDataPath, { recursive: true });
    await fs.promises.mkdir(this.torrentsDir, { recursive: true });

    await this._loadState();

    if (!this.settings.downloadPath) {
      this.settings.downloadPath = DEFAULT_SETTINGS.downloadPath;
    }
    await fs.promises.mkdir(this.settings.downloadPath, { recursive: true });

    this._createClient();

    // Auto-resume torrents that were active before close / reboot
    const restoreTasks = [];
    for (const record of this.records.values()) {
      if (record.status === 'downloading' || record.status === 'checking') {
        record.status = 'checking';
        restoreTasks.push(
          this._startTorrentFromRecord(record).catch((err) => {
            record.status = 'error';
            record.lastError = err.message;
            this._scheduleSave();
          })
        );
      } else if (record.status === 'seeding' && this.settings.seedAfterComplete) {
        restoreTasks.push(
          this._startTorrentFromRecord(record).catch((err) => {
            record.status = 'completed';
            record.lastError = null;
            this._scheduleSave();
          })
        );
      }
    }
    await Promise.all(restoreTasks);
    this._promoteQueue();

    this._tickTimer = setInterval(() => this._onTick(), 750);
    this._saveTimer = setInterval(() => this._saveStateSync(), 4000);
    this._emitSnapshot();
  }

  _createClient() {
    const dlLimit = this.settings.downloadLimitKB > 0 ? this.settings.downloadLimitKB * 1024 : -1;
    const ulLimit = this.settings.uploadLimitKB > 0 ? this.settings.uploadLimitKB * 1024 : -1;

    this.client = new WebTorrent({
      maxConns: Number(this.settings.maxConns) || 150,
      dht: true,
      lsd: true,
      utPex: true,
      utp: true,
      natUpnp: true,
      natPmp: true,
      webSeeds: true,
      downloadLimit: dlLimit,
      uploadLimit: ulLimit,
      tracker: {
        announce: this.settings.extraTrackersEnabled ? PUBLIC_TRACKERS : []
      }
    });

    this.client.on('error', (err) => {
      this.emit('log', { level: 'error', message: `Client error: ${err.message}` });
    });
  }

  _torrentFilePath(infoHash) {
    return path.join(this.torrentsDir, `${infoHash}.torrent`);
  }

  _bitfieldFilePath(infoHash) {
    return path.join(this.torrentsDir, `${infoHash}.bitfield`);
  }

  async _loadState() {
    try {
      if (!fs.existsSync(this.statePath)) return;
      const raw = await fs.promises.readFile(this.statePath, 'utf8');
      const data = JSON.parse(raw);
      if (data.settings) {
        this.settings = { ...this.settings, ...data.settings };
      }
      if (Array.isArray(data.torrents)) {
        for (const t of data.torrents) {
          if (t && t.infoHash) {
            this.records.set(t.infoHash.toLowerCase(), {
              ...t,
              downloadSpeed: 0,
              uploadSpeed: 0,
              numPeers: 0,
              timeRemaining: null
            });
          }
        }
      }
      if (Array.isArray(data.history)) {
        this.history = data.history.slice(0, 500);
      }
    } catch (err) {
      this.emit('log', { level: 'warn', message: `Failed to load saved state: ${err.message}` });
    }
  }

  _saveStateSync() {
    if (this._shuttingDown && !this._allowFinalSave) return;
    try {
      // Sync live metrics into records before writing
      for (const [infoHash, torrent] of this.activeTorrents.entries()) {
        const rec = this.records.get(infoHash);
        if (rec && !torrent.destroyed) {
          this._syncRecordFromTorrent(rec, torrent);
        }
      }

      const payload = {
        version: 2,
        savedAt: Date.now(),
        settings: this.settings,
        torrents: Array.from(this.records.values()).map((r) => ({
          infoHash: r.infoHash,
          name: r.name,
          magnetURI: r.magnetURI,
          sourceType: r.sourceType,
          source: r.source,
          downloadPath: r.downloadPath,
          status: r.status,
          progress: r.progress || 0,
          downloaded: r.downloaded || 0,
          uploaded: r.uploaded || 0,
          totalSize: r.totalSize || 0,
          pieceLength: r.pieceLength || 0,
          numPieces: r.numPieces || 0,
          addedAt: r.addedAt,
          completedAt: r.completedAt || null,
          lastActiveAt: r.lastActiveAt || Date.now(),
          lastError: r.lastError || null,
          sequential: !!r.sequential,
          deselectedFiles: Array.isArray(r.deselectedFiles) ? r.deselectedFiles : [],
          files: Array.isArray(r.files) ? r.files : [],
          trackers: Array.isArray(r.trackers) ? r.trackers : []
        })),
        history: this.history.slice(0, 500)
      };

      const tmpPath = `${this.statePath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.statePath);
    } catch (err) {
      this.emit('log', { level: 'error', message: `Failed to save state: ${err.message}` });
    }
  }

  _scheduleSave() {
    this._saveStateSync();
  }

  _addHistory(eventType, record, extra = {}) {
    this.history.unshift({
      id: crypto.randomUUID(),
      eventType,
      infoHash: record.infoHash,
      name: record.name || record.infoHash,
      totalSize: record.totalSize || 0,
      downloadPath: record.downloadPath,
      magnetURI: record.magnetURI,
      timestamp: Date.now(),
      ...extra
    });
    if (this.history.length > 500) {
      this.history.length = 500;
    }
  }

  /**
   * Add a torrent from magnet link, infoHash, local .torrent path, Buffer, or http(s) URL.
   * Supports multi-line batch strings (multiple links separated by newlines).
   */
  async addTorrent(input, options = {}) {
    if (!Buffer.isBuffer(input) && typeof input === 'string') {
      const lines = input.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (lines.length > 1) {
        const results = [];
        for (const line of lines) {
          results.push(await this.addTorrent(line, options));
        }
        return results;
      }
    }

    let resolved;
    if (Buffer.isBuffer(input)) {
      resolved = {
        sourceType: 'torrent-file',
        source: options.fileName || 'Dropped .torrent',
        fileName: options.fileName || 'Dropped .torrent',
        torrentInput: input
      };
    } else {
      resolved = await resolveTorrentInput(input);
    }

    const parsed = await parseTorrent(resolved.torrentInput);
    if (!parsed || !parsed.infoHash) {
      throw new Error('Could not parse torrent infoHash.');
    }

    const infoHash = parsed.infoHash.toLowerCase();
    const downloadPath = options.downloadPath || this.settings.downloadPath;
    await fs.promises.mkdir(downloadPath, { recursive: true });

    // If raw torrent file buffer was provided, persist .torrent immediately
    if (Buffer.isBuffer(resolved.torrentInput)) {
      await fs.promises.writeFile(this._torrentFilePath(infoHash), resolved.torrentInput);
    }

    const existing = this.records.get(infoHash);
    if (existing) {
      // Merge trackers if new magnet/file had extra ones
      const extraAnnounce = Array.isArray(parsed.announce) ? parsed.announce : [];
      existing.trackers = Array.from(new Set([...(existing.trackers || []), ...extraAnnounce]));
      if (resolved.sourceType === 'magnet' && typeof resolved.torrentInput === 'string') {
        existing.magnetURI = resolved.torrentInput;
      }

      const active = this.activeTorrents.get(infoHash);
      if (active && !active.destroyed) {
        this._injectTrackers(active, existing.trackers);
        this.reannounceTorrent(infoHash);
        this._emitSnapshot();
        return { alreadyExists: true, torrent: this._serializeRecord(existing) };
      }

      // Resume existing paused/errored/completed torrent when explicitly re-added
      if (options.downloadPath) existing.downloadPath = options.downloadPath;
      if (existing.status === 'paused' || existing.status === 'error' || existing.status === 'completed') {
        await this.resumeTorrent(infoHash);
      }
      return { alreadyExists: true, torrent: this._serializeRecord(existing) };
    }

    const magnetURI = typeof resolved.torrentInput === 'string'
      ? resolved.torrentInput
      : toMagnetURI(parsed);

    const activeDownloadCount = this._countActiveDownloads();
    const shouldQueue = !options.startPaused && activeDownloadCount >= (this.settings.maxActiveDownloads || 5);

    const record = {
      infoHash,
      name: parsed.name || resolved.fileName || `Torrent ${infoHash.slice(0, 8)}`,
      magnetURI,
      sourceType: resolved.sourceType,
      source: typeof resolved.source === 'string' ? resolved.source : (resolved.fileName || magnetURI),
      downloadPath,
      status: options.startPaused ? 'paused' : (shouldQueue ? 'queued' : 'checking'),
      progress: 0,
      downloaded: 0,
      uploaded: 0,
      downloadSpeed: 0,
      uploadSpeed: 0,
      numPeers: 0,
      timeRemaining: null,
      totalSize: parsed.length || 0,
      pieceLength: parsed.pieceLength || 0,
      numPieces: Array.isArray(parsed.pieces) ? parsed.pieces.length : 0,
      addedAt: Date.now(),
      completedAt: null,
      lastActiveAt: Date.now(),
      lastError: null,
      sequential: options.sequential ?? !!this.settings.sequentialByDefault,
      deselectedFiles: Array.isArray(options.deselectedFiles) ? options.deselectedFiles : [],
      files: Array.isArray(parsed.files)
        ? parsed.files.map((f, idx) => ({
            index: idx,
            name: f.name,
            path: f.path,
            length: f.length,
            downloaded: 0,
            progress: 0,
            selected: !(options.deselectedFiles || []).includes(idx)
          }))
        : [],
      trackers: Array.isArray(parsed.announce) ? parsed.announce : []
    };

    this.records.set(infoHash, record);
    this._addHistory('added', record);
    this._scheduleSave();

    if (!options.startPaused && !shouldQueue) {
      await this._startTorrentFromRecord(record, resolved.torrentInput);
    }

    this._emitSnapshot();
    return { alreadyExists: false, torrent: this._serializeRecord(record) };
  }

  _countActiveDownloads() {
    let count = 0;
    for (const rec of this.records.values()) {
      if (rec.status === 'downloading' || rec.status === 'checking') {
        count++;
      }
    }
    return count;
  }

  async _startTorrentFromRecord(record, explicitInput = null) {
    const infoHash = record.infoHash;
    const alreadyActive = this.activeTorrents.get(infoHash);
    if (alreadyActive && !alreadyActive.destroyed) return;

    await fs.promises.mkdir(record.downloadPath || this.settings.downloadPath, { recursive: true });

    // Prefer saved .torrent metadata file for instant resume without waiting on magnet metadata
    let torrentSource = explicitInput;
    const savedTorrentPath = this._torrentFilePath(infoHash);
    if (!torrentSource && fs.existsSync(savedTorrentPath)) {
      torrentSource = await fs.promises.readFile(savedTorrentPath);
    }
    if (!torrentSource) {
      torrentSource = record.magnetURI || `magnet:?xt=urn:btih:${infoHash}`;
    }

    // Load saved bitfield if available for ultra-fast disk resume verification
    let startupBitfield;
    const savedBitfieldPath = this._bitfieldFilePath(infoHash);
    if (fs.existsSync(savedBitfieldPath)) {
      try {
        startupBitfield = new Uint8Array(await fs.promises.readFile(savedBitfieldPath));
      } catch {
        startupBitfield = undefined;
      }
    }

    const announceList = this.settings.extraTrackersEnabled
      ? Array.from(new Set([...(record.trackers || []), ...PUBLIC_TRACKERS]))
      : (record.trackers || []);

    const hasDeselected = Array.isArray(record.deselectedFiles) && record.deselectedFiles.length > 0;

    // Guard against WebTorrent duplicate if client somehow still holds a destroying instance
    const existingInClient = await this.client.get(infoHash);
    if (existingInClient) {
      await new Promise((resolve) => existingInClient.destroy({ destroyStore: false }, resolve));
    }

    const addOpts = {
      path: record.downloadPath || this.settings.downloadPath,
      announce: announceList,
      storeCacheSlots: 64,
      deselect: hasDeselected,
      bitfield: startupBitfield
    };

    const torrent = this.client.add(torrentSource, addOpts);
    this.activeTorrents.set(infoHash, torrent);

    torrent.on('infoHash', () => {
      record.lastError = null;
    });

    torrent.on('metadata', () => {
      if (torrent.destroyed) return;
      record.name = torrent.name || record.name;
      record.totalSize = torrent.length || record.totalSize;
      record.pieceLength = torrent.pieceLength || record.pieceLength;
      record.numPieces = torrent.pieces ? torrent.pieces.length : record.numPieces;
      if (torrent.magnetURI) record.magnetURI = torrent.magnetURI;
      if (Array.isArray(torrent.announce)) {
        record.trackers = Array.from(new Set([...(record.trackers || []), ...torrent.announce]));
      }

      // Persist raw .torrent file so future resumes/reboots skip metadata fetch
      if (torrent.torrentFile) {
        fs.promises.writeFile(savedTorrentPath, torrent.torrentFile).catch(() => {});
      }

      // Apply file selections cleanly
      this._applyFileSelections(record, torrent);
      this._syncRecordFromTorrent(record, torrent);
      this._scheduleSave();
      this._emitSnapshot();
    });

    torrent.on('ready', () => {
      if (torrent.destroyed) return;
      this._applyFileSelections(record, torrent);
      if (torrent.done || this._isSelectedComplete(record, torrent)) {
        this._handleTorrentDone(record, torrent);
      } else {
        record.status = 'downloading';
      }
      this._syncRecordFromTorrent(record, torrent);
      this._scheduleSave();
      this._emitSnapshot();
    });

    torrent.on('done', () => {
      if (torrent.destroyed) return;
      this._handleTorrentDone(record, torrent);
      this._saveBitfield(infoHash, torrent);
      this._scheduleSave();
      this._emitSnapshot();
      this._promoteQueue();
    });

    torrent.on('warning', (err) => {
      // Non-fatal tracker/peer warnings
      this.emit('log', { level: 'warn', message: `[${record.name}] ${err?.message || err}` });
    });

    torrent.on('error', (err) => {
      record.status = 'error';
      record.lastError = err?.message || String(err);
      record.downloadSpeed = 0;
      record.uploadSpeed = 0;
      this.activeTorrents.delete(infoHash);
      this._addHistory('error', record, { error: record.lastError });
      this._scheduleSave();
      this._emitSnapshot();
      this._promoteQueue();
    });
  }

  _applyFileSelections(record, torrent) {
    if (!torrent.files || !torrent.files.length) return;
    const deselectedSet = new Set(record.deselectedFiles || []);
    if (deselectedSet.size === 0) {
      torrent.files.forEach((f) => f.select());
      return;
    }
    if (torrent.pieces && torrent.pieces.length > 0) {
      torrent.deselect(0, torrent.pieces.length - 1);
    }
    torrent.files.forEach((file, idx) => {
      if (deselectedSet.has(idx)) {
        file.deselect();
      } else {
        file.select();
      }
    });
  }

  _isSelectedComplete(record, torrent) {
    if (!torrent.files || !torrent.files.length) return torrent.done;
    const deselectedSet = new Set(record.deselectedFiles || []);
    const selectedFiles = torrent.files.filter((_, idx) => !deselectedSet.has(idx));
    if (selectedFiles.length === 0) return false;
    return selectedFiles.every((f) => f.progress >= 1);
  }

  _handleTorrentDone(record, torrent) {
    const firstCompletion = !record.completedAt;
    if (firstCompletion) {
      record.completedAt = Date.now();
      this._addHistory('completed', record);
      this.emit('torrent-completed', this._serializeRecord(record));
    }
    record.progress = 1;
    record.downloaded = record.totalSize || torrent.downloaded || record.downloaded;
    record.downloadSpeed = 0;
    record.timeRemaining = 0;
    if (this.settings.seedAfterComplete) {
      record.status = 'seeding';
    } else {
      record.status = 'completed';
      record.uploadSpeed = 0;
      record.numPeers = 0;
      this._stopActiveKeepFiles(record.infoHash, torrent);
    }
  }

  _stopActiveKeepFiles(infoHash, torrent) {
    if (!torrent || torrent.destroyed) return;
    this._saveBitfield(infoHash, torrent);
    this.activeTorrents.delete(infoHash);
    torrent.destroy({ destroyStore: false });
  }

  _saveBitfield(infoHash, torrent) {
    try {
      if (torrent?.bitfield?.buffer && torrent.bitfield.buffer.byteLength > 0) {
        fs.writeFileSync(this._bitfieldFilePath(infoHash), Buffer.from(torrent.bitfield.buffer));
      }
    } catch {
      // Ignore non-critical bitfield cache write errors
    }
  }

  _syncRecordFromTorrent(record, torrent) {
    const deselectedSet = new Set(record.deselectedFiles || []);
    record.name = torrent.name || record.name;
    record.totalSize = torrent.length || record.totalSize;
    record.downloaded = torrent.downloaded || 0;
    record.uploaded = torrent.uploaded || 0;
    record.downloadSpeed = torrent.downloadSpeed || 0;
    record.uploadSpeed = torrent.uploadSpeed || 0;
    record.numPeers = torrent.numPeers || 0;
    record.timeRemaining = Number.isFinite(torrent.timeRemaining) ? torrent.timeRemaining : null;
    record.lastActiveAt = Date.now();

    if (torrent.files && torrent.files.length > 0) {
      let selectedTotal = 0;
      let selectedDownloaded = 0;
      record.files = torrent.files.map((f, idx) => {
        const selected = !deselectedSet.has(idx);
        if (selected) {
          selectedTotal += f.length;
          selectedDownloaded += f.downloaded;
        }
        return {
          index: idx,
          name: f.name,
          path: f.path,
          length: f.length,
          downloaded: f.downloaded,
          progress: f.progress,
          selected
        };
      });
      if (deselectedSet.size > 0 && selectedTotal > 0) {
        record.progress = Math.min(1, selectedDownloaded / selectedTotal);
      } else {
        record.progress = torrent.progress || 0;
      }
    } else {
      record.progress = torrent.progress || 0;
    }

    if (torrent.ready && record.status === 'checking') {
      record.status = torrent.done ? (this.settings.seedAfterComplete ? 'seeding' : 'completed') : 'downloading';
    }

    // Sequential piece priority boost if enabled
    if (record.sequential && torrent.ready && !torrent.done && torrent.pieces?.length) {
      this._boostSequentialPieces(torrent);
    }

    // Seed ratio auto-stop check
    if (
      record.status === 'seeding' &&
      this.settings.seedRatioLimit > 0 &&
      record.totalSize > 0 &&
      record.uploaded / record.totalSize >= this.settings.seedRatioLimit
    ) {
      record.status = 'completed';
      this._stopActiveKeepFiles(record.infoHash, torrent);
      this._scheduleSave();
    }
  }

  _boostSequentialPieces(torrent) {
    try {
      const bitfield = torrent.bitfield;
      if (!bitfield) return;
      // Find first 6 missing pieces and bump their selection priority
      let boosted = 0;
      for (let i = 0; i < torrent.pieces.length && boosted < 6; i++) {
        if (!bitfield.get(i)) {
          torrent.select(i, i, 10 - boosted);
          boosted++;
        }
      }
    } catch {
      // Ignore if torrent is transitioning
    }
  }

  _injectTrackers(torrent, trackers) {
    if (!torrent || torrent.destroyed || torrent.private) return;
    if (Array.isArray(trackers) && torrent.discovery?.tracker) {
      for (const tr of trackers) {
        if (!torrent.announce.includes(tr)) {
          torrent.announce.push(tr);
        }
      }
    }
  }

  _promoteQueue() {
    let active = this._countActiveDownloads();
    const limit = this.settings.maxActiveDownloads || 5;
    if (active >= limit) return;

    for (const rec of this.records.values()) {
      if (active >= limit) break;
      if (rec.status === 'queued') {
        rec.status = 'checking';
        active++;
        this._startTorrentFromRecord(rec).catch((err) => {
          rec.status = 'error';
          rec.lastError = err.message;
        });
      }
    }
  }

  _onTick() {
    if (this._shuttingDown) return;

    for (const [infoHash, torrent] of this.activeTorrents.entries()) {
      const rec = this.records.get(infoHash);
      if (!rec || torrent.destroyed) continue;
      this._syncRecordFromTorrent(rec, torrent);
      if (rec.status === 'downloading') {
        this._saveBitfield(infoHash, torrent);
      }
    }

    this._emitSnapshot();
  }

  async pauseTorrent(infoHash) {
    const key = String(infoHash).toLowerCase();
    const rec = this.records.get(key);
    if (!rec) return;

    const torrent = this.activeTorrents.get(key);
    if (torrent && !torrent.destroyed) {
      this._syncRecordFromTorrent(rec, torrent);
      this._saveBitfield(key, torrent);
      await new Promise((resolve) => torrent.destroy({ destroyStore: false }, resolve));
      this.activeTorrents.delete(key);
    }

    rec.status = rec.progress >= 1 ? 'completed' : 'paused';
    rec.downloadSpeed = 0;
    rec.uploadSpeed = 0;
    rec.numPeers = 0;
    rec.timeRemaining = null;
    this._addHistory('paused', rec);
    this._scheduleSave();
    this._promoteQueue();
    this._emitSnapshot();
  }

  async resumeTorrent(infoHash) {
    const key = String(infoHash).toLowerCase();
    const rec = this.records.get(key);
    if (!rec) return;

    const existing = this.activeTorrents.get(key);
    if (existing && !existing.destroyed) return;

    rec.lastError = null;
    rec.status = 'checking';
    this._addHistory('resumed', rec);
    this._scheduleSave();
    this._emitSnapshot();

    try {
      await this._startTorrentFromRecord(rec);
    } catch (err) {
      rec.status = 'error';
      rec.lastError = err.message;
      this._scheduleSave();
    }
    this._emitSnapshot();
  }

  async pauseAll() {
    const hashes = Array.from(this.records.keys());
    for (const hash of hashes) {
      const rec = this.records.get(hash);
      if (rec && (rec.status === 'downloading' || rec.status === 'checking' || rec.status === 'queued' || rec.status === 'seeding')) {
        await this.pauseTorrent(hash);
      }
    }
  }

  async resumeAll() {
    const hashes = Array.from(this.records.keys());
    for (const hash of hashes) {
      const rec = this.records.get(hash);
      if (rec && (rec.status === 'paused' || rec.status === 'error')) {
        await this.resumeTorrent(hash);
      }
    }
  }

  async removeTorrent(infoHash, { deleteFiles = false } = {}) {
    const key = String(infoHash).toLowerCase();
    const rec = this.records.get(key);
    if (!rec) return;

    const torrent = this.activeTorrents.get(key);
    if (torrent && !torrent.destroyed) {
      await new Promise((resolve) => torrent.destroy({ destroyStore: deleteFiles }, resolve));
      this.activeTorrents.delete(key);
    } else if (deleteFiles && rec.downloadPath) {
      // If torrent wasn't active, delete files manually from disk safely
      await this._deleteTorrentFilesFromDisk(rec);
    }

    // Remove cached .torrent and .bitfield files
    await fs.promises.rm(this._torrentFilePath(key), { force: true }).catch(() => {});
    await fs.promises.rm(this._bitfieldFilePath(key), { force: true }).catch(() => {});

    this.records.delete(key);
    this._addHistory('removed', rec, { deletedFiles: deleteFiles });
    this._scheduleSave();
    this._promoteQueue();
    this._emitSnapshot();
  }

  async _deleteTorrentFilesFromDisk(rec) {
    try {
      if (rec.files && rec.files.length > 0) {
        const firstPath = rec.files[0].path;
        const topEntry = firstPath.split(/[\\/]/)[0];
        if (topEntry) {
          const target = path.join(rec.downloadPath, topEntry);
          if (fs.existsSync(target)) {
            await fs.promises.rm(target, { recursive: true, force: true });
          }
        }
      } else if (rec.name) {
        const target = path.join(rec.downloadPath, rec.name);
        if (fs.existsSync(target)) {
          await fs.promises.rm(target, { recursive: true, force: true });
        }
      }
    } catch {
      // Ignore permission errors on cleanup
    }
  }

  async clearCompleted() {
    const toClear = [];
    for (const [key, rec] of this.records.entries()) {
      if (rec.status === 'completed' || (rec.status === 'seeding' && rec.progress >= 1)) {
        toClear.push(key);
      }
    }
    for (const key of toClear) {
      await this.removeTorrent(key, { deleteFiles: false });
    }
  }

  clearHistory() {
    this.history = [];
    this._scheduleSave();
    this._emitSnapshot();
  }

  removeHistoryItem(id) {
    this.history = this.history.filter((item) => item.id !== id);
    this._scheduleSave();
    this._emitSnapshot();
  }

  reannounceTorrent(infoHash) {
    const key = String(infoHash).toLowerCase();
    const torrent = this.activeTorrents.get(key);
    if (!torrent || torrent.destroyed) return false;
    try {
      if (torrent.discovery?.tracker?.update) {
        torrent.discovery.tracker.update();
      }
      if (torrent.discovery?.dht?.lookup && torrent.infoHash) {
        torrent.discovery.dht.lookup(torrent.infoHash);
      }
      return true;
    } catch {
      return false;
    }
  }

  async verifyTorrent(infoHash) {
    const key = String(infoHash).toLowerCase();
    const rec = this.records.get(key);
    const torrent = this.activeTorrents.get(key);
    if (!rec) return;
    if (!torrent || torrent.destroyed) {
      await this.resumeTorrent(key);
      return;
    }
    rec.status = 'checking';
    this._emitSnapshot();
    await new Promise((resolve) => {
      torrent.rescanFiles(() => {
        this._syncRecordFromTorrent(rec, torrent);
        rec.status = torrent.done ? (this.settings.seedAfterComplete ? 'seeding' : 'completed') : 'downloading';
        this._saveBitfield(key, torrent);
        this._scheduleSave();
        this._emitSnapshot();
        resolve();
      });
    });
  }

  setSequential(infoHash, enabled) {
    const key = String(infoHash).toLowerCase();
    const rec = this.records.get(key);
    if (!rec) return;
    rec.sequential = !!enabled;
    this._scheduleSave();
    this._emitSnapshot();
  }

  setFileSelection(infoHash, fileIndex, selected) {
    const key = String(infoHash).toLowerCase();
    const rec = this.records.get(key);
    if (!rec) return;

    const set = new Set(rec.deselectedFiles || []);
    if (selected) set.delete(fileIndex);
    else set.add(fileIndex);
    rec.deselectedFiles = Array.from(set);

    const torrent = this.activeTorrents.get(key);
    if (torrent && !torrent.destroyed && torrent.files?.[fileIndex]) {
      if (selected) {
        torrent.files[fileIndex].select();
      } else {
        torrent.files[fileIndex].deselect();
      }
      this._syncRecordFromTorrent(rec, torrent);
    }

    this._scheduleSave();
    this._emitSnapshot();
  }

  addCustomTrackers(infoHash, trackersList) {
    const key = String(infoHash).toLowerCase();
    const rec = this.records.get(key);
    if (!rec) return;
    const cleaned = trackersList
      .map((t) => t.trim())
      .filter((t) => /^(udp|http|https|ws|wss):\/\//i.test(t));
    rec.trackers = Array.from(new Set([...(rec.trackers || []), ...cleaned]));

    const torrent = this.activeTorrents.get(key);
    if (torrent && !torrent.destroyed) {
      this._injectTrackers(torrent, cleaned);
      this.reannounceTorrent(key);
    }
    this._scheduleSave();
    this._emitSnapshot();
  }

  async createAndSeedTorrent(targetPaths, { saveTorrentTo, name } = {}) {
    if (!targetPaths || (Array.isArray(targetPaths) && targetPaths.length === 0)) {
      throw new Error('Please choose a file or folder to create a torrent.');
    }

    const firstPath = Array.isArray(targetPaths) ? targetPaths[0] : targetPaths;
    const baseDir = path.dirname(firstPath);
    const announceList = PUBLIC_TRACKERS.slice(0, 8).map((t) => [t]);

    const torrent = await new Promise((resolve, reject) => {
      try {
        const wt = this.client.seed(
          targetPaths,
          {
            name: name || path.basename(firstPath),
            announceList
          },
          (seededTorrent) => resolve(seededTorrent)
        );
        wt.once('error', reject);
      } catch (err) {
        reject(err);
      }
    });

    const infoHash = torrent.infoHash.toLowerCase();
    if (torrent.torrentFile) {
      await fs.promises.writeFile(this._torrentFilePath(infoHash), torrent.torrentFile);
      if (saveTorrentTo) {
        await fs.promises.writeFile(saveTorrentTo, torrent.torrentFile);
      }
    }

    const record = {
      infoHash,
      name: torrent.name || path.basename(firstPath),
      magnetURI: torrent.magnetURI,
      sourceType: 'created',
      source: firstPath,
      downloadPath: baseDir,
      status: 'seeding',
      progress: 1,
      downloaded: torrent.length || 0,
      uploaded: 0,
      downloadSpeed: 0,
      uploadSpeed: 0,
      numPeers: 0,
      timeRemaining: 0,
      totalSize: torrent.length || 0,
      pieceLength: torrent.pieceLength || 0,
      numPieces: torrent.pieces ? torrent.pieces.length : 0,
      addedAt: Date.now(),
      completedAt: Date.now(),
      lastActiveAt: Date.now(),
      lastError: null,
      sequential: false,
      deselectedFiles: [],
      files: (torrent.files || []).map((f, idx) => ({
        index: idx,
        name: f.name,
        path: f.path,
        length: f.length,
        downloaded: f.length,
        progress: 1,
        selected: true
      })),
      trackers: torrent.announce || []
    };

    this.records.set(infoHash, record);
    this.activeTorrents.set(infoHash, torrent);
    this._saveBitfield(infoHash, torrent);
    this._addHistory('created', record);
    this._scheduleSave();
    this._emitSnapshot();
    return this._serializeRecord(record);
  }

  async updateSettings(partial) {
    this.settings = { ...this.settings, ...partial };
    if (this.settings.downloadPath) {
      await fs.promises.mkdir(this.settings.downloadPath, { recursive: true });
    }
    if (this.client && !this.client.destroyed) {
      this.client.maxConns = Number(this.settings.maxConns) || 150;
      const dlRate = this.settings.downloadLimitKB > 0 ? this.settings.downloadLimitKB * 1024 : -1;
      const ulRate = this.settings.uploadLimitKB > 0 ? this.settings.uploadLimitKB * 1024 : -1;
      this.client.throttleDownload(dlRate);
      this.client.throttleUpload(ulRate);
      if (this.client.tracker) {
        this.client.tracker.announce = this.settings.extraTrackersEnabled ? PUBLIC_TRACKERS : [];
      }
    }
    this._scheduleSave();
    this._emitSnapshot();
    return this.settings;
  }

  getSnapshot() {
    const torrents = Array.from(this.records.values())
      .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))
      .map((rec) => this._serializeRecord(rec));

    let totalDown = 0;
    let totalUp = 0;
    let totalPeers = 0;
    let activeCount = 0;
    let seedingCount = 0;
    let pausedCount = 0;
    let completedCount = 0;

    for (const t of torrents) {
      totalDown += t.downloadSpeed || 0;
      totalUp += t.uploadSpeed || 0;
      totalPeers += t.numPeers || 0;
      if (t.status === 'downloading' || t.status === 'checking' || t.status === 'queued') activeCount++;
      else if (t.status === 'seeding') seedingCount++;
      else if (t.status === 'paused') pausedCount++;
      else if (t.status === 'completed') completedCount++;
    }

    return {
      torrents,
      history: this.history,
      settings: this.settings,
      stats: {
        downloadSpeed: totalDown,
        uploadSpeed: totalUp,
        totalPeers,
        activeCount,
        seedingCount,
        pausedCount,
        completedCount,
        totalCount: torrents.length,
        dhtNodes: this.client?.dht?.nodes?.toArray?.().length || 0
      }
    };
  }

  _serializeRecord(rec) {
    const active = this.activeTorrents.get(rec.infoHash);
    let peers = [];
    if (active && !active.destroyed && Array.isArray(active.wires)) {
      peers = active.wires.slice(0, 50).map((w) => ({
        address: w.remoteAddress ? `${w.remoteAddress}:${w.remotePort || ''}` : 'WebRTC/Peer',
        type: w.type || 'tcp',
        downloadSpeed: typeof w.downloadSpeed === 'function' ? w.downloadSpeed() : 0,
        uploadSpeed: typeof w.uploadSpeed === 'function' ? w.uploadSpeed() : 0,
        downloaded: w.downloaded || 0,
        uploaded: w.uploaded || 0,
        amChoking: !!w.amChoking,
        peerChoking: !!w.peerChoking
      }));
    }

    return {
      infoHash: rec.infoHash,
      name: rec.name,
      magnetURI: rec.magnetURI,
      sourceType: rec.sourceType,
      downloadPath: rec.downloadPath,
      status: rec.status,
      progress: rec.progress || 0,
      downloaded: rec.downloaded || 0,
      uploaded: rec.uploaded || 0,
      downloadSpeed: rec.downloadSpeed || 0,
      uploadSpeed: rec.uploadSpeed || 0,
      numPeers: rec.numPeers || 0,
      timeRemaining: rec.timeRemaining,
      totalSize: rec.totalSize || 0,
      pieceLength: rec.pieceLength || 0,
      numPieces: rec.numPieces || 0,
      addedAt: rec.addedAt,
      completedAt: rec.completedAt,
      lastError: rec.lastError,
      sequential: !!rec.sequential,
      files: rec.files || [],
      trackers: active?.announce || rec.trackers || [],
      peers
    };
  }

  _emitSnapshot() {
    this.emit('snapshot', this.getSnapshot());
  }

  async shutdown() {
    if (this._shuttingDown) return;
    this._shuttingDown = true;
    clearInterval(this._tickTimer);
    clearInterval(this._saveTimer);

    // Save bitfields & status BEFORE destroying client (keep status 'downloading' so next launch auto-resumes!)
    for (const [infoHash, torrent] of this.activeTorrents.entries()) {
      const rec = this.records.get(infoHash);
      if (rec && !torrent.destroyed) {
        this._syncRecordFromTorrent(rec, torrent);
        this._saveBitfield(infoHash, torrent);
      }
    }

    this._allowFinalSave = true;
    this._saveStateSync();
    this._allowFinalSave = false;

    if (this.client && !this.client.destroyed) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2500);
        this.client.destroy(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}
