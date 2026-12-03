// Pure Dynamic-Currency Donation Goals & Custom Milestones (Donogoals) Engine.
//
// Supports:
//   - Single-Target Goal Bar (e.g. "Billing hari ini: IDR 2.500 / IDR 250.000")
//   - Multi-Target Milestone Ladder (auto-advancing active target OR show-all targets)
//   - Custom Milestone Challenge Board (vertical / compact OBS overlay)
//   - Currency-code vs locale-symbol formatting + optional payout currency equivalents

import crypto from 'node:crypto';
import {
  BASELINE_RATES_PER_USD,
  convertCrossCurrency,
  currencyDecimals,
  roundCurrency,
} from './fx.js';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ALLOWED_BG = new Set(['transparent', 'dark', 'chroma', 'color']);
const ALLOWED_POS = new Set(['bottom-left', 'bottom-right', 'top-left', 'top-right', 'center']);
const ALLOWED_THEME = new Set(['midnight', 'indigo', 'emerald', 'crimson', 'frameless']);

export const GOAL_THEME_PRESETS = {
  midnight:  { cardBg: '#1d1d1f', accentColor: '#2997ff', textColor: '#ffffff', doneColor: '#30d158', pendingColor: '#636366' },
  emerald:   { cardBg: '#0c261b', accentColor: '#30d158', textColor: '#ffffff', doneColor: '#30d158', pendingColor: '#486055' },
  crimson:   { cardBg: '#2b1218', accentColor: '#ff453a', textColor: '#ffffff', doneColor: '#30d158', pendingColor: '#6b454d' },
  indigo:    { cardBg: '#2b2478', accentColor: '#ffd60a', textColor: '#ffffff', doneColor: '#30d158', pendingColor: '#8e8ea0' },
  frameless: { cardBg: '#1d1d1f', accentColor: '#2997ff', textColor: '#ffffff', doneColor: '#30d158', pendingColor: '#6e6e73' },
};

export const DEFAULT_BAR_STYLE = {
  hideProgressBar: false,
  hideAmount: false,
  showPercentage: false,
  showCurrencyCode: true,
  showPayoutEquivalent: false,
  multiDisplayMode: 'active_only', // 'active_only' | 'show_all'
  bgMode: 'transparent',
  bgColor: '#00ff00',
  position: 'bottom-left',
  themePreset: 'midnight',
  cardBg: '#1d1d1f',
  accentColor: '#2997ff',
  textColor: '#ffffff',
  opacity: 92,
  widthPx: 540,
};

export const DEFAULT_BOARD_STYLE = {
  layout: 'vertical', // 'vertical' | 'compact'
  showTitle: true,
  showTotal: true,
  showCompleted: true,
  showProgressBar: true,
  showAmount: true,
  showCurrencyCode: true,
  showPayoutEquivalent: false,
  maxVisible: 5,
  bgMode: 'transparent',
  bgColor: '#00ff00',
  position: 'top-left',
  themePreset: 'midnight',
  cardBg: '#1d1d1f',
  accentColor: '#2997ff',
  textColor: '#ffffff',
  doneColor: '#30d158',
  pendingColor: '#636366',
  opacity: 92,
  widthPx: 340,
};

function niceRoundedTarget(usdTarget, baseCurrency, rates = BASELINE_RATES_PER_USD) {
  const cur = String(baseCurrency || 'USD').trim().toUpperCase();
  if (cur === 'IDR') {
    if (usdTarget <= 10) return 100_000;
    if (usdTarget <= 25) return 250_000;
    if (usdTarget <= 60) return 500_000;
    return 1_000_000;
  }
  if (cur === 'JPY') {
    if (usdTarget <= 10) return 1_500;
    if (usdTarget <= 25) return 5_000;
    if (usdTarget <= 60) return 10_000;
    return 25_000;
  }
  if (cur === 'KRW') {
    if (usdTarget <= 10) return 15_000;
    if (usdTarget <= 25) return 35_000;
    if (usdTarget <= 60) return 75_000;
    return 150_000;
  }
  if (cur === 'USD' || cur === 'EUR' || cur === 'GBP' || cur === 'SGD' || cur === 'AUD' || cur === 'CAD') {
    return usdTarget;
  }
  const raw = convertCrossCurrency(usdTarget, 'USD', cur, rates);
  if (raw <= 0) return usdTarget;
  const mag = 10 ** Math.max(0, Math.floor(Math.log10(raw)) - 1);
  return Math.max(1, Math.round(raw / mag) * mag);
}

export function buildStarterMilestones(baseCurrency = 'USD', rates = BASELINE_RATES_PER_USD) {
  return [
    { id: 'ms-1', amount: niceRoundedTarget(10, baseCurrency, rates), label: 'Milestone #1' },
    { id: 'ms-2', amount: niceRoundedTarget(25, baseCurrency, rates), label: 'Milestone #2' },
    { id: 'ms-3', amount: niceRoundedTarget(60, baseCurrency, rates), label: 'Milestone #3' },
  ];
}

