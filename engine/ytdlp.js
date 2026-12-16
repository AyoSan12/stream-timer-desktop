// Auto-managed local yt-dlp resolver for TikTok & Instagram Reels mediashare.
//
// Mirrors engine/tunnel.js: finds <dataDir>/bin/yt-dlp.exe (or PATH), offers a
// 1-click download, and runs it ONLY through execFile with an argument array,
// a strict https host allowlist and a `--` terminator (never a shell).

import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';

const YTDLP_WIN_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe';
const ALLOWED_HOSTS = new Set([
  'tiktok.com', 'www.tiktok.com', 'm.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com',
  'instagram.com', 'www.instagram.com',
]);

/** Returns the normalized URL string when it is an https TikTok/Instagram URL, else null. */
export function validateYtdlpUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (!ALLOWED_HOSTS.has(u.hostname.toLowerCase())) return null;
  return u.toString();
}

export function createYtdlpManager({ dataDir, logger = () => {} }) {
  const exeName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  let state = { status: 'not_installed', lastError: null, path: null };

  function localBinPath() {
    return path.join(dataDir, 'bin', exeName);
  }

  function findBinary() {
    if (process.env.STREAM_TIMER_YTDLP_PATH && fs.existsSync(process.env.STREAM_TIMER_YTDLP_PATH)) {
      return process.env.STREAM_TIMER_YTDLP_PATH;
    }
    if (process.env.STREAM_TIMER_YTDLP_PATH === 'none') return null; // tests: force "not installed"
    const local = localBinPath();
    if (fs.existsSync(local)) return local;
    try {
      const cmd = process.platform === 'win32' ? 'where' : 'which';
      const out = execFileSync(cmd, ['yt-dlp'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
      const first = out.split(/\r?\n/)[0]?.trim();
      if (first && fs.existsSync(first)) return first;
    } catch { /* not on PATH */ }
    return null;
  }

  function getStatus() {
    if (state.status !== 'downloading') {
      const bin = findBinary();
      state.path = bin;
      if (bin) { state.status = 'ready'; state.lastError = null; } else if (state.status !== 'error') state.status = 'not_installed';
    }
    return { status: state.status, ready: state.status === 'ready', lastError: state.lastError };
  }

  async function install() {
    const existing = findBinary();
    if (existing) return getStatus();
    if (process.platform !== 'win32') {
      state = { status: 'error', lastError: 'Install yt-dlp with your package manager', path: null };
      return getStatus();
    }
    if (state.status === 'downloading') return getStatus();
    state.status = 'downloading';
    state.lastError = null;
    try {
      const target = localBinPath();
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const res = await fetch(YTDLP_WIN_URL, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`Failed to download yt-dlp (HTTP ${res.status})`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1_000_000 || buf[0] !== 0x4d || buf[1] !== 0x5a) throw new Error('Downloaded yt-dlp is not a valid Windows executable');
      const tmp = `${target}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, target);
      state.status = 'ready';
      logger('ytdlp_downloaded', { bytes: buf.length });
    } catch (err) {
      state.status = 'error';
      state.lastError = String(err && err.message || err).slice(0, 200);
    }
    return getStatus();
  }

  /**
   * Downloads the best MP4 (<= maxBytes) of a validated TikTok/Instagram URL into outFile
   * and returns parsed metadata { durationSec, title, uploader, ageLimit }.
   */
  function downloadTo(rawUrl, outFile, { maxBytes = 40 * 1024 * 1024, timeoutMs = 45_000 } = {}) {
    const url = validateYtdlpUrl(rawUrl);
    if (!url) return Promise.reject(new Error('url_not_allowed'));
    const bin = findBinary();
    if (!bin) return Promise.reject(new Error('ytdlp_not_installed'));
    const args = [
      '--ignore-config', '--no-playlist', '--no-warnings', '--no-progress',
      '--socket-timeout', '10',
      '-f', 'best[ext=mp4]/best',
      '--max-filesize', String(maxBytes),
      '--no-part', '--force-overwrites',
      '-o', outFile,
      '-j', '--no-simulate',
      '--', url,
    ];
    return new Promise((resolve, reject) => {
      execFile(bin, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
        if (err) return reject(new Error(err.killed ? 'ytdlp_timeout' : 'ytdlp_failed'));
        let meta = {};
        try { meta = JSON.parse(String(stdout).trim().split(/\r?\n/).pop() || '{}'); } catch { /* keep empty */ }
        if (!fs.existsSync(outFile)) return reject(new Error('ytdlp_no_output'));
        resolve({
          durationSec: Number(meta.duration) > 0 ? Number(meta.duration) : null,
          title: typeof meta.title === 'string' ? meta.title.slice(0, 200) : '',
          uploader: typeof meta.uploader === 'string' ? meta.uploader.slice(0, 80) : '',
          ageLimit: Number(meta.age_limit) || 0,
        });
      });
    });
  }

  return { getStatus, install, downloadTo, findBinary };
}
