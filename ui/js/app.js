// Stream Timer Desktop: Complete UI Controller.
// Handles Intro Splash, 6-Step Setup Assistant, Multi-Profile Switcher,
// 8-Language Reactive i18n, Light/Dark/System Appearance, Sliding Nav Thumb,
// Home Mission Control, Timer, Donations, Finance, OBS, Integrations,
// 1-Click Tunnel, Settings, and Tauri v2 Desktop IPC hooks.

import { remainingAt, formatSeconds, formatClock } from './timer-client.js';
import { createTimerLink } from './timer-link.js';
import { formatClockDisplay, nextClockTickDelayMs, CLOCK_FONT_STACKS } from './clock-format.js';
import { APP_MARK_SVG, STREAMLABS_GUIDE_SVG, OBS_GUIDE_SVG, OBS_DOCK_GUIDE_SVG } from './illustrations.js';
import {
  LANGUAGE_META, setLanguage, getLanguage, setBaseCurrency, getCurrency,
  t, applyDomTranslations, fmtMoney, fmtDateTime,
} from '../i18n/index.js';

const $ = (id) => document.getElementById(id);

const POPULAR_CURRENCIES = [
  ['USD', 'USD ($) - US Dollar'],
  ['IDR', 'IDR (Rp) - Indonesian Rupiah'],
  ['JPY', 'JPY (¥) - Japanese Yen'],
  ['KRW', 'KRW (₩) - South Korean Won'],
  ['TWD', 'TWD (NT$) - New Taiwan Dollar'],
  ['SGD', 'SGD (S$) - Singapore Dollar'],
  ['MYR', 'MYR (RM) - Malaysian Ringgit'],
  ['EUR', 'EUR (€) - Euro'],
  ['GBP', 'GBP (£) - British Pound'],
  ['BRL', 'BRL (R$) - Brazilian Real'],
  ['AUD', 'AUD (A$) - Australian Dollar'],
  ['CAD', 'CAD (C$) - Canadian Dollar'],
  ['PHP', 'PHP (₱) - Philippine Peso'],
  ['THB', 'THB (฿) - Thai Baht'],
  ['VND', 'VND (₫) - Vietnamese Dong'],
  ['CNY', 'CNY (¥) - Chinese Yuan'],
  ['HKD', 'HKD (HK$) - Hong Kong Dollar'],
  ['MXN', 'MXN (MX$) - Mexican Peso'],
  ['INR', 'INR (₹) - Indian Rupee'],
  ['CHF', 'CHF (Fr) - Swiss Franc'],
];

const LANG_DEFAULT_CURRENCY = {
  en: 'USD',
  id: 'IDR',
  ja: 'JPY',
  ko: 'KRW',
  'zh-CN': 'CNY',
  'zh-TW': 'TWD',
  es: 'USD',
  'pt-BR': 'BRL',
};
const QUICK_CURRENCY_PILLS = ['USD', 'IDR', 'JPY', 'KRW', 'EUR', 'GBP', 'BRL', 'SGD'];

const AVATAR_COLORS = ['#0071e3', '#636366', '#34c759', '#ff9500', '#af52de', '#ff2d55', '#30b0c7', '#5856d6'];

// -------------------------------------------------- App State ---------------

let bootData = null;
let activeProfile = null;
let snapshot = null;
let rulesData = null;
let draftRules = null;
let overlayCfg = { timerName: 'Stream Timer', totalName: 'Total Added', showTotal: true, bgMode: 'dark', position: 'bottom-left', fontSize: 38, opacity: 92, popup: true, rushOn: false, rushLv: 1 };
let donations = [];
let donoSelectMode = false;
const donoSelected = new Set();
let finData = null;
let finScope = 'current';
let finDisplayMode = 'base';
let finExportScopeOverride = null;
let finExportFromLedger = false;
let finInspectEventId = '';
let edProfAvatarColor = '#0071e3';
let activeView = 'home';
let activeTimerTab = 'controls';
let activeGoalTab = 'progress';
let activeObsTab = 'timer';
let obsRevealed = false;
let obsGoalRevealed = false;
let obsMsRevealed = false;
let obsDockRevealed = false;
let obsClockRevealed = false;
const whRevealed = new Set();
let overlayDirty = false;
let clockOverlayDirty = false;
let overlaySaveTimer = null;
let clockOverlaySaveTimer = null;
let clockPreviewTimer = null;
let rulesSaveTimer = null;
let goalSaveTimer = null;
let goalsList = [];
let selectedGoalId = '';
let unmatchedYoutubeLevels = [];
let pendingDiscCreateLevel = '';
let updateBgTimer = null;
let toastTimer = null;
let helloTimer = null;
let link = null;
let rAFStarted = false;

// Onboarding wizard state
let obStep = 0;
let obIsAddingAnother = false;
let obCurrencyTouched = false;
const obState = {
  language: 'en',
  name: '',
  handle: '',
  baseCurrency: 'USD',
  avatarColor: '#0071e3',
  streamlabsToken: '',
  streamlabsVerified: false,
  streamPlatforms: new Set(['youtube']),
  twitchSplitCutPct: 50,
  donationPlatforms: new Set(['streamlabs']),
  extraCreds: {},
  draftWebhookToken: '',
};

// -------------------------------------------------- Helpers -----------------

function showToast(msg, durationMs = 3200) {
  const el = $('toast');
  el.textContent = msg;
  if (toastTimer) clearTimeout(toastTimer);
  el.classList.add('toast-visible');
  toastTimer = setTimeout(() => { toastTimer = null; el.classList.remove('toast-visible'); }, durationMs);
}

function openConfirmDialog({ title, desc, confirmLabel = 'Confirm', danger = true, checkLabel = '', checkDefault = false } = {}) {
  const dlg = $('confirmActionDialog');
  if (!dlg) return Promise.resolve({ confirmed: false, checked: false });
  $('cfmDlgTitle').textContent = title || 'Confirm action?';
  $('cfmDlgDesc').textContent = desc || '';
  const okBtn = $('cfmDlgOkBtn');
  okBtn.textContent = confirmLabel;
  okBtn.className = danger ? 'btn btn-danger btn-pill btn-sm' : 'btn btn-primary btn-pill btn-sm';
  const chkWrap = $('cfmDlgCheckWrap');
  const chk = $('cfmDlgCheck');
  if (checkLabel) {
    chkWrap.hidden = false;
    $('cfmDlgCheckLabel').textContent = checkLabel;
    chk.checked = Boolean(checkDefault);
  } else {
    chkWrap.hidden = true;
    chk.checked = false;
  }
  dlg.returnValue = '';
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      resolve({ confirmed: dlg.returnValue === 'confirm', checked: Boolean(chk.checked) });
    }, { once: true });
    dlg.showModal();
  });
}

function bindEnter(id, fn) {
  const el = $(id);
  if (!el) return;
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); fn(); }
  });
}

async function api(url, { method = 'GET', body = null } = {}) {
  const init = { method, headers: { accept: 'application/json' }, cache: 'no-store' };
  if (body !== null) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json().catch(() => null) : null;
  return { ok: res.ok, status: res.status, data, res };
}

function formatHotkeyDisplay(raw) {
  return String(raw || '').replace(/CommandOrControl/gi, 'Ctrl').replace(/\+/g, '+');
}
function normalizeHotkeyForSave(val) {
  return String(val || '').trim().replace(/\s*\+\s*/g, '+').replace(/\bCtrl\b/gi, 'CommandOrControl');
}

function fmtDuration(ms) {
  const sec = Math.round((Number(ms) || 0) / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return [h ? `${h}h` : '', m ? `${m}m` : '', s ? `${s}s` : ''].filter(Boolean).join(' ') || '0s';
}

function escHtml(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function copyText(text, okMsg = 'Copied to clipboard') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMsg);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
    showToast(okMsg);
  }
}

function applyAppearance(mode = 'system', animate = false) {
  const dark = mode === 'dark' || (mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  try { localStorage.setItem('st_appearance', mode); } catch { /* ignore */ }
  if (animate) {
    document.documentElement.classList.add('no-transition');
  } else {
    document.documentElement.classList.add('no-transition');
  }
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  syncTabAria('[data-theme-choice]', (b) => b.dataset.themeChoice === mode);
  void document.documentElement.offsetHeight;
  requestAnimationFrame(() => document.documentElement.classList.remove('no-transition'));
  if (window.__TAURI_INTERNALS__?.invoke) {
    window.__TAURI_INTERNALS__.invoke('set_window_theme', { dark }).catch(() => {});
  }
}

window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (bootData?.appearance === 'system') applyAppearance('system');
});

function populateCurrencySelect(sel, defaultCode = 'USD', includeExtraFx = true) {
  const prev = sel.value || defaultCode;
  sel.replaceChildren();
  const popSet = new Set(POPULAR_CURRENCIES.map(([c]) => c));
  const grp1 = document.createElement('optgroup');
  grp1.label = 'Popular Currencies';
  for (const [code, label] of POPULAR_CURRENCIES) {
    const o = document.createElement('option');
    o.value = code;
    o.textContent = label;
    grp1.append(o);
  }
  sel.append(grp1);
  if (includeExtraFx && bootData?.fx?.ratesPerUsd) {
    const extra = Object.keys(bootData.fx.ratesPerUsd).filter((c) => !popSet.has(c)).sort();
    if (extra.length) {
      const grp2 = document.createElement('optgroup');
      grp2.label = 'All 166 Supported Currencies';
      for (const c of extra) {
        const o = document.createElement('option');
        o.value = c;
        o.textContent = c;
        grp2.append(o);
      }
      sel.append(grp2);
    }
  }
  sel.value = prev;
  if (!sel.value) sel.value = defaultCode;
}

function populatePayoutCurrencySelect(sel, baseCur = 'USD', payoutCur = null) {
  if (!sel) return;
  const base = String(baseCur || 'USD').trim().toUpperCase();
  const target = (typeof payoutCur === 'string' && payoutCur.trim() && payoutCur.trim().toUpperCase() !== base)
    ? payoutCur.trim().toUpperCase()
    : '';
  sel.replaceChildren();
  const offOpt = document.createElement('option');
  offOpt.value = '';
  offOpt.textContent = 'Same as Operating Currency (Off)';
  sel.append(offOpt);

  const popSet = new Set(POPULAR_CURRENCIES.map(([c]) => c));
  const grp1 = document.createElement('optgroup');
  grp1.label = 'Popular Currencies';
  for (const [code, label] of POPULAR_CURRENCIES) {
    if (code === base) continue;
    const o = document.createElement('option');
    o.value = code;
    o.textContent = label;
    grp1.append(o);
  }
  sel.append(grp1);

  if (bootData?.fx?.ratesPerUsd) {
    const extra = Object.keys(bootData.fx.ratesPerUsd).filter((c) => c !== base && !popSet.has(c)).sort();
    if (extra.length) {
      const grp2 = document.createElement('optgroup');
      grp2.label = 'All 166 Supported Currencies';
      for (const c of extra) {
        const o = document.createElement('option');
        o.value = c;
        o.textContent = c;
        grp2.append(o);
      }
      sel.append(grp2);
    }
  }
  sel.value = target;
}

function populateLanguageSelect(sel, current = 'en') {
  sel.replaceChildren();
  for (const l of LANGUAGE_META) {
    const o = document.createElement('option');
    o.value = l.code;
    o.textContent = `${l.native} (${l.region})`;
    sel.append(o);
  }
  sel.value = current;
}

// -------------------------------------------------- Tauri Desktop Chrome ----

function initDesktopTitlebar() {
  const isTauri = Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
  if (!isTauri) return;
  document.body.classList.add('is-desktop');
  const bar = $('desktopTitlebar');
  bar.hidden = false;
  $('topbarWinControls').hidden = false;
  $('tbBrandIcon').innerHTML = APP_MARK_SVG;
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__?.invoke?.(cmd, args).catch(() => {});

  const wireControls = (trayId, minId, maxId, closeId) => {
    const tBtn = $(trayId);
    if (tBtn) tBtn.addEventListener('click', () => invoke('win_hide_to_tray'));
    $(minId).addEventListener('click', () => invoke('win_minimize'));
    $(maxId).addEventListener('click', () => invoke('win_toggle_maximize'));
    $(closeId).addEventListener('click', () => {
      const onboarding = !$('onboardingRoot').hidden;
      if (overlayDirty || overlaySaveTimer || rulesSaveTimer) {
        flushAllPendingSaves().catch(() => {}).finally(() => invoke('win_close', { onboarding }));
      } else {
        invoke('win_close', { onboarding });
      }
    });
  };
  wireControls('tbTrayBtn', 'tbMinBtn', 'tbMaxBtn', 'tbCloseBtn');
  wireControls('topTrayBtn', 'topMinBtn', 'topMaxBtn', 'topCloseBtn');

  bar.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('.tb-controls')) return;
    if (e.detail === 2) invoke('win_toggle_maximize');
    else invoke('win_start_dragging');
  });

  // Unified macOS-style dragging & double-click maximize on empty area of #appTopbar
  $('appTopbar').addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, nav, #profilePopover, .profile-pill-btn, .tb-controls')) return;
    if (e.detail === 2) invoke('win_toggle_maximize');
    else invoke('win_start_dragging');
  });
}

// -------------------------------------------------- Sliding Apple Nav Thumb -

function updateNavThumb(instant = false) {
  const thumb = $('navThumb');
  if (!thumb) return;
  const nav = $('mainNav');
  const activeBtn = nav?.querySelector('.nav-btn.active');
  if (!activeBtn) return;
  if (instant) thumb.style.transition = 'none';
  thumb.style.width = `${activeBtn.offsetWidth}px`;
  thumb.style.transform = `translateX(${activeBtn.offsetLeft}px)`;
  if (instant) {
    thumb.getBoundingClientRect();
    thumb.style.transition = '';
  }
}

window.addEventListener('resize', () => updateNavThumb(true));

function syncTabAria(selector, isActiveFn) {
  document.querySelectorAll(selector).forEach((x) => {
    const on = Boolean(isActiveFn(x));
    x.classList.toggle('active', on);
    if (x.getAttribute('role') === 'tab') {
      x.setAttribute('aria-selected', String(on));
      x.setAttribute('tabindex', on ? '0' : '-1');
    } else if (x.hasAttribute('aria-pressed')) {
      x.setAttribute('aria-pressed', String(on));
    }
  });
}

function switchTimerTab(tabId = 'controls') {
  activeTimerTab = tabId;
  syncTabAria('[data-timer-tab]', (x) => x.dataset.timerTab === tabId);
  $('timerPanelControls').hidden = tabId !== 'controls';
  $('timerPanelTiers').hidden = tabId !== 'tiers';
  $('timerPanelTriggers').hidden = tabId !== 'triggers';
}

function switchView(viewId) {
  if (viewId === 'rules') {
    viewId = 'timer';
    switchTimerTab('tiers');
  }
  activeView = viewId;
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${viewId}`));
  document.querySelectorAll('.nav-btn[data-view]').forEach((b) => {
    const on = b.dataset.view === viewId;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  });
  updateNavThumb(false);
  window.scrollTo({ top: 0, behavior: 'instant' });
  const activeViewEl = $(`view-${viewId}`);
  activeViewEl?.querySelectorAll('.view-scroll, .pane').forEach((sc) => { sc.scrollTop = 0; });

  if (viewId === 'home') loadHome();
  else if (viewId === 'timer') { loadRules(); loadOverlay(); }
  else if (viewId === 'goals') loadGoals();
  else if (viewId === 'alerts') { loadAlerts(); switchAlertTab(activeAlertTab); }
  else if (viewId === 'donations') loadDonations();
  else if (viewId === 'finance') loadFinance();
  else if (viewId === 'overlay') { loadOverlay(); loadGoals(); loadAlerts(); renderObsDockPanel(); if (activeObsTab === 'clock') startClockPreviewTick(); }
  else if (viewId === 'integrations') loadIntegrations();
  else if (viewId === 'settings') renderFxRatesList();
  if (viewId !== 'overlay') stopClockPreviewTick();
  renderMiniPlayer();
}

function switchGoalTab(tabId = 'progress') {
  activeGoalTab = tabId;
  syncTabAria('[data-goal-tab]', (x) => x.dataset.goalTab === tabId);
  $('goalPanelProgress').hidden = tabId !== 'progress';
  $('goalPanelMilestones').hidden = tabId !== 'milestones';
}

function switchObsTab(tabId = 'timer') {
  activeObsTab = tabId;
  syncTabAria('[data-obs-tab]', (x) => x.dataset.obsTab === tabId);
  $('obsPanelTimer').hidden = tabId !== 'timer';
  $('obsPanelGoal').hidden = tabId !== 'goal';
  $('obsPanelMilestones').hidden = tabId !== 'milestones';
  $('obsPanelDock').hidden = tabId !== 'dock';
  $('obsPanelAlerts').hidden = tabId !== 'alerts';
  if ($('obsPanelClock')) $('obsPanelClock').hidden = tabId !== 'clock';
  if (tabId === 'alerts') renderObsAlertsPanel();
  if (tabId === 'goal' || tabId === 'milestones') renderObsGoalAndMsPreviews();
  else if (tabId === 'dock') renderObsDockPanel();
  if (tabId === 'clock') startClockPreviewTick();
  else stopClockPreviewTick();
}

// -------------------------------------------------- 6-Step Setup Assistant --

function startHelloCycle(startIdx = 0) {
  if (helloTimer) clearInterval(helloTimer);
  let idx = startIdx;
  const word = $('obHelloWord');
  helloTimer = setInterval(() => {
    if ($('onboardingRoot').hidden || obStep !== 0) return;
    idx = (idx + 1) % LANGUAGE_META.length;
    word.style.opacity = '0';
    word.style.transform = 'translateY(3px)';
    setTimeout(() => {
      if ($('onboardingRoot').hidden || obStep !== 0) return;
      word.textContent = LANGUAGE_META[idx].greeting;
      word.lang = LANGUAGE_META[idx].code;
      word.style.opacity = '1';
      word.style.transform = 'translateY(0)';
    }, 180);
  }, 2800);
}

function renderOnboardingLangCards() {
  const grid = $('obLangGrid');
  grid.replaceChildren();
  LANGUAGE_META.forEach((l, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.lang = l.code;
    btn.className = `ob-choice-card${obState.language === l.code ? ' is-selected' : ''}`;
    btn.innerHTML = `<strong>${l.native}</strong><span>${l.region} · ${l.greeting}</span>`;
    btn.addEventListener('click', () => {
      if (obState.language === l.code) return;
      obState.language = l.code;
      setLanguage(l.code);
      const word = $('obHelloWord');
      word.textContent = l.greeting;
      word.lang = l.code;
      word.style.opacity = '1';
      word.style.transform = 'translateY(0)';
      if (!obCurrencyTouched) {
        const suggested = LANG_DEFAULT_CURRENCY[l.code] || 'USD';
        obState.baseCurrency = suggested;
        $('obBaseCurrency').value = suggested;
        renderOnboardingQuickCurrencies();
        updateOnboardingCurrencyPreview();
      }
      startHelloCycle(i);
      renderOnboardingLangCards();
      renderOnboardingStepChrome(null);
    });
    grid.append(btn);
  });
}

function renderOnboardingSwatches() {
  const box = $('obColorSwatches');
  box.replaceChildren();
  for (const hex of AVATAR_COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `ob-swatch${obState.avatarColor === hex ? ' is-selected' : ''}`;
    b.style.backgroundColor = hex;
    b.setAttribute('aria-label', `Accent color ${hex}`);
    b.addEventListener('click', () => {
      obState.avatarColor = hex;
      renderOnboardingSwatches();
    });
    box.append(b);
  }
}

function renderOnboardingQuickCurrencies() {
  const row = $('obCurQuickRow');
  if (!row) return;
  const activeCur = $('obBaseCurrency').value || obState.baseCurrency || 'USD';
  row.replaceChildren();
  for (const code of QUICK_CURRENCY_PILLS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn btn-pill btn-sm${activeCur === code ? ' btn-primary' : ''}`;
    b.dataset.obQuickCur = code;
    b.textContent = code;
    b.addEventListener('click', () => {
      obCurrencyTouched = true;
      $('obBaseCurrency').value = code;
      renderOnboardingQuickCurrencies();
      updateOnboardingCurrencyPreview();
    });
    row.append(b);
  }
}

async function updateOnboardingCurrencyPreview() {
  const cur = $('obBaseCurrency').value || 'USD';
  obState.baseCurrency = cur;
  renderOnboardingQuickCurrencies();
  const r = await api(`/api/currency-presets?currency=${encodeURIComponent(cur)}`);
  if (r.ok && r.data?.rules) {
    const tiers = r.data.rules.tiers.map((ti) => `${fmtMoney(ti.minimumAmount, cur, obState.language)} → +${fmtDuration(ti.creditMs)}`).join('   ·   ');
    $('obCurrencyPreview').textContent = `Smart Preset (${cur}):  ${tiers}`;
  }
}

function renderOnboardingDonationCatalog() {
  const root = $('obDonationCatalog');
  root.replaceChildren();
  const platforms = bootData?.platforms || [];
  const regions = bootData?.regions || [];
  for (const reg of regions) {
    const items = platforms.filter((p) => p.region === reg.id);
    if (!items.length) continue;
    const sec = document.createElement('div');
    const h = document.createElement('p');
    h.className = 'ob-region-title';
    h.textContent = reg.fallback;
    const grid = document.createElement('div');
    grid.className = 'ob-plat-grid';
    for (const p of items) {
      const sel = obState.donationPlatforms.has(p.id);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `ob-plat-card${sel ? ' is-selected' : ''}${p.mandatory ? ' is-locked' : ''}`;
      card.dataset.obDono = p.id;
      card.innerHTML = `
        <div class="ob-plat-head"><strong>${p.name}</strong><span class="ob-country-tag">${p.countryBadge}</span></div>
        <span class="ob-proto-tag">${p.protocolBadge}${p.mandatory ? ' · Required' : ''}</span>
      `;
      card.addEventListener('click', () => {
        if (p.mandatory) return;
        if (obState.donationPlatforms.has(p.id)) obState.donationPlatforms.delete(p.id);
        else obState.donationPlatforms.add(p.id);
        renderOnboardingDonationCatalog();
      });
      grid.append(card);
    }
    sec.append(h, grid);
    root.append(sec);
  }
}

