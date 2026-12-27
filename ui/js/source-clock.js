// Ultra-lightweight OBS Clock Overlay controller.
// Strictly uses second-aligned setTimeout (zero requestAnimationFrame, zero polling fetch loops).

import { formatClockDisplay, nextClockTickDelayMs, CLOCK_FONT_STACKS, isValidIanaTimeZone } from '/js/clock-format.js';

const qs = new URLSearchParams(window.location.search);
const scopeQs = new URLSearchParams();
if (qs.get('profile')) scopeQs.set('profile', qs.get('profile'));
if (qs.get('token')) scopeQs.set('token', qs.get('token'));

const stage = document.getElementById('stage');
const card = document.getElementById('card');
const clockLabel = document.getElementById('clockLabel');
const clockTime = document.getElementById('clockTime');
const clockPeriod = document.getElementById('clockPeriod');
const clockMetaRow = document.getElementById('clockMetaRow');
const clockDate = document.getElementById('clockDate');
const clockTz = document.getElementById('clockTz');

const DEFAULT_CFG = {
  format: '24h',
  showSeconds: true,
  showDate: true,
  dateFormat: 'short',
  showTimezone: true,
  timezone: 'auto',
  label: '',
  bgMode: 'transparent',
  bgColor: '#00ff00',
  cardBg: '#1d1d1f',
  textColor: '#ffffff',
  accentColor: '#2997ff',
  fontFamily: 'mono',
  fontSize: 40,
  scale: 100,
  opacity: 92,
  position: 'bottom-left',
  compact: false,
};

function readQueryOverrides() {
  const ov = {};
  if (qs.get('compact') === '1' || qs.get('compact') === 'true') ov.compact = true;
  else if (qs.get('compact') === '0' || qs.get('compact') === 'false') ov.compact = false;
  if (qs.get('format') === '12h' || qs.get('format') === '24h') ov.format = qs.get('format');
  if (qs.get('seconds') === '0' || qs.get('seconds') === 'false') ov.showSeconds = false;
  else if (qs.get('seconds') === '1' || qs.get('seconds') === 'true') ov.showSeconds = true;
  if (qs.get('date') === '0' || qs.get('date') === 'false') ov.showDate = false;
  else if (qs.get('date') === '1' || qs.get('date') === 'true') ov.showDate = true;
  if (qs.get('tz') === '0' || qs.get('tz') === 'false') ov.showTimezone = false;
  else if (qs.get('tz') === '1' || qs.get('tz') === 'true') ov.showTimezone = true;
  const tzParam = qs.get('timezone');
  if (tzParam && (tzParam === 'auto' || isValidIanaTimeZone(tzParam))) ov.timezone = tzParam;
  const bgParam = qs.get('bg');
  if (bgParam && ['transparent', 'dark', 'chroma', 'color'].includes(bgParam)) ov.bgMode = bgParam;
  return ov;
}

const queryOverrides = readQueryOverrides();
let cfg = {
  ...DEFAULT_CFG,
  ...(window.__INITIAL_CLOCK__ && typeof window.__INITIAL_CLOCK__ === 'object' ? window.__INITIAL_CLOCK__ : {}),
  ...queryOverrides,
};
let tickTimer = null;
let knownAppVersion = null;

window.__CLOCK_META__ = { tickMode: 'setTimeout', usesRaf: false, tickCount: 0, lastTime: '' };