export function buildDefaultGoal(baseCurrency = 'USD', rates = BASELINE_RATES_PER_USD) {
  const cur = String(baseCurrency || 'USD').trim().toUpperCase();
  return {
    goalId: 'goal-default',
    title: 'Donation Goal',
    mode: 'single',
    collectedAmount: 0,
    targetAmount: niceRoundedTarget(25, cur, rates),
    autoTrack: true,
    sinceMs: 0,
    milestones: buildStarterMilestones(cur, rates),
    barStyle: { ...DEFAULT_BAR_STYLE },
    boardStyle: { ...DEFAULT_BOARD_STYLE },
    sortOrder: 0,
  };
}

function clampInt(v, min, max, fb) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fb;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function sanitizeHex(v, fb) {
  return typeof v === 'string' && HEX_COLOR_RE.test(v.trim()) ? v.trim() : fb;
}

export function sanitizeBarStyle(raw, base = DEFAULT_BAR_STYLE) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const b = base && typeof base === 'object' ? { ...DEFAULT_BAR_STYLE, ...base } : DEFAULT_BAR_STYLE;
  const themePreset = ALLOWED_THEME.has(s.themePreset) ? s.themePreset : b.themePreset;
  return {
    hideProgressBar: typeof s.hideProgressBar === 'boolean' ? s.hideProgressBar : b.hideProgressBar,
    hideAmount: typeof s.hideAmount === 'boolean' ? s.hideAmount : b.hideAmount,
    showPercentage: typeof s.showPercentage === 'boolean' ? s.showPercentage : b.showPercentage,
    showCurrencyCode: typeof s.showCurrencyCode === 'boolean' ? s.showCurrencyCode : b.showCurrencyCode,
    showPayoutEquivalent: typeof s.showPayoutEquivalent === 'boolean' ? s.showPayoutEquivalent : b.showPayoutEquivalent,
    multiDisplayMode: s.multiDisplayMode === 'show_all' ? 'show_all' : (s.multiDisplayMode === 'active_only' ? 'active_only' : b.multiDisplayMode),
    bgMode: ALLOWED_BG.has(s.bgMode) ? s.bgMode : b.bgMode,
    bgColor: sanitizeHex(s.bgColor, b.bgColor),
    position: ALLOWED_POS.has(s.position) ? s.position : b.position,
    themePreset,
    cardBg: sanitizeHex(s.cardBg, b.cardBg),
    accentColor: sanitizeHex(s.accentColor, b.accentColor),
    textColor: sanitizeHex(s.textColor, b.textColor),
    opacity: clampInt(s.opacity, 0, 100, b.opacity),
    widthPx: clampInt(s.widthPx, 280, 1000, b.widthPx),
  };
}

export function sanitizeBoardStyle(raw, base = DEFAULT_BOARD_STYLE) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const b = base && typeof base === 'object' ? { ...DEFAULT_BOARD_STYLE, ...base } : DEFAULT_BOARD_STYLE;
  const themePreset = ALLOWED_THEME.has(s.themePreset) ? s.themePreset : b.themePreset;
  return {
    layout: s.layout === 'compact' ? 'compact' : (s.layout === 'vertical' ? 'vertical' : b.layout),
    showTitle: typeof s.showTitle === 'boolean' ? s.showTitle : b.showTitle,
    showTotal: typeof s.showTotal === 'boolean' ? s.showTotal : b.showTotal,
    showCompleted: typeof s.showCompleted === 'boolean' ? s.showCompleted : b.showCompleted,
    showProgressBar: typeof s.showProgressBar === 'boolean' ? s.showProgressBar : b.showProgressBar,
    showAmount: typeof s.showAmount === 'boolean' ? s.showAmount : b.showAmount,
    showCurrencyCode: typeof s.showCurrencyCode === 'boolean' ? s.showCurrencyCode : b.showCurrencyCode,
    showPayoutEquivalent: typeof s.showPayoutEquivalent === 'boolean' ? s.showPayoutEquivalent : b.showPayoutEquivalent,
    maxVisible: clampInt(s.maxVisible, 2, 12, b.maxVisible),
    bgMode: ALLOWED_BG.has(s.bgMode) ? s.bgMode : b.bgMode,
    bgColor: sanitizeHex(s.bgColor, b.bgColor),
    position: ALLOWED_POS.has(s.position) ? s.position : b.position,
    themePreset,
    cardBg: sanitizeHex(s.cardBg, b.cardBg),
    accentColor: sanitizeHex(s.accentColor, b.accentColor),
    textColor: sanitizeHex(s.textColor, b.textColor),
    doneColor: sanitizeHex(s.doneColor, b.doneColor),
    pendingColor: sanitizeHex(s.pendingColor, b.pendingColor),
    opacity: clampInt(s.opacity, 0, 100, b.opacity),
    widthPx: clampInt(s.widthPx, 260, 760, b.widthPx),
  };
}

