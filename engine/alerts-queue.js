// Unified Alert + Mediashare queue (one sequential player per profile).
//
// Rows live in SQLite `alert_queue` (pending -> prefetching -> playing -> done | skipped | failed).
// The server owns the clock: each item gets startedAtMs / endsAtMs, OBS overlays render it and
// POST /api/alerts/ack when the exit animation ends, and a server watchdog advances the queue at
// endsAtMs + animation + 1.5 s even when no Browser Source is open or a browser crashed.

import crypto from 'node:crypto';
import { nowMs } from './clock.js';
import {
  buildDefaultAlertConfig, buildDefaultMediashareConfig, sanitizeAlertConfig,
  sanitizeMediashareConfig, platformDisplay, formatAlertSupportLine,
} from './alerts-defaults.js';
import { detectMediaFromPayload, cleanMessageUrls, calculateMediaPlayback, isProviderNsfw } from './media-url.js';
import { canonicalMediaFingerprint, shouldHoldMedia } from './media-safety.js';
import { formatGoalAmount } from './goals.js';
import { convertCrossCurrency } from './fx.js';

const WATCHDOG_GRACE_MS = 1500;
const KEEP_FINISHED_ROWS = 200;
const STALE_PENDING_MS = 30 * 60 * 1000;

function parseJson(s, fb) {
  try { return s ? JSON.parse(s) : fb; } catch { return fb; }
}

// v1.2.0 rows stored no media candidate; recover the original webhook body so Replay can see native mediashare fields.
const cleanId = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 88) : '');
function findRawPayloadForReplay(db, src) {
  let rows;
  try {
    rows = db.prepare('SELECT payload_json, received_at_ms FROM raw_payload_log WHERE provider = ? AND ok = 1 ORDER BY received_at_ms DESC, rowid DESC LIMIT 50').all(String(src.provider || '').toLowerCase());
  } catch { return null; }
  const logs = rows.map((r) => ({ p: parseJson(r.payload_json, null), at: r.received_at_ms })).filter((r) => r.p && typeof r.p === 'object');
  const prefix = `wh-${String(src.provider || '').toLowerCase()}-`;
  const rawId = String(src.event_id || '').startsWith(prefix) ? String(src.event_id).slice(prefix.length) : '';
  if (rawId) {
    const hit = logs.find(({ p }) => [p.id, p.data?.id, p.event_id, p.message_id, p.transaction_id].some((v) => cleanId(v) === rawId));
    if (hit) return hit.p;
  }
  const near = logs.find(({ p, at }) => Math.abs(at - src.created_at_ms) <= 5000
    && Number(p.amount ?? p.data?.amount) === Number(src.gross_amount)
    && (!src.message || String(p.message ?? p.data?.message ?? '') === src.message));
  return near ? near.p : null;
}

export function readAlertConfig(db, baseCurrency = 'USD', ratesPerUsd = null) {
  const row = db.prepare('SELECT alert_json, mediashare_json FROM alert_config WHERE id = 1').get();
  const rates = ratesPerUsd || undefined;
  return {
    alert: sanitizeAlertConfig(parseJson(row?.alert_json, {}), buildDefaultAlertConfig(baseCurrency, rates)),
    mediashare: sanitizeMediashareConfig(parseJson(row?.mediashare_json, {}), buildDefaultMediashareConfig(baseCurrency, rates)),
  };
}

export function updateAlertConfig(db, patch = {}, baseCurrency = 'USD', ratesPerUsd = null) {
  const cur = readAlertConfig(db, baseCurrency, ratesPerUsd);
  const alert = patch.alert && typeof patch.alert === 'object' ? sanitizeAlertConfig(patch.alert, cur.alert) : cur.alert;
  const mediashare = patch.mediashare && typeof patch.mediashare === 'object'
    ? sanitizeMediashareConfig(patch.mediashare, cur.mediashare)
    : cur.mediashare;
  db.prepare(
    `INSERT INTO alert_config (id, alert_json, mediashare_json, updated_at_ms) VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET alert_json = excluded.alert_json, mediashare_json = excluded.mediashare_json, updated_at_ms = excluded.updated_at_ms`,
  ).run(JSON.stringify(alert), JSON.stringify(mediashare), nowMs());
  return { alert, mediashare };
}

function rowToItem(r) {
  return {
    itemId: r.item_id,
    eventId: r.event_id,
    provider: r.provider,
    gifterName: r.gifter_name,
    grossAmount: r.gross_amount,
    currency: r.currency,
    originalAmount: r.original_amount,
    originalCurrency: r.original_cur,
    message: r.message,
    cleanedMessage: r.cleaned_message,
    meta: parseJson(r.media_json, {}) || {},
    durationMs: r.duration_ms,
    status: r.status,
    errorReason: r.error_reason,
    createdAtMs: r.created_at_ms,
    startedAtMs: r.started_at_ms,
    finishedAtMs: r.finished_at_ms,
  };
}

