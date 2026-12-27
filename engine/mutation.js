// Atomic SQLite WAL Mutation Boundary (BEGIN IMMEDIATE).
//
// Preserves 100% of anti-drift invariants:
//   - Single serialization lock (BEGIN IMMEDIATE)
//   - Durable idempotency receipt checked FIRST (replay 200 / conflict 409)
//   - Timer state, receipt, donation event, and locked finance breakdown
//     snapshot commit in ONE atomic SQLite WAL transaction.

import crypto from 'node:crypto';
import {
  applyCommand, snapshotOf, MAX_SAFE_MS,
  buildDefaultRulesForCurrency, normalizeRulesConfig,
  matchYoutubeLevel, normalizeYoutubeLevelKey, resolveTransactionCredit,
} from './domain.js';
import {
  buildDefaultFinanceConfig, sanitizeFinanceConfig,
  resolveFinanceChannelKey, calculateFinanceBreakdown, buildFinanceReport,
} from './finance.js';
import {
  buildDefaultGoal, buildStarterMilestones, sanitizeBarStyle,
  sanitizeBoardStyle, sanitizeMilestones, computeGoalProgress,
} from './goals.js';
import { roundCurrency } from './fx.js';
import { DEFAULT_OVERLAY_CONFIG, DEFAULT_CLOCK_OVERLAY_CONFIG } from './profiles.js';
import { nowMs } from './clock.js';

function withImmediateTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export function rowToState(row) {
  return {
    state: row.state,
    deadlineMs: row.deadline_ms === null ? null : Number(row.deadline_ms),
    pausedRemainingMs: row.paused_remaining_ms === null ? null : Number(row.paused_remaining_ms),
    revision: Number(row.revision),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export function readState(db) {
  const row = db.prepare('SELECT state, deadline_ms, paused_remaining_ms, revision, updated_at_ms FROM timer_state WHERE id = 1').get();
  if (!row) throw new Error('timer_state is not seeded');
  return rowToState(row);
}

export function readSnapshot(db) {
  return snapshotOf(readState(db), nowMs());
}

export function readDonationRules(db, baseCurrency, ratesPerUsd) {
  const row = db.prepare('SELECT mode, tiers_json, event_rules_json, updated_at_ms FROM timer_rule_config WHERE id = 1').get();
  if (!row) return { ...buildDefaultRulesForCurrency(baseCurrency, ratesPerUsd), updatedAtMs: 0 };
  const norm = normalizeRulesConfig({
    baseCurrency,
    mode: row.mode,
    tiers: JSON.parse(row.tiers_json),
    eventRules: JSON.parse(row.event_rules_json),
  }, baseCurrency, ratesPerUsd);
  return { ...norm, updatedAtMs: Number(row.updated_at_ms) };
}

export function updateDonationRules(db, rawRules, baseCurrency, ratesPerUsd) {
  const norm = normalizeRulesConfig(rawRules, baseCurrency, ratesPerUsd);
  const now = nowMs();
  db.prepare(
    `INSERT INTO timer_rule_config (id, mode, tiers_json, event_rules_json, updated_at_ms)
     VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, tiers_json = excluded.tiers_json,
       event_rules_json = excluded.event_rules_json, updated_at_ms = excluded.updated_at_ms`,
  ).run(norm.mode, JSON.stringify(norm.tiers), JSON.stringify(norm.eventRules), now);
  return { ...norm, updatedAtMs: now };
}

export function readFinanceConfig(db, baseCurrency, ratesPerUsd) {
  const row = db.prepare('SELECT config_json, updated_at_ms FROM finance_config WHERE id = 1').get();
  if (!row) return { ...buildDefaultFinanceConfig(baseCurrency, ratesPerUsd), updatedAtMs: 0 };
  const parsed = JSON.parse(row.config_json);
  return { ...sanitizeFinanceConfig({ ...parsed, baseCurrency }, baseCurrency, ratesPerUsd), updatedAtMs: Number(row.updated_at_ms) };
}

export function updateFinanceConfig(db, rawPatch, baseCurrency, ratesPerUsd) {
  const cur = readFinanceConfig(db, baseCurrency, ratesPerUsd);
  const next = sanitizeFinanceConfig({ ...cur, ...rawPatch, baseCurrency }, baseCurrency, ratesPerUsd);
  const now = nowMs();
  db.prepare(
    `INSERT INTO finance_config (id, config_json, updated_at_ms) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at_ms = excluded.updated_at_ms`,
  ).run(JSON.stringify(next), now);
  return { ...next, updatedAtMs: now };
}

/**
 * Execute ONE authoritative timer mutation (and optional donation + locked finance snapshot).
 */
export function executeCommand(db, command, opId, requestHash, donation = null, baseCurrency = 'USD', ratesPerUsd = null) {
  return withImmediateTx(db, () => {
    const now = nowMs();

    // 1. Check durable idempotency receipt FIRST
    const prev = db.prepare('SELECT request_hash, result_json FROM timer_operation WHERE op_id = ?').get(opId);
    if (prev) {
      if (prev.request_hash === requestHash) {
        return { status: 200, body: JSON.parse(prev.result_json), replay: true, changed: false };
      }
      return {
        status: 409,
        body: { error: 'conflicting_operation', message: 'operation id already used with a different request body' },
        replay: false,
        changed: false,
      };
    }

    const current = readState(db);
    const { state: next, changed } = applyCommand(current, command, now);
    const resultState = changed ? next : current;

    for (const val of [resultState.deadlineMs, resultState.pausedRemainingMs]) {
      if (val !== null && (val < 0 || val > MAX_SAFE_MS)) {
        return {
          status: 422,
          body: { error: 'duration_out_of_range', message: 'resulting duration exceeds supported range' },
          replay: false,
          changed: false,
        };
      }
    }

    const body = snapshotOf(resultState, now);
    db.prepare(
      `INSERT INTO timer_operation (op_id, request_hash, command, applied_at_ms, result_revision, result_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(opId, requestHash, JSON.stringify(command), now, resultState.revision, JSON.stringify(body));

    if (donation) {
      const finCfg = readFinanceConfig(db, baseCurrency, ratesPerUsd);
      const basePayload = donation.payload && typeof donation.payload === 'object' ? donation.payload : {};
      const chanKey = resolveFinanceChannelKey(donation.provider, basePayload.txType);
      const finSnap = calculateFinanceBreakdown(donation.grossAmount, chanKey, finCfg);
      const storedPayload = { ...basePayload, finance: finSnap };
      db.prepare(
        `INSERT OR IGNORE INTO donation_event
         (event_id, provider, gross_amount, currency, credit_ms, applied_at_ms, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(opId, donation.provider, donation.grossAmount, baseCurrency, donation.creditMs, now, JSON.stringify(storedPayload));

      const incAmt = Number(donation.grossAmount) || 0;
      if (incAmt > 0) {
        const trackedGoals = db.prepare('SELECT goal_id, collected_amount FROM stream_goal WHERE auto_track = 1').all();
        const updGoal = db.prepare('UPDATE stream_goal SET collected_amount = ?, updated_at_ms = ? WHERE goal_id = ?');
        for (const g of trackedGoals) {
          const nextAmt = roundCurrency((Number(g.collected_amount) || 0) + incAmt, baseCurrency);
          updGoal.run(nextAmt, now, g.goal_id);
        }
      }
    }

    if (changed) {
      db.prepare(
        `UPDATE timer_state SET state = ?, deadline_ms = ?, paused_remaining_ms = ?, revision = ?, updated_at_ms = ?
         WHERE id = 1`,
      ).run(next.state, next.deadlineMs, next.pausedRemainingMs, next.revision, next.updatedAtMs);
    }

    return { status: 200, body, replay: false, changed };
  });
}

export function readDonationHistory(db, { limit = 100 } = {}) {
  const safeLimit = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
  const meta = db.prepare('SELECT credit_reset_at_ms FROM timer_session_meta WHERE id = 1').get();
  const creditResetAtMs = meta ? Number(meta.credit_reset_at_ms) : 0;

  const statsRow = db.prepare(
    `SELECT COUNT(*) AS total_count,
            COALESCE(SUM(CASE WHEN applied_at_ms > ? THEN credit_ms ELSE 0 END), 0) AS total_credit_ms,
            COALESCE(SUM(gross_amount), 0) AS total_gross
     FROM donation_event
     WHERE deleted_at_ms IS NULL`,
  ).get(creditResetAtMs);

  const rows = db.prepare(
    `SELECT event_id, provider, gross_amount, currency, credit_ms, applied_at_ms, payload_json
     FROM donation_event
     WHERE deleted_at_ms IS NULL
     ORDER BY applied_at_ms DESC, event_id DESC
     LIMIT ?`,
  ).all(safeLimit);

  return {
    stats: {
      totalCount: Number(statsRow?.total_count || 0),
      totalCreditMs: Number(statsRow?.total_credit_ms || 0),
      totalGross: Number(statsRow?.total_gross || 0),
      creditResetAtMs,
    },
    donations: rows.map((row) => {
      const payload = JSON.parse(row.payload_json || '{}');
      return {
        eventId: row.event_id,
        provider: row.provider,
        gifterName: typeof payload.gifterName === 'string' && payload.gifterName.trim() ? payload.gifterName.trim() : 'Anonymous',
        message: typeof payload.message === 'string' ? payload.message : '',
        grossAmount: Number(row.gross_amount) || 0,
        currency: row.currency,
        creditMs: Number(row.credit_ms) || 0,
        appliedAtMs: Number(row.applied_at_ms) || 0,
        units: typeof payload.units === 'number' ? payload.units : null,
        originalAmount: typeof payload.originalAmount === 'number' ? payload.originalAmount : null,
        originalCurrency: typeof payload.originalCurrency === 'string' ? payload.originalCurrency : null,
        tierOrLevel: typeof payload.tierOrLevel === 'string' ? payload.tierOrLevel : null,
        rawLevelName: typeof payload.rawLevelName === 'string' ? payload.rawLevelName : null,
        matchStatus: typeof payload.matchStatus === 'string' ? payload.matchStatus : null,
        fallbackLevelName: typeof payload.fallbackLevelName === 'string' ? payload.fallbackLevelName : null,
      };
    }),
  };
}

export function resetAddedCounter(db) {
  const now = nowMs();
  const maxRow = db.prepare('SELECT COALESCE(MAX(applied_at_ms), 0) AS max_ts FROM donation_event').get();
  const watermark = Math.max(now, Number(maxRow?.max_ts || 0));
  db.prepare(
    `INSERT INTO timer_session_meta (id, credit_reset_at_ms, updated_at_ms) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET credit_reset_at_ms = MAX(credit_reset_at_ms, excluded.credit_reset_at_ms), updated_at_ms = excluded.updated_at_ms`,
  ).run(watermark, now);
  return { creditResetAtMs: watermark, stats: readDonationHistory(db, { limit: 1 }).stats };
}

export function deleteDonations(db, { eventIds, subtractFromTimer = false, opId = null, baseCurrency = 'USD' }) {
  const ids = [...new Set(eventIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))];
  if (ids.length === 0) {
    return { deletedCount: 0, removedCreditMs: 0, subtractedFromTimer: false, changed: false, snapshot: null, stats: readDonationHistory(db, { limit: 1 }).stats };
  }
  return withImmediateTx(db, () => {
    const now = nowMs();
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT event_id, credit_ms, gross_amount, applied_at_ms FROM donation_event WHERE deleted_at_ms IS NULL AND event_id IN (${placeholders})`,
    ).all(...ids);
    if (rows.length === 0) {
      return { deletedCount: 0, removedCreditMs: 0, subtractedFromTimer: false, changed: false, snapshot: null, stats: readDonationHistory(db, { limit: 1 }).stats };
    }
    const foundIds = rows.map((r) => r.event_id);
    const removedCreditMs = rows.reduce((s, r) => s + Math.max(0, Number(r.credit_ms) || 0), 0);
    const fp = foundIds.map(() => '?').join(',');
    db.prepare(`UPDATE donation_event SET deleted_at_ms = ? WHERE event_id IN (${fp})`).run(now, ...foundIds);

    // Undo auto-tracked goal contributions for deleted rows that occurred on/after each goal's since_ms
    const trackedGoals = db.prepare('SELECT goal_id, collected_amount, since_ms FROM stream_goal WHERE auto_track = 1').all();
    const updGoal = db.prepare('UPDATE stream_goal SET collected_amount = ?, updated_at_ms = ? WHERE goal_id = ?');
    for (const g of trackedGoals) {
      const gSince = Number(g.since_ms) || 0;
      let sub = 0;
      for (const r of rows) {
        if ((Number(r.applied_at_ms) || 0) >= gSince) sub += Math.max(0, Number(r.gross_amount) || 0);
      }
      if (sub > 0) {
        const nextAmt = Math.max(0, roundCurrency((Number(g.collected_amount) || 0) - sub, baseCurrency));
        updGoal.run(nextAmt, now, g.goal_id);
      }
    }

    let snapshot = null;
    let changed = false;
    if (subtractFromTimer && removedCreditMs > 0) {
      const current = readState(db);
      const applied = applyCommand(current, { type: 'subtract', amountMs: removedCreditMs }, now);
      changed = applied.changed;
      const resultState = changed ? applied.state : current;
      snapshot = snapshotOf(resultState, now);
      const subOpId = opId || `del-${crypto.randomUUID()}`;
      const hash = crypto.createHash('sha256').update(JSON.stringify({ deleted: foundIds.sort(), removedCreditMs })).digest('hex');
      db.prepare(
        `INSERT OR IGNORE INTO timer_operation (op_id, request_hash, command, applied_at_ms, result_revision, result_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(subOpId, hash, JSON.stringify({ type: 'subtract', amountMs: removedCreditMs }), now, resultState.revision, JSON.stringify(snapshot));
      if (changed) {
        db.prepare('UPDATE timer_state SET state=?, deadline_ms=?, paused_remaining_ms=?, revision=?, updated_at_ms=? WHERE id=1')
          .run(resultState.state, resultState.deadlineMs, resultState.pausedRemainingMs, resultState.revision, resultState.updatedAtMs);
      }
    }
    return {
      deletedCount: foundIds.length,
      removedCreditMs,
      subtractedFromTimer: Boolean(subtractFromTimer && removedCreditMs > 0),
      changed,
      snapshot,
      stats: readDonationHistory(db, { limit: 1 }).stats,
    };
  });
}

// -------------------------------------------------- overlay & integrations --

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ALLOWED_BG = new Set(['dark', 'transparent', 'chroma', 'color']);
const ALLOWED_POS = new Set(['bottom-left', 'bottom-right', 'top-left', 'top-right', 'center']);
const ALLOWED_CLOCK_FORMATS = new Set(['24h', '12h']);
const ALLOWED_DATE_FORMATS = new Set(['short', 'long', 'iso', 'numeric']);
const ALLOWED_CLOCK_FONTS = new Set(['mono', 'sans', 'rounded', 'serif']);

function isValidTimeZone(tz) {
  if (typeof tz !== 'string') return false;
  const s = tz.trim();
  if (!s) return false;
  if (s === 'auto') return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: s });
    return true;
  } catch {
    return false;
  }
}

