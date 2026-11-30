'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Legacy helper updated to avoid process.exit() and support direct download paths.
 * For full desktop UI, persistence, pause/resume, and speed optimization, launch via `npm start`.
 */
async function plusSlides(torrentInput, downloadPath = path.join(process.cwd(), 'downloads')) {
  const { default: WebTorrent } = await import('webtorrent');
  const { PUBLIC_TRACKERS, resolveTorrentInput } = await import('./electron/trackers.mjs');

  fs.mkdirSync(downloadPath, { recursive: true });
  const resolved = await resolveTorrentInput(torrentInput);

  return new Promise((resolve, reject) => {
    const client = new WebTorrent({ maxConns: 150 });
    client.on('error', reject);

    client.add(
      resolved.torrentInput,
      { path: downloadPath, announce: PUBLIC_TRACKERS },
      (torrent) => {
        console.log('Downloading:', torrent.name, '->', downloadPath);
        torrent.on('done', () => {
          console.log('Completed:', torrent.name);
          client.destroy(() => resolve(torrent.infoHash));
        });
        torrent.on('error', reject);
      }
    );
  });
}

module.exports = { plusSlides };
