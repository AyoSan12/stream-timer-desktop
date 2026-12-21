// 1-Click Local Webhook Tunnel & Permanent Cloud Relay Manager.
//
// Outbound WebSockets (Streamlabs, StreamElements, Trakteer WS, TipeeeStream,
// DonationAlerts) work 100% locally with zero setup.
// For inbound webhook platforms (Tako.id, Saweria, SociaBuzz, Ko-fi, Buy Me a Coffee,
// Tiltify, Chzzk, LivePix, ECPay), this manager supports three modes:
//   1. Permanent Blind Cloud Relay (Default, free for all users): maintains 1
//      outbound WebSocket to Cloudflare Workers + Durable Objects so the creator gets
//      a single permanent HTTPS URL that never resets across restarts.
//   2. Cloudflare Quick Tunnel (`cloudflared tunnel --url http://127.0.0.1:<port>`).
//   3. User-configured custom public HTTPS URL (reverse proxy / ngrok / domain).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';

const TRYCLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const CLOUDFLARED_WIN_URL = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';
export const DEFAULT_RELAY_URL = (process.env.STREAM_TIMER_RELAY_URL || 'https://stream-timer-relay.streamtimer-relay.workers.dev').replace(/\/+$/, '');

export function isEphemeralQuickTunnelUrl(url) {
  const clean = typeof url === 'string' ? url.trim() : '';
  if (!clean) return false;
  try {
    const host = new URL(clean).hostname.toLowerCase();
    return host === 'trycloudflare.com' || host.endsWith('.trycloudflare.com');
  } catch {
    return false;
  }
}

export function deriveRelayCredentials(webhookSecret) {
  const sec = String(webhookSecret || '');
  return {
    channelId: crypto.createHash('sha256').update(`st-ch:${sec}`).digest('hex').slice(0, 32),
    wsAuth: crypto.createHash('sha256').update(`st-ws:${sec}`).digest('hex'),
  };
}