export function sanitizeClockOverlayConfig(patch = {}, base = DEFAULT_CLOCK_OVERLAY_CONFIG) {
  const b = { ...DEFAULT_CLOCK_OVERLAY_CONFIG, ...(base && typeof base === 'object' ? base : {}) };
  const p = patch && typeof patch === 'object' ? patch : {};
  const bool = (v, fb) => (typeof v === 'boolean' ? v : fb);
  const hex = (v, fb) => (typeof v === 'string' && HEX_COLOR_RE.test(v.trim()) ? v.trim() : fb);
  const intR = (v, min, max, fb) => {
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fb;
  };
  const tzRaw = typeof p.timezone === 'string' ? p.timezone.trim().slice(0, 64) : '';
  return {
    format: ALLOWED_CLOCK_FORMATS.has(p.format) ? p.format : b.format,
    showSeconds: bool(p.showSeconds, b.showSeconds),
    showDate: bool(p.showDate, b.showDate),
    dateFormat: ALLOWED_DATE_FORMATS.has(p.dateFormat) ? p.dateFormat : b.dateFormat,
    showTimezone: bool(p.showTimezone, b.showTimezone),
    timezone: tzRaw && isValidTimeZone(tzRaw) ? tzRaw : b.timezone,
    label: typeof p.label === 'string' ? p.label.trim().slice(0, 40) : b.label,
    bgMode: ALLOWED_BG.has(p.bgMode) ? p.bgMode : b.bgMode,
    bgColor: hex(p.bgColor, b.bgColor),
    cardBg: hex(p.cardBg, b.cardBg),
    textColor: hex(p.textColor, b.textColor),
    accentColor: hex(p.accentColor, b.accentColor),
    fontFamily: ALLOWED_CLOCK_FONTS.has(p.fontFamily) ? p.fontFamily : b.fontFamily,
    fontSize: intR(p.fontSize, 18, 96, b.fontSize),
    scale: intR(p.scale, 50, 200, b.scale),
    opacity: intR(p.opacity, 0, 100, b.opacity),
    position: ALLOWED_POS.has(p.position) ? p.position : b.position,
    compact: bool(p.compact, b.compact),
    showInTimerHud: bool(p.showInTimerHud, b.showInTimerHud),
  };
}

export function readOverlayConfig(db) {
  const row = db.prepare('SELECT config_json, updated_at_ms FROM timer_overlay_config WHERE id = 1').get();
  if (!row) {
    return {
      ...DEFAULT_OVERLAY_CONFIG,
      clock: { ...DEFAULT_CLOCK_OVERLAY_CONFIG },
      updatedAtMs: 0,
    };
  }
  const parsed = JSON.parse(row.config_json || '{}');
  return {
    ...DEFAULT_OVERLAY_CONFIG,
    ...parsed,
    clock: sanitizeClockOverlayConfig(parsed.clock, DEFAULT_CLOCK_OVERLAY_CONFIG),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export function updateOverlayConfig(db, patch = {}) {
  const base = readOverlayConfig(db);
  const str = (v, max, fb) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : fb);
  const bool = (v, fb) => (typeof v === 'boolean' ? v : fb);
  const hex = (v, fb) => (typeof v === 'string' && HEX_COLOR_RE.test(v.trim()) ? v.trim() : fb);
  const intR = (v, min, max, fb) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fb);

  const next = {
    timerName: str(patch.timerName, 60, base.timerName),
    totalName: str(patch.totalName, 60, base.totalName),
    showTimer: bool(patch.showTimer, base.showTimer),
    showTotal: bool(patch.showTotal, base.showTotal),
    showRush: bool(patch.showRush, base.showRush),
    bgMode: ALLOWED_BG.has(patch.bgMode) ? patch.bgMode : base.bgMode,
    bgColor: hex(patch.bgColor, base.bgColor),
    textColor: hex(patch.textColor, base.textColor),
    accentColor: hex(patch.accentColor, base.accentColor),
    fontFamily: str(patch.fontFamily, 80, base.fontFamily),
    fontSize: intR(patch.fontSize, 16, 96, base.fontSize),
    position: ALLOWED_POS.has(patch.position) ? patch.position : base.position,
    opacity: intR(patch.opacity, 0, 100, base.opacity),
    popup: bool(patch.popup, base.popup),
    rushOn: bool(patch.rushOn, base.rushOn),
    rushLv: intR(patch.rushLv, 1, 10, base.rushLv),
    clock: patch.clock && typeof patch.clock === 'object'
      ? sanitizeClockOverlayConfig(patch.clock, base.clock)
      : sanitizeClockOverlayConfig(base.clock, DEFAULT_CLOCK_OVERLAY_CONFIG),
  };
  const now = nowMs();
  db.prepare(
    `INSERT INTO timer_overlay_config (id, config_json, updated_at_ms) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at_ms = excluded.updated_at_ms`,
  ).run(JSON.stringify(next), now);
  return { ...next, updatedAtMs: now };
}

