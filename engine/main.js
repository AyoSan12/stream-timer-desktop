// Stream Timer Desktop, 100% Local Native Engine (HTTP + SSE + SQLite WAL + Live Sockets).
//
// Binds strictly to 127.0.0.1. Serves the Apple UI to Tauri WebView2 (or local
// browser), serves OBS Browser Source at /source, manages isolated per-profile
// SQLite WAL databases, live WebSocket connections, webhooks, FX sync, and
// 5-format financial exports.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { createProfileStore, DEFAULT_CLOCK_OVERLAY_CONFIG } from './profiles.js';
import {
  executeCommand, readSnapshot, readDonationRules, updateDonationRules,
  readDonationHistory, resetAddedCounter, deleteDonations,
  readOverlayConfig, updateOverlayConfig,
  readIntegrationConfig, readAllIntegrationConfigs, updateIntegrationConfig,
  readFinanceConfig, updateFinanceConfig, readFinanceSessions,
  startNewFinanceSession, updateFinanceSessionMeta,
  recalculateFinanceSnapshots, readFinanceReport,
  readUnmatchedYoutubeLevels, resolveUnmatchedYoutubeLevel,
  readGoals, readGoalById, createGoal, updateGoal, deleteGoal, calculateGoalFromDonations,
} from './mutation.js';
import { validateCommand, resolveTransactionCredit, buildDefaultRulesForCurrency } from './domain.js';
import { formatGoalAmount } from './goals.js';
import {
  exportFinanceCsv, exportFinanceJson, exportFinanceMarkdown,
  exportFinanceHtmlReport, exportFinanceXlsx, buildDefaultFinanceConfig,
} from './finance.js';
import { createFxScheduler } from './fx.js';
import { DONATION_PLATFORMS, PLATFORM_BY_ID, REGION_GROUPS } from './platforms.js';
import {
  createStreamlabsClient, normalizeStreamlabsEvent, buildSyntheticStreamlabsEvent,
  DEFAULT_STREAMLABS_FILTERS, sanitizeStreamlabsFilters, verifyStreamlabsToken,
} from './sockets/streamlabs.js';
import {
  createStreamElementsClient, createTrakteerClient,
  createTipeeeStreamClient, createDonationAlertsClient, createChzzkClient, parseWebhookRequest,
} from './sockets/global-sockets.js';
import { createTunnelManager, deriveRelayCredentials, isEphemeralQuickTunnelUrl } from './tunnel.js';
import { createUpdateManager, APP_VERSION } from './updater.js';
import { addClient, removeClient, broadcast, broadcastEvent, clientStats } from './sse.js';
import { nowMs } from './clock.js';
import { createAlertsQueue, readAlertConfig, updateAlertConfig } from './alerts-queue.js';
import { createMediaResolver } from './media-resolver.js';
import { createYtdlpManager } from './ytdlp.js';
import { createSafetySecretsStore, createBlocklistStore, createAiMediaAuditor } from './media-safety.js';
import { recordPayloadLog, readPayloadLogs, clearPayloadLogs } from './payload-log.js';
import { detectMediaFromPayload } from './media-url.js';
import { niceRoundedAmount, ALERT_POSITIONS } from './alerts-defaults.js';
import { formatClockDisplay, CLOCK_FONT_STACKS, isValidIanaTimeZone } from '../ui/js/clock-format.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(HERE, '..', 'ui');

const HOST = '127.0.0.1';
const ENGINE_BOOT_ID = crypto.randomUUID();
const REQUESTED_PORT = process.env.STREAM_TIMER_PORT !== undefined
  ? Number(process.env.STREAM_TIMER_PORT)
  : (process.env.PORT !== undefined ? Number(process.env.PORT) : 47120);
const MAX_BODY = 2 * 1024 * 1024; // 2 MB (allows importing .stbackup files)
const OP_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};
const MAX_SOUND_BYTES = 2 * 1024 * 1024;

let boundPort = REQUESTED_PORT;