function renderOnboardingStep5Setup() {
  const box = $('obSetupCards');
  box.replaceChildren();
  const extras = (bootData?.platforms || []).filter((p) => p.id !== 'streamlabs' && obState.donationPlatforms.has(p.id));
  if (extras.length === 0) {
    const p = document.createElement('div');
    p.className = 'ob-setup-card';
    p.innerHTML = '<strong>Streamlabs Socket API Configured</strong><span class="helper-text">No additional regional gateways selected. You can add StreamElements, Ko-fi, Saweria, Tako, Chzzk, LivePix, and more anytime inside Integrations.</span>';
    box.append(p);
    return;
  }

  const tunnel = bootData?.tunnel || { status: 'stopped', effectiveBaseUrl: location.origin };
  const hasPublicUrl = Boolean(tunnel.publicUrl);
  const isRelay = tunnel.mode === 'relay';
  const needsWebhook = extras.some((p) => Boolean(p.endpointPath));
  const urlToken = obState.draftWebhookToken || bootData?.draftWebhookToken || '';
  const relayCh = tunnel.channelId || bootData?.draftRelayChannelId || '';

  if (needsWebhook) {
    const tCard = document.createElement('div');
    tCard.className = 'ob-setup-card';
    tCard.style.borderColor = hasPublicUrl ? 'var(--success)' : 'var(--accent)';
    tCard.innerHTML = `
      <div class="ob-plat-head">
        <strong>Permanent Webhook URL (Free for All Users)</strong>
        <span class="pill ${hasPublicUrl ? 'pill-ok' : 'pill-warn'}">${isRelay && hasPublicUrl ? 'Permanent HTTPS Active ✓' : (hasPublicUrl ? 'Public HTTPS Active ✓' : 'Local Only, Enable Relay')}</span>
      </div>
      <div class="helper-text">${hasPublicUrl
        ? `Your public HTTPS address is ready: <code>${tunnel.publicUrl}</code>. Copy each platform's Webhook URL below once and paste it into your creator dashboard.`
        : 'Webhook platforms (Tako.id, Saweria, SociaBuzz, Ko-fi, etc.) send events from the internet to your PC. Click below to enable your free permanent Webhook URL (never resets across restarts).'}</div>
      <div class="btn-row" style="flex-wrap:wrap;">
        <button id="obTunnelRelayBtn" type="button" class="btn btn-primary btn-pill btn-sm">${isRelay && hasPublicUrl ? 'Reconnect Permanent Relay' : 'Use Permanent Webhook URL (Free)'}</button>
        <button id="obTunnelStartBtn" type="button" class="btn btn-pill btn-sm">${!isRelay && hasPublicUrl ? 'Restart Quick Tunnel' : 'Quick Tunnel'}</button>
        <input id="obTunnelCustomIn" type="url" placeholder="Or paste custom https:// domain…" value="${tunnel.customUrl || ''}" aria-label="Custom public HTTPS domain" style="flex:1;min-width:180px;height:31px;padding:0 10px;border-radius:9px;border:1px solid var(--border);background:var(--bg);color:var(--fg);font-size:12px;">
        <button id="obTunnelCustomBtn" type="button" class="btn btn-pill btn-sm">Use URL</button>
      </div>
    `;
    tCard.querySelector('#obTunnelRelayBtn').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = 'Connecting Permanent Relay…';
      const r = await api('/api/tunnel/relay', { method: 'POST', body: { webhookSecret: urlToken } });
      if (r.ok && bootData) bootData.tunnel = r.data;
      showToast(r.data?.status === 'active' ? 'Permanent Webhook URL is live!' : (r.data?.lastError || 'Relay connecting…'));
      await renderOnboardingStep5Setup();
    });
    tCard.querySelector('#obTunnelStartBtn').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = 'Starting Cloudflare Tunnel…';
      const r = await api('/api/tunnel/start', { method: 'POST' });
      if (r.ok && bootData) bootData.tunnel = r.data;
      showToast(r.data?.publicUrl ? `Public Webhook URL live!` : (r.data?.lastError || 'Could not start tunnel'));
      await renderOnboardingStep5Setup();
    });
    tCard.querySelector('#obTunnelCustomBtn').addEventListener('click', async () => {
      const val = tCard.querySelector('#obTunnelCustomIn').value.trim();
      const r = await api('/api/tunnel/custom', { method: 'POST', body: { url: val } });
      if (r.ok && bootData) bootData.tunnel = r.data;
      showToast(r.data?.publicUrl ? 'Updated public webhook domain' : 'Cleared custom URL');
      await renderOnboardingStep5Setup();
    });
    box.append(tCard);
  }

  for (const plat of extras) {
    const card = document.createElement('div');
    card.className = 'ob-setup-card';
    const stepsHtml = plat.guideSteps.map((s) => `<div>• ${s}</div>`).join('');
    const fullWebhookUrl = plat.endpointPath
      ? (isRelay && tunnel.publicUrl && relayCh
          ? `${tunnel.publicUrl}${plat.endpointPath}/${relayCh}`
          : `${tunnel.effectiveBaseUrl}${plat.endpointPath}${urlToken ? `/${urlToken}` : ''}`)
      : '';

    card.innerHTML = `
      <div class="ob-plat-head">
        <strong>${plat.name}</strong>
        <div class="btn-row"><span class="ob-country-tag">${plat.countryBadge}</span><span class="pill">${plat.protocolBadge}</span></div>
      </div>
      <div class="helper-text">${stepsHtml}</div>
    `;

    if (fullWebhookUrl) {
      const urlBlock = document.createElement('div');
      urlBlock.className = 'stack-sm';
      urlBlock.innerHTML = `
        <div class="btn-row" style="justify-content:space-between;">
          <span style="font-size:12px;font-weight:600;color:var(--fg-2);">Webhook URL (Paste into ${plat.name})</span>
          <button type="button" class="btn btn-sm btn-pill" data-ob-copy="${fullWebhookUrl}">Copy Webhook URL</button>
        </div>
        <div class="mono-box">${fullWebhookUrl}</div>
      `;
      urlBlock.querySelector('[data-ob-copy]').addEventListener('click', () => {
        copyText(fullWebhookUrl, `Copied ${plat.name} Webhook URL`);
      });
      card.append(urlBlock);
    }

    for (const f of plat.credentialFields || []) {
      const lbl = document.createElement('label');
      lbl.className = 'field';
      lbl.textContent = f.label;
      const inp = document.createElement('input');
      inp.type = f.type || 'text';
      inp.placeholder = f.placeholder || '';
      inp.value = obState.extraCreds[plat.id]?.[f.key] || '';
      inp.addEventListener('input', () => {
        if (!obState.extraCreds[plat.id]) obState.extraCreds[plat.id] = { enabled: true };
        obState.extraCreds[plat.id][f.key] = inp.value.trim();
      });
      lbl.append(inp);
      card.append(lbl);
    }
    box.append(card);
  }
}

function renderOnboardingStepChrome(animateDir = null) {
  const dots = $('obDots');
  dots.replaceChildren();
  for (let i = 0; i < 6; i += 1) {
    const d = document.createElement('span');
    d.className = `ob-dot${i === obStep ? ' is-active' : (i < obStep ? ' is-done' : '')}`;
    dots.append(d);
  }
  const stepNames = [t('ob.step.lang'), t('ob.step.profile'), t('ob.step.streamlabs'), t('ob.step.platforms'), t('ob.step.donations'), t('ob.step.setup')];
  $('obStepTag').textContent = `${obStep + 1} / 6 · ${stepNames[obStep]}`;
  $('obBackBtn').hidden = obStep === 0;
  $('obCancelAddBtn').hidden = !obIsAddingAnother;
  $('obValidationMsg').textContent = '';

  for (let i = 0; i < 6; i += 1) {
    const panel = $(`obStep${i}`);
    const active = i === obStep;
    panel.hidden = !active;
    if (!active) {
      panel.classList.remove('anim-next', 'anim-prev');
    } else if (animateDir === 'next' || animateDir === 'prev') {
      panel.classList.remove('anim-next', 'anim-prev');
      void panel.offsetWidth;
      const cls = animateDir === 'prev' ? 'anim-prev' : 'anim-next';
      panel.classList.add(cls);
      panel.addEventListener('animationend', () => panel.classList.remove(cls), { once: true });
    }
  }

  if (obStep === 0) $('obNextBtn').textContent = t('ob.welcome.cta');
  else if (obStep === 5) $('obNextBtn').textContent = t('ob.setup.finish');
  else $('obNextBtn').textContent = t('common.continue');
}

function openOnboarding({ addingAnother = false } = {}) {
  obIsAddingAnother = addingAnother;
  obCurrencyTouched = false;
  obStep = 0;
  obState.language = addingAnother ? getLanguage() : 'en';
  obState.name = '';
  obState.handle = '';
  obState.baseCurrency = 'USD';
  obState.streamlabsToken = '';
  obState.streamlabsVerified = false;
  obState.streamPlatforms = new Set(['youtube']);
  obState.twitchSplitCutPct = 50;
  obState.donationPlatforms = new Set(['streamlabs']);
  obState.extraCreds = {};
  obState.draftWebhookToken = bootData?.draftWebhookToken || '';

  setLanguage(obState.language);
  const startMeta = LANGUAGE_META.find((l) => l.code === obState.language) || LANGUAGE_META[0];
  $('obHelloWord').textContent = startMeta.greeting;
  $('obHelloWord').lang = startMeta.code;
  $('obProfName').value = '';
  $('obProfHandle').value = '';
  $('obSlToken').value = '';
  $('obSlVerifyStatus').hidden = true;
  if ($('obYtHintWrap')) $('obYtHintWrap').hidden = !obState.streamPlatforms.has('youtube');
  $('obTwSplitWrap').hidden = !obState.streamPlatforms.has('twitch');
  $('obSlIllustration').innerHTML = STREAMLABS_GUIDE_SVG;
  $('obObsIllustration').innerHTML = OBS_GUIDE_SVG;
  $('obHelloMark').innerHTML = APP_MARK_SVG;
  populateCurrencySelect($('obBaseCurrency'), 'USD', false);
  renderOnboardingQuickCurrencies();
  renderOnboardingLangCards();
  renderOnboardingSwatches();
  renderOnboardingDonationCatalog();
  updateOnboardingCurrencyPreview();
  renderOnboardingStepChrome(null);
  startHelloCycle(Math.max(0, LANGUAGE_META.findIndex((l) => l.code === obState.language)));

  document.body.classList.remove('in-workspace');
  $('tbTrayBtn').hidden = true;
  $('appRoot').hidden = true;
  $('onboardingRoot').hidden = false;
  window.scrollTo({ top: 0, behavior: 'instant' });
}

async function finishOnboarding() {
  $('obNextBtn').disabled = true;
  try {
    const integrations = {
      streamlabs: {
        enabled: true,
        socketToken: obState.streamlabsToken,
      },
    };
    for (const [platId, creds] of Object.entries(obState.extraCreds)) {
      const hasVal = Object.entries(creds).some(([k, v]) => k !== 'enabled' && typeof v === 'string' && v.trim());
      if (hasVal) integrations[platId] = { ...creds, enabled: true };
    }

    const res = await api('/api/profiles', {
      method: 'POST',
      body: {
        name: obState.name || 'Main Profile',
        handle: obState.handle,
        language: obState.language,
        baseCurrency: obState.baseCurrency,
        avatarColor: obState.avatarColor,
        streamPlatforms: [...obState.streamPlatforms],
        donationPlatforms: [...obState.donationPlatforms],
        twitchSplitCutPct: obState.twitchSplitCutPct,
        webhookSecret: obState.draftWebhookToken || undefined,
        integrations,
      },
    });
    if (!res.ok) {
      $('obValidationMsg').textContent = 'Could not create profile.';
      return;
    }
    if (helloTimer) { clearInterval(helloTimer); helloTimer = null; }
    activeView = 'home';
    $('onboardingRoot').hidden = true;
    await hydrateActiveWorkspace();
    showToast(`Welcome, ${res.data.profile.name}!`);
  } finally {
    $('obNextBtn').disabled = false;
  }
}

// -------------------------------------------------- Profile Switcher --------

function renderProfileHeaderAndMenu() {
  if (!activeProfile) return;
  const init = (activeProfile.name || 'P').trim().charAt(0).toUpperCase();
  for (const av of [$('profileAvatar'), $('popAvatar')]) {
    av.textContent = init;
    av.style.backgroundColor = activeProfile.avatarColor || '#0071e3';
  }
  $('profileNameShort').textContent = activeProfile.name;
  $('popName').textContent = activeProfile.name;
  const curTag = activeProfile.payoutCurrency
    ? `${activeProfile.baseCurrency} → ${activeProfile.payoutCurrency}`
    : activeProfile.baseCurrency;
  $('popMeta').textContent = `${activeProfile.language.toUpperCase()} · ${curTag} · ${activeProfile.streamPlatforms.join(' + ')}`;
  $('homeProfilePill').textContent = `${activeProfile.name} · ${curTag} · ${activeProfile.language.toUpperCase()}`;

  const list = $('popProfileList');
  list.replaceChildren();
  for (const p of bootData?.profiles || []) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `pop-item${p.id === activeProfile.id ? ' is-active' : ''}`;
    b.dataset.switchProfile = p.id;
    b.innerHTML = `<span style="display:inline-flex;align-items:center;gap:8px;"><span class="prof-avatar" style="width:20px;height:20px;font-size:10px;background:${p.avatarColor};">${(p.name || 'P')[0].toUpperCase()}</span><span>${p.name}</span></span><span style="font-size:11px;opacity:0.75;">${p.baseCurrency}</span>`;
    list.append(b);
  }
}

function toggleProfilePopover(force) {
  const pop = $('profilePopover');
  const open = typeof force === 'boolean' ? force : pop.hidden;
  pop.hidden = !open;
  $('profileMenuBtn').setAttribute('aria-expanded', String(open));
}

// -------------------------------------------------- Workspace Hydration -----

async function hydrateActiveWorkspace() {
  const boot = await api('/api/app/bootstrap');
  if (!boot.ok) return;
  bootData = boot.data;
  applyAppearance(bootData.appearance || 'system');

  if (bootData.needsOnboarding || !bootData.activeProfile) {
    openOnboarding({ addingAnother: false });
    return;
  }

  const prevProfId = activeProfile?.id || '';
  activeProfile = bootData.activeProfile;
  if (prevProfId && prevProfId !== activeProfile.id) {
    finScope = 'current';
    selectedGoalId = '';
    donoSelected.clear();
    donoSelectMode = false;
    overlayDirty = false;
    alertsQ = null;
    obsRevealed = false;
    obsGoalRevealed = false;
    obsMsRevealed = false;
    obsDockRevealed = false;
    obsClockRevealed = false;
    obsAlertsRevealed = false;
    whRevealed.clear();
    if ($('finScopeSel')) $('finScopeSel').value = 'current';
    if ($('finLdSess')) $('finLdSess').value = 'current';
    if ($('finSearch')) $('finSearch').value = '';
    if ($('finMinGross')) $('finMinGross').value = '';
    if ($('finFromDt')) $('finFromDt').value = '';
    if ($('finToDt')) $('finToDt').value = '';
    if ($('fxSearchIn')) $('fxSearchIn').value = '';
    if ($('goalFromDate')) $('goalFromDate').value = '';
    if ($('goalFromTime')) $('goalFromTime').value = '00:00';
    if ($('donoSearch')) $('donoSearch').value = '';
    if ($('donoGifter')) $('donoGifter').value = '';
    if ($('donoAmount')) $('donoAmount').value = '10';
    if ($('donoMessage')) $('donoMessage').value = '';
    if ($('alTestUrlIn')) $('alTestUrlIn').value = '';
    if ($('alNowCard')) $('alNowCard').innerHTML = '<div class="al-now-empty" data-i18n="alerts.waiting">Waiting for the next donation…</div>';
    if ($('alUpNextList')) $('alUpNextList').replaceChildren();
    if ($('alUpNextCount')) $('alUpNextCount').textContent = '0';
    if ($('obsDockLiveFrame')) $('obsDockLiveFrame').removeAttribute('src');
    renderMiniPlayer();
  }
  if (!activeProfile.payoutCurrency) finDisplayMode = 'base';
  setBaseCurrency(activeProfile.baseCurrency);
  setLanguage(activeProfile.language);

  $('onboardingRoot').hidden = true;
  $('appRoot').hidden = false;
  document.body.classList.add('in-workspace');
  try {
    if (localStorage.getItem('st_sidebar_collapsed') === '1') document.body.classList.add('sidebar-collapsed');
  } catch { /* ignore */ }
  $('tbTrayBtn').hidden = !document.body.classList.contains('is-desktop');

  renderProfileHeaderAndMenu();
  populateCurrencySelect($('donoCurrency'), activeProfile.baseCurrency, true);
  populateCurrencySelect($('simSlCur'), activeProfile.baseCurrency, true);
  populateCurrencySelect($('simWhCur'), activeProfile.baseCurrency, true);
  populateCurrencySelect($('setBaseCurSelect'), activeProfile.baseCurrency, false);
  populatePayoutCurrencySelect($('setPayoutCurSelect'), activeProfile.baseCurrency, activeProfile.payoutCurrency);
  populateLanguageSelect($('setLangSelect'), activeProfile.language);
  $('hkToggle').value = formatHotkeyDisplay(bootData.hotkeys?.toggle || 'CommandOrControl+Shift+Space');
  $('hkAdd1').value = formatHotkeyDisplay(bootData.hotkeys?.add1m || 'CommandOrControl+Shift+Up');
  $('hkAdd5').value = formatHotkeyDisplay(bootData.hotkeys?.add5m || 'CommandOrControl+Shift+Right');
  $('setCloseToTrayChk').checked = Boolean(bootData.closeToTray);
  if (bootData.updates) {
    renderUpdateStatus(bootData.updates);
    const runBgCheck = () => {
      if (bootData?.updates?.autoCheck === false) return;
      api('/api/updates/check', { method: 'POST', body: {} }).then(async (r) => {
        if (!r.ok || !r.data?.updates) return;
        renderUpdateStatus(r.data.updates);
        if (r.data.updates.status === 'update_available' && r.data.updates.autoInstall) {
          const st = await api('/api/updates/status');
          if (st.ok && !st.data?.isTimerRunning) {
            const dl = await api('/api/updates/download', { method: 'POST' });
            if (dl.ok && dl.data?.status) {
              renderUpdateStatus(dl.data.status);
              showToast(`Update v${dl.data.status.latestVersion} verified & ready to install`);
            }
          }
        }
      }).catch(() => {});
    };
    if (bootData.updates.autoCheck && bootData.updates.status === 'idle') runBgCheck();
    if (!updateBgTimer) updateBgTimer = setInterval(runBgCheck, 6 * 3600 * 1000);
  }

  if (!link) {
    link = createTimerLink({
      onFrame: (frame) => { snapshot = frame; },
      onFreshness: (ok) => {
        $('connPill').dataset.state = ok ? 'live' : 'reconnecting';
        $('connLabel').textContent = ok ? t('status.live') : t('status.reconnecting');
      },
      onOverlay: (cfg) => {
        overlayCfg = { ...overlayCfg, ...cfg };
        if (!overlayDirty) syncOverlayControls();
        else applyObsPreview();
      },
      onGoals: (payload) => {
        if (Array.isArray(payload?.goals)) {
          goalsList = payload.goals;
          renderGoalsUi();
          renderObsGoalAndMsPreviews();
          renderHomeGoalPulse(goalsList);
        }
      },
      onAlerts: (q) => {
        if (q?.profileId && activeProfile?.id && q.profileId !== activeProfile.id) return;
        ingestAlertsQueue(q);
        renderAlertsQueue();
      },
      onAlertsConfig: (cfg) => {
        if (!cfg || alertSaveTimer) return;
        alertsCfg = cfg;
        renderAlertControls();
        postAlertPreview();
      },
      onActivity: (ev) => {
        if (ev && ev.matchStatus === 'unmatched_fallback' && ev.rawLevelName) {
          showToast(`New YouTube tier detected: "${ev.rawLevelName}", applied as ${ev.fallbackLevelName || 'Default'}. Map it in 1 click inside Settings → YouTube Catalog.`, 7500);
          loadRules();
        } else if (ev && ev.kind === 'yt_level_resolved') {
          loadRules();
        }
        if (activeView === 'home') loadHome();
        if (activeView === 'goals') loadGoals();
        if (activeView === 'donations') loadDonations();
        if (activeView === 'finance') loadFinance();
        if (activeView === 'integrations') loadIntegrations();
      },
    });
    link.start();
  } else {
    link.resetAnchor();
    link.refresh();
  }

  if (!rAFStarted) {
    rAFStarted = true;
    requestAnimationFrame(renderClockTick);
  }

  await Promise.all([loadRules(), loadOverlay(), loadGoals(), loadDonations(), loadHome(), loadIntegrations(), loadFinance(), loadAlerts()]);
  renderObsDockPanel();
  renderFxRatesList();
  switchView(activeView || 'home');
  requestAnimationFrame(() => requestAnimationFrame(() => updateNavThumb(true)));
}

function renderClockTick() {
  const rem = remainingAt(snapshot, performance.now());
  const clock = formatClock(formatSeconds(rem ?? 0));
  const running = snapshot && snapshot.state === 'running';
  $('countdown').textContent = clock;
  $('homeClock').textContent = clock;
  $('obsPrevClock').textContent = clock;

  const stateTxt = overlayCfg.rushOn
    ? `BILLING RUSH LV.${overlayCfg.rushLv}`
    : (running ? t('status.running').toUpperCase() : t('status.paused').toUpperCase());
  $('timerStatePill').textContent = stateTxt;
  $('homeStatePill').textContent = stateTxt;

  const btnTxt = running ? t('timer.pause') : t('timer.resume');
  $('toggleBtn').textContent = btnTxt;
  $('homeToggleBtn').textContent = btnTxt;
  requestAnimationFrame(renderClockTick);
}

async function sendTimerCommand(command) {
  const r = await api('/api/command', { method: 'POST', body: command });
  if (r.ok) {
    await link?.refresh();
    showToast(`${command.type.toUpperCase()} applied`);
  }
}

// -------------------------------------------------- Home Mission Control ----

async function loadHome() {
  const r = await api('/api/home');
  if (!r.ok) return;
  const h = r.data;
  const cur = h.profile.baseCurrency;
  if (Array.isArray(h.unmatchedYoutubeLevels)) renderUnmatchedYoutubeUi(h.unmatchedYoutubeLevels);

  $('homeObsCount').textContent = t('home.obsConnected', { n: h.clients.obs });
  if ($('obsConnBadge')) {
    const hasObs = h.clients.obs > 0;
    $('obsConnBadge').hidden = !hasObs;
    if (hasObs) {
      $('obsConnBadge').textContent = `${h.clients.obs} live`;
      $('obsConnBadge').className = 'pill pill-ok';
    }
  }
  const bw = h.clients.byWidget || {};
  if ($('obsDotTimer')) $('obsDotTimer').hidden = !(bw.timer > 0);
  if ($('obsDotGoal')) $('obsDotGoal').hidden = !(bw.goal > 0);
  if ($('obsDotMilestones')) $('obsDotMilestones').hidden = !(bw.milestones > 0);
  if ($('obsDotDock')) $('obsDotDock').hidden = !(bw.dock > 0);
  if ($('obsDotClock')) $('obsDotClock').hidden = !(bw.clock > 0);
  if ($('obsDotAlerts')) $('obsDotAlerts').hidden = !((bw.alerts || 0) + (bw.mediashare || 0) > 0);
  if ($('obsClockConnBadge')) {
    const live = bw.clock > 0;
    $('obsClockConnBadge').hidden = !live;
    if (live) {
      $('obsClockConnBadge').textContent = `${bw.clock} live`;
      $('obsClockConnBadge').className = 'pill pill-ok';
    }
  }
  if ($('obsDockConnBadge')) {
    const live = bw.dock > 0;
    $('obsDockConnBadge').hidden = !live;
    if (live) {
      $('obsDockConnBadge').textContent = `${bw.dock} live`;
      $('obsDockConnBadge').className = 'pill pill-ok';
    }
  }
  $('homeQaRushSub').textContent = h.overlay.rushOn ? t('home.rushActiveLv', { lv: h.overlay.rushLv }) : t('home.rushInactive');
  if (Array.isArray(h.goals)) {
    goalsList = h.goals;
    renderHomeGoalPulse(goalsList);
  }

  // Readiness checklist
  const list = $('homeReadinessList');
  list.replaceChildren();
  const sl = h.sockets.streamlabs;
  const checks = [
    {
      key: 'streamlabs',
      label: t('home.chkStreamlabs'),
      status: sl.status === 'connected' ? 'ok' : (sl.hasToken ? 'warn' : 'off'),
      detail: sl.status === 'connected' ? t('home.chkConnected') : (sl.hasToken ? sl.status : t('home.chkTokenNeeded')),
      onClick: () => { switchView('integrations'); document.querySelector('[data-integ-tab="sockets"]')?.click(); },
    },
    {
      key: 'obs',
      label: t('home.chkObs'),
      status: h.clients.obs > 0 ? 'ok' : 'warn',
      detail: h.clients.obs > 0 ? t('home.chkObsLiveFmt', { n: h.clients.obs }) : t('home.chkObsNone'),
      onClick: () => { switchView('overlay'); switchObsTab('timer'); },
    },
    {
      key: 'fx',
      label: t('home.chkFx'),
      status: h.fx.lastUpdatedAtMs > 0 ? 'ok' : 'warn',
      detail: h.fx.lastUpdatedAtMs > 0 ? `${h.fx.currencyCount} live (${h.fx.provider})` : t('home.chkFxBaseline'),
      onClick: () => { switchView('settings'); document.querySelector('[data-set-tab="currency"]')?.click(); },
    },
    {
      key: 'alerts',
      label: t('home.chkAlerts'),
      status: h.alerts && !h.alerts.paused ? 'ok' : 'warn',
      detail: h.alerts ? `${h.alerts.paused ? t('alerts.paused') : t('alerts.active')} · ${t('alerts.queuedFmt', { n: h.alerts.pendingCount })}` : t('status.live'),
      onClick: () => { switchView('alerts'); switchAlertTab('queue'); },
    },
    {
      key: 'relay',
      label: t('home.chkRelay'),
      status: h.tunnel.status === 'active' ? 'ok' : (h.tunnel.mode === 'relay' ? 'warn' : 'off'),
      detail: h.tunnel.mode === 'relay'
        ? (h.tunnel.status === 'active' ? 'Permanent HTTPS' : t('home.chkRelayConnecting'))
        : (h.tunnel.status === 'active' ? 'HTTPS Active' : t('home.chkRelayOff')),
      onClick: () => { switchView('integrations'); document.querySelector('[data-integ-tab="webhooks"]')?.click(); },
    },
  ];
  if (Array.isArray(h.unmatchedYoutubeLevels) && h.unmatchedYoutubeLevels.length > 0) {
    checks.push({
      key: 'yt',
      label: t('home.chkYtTiers'),
      status: 'warn',
      detail: t('home.chkYtNeedMap', { n: h.unmatchedYoutubeLevels.length }),
      onClick: openYoutubeCatalogSettings,
    });
  }
  for (const c of checks) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'check-row';
    b.dataset.check = c.key;
    b.innerHTML = `<span class="check-left"><span class="check-dot ${c.status}"></span>${c.label}</span><span class="check-right">${c.detail}<span class="row-chev" aria-hidden="true">›</span></span>`;
    b.addEventListener('click', () => (c.onClick ? c.onClick() : switchView(c.goto)));
    list.append(b);
  }

  // Revenue Pulse
  $('homeActiveNet').textContent = fmtMoney(h.activeIncome.netAmount, cur);
  const activePayEl = $('homeActivePayout');
  if (activePayEl) {
    if (h.activeIncome?.payout) {
      activePayEl.textContent = `≈ ${fmtMoney(h.activeIncome.payout.netAmount, h.activeIncome.payout.currency)}`;
      activePayEl.hidden = false;
    } else {
      activePayEl.textContent = '';
      activePayEl.hidden = true;
    }
  }
  $('homeActiveSub').textContent = t('home.activeSubFmt', {
    gross: fmtMoney(h.activeIncome.grossAmount, cur),
    tx: h.activeIncome.txCount,
    pct: h.activeIncome.effectiveFeePct,
  });
  const prevPayEl = $('homePrevPayout');
  if (h.lastArchivedSession) {
    $('homePrevLabel').textContent = h.lastArchivedSession.label;
    $('homePrevNet').textContent = fmtMoney(h.lastArchivedSession.netAmount, cur);
    if (prevPayEl) {
      if (h.lastArchivedSession.payout) {
        prevPayEl.textContent = `≈ ${fmtMoney(h.lastArchivedSession.payout.netAmount, h.lastArchivedSession.payout.currency)}`;
        prevPayEl.hidden = false;
      } else {
        prevPayEl.textContent = '';
        prevPayEl.hidden = true;
      }
    }
  } else {
    $('homePrevLabel').textContent = t('home.noArchived');
    $('homePrevNet').textContent = '-';
    if (prevPayEl) {
      prevPayEl.textContent = '';
      prevPayEl.hidden = true;
    }
  }

  // Latest 4 activity cards
  const strip = $('homeActivityStrip');
  strip.replaceChildren();
  if (!h.recentDonations.length) {
    const empty = document.createElement('p');
    empty.className = 'helper-text';
    empty.style.gridColumn = '1 / -1';
    empty.textContent = t('home.noActivity');
    strip.append(empty);
    return;
  }
  for (const d of h.recentDonations.slice(0, 4)) {
    const card = document.createElement('div');
    card.className = 'act-pill-card';
    const left = document.createElement('div');
    const nameEl = document.createElement('strong');
    nameEl.textContent = d.gifterName;
    nameEl.style.fontSize = '13px';
    const metaEl = document.createElement('div');
    metaEl.className = 'helper-text';
    metaEl.textContent = `${d.provider} · ${fmtDateTime(d.appliedAtMs)}`;
    left.append(nameEl, metaEl);
    const durEl = document.createElement('span');
    durEl.className = 'text-accent font-mono';
    durEl.textContent = `+${fmtDuration(d.creditMs)}`;
    const amtEl = document.createElement('strong');
    amtEl.className = 'font-mono';
    amtEl.textContent = fmtMoney(d.grossAmount, cur);
    card.append(left, durEl, amtEl);
    strip.append(card);
  }
}

// -------------------------------------------------- Donations ---------------

function updateDonoPreviewPill() {
  const pill = $('donoPreviewPill');
  if (!pill) return;
  const src = $('donoSource')?.value || 'Manual';
  if (src === 'twitch_prime') { pill.textContent = 'Prime'; return; }
  if (src === 'yt_member' || src === 'yt_gift_member' || src === 'twitch_sub' || src === 'twitch_gift_sub' || src === 'yt_jewels' || src === 'twitch_bits') {
    pill.textContent = 'Auto';
    return;
  }
  const amt = Number($('donoAmount')?.value);
  const selCur = $('donoCurrency')?.value || getCurrency();
  const baseCur = getCurrency();
  if (!Number.isFinite(amt) || amt <= 0) { pill.textContent = '+00:00:00'; return; }
  let baseAmt = amt;
  if (selCur !== baseCur && bootData?.fx?.ratesPerUsd) {
    const r = bootData.fx.ratesPerUsd;
    const fromRate = Number(r[selCur]) || 0;
    const toRate = Number(r[baseCur]) || 0;
    if (fromRate > 0 && toRate > 0) baseAmt = (amt / fromRate) * toRate;
  }
  const tiers = draftRules?.tiers || rulesData?.tiers || [];
  const mode = draftRules?.mode || rulesData?.mode || 'threshold';
  const ms = computeSampleCreditMs(baseAmt, mode, tiers);
  pill.textContent = ms > 0 ? `+${fmtDuration(ms)}` : '+0s';
  const hint = $('donoModeHintText');
  if (hint) {
    const cutNote = src === 'SuperChat' ? 'YouTube 30% cut · ' : (src === 'Manual' ? '0% cut · ' : '');
    hint.textContent = `${cutNote}${mode === 'greedy' ? 'Stack multiples' : 'Threshold (highest tier)'}`;
  }
}

function syncDonoFormMode() {
  const src = $('donoSource').value;
  const isYtMem = src === 'yt_member' || src === 'yt_gift_member';
  const isTwSub = src === 'twitch_sub' || src === 'twitch_gift_sub';
  const isUnits = src === 'yt_jewels' || src === 'twitch_bits';
  const isPrime = src === 'twitch_prime';
  const isCash = !isYtMem && !isTwSub && !isUnits && !isPrime;

  $('donoCashWrap').hidden = !isCash;
  $('donoYtWrap').hidden = !isYtMem;
  $('donoYtQtyWrap').hidden = src !== 'yt_gift_member';
  $('donoTwWrap').hidden = !isTwSub;
  $('donoTwQtyWrap').hidden = src !== 'twitch_gift_sub';
  $('donoUnitsWrap').hidden = !isUnits;
  if (isUnits) $('donoUnitsLbl').textContent = src === 'yt_jewels' ? 'Jewels Count' : 'Bits Count';
  updateDonoPreviewPill();
}

async function loadDonations() {
  const r = await api('/api/donations');
  if (!r.ok) return;
  donations = r.data.donations || [];
  if (Array.isArray(r.data.unmatchedYoutubeLevels)) renderUnmatchedYoutubeUi(r.data.unmatchedYoutubeLevels);
  const s = r.data.stats;
  const cur = getCurrency();
  const mins = Math.floor((s.totalCreditMs || 0) / 60000);
  const addedTxt = `${Math.floor(mins / 60)}h ${mins % 60}m`;
  $('statGross').textContent = fmtMoney(s.totalGross, cur);
  $('statAdded').textContent = addedTxt;
  $('statCount').textContent = String(s.totalCount);
  $('donoChipGross').textContent = `Gross ${fmtMoney(s.totalGross, cur)}`;
  $('donoChipAdded').textContent = `Added ${addedTxt}`;
  $('obsPrevTot').textContent = `${(overlayCfg.totalName || 'Total Added').toUpperCase()} · ${addedTxt}`;
  updateDonoPreviewPill();
  renderDonationsTable();
}

function renderDonationsTable() {
  const cur = getCurrency();
  const q = $('donoSearch').value.trim().toLowerCase();
  const sort = $('donoSort').value;
  let rows = donations.filter((d) => !q || d.gifterName.toLowerCase().includes(q) || d.provider.toLowerCase().includes(q) || (d.originalCurrency || '').toLowerCase().includes(q));
  if (sort === 'oldest') rows = [...rows].sort((a, b) => a.appliedAtMs - b.appliedAtMs);
  else if (sort === 'highest') rows = [...rows].sort((a, b) => b.grossAmount - a.grossAmount);

  $('donoBulkBar').hidden = !donoSelectMode;
  $('donoSelColHead').hidden = !donoSelectMode;
  $('donoSelCount').textContent = `${donoSelected.size} selected`;
  $('donoDelSelBtn').disabled = donoSelected.size === 0;

  const tbody = $('donoBody');
  tbody.replaceChildren();
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="helper-text" style="text-align:center;padding:18px;">No donations recorded yet.</td></tr>';
    return;
  }
  for (const d of rows) {
    const tr = document.createElement('tr');
    const origSub = d.originalCurrency && d.originalCurrency !== cur && d.originalAmount
      ? `<span class="amt-sub">${d.originalAmount} ${d.originalCurrency}</span>` : '';
    const unmBadge = d.matchStatus === 'unmatched_fallback' && d.rawLevelName
      ? ` <button type="button" class="pill pill-warn" style="cursor:pointer;border:none;font-size:10.5px;" data-goto-yt-map="${escHtml(d.rawLevelName)}">Unmatched: "${escHtml(d.rawLevelName)}" → Fix</button>` : '';
    tr.innerHTML = `
      ${donoSelectMode ? `<td><input type="checkbox" data-sel-dono="${d.eventId}" ${donoSelected.has(d.eventId) ? 'checked' : ''} aria-label="Select ${d.gifterName}"></td>` : ''}
      <td>${fmtDateTime(d.appliedAtMs)}</td>
      <td><strong>${escHtml(d.gifterName)}</strong></td>
      <td><span class="text-muted-sm">${escHtml(d.provider)}${d.tierOrLevel ? ` · ${escHtml(d.tierOrLevel)}` : ''}</span>${unmBadge}</td>
      <td class="num">${fmtMoney(d.grossAmount, cur)}${origSub}</td>
      <td class="num text-accent">+${fmtDuration(d.creditMs)}</td>
      <td class="num"><button type="button" class="btn btn-link" style="color:var(--danger);" data-del-dono="${d.eventId}">Remove</button></td>
    `;
    tbody.append(tr);
  }
}

// -------------------------------------------------- Finance -----------------

function buildFinParams({ sessionOverride = null, ledgerFilters = false } = {}) {
  const sp = new URLSearchParams();
  sp.set('session', sessionOverride ?? finScope ?? 'current');
  if (ledgerFilters) {
    const q = $('finSearch').value.trim();
    if (q) sp.set('q', q);
    if ($('finLdChan').value && $('finLdChan').value !== 'all') sp.set('channel', $('finLdChan').value);
    if ($('finLdCur').value && $('finLdCur').value !== 'all') sp.set('currency', $('finLdCur').value);
    if ($('finFromDt').value) { const ms = Date.parse($('finFromDt').value); if (Number.isFinite(ms)) sp.set('fromMs', String(ms)); }
    if ($('finToDt').value) { const ms = Date.parse($('finToDt').value); if (Number.isFinite(ms)) sp.set('toMs', String(ms)); }
    const mg = Number($('finMinGross').value);
    if (Number.isFinite(mg) && mg > 0) sp.set('minGross', String(mg));
    if ($('finSort').value) sp.set('sort', $('finSort').value);
    if ($('finIncDel').checked) sp.set('includeDeleted', 'true');
  }
  return sp;
}

async function loadFinance() {
  const ovP = buildFinParams({ ledgerFilters: false });
  const ldSess = $('finLdSess').value || finScope || 'current';
  const ldP = buildFinParams({ sessionOverride: ldSess, ledgerFilters: true });
  const [ovRes, ldRes] = await Promise.all([
    api(`/api/finance/report?${ovP.toString()}`),
    ovP.toString() === ldP.toString() ? Promise.resolve(null) : api(`/api/finance/report?${ldP.toString()}`),
  ]);
  if (!ovRes.ok) return;
  const ov = ovRes.data;
  const ld = ldRes?.ok ? ldRes.data : ov;
  finData = { overview: ov, ledger: ld };

  // Populate Session Dropdowns
  for (const [sel, val] of [[$('finScopeSel'), finScope], [$('finLdSess'), ldSess]]) {
    sel.replaceChildren();
    sel.append(new Option(`Current: ${ov.activeSession.label} (Active)`, 'current'));
    sel.append(new Option('All-Time (All Sessions)', 'all'));
    for (const s of ov.sessions) {
      sel.append(new Option(`${s.label} (${fmtMoney(s.netAmount, ov.baseCurrency)})`, s.sessionId));
    }
    sel.value = val;
    if (!sel.value) sel.value = 'current';
  }

  // Populate channel selectors
  if ($('finLdChan').options.length === 0 && ov.config?.channels) {
    $('finLdChan').append(new Option('All Platforms', 'all'));
    for (const [k, ch] of Object.entries(ov.config.channels)) {
      $('finLdChan').append(new Option(ch.label, k));
      $('finSimChan').append(new Option(ch.label, k));
    }
    $('finSimChan').value = 'yt_superchat';
  }

  renderFinanceOverview(ov);
  renderFinanceLedger(ld);
  renderFinanceSessions(ov);
  renderFinanceFees(ov.config);
}

function pairMoney(baseAmt, payoutAmt, baseCur, payoutCur, neg = false) {
  const clean = (v) => (Math.abs(Number(v) || 0) < 0.0001 ? 0 : Number(v));
  const prefix = neg && clean(baseAmt) > 0 ? '-' : '';
  const payVal = payoutAmt !== null && payoutAmt !== undefined ? clean(payoutAmt) : null;
  const payPrefix = neg && payVal !== null && payVal > 0 ? '-' : '';
  if (!payoutCur || payVal === null) {
    return { main: `${prefix}${fmtMoney(clean(baseAmt), baseCur)}`, sub: '' };
  }
  if (finDisplayMode === 'payout') {
    return { main: `${payPrefix}${fmtMoney(payVal, payoutCur)}`, sub: `Base ${prefix}${fmtMoney(clean(baseAmt), baseCur)}` };
  }
  return { main: `${prefix}${fmtMoney(clean(baseAmt), baseCur)}`, sub: `≈ ${payPrefix}${fmtMoney(payVal, payoutCur)}` };
}

function renderFinanceOverview(ov) {
  const cur = ov.baseCurrency;
  const s = ov.summary;
  const sp = s.payout;
  const pCur = (ov.payoutCurrency && sp) ? ov.payoutCurrency : null;
  if (!pCur) finDisplayMode = 'base';

  const toggle = $('finPayoutToggle');
  if (toggle) {
    toggle.hidden = !pCur;
    if (pCur) {
      $('finCurModeBase').textContent = cur;
      $('finCurModePayout').textContent = pCur;
      $('finCurModeBase').classList.toggle('active', finDisplayMode === 'base');
      $('finCurModePayout').classList.toggle('active', finDisplayMode === 'payout');
    }
  }

  $('finScopeMeta').textContent = ov.scope.sessionId === 'all'
    ? `All ${ov.sessions.length} cycles combined`
    : (ov.scope.isActive
      ? (ov.scope.startedAtMs > 0 ? `Active · Started ${fmtDateTime(ov.scope.startedAtMs)}` : 'Active')
      : `Archived · ${fmtDateTime(ov.scope.startedAtMs)} → ${fmtDateTime(ov.scope.endedAtMs)}`);

  const setKpi = (valId, payId, baseAmt, payAmt, neg = false) => {
    const p = pairMoney(baseAmt, payAmt, cur, pCur, neg);
    $(valId).textContent = p.main;
    const payEl = $(payId);
    if (payEl) {
      payEl.textContent = p.sub;
      payEl.hidden = !p.sub;
    }
  };
  setKpi('finKpiGross', 'finKpiGrossPayout', s.grossAmount, sp?.grossAmount, false);
  $('finKpiGrossSub').textContent = `${s.txCount} tx · 100% gross`;
  setKpi('finKpiDeduct', 'finKpiDeductPayout', s.totalDeductions, sp?.totalDeductions, true);
  $('finKpiDeductSub').textContent = `${s.effectiveFeePct}% effective cut`;
  setKpi('finKpiNet', 'finKpiNetPayout', s.netAmount, sp?.netAmount, false);
  $('finKpiNetSub').textContent = `${s.takeHomePct}% take-home`;
  setKpi('finKpiAvg', 'finKpiAvgPayout', s.avgNet, sp?.avgNet, false);
  $('finKpiAvgSub').textContent = `Avg Gross ${pCur && finDisplayMode === 'payout' ? fmtMoney(sp.avgGross, pCur) : fmtMoney(s.avgGross, cur)}`;

  const hasCut = Number(s.effectiveFeePct) > 0;
  $('finCutBadge').hidden = !hasCut;
  if (hasCut) $('finCutBadge').textContent = `${s.effectiveFeePct}% cut`;
  const usePayout = Boolean(pCur && finDisplayMode === 'payout');
  const dCur = usePayout ? pCur : cur;
  const ds = usePayout ? sp : s;
  const fmtDeduct = (val) => {
    const n = Math.abs(Number(val) || 0) < 0.0001 ? 0 : Number(val);
    return n > 0 ? `-${fmtMoney(n, dCur)}` : fmtMoney(0, dCur);
  };
  const setDedRow = (id, val) => {
    const el = $(id);
    const n = Math.abs(Number(val) || 0) < 0.0001 ? 0 : Number(val);
    el.textContent = fmtDeduct(val);
    el.className = n > 0 ? 'text-neg font-mono' : 'font-mono';
  };
  setDedRow('finBrkPlat', ds.platformFee);
  setDedRow('finBrkPay', ds.paymentFee);
  setDedRow('finBrkFix', ds.fixedFee);
  setDedRow('finBrkTax', ds.taxReserve);
  $('finKpiDeduct').className = (Math.abs(Number(s.totalDeductions) || 0) > 0.0001) ? 'fin-kpi-val text-neg' : 'fin-kpi-val';
  const netPair = pairMoney(s.netAmount, sp?.netAmount, cur, pCur, false);
  $('finBrkNet').textContent = netPair.sub ? `${netPair.main} (${netPair.sub})` : netPair.main;

  const splitBar = document.querySelector('.fin-split-bar');
  if (splitBar) splitBar.hidden = !(Number(s.totalDeductions) > 0.0001);
  if (s.grossAmount > 0 && Number(s.totalDeductions) > 0.0001) {
    $('finBarNet').style.width = `${(s.netAmount / s.grossAmount) * 100}%`;
    $('finBarPlat').style.width = `${(s.platformFee / s.grossAmount) * 100}%`;
    $('finBarPay').style.width = `${((s.paymentFee + s.fixedFee) / s.grossAmount) * 100}%`;
    $('finBarTax').style.width = `${(s.taxReserve / s.grossAmount) * 100}%`;
  } else {
    $('finBarNet').style.width = '100%';
    $('finBarPlat').style.width = '0%';
    $('finBarPay').style.width = '0%';
    $('finBarTax').style.width = '0%';
  }

  const body = $('finChanBody');
  body.replaceChildren();
  if (!ov.byChannel.length) {
    body.innerHTML = '<tr><td colspan="5" class="helper-text" style="text-align:center;padding:18px;">No revenue recorded in this cycle yet.</td></tr>';
    return;
  }
  for (const ch of ov.byChannel) {
    const chGross = pairMoney(ch.grossAmount, ch.payout?.grossAmount, cur, pCur, false);
    const chDed = pairMoney(ch.totalDeductions, ch.payout?.totalDeductions, cur, pCur, true);
    const chNet = pairMoney(ch.netAmount, ch.payout?.netAmount, cur, pCur, false);
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><strong>${ch.channelLabel}</strong><span class="amt-sub">${ch.platformFeePct}% plat · ${ch.paymentFeePct}% pay</span></td>
      <td class="num">${ch.txCount}</td>
      <td class="num">${chGross.main}</td>
      <td class="num${Math.abs(Number(ch.totalDeductions) || 0) > 0.0001 ? ' text-neg' : ''}">${chDed.main}<span class="amt-sub">${ch.effectiveFeePct}%</span></td>
      <td class="num"><strong>${chNet.main}</strong>${chNet.sub ? `<span class="amt-sub">${chNet.sub}</span>` : ''}</td>
    `;
    body.append(tr);
  }
}