export function readIntegrationConfig(db, provider) {
  const row = db.prepare('SELECT config_json, updated_at_ms FROM integration_config WHERE provider = ?').get(provider);
  if (!row) return null;
  return { ...JSON.parse(row.config_json), updatedAtMs: Number(row.updated_at_ms) };
}

export function readAllIntegrationConfigs(db) {
  const rows = db.prepare('SELECT provider, config_json, updated_at_ms FROM integration_config').all();
  const out = {};
  for (const r of rows) out[r.provider] = { ...JSON.parse(r.config_json), updatedAtMs: Number(r.updated_at_ms) };
  return out;
}

export function updateIntegrationConfig(db, provider, cfgObj) {
  const now = nowMs();
  db.prepare(
    `INSERT INTO integration_config (provider, config_json, updated_at_ms) VALUES (?, ?, ?)
     ON CONFLICT(provider) DO UPDATE SET config_json = excluded.config_json, updated_at_ms = excluded.updated_at_ms`,
  ).run(provider, JSON.stringify(cfgObj), now);
  return { ...cfgObj, updatedAtMs: now };
}

// -------------------------------------------------- finance sessions & rep --

function mapSess(r) {
  return {
    sessionId: r.session_id,
    seqNum: Number(r.seq_num),
    label: r.label,
    notes: r.notes || '',
    startedAtMs: Number(r.started_at_ms),
    endedAtMs: r.ended_at_ms === null ? null : Number(r.ended_at_ms),
    createdAtMs: Number(r.created_at_ms),
  };
}

export function readFinanceSessions(db) {
  const rows = db.prepare('SELECT * FROM finance_session ORDER BY seq_num ASC').all();
  if (rows.length === 0) {
    return [{ sessionId: 'session-1', seqNum: 1, label: 'Session #1', notes: '', startedAtMs: 0, endedAtMs: null, createdAtMs: 0 }];
  }
  return rows.map(mapSess);
}

export function startNewFinanceSession(db, { closingLabel = '', closingNotes = '', nextLabel = '', nextNotes = '', alsoResetAdded = false } = {}) {
  return withImmediateTx(db, () => {
    const sessions = readFinanceSessions(db);
    const active = sessions.find((s) => s.endedAtMs === null) || sessions[sessions.length - 1];
    const maxSeq = sessions.reduce((m, s) => Math.max(m, s.seqNum), 0);
    const maxEv = db.prepare('SELECT COALESCE(MAX(applied_at_ms), 0) AS max_ts FROM donation_event').get();
    const maxEvTs = Number(maxEv?.max_ts || 0);
    const now = nowMs();
    const boundaryMs = Math.max(now, maxEvTs + 1, (active ? active.startedAtMs : 0) + 1);

    let closedSession = null;
    if (active) {
      const fLabel = typeof closingLabel === 'string' && closingLabel.trim() ? closingLabel.trim().slice(0, 80) : active.label;
      const fNotes = typeof closingNotes === 'string' && closingNotes.trim() ? closingNotes.trim().slice(0, 240) : active.notes;
      db.prepare('UPDATE finance_session SET ended_at_ms = ?, label = ?, notes = ? WHERE session_id = ?')
        .run(boundaryMs, fLabel, fNotes, active.sessionId);
      closedSession = { ...active, endedAtMs: boundaryMs, label: fLabel, notes: fNotes };
    }

    const nextSeq = maxSeq + 1;
    const newId = `session-${nextSeq}`;
    const nLabel = typeof nextLabel === 'string' && nextLabel.trim() ? nextLabel.trim().slice(0, 80) : `Session #${nextSeq}`;
    const nNotes = typeof nextNotes === 'string' ? nextNotes.trim().slice(0, 240) : '';
    db.prepare(
      `INSERT INTO finance_session (session_id, seq_num, label, notes, started_at_ms, ended_at_ms, created_at_ms)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`,
    ).run(newId, nextSeq, nLabel, nNotes, boundaryMs, now);

    if (alsoResetAdded === true) {
      const wm = Math.max(now, maxEvTs);
      db.prepare(
        `INSERT INTO timer_session_meta (id, credit_reset_at_ms, updated_at_ms) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET credit_reset_at_ms = MAX(credit_reset_at_ms, excluded.credit_reset_at_ms), updated_at_ms = excluded.updated_at_ms`,
      ).run(wm, now);
    }

    return {
      closedSession,
      activeSession: { sessionId: newId, seqNum: nextSeq, label: nLabel, notes: nNotes, startedAtMs: boundaryMs, endedAtMs: null, createdAtMs: now },
      boundaryMs,
      alsoResetAdded: alsoResetAdded === true,
    };
  });
}

export function updateFinanceSessionMeta(db, { sessionId, label, notes }) {
  const cur = db.prepare('SELECT * FROM finance_session WHERE session_id = ?').get(sessionId);
  if (!cur) return null;
  const nLabel = typeof label === 'string' && label.trim() ? label.trim().slice(0, 80) : cur.label;
  const nNotes = typeof notes === 'string' ? notes.trim().slice(0, 240) : (cur.notes || '');
  db.prepare('UPDATE finance_session SET label = ?, notes = ? WHERE session_id = ?').run(nLabel, nNotes, sessionId);
  return mapSess({ ...cur, label: nLabel, notes: nNotes });
}

