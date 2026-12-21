import { DurableObject } from 'cloudflare:workers';

const MAX_BODY_BYTES = 65536; // 64 KB
const RATE_LIMIT_PER_MIN = 60;
const MAX_BUFFER_ROWS = 50;
const BUFFER_TTL_MS = 24 * 60 * 60 * 1000;
const PROVIDER_RE = /^[a-z0-9_-]{2,32}$/;
const CHANNEL_RE = /^[a-f0-9]{24,64}$/;
const TOKEN_RE = /^[a-f0-9]{32,128}$/;

const SKIP_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'accept-encoding',
  'cookie',
  'x-real-ip',
]);

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function sha256Hex(str) {
  const data = new TextEncoder().encode(String(str || ''));
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) {
    return false;
  }
  const enc = new TextEncoder();
  return crypto.subtle.timingSafeEqual(enc.encode(a), enc.encode(b));
}

function pickForwardHeaders(headers) {
  const out = {};
  let count = 0;
  for (const [rawKey, rawVal] of headers.entries()) {
    if (count >= 40) break;
    const key = String(rawKey).toLowerCase();
    if (SKIP_HEADERS.has(key) || key.startsWith('cf-') || key.startsWith('x-forwarded-')) continue;
    out[key] = String(rawVal ?? '').slice(0, 1024);
    count += 1;
  }
  return out;
}

async function readBoundedBytes(request, maxBytes) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error('payload_too_large');
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel('payload_too_large').catch(() => {});
        throw new Error('payload_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export class RelayChannelDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.recentHits = [];
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS buffer (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          body_b64 TEXT NOT NULL,
          headers_json TEXT NOT NULL,
          received_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_buffer_received ON buffer (received_at_ms);
      `);
    });
  }

  async fetch(request) {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'upgrade_required' }, { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, ['client']);
    server.serializeAttachment({ authed: false, connectedAtMs: Date.now() });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message === 'ping') return;
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'auth') {
      const token = typeof msg.token === 'string' ? msg.token.trim().toLowerCase() : '';
      if (!TOKEN_RE.test(token)) {
        try {
          ws.send(JSON.stringify({ type: 'error', error: 'unauthorized' }));
          ws.close(4003, 'unauthorized');
        } catch { /* ignore */ }
        return;
      }
      const incomingHash = await sha256Hex(token);
      const existing = this.ctx.storage.sql
        .exec('SELECT value FROM meta WHERE key = ?', 'owner_hash')
        .toArray()[0];
      if (!existing) {
        this.ctx.storage.sql.exec('INSERT INTO meta (key, value) VALUES (?, ?)', 'owner_hash', incomingHash);
      } else if (!timingSafeEqualHex(incomingHash, existing.value)) {
        try {
          ws.send(JSON.stringify({ type: 'error', error: 'unauthorized' }));
          ws.close(4003, 'unauthorized');
        } catch { /* ignore */ }
        return;
      }

      for (const peer of this.ctx.getWebSockets('client')) {
        if (peer !== ws) {
          try { peer.close(4001, 'replaced'); } catch { /* ignore */ }
        }
      }
      ws.serializeAttachment({ authed: true, authedAtMs: Date.now() });

      const cutoff = Date.now() - BUFFER_TTL_MS;
      this.ctx.storage.sql.exec('DELETE FROM buffer WHERE received_at_ms < ?', cutoff);
      const rows = this.ctx.storage.sql
        .exec('SELECT id, provider, body_b64, headers_json, received_at_ms FROM buffer ORDER BY received_at_ms ASC')
        .toArray();

      ws.send(JSON.stringify({ type: 'ready', bufferedCount: rows.length }));
      for (const row of rows) {
        let headers = {};
        try { headers = JSON.parse(row.headers_json) || {}; } catch { headers = {}; }
        ws.send(JSON.stringify({
          type: 'webhook',
          id: row.id,
          provider: row.provider,
          bodyBase64: row.body_b64,
          headers,
          receivedAtMs: row.received_at_ms,
        }));
      }
      return;
    }

    if (msg.type === 'ack') {
      const att = ws.deserializeAttachment();
      if (!att || !att.authed) return;
      if (typeof msg.id === 'string' && msg.id.length > 0 && msg.id.length <= 80) {
        this.ctx.storage.sql.exec('DELETE FROM buffer WHERE id = ?', msg.id);
      }
    }
  }

  async ingestWebhook({ provider, bodyBase64, headers, receivedAtMs }) {
    const now = Date.now();
    this.recentHits = this.recentHits.filter((t) => now - t < 60_000);
    if (this.recentHits.length >= RATE_LIMIT_PER_MIN) {
      return { rateLimited: true };
    }
    this.recentHits.push(now);

    const id = crypto.randomUUID();
    const ts = Number.isFinite(Number(receivedAtMs)) ? Number(receivedAtMs) : now;
    const cutoff = now - BUFFER_TTL_MS;

    this.ctx.storage.sql.exec('DELETE FROM buffer WHERE received_at_ms < ?', cutoff);
    this.ctx.storage.sql.exec(
      'INSERT INTO buffer (id, provider, body_b64, headers_json, received_at_ms) VALUES (?, ?, ?, ?, ?)',
      id,
      provider,
      bodyBase64,
      JSON.stringify(headers || {}),
      ts,
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM buffer WHERE id NOT IN (SELECT id FROM buffer ORDER BY received_at_ms DESC LIMIT ${MAX_BUFFER_ROWS})`,
    );

    await this.ctx.storage.setAlarm(now + BUFFER_TTL_MS);

    const frame = JSON.stringify({
      type: 'webhook',
      id,
      provider,
      bodyBase64,
      headers: headers || {},
      receivedAtMs: ts,
    });
    let deliveredCount = 0;
    for (const ws of this.ctx.getWebSockets('client')) {
      const att = ws.deserializeAttachment();
      if (att && att.authed) {
        try {
          ws.send(frame);
          deliveredCount += 1;
        } catch { /* socket closing */ }
      }
    }
    return { ok: true, id, delivered: deliveredCount > 0, buffered: true };
  }

  async alarm() {
    const now = Date.now();
    this.ctx.storage.sql.exec('DELETE FROM buffer WHERE received_at_ms < ?', now - BUFFER_TTL_MS);
    const oldest = this.ctx.storage.sql
      .exec('SELECT received_at_ms FROM buffer ORDER BY received_at_ms ASC LIMIT 1')
      .toArray()[0];
    if (oldest) {
      await this.ctx.storage.setAlarm(Number(oldest.received_at_ms) + BUFFER_TTL_MS);
    }
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(code, reason); } catch { /* ignore */ }
  }

  async webSocketError(ws) {
    try { ws.close(1011, 'ws_error'); } catch { /* ignore */ }
  }
}