function log(event, data = {}) {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`);
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        const err = new Error('request body too large');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveStaticFile(res, absPath) {
  const normalized = path.normalize(absPath);
  if (!normalized.startsWith(UI_DIR) || !fs.existsSync(normalized) || fs.statSync(normalized).isDirectory()) {
    return sendJson(res, 404, { error: 'not_found' });
  }
  const ext = path.extname(normalized).toLowerCase();
  const body = fs.readFileSync(normalized);
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': 'no-store',
    'content-length': body.length,
  });
  res.end(body);
}

// -------------------------------------------- Profile Store & Live Hubs -----

const store = createProfileStore();

function activeCtx() {
  const profile = store.getActiveProfile();
  if (!profile) return null;
  const db = store.openProfileDb(profile.id);
  const fx = store.getFxState();
  return { profile, db, fx };
}

function broadcastOverlayTotals(targetCtx = null) {
  const ctx = targetCtx || activeCtx();
  if (!ctx) return null;
  const cfg = readOverlayConfig(ctx.db);
  const hist = readDonationHistory(ctx.db, { limit: 1 });
  const payload = { ...cfg, totalCreditMs: hist.stats.totalCreditMs, baseCurrency: ctx.profile.baseCurrency };
  broadcastEvent('overlay', payload, { profileId: ctx.profile.id });
  return payload;
}

function broadcastGoals(targetCtx = null) {
  const ctx = targetCtx || activeCtx();
  if (!ctx) return null;
  const goals = readGoals(ctx.db, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd, {
    payoutCurrency: ctx.profile.payoutCurrency || null,
  });
  const payload = {
    goals,
    baseCurrency: ctx.profile.baseCurrency,
    payoutCurrency: ctx.profile.payoutCurrency || null,
  };
  broadcastEvent('goals', payload, { profileId: ctx.profile.id });
  return payload;
}

const ytdlpManager = createYtdlpManager({ dataDir: store.dataDir, logger: log });
const mediaResolver = createMediaResolver({ dataDir: store.dataDir, ytdlp: ytdlpManager, logger: log });
const safetySecrets = createSafetySecretsStore({ dataDir: store.dataDir });
const blocklistStore = createBlocklistStore({ dataDir: store.dataDir, logger: log });
const aiAuditor = createAiMediaAuditor({ getApiKey: () => safetySecrets.getApiKey(), cachePath: (k) => mediaResolver.cachePath(k), logger: log });
const alertsQueue = createAlertsQueue({ store, broadcastEvent, resolver: mediaResolver, ytdlp: ytdlpManager, blocklist: blocklistStore, aiAuditor, logger: log });

function mediaHint(rawPayload, message) {
  try { return detectMediaFromPayload(rawPayload, message || '').detected?.sourceType || null; } catch { return null; }
}

function resolveScopedCtx(url, fallbackCtx) {
  if (!url.searchParams.get('profile')) return { ctx: fallbackCtx, invalidToken: false };
  const prof = resolveObsProfile(url);
  if (!prof) return { ctx: null, invalidToken: true };
  return {
    ctx: { profile: prof, db: store.openProfileDb(prof.id), fx: store.getFxState() },
    invalidToken: false,
  };
}

function applyNormalizedDonation({ eventId, provider, grossAmount, creditMs, payload, rawPayload = null }) {
  const ctx = activeCtx();
  if (!ctx) return { status: 409, body: { error: 'no_active_profile' } };
  const command = { type: 'add', amountMs: creditMs };
  const hash = crypto.createHash('sha256')
    .update(JSON.stringify({ provider, grossAmount, creditMs, currency: ctx.profile.baseCurrency }))
    .digest('hex');
  const result = executeCommand(ctx.db, command, eventId, hash, {
    provider,
    grossAmount,
    currency: ctx.profile.baseCurrency,
    creditMs,
    payload,
  }, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd);

  if (result.status === 200) {
    if (result.changed) broadcast(result.body, { profileId: ctx.profile.id });
    broadcastOverlayTotals(ctx);
    if (!result.replay) {
      broadcastGoals(ctx);
      alertsQueue.enqueue(ctx.profile.id, { eventId, provider, grossAmount, currency: ctx.profile.baseCurrency, payload, rawPayload });
    }
    broadcastEvent('activity', {
      eventId,
      provider,
      grossAmount,
      creditMs,
      gifterName: payload?.gifterName || 'Anonymous',
      matchStatus: payload?.matchStatus || null,
      rawLevelName: payload?.rawLevelName || null,
      fallbackLevelName: payload?.fallbackLevelName || null,
    }, { profileId: ctx.profile.id });
  }
  return result;
}

function applyTipFromSocket({ provider, eventId, gifterName, amount, currency, message, raw = null }) {
  const ctx = activeCtx();
  if (!ctx) return;
  recordPayloadLog(ctx.db, { provider, transport: 'socket', payload: raw || { gifterName, amount, currency, message }, mediaDetected: mediaHint(raw, message) });
  const rules = readDonationRules(ctx.db, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd);
  const res = resolveTransactionCredit({ kind: 'cash_tip', amount, currency }, rules, ctx.fx);
  applyNormalizedDonation({
    eventId,
    provider,
    grossAmount: res.grossAmount,
    creditMs: res.creditMs,
    payload: {
      gifterName,
      message,
      originalAmount: amount,
      originalCurrency: currency,
      txType: 'cash_tip',
    },
    rawPayload: raw,
  });
}

function applyStreamlabsEnvelope(eventData, filters) {
  const ctx = activeCtx();
  if (!ctx) return [];
  const rules = readDonationRules(ctx.db, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd);
  const items = normalizeStreamlabsEvent(eventData, rules, ctx.fx, filters);
  const applied = [];
  for (const item of items) {
    const result = applyNormalizedDonation(item);
    applied.push({
      eventId: item.eventId,
      provider: item.provider,
      grossAmount: item.grossAmount,
      creditMs: item.creditMs,
      status: result.status,
      replay: result.replay === true,
      snapshot: result.body,
    });
  }
  return applied;
}

const streamlabsClient = createStreamlabsClient({
  onEvent: (eventData, filters) => {
    const ctx = activeCtx();
    if (ctx) recordPayloadLog(ctx.db, { provider: 'streamlabs', transport: 'socket', payload: eventData });
    return applyStreamlabsEnvelope(eventData, filters);
  },
  logger: log,
});
const streamelementsClient = createStreamElementsClient({ onTip: applyTipFromSocket, logger: log });
const trakteerClient = createTrakteerClient({ onTip: applyTipFromSocket, logger: log });
const tipeeestreamClient = createTipeeeStreamClient({ onTip: applyTipFromSocket, logger: log });
const donationalertsClient = createDonationAlertsClient({ onTip: applyTipFromSocket, logger: log });
const chzzkClient = createChzzkClient({ onTip: applyTipFromSocket, logger: log });

const lastWebhookByProvider = Object.create(null);

function handleInboundWebhook(targetCtx, { providerId, rawBody, headers, urlTokenValid }) {
  const storedCfg = readIntegrationConfig(targetCtx.db, providerId) || {};
  const platformSecret = storedCfg.webhookSecret || storedCfg.verificationToken || storedCfg.signingSecret || storedCfg.clientSecret || '';
  // Legacy fallback: if hitting /api/ingest/<provider> directly without urlToken and no platformSecret,
  // allow profile.webhookSecret header verification (preserves unit test & existing relay compatibility).
  const effectiveSecret = platformSecret || (urlTokenValid ? '' : targetCtx.profile.webhookSecret);
  const rules = readDonationRules(targetCtx.db, targetCtx.profile.baseCurrency, targetCtx.fx.ratesPerUsd);
  const parsed = parseWebhookRequest({
    providerId,
    rawBody,
    headers,
    platformSecret: effectiveSecret,
    urlTokenValid,
    rulesConfig: rules,
    fxState: targetCtx.fx,
  });
  recordPayloadLog(targetCtx.db, {
    provider: providerId,
    transport: 'webhook',
    ok: parsed.ok,
    error: parsed.ok ? null : parsed.error,
    headers,
    payload: parsed.ok ? parsed.raw : rawBody,
    mediaDetected: parsed.ok ? mediaHint(parsed.raw, parsed.event.payload.message) : null,
  });
  if (!parsed.ok) {
    lastWebhookByProvider[providerId] = { receivedAtMs: nowMs(), ok: false, error: parsed.error };
    broadcastEvent('activity', { provider: providerId, ok: false, error: parsed.error });
    return { ok: false, status: parsed.status, body: { error: parsed.error } };
  }
  const result = applyNormalizedDonation({ ...parsed.event, rawPayload: parsed.raw });
  lastWebhookByProvider[providerId] = {
    receivedAtMs: nowMs(),
    ok: result.status === 200,
    gifterName: parsed.event.payload.gifterName,
    originalAmount: parsed.event.payload.originalAmount,
    originalCurrency: parsed.event.payload.originalCurrency,
    creditMs: parsed.event.creditMs,
  };
  return {
    ok: true,
    status: result.status,
    body: { ok: result.status === 200, eventId: parsed.event.eventId, grossAmount: parsed.event.grossAmount, creditMs: parsed.event.creditMs, ...result.body },
  };
}

const tunnelManager = createTunnelManager({
  dataDir: store.dataDir,
  getLocalPort: () => boundPort,
  onRelayWebhook: ({ provider, rawBodyBuffer, headers }) => {
    const ctx = activeCtx();
    if (!ctx) return;
    handleInboundWebhook(ctx, { providerId: provider, rawBody: rawBodyBuffer.toString('utf8'), headers, urlTokenValid: true });
  },
  logger: log,
});

function syncTunnelForActiveProfile() {
  let meta = store.getAppMeta();
  if (meta.customTunnelUrl && isEphemeralQuickTunnelUrl(meta.customTunnelUrl)) {
    const nextMode = meta.tunnelMode === 'off' ? 'off' : 'relay';
    meta = store.updateAppSettings({ customTunnelUrl: '', tunnelMode: nextMode });
    log('tunnel_migrated_ephemeral_custom', { to: nextMode });
  }
  if (meta.tunnelMode === 'off') {
    tunnelManager.stop();
    return;
  }
  if (meta.customTunnelUrl && (meta.tunnelMode === 'custom' || !meta.tunnelMode)) {
    tunnelManager.setCustomUrl(meta.customTunnelUrl);
    return;
  }
  if (meta.tunnelMode === 'cloudflared') return;
  if (process.env.STREAM_TIMER_DISABLE_RELAY === '1') return;
  const active = store.getActiveProfile();
  if (active?.webhookSecret) {
    tunnelManager.startRelay({ webhookSecret: active.webhookSecret, waitReady: false }).catch(() => {});
  }
}

const fxScheduler = createFxScheduler({
  readFxState: () => store.getFxState(),
  saveFxState: (res) => store.updateFxState(res),
  logger: log,
});

const updateManager = createUpdateManager({
  dataDir: store.dataDir,
  getUpdateConfig: () => {
    const m = store.getAppMeta();
    return { autoCheck: m.autoCheckUpdates !== false, autoInstall: Boolean(m.autoInstallUpdates) };
  },
  exportAllProfilesBackup: () => store.getAppMeta().profiles.map((p) => store.exportProfileBackup(p.id)).filter(Boolean),
  logger: log,
});

function stopAllSockets() {
  streamlabsClient.stop();
  streamelementsClient.stop();
  trakteerClient.stop();
  tipeeestreamClient.stop();
  donationalertsClient.stop();
  chzzkClient.stop();
}

function syncSocketsForActiveProfile() {
  stopAllSockets();
  const ctx = activeCtx();
  if (!ctx) return;
  const all = readAllIntegrationConfigs(ctx.db);

  if (all.streamlabs) {
    streamlabsClient.configure({
      enabled: Boolean(all.streamlabs.enabled && all.streamlabs.socketToken),
      socketToken: all.streamlabs.socketToken || '',
      filters: sanitizeStreamlabsFilters(all.streamlabs.filters, DEFAULT_STREAMLABS_FILTERS),
    });
  }
  if (all.streamelements) {
    streamelementsClient.configure({
      enabled: Boolean(all.streamelements.enabled && all.streamelements.jwtToken),
      jwtToken: all.streamelements.jwtToken || '',
    });
  }
  if (all.trakteer) {
    trakteerClient.configure({
      enabled: Boolean(all.trakteer.enabled && all.trakteer.channelId),
      channelId: all.trakteer.channelId || '',
      testChannelId: all.trakteer.testChannelId || '',
    });
  }
  if (all.tipeeestream) {
    tipeeestreamClient.configure({
      enabled: Boolean(all.tipeeestream.enabled && all.tipeeestream.apiKey),
      apiKey: all.tipeeestream.apiKey || '',
      username: all.tipeeestream.username || '',
    });
  }
  if (all.donationalerts) {
    donationalertsClient.configure({
      enabled: Boolean(all.donationalerts.enabled && all.donationalerts.accessToken),
      accessToken: all.donationalerts.accessToken || '',
    });
  }
  if (all.chzzk) {
    chzzkClient.configure({
      enabled: Boolean(all.chzzk.enabled && all.chzzk.channelId),
      channelId: all.chzzk.channelId || '',
    });
  }
}

function allSocketStatuses() {
  return {
    streamlabs: streamlabsClient.getStatus(),
    streamelements: streamelementsClient.getStatus(),
    trakteer: trakteerClient.getStatus(),
    tipeeestream: tipeeestreamClient.getStatus(),
    donationalerts: donationalertsClient.getStatus(),
    chzzk: chzzkClient.getStatus(),
  };
}

// ------------------------------------------------ Filter & Route Helpers ----

function parseFinanceFilters(url) {
  const sp = url.searchParams;
  const numOrNull = (k) => {
    const raw = sp.get(k);
    if (raw === null || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };
  return {
    session: sp.get('session') || 'current',
    q: sp.get('q') || '',
    channel: sp.get('channel') || 'all',
    currency: sp.get('currency') || 'all',
    fromMs: numOrNull('fromMs'),
    toMs: numOrNull('toMs'),
    minGross: numOrNull('minGross'),
    sort: sp.get('sort') || 'latest',
    includeDeleted: sp.get('includeDeleted') === 'true' || sp.get('includeDeleted') === '1',
    limit: numOrNull('limit') || 500,
  };
}

function resolveObsProfile(url) {
  const profileId = url.searchParams.get('profile');
  const token = url.searchParams.get('token');
  const target = profileId ? store.getProfileById(profileId) : store.getActiveProfile();
  if (!target) return null;
  if (token && target.readToken === token) return target;
  // Also allow local unauthenticated preview only if explicitly active on localhost
  if (!token) return target;
  return null;
}

function escHtmlAttr(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtObsClock(ms) {
  const sec = Math.ceil(Math.max(0, Number(ms) || 0) / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function renderObsSourceHtml(targetProfile, url) {
  const tpl = fs.readFileSync(path.join(UI_DIR, 'source.html'), 'utf8');
  let initialOverlay = {
    timerName: 'Stream Timer',
    totalName: 'Total Added',
    showTimer: true,
    showTotal: true,
    showRush: true,
    bgMode: 'transparent',
    bgColor: '#00ff00',
    textColor: '#ffffff',
    accentColor: '#2997ff',
    fontFamily: 'SF Mono, JetBrains Mono, ui-monospace, monospace',
    fontSize: 42,
    position: 'bottom-left',
    opacity: 92,
    popup: true,
    rushOn: false,
    rushLv: 1,
    totalCreditMs: 0,
  };
  let snap = null;
  if (targetProfile) {
    const db = store.openProfileDb(targetProfile.id);
    const cfg = readOverlayConfig(db);
    snap = readSnapshot(db);
    const hist = readDonationHistory(db, { limit: 1 });
    initialOverlay = { ...cfg, totalCreditMs: hist.stats.totalCreditMs, baseCurrency: targetProfile.baseCurrency };
  }

  const rawBg = initialOverlay.bgMode || url.searchParams.get('bg') || 'transparent';
  const bgMode = ['dark', 'transparent', 'chroma', 'color'].includes(rawBg) ? rawBg : 'transparent';
  const bgInlineStyle = bgMode === 'color' && /^#[0-9a-fA-F]{6}$/.test(initialOverlay.bgColor || '')
    ? ` style="background:${initialOverlay.bgColor};"`
    : '';
  const pos = ['bottom-left', 'bottom-right', 'top-left', 'top-right', 'center'].includes(initialOverlay.position)
    ? initialOverlay.position
    : 'bottom-left';
  const rawOp = Number(initialOverlay.opacity);
  const op = Number.isFinite(rawOp) ? Math.min(100, Math.max(0, Math.round(rawOp))) : 92;
  const cardClass = op === 0 ? 'overlay-card is-frameless' : 'overlay-card';
  const cardStyle = op === 0 ? 'background-color: transparent;' : `background-color: rgba(29, 29, 31, ${(op / 100).toFixed(2)});`;
  const rushHidden = !(initialOverlay.rushOn && initialOverlay.showRush) ? ' hidden' : '';
  const rushText = `BILLING RUSH LV.${initialOverlay.rushLv || 1}`;
  const timerHidden = !initialOverlay.showTimer ? ' hidden' : '';
  const timerLabelText = (initialOverlay.rushOn ? 'BILLING RUSH' : (initialOverlay.timerName || 'Stream Timer')).toUpperCase();
  const timerLabelColor = initialOverlay.rushOn ? '#ffd60a' : (initialOverlay.accentColor || '#2997ff');
  const countdownColor = initialOverlay.textColor || '#ffffff';
  const fontSize = Number(initialOverlay.fontSize) || 42;
  const fontFam = initialOverlay.fontFamily ? `font-family:${escHtmlAttr(initialOverlay.fontFamily)};` : '';
  const countdownStyle = `color:${escHtmlAttr(countdownColor)};font-size:${fontSize}px;${fontFam}`;
  const clockText = fmtObsClock(snap ? snap.remainingMs : 0);
  const totalHidden = !initialOverlay.showTotal ? ' hidden' : '';
  const totalLabelText = (initialOverlay.totalName || 'Total Added').toUpperCase();
  const totalMins = Math.floor((initialOverlay.totalCreditMs || 0) / 60000);
  const totalValText = `${Math.floor(totalMins / 60)}h ${totalMins % 60}m`;
  const totalValColor = initialOverlay.accentColor || '#2997ff';
  const bootPayloadJson = JSON.stringify({ overlay: initialOverlay, snapshot: snap }).replace(/</g, '\\u003c');

  const vars = {
    __OBS_BG__: bgMode,
    __OBS_BG_STYLE__: bgInlineStyle,
    __OBS_POS__: pos,
    __OBS_CARD_CLASS__: cardClass,
    __OBS_CARD_STYLE__: cardStyle,
    __OBS_RUSH_HIDDEN__: rushHidden,
    __OBS_RUSH_TEXT__: escHtmlAttr(rushText),
    __OBS_TIMER_HIDDEN__: timerHidden,
    __OBS_TIMER_LABEL_STYLE__: `color:${escHtmlAttr(timerLabelColor)};`,
    __OBS_TIMER_LABEL__: escHtmlAttr(timerLabelText),
    __OBS_COUNTDOWN_STYLE__: countdownStyle,
    __OBS_CLOCK__: clockText,
    __OBS_TOTAL_HIDDEN__: totalHidden,
    __OBS_TOTAL_LABEL__: escHtmlAttr(totalLabelText),
    __OBS_TOTAL_VAL_STYLE__: `color:${escHtmlAttr(totalValColor)};`,
    __OBS_TOTAL_VAL__: escHtmlAttr(totalValText),
    __OBS_INIT_JSON__: bootPayloadJson,
  };
  let html = tpl;
  for (const [k, v] of Object.entries(vars)) html = html.replaceAll(k, v);
  return html;
}

function hexToRgba(hex, alpha) {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(String(hex || ''));
  if (!m) return `rgba(22, 22, 26, ${alpha})`;
  return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${alpha})`;
}