export function recalculateFinanceSnapshots(db, baseCurrency, ratesPerUsd, { scope = 'current' } = {}) {
  return withImmediateTx(db, () => {
    const cfg = readFinanceConfig(db, baseCurrency, ratesPerUsd);
    let rows;
    if (scope === 'current') {
      const active = db.prepare('SELECT started_at_ms FROM finance_session WHERE ended_at_ms IS NULL ORDER BY seq_num DESC LIMIT 1').get();
      const startMs = active ? Number(active.started_at_ms) : 0;
      rows = db.prepare('SELECT event_id, provider, gross_amount, payload_json FROM donation_event WHERE deleted_at_ms IS NULL AND applied_at_ms >= ?').all(startMs);
    } else {
      rows = db.prepare('SELECT event_id, provider, gross_amount, payload_json FROM donation_event WHERE deleted_at_ms IS NULL').all();
    }
    const upd = db.prepare('UPDATE donation_event SET payload_json = ? WHERE event_id = ?');
    let count = 0;
    for (const r of rows) {
      const payload = JSON.parse(r.payload_json || '{}');
      const chanKey = resolveFinanceChannelKey(r.provider, payload.txType);
      payload.finance = calculateFinanceBreakdown(Number(r.gross_amount) || 0, chanKey, cfg);
      upd.run(JSON.stringify(payload), r.event_id);
      count += 1;
    }
    return { updatedCount: count, scope };
  });
}

export function readFinanceReport(db, baseCurrency, ratesPerUsd, filters = {}, options = {}) {
  const sessions = readFinanceSessions(db);
  const config = readFinanceConfig(db, baseCurrency, ratesPerUsd);
  const rows = db.prepare(
    `SELECT event_id, provider, gross_amount, currency, credit_ms, applied_at_ms, payload_json, deleted_at_ms
     FROM donation_event
     ORDER BY applied_at_ms DESC, event_id DESC`,
  ).all().map((r) => ({
    eventId: r.event_id,
    provider: r.provider,
    grossAmount: Number(r.gross_amount) || 0,
    currency: r.currency,
    creditMs: Number(r.credit_ms) || 0,
    appliedAtMs: Number(r.applied_at_ms) || 0,
    payload: JSON.parse(r.payload_json || '{}'),
    deletedAtMs: r.deleted_at_ms === null ? null : Number(r.deleted_at_ms),
  }));
  return buildFinanceReport(rows, sessions, config, filters, {
    payoutCurrency: options?.payoutCurrency || null,
    ratesPerUsd,
  });
}

/**
 * Scan non-deleted YouTube membership events that fell back to Default because their
 * payload level name wasn't in the catalog yet, grouped by normalized level key.
 */
export function readUnmatchedYoutubeLevels(db, rulesConfig) {
  const rows = db.prepare(
    `SELECT event_id, provider, gross_amount, credit_ms, applied_at_ms, payload_json
     FROM donation_event
     WHERE deleted_at_ms IS NULL AND provider IN ('yt-membership', 'yt-gift-member')
     ORDER BY applied_at_ms DESC`,
  ).all();

  const groups = new Map();
  const ytLevels = rulesConfig?.eventRules?.ytLevels || [];

  for (const r of rows) {
    const payload = JSON.parse(r.payload_json || '{}');
    if (payload.matchStatus !== 'unmatched_fallback') continue;
    const rawLevelName = typeof payload.rawLevelName === 'string' ? payload.rawLevelName.trim() : '';
    if (!rawLevelName) continue;
    const key = normalizeYoutubeLevelKey(rawLevelName) || rawLevelName.toLowerCase();
    const units = Math.max(1, Math.trunc(Number(payload.units || 1)));
    const appliedAtMs = Number(r.applied_at_ms) || 0;

    if (!groups.has(key)) {
      const currentMatch = matchYoutubeLevel(rawLevelName, ytLevels);
      groups.set(key, {
        key,
        rawLevelName,
        eventCount: 0,
        totalUnits: 0,
        totalAppliedGross: 0,
        totalAppliedCreditMs: 0,
        fallbackLevelName: payload.fallbackLevelName || 'Default',
        lastSeenAtMs: appliedAtMs,
        alreadyMatchedLevel: currentMatch.matchStatus !== 'unmatched_fallback' && currentMatch.level
          ? { id: currentMatch.level.id, name: currentMatch.level.name }
          : null,
      });
    }
    const g = groups.get(key);
    g.eventCount += 1;
    g.totalUnits += units;
    g.totalAppliedGross += Number(r.gross_amount) || 0;
    g.totalAppliedCreditMs += Number(r.credit_ms) || 0;
    if (appliedAtMs > g.lastSeenAtMs) {
      g.lastSeenAtMs = appliedAtMs;
      g.rawLevelName = rawLevelName;
    }
  }

  return [...groups.values()].sort((a, b) => b.lastSeenAtMs - a.lastSeenAtMs);
}

/**
 * 1-click atomic resolution for an auto-detected YouTube Membership level:
 *   - 'link_alias'       : attaches rawLevelName as a permanent alias to targetLevelId
 *   - 'create_level'     : creates a new YouTube tier with the verbatim rawLevelName
 *   - 'retroactive_only' : keeps existing catalog (when already matched manually) and fixes past events
 *   - 'dismiss'          : acknowledges Default fallback for past events without changing catalog
 * Optionally recalculates past events' Finance snapshots and applies missing positive timer credit.
 */
