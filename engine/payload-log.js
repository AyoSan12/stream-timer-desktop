// Raw Payload Inspector store: redacts secrets BEFORE anything touches SQLite,
// truncates at 16 KB and keeps only the newest 50 rows per profile.

import crypto from 'node:crypto';
import { nowMs } from './clock.js';

const MAX_ROWS = 50;
const MAX_JSON = 16 * 1024;
const REDACTED = '<REDACTED>';
const SECRET_HEADERS = new Set([
  'authorization', 'x-tako-signature', 'x-webhook-token', 'x-sociabuzz-token', 'x-signature-sha256',
  'x-tiltify-signature', 'x-kofi-token', 'x-kofi-signature', 'cookie', 'set-cookie', 'x-webhook-secret',
  'x-buymeacoffee-signature', 'x-sociabuzz-signature', 'x-socialbuzz-signature', 'chzzk-event-signature',
  'x-trakteer-signature', 'x-doneru-signature', 'proxy-authorization',
]);
const SECRET_KEY_RE = /^(verification_token|token|webhook_token|webhooksecret|webhook_secret|secret|signature|access_token|accesstoken|apikey|api_key|jwttoken|jwt|sockettoken|password|authorization)$/i;

export function redactHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const key = String(k).toLowerCase();
    out[key] = SECRET_HEADERS.has(key) || /signature|token|secret/.test(key) ? REDACTED : String(Array.isArray(v) ? v.join(', ') : v).slice(0, 300);
  }
  return out;
}

export function redactPayload(value, depth = 0) {
  if (depth > 8) return '[depth]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactPayload(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_RE.test(k) && v !== null && v !== '' ? REDACTED : redactPayload(v, depth + 1);
    }
    return out;
  }
  return value;
}

function toJson(value) {
  const s = JSON.stringify(value ?? null) ?? 'null';
  return s.length > MAX_JSON ? JSON.stringify({ truncated: true, preview: s.slice(0, MAX_JSON - 64) }) : s;
}

/** payload may be an object or a raw string body (parsed when JSON / form-encoded). */
export function recordPayloadLog(db, { provider, transport = 'webhook', ok = true, error = null, mediaDetected = null, headers = {}, payload = null }) {
  let body = payload;
  if (typeof body === 'string') {
    const raw = body;
    try { body = JSON.parse(raw); } catch {
      try {
        const sp = new URLSearchParams(raw);
        body = sp.has('data') ? JSON.parse(sp.get('data')) : Object.fromEntries(sp.entries());
      } catch { body = { raw: raw.slice(0, 2000) }; }
    }
  }
  try {
    db.prepare(
      `INSERT INTO raw_payload_log (log_id, provider, transport, ok, error_msg, media_detected, headers_json, payload_json, received_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `pl-${crypto.randomUUID()}`,
      String(provider || 'unknown').slice(0, 40),
      ['webhook', 'socket', 'manual'].includes(transport) ? transport : 'webhook',
      ok ? 1 : 0,
      error ? String(error).slice(0, 200) : null,
      mediaDetected ? String(mediaDetected).slice(0, 40) : null,
      toJson(redactHeaders(headers)),
      toJson(redactPayload(body)),
      nowMs(),
    );
    db.prepare(
      `DELETE FROM raw_payload_log WHERE log_id NOT IN (SELECT log_id FROM raw_payload_log ORDER BY received_at_ms DESC, rowid DESC LIMIT ${MAX_ROWS})`,
    ).run();
  } catch { /* the inspector must never break donation ingest */ }
}

export function readPayloadLogs(db, { provider = '', limit = MAX_ROWS } = {}) {
  const lim = Math.min(MAX_ROWS, Math.max(1, Math.trunc(Number(limit) || MAX_ROWS)));
  const rows = provider
    ? db.prepare('SELECT * FROM raw_payload_log WHERE provider = ? ORDER BY received_at_ms DESC, rowid DESC LIMIT ?').all(String(provider), lim)
    : db.prepare('SELECT * FROM raw_payload_log ORDER BY received_at_ms DESC, rowid DESC LIMIT ?').all(lim);
  const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
  return rows.map((r) => ({
    logId: r.log_id,
    provider: r.provider,
    transport: r.transport,
    ok: r.ok === 1,
    error: r.error_msg,
    mediaDetected: r.media_detected,
    headers: parse(r.headers_json) || {},
    payload: parse(r.payload_json),
    receivedAtMs: r.received_at_ms,
  }));
}

export function clearPayloadLogs(db) {
  return db.prepare('DELETE FROM raw_payload_log').run().changes;
}
