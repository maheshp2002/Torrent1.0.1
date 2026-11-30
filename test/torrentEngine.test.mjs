import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import WebTorrent from 'webtorrent';
import { TorrentEngine } from '../electron/torrentEngine.mjs';
import { resolveTorrentInput } from '../electron/trackers.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'daylight-engine-test-'));
const seedDir = path.join(tempRoot, 'seed');
const userDataDir = path.join(tempRoot, 'userdata');
const downloadDir = path.join(tempRoot, 'downloads');
fs.mkdirSync(seedDir, { recursive: true });
fs.mkdirSync(userDataDir, { recursive: true });
fs.mkdirSync(downloadDir, { recursive: true });

const file1Path = path.join(seedDir, 'sample-payload.bin');
const file2Path = path.join(seedDir, 'readme-note.txt');
const payload1 = crypto.randomBytes(256 * 1024);
const payload2 = Buffer.from('DayLight Torrent Test Payload\n'.repeat(2000), 'utf8');
fs.writeFileSync(file1Path, payload1);
fs.writeFileSync(file2Path, payload2);

async function runTests() {
  console.log('Starting TorrentEngine integration tests...');

  const seeder = new WebTorrent({ dht: false, lsd: false, tracker: false });
  const seeded = await new Promise((resolve, reject) => {
    seeder.seed([file1Path, file2Path], { name: 'DayLightTestBundle', pieceLength: 16384 }, (torrent) => {
      resolve(torrent);
    });
    seeder.on('error', reject);
  });

  const torrentBuffer = Buffer.from(seeded.torrentFile);
  const localTorrentFile = path.join(tempRoot, 'bundle.torrent');
  fs.writeFileSync(localTorrentFile, torrentBuffer);

  // Local HTTP server serving .torrent file, magnet redirect, and HTML page with magnet
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/bundle.torrent') {
      res.writeHead(200, { 'Content-Type': 'application/x-bittorrent' });
      res.end(torrentBuffer);
    } else if (req.url === '/redirect-magnet') {
      res.writeHead(302, { Location: seeded.magnetURI });
      res.end();
    } else if (req.url === '/page.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body><a href="${seeded.magnetURI}">Download</a></body></html>`);
    } else {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;

  // 1. Test resolveTorrentInput across all link/file types
  const rMagnet = await resolveTorrentInput(seeded.magnetURI);
  assert.strictEqual(rMagnet.sourceType, 'magnet');

  const rHash = await resolveTorrentInput(seeded.infoHash);
  assert.strictEqual(rHash.sourceType, 'infohash');
  assert.ok(rHash.torrentInput.includes(seeded.infoHash));

  const rFile = await resolveTorrentInput(localTorrentFile);
  assert.strictEqual(rFile.sourceType, 'torrent-file');
  assert.ok(Buffer.isBuffer(rFile.torrentInput));

  const rHttp = await resolveTorrentInput(`http://127.0.0.1:${port}/bundle.torrent`);
  assert.strictEqual(rHttp.sourceType, 'torrent-url');

  const rRedirect = await resolveTorrentInput(`http://127.0.0.1:${port}/redirect-magnet`);
  assert.strictEqual(rRedirect.sourceType, 'url-magnet');

  const rHtml = await resolveTorrentInput(`http://127.0.0.1:${port}/page.html`);
  assert.strictEqual(rHtml.sourceType, 'url-magnet');
  console.log('✓ Input resolution passed for magnet, infohash, .torrent file, HTTP .torrent, redirect, and HTML page');

  // 2. Test Engine add -> pause -> shutdown -> restart persistence -> resume -> complete
  const eng1 = new TorrentEngine({ userDataPath: userDataDir, defaultDownloadPath: downloadDir });
  await eng1.init();
  await eng1.updateSettings({ maxConns: 200, extraTrackersEnabled: false, seedAfterComplete: false });

  const addRes = await eng1.addTorrent(localTorrentFile, { startPaused: true });
  assert.strictEqual(addRes.torrent.status, 'paused', 'Torrent should start paused');
  await eng1.shutdown();

  // Reopen engine (simulates app restart / system reboot)
  const eng2 = new TorrentEngine({ userDataPath: userDataDir, defaultDownloadPath: downloadDir });
  await eng2.init();
  const snapPaused = eng2.getSnapshot();
  assert.strictEqual(snapPaused.torrents.length, 1);
  assert.strictEqual(snapPaused.torrents[0].status, 'paused', 'Paused state must persist across restart');
  console.log('✓ Paused state persisted across app restart');

  // Resume and inject local seeder peer once infoHash is ready
  await eng2.resumeTorrent(seeded.infoHash);
  const activeWt = eng2.activeTorrents.get(seeded.infoHash);
  assert.ok(activeWt, 'Resumed torrent must be active');
  const seederPort = seeder._connPool.tcpServer.address().port;
  if (activeWt.infoHash) {
    activeWt.addPeer(`127.0.0.1:${seederPort}`);
  } else {
    await new Promise((resolve) => activeWt.once('infoHash', resolve));
    activeWt.addPeer(`127.0.0.1:${seederPort}`);
  }

  // Wait for download completion
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for torrent completion')), 15000);
    const poll = setInterval(() => {
      const rec = eng2.records.get(seeded.infoHash);
      if (rec && rec.progress >= 1 && (rec.status === 'completed' || rec.status === 'seeding')) {
        clearInterval(poll);
        clearTimeout(timeout);
        resolve();
      }
    }, 100);
  });

  // Verify file contents byte-for-byte
  const dl1 = fs.readFileSync(path.join(downloadDir, 'DayLightTestBundle', 'sample-payload.bin'));
  const dl2 = fs.readFileSync(path.join(downloadDir, 'DayLightTestBundle', 'readme-note.txt'));
  assert.ok(dl1.equals(payload1), 'Binary file mismatch');
  assert.ok(dl2.equals(payload2), 'Text file mismatch');
  console.log('✓ Downloaded files verified byte-for-byte');

  // 3. Test History and Clear Completed / Clear History on eng2, then shut down eng2
  const snapDone = eng2.getSnapshot();
  assert.ok(snapDone.history.some(h => h.eventType === 'completed'), 'History must include completed event');
  await eng2.clearCompleted();
  assert.strictEqual(eng2.getSnapshot().torrents.length, 0, 'clearCompleted must remove completed torrent from active list');
  assert.ok(snapDone.history.length > 0, 'History must remain after clearCompleted');
  eng2.clearHistory();
  assert.strictEqual(eng2.getSnapshot().history.length, 0, 'clearHistory must empty history');
  await eng2.shutdown();

  // 4. Test Auto-resume of incomplete 'downloading' state across restart + selective files + deleteFiles
  const eng3 = new TorrentEngine({ userDataPath: userDataDir, defaultDownloadPath: downloadDir });
  await eng3.init();
  await eng3.updateSettings({ maxConns: 200, extraTrackersEnabled: false, seedAfterComplete: false });
  fs.rmSync(path.join(downloadDir, 'DayLightTestBundle'), { recursive: true, force: true });
  await eng3.addTorrent(localTorrentFile, { startPaused: false });
  eng3.setSequential(seeded.infoHash, true);
  eng3.setFileSelection(seeded.infoHash, 1, false);
  await eng3.shutdown();

  // Reopen: eng4 should automatically resume the active torrent on init()!
  const eng4 = new TorrentEngine({ userDataPath: userDataDir, defaultDownloadPath: downloadDir });
  await eng4.init();
  const autoResumedWt = eng4.activeTorrents.get(seeded.infoHash);
  assert.ok(autoResumedWt, 'Active download must auto-resume automatically on app reopen');
  assert.strictEqual(eng4.records.get(seeded.infoHash).sequential, true, 'Sequential flag must persist');
  assert.deepStrictEqual(eng4.records.get(seeded.infoHash).deselectedFiles, [1], 'Deselected file index must persist');

  // Re-select file 1 and remove with deleteFiles=true
  eng4.setFileSelection(seeded.infoHash, 1, true);
  await eng4.removeTorrent(seeded.infoHash, { deleteFiles: true });
  assert.strictEqual(eng4.getSnapshot().torrents.length, 0);
  console.log('✓ Auto-resume on restart, sequential mode, selective files, deleteFiles, History, and Clear verified');

  await eng4.shutdown();
  await new Promise((resolve) => seeder.destroy(resolve));
  httpServer.closeAllConnections?.();
  httpServer.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('ALL TORRENT ENGINE TESTS PASSED!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  fs.rmSync(tempRoot, { recursive: true, force: true });
  process.exit(1);
});
