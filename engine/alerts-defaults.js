// alerts-defaults.js - default alert and mediashare configuration
// Pure ES module with no I/O - defaults, sanitizers, and formatting helpers
import { BASELINE_RATES_PER_USD, convertCrossCurrency, roundCurrency } from './fx.js';
import {
  SAFETY_HOLD_MODES,
  AI_SAFETY_MODES,
  AI_SAFETY_SENSITIVITIES,
  AI_SAFETY_FLAG_ACTIONS,
  AI_SAFETY_ERROR_ACTIONS,
  AI_SAFETY_PRESETS,
} from './media-safety.js';

export const ALERT_ANIMATIONS_IN = ['slide-up', 'slide-down', 'slide-left', 'slide-right', 'fade', 'spring-pop', 'zoom-in'];
export const ALERT_ANIMATIONS_OUT = ['fade', 'slide-down', 'slide-up', 'slide-left', 'slide-right', 'zoom-out'];
export const ALERT_POSITIONS = ['top-center', 'bottom-center', 'top-left', 'top-right', 'bottom-left', 'bottom-right', 'center'];
export const ALERT_BG_MODES = ['transparent', 'dark', 'chroma', 'color'];
export const MEDIA_SOURCES = ['x', 'youtube', 'tiktok', 'instagram', 'image'];
export const ALERT_THEME_PRESETS = {
  midnight: { cardBg: '#1d1d1f', accentColor: '#2997ff', textColor: '#ffffff' },
  frameless: { cardBg: '#1d1d1f', accentColor: '#2997ff', textColor: '#ffffff' },
  emerald: { cardBg: '#0c261b', accentColor: '#30d158', textColor: '#ffffff' },
  crimson: { cardBg: '#2b1218', accentColor: '#ff453a', textColor: '#ffffff' },
  indigo: { cardBg: '#2b2478', accentColor: '#ffd60a', textColor: '#ffffff' }
};
export const PLATFORM_META_DISPLAY = {
  tako: { label: 'Tako.id', dotColor: '#ff5e7a' },
  saweria: { label: 'Saweria', dotColor: '#30d158' },
  sociabuzz: { label: 'SociaBuzz', dotColor: '#ff9f0a' },
  trakteer: { label: 'Trakteer', dotColor: '#ff375f' },
  streamlabs: { label: 'Streamlabs', dotColor: '#00c7be' },
  streamelements: { label: 'StreamElements', dotColor: '#0a84ff' },
  kofi: { label: 'Ko-fi', dotColor: '#29abe0' },
  buymeacoffee: { label: 'Buy Me a Coffee', dotColor: '#ffd60a' },
  tiltify: { label: 'Tiltify', dotColor: '#bf5af2' },
  chzzk: { label: 'CHZZK', dotColor: '#00e676' },
  livepix: { label: 'LivePix', dotColor: '#d4a017' },
  ecpay: { label: 'ECPay', dotColor: '#5e5ce6' },
  doneru: { label: 'Doneru', dotColor: '#ff6961' },
  tipeeestream: { label: 'TipeeeStream', dotColor: '#64d2ff' },
  donationalerts: { label: 'DonationAlerts', dotColor: '#e85d04' },
  'yt-superchat': { label: 'YouTube Super Chat', dotColor: '#ff3b30' },
  'yt-supersticker': { label: 'YouTube Super Sticker', dotColor: '#ff3b30' },
  'yt-membership': { label: 'YouTube Membership', dotColor: '#ff3b30' },
  'yt-gift-member': { label: 'YouTube Gifted Membership', dotColor: '#ff3b30' },
  'yt-jewels': { label: 'YouTube Jewels', dotColor: '#ff3b30' },
  'twitch-sub': { label: 'Twitch Sub', dotColor: '#a970ff' },
  'twitch-prime': { label: 'Twitch Prime', dotColor: '#a970ff' },
  'twitch-gift-sub': { label: 'Twitch Gift Sub', dotColor: '#a970ff' },
  'twitch-bits': { label: 'Twitch Bits', dotColor: '#a970ff' },
  manual: { label: 'Manual', dotColor: '#2997ff' },
  test: { label: 'Test Alert', dotColor: '#2997ff' }
};

function isObject(v) {
  return v !== null && typeof v === 'object';
}

function clampInt(v, fallback, min, max) {
  if (typeof v === 'string' && v.trim() !== '') v = Number(v);
  if (!Number.isFinite(v)) return fallback;
  const r = Math.round(v);
  if (r < min) return min;
  if (r > max) return max;
  return r;
}