function renderFinanceLedger(ld) {
  const cur = ld.baseCurrency;
  const s = ld.summary;
  const sp = s.payout;
  const pCur = (ld.payoutCurrency && sp) ? ld.payoutCurrency : null;
  const sumGross = pairMoney(s.grossAmount, sp?.grossAmount, cur, pCur, false);
  const sumDed = pairMoney(s.totalDeductions, sp?.totalDeductions, cur, pCur, true);
  const sumNet = pairMoney(s.netAmount, sp?.netAmount, cur, pCur, false);
  $('finLdSum').innerHTML = `<span>Showing ${ld.transactions.length} of ${ld.totalMatched} (${ld.scope.label})</span><span>Gross ${sumGross.main} · Cut ${sumDed.main} (${s.effectiveFeePct}%) · Net ${sumNet.main}${sumNet.sub ? ` (${sumNet.sub})` : ''}</span>`;
  const body = $('finLdBody');
  body.replaceChildren();
  if (!ld.transactions.length) {
    body.innerHTML = '<tr><td colspan="7" class="helper-text" style="text-align:center;padding:18px;">No matching transactions.</td></tr>';
    return;
  }
  for (const tx of ld.transactions) {
    const tr = document.createElement('tr');
    tr.dataset.click = '1';
    tr.dataset.txId = tx.eventId;
    const orig = tx.originalCurrency !== cur ? `<span class="amt-sub">${tx.originalAmount} ${tx.originalCurrency}</span>` : '';
    const txGross = pairMoney(tx.grossAmount, tx.payoutGrossAmount, cur, pCur, false);
    const txDed = pairMoney(tx.totalDeductions, tx.payoutDeductions, cur, pCur, true);
    const txNet = pairMoney(tx.netAmount, tx.payoutNetAmount, cur, pCur, false);
    tr.innerHTML = `
      <td>${fmtDateTime(tx.appliedAtMs)}<span class="amt-sub">${tx.sessionLabel}</span></td>
      <td><strong>${tx.gifterName}</strong><span class="amt-sub" style="font-family:var(--font-mono);">${tx.eventId}</span></td>
      <td><span class="pill">${tx.channelLabel}</span></td>
      <td class="num">${txGross.main}${orig}</td>
      <td class="num text-neg">${txDed.main}<span class="amt-sub">${tx.effectiveFeePct}%</span></td>
      <td class="num"><strong>${txNet.main}</strong>${txNet.sub ? `<span class="amt-sub">${txNet.sub}</span>` : ''}</td>
      <td class="num"><button type="button" class="btn btn-link" data-inspect-tx="${tx.eventId}">Inspect</button></td>
    `;
    body.append(tr);
  }
}

function renderFinanceSessions(ov) {
  const cur = ov.baseCurrency;
  const pCur = (ov.payoutCurrency && ov.summary?.payout) ? ov.payoutCurrency : null;
  $('finSessCount').textContent = `${ov.sessions.length} session${ov.sessions.length === 1 ? '' : 's'}`;
  const list = $('finSessList');
  list.replaceChildren();
  for (const s of ov.sessions) {
    const sGross = pairMoney(s.grossAmount, s.payout?.grossAmount, cur, pCur, false);
    const sDed = pairMoney(s.totalDeductions, s.payout?.totalDeductions, cur, pCur, true);
    const sNet = pairMoney(s.netAmount, s.payout?.netAmount, cur, pCur, false);
    const card = document.createElement('div');
    card.className = 'card';
    card.style.padding = '12px 14px';
    card.style.borderColor = s.isActive ? 'var(--accent)' : 'var(--border-soft)';
    card.innerHTML = `
      <div class="card-head" style="margin-bottom:8px;">
        <div><strong>${s.label}</strong><div class="helper-text">${s.isActive ? `Active · Started ${fmtDateTime(s.startedAtMs)}` : `${fmtDateTime(s.startedAtMs)} → ${fmtDateTime(s.endedAtMs)}`}</div></div>
        <span class="pill ${s.isActive ? 'pill-ok' : ''}">${s.isActive ? 'Active' : 'Archived'}</span>
      </div>
      <div class="row-3" style="margin-bottom:8px;font-family:var(--font-mono);font-size:12.5px;">
        <div><span class="amt-sub">Gross</span><strong>${sGross.main}</strong></div>
        <div><span class="amt-sub">Deductions</span><strong class="text-neg">${sDed.main}</strong></div>
        <div><span class="amt-sub">Net (${s.txCount} tx)</span><strong>${sNet.main}</strong>${sNet.sub ? `<span class="amt-sub">${sNet.sub}</span>` : ''}</div>
      </div>
      <div class="btn-row">
        <button type="button" class="btn btn-sm" data-open-sess="${s.sessionId}">Open in Ledger</button>
        <button type="button" class="btn btn-sm" data-exp-sess="${s.sessionId}">Export</button>
      </div>
    `;
    list.append(card);
  }
}

function renderFinanceFees(cfg) {
  if (!cfg) return;
  $('finTaxPct').value = String(cfg.taxReservePct ?? 0);
  $('finTaxBasis').value = cfg.taxBasis || 'after_fees';
  const box = $('finFeeMatrix');
  box.replaceChildren();
  for (const [k, ch] of Object.entries(cfg.channels || {})) {
    const row = document.createElement('div');
    row.className = 'fee-matrix-row';
    row.innerHTML = `
      <strong style="font-size:12.5px;">${ch.label}</strong>
      <input type="number" min="0" max="100" step="0.1" value="${ch.platformFeePct}" data-fk="${k}" data-ff="platformFeePct" aria-label="${ch.label} platform fee percent">
      <input type="number" min="0" max="100" step="0.1" value="${ch.paymentFeePct}" data-fk="${k}" data-ff="paymentFeePct" aria-label="${ch.label} payment fee percent">
      <input type="number" min="0" step="any" value="${ch.fixedFee}" data-fk="${k}" data-ff="fixedFee" aria-label="${ch.label} fixed fee">
    `;
    box.append(row);
  }
  updateFinFormulaSim();
}

function readFinFeeControls() {
  const channels = {};
  $('finFeeMatrix').querySelectorAll('input[data-fk]').forEach((inp) => {
    const k = inp.dataset.fk;
    if (!channels[k]) channels[k] = {};
    channels[k][inp.dataset.ff] = Number(inp.value) || 0;
  });
  return {
    taxReservePct: Number($('finTaxPct').value) || 0,
    taxBasis: $('finTaxBasis').value,
    channels,
  };
}

function updateFinFormulaSim() {
  const cfg = readFinFeeControls();
  const cur = getCurrency();
  const ch = cfg.channels[$('finSimChan').value] || { platformFeePct: 0, paymentFeePct: 0, fixedFee: 0 };
  const gross = Math.max(0, Number($('finSimAmt').value) || 0);
  const plat = gross * (ch.platformFeePct / 100);
  const pay = gross * (ch.paymentFeePct / 100);
  const fix = gross > 0 ? Math.min(gross, ch.fixedFee) : 0;
  const pre = Math.min(gross, plat + pay + fix);
  const tax = (cfg.taxBasis === 'gross' ? gross : Math.max(0, gross - pre)) * (cfg.taxReservePct / 100);
  const tot = Math.min(gross, pre + tax);
  const net = Math.max(0, gross - tot);
  $('finFormulaBox').textContent = `Gross ${fmtMoney(gross, cur)}\n− Platform ${fmtMoney(plat, cur)} (${ch.platformFeePct}%)\n− Pay ${fmtMoney(pay + fix, cur)}\n− Tax ${fmtMoney(tax, cur)} (${cfg.taxReservePct}%)\n= Net ${fmtMoney(net, cur)}`;
}

function openTxInspector(eventId) {
  const list = finData?.ledger?.transactions || [];
  const tx = list.find((x) => x.eventId === eventId);
  if (!tx) return;
  finInspectEventId = tx.eventId;
  const cur = tx.baseCurrency || getCurrency();
  $('finDetContent').innerHTML = `
    <div class="row-2" style="font-size:12.5px;">
      <div><span class="amt-sub">Date &amp; Time</span><strong>${fmtDateTime(tx.appliedAtMs, { full: true })}</strong></div>
      <div><span class="amt-sub">Session</span><strong>${tx.sessionLabel}</strong></div>
      <div><span class="amt-sub">Donor</span><strong>${tx.gifterName}</strong></div>
      <div><span class="amt-sub">Platform</span><strong>${tx.channelLabel}</strong></div>
      <div><span class="amt-sub">Event ID</span><strong style="font-family:var(--font-mono);font-size:11.5px;">${tx.eventId}</strong></div>
      <div><span class="amt-sub">Original</span><strong>${tx.originalAmount} ${tx.originalCurrency}</strong></div>
    </div>
    <div class="mono-box">
      <div class="fin-deduct-row"><span>Gross</span><strong>${fmtMoney(tx.grossAmount, cur)}</strong></div>
      <div class="fin-deduct-row"><span>Platform Cut (${tx.platformFeePct}%)</span><span class="text-neg">-${fmtMoney(tx.platformFee, cur)}</span></div>
      <div class="fin-deduct-row"><span>Payment Fee (${tx.paymentFeePct}%)</span><span class="text-neg">-${fmtMoney(tx.paymentFee, cur)}</span></div>
      <div class="fin-deduct-row"><span>Fixed Fee</span><span class="text-neg">-${fmtMoney(tx.fixedFee, cur)}</span></div>
      <div class="fin-deduct-row"><span>Tax Reserve (${tx.taxReservePct}%)</span><span class="text-neg">-${fmtMoney(tx.taxReserve, cur)}</span></div>
      <div class="fin-deduct-row is-tot"><span>Net Take-Home</span><strong>${fmtMoney(tx.netAmount, cur)}</strong></div>
      ${tx.payoutCurrency && tx.payoutNetAmount !== null ? `<div class="fin-deduct-row"><span>Estimated Payout (${tx.payoutCurrency})</span><strong>≈ ${fmtMoney(tx.payoutNetAmount, tx.payoutCurrency)}</strong></div>` : ''}
      <div style="margin-top:6px;font-size:11px;color:var(--muted);">${tx.formulaText}</div>
    </div>
  `;
  $('finDetailDialog').showModal();
}

async function doFinanceExport(fmt) {
  const sp = buildFinParams({
    sessionOverride: finExportScopeOverride ?? (finExportFromLedger ? ($('finLdSess').value || finScope) : finScope),
    ledgerFilters: finExportFromLedger,
  });
  sp.set('format', fmt);
  const res = await fetch(`/api/finance/export?${sp.toString()}`);
  if (!res.ok) { showToast(`Export failed (${res.status})`); return; }
  if (fmt === 'html') {
    const html = await res.text();
    const u = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
    window.open(u, '_blank', 'noopener');
    showToast('Opened printable Financial Statement');
    return;
  }
  const blob = await res.blob();
  const m = (res.headers.get('content-disposition') || '').match(/filename="([^"]+)"/);
  const fn = m ? m[1] : `stream-finance.${fmt}`;
  const u = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = u; a.download = fn; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 8000);
  showToast(`Exported ${fn}`);
}

// -------------------------------------------------- Rules & Settings --------

async function loadRules() {
  const r = await api('/api/rules');
  if (!r.ok) return;
  rulesData = r.data;
  draftRules = structuredClone(r.data);
  if (Array.isArray(r.data.unmatchedYoutubeLevels)) {
    renderUnmatchedYoutubeUi(r.data.unmatchedYoutubeLevels);
  }
  renderRulesUi();
  renderCatalogsUi();
}

function openYoutubeCatalogSettings() {
  switchView('settings');
  document.querySelector('[data-set-tab="youtube"]')?.click();
  loadRules();
}

function renderUnmatchedYoutubeUi(list = unmatchedYoutubeLevels) {
  unmatchedYoutubeLevels = Array.isArray(list) ? list : [];
  const count = unmatchedYoutubeLevels.length;

  const tabBadge = $('ytTabBadge');
  if (tabBadge) {
    tabBadge.hidden = count === 0;
    tabBadge.textContent = String(count);
  }

  for (const bannerId of ['homeYtAlert', 'donoYtAlert']) {
    const el = $(bannerId);
    if (!el) continue;
    if (count === 0) {
      el.hidden = true;
      el.replaceChildren();
    } else {
      el.hidden = false;
      const sample = unmatchedYoutubeLevels.slice(0, 2).map((u) => `"${u.rawLevelName}"`).join(', ');
      const extra = count > 2 ? ` +${count - 2} more` : '';
      el.innerHTML = `
        <div>
          <strong>${count} YouTube Membership ${count === 1 ? 'level' : 'levels'} auto-detected (${escHtml(sample)}${extra})</strong>
          <span>Temporarily using Default tier so zero events were dropped. Map or create ${count === 1 ? 'it' : 'them'} in 1 click.</span>
        </div>
        <button type="button" class="btn btn-primary btn-pill btn-sm" data-open-yt-catalog>Map in 1 Click →</button>
      `;
    }
  }

  const card = $('ytDiscoveredCard');
  const box = $('ytDiscoveredList');
  if (!card || !box) return;
  card.hidden = count === 0;
  box.replaceChildren();
  if (count === 0) return;

  const levels = draftRules?.eventRules?.ytLevels || [];
  const cur = draftRules?.baseCurrency || getCurrency();
  for (const u of unmatchedYoutubeLevels) {
    const row = document.createElement('div');
    row.className = 'yt-disc-row';
    const opts = levels.map((l) => `<option value="${escHtml(l.id)}">${escHtml(l.name)} (${fmtMoney(l.price, cur)})</option>`).join('');
    const matchedHint = u.alreadyMatchedLevel
      ? `<span class="pill pill-ok">Now matches "${escHtml(u.alreadyMatchedLevel.name)}"</span>`
      : '';
    row.innerHTML = `
      <div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <strong style="font-size:13.5px;">"${escHtml(u.rawLevelName)}"</strong>
          <span class="pill pill-warn">${u.eventCount} ${u.eventCount === 1 ? 'event' : 'events'} (${u.totalUnits}×)</span>
          ${matchedHint}
        </div>
        <div class="helper-text" style="margin-top:2px;">Temporarily credited as <strong>${escHtml(u.fallbackLevelName)}</strong> · Applied ${fmtMoney(u.totalAppliedGross, cur)} (+${fmtDuration(u.totalAppliedCreditMs)})</div>
      </div>
      <div class="yt-disc-actions">
        ${u.alreadyMatchedLevel
          ? `<button type="button" class="btn btn-primary btn-pill btn-sm" data-yt-disc-retro="${escHtml(u.rawLevelName)}">Update Past Events</button>`
          : `<select class="scope-pill-select" style="height:30px;font-size:12px;" aria-label="Target YouTube tier for ${escHtml(u.rawLevelName)}" data-yt-disc-sel="${escHtml(u.rawLevelName)}">${opts}</select>
             <button type="button" class="btn btn-primary btn-pill btn-sm" data-yt-disc-link="${escHtml(u.rawLevelName)}">Link as Alias</button>
             <button type="button" class="btn btn-dark btn-pill btn-sm" data-yt-disc-create="${escHtml(u.rawLevelName)}">Create Tier…</button>`}
        <button type="button" class="btn btn-link btn-sm" data-yt-disc-dismiss="${escHtml(u.rawLevelName)}">Keep Default</button>
      </div>
    `;
    box.append(row);
  }
}

async function resolveYoutubeLevelAction(payload) {
  const r = await api('/api/rules/youtube-resolve', { method: 'POST', body: payload });
  if (!r.ok) {
    showToast(`Could not update level: ${r.data?.error || r.status}`);
    return false;
  }
  if (r.data.rules) {
    rulesData = r.data.rules;
    draftRules = structuredClone(r.data.rules);
    renderRulesUi();
    renderCatalogsUi();
  }
  if (Array.isArray(r.data.unmatched)) {
    renderUnmatchedYoutubeUi(r.data.unmatched);
  }
  await Promise.all([link?.refresh(), loadDonations(), loadHome(), loadFinance()]);
  const parts = [];
  if (r.data.updatedEvents > 0) parts.push(`${r.data.updatedEvents} ${r.data.updatedEvents === 1 ? 'event' : 'events'} updated`);
  if (r.data.timerAppliedMs > 0) parts.push(`+${fmtDuration(r.data.timerAppliedMs)} added to timer`);
  const suffix = parts.length ? ` (${parts.join(', ')})` : '';
  const actTxt = payload.action === 'dismiss'
    ? `Kept "${payload.rawLevelName}" as Default`
    : (payload.action === 'create_level' ? `Created tier "${payload.rawLevelName}"${suffix}` : `Linked "${payload.rawLevelName}"${suffix}`);
  showToast(actTxt, 5500);
  return true;
}

function computeSampleCreditMs(amount, mode, tiers) {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0 || !Array.isArray(tiers) || tiers.length === 0) return 0;
  const sorted = [...tiers].sort((a, b) => b.minimumAmount - a.minimumAmount);
  if (mode === 'greedy') {
    let remCents = Math.round(amt * 100);
    let total = 0;
    for (const ti of sorted) {
      const minCents = Math.round(ti.minimumAmount * 100);
      if (minCents > 0 && remCents >= minCents) {
        const cnt = Math.floor(remCents / minCents);
        total += cnt * ti.creditMs;
        remCents -= cnt * minCents;
      }
    }
    return total;
  }
  for (const ti of sorted) {
    if (amt + 1e-9 >= ti.minimumAmount) return ti.creditMs;
  }
  return 0;
}

function renderRulesModePreview() {
  const box = $('rulesModePreview');
  if (!box || !draftRules) return;
  const cur = draftRules.baseCurrency || getCurrency();
  const tiers = draftRules.tiers || [];
  if (tiers.length === 0) {
    box.textContent = 'Add at least one tier to preview how donations add time.';
    return;
  }
  const lowest = [...tiers].sort((a, b) => a.minimumAmount - b.minimumAmount)[0];
  const sampleAmt = lowest.minimumAmount * 5;
  const curMode = $('rulesMode').value;
  const curMs = computeSampleCreditMs(sampleAmt, curMode, tiers);
  const stackMs = computeSampleCreditMs(sampleAmt, 'greedy', tiers);
  if (curMode === 'threshold' && stackMs > curMs) {
    box.innerHTML = `<strong>Live example:</strong> A <strong>${fmtMoney(sampleAmt, cur)}</strong> gift adds <strong class="text-accent">+${fmtDuration(curMs)}</strong> (single tier only). Switch to <strong>Stack Multiples</strong> for <strong>+${fmtDuration(stackMs)}</strong>.`;
  } else if (curMode === 'greedy') {
    box.innerHTML = `<strong>Live example:</strong> A <strong>${fmtMoney(sampleAmt, cur)}</strong> gift adds <strong class="text-accent">+${fmtDuration(curMs)}</strong> (stacks multiples automatically).`;
  } else {
    box.innerHTML = `<strong>Live example:</strong> A <strong>${fmtMoney(sampleAmt, cur)}</strong> gift adds <strong class="text-accent">+${fmtDuration(curMs)}</strong>.`;
  }
}

const savedPillTimers = new Map();
function flashSavedPill(idOrEl, state) {
  const el = typeof idOrEl === 'string' ? $(idOrEl) : idOrEl;
  if (!el) return;
  const key = el.id || el;
  if (savedPillTimers.has(key)) {
    clearTimeout(savedPillTimers.get(key));
    savedPillTimers.delete(key);
  }
  if (state === 'saving') {
    el.hidden = false;
    el.className = 'pill';
    el.textContent = 'Saving…';
  } else if (state === 'saved') {
    el.hidden = false;
    el.className = 'pill pill-ok';
    el.textContent = 'Saved';
    savedPillTimers.set(key, setTimeout(() => {
      el.hidden = true;
      savedPillTimers.delete(key);
    }, 2200));
  } else {
    el.hidden = true;
  }
}

function setRulesAutoSavedState(state) {
  for (const id of ['rulesAutoSavedPill', 'triggersAutoSavedPill']) {
    flashSavedPill(id, state);
  }
}

function renderRulesUi() {
  if (!draftRules) return;
  const cur = draftRules.baseCurrency || getCurrency();
  $('rulesCurBadge').textContent = `${cur} · Change`;
  $('newTierMinLbl').textContent = `Minimum Gift (${cur})`;
  $('rulesMode').value = draftRules.mode;
  renderRulesModePreview();
  updateDonoPreviewPill();
  const list = $('rulesTierList');
  list.replaceChildren();
  for (const ti of draftRules.tiers) {
    const row = document.createElement('div');
    row.className = 'fin-deduct-row';
    row.style.padding = '7px 10px';
    row.style.borderRadius = '10px';
    row.style.background = 'var(--surface)';
    row.innerHTML = `<span><strong>${fmtMoney(ti.minimumAmount, cur)}</strong> → <span class="text-accent">+${fmtDuration(ti.creditMs)}</span></span><button type="button" class="btn btn-link" style="color:var(--danger);" data-rm-tier="${ti.minimumAmount}">Remove</button>`;
    list.append(row);
  }

  const tr = draftRules.eventRules.timerTriggers;
  $('trCashTips').checked = tr.cashTips !== false;
  $('trYtSc').checked = tr.ytSuperchat !== false;
  $('trYtMem').checked = tr.ytMember !== false;
  $('trYtGift').checked = tr.ytGiftMember !== false;
  $('trYtJewels').checked = tr.ytJewels !== false;
  $('trTwSub').checked = tr.twitchSub !== false;
  $('trTwPrime').checked = tr.twitchPrime !== false;
  $('trTwGift').checked = tr.twitchGiftSub !== false;
  $('trTwBits').checked = tr.twitchBits !== false;

  const summaryEl = $('timerRulesSummary');
  if (summaryEl) {
    const trigKeys = ['cashTips', 'ytSuperchat', 'ytMember', 'ytGiftMember', 'ytJewels', 'twitchSub', 'twitchPrime', 'twitchGiftSub', 'twitchBits'];
    const onCount = trigKeys.filter((k) => tr[k] !== false).length;
    const tCount = Array.isArray(draftRules.tiers) ? draftRules.tiers.length : 0;
    summaryEl.textContent = `${tCount} ${t(tCount === 1 ? 'timer.tierUnit' : 'timer.tiersUnit', 'tiers')} · ${onCount}/${trigKeys.length} ${t('timer.triggersUnit', 'triggers')}`;
  }
}