export function sanitizeMilestones(rawList, baseCurrency = 'USD') {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const amt = roundCurrency(Math.max(0, Number(item.amount) || 0), baseCurrency);
    if (amt <= 0) continue;
    const label = typeof item.label === 'string' && item.label.trim()
      ? item.label.trim().slice(0, 80)
      : `Milestone ${out.length + 1}`;
    let id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 48) : `ms-${crypto.randomBytes(4).toString('hex')}`;
    if (seen.has(id)) id = `ms-${crypto.randomBytes(4).toString('hex')}`;
    seen.add(id);
    out.push({ id, amount: amt, label });
  }
  out.sort((a, b) => a.amount - b.amount || a.label.localeCompare(b.label));
  return out.slice(0, 50);
}

export function formatGoalAmount(amount, currency = 'USD', { showCurrencyCode = true, locale = 'en-US' } = {}) {
  const cur = String(currency || 'USD').trim().toUpperCase();
  const dec = currencyDecimals(cur);
  const val = roundCurrency(Number(amount) || 0, cur);
  if (showCurrencyCode) {
    const numLocale = cur === 'IDR' ? 'id-ID' : locale;
    try {
      const formattedNum = new Intl.NumberFormat(numLocale, {
        minimumFractionDigits: dec,
        maximumFractionDigits: dec,
      }).format(val);
      return `${cur} ${formattedNum}`;
    } catch {
      return `${cur} ${val.toFixed(dec)}`;
    }
  }
  const symLocale = cur === 'IDR' ? 'id-ID' : locale;
  try {
    return new Intl.NumberFormat(symLocale, {
      style: 'currency',
      currency: cur,
      minimumFractionDigits: dec,
      maximumFractionDigits: dec,
    }).format(val).replace(/\u00a0/g, ' ');
  } catch {
    return `${cur} ${val.toFixed(dec)}`;
  }
}

/**
 * Compute live goal progress, active milestone target (for auto-advancing multi-target mode),
 * unlocked counts, and optional payoutCurrency equivalents.
 */
export function computeGoalProgress(goal, baseCurrency = 'USD', { payoutCurrency = null, ratesPerUsd = BASELINE_RATES_PER_USD } = {}) {
  const cur = String(baseCurrency || 'USD').trim().toUpperCase();
  const pCur = (typeof payoutCurrency === 'string' && /^[A-Z]{3}$/.test(payoutCurrency.trim().toUpperCase()) && payoutCurrency.trim().toUpperCase() !== cur)
    ? payoutCurrency.trim().toUpperCase()
    : null;
  const toPayout = (amt) => (pCur ? convertCrossCurrency(amt, cur, pCur, ratesPerUsd) : null);

  const collected = Math.max(0, roundCurrency(goal.collectedAmount, cur));
  const milestonesAsc = sanitizeMilestones(goal.milestones, cur);
  const mode = goal.mode === 'multi' ? 'multi' : 'single';

  const enrichedMilestones = milestonesAsc.map((m, idx) => {
    const reached = collected + 1e-9 >= m.amount;
    const progressPct = m.amount > 0 ? Math.min(100, Number(((collected / m.amount) * 100).toFixed(1))) : 100;
    return {
      ...m,
      index: idx,
      reached,
      progressPct,
      payoutAmount: toPayout(m.amount),
    };
  });

  const unlockedCount = enrichedMilestones.filter((m) => m.reached).length;
  const totalMilestones = enrichedMilestones.length;

  let activeTarget = 0;
  let activeMilestone = null;
  let allReached = false;

  if (mode === 'multi' && totalMilestones > 0) {
    const nextMs = enrichedMilestones.find((m) => !m.reached) || null;
    if (nextMs) {
      activeMilestone = nextMs;
      activeTarget = nextMs.amount;
    } else {
      activeMilestone = enrichedMilestones[totalMilestones - 1];
      activeTarget = activeMilestone.amount;
      allReached = true;
    }
  } else {
    activeTarget = Math.max(0, roundCurrency(goal.targetAmount, cur));
    allReached = activeTarget > 0 && collected + 1e-9 >= activeTarget;
  }

  const pct = activeTarget > 0
    ? Math.min(100, Number(((collected / activeTarget) * 100).toFixed(1)))
    : 0;

  return {
    ...goal,
    baseCurrency: cur,
    payoutCurrency: pCur,
    mode,
    collectedAmount: collected,
    targetAmount: Math.max(0, roundCurrency(goal.targetAmount, cur)),
    milestones: enrichedMilestones,
    progress: {
      collectedAmount: collected,
      activeTarget,
      activeMilestone,
      pct,
      unlockedCount,
      totalMilestones,
      allReached,
      payoutCollected: toPayout(collected),
      payoutActiveTarget: activeTarget > 0 ? toPayout(activeTarget) : null,
    },
  };
}