function hexToRgba(hex, alpha) {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(String(hex || ''));
  if (!m) return `rgba(29, 29, 31, ${alpha})`;
  return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${alpha})`;
}

function applyStyle() {
  const bgMode = ['transparent', 'dark', 'chroma', 'color'].includes(cfg.bgMode) ? cfg.bgMode : 'transparent';
  document.documentElement.dataset.bg = bgMode;
  document.body.dataset.bg = bgMode;
  if (bgMode === 'color' && /^#[0-9a-fA-F]{6}$/.test(cfg.bgColor || '')) {
    document.documentElement.style.backgroundColor = cfg.bgColor;
    document.body.style.backgroundColor = cfg.bgColor;
  } else {
    document.documentElement.style.backgroundColor = '';
    document.body.style.backgroundColor = '';
  }

  stage.dataset.pos = ['bottom-left', 'bottom-right', 'top-left', 'top-right', 'center'].includes(cfg.position)
    ? cfg.position
    : 'bottom-left';

  const rawOp = Number(cfg.opacity);
  const op = Number.isFinite(rawOp) ? Math.min(100, Math.max(0, Math.round(rawOp))) : 92;
  const rawScale = Number(cfg.scale);
  const scale = Number.isFinite(rawScale) ? Math.min(200, Math.max(50, Math.round(rawScale))) / 100 : 1;
  const fontSize = Math.min(96, Math.max(18, Math.round(Number(cfg.fontSize) || 40)));
  const accent = /^#[0-9a-fA-F]{6}$/.test(cfg.accentColor || '') ? cfg.accentColor : '#2997ff';
  const textColor = /^#[0-9a-fA-F]{6}$/.test(cfg.textColor || '') ? cfg.textColor : '#ffffff';

  card.classList.toggle('is-frameless', op === 0);
  card.classList.toggle('is-compact', Boolean(cfg.compact));
  card.style.backgroundColor = op === 0 ? 'transparent' : hexToRgba(cfg.cardBg || '#1d1d1f', (op / 100).toFixed(2));
  card.style.color = textColor;
  card.style.transform = scale === 1 ? '' : `scale(${scale.toFixed(2)})`;

  const lbl = typeof cfg.label === 'string' ? cfg.label.trim() : '';
  clockLabel.hidden = !lbl || Boolean(cfg.compact);
  clockLabel.textContent = lbl;
  clockLabel.style.color = accent;

  clockTime.style.fontFamily = CLOCK_FONT_STACKS[cfg.fontFamily] || CLOCK_FONT_STACKS.mono;
  clockTime.style.fontSize = `${fontSize}px`;
  clockTime.style.color = textColor;

  clockPeriod.style.fontSize = `${Math.max(12, Math.round(fontSize * 0.4))}px`;
  clockPeriod.style.color = accent;

  clockTz.style.color = accent;
  clockTz.style.borderColor = hexToRgba(accent, 0.35);
}

function renderTime() {
  const f = formatClockDisplay(new Date(), cfg);
  clockTime.textContent = f.timeText;
  clockPeriod.textContent = f.period;
  clockPeriod.hidden = !f.period;

  const showDate = Boolean(cfg.showDate) && !cfg.compact;
  const showTz = Boolean(cfg.showTimezone);
  clockDate.textContent = f.dateText;
  clockDate.hidden = !showDate;
  clockTz.textContent = f.tzText;
  clockTz.hidden = !showTz || !f.tzText;
  clockMetaRow.hidden = !showDate && (!showTz || !f.tzText);

  window.__CLOCK_META__.tickCount += 1;
  window.__CLOCK_META__.lastTime = f.timeText;
}

function scheduleNextTick() {
  if (tickTimer) { clearTimeout(tickTimer); tickTimer = null; }
  const delay = nextClockTickDelayMs(Date.now(), cfg.showSeconds);
  tickTimer = setTimeout(() => {
    tickTimer = null;
    renderTime();
    scheduleNextTick();
  }, delay);
}

applyStyle();
renderTime();
scheduleNextTick();

const streamQs = new URLSearchParams(scopeQs);
streamQs.set('role', 'obs');
streamQs.set('widget', 'clock');
const es = new EventSource(`/api/stream?${streamQs.toString()}`);

es.addEventListener('hello', (ev) => {
  try {
    const info = JSON.parse(ev.data);
    if (knownAppVersion && info?.appVersion && info.appVersion !== knownAppVersion) {
      window.location.reload();
      return;
    }
    if (info?.appVersion) knownAppVersion = info.appVersion;
  } catch { /* ignore */ }
});

es.addEventListener('overlay', (ev) => {
  try {
    const nextOverlay = JSON.parse(ev.data);
    if (nextOverlay && typeof nextOverlay.clock === 'object' && nextOverlay.clock !== null) {
      cfg = { ...DEFAULT_CFG, ...nextOverlay.clock, ...queryOverrides };
      applyStyle();
      renderTime();
      scheduleNextTick();
    }
  } catch { /* ignore */ }
});

window.addEventListener('pagehide', () => {
  if (tickTimer) { clearTimeout(tickTimer); tickTimer = null; }
  try { es.close(); } catch { /* ignore */ }
});