function renderObsGoalHtml(targetProfile, url) {
  const tpl = fs.readFileSync(path.join(UI_DIR, 'source-goal.html'), 'utf8');
  const fx = store.getFxState();
  const goalIdParam = url.searchParams.get('id') || url.searchParams.get('goal') || '';
  let goal = null;
  if (targetProfile) {
    const db = store.openProfileDb(targetProfile.id);
    goal = readGoalById(db, goalIdParam, targetProfile.baseCurrency, fx.ratesPerUsd, {
      payoutCurrency: targetProfile.payoutCurrency || null,
    });
  }
  const s = goal?.barStyle || {
    bgMode: 'transparent', bgColor: '#00ff00', position: 'bottom-left',
    cardBg: '#1d1d1f', accentColor: '#2997ff', textColor: '#ffffff', opacity: 92, widthPx: 540,
    hideProgressBar: false, hideAmount: false, showPercentage: false, showCurrencyCode: true,
    showPayoutEquivalent: false, multiDisplayMode: 'active_only',
  };
  const bgMode = ['dark', 'transparent', 'chroma', 'color'].includes(s.bgMode) ? s.bgMode : 'transparent';
  const bgInlineStyle = bgMode === 'color' && /^#[0-9a-fA-F]{6}$/.test(s.bgColor || '') ? ` style="background:${s.bgColor};"` : '';
  const pos = ['bottom-left', 'bottom-right', 'top-left', 'top-right', 'center'].includes(s.position) ? s.position : 'bottom-left';
  const op = Number.isFinite(Number(s.opacity)) ? Math.min(100, Math.max(0, Math.round(Number(s.opacity)))) : 92;
  const cardClass = op === 0 ? 'goal-card is-frameless' : 'goal-card';
  const cardBgStyle = op === 0 ? 'background:transparent;' : `background:${hexToRgba(s.cardBg || '#1d1d1f', (op / 100).toFixed(2))};`;
  const cardStyle = `${cardBgStyle}width:${Math.min(1000, Math.max(280, Number(s.widthPx) || 540))}px;color:${escHtmlAttr(s.textColor || '#ffffff')};`;
  const cur = goal?.baseCurrency || targetProfile?.baseCurrency || 'USD';
  const pr = goal?.progress || { collectedAmount: 0, activeTarget: 0, pct: 0, activeMilestone: null };
  const fmtOpts = { showCurrencyCode: s.showCurrencyCode !== false };
  const titleTxt = goal?.mode === 'multi' && s.multiDisplayMode === 'active_only' && pr.activeMilestone
    ? `${goal.title}: ${pr.activeMilestone.label}`
    : (goal?.title || 'Donation Goal');
  const amtTxt = pr.activeTarget > 0
    ? `${formatGoalAmount(pr.collectedAmount, cur, fmtOpts)} / ${formatGoalAmount(pr.activeTarget, cur, fmtOpts)}`
    : formatGoalAmount(pr.collectedAmount, cur, fmtOpts);
  const pctTxt = `${pr.pct}%`;
  const bootJson = JSON.stringify({ goal, goalId: goal?.goalId || goalIdParam || '' }).replace(/</g, '\\u003c');

  const vars = {
    __GOAL_BG__: bgMode,
    __GOAL_BG_STYLE__: bgInlineStyle,
    __GOAL_POS__: pos,
    __GOAL_CARD_CLASS__: cardClass,
    __GOAL_CARD_STYLE__: cardStyle,
    __GOAL_TITLE__: escHtmlAttr(titleTxt),
    __GOAL_AMT_HIDDEN__: s.hideAmount ? ' hidden' : '',
    __GOAL_AMT__: escHtmlAttr(amtTxt),
    __GOAL_PCT_HIDDEN__: (!s.showPercentage || pr.activeTarget <= 0) ? ' hidden' : '',
    __GOAL_PCT__: escHtmlAttr(pctTxt),
    __GOAL_BAR_HIDDEN__: s.hideProgressBar ? ' hidden' : '',
    __GOAL_FILL_STYLE__: `width:${pr.pct}%;background:${escHtmlAttr(s.accentColor || '#2997ff')};`,
    __GOAL_INIT_JSON__: bootJson,
  };
  let html = tpl;
  for (const [k, v] of Object.entries(vars)) html = html.replaceAll(k, v);
  return html;
}

function renderObsMilestonesHtml(targetProfile, url) {
  const tpl = fs.readFileSync(path.join(UI_DIR, 'source-milestones.html'), 'utf8');
  const fx = store.getFxState();
  const goalIdParam = url.searchParams.get('id') || url.searchParams.get('goal') || '';
  let goal = null;
  if (targetProfile) {
    const db = store.openProfileDb(targetProfile.id);
    goal = readGoalById(db, goalIdParam, targetProfile.baseCurrency, fx.ratesPerUsd, {
      payoutCurrency: targetProfile.payoutCurrency || null,
    });
  }
  const s = goal?.boardStyle || {
    layout: 'vertical', bgMode: 'transparent', bgColor: '#00ff00', position: 'top-left',
    cardBg: '#1d1d1f', accentColor: '#2997ff', textColor: '#ffffff', doneColor: '#30d158', pendingColor: '#636366',
    opacity: 92, widthPx: 340, showTitle: true, showTotal: true, showCompleted: true, showProgressBar: true,
    showAmount: true, showCurrencyCode: true, maxVisible: 5,
  };
  const bgMode = ['dark', 'transparent', 'chroma', 'color'].includes(s.bgMode) ? s.bgMode : 'transparent';
  const bgInlineStyle = bgMode === 'color' && /^#[0-9a-fA-F]{6}$/.test(s.bgColor || '') ? ` style="background:${s.bgColor};"` : '';
  const pos = ['bottom-left', 'bottom-right', 'top-left', 'top-right', 'center'].includes(s.position) ? s.position : 'top-left';
  const op = Number.isFinite(Number(s.opacity)) ? Math.min(100, Math.max(0, Math.round(Number(s.opacity)))) : 92;
  const cardClass = `ms-card${op === 0 ? ' is-frameless' : ''}${s.layout === 'compact' ? ' is-compact' : ''}`;
  const cardBgStyle = op === 0 ? 'background:transparent;' : `background:${hexToRgba(s.cardBg || '#1d1d1f', (op / 100).toFixed(2))};`;
  const cardStyle = `${cardBgStyle}width:${Math.min(760, Math.max(260, Number(s.widthPx) || 340))}px;color:${escHtmlAttr(s.textColor || '#ffffff')};`;
  const cur = goal?.baseCurrency || targetProfile?.baseCurrency || 'USD';
  const pr = goal?.progress || { collectedAmount: 0, pct: 0 };
  const fmtOpts = { showCurrencyCode: s.showCurrencyCode !== false };
  const bootJson = JSON.stringify({ goal, goalId: goal?.goalId || goalIdParam || '' }).replace(/</g, '\\u003c');

  const vars = {
    __MS_BG__: bgMode,
    __MS_BG_STYLE__: bgInlineStyle,
    __MS_POS__: pos,
    __MS_CARD_CLASS__: cardClass,
    __MS_CARD_STYLE__: cardStyle,
    __MS_TITLE_HIDDEN__: s.showTitle === false ? ' hidden' : '',
    __MS_TITLE_STYLE__: `color:${escHtmlAttr(s.accentColor || '#2997ff')};`,
    __MS_TITLE__: escHtmlAttr(goal?.title || 'Donothon Goals'),
    __MS_TOTAL_HIDDEN__: s.showTotal === false ? ' hidden' : '',
    __MS_TOTAL__: escHtmlAttr(formatGoalAmount(pr.collectedAmount, cur, fmtOpts)),
    __MS_BAR_HIDDEN__: s.showProgressBar === false ? ' hidden' : '',
    __MS_FILL_STYLE__: `width:${pr.pct}%;background:${escHtmlAttr(s.accentColor || '#2997ff')};`,
    __MS_INIT_JSON__: bootJson,
  };
  let html = tpl;
  for (const [k, v] of Object.entries(vars)) html = html.replaceAll(k, v);
  return html;
}

function renderObsDockHtml(targetProfile) {
  const tpl = fs.readFileSync(path.join(UI_DIR, 'dock.html'), 'utf8');
  const fx = store.getFxState();
  let initPayload = { profile: null, snapshot: null, overlay: null, goals: [], recentDonations: [] };
  if (targetProfile) {
    const db = store.openProfileDb(targetProfile.id);
    const snap = readSnapshot(db);
    const ov = readOverlayConfig(db);
    const hist = readDonationHistory(db, { limit: 6 });
    const goals = readGoals(db, targetProfile.baseCurrency, fx.ratesPerUsd, {
      payoutCurrency: targetProfile.payoutCurrency || null,
    });
    initPayload = {
      profile: {
        id: targetProfile.id,
        name: targetProfile.name,
        baseCurrency: targetProfile.baseCurrency,
        payoutCurrency: targetProfile.payoutCurrency || null,
      },
      snapshot: snap,
      overlay: { ...ov, totalCreditMs: hist.stats.totalCreditMs },
      goals,
      recentDonations: hist.donations,
      alerts: alertsQueue.snapshot(targetProfile.id),
    };
  }
  const bootJson = JSON.stringify(initPayload).replace(/</g, '\\u003c');
  return tpl.replaceAll('__DOCK_INIT_JSON__', bootJson);
}

function renderObsClockHtml(targetProfile, url) {
  const tpl = fs.readFileSync(path.join(UI_DIR, 'source-clock.html'), 'utf8');
  let baseCfg = { ...DEFAULT_CLOCK_OVERLAY_CONFIG };
  if (targetProfile) {
    const db = store.openProfileDb(targetProfile.id);
    const ov = readOverlayConfig(db);
    if (ov && ov.clock && typeof ov.clock === 'object') {
      baseCfg = { ...DEFAULT_CLOCK_OVERLAY_CONFIG, ...ov.clock };
    }
  }
  const c = { ...baseCfg };
  if (url.searchParams.get('compact') === '1' || url.searchParams.get('compact') === 'true') c.compact = true;
  else if (url.searchParams.get('compact') === '0' || url.searchParams.get('compact') === 'false') c.compact = false;
  if (url.searchParams.get('format') === '12h' || url.searchParams.get('format') === '24h') c.format = url.searchParams.get('format');
  if (url.searchParams.get('seconds') === '0' || url.searchParams.get('seconds') === 'false') c.showSeconds = false;
  else if (url.searchParams.get('seconds') === '1' || url.searchParams.get('seconds') === 'true') c.showSeconds = true;
  if (url.searchParams.get('date') === '0' || url.searchParams.get('date') === 'false') c.showDate = false;
  else if (url.searchParams.get('date') === '1' || url.searchParams.get('date') === 'true') c.showDate = true;
  if (url.searchParams.get('tz') === '0' || url.searchParams.get('tz') === 'false') c.showTimezone = false;
  else if (url.searchParams.get('tz') === '1' || url.searchParams.get('tz') === 'true') c.showTimezone = true;
  const tzParam = url.searchParams.get('timezone');
  if (tzParam && (tzParam === 'auto' || isValidIanaTimeZone(tzParam))) c.timezone = tzParam;
  const bgParam = url.searchParams.get('bg');
  if (bgParam && ['transparent', 'dark', 'chroma', 'color'].includes(bgParam)) c.bgMode = bgParam;

  const bgMode = ['dark', 'transparent', 'chroma', 'color'].includes(c.bgMode) ? c.bgMode : 'transparent';
  const bgInlineStyle = bgMode === 'color' && /^#[0-9a-fA-F]{6}$/.test(c.bgColor || '') ? ` style="background:${c.bgColor};"` : '';
  const pos = ['bottom-left', 'bottom-right', 'top-left', 'top-right', 'center'].includes(c.position) ? c.position : 'bottom-left';
  const op = Number.isFinite(Number(c.opacity)) ? Math.min(100, Math.max(0, Math.round(Number(c.opacity)))) : 92;
  const scale = Number.isFinite(Number(c.scale)) ? Math.min(200, Math.max(50, Math.round(Number(c.scale)))) / 100 : 1;
  const fontSize = Math.min(96, Math.max(18, Math.round(Number(c.fontSize) || 40)));
  const cardBg = /^#[0-9a-fA-F]{6}$/.test(c.cardBg || '') ? c.cardBg : '#1d1d1f';
  const textColor = /^#[0-9a-fA-F]{6}$/.test(c.textColor || '') ? c.textColor : '#ffffff';
  const accent = /^#[0-9a-fA-F]{6}$/.test(c.accentColor || '') ? c.accentColor : '#2997ff';
  const cardClass = `clock-card${op === 0 ? ' is-frameless' : ''}${c.compact ? ' is-compact' : ''}`;
  const cardBgStyle = op === 0 ? 'background-color:transparent;' : `background-color:${hexToRgba(cardBg, (op / 100).toFixed(2))};`;
  const scaleStyle = scale === 1 ? '' : `transform:scale(${scale.toFixed(2)});`;
  const cardStyle = `${cardBgStyle}color:${escHtmlAttr(textColor)};${scaleStyle}`;

  const fmt = formatClockDisplay(new Date(), c);
  const labelText = typeof c.label === 'string' ? c.label.trim() : '';
  const showDate = Boolean(c.showDate) && !c.compact;
  const showTz = Boolean(c.showTimezone) && Boolean(fmt.tzText);
  const showMeta = showDate || showTz;
  const fontStack = CLOCK_FONT_STACKS[c.fontFamily] || CLOCK_FONT_STACKS.mono;

  const vars = {
    __CLOCK_BG__: bgMode,
    __CLOCK_BG_STYLE__: bgInlineStyle,
    __CLOCK_POS__: pos,
    __CLOCK_CARD_CLASS__: cardClass,
    __CLOCK_CARD_STYLE__: cardStyle,
    __CLOCK_LABEL_HIDDEN__: (!labelText || c.compact) ? ' hidden' : '',
    __CLOCK_LABEL_STYLE__: `color:${escHtmlAttr(accent)};`,
    __CLOCK_LABEL__: escHtmlAttr(labelText),
    __CLOCK_TIME_STYLE__: `font-family:${escHtmlAttr(fontStack)};font-size:${fontSize}px;color:${escHtmlAttr(textColor)};`,
    __CLOCK_TIME__: escHtmlAttr(fmt.timeText),
    __CLOCK_PERIOD_HIDDEN__: fmt.period ? '' : ' hidden',
    __CLOCK_PERIOD_STYLE__: `font-size:${Math.max(12, Math.round(fontSize * 0.4))}px;color:${escHtmlAttr(accent)};`,
    __CLOCK_PERIOD__: escHtmlAttr(fmt.period),
    __CLOCK_META_HIDDEN__: showMeta ? '' : ' hidden',
    __CLOCK_DATE_HIDDEN__: showDate ? '' : ' hidden',
    __CLOCK_DATE__: escHtmlAttr(fmt.dateText),
    __CLOCK_TZ_HIDDEN__: showTz ? '' : ' hidden',
    __CLOCK_TZ_STYLE__: `color:${escHtmlAttr(accent)};border-color:${hexToRgba(accent, 0.35)};`,
    __CLOCK_TZ__: escHtmlAttr(fmt.tzText),
    __CLOCK_INIT_JSON__: JSON.stringify(baseCfg).replace(/</g, '\\u003c'),
  };
  let html = tpl;
  for (const [k, v] of Object.entries(vars)) html = html.replaceAll(k, v);
  return html;
}