function matchIngestRoute(pathname) {
  const m1 = /^\/api\/ingest\/([^/]+)\/([^/]+)\/?$/.exec(pathname);
  if (m1) {
    return {
      provider: decodeURIComponent(m1[1]).toLowerCase(),
      channelId: decodeURIComponent(m1[2]).toLowerCase(),
    };
  }
  const m2 = /^\/in\/([^/]+)\/([^/]+)\/?$/.exec(pathname);
  if (m2) {
    return {
      channelId: decodeURIComponent(m2[1]).toLowerCase(),
      provider: decodeURIComponent(m2[2]).toLowerCase(),
    };
  }
  return null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (request.method === 'GET' && p === '/health') {
      return Response.json({ ok: true, service: 'stream-timer-relay', version: '1.0.0' });
    }

    const ingest = matchIngestRoute(p);
    if (ingest) {
      const { provider, channelId } = ingest;
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204 });
      }
      if (!PROVIDER_RE.test(provider) || !CHANNEL_RE.test(channelId)) {
        return Response.json({ error: 'invalid_route_params' }, { status: 400 });
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (request.method === 'HEAD') {
          return new Response(null, { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return Response.json({ ok: true, provider, ready: true }, { status: 200 });
      }
      if (request.method === 'POST') {
        let bodyBytes;
        try {
          bodyBytes = await readBoundedBytes(request, MAX_BODY_BYTES);
        } catch (err) {
          if (err && err.message === 'payload_too_large') {
            return Response.json({ error: 'payload_too_large' }, { status: 413 });
          }
          return Response.json({ error: 'invalid_body' }, { status: 400 });
        }
        const stub = env.RELAY_HUB.getByName(channelId);
        const res = await stub.ingestWebhook({
          provider,
          bodyBase64: bytesToBase64(bodyBytes),
          headers: pickForwardHeaders(request.headers),
          receivedAtMs: Date.now(),
        });
        if (res && res.rateLimited) {
          return Response.json({ error: 'rate_limited' }, { status: 429 });
        }
        return Response.json(res, { status: 200 });
      }
    }

    if (request.method === 'GET') {
      const mWs = /^\/ws\/([^/]+)\/?$/.exec(p);
      if (mWs) {
        const channelId = decodeURIComponent(mWs[1]).toLowerCase();
        if (!CHANNEL_RE.test(channelId)) {
          return Response.json({ error: 'invalid_channel_id' }, { status: 400 });
        }
        if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
          return Response.json({ error: 'upgrade_required' }, { status: 426 });
        }
        const stub = env.RELAY_HUB.getByName(channelId);
        return stub.fetch(request);
      }
    }

    return Response.json({ error: 'not_found' }, { status: 404 });
  },
};