function renderCatalogsUi() {
  if (!draftRules) return;
  const cur = draftRules.baseCurrency || getCurrency();
  $('ytNewPriceLbl').textContent = `Price (${cur})`;
  const ytBox = $('ytLevelsList');
  ytBox.replaceChildren();
  $('donoYtLevel').replaceChildren();
  const hints = $('simSlLevelHints');
  if (hints) hints.replaceChildren();

  const totalLevels = draftRules.eventRules.ytLevels.length;
  for (let idx = 0; idx < totalLevels; idx += 1) {
    const l = draftRules.eventRules.ytLevels[idx];
    $('donoYtLevel').append(new Option(`${l.name} (${fmtMoney(l.price, cur)})`, l.name));
    if (hints) hints.append(new Option(l.name));

    const aliases = Array.isArray(l.aliases) ? l.aliases : [];
    const aliasChips = aliases.map((a) => `
      <span class="yt-alias-chip">
        <span>alias: ${escHtml(a)}</span>
        <button type="button" title="Remove alias" aria-label="Remove alias ${escHtml(a)}" data-yt-idx="${idx}" data-rm-yt-alias="${escHtml(a)}">&times;</button>
      </span>
    `).join('');

    const card = document.createElement('div');
    card.className = 'yt-level-card';
    card.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
        <input type="text" class="yt-level-name-in flex-1" value="${escHtml(l.name)}" maxlength="60" aria-label="YouTube level name" data-yt-idx="${idx}" data-yt-f="name">
        <div class="yt-level-actions">
          ${l.isDefault ? '<span class="pill pill-accent">Default</span>' : `<button type="button" class="btn btn-pill btn-sm" data-yt-default="${idx}">Set Default</button>`}
          ${totalLevels > 1 ? `<button type="button" class="btn btn-link text-danger" data-rm-yt="${escHtml(l.name)}">Remove</button>` : ''}
        </div>
      </div>
      <div class="row-3">
        <label class="field">Price (${cur})<input type="number" min="0" step="any" value="${l.price}" data-yt-idx="${idx}" data-yt-f="price"></label>
        <label class="field">Credit Mode
          <select data-yt-idx="${idx}" data-yt-f="creditMode">
            <option value="fixed_time" ${l.creditMode === 'fixed_time' ? 'selected' : ''}>Fixed Minutes</option>
            <option value="follow_tiers" ${l.creditMode === 'follow_tiers' ? 'selected' : ''}>Follow Tiers</option>
          </select>
        </label>
        <label class="field">Minutes<input type="number" min="0" value="${Math.round(l.fixedMs / 60000)}" data-yt-idx="${idx}" data-yt-f="min" ${l.creditMode === 'follow_tiers' ? 'disabled' : ''}></label>
      </div>
      ${aliasChips ? `<div class="yt-alias-row">${aliasChips}</div>` : ''}
    `;
    ytBox.append(card);
  }

  const twBox = $('twTierMatrix');
  twBox.replaceChildren();
  for (const k of ['prime', '1000', '2000', '3000']) {
    const tTier = draftRules.eventRules.twitchTiers[k];
    const row = document.createElement('div');
    row.className = 'row-3';
    row.style.alignItems = 'end';
    row.innerHTML = `
      <label class="field">${tTier.label} Price (${cur})<input type="number" step="any" value="${tTier.price}" data-twk="${k}" data-twf="price"></label>
      <label class="field">Credit Mode<select data-twk="${k}" data-twf="creditMode"><option value="fixed_time" ${tTier.creditMode === 'fixed_time' ? 'selected' : ''}>Fixed Minutes</option><option value="follow_tiers" ${tTier.creditMode === 'follow_tiers' ? 'selected' : ''}>Follow Tiers</option></select></label>
      <label class="field">Minutes<input type="number" min="0" value="${Math.round(tTier.fixedMs / 60000)}" data-twk="${k}" data-twf="min"></label>
    `;
    twBox.append(row);
  }
}

async function saveRulesToServer(toastMsg = 'Saved rules', silent = false) {
  if (!draftRules) return;
  if (rulesSaveTimer) { clearTimeout(rulesSaveTimer); rulesSaveTimer = null; }
  setRulesAutoSavedState('saving');
  draftRules.mode = $('rulesMode').value;
  draftRules.eventRules.timerTriggers = {
    cashTips: $('trCashTips').checked,
    ytSuperchat: $('trYtSc').checked,
    ytMember: $('trYtMem').checked,
    ytGiftMember: $('trYtGift').checked,
    ytJewels: $('trYtJewels').checked,
    twitchSub: $('trTwSub').checked,
    twitchPrime: $('trTwPrime').checked,
    twitchGiftSub: $('trTwGift').checked,
    twitchBits: $('trTwBits').checked,
  };
  $('twTierMatrix').querySelectorAll('[data-twk]').forEach((c) => {
    const k = c.dataset.twk;
    const f = c.dataset.twf;
    if (f === 'price') draftRules.eventRules.twitchTiers[k].price = Number(c.value) || 0;
    else if (f === 'creditMode') draftRules.eventRules.twitchTiers[k].creditMode = c.value;
    else if (f === 'min') draftRules.eventRules.twitchTiers[k].fixedMs = Math.max(0, Math.round(Number(c.value) || 0)) * 60000;
  });
  $('ytLevelsList').querySelectorAll('[data-yt-idx][data-yt-f]').forEach((c) => {
    const idx = Number(c.dataset.ytIdx);
    const lvl = draftRules.eventRules.ytLevels[idx];
    if (!lvl) return;
    const f = c.dataset.ytF;
    if (f === 'name' && c.value.trim()) lvl.name = c.value.trim().slice(0, 60);
    else if (f === 'price') lvl.price = Math.max(0, Number(c.value) || 0);
    else if (f === 'creditMode') lvl.creditMode = c.value === 'follow_tiers' ? 'follow_tiers' : 'fixed_time';
    else if (f === 'min') lvl.fixedMs = Math.max(0, Math.round(Number(c.value) || 0)) * 60000;
  });
  const r = await api('/api/rules', { method: 'PUT', body: draftRules });
  if (r.ok) {
    rulesData = r.data;
    draftRules = structuredClone(r.data);
    if (Array.isArray(r.data.unmatchedYoutubeLevels)) {
      renderUnmatchedYoutubeUi(r.data.unmatchedYoutubeLevels);
    }
    renderRulesUi();
    renderCatalogsUi();
    setRulesAutoSavedState('saved');
    if (!silent && toastMsg) showToast(toastMsg);
  }
}

function scheduleRulesAutoSave(toastMsg = '') {
  if (rulesSaveTimer) clearTimeout(rulesSaveTimer);
  rulesSaveTimer = setTimeout(() => {
    rulesSaveTimer = null;
    saveRulesToServer(toastMsg, !toastMsg);
  }, 450);
}

// -------------------------------------------------- OBS Overlay -------------

function buildObsUrl(masked = true) {
  if (!activeProfile) return '';
  const tok = masked ? '••••••••' : encodeURIComponent(activeProfile.readToken);
  const qs = [`profile=${encodeURIComponent(activeProfile.id)}`, `token=${tok}`];
  return `${window.location.origin}/source?${qs.join('&')}`;
}

function readOverlayFormBody() {
  const rawOp = Number($('ovOpacity').value);
  const opacity = Number.isFinite(rawOp) ? Math.min(100, Math.max(0, Math.round(rawOp))) : 92;
  return {
    timerName: $('ovTimerName').value,
    totalName: $('ovTotalName').value,
    bgMode: $('ovBg').value,
    position: $('ovPos').value,
    fontSize: Number($('ovSize').value) || 38,
    opacity,
    showTotal: $('ovShowTotal').checked,
    popup: $('ovPopup').checked,
  };
}

function setOverlaySaveBadge(state) {
  flashSavedPill('ovSaveStatus', state);
}

async function flushOverlaySave({ showNotice = false } = {}) {
  if (overlaySaveTimer) { clearTimeout(overlaySaveTimer); overlaySaveTimer = null; }
  const body = readOverlayFormBody();
  setOverlaySaveBadge('saving');
  const r = await api('/api/overlay-config', { method: 'PUT', body });
  if (r.ok) {
    overlayCfg = { ...overlayCfg, ...r.data };
    overlayDirty = false;
    applyObsPreview();
    setOverlaySaveBadge('saved');
    if (showNotice) showToast('Saved OBS overlay style');
  }
}

function scheduleOverlayAutoSave() {
  overlayDirty = true;
  setOverlaySaveBadge('saving');
  if (overlaySaveTimer) clearTimeout(overlaySaveTimer);
  overlaySaveTimer = setTimeout(() => {
    overlaySaveTimer = null;
    flushOverlaySave({ showNotice: false });
  }, 450);
}

async function flushAllPendingSaves() {
  if (overlayDirty || overlaySaveTimer) {
    await flushOverlaySave({ showNotice: false });
  }
  if (clockOverlayDirty || clockOverlaySaveTimer) {
    await flushClockOverlaySave({ showNotice: false });
  }
  if (rulesSaveTimer) {
    await saveRulesToServer('', true);
  }
  if (goalSaveTimer) {
    clearTimeout(goalSaveTimer);
    goalSaveTimer = null;
  }
  await api('/api/app/flush', { method: 'POST' }).catch(() => {});
}

function syncOverlayControls() {
  $('ovTimerName').value = overlayCfg.timerName || 'Stream Timer';
  $('ovTotalName').value = overlayCfg.totalName || 'Total Added';
  $('ovBg').value = overlayCfg.bgMode || 'dark';
  $('ovPos').value = overlayCfg.position || 'bottom-left';
  $('ovSize').value = String(overlayCfg.fontSize || 38);
  $('ovOpacity').value = String(overlayCfg.opacity ?? 92);
  $('ovShowTotal').checked = overlayCfg.showTotal !== false;
  $('ovPopup').checked = overlayCfg.popup !== false;
  applyObsPreview();
}

function applyObsPreview() {
  const lblTxt = ($('ovTimerName').value || overlayCfg.timerName || 'Stream Timer').toUpperCase();
  const heroLbl = $('timerHeroLabel');
  if (heroLbl) heroLbl.textContent = overlayCfg.rushOn ? 'BILLING RUSH' : lblTxt;
  $('obsStage').dataset.bg = $('ovBg').value;
  $('obsPrevRush').hidden = !overlayCfg.rushOn;
  $('obsPrevLbl').textContent = lblTxt;
  $('obsPrevTot').hidden = !$('ovShowTotal').checked;
  const rawOp = Number($('ovOpacity').value);
  const op = Number.isFinite(rawOp) ? Math.min(100, Math.max(0, Math.round(rawOp))) : 92;
  if (op === 0) {
    $('obsPreviewCard').style.backgroundColor = 'transparent';
    $('obsPreviewCard').style.borderColor = 'transparent';
    $('obsPreviewCard').style.boxShadow = 'none';
  } else {
    $('obsPreviewCard').style.backgroundColor = `rgba(29,29,31,${(op / 100).toFixed(2)})`;
    $('obsPreviewCard').style.borderColor = '';
    $('obsPreviewCard').style.boxShadow = '';
  }
  $('obsUrlBox').textContent = buildObsUrl(!obsRevealed);
  $('obsUrlBox').classList.toggle('is-revealed', obsRevealed);
  $('obsRevealBtn').textContent = obsRevealed ? 'Hide URL' : 'Show Full URL';
}

async function loadOverlay() {
  const r = await api('/api/overlay-config');
  if (r.ok) {
    overlayCfg = { ...overlayCfg, ...r.data };
    if (!overlayDirty) syncOverlayControls();
    else applyObsPreview();
    if (!clockOverlayDirty) syncClockOverlayControls();
    else applyClockObsPreview();
  }
}

// -------------------------------------------------- Clock Overlay -----------

const CLOCK_PRESET_TZS = new Set([
  'auto', 'Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura', 'Asia/Singapore',
  'Asia/Tokyo', 'Asia/Seoul', 'UTC', 'America/New_York', 'America/Los_Angeles', 'Europe/London',
]);

function buildObsClockUrl(masked = true, { compact = false } = {}) {
  if (!activeProfile) return '';
  const tok = masked ? '••••••••' : encodeURIComponent(activeProfile.readToken);
  const qs = [`profile=${encodeURIComponent(activeProfile.id)}`, `token=${tok}`];
  if (compact) qs.push('compact=1');
  return `${window.location.origin}/source/clock?${qs.join('&')}`;
}

function setClockSaveBadge(state) {
  const el = $('ocSaveStatus');
  if (!el) return;
  if (state === 'saving') {
    el.hidden = false;
    el.className = 'pill';
    el.textContent = 'Saving…';
  } else if (state === 'saved') {
    el.hidden = false;
    el.className = 'pill pill-ok';
    el.textContent = 'Saved ✓';
  } else {
    el.hidden = true;
  }
}

function readClockOverlayFormBody() {
  const rawOp = Number($('ocOpacity')?.value);
  const opacity = Number.isFinite(rawOp) ? Math.min(100, Math.max(0, Math.round(rawOp))) : 92;
  const rawScale = Number($('ocScale')?.value);
  const scale = Number.isFinite(rawScale) ? Math.min(200, Math.max(50, Math.round(rawScale))) : 100;
  const rawSize = Number($('ocSize')?.value);
  const fontSize = Number.isFinite(rawSize) ? Math.min(96, Math.max(18, Math.round(rawSize))) : 40;
  const tzSel = $('ocTz')?.value || 'auto';
  const timezone = tzSel === 'custom' ? (($('ocTzCustom')?.value || '').trim() || 'auto') : tzSel;
  return {
    format: $('ocFormat')?.value === '12h' ? '12h' : '24h',
    dateFormat: $('ocDateFmt')?.value || 'short',
    timezone,
    label: ($('ocLabel')?.value || '').trim().slice(0, 40),
    showSeconds: Boolean($('ocShowSec')?.checked),
    showDate: Boolean($('ocShowDate')?.checked),
    showTimezone: Boolean($('ocShowTz')?.checked),
    compact: Boolean($('ocCompact')?.checked),
    bgMode: $('ocBg')?.value || 'transparent',
    bgColor: $('ocBgColor')?.value || '#00ff00',
    position: $('ocPos')?.value || 'bottom-left',
    fontFamily: $('ocFont')?.value || 'mono',
    fontSize,
    cardBg: $('ocCardBg')?.value || '#1d1d1f',
    textColor: $('ocText')?.value || '#ffffff',
    accentColor: $('ocAccent')?.value || '#2997ff',
    scale,
    opacity,
    showInTimerHud: Boolean($('ocShowInTimerHud')?.checked),
  };
}

function syncClockOverlayControls() {
  if (!$('obsPanelClock')) return;
  const c = overlayCfg.clock || {};
  $('ocFormat').value = c.format === '12h' ? '12h' : '24h';
  $('ocDateFmt').value = c.dateFormat || 'short';
  const tz = c.timezone || 'auto';
  if (CLOCK_PRESET_TZS.has(tz)) {
    $('ocTz').value = tz;
    $('ocTzCustomWrap').hidden = true;
  } else {
    $('ocTz').value = 'custom';
    $('ocTzCustomWrap').hidden = false;
    $('ocTzCustom').value = tz;
  }
  $('ocLabel').value = c.label || '';
  $('ocShowSec').checked = c.showSeconds !== false;
  $('ocShowDate').checked = c.showDate !== false;
  $('ocShowTz').checked = c.showTimezone !== false;
  $('ocCompact').checked = Boolean(c.compact);
  $('ocBg').value = c.bgMode || 'transparent';
  $('ocBgColor').value = c.bgColor || '#00ff00';
  $('ocBgColorWrap').hidden = (c.bgMode || 'transparent') !== 'color';
  $('ocPos').value = c.position || 'bottom-left';
  $('ocFont').value = c.fontFamily || 'mono';
  $('ocSize').value = String(c.fontSize || 40);
  $('ocCardBg').value = c.cardBg || '#1d1d1f';
  $('ocText').value = c.textColor || '#ffffff';
  $('ocAccent').value = c.accentColor || '#2997ff';
  $('ocScale').value = String(c.scale || 100);
  $('ocOpacity').value = String(c.opacity ?? 92);
  $('ocShowInTimerHud').checked = Boolean(c.showInTimerHud);
  applyClockObsPreview();
}

function applyClockObsPreview() {
  if (!$('obsPanelClock')) return;
  const c = readClockOverlayFormBody();
  $('ocTzCustomWrap').hidden = ($('ocTz')?.value !== 'custom');
  $('ocBgColorWrap').hidden = c.bgMode !== 'color';

  const stage = $('obsClockStage');
  stage.dataset.bg = c.bgMode;
  stage.style.backgroundColor = c.bgMode === 'color' ? c.bgColor : '';

  const card = $('obsClockPreviewCard');
  card.classList.toggle('is-frameless', c.opacity === 0);
  card.classList.toggle('is-compact', c.compact);
  card.style.backgroundColor = c.opacity === 0 ? 'transparent' : hexToRgbaCss(c.cardBg, (c.opacity / 100).toFixed(2));
  card.style.color = c.textColor;
  const previewScale = Math.min(1.15, Math.max(0.55, c.scale / 100));
  card.style.transform = previewScale === 1 ? '' : `scale(${previewScale.toFixed(2)})`;

  const fmt = formatClockDisplay(new Date(), c);
  $('ocPrevLabel').hidden = !c.label || c.compact;
  $('ocPrevLabel').textContent = c.label;
  $('ocPrevLabel').style.color = c.accentColor;

  $('ocPrevTime').textContent = fmt.timeText;
  $('ocPrevTime').style.fontFamily = CLOCK_FONT_STACKS[c.fontFamily] || CLOCK_FONT_STACKS.mono;
  $('ocPrevTime').style.fontSize = `${Math.min(46, Math.max(18, Math.round(c.fontSize * 0.78)))}px`;
  $('ocPrevTime').style.color = c.textColor;

  $('ocPrevPeriod').hidden = !fmt.period;
  $('ocPrevPeriod').textContent = fmt.period;
  $('ocPrevPeriod').style.color = c.accentColor;

  const showDate = c.showDate && !c.compact;
  const showTz = c.showTimezone && Boolean(fmt.tzText);
  $('ocPrevDate').hidden = !showDate;
  $('ocPrevDate').textContent = fmt.dateText;
  $('ocPrevTz').hidden = !showTz;
  $('ocPrevTz').textContent = fmt.tzText;
  $('ocPrevTz').style.color = c.accentColor;
  $('ocPrevTz').style.borderColor = hexToRgbaCss(c.accentColor, 0.35);
  $('ocPrevMeta').hidden = !showDate && !showTz;

  $('obsClockUrlBox').textContent = buildObsClockUrl(!obsClockRevealed, { compact: c.compact });
  $('obsClockRevealBtn').textContent = obsClockRevealed ? 'Hide URL' : 'Show Full URL';
}

function stopClockPreviewTick() {
  if (clockPreviewTimer) { clearTimeout(clockPreviewTimer); clockPreviewTimer = null; }
}

function startClockPreviewTick() {
  stopClockPreviewTick();
  if (activeView !== 'overlay' || activeObsTab !== 'clock') return;
  applyClockObsPreview();
  const showSec = $('ocShowSec') ? $('ocShowSec').checked : true;
  clockPreviewTimer = setTimeout(() => {
    clockPreviewTimer = null;
    startClockPreviewTick();
  }, nextClockTickDelayMs(Date.now(), showSec));
}

async function flushClockOverlaySave({ showNotice = false } = {}) {
  if (clockOverlaySaveTimer) { clearTimeout(clockOverlaySaveTimer); clockOverlaySaveTimer = null; }
  const clockBody = readClockOverlayFormBody();
  setClockSaveBadge('saving');
  const r = await api('/api/overlay-config', { method: 'PUT', body: { clock: clockBody } });
  if (r.ok && r.data) {
    overlayCfg = { ...overlayCfg, ...r.data };
    clockOverlayDirty = false;
    applyClockObsPreview();
    setClockSaveBadge('saved');
    if (showNotice) showToast('Saved Clock overlay style');
  }
}

function scheduleClockOverlaySave() {
  clockOverlayDirty = true;
  setClockSaveBadge('saving');
  if (clockOverlaySaveTimer) clearTimeout(clockOverlaySaveTimer);
  clockOverlaySaveTimer = setTimeout(() => {
    clockOverlaySaveTimer = null;
    flushClockOverlaySave({ showNotice: false });
  }, 420);
}

// -------------------------------------------------- Goals & Milestones ------

const GOAL_THEME_MAP = {
  midnight:  { cardBg: '#1d1d1f', accentColor: '#2997ff', opacity: 92 },
  emerald:   { cardBg: '#0c261b', accentColor: '#30d158', opacity: 92 },
  crimson:   { cardBg: '#2b1218', accentColor: '#ff453a', opacity: 92 },
  indigo:    { cardBg: '#2b2478', accentColor: '#ffd60a', opacity: 92 },
  frameless: { cardBg: '#1d1d1f', accentColor: '#2997ff', opacity: 0 },
};

const GOAL_ZERO_DEC = new Set(['IDR', 'JPY', 'KRW', 'VND', 'CLP', 'PYG', 'UGX', 'RWF', 'ISK', 'HUF', 'KMF', 'GNF', 'XOF', 'XAF']);

function fmtGoalMoney(val, cur = getCurrency(), showCode = true) {
  const c = String(cur || getCurrency() || 'USD').toUpperCase();
  const dec = GOAL_ZERO_DEC.has(c) ? 0 : 2;
  const num = Number(val) || 0;
  const loc = c === 'IDR' ? 'id-ID' : 'en-US';
  try {
    if (showCode) {
      return `${c} ${new Intl.NumberFormat(loc, { minimumFractionDigits: dec, maximumFractionDigits: dec }).format(num)}`;
    }
    return new Intl.NumberFormat(loc, { style: 'currency', currency: c, minimumFractionDigits: dec, maximumFractionDigits: dec }).format(num).replace(/\u00a0/g, ' ');
  } catch {
    return `${c} ${num.toFixed(dec)}`;
  }
}

function hexToRgbaCss(hex, alpha) {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(String(hex || ''));
  if (!m) return `rgba(55, 40, 214, ${alpha})`;
  return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${alpha})`;
}

function activeGoalObj() {
  if (!goalsList.length) return null;
  return goalsList.find((g) => g.goalId === selectedGoalId) || goalsList[0];
}

function buildGoalObsUrl(kind = 'goal', masked = true) {
  if (!activeProfile) return '';
  const tok = masked ? '••••••••' : encodeURIComponent(activeProfile.readToken);
  const g = activeGoalObj();
  const qs = [`profile=${encodeURIComponent(activeProfile.id)}`, `token=${tok}`];
  if (g && g.goalId && g.goalId !== 'goal-default') qs.push(`id=${encodeURIComponent(g.goalId)}`);
  const route = kind === 'milestones' ? '/source/milestones' : '/source/goal';
  return `${window.location.origin}${route}?${qs.join('&')}`;
}

function buildDockUrl(masked = true) {
  if (!activeProfile) return '';
  const tok = masked ? '••••••••' : encodeURIComponent(activeProfile.readToken);
  return `${window.location.origin}/dock?profile=${encodeURIComponent(activeProfile.id)}&token=${tok}`;
}

function renderGoalBarPreviewHtml(g) {
  if (!g) return '';
  const s = g.barStyle || {};
  const pr = g.progress || { collectedAmount: 0, activeTarget: 0, pct: 0 };
  const cur = g.baseCurrency || getCurrency();
  const showCode = s.showCurrencyCode !== false;
  const op = Number.isFinite(Number(s.opacity)) ? Math.min(100, Math.max(0, Math.round(Number(s.opacity)))) : 92;
  const bgStyle = op === 0
    ? 'background:transparent;border-color:transparent;box-shadow:none;'
    : `background:${hexToRgbaCss(s.cardBg || '#1d1d1f', (op / 100).toFixed(2))};`;
  const accent = s.accentColor || '#2997ff';
  const textClr = s.textColor || '#ffffff';

  const isShowAll = g.mode === 'multi' && s.multiDisplayMode === 'show_all' && Array.isArray(g.milestones) && g.milestones.length > 0;
  if (isShowAll) {
    const rows = g.milestones.map((m) => `
      <div style="display:flex;flex-direction:column;gap:4px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px;">
          <strong style="color:${m.reached ? '#30d158' : escHtml(textClr)};">${m.reached ? '✓ ' : ''}${escHtml(m.label)}</strong>
          ${s.hideAmount ? '' : `<span style="font-family:var(--font-mono);font-size:11.5px;opacity:0.85;">${escHtml(fmtGoalMoney(m.amount, cur, showCode))}${s.showPercentage ? ` · ${m.progressPct}%` : ''}</span>`}
        </div>
        ${s.hideProgressBar ? '' : `<div style="height:6px;border-radius:999px;background:rgba(255,255,255,0.2);overflow:hidden;"><div style="height:100%;width:${m.progressPct}%;background:${m.reached ? '#30d158' : escHtml(accent)};border-radius:999px;"></div></div>`}
      </div>
    `).join('');
    return `<div class="goal-preview-bar" style="${bgStyle}color:${escHtml(textClr)};">
      <div style="display:flex;justify-content:space-between;align-items:baseline;gap:10px;">
        <strong style="font-size:15px;">${escHtml(g.title)}</strong>
        ${s.hideAmount ? '' : `<span style="font-family:var(--font-mono);font-size:13px;font-weight:700;color:${escHtml(accent)};">${escHtml(fmtGoalMoney(pr.collectedAmount, cur, showCode))}</span>`}
      </div>
      ${rows}
    </div>`;
  }

  const titleTxt = g.mode === 'multi' && pr.activeMilestone ? `${g.title}: ${pr.activeMilestone.label}` : g.title;
  const colStr = fmtGoalMoney(pr.collectedAmount, cur, showCode);
  const amtHtml = s.hideAmount ? '' : (
    pr.activeTarget > 0
      ? `<span style="color:${escHtml(accent)};">${escHtml(colStr)}</span> <span style="opacity:0.7;">/</span> <span>${escHtml(fmtGoalMoney(pr.activeTarget, cur, showCode))}</span>`
      : `<span style="color:${escHtml(accent)};">${escHtml(colStr)}</span>`
  );
  const pctHtml = s.showPercentage && pr.activeTarget > 0
    ? `<span style="font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.12);">${pr.pct}%</span>`
    : '';
  const payHtml = s.showPayoutEquivalent && g.payoutCurrency && pr.payoutCollected !== null
    ? `<div style="font-family:var(--font-mono);font-size:11px;opacity:0.68;text-align:right;margin-top:-4px;">≈ ${escHtml(fmtGoalMoney(pr.payoutCollected, g.payoutCurrency, showCode))}${pr.payoutActiveTarget ? ` / ${escHtml(fmtGoalMoney(pr.payoutActiveTarget, g.payoutCurrency, showCode))}` : ''}</div>`
    : '';
  const barHtml = s.hideProgressBar
    ? ''
    : `<div style="height:8px;border-radius:999px;background:rgba(255,255,255,0.12);overflow:hidden;"><div style="height:100%;width:${pr.pct}%;background:${pr.allReached ? '#30d158' : escHtml(accent)};border-radius:999px;transition:width 360ms ease;"></div></div>`;

  return `<div class="goal-preview-bar" style="${bgStyle}color:${escHtml(textClr)};">
    <div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px;">
      <strong style="font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(titleTxt)}</strong>
      <div style="display:inline-flex;align-items:center;gap:7px;font-family:var(--font-mono);font-size:14.5px;font-weight:700;flex-shrink:0;">${amtHtml}${pctHtml}</div>
    </div>
    ${payHtml}
    ${barHtml}
  </div>`;
}

function renderMilestoneBoardPreviewHtml(g) {
  if (!g) return '';
  const s = g.boardStyle || {};
  const pr = g.progress || { collectedAmount: 0, pct: 0 };
  const cur = g.baseCurrency || getCurrency();
  const showCode = s.showCurrencyCode !== false;
  const op = Number.isFinite(Number(s.opacity)) ? Math.min(100, Math.max(0, Math.round(Number(s.opacity)))) : 92;
  const bgStyle = op === 0
    ? 'background:transparent;border-color:transparent;box-shadow:none;'
    : `background:${hexToRgbaCss(s.cardBg || '#16161a', (op / 100).toFixed(2))};`;
  const accent = s.accentColor || '#2997ff';
  const doneClr = s.doneColor || '#30d158';
  const pendClr = s.pendingColor || '#48484a';
  const textClr = s.textColor || '#ffffff';
  const allMs = Array.isArray(g.milestones) ? g.milestones : [];
  const nextMs = allMs.find((m) => !m.reached) || null;
  const maxAmt = nextMs ? nextMs.amount : (allMs.length ? allMs[allMs.length - 1].amount : (pr.activeTarget || 0));
  const pct = maxAmt > 0 ? Math.min(100, Number(((pr.collectedAmount / maxAmt) * 100).toFixed(1))) : 0;
  const vis = (s.showCompleted === false ? allMs.filter((m) => !m.reached) : allMs).slice(0, Math.max(2, Number(s.maxVisible) || 5));

  const rows = vis.length
    ? vis.map((m) => `
        <div style="display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:9px;background:${m.reached ? 'rgba(48,209,88,0.14)' : 'rgba(255,255,255,0.06)'};font-size:12px;">
          <span style="width:8px;height:8px;border-radius:50%;background:${escHtml(m.reached ? doneClr : pendClr)};flex-shrink:0;"></span>
          <span style="flex:1;font-weight:600;color:${escHtml(m.reached ? doneClr : textClr)};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(m.label)}</span>
          ${s.showAmount !== false ? `<span style="font-family:var(--font-mono);font-size:11px;opacity:0.75;">${escHtml(fmtGoalMoney(m.amount, cur, showCode))}</span>` : ''}
          ${m.reached ? `<span style="color:${escHtml(doneClr)};font-weight:800;">✓</span>` : ''}
        </div>
      `).join('')
    : '<div style="font-size:11.5px;opacity:0.55;text-align:center;padding:8px 0;">No milestones yet</div>';

  return `<div class="goal-preview-bar" style="${bgStyle}color:${escHtml(textClr)};gap:8px;">
    ${s.showTitle !== false ? `<div style="font-size:10.5px;font-weight:800;text-transform:uppercase;letter-spacing:0.12em;color:${escHtml(accent)};">${escHtml(g.title)}</div>` : ''}
    ${s.showTotal !== false ? `<div style="font-family:var(--font-mono);font-size:21px;font-weight:700;line-height:1.1;">${escHtml(fmtGoalMoney(pr.collectedAmount, cur, showCode))}</div>` : ''}
    ${s.showProgressBar !== false ? `<div style="height:6px;border-radius:999px;background:rgba(255,255,255,0.14);overflow:hidden;"><div style="height:100%;width:${pct}%;background:${escHtml(accent)};border-radius:999px;"></div></div>` : ''}
    <div style="display:flex;flex-direction:${s.layout === 'compact' ? 'row;flex-wrap:wrap' : 'column'};gap:6px;">${rows}</div>
  </div>`;
}

function renderHomeGoalPulse(list = goalsList) {
  const wrap = $('homeGoalPulse');
  if (!wrap) return;
  const g = Array.isArray(list) && list.length ? list[0] : null;
  if (!g) { wrap.hidden = true; return; }
  const pr = g.progress || { collectedAmount: 0, activeTarget: 0, pct: 0 };
  const cur = g.baseCurrency || getCurrency();
  const showCode = g.barStyle?.showCurrencyCode !== false;
  wrap.hidden = false;
  const titleEl = $('homeGoalTitle');
  titleEl.textContent = g.mode === 'multi' && pr.activeMilestone ? `${g.title} · ${pr.activeMilestone.label}` : g.title;
  if (pr.allReached) {
    const done = document.createElement('span');
    done.className = 'home-goal-status-done';
    done.textContent = 'Reached';
    titleEl.append(done);
  }
  $('homeGoalNums').textContent = pr.activeTarget > 0
    ? `${fmtMoney(pr.collectedAmount, cur)} / ${fmtMoney(pr.activeTarget, cur)}`
    : fmtMoney(pr.collectedAmount, cur);
  $('homeGoalFill').style.width = `${pr.pct}%`;
  $('homeGoalFill').style.backgroundColor = pr.allReached ? 'var(--success)' : (g.barStyle?.accentColor || 'var(--accent)');
}

function syncGoalSelectBoxes() {
  for (const selId of ['goalSelect', 'obsGoalSelect', 'obsMsSelect']) {
    const sel = $(selId);
    if (!sel) continue;
    sel.replaceChildren();
    for (const g of goalsList) {
      sel.append(new Option(g.title, g.goalId));
    }
    if (selectedGoalId && goalsList.some((x) => x.goalId === selectedGoalId)) sel.value = selectedGoalId;
    else if (goalsList[0]) { selectedGoalId = goalsList[0].goalId; sel.value = selectedGoalId; }
  }
}

function renderObsGoalAndMsPreviews() {
  const g = activeGoalObj();
  if (!g) return;
  syncGoalSelectBoxes();

  const bs = g.barStyle || {};
  if ($('obsGoalStage')) $('obsGoalStage').dataset.bg = bs.bgMode || 'transparent';
  if ($('obsGoalPreview')) $('obsGoalPreview').innerHTML = renderGoalBarPreviewHtml(g);
  if ($('obsGoalUrlBox')) $('obsGoalUrlBox').textContent = buildGoalObsUrl('goal', !obsGoalRevealed);
  if ($('obsGoalRevealBtn')) $('obsGoalRevealBtn').textContent = obsGoalRevealed ? 'Hide URL' : 'Show Full URL';
  if ($('ogBg')) $('ogBg').value = bs.bgMode || 'transparent';
  if ($('ogPos')) $('ogPos').value = bs.position || 'bottom-left';
  if ($('ogTheme')) $('ogTheme').value = bs.themePreset || 'midnight';
  if ($('ogCardBg')) $('ogCardBg').value = bs.cardBg || '#1d1d1f';
  if ($('ogAccent')) $('ogAccent').value = bs.accentColor || '#2997ff';
  if ($('ogOpacity')) $('ogOpacity').value = String(bs.opacity ?? 92);
  if ($('ogWidth')) $('ogWidth').value = String(bs.widthPx || 540);

  const ms = g.boardStyle || {};
  if ($('obsMsStage')) $('obsMsStage').dataset.bg = ms.bgMode || 'transparent';
  if ($('obsMsPreview')) $('obsMsPreview').innerHTML = renderMilestoneBoardPreviewHtml(g);
  if ($('obsMsUrlBox')) $('obsMsUrlBox').textContent = buildGoalObsUrl('milestones', !obsMsRevealed);
  if ($('obsMsRevealBtn')) $('obsMsRevealBtn').textContent = obsMsRevealed ? 'Hide URL' : 'Show Full URL';
  if ($('omLayout')) $('omLayout').value = ms.layout || 'vertical';
  if ($('omMax')) $('omMax').value = String(ms.maxVisible || 5);
  if ($('omBg')) $('omBg').value = ms.bgMode || 'transparent';
  if ($('omPos')) $('omPos').value = ms.position || 'top-left';
  if ($('omCardBg')) $('omCardBg').value = ms.cardBg || '#1d1d1f';
  if ($('omAccent')) $('omAccent').value = ms.accentColor || '#2997ff';
  if ($('omOpacity')) $('omOpacity').value = String(ms.opacity ?? 92);
  if ($('omWidth')) $('omWidth').value = String(ms.widthPx || 340);
  if ($('omShowTotal')) $('omShowTotal').checked = ms.showTotal !== false;
  if ($('omShowDone')) $('omShowDone').checked = ms.showCompleted !== false;
  if ($('omShowBar')) $('omShowBar').checked = ms.showProgressBar !== false;
  if ($('omShowAmt')) $('omShowAmt').checked = ms.showAmount !== false;
}

function renderObsDockPanel() {
  if ($('obsDockIllustration') && !$('obsDockIllustration').innerHTML) {
    $('obsDockIllustration').innerHTML = OBS_DOCK_GUIDE_SVG;
  }
  if ($('obsDockUrlBox')) $('obsDockUrlBox').textContent = buildDockUrl(!obsDockRevealed);
  if ($('obsDockRevealBtn')) $('obsDockRevealBtn').textContent = obsDockRevealed ? 'Hide URL' : 'Show Full URL';
  if (activeView === 'overlay' && activeObsTab === 'dock') {
    const fr = $('obsDockLiveFrame');
    const target = buildDockUrl(false);
    if (fr && target && fr.getAttribute('src') !== target) fr.setAttribute('src', target);
  }
}

function renderGoalsUi() {
  syncGoalSelectBoxes();
  const g = activeGoalObj();
  if (!g) return;
  const cur = g.baseCurrency || getCurrency();
  const bs = g.barStyle || {};
  const pr = g.progress || { collectedAmount: 0, activeTarget: 0, unlockedCount: 0, totalMilestones: 0 };

  if ($('goalDeleteBtn')) $('goalDeleteBtn').hidden = goalsList.length <= 1;
  if ($('goalLivePreviewBox')) $('goalLivePreviewBox').innerHTML = renderGoalBarPreviewHtml(g);

  const isMulti = g.mode === 'multi';
  if ($('goalScopeMeta')) {
    const modeLabel = isMulti ? t('goals.multiTargetFmt', { u: pr.unlockedCount, t: pr.totalMilestones }) : t('goals.singleTarget');
    const trackLabel = g.autoTrack !== false ? t('goals.autoTracking') : t('goals.manualOnly');
    $('goalScopeMeta').textContent = `${modeLabel} · ${trackLabel}`;
  }
  if ($('goalModeBadge')) {
    $('goalModeBadge').textContent = isMulti ? t('goals.multiTargetFmt', { u: pr.unlockedCount, t: pr.totalMilestones }) : t('goals.singleTarget');
    $('goalModeBadge').className = isMulti ? 'pill pill-accent' : 'pill';
  }
  if ($('goalTitleIn') && document.activeElement !== $('goalTitleIn')) $('goalTitleIn').value = g.title;
  if ($('goalMultiChk')) $('goalMultiChk').checked = isMulti;
  if ($('goalMultiDispWrap')) $('goalMultiDispWrap').hidden = !isMulti;
  if ($('goalMultiDispSel')) $('goalMultiDispSel').value = bs.multiDisplayMode || 'active_only';

  if ($('goalHideBarChk')) $('goalHideBarChk').checked = Boolean(bs.hideProgressBar);
  if ($('goalHideAmtChk')) $('goalHideAmtChk').checked = Boolean(bs.hideAmount);
  if ($('goalShowPctChk')) $('goalShowPctChk').checked = Boolean(bs.showPercentage);
  if ($('goalShowCodeChk')) $('goalShowCodeChk').checked = bs.showCurrencyCode !== false;
  const hasPayout = Boolean(activeProfile?.payoutCurrency);
  if ($('goalShowPayoutWrap')) $('goalShowPayoutWrap').hidden = !hasPayout;
  if ($('goalShowPayoutChk')) $('goalShowPayoutChk').checked = Boolean(bs.showPayoutEquivalent);

  if ($('goalAutoTrackChk')) $('goalAutoTrackChk').checked = g.autoTrack !== false;
  if ($('goalCollectedLbl')) $('goalCollectedLbl').textContent = `${t('goals.collectedTitle')} (${cur})`;
  if ($('goalCollectedIn') && document.activeElement !== $('goalCollectedIn')) $('goalCollectedIn').value = String(g.collectedAmount);
  if ($('goalTargetLbl')) $('goalTargetLbl').textContent = `${t('goals.targetAmount')} (${cur})`;
  if ($('goalTargetIn') && document.activeElement !== $('goalTargetIn')) $('goalTargetIn').value = String(g.targetAmount);
  if ($('goalNewMsAmtLbl')) $('goalNewMsAmtLbl').textContent = `${t('goals.targetAmount')} (${cur})`;
  if ($('goalNewMsAmt')) $('goalNewMsAmt').placeholder = ['IDR', 'JPY', 'KRW', 'VND', 'ARS', 'CLP'].includes(cur) ? 'e.g. 500000' : 'e.g. 100';

  if ($('goalFromDate') && !$('goalFromDate').value) {
    const dt = new Date(g.sinceMs > 0 ? g.sinceMs : Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    $('goalFromDate').value = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
    $('goalFromTime').value = g.sinceMs > 0 ? `${pad(dt.getHours())}:${pad(dt.getMinutes())}` : '00:00';
  }

  if ($('goalSingleTargetCard')) $('goalSingleTargetCard').hidden = isMulti;
  if ($('goalMultiSummaryCard')) $('goalMultiSummaryCard').hidden = !isMulti;
  if ($('goalMsSingleNotice')) $('goalMsSingleNotice').hidden = isMulti;
  if ($('goalMsCountPill')) $('goalMsCountPill').textContent = t('goals.msReachedFmt', { u: pr.unlockedCount, t: pr.totalMilestones });

  const sumList = $('goalMultiSummaryList');
  if (sumList) {
    sumList.replaceChildren();
    if (!g.milestones.length) {
      sumList.innerHTML = `<p class="helper-text">${escHtml(t('goals.msEmptySummary'))}</p>`;
    } else {
      for (const m of g.milestones) {
        const row = document.createElement('div');
        row.className = 'fin-deduct-row';
        row.style.cssText = 'padding:6px 10px;border-radius:9px;background:var(--surface);';
        row.innerHTML = `<span>${m.reached ? '<strong style="color:var(--success);">✓</strong> ' : ''}${escHtml(m.label)}</span><strong style="font-family:var(--font-mono);">${escHtml(fmtMoney(m.amount, cur))}</strong>`;
        sumList.append(row);
      }
    }
  }

  const msList = $('goalMsList');
  if (msList) {
    msList.replaceChildren();
    if (!g.milestones.length) {
      msList.innerHTML = `<p class="helper-text" style="padding:14px 0;text-align:center;">${escHtml(t('goals.msEmptyList'))}</p>`;
    } else {
      g.milestones.forEach((m, idx) => {
        const row = document.createElement('div');
        row.className = `goal-ms-editor-row${m.reached ? ' is-reached' : ''}`;
        row.innerHTML = `
          <span style="text-align:center;font-weight:800;color:${m.reached ? 'var(--success)' : 'var(--muted)'};">${m.reached ? '✓' : (idx + 1)}</span>
          <input type="number" min="0.01" step="any" value="${m.amount}" aria-label="Milestone ${idx + 1} target amount" data-ms-id="${escHtml(m.id)}" data-ms-f="amount">
          <input type="text" maxlength="80" value="${escHtml(m.label)}" aria-label="Milestone ${idx + 1} title" data-ms-id="${escHtml(m.id)}" data-ms-f="label">
          <button type="button" class="btn btn-link btn-sm" style="color:var(--danger);" data-rm-ms="${escHtml(m.id)}">${escHtml(t('goals.removeBtn'))}</button>
        `;
        msList.append(row);
      });
    }
  }

  renderObsGoalAndMsPreviews();
}

function setGoalSavedPill(state) {
  flashSavedPill('goalAutoSavedPill', state);
}

async function patchActiveGoal(patch, toastMsg = '') {
  const g = activeGoalObj();
  if (!g) return null;
  setGoalSavedPill('saving');
  const r = await api(`/api/goals/${encodeURIComponent(g.goalId)}`, { method: 'PUT', body: patch });
  if (r.ok && r.data?.goals) {
    goalsList = r.data.goals;
    renderGoalsUi();
    renderHomeGoalPulse(goalsList);
    setGoalSavedPill('saved');
    if (toastMsg) showToast(toastMsg);
    return r.data.goal;
  }
  setGoalSavedPill('saved');
  return null;
}

function scheduleGoalPatch(patch) {
  setGoalSavedPill('saving');
  if (goalSaveTimer) clearTimeout(goalSaveTimer);
  goalSaveTimer = setTimeout(() => {
    goalSaveTimer = null;
    patchActiveGoal(patch);
  }, 380);
}

async function loadGoals() {
  const r = await api('/api/goals');
  if (r.ok && Array.isArray(r.data?.goals)) {
    goalsList = r.data.goals;
    if (!selectedGoalId || !goalsList.some((g) => g.goalId === selectedGoalId)) {
      selectedGoalId = goalsList[0]?.goalId || '';
    }
    renderGoalsUi();
    renderHomeGoalPulse(goalsList);
  }
}

// -------------------------------------------------- Integrations & Tunnel ---

function buildPlatformWebhookUrl(plat, tunnel, urlSecret) {
  if (tunnel?.mode === 'relay' && tunnel.publicUrl && tunnel.channelId) {
    return `${tunnel.publicUrl}${plat.endpointPath}/${tunnel.channelId}`;
  }
  return `${tunnel.effectiveBaseUrl}${plat.endpointPath}${urlSecret ? `/${urlSecret}` : ''}`;
}

async function loadIntegrations() {
  const r = await api('/api/integrations');
  if (!r.ok) return;
  const data = r.data;
  const tunnel = data.tunnel;
  const isRelay = tunnel.mode === 'relay';
  const statusTxt = isRelay
    ? (tunnel.status === 'active' ? 'Permanent HTTPS' : (tunnel.status === 'error' ? 'Error' : 'Connecting…'))
    : (tunnel.mode === 'cloudflared'
        ? (tunnel.status === 'active' ? 'Quick Tunnel (Temp)' : tunnel.status)
        : (tunnel.mode === 'custom'
            ? (tunnel.status === 'active' ? 'Custom HTTPS' : tunnel.status)
            : (tunnel.status === 'stopped' ? 'Stopped' : tunnel.status)));
  $('tunnelBadge').textContent = statusTxt;
  $('tunnelBadge').className = tunnel.status === 'active'
    ? 'pill pill-ok'
    : (tunnel.status === 'error'
        ? 'pill pill-danger'
        : (isRelay ? 'pill pill-warn' : 'queue-quiet'));
  if ($('tunnelStopBtn')) $('tunnelStopBtn').disabled = tunnel.status === 'stopped';
  $('tunnelUrlInput').value = tunnel.customUrl || '';
  if ($('tunnelRelayBtn')) {
    $('tunnelRelayBtn').textContent = isRelay ? t('integ.reconnectRelay') : t('integ.enableRelay');
  }

  // Live Socket Cards (6 zero-tunnel local WebSocket platforms!)
  const sockGrid = $('socketCardsGrid');
  sockGrid.replaceChildren();
  const socketPlats = data.platforms.filter((p) => p.protocol === 'socket' || p.protocol === 'socket_or_webhook');
  const WEBHOOK_ONLY_KEYS = new Set(['webhookSecret', 'verificationToken', 'signingSecret', 'clientSecret']);
  for (const plat of socketPlats) {
    const st = data.sockets[plat.id] || { status: 'disconnected' };
    const cfg = data.configs[plat.id] || {};
    const card = document.createElement('section');
    card.className = 'card';
    card.innerHTML = `
      <div class="card-head">
        <div><h3 class="card-title">${plat.name}</h3><span class="ob-country-tag">${plat.countryBadge}</span></div>
        ${st.status === 'disconnected' ? '' : `<span class="pill ${st.status === 'connected' ? 'pill-ok' : (st.status === 'error' ? 'pill-danger' : '')}">${st.status}</span>`}
      </div>
      <p class="helper-text" style="margin-bottom:10px;">${st.lastError ? st.lastError : plat.guideSteps[0]}</p>
      <div class="stack-sm" data-sock-form="${plat.id}"></div>
    `;
    const form = card.querySelector(`[data-sock-form="${plat.id}"]`);
    const sockFields = (plat.credentialFields || []).filter((f) => !WEBHOOK_ONLY_KEYS.has(f.key));
    for (const f of sockFields) {
      const lbl = document.createElement('label');
      lbl.className = 'field';
      lbl.textContent = f.label;
      const inp = document.createElement('input');
      inp.type = f.type || 'password';
      inp.dataset.credKey = f.key;
      inp.placeholder = cfg.hasCredentials ? '•••••••• (saved, enter new to replace)' : (f.placeholder || '');
      if (f.key === 'username' && cfg.username) inp.value = cfg.username;
      if (f.key === 'channelId' && cfg.channelId) inp.value = cfg.channelId;
      lbl.append(inp);
      form.append(lbl);
    }
    const btns = document.createElement('div');
    btns.className = 'btn-row';
    const saveB = document.createElement('button');
    saveB.type = 'button';
    saveB.className = 'btn btn-pill btn-sm';
    saveB.textContent = 'Save & Connect';
    saveB.addEventListener('click', async () => {
      const payload = { enabled: true };
      form.querySelectorAll('[data-cred-key]').forEach((i) => { if (i.value.trim()) payload[i.dataset.credKey] = i.value.trim(); });
      const res = await api(`/api/integrations/${plat.id}`, { method: 'PUT', body: payload });
      if (res.ok) { showToast(`${plat.name} saved & connecting…`); loadIntegrations(); }
    });
    btns.append(saveB);
    if (st.status !== 'disconnected') {
      const discB = document.createElement('button');
      discB.type = 'button';
      discB.className = 'btn btn-pill btn-sm';
      discB.textContent = 'Disconnect';
      discB.addEventListener('click', async () => {
        await api(`/api/integrations/${plat.id}`, { method: 'PUT', body: { enabled: false } });
        showToast(`${plat.name} disconnected`);
        loadIntegrations();
      });
      btns.append(discB);
    }
    form.append(btns);
    sockGrid.append(card);
  }

  // Regional & Global Webhook Cards (Ready-to-paste Public Secret URL + Per-Platform Token + Live Status)
  const whGrid = $('webhookCardsGrid');
  whGrid.replaceChildren();
  const whPlats = data.platforms.filter((p) => p.endpointPath);
  const simSel = $('simWhProv');
  const prevSim = simSel.value;
  simSel.replaceChildren();
  const urlSecret = data.webhookSecret || '';
  const hasPublicHttps = Boolean(tunnel.publicUrl);
  window.__stHasPublicHttps = hasPublicHttps;
  if ($('whLocalWarn')) $('whLocalWarn').hidden = hasPublicHttps;
  const lastWebhooks = data.lastWebhooks || {};

  for (const plat of whPlats) {
    simSel.append(new Option(`${plat.name} (${plat.countryBadge})`, plat.id));
    const url = buildPlatformWebhookUrl(plat, tunnel, urlSecret);
    const cfg = data.configs[plat.id] || {};
    const lastEv = lastWebhooks[plat.id] || null;
    const card = document.createElement('section');
    card.className = 'card wh-card';

    const statusBadge = hasPublicHttps
      ? (isRelay ? '<span class="pill pill-ok">Permanent HTTPS</span>' : '<span class="pill pill-ok">HTTPS</span>')
      : '';

    const lastLine = lastEv
      ? (lastEv.ok
          ? `<div style="font-size:11.5px;color:var(--success);font-weight:600;margin-top:6px;">✓ Last received: ${fmtMoney(lastEv.originalAmount, lastEv.originalCurrency)} from ${lastEv.gifterName} (+${fmtDuration(lastEv.creditMs)})</div>`
          : `<div style="font-size:11.5px;color:var(--danger);font-weight:600;margin-top:6px;">✗ Last webhook rejected: ${lastEv.error}</div>`)
      : '';

    const isRev = whRevealed.has(plat.id);
    const maskedUrl = urlSecret ? url.replace(urlSecret, '••••••••') : url;
    const shownUrl = isRev ? url : maskedUrl;
    card.innerHTML = `
      <div class="card-head">
        <div><h3 class="card-title">${plat.name}</h3><span class="ob-country-tag">${plat.countryBadge}</span></div>
        ${statusBadge}
      </div>
      <div class="mono-box is-url mb-2${isRev ? ' is-revealed' : ''}" data-wh-url-box="${plat.id}">${shownUrl}</div>
      <div class="url-trust-hint">Full private URL is copied automatically.</div>
      <div class="wh-auth-line" title="Signature header: ${plat.signatureHeader}">${plat.id === 'kofi' ? 'Verified with token' : 'Verified via platform signature'}</div>
      <div class="wh-card-meta">
        <button type="button" class="btn btn-sm btn-pill" data-toggle-wh-rev="${plat.id}">${isRev ? 'Hide' : 'Show'}</button>
        <button type="button" class="btn btn-sm btn-pill" data-copy-url="${url}">Copy URL</button>
        <button type="button" class="btn btn-sm btn-pill" data-quick-wh-test="${plat.id}">Test</button>
      </div>
      <div data-wh-secret-wrap="${plat.id}"></div>
      ${lastLine}
    `;
    card.querySelector(`[data-toggle-wh-rev="${plat.id}"]`)?.addEventListener('click', (ev) => {
      const next = !whRevealed.has(plat.id);
      if (next) whRevealed.add(plat.id); else whRevealed.delete(plat.id);
      const box = card.querySelector(`[data-wh-url-box="${plat.id}"]`);
      if (box) {
        box.textContent = next ? url : maskedUrl;
        box.classList.toggle('is-revealed', next);
      }
      ev.currentTarget.textContent = next ? 'Hide' : 'Show';
    });

    const secWrap = card.querySelector(`[data-wh-secret-wrap="${plat.id}"]`);
    if (plat.secretFieldKey) {
      const row = document.createElement('div');
      row.className = 'wh-secret-row';
      const inp = document.createElement('input');
      inp.type = 'password';
      inp.placeholder = cfg.hasCredentials ? 'Saved token (enter new to replace)' : (plat.id === 'kofi' ? 'Optional token (blank = URL auth)' : 'Webhook token (optional)');
      inp.setAttribute('aria-label', `${plat.name} ${plat.secretLabel || 'Webhook Token'}`);
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn btn-sm btn-pill';
      saveBtn.textContent = cfg.hasCredentials ? 'Update' : 'Save Token';
      saveBtn.addEventListener('click', async () => {
        const val = inp.value.trim();
        if (!val) { showToast(`Paste ${plat.name} token first`); return; }
        const r2 = await api(`/api/integrations/${plat.id}`, { method: 'PUT', body: { enabled: true, [plat.secretFieldKey]: val } });
        if (r2.ok) { showToast(`Saved ${plat.name} token`); loadIntegrations(); }
      });
      row.append(inp, saveBtn);
      if (cfg.hasCredentials) {
        const clrBtn = document.createElement('button');
        clrBtn.type = 'button';
        clrBtn.className = 'btn btn-sm btn-pill';
        clrBtn.textContent = 'Clear';
        clrBtn.addEventListener('click', async () => {
          const r2 = await api(`/api/integrations/${plat.id}`, { method: 'PUT', body: { clearToken: true } });
          if (r2.ok) { showToast(`Cleared ${plat.name} token (URL-token auth active)`); loadIntegrations(); }
        });
        row.append(clrBtn);
      }
      secWrap.append(row);
    } else {
      const note = document.createElement('div');
      note.className = 'helper-text';
      note.style.fontSize = '11.5px';
      note.textContent = 'No extra secret needed, this URL already embeds your private per-profile token.';
      secWrap.append(note);
    }

    whGrid.append(card);
  }
  if (prevSim) simSel.value = prevSim;
}

function renderUpdateStatus(upd) {
  if (!upd) return;
  $('updVersionPill').textContent = `v${upd.currentVersion || '1.0.0'}`;
  $('updAutoCheckChk').checked = upd.autoCheck !== false;
  $('updAutoInstallChk').checked = Boolean(upd.autoInstall);

  const badge = $('updStateBadge');
  const txt = $('updStatusText');
  const notes = $('updNotesBox');
  const instBtn = $('updInstallBtn');
  const hasNew = upd.status === 'update_available' || upd.status === 'ready_to_install';

  $('profUpdateDot').hidden = !hasNew;
  $('popUpdateBtn').hidden = !hasNew;
  if (hasNew && upd.latestVersion) {
    $('popUpdateLabel').textContent = `Update v${upd.latestVersion} Available`;
  }

  if (upd.status === 'update_available') {
    badge.className = 'pill pill-ok';
    badge.textContent = `v${upd.latestVersion} Available`;
    txt.textContent = `A new version (v${upd.latestVersion}) is ready. All profiles are backed up automatically before installing.`;
    notes.hidden = !upd.notes;
    notes.textContent = upd.notes || '';
    instBtn.hidden = false;
    instBtn.textContent = `Download & Install v${upd.latestVersion}`;
  } else if (upd.status === 'ready_to_install') {
    badge.className = 'pill pill-ok';
    badge.textContent = 'Ready to Install ✓';
    txt.textContent = `Stream Timer v${upd.latestVersion} is downloaded, verified (SHA-256), and ready.`;
    notes.hidden = !upd.notes;
    notes.textContent = upd.notes || '';
    instBtn.hidden = false;
    instBtn.textContent = 'Install & Relaunch Now';
  } else if (upd.status === 'up_to_date') {
    badge.className = 'pill pill-ok';
    badge.textContent = t('set.updUpToDate');
    txt.textContent = t('set.updLatestFmt', { v: upd.currentVersion });
    notes.hidden = true;
    instBtn.hidden = true;
  } else if (upd.status === 'error') {
    badge.className = 'pill pill-danger';
    badge.textContent = 'Offline / Error';
    txt.textContent = upd.lastError || 'Could not reach update service.';
    notes.hidden = true;
    instBtn.hidden = true;
  } else {
    badge.className = 'pill';
    badge.textContent = 'Automatic';
    txt.textContent = 'Stream Timer keeps your local profiles & SQLite databases 100% safe across updates.';
    notes.hidden = true;
    instBtn.hidden = true;
  }
}

async function loadUpdateStatus() {
  const r = await api('/api/updates/status');
  if (r.ok) renderUpdateStatus(r.data);
}

// -------------------------------------------------- FX Settings -------------

function renderFxRatesList() {
  const fx = bootData?.fx;
  if (!fx) return;
  const baseCur = getCurrency();
  if ($('setBaseCurSelect')) $('setBaseCurSelect').value = baseCur;
  if ($('setBaseCurBadge')) $('setBaseCurBadge').textContent = baseCur;
  const rates = fx.ratesPerUsd || {};
  const payoutCur = activeProfile?.payoutCurrency || null;
  if ($('setPayoutCurSelect')) $('setPayoutCurSelect').value = payoutCur || '';
  const isFxLive = fx.lastUpdatedAtMs > 0;
  if ($('setPayoutCurBadge')) {
    $('setPayoutCurBadge').textContent = payoutCur ? (isFxLive ? `${payoutCur} Live` : `${payoutCur} Baseline`) : 'Off';
    $('setPayoutCurBadge').className = payoutCur ? (isFxLive ? 'pill pill-ok' : 'pill pill-warn') : 'pill';
  }
  if ($('setPayoutCurHint')) {
    if (payoutCur) {
      const rate = (Number(rates[payoutCur]) || 1) / (Number(rates[baseCur]) || 1);
      $('setPayoutCurHint').textContent = isFxLive
        ? `Live rate: 1 ${baseCur} = ${fmtMoney(rate, payoutCur)} (timer rules stay in ${baseCur}).`
        : `Baseline rate: 1 ${baseCur} = ${fmtMoney(rate, payoutCur)} (click Update Rates Now for live FX).`;
    } else {
      $('setPayoutCurHint').textContent = 'Keep timer rules in your operating currency while viewing local equivalents in Home & Finance.';
    }
  }
  const count = Object.keys(rates).length;
  $('fxAutoChk').checked = fx.autoUpdate !== false;
  $('fxIntSel').value = String(fx.intervalHours || 6);
  $('fxStatusBadge').textContent = isFxLive ? 'Auto Live' : 'Baseline';
  $('fxStatusBadge').className = isFxLive ? 'pill pill-ok' : 'pill pill-warn';
  $('fxInfoBox').textContent = fx.lastUpdatedAtMs > 0
    ? `Base: ${baseCur} · ${count} currencies via ${fx.provider} · Updated ${fmtDateTime(fx.lastUpdatedAtMs)}`
    : `Base: ${baseCur} · ${count} baseline currencies, click Update Rates Now`;

  const term = $('fxSearchIn').value.trim().toUpperCase();
  const codes = Object.keys(rates).filter((c) => c !== baseCur && (!term || c.includes(term))).sort();
  if ($('fxRatesTitle')) {
    $('fxRatesTitle').textContent = isFxLive ? t('set.fxRatesTitle') : t('set.fxOfflineTitle');
  }
  const box = $('fxRatesList');
  box.replaceChildren();
  const basePerUsd = Number(rates[baseCur]) || 1;
  for (const code of codes.slice(0, 80)) {
    const unitInBase = basePerUsd / (Number(rates[code]) || 1);
    const row = document.createElement('div');
    row.className = 'fin-deduct-row';
    row.style.borderBottom = '1px solid var(--border-soft)';
    row.style.padding = '6px 2px';
    if (unitInBase < 0.05) {
      const codePerBase = (Number(rates[code]) || 1) / basePerUsd;
      row.innerHTML = `<span class="fx-rate-code">1 ${baseCur}</span><span style="font-family:var(--font-mono);">${fmtMoney(codePerBase, code)}</span>`;
    } else {
      const mult = unitInBase < 0.5 ? 100 : 1;
      row.innerHTML = `<span class="fx-rate-code">${mult.toLocaleString('en-US')} ${code}</span><span style="font-family:var(--font-mono);">${fmtMoney(unitInBase * mult, baseCur)}</span>`;
    }
    box.append(row);
  }
}

// -------------------------------------------------- Event Wiring ------------

function bindAllEvents() {
  $('brandMark').innerHTML = APP_MARK_SVG;
  $('splashMark').innerHTML = APP_MARK_SVG;
  $('toast')?.addEventListener('click', () => { if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; } $('toast').classList.remove('toast-visible'); });
  $('obSkipSlBtn')?.addEventListener('click', () => {
    $('obValidationMsg').textContent = '';
    obState.streamlabsToken = '';
    obStep = 3;
    renderOnboardingStepChrome('next');
  });

  // Onboarding navigation
  $('obBaseCurrency').addEventListener('change', () => {
    obCurrencyTouched = true;
    updateOnboardingCurrencyPreview();
  });
  $('obCancelAddBtn').addEventListener('click', () => {
    if (helloTimer) { clearInterval(helloTimer); helloTimer = null; }
    $('onboardingRoot').hidden = true;
    $('appRoot').hidden = false;
    document.body.classList.add('in-workspace');
    $('tbTrayBtn').hidden = !document.body.classList.contains('is-desktop');
    requestAnimationFrame(() => updateNavThumb(true));
  });
  $('obBackBtn').addEventListener('click', () => {
    if (obStep > 0) { obStep -= 1; renderOnboardingStepChrome('prev'); }
  });
  $('obNextBtn').addEventListener('click', async () => {
    if (obStep === 1) {
      obState.name = $('obProfName').value.trim() || 'Main Channel';
      obState.handle = $('obProfHandle').value.trim();
      obState.baseCurrency = $('obBaseCurrency').value || 'USD';
    } else if (obStep === 2) {
      const tok = $('obSlToken').value.trim();
      if (!tok) {
        $('obValidationMsg').textContent = t('ob.sl.requiredHint');
        $('obSlToken').focus();
        return;
      }
      obState.streamlabsToken = tok;
    } else if (obStep === 3) {
      obState.twitchSplitCutPct = Number($('obTwSplitSelect').value) || 50;
    } else if (obStep === 4) {
      renderOnboardingStep5Setup();
    } else if (obStep === 5) {
      await finishOnboarding();
      return;
    }
    obStep += 1;
    renderOnboardingStepChrome('next');
  });

  $('obSlVerifyBtn').addEventListener('click', async () => {
    const tok = $('obSlToken').value.trim();
    const badge = $('obSlVerifyStatus');
    badge.hidden = false;
    badge.className = 'pill';
    badge.textContent = 'Checking…';
    const r = await api('/api/integrations/streamlabs/verify', { method: 'POST', body: { socketToken: tok } });
    if (r.ok && r.data?.ok) {
      obState.streamlabsVerified = true;
      badge.className = 'pill pill-ok';
      badge.textContent = 'Connected ✓';
    } else {
      badge.className = 'pill pill-danger';
      badge.textContent = r.data?.error || 'Verification failed';
    }
  });

  document.querySelectorAll('[data-stream-plat]').forEach((b) => {
    b.addEventListener('click', () => {
      const p = b.dataset.streamPlat;
      if (obState.streamPlatforms.has(p)) {
        if (obState.streamPlatforms.size > 1) obState.streamPlatforms.delete(p);
      } else {
        obState.streamPlatforms.add(p);
      }
      b.classList.toggle('is-selected', obState.streamPlatforms.has(p));
      if ($('obYtHintWrap')) $('obYtHintWrap').hidden = !obState.streamPlatforms.has('youtube');
      $('obTwSplitWrap').hidden = !obState.streamPlatforms.has('twitch');
    });
  });

  // Main navigation & sub-tabs
  document.querySelectorAll('.nav-btn[data-view]').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  document.querySelectorAll('[data-goto]').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.goto)));

  document.querySelectorAll('[data-fin-tab]').forEach((b) => {
    b.addEventListener('click', () => {
      const tId = b.dataset.finTab;
      syncTabAria('[data-fin-tab]', (x) => x === b);
      $('finPanelOverview').hidden = tId !== 'overview';
      $('finPanelLedger').hidden = tId !== 'ledger';
      $('finPanelSessions').hidden = tId !== 'sessions';
      $('finPanelFees').hidden = tId !== 'fees';
    });
  });
  document.querySelectorAll('[data-timer-tab]').forEach((b) => {
    b.addEventListener('click', () => switchTimerTab(b.dataset.timerTab));
  });
  $('timerGoRulesBtn')?.addEventListener('click', () => switchTimerTab('tiers'));
  document.querySelectorAll('[data-integ-tab]').forEach((b) => {
    b.addEventListener('click', () => {
      const tId = b.dataset.integTab;
      syncTabAria('[data-integ-tab]', (x) => x === b);
      $('integPanelSockets').hidden = tId !== 'sockets';
      $('integPanelWebhooks').hidden = tId !== 'webhooks';
      $('integPanelTest').hidden = tId !== 'test';
      $('integPanelPayloads').hidden = tId !== 'payloads';
      if (tId === 'payloads') loadPayloadLogs();
    });
  });
  document.querySelectorAll('[data-set-tab]').forEach((b) => {
    b.addEventListener('click', () => {
      const tId = b.dataset.setTab;
      syncTabAria('[data-set-tab]', (x) => x === b);
      $('setPanelYoutube').hidden = tId !== 'youtube';
      $('setPanelTwitch').hidden = tId !== 'twitch';
      $('setPanelCurrency').hidden = tId !== 'currency';
      $('setPanelDesktop').hidden = tId !== 'desktop';
    });
  });

  // WAI-ARIA keyboard navigation for all tablists (horizontal & vertical #mainNav)
  document.addEventListener('keydown', (e) => {
    const tab = e.target.closest('[role="tab"]');
    if (!tab) return;
    const list = tab.closest('[role="tablist"]');
    if (!list) return;
    const tabs = [...list.querySelectorAll('[role="tab"]:not([hidden]):not(:disabled)')];
    const idx = tabs.indexOf(tab);
    if (idx < 0 || tabs.length < 2) return;
    const isVert = list.id === 'mainNav';
    let nextIdx = -1;
    if (e.key === (isVert ? 'ArrowDown' : 'ArrowRight')) nextIdx = (idx + 1) % tabs.length;
    else if (e.key === (isVert ? 'ArrowUp' : 'ArrowLeft')) nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      tabs[nextIdx].focus();
      tabs[nextIdx].click();
    }
  });

  // Profile Popover Menu
  $('profileMenuBtn').addEventListener('click', (e) => { e.stopPropagation(); toggleProfilePopover(); });
  document.addEventListener('click', (e) => {
    if (!$('profilePopover').hidden && !e.target.closest('#profilePopover') && !e.target.closest('#profileMenuBtn')) {
      toggleProfilePopover(false);
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('profilePopover').hidden) {
      toggleProfilePopover(false);
      $('profileMenuBtn')?.focus();
    }
  });
  document.querySelectorAll('[data-theme-choice]').forEach((b) => {
    b.addEventListener('click', async () => {
      const mode = b.dataset.themeChoice;
      applyAppearance(mode, true);
      if (bootData) bootData.appearance = mode;
      await api('/api/app/settings', { method: 'PUT', body: { appearance: mode } });
    });
  });
  $('popProfileList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-switch-profile]');
    if (!btn) return;
    toggleProfilePopover(false);
    const r = await api('/api/profiles/switch', { method: 'POST', body: { profileId: btn.dataset.switchProfile } });
    if (r.ok) { await hydrateActiveWorkspace(); showToast(`Switched to ${r.data.profile.name}`); }
  });
  $('popAddBtn').addEventListener('click', () => { toggleProfilePopover(false); openOnboarding({ addingAnother: true }); });
  $('popEditBtn').addEventListener('click', () => {
    toggleProfilePopover(false);
    if (!activeProfile) return;
    $('edProfName').value = activeProfile.name;
    $('edProfHandle').value = activeProfile.handle || '';
    edProfAvatarColor = activeProfile.avatarColor || '#0071e3';
    const renderEditSwatches = () => {
      const box = $('edProfSwatches');
      if (!box) return;
      box.replaceChildren();
      for (const hex of AVATAR_COLORS) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `ob-swatch${edProfAvatarColor === hex ? ' is-selected' : ''}`;
        b.style.backgroundColor = hex;
        b.setAttribute('aria-label', `Profile color ${hex}`);
        b.addEventListener('click', () => {
          edProfAvatarColor = hex;
          renderEditSwatches();
        });
        box.append(b);
      }
    };
    renderEditSwatches();
    $('editProfileDialog').showModal();
  });
  $('editProfileDialog').addEventListener('close', async () => {
    if ($('editProfileDialog').returnValue !== 'confirm' || !activeProfile) return;
    const r = await api(`/api/profiles/${encodeURIComponent(activeProfile.id)}`, {
      method: 'PATCH',
      body: {
        name: $('edProfName').value,
        handle: $('edProfHandle').value,
        avatarColor: edProfAvatarColor,
      },
    });
    if (r.ok) { await hydrateActiveWorkspace(); showToast('Profile updated'); }
  });
  const triggerBackupDownload = () => {
    if (!activeProfile) return;
    window.location.href = `/api/profiles/${encodeURIComponent(activeProfile.id)}/backup`;
    showToast('Downloading .stbackup file');
  };
  $('popBackupBtn').addEventListener('click', () => { toggleProfilePopover(false); triggerBackupDownload(); });
  $('setExportBakBtn').addEventListener('click', triggerBackupDownload);
  $('delProfBackupFirstBtn').addEventListener('click', triggerBackupDownload);
  const triggerBackupImport = () => { $('backupFileInput').value = ''; $('backupFileInput').click(); };
  $('popImportBtn').addEventListener('click', () => { toggleProfilePopover(false); triggerBackupImport(); });
  $('setImportBakBtn').addEventListener('click', triggerBackupImport);
  $('backupFileInput').addEventListener('change', async () => {
    const file = $('backupFileInput').files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const r = await api('/api/profiles/import', { method: 'POST', body: parsed });
      if (r.ok) { await hydrateActiveWorkspace(); showToast(`Imported ${r.data.profile.name}`); }
      else showToast('Invalid .stbackup file');
    } catch { showToast('Could not read backup file'); }
  });

  $('popDeleteBtn').addEventListener('click', () => {
    toggleProfilePopover(false);
    if (!activeProfile) return;
    $('delProfDesc').textContent = `Permanently deletes "${activeProfile.name}" and its local SQLite database. Export a backup first if you want to keep financial records.`;
    $('delProfConfirmInput').value = '';
    $('delProfConfirmBtn').disabled = true;
    $('deleteProfileDialog').showModal();
  });
  $('delProfConfirmInput').addEventListener('input', () => {
    $('delProfConfirmBtn').disabled = $('delProfConfirmInput').value.trim() !== (activeProfile?.name || '');
  });
  $('deleteProfileDialog').addEventListener('close', async () => {
    if ($('deleteProfileDialog').returnValue !== 'confirm' || !activeProfile) return;
    const r = await api(`/api/profiles/${encodeURIComponent(activeProfile.id)}`, { method: 'DELETE' });
    if (r.ok) { await hydrateActiveWorkspace(); showToast('Profile deleted'); }
  });

  // Home & Timer Actions
  const doToggle = () => sendTimerCommand({ type: snapshot && snapshot.state === 'running' ? 'pause' : 'resume' });
  $('toggleBtn').addEventListener('click', doToggle);
  $('homeToggleBtn').addEventListener('click', doToggle);
  $('homeAdd5Btn').addEventListener('click', () => sendTimerCommand({ type: 'add', amountMs: 300_000 }));
  $('homeCopyObsBtn').addEventListener('click', () => copyText(buildObsUrl(false), 'Copied OBS Browser Source URL'));
  $('homeQaRush').addEventListener('click', async () => {
    overlayCfg.rushOn = !overlayCfg.rushOn;
    await api('/api/overlay-config', { method: 'PUT', body: { rushOn: overlayCfg.rushOn } });
    loadHome();
    showToast(overlayCfg.rushOn ? 'Billing Rush ON' : 'Billing Rush OFF');
  });
  $('homeQaCycle').addEventListener('click', () => { switchView('finance'); document.querySelector('[data-fin-tab="sessions"]').click(); });
  $('homeQaExport').addEventListener('click', () => { finExportFromLedger = false; finExportScopeOverride = null; $('finExpDesc').textContent = 'Exporting current revenue session.'; $('finExportDialog').showModal(); });

  document.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => sendTimerCommand({ type: 'add', amountMs: Number(b.dataset.add) * 1000 })));
  document.querySelectorAll('[data-sub]').forEach((b) => b.addEventListener('click', () => sendTimerCommand({ type: 'subtract', amountMs: Number(b.dataset.sub) * 1000 })));
  $('setMinutesBtn').addEventListener('click', () => {
    const raw = $('setMinutesIn').value.trim();
    const val = Number(raw);
    if (raw === '' || !Number.isFinite(val) || val < 0) { showToast('Enter a valid number of minutes'); return; }
    if (val === 0) { $('resetTimerDialog').showModal(); return; }
    sendTimerCommand({ type: 'set', amountMs: Math.round(val) * 60_000 });
  });
  const readAdjMs = () => ((Number($('adjH').value) || 0) * 3600 + (Number($('adjM').value) || 0) * 60 + (Number($('adjS').value) || 0)) * 1000;
  $('adjAddBtn').addEventListener('click', () => sendTimerCommand({ type: 'add', amountMs: readAdjMs() }));
  $('adjSubBtn').addEventListener('click', () => sendTimerCommand({ type: 'subtract', amountMs: readAdjMs() }));
  $('adjSetBtn').addEventListener('click', () => {
    const hRaw = $('adjH').value.trim();
    const mRaw = $('adjM').value.trim();
    const sRaw = $('adjS').value.trim();
    if (hRaw === '' && mRaw === '' && sRaw === '') { showToast('Enter hours, minutes, or seconds first'); return; }
    const ms = readAdjMs();
    if (ms === 0) { $('resetTimerDialog').showModal(); return; }
    sendTimerCommand({ type: 'set', amountMs: ms });
  });
  $('resetTimerBtn').addEventListener('click', () => $('resetTimerDialog').showModal());
  $('resetTimerDialog').addEventListener('close', () => { if ($('resetTimerDialog').returnValue === 'confirm') sendTimerCommand({ type: 'reset' }); });
  $('resetAddedBtn').addEventListener('click', async () => {
    const cfm = await openConfirmDialog({
      title: 'Clear Total Time Added?',
      desc: 'Resets the Total Time Added display counter to 0h 0m. Past donation records remain in History.',
      confirmLabel: 'Clear Counter',
    });
    if (!cfm.confirmed) return;
    await api('/api/stats/reset-added', { method: 'POST' });
    await loadDonations();
    showToast('Reset Total Time Added to 0h 0m');
  });

  // Donations
  $('donoSource').addEventListener('change', syncDonoFormMode);
  $('donoCurrency').addEventListener('change', syncDonoFormMode);
  $('donoAmount').addEventListener('input', updateDonoPreviewPill);
  $('donoSubmitBtn').addEventListener('click', async () => {
    const src = $('donoSource').value;
    const isYtMem = src === 'yt_member' || src === 'yt_gift_member';
    const isTwSub = src === 'twitch_sub' || src === 'twitch_gift_sub';
    const isUnits = src === 'yt_jewels' || src === 'twitch_bits';
    const isPrime = src === 'twitch_prime';
    const txType = (isYtMem || isTwSub || isUnits || isPrime) ? src : (src === 'SuperChat' ? 'yt_superchat' : 'cash_tip');
    const body = { provider: src, txType, gifterName: $('donoGifter').value, message: $('donoMessage').value };
    if (txType === 'cash_tip' || txType === 'yt_superchat') {
      body.amount = Number($('donoAmount').value);
      body.currency = $('donoCurrency').value || getCurrency();
    } else if (isYtMem) {
      body.levelName = $('donoYtLevel').value;
      body.quantity = Number($('donoYtQty').value) || 1;
    } else if (isTwSub) {
      body.tierKey = $('donoTwTier').value;
      body.quantity = Number($('donoTwQty').value) || 1;
    } else if (isUnits) {
      body.units = Number($('donoUnitsIn').value) || 100;
    }
    const r = await api('/api/donations/manual', { method: 'POST', body });
    if (r.ok) {
      $('donoGifter').value = '';
      $('donoMessage').value = '';
      await link?.refresh();
      await loadDonations();
      showToast(r.data.creditMs > 0 ? `Added +${fmtDuration(r.data.creditMs)}` : 'Recorded (timer unchanged)');
    } else {
      showToast(r.data?.error || 'Enter a valid donation amount');
    }
  });
  $('donoModeRulesLink')?.addEventListener('click', () => { switchView('timer'); document.querySelector('[data-timer-tab="tiers"]')?.click(); });
  bindEnter('donoGifter', () => $('donoSubmitBtn').click());
  bindEnter('donoAmount', () => $('donoSubmitBtn').click());
  bindEnter('donoMessage', () => $('donoSubmitBtn').click());
  bindEnter('newTierMin', () => $('addTierBtn').click());
  $('donoSearch').addEventListener('input', renderDonationsTable);
  $('donoSort').addEventListener('change', renderDonationsTable);
  $('donoRefreshBtn').addEventListener('click', loadDonations);
  $('donoSelectBtn').addEventListener('click', () => { donoSelectMode = true; renderDonationsTable(); });
  $('donoSelDoneBtn').addEventListener('click', () => { donoSelectMode = false; donoSelected.clear(); renderDonationsTable(); });
  $('donoSelectAll').addEventListener('change', () => {
    if ($('donoSelectAll').checked) donations.forEach((d) => donoSelected.add(d.eventId));
    else donoSelected.clear();
    renderDonationsTable();
  });
  $('donoDelSelBtn').addEventListener('click', async () => {
    const cnt = donoSelected.size;
    if (cnt === 0) return;
    const cfm = await openConfirmDialog({
      title: `Delete ${cnt} selected donation(s)?`,
      desc: 'This removes the selected donation record(s) from History and Finance.',
      confirmLabel: 'Delete',
      checkLabel: 'Also subtract credited time from the timer',
      checkDefault: false,
    });
    if (!cfm.confirmed) return;
    const r = await api('/api/donations/delete', { method: 'POST', body: { eventIds: [...donoSelected], subtractFromTimer: cfm.checked } });
    if (r.ok) { donoSelected.clear(); donoSelectMode = false; await loadDonations(); showToast(cfm.checked ? `Removed ${r.data.deletedCount} item(s) and subtracted time` : `Removed ${r.data.deletedCount} item(s) (timer unchanged)`); }
  });
  $('donoBody').addEventListener('click', async (e) => {
    const mapBtn = e.target.closest('[data-goto-yt-map]');
    if (mapBtn) {
      openYoutubeCatalogSettings();
      return;
    }
    const del = e.target.closest('[data-del-dono]');
    if (del) {
      const cfm = await openConfirmDialog({
        title: 'Remove this donation?',
        desc: 'This deletes the record from History and Finance.',
        confirmLabel: 'Remove',
        checkLabel: 'Also subtract credited time from the timer',
        checkDefault: false,
      });
      if (!cfm.confirmed) return;
      await api('/api/donations/delete', { method: 'POST', body: { eventIds: [del.dataset.delDono], subtractFromTimer: cfm.checked } });
      await loadDonations();
      showToast(cfm.checked ? 'Removed donation and subtracted time' : 'Removed donation (timer unchanged)');
      return;
    }
    const cb = e.target.closest('[data-sel-dono]');
    if (cb) {
      if (cb.checked) donoSelected.add(cb.dataset.selDono);
      else donoSelected.delete(cb.dataset.selDono);
      renderDonationsTable();
    }
  });

  // Finance
  document.querySelectorAll('[data-fin-cur-mode]').forEach((b) => {
    b.addEventListener('click', () => {
      finDisplayMode = b.dataset.finCurMode === 'payout' ? 'payout' : 'base';
      syncTabAria('[data-fin-cur-mode]', (x) => x.dataset.finCurMode === finDisplayMode);
      if (finData) {
        renderFinanceOverview(finData.overview);
        renderFinanceLedger(finData.ledger);
        renderFinanceSessions(finData.overview);
      }
    });
  });
  $('finScopeSel').addEventListener('change', () => { finScope = $('finScopeSel').value; $('finLdSess').value = finScope; loadFinance(); });
  $('finNewSessBtn').addEventListener('click', () => { document.querySelector('[data-fin-tab="sessions"]').click(); });
  $('finStartCycleBtn').addEventListener('click', async () => {
    const r = await api('/api/finance/sessions/reset', {
      method: 'POST',
      body: {
        closingLabel: $('finCloseLbl').value,
        nextLabel: $('finNextLbl').value,
        nextNotes: $('finNextNotes').value,
        alsoResetAdded: $('finAlsoAdded').checked,
      },
    });
    if (r.ok) {
      finScope = 'current';
      $('finCloseLbl').value = ''; $('finNextLbl').value = ''; $('finNextNotes').value = ''; $('finAlsoAdded').checked = false;
      await loadFinance();
      showToast(`Started ${r.data.activeSession.label} from 0`);
    }
  });
  $('finExportBtn').addEventListener('click', () => { finExportScopeOverride = null; finExportFromLedger = false; $('finExpDesc').textContent = `Exporting "${finData?.overview?.scope?.label || 'Current'}"`; $('finExportDialog').showModal(); });
  $('finLdExpBtn').addEventListener('click', () => { finExportScopeOverride = null; finExportFromLedger = true; $('finExpDesc').textContent = `Exporting ${finData?.ledger?.totalMatched || 0} filtered transactions.`; $('finExportDialog').showModal(); });
  document.querySelectorAll('[data-exp-fmt]').forEach((b) => b.addEventListener('click', () => { $('finExportDialog').close(); doFinanceExport(b.dataset.expFmt); }));
  document.querySelectorAll('[data-quick-exp]').forEach((b) => b.addEventListener('click', () => { finExportScopeOverride = null; finExportFromLedger = false; doFinanceExport(b.dataset.quickExp); }));

  [$('finSearch'), $('finMinGross')].forEach((i) => i.addEventListener('input', loadFinance));
  [$('finLdSess'), $('finLdChan'), $('finLdCur'), $('finFromDt'), $('finToDt'), $('finSort'), $('finIncDel')].forEach((i) => i.addEventListener('change', loadFinance));
  $('finClearBtn').addEventListener('click', () => {
    $('finSearch').value = ''; $('finLdChan').value = 'all'; $('finLdCur').value = 'all';
    $('finFromDt').value = ''; $('finToDt').value = ''; $('finMinGross').value = ''; $('finSort').value = 'latest'; $('finIncDel').checked = false;
    loadFinance();
  });
  $('finLdBody').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-inspect-tx]');
    if (btn) { openTxInspector(btn.dataset.inspectTx); return; }
    const tr = e.target.closest('tr[data-tx-id]');
    if (tr) openTxInspector(tr.dataset.txId);
  });
  $('finDetCopyBtn').addEventListener('click', () => copyText(finInspectEventId, 'Copied Event ID'));
  $('finSessList').addEventListener('click', (e) => {
    const o = e.target.closest('[data-open-sess]');
    if (o) { $('finLdSess').value = o.dataset.openSess; document.querySelector('[data-fin-tab="ledger"]').click(); loadFinance(); return; }
    const x = e.target.closest('[data-exp-sess]');
    if (x) { finExportScopeOverride = x.dataset.expSess; finExportFromLedger = false; $('finExpDesc').textContent = 'Exporting archived revenue cycle.'; $('finExportDialog').showModal(); }
  });
  $('finFeeMatrix').addEventListener('input', updateFinFormulaSim);
  [$('finTaxPct'), $('finTaxBasis'), $('finSimChan'), $('finSimAmt')].forEach((c) => { c.addEventListener('input', updateFinFormulaSim); c.addEventListener('change', updateFinFormulaSim); });
  $('finSaveFeesBtn').addEventListener('click', async () => {
    const r = await api('/api/finance/config', { method: 'PUT', body: readFinFeeControls() });
    if (r.ok) { await loadFinance(); showToast('Saved financial fee rules'); }
  });
  $('finRecalcBtn').addEventListener('click', async () => {
    const saveRes = await api('/api/finance/config', { method: 'PUT', body: readFinFeeControls() });
    if (!saveRes.ok) { showToast('Could not save fee rules'); return; }
    const r = await api('/api/finance/recalculate', { method: 'POST', body: { scope: 'current' } });
    if (r.ok) { await loadFinance(); showToast(`Saved rules & recalculated ${r.data.updatedCount} active transaction(s)`); }
  });

  // Rules & Catalogs (instant auto-save so no customization is ever lost)
  $('addTierBtn').addEventListener('click', () => {
    const min = Number($('newTierMin').value);
    const ms = ((Number($('newTierH').value) || 0) * 3600 + (Number($('newTierM').value) || 0) * 60 + (Number($('newTierS').value) || 0)) * 1000;
    if (min > 0 && ms > 0) {
      draftRules.tiers = draftRules.tiers.filter((x) => x.minimumAmount !== min);
      draftRules.tiers.push({ minimumAmount: min, creditMs: ms });
      draftRules.tiers.sort((a, b) => b.minimumAmount - a.minimumAmount);
      renderRulesUi();
      saveRulesToServer('Saved donation tier');
    }
  });
  $('rulesTierList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-rm-tier]');
    if (b && draftRules.tiers.length > 1) {
      draftRules.tiers = draftRules.tiers.filter((x) => x.minimumAmount !== Number(b.dataset.rmTier));
      renderRulesUi();
      saveRulesToServer('Removed donation tier');
    }
  });
  $('rulesMode').addEventListener('change', () => saveRulesToServer('Saved matching mode'));
  ['trCashTips', 'trYtSc', 'trYtMem', 'trYtGift', 'trYtJewels', 'trTwSub', 'trTwPrime', 'trTwGift', 'trTwBits'].forEach((id) => {
    $(id)?.addEventListener('change', () => saveRulesToServer('Saved timer trigger'));
  });
  $('rulesCurBadge')?.addEventListener('click', () => {
    switchView('settings');
    document.querySelector('[data-set-tab="currency"]')?.click();
    $('setBaseCurSelect')?.focus();
  });
  // Global 1-click YouTube/Twitch Catalog jumps & native Tauri external browser opener
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-open-yt-catalog]')) {
      openYoutubeCatalogSettings();
      return;
    }
    if (e.target.closest('[data-open-tw-catalog]')) {
      switchView('settings');
      document.querySelector('[data-set-tab="twitch"]')?.click();
      return;
    }
    const extLink = e.target.closest('a[target="_blank"][href^="https://"]');
    if (extLink && window.__TAURI_INTERNALS__?.invoke) {
      e.preventDefault();
      window.__TAURI_INTERNALS__.invoke('open_external_url', { url: extLink.href }).catch(() => {});
    }
  });

  // Auto-Detected YouTube Membership 1-Click Resolver
  $('ytDiscoveredList').addEventListener('click', async (e) => {
    const retro = Boolean($('ytResolveRetroChk')?.checked);
    const linkBtn = e.target.closest('[data-yt-disc-link]');
    if (linkBtn) {
      const rawName = linkBtn.dataset.ytDiscLink;
      const sel = $('ytDiscoveredList').querySelector(`[data-yt-disc-sel="${CSS.escape(rawName)}"]`);
      const targetId = sel ? sel.value : '';
      if (!targetId) return;
      linkBtn.disabled = true;
      await resolveYoutubeLevelAction({ rawLevelName: rawName, action: 'link_alias', targetLevelId: targetId, retroactive: retro, applyTimerDelta: retro });
      return;
    }
    const retroBtn = e.target.closest('[data-yt-disc-retro]');
    if (retroBtn) {
      retroBtn.disabled = true;
      await resolveYoutubeLevelAction({ rawLevelName: retroBtn.dataset.ytDiscRetro, action: 'retroactive_only', retroactive: true, applyTimerDelta: true });
      return;
    }
    const createBtn = e.target.closest('[data-yt-disc-create]');
    if (createBtn) {
      const rawName = createBtn.dataset.ytDiscCreate;
      pendingDiscCreateLevel = rawName;
      const cur = draftRules?.baseCurrency || getCurrency();
      $('ytDiscCreateName').value = rawName;
      $('ytDiscCreatePriceLbl').textContent = `Price (${cur})`;
      $('ytDiscCreatePrice').value = cur === 'IDR' ? '50000' : (cur === 'JPY' ? '1190' : (cur === 'KRW' ? '12000' : '10'));
      $('ytDiscCreateMode').value = 'fixed_time';
      $('ytDiscCreateMin').value = '15';
      $('ytDiscCreateRetro').checked = retro;
      $('ytCreateDiscoveredDialog').showModal();
      return;
    }
    const dismBtn = e.target.closest('[data-yt-disc-dismiss]');
    if (dismBtn) {
      dismBtn.disabled = true;
      await resolveYoutubeLevelAction({ rawLevelName: dismBtn.dataset.ytDiscDismiss, action: 'dismiss' });
    }
  });

  $('ytCreateDiscoveredDialog').addEventListener('close', async () => {
    if ($('ytCreateDiscoveredDialog').returnValue !== 'confirm') return;
    const rawName = $('ytDiscCreateName').value.trim() || pendingDiscCreateLevel;
    if (!rawName) return;
    const retro = Boolean($('ytDiscCreateRetro').checked);
    await resolveYoutubeLevelAction({
      rawLevelName: rawName,
      action: 'create_level',
      newLevel: {
        price: Number($('ytDiscCreatePrice').value) || 0,
        creditMode: $('ytDiscCreateMode').value,
        fixedMs: Math.max(0, Math.round(Number($('ytDiscCreateMin').value) || 0)) * 60000,
      },
      retroactive: retro,
      applyTimerDelta: retro,
    });
  });

  $('ytAddLvlBtn').addEventListener('click', () => {
    const name = $('ytNewName').value.trim();
    const price = Number($('ytNewPrice').value);
    if (!name || !Number.isFinite(price)) return;
    draftRules.eventRules.ytLevels.push({
      id: `yt-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      name, price, creditMode: $('ytNewMode').value, fixedMs: (Number($('ytNewMin').value) || 10) * 60000, isDefault: false, aliases: [],
    });
    $('ytNewName').value = ''; $('ytNewPrice').value = '';
    renderCatalogsUi();
    saveRulesToServer('Saved YouTube level');
  });
  $('ytLevelsList').addEventListener('click', (e) => {
    const defBtn = e.target.closest('[data-yt-default]');
    if (defBtn) {
      const idx = Number(defBtn.dataset.ytDefault);
      draftRules.eventRules.ytLevels.forEach((lvl, i) => { lvl.isDefault = (i === idx); });
      renderCatalogsUi();
      saveRulesToServer('Updated default YouTube level');
      return;
    }
    const rmAliasBtn = e.target.closest('[data-rm-yt-alias]');
    if (rmAliasBtn) {
      const idx = Number(rmAliasBtn.dataset.ytIdx);
      const alias = rmAliasBtn.dataset.rmYtAlias;
      const lvl = draftRules.eventRules.ytLevels[idx];
      if (lvl && Array.isArray(lvl.aliases)) {
        lvl.aliases = lvl.aliases.filter((a) => a !== alias);
        renderCatalogsUi();
        saveRulesToServer('Removed YouTube alias');
      }
      return;
    }
    const b = e.target.closest('[data-rm-yt]');
    if (b && draftRules.eventRules.ytLevels.length > 1) {
      draftRules.eventRules.ytLevels = draftRules.eventRules.ytLevels.filter((x) => x.name !== b.dataset.rmYt);
      renderCatalogsUi();
      saveRulesToServer('Removed YouTube level');
    }
  });
  $('ytLevelsList').addEventListener('change', (e) => {
    if (e.target.matches('[data-yt-idx][data-yt-f]')) {
      saveRulesToServer('Saved YouTube level');
    }
  });
  $('twTierMatrix').addEventListener('change', () => scheduleRulesAutoSave('Saved Twitch catalog'));
  $('saveYtBtn').addEventListener('click', () => saveRulesToServer('Saved YouTube catalog'));
  $('saveTwBtn').addEventListener('click', () => saveRulesToServer('Saved Twitch catalog'));

  // OBS Overlay (instant live preview + immediate save on selects/toggles, debounced auto-save on text/number inputs)
  [$('ovBg'), $('ovPos'), $('ovShowTotal'), $('ovPopup')].forEach((c) => {
    c.addEventListener('change', () => { applyObsPreview(); flushOverlaySave({ showNotice: false }); });
  });
  [$('ovTimerName'), $('ovTotalName'), $('ovSize'), $('ovOpacity')].forEach((c) => {
    const onEdit = () => { applyObsPreview(); scheduleOverlayAutoSave(); };
    c.addEventListener('input', onEdit);
    c.addEventListener('change', onEdit);
  });
  $('obsCopyBtn').addEventListener('click', () => copyText(buildObsUrl(false), 'Copied Timer OBS URL'));
  $('obsRevealBtn').addEventListener('click', () => { obsRevealed = !obsRevealed; applyObsPreview(); });
  $('obsRushBtn').addEventListener('click', async () => {
    if (overlayDirty) await flushOverlaySave({ showNotice: false });
    overlayCfg.rushOn = !overlayCfg.rushOn;
    await api('/api/overlay-config', { method: 'PUT', body: { rushOn: overlayCfg.rushOn } });
    applyObsPreview();
    showToast(overlayCfg.rushOn ? 'Billing Rush active' : 'Billing Rush stopped');
  });
  $('ovSaveBtn').addEventListener('click', () => flushOverlaySave({ showNotice: true }));

  // Sidebar collapse & Goals / OBS Studio tab switching
  $('sidebarToggleBtn')?.addEventListener('click', () => {
    const next = document.body.classList.toggle('sidebar-collapsed');
    try { localStorage.setItem('st_sidebar_collapsed', next ? '1' : '0'); } catch { /* ignore */ }
  });
  document.querySelectorAll('[data-goal-tab]').forEach((b) => {
    b.addEventListener('click', () => switchGoalTab(b.dataset.goalTab));
  });
  document.querySelectorAll('[data-obs-tab]').forEach((b) => {
    b.addEventListener('click', () => switchObsTab(b.dataset.obsTab));
  });

  // Goals & Milestones complete interactive wiring
  const onGoalSelected = (selId) => {
    selectedGoalId = $(selId).value;
    renderGoalsUi();
  };
  ['goalSelect', 'obsGoalSelect', 'obsMsSelect'].forEach((id) => {
    $(id)?.addEventListener('change', () => onGoalSelected(id));
  });
  $('goalNewBtn')?.addEventListener('click', async () => {
    const r = await api('/api/goals', { method: 'POST', body: { title: `Goal #${goalsList.length + 1}` } });
    if (r.ok && r.data?.goal) {
      goalsList = r.data.goals || goalsList;
      selectedGoalId = r.data.goal.goalId;
      renderGoalsUi();
      renderHomeGoalPulse(goalsList);
      $('goalTitleIn')?.focus();
      $('goalTitleIn')?.select();
      showToast(`Created "${r.data.goal.title}"`);
    }
  });
  $('goalDeleteBtn')?.addEventListener('click', async () => {
    const g = activeGoalObj();
    if (!g || goalsList.length <= 1) return;
    const cfm = await openConfirmDialog({
      title: `Delete "${g.title}"?`,
      desc: 'This removes the goal and its custom milestone list permanently.',
      confirmLabel: 'Delete Goal',
    });
    if (!cfm.confirmed) return;
    const r = await api(`/api/goals/${encodeURIComponent(g.goalId)}`, { method: 'DELETE' });
    if (r.ok && Array.isArray(r.data?.goals)) {
      goalsList = r.data.goals;
      selectedGoalId = goalsList[0]?.goalId || '';
      renderGoalsUi();
      renderHomeGoalPulse(goalsList);
      showToast('Deleted goal');
    }
  });
  $('goalCopyObsBtn')?.addEventListener('click', () => copyText(buildGoalObsUrl('goal', false), 'Copied Donation Goal OBS URL'));
  $('goalOpenObsBtn')?.addEventListener('click', () => { switchView('overlay'); switchObsTab('goal'); });
  $('goalOpenMsObsBtn')?.addEventListener('click', () => { switchView('overlay'); switchObsTab('milestones'); });
  $('obsMsEditBtn')?.addEventListener('click', () => { switchView('goals'); switchGoalTab('milestones'); });
  $('goalJumpMsBtn')?.addEventListener('click', () => switchGoalTab('milestones'));
  $('goalEnableMultiBtn')?.addEventListener('click', () => patchActiveGoal({ mode: 'multi' }, 'Enabled Multi-Target Mode'));

  $('goalTitleIn')?.addEventListener('input', () => {
    const g = activeGoalObj();
    if (!g) return;
    g.title = $('goalTitleIn').value || 'Donation Goal';
    $('goalLivePreviewBox').innerHTML = renderGoalBarPreviewHtml(g);
    scheduleGoalPatch({ title: $('goalTitleIn').value });
  });
  $('goalMultiChk')?.addEventListener('change', () => {
    patchActiveGoal({ mode: $('goalMultiChk').checked ? 'multi' : 'single' }, $('goalMultiChk').checked ? 'Multi-Target Mode enabled' : 'Single-Target Mode enabled');
  });
  $('goalMultiDispSel')?.addEventListener('change', () => {
    patchActiveGoal({ barStyle: { multiDisplayMode: $('goalMultiDispSel').value } });
  });
  [
    ['goalHideBarChk', 'hideProgressBar'],
    ['goalHideAmtChk', 'hideAmount'],
    ['goalShowPctChk', 'showPercentage'],
    ['goalShowCodeChk', 'showCurrencyCode'],
    ['goalShowPayoutChk', 'showPayoutEquivalent'],
  ].forEach(([id, key]) => {
    $(id)?.addEventListener('change', () => {
      const checked = $(id).checked;
      patchActiveGoal({ barStyle: { [key]: checked }, ...(key === 'showCurrencyCode' || key === 'showPayoutEquivalent' ? { boardStyle: { [key]: checked } } : {}) });
    });
  });

  $('goalAutoTrackChk')?.addEventListener('change', () => {
    patchActiveGoal({ autoTrack: $('goalAutoTrackChk').checked }, $('goalAutoTrackChk').checked ? 'Auto-tracking enabled' : 'Auto-tracking paused');
  });
  $('goalSaveAmtBtn')?.addEventListener('click', () => {
    const raw = $('goalCollectedIn').value.trim();
    const amt = Number(raw);
    if (raw === '' || !Number.isFinite(amt) || amt < 0) { showToast('Enter a valid collected amount'); return; }
    patchActiveGoal({ collectedAmount: amt }, 'Saved collected amount');
  });
  $('goalResetAmtBtn')?.addEventListener('click', async () => {
    const cfm = await openConfirmDialog({
      title: 'Reset collected amount to 0?',
      desc: 'Sets this goal progress back to zero. Past donations stay in History.',
      confirmLabel: 'Reset to 0',
    });
    if (!cfm.confirmed) return;
    patchActiveGoal({ collectedAmount: 0 }, 'Reset collected amount to 0');
  });
  $('goalSaveTargetBtn')?.addEventListener('click', () => {
    const raw = $('goalTargetIn').value.trim();
    const tgt = Number(raw);
    if (raw === '' || !Number.isFinite(tgt) || tgt < 0) { showToast('Enter a valid target amount (0 for open counter)'); return; }
    patchActiveGoal({ targetAmount: tgt }, tgt === 0 ? 'Removed target (open counter)' : 'Saved target amount');
  });
  bindEnter('goalCollectedIn', () => $('goalSaveAmtBtn')?.click());
  bindEnter('goalTargetIn', () => $('goalSaveTargetBtn')?.click());
  bindEnter('goalNewMsAmt', () => $('goalAddMsBtn')?.click());
  bindEnter('goalNewMsLabel', () => $('goalAddMsBtn')?.click());

  document.querySelectorAll('[data-goal-preset]').forEach((b) => {
    b.addEventListener('click', () => {
      const preset = b.dataset.goalPreset;
      const pad = (n) => String(n).padStart(2, '0');
      const now = new Date();
      if (preset === 'all') {
        $('goalFromDate').value = '';
        $('goalFromTime').value = '00:00';
      } else if (preset === 'today') {
        $('goalFromDate').value = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
        $('goalFromTime').value = '00:00';
      } else if (preset === 'month') {
        $('goalFromDate').value = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
        $('goalFromTime').value = '00:00';
      } else if (preset === 'session') {
        const sStart = Number(finData?.overview?.session?.startedAtMs) || 0;
        const dt = sStart > 0 ? new Date(sStart) : now;
        $('goalFromDate').value = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
        $('goalFromTime').value = `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
      }
      showToast('Dates filled. Click Calculate & Set to apply.');
    });
  });

  $('goalCalcSetBtn')?.addEventListener('click', async () => {
    const g = activeGoalObj();
    if (!g) return;
    const dateVal = $('goalFromDate').value;
    const timeVal = $('goalFromTime').value || '00:00';
    let sinceMs = 0;
    if (dateVal) {
      const parsed = Date.parse(`${dateVal}T${timeVal}:00`);
      if (Number.isFinite(parsed)) sinceMs = parsed;
    }
    const r = await api(`/api/goals/${encodeURIComponent(g.goalId)}/calculate`, { method: 'POST', body: { sinceMs } });
    if (r.ok && r.data?.goals) {
      goalsList = r.data.goals;
      renderGoalsUi();
      renderHomeGoalPulse(goalsList);
      showToast(`Calculated ${fmtGoalMoney(r.data.calculatedTotal, g.baseCurrency, g.barStyle?.showCurrencyCode !== false)} from ${r.data.matchedCount} donation(s)`);
    }
  });

  $('goalAddMsBtn')?.addEventListener('click', async () => {
    const g = activeGoalObj();
    if (!g) return;
    const amt = Number($('goalNewMsAmt').value);
    const label = $('goalNewMsLabel').value.trim();
    if (!Number.isFinite(amt) || amt <= 0) { showToast('Enter a valid target amount'); return; }
    const nextMs = [...g.milestones.map(({ id, amount, label: lbl }) => ({ id, amount, label: lbl })), { amount: amt, label: label || `Milestone #${g.milestones.length + 1}` }];
    $('goalNewMsAmt').value = '';
    $('goalNewMsLabel').value = '';
    await patchActiveGoal({ milestones: nextMs }, 'Added custom milestone');
  });

  $('goalMsList')?.addEventListener('click', async (e) => {
    const rm = e.target.closest('[data-rm-ms]');
    if (!rm) return;
    const g = activeGoalObj();
    if (!g) return;
    const nextMs = g.milestones.filter((m) => m.id !== rm.dataset.rmMs).map(({ id, amount, label }) => ({ id, amount, label }));
    await patchActiveGoal({ milestones: nextMs }, 'Removed milestone');
  });
  $('goalMsList')?.addEventListener('change', async (e) => {
    if (!e.target.matches('[data-ms-id][data-ms-f]')) return;
    const g = activeGoalObj();
    if (!g) return;
    const nextMs = g.milestones.map((m) => {
      const amtIn = $('goalMsList').querySelector(`[data-ms-id="${CSS.escape(m.id)}"][data-ms-f="amount"]`);
      const lblIn = $('goalMsList').querySelector(`[data-ms-id="${CSS.escape(m.id)}"][data-ms-f="label"]`);
      return {
        id: m.id,
        amount: Math.max(0.01, Number(amtIn?.value) || m.amount),
        label: (lblIn?.value || '').trim() || m.label,
      };
    });
    await patchActiveGoal({ milestones: nextMs }, 'Saved milestone');
  });

  // OBS Studio -> Goal Bar & Milestone Board & Dock styling & copy controls
  $('obsGoalCopyBtn')?.addEventListener('click', () => copyText(buildGoalObsUrl('goal', false), 'Copied Donation Goal OBS URL'));
  $('obsGoalRevealBtn')?.addEventListener('click', () => { obsGoalRevealed = !obsGoalRevealed; renderObsGoalAndMsPreviews(); });
  $('obsMsCopyBtn')?.addEventListener('click', () => copyText(buildGoalObsUrl('milestones', false), 'Copied Milestone Board OBS URL'));
  $('obsMsRevealBtn')?.addEventListener('click', () => { obsMsRevealed = !obsMsRevealed; renderObsGoalAndMsPreviews(); });
  $('obsDockCopyBtn')?.addEventListener('click', () => copyText(buildDockUrl(false), 'Copied OBS Control Dock URL'));
  $('obsDockRevealBtn')?.addEventListener('click', () => { obsDockRevealed = !obsDockRevealed; renderObsDockPanel(); });

  // OBS Studio -> Clock Overlay controls
  $('obsClockCopyBtn')?.addEventListener('click', () => copyText(buildObsClockUrl(false, { compact: Boolean($('ocCompact')?.checked) }), 'Copied Clock OBS URL'));
  $('obsClockCompactCopyBtn')?.addEventListener('click', () => copyText(buildObsClockUrl(false, { compact: true }), 'Copied Compact Clock URL'));
  $('obsClockRevealBtn')?.addEventListener('click', () => { obsClockRevealed = !obsClockRevealed; applyClockObsPreview(); });
  ['ocFormat', 'ocDateFmt', 'ocTz', 'ocShowSec', 'ocShowDate', 'ocShowTz', 'ocCompact', 'ocBg', 'ocPos', 'ocFont', 'ocShowInTimerHud'].forEach((id) => {
    $(id)?.addEventListener('change', () => {
      applyClockObsPreview();
      flushClockOverlaySave({ showNotice: false });
      if (activeObsTab === 'clock') startClockPreviewTick();
    });
  });
  ['ocLabel', 'ocTzCustom', 'ocBgColor', 'ocCardBg', 'ocText', 'ocAccent', 'ocSize', 'ocScale', 'ocOpacity'].forEach((id) => {
    const onEdit = () => { applyClockObsPreview(); scheduleClockOverlaySave(); };
    $(id)?.addEventListener('input', onEdit);
    $(id)?.addEventListener('change', onEdit);
  });

  const saveBarStyleNow = () => {
    const rawOp = Number($('ogOpacity').value);
    const opacity = Number.isFinite(rawOp) ? Math.min(100, Math.max(0, Math.round(rawOp))) : 95;
    patchActiveGoal({
      barStyle: {
        bgMode: $('ogBg').value,
        position: $('ogPos').value,
        themePreset: $('ogTheme').value,
        cardBg: $('ogCardBg').value,
        accentColor: $('ogAccent').value,
        opacity,
        widthPx: Number($('ogWidth').value) || 540,
      },
    });
  };
  $('ogTheme')?.addEventListener('change', () => {
    const p = GOAL_THEME_MAP[$('ogTheme').value];
    if (p) {
      $('ogCardBg').value = p.cardBg;
      $('ogAccent').value = p.accentColor;
      $('ogOpacity').value = String(p.opacity);
    }
    saveBarStyleNow();
  });
  [$('ogBg'), $('ogPos'), $('ogCardBg'), $('ogAccent')].forEach((c) => c?.addEventListener('change', saveBarStyleNow));
  [$('ogOpacity'), $('ogWidth')].forEach((c) => c?.addEventListener('change', saveBarStyleNow));

  const saveBoardStyleNow = () => {
    const rawOp = Number($('omOpacity').value);
    const opacity = Number.isFinite(rawOp) ? Math.min(100, Math.max(0, Math.round(rawOp))) : 92;
    patchActiveGoal({
      boardStyle: {
        layout: $('omLayout').value,
        maxVisible: Number($('omMax').value) || 5,
        bgMode: $('omBg').value,
        position: $('omPos').value,
        cardBg: $('omCardBg').value,
        accentColor: $('omAccent').value,
        opacity,
        widthPx: Number($('omWidth').value) || 340,
        showTotal: $('omShowTotal').checked,
        showCompleted: $('omShowDone').checked,
        showProgressBar: $('omShowBar').checked,
        showAmount: $('omShowAmt').checked,
      },
    });
  };
  [$('omLayout'), $('omMax'), $('omBg'), $('omPos'), $('omCardBg'), $('omAccent'), $('omOpacity'), $('omWidth'), $('omShowTotal'), $('omShowDone'), $('omShowBar'), $('omShowAmt')].forEach((c) => {
    c?.addEventListener('change', saveBoardStyleNow);
  });

  // Tunnel & Webhooks & Simulator
  $('tunnelRelayBtn')?.addEventListener('click', async () => {
    $('tunnelRelayBtn').disabled = true;
    showToast('Connecting Permanent Webhook Relay…');
    const r = await api('/api/tunnel/relay', { method: 'POST', body: {} });
    $('tunnelRelayBtn').disabled = false;
    await loadIntegrations();
    showToast(r.data?.status === 'active' ? 'Permanent Webhook Relay active!' : (r.data?.lastError || 'Relay reconnecting…'));
  });
  $('tunnelStartBtn').addEventListener('click', async () => {
    $('tunnelStartBtn').disabled = true;
    showToast('Starting Cloudflare Quick Tunnel…');
    const r = await api('/api/tunnel/start', { method: 'POST' });
    $('tunnelStartBtn').disabled = false;
    await loadIntegrations();
    showToast(r.data?.publicUrl ? `Tunnel live: ${r.data.publicUrl}` : (r.data?.lastError || 'Tunnel error'));
  });
  $('tunnelCustomBtn').addEventListener('click', async () => {
    const r = await api('/api/tunnel/custom', { method: 'POST', body: { url: $('tunnelUrlInput').value } });
    if (!r.ok || r.data?.rejected || r.data?.status === 'error') {
      showToast(r.data?.lastError || r.data?.error || 'Invalid custom URL');
      return;
    }
    await loadIntegrations();
    showToast('Updated public webhook URL');
  });
  $('tunnelStopBtn').addEventListener('click', async () => {
    await api('/api/tunnel/stop', { method: 'POST' });
    await loadIntegrations();
    showToast('Tunnel stopped');
  });
  $('webhookCardsGrid').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-copy-url]');
    if (b) { copyText(b.dataset.copyUrl, 'Copied webhook URL'); return; }
    const tb = e.target.closest('[data-quick-wh-test]');
    if (tb) {
      const prov = tb.dataset.quickWhTest;
      const meta = (bootData?.platforms || []).find((p) => p.id === prov);
      const cur = meta?.defaultCurrency || getCurrency();
      const amt = cur === 'IDR' ? 25000 : (cur === 'KRW' ? 5000 : (cur === 'JPY' ? 500 : (cur === 'TWD' ? 100 : 10)));
      const r = await api('/api/webhooks/test', {
        method: 'POST',
        body: { provider: prov, gifterName: `${meta?.name || prov} Tester`, amount: amt, currency: cur },
      });
      if (r.ok) {
        await link?.refresh();
        await loadIntegrations();
        const relayNote = window.__stHasPublicHttps ? '' : ' (Local only: Relay is off)';
        showToast(`${meta?.name || prov} test applied (+${fmtDuration(r.data.creditMs)})${relayNote}`);
      } else {
        showToast(`Test failed: ${r.data?.error || r.status}`);
      }
    }
  });
  const syncSimSlMode = () => {
    const tp = $('simSlType').value;
    $('simSlLevelWrap').hidden = !(tp === 'yt_member' || tp === 'yt_gift_member');
  };
  $('simSlType').addEventListener('change', syncSimSlMode);
  syncSimSlMode();

  $('simSlBtn').addEventListener('click', async () => {
    const tp = $('simSlType').value;
    const body = { eventType: tp, gifterName: $('simSlName').value, amount: Number($('simSlAmt').value), currency: $('simSlCur').value };
    if (tp === 'yt_member' || tp === 'yt_gift_member') {
      const lv = $('simSlLevel').value.trim();
      if (lv) body.levelName = lv;
    }
    const r = await api('/api/integrations/streamlabs/test', { method: 'POST', body });
    if (r.ok) { await link?.refresh(); await loadDonations(); await loadRules(); showToast(`Streamlabs event applied (+${fmtDuration(r.data.creditMs)})`); }
  });
  $('simWhBtn').addEventListener('click', async () => {
    const r = await api('/api/webhooks/test', {
      method: 'POST',
      body: { provider: $('simWhProv').value, gifterName: $('simWhName').value, amount: Number($('simWhAmt').value), currency: $('simWhCur').value },
    });
    if (r.ok) { await link?.refresh(); await loadDonations(); showToast(`Webhook (${r.data.provider}) applied (+${fmtDuration(r.data.creditMs)})`); }
  });

  // FX & Desktop Preferences
  $('fxNowBtn').addEventListener('click', async () => {
    $('fxNowBtn').disabled = true;
    const r = await api('/api/fx/refresh', { method: 'POST' });
    $('fxNowBtn').disabled = false;
    if (r.ok) {
      bootData.fx = r.data.fx;
      renderFxRatesList();
      showToast(`Updated ${r.data.currencyCount} live rates (${r.data.provider})`);
    } else showToast('FX update failed');
  });
  $('setBaseCurApplyBtn')?.addEventListener('click', async () => {
    if (!activeProfile) return;
    const nextCur = $('setBaseCurSelect').value || activeProfile.baseCurrency;
    const resetCurrencyPresets = Boolean($('setBaseCurResetChk')?.checked);
    const prevCur = activeProfile.baseCurrency;
    const cfm = await openConfirmDialog({
      title: `Switch operating currency to ${nextCur}?`,
      desc: resetCurrencyPresets
        ? `Tiers and fee presets will reset to ${nextCur} defaults. Goals, alert minimums, and past donations are relabeled from ${prevCur} to ${nextCur} without FX conversion.`
        : `Existing tiers, goals, alert minimums, and past amounts will be relabeled from ${prevCur} to ${nextCur} without FX conversion.`,
      confirmLabel: `Switch to ${nextCur}`,
      danger: false,
    });
    if (!cfm.confirmed) return;
    const r = await api(`/api/profiles/${encodeURIComponent(activeProfile.id)}`, {
      method: 'PATCH',
      body: { baseCurrency: nextCur, resetCurrencyPresets },
    });
    if (r.ok) {
      if ($('setBaseCurResetChk')) $('setBaseCurResetChk').checked = false;
      await hydrateActiveWorkspace();
      showToast(`Operating currency updated to ${nextCur}`);
    }
  });
  $('setPayoutCurSelect')?.addEventListener('change', async () => {
    if (!activeProfile) return;
    const nextPay = $('setPayoutCurSelect').value || null;
    const r = await api(`/api/profiles/${encodeURIComponent(activeProfile.id)}`, {
      method: 'PATCH',
      body: { payoutCurrency: nextPay },
    });
    if (r.ok) {
      activeProfile = r.data.profile;
      if (bootData) {
        bootData.activeProfile = r.data.profile;
        if (r.data.app?.profiles) bootData.profiles = r.data.app.profiles;
      }
      if (!activeProfile.payoutCurrency) finDisplayMode = 'base';
      renderProfileHeaderAndMenu();
      renderFxRatesList();
      await Promise.all([loadHome(), loadFinance()]);
      showToast(activeProfile.payoutCurrency
        ? `Home / Payout currency set to ${activeProfile.payoutCurrency}`
        : 'Home / Payout currency turned off');
    }
  });
  $('fxSaveBtn').addEventListener('click', async () => {
    const r = await api('/api/fx', { method: 'PUT', body: { autoUpdate: $('fxAutoChk').checked, intervalHours: Number($('fxIntSel').value) } });
    if (r.ok) { bootData.fx = r.data.fx; renderFxRatesList(); showToast('Saved FX settings'); }
  });
  $('fxSearchIn').addEventListener('input', renderFxRatesList);
  const saveDesktopPrefs = async (toastMsg = 'Saved desktop preferences') => {
    const nextLang = $('setLangSelect').value;
    if (activeProfile && nextLang !== activeProfile.language) {
      await api(`/api/profiles/${encodeURIComponent(activeProfile.id)}`, { method: 'PATCH', body: { language: nextLang } });
      activeProfile.language = nextLang;
      setLanguage(nextLang);
      renderRulesUi();
      renderGoalsUi();
      loadHome();
      renderAlertsQueue();
      renderAlertControls();
      renderSafetyStatus(safetyStatusCache);
      renderFxRatesList();
      loadUpdateStatus();
    }
    const hotkeys = {
      toggle: normalizeHotkeyForSave($('hkToggle').value),
      add1m: normalizeHotkeyForSave($('hkAdd1').value),
      add5m: normalizeHotkeyForSave($('hkAdd5').value),
    };
    const closeToTray = Boolean($('setCloseToTrayChk').checked);
    if (!hotkeys.toggle || !hotkeys.add1m || !hotkeys.add5m) {
      showToast('Hotkeys cannot be empty');
      return;
    }
    const saveRes = await api('/api/app/settings', { method: 'PUT', body: { hotkeys, closeToTray } });
    if (!saveRes.ok) { showToast(saveRes.data?.error || 'Could not save desktop preferences'); return; }
    if (bootData) bootData.closeToTray = closeToTray;
    if (window.__TAURI_INTERNALS__?.invoke) {
      window.__TAURI_INTERNALS__.invoke('update_hotkeys', { hotkeys }).catch(() => {});
    }
    renderProfileHeaderAndMenu();
    if (toastMsg) showToast(toastMsg);
  };
  ['hkToggle', 'hkAdd1', 'hkAdd5'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') return;
      if (e.key === 'Escape') { e.preventDefault(); el.blur(); return; }
      if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
      e.preventDefault();
      const parts = [];
      if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
      if (e.altKey) parts.push('Alt');
      if (e.shiftKey) parts.push('Shift');
      const k = e.key === ' ' ? 'Space' : (e.key.length === 1 ? e.key.toUpperCase() : e.key.replace(/^Arrow/, ''));
      parts.push(k);
      el.value = parts.join('+');
    });
  });
  $('setLangSelect').addEventListener('change', () => saveDesktopPrefs('Language updated'));
  $('setCloseToTrayChk').addEventListener('change', () => saveDesktopPrefs('Saved tray preference'));
  $('saveDesktopBtn').addEventListener('click', () => saveDesktopPrefs('Saved desktop preferences'));

  // Built-in Software Update actions (clean Apple toggles, zero GitHub URL exposed)
  $('popUpdateBtn').addEventListener('click', () => {
    toggleProfilePopover(false);
    switchView('settings');
    document.querySelector('[data-set-tab="desktop"]')?.click();
    loadUpdateStatus();
  });
  const saveAutoUpdatePrefs = async () => {
    const r = await api('/api/updates/config', {
      method: 'PUT',
      body: {
        autoCheck: $('updAutoCheckChk').checked,
        autoInstall: $('updAutoInstallChk').checked,
      },
    });
    if (r.ok) { renderUpdateStatus(r.data.updates); showToast('Updated auto-update preferences'); }
  };
  $('updAutoCheckChk').addEventListener('change', saveAutoUpdatePrefs);
  $('updAutoInstallChk').addEventListener('change', saveAutoUpdatePrefs);
  $('updCheckBtn').addEventListener('click', async () => {
    $('updCheckBtn').disabled = true;
    const r = await api('/api/updates/check', { method: 'POST', body: {} });
    $('updCheckBtn').disabled = false;
    if (r.ok && r.data?.updates) {
      renderUpdateStatus(r.data.updates);
      const st = r.data.updates.status;
      showToast(st === 'update_available' ? `Update v${r.data.updates.latestVersion} available!` : (st === 'up_to_date' ? 'Stream Timer is up to date' : (r.data.updates.lastError || 'Check complete')));
    }
  });
  $('updInstallBtn').addEventListener('click', async () => {
    await flushAllPendingSaves().catch(() => {});
    const stRes = await api('/api/updates/status');
    if (stRes.ok && stRes.data?.isTimerRunning) {
      showToast('Timer is currently running, pause the timer first before installing the update.');
      return;
    }
    $('updInstallBtn').disabled = true;
    $('updCheckBtn').disabled = true;
    const prevLbl = $('updInstallBtn').textContent;

    let stagedPath = (stRes.ok && stRes.data?.status === 'ready_to_install' && stRes.data?.stagedPath)
      ? stRes.data.stagedPath
      : '';

    if (!stagedPath) {
      $('updInstallBtn').textContent = 'Downloading & Verifying…';
      showToast('Backing up profiles & verifying SHA-256 update…');
      const dl = await api('/api/updates/download', { method: 'POST' });
      if (!dl.ok) {
        $('updInstallBtn').disabled = false;
        $('updCheckBtn').disabled = false;
        $('updInstallBtn').textContent = prevLbl;
        if (dl.data?.status) renderUpdateStatus(dl.data.status);
        showToast(`Update failed: ${dl.data?.error || dl.status}`);
        return;
      }
      renderUpdateStatus(dl.data.status);
      stagedPath = dl.data.status?.stagedPath || '';
    }

    if (window.__TAURI_INTERNALS__?.invoke && stagedPath) {
      $('updInstallBtn').textContent = 'Installing & Relaunching…';
      showToast('Applying update & relaunching… OBS overlay will auto-reconnect.', 5000);
      window.__TAURI_INTERNALS__.invoke('apply_staged_update', { stagedPath }).catch((err) => {
        $('updInstallBtn').disabled = false;
        $('updCheckBtn').disabled = false;
        $('updInstallBtn').textContent = prevLbl;
        showToast(`Install error: ${String(err)}`, 5000);
      });
    } else {
      $('updInstallBtn').disabled = false;
      $('updCheckBtn').disabled = false;
      $('updInstallBtn').textContent = prevLbl;
      showToast('Update verified & staged (run inside Stream Timer.exe to auto-relaunch)');
    }
  });
}