function renderObsAlertsHtml(targetProfile, url, mode) {
  const tpl = fs.readFileSync(path.join(UI_DIR, mode === 'mediashare' ? 'source-mediashare.html' : 'source-alerts.html'), 'utf8');
  const fx = store.getFxState();
  let cfg = { alert: { bgMode: 'transparent', bgColor: '#00ff00', position: 'top-center' }, mediashare: {} };
  let queue = null;
  if (targetProfile) {
    const db = store.openProfileDb(targetProfile.id);
    cfg = readAlertConfig(db, targetProfile.baseCurrency, fx.ratesPerUsd);
    queue = alertsQueue.snapshot(targetProfile.id);
  }
  const a = cfg.alert;
  const bgMode = ['dark', 'transparent', 'chroma', 'color'].includes(a.bgMode) ? a.bgMode : 'transparent';
  const bgStyle = bgMode === 'color' && /^#[0-9a-fA-F]{6}$/.test(a.bgColor || '') ? ` style="--bg-color:${a.bgColor};"` : '';
  const pos = ALERT_POSITIONS.includes(a.position) ? a.position : 'top-center';
  const boot = {
    mode: mode === 'mediashare' ? 'mediashare' : 'alerts',
    profileId: targetProfile ? targetProfile.id : null,
    token: url.searchParams.get('token') || '',
    config: cfg,
    queue,
  };
  const vars = {
    __AL_BG__: bgMode,
    __AL_BG_STYLE__: bgStyle,
    __AL_POS__: mode === 'mediashare' ? 'center' : pos,
    __AL_INIT_JSON__: JSON.stringify(boot).replace(/</g, '\\u003c'),
  };
  let html = tpl;
  for (const [k, v] of Object.entries(vars)) html = html.replaceAll(k, v);
  return html;
}

function soundFileFor(profileId) {
  const dir = path.join(store.dataDir, 'profiles', profileId);
  for (const ext of ['mp3', 'wav', 'ogg']) {
    const file = path.join(dir, `alert-sound.${ext}`);
    if (fs.existsSync(file)) return { file, ext };
  }
  return null;
}

