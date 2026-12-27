// Pure shared clock formatter for /source/clock, /source HUD clock, Desktop Preview, and unit tests.
// Uses the user's PC local clock via Intl.DateTimeFormat with optional IANA timezone override.

export const CLOCK_FONT_STACKS = {
  mono: '"SF Mono", "JetBrains Mono", ui-monospace, monospace',
  sans: '-apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", sans-serif',
  rounded: '"SF Pro Rounded", "Segoe UI", ui-rounded, system-ui, sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
};

export function isValidIanaTimeZone(tz) {
  if (typeof tz !== 'string') return false;
  const s = tz.trim();
  if (!s || s === 'auto') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: s });
    return true;
  } catch {
    return false;
  }
}

export function nextClockTickDelayMs(nowMs = Date.now(), showSeconds = true) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (showSeconds !== false) {
    return Math.max(50, 1000 - (ts % 1000) + 15);
  }
  return Math.max(200, 60000 - (ts % 60000) + 25);
}

export function formatClockDisplay(date, cfg = {}) {
  const d = date instanceof Date ? date : new Date(date ?? Date.now());
  const is12h = cfg.format === '12h';
  const showSeconds = cfg.showSeconds !== false;
  const dateFormat = cfg.dateFormat || 'short';
  const tzOpt = isValidIanaTimeZone(cfg.timezone) ? { timeZone: cfg.timezone.trim() } : {};

  // Format time cleanly using formatToParts so hour/minute/second and AM/PM period are exact.
  const timeOpts = is12h
    ? { hour12: true, hour: '2-digit', minute: '2-digit', ...(showSeconds ? { second: '2-digit' } : {}), ...tzOpt }
    : { hourCycle: 'h23', hour: '2-digit', minute: '2-digit', ...(showSeconds ? { second: '2-digit' } : {}), ...tzOpt };

  const tParts = new Intl.DateTimeFormat('en-US', timeOpts).formatToParts(d);
  const pick = (parts, type) => parts.find((p) => p.type === type)?.value || '';
  const hh = pick(tParts, 'hour').padStart(2, '0');
  const mm = pick(tParts, 'minute').padStart(2, '0');
  const ss = pick(tParts, 'second').padStart(2, '0');
  const period = is12h ? pick(tParts, 'dayPeriod').toUpperCase() : '';
  const timeText = showSeconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;

  let dateText = '';
  if (dateFormat === 'iso' || dateFormat === 'numeric') {
    const nParts = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: '2-digit', day: '2-digit', ...tzOpt }).formatToParts(d);
    const yyyy = pick(nParts, 'year');
    const mon = pick(nParts, 'month').padStart(2, '0');
    const day = pick(nParts, 'day').padStart(2, '0');
    dateText = dateFormat === 'iso' ? `${yyyy}-${mon}-${day}` : `${day}/${mon}/${yyyy}`;
  } else if (dateFormat === 'long') {
    dateText = new Intl.DateTimeFormat('en-US', {
      weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', ...tzOpt,
    }).format(d);
  } else {
    dateText = new Intl.DateTimeFormat('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', ...tzOpt,
    }).format(d);
  }

  let tzText = '';
  try {
    const zParts = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short', ...tzOpt }).formatToParts(d);
    tzText = pick(zParts, 'timeZoneName');
  } catch {
    tzText = '';
  }

  return { timeText, period, dateText, tzText };
}