function sanitizeMinAmountValue(v, fallback) {
  if (typeof v === 'string' && v.trim() !== '') v = Number(v);
  if (!Number.isFinite(v) || v < 0) return fallback;
  return Math.round(v * 100) / 100;
}

function sanitizePriceValue(v, fallback) {
  if (typeof v === 'string' && v.trim() !== '') v = Number(v);
  if (!Number.isFinite(v) || v < 0) return fallback;
  return Math.round(v * 10000) / 10000;
}

function sanitizeHexColor(v, fallback) {
  if (typeof v !== 'string') return fallback;
  const t = v.trim();
  return /^#[0-9a-fA-F]{6}$/.test(t) ? t : fallback;
}

function sanitizeSupportTemplate(v, fallback) {
  if (typeof v !== 'string') return fallback;
  const t = v.trim();
  if (!t) return fallback;
  return t.slice(0, 160);
}

export function platformDisplay(provider) {
  const key = String(provider).trim();
  if (Object.prototype.hasOwnProperty.call(PLATFORM_META_DISPLAY, key)) return PLATFORM_META_DISPLAY[key];
  const lower = key.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PLATFORM_META_DISPLAY, lower)) return PLATFORM_META_DISPLAY[lower];
  return { label: String(provider || 'Donation').trim() || 'Donation', dotColor: '#8e8e93' };
}

export function niceRoundedAmount(usdAmount, baseCurrency = 'USD', rates = BASELINE_RATES_PER_USD) {
  const cur = String(baseCurrency || 'USD').trim().toUpperCase() || 'USD';
  const usd = Number(usdAmount);
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  if (cur === 'USD' || cur === 'EUR' || cur === 'GBP' || cur === 'SGD' || cur === 'AUD' || cur === 'CAD' || cur === 'CHF' || cur === 'NZD') {
    return roundCurrency(usd, cur);
  }
  if (cur === 'IDR') return Math.round(usd * 5000);
  if (cur === 'JPY') return Math.round(usd * 100);
  if (cur === 'KRW') return Math.round(usd * 1000);
  if (cur === 'VND') return Math.round(usd * 20000);
  const raw = convertCrossCurrency(usd, 'USD', cur, rates);
  if (raw < 10) return roundCurrency(raw, cur);
  const mag = 10 ** (Math.floor(Math.log10(raw)) - 1);
  return Math.round(raw / mag) * mag;
}

export function buildDefaultAlertConfig(baseCurrency = 'USD', rates = BASELINE_RATES_PER_USD) {
  return {
    enabled: true,
    minAmount: 0,
    textOnlyDurationSec: 8,
    showPlatformBadge: true,
    showTimestamp: false,
    showCurrencyCode: true,
    showPayoutEquivalent: false,
    supportTemplate: '{sender} donated {amount}',
    soundEnabled: true,
    soundVolume: 70,
    customSoundExt: '',
    animationIn: 'slide-up',
    animationOut: 'fade',
    animationDurationMs: 380,
    bgMode: 'transparent',
    bgColor: '#00ff00',
    position: 'top-center',
    themePreset: 'midnight',
    cardBg: '#1d1d1f',
    accentColor: '#2997ff',
    textColor: '#ffffff',
    opacity: 92,
    widthPx: 520
  };
}

export function buildDefaultMediashareConfig(baseCurrency = 'USD', rates = BASELINE_RATES_PER_USD) {
  const cur = String(baseCurrency || 'USD').trim().toUpperCase() || 'USD';
  const makeSource = (isImage) => ({
    enabled: true,
    minAmount: niceRoundedAmount(1, cur, rates),
    pricePerSecond: isImage ? 0 : niceRoundedAmount(0.1, cur, rates),
    minDurationSec: 3,
    maxDurationSec: 60,
    imageDurationSec: 10,
    volume: 75
  });
  return {
    enabled: true,
    playHighestFirst: false,
    fallbackDurationSec: 10,
    blockNsfw: true,
    showMediaProgressBar: true,
    sources: {
      x: makeSource(false),
      youtube: makeSource(false),
      tiktok: makeSource(false),
      instagram: makeSource(false),
      image: makeSource(true)
    },
    safety: {
      holdMode: 'off',
      holdSources: { x: true, youtube: false, tiktok: true, instagram: true, image: true },
      blocklistEnabled: true,
      communityFeedUrl: '',
      aiEnabled: false,
      aiMode: 'simple',
      aiPreset: 'openrouter',
      aiBaseUrl: AI_SAFETY_PRESETS.openrouter.baseUrl,
      aiModel: AI_SAFETY_PRESETS.openrouter.defaultModel,
      aiSensitivity: 'balanced',
      aiOnFlag: 'hold',
      aiOnError: 'hold'
    }
  };
}