// -------------------------------------------------- Alerts & Mediashare -----

let alertsCfg = null;
let alertsQ = null;
let alertsQOffsetMs = 0;
let activeAlertTab = 'queue';
let obsAlertsRevealed = false;
let alertSaveTimer = null;
let alertPatch = { alert: {}, mediashare: {} };
let alertNowTicker = null;
let alertVolTimer = null;

const MP_SVG = {
  pause: '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="2.5" width="3.2" height="11" rx="1"/><rect x="9.3" y="2.5" width="3.2" height="11" rx="1"/></svg>',
  play: '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 2.8v10.4L13 8z"/></svg>',
  vol: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6h2.8L9 3v10L5.3 10H2.5z"/><path d="M11.8 5.2a4 4 0 0 1 0 5.6"/><path d="M13.6 3.5a6.5 6.5 0 0 1 0 9"/></svg>',
  muted: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6h2.8L9 3v10L5.3 10H2.5z"/><path d="M11.5 5.5l3 5M14.5 5.5l-3 5"/></svg>',
  note: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 12.5V4.5l7-1.5v8"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="11" r="1.5"/></svg>',
};

function fmtMediaClock(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function mediaThumbUrl(cur) {
  if (cur?.media?.photoKeys?.length) return `/api/media/cache/${encodeURIComponent(cur.media.photoKeys[0])}`;
  if (cur?.media?.posterUrl && /^https:\/\//i.test(cur.media.posterUrl)) return cur.media.posterUrl;
  return '';
}

const ALERT_PRESET_COLORS = {
  midnight: { cardBg: '#1d1d1f', accentColor: '#2997ff', textColor: '#ffffff' },
  frameless: { cardBg: '#1d1d1f', accentColor: '#2997ff', textColor: '#ffffff' },
  emerald: { cardBg: '#0c261b', accentColor: '#30d158', textColor: '#ffffff' },
  crimson: { cardBg: '#2b1218', accentColor: '#ff453a', textColor: '#ffffff' },
  indigo: { cardBg: '#2b2478', accentColor: '#ffd60a', textColor: '#ffffff' },
};
const MEDIA_KIND_LABEL = { images: 'Photos', video: 'Video', youtube: 'YouTube', x: 'X', tiktok: 'TikTok', instagram: 'Instagram', image: 'Image' };

function buildAlertsObsUrl(route = '/source/alerts', masked = true, extra = '') {
  if (!activeProfile) return '';
  const tok = masked ? '••••••••' : encodeURIComponent(activeProfile.readToken);
  // YouTube embeds fail on the 127.0.0.1 origin (error 150), so OBS URLs use localhost.
  const loc = window.location;
  const origin = loc.hostname === '127.0.0.1' ? `${loc.protocol}//localhost${loc.port ? `:${loc.port}` : ''}` : loc.origin;
  return `${origin}${route}?profile=${encodeURIComponent(activeProfile.id)}&token=${tok}${extra}`;
}

function switchAlertTab(tabId = 'queue') {
  activeAlertTab = tabId;
  syncTabAria('[data-alert-tab]', (x) => x.dataset.alertTab === tabId);
  $('alertPanelQueue').hidden = tabId !== 'queue';
  $('alertPanelPopup').hidden = tabId !== 'popup';
  $('alertPanelMedia').hidden = tabId !== 'media';
  if ($('alertPanelSafety')) $('alertPanelSafety').hidden = tabId !== 'safety';
  if (tabId === 'popup') ensurePreviewFrame('alPreviewFrame');
  if (tabId === 'safety') loadSafetyStatus();
  if ($('alYtdlpPill') && alertsQ) renderAlertsQueue();
  renderMiniPlayer();
}

function ensurePreviewFrame(id) {
  const fr = $(id);
  if (!fr) return;
  if (!fr.dataset.boundPreviewLoad) {
    fr.dataset.boundPreviewLoad = '1';
    fr.addEventListener('load', () => postAlertPreview({ animate: false }));
  }
  if (!fr.getAttribute('src')) fr.src = '/source/alerts?preview=1';
  else postAlertPreview({ animate: false });
}

function sampleAlertCurrent() {
  const a = alertsCfg?.alert || {};
  const cur = getCurrency();
  const amt = Math.max(Number(alertsCfg?.mediashare?.sources?.x?.minAmount) || 1, 1) * 5;
  return {
    itemId: 'preview',
    gifterName: 'Alex',
    platformLabel: 'Saweria',
    platformDot: '#30d158',
    amountText: fmtGoalMoney(amt, cur, a.showCurrencyCode !== false),
    chips: [],
    message: 'Love the stream! Keep going',
    createdAtMs: Date.now(),
    textHidden: false,
    media: null,
    animationIn: a.animationIn || 'slide-up',
    animationOut: a.animationOut || 'fade',
    animationDurationMs: a.animationDurationMs || 380,
    sound: { enabled: false, volume: 0, custom: false },
  };
}

function postAlertPreview({ animate = false, replay = false } = {}) {
  if (!alertsCfg) return;
  for (const id of ['alPreviewFrame', 'obsAlertsPreviewFrame']) {
    const fr = $(id);
    if (!fr || !fr.contentWindow || !fr.getAttribute('src')) continue;
    fr.contentWindow.postMessage({ type: 'alerts-preview', config: alertsCfg, current: sampleAlertCurrent(), animate, replay }, window.location.origin);
  }
}

function setAlertSavedPill(state) {
  for (const id of ['alSavedPill', 'alMsSavedPill', 'sfSavedPill']) {
    flashSavedPill(id, state);
  }
}

function scheduleAlertSave(section, patch) {
  if (section === 'mediashare' && patch.sources) {
    alertPatch.mediashare.sources = alertPatch.mediashare.sources || {};
    for (const [k, v] of Object.entries(patch.sources)) {
      alertPatch.mediashare.sources[k] = { ...(alertPatch.mediashare.sources[k] || {}), ...v };
    }
  } else if (section === 'mediashare' && patch.safety) {
    const curSf = alertPatch.mediashare.safety || {};
    const nextSf = { ...curSf, ...patch.safety };
    if (patch.safety.holdSources) {
      nextSf.holdSources = { ...(curSf.holdSources || {}), ...patch.safety.holdSources };
    }
    alertPatch.mediashare.safety = nextSf;
  } else {
    Object.assign(alertPatch[section], patch);
  }
  setAlertSavedPill('saving');
  if (alertSaveTimer) clearTimeout(alertSaveTimer);
  alertSaveTimer = setTimeout(flushAlertSave, 380);
}

async function flushAlertSave() {
  alertSaveTimer = null;
  const body = alertPatch;
  alertPatch = { alert: {}, mediashare: {} };
  const r = await api('/api/alerts/config', { method: 'PUT', body });
  if (r.ok && r.data) {
    alertsCfg = { alert: r.data.alert, mediashare: r.data.mediashare };
    renderAlertControls();
    postAlertPreview();
  }
  setAlertSavedPill('saved');
}

function readAlertField(el) {
  if (el.type === 'checkbox') return el.checked;
  if (el.type === 'number' || el.type === 'range') return el.value === '' ? undefined : Number(el.value);
  return el.value;
}

function setFieldValue(el, val) {
  if (document.activeElement === el) return;
  if (el.type === 'checkbox') el.checked = Boolean(val);
  else el.value = val ?? '';
}

function renderAlertControls() {
  if (!alertsCfg) return;
  const { alert, mediashare } = alertsCfg;
  document.querySelectorAll('[data-al]').forEach((el) => setFieldValue(el, alert[el.dataset.al]));
  document.querySelectorAll('[data-ms]').forEach((el) => setFieldValue(el, mediashare[el.dataset.ms]));
  document.querySelectorAll('.al-src-table tr[data-src]').forEach((tr) => {
    const src = mediashare.sources[tr.dataset.src] || {};
    tr.querySelectorAll('[data-src-field]').forEach((el) => setFieldValue(el, src[el.dataset.srcField]));
  });
  const cur = getCurrency();
  $('alPriceCurPill').textContent = t('alerts.perDonationFmt', { cur });
  $('alMinAmountLbl').textContent = `Minimum Alert Amount (${cur})`;
  $('alPayoutWrap').hidden = !activeProfile?.payoutCurrency;
  $('alSoundName').textContent = alert.customSoundExt ? `Custom sound (.${alert.customSoundExt})` : 'Built-in Chime';
  $('alSoundResetBtn').hidden = !alert.customSoundExt;

  const sf = mediashare.safety || {};
  document.querySelectorAll('[data-sf]').forEach((el) => setFieldValue(el, sf[el.dataset.sf]));
  document.querySelectorAll('[data-sf-src]').forEach((el) => setFieldValue(el, sf.holdSources?.[el.dataset.sfSrc]));
  if ($('sfHoldSourcesWrap')) $('sfHoldSourcesWrap').hidden = sf.holdMode !== 'sources';
  if ($('sfQueueHintWrap')) $('sfQueueHintWrap').hidden = !sf.holdMode || sf.holdMode === 'off';
  const aiOn = Boolean(sf.aiEnabled);
  ['sfAiPreset', 'sfApiKeyIn', 'sfApiKeySaveBtn', 'sfApiKeyClearBtn', 'sfAiBaseUrl', 'sfAiModel'].forEach((id) => {
    if ($(id)) $(id).disabled = !aiOn;
  });
  document.querySelectorAll('[data-sf="aiSensitivity"], [data-sf="aiOnFlag"], [data-sf="aiOnError"]').forEach((el) => { el.disabled = !aiOn; });
  if ($('sfTestAiBtn')) $('sfTestAiBtn').disabled = !aiOn || !safetyStatusCache?.hasApiKey;
  syncTabAria('[data-sf-mode]', (b) => b.dataset.sfMode === (sf.aiMode || 'simple'));
  if ($('sfAdvWrap')) $('sfAdvWrap').hidden = (sf.aiMode || 'simple') !== 'advanced' && sf.aiPreset !== 'custom';
}

const ALERT_NOTE_LABELS = {
  below_min_amount: 'below media min',
  source_disabled: 'source disabled',
  mediashare_disabled: 'mediashare off',
  nsfw_blocked: 'NSFW blocked',
  blocklist_blocked: 'blocklist blocked',
  ai_blocked: 'AI blocked',
  rejected_by_moderator: 'rejected to text',
  blocked_media: 'URL blocked',
  ytdlp_not_installed: 'install yt-dlp',
  media_error: 'media error',
};

let safetyStatusCache = null;

function renderSafetyStatus(st) {
  if (!st) return;
  safetyStatusCache = st;
  if ($('sfApiKeyStatus')) {
    $('sfApiKeyStatus').textContent = st.hasApiKey ? t('safety.keySavedFmt', { mask: st.apiKeyMasked }) : t('safety.noKey');
    $('sfApiKeyStatus').className = st.hasApiKey ? 'pill pill-ok' : 'pill';
  }
  if ($('sfTestAiBtn')) $('sfTestAiBtn').disabled = !st.hasApiKey || !alertsCfg?.mediashare?.safety?.aiEnabled;
  if ($('sfSyncMeta')) {
    const cnt = st.syncMeta?.communityCount ?? st.communityCount ?? 0;
    const when = st.syncMeta?.lastSyncedAtMs ? ` · ${new Date(st.syncMeta.lastSyncedAtMs).toLocaleTimeString()}` : '';
    const err = st.syncMeta?.lastError ? ` · error: ${st.syncMeta.lastError}` : '';
    $('sfSyncMeta').textContent = `${t('safety.syncCountFmt', { n: cnt })}${when}${err}`;
  }
  const box = $('sfBlockList');
  if (box) {
    const entries = Array.isArray(st.localEntries) ? st.localEntries : [];
    box.innerHTML = entries.length
      ? entries.map((e) => `<div class="sf-block-row">
          <span class="sf-block-key" title="${escHtml(e.rawUrl || e.key)}">${escHtml(e.rawUrl || e.key)}</span>
          <button type="button" class="btn btn-link btn-sm" data-sf-unblock="${escHtml(e.hash)}">${escHtml(t('goals.removeBtn'))}</button>
        </div>`).join('')
      : `<div class="al-empty">${escHtml(t('safety.emptyBlocklist'))}</div>`;
  }
}

async function loadSafetyStatus() {
  const r = await api('/api/alerts/safety/status');
  if (r.ok && r.data) renderSafetyStatus(r.data);
}

function alertRowHtml(it, { actions = '' } = {}) {
  const media = it.mediaType ? ` · ${MEDIA_KIND_LABEL[it.mediaType] || it.mediaType}` : '';
  const showNote = it.note && it.note !== 'watchdog' && (it.status !== 'done' || it.note !== 'done');
  const noteLabel = showNote ? (ALERT_NOTE_LABELS[it.note] || String(it.note).replace(/_/g, ' ')) : '';
  const note = noteLabel ? ` · ${escHtml(noteLabel)}` : '';
  return `<div class="al-row" data-item="${escHtml(it.itemId)}">
    <div class="al-row-main">
      <strong>${escHtml(it.gifterName)}</strong>
      <span class="al-row-sub"><span class="al-badge is-light"><i style="background:${escHtml(it.platformDot)}"></i>${escHtml(it.platformLabel)}</span>${escHtml(media)}${note}${it.message ? ` · ${escHtml(it.message)}` : ''}</span>
    </div>
    <span class="al-row-amt">${escHtml(it.amountText)}</span>
    <span class="btn-row">${actions}</span>
  </div>`;
}

function computeNowTiming(cur) {
  if (!cur) return { elapsedMs: 0, totalMs: 0, pct: 0 };
  const totalMs = Math.max(1, Number(cur.durationMs) || 8000);
  const now = Date.now() + alertsQOffsetMs;
  const rem = alertsQ?.paused
    ? Math.max(0, Number(cur.remainingMs ?? totalMs))
    : Math.max(0, Number(cur.endsAtMs) - now);
  const elapsedMs = Math.max(0, Math.min(totalMs, totalMs - rem));
  const pct = Math.max(0, Math.min(100, (elapsedMs / totalMs) * 100));
  return { elapsedMs, totalMs, pct };
}

function renderAlertNowProgress() {
  const cur = alertsQ?.current;
  if (!cur) return;
  const { elapsedMs, totalMs, pct } = computeNowTiming(cur);
  const timeText = `${fmtMediaClock(elapsedMs)} / ${fmtMediaClock(totalMs)}`;
  const fill = document.querySelector('#alNowCard .al-now-fill');
  if (fill) fill.style.width = `${pct.toFixed(1)}%`;
  const nowTime = $('alNowTime');
  if (nowTime) nowTime.textContent = timeText;
  const mpFill = $('mpProgressFill');
  if (mpFill) mpFill.style.width = `${pct.toFixed(1)}%`;
  const mpTime = $('mpTime');
  if (mpTime) mpTime.textContent = timeText;
}

function renderMiniPlayer() {
  const bar = $('miniMediaBar');
  if (!bar) return;
  const q = alertsQ;
  const onLiveQueue = activeView === 'alerts' && activeAlertTab === 'queue';
  const hasActivity = Boolean(q && (q.current || q.paused || (q.pendingCount || 0) > 0));
  const visible = hasActivity && !onLiveQueue;
  bar.hidden = !visible;
  document.body.classList.toggle('has-mini-player', visible);
  if (!visible || !q) return;

  const cur = q.current;
  const thumbUrl = mediaThumbUrl(cur);
  const thumbEl = $('mpThumb');
  thumbEl.innerHTML = thumbUrl ? `<img src="${escHtml(thumbUrl)}" alt="">` : MP_SVG.note;

  const badge = $('mpBadge');
  if (cur) {
    badge.hidden = false;
    badge.innerHTML = `<i style="background:${escHtml(cur.platformDot)}"></i>${escHtml(cur.platformLabel)}`;
    const kind = cur.media ? (MEDIA_KIND_LABEL[cur.media.kind] || 'Media') : 'Alert';
    $('mpTitle').textContent = cur.media?.caption ? `${cur.gifterName} - ${cur.media.caption}` : `${cur.gifterName} (${cur.amountText})`;
    $('mpSub').textContent = `${kind}${cur.message ? ` · ${cur.message}` : ''}`;
  } else {
    badge.hidden = true;
    $('mpTitle').textContent = q.paused ? 'Media Queue Paused' : `${q.pendingCount} queued in Alerts`;
    $('mpSub').textContent = q.paused ? 'Click Play to resume queue' : 'Preparing next item';
  }

  const pauseBtn = $('mpPauseBtn');
  pauseBtn.innerHTML = q.paused ? MP_SVG.play : MP_SVG.pause;
  pauseBtn.setAttribute('aria-label', q.paused ? 'Resume media' : 'Pause media');
  $('mpStopBtn').disabled = !cur && q.paused;
  $('mpRestartBtn').disabled = !cur;
  $('mpSkipBtn').disabled = !cur;

  const muteBtn = $('mpMuteBtn');
  muteBtn.innerHTML = q.muted ? MP_SVG.muted : MP_SVG.vol;
  muteBtn.classList.toggle('is-muted', Boolean(q.muted));
  muteBtn.setAttribute('aria-label', q.muted ? 'Unmute mediashare' : 'Mute mediashare');

  const vol = Number.isFinite(Number(q.volume)) ? Number(q.volume) : 75;
  if (document.activeElement !== $('mpVolSlider')) $('mpVolSlider').value = String(vol);
  $('mpVolVal').textContent = `${vol}%`;
  $('mpQueuePill').textContent = q.pendingCount > 0 ? `+${q.pendingCount}` : (q.paused ? 'Paused' : 'Live');
  $('mpQueuePill').className = q.paused ? 'pill pill-warn' : 'pill';

  if (cur) renderAlertNowProgress();
  else {
    $('mpProgressFill').style.width = '0%';
    $('mpTime').textContent = '0:00 / 0:00';
  }
}

function renderAlertsQueue() {
  const q = alertsQ;
  if (!q) return;
  $('alQueuePill').textContent = `${q.paused ? t('alerts.paused') : t('alerts.active')} · ${t('alerts.queuedFmt', { n: q.pendingCount })}`;
  $('alQueuePill').className = q.paused ? 'queue-quiet is-paused' : 'queue-quiet';
  const yt = q.ytdlp || {};
  const ms = alertsCfg?.mediashare;
  const needsYt = ms && (ms.sources?.tiktok?.enabled || ms.sources?.instagram?.enabled);
  const showYtTab = activeAlertTab === 'queue' || activeAlertTab === 'media';
  $('alYtdlpPill').hidden = !(needsYt && showYtTab);
  $('alYtdlpPill').className = yt.ready ? 'pill pill-ok' : 'pill pill-warn';
  $('alYtdlpPill').textContent = yt.ready ? t('alerts.ytdlpReady') : (yt.status === 'downloading' ? t('alerts.ytdlpInstalling') : t('alerts.ytdlpMissing'));
  $('alYtdlpDot').className = `check-dot ${yt.ready ? 'ok' : 'warn'}`;
  $('alYtdlpBtn').textContent = yt.ready ? t('alerts.ytdlpReadyBtn') : (yt.status === 'downloading' ? t('alerts.ytdlpInstalling') : t('alerts.ytdlpInstall'));
  $('alYtdlpBtn').disabled = Boolean(yt.ready) || yt.status === 'downloading';
  if ($('obsYtdlpDot')) {
    $('obsYtdlpDot').className = `check-dot ${yt.ready ? 'ok' : 'warn'}`;
    $('obsYtdlpTxt').textContent = yt.ready ? t('alerts.ytdlpReady') : t('alerts.ytdlpInstall');
  }

  $('alPauseBtn').textContent = q.paused ? t('alerts.resume') : t('alerts.pause');
  $('alMuteBtn').textContent = q.muted ? t('alerts.unmute') : t('alerts.mute');
  if ($('alStopBtn')) $('alStopBtn').disabled = !q.current && q.paused;
  if ($('alRestartBtn')) $('alRestartBtn').disabled = !q.current;
  $('alSkipBtn').disabled = !q.current;
  if ($('alBlockNowBtn')) $('alBlockNowBtn').hidden = !q.current?.canBlock;
  $('alClearBtn').disabled = q.pendingCount === 0;
  const vol = Number.isFinite(Number(q.volume)) ? Number(q.volume) : 75;
  if ($('alVolSlider') && document.activeElement !== $('alVolSlider')) $('alVolSlider').value = String(vol);
  if ($('alVolVal')) $('alVolVal').textContent = `${vol}%`;

  const cur = q.current;
  $('alNowState').textContent = q.paused ? t('alerts.paused') : (cur ? t('alerts.playing') : t('alerts.idle'));
  $('alNowState').className = q.paused ? 'pill pill-warn' : (cur ? 'pill pill-ok' : 'pill');
  const box = $('alNowCard');
  if (!cur) {
    box.innerHTML = `<div class="al-now-empty">${escHtml(q.paused ? t('alerts.waitingPaused') : t('alerts.waiting'))}</div>`;
  } else {
    const kind = cur.media ? (MEDIA_KIND_LABEL[cur.media.kind] || 'Media') : (cur.note ? `Text alert · ${String(cur.note).replace(/_/g, ' ')}` : 'Text alert');
    const thumb = mediaThumbUrl(cur);
    box.innerHTML = `<div class="al-now-wrap">
        ${thumb ? `<img class="al-now-thumb" src="${escHtml(thumb)}" alt="">` : ''}
        <div class="al-now-body">
          <div class="al-now-head">
            <span class="al-badge"><i style="background:${escHtml(cur.platformDot)}"></i>${escHtml(cur.platformLabel)}</span>
            <span class="al-now-amt">${escHtml(cur.amountText)}</span>
          </div>
          <div class="al-now-donor">${escHtml(cur.gifterName)}${cur.media?.caption ? ` · ${escHtml(cur.media.caption)}` : ''}</div>
          ${cur.message ? `<div class="al-now-msg">${escHtml(cur.message)}</div>` : ''}
          <div class="al-now-time-row">
            <div class="al-now-meta"><span>${escHtml(kind)}</span>${cur.media?.authorHandle ? `<span>·</span><span>@${escHtml(cur.media.authorHandle)}</span>` : ''}</div>
            <span id="alNowTime" class="al-now-time">0:00 / ${fmtMediaClock(cur.durationMs)}</span>
          </div>
          <div class="al-now-track"><div class="al-now-fill"></div></div>
        </div>
      </div>`;
    renderAlertNowProgress();
  }

  const held = Array.isArray(q.held) ? q.held : [];
  if ($('navAlertsReviewBadge')) {
    $('navAlertsReviewBadge').hidden = held.length === 0;
    $('navAlertsReviewBadge').textContent = String(held.length);
  }
  if ($('alTabReviewBadge')) {
    $('alTabReviewBadge').hidden = held.length === 0;
    $('alTabReviewBadge').textContent = String(held.length);
  }
  if ($('alReviewCard')) {
    $('alReviewCard').hidden = held.length === 0;
    if ($('alReviewCount')) $('alReviewCount').textContent = String(held.length);
    if ($('alReviewList')) {
      $('alReviewList').innerHTML = held.map((it) => {
        const aiTag = it.review?.aiVerdict ? ` · AI: ${escHtml(it.review.aiVerdict)}${it.review.aiReason ? ` (${escHtml(it.review.aiReason)})` : ''}` : '';
        const thumb = it.previewThumb
          ? `<img class="al-review-thumb" src="${escHtml(it.previewThumb)}" alt="">`
          : `<span class="helper-text">${escHtml(it.mediaSource || 'media')}</span>`;
        return `<div class="al-review-item" data-item="${escHtml(it.itemId)}">
          <div class="al-review-thumb-wrap">${thumb}</div>
          <div class="al-row-main">
            <strong>${escHtml(it.gifterName)} · ${escHtml(it.amountText)}</strong>
            <span class="al-row-sub"><span class="al-badge is-light"><i style="background:${escHtml(it.platformDot)}"></i>${escHtml(it.platformLabel)}</span> · ${escHtml(it.mediaSource || 'media')}${aiTag}${it.message ? ` · ${escHtml(it.message)}` : ''}</span>
          </div>
          <div class="btn-row">
            ${it.previewThumb ? `<button type="button" class="btn btn-pill btn-sm" data-al-peek="${escHtml(it.itemId)}">${escHtml(t('alerts.peek'))}</button>` : ''}
            <button type="button" class="btn btn-primary btn-pill btn-sm" data-al-approve="${escHtml(it.itemId)}">${escHtml(t('alerts.approve'))}</button>
            <button type="button" class="btn btn-pill btn-sm" data-al-reject="${escHtml(it.itemId)}">${escHtml(t('alerts.textOnly'))}</button>
            <button type="button" class="btn btn-pill btn-sm" style="color:var(--danger);" data-al-block="${escHtml(it.itemId)}">${escHtml(t('alerts.blockUrl'))}</button>
          </div>
        </div>`;
      }).join('');
    }
  }

  $('alUpNextCount').textContent = String(q.pendingCount);
  $('alUpNextList').innerHTML = q.pending.length
    ? q.pending.map((it) => alertRowHtml(it, { actions: `<button type="button" class="btn btn-link btn-sm" data-al-remove="${escHtml(it.itemId)}" aria-label="Remove ${escHtml(it.gifterName)} from queue">${escHtml(t('alerts.remove'))}</button>` })).join('')
    : `<div class="al-empty">${escHtml(t('alerts.emptyQueue'))}</div>`;
  $('alRecentList').innerHTML = q.recent.length
    ? q.recent.map((it) => alertRowHtml(it, { actions: `<button type="button" class="btn btn-link btn-sm" data-al-replay="${escHtml(it.itemId)}" aria-label="Replay alert from ${escHtml(it.gifterName)}">${escHtml(t('alerts.replay'))}</button>` })).join('')
    : `<div class="al-empty">${escHtml(t('alerts.emptyRecent'))}</div>`;
  renderMiniPlayer();
}

function renderObsAlertsPanel() {
  if ($('obsAlertsUrlBox')) $('obsAlertsUrlBox').textContent = buildAlertsObsUrl('/source/alerts', !obsAlertsRevealed);
  if ($('obsAlertsRevealBtn')) $('obsAlertsRevealBtn').textContent = obsAlertsRevealed ? 'Hide URL' : 'Show Full URL';
  if ($('obsMediaUrlBox')) $('obsMediaUrlBox').textContent = buildAlertsObsUrl('/source/mediashare', true);
  ensurePreviewFrame('obsAlertsPreviewFrame');
}

async function loadAlerts() {
  const [c, q] = await Promise.all([api('/api/alerts/config'), api('/api/alerts/queue')]);
  if (c.ok && c.data) alertsCfg = c.data;
  if (q.ok && q.data) ingestAlertsQueue(q.data);
  renderAlertControls();
  renderAlertsQueue();
  postAlertPreview();
  loadSafetyStatus();
}

function ingestAlertsQueue(q) {
  if (!q) return;
  if (q.profileId && activeProfile?.id && q.profileId !== activeProfile.id) return;
  if (q.serverNowMs) alertsQOffsetMs = q.serverNowMs - Date.now();
  alertsQ = q;
}

async function alertControl(action, itemId = null, extra = {}) {
  const body = { action, ...(itemId ? { itemId } : {}), ...extra };
  const r = await api('/api/alerts/control', { method: 'POST', body });
  if (r.ok && r.data?.snapshot) { ingestAlertsQueue(r.data.snapshot); renderAlertsQueue(); }
  else if (!r.ok) showToast('Nothing to do right now');
}

function handleLiveVolumeInput(raw) {
  const val = Math.max(0, Math.min(100, Math.round(Number(raw) || 0)));
  if ($('alVolSlider') && document.activeElement !== $('alVolSlider')) $('alVolSlider').value = String(val);
  if ($('mpVolSlider') && document.activeElement !== $('mpVolSlider')) $('mpVolSlider').value = String(val);
  if ($('alVolVal')) $('alVolVal').textContent = `${val}%`;
  if ($('mpVolVal')) $('mpVolVal').textContent = `${val}%`;
  if (alertVolTimer) clearTimeout(alertVolTimer);
  alertVolTimer = setTimeout(() => { alertVolTimer = null; alertControl('volume', null, { volume: val }); }, 120);
}

async function sendAlertTest(kind) {
  const body = kind === 'alert' ? { kind: 'alert' } : { kind: 'x_image' };
  const r = await api('/api/alerts/test', { method: 'POST', body });
  if (r.ok) showToast(kind === 'alert' ? 'Test alert queued' : `Test media queued${r.data?.mediaDetected ? ` (${MEDIA_KIND_LABEL[r.data.mediaDetected] || r.data.mediaDetected})` : ''}`);
  else showToast(r.data?.reason === 'alerts_disabled' ? 'Alert pop-ups are turned off' : 'Could not queue test alert');
}

async function sendCustomUrlTest() {
  const url = ($('alTestUrlIn')?.value || '').trim();
  if (!url) { showToast('Paste a media URL first'); $('alTestUrlIn')?.focus(); return; }
  const r = await api('/api/alerts/test', { method: 'POST', body: { kind: 'media', mediaUrl: url } });
  if (r.ok) showToast(`Test media queued${r.data?.mediaDetected ? ` (${MEDIA_KIND_LABEL[r.data.mediaDetected] || r.data.mediaDetected})` : ''}`);
  else showToast(r.data?.reason === 'alerts_disabled' ? 'Alert pop-ups are turned off' : 'Could not queue test URL');
}

function bindAlertsEvents() {
  document.querySelectorAll('[data-alert-tab]').forEach((b) => b.addEventListener('click', () => switchAlertTab(b.dataset.alertTab)));
  document.querySelectorAll('[data-al]').forEach((el) => {
    el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' || el.type === 'color' ? 'change' : 'input', () => {
      const key = el.dataset.al;
      const val = readAlertField(el);
      if (val === undefined) return;
      const patch = { [key]: val };
      if (key === 'themePreset' && ALERT_PRESET_COLORS[val]) {
        Object.assign(patch, ALERT_PRESET_COLORS[val]);
        if (val === 'frameless') patch.opacity = 0;
        else if (Number(alertsCfg?.alert?.opacity) === 0) patch.opacity = 92;
      }
      if (alertsCfg) Object.assign(alertsCfg.alert, patch);
      if (key === 'themePreset') renderAlertControls();
      postAlertPreview({ animate: key === 'animationIn' || key === 'animationDurationMs' });
      scheduleAlertSave('alert', patch);
    });
  });
  document.querySelectorAll('[data-ms]').forEach((el) => {
    el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () => {
      const val = readAlertField(el);
      if (val === undefined) return;
      if (alertsCfg) alertsCfg.mediashare[el.dataset.ms] = val;
      scheduleAlertSave('mediashare', { [el.dataset.ms]: val });
      renderAlertsQueue();
    });
  });
  document.querySelectorAll('.al-src-table [data-src-field]').forEach((el) => {
    el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () => {
      const val = readAlertField(el);
      if (val === undefined) return;
      const src = el.closest('tr').dataset.src;
      if (alertsCfg?.mediashare?.sources?.[src]) alertsCfg.mediashare.sources[src][el.dataset.srcField] = val;
      scheduleAlertSave('mediashare', { sources: { [src]: { [el.dataset.srcField]: val } } });
      if (el.type === 'checkbox') renderAlertsQueue();
    });
  });
  $('alPreviewAnimBtn').addEventListener('click', () => postAlertPreview({ replay: true }));
  window.addEventListener('message', (ev) => {
    if (ev.origin === window.location.origin && ev.data?.type === 'alerts-preview-ready') postAlertPreview({ animate: true });
  });
  $('alPauseBtn').addEventListener('click', () => alertControl(alertsQ?.paused ? 'resume' : 'pause'));
  $('alStopBtn')?.addEventListener('click', () => alertControl('stop'));
  $('alRestartBtn')?.addEventListener('click', () => alertControl('restart'));
  $('alSkipBtn').addEventListener('click', () => alertControl('skip'));
  $('alBlockNowBtn')?.addEventListener('click', () => alertControl('block_media'));
  $('alMuteBtn').addEventListener('click', () => alertControl(alertsQ?.muted ? 'unmute' : 'mute'));
  $('alClearBtn').addEventListener('click', async () => {
    const cfm = await openConfirmDialog({
      title: 'Clear pending alerts queue?',
      desc: 'Removes all waiting items from Up Next. The currently playing alert keeps playing.',
      confirmLabel: 'Clear Queue',
    });
    if (!cfm.confirmed) return;
    alertControl('clear');
  });
  $('sfOpenQueueBtn')?.addEventListener('click', () => switchAlertTab('queue'));
  bindEnter('sfApiKeyIn', () => $('sfApiKeySaveBtn')?.click());
  bindEnter('sfBlockUrlIn', () => $('sfBlockAddBtn')?.click());
  $('alReviewList')?.addEventListener('click', async (e) => {
    const peek = e.target.closest('[data-al-peek]');
    if (peek) {
      const img = peek.closest('.al-review-item')?.querySelector('.al-review-thumb');
      if (img) {
        const unblurred = img.classList.toggle('is-unblurred');
        peek.textContent = unblurred ? t('alerts.blur') : t('alerts.peek');
      }
      return;
    }
    const appB = e.target.closest('[data-al-approve]');
    if (appB) { await alertControl('approve', appB.dataset.alApprove); showToast('Approved to play'); return; }
    const rejB = e.target.closest('[data-al-reject]');
    if (rejB) { await alertControl('reject_media', rejB.dataset.alReject); showToast('Playing as text alert only'); return; }
    const blkB = e.target.closest('[data-al-block]');
    if (blkB) { await alertControl('block_media', blkB.dataset.alBlock); loadSafetyStatus(); showToast('Media URL blocked'); }
  });
  document.querySelectorAll('[data-sf]').forEach((el) => {
    el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input', () => {
      const key = el.dataset.sf;
      const val = readAlertField(el);
      if (val === undefined) return;
      const patch = { [key]: val };
      if (alertsCfg?.mediashare?.safety) {
        alertsCfg.mediashare.safety[key] = val;
        if (key === 'aiPreset') {
          const PRESETS = {
            openrouter: ['https://openrouter.ai/api/v1', 'meta/muse-ember-1.1'],
            gemini: ['https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-flash-lite'],
            openai: ['https://api.openai.com/v1', 'gpt-4o-mini'],
          };
          if (PRESETS[val]) {
            patch.aiBaseUrl = PRESETS[val][0];
            patch.aiModel = PRESETS[val][1];
            alertsCfg.mediashare.safety.aiBaseUrl = patch.aiBaseUrl;
            alertsCfg.mediashare.safety.aiModel = patch.aiModel;
          }
        }
      }
      renderAlertControls();
      scheduleAlertSave('mediashare', { safety: patch });
    });
  });
  document.querySelectorAll('[data-sf-src]').forEach((el) => {
    el.addEventListener('change', () => {
      const src = el.dataset.sfSrc;
      const val = Boolean(el.checked);
      if (alertsCfg?.mediashare?.safety?.holdSources) alertsCfg.mediashare.safety.holdSources[src] = val;
      scheduleAlertSave('mediashare', { safety: { holdSources: { [src]: val } } });
    });
  });
  document.querySelectorAll('[data-sf-mode]').forEach((b) => {
    b.addEventListener('click', () => {
      const mode = b.dataset.sfMode;
      if (alertsCfg?.mediashare?.safety) alertsCfg.mediashare.safety.aiMode = mode;
      renderAlertControls();
      scheduleAlertSave('mediashare', { safety: { aiMode: mode } });
    });
  });
  $('sfApiKeySaveBtn')?.addEventListener('click', async () => {
    const val = ($('sfApiKeyIn')?.value || '').trim();
    if (!val) { showToast('Paste an API key first'); return; }
    const r = await api('/api/alerts/safety/secret', { method: 'PUT', body: { apiKey: val } });
    if (r.ok && r.data) {
      $('sfApiKeyIn').value = '';
      await loadSafetyStatus();
      showToast('API key saved locally');
    }
  });
  $('sfApiKeyClearBtn')?.addEventListener('click', async () => {
    const r = await api('/api/alerts/safety/secret', { method: 'PUT', body: { clear: true } });
    if (r.ok) { await loadSafetyStatus(); showToast('API key cleared'); }
  });
  $('sfTestAiBtn')?.addEventListener('click', async () => {
    $('sfTestAiBtn').disabled = true;
    const r = await api('/api/alerts/safety/test-ai', { method: 'POST', body: {} });
    $('sfTestAiBtn').disabled = false;
    showToast(r.ok ? `AI connected (${r.data.model} · ${r.data.latencyMs} ms)` : `AI test failed: ${r.data?.error || 'error'}`);
  });
  $('sfBlockAddBtn')?.addEventListener('click', async () => {
    const url = ($('sfBlockUrlIn')?.value || '').trim();
    if (!url) return;
    const r = await api('/api/alerts/safety/blocklist', { method: 'POST', body: { url } });
    if (r.ok && r.data) {
      $('sfBlockUrlIn').value = '';
      renderSafetyStatus({ ...safetyStatusCache, ...r.data });
      showToast('URL added to local blocklist');
    } else showToast('Enter a valid media URL');
  });
  $('sfBlockList')?.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-sf-unblock]');
    if (!b) return;
    const r = await api(`/api/alerts/safety/blocklist/${encodeURIComponent(b.dataset.sfUnblock)}`, { method: 'DELETE' });
    if (r.ok && r.data) { renderSafetyStatus({ ...safetyStatusCache, ...r.data }); showToast('Removed from blocklist'); }
  });
  $('sfSyncBtn')?.addEventListener('click', async () => {
    $('sfSyncBtn').disabled = true;
    const r = await api('/api/alerts/safety/blocklist/sync', { method: 'POST', body: { feedUrl: $('sfFeedUrlIn')?.value || '' } });
    $('sfSyncBtn').disabled = false;
    if (r.data) renderSafetyStatus({ ...safetyStatusCache, ...r.data });
    showToast(r.ok ? `Synced ${r.data.communityCount} community entries` : `Sync failed: ${r.data?.error || 'error'}`);
  });
  $('alVolSlider')?.addEventListener('input', (e) => handleLiveVolumeInput(e.target.value));
  $('mpInfoBtn')?.addEventListener('click', () => { switchView('alerts'); switchAlertTab('queue'); });
  $('mpPauseBtn')?.addEventListener('click', () => alertControl(alertsQ?.paused ? 'resume' : 'pause'));
  $('mpStopBtn')?.addEventListener('click', () => alertControl('stop'));
  $('mpRestartBtn')?.addEventListener('click', () => alertControl('restart'));
  $('mpSkipBtn')?.addEventListener('click', () => alertControl('skip'));
  $('mpMuteBtn')?.addEventListener('click', () => alertControl(alertsQ?.muted ? 'unmute' : 'mute'));
  $('mpVolSlider')?.addEventListener('input', (e) => handleLiveVolumeInput(e.target.value));
  $('alUpNextList').addEventListener('click', (e) => { const b = e.target.closest('[data-al-remove]'); if (b) alertControl('skip', b.dataset.alRemove); });
  $('alRecentList').addEventListener('click', (e) => { const b = e.target.closest('[data-al-replay]'); if (b) { alertControl('replay', b.dataset.alReplay); showToast('Replay queued'); } });
  $('alTestAlertBtn').addEventListener('click', () => sendAlertTest('alert'));
  $('alTestMediaBtn').addEventListener('click', () => sendAlertTest('media'));
  $('alTestUrlBtn')?.addEventListener('click', () => sendCustomUrlTest());
  $('alTestUrlIn')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendCustomUrlTest(); } });
  $('obsAlertsTestBtn').addEventListener('click', () => sendAlertTest('alert'));
  $('obsAlertsTestMediaBtn').addEventListener('click', () => sendAlertTest('media'));
  $('alCopyObsBtn').addEventListener('click', () => copyText(buildAlertsObsUrl('/source/alerts', false), 'Alerts OBS URL copied'));
  $('alOpenObsBtn').addEventListener('click', () => { switchView('overlay'); switchObsTab('alerts'); });
  $('obsAlertsCopyBtn').addEventListener('click', () => copyText(buildAlertsObsUrl('/source/alerts', false), 'Alerts OBS URL copied'));
  $('obsAlertsRevealBtn').addEventListener('click', () => { obsAlertsRevealed = !obsAlertsRevealed; renderObsAlertsPanel(); });
  $('obsMediaCopyBtn').addEventListener('click', () => copyText(buildAlertsObsUrl('/source/mediashare', false), 'Media-only OBS URL copied'));
  $('obsTextOnlyCopyBtn').addEventListener('click', () => copyText(buildAlertsObsUrl('/source/alerts', false, '&media=0'), 'Text-only alerts URL copied'));
  $('alYtdlpBtn').addEventListener('click', async () => {
    $('alYtdlpBtn').disabled = true;
    $('alYtdlpBtn').textContent = 'Installing…';
    const r = await api('/api/media/ytdlp/install', { method: 'POST' });
    showToast(r.ok ? 'yt-dlp installed. TikTok and IG Reels are ready.' : `yt-dlp install failed${r.data?.lastError ? `: ${r.data.lastError}` : ''}`);
    loadAlerts();
  });
  $('alSoundUploadBtn').addEventListener('click', () => $('alSoundFile').click());
  $('alSoundFile').addEventListener('change', () => {
    const file = $('alSoundFile').files?.[0];
    $('alSoundFile').value = '';
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) { showToast('Sound must be 2 MB or smaller'); return; }
    const reader = new FileReader();
    reader.onload = async () => {
      const r = await api('/api/alerts/sound', { method: 'POST', body: { dataBase64: String(reader.result || '') } });
      if (r.ok && r.data) { alertsCfg = { alert: r.data.alert, mediashare: r.data.mediashare }; renderAlertControls(); showToast('Custom alert sound saved'); }
      else showToast(r.data?.error === 'unsupported_audio_format' ? 'Use an .mp3, .wav or .ogg file' : 'Could not save sound');
    };
    reader.readAsDataURL(file);
  });
  $('alSoundResetBtn').addEventListener('click', async () => {
    const r = await api('/api/alerts/sound', { method: 'DELETE' });
    if (r.ok && r.data) { alertsCfg = { alert: r.data.alert, mediashare: r.data.mediashare }; renderAlertControls(); showToast('Back to the built-in chime'); }
  });
  $('plRefreshBtn').addEventListener('click', loadPayloadLogs);
  $('plProvSel').addEventListener('change', loadPayloadLogs);
  $('plClearBtn').addEventListener('click', async () => {
    await api('/api/integrations/payload-logs', { method: 'DELETE' });
    loadPayloadLogs();
  });
  if (!alertNowTicker) alertNowTicker = setInterval(renderAlertNowProgress, 250);
}

