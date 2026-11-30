# DayLight Torrent 2.0

A professional desktop BitTorrent client built with Electron and WebTorrent.

## Launch Desktop App
```bash
npm start
```
Or double-click `Launch DayLight Torrent.bat` (or run `node link_site.cjs`).

## Features
- **Native Desktop UI** — launches directly as a desktop window with system tray background support (no manual browser URL needed).
- **Universal Torrent Support** — paste `magnet:` links, `http(s)://` `.torrent` URLs (including redirects and torrent pages), raw info hashes, local `.torrent` paths, or drag & drop / browse `.torrent` files.
- **Persistent Resume Across Restarts & Reboots** — saves torrent metadata, bitfields, and download state so paused or active downloads resume right where they left off even after closing the app or restarting Windows (with optional auto-launch at login).
- **Pause, Resume, Clear & History** — per-torrent and bulk pause/resume, selective file downloading, clear completed, and persistent activity history with re-download & clear options.
- **Speed Optimization** — raised peer connection limits (up to 300, default 150), DHT + PEX + LSD + uTP + WebSeeds, direct disk chunk storage, automatic public tracker boost, custom trackers, and manual peer re-announce.

## Run Tests
```bash
npm test
```