export function sanitizeAlertConfig(raw, base) {
  const s = isObject(raw) ? raw : {};
  const b = { ...buildDefaultAlertConfig(), ...(isObject(base) ? base : {}) };
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : b.enabled,
    minAmount: sanitizeMinAmountValue(s.minAmount, b.minAmount),
    textOnlyDurationSec: clampInt(s.textOnlyDurationSec, b.textOnlyDurationSec, 3, 60),
    showPlatformBadge: typeof s.showPlatformBadge === 'boolean' ? s.showPlatformBadge : b.showPlatformBadge,
    showTimestamp: typeof s.showTimestamp === 'boolean' ? s.showTimestamp : b.showTimestamp,
    showCurrencyCode: typeof s.showCurrencyCode === 'boolean' ? s.showCurrencyCode : b.showCurrencyCode,
    showPayoutEquivalent: typeof s.showPayoutEquivalent === 'boolean' ? s.showPayoutEquivalent : b.showPayoutEquivalent,
    supportTemplate: sanitizeSupportTemplate(s.supportTemplate, b.supportTemplate),
    soundEnabled: typeof s.soundEnabled === 'boolean' ? s.soundEnabled : b.soundEnabled,
    soundVolume: clampInt(s.soundVolume, b.soundVolume, 0, 100),
    customSoundExt: (s.customSoundExt === '' || s.customSoundExt === 'mp3' || s.customSoundExt === 'wav' || s.customSoundExt === 'ogg') ? s.customSoundExt : b.customSoundExt,
    animationIn: ALERT_ANIMATIONS_IN.includes(s.animationIn) ? s.animationIn : b.animationIn,
    animationOut: ALERT_ANIMATIONS_OUT.includes(s.animationOut) ? s.animationOut : b.animationOut,
    animationDurationMs: clampInt(s.animationDurationMs, b.animationDurationMs, 180, 900),
    bgMode: ALERT_BG_MODES.includes(s.bgMode) ? s.bgMode : b.bgMode,
    bgColor: sanitizeHexColor(s.bgColor, b.bgColor),
    position: ALERT_POSITIONS.includes(s.position) ? s.position : b.position,
    themePreset: Object.prototype.hasOwnProperty.call(ALERT_THEME_PRESETS, s.themePreset) ? s.themePreset : b.themePreset,
    cardBg: sanitizeHexColor(s.cardBg, b.cardBg),
    accentColor: sanitizeHexColor(s.accentColor, b.accentColor),
    textColor: sanitizeHexColor(s.textColor, b.textColor),
    opacity: clampInt(s.opacity, b.opacity, 0, 100),
    widthPx: clampInt(s.widthPx, b.widthPx, 340, 840)
  };
}