async function loadPayloadLogs() {
  const prov = $('plProvSel').value;
  const r = await api(`/api/integrations/payload-logs?limit=50${prov ? `&provider=${encodeURIComponent(prov)}` : ''}`);
  if (!r.ok) return;
  const logs = r.data.logs || [];
  const sel = $('plProvSel');
  const known = new Set([...sel.options].map((o) => o.value));
  for (const id of [...(bootData?.platforms || []).map((p) => p.id), ...logs.map((l) => l.provider)]) {
    if (id && !known.has(id)) { sel.append(new Option(id, id)); known.add(id); }
  }
  $('plList').innerHTML = logs.length
    ? logs.map((l) => `<details class="pl-row">
        <summary>
          <span class="pl-time">${escHtml(new Date(l.receivedAtMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }))}</span>
          <span><strong>${escHtml(l.provider)}</strong> <span class="helper-text" style="display:inline;">· ${escHtml(l.transport)}${l.error ? ` · ${escHtml(l.error)}` : ''}</span></span>
          ${l.mediaDetected ? `<span class="pill pill-accent">${escHtml(MEDIA_KIND_LABEL[l.mediaDetected] || l.mediaDetected)}</span>` : '<span></span>'}
          <span class="pill ${l.ok ? 'pill-ok' : 'pill-danger'}">${l.ok ? 'OK' : 'Rejected'}</span>
        </summary>
        <pre>${escHtml(JSON.stringify({ headers: l.headers, payload: l.payload }, null, 2))}</pre>
      </details>`).join('')
    : '<div class="al-empty">No payloads yet. Send a test from Event Simulator or wait for a live donation.</div>';
}

