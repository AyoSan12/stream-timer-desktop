// Mediashare Safety Shield: Hold-Before-Live moderation helpers, local + synced blocklist,
// and optional BYOK AI Media Pre-Screen (OpenAI-compatible chat/completions).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { detectMediaUrl } from './media-url.js';
import { assertPublicUrl } from './media-resolver.js';

export const SAFETY_HOLD_MODES = ['off', 'all', 'sources'];
export const AI_SAFETY_MODES = ['simple', 'advanced'];
export const AI_SAFETY_SENSITIVITIES = ['balanced', 'strict'];
export const AI_SAFETY_FLAG_ACTIONS = ['hold', 'block'];
export const AI_SAFETY_ERROR_ACTIONS = ['hold', 'allow'];

export const AI_SAFETY_PRESETS = {
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter (Muse Ember 1.1)',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'meta/muse-ember-1.1',
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini (2.5 Flash-Lite)',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash-lite',
  },
  openai: {
    id: 'openai',
    label: 'OpenAI (GPT-4o Mini)',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
  },
  custom: {
    id: 'custom',
    label: 'Custom OpenAI-Compatible Endpoint',
    baseUrl: '',
    defaultModel: '',
  },
};

function safeJsonRead(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function atomicJsonWrite(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export function canonicalMediaFingerprint(obj) {
  if (!obj || typeof obj !== 'object') return { key: '', hash: '', sourceType: '', canonicalId: '' };
  const sourceType = String(obj.sourceType || '').trim().toLowerCase();
  const canonicalId = String(obj.canonicalId || obj.youtubeId || obj.rawUrl || '').trim();
  const key = sourceType && canonicalId ? `${sourceType}:${canonicalId}` : '';
  const hash = key ? crypto.createHash('sha256').update(key).digest('hex') : '';
  return { key, hash, sourceType, canonicalId };
}

export function shouldHoldMedia(safetyCfg, detected) {
  if (!safetyCfg || !detected) return false;
  if (safetyCfg.holdMode === 'all') return true;
  if (safetyCfg.holdMode === 'sources') {
    return Boolean(safetyCfg.holdSources && safetyCfg.holdSources[detected.sourceType]);
  }
  return false;
}

export function maskApiKey(key) {
  const s = typeof key === 'string' ? key.trim() : '';
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export function parseAiModerationJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return { verdict: 'suspicious', confidence: 0.5, categories: [], reason: 'empty_ai_response' };
  const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  let parsed = null;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    const m = /\{[\s\S]*\}/.exec(stripped);
    if (m) {
      try { parsed = JSON.parse(m[0]); } catch { parsed = null; }
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    const lower = raw.toLowerCase();
    const verdict = /\b(nsfw|explicit|nudity|porn|gore|sexual)\b/.test(lower)
      ? 'nsfw'
      : (/\b(safe|clean|benign)\b/.test(lower) ? 'safe' : 'suspicious');
    return { verdict, confidence: 0.6, categories: [], reason: raw.slice(0, 180) };
  }
  const vRaw = String(parsed.verdict || '').trim().toLowerCase();
  const verdict = vRaw === 'safe' || vRaw === 'nsfw' || vRaw === 'suspicious' ? vRaw : 'suspicious';
  const confNum = Number(parsed.confidence);
  const confidence = Number.isFinite(confNum) ? Math.max(0, Math.min(1, confNum)) : 0.7;
  const categories = Array.isArray(parsed.categories)
    ? parsed.categories.map((c) => String(c || '').trim().slice(0, 40)).filter(Boolean).slice(0, 8)
    : [];
  const reason = String(parsed.reason || '').trim().slice(0, 180) || verdict;
  return { verdict, confidence, categories, reason };
}

export function isAiVerdictFlagged(parsed, sensitivity = 'balanced') {
  if (!parsed || typeof parsed !== 'object') return true;
  if (parsed.verdict === 'nsfw') return true;
  if (sensitivity === 'strict') {
    return parsed.verdict === 'suspicious' || (parsed.verdict !== 'safe' && Number(parsed.confidence) >= 0.5);
  }
  return parsed.verdict === 'suspicious' && Number(parsed.confidence) >= 0.7;
}

export function createSafetySecretsStore({ dataDir }) {
  const filePath = path.join(dataDir, 'safety-secrets.json');
  let state = safeJsonRead(filePath, { apiKey: '' });
  if (!state || typeof state !== 'object') state = { apiKey: '' };

  return {
    getApiKey() {
      return typeof state.apiKey === 'string' ? state.apiKey.trim() : '';
    },
    setApiKey(rawKey) {
      const clean = typeof rawKey === 'string' ? rawKey.trim().slice(0, 512) : '';
      state = { apiKey: clean, updatedAtMs: Date.now() };
      atomicJsonWrite(filePath, state);
      return this.getPublicStatus();
    },
    clearApiKey() {
      state = { apiKey: '', updatedAtMs: Date.now() };
      atomicJsonWrite(filePath, state);
      return this.getPublicStatus();
    },
    getPublicStatus() {
      const key = this.getApiKey();
      return { hasApiKey: Boolean(key), apiKeyMasked: maskApiKey(key) };
    },
  };
}

export function createBlocklistStore({ dataDir, logger = () => {} }) {
  const filePath = path.join(dataDir, 'media-blocklist.json');
  const defaultState = () => ({
    version: 1,
    localEntries: [],
    communityEntries: [],
    syncMeta: { feedUrl: '', lastSyncedAtMs: 0, lastError: null, communityCount: 0 },
  });

  let state = safeJsonRead(filePath, null);
  if (!state || typeof state !== 'object' || !Array.isArray(state.localEntries)) {
    state = defaultState();
    atomicJsonWrite(filePath, state);
  }
  if (!Array.isArray(state.communityEntries)) state.communityEntries = [];
  if (!state.syncMeta || typeof state.syncMeta !== 'object') {
    state.syncMeta = defaultState().syncMeta;
  }

  function save() {
    atomicJsonWrite(filePath, state);
  }

  function entryFromInput({ detected = null, rawUrl = '', label = '', reason = '' } = {}) {
    let fp = detected ? canonicalMediaFingerprint(detected) : { key: '', hash: '', sourceType: '', canonicalId: '' };
    const cleanUrl = typeof rawUrl === 'string' ? rawUrl.trim().slice(0, 500) : '';
    if (!fp.key && cleanUrl) {
      const parsed = detectMediaUrl(cleanUrl);
      if (parsed) fp = canonicalMediaFingerprint(parsed);
      else {
        fp = {
          key: `url:${cleanUrl}`,
          hash: crypto.createHash('sha256').update(`url:${cleanUrl}`).digest('hex'),
          sourceType: 'url',
          canonicalId: cleanUrl,
        };
      }
    }
    if (!fp.hash) return null;
    return {
      hash: fp.hash,
      key: fp.key,
      sourceType: fp.sourceType || 'unknown',
      rawUrl: cleanUrl || (detected?.rawUrl ? String(detected.rawUrl).slice(0, 500) : fp.canonicalId),
      label: String(label || '').trim().slice(0, 80),
      reason: String(reason || 'Blocked').trim().slice(0, 140),
      addedAtMs: Date.now(),
    };
  }

  return {
    check(detectedOrResolved) {
      const fp = canonicalMediaFingerprint(detectedOrResolved);
      if (!fp.hash && !fp.key) return { blocked: false };
      const localHit = state.localEntries.find((e) => (fp.hash && e.hash === fp.hash) || (fp.key && e.key === fp.key));
      if (localHit) {
        return { blocked: true, source: 'local', reason: localHit.reason || 'Blocked locally', hash: localHit.hash, key: localHit.key };
      }
      const commHit = state.communityEntries.find((e) => (fp.hash && e.hash === fp.hash) || (fp.key && e.key === fp.key));
      if (commHit) {
        return { blocked: true, source: 'community', reason: commHit.reason || 'Community blocklist', hash: commHit.hash, key: commHit.key };
      }
      return { blocked: false };
    },
    addLocal(input = {}) {
      const entry = entryFromInput(input);
      if (!entry) return { ok: false, error: 'invalid_media' };
      const existingIdx = state.localEntries.findIndex((e) => e.hash === entry.hash);
      if (existingIdx >= 0) {
        state.localEntries[existingIdx] = { ...state.localEntries[existingIdx], ...entry };
      } else {
        state.localEntries.unshift(entry);
        if (state.localEntries.length > 5000) state.localEntries.length = 5000;
      }
      save();
      return { ok: true, entry };
    },
    removeLocal(hash) {
      const target = String(hash || '').trim();
      const before = state.localEntries.length;
      state.localEntries = state.localEntries.filter((e) => e.hash !== target);
      if (state.localEntries.length !== before) save();
      return { ok: true, removed: state.localEntries.length !== before };
    },
    list() {
      return {
        localEntries: state.localEntries,
        communityCount: state.communityEntries.length,
        syncMeta: { ...state.syncMeta, communityCount: state.communityEntries.length },
      };
    },
    async syncFeed({ feedUrl } = {}) {
      const cleanFeed = typeof feedUrl === 'string' ? feedUrl.trim().slice(0, 300) : '';
      if (!cleanFeed) {
        state.syncMeta = { ...state.syncMeta, feedUrl: '', lastError: 'missing_feed_url' };
        save();
        return { ok: false, error: 'missing_feed_url' };
      }
      try {
        await assertPublicUrl(cleanFeed);
        const res = await fetch(cleanFeed, {
          headers: { accept: 'application/json', 'user-agent': 'StreamTimer/1.3.0' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`http_${res.status}`);
        const json = await res.json();
        const rawList = Array.isArray(json) ? json : (Array.isArray(json?.entries) ? json.entries : null);
        if (!rawList) throw new Error('invalid_feed_schema');

        const normalized = [];
        const seen = new Set();
        for (const item of rawList.slice(0, 50_000)) {
          let hash = '';
          let key = '';
          let sourceType = '';
          let reason = 'Community blocklist';
          if (typeof item === 'string') {
            const s = item.trim().toLowerCase();
            if (/^[a-f0-9]{64}$/.test(s)) hash = s;
            else if (s.includes(':')) {
              key = s.slice(0, 200);
              hash = crypto.createHash('sha256').update(key).digest('hex');
            }
          } else if (item && typeof item === 'object') {
            sourceType = String(item.sourceType || '').trim().toLowerCase().slice(0, 20);
            reason = String(item.reason || 'Community blocklist').trim().slice(0, 120);
            if (typeof item.key === 'string' && item.key.trim()) {
              key = item.key.trim().slice(0, 200);
              hash = crypto.createHash('sha256').update(key).digest('hex');
            } else if (typeof item.hash === 'string' && /^[a-f0-9]{64}$/i.test(item.hash.trim())) {
              hash = item.hash.trim().toLowerCase();
            }
          }
          if (!hash || seen.has(hash)) continue;
          seen.add(hash);
          normalized.push({ hash, key, sourceType, reason });
        }
        state.communityEntries = normalized;
        state.syncMeta = {
          feedUrl: cleanFeed,
          lastSyncedAtMs: Date.now(),
          lastError: null,
          communityCount: normalized.length,
        };
        save();
        return { ok: true, communityCount: normalized.length, syncMeta: state.syncMeta };
      } catch (err) {
        const msg = String(err && err.message || err).slice(0, 120);
        state.syncMeta = { ...state.syncMeta, feedUrl: cleanFeed, lastError: msg };
        save();
        logger('blocklist_sync_failed', { error: msg });
        return { ok: false, error: msg, syncMeta: state.syncMeta };
      }
    },
  };
}

let cachedFfmpeg = null;
function hasFfmpeg() {
  if (cachedFfmpeg !== null) return cachedFfmpeg;
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(cmd, ['ffmpeg'], { stdio: ['ignore', 'ignore', 'ignore'] });
    cachedFfmpeg = true;
  } catch {
    cachedFfmpeg = false;
  }
  return cachedFfmpeg;
}

function extractVideoFrameBase64(videoPath) {
  return new Promise((resolve) => {
    if (!videoPath || !fs.existsSync(videoPath) || !hasFfmpeg()) { resolve(null); return; }
    const tmpImg = path.join(os.tmpdir(), `st-frame-${process.pid}-${Date.now()}.jpg`);
    execFile('ffmpeg', ['-y', '-ss', '1', '-i', videoPath, '-frames:v', '1', '-q:v', '6', tmpImg], { timeout: 6000 }, (err) => {
      try {
        if (!err && fs.existsSync(tmpImg)) {
          const buf = fs.readFileSync(tmpImg);
          if (buf.length > 0 && buf.length <= 4 * 1024 * 1024) {
            resolve(`data:image/jpeg;base64,${buf.toString('base64')}`);
            return;
          }
        }
      } catch { /* ignore */ } finally {
        try { fs.rmSync(tmpImg, { force: true }); } catch { /* ignore */ }
      }
      resolve(null);
    });
  });
}

function mimeForKey(key) {
  const ext = path.extname(String(key || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
}

export function createAiMediaAuditor({ getApiKey, cachePath = null, logger = () => {} }) {
  function endpointFor(safetyCfg) {
    const preset = AI_SAFETY_PRESETS[safetyCfg?.aiPreset] || AI_SAFETY_PRESETS.openrouter;
    const isSimple = (safetyCfg?.aiMode || 'simple') === 'simple';
    if (isSimple && preset.id !== 'custom' && process.env.STREAM_TIMER_AI_SAFETY_BASE_URL) {
      return {
        baseUrl: process.env.STREAM_TIMER_AI_SAFETY_BASE_URL.replace(/\/+$/, ''),
        model: safetyCfg?.aiModel || preset.defaultModel,
      };
    }
    const baseUrl = (isSimple && preset.id !== 'custom' ? preset.baseUrl : (safetyCfg?.aiBaseUrl || preset.baseUrl || '')).trim().replace(/\/+$/, '');
    const model = (safetyCfg?.aiModel || preset.defaultModel || '').trim();
    return { baseUrl, model };
  }

  async function fetchImageDataUri(url) {
    try {
      await assertPublicUrl(url);
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > 4 * 1024 * 1024) return null;
      const ct = String(res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
      if (!ct.startsWith('image/')) return null;
      return `data:${ct};base64,${buf.toString('base64')}`;
    } catch {
      return null;
    }
  }

  async function collectImageParts(resolved) {
    const parts = [];
    if (!resolved) return parts;
    if (resolved.kind === 'images' && Array.isArray(resolved.photoKeys) && typeof cachePath === 'function') {
      for (const k of resolved.photoKeys.slice(0, 3)) {
        const p = cachePath(k);
        if (p && fs.existsSync(p)) {
          try {
            const buf = fs.readFileSync(p);
            if (buf.length > 0 && buf.length <= 4 * 1024 * 1024) {
              parts.push({ type: 'image_url', image_url: { url: `data:${mimeForKey(k)};base64,${buf.toString('base64')}` } });
            }
          } catch { /* ignore */ }
        }
      }
      return parts;
    }
    if (resolved.posterUrl) {
      const uri = await fetchImageDataUri(resolved.posterUrl);
      if (uri) parts.push({ type: 'image_url', image_url: { url: uri } });
    }
    if (!parts.length && resolved.kind === 'video' && resolved.srcKey && typeof cachePath === 'function') {
      const frame = await extractVideoFrameBase64(cachePath(resolved.srcKey));
      if (frame) parts.push({ type: 'image_url', image_url: { url: frame } });
    }
    return parts;
  }

  async function callCompletions({ baseUrl, apiKey, model, messages, maxTokens = 180 }) {
    const started = Date.now();
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        'user-agent': 'StreamTimer/1.3.0',
      },
      body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0 }),
      signal: AbortSignal.timeout(12_000),
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`ai_http_${res.status}${errTxt ? `:${errTxt.slice(0, 80)}` : ''}`);
    }
    const json = await res.json();
    const content = json?.choices?.[0]?.message?.content || '';
    return { content, latencyMs };
  }

  return {
    async audit({ resolved, item, safetyCfg } = {}) {
      const apiKey = getApiKey();
      if (!apiKey) return { ok: false, error: 'missing_api_key' };
      const { baseUrl, model } = endpointFor(safetyCfg);
      if (!baseUrl || !model) return { ok: false, error: 'missing_ai_endpoint_or_model' };
      try {
        const imageParts = await collectImageParts(resolved);
        const metaSummary = [
          `Source: ${resolved?.sourceType || item?.meta?.detected?.sourceType || 'unknown'}`,
          resolved?.authorHandle ? `Creator: @${resolved.authorHandle}` : '',
          resolved?.caption ? `Caption: ${resolved.caption}` : '',
          item?.message ? `Donor Message: ${item.message}` : '',
          `Image Frames Attached: ${imageParts.length}`,
        ].filter(Boolean).join('\n');

        const messages = [
          {
            role: 'system',
            content: 'You are a strict live-stream safety moderator. Inspect the attached visuals and metadata for nudity, sexual/NSFW content, gore, hate symbols, or severe stream-ban risk. Respond ONLY with compact JSON: {"verdict":"safe"|"suspicious"|"nsfw","confidence":0.0,"categories":[],"reason":"short explanation"}.',
          },
          {
            role: 'user',
            content: [{ type: 'text', text: metaSummary }, ...imageParts],
          },
        ];

        const { content, latencyMs } = await callCompletions({ baseUrl, apiKey, model, messages, maxTokens: 180 });
        const parsed = parseAiModerationJson(content);
        const flagged = isAiVerdictFlagged(parsed, safetyCfg?.aiSensitivity || 'balanced');
        return {
          ok: true,
          ...parsed,
          flagged,
          model,
          latencyMs,
          audioChecked: false,
        };
      } catch (err) {
        const msg = String(err && err.message || err).slice(0, 120);
        logger('ai_safety_error', { error: msg });
        return { ok: false, error: msg };
      }
    },
    async testConnection({ safetyCfg } = {}) {
      const apiKey = getApiKey();
      if (!apiKey) return { ok: false, error: 'missing_api_key' };
      const { baseUrl, model } = endpointFor(safetyCfg);
      if (!baseUrl || !model) return { ok: false, error: 'missing_ai_endpoint_or_model' };
      try {
        const { latencyMs } = await callCompletions({
          baseUrl,
          apiKey,
          model,
          messages: [{ role: 'user', content: 'Reply with {"ok":true}' }],
          maxTokens: 24,
        });
        return { ok: true, latencyMs, model };
      } catch (err) {
        return { ok: false, model, error: String(err && err.message || err).slice(0, 120) };
      }
    },
  };
}