export function sanitizeMediashareConfig(raw, base) {
  const s = isObject(raw) ? raw : {};
  const defaults = buildDefaultMediashareConfig();
  const baseObj = isObject(base) ? base : {};
  const baseSources = isObject(baseObj.sources) ? baseObj.sources : {};
  const bSources = {};
  for (const key of MEDIA_SOURCES) {
    const bsBase = isObject(baseSources[key]) ? baseSources[key] : {};
    bSources[key] = { ...defaults.sources[key], ...bsBase };
  }
  const b = { ...defaults, ...baseObj, sources: bSources };
  const sources = {};
  for (const key of MEDIA_SOURCES) {
    const ss = isObject(s.sources) && isObject(s.sources[key]) ? s.sources[key] : {};
    const bs = b.sources[key];
    const maxDurationSec = clampInt(ss.maxDurationSec, bs.maxDurationSec, 1, 600);
    const minDurationSecRaw = clampInt(ss.minDurationSec, bs.minDurationSec, 1, 600);
    const minDurationSec = Math.min(minDurationSecRaw, maxDurationSec);
    sources[key] = {
      enabled: typeof ss.enabled === 'boolean' ? ss.enabled : bs.enabled,
      minAmount: sanitizeMinAmountValue(ss.minAmount, bs.minAmount),
      pricePerSecond: sanitizePriceValue(ss.pricePerSecond, bs.pricePerSecond),
      minDurationSec: minDurationSec,
      maxDurationSec: maxDurationSec,
      imageDurationSec: clampInt(ss.imageDurationSec, bs.imageDurationSec, 3, 60),
      volume: clampInt(ss.volume, bs.volume, 0, 100)
    };
  }
  const rawSafety = isObject(s.safety) ? s.safety : {};
  const baseSafety = isObject(b.safety) ? b.safety : defaults.safety;
  const baseHoldSources = isObject(baseSafety.holdSources) ? baseSafety.holdSources : defaults.safety.holdSources;
  const rawHoldSources = isObject(rawSafety.holdSources) ? rawSafety.holdSources : {};
  const holdSources = {};
  for (const key of MEDIA_SOURCES) {
    holdSources[key] = typeof rawHoldSources[key] === 'boolean' ? rawHoldSources[key] : Boolean(baseHoldSources[key]);
  }
  const aiPreset = Object.prototype.hasOwnProperty.call(AI_SAFETY_PRESETS, rawSafety.aiPreset)
    ? rawSafety.aiPreset
    : (Object.prototype.hasOwnProperty.call(AI_SAFETY_PRESETS, baseSafety.aiPreset) ? baseSafety.aiPreset : 'openrouter');
  const presetMeta = AI_SAFETY_PRESETS[aiPreset];
  const sanitizeHttpUrl = (v, fb) => {
    if (typeof v !== 'string') return fb;
    const t = v.trim().replace(/\/+$/, '').slice(0, 300);
    if (!t) return '';
    return /^https?:\/\/.+/i.test(t) ? t : fb;
  };
  const aiBaseUrl = rawSafety.aiBaseUrl !== undefined
    ? sanitizeHttpUrl(rawSafety.aiBaseUrl, baseSafety.aiBaseUrl)
    : (rawSafety.aiPreset && presetMeta.id !== 'custom' ? presetMeta.baseUrl : baseSafety.aiBaseUrl);
  const aiModelRaw = typeof rawSafety.aiModel === 'string' ? rawSafety.aiModel.trim().slice(0, 120) : '';
  const aiModel = aiModelRaw || (rawSafety.aiPreset && presetMeta.defaultModel ? presetMeta.defaultModel : baseSafety.aiModel);

  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : b.enabled,
    playHighestFirst: typeof s.playHighestFirst === 'boolean' ? s.playHighestFirst : b.playHighestFirst,
    fallbackDurationSec: clampInt(s.fallbackDurationSec, b.fallbackDurationSec, 3, 30),
    blockNsfw: typeof s.blockNsfw === 'boolean' ? s.blockNsfw : b.blockNsfw,
    showMediaProgressBar: typeof s.showMediaProgressBar === 'boolean' ? s.showMediaProgressBar : b.showMediaProgressBar,
    sources: sources,
    safety: {
      holdMode: SAFETY_HOLD_MODES.includes(rawSafety.holdMode) ? rawSafety.holdMode : baseSafety.holdMode,
      holdSources,
      blocklistEnabled: typeof rawSafety.blocklistEnabled === 'boolean' ? rawSafety.blocklistEnabled : baseSafety.blocklistEnabled,
      communityFeedUrl: sanitizeHttpUrl(rawSafety.communityFeedUrl, baseSafety.communityFeedUrl),
      aiEnabled: typeof rawSafety.aiEnabled === 'boolean' ? rawSafety.aiEnabled : baseSafety.aiEnabled,
      aiMode: AI_SAFETY_MODES.includes(rawSafety.aiMode) ? rawSafety.aiMode : baseSafety.aiMode,
      aiPreset,
      aiBaseUrl,
      aiModel,
      aiSensitivity: AI_SAFETY_SENSITIVITIES.includes(rawSafety.aiSensitivity) ? rawSafety.aiSensitivity : baseSafety.aiSensitivity,
      aiOnFlag: AI_SAFETY_FLAG_ACTIONS.includes(rawSafety.aiOnFlag) ? rawSafety.aiOnFlag : baseSafety.aiOnFlag,
      aiOnError: AI_SAFETY_ERROR_ACTIONS.includes(rawSafety.aiOnError) ? rawSafety.aiOnError : baseSafety.aiOnError
    }
  };
}

export function formatAlertSupportLine(template, { sender = '', amount = '', platform = '' } = {}) {
  const t = typeof template === 'string' ? template : '{sender} donated {amount}';
  let result = t.split('{sender}').join(String(sender));
  result = result.split('{amount}').join(String(amount));
  result = result.split('{platform}').join(String(platform));
  return result.trim();
}