function sniffAudioExt(buf) {
  if (buf.length < 12) return null;
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WAVE') return 'wav';
  if (buf.slice(0, 4).toString('latin1') === 'OggS') return 'ogg';
  if (buf.slice(0, 3).toString('latin1') === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return 'mp3';
  return null;
}

function serveFileWithRange(req, res, file, contentType) {
  const size = fs.statSync(file).size;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
  const base = { 'content-type': contentType, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600' };
  if (range && (range[1] !== '' || range[2] !== '')) {
    let start = range[1] === '' ? Math.max(0, size - Number(range[2])) : Number(range[1]);
    let end = range[1] === '' || range[2] === '' ? size - 1 : Math.min(size - 1, Number(range[2]));
    if (start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...base, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...base, 'content-length': size });
  if (req.method === 'HEAD') return res.end();
  return fs.createReadStream(file).pipe(res);
}

// ------------------------------------------------------------ HTTP Server ---

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}:${boundPort}`);
    const p = url.pathname;

    // 1. Static UI & OBS Source
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      return serveStaticFile(res, path.join(UI_DIR, 'index.html'));
    }
    if (req.method === 'GET' && p === '/source') {
      const target = resolveObsProfile(url);
      if (!target && url.searchParams.get('token')) {
        return sendJson(res, 401, { error: 'invalid_obs_token' });
      }
      const html = renderObsSourceHtml(target, url);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store, no-cache, must-revalidate',
        'content-length': Buffer.byteLength(html),
      });
      return res.end(html);
    }
    if (req.method === 'GET' && p === '/source/goal') {
      const target = resolveObsProfile(url);
      if (!target && url.searchParams.get('token')) {
        return sendJson(res, 401, { error: 'invalid_obs_token' });
      }
      const html = renderObsGoalHtml(target, url);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store, no-cache, must-revalidate',
        'content-length': Buffer.byteLength(html),
      });
      return res.end(html);
    }
    if (req.method === 'GET' && p === '/source/milestones') {
      const target = resolveObsProfile(url);
      if (!target && url.searchParams.get('token')) {
        return sendJson(res, 401, { error: 'invalid_obs_token' });
      }
      const html = renderObsMilestonesHtml(target, url);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store, no-cache, must-revalidate',
        'content-length': Buffer.byteLength(html),
      });
      return res.end(html);
    }
    if (req.method === 'GET' && p === '/source/clock') {
      const target = resolveObsProfile(url);
      if (!target && url.searchParams.get('token')) {
        return sendJson(res, 401, { error: 'invalid_obs_token' });
      }
      const html = renderObsClockHtml(target, url);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store, no-cache, must-revalidate',
        'content-length': Buffer.byteLength(html),
      });
      return res.end(html);
    }
    if (req.method === 'GET' && p === '/dock') {
      const target = resolveObsProfile(url);
      if (!target && url.searchParams.get('token')) {
        return sendJson(res, 401, { error: 'invalid_obs_token' });
      }
      const html = renderObsDockHtml(target);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store, no-cache, must-revalidate',
        'content-length': Buffer.byteLength(html),
      });
      return res.end(html);
    }
    if (req.method === 'GET' && (p === '/source/alerts' || p === '/source/mediashare')) {
      const target = resolveObsProfile(url);
      if (!target && url.searchParams.get('token')) {
        return sendJson(res, 401, { error: 'invalid_obs_token' });
      }
      // YouTube embeds reject the 127.0.0.1 origin (error 150); send OBS browsers to localhost. Preview stays same-origin.
      const hostHdr = String(req.headers.host || '').toLowerCase();
      const accept = String(req.headers.accept || '').toLowerCase();
      if (url.searchParams.get('preview') !== '1' && accept.includes('text/html') && (hostHdr === '127.0.0.1' || hostHdr.startsWith('127.0.0.1:'))) {
        res.writeHead(302, { location: `http://localhost${hostHdr.slice('127.0.0.1'.length)}${req.url}`, 'cache-control': 'no-store' });
        return res.end();
      }
      const html = renderObsAlertsHtml(target, url, p === '/source/mediashare' ? 'mediashare' : 'alerts');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store, no-cache, must-revalidate',
        'content-length': Buffer.byteLength(html),
      });
      return res.end(html);
    }
    if (req.method === 'GET' && (p.startsWith('/styles/') || p.startsWith('/js/') || p.startsWith('/i18n/') || p === '/source.css' || p === '/source-goal.css' || p === '/source-milestones.css' || p === '/source-alerts.css' || p === '/source-clock.css' || p === '/dock.css')) {
      return serveStaticFile(res, path.join(UI_DIR, p.slice(1)));
    }

    // 2. Health & App Bootstrap
    if (req.method === 'GET' && p === '/health') {
      return sendJson(res, 200, { ok: true, port: boundPort, clients: clientStats(), nowMs: nowMs() });
    }
    if (req.method === 'GET' && p === '/api/app/bootstrap') {
      const meta = store.getAppMeta();
      const draftWebhookToken = crypto.randomBytes(20).toString('hex');
      return sendJson(res, 200, {
        ...meta,
        port: boundPort,
        fx: store.getFxState(),
        platforms: DONATION_PLATFORMS,
        regions: REGION_GROUPS,
        sockets: allSocketStatuses(),
        tunnel: tunnelManager.getStatus(),
        appVersion: APP_VERSION,
        updates: updateManager.getStatus(),
        draftWebhookToken,
        draftRelayChannelId: deriveRelayCredentials(draftWebhookToken).channelId,
      });
    }
    if (req.method === 'PUT' && p === '/api/app/settings') {
      const body = JSON.parse(await readBody(req) || '{}');
      const saved = store.updateAppSettings(body);
      return sendJson(res, 200, { ok: true, ...saved });
    }
    if (req.method === 'POST' && p === '/api/app/flush') {
      store.checkpointAll();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/currency-presets') {
      const cur = (url.searchParams.get('currency') || 'USD').toUpperCase();
      const fx = store.getFxState();
      return sendJson(res, 200, {
        rules: buildDefaultRulesForCurrency(cur, fx.ratesPerUsd),
        finance: buildDefaultFinanceConfig(cur, fx.ratesPerUsd),
      });
    }

    // 3. Profiles CRUD, Switch & Backup/Restore (.stbackup)
    if (req.method === 'POST' && p === '/api/profiles') {
      const body = JSON.parse(await readBody(req) || '{}');
      const created = store.createProfile(body);
      syncSocketsForActiveProfile();
      syncTunnelForActiveProfile();
      const ctx = activeCtx();
      if (ctx) {
        broadcast(readSnapshot(ctx.db));
        broadcastOverlayTotals();
        broadcastGoals();
        broadcastEvent('profile_changed', { profile: created });
        alertsQueue.boot(ctx.profile.id);
      }
      return sendJson(res, 200, { ok: true, profile: created, app: store.getAppMeta() });
    }
    if (req.method === 'POST' && p === '/api/profiles/switch') {
      const body = JSON.parse(await readBody(req) || '{}');
      const switched = store.switchProfile(body.profileId);
      if (!switched) return sendJson(res, 404, { error: 'profile_not_found' });
      syncSocketsForActiveProfile();
      syncTunnelForActiveProfile();
      const ctx = activeCtx();
      if (ctx) {
        broadcast(readSnapshot(ctx.db));
        broadcastOverlayTotals();
        broadcastGoals();
        broadcastEvent('profile_changed', { profile: switched });
        alertsQueue.boot(ctx.profile.id);
      }
      return sendJson(res, 200, { ok: true, profile: switched, app: store.getAppMeta() });
    }
    if (req.method === 'PATCH' && p.startsWith('/api/profiles/')) {
      const id = decodeURIComponent(p.slice('/api/profiles/'.length));
      const body = JSON.parse(await readBody(req) || '{}');
      const updated = store.updateProfile(id, body);
      if (!updated) return sendJson(res, 404, { error: 'profile_not_found' });
      broadcastOverlayTotals();
      broadcastGoals();
      return sendJson(res, 200, { ok: true, profile: updated, app: store.getAppMeta() });
    }
    if (req.method === 'DELETE' && p.startsWith('/api/profiles/')) {
      const id = decodeURIComponent(p.slice('/api/profiles/'.length));
      const result = store.deleteProfile(id);
      if (!result.ok) return sendJson(res, 404, result);
      syncSocketsForActiveProfile();
      syncTunnelForActiveProfile();
      const ctx = activeCtx();
      if (ctx) {
        broadcast(readSnapshot(ctx.db));
        broadcastOverlayTotals();
        broadcastGoals();
      }
      return sendJson(res, 200, { ...result, app: store.getAppMeta() });
    }
    if (req.method === 'GET' && p.startsWith('/api/profiles/') && p.endsWith('/backup')) {
      const id = decodeURIComponent(p.slice('/api/profiles/'.length, -'/backup'.length));
      const bundle = store.exportProfileBackup(id);
      if (!bundle) return sendJson(res, 404, { error: 'profile_not_found' });
      const slug = bundle.profile.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32) || 'profile';
      const body = JSON.stringify(bundle, null, 2);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="stream-timer-${slug}.stbackup"`,
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      });
      return res.end(body);
    }
    if (req.method === 'POST' && p === '/api/profiles/import') {
      const body = JSON.parse(await readBody(req) || '{}');
      const imported = store.importProfileBackup(body);
      if (!imported.ok) return sendJson(res, 400, imported);
      syncSocketsForActiveProfile();
      syncTunnelForActiveProfile();
      const ctx = activeCtx();
      if (ctx) {
        broadcast(readSnapshot(ctx.db));
        broadcastOverlayTotals();
      }
      return sendJson(res, 200, { ok: true, profile: imported.profile, app: store.getAppMeta() });
    }

    // 4. Streamlabs Token Live Verifier (used in Onboarding Step 3 before profile exists!)
    if (req.method === 'POST' && p === '/api/integrations/streamlabs/verify') {
      const body = JSON.parse(await readBody(req) || '{}');
      const check = await verifyStreamlabsToken(body.socketToken);
      return sendJson(res, 200, check);
    }

    // 5. FX Global Endpoints (work even during onboarding)
    if (req.method === 'GET' && p === '/api/fx') {
      return sendJson(res, 200, store.getFxState());
    }
    if (req.method === 'POST' && p === '/api/fx/refresh') {
      const result = await fxScheduler.refreshNow({ force: true });
      if (!result.ok) return sendJson(res, 502, { ok: false, error: result.error });
      return sendJson(res, 200, { ok: true, fx: store.getFxState(), provider: result.provider, currencyCount: result.currencyCount });
    }
    if (req.method === 'PUT' && p === '/api/fx') {
      const body = JSON.parse(await readBody(req) || '{}');
      const next = store.updateFxState({
        autoUpdate: typeof body.autoUpdate === 'boolean' ? body.autoUpdate : undefined,
        intervalHours: body.intervalHours,
      });
      if (process.env.FX_AUTO_FETCH !== '0' && next.autoUpdate) {
        fxScheduler.refreshNow({ force: false }).catch(() => {});
      }
      return sendJson(res, 200, { ok: true, fx: next });
    }

    // 6. Tunnel & Permanent Relay Endpoints (available even during Onboarding Step 6!)
    if (req.method === 'GET' && p === '/api/tunnel') {
      return sendJson(res, 200, tunnelManager.getStatus());
    }
    if (req.method === 'POST' && p === '/api/tunnel/relay') {
      const body = JSON.parse(await readBody(req) || '{}');
      const sec = ctx?.profile?.webhookSecret || (typeof body.webhookSecret === 'string' ? body.webhookSecret.trim() : '');
      store.updateAppSettings({ tunnelMode: 'relay', customTunnelUrl: '' });
      return sendJson(res, 200, await tunnelManager.startRelay({ webhookSecret: sec, waitReady: true, force: true }));
    }
    if (req.method === 'POST' && p === '/api/tunnel/start') {
      store.updateAppSettings({ tunnelMode: 'cloudflared', customTunnelUrl: '' });
      return sendJson(res, 200, await tunnelManager.startCloudflared());
    }
    if (req.method === 'POST' && p === '/api/tunnel/custom') {
      const body = JSON.parse(await readBody(req) || '{}');
      const status = tunnelManager.setCustomUrl(body.url || '');
      if (status.rejected || status.status === 'error') {
        return sendJson(res, 400, { error: status.lastError || 'invalid_custom_url', ...status });
      }
      if (status.mode === 'custom' || status.mode === 'off') {
        store.updateAppSettings({
          tunnelMode: status.mode === 'custom' ? 'custom' : 'off',
          customTunnelUrl: status.customUrl || '',
        });
      }
      return sendJson(res, 200, status);
    }
    if (req.method === 'POST' && p === '/api/tunnel/stop') {
      store.updateAppSettings({ tunnelMode: 'off', customTunnelUrl: '' });
      return sendJson(res, 200, tunnelManager.stop());
    }

    // 6b. Built-In Software Update Endpoints (Semver + SHA-256 + Stream-Safe Guard)
    if (req.method === 'GET' && p === '/api/updates/status') {
      const ctxNow = activeCtx();
      const snapNow = ctxNow ? readSnapshot(ctxNow.db) : null;
      const isTimerRunning = Boolean(snapNow && snapNow.state === 'running');
      const obsConnectedCount = clientStats().obs;
      return sendJson(res, 200, {
        ...updateManager.getStatus(),
        isTimerRunning,
        obsConnectedCount,
        // Manual install is safe whenever the countdown timer is paused (OBS auto-reconnects via SSE in 1.5s)
        isStreamingBusy: isTimerRunning,
      });
    }
    if (req.method === 'PUT' && p === '/api/updates/config') {
      const body = JSON.parse(await readBody(req) || '{}');
      store.updateAppSettings({
        autoCheckUpdates: typeof body.autoCheck === 'boolean' ? body.autoCheck : undefined,
        autoInstallUpdates: typeof body.autoInstall === 'boolean' ? body.autoInstall : undefined,
      });
      return sendJson(res, 200, { ok: true, updates: updateManager.getStatus() });
    }
    if (req.method === 'POST' && p === '/api/updates/check') {
      const body = JSON.parse(await readBody(req) || '{}');
      const st = await updateManager.checkNow(typeof body.feedUrl === 'string' ? body.feedUrl : '');
      return sendJson(res, 200, { ok: st.status !== 'error', updates: st });
    }
    if (req.method === 'POST' && p === '/api/updates/download') {
      store.checkpointAll();
      const resDl = await updateManager.downloadAndStage();
      return sendJson(res, resDl.ok ? 200 : 400, resDl);
    }

    // 7. SSE Stream (Panel & OBS)
    if (req.method === 'GET' && p === '/api/stream') {
      const role = url.searchParams.get('role') === 'obs' ? 'obs' : 'panel';
      const widget = url.searchParams.get('widget') || (role === 'obs' ? 'timer' : 'panel');
      const scopedProfile = role === 'obs' && url.searchParams.get('profile') ? resolveObsProfile(url) : null;
      const ctx = scopedProfile
        ? { profile: scopedProfile, db: store.openProfileDb(scopedProfile.id), fx: store.getFxState() }
        : activeCtx();
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      res.write('retry: 1500\n\n');
      res.write(`event: hello\ndata: ${JSON.stringify({ appVersion: APP_VERSION, bootId: ENGINE_BOOT_ID })}\n\n`);
      addClient(res, { role, profileId: ctx?.profile?.id || null, widget });
      if (ctx) {
        const snap = readSnapshot(ctx.db);
        const ov = readOverlayConfig(ctx.db);
        const hist = readDonationHistory(ctx.db, { limit: 1 });
        const goals = readGoals(ctx.db, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd, {
          payoutCurrency: ctx.profile.payoutCurrency || null,
        });
        res.write(`event: state\ndata: ${JSON.stringify(snap)}\n\n`);
        res.write(`event: overlay\ndata: ${JSON.stringify({ ...ov, totalCreditMs: hist.stats.totalCreditMs, baseCurrency: ctx.profile.baseCurrency })}\n\n`);
        res.write(`event: goals\ndata: ${JSON.stringify({ goals, baseCurrency: ctx.profile.baseCurrency, payoutCurrency: ctx.profile.payoutCurrency || null })}\n\n`);
        res.write(`event: alerts\ndata: ${JSON.stringify(alertsQueue.snapshot(ctx.profile.id))}\n\n`);
        res.write(`event: alerts-config\ndata: ${JSON.stringify(readAlertConfig(ctx.db, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd))}\n\n`);
      }
      req.on('close', () => removeClient(res));
      return;
    }

    // ── Profile-Scoped Routes Below ──────────────────────────────────────────
    const ctx = activeCtx();
    if (!ctx) {
      return sendJson(res, 409, { error: 'onboarding_required', message: 'Complete profile setup first' });
    }

    // 8. Home Mission Control Glance
    if (req.method === 'GET' && p === '/api/home') {
      const snap = readSnapshot(ctx.db);
      const ov = readOverlayConfig(ctx.db);
      const hist = readDonationHistory(ctx.db, { limit: 5 });
      const rules = readDonationRules(ctx.db, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd);
      const unmatchedYoutubeLevels = readUnmatchedYoutubeLevels(ctx.db, rules);
      const finCur = readFinanceReport(
        ctx.db,
        ctx.profile.baseCurrency,
        ctx.fx.ratesPerUsd,
        { session: 'current', limit: 5 },
        { payoutCurrency: ctx.profile.payoutCurrency || null },
      );
      const prevArchived = finCur.sessions.find((s) => !s.isActive) || null;
      const goals = readGoals(ctx.db, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd, {
        payoutCurrency: ctx.profile.payoutCurrency || null,
      });
      return sendJson(res, 200, {
        profile: ctx.profile,
        payoutCurrency: finCur.payoutCurrency,
        payoutRate: finCur.payoutRate,
        snapshot: snap,
        overlay: ov,
        goals,
        clients: clientStats(),
        sockets: allSocketStatuses(),
        tunnel: tunnelManager.getStatus(),
        fx: {
          provider: ctx.fx.provider,
          autoUpdate: ctx.fx.autoUpdate,
          lastUpdatedAtMs: ctx.fx.lastUpdatedAtMs,
          currencyCount: Object.keys(ctx.fx.ratesPerUsd || {}).length,
        },
        recentDonations: hist.donations,
        stats: hist.stats,
        activeIncome: finCur.summary,
        activeSession: finCur.activeSession,
        lastArchivedSession: prevArchived,
        unmatchedYoutubeLevels,
        alerts: (() => { const q = alertsQueue.snapshot(ctx.profile.id); return q ? { paused: q.paused, muted: q.muted, pendingCount: q.pendingCount, current: q.current ? { gifterName: q.current.gifterName, platformLabel: q.current.platformLabel, mediaType: q.current.mediaType } : null } : null; })(),
      });
    }

    // 9. Timer State & Commands
    if (req.method === 'GET' && p === '/api/state') {
      const scopedProfile = url.searchParams.get('profile') ? resolveObsProfile(url) : null;
      if (url.searchParams.get('profile') && !scopedProfile) {
        return sendJson(res, 401, { error: 'invalid_obs_token' });
      }
      const targetDb = scopedProfile ? store.openProfileDb(scopedProfile.id) : ctx.db;
      return sendJson(res, 200, readSnapshot(targetDb));
    }
    if (req.method === 'POST' && p === '/api/command/toggle') {
      const scoped = resolveScopedCtx(url, ctx);
      if (scoped.invalidToken) return sendJson(res, 401, { error: 'invalid_obs_token' });
      const tCtx = scoped.ctx;
      const snap = readSnapshot(tCtx.db);
      const nextCmd = snap.state === 'running' ? { type: 'pause' } : { type: 'resume' };
      const opId = `tog-${crypto.randomUUID()}`;
      const hash = crypto.createHash('sha256').update(JSON.stringify(nextCmd)).digest('hex');
      const result = executeCommand(tCtx.db, nextCmd, opId, hash, null, tCtx.profile.baseCurrency, tCtx.fx.ratesPerUsd);
      if (result.status === 200 && result.changed) broadcast(result.body, { profileId: tCtx.profile.id });
      return sendJson(res, result.status, result.body);
    }
    if (req.method === 'POST' && p === '/api/command') {
      const scoped = resolveScopedCtx(url, ctx);
      if (scoped.invalidToken) return sendJson(res, 401, { error: 'invalid_obs_token' });
      const tCtx = scoped.ctx;
      const opId = typeof req.headers['x-operation-id'] === 'string' && OP_ID_RE.test(req.headers['x-operation-id'])
        ? req.headers['x-operation-id']
        : `cmd-${crypto.randomUUID()}`;
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch { return sendJson(res, 400, { error: 'invalid_json' }); }
      const validated = validateCommand(body);
      if (!validated.ok) return sendJson(res, 400, { error: 'invalid_command', message: validated.error });
      const hash = crypto.createHash('sha256').update(JSON.stringify(validated.command)).digest('hex');
      const result = executeCommand(tCtx.db, validated.command, opId, hash, null, tCtx.profile.baseCurrency, tCtx.fx.ratesPerUsd);
      if (result.status === 200 && result.changed) broadcast(result.body, { profileId: tCtx.profile.id });
      return sendJson(res, result.status, result.body);
    }

    // 10. Donations & Manual Entry & Reset Added & Soft-Delete
    if (req.method === 'GET' && p === '/api/donations') {
      const scoped = resolveScopedCtx(url, ctx);
      if (scoped.invalidToken) return sendJson(res, 401, { error: 'invalid_obs_token' });
      const tCtx = scoped.ctx;
      const limit = Number(url.searchParams.get('limit') || 150);
      const rules = readDonationRules(tCtx.db, tCtx.profile.baseCurrency, tCtx.fx.ratesPerUsd);
      return sendJson(res, 200, {
        baseCurrency: tCtx.profile.baseCurrency,
        ...readDonationHistory(tCtx.db, { limit }),
        unmatchedYoutubeLevels: readUnmatchedYoutubeLevels(tCtx.db, rules),
      });
    }
    if (req.method === 'POST' && p === '/api/donations/manual') {
      const opId = typeof req.headers['x-operation-id'] === 'string' && OP_ID_RE.test(req.headers['x-operation-id'])
        ? req.headers['x-operation-id']
        : `man-${crypto.randomUUID()}`;
      const body = JSON.parse(await readBody(req) || '{}');
      const txType = typeof body.txType === 'string' ? body.txType : 'cash_tip';
      const provider = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim().slice(0, 40) : 'Manual';
      const gifterName = typeof body.gifterName === 'string' && body.gifterName.trim() ? body.gifterName.trim().slice(0, 120) : 'Anonymous';
      const message = typeof body.message === 'string' ? body.message.trim().slice(0, 500) : '';
      const rules = readDonationRules(ctx.db, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd);

      let resolved;
      let originalAmount = null;
      let originalCurrency = ctx.profile.baseCurrency;
      let tierOrLevel = null;

      if (txType === 'cash_tip' || txType === 'yt_superchat') {
        const amt = Number(body.amount);
        if (!Number.isFinite(amt) || amt <= 0) return sendJson(res, 400, { error: 'invalid_amount' });
        originalCurrency = typeof body.currency === 'string' && /^[A-Z]{3}$/i.test(body.currency.trim())
          ? body.currency.trim().toUpperCase()
          : ctx.profile.baseCurrency;
        originalAmount = amt;
        resolved = resolveTransactionCredit({ kind: txType, amount: amt, currency: originalCurrency }, rules, ctx.fx);
      } else {
        const qty = Number(body.quantity ?? body.units ?? 1);
        if (!Number.isFinite(qty) || qty <= 0) return sendJson(res, 400, { error: 'invalid_quantity' });
        resolved = resolveTransactionCredit({
          kind: txType,
          tierKey: body.tierKey,
          levelName: body.levelName,
          quantity: qty,
          units: qty,
        }, rules, ctx.fx);
        tierOrLevel = resolved.resolvedLabel;
      }

      recordPayloadLog(ctx.db, { provider, transport: 'manual', payload: body, mediaDetected: mediaHint(body, message) });
      const result = applyNormalizedDonation({
        eventId: opId,
        provider,
        rawPayload: body,
        grossAmount: resolved.grossAmount,
        creditMs: resolved.creditMs,
        payload: {
          gifterName,
          message,
          originalAmount,
          originalCurrency,
          txType,
          tierOrLevel,
          units: resolved.units,
          timerEnabled: resolved.timerEnabled,
        },
      });
      if (result.status !== 200) return sendJson(res, result.status, result.body);
      return sendJson(res, 200, {
        ok: true,
        eventId: opId,
        grossAmount: resolved.grossAmount,
        baseCurrency: ctx.profile.baseCurrency,
        creditMs: resolved.creditMs,
        timerEnabled: resolved.timerEnabled,
        ...result.body,
      });
    }
    if (req.method === 'POST' && p === '/api/donations/delete') {
      const body = JSON.parse(await readBody(req) || '{}');
      if (!Array.isArray(body.eventIds) || body.eventIds.length === 0) {
        return sendJson(res, 400, { error: 'invalid_event_ids' });
      }
      const result = deleteDonations(ctx.db, {
        eventIds: body.eventIds,
        subtractFromTimer: body.subtractFromTimer === true,
        baseCurrency: ctx.profile.baseCurrency,
      });
      if (result.changed && result.snapshot) broadcast(result.snapshot, { profileId: ctx.profile.id });
      broadcastOverlayTotals(ctx);
      broadcastGoals(ctx);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (req.method === 'POST' && p === '/api/stats/reset-added') {
      const result = resetAddedCounter(ctx.db);
      broadcastOverlayTotals();
      return sendJson(res, 200, { ok: true, ...result });
    }

    // 11. Rules & Channel Pricing Catalog
    if (req.method === 'GET' && p === '/api/rules') {
      const rules = readDonationRules(ctx.db, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd);
      return sendJson(res, 200, { ...rules, unmatchedYoutubeLevels: readUnmatchedYoutubeLevels(ctx.db, rules) });
    }
    if (req.method === 'PUT' && p === '/api/rules') {
      const body = JSON.parse(await readBody(req) || '{}');
      const saved = updateDonationRules(ctx.db, body, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd);
      return sendJson(res, 200, { ...saved, unmatchedYoutubeLevels: readUnmatchedYoutubeLevels(ctx.db, saved) });
    }
    if (req.method === 'POST' && p === '/api/rules/youtube-resolve') {
      const body = JSON.parse(await readBody(req) || '{}');
      const result = resolveUnmatchedYoutubeLevel(ctx.db, body, ctx.profile.baseCurrency, ctx.fx);
      if (!result.ok) return sendJson(res, 400, result);
      if (result.changed && result.snapshot) broadcast(result.snapshot, { profileId: ctx.profile.id });
      broadcastOverlayTotals(ctx);
      if (result.grossDelta !== 0) broadcastGoals(ctx);
      broadcastEvent('activity', { kind: 'yt_level_resolved', rawLevelName: body.rawLevelName || '' }, { profileId: ctx.profile.id });
      return sendJson(res, 200, result);
    }

    // 11b. Donation Goals & Custom Milestones (Donogoals)
    if (req.method === 'GET' && p === '/api/goals') {
      const scoped = resolveScopedCtx(url, ctx);
      if (scoped.invalidToken) return sendJson(res, 401, { error: 'invalid_obs_token' });
      const tCtx = scoped.ctx;
      const goals = readGoals(tCtx.db, tCtx.profile.baseCurrency, tCtx.fx.ratesPerUsd, {
        payoutCurrency: tCtx.profile.payoutCurrency || null,
      });
      const sessions = readFinanceSessions(tCtx.db);
      const activeSess = sessions.find((s) => s.endedAtMs === null) || sessions[sessions.length - 1] || null;
      return sendJson(res, 200, {
        baseCurrency: tCtx.profile.baseCurrency,
        payoutCurrency: tCtx.profile.payoutCurrency || null,
        activeSessionStartedAtMs: activeSess ? activeSess.startedAtMs : 0,
        goals,
      });
    }
    if (req.method === 'POST' && p === '/api/goals') {
      const scoped = resolveScopedCtx(url, ctx);
      if (scoped.invalidToken) return sendJson(res, 401, { error: 'invalid_obs_token' });
      const tCtx = scoped.ctx;
      const body = JSON.parse(await readBody(req) || '{}');
      const created = createGoal(tCtx.db, body, tCtx.profile.baseCurrency, tCtx.fx.ratesPerUsd, {
        payoutCurrency: tCtx.profile.payoutCurrency || null,
      });
      const payload = broadcastGoals(tCtx);
      return sendJson(res, 200, { ok: true, goal: created, goals: payload.goals });
    }
    if (req.method === 'POST' && p.startsWith('/api/goals/') && p.endsWith('/calculate')) {
      const scoped = resolveScopedCtx(url, ctx);
      if (scoped.invalidToken) return sendJson(res, 401, { error: 'invalid_obs_token' });
      const tCtx = scoped.ctx;
      const id = decodeURIComponent(p.slice('/api/goals/'.length, -'/calculate'.length));
      const body = JSON.parse(await readBody(req) || '{}');
      const resCalc = calculateGoalFromDonations(
        tCtx.db,
        id,
        { sinceMs: body.sinceMs, preset: body.preset },
        tCtx.profile.baseCurrency,
        tCtx.fx.ratesPerUsd,
        { payoutCurrency: tCtx.profile.payoutCurrency || null },
      );
      if (!resCalc) return sendJson(res, 404, { error: 'goal_not_found' });
      const payload = broadcastGoals(tCtx);
      return sendJson(res, 200, { ...resCalc, goals: payload.goals });
    }
    if (req.method === 'PUT' && p.startsWith('/api/goals/')) {
      const scoped = resolveScopedCtx(url, ctx);
      if (scoped.invalidToken) return sendJson(res, 401, { error: 'invalid_obs_token' });
      const tCtx = scoped.ctx;
      const id = decodeURIComponent(p.slice('/api/goals/'.length));
      const body = JSON.parse(await readBody(req) || '{}');
      const updated = updateGoal(tCtx.db, id, body, tCtx.profile.baseCurrency, tCtx.fx.ratesPerUsd, {
        payoutCurrency: tCtx.profile.payoutCurrency || null,
      });
      if (!updated) return sendJson(res, 404, { error: 'goal_not_found' });
      const payload = broadcastGoals(tCtx);
      return sendJson(res, 200, { ok: true, goal: updated, goals: payload.goals });
    }
    if (req.method === 'DELETE' && p.startsWith('/api/goals/')) {
      const scoped = resolveScopedCtx(url, ctx);
      if (scoped.invalidToken) return sendJson(res, 401, { error: 'invalid_obs_token' });
      const tCtx = scoped.ctx;
      const id = decodeURIComponent(p.slice('/api/goals/'.length));
      const del = deleteGoal(tCtx.db, id);
      if (!del.ok) return sendJson(res, del.error === 'goal_not_found' ? 404 : 400, del);
      const payload = broadcastGoals(tCtx);
      return sendJson(res, 200, { ok: true, goals: payload.goals });
    }

    // 12. OBS Overlay Config
    if (req.method === 'GET' && p === '/api/overlay-config') {
      const scoped = resolveScopedCtx(url, ctx);
      if (scoped.invalidToken) return sendJson(res, 401, { error: 'invalid_obs_token' });
      const tCtx = scoped.ctx;
      const cfg = readOverlayConfig(tCtx.db);
      const hist = readDonationHistory(tCtx.db, { limit: 1 });
      return sendJson(res, 200, { ...cfg, totalCreditMs: hist.stats.totalCreditMs, baseCurrency: tCtx.profile.baseCurrency });
    }
    if (req.method === 'PUT' && p === '/api/overlay-config') {
      const scoped = resolveScopedCtx(url, ctx);
      if (scoped.invalidToken) return sendJson(res, 401, { error: 'invalid_obs_token' });
      const tCtx = scoped.ctx;
      const body = JSON.parse(await readBody(req) || '{}');
      const saved = updateOverlayConfig(tCtx.db, body);
      broadcastOverlayTotals(tCtx);
      return sendJson(res, 200, saved);
    }

    // 13. Global Integrations Hub (Sockets + All Regional Webhooks)
    if (req.method === 'GET' && p === '/api/integrations') {
      const stored = readAllIntegrationConfigs(ctx.db);
      const maskedConfigs = {};
      for (const plat of DONATION_PLATFORMS) {
        const s = stored[plat.id] || {};
        maskedConfigs[plat.id] = {
          enabled: Boolean(s.enabled),
          hasCredentials: Boolean(s.socketToken || s.jwtToken || s.channelId || s.apiKey || s.accessToken || s.webhookSecret || s.verificationToken || s.signingSecret || s.clientSecret),
          username: s.username || '',
          channelId: s.channelId || '',
          filters: plat.id === 'streamlabs' ? sanitizeStreamlabsFilters(s.filters) : undefined,
        };
      }
      return sendJson(res, 200, {
        obs: {
          sourcePath: '/source',
          profileId: ctx.profile.id,
          readToken: ctx.profile.readToken,
          connectedSources: clientStats().obs,
        },
        webhookSecret: ctx.profile.webhookSecret,
        tunnel: tunnelManager.getStatus(),
        sockets: allSocketStatuses(),
        configs: maskedConfigs,
        lastWebhooks: lastWebhookByProvider,
        selectedPlatforms: ctx.profile.donationPlatforms,
        platforms: DONATION_PLATFORMS,
      });
    }
    if (req.method === 'PUT' && p.startsWith('/api/integrations/')) {
      const platId = decodeURIComponent(p.slice('/api/integrations/'.length)).toLowerCase();
      if (!PLATFORM_BY_ID[platId]) return sendJson(res, 404, { error: 'unknown_platform' });
      const body = JSON.parse(await readBody(req) || '{}');
      const prev = readIntegrationConfig(ctx.db, platId) || {};
      const next = { ...prev };
      if (typeof body.enabled === 'boolean') next.enabled = body.enabled;
      for (const field of ['socketToken', 'jwtToken', 'channelId', 'testChannelId', 'apiKey', 'username', 'accessToken', 'webhookSecret', 'verificationToken', 'signingSecret', 'clientSecret']) {
        if (typeof body[field] === 'string' && body[field].trim()) next[field] = body[field].trim().slice(0, 2048);
      }
      if (body.clearToken === true) {
        for (const field of ['socketToken', 'jwtToken', 'apiKey', 'accessToken', 'webhookSecret', 'verificationToken', 'signingSecret', 'clientSecret']) delete next[field];
        if (PLATFORM_BY_ID[platId]?.protocol === 'socket') next.enabled = false;
      }
      if (platId === 'streamlabs' && body.filters) {
        next.filters = sanitizeStreamlabsFilters(body.filters, prev.filters || DEFAULT_STREAMLABS_FILTERS);
      }
      updateIntegrationConfig(ctx.db, platId, next);
      syncSocketsForActiveProfile();
      return sendJson(res, 200, { ok: true, provider: platId, sockets: allSocketStatuses() });
    }
    if (req.method === 'POST' && p === '/api/integrations/streamlabs/test') {
      const body = JSON.parse(await readBody(req) || '{}');
      const opId = `sl-test-${crypto.randomUUID()}`;
      const envelope = buildSyntheticStreamlabsEvent({
        eventType: body.eventType || 'donation',
        gifterName: body.gifterName,
        amount: body.amount,
        currency: body.currency || ctx.profile.baseCurrency,
        tierKey: body.tierKey,
        levelName: typeof body.levelName === 'string' ? body.levelName : undefined,
        opId,
      });
      const applied = applyStreamlabsEnvelope(envelope, streamlabsClient.getStatus().filters);
      if (applied.length === 0) return sendJson(res, 200, { ok: true, filteredOut: true, creditMs: 0 });
      return sendJson(res, applied[0].status, { ok: applied[0].status === 200, ...applied[0] });
    }

    // 14. Dynamic Webhook Ingest & Built-In Tester (all 11 webhook platforms)
    //     Preferred URL: POST /api/ingest/<provider>/<urlToken>
    //     Ping check:    GET|HEAD /api/ingest/<provider>/<urlToken>
    //     Legacy compat: POST /api/ingest/<provider>
    if ((req.method === 'GET' || req.method === 'HEAD') && p.startsWith('/api/ingest/')) {
      const segs = p.slice('/api/ingest/'.length).split('/').filter(Boolean).map((s) => decodeURIComponent(s));
      const provId = (segs[0] || '').toLowerCase();
      if (!PLATFORM_BY_ID[provId]) return sendJson(res, 404, { error: 'unknown_provider' });
      return sendJson(res, 200, { ok: true, provider: provId, ready: true });
    }
    if (req.method === 'POST' && p.startsWith('/api/ingest/')) {
      const segs = p.slice('/api/ingest/'.length).split('/').filter(Boolean).map((s) => decodeURIComponent(s));
      const provId = (segs[0] || '').toLowerCase();
      const urlToken = segs[1] || url.searchParams.get('token') || '';
      const rawBody = await readBody(req);
      const urlTokenValid = Boolean(urlToken && urlToken === ctx.profile.webhookSecret);
      const out = handleInboundWebhook(ctx, { providerId: provId, rawBody, headers: req.headers, urlTokenValid });
      return sendJson(res, out.status, out.body);
    }
    if (req.method === 'POST' && p === '/api/webhooks/test') {
      const body = JSON.parse(await readBody(req) || '{}');
      const provId = String(body.provider || 'tako').toLowerCase();
      const meta = PLATFORM_BY_ID[provId];
      if (!meta) return sendJson(res, 400, { error: 'unknown_provider' });
      const amount = Number(body.amount);
      if (!Number.isFinite(amount) || amount <= 0) return sendJson(res, 400, { error: 'invalid_amount' });
      const currency = String(body.currency || meta.defaultCurrency || ctx.profile.baseCurrency).toUpperCase();
      const storedCfg = readIntegrationConfig(ctx.db, provId) || {};
      const platformSecret = storedCfg.webhookSecret || storedCfg.verificationToken || storedCfg.signingSecret || storedCfg.clientSecret || '';
      const donor = body.gifterName || 'Webhook Tester';
      const msg = body.message || `Test ${meta.name} donation`;
      const txId = `test-${provId}-${crypto.randomUUID()}`;

      // Build authentic real-world payload & headers matching each platform's exact spec
      let rawPayload;
      const testHeaders = { 'content-type': 'application/json' };
      if (provId === 'kofi') {
        const inner = JSON.stringify({
          verification_token: platformSecret || 'test-kofi-tok',
          kofi_transaction_id: txId,
          type: 'Donation',
          from_name: donor,
          amount: String(amount),
          currency,
          message: msg,
        });
        rawPayload = `data=${encodeURIComponent(inner)}`;
        testHeaders['content-type'] = 'application/x-www-form-urlencoded';
      } else if (provId === 'buymeacoffee') {
        rawPayload = JSON.stringify({
          response: { support_id: txId, supporter_name: donor, total_amount: String(amount), currency, support_note: msg },
        });
      } else if (provId === 'livepix') {
        rawPayload = JSON.stringify({
          id: txId, username: donor, message: msg, amount: Math.round(amount * 100), currency,
        });
      } else if (provId === 'saweria') {
        rawPayload = JSON.stringify({
          version: '2022.01', id: txId, type: 'donation', amount_raw: amount, cut: Math.round(amount * 0.05), donator_name: donor, donator_email: 'tester@example.com', message: msg,
        });
      } else if (provId === 'tiltify') {
        rawPayload = JSON.stringify({
          data: { id: txId, donor_name: donor, donor_comment: msg, amount: { value: String(amount), currency } },
        });
      } else if (provId === 'trakteer') {
        rawPayload = JSON.stringify({
          transaction_id: txId, type: 'tip', supporter_name: donor, supporter_message: msg, price: amount, quantity: 1,
        });
      } else if (provId === 'tako') {
        rawPayload = JSON.stringify({
          id: txId, gifterName: donor, amount, currency, message: msg,
        });
      } else {
        rawPayload = JSON.stringify({
          id: txId, gifterName: donor, supporter: donor, nickname: donor, amount, payAmount: amount, TradeAmt: amount, currency, message: msg,
        });
      }

      if (platformSecret) {
        const ts = String(Math.floor(Date.now() / 1000));
        const hmacHex = crypto.createHmac('sha256', platformSecret).update(rawPayload).digest('hex');
        const tiltB64 = crypto.createHmac('sha256', platformSecret).update(`${ts}.${rawPayload}`).digest('base64');
        testHeaders[`x-${provId}-signature`] = hmacHex;
        testHeaders['x-tako-signature'] = hmacHex;
        testHeaders['x-signature-sha256'] = hmacHex;
        testHeaders['x-tiltify-timestamp'] = ts;
        testHeaders['x-tiltify-signature'] = tiltB64;
        testHeaders['chzzk-event-signature'] = hmacHex;
        testHeaders['x-webhook-token'] = platformSecret;
        testHeaders['x-sociabuzz-token'] = platformSecret;
        if (provId === 'saweria') {
          const sawMsg = `2022.01${txId}${amount}${donor}tester@example.com`;
          testHeaders['saweria-callback-signature'] = crypto.createHmac('sha256', platformSecret).update(sawMsg).digest('hex');
        }
      }

      const rules = readDonationRules(ctx.db, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd);
      const parsed = parseWebhookRequest({
        providerId: provId,
        rawBody: rawPayload,
        headers: testHeaders,
        platformSecret,
        urlTokenValid: true,
        rulesConfig: rules,
        fxState: ctx.fx,
      });
      recordPayloadLog(ctx.db, {
        provider: provId,
        transport: 'webhook',
        ok: parsed.ok,
        error: parsed.ok ? null : parsed.error,
        headers: testHeaders,
        payload: parsed.ok ? parsed.raw : rawPayload,
        mediaDetected: parsed.ok ? mediaHint(parsed.raw, parsed.event.payload.message) : null,
      });
      if (!parsed.ok) return sendJson(res, parsed.status, { error: parsed.error });
      const result = applyNormalizedDonation({ ...parsed.event, rawPayload: parsed.raw });
      lastWebhookByProvider[provId] = {
        receivedAtMs: nowMs(),
        ok: result.status === 200,
        gifterName: parsed.event.payload.gifterName,
        originalAmount: parsed.event.payload.originalAmount,
        originalCurrency: parsed.event.payload.originalCurrency,
        creditMs: parsed.event.creditMs,
      };
      return sendJson(res, result.status, { ok: result.status === 200, provider: provId, eventId: parsed.event.eventId, grossAmount: parsed.event.grossAmount, creditMs: parsed.event.creditMs, ...result.body });
    }

    // 14b. Alerts & Mediashare (all accept scoped ?profile=&token= for /dock and OBS overlays)
    if (p.startsWith('/api/alerts/') || p.startsWith('/api/media/')) {
      const scoped = resolveScopedCtx(url, ctx);
      if (scoped.invalidToken) return sendJson(res, 401, { error: 'invalid_obs_token' });
      const aCtx = scoped.ctx;
      const pid = aCtx.profile.id;

      if (req.method === 'GET' && p === '/api/alerts/config') {
        return sendJson(res, 200, readAlertConfig(aCtx.db, aCtx.profile.baseCurrency, aCtx.fx.ratesPerUsd));
      }
      if (req.method === 'PUT' && p === '/api/alerts/config') {
        const body = JSON.parse(await readBody(req) || '{}');
        const saved = updateAlertConfig(aCtx.db, body, aCtx.profile.baseCurrency, aCtx.fx.ratesPerUsd);
        broadcastEvent('alerts-config', saved, { profileId: pid });
        alertsQueue.emit(pid);
        alertsQueue.kick(pid);
        return sendJson(res, 200, { ok: true, ...saved });
      }
      if (req.method === 'GET' && p === '/api/alerts/queue') {
        return sendJson(res, 200, alertsQueue.snapshot(pid));
      }
      if (req.method === 'POST' && p === '/api/alerts/control') {
        const body = JSON.parse(await readBody(req) || '{}');
        const out = alertsQueue.control(pid, {
          action: String(body.action || ''),
          itemId: typeof body.itemId === 'string' ? body.itemId : null,
          volume: body.volume,
        });
        return sendJson(res, out.ok ? 200 : 400, out);
      }
      if (req.method === 'POST' && p === '/api/alerts/ack') {
        const body = JSON.parse(await readBody(req) || '{}');
        return sendJson(res, 200, alertsQueue.ack(pid, { itemId: String(body.itemId || ''), outcome: body.outcome === 'media_error' ? 'media_error' : 'done' }));
      }
      if (req.method === 'POST' && p === '/api/alerts/duration') {
        const body = JSON.parse(await readBody(req) || '{}');
        return sendJson(res, 200, alertsQueue.reportDuration(pid, { itemId: String(body.itemId || ''), actualDurationSec: body.actualDurationSec }));
      }
      if (req.method === 'POST' && p === '/api/alerts/test') {
        const body = JSON.parse(await readBody(req) || '{}');
        const kind = ['alert', 'x_image', 'x_multi_image', 'x_video', 'youtube', 'media'].includes(body.kind) ? body.kind : 'alert';
        const cfg = readAlertConfig(aCtx.db, aCtx.profile.baseCurrency, aCtx.fx.ratesPerUsd);
        const base = aCtx.profile.baseCurrency;
        const minMedia = Math.max(...Object.values(cfg.mediashare.sources).map((src) => Number(src.minAmount) || 0));
        const amount = Number(body.amount) > 0 ? Number(body.amount) : Math.max(niceRoundedAmount(5, base, aCtx.fx.ratesPerUsd), minMedia, cfg.alert.minAmount);
        // Verified public samples (2026-12-17). Multi-photo has no stable public sample: paste any post URL to test it.
        const SAMPLE = {
          x_image: 'https://x.com/TheEllenShow/status/440322224407314432',
          x_multi_image: 'https://x.com/TheEllenShow/status/440322224407314432',
          x_video: 'https://x.com/SpaceX/status/1732824684683784516',
          youtube: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
        };
        const mediaUrl = typeof body.mediaUrl === 'string' && /^https:\/\//i.test(body.mediaUrl.trim()) ? body.mediaUrl.trim().slice(0, 500) : (SAMPLE[kind] || '');
        const message = `${typeof body.message === 'string' ? body.message.slice(0, 300) : 'Thanks for the stream!'}${kind !== 'alert' && mediaUrl ? ` ${mediaUrl}` : ''}`;
        const out = alertsQueue.enqueue(pid, {
          eventId: `test-${crypto.randomUUID()}`,
          provider: typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim().slice(0, 40) : 'test',
          grossAmount: amount,
          currency: base,
          payload: { gifterName: typeof body.gifterName === 'string' && body.gifterName.trim() ? body.gifterName.trim().slice(0, 60) : 'Test Viewer', message },
        });
        return sendJson(res, out.enqueued ? 200 : 400, { ok: out.enqueued, ...out });
      }
      if (req.method === 'GET' && p === '/api/alerts/safety/status') {
        const bl = blocklistStore.list();
        return sendJson(res, 200, {
          ...safetySecrets.getPublicStatus(),
          ...bl,
        });
      }
      if (req.method === 'PUT' && p === '/api/alerts/safety/secret') {
        const body = JSON.parse(await readBody(req) || '{}');
        const out = body.clear ? safetySecrets.clearApiKey() : safetySecrets.setApiKey(body.apiKey || '');
        return sendJson(res, 200, { ok: true, ...out });
      }
      if (req.method === 'POST' && p === '/api/alerts/safety/test-ai') {
        const cfg = readAlertConfig(aCtx.db, aCtx.profile.baseCurrency, aCtx.fx.ratesPerUsd);
        const out = await aiAuditor.testConnection({ safetyCfg: cfg.mediashare.safety });
        return sendJson(res, out.ok ? 200 : 400, out);
      }
      if (req.method === 'POST' && p === '/api/alerts/safety/blocklist') {
        const body = JSON.parse(await readBody(req) || '{}');
        const out = blocklistStore.addLocal({ rawUrl: body.url || '', label: body.label || '', reason: body.reason || 'Blocked manually' });
        return sendJson(res, out.ok ? 200 : 400, { ...out, ...blocklistStore.list() });
      }
      if (req.method === 'DELETE' && p.startsWith('/api/alerts/safety/blocklist/')) {
        const hash = decodeURIComponent(p.slice('/api/alerts/safety/blocklist/'.length));
        const out = blocklistStore.removeLocal(hash);
        return sendJson(res, 200, { ...out, ...blocklistStore.list() });
      }
      if (req.method === 'POST' && p === '/api/alerts/safety/blocklist/sync') {
        const body = JSON.parse(await readBody(req) || '{}');
        const cfg = readAlertConfig(aCtx.db, aCtx.profile.baseCurrency, aCtx.fx.ratesPerUsd);
        const feedUrl = typeof body.feedUrl === 'string' && body.feedUrl.trim() ? body.feedUrl.trim() : cfg.mediashare.safety?.communityFeedUrl;
        const out = await blocklistStore.syncFeed({ feedUrl });
        return sendJson(res, out.ok ? 200 : 400, { ...out, ...blocklistStore.list() });
      }
      if (req.method === 'GET' && p === '/api/alerts/sound') {
        const snd = soundFileFor(pid);
        if (!snd) return sendJson(res, 404, { error: 'no_custom_sound' });
        return serveFileWithRange(req, res, snd.file, MIME[`.${snd.ext}`]);
      }
      if (req.method === 'POST' && p === '/api/alerts/sound') {
        const body = JSON.parse(await readBody(req, 3 * 1024 * 1024 + 4096) || '{}');
        const b64 = typeof body.dataBase64 === 'string' ? body.dataBase64.replace(/^data:[^,]*,/, '') : '';
        const buf = Buffer.from(b64, 'base64');
        if (!buf.length || buf.length > MAX_SOUND_BYTES) return sendJson(res, 400, { error: 'sound_too_large_or_empty' });
        const ext = sniffAudioExt(buf);
        if (!ext) return sendJson(res, 400, { error: 'unsupported_audio_format' });
        const dir = path.join(store.dataDir, 'profiles', pid);
        for (const e of ['mp3', 'wav', 'ogg']) fs.rmSync(path.join(dir, `alert-sound.${e}`), { force: true });
        fs.writeFileSync(path.join(dir, `alert-sound.${ext}`), buf);
        const saved = updateAlertConfig(aCtx.db, { alert: { customSoundExt: ext } }, aCtx.profile.baseCurrency, aCtx.fx.ratesPerUsd);
        broadcastEvent('alerts-config', saved, { profileId: pid });
        return sendJson(res, 200, { ok: true, ext, bytes: buf.length, ...saved });
      }
      if (req.method === 'DELETE' && p === '/api/alerts/sound') {
        const dir = path.join(store.dataDir, 'profiles', pid);
        for (const e of ['mp3', 'wav', 'ogg']) fs.rmSync(path.join(dir, `alert-sound.${e}`), { force: true });
        const saved = updateAlertConfig(aCtx.db, { alert: { customSoundExt: '' } }, aCtx.profile.baseCurrency, aCtx.fx.ratesPerUsd);
        broadcastEvent('alerts-config', saved, { profileId: pid });
        return sendJson(res, 200, { ok: true, ...saved });
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && p.startsWith('/api/media/cache/')) {
        const file = mediaResolver.cachePath(decodeURIComponent(p.slice('/api/media/cache/'.length)));
        if (!file || !fs.existsSync(file)) return sendJson(res, 404, { error: 'not_cached' });
        return serveFileWithRange(req, res, file, MIME[path.extname(file)] || 'application/octet-stream');
      }
      if (req.method === 'GET' && p === '/api/media/ytdlp/status') {
        return sendJson(res, 200, ytdlpManager.getStatus());
      }
      if (req.method === 'POST' && p === '/api/media/ytdlp/install') {
        const st = await ytdlpManager.install();
        alertsQueue.emit(pid);
        return sendJson(res, st.status === 'error' ? 502 : 200, st);
      }
      return sendJson(res, 404, { error: 'not_found' });
    }

    // 14c. Raw Payload Inspector (redacted, newest 50 rows)
    if (req.method === 'GET' && p === '/api/integrations/payload-logs') {
      return sendJson(res, 200, { logs: readPayloadLogs(ctx.db, { provider: url.searchParams.get('provider') || '', limit: url.searchParams.get('limit') || 50 }) });
    }
    if (req.method === 'DELETE' && p === '/api/integrations/payload-logs') {
      return sendJson(res, 200, { ok: true, deleted: clearPayloadLogs(ctx.db) });
    }

    // 15. Finance & Revenue Accounting (Dynamic Base Currency + 5-Format Exports)
    if (req.method === 'GET' && p === '/api/finance/report') {
      return sendJson(
        res,
        200,
        readFinanceReport(
          ctx.db,
          ctx.profile.baseCurrency,
          ctx.fx.ratesPerUsd,
          parseFinanceFilters(url),
          { payoutCurrency: ctx.profile.payoutCurrency || null },
        ),
      );
    }
    if (req.method === 'GET' && p === '/api/finance/export') {
      const filters = parseFinanceFilters(url);
      filters.limit = 10_000;
      const report = readFinanceReport(
        ctx.db,
        ctx.profile.baseCurrency,
        ctx.fx.ratesPerUsd,
        filters,
        { payoutCurrency: ctx.profile.payoutCurrency || null },
      );
      const fmt = String(url.searchParams.get('format') || 'csv').toLowerCase();
      const slug = String(report.scope.label || 'report').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 36) || 'report';
      const stamp = new Date().toISOString().slice(0, 10);

      if (fmt === 'xlsx') {
        const buf = exportFinanceXlsx(report);
        res.writeHead(200, { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': `attachment; filename="stream-finance-${slug}-${stamp}.xlsx"`, 'content-length': buf.length, 'cache-control': 'no-store' });
        return res.end(buf);
      }
      if (fmt === 'json') {
        const out = exportFinanceJson(report);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="stream-finance-${slug}-${stamp}.json"`, 'content-length': Buffer.byteLength(out), 'cache-control': 'no-store' });
        return res.end(out);
      }
      if (fmt === 'md' || fmt === 'markdown') {
        const out = exportFinanceMarkdown(report);
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': `attachment; filename="stream-finance-${slug}-${stamp}.md"`, 'content-length': Buffer.byteLength(out), 'cache-control': 'no-store' });
        return res.end(out);
      }
      if (fmt === 'html' || fmt === 'pdf' || fmt === 'print') {
        const out = exportFinanceHtmlReport(report);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-disposition': `inline; filename="stream-finance-${slug}-${stamp}.html"`, 'content-length': Buffer.byteLength(out), 'cache-control': 'no-store' });
        return res.end(out);
      }
      const out = exportFinanceCsv(report);
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="stream-finance-${slug}-${stamp}.csv"`, 'content-length': Buffer.byteLength(out), 'cache-control': 'no-store' });
      return res.end(out);
    }
    if (req.method === 'GET' && p === '/api/finance/config') {
      return sendJson(res, 200, readFinanceConfig(ctx.db, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd));
    }
    if (req.method === 'PUT' && p === '/api/finance/config') {
      const body = JSON.parse(await readBody(req) || '{}');
      return sendJson(res, 200, updateFinanceConfig(ctx.db, body, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd));
    }
    if (req.method === 'POST' && p === '/api/finance/sessions/reset') {
      const body = JSON.parse(await readBody(req) || '{}');
      const result = startNewFinanceSession(ctx.db, body);
      if (result.alsoResetAdded) broadcastOverlayTotals();
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (req.method === 'PATCH' && p === '/api/finance/sessions') {
      const body = JSON.parse(await readBody(req) || '{}');
      const updated = updateFinanceSessionMeta(ctx.db, body);
      if (!updated) return sendJson(res, 404, { error: 'session_not_found' });
      return sendJson(res, 200, { ok: true, session: updated });
    }
    if (req.method === 'POST' && p === '/api/finance/recalculate') {
      const body = JSON.parse(await readBody(req) || '{}');
      const scope = body.scope === 'all' ? 'all' : 'current';
      return sendJson(res, 200, { ok: true, ...recalculateFinanceSnapshots(ctx.db, ctx.profile.baseCurrency, ctx.fx.ratesPerUsd, { scope }) });
    }

    return sendJson(res, 404, { error: 'not_found' });
  } catch (err) {
    if (err && err.status) return sendJson(res, err.status, { error: 'request_failed', message: err.message });
    log('server_error', { message: String(err && err.message || err) });
    if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
  }
});

// Boot sockets, relay, FX scheduler & the active profile's alert queue
syncSocketsForActiveProfile();
syncTunnelForActiveProfile();
alertsQueue.boot(store.getActiveProfile()?.id);
fxScheduler.start();

function listenWithFallback(candidates) {
  const [port, ...rest] = candidates;
  return new Promise((resolve, reject) => {
    const onErr = (err) => {
      const retryable = err.code === 'EADDRINUSE' || err.code === 'EACCES';
      if (retryable && rest.length > 0 && process.env.STRICT_PORT !== '1') {
        server.off('error', onErr);
        listenWithFallback(rest).then(resolve, reject);
        return;
      }
      reject(err);
    };
    server.once('error', onErr);
    server.listen(port, HOST, () => {
      server.off('error', onErr);
      boundPort = server.address().port;
      resolve(boundPort);
    });
  });
}

const portPlan = REQUESTED_PORT === 0
  ? [0]
  : [...new Set([REQUESTED_PORT, 47120, 47121, 47122, 38120, 0])];
await listenWithFallback(portPlan);
log('listen', { host: HOST, port: boundPort, dataDir: store.dataDir, node: process.version, pid: process.pid });

function shutdown() {
  alertsQueue.shutdownAll();
  stopAllSockets();
  fxScheduler.stop();
  tunnelManager.stop();
  store.closeAll();
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
