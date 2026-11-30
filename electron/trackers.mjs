import fs from 'node:fs';
import path from 'node:path';
import parseTorrent from 'parse-torrent';

/**
 * Curated high-availability public trackers (UDP, HTTP/S, WebSocket)
 * injected into non-private torrents to accelerate peer discovery.
 */
export const PUBLIC_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.bittor.pw:1337/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.tiny-vps.com:6969/announce',
  'udp://tracker.cyberia.is:6969/announce',
  'udp://opentracker.i2p.rocks:6969/announce',
  'https://tracker.tamersunion.org:443/announce',
  'http://tracker.openbittorrent.com:80/announce',
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.webtorrent.dev'
];

const HEX_HASH_RE = /^[a-fA-F0-9]{40}$/;
const BASE32_HASH_RE = /^[a-zA-Z2-7]{32}$/;
const SHA256_HASH_RE = /^[a-fA-F0-9]{64}$/;

/**
 * Resolves any user-provided torrent source:
 * - magnet: URI
 * - 40-char hex / 32-char Base32 / 64-char SHA-256 infoHash
 * - Local .torrent file path or file:// URI
 * - HTTP/HTTPS .torrent file URL, magnet redirect, or HTML page containing magnet/.torrent links
 */
export async function resolveTorrentInput(rawInput) {
  const input = String(rawInput || '').trim();
  if (!input) {
    throw new Error('Please provide a magnet link, torrent URL, info hash, or .torrent file.');
  }

  // 1. Magnet link
  if (/^magnet:/i.test(input)) {
    const parsed = await parseTorrent(input);
    if (!parsed || !parsed.infoHash) {
      throw new Error('Invalid magnet URI (missing infoHash).');
    }
    return {
      sourceType: 'magnet',
      source: input,
      fileName: parsed.name || parsed.infoHash,
      torrentInput: input
    };
  }

  // 2. Raw InfoHash
  if (HEX_HASH_RE.test(input) || BASE32_HASH_RE.test(input) || SHA256_HASH_RE.test(input)) {
    const urn = SHA256_HASH_RE.test(input) ? `urn:btmh:1220${input.toLowerCase()}` : `urn:btih:${input.toLowerCase()}`;
    const magnet = `magnet:?xt=${urn}`;
    return {
      sourceType: 'infohash',
      source: input.toLowerCase(),
      fileName: input.toLowerCase(),
      torrentInput: magnet
    };
  }

  // 3. Local file path or file:// URI
  let localPath = input;
  if (/^file:\/\//i.test(input)) {
    try {
      localPath = decodeURIComponent(new URL(input).pathname);
      if (process.platform === 'win32' && localPath.startsWith('/')) {
        localPath = localPath.slice(1);
      }
    } catch {
      // Keep original string if URL parsing fails
    }
  }
  // Strip surrounding quotes if user copied path with quotes
  localPath = localPath.replace(/^["']|["']$/g, '');

  if (fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
    const buf = await fs.promises.readFile(localPath);
    const parsed = await parseTorrent(buf);
    if (!parsed || !parsed.infoHash) {
      throw new Error(`Invalid .torrent file: ${path.basename(localPath)}`);
    }
    return {
      sourceType: 'torrent-file',
      source: localPath,
      fileName: path.basename(localPath),
      torrentInput: buf
    };
  }

  // 4. HTTP / HTTPS URL (.torrent download, magnet redirect, or webpage with torrent/magnet links)
  if (/^https?:\/\//i.test(input)) {
    return await resolveHttpTorrentUrl(input);
  }

  throw new Error('Unsupported input. Use a magnet: link, http(s):// .torrent URL, info hash, or .torrent file.');
}

async function resolveHttpTorrentUrl(startUrl, depth = 0) {
  if (depth > 3) {
    throw new Error('Too many redirects while resolving torrent link.');
  }

  let currentUrl = startUrl;
  let response = null;

  for (let hop = 0; hop < 8; hop++) {
    response = await fetch(currentUrl, {
      redirect: 'manual',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) DayLightTorrent/2.0',
        'Accept': 'application/x-bittorrent, application/octet-stream, text/html;q=0.9, */*;q=0.8'
      },
      signal: AbortSignal.timeout(20000)
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) break;
      if (/^magnet:/i.test(location)) {
        const parsed = await parseTorrent(location);
        if (!parsed || !parsed.infoHash) {
          throw new Error('Redirected to an invalid magnet URI.');
        }
        return {
          sourceType: 'url-magnet',
          source: startUrl,
          fileName: parsed.name || parsed.infoHash,
          torrentInput: location
        };
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    break;
  }

  if (!response || !response.ok) {
    throw new Error(`HTTP ${response ? response.status : 'error'} while fetching torrent link.`);
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const buf = Buffer.from(await response.arrayBuffer());
  const looksBencoded = buf.length > 2 && buf[0] === 0x64; // 'd'

  if (
    contentType.includes('bittorrent') ||
    contentType.includes('octet-stream') ||
    /\.torrent(\?|$)/i.test(currentUrl) ||
    looksBencoded
  ) {
    try {
      const parsed = await parseTorrent(buf);
      if (parsed && parsed.infoHash) {
        return {
          sourceType: 'torrent-url',
          source: startUrl,
          fileName: parsed.name || path.basename(new URL(currentUrl).pathname) || `${parsed.infoHash}.torrent`,
          torrentInput: buf
        };
      }
    } catch {
      if (contentType.includes('bittorrent')) {
        throw new Error('The URL returned a corrupted .torrent file.');
      }
    }
  }

  if (contentType.includes('text/html') || buf.subarray(0, 256).toString('utf8').includes('<')) {
    const html = buf.toString('utf8');
    const magnetMatch = html.match(/magnet:\?xt=urn:(?:btih|btmh):[^"'\s<>]+/i);
    if (magnetMatch) {
      const magnetUri = magnetMatch[0].replace(/&amp;/g, '&');
      const parsed = await parseTorrent(magnetUri);
      if (parsed && parsed.infoHash) {
        return {
          sourceType: 'url-magnet',
          source: startUrl,
          fileName: parsed.name || parsed.infoHash,
          torrentInput: magnetUri
        };
      }
    }

    const torrentHref = html.match(/href\s*=\s*["']([^"']+\.torrent(?:\?[^"']*)?)["']/i);
    if (torrentHref) {
      const nextUrl = new URL(torrentHref[1].replace(/&amp;/g, '&'), currentUrl).toString();
      return await resolveHttpTorrentUrl(nextUrl, depth + 1);
    }

    throw new Error('No .torrent file or magnet link was found at that webpage URL.');
  }

  throw new Error('URL did not return a valid .torrent file or magnet link.');
}