export function resolveUnmatchedYoutubeLevel(
  db,
  { rawLevelName, action, targetLevelId = '', newLevel = null, retroactive = true, applyTimerDelta = true },
  baseCurrency,
  fxState,
) {
  const rawTrimmed = typeof rawLevelName === 'string' ? rawLevelName.trim().slice(0, 60) : '';
  if (!rawTrimmed) return { ok: false, error: 'missing_level_name' };
  const targetKey = normalizeYoutubeLevelKey(rawTrimmed) || rawTrimmed.toLowerCase();
  const rates = fxState?.ratesPerUsd || null;

  return withImmediateTx(db, () => {
    const now = nowMs();
    let rules = readDonationRules(db, baseCurrency, rates);
    let nextRules = rules;

    if (action === 'dismiss') {
      const rows = db.prepare(
        `SELECT event_id, payload_json FROM donation_event
         WHERE deleted_at_ms IS NULL AND provider IN ('yt-membership', 'yt-gift-member')`,
      ).all();
      const upd = db.prepare('UPDATE donation_event SET payload_json = ? WHERE event_id = ?');
      let dismissed = 0;
      for (const r of rows) {
        const p = JSON.parse(r.payload_json || '{}');
        if (p.matchStatus !== 'unmatched_fallback') continue;
        const rk = normalizeYoutubeLevelKey(p.rawLevelName) || String(p.rawLevelName || '').trim().toLowerCase();
        if (rk !== targetKey) continue;
        p.matchStatus = 'acknowledged_default';
        upd.run(JSON.stringify(p), r.event_id);
        dismissed += 1;
      }
      return {
        ok: true,
        action,
        rules,
        updatedEvents: dismissed,
        grossDelta: 0,
        timerDeltaMs: 0,
        timerAppliedMs: 0,
        changed: false,
        snapshot: null,
        unmatched: readUnmatchedYoutubeLevels(db, rules),
      };
    }

    if (action === 'link_alias') {
      const levels = rules.eventRules.ytLevels.map((l) => ({
        ...l,
        aliases: [...(l.aliases || [])].filter((a) => (normalizeYoutubeLevelKey(a) || a.toLowerCase()) !== targetKey),
      }));
      const target = levels.find((l) => l.id === targetLevelId || l.name.toLowerCase() === String(targetLevelId || '').trim().toLowerCase());
      if (!target) return { ok: false, error: 'target_level_not_found' };
      if ((normalizeYoutubeLevelKey(target.name) || target.name.toLowerCase()) !== targetKey) {
        target.aliases.push(rawTrimmed);
      }
      nextRules = updateDonationRules(db, { ...rules, eventRules: { ...rules.eventRules, ytLevels: levels } }, baseCurrency, rates);
    } else if (action === 'create_level') {
      const levels = rules.eventRules.ytLevels.map((l) => ({
        ...l,
        aliases: [...(l.aliases || [])].filter((a) => (normalizeYoutubeLevelKey(a) || a.toLowerCase()) !== targetKey),
      }));
      const nl = newLevel && typeof newLevel === 'object' ? newLevel : {};
      const exists = levels.find((l) => l.name.toLowerCase() === rawTrimmed.toLowerCase());
      if (exists) {
        exists.price = Math.max(0, Number(nl.price ?? exists.price) || 0);
        exists.creditMode = nl.creditMode === 'follow_tiers' ? 'follow_tiers' : 'fixed_time';
        exists.fixedMs = Math.max(0, Math.round(Number(nl.fixedMs ?? exists.fixedMs) || 0));
      } else {
        const slug = rawTrimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'custom';
        levels.push({
          id: `yt-${slug}-${crypto.randomBytes(2).toString('hex')}`,
          name: rawTrimmed,
          price: Math.max(0, Number(nl.price ?? 0) || 0),
          creditMode: nl.creditMode === 'follow_tiers' ? 'follow_tiers' : 'fixed_time',
          fixedMs: Math.max(0, Math.round(Number(nl.fixedMs ?? 600_000) || 0)),
          isDefault: false,
          aliases: [],
        });
      }
      nextRules = updateDonationRules(db, { ...rules, eventRules: { ...rules.eventRules, ytLevels: levels } }, baseCurrency, rates);
    } else if (action !== 'retroactive_only') {
      return { ok: false, error: 'unknown_action' };
    }

    let updatedEvents = 0;
    let grossDelta = 0;
    let timerDeltaMs = 0;
    let timerAppliedMs = 0;
    let changed = false;
    let snapshot = null;

    if (retroactive) {
      const finCfg = readFinanceConfig(db, baseCurrency, rates);
      const rows = db.prepare(
        `SELECT event_id, provider, gross_amount, credit_ms, payload_json
         FROM donation_event
         WHERE deleted_at_ms IS NULL AND provider IN ('yt-membership', 'yt-gift-member')`,
      ).all();
      const upd = db.prepare('UPDATE donation_event SET gross_amount = ?, credit_ms = ?, payload_json = ? WHERE event_id = ?');

      for (const r of rows) {
        const p = JSON.parse(r.payload_json || '{}');
        if (p.matchStatus !== 'unmatched_fallback') continue;
        const rk = normalizeYoutubeLevelKey(p.rawLevelName) || String(p.rawLevelName || '').trim().toLowerCase();
        if (rk !== targetKey) continue;

        const isGift = r.provider === 'yt-gift-member' || p.txType === 'yt_gift_member';
        const kind = isGift ? 'yt_gift_member' : 'yt_member';
        const units = Math.max(1, Math.trunc(Number(p.units || 1)));
        const resolved = resolveTransactionCredit({ kind, levelName: p.rawLevelName || rawTrimmed, quantity: units }, nextRules, fxState);
        const chanKey = resolveFinanceChannelKey(r.provider, kind);
        const finSnap = calculateFinanceBreakdown(resolved.grossAmount, chanKey, finCfg);

        const oldGross = Number(r.gross_amount) || 0;
        const oldCredit = Number(r.credit_ms) || 0;
        grossDelta += (resolved.grossAmount - oldGross);
        if (resolved.creditMs > oldCredit) {
          timerDeltaMs += (resolved.creditMs - oldCredit);
        }

        const nextPayload = {
          ...p,
          tierOrLevel: resolved.resolvedLabel,
          matchedLevelId: resolved.matchedLevelId,
          matchStatus: 'resolved_retroactive',
          resolvedFromFallback: true,
          message: isGift ? `Gifted ${units}× ${resolved.resolvedLabel}` : `YouTube Member (${resolved.resolvedLabel})`,
          finance: finSnap,
        };
        upd.run(resolved.grossAmount, resolved.creditMs, JSON.stringify(nextPayload), r.event_id);
        updatedEvents += 1;
      }

      if (grossDelta !== 0) {
        const trackedGoals = db.prepare('SELECT goal_id, collected_amount FROM stream_goal WHERE auto_track = 1').all();
        const updGoal = db.prepare('UPDATE stream_goal SET collected_amount = ?, updated_at_ms = ? WHERE goal_id = ?');
        for (const g of trackedGoals) {
          const nextAmt = Math.max(0, roundCurrency((Number(g.collected_amount) || 0) + grossDelta, baseCurrency));
          updGoal.run(nextAmt, now, g.goal_id);
        }
      }

      if (applyTimerDelta && timerDeltaMs > 0) {
        const curState = readState(db);
        const applied = applyCommand(curState, { type: 'add', amountMs: timerDeltaMs }, now);
        changed = applied.changed;
        const resultState = changed ? applied.state : curState;
        snapshot = snapshotOf(resultState, now);
        const opId = `yt-resolve-${crypto.randomUUID()}`;
        const hash = crypto.createHash('sha256').update(JSON.stringify({ targetKey, timerDeltaMs, updatedEvents })).digest('hex');
        db.prepare(
          `INSERT OR IGNORE INTO timer_operation (op_id, request_hash, command, applied_at_ms, result_revision, result_json)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(opId, hash, JSON.stringify({ type: 'add', amountMs: timerDeltaMs }), now, resultState.revision, JSON.stringify(snapshot));
        if (changed) {
          db.prepare('UPDATE timer_state SET state=?, deadline_ms=?, paused_remaining_ms=?, revision=?, updated_at_ms=? WHERE id=1')
            .run(resultState.state, resultState.deadlineMs, resultState.pausedRemainingMs, resultState.revision, resultState.updatedAtMs);
        }
        timerAppliedMs = timerDeltaMs;
      }
    }

    return {
      ok: true,
      action,
      rules: nextRules,
      updatedEvents,
      grossDelta,
      timerDeltaMs,
      timerAppliedMs,
      changed,
      snapshot,
      unmatched: readUnmatchedYoutubeLevels(db, nextRules),
    };
  });
}

// -------------------------------------------- Donation Goals & Milestones ---

function mapGoalRow(row, baseCurrency, ratesPerUsd, opts = {}) {
  let milestones = [];
  let barStyle = {};
  let boardStyle = {};
  try { milestones = JSON.parse(row.milestones_json || '[]'); } catch { milestones = []; }
  try { barStyle = JSON.parse(row.bar_style_json || '{}'); } catch { barStyle = {}; }
  try { boardStyle = JSON.parse(row.board_style_json || '{}'); } catch { boardStyle = {}; }

  const raw = {
    goalId: row.goal_id,
    title: row.title || 'Donation Goal',
    mode: row.mode === 'multi' ? 'multi' : 'single',
    collectedAmount: Math.max(0, roundCurrency(Number(row.collected_amount) || 0, baseCurrency)),
    targetAmount: Math.max(0, roundCurrency(Number(row.target_amount) || 0, baseCurrency)),
    autoTrack: Number(row.auto_track) !== 0,
    sinceMs: Number(row.since_ms) || 0,
    milestones: sanitizeMilestones(milestones, baseCurrency),
    barStyle: sanitizeBarStyle(barStyle),
    boardStyle: sanitizeBoardStyle(boardStyle),
    sortOrder: Number(row.sort_order) || 0,
    updatedAtMs: Number(row.updated_at_ms) || 0,
  };
  return computeGoalProgress(raw, baseCurrency, { payoutCurrency: opts.payoutCurrency || null, ratesPerUsd });
}

function ensureDefaultGoalRow(db, baseCurrency, ratesPerUsd) {
  const cnt = db.prepare('SELECT COUNT(*) AS cnt FROM stream_goal').get();
  if (!cnt || Number(cnt.cnt) === 0) {
    const def = buildDefaultGoal(baseCurrency, ratesPerUsd);
    const now = nowMs();
    db.prepare(
      `INSERT OR IGNORE INTO stream_goal (
        goal_id, title, mode, collected_amount, target_amount, auto_track, since_ms,
        milestones_json, bar_style_json, board_style_json, sort_order, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      def.goalId, def.title, def.mode, def.collectedAmount, def.targetAmount,
      def.autoTrack ? 1 : 0, def.sinceMs, JSON.stringify(def.milestones),
      JSON.stringify(def.barStyle), JSON.stringify(def.boardStyle), def.sortOrder, now,
    );
  }
}

export function readGoals(db, baseCurrency, ratesPerUsd, opts = {}) {
  ensureDefaultGoalRow(db, baseCurrency, ratesPerUsd);
  const rows = db.prepare('SELECT * FROM stream_goal ORDER BY sort_order ASC, updated_at_ms ASC').all();
  return rows.map((r) => mapGoalRow(r, baseCurrency, ratesPerUsd, opts));
}

export function readGoalById(db, goalId, baseCurrency, ratesPerUsd, opts = {}) {
  ensureDefaultGoalRow(db, baseCurrency, ratesPerUsd);
  const row = goalId
    ? db.prepare('SELECT * FROM stream_goal WHERE goal_id = ?').get(goalId)
    : null;
  const target = row || db.prepare('SELECT * FROM stream_goal ORDER BY sort_order ASC, updated_at_ms ASC LIMIT 1').get();
  return target ? mapGoalRow(target, baseCurrency, ratesPerUsd, opts) : null;
}

export function createGoal(db, input = {}, baseCurrency = 'USD', ratesPerUsd = null, opts = {}) {
  return withImmediateTx(db, () => {
    ensureDefaultGoalRow(db, baseCurrency, ratesPerUsd);
    const maxRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS mx, COUNT(*) AS cnt FROM stream_goal').get();
    const nextOrder = Number(maxRow?.mx || 0) + 1;
    const def = buildDefaultGoal(baseCurrency, ratesPerUsd);
    const goalId = `goal-${crypto.randomBytes(4).toString('hex')}`;
    const title = typeof input.title === 'string' && input.title.trim()
      ? input.title.trim().slice(0, 80)
      : `Goal #${Number(maxRow?.cnt || 1) + 1}`;
    const mode = input.mode === 'multi' ? 'multi' : 'single';
    const collectedAmount = Number.isFinite(Number(input.collectedAmount))
      ? Math.max(0, roundCurrency(Number(input.collectedAmount), baseCurrency))
      : 0;
    const targetAmount = Number.isFinite(Number(input.targetAmount))
      ? Math.max(0, roundCurrency(Number(input.targetAmount), baseCurrency))
      : def.targetAmount;
    const autoTrack = input.autoTrack !== false;
    const milestones = Array.isArray(input.milestones)
      ? sanitizeMilestones(input.milestones, baseCurrency)
      : buildStarterMilestones(baseCurrency, ratesPerUsd);
    const barStyle = sanitizeBarStyle(input.barStyle, def.barStyle);
    const boardStyle = sanitizeBoardStyle(input.boardStyle, def.boardStyle);
    const now = nowMs();

    db.prepare(
      `INSERT INTO stream_goal (
        goal_id, title, mode, collected_amount, target_amount, auto_track, since_ms,
        milestones_json, bar_style_json, board_style_json, sort_order, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      goalId, title, mode, collectedAmount, targetAmount, autoTrack ? 1 : 0, now,
      JSON.stringify(milestones), JSON.stringify(barStyle), JSON.stringify(boardStyle), nextOrder, now,
    );
    const row = db.prepare('SELECT * FROM stream_goal WHERE goal_id = ?').get(goalId);
    return mapGoalRow(row, baseCurrency, ratesPerUsd, opts);
  });
}

export function updateGoal(db, goalId, patch = {}, baseCurrency = 'USD', ratesPerUsd = null, opts = {}) {
  return withImmediateTx(db, () => {
    ensureDefaultGoalRow(db, baseCurrency, ratesPerUsd);
    const existing = db.prepare('SELECT * FROM stream_goal WHERE goal_id = ?').get(goalId);
    if (!existing) return null;

    const cur = mapGoalRow(existing, baseCurrency, ratesPerUsd, opts);
    const now = nowMs();

    const title = typeof patch.title === 'string' && patch.title.trim()
      ? patch.title.trim().slice(0, 80)
      : cur.title;
    const mode = patch.mode === 'multi' ? 'multi' : (patch.mode === 'single' ? 'single' : cur.mode);

    let collectedAmount = cur.collectedAmount;
    let sinceMs = cur.sinceMs;
    if (patch.collectedAmount !== undefined && Number.isFinite(Number(patch.collectedAmount))) {
      collectedAmount = Math.max(0, roundCurrency(Number(patch.collectedAmount), baseCurrency));
      sinceMs = Number.isFinite(Number(patch.sinceMs)) ? Math.max(0, Math.trunc(Number(patch.sinceMs))) : now;
    } else if (Number.isFinite(Number(patch.addAmount)) && Number(patch.addAmount) !== 0) {
      collectedAmount = Math.max(0, roundCurrency(cur.collectedAmount + Number(patch.addAmount), baseCurrency));
    }

    const targetAmount = (patch.targetAmount !== undefined && Number.isFinite(Number(patch.targetAmount)))
      ? Math.max(0, roundCurrency(Number(patch.targetAmount), baseCurrency))
      : cur.targetAmount;
    const autoTrack = typeof patch.autoTrack === 'boolean' ? patch.autoTrack : cur.autoTrack;

    let milestones = cur.milestones.map(({ id, amount, label }) => ({ id, amount, label }));
    if (Array.isArray(patch.milestones)) {
      milestones = sanitizeMilestones(patch.milestones, baseCurrency);
    } else if (mode === 'multi' && milestones.length === 0) {
      milestones = buildStarterMilestones(baseCurrency, ratesPerUsd);
    }

    const barStyle = patch.barStyle && typeof patch.barStyle === 'object'
      ? sanitizeBarStyle(patch.barStyle, cur.barStyle)
      : cur.barStyle;
    const boardStyle = patch.boardStyle && typeof patch.boardStyle === 'object'
      ? sanitizeBoardStyle(patch.boardStyle, cur.boardStyle)
      : cur.boardStyle;

    db.prepare(
      `UPDATE stream_goal
       SET title = ?, mode = ?, collected_amount = ?, target_amount = ?, auto_track = ?, since_ms = ?,
           milestones_json = ?, bar_style_json = ?, board_style_json = ?, updated_at_ms = ?
       WHERE goal_id = ?`,
    ).run(
      title, mode, collectedAmount, targetAmount, autoTrack ? 1 : 0, sinceMs,
      JSON.stringify(milestones), JSON.stringify(barStyle), JSON.stringify(boardStyle), now, goalId,
    );

    const row = db.prepare('SELECT * FROM stream_goal WHERE goal_id = ?').get(goalId);
    return mapGoalRow(row, baseCurrency, ratesPerUsd, opts);
  });
}

export function deleteGoal(db, goalId) {
  return withImmediateTx(db, () => {
    const cntRow = db.prepare('SELECT COUNT(*) AS cnt FROM stream_goal').get();
    if (!cntRow || Number(cntRow.cnt) <= 1) {
      return { ok: false, error: 'cannot_delete_last_goal' };
    }
    const res = db.prepare('DELETE FROM stream_goal WHERE goal_id = ?').run(goalId);
    if (!res || Number(res.changes) === 0) {
      return { ok: false, error: 'goal_not_found' };
    }
    return { ok: true };
  });
}

export function calculateGoalFromDonations(db, goalId, { sinceMs = 0, preset = null } = {}, baseCurrency = 'USD', ratesPerUsd = null, opts = {}) {
  return withImmediateTx(db, () => {
    ensureDefaultGoalRow(db, baseCurrency, ratesPerUsd);
    const existing = db.prepare('SELECT * FROM stream_goal WHERE goal_id = ?').get(goalId);
    if (!existing) return null;

    let effectiveSince = Number.isFinite(Number(sinceMs)) && Number(sinceMs) > 0
      ? Math.trunc(Number(sinceMs))
      : 0;

    if (preset === 'active_session') {
      const active = db.prepare('SELECT started_at_ms FROM finance_session WHERE ended_at_ms IS NULL ORDER BY seq_num DESC LIMIT 1').get();
      effectiveSince = active ? Number(active.started_at_ms) || 0 : 0;
    } else if (preset === 'today') {
      const d = new Date(nowMs());
      d.setHours(0, 0, 0, 0);
      effectiveSince = d.getTime();
    } else if (preset === 'month') {
      const d = new Date(nowMs());
      d.setDate(1);
      d.setHours(0, 0, 0, 0);
      effectiveSince = d.getTime();
    } else if (preset === 'all') {
      effectiveSince = 0;
    }

    const agg = db.prepare(
      `SELECT COALESCE(SUM(gross_amount), 0) AS total, COUNT(*) AS cnt
       FROM donation_event
       WHERE deleted_at_ms IS NULL AND applied_at_ms >= ?`,
    ).get(effectiveSince);

    const calculatedTotal = Math.max(0, roundCurrency(Number(agg?.total) || 0, baseCurrency));
    const matchedCount = Number(agg?.cnt) || 0;
    const now = nowMs();

    db.prepare('UPDATE stream_goal SET collected_amount = ?, since_ms = ?, updated_at_ms = ? WHERE goal_id = ?')
      .run(calculatedTotal, effectiveSince, now, goalId);

    const row = db.prepare('SELECT * FROM stream_goal WHERE goal_id = ?').get(goalId);
    return {
      ok: true,
      sinceMs: effectiveSince,
      matchedCount,
      calculatedTotal,
      goal: mapGoalRow(row, baseCurrency, ratesPerUsd, opts),
    };
  });
}