// -------------------------------------------------- Intro Launch ------------

async function boot() {
  initDesktopTitlebar();
  bindAllEvents();
  bindAlertsEvents();
  const startAt = performance.now();

  const res = await api('/api/app/bootstrap');
  if (res.ok) {
    bootData = res.data;
    applyAppearance(bootData.appearance || 'system');
  }

  // Keep splash silky & brief (instant handoff when coming from native Tauri boot screen)
  const fromBoot = new URLSearchParams(window.location.search).has('desktop');
  const minDwell = fromBoot ? 160 : 550;
  const elapsed = performance.now() - startAt;
  const remaining = Math.max(0, minDwell - elapsed);
  await new Promise((r) => setTimeout(r, remaining));

  if (!bootData || bootData.needsOnboarding) {
    openOnboarding({ addingAnother: false });
  } else {
    await hydrateActiveWorkspace();
  }

  // Smooth spring dissolve out of the splash screen
  const splash = $('appleSplash');
  splash.classList.add('is-leaving');
  setTimeout(() => { splash.hidden = true; }, 440);

  // Detect fresh update relaunch & notify user that OBS Browser Source auto-refreshed
  const curVer = bootData?.appVersion || '';
  if (curVer) {
    try {
      const prevVer = localStorage.getItem('st_last_seen_version');
      localStorage.setItem('st_last_seen_version', curVer);
      if (prevVer && prevVer !== curVer) {
        setTimeout(() => {
          showToast(`Updated to v${curVer}! OBS Browser Source auto-refreshed, if your overlay looks stale, click Refresh Cache in OBS.`, 7500);
        }, 520);
      }
    } catch { /* ignore storage errors */ }
  }
}

boot();