export function createAlertsQueue({ store, broadcastEvent, resolver, ytdlp, blocklist = null, aiAuditor = null, logger = () => {} }) {
  const ctrls = new Map();

  function ctxFor(profileId) {
    const profile = store.getProfileById(profileId);
    if (!profile) return null;
    const fx = store.getFxState();
    const db = store.openProfileDb(profileId);
    const base = profile.baseCurrency || 'USD';
    const payout = typeof profile.payoutCurrency === 'string' && /^[A-Z]{3}$/.test(profile.payoutCurrency) && profile.payoutCurrency !== base
      ? profile.payoutCurrency : null;
    return { profile, db, fx, base, payout, cfg: readAlertConfig(db, base, fx.ratesPerUsd) };
  }

  function ctrl(profileId) {
    let c = ctrls.get(profileId);
    if (c) return c;
    c = { profileId, paused: false, muted: false, volume: null, current: null, starting: false, watchdog: null, prefetch: new Map() };
    ctrls.set(profileId, c);
    const ctx = ctxFor(profileId);
    if (ctx) {
      // Crash / restart recovery: interrupted playing items stay skipped (no zombie replay), only prefetching returns to pending.
      const now = nowMs();
      ctx.db.prepare(`UPDATE alert_queue SET status = 'skipped', error_reason = 'interrupted', finished_at_ms = ? WHERE status = 'playing'`).run(now);
      ctx.db.prepare(`UPDATE alert_queue SET status = 'pending' WHERE status = 'prefetching'`).run();
      ctx.db.prepare(`UPDATE alert_queue SET status = 'skipped', error_reason = 'stale', finished_at_ms = ? WHERE status = 'pending' AND created_at_ms < ? AND (media_json IS NULL OR media_json NOT LIKE '%"state":"held"%')`)
        .run(now, now - STALE_PENDING_MS);
    }
    return c;
  }

  function orderSql(cfg) {
    return cfg.mediashare.playHighestFirst ? 'gross_amount DESC, created_at_ms ASC, rowid ASC' : 'created_at_ms ASC, rowid ASC';
  }

  // ------------------------------------------------------------ Snapshot ---

  function decorate(item, ctx) {
    const { alert } = ctx.cfg;
    const pd = platformDisplay(item.provider);
    const fmt = { showCurrencyCode: alert.showCurrencyCode };
    const amountText = formatGoalAmount(item.grossAmount, item.currency, fmt);
    const chips = [];
    if (item.originalCurrency && item.originalCurrency !== item.currency && Number(item.originalAmount) > 0) {
      chips.push(formatGoalAmount(item.originalAmount, item.originalCurrency, fmt));
    }
    if (alert.showPayoutEquivalent && ctx.payout) {
      chips.push(`~ ${formatGoalAmount(convertCrossCurrency(item.grossAmount, item.currency, ctx.payout, ctx.fx.ratesPerUsd), ctx.payout, fmt)}`);
    }
    const hasMedia = Boolean(
      item.media
      || ((item.status === 'pending' || item.status === 'prefetching') && item.meta.detected)
      || (item.status === 'done' && item.meta.resolved && !item.meta.note && !item.errorReason),
    );
    const rawNote = item.meta.note || item.errorReason || null;
    const note = rawNote === 'watchdog' ? null : rawNote;
    const hideRawUrlOnReject = note === 'rejected_by_moderator' || note === 'blocklist_blocked' || note === 'ai_blocked' || note === 'blocked_media';
    const displayMessage = hideRawUrlOnReject
      ? (item.cleanedMessage || '')
      : (item.cleanedMessage || (!hasMedia ? item.message : ''));
    const resObj = item.media || item.meta.resolved || null;
    const detObj = item.meta.detected || item.meta.candidate || null;
    const previewThumb = resObj?.photoKeys?.[0]
      ? `/api/media/cache/${resObj.photoKeys[0]}`
      : (resObj?.posterUrl || (detObj?.sourceType === 'youtube' && detObj?.canonicalId ? `https://i.ytimg.com/vi/${detObj.canonicalId}/hqdefault.jpg` : ''));
    return {
      itemId: item.itemId,
      eventId: item.eventId,
      provider: item.provider,
      platformLabel: pd.label,
      platformDot: pd.dotColor,
      gifterName: item.gifterName,
      grossAmount: item.grossAmount,
      currency: item.currency,
      amountText,
      chips,
      message: displayMessage,
      supportLine: formatAlertSupportLine(alert.supportTemplate, { sender: item.gifterName, amount: amountText, platform: pd.label }),
      mediaType: item.meta.resolved?.kind || item.meta.detected?.sourceType || null,
      mediaSource: item.meta.detected?.sourceType || null,
      rawUrl: detObj?.rawUrl || '',
      mediaKey: canonicalMediaFingerprint(detObj || resObj).key || '',
      canBlock: Boolean(resObj || detObj),
      previewThumb,
      review: item.meta.review || null,
      note,
      status: item.status,
      createdAtMs: item.createdAtMs,
      finishedAtMs: item.finishedAtMs,
    };
  }

  function snapshot(profileId) {
    const ctx = ctxFor(profileId);
    if (!ctx) return null;
    const c = ctrl(profileId);
    const { alert } = ctx.cfg;
    const allPending = ctx.db.prepare(`SELECT * FROM alert_queue WHERE status IN ('pending', 'prefetching') ORDER BY ${orderSql(ctx.cfg)} LIMIT 50`).all().map(rowToItem);
    const held = allPending.filter((it) => it.meta.review?.state === 'held');
    const pending = allPending.filter((it) => it.meta.review?.state !== 'held').slice(0, 25);
    const pendingCount = pending.length;
    const heldCount = held.length;
    const recent = ctx.db.prepare(`SELECT * FROM alert_queue WHERE status IN ('done', 'skipped', 'failed') ORDER BY finished_at_ms DESC, rowid DESC LIMIT 10`).all().map(rowToItem);
    let current = null;
    const now = nowMs();
    if (c.current) {
      const cur = c.current;
      const rem = c.paused ? Math.max(0, cur.remainingMs ?? cur.durationMs) : Math.max(0, cur.endsAtMs - now);
      const elapsed = Math.max(0, cur.durationMs - rem);
      current = {
        ...decorate(cur, ctx),
        playSeq: cur.playSeq || 0,
        startedAtMs: cur.startedAtMs,
        endsAtMs: cur.endsAtMs,
        durationMs: cur.durationMs,
        remainingMs: rem,
        elapsedMs: elapsed,
        paused: Boolean(c.paused),
        textHidden: Boolean(cur.meta.textHidden),
        media: cur.media,
        animationIn: alert.animationIn,
        animationOut: alert.animationOut,
        animationDurationMs: alert.animationDurationMs,
        showMediaProgressBar: ctx.cfg.mediashare.showMediaProgressBar,
        sound: { enabled: alert.soundEnabled, volume: alert.soundVolume, custom: Boolean(alert.customSoundExt) },
      };
    }
    return {
      profileId,
      serverNowMs: now,
      paused: c.paused,
      muted: c.muted,
      volume: c.current?.media?.volume ?? c.volume ?? 75,
      current,
      held: held.map((it) => decorate(it, ctx)),
      heldCount,
      pending: pending.map((it) => decorate(it, ctx)),
      pendingCount,
      recent: recent.map((it) => decorate(it, ctx)),
      ytdlp: ytdlp ? ytdlp.getStatus() : { status: 'not_installed', ready: false },
    };
  }

  function emit(profileId) {
    const snap = snapshot(profileId);
    if (snap) broadcastEvent('alerts', snap, { profileId });
    return snap;
  }

  // -------------------------------------------------------------- Player ---

  function setRow(db, itemId, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE alert_queue SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE item_id = ?`).run(...keys.map((k) => fields[k]), itemId);
  }

  function resolveCached(c, item) {
    let p = c.prefetch.get(item.itemId);
    if (!p) {
      p = resolver.resolve(item.meta.detected);
      p.catch(() => {}); // observed later by prepare()
      c.prefetch.set(item.itemId, p);
    }
    return p;
  }

  async function prepare(c, item, ctx) {
    const { alert, mediashare } = ctx.cfg;
    const safety = mediashare.safety || {};
    const textMs = alert.textOnlyDurationSec * 1000;
    const fallbackMs = mediashare.fallbackDurationSec * 1000;
    if (!item.meta.detected) return { media: null, durationMs: textMs, note: item.meta.note || null };
    if (safety.blocklistEnabled && blocklist && item.meta.review?.state !== 'approved') {
      const blk = blocklist.check(item.meta.detected);
      if (blk.blocked) return { media: null, durationMs: textMs, note: 'blocklist_blocked', resolved: null };
    }
    if (item.meta.providerNsfw && mediashare.blockNsfw) return { media: null, durationMs: textMs, note: 'nsfw_blocked', resolved: null };
    let resolved;
    try {
      resolved = await resolveCached(c, item);
    } catch (err) {
      return { media: null, durationMs: fallbackMs, note: String(err && err.message || err).slice(0, 80), resolved: null };
    } finally {
      c.prefetch.delete(item.itemId);
    }
    if (resolved.isNsfw && mediashare.blockNsfw) return { media: null, durationMs: textMs, note: 'nsfw_blocked', resolved };
    if (safety.aiEnabled && aiAuditor && item.meta.review?.state !== 'approved' && !item.meta.review?.aiChecked) {
      const audit = await aiAuditor.audit({ resolved, item, safetyCfg: safety });
      if (!audit.ok) {
        if (safety.aiOnError === 'hold') {
          return {
            hold: true,
            review: { state: 'held', reason: 'ai_error', aiVerdict: 'error', aiReason: audit.error, aiChecked: true, heldAtMs: nowMs() },
            resolved,
          };
        }
      } else if (audit.flagged) {
        if (safety.aiOnFlag === 'block') {
          return {
            media: null,
            durationMs: textMs,
            note: 'ai_blocked',
            resolved,
            review: { state: 'rejected', reason: 'ai_blocked', aiVerdict: audit.verdict, aiReason: audit.reason, aiChecked: true },
          };
        }
        return {
          hold: true,
          review: { state: 'held', reason: 'ai_flagged', aiVerdict: audit.verdict, aiReason: audit.reason, aiChecked: true, heldAtMs: nowMs() },
          resolved,
        };
      }
    }
    const calc = calculateMediaPlayback({
      media: { sourceType: resolved.sourceType, photos: resolved.photoKeys },
      mediaKind: resolved.kind === 'images' ? 'images' : 'video',
      actualDurationSec: resolved.actualDurationSec,
      grossAmount: item.grossAmount,
      mediashareConfig: mediashare,
    });
    if (!calc.allowMedia) return { media: null, durationMs: textMs, note: calc.reason, resolved };
    const source = mediashare.sources[resolved.sourceType] || {};
    return {
      media: { ...resolved, durationSec: calc.durationSec, slideIntervalMs: calc.slideIntervalMs, volume: source.volume ?? 75 },
      durationMs: calc.durationSec * 1000,
      note: null,
      resolved,
    };
  }

  async function prefetchHeldItem(profileId, itemId) {
    try {
      const c = ctrl(profileId);
      const ctx = ctxFor(profileId);
      if (!ctx) return;
      const row = ctx.db.prepare('SELECT * FROM alert_queue WHERE item_id = ?').get(itemId);
      if (!row || row.status !== 'pending') return;
      const item = rowToItem(row);
      if (!item.meta.detected || item.meta.review?.state !== 'held') return;
      let resolved = item.meta.resolved || null;
      if (!resolved) {
        try {
          resolved = await resolveCached(c, item);
        } catch {
          resolved = null;
        } finally {
          c.prefetch.delete(itemId);
        }
      }
      let review = { ...(item.meta.review || {}) };
      const safety = ctx.cfg.mediashare.safety || {};
      if (safety.aiEnabled && aiAuditor && !review.aiChecked) {
        const audit = await aiAuditor.audit({ resolved, item, safetyCfg: safety });
        review.aiChecked = true;
        if (audit.ok) {
          review.aiVerdict = audit.verdict;
          review.aiReason = audit.reason;
          if (audit.flagged) review.reason = 'ai_flagged';
        } else {
          review.aiVerdict = 'error';
          review.aiReason = audit.error;
        }
      }
      const fresh = ctx.db.prepare('SELECT * FROM alert_queue WHERE item_id = ?').get(itemId);
      if (!fresh || fresh.status !== 'pending') return;
      const freshMeta = parseJson(fresh.media_json, {}) || {};
      if (freshMeta.review?.state !== 'held') return;
      setRow(ctx.db, itemId, { media_json: JSON.stringify({ ...freshMeta, resolved, review }) });
      emit(profileId);
    } catch { /* non-fatal */ }
  }

  function prefetchNext(c, ctx) {
    if (c.prefetch.size > 0) return;
    const rows = ctx.db.prepare(`SELECT * FROM alert_queue WHERE status = 'pending' ORDER BY ${orderSql(ctx.cfg)} LIMIT 25`).all();
    const next = rows.find((r) => parseJson(r.media_json, {})?.review?.state !== 'held');
    if (!next) return;
    const item = rowToItem(next);
    if (item.meta.detected) resolveCached(c, item);
  }

  async function kick(profileId) {
    const c = ctrl(profileId);
    if (c.paused || c.current || c.starting) return;
    c.starting = true;
    try {
      for (let guard = 0; guard < 50; guard += 1) {
        const ctx = ctxFor(profileId);
        if (!ctx || c.paused) return;
        const rows = ctx.db.prepare(`SELECT * FROM alert_queue WHERE status = 'pending' ORDER BY ${orderSql(ctx.cfg)} LIMIT 50`).all();
        const row = rows.find((r) => parseJson(r.media_json, {})?.review?.state !== 'held');
        if (!row) return;
        const item = rowToItem(row);
        setRow(ctx.db, item.itemId, { status: 'prefetching' });
        const prep = await prepare(c, item, ctx);
        const fresh = ctx.db.prepare('SELECT status, media_json FROM alert_queue WHERE item_id = ?').get(item.itemId);
        if (!fresh || fresh.status !== 'prefetching') continue; // skipped / cleared while resolving
        if (prep.hold) {
          const curMeta = parseJson(fresh.media_json, {}) || item.meta;
          setRow(ctx.db, item.itemId, {
            status: 'pending',
            media_json: JSON.stringify({ ...curMeta, resolved: prep.resolved || curMeta.resolved || null, review: prep.review }),
          });
          continue;
        }
        if (prep.review) {
          item.meta = { ...item.meta, review: prep.review };
        }
        if (!prep.media && item.meta.textHidden) {
          setRow(ctx.db, item.itemId, { status: 'failed', error_reason: prep.note || 'media_unavailable', finished_at_ms: nowMs() });
          continue;
        }
        if (c.paused) { setRow(ctx.db, item.itemId, { status: 'pending' }); return; }
        start(c, item, prep, ctx);
        prefetchNext(c, ctx);
        return;
      }
    } catch (err) {
      logger('alerts_queue_error', { message: String(err && err.message || err).slice(0, 200) });
    } finally {
      c.starting = false;
      emit(profileId);
    }
  }

  function armWatchdog(c, ctx) {
    if (c.watchdog) clearTimeout(c.watchdog);
    const cur = c.current;
    const wait = Math.max(0, cur.endsAtMs - nowMs()) + ctx.cfg.alert.animationDurationMs + WATCHDOG_GRACE_MS;
    c.watchdog = setTimeout(() => { c.watchdog = null; finish(c.profileId, cur.itemId, 'done', 'watchdog'); }, wait);
    if (typeof c.watchdog.unref === 'function') c.watchdog.unref();
  }

  function start(c, item, prep, ctx) {
    const now = nowMs();
    const animMs = ctx.cfg.alert.animationDurationMs;
    const media = prep.media && c.volume !== null ? { ...prep.media, volume: c.volume } : prep.media;
    const meta = { ...item.meta, resolved: prep.resolved || item.meta.resolved || null, note: prep.note };
    setRow(ctx.db, item.itemId, {
      status: 'playing', started_at_ms: now, duration_ms: prep.durationMs, media_json: JSON.stringify(meta), error_reason: prep.note,
    });
    c.current = {
      ...item,
      meta,
      status: 'playing',
      media,
      playSeq: 0,
      durationMs: prep.durationMs,
      remainingMs: prep.durationMs,
      startedAtMs: now,
      endsAtMs: now + animMs + prep.durationMs,
      pausedAtMs: null,
    };
    armWatchdog(c, ctx);
  }

  function finish(profileId, itemId, status = 'done', reason = null) {
    const c = ctrl(profileId);
    if (!c.current || c.current.itemId !== itemId) return false;
    if (c.watchdog) { clearTimeout(c.watchdog); c.watchdog = null; }
    const ctx = ctxFor(profileId);
    c.current = null;
    if (ctx) {
      setRow(ctx.db, itemId, { status, finished_at_ms: nowMs(), ...(reason && status !== 'done' ? { error_reason: reason } : {}) });
      ctx.db.prepare(
        `DELETE FROM alert_queue WHERE status IN ('done','skipped','failed') AND item_id NOT IN (
           SELECT item_id FROM alert_queue WHERE status IN ('done','skipped','failed') ORDER BY finished_at_ms DESC LIMIT ${KEEP_FINISHED_ROWS})`,
      ).run();
    }
    emit(profileId);
    kick(profileId);
    return true;
  }

  // --------------------------------------------------------------- Public ---

  /**
   * Enqueue a credited donation (or test trigger). Never throws into the ingest path.
   * forceMedia: optional detected-media object (Test X Media); otherwise 2-layer detection.
   */
  function enqueue(profileId, { eventId, provider, grossAmount, currency, payload = {}, rawPayload = null, forceMedia = null }) {
    try {
      const ctx = ctxFor(profileId);
      if (!ctx) return { enqueued: false, reason: 'no_profile' };
      const { alert, mediashare } = ctx.cfg;
      const message = typeof payload.message === 'string' ? payload.message : '';
      const det = forceMedia
        ? { detected: forceMedia, cleanedMessage: cleanMessageUrls(message, forceMedia.rawUrl) }
        : detectMediaFromPayload(rawPayload, message);
      const candidate = det.detected;
      const providerNsfw = isProviderNsfw(rawPayload);
      let detected = candidate;
      let note = null;
      let review = null;
      const safety = mediashare.safety || {};
      if (detected) {
        const pre = calculateMediaPlayback({ media: detected, mediaKind: 'video', grossAmount, mediashareConfig: mediashare });
        if (!pre.allowMedia) { note = pre.reason; detected = null; }
      }
      if (detected && safety.blocklistEnabled && blocklist) {
        const blk = blocklist.check(detected);
        if (blk.blocked) {
          note = 'blocklist_blocked';
          detected = null;
        }
      }
      if (detected && shouldHoldMedia(safety, detected)) {
        review = { state: 'held', reason: 'manual_hold', heldAtMs: nowMs(), aiVerdict: null, aiReason: null };
      }
      // Keep original message intact when media will not play for benign reasons, but strip blocked URLs.
      const finalCleaned = (detected || note === 'blocklist_blocked') ? det.cleanedMessage : cleanMessageUrls(message, '');
      const alertOn = alert.enabled && Number(grossAmount) >= alert.minAmount;
      if (!alertOn && !detected) return { enqueued: false, reason: alert.enabled ? 'below_alert_minimum' : 'alerts_disabled', mediaDetected: candidate?.sourceType || null };
      const itemId = `aq-${String(eventId || crypto.randomUUID()).slice(0, 120)}`;
      const ins = ctx.db.prepare(
        `INSERT OR IGNORE INTO alert_queue (
          item_id, event_id, provider, gifter_name, gross_amount, currency, original_amount, original_cur,
          message, cleaned_message, media_json, duration_ms, status, error_reason, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      ).run(
        itemId, eventId || null, String(provider || 'Manual').slice(0, 40),
        String(payload.gifterName || 'Anonymous').slice(0, 120), Number(grossAmount) || 0, currency || ctx.base,
        Number.isFinite(Number(payload.originalAmount)) && payload.originalAmount !== null ? Number(payload.originalAmount) : null,
        typeof payload.originalCurrency === 'string' ? payload.originalCurrency.slice(0, 8) : null,
        message.slice(0, 500), finalCleaned.slice(0, 500),
        JSON.stringify({ detected, candidate, providerNsfw, note, review, textHidden: !alertOn }),
        alert.textOnlyDurationSec * 1000, note, nowMs(),
      );
      if (ins.changes === 0) return { enqueued: false, reason: 'duplicate', itemId };
      if (review?.state === 'held') {
        prefetchHeldItem(profileId, itemId);
      } else {
        kick(profileId);
      }
      emit(profileId);
      return { enqueued: true, itemId, mediaDetected: detected?.sourceType || null, held: review?.state === 'held', note };
    } catch (err) {
      logger('alerts_enqueue_error', { message: String(err && err.message || err).slice(0, 200) });
      return { enqueued: false, reason: 'error' };
    }
  }

  function control(profileId, { action, itemId = null, volume = null } = {}) {
    const c = ctrl(profileId);
    const ctx = ctxFor(profileId);
    if (!ctx) return { ok: false, error: 'no_profile' };
    const now = nowMs();
    switch (action) {
      case 'pause': {
        if (!c.paused) {
          c.paused = true;
          if (c.current) {
            c.current.remainingMs = Math.max(500, c.current.endsAtMs - now);
            c.current.pausedAtMs = now;
          }
          if (c.watchdog) { clearTimeout(c.watchdog); c.watchdog = null; }
        }
        break;
      }
      case 'resume': {
        c.paused = false;
        if (c.current) {
          const rem = Math.max(500, c.current.remainingMs ?? c.current.durationMs);
          c.current.endsAtMs = now + rem;
          c.current.startedAtMs = c.current.endsAtMs - c.current.durationMs;
          c.current.pausedAtMs = null;
          armWatchdog(c, ctx);
        } else {
          kick(profileId);
        }
        break;
      }
      case 'stop': {
        c.paused = true;
        if (c.current) {
          finish(profileId, c.current.itemId, 'skipped', 'stopped');
          return { ok: true, snapshot: snapshot(profileId) };
        }
        break;
      }
      case 'restart': {
        if (!c.current) return { ok: false, error: 'nothing_playing' };
        c.paused = false;
        const animMs = ctx.cfg.alert.animationDurationMs;
        c.current.playSeq = (c.current.playSeq || 0) + 1;
        c.current.startedAtMs = now;
        c.current.remainingMs = c.current.durationMs;
        c.current.endsAtMs = now + animMs + c.current.durationMs;
        c.current.pausedAtMs = null;
        armWatchdog(c, ctx);
        break;
      }
      case 'volume': {
        const num = Number(volume);
        if (!Number.isFinite(num)) return { ok: false, error: 'invalid_volume' };
        const clamped = Math.max(0, Math.min(100, Math.round(num)));
        c.volume = clamped;
        if (clamped > 0 && c.muted) c.muted = false;
        if (c.current && c.current.media) {
          c.current.media = { ...c.current.media, volume: clamped };
        }
        break;
      }
      case 'mute': c.muted = true; break;
      case 'unmute': c.muted = false; break;
      case 'skip': {
        const target = itemId || c.current?.itemId;
        if (!target) return { ok: false, error: 'nothing_playing' };
        if (c.current && c.current.itemId === target) { finish(profileId, target, 'skipped', 'skipped'); return { ok: true, snapshot: snapshot(profileId) }; }
        const r = ctx.db.prepare(`UPDATE alert_queue SET status = 'skipped', error_reason = 'removed', finished_at_ms = ? WHERE item_id = ? AND status IN ('pending', 'prefetching')`).run(now, target);
        if (r.changes === 0) return { ok: false, error: 'item_not_found' };
        c.prefetch.delete(target);
        break;
      }
      case 'clear': {
        ctx.db.prepare(`UPDATE alert_queue SET status = 'skipped', error_reason = 'cleared', finished_at_ms = ? WHERE status IN ('pending', 'prefetching')`).run(now);
        c.prefetch.clear();
        break;
      }
      case 'approve': {
        if (!itemId) return { ok: false, error: 'missing_item_id' };
        const row = ctx.db.prepare('SELECT * FROM alert_queue WHERE item_id = ? AND status = ?').get(itemId, 'pending');
        if (!row) return { ok: false, error: 'item_not_found' };
        const meta = parseJson(row.media_json, {}) || {};
        const nextMeta = {
          ...meta,
          review: { ...(meta.review || {}), state: 'approved', decidedAtMs: now },
        };
        setRow(ctx.db, itemId, { media_json: JSON.stringify(nextMeta) });
        kick(profileId);
        break;
      }
      case 'reject_media': {
        if (!itemId) return { ok: false, error: 'missing_item_id' };
        const row = ctx.db.prepare('SELECT * FROM alert_queue WHERE item_id = ? AND status IN (?, ?)').get(itemId, 'pending', 'prefetching');
        if (!row) return { ok: false, error: 'item_not_found' };
        const meta = parseJson(row.media_json, {}) || {};
        const cand = meta.candidate || meta.detected || null;
        const cleaned = cleanMessageUrls(row.message || '', cand?.rawUrl || '');
        const nextMeta = {
          ...meta,
          detected: null,
          resolved: null,
          note: 'rejected_by_moderator',
          review: { ...(meta.review || {}), state: 'rejected', decidedAtMs: now },
        };
        if (meta.textHidden) {
          setRow(ctx.db, itemId, { status: 'skipped', error_reason: 'rejected_by_moderator', finished_at_ms: now, cleaned_message: cleaned.slice(0, 500), media_json: JSON.stringify(nextMeta) });
        } else {
          setRow(ctx.db, itemId, { status: 'pending', error_reason: 'rejected_by_moderator', cleaned_message: cleaned.slice(0, 500), media_json: JSON.stringify(nextMeta) });
          kick(profileId);
        }
        c.prefetch.delete(itemId);
        break;
      }
      case 'block_media': {
        const targetId = itemId || c.current?.itemId;
        if (!targetId) return { ok: false, error: 'nothing_playing' };
        const row = ctx.db.prepare('SELECT * FROM alert_queue WHERE item_id = ?').get(targetId);
        if (!row) return { ok: false, error: 'item_not_found' };
        const meta = parseJson(row.media_json, {}) || {};
        const targetMedia = meta.candidate || meta.detected || (c.current?.itemId === targetId ? c.current.media : null) || meta.resolved;
        const targetRawUrl = meta.candidate?.rawUrl || meta.detected?.rawUrl || targetMedia?.rawUrl || '';
        if (blocklist && (targetMedia || targetRawUrl)) {
          blocklist.addLocal({ detected: targetMedia, rawUrl: targetRawUrl, label: row.gifter_name, reason: 'Blocked by streamer' });
        }
        if (c.current && c.current.itemId === targetId) {
          finish(profileId, targetId, 'skipped', 'blocked_media');
          return { ok: true, snapshot: snapshot(profileId) };
        }
        if (row.status === 'pending' || row.status === 'prefetching') {
          setRow(ctx.db, targetId, { status: 'skipped', error_reason: 'blocked_media', finished_at_ms: now });
          c.prefetch.delete(targetId);
        }
        break;
      }
      case 'replay': {
        const src = itemId ? ctx.db.prepare('SELECT * FROM alert_queue WHERE item_id = ?').get(itemId) : null;
        if (!src) return { ok: false, error: 'item_not_found' };
        const busy = src.event_id && ctx.db.prepare(`SELECT 1 FROM alert_queue WHERE event_id = ? AND status IN ('pending', 'prefetching', 'playing')`).get(src.event_id);
        if (busy) return { ok: true, duplicate: true, snapshot: snapshot(profileId) };
        const meta = parseJson(src.media_json, {}) || {};
        // Re-evaluate against current mediashare config (supports both saved candidates and older v1.2.0 rows).
        const rawPayload = meta.candidate || meta.detected ? null : findRawPayloadForReplay(ctx.db, src);
        const candidate = meta.candidate || meta.detected || detectMediaFromPayload(rawPayload, src.message || '').detected;
        const providerNsfw = Boolean(meta.providerNsfw) || (rawPayload ? isProviderNsfw(rawPayload) : false);
        let detected = candidate || null;
        let note = null;
        if (detected) {
          const pre = calculateMediaPlayback({ media: detected, mediaKind: 'video', grossAmount: src.gross_amount, mediashareConfig: ctx.cfg.mediashare });
          if (!pre.allowMedia) { note = pre.reason; detected = null; }
        }
        const cleaned = detected && !detected.fromStructured
          ? cleanMessageUrls(src.message || '', detected.rawUrl)
          : cleanMessageUrls(src.message || '', '');
        ctx.db.prepare(
          `INSERT INTO alert_queue (item_id, event_id, provider, gifter_name, gross_amount, currency, original_amount, original_cur,
            message, cleaned_message, media_json, duration_ms, status, error_reason, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        ).run(
          `aq-replay-${crypto.randomUUID()}`, src.event_id, src.provider, src.gifter_name, src.gross_amount, src.currency,
          src.original_amount, src.original_cur, src.message, cleaned.slice(0, 500),
          JSON.stringify({ detected, candidate: candidate || null, providerNsfw, note, textHidden: Boolean(meta.textHidden && detected) }),
          ctx.cfg.alert.textOnlyDurationSec * 1000, note, now,
        );
        kick(profileId);
        break;
      }
      default: return { ok: false, error: 'invalid_action' };
    }
    return { ok: true, snapshot: emit(profileId) };
  }

  /** Overlay acknowledgement: playback + exit animation finished, or the media failed to play. */
  function ack(profileId, { itemId, outcome = 'done' } = {}) {
    const c = ctrl(profileId);
    if (!c.current || c.current.itemId !== itemId) return { ok: true, stale: true };
    if (outcome === 'media_error' && c.current.media) {
      const ctx = ctxFor(profileId);
      if (c.current.meta.textHidden || !ctx) { finish(profileId, itemId, 'failed', 'media_error'); return { ok: true }; }
      const now = nowMs();
      const fallbackMs = ctx.cfg.mediashare.fallbackDurationSec * 1000;
      c.current = { ...c.current, media: null, meta: { ...c.current.meta, note: 'media_error' }, durationMs: fallbackMs, endsAtMs: now + fallbackMs };
      setRow(ctx.db, itemId, { duration_ms: fallbackMs, error_reason: 'media_error' });
      armWatchdog(c, ctx);
      emit(profileId);
      return { ok: true, fallback: true };
    }
    finish(profileId, itemId, 'done');
    return { ok: true };
  }

  function reportDuration(profileId, { itemId, actualDurationSec } = {}) {
    const c = ctrl(profileId);
    if (!c.current || c.current.itemId !== itemId || !c.current.media) return { ok: true, ignored: true };
    const sec = Number(actualDurationSec);
    if (!Number.isFinite(sec) || sec <= 0) return { ok: true, ignored: true };
    const ctx = ctxFor(profileId);
    if (!ctx) return { ok: true, ignored: true };
    const calc = calculateMediaPlayback({
      media: { sourceType: c.current.media.sourceType, photos: c.current.media.photoKeys },
      mediaKind: 'video',
      actualDurationSec: sec,
      grossAmount: c.current.grossAmount,
      mediashareConfig: ctx.cfg.mediashare,
    });
    if (calc.allowMedia) {
      const now = nowMs();
      const newDurMs = calc.durationSec * 1000;
      c.current.media = { ...c.current.media, actualDurationSec: sec, durationSec: calc.durationSec };
      if (newDurMs < c.current.durationMs) {
        const elapsed = c.paused
          ? Math.max(0, c.current.durationMs - (c.current.remainingMs ?? c.current.durationMs))
          : Math.max(0, now - c.current.startedAtMs);
        const newRem = Math.max(500, newDurMs - elapsed);
        c.current.durationMs = newDurMs;
        c.current.remainingMs = newRem;
        if (!c.paused) {
          c.current.endsAtMs = now + newRem;
          armWatchdog(c, ctx);
        }
        setRow(ctx.db, itemId, { duration_ms: newDurMs });
        emit(profileId);
      }
    }
    return { ok: true, durationMs: c.current.durationMs };
  }

  function shutdownAll() {
    const now = nowMs();
    for (const [profileId, c] of ctrls.entries()) {
      if (c.watchdog) { clearTimeout(c.watchdog); c.watchdog = null; }
      if (c.current) {
        const ctx = ctxFor(profileId);
        if (ctx) {
          try { setRow(ctx.db, c.current.itemId, { status: 'skipped', error_reason: 'interrupted', finished_at_ms: now }); } catch { /* closing */ }
        }
        c.current = null;
        emit(profileId);
      }
    }
  }

  function boot(profileId) {
    if (!profileId) return;
    ctrl(profileId);
    kick(profileId);
  }

  return { enqueue, control, ack, reportDuration, shutdownAll, snapshot, emit, boot, kick };
}