export function createTunnelManager({ dataDir, getLocalPort, onRelayWebhook = null, logger = () => {} }) {
  let child = null;
  let customUrl = '';
  let relayWs = null;
  let relayPingTimer = null;
  let relayRetryTimer = null;
  let relayGen = 0;
  let relaySecret = '';
  let relayBase = DEFAULT_RELAY_URL;
  let relayBackoffMs = 1000;

  let state = {
    mode: 'off', // 'off' | 'relay' | 'custom' | 'cloudflared'
    status: 'stopped', // 'stopped' | 'downloading' | 'starting' | 'active' | 'reconnecting' | 'error'
    publicUrl: '',
    channelId: '',
    permanent: false,
    relayUrl: DEFAULT_RELAY_URL,
    bufferedDelivered: 0,
    lastError: null,
    binaryAvailable: false,
  };

  function localBinPath() {
    return path.join(dataDir, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  }

  function findBinary() {
    const local = localBinPath();
    if (fs.existsSync(local)) return local;
    try {
      const cmd = process.platform === 'win32' ? 'where' : 'which';
      const out = execFileSync(cmd, ['cloudflared'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const first = out.split(/\r?\n/)[0]?.trim();
      if (first && fs.existsSync(first)) return first;
    } catch { /* not on PATH */ }
    return null;
  }

  state.binaryAvailable = Boolean(findBinary());

  function stopProcess() {
    if (child) {
      const ref = child;
      child = null;
      try { ref.kill(); } catch { /* ignore */ }
    }
  }

  function stopRelay() {
    relayGen += 1;
    if (relayPingTimer) { clearInterval(relayPingTimer); relayPingTimer = null; }
    if (relayRetryTimer) { clearTimeout(relayRetryTimer); relayRetryTimer = null; }
    if (relayWs) {
      const ws = relayWs;
      relayWs = null;
      try { ws.close(1000, 'stopped'); } catch { /* ignore */ }
    }
  }

  async function ensureBinary() {
    const existing = findBinary();
    if (existing) { state.binaryAvailable = true; return existing; }
    if (process.platform !== 'win32') {
      throw new Error('cloudflared binary not found on PATH');
    }
    state.status = 'downloading';
    state.lastError = null;
    const target = localBinPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const res = await fetch(CLOUDFLARED_WIN_URL, { redirect: 'follow' });
    if (!res.ok) throw new Error(`Failed to download cloudflared (HTTP ${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, target);
    state.binaryAvailable = true;
    logger('tunnel_binary_downloaded', { bytes: buf.length });
    return target;
  }

  function openRelaySocket(gen, { waitReady = false } = {}) {
    if (gen !== relayGen || state.mode !== 'relay' || !relaySecret) return Promise.resolve(false);
    const { channelId, wsAuth } = deriveRelayCredentials(relaySecret);
    const wsBase = relayBase.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
    const wsUrl = `${wsBase}/ws/${channelId}`;

    let resolvedReady = false;
    let resolveReady = () => {};
    const readyPromise = waitReady
      ? new Promise((r) => {
          resolveReady = (val) => {
            if (!resolvedReady) { resolvedReady = true; r(val); }
          };
          const t = setTimeout(() => resolveReady(false), 4000);
          if (typeof t.unref === 'function') t.unref();
        })
      : Promise.resolve(false);

    let ws;
    try {
      ws = new globalThis.WebSocket(wsUrl);
    } catch (err) {
      state.status = 'error';
      state.lastError = String(err && err.message || err);
      resolveReady(false);
      return readyPromise;
    }
    relayWs = ws;

    ws.addEventListener('open', () => {
      if (gen !== relayGen || ws !== relayWs) return;
      try {
        ws.send(JSON.stringify({ type: 'auth', token: wsAuth }));
      } catch { /* close will handle */ }
      if (relayPingTimer) clearInterval(relayPingTimer);
      relayPingTimer = setInterval(() => {
        if (gen === relayGen && ws === relayWs && ws.readyState === 1) {
          try { ws.send('ping'); } catch { /* ignore */ }
        }
      }, 30_000);
      if (typeof relayPingTimer.unref === 'function') relayPingTimer.unref();
    });

    ws.addEventListener('message', async (ev) => {
      if (gen !== relayGen || ws !== relayWs) return;
      const raw = typeof ev.data === 'string' ? ev.data : '';
      if (!raw || raw === 'pong') return;
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ready') {
        state.status = 'active';
        state.lastError = null;
        relayBackoffMs = 1000;
        logger('relay_active', { channelId, bufferedCount: msg.bufferedCount || 0 });
        resolveReady(true);
        return;
      }

      if (msg.type === 'webhook') {
        try {
          const rawBodyBuffer = Buffer.from(String(msg.bodyBase64 || ''), 'base64');
          if (typeof onRelayWebhook === 'function') {
            await onRelayWebhook({
              provider: String(msg.provider || '').toLowerCase(),
              rawBodyBuffer,
              headers: msg.headers && typeof msg.headers === 'object' ? msg.headers : {},
              receivedAtMs: msg.receivedAtMs || Date.now(),
            });
          }
          state.bufferedDelivered += 1;
          if (ws.readyState === 1 && msg.id) {
            ws.send(JSON.stringify({ type: 'ack', id: msg.id }));
          }
        } catch (err) {
          logger('relay_webhook_error', { message: String(err && err.message || err).slice(0, 160) });
        }
        return;
      }

      if (msg.type === 'error') {
        state.status = 'error';
        state.lastError = String(msg.error || 'relay_error');
        resolveReady(false);
      }
    });

    const handleDisconnect = (code) => {
      if (relayPingTimer) { clearInterval(relayPingTimer); relayPingTimer = null; }
      if (ws === relayWs) relayWs = null;
      resolveReady(false);
      if (gen !== relayGen || state.mode !== 'relay') return;
      if (code === 4001 || code === 4003) {
        if (code === 4003) {
          state.status = 'error';
          state.lastError = 'Relay auth rejected';
        }
        return;
      }
      state.status = 'reconnecting';
      const jitter = Math.floor(Math.random() * 400);
      const wait = Math.min(30_000, relayBackoffMs) + jitter;
      relayBackoffMs = Math.min(30_000, relayBackoffMs * 2);
      relayRetryTimer = setTimeout(() => {
        relayRetryTimer = null;
        openRelaySocket(gen, { waitReady: false });
      }, wait);
      if (typeof relayRetryTimer.unref === 'function') relayRetryTimer.unref();
    };

    ws.addEventListener('close', (ev) => handleDisconnect(ev.code));
    ws.addEventListener('error', () => {
      if (ws.readyState !== 1) state.lastError = state.lastError || 'Relay connection failed';
    });

    return readyPromise;
  }

  async function startRelay({ webhookSecret, relayBaseUrl = DEFAULT_RELAY_URL, waitReady = true, force = false } = {}) {
    const cleanBase = (typeof relayBaseUrl === 'string' && relayBaseUrl.trim() ? relayBaseUrl.trim() : DEFAULT_RELAY_URL).replace(/\/+$/, '');
    const sec = String(webhookSecret || '').trim();
    if (!force && state.mode === 'relay' && relaySecret === sec && relayBase === cleanBase && (state.status === 'active' || state.status === 'starting')) {
      return getStatus();
    }
    stopProcess();
    stopRelay();
    customUrl = '';
    if (!sec) {
      state.mode = 'off';
      state.status = 'error';
      state.permanent = false;
      state.channelId = '';
      state.publicUrl = '';
      state.lastError = 'Missing profile webhook secret';
      return getStatus();
    }
    const { channelId } = deriveRelayCredentials(sec);
    relaySecret = sec;
    relayBase = cleanBase;
    relayBackoffMs = 1000;
    state.mode = 'relay';
    state.status = 'starting';
    state.publicUrl = cleanBase;
    state.relayUrl = cleanBase;
    state.channelId = channelId;
    state.permanent = true;
    state.lastError = null;

    const gen = relayGen;
    const p = openRelaySocket(gen, { waitReady });
    if (waitReady) await p;
    return getStatus();
  }

  async function startCloudflared() {
    stopProcess();
    stopRelay();
    customUrl = '';
    state.mode = 'cloudflared';
    state.permanent = false;
    state.channelId = '';
    state.lastError = null;
    state.publicUrl = '';
    try {
      const bin = await ensureBinary();
      state.status = 'starting';
      const localUrl = `http://127.0.0.1:${getLocalPort()}`;
      const proc = spawn(bin, ['tunnel', '--url', localUrl, '--no-autoupdate'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      child = proc;

      const handleChunk = (chunk) => {
        const text = String(chunk || '');
        const m = text.match(TRYCLOUDFLARE_RE);
        if (m && proc === child) {
          state.publicUrl = m[0].replace(/\/+$/, '');
          state.status = 'active';
          state.lastError = null;
          logger('tunnel_active', { publicUrl: state.publicUrl });
        }
      };
      proc.stdout.on('data', handleChunk);
      proc.stderr.on('data', handleChunk);
      proc.on('exit', (code) => {
        if (proc === child) {
          child = null;
          if (state.mode === 'cloudflared') {
            state.status = 'stopped';
            state.publicUrl = '';
            if (code !== 0 && code !== null) state.lastError = `Tunnel exited with code ${code}`;
          }
        }
      });

      // Wait up to 12s for URL discovery
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline && proc === child && !state.publicUrl) {
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!state.publicUrl && proc === child) {
        state.lastError = 'Timed out waiting for Cloudflare Quick Tunnel URL';
        state.status = 'error';
      }
    } catch (err) {
      state.status = 'error';
      state.lastError = String(err && err.message || err);
    }
    return getStatus();
  }

  function setCustomUrl(url) {
    const clean = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
    if (clean && isEphemeralQuickTunnelUrl(clean)) {
      return {
        ...getStatus(),
        rejected: true,
        lastError: 'Temporary trycloudflare.com URLs expire on restart. Use Permanent Relay (Free) or your own domain.',
      };
    }
    stopProcess();
    stopRelay();
    state.permanent = false;
    state.channelId = '';
    if (!clean) {
      customUrl = '';
      state.mode = 'off';
      state.status = 'stopped';
      state.publicUrl = '';
      state.lastError = null;
      return getStatus();
    }
    try {
      const parsed = new URL(clean);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('Must start with https://');
      customUrl = clean;
      state.mode = 'custom';
      state.status = 'active';
      state.publicUrl = clean;
      state.lastError = null;
    } catch (err) {
      state.status = 'error';
      state.lastError = String(err && err.message || 'Invalid URL');
    }
    return getStatus();
  }

  function stop() {
    stopProcess();
    stopRelay();
    customUrl = '';
    relaySecret = '';
    state.mode = 'off';
    state.status = 'stopped';
    state.publicUrl = '';
    state.channelId = '';
    state.permanent = false;
    state.lastError = null;
    return getStatus();
  }

  function getStatus() {
    state.binaryAvailable = Boolean(findBinary());
    return {
      ...state,
      effectiveBaseUrl: state.publicUrl || `http://127.0.0.1:${getLocalPort()}`,
      customUrl,
    };
  }

  return { startRelay, startCloudflared, setCustomUrl, stop, getStatus };
}
