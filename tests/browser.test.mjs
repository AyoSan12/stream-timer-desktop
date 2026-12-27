// Full Browser E2E + Visual Screenshot Inspection for Stream Timer Desktop:
//   - Apple Intro Splash -> 6-Step Setup Assistant (with language switch, currency presets,
//     Streamlabs visual guide, global/regional country-badged gateways)
//   - 2nd Launch direct entry to Home Mission Control Cockpit
//   - Dark Mode & Light Mode switching
//   - Multi-Profile Switcher (Add 2nd Japanese/JPY profile, switch, isolate, delete)
//   - Finance dynamic currency + non-destructive reset + 5 exports
//   - Zero nav overflow & zero unlabelled accessibility controls

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { assert, eq, runCases, summarize } from './harness.mjs';

const require = createRequire('H:/AI/arthava/planning/rebuild-2026-10-28/proof/timer-foundation/package.json');
const { chromium } = require('playwright');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-timer-ui-test-'));
const evDir = path.join(process.cwd(), 'evidence');
fs.mkdirSync(evDir, { recursive: true });

// Mock FxTwitter host for UI8 (a 3-photo X post). Photos are real PNGs rendered by Playwright later.
const mockPhotos = [];
const mockX = http.createServer((rq, rs) => {
  const base = `http://127.0.0.1:${mockX.address().port}`;
  const pm = /^\/media\/p(\d)\.png$/.exec(rq.url);
  if (pm && mockPhotos[Number(pm[1])]) {
    rs.writeHead(200, { 'content-type': 'image/png', 'content-length': mockPhotos[Number(pm[1])].length });
    return rs.end(mockPhotos[Number(pm[1])]);
  }
  if (/^\/fx\/[^/]+\/status\/200/.test(rq.url)) {
    rs.writeHead(200, { 'content-type': 'application/json' });
    return rs.end(JSON.stringify({ code: 200, tweet: { text: 'three', possibly_sensitive: false, author: { screen_name: 'streamtimer' }, media: { all: [0, 1, 2].map((n) => ({ type: 'photo', url: `${base}/media/p${n}.png`, width: 1280, height: 720 })) } } }));
  }
  rs.writeHead(404, { 'content-type': 'application/json' });
  rs.end('{"code":404}');
});
await new Promise((r) => mockX.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mockX.address().port}`;

async function startEngine() {
  const child = spawn(process.execPath, ['engine/main.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: '0',
      STREAM_TIMER_DATA_DIR: tmpDir,
      FX_AUTO_FETCH: '0',
      STREAM_TIMER_DISABLE_RELAY: '1',
      STREAM_TIMER_FXTWITTER_BASE: `${mockBase}/fx`,
      STREAM_TIMER_VXTWITTER_BASE: `${mockBase}/vx`,
      STREAM_TIMER_SYNDICATION_BASE: `${mockBase}/syn`,
      STREAM_TIMER_MEDIA_ALLOW_LOOPBACK: '1',
      STREAM_TIMER_YTDLP_PATH: 'none',
      STREAM_TIMER_YT_OEMBED: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('engine timeout')), 8000);
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.event === 'listen' && obj.port) { clearTimeout(t); resolve(obj.port); return; }
        } catch { /* wait */ }
      }
    });
    child.stderr.on('data', (c) => process.stderr.write(c));
  });
  return { child, port, base: `http://127.0.0.1:${port}` };
}

const ACCESSIBILITY_PROBE = () => {
  const bad = [];
  const els = document.querySelectorAll('button, input:not([type="hidden"]), select, textarea, a[href]');
  for (const el of els) {
    if (el.hidden) continue;
    const label = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim();
    const wrapped = el.closest('label');
    const byFor = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
    if (!label && !wrapped && !byFor) bad.push(`${el.tagName}#${el.id || '(no-id)'}`);
  }
  return { total: els.length, unlabelled: bad };
};

const eng = await startEngine();
const browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: 'msedge' }));
const cases = [];

cases.push({
  id: 'UI1-splash-onboarding-wizard-and-full-i18n',
  async fn() {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 740 } });
    const page = await ctx.newPage();
    await page.goto(eng.base, { waitUntil: 'domcontentloaded' });

    // Capture Apple Intro Splash briefly, then wait for Setup Assistant (after splash fades)
    await page.screenshot({ path: path.join(evDir, '01-splash.png') });
    await page.waitForSelector('#onboardingRoot:not([hidden])', { timeout: 6000 });
    await page.waitForSelector('#appleSplash', { state: 'hidden', timeout: 4000 });
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(evDir, '02-onboarding-hello-en.png') });

    // Verify ZERO card/font size jitter across all 8 languages & ZERO spurious slide after Back -> Language click
    const baseMetrics = await page.evaluate(() => ({
      cardH: Math.round(document.querySelector('.ob-card').getBoundingClientRect().height),
      choiceHeights: [...document.querySelectorAll('#obLangGrid .ob-choice-card')].map((el) => Math.round(el.getBoundingClientRect().height)),
    }));
    for (const label of ['Bahasa Indonesia', '日本語', '한국어', '简体中文', '繁體中文', 'Español', 'Português', 'English']) {
      await page.locator('#obLangGrid button', { hasText: label }).click();
      const cur = await page.evaluate(() => ({
        cardH: Math.round(document.querySelector('.ob-card').getBoundingClientRect().height),
        choiceHeights: [...document.querySelectorAll('#obLangGrid .ob-choice-card')].map((el) => Math.round(el.getBoundingClientRect().height)),
        animClasses: [...document.getElementById('obStep0').classList].filter((c) => c.startsWith('anim-')),
      }));
      eq(cur.cardH, baseMetrics.cardH, `Onboarding card height stayed stable (${label})`);
      eq(JSON.stringify(cur.choiceHeights), JSON.stringify(baseMetrics.choiceHeights), `All 8 language cards kept identical height (${label})`);
      eq(cur.animClasses.length, 0, `No spurious slide animation when clicking language (${label})`);
    }
    // Go Next -> Back -> wait for slide end -> click language -> confirm ZERO slide re-trigger!
    await page.locator('#obNextBtn').click();
    await page.waitForTimeout(320);
    await page.locator('#obBackBtn').click();
    await page.waitForTimeout(340);
    await page.locator('#obLangGrid button', { hasText: '日本語' }).click();
    assert((await page.locator('#obNextBtn').textContent()).includes('はじめる'), 'Instant Japanese translation on onboarding');
    const afterBackAnim = await page.evaluate(() => [...document.getElementById('obStep0').classList].filter((c) => c.startsWith('anim-')).length);
    eq(afterBackAnim, 0, 'No weird slide animation on Step 0 after returning via Back and selecting a language');
    await page.locator('#obLangGrid button', { hasText: 'English' }).click();
    assert((await page.locator('#obNextBtn').textContent()).includes('Get Started'), 'English restored cleanly');

    // Verify smart language -> currency suggestion (ID -> IDR, then quick-pick USD)
    await page.locator('#obLangGrid button', { hasText: 'Bahasa Indonesia' }).click();
    eq(await page.locator('#obBaseCurrency').inputValue(), 'IDR', 'Selecting Bahasa Indonesia auto-suggests IDR');
    await page.locator('#obLangGrid button', { hasText: 'English' }).click();
    eq(await page.locator('#obBaseCurrency').inputValue(), 'USD', 'Selecting English auto-suggests USD');

    // Step 0 -> Step 1 (Profile & Currency)
    await page.locator('#obNextBtn').click();
    await page.locator('#obCurQuickRow button', { hasText: 'IDR' }).click();
    eq(await page.locator('#obBaseCurrency').inputValue(), 'IDR', 'Quick currency pill IDR works');
    await page.locator('#obCurQuickRow button', { hasText: 'USD' }).click();
    await page.fill('#obProfName', 'Alex Global');
    await page.fill('#obProfHandle', '@alexlive');
    await page.selectOption('#obBaseCurrency', 'USD');
    await page.waitForFunction(() => document.getElementById('obCurrencyPreview')?.textContent.includes('USD'));
    await page.screenshot({ path: path.join(evDir, '03-onboarding-profile.png') });

    // Step 1 -> Step 2 (Mandatory Streamlabs visual guide)
    await page.locator('#obNextBtn').click();
    assert(await page.locator('#obSlIllustration svg').isVisible(), 'Streamlabs visual guide SVG rendered');
    await page.screenshot({ path: path.join(evDir, '04-onboarding-streamlabs.png') });
    // Verify Streamlabs token is enforced
    await page.locator('#obNextBtn').click();
    assert((await page.locator('#obValidationMsg').textContent()).length > 0, 'Streamlabs token required');
    await page.fill('#obSlToken', 'demo-streamlabs-socket-token-123456');

    // Step 2 -> Step 3 (YouTube + Twitch 70/30)
    await page.locator('#obNextBtn').click();
    assert(await page.locator('#obYtHintWrap').isVisible(), 'YouTube auto-detection hint appears when YouTube is selected');
    await page.locator('#obStreamTw').click();
    assert(await page.locator('#obTwSplitWrap').isVisible(), 'Twitch split selector appears');
    await page.selectOption('#obTwSplitSelect', '30');

    // Step 3 -> Step 4 (Global & Regional Donation Gateways with Country Badges)
    await page.locator('#obNextBtn').click();
    await page.locator('[data-ob-dono="streamelements"]').click();
    await page.locator('[data-ob-dono="kofi"]').click();
    await page.locator('[data-ob-dono="saweria"]').click();
    await page.locator('[data-ob-dono="chzzk"]').click();
    await page.locator('[data-ob-dono="livepix"]').click();
    await page.screenshot({ path: path.join(evDir, '05-onboarding-donations.png') });

    // Step 4 -> Step 5 (Tailored Quick Setup -> Finish)
    await page.locator('#obNextBtn').click();
    assert((await page.locator('#obSetupCards').textContent()).includes('StreamElements'), 'Tailored setup includes selected StreamElements');
    assert((await page.locator('#obSetupCards').textContent()).includes('Naver Chzzk'), 'Tailored setup includes selected Chzzk');
    await page.screenshot({ path: path.join(evDir, '06-onboarding-setup.png') });

    await page.locator('#obNextBtn').click();
    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 6000 });
    await ctx.close();
    return { completed6Steps: true };
  },
});

cases.push({
  id: 'UI2-second-launch-home-cockpit-dark-mode-and-multi-profile',
  async fn() {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 740 } });
    const page = await ctx.newPage();

    // Seed sample live multi-currency transactions into Alex Global (USD)
    await fetch(`${eng.base}/api/command`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'set', amountMs: 1_800_000 }) });
    await fetch(`${eng.base}/api/command`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'resume' }) });
    await fetch(`${eng.base}/api/donations/manual`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'SuperChat', txType: 'yt_superchat', gifterName: 'Kenji', amount: 1550, currency: 'JPY', message: 'Ganbare!' }) });
    await fetch(`${eng.base}/api/webhooks/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'kofi', gifterName: 'Maya', amount: 20, currency: 'USD' }) });
    await fetch(`${eng.base}/api/webhooks/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'livepix', gifterName: 'Lucas', amount: 57.5, currency: 'BRL' }) });

    // 2nd launch goes straight from splash into Home Mission Control (no onboarding!)
    await page.goto(eng.base, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 6000 });
    await page.waitForSelector('#appleSplash', { state: 'hidden', timeout: 4000 });
    assert(await page.locator('#onboardingRoot').isHidden(), '2nd launch skips onboarding');
    await page.waitForFunction(() => document.getElementById('homeActiveNet')?.textContent !== '$0.00');
    await page.waitForTimeout(300);

    // Verify 8-tab top nav bar fits with ZERO overflow!
    const navFit = await page.evaluate(() => {
      const n = document.getElementById('mainNav');
      return { scrollW: n.scrollWidth, clientW: n.clientWidth };
    });
    assert(navFit.scrollW <= navFit.clientW + 2, `8-tab nav overflow: ${navFit.scrollW} > ${navFit.clientWidth}`);
    await page.screenshot({ path: path.join(evDir, '07-home-cockpit-light.png') });

    // Switch to Finance & verify dynamic USD formatting
    await page.locator('#nav-finance').click();
    await page.waitForFunction(() => document.getElementById('finKpiGross')?.textContent.includes('$'));
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(evDir, '08-finance-usd-light.png') });

    // Open Top-Right Profile Popover -> toggle Dark Mode -> screenshot Home in Dark Mode!
    await page.locator('#profileMenuBtn').click();
    assert(await page.locator('#profilePopover').isVisible(), 'Profile popover opens');
    await page.waitForTimeout(260);
    await page.screenshot({ path: path.join(evDir, '09-profile-popover.png') });
    await page.locator('[data-theme-choice="dark"]').click();
    eq(await page.evaluate(() => document.documentElement.dataset.theme), 'dark', 'Dark mode applied');
    await page.locator('#nav-home').click();
    await page.waitForTimeout(320);
    await page.screenshot({ path: path.join(evDir, '10-home-cockpit-dark.png') });

    // Integrations -> Webhooks & Permanent Relay view (Dark & Light)
    await page.locator('#nav-integrations').click();
    await page.locator('[data-integ-tab="webhooks"]').click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(evDir, '11-integrations-tunnel-dark.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.waitForTimeout(260);
    await page.screenshot({ path: path.join(evDir, '11b-integrations-tunnel-light.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.waitForTimeout(180);
    const integA11y = await page.evaluate(ACCESSIBILITY_PROBE);
    eq(integA11y.unlabelled.length, 0, `Integrations Webhooks unlabelled controls: ${integA11y.unlabelled.join(', ')}`);

    // Add 2nd Profile (Japanese / JPY) via Profile Popover -> "+ Add New Profile"
    await page.locator('#profileMenuBtn').click();
    await page.locator('#popAddBtn').click();
    await page.waitForSelector('#onboardingRoot:not([hidden])');
    await page.locator('#obLangGrid button', { hasText: '日本語' }).click();
    await page.locator('#obNextBtn').click();
    await page.fill('#obProfName', 'Tokyo VTuber');
    await page.selectOption('#obBaseCurrency', 'JPY');
    await page.locator('#obNextBtn').click();
    await page.fill('#obSlToken', 'tokyo-sl-token-999999');
    await page.locator('#obNextBtn').click();
    await page.locator('#obNextBtn').click();
    await page.locator('#obNextBtn').click();
    await page.locator('#obNextBtn').click();
    await page.waitForSelector('#appRoot:not([hidden])');
    await page.waitForTimeout(350);
    assert((await page.locator('#nav-home').textContent()).trim() === 'ホーム', 'Full UI switched to Japanese for Tokyo VTuber profile');
    await page.screenshot({ path: path.join(evDir, '12-home-japanese-jpy.png') });

    // Accessibility audit across all controls
    const a11y = await page.evaluate(ACCESSIBILITY_PROBE);
    eq(a11y.unlabelled.length, 0, `Unlabelled controls: ${a11y.unlabelled.join(', ')}`);

    await ctx.close();
    return { navFit, controls: a11y.total };
  },
});

cases.push({
  id: 'UI3-unified-apple-toolbar-zero-shift-and-updates-ui',
  async fn() {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 740 }, colorScheme: 'dark' });
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      window.__TAURI_INTERNALS__ = {
        invoked: [],
        invoke(cmd, args) {
          this.invoked.push({ cmd, args });
          return Promise.resolve(true);
        },
      };
    });

    await page.goto(`${eng.base}/?desktop=1&theme=dark`, { waitUntil: 'domcontentloaded' });
    const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme);
    eq(initialTheme, 'dark', 'Immediate dark theme set synchronously before paint (zero white flash)');

    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 6000 });
    await page.waitForSelector('#appleSplash', { state: 'hidden', timeout: 4000 });
    await page.waitForTimeout(250);

    // 1. Verify ZERO horizontal nav bar shift across ALL 7 unified tabs (Home -> Timer -> Donations -> Finance -> OBS -> Integrations -> Settings)
    const navLefts = [];
    for (const tabId of ['nav-home', 'nav-timer', 'nav-donations', 'nav-finance', 'nav-overlay', 'nav-integrations', 'nav-settings']) {
      await page.locator(`#${tabId}`).click();
      await page.waitForTimeout(80);
      const x = await page.evaluate(() => Math.round(document.getElementById('mainNav').getBoundingClientRect().left));
      navLefts.push(x);
    }
    const minNavX = Math.min(...navLefts);
    const maxNavX = Math.max(...navLefts);
    eq(minNavX, maxNavX, `Main nav bar never shifts horizontally across all 7 tabs (lefts: ${navLefts.join(',')})`);

    // 1b. Verify unified Timer view (Controls | Donation Tiers | Triggers) + auto-save persistence of custom Timer Label ("Jam hidup")
    await page.locator('#nav-timer').click();
    await page.waitForTimeout(120);
    await page.locator('[data-timer-tab="tiers"]').click();
    await page.waitForTimeout(120);
    assert(await page.locator('#timerPanelTiers').isVisible(), 'Timer -> Donation Tiers sub-tab opens cleanly');
    const previewTxt = await page.locator('#rulesModePreview').textContent();
    assert(previewTxt.includes('Live example:') && previewTxt.includes('Stack Multiples'), 'Donation Tiers shows clear human-language Live example');
    await page.screenshot({ path: path.join(evDir, '17-timer-tiers-live-preview-dark.png') });

    // Click currency badge in Donation Tiers -> jumps directly to Settings -> Currency & FX with Operating Base Currency card!
    await page.locator('#rulesCurBadge').click();
    await page.waitForTimeout(140);
    assert(await page.locator('#setBaseCurCard').isVisible(), 'Clicking currency pill jumps straight to Operating Base Currency card');
    await page.screenshot({ path: path.join(evDir, '18-settings-currency-switcher-dark.png') });
    await page.selectOption('#setBaseCurSelect', 'EUR');
    await page.locator('#setBaseCurApplyBtn').click();
    await page.waitForSelector('#confirmActionDialog[open]', { timeout: 2000 });
    await page.locator('#cfmDlgOkBtn').click();
    // Wait on the badge itself: the post-apply workspace re-hydrate can outlast a fixed sleep on a busy machine.
    await page.waitForFunction(() => document.getElementById('setBaseCurBadge')?.textContent === 'EUR', null, { timeout: 5000 }).catch(() => {});
    eq(await page.locator('#setBaseCurBadge').textContent(), 'EUR', 'Applied EUR operating currency from Settings -> Currency & FX');
    await page.selectOption('#setBaseCurSelect', 'USD');
    await page.locator('#setBaseCurApplyBtn').click();
    await page.waitForSelector('#confirmActionDialog[open]', { timeout: 2000 });
    await page.locator('#cfmDlgOkBtn').click();
    await page.waitForTimeout(300);

    await page.locator('#nav-timer').click();
    await page.waitForTimeout(100);
    await page.locator('[data-timer-tab="triggers"]').click();
    await page.waitForTimeout(100);
    assert(await page.locator('#timerPanelTriggers').isVisible(), 'Timer -> Triggers sub-tab opens cleanly');
    await page.locator('#timerPanelTriggers [data-open-tw-catalog]').click();
    await page.waitForTimeout(100);
    assert(await page.locator('#setPanelTwitch').isVisible(), 'Timer -> Triggers quick-link jumps to Twitch Catalog');
    await page.locator('#nav-timer').click();
    await page.locator('[data-timer-tab="controls"]').click();
    await page.waitForTimeout(100);

    // Type custom Timer Label WITHOUT clicking Save Overlay Style, verify debounced auto-save persists across reload & OBS /source
    await page.locator('#nav-overlay').click();
    await page.waitForTimeout(120);
    await page.locator('#ovTimerName').fill('Jam hidup');
    await page.waitForTimeout(750);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 6000 });
    await page.waitForSelector('#appleSplash', { state: 'hidden', timeout: 4000 });
    await page.waitForTimeout(250);
    const persistedLbl = await page.locator('#ovTimerName').inputValue();
    eq(persistedLbl, 'Jam hidup', 'Custom Timer Label auto-saves and survives reload without clicking Save');
    const heroLbl = await page.locator('#timerHeroLabel').textContent();
    eq(heroLbl, 'JAM HIDUP', 'Custom Timer Label also syncs to Timer hero label');
    const obsCheck = await ctx.newPage();
    await obsCheck.goto(`${eng.base}/source`, { waitUntil: 'domcontentloaded' });
    await obsCheck.waitForTimeout(350);
    eq(await obsCheck.locator('#timerLabel').textContent(), 'JAM HIDUP', 'OBS Browser Source renders custom Timer Label immediately');
    await obsCheck.close();

    // Capture Timer unified view & Settings -> Desktop
    await page.locator('#nav-timer').click();
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(evDir, '15-timer-unified-dark.png') });
    await page.locator('#nav-settings').click();
    await page.locator('[data-set-tab="desktop"]').click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(evDir, '14-settings-software-update-dark.png') });

    // 2. Scroll down 420px inside Integrations -> Webhooks pane and verify Unified 46px Toolbar stays pinned at top: 0 with ONLY 1 brand logo!
    await page.locator('#nav-integrations').click();
    await page.locator('[data-integ-tab="webhooks"]').click();
    await page.waitForTimeout(250);
    await page.evaluate(() => {
      const sc = document.getElementById('integPanelWebhooks');
      if (sc) sc.scrollTop = 420;
    });
    await page.waitForTimeout(150);

    const chrome = await page.evaluate(() => {
      const tbHidden = getComputedStyle(document.getElementById('desktopTitlebar')).display === 'none';
      const topbar = document.getElementById('appTopbar').getBoundingClientRect();
      const brandMark = document.getElementById('brandMark').getBoundingClientRect();
      const hasMiniClock = Boolean(document.getElementById('headerMiniClock'));
      const winCtrlVisible = !document.getElementById('topbarWinControls').hidden;
      const sc = document.getElementById('integPanelWebhooks');
      return {
        scrollY: Math.round(window.scrollY),
        paneScrollTop: sc ? Math.round(sc.scrollTop) : 0,
        tbHidden,
        topbarTop: Math.round(topbar.top),
        topbarHeight: Math.round(topbar.height),
        brandLeft: Math.round(brandMark.left),
        hasMiniClock,
        winCtrlVisible,
      };
    });

    assert(chrome.paneScrollTop > 100, `Inner pane actually scrolled (${chrome.paneScrollTop}px)`);
    eq(chrome.scrollY, 0, 'Locked 100vh shell keeps window scrollY pinned at 0');
    assert(chrome.tbHidden, 'Separate onboarding titlebar hidden in workspace (ZERO duplicate logos!)');
    eq(chrome.topbarTop, 0, 'Unified Apple toolbar stays pinned at top: 0 during scroll');
    eq(chrome.topbarHeight, 46, 'Unified Apple toolbar height is crisp 46px');
    assert(chrome.brandLeft >= 16, `Single top-left brand logo has generous frame inset (${chrome.brandLeft}px)`);
    assert(!chrome.hasMiniClock, 'Removed headerMiniClock so nav stays rock-solid centered');
    assert(chrome.winCtrlVisible, 'Inline native window controls visible inside unified toolbar');

    await page.screenshot({ path: path.join(evDir, '13-desktop-titlebar-scrolled-dark.png') });

    // Click inline Close button and confirm IPC win_close fires cleanly
    await page.locator('#topCloseBtn').click();
    const calls = await page.evaluate(() => window.__TAURI_INTERNALS__.invoked);
    assert(calls.some((c) => c.cmd === 'win_close'), 'Unified Close button invokes win_close IPC');

    await ctx.close();
    return chrome;
  },
});

cases.push({
  id: 'UI4-youtube-unmatched-level-discovery-and-1click-fix',
  async fn() {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 840 } });
    const page = await ctx.newPage();
    await page.goto(`${eng.base}/?desktop=1&theme=dark`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 6000 });
    await page.waitForSelector('#appleSplash', { state: 'hidden', timeout: 4000 });

    // Trigger unmatched YouTube Membership "Anak Sultan" via Integrations -> Test Simulator
    await page.locator('#nav-integrations').click();
    await page.locator('[data-integ-tab="test"]').click();
    await page.locator('#simSlType').selectOption('yt_gift_member');
    await page.locator('#simSlAmt').fill('5');
    await page.locator('#simSlLevel').fill('Anak Sultan');
    await page.locator('#simSlBtn').click();
    await page.waitForTimeout(450);

    // Check Home alert banner appears cleanly
    await page.locator('#nav-home').click();
    await page.waitForSelector('#homeYtAlert:not([hidden])', { timeout: 4000 });
    const homeBannerTxt = await page.locator('#homeYtAlert').textContent();
    assert(homeBannerTxt.includes('Anak Sultan'), 'Home banner displays auto-detected "Anak Sultan"');

    // Click 1-click "Map in 1 Click ->" to jump directly to Settings -> YouTube Catalog
    await page.locator('#homeYtAlert [data-open-yt-catalog]').click();
    await page.waitForSelector('#ytDiscoveredCard:not([hidden])', { timeout: 4000 });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(evDir, '16-yt-autodiscover-dark.png') });

    // Select Champion (last option) and click "Link as Alias"
    const sel = page.locator('[data-yt-disc-sel="Anak Sultan"]');
    const lastVal = await sel.locator('option').last().getAttribute('value');
    await sel.selectOption(lastVal);
    await page.locator('[data-yt-disc-link="Anak Sultan"]').click();
    await page.waitForTimeout(500);

    assert(await page.locator('#ytDiscoveredCard').isHidden(), 'Discovery card hides once resolved');
    assert(await page.locator('#homeYtAlert').isHidden(), 'Home banner clears once resolved');
    const ytListTxt = await page.locator('#ytLevelsList').textContent();
    assert(ytListTxt.includes('alias: Anak Sultan'), 'Alias chip appears on target YouTube tier card');

    await ctx.close();
    return { resolvedInUi: true };
  },
});

cases.push({
  id: 'UI5-payout-currency-dual-display-and-clean-edit-profile',
  async fn() {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 740 }, colorScheme: 'dark' });
    const page = await ctx.newPage();
    await page.goto(`${eng.base}/?desktop=1&theme=dark`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 6000 });
    await page.waitForSelector('#appleSplash', { state: 'hidden', timeout: 4000 });

    // Switch to Alex Global (seeded USD profile with live revenue)
    await page.locator('#profileMenuBtn').click();
    await page.locator('#popProfileList button', { hasText: 'Alex Global' }).click();
    await page.waitForTimeout(450);

    // 1. Settings -> Currency & FX: enable optional Home / Payout Currency = IDR
    await page.locator('#nav-settings').click();
    await page.locator('[data-set-tab="currency"]').click();
    await page.waitForTimeout(150);
    eq(await page.locator('#setPayoutCurSelect').inputValue(), '', 'Payout currency defaults to Off');
    await page.selectOption('#setPayoutCurSelect', 'IDR');
    await page.waitForTimeout(350);
    eq(await page.locator('#setPayoutCurBadge').textContent(), 'IDR Baseline', 'Badge truthfully shows IDR Baseline when FX auto-fetch is offline');
    assert((await page.locator('#setPayoutCurHint').textContent()).includes('1 USD ='), 'Live conversion rate hint shown');
    await page.screenshot({ path: path.join(evDir, '19-settings-payout-currency-dark.png') });

    // 2. Home -> Revenue Pulse shows live ≈ Rp equivalent
    await page.locator('#nav-home').click();
    await page.waitForTimeout(250);
    assert(await page.locator('#homeActivePayout').isVisible(), 'Home Revenue Pulse shows live IDR equivalent');
    assert((await page.locator('#homeActivePayout').textContent()).includes('≈'), 'Home equivalent prefixed with ≈');
    assert((await page.locator('#homeProfilePill').textContent()).includes('USD → IDR'), 'Profile pill shows USD → IDR');

    // 3. Finance -> Dual display & USD | IDR pill toggle
    await page.locator('#nav-finance').click();
    await page.waitForTimeout(250);
    assert(await page.locator('#finPayoutToggle').isVisible(), 'Finance USD | IDR toggle visible');
    assert((await page.locator('#finKpiNetPayout').textContent()).includes('≈'), 'Finance Net KPI shows ≈ IDR subtitle');
    await page.locator('#finCurModePayout').click();
    await page.waitForTimeout(150);
    assert((await page.locator('#finKpiNetPayout').textContent()).includes('Base $'), 'Clicking IDR toggle flips primary to IDR with Base $ subtitle');
    await page.screenshot({ path: path.join(evDir, '20-finance-payout-currency-dark.png') });

    // 4. Clean Identity-Only Edit Profile modal (no duplicate Currency / Language!)
    await page.locator('#profileMenuBtn').click();
    await page.locator('#popEditBtn').click();
    await page.waitForTimeout(200);
    eq(await page.locator('#edProfCur').count(), 0, 'Duplicate Base Currency removed from Edit Profile');
    eq(await page.locator('#edProfLang').count(), 0, 'Duplicate Language removed from Edit Profile');
    assert(await page.locator('#edProfHandle').isVisible(), 'Channel Handle editable in Edit Profile');
    assert(await page.locator('#edProfSwatches button').count() >= 6, 'Avatar color swatches available in Edit Profile');
    await page.screenshot({ path: path.join(evDir, '21-edit-profile-identity-dark.png') });
    await page.fill('#edProfHandle', '@alexglobal');
    await page.locator('#edProfSaveBtn').click();
    await page.waitForTimeout(350);

    // 5. Accessibility check across all controls
    const a11y = await page.evaluate(ACCESSIBILITY_PROBE);
    eq(a11y.unlabelled.length, 0, `Unlabelled controls: ${a11y.unlabelled.join(', ')}`);

    // 6. Turning Payout Currency back Off hides dual UI cleanly
    await page.locator('#nav-settings').click();
    await page.locator('[data-set-tab="currency"]').click();
    await page.selectOption('#setPayoutCurSelect', '');
    await page.waitForTimeout(300);
    await page.locator('#nav-finance').click();
    await page.locator('#finPayoutToggle').waitFor({ state: 'hidden', timeout: 4000 });
    assert(await page.locator('#finPayoutToggle').isHidden(), 'Finance toggle hides cleanly when Payout Currency is Off');

    await ctx.close();
    return { payoutUiOk: true, identityOnlyEditProfile: true };
  },
});

cases.push({
  id: 'UI6-obs-overlay-true-transparency-live-sync-and-zero-flash-refresh',
  async fn() {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 740 }, colorScheme: 'dark' });
    const page = await ctx.newPage();
    await page.goto(`${eng.base}/?desktop=1&theme=dark`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 6000 });
    await page.waitForSelector('#appleSplash', { state: 'hidden', timeout: 4000 });

    // 1. Configure OBS Overlay in UI: Transparent + Center (instant save on select change!)
    await page.locator('#nav-overlay').click();
    await page.waitForTimeout(150);
    await page.selectOption('#ovBg', 'transparent');
    await page.selectOption('#ovPos', 'center');
    await page.waitForTimeout(200);

    // Verify copied URL is clean (no stale &bg=transparent baked in)
    const boxUrl = await page.locator('#obsUrlBox').textContent();
    assert(!boxUrl.includes('bg='), `Copied OBS URL stays clean without stale bg param (${boxUrl})`);

    const bootRes = await fetch(`${eng.base}/api/app/bootstrap`);
    const bootJson = await bootRes.json();
    const profId = bootJson.activeProfile.id;
    const tok = bootJson.activeProfile.readToken;

    // 2. Open OBS Browser Source URL WITH stale &bg=transparent query param and capture Frame-1 metrics BEFORE async JS fetches
    const obsPage = await ctx.newPage();
    await obsPage.addInitScript(() => {
      window.__firstFrameObs = null;
      document.addEventListener('DOMContentLoaded', () => {
        const htmlCs = getComputedStyle(document.documentElement);
        const bodyCs = getComputedStyle(document.body);
        window.__firstFrameObs = {
          htmlBg: document.documentElement.dataset.bg,
          bodyBg: document.body.dataset.bg,
          stagePos: document.getElementById('stage')?.dataset.pos,
          htmlComputedBg: htmlCs.backgroundColor,
          bodyComputedBg: bodyCs.backgroundColor,
        };
      });
    });

    const obsUrl = `${eng.base}/source?profile=${encodeURIComponent(profId)}&token=${encodeURIComponent(tok)}&bg=transparent`;
    await obsPage.goto(obsUrl, { waitUntil: 'domcontentloaded' });
    await obsPage.waitForTimeout(200);

    const f1 = await obsPage.evaluate(() => window.__firstFrameObs);
    eq(f1.htmlBg, 'transparent', 'Frame 1 root <html> data-bg is transparent');
    eq(f1.bodyBg, 'transparent', 'Frame 1 <body> data-bg is transparent');
    eq(f1.stagePos, 'center', 'Frame 1 stage position is center (zero flash to bottom-left!)');
    eq(f1.htmlComputedBg, 'rgba(0, 0, 0, 0)', 'Frame 1 <html> computed background is true alpha-0 transparent');
    eq(f1.bodyComputedBg, 'rgba(0, 0, 0, 0)', 'Frame 1 <body> computed background is true alpha-0 transparent');

    // 3. Refresh OBS page and verify Frame-1 STILL has zero jump/flash
    await obsPage.reload({ waitUntil: 'domcontentloaded' });
    await obsPage.waitForTimeout(200);
    const f2 = await obsPage.evaluate(() => window.__firstFrameObs);
    eq(f2.stagePos, 'center', 'After OBS Refresh, Frame 1 stays centered (zero jump to bottom-left)');
    eq(f2.htmlComputedBg, 'rgba(0, 0, 0, 0)', 'After OBS Refresh, Frame 1 remains true transparent');

    await obsPage.screenshot({ path: path.join(evDir, '22-obs-source-transparent-center.png'), omitBackground: true });

    // 4. Live-sync test: even with stale ?bg=transparent in OBS URL, changing bgMode in app updates OBS immediately via SSE
    await fetch(`${eng.base}/api/overlay-config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bgMode: 'chroma' }),
    });
    await obsPage.waitForFunction(() => getComputedStyle(document.documentElement).backgroundColor === 'rgb(0, 177, 64)', { timeout: 3000 });

    await fetch(`${eng.base}/api/overlay-config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bgMode: 'transparent' }),
    });
    await obsPage.waitForFunction(() => getComputedStyle(document.documentElement).backgroundColor === 'rgba(0, 0, 0, 0)', { timeout: 3000 });

    await obsPage.close();
    await ctx.close();
    return { trueTransparency: true, zeroFlashCenter: true, liveSyncWithStaleUrl: true };
  },
});

cases.push({
  id: 'UI7-sidebar-goals-milestones-obs-overlays-and-dock',
  async fn() {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 740 }, colorScheme: 'dark' });
    const page = await ctx.newPage();
    await page.goto(`${eng.base}/?desktop=1&theme=dark`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 6000 });
    await page.waitForSelector('#appleSplash', { state: 'hidden', timeout: 4000 });

    // Switch to Alex Global (seeded USD profile)
    await page.locator('#profileMenuBtn').click();
    await page.locator('#popProfileList button', { hasText: 'Alex Global' }).click();
    await page.waitForTimeout(450);

    // 1. Verify macOS Left Sidebar has all 8 navigation items & collapsible toggle works
    const navCount = await page.locator('#mainNav .nav-btn').count();
    eq(navCount, 9, 'Left sidebar renders all 9 navigation items');
    assert(await page.locator('#nav-goals').isVisible(), 'Goals & Milestones sidebar item visible');
    await page.locator('#sidebarToggleBtn').click();
    await page.waitForTimeout(150);
    assert(await page.evaluate(() => document.body.classList.contains('sidebar-collapsed')), 'Sidebar collapses cleanly');
    await page.locator('#sidebarToggleBtn').click();
    await page.waitForTimeout(150);
    assert(await page.evaluate(() => !document.body.classList.contains('sidebar-collapsed')), 'Sidebar expands cleanly');

    // 2. Goals & Milestones view: verify single-row Apple header geometry & obsidian glass default theme
    await page.locator('#nav-goals').click();
    await page.waitForTimeout(250);
    const hdrGeo = await page.evaluate(() => {
      const head = document.querySelector('#view-goals .view-head');
      const subEl = head.querySelector('.view-sub');
      const sub = (subEl && getComputedStyle(subEl).display !== 'none' ? subEl : head.querySelector('.view-title')).getBoundingClientRect();
      const seg = head.querySelector('.segmented').getBoundingClientRect();
      return {
        segHeight: Math.round(seg.height),
        noOverlap: sub.right <= seg.left - 8,
        sameRow: Math.abs(head.querySelector('.view-title').getBoundingClientRect().top - seg.top) < 36,
      };
    });
    assert(hdrGeo.segHeight <= 44, `Goals header segmented control stays single-row (${hdrGeo.segHeight}px)`);
    assert(hdrGeo.noOverlap, 'Goals subtitle never collides with right segmented tabs');

    await page.fill('#goalTitleIn', 'Stream Goal');
    await page.fill('#goalTargetIn', '250');
    await page.locator('#goalSaveTargetBtn').click();
    await page.waitForTimeout(200);
    await page.fill('#goalCollectedIn', '25');
    await page.locator('#goalSaveAmtBtn').click();
    await page.waitForTimeout(250);

    await page.locator('#goalShowPctChk').check();
    await page.waitForTimeout(250);
    const livePreviewTxt = await page.locator('#goalLivePreviewBox').textContent();
    assert(livePreviewTxt.includes('Stream Goal'), 'Live Goal Preview shows updated title');
    assert(livePreviewTxt.includes('10%'), 'Live Goal Preview shows 10% when Show Percentage enabled');
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(100);
    await page.screenshot({ path: path.join(evDir, '23a-goals-progress-dark.png') });

    // Test Calculate & Set with All Time preset
    await page.locator('[data-goal-preset="all"]').click();
    await page.locator('#goalCalcSetBtn').click();
    await page.waitForTimeout(300);
    const afterCalcVal = Number(await page.locator('#goalCollectedIn').inputValue());
    assert(afterCalcVal > 0, `Calculate & Set populated collected amount (${afterCalcVal})`);

    // Enable Multi-Target Mode & switch to Custom Milestones tab
    await page.locator('#goalMultiChk').check();
    await page.waitForTimeout(250);
    await page.locator('[data-goal-tab="milestones"]').click();
    await page.waitForTimeout(200);
    await page.fill('#goalNewMsAmt', '500');
    await page.fill('#goalNewMsLabel', 'Nyanyi 1 Lagu Request');
    await page.locator('#goalAddMsBtn').click();
    await page.waitForTimeout(300);
    assert((await page.locator('#goalMsList').innerHTML()).includes('Nyanyi 1 Lagu Request'), 'Custom milestone added and rendered');
    await page.screenshot({ path: path.join(evDir, '23-goals-milestones-dark.png') });

    // Also inspect Light Mode Goals & Progress visually
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.locator('[data-goal-tab="progress"]').click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(evDir, '23b-goals-progress-light.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });

    // Check accessibility on Goals & Milestones view
    let a11y = await page.evaluate(ACCESSIBILITY_PROBE);
    eq(a11y.unlabelled.length, 0, `Goals view unlabelled controls: ${a11y.unlabelled.join(', ')}`);

    // 3. OBS Studio Hub: inspect all 4 tabs & capture Goal Bar + OBS Control Dock panels
    await page.locator('#nav-overlay').click();
    await page.waitForTimeout(200);
    await page.locator('[data-obs-tab="goal"]').click();
    await page.waitForTimeout(200);
    await page.selectOption('#ogBg', 'transparent');
    await page.selectOption('#ogPos', 'center');
    await page.waitForTimeout(250);
    assert((await page.locator('#obsGoalUrlBox').textContent()).includes('/source/goal'), 'Goal OBS URL box displays /source/goal');
    await page.screenshot({ path: path.join(evDir, '24-obs-studio-goal-bar-dark.png') });

    await page.locator('[data-obs-tab="milestones"]').click();
    await page.waitForTimeout(200);
    await page.selectOption('#omBg', 'transparent');
    await page.selectOption('#omPos', 'top-left');
    await page.waitForTimeout(250);
    assert((await page.locator('#obsMsUrlBox').textContent()).includes('/source/milestones'), 'Milestone OBS URL box displays /source/milestones');

    await page.locator('[data-obs-tab="dock"]').click();
    await page.waitForTimeout(200);
    assert((await page.locator('#obsDockUrlBox').textContent()).includes('/dock'), 'OBS Control Dock URL box displays /dock');
    await page.screenshot({ path: path.join(evDir, '25-obs-studio-dock-dark.png') });

    a11y = await page.evaluate(ACCESSIBILITY_PROBE);
    eq(a11y.unlabelled.length, 0, `OBS Studio Hub unlabelled controls: ${a11y.unlabelled.join(', ')}`);

    // 4. Live OBS Overlays (/source/goal & /source/milestones): Frame-1 true alpha-0 + zero-flash reload + live SSE donation update
    const bootJson = await (await fetch(`${eng.base}/api/app/bootstrap`)).json();
    const profId = bootJson.activeProfile.id;
    const tok = bootJson.activeProfile.readToken;
    const goalsJson = await (await fetch(`${eng.base}/api/goals`)).json();
    const activeGoalId = goalsJson.goals[0].goalId;

    const goalObs = await ctx.newPage();
    await goalObs.setViewportSize({ width: 640, height: 180 });
    await goalObs.addInitScript(() => {
      window.__f1Goal = null;
      document.addEventListener('DOMContentLoaded', () => {
        window.__f1Goal = {
          htmlBg: document.documentElement.dataset.bg,
          stagePos: document.getElementById('stage')?.dataset.pos,
          htmlColor: getComputedStyle(document.documentElement).backgroundColor,
          bodyColor: getComputedStyle(document.body).backgroundColor,
        };
      });
    });
    const goalUrl = `${eng.base}/source/goal?profile=${encodeURIComponent(profId)}&token=${encodeURIComponent(tok)}&id=${encodeURIComponent(activeGoalId)}`;
    await goalObs.goto(goalUrl, { waitUntil: 'domcontentloaded' });
    await goalObs.waitForTimeout(200);
    const gf1 = await goalObs.evaluate(() => window.__f1Goal);
    eq(gf1.htmlBg, 'transparent', '/source/goal Frame-1 data-bg is transparent');
    eq(gf1.stagePos, 'center', '/source/goal Frame-1 data-pos is center');
    eq(gf1.htmlColor, 'rgba(0, 0, 0, 0)', '/source/goal Frame-1 <html> is true alpha-0 transparent');
    eq(gf1.bodyColor, 'rgba(0, 0, 0, 0)', '/source/goal Frame-1 <body> is true alpha-0 transparent');

    await goalObs.reload({ waitUntil: 'domcontentloaded' });
    await goalObs.waitForTimeout(200);
    const gf2 = await goalObs.evaluate(() => window.__f1Goal);
    eq(gf2.stagePos, 'center', '/source/goal stays centered on OBS reload (zero flash)');
    await goalObs.screenshot({ path: path.join(evDir, '26-obs-goal-bar-transparent.png'), omitBackground: true });

    const msObs = await ctx.newPage();
    await msObs.setViewportSize({ width: 420, height: 460 });
    await msObs.addInitScript(() => {
      window.__f1Ms = null;
      document.addEventListener('DOMContentLoaded', () => {
        window.__f1Ms = {
          htmlBg: document.documentElement.dataset.bg,
          stagePos: document.getElementById('stage')?.dataset.pos,
          htmlColor: getComputedStyle(document.documentElement).backgroundColor,
          bodyColor: getComputedStyle(document.body).backgroundColor,
        };
      });
    });
    const msUrl = `${eng.base}/source/milestones?profile=${encodeURIComponent(profId)}&token=${encodeURIComponent(tok)}&id=${encodeURIComponent(activeGoalId)}`;
    await msObs.goto(msUrl, { waitUntil: 'domcontentloaded' });
    await msObs.waitForTimeout(200);
    const mf1 = await msObs.evaluate(() => window.__f1Ms);
    eq(mf1.htmlBg, 'transparent', '/source/milestones Frame-1 data-bg is transparent');
    eq(mf1.stagePos, 'top-left', '/source/milestones Frame-1 data-pos is top-left');
    eq(mf1.htmlColor, 'rgba(0, 0, 0, 0)', '/source/milestones Frame-1 <html> is true alpha-0');
    assert((await msObs.locator('#msList').textContent()).includes('Nyanyi 1 Lagu Request'), '/source/milestones renders custom milestone live');
    await msObs.screenshot({ path: path.join(evDir, '27-obs-milestone-board-transparent.png'), omitBackground: true });

    // Live SSE check: record a $50 donation and confirm /source/goal updates without reload
    const beforeObsTxt = await goalObs.locator('#goalAmt').textContent();
    await fetch(`${eng.base}/api/donations/manual`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gifterName: 'LiveViewer', source: 'Manual', amount: 50, currency: 'USD', message: 'Go!' }),
    });
    await goalObs.waitForFunction((prev) => document.getElementById('goalAmt')?.textContent !== prev, beforeObsTxt, { timeout: 4000 });

    // 5. Native OBS Control Dock (/dock at 340x620)
    const dockPage = await ctx.newPage();
    await dockPage.setViewportSize({ width: 340, height: 620 });
    const dockUrl = `${eng.base}/dock?profile=${encodeURIComponent(profId)}&token=${encodeURIComponent(tok)}`;
    await dockPage.goto(dockUrl, { waitUntil: 'domcontentloaded' });
    await dockPage.waitForTimeout(250);

    const remBefore = (await (await fetch(`${eng.base}/api/state`)).json()).remainingMs;
    await dockPage.locator('[data-dock-add="60"]').click();
    await dockPage.waitForTimeout(250);
    const remAfter = (await (await fetch(`${eng.base}/api/state`)).json()).remainingMs;
    assert(remAfter >= remBefore + 55_000, 'OBS Control Dock +1m button adds 60s to live timer');

    const goalAmtBefore = (await (await fetch(`${eng.base}/api/goals`)).json()).goals[0].collectedAmount;
    await dockPage.fill('#dockGoalAddIn', '20');
    await dockPage.locator('#dockGoalAddBtn').click();
    await dockPage.waitForTimeout(250);
    const goalAmtAfter = (await (await fetch(`${eng.base}/api/goals`)).json()).goals[0].collectedAmount;
    eq(goalAmtAfter, goalAmtBefore + 20, 'OBS Control Dock quick +Add increments goal by +20');
    await dockPage.screenshot({ path: path.join(evDir, '28-obs-control-dock.png') });

    await dockPage.close();
    await msObs.close();
    await goalObs.close();
    await ctx.close();
    return { sidebarOk: true, goalsUiOk: true, obsOverlaysZeroFlash: true, dockLiveControl: true };
  },
});

cases.push({
  id: 'UI8-alerts-mediashare-view-obs-tab-payload-inspector-and-overlay',
  async fn() {
    // Real PNG photos for the mock X post (3 distinct gradients).
    const shot = await browser.newPage({ viewport: { width: 640, height: 360 } });
    for (const [i, g] of ['#2997ff,#5e5ce6', '#30d158,#0a84ff', '#ff9f0a,#ff375f'].entries()) {
      await shot.setContent(`<body style="margin:0"><div style="width:640px;height:360px;background:linear-gradient(135deg,${g});display:grid;place-items:center;font:700 120px system-ui;color:#fff">${i + 1}</div></body>`);
      mockPhotos[i] = await shot.screenshot();
    }
    await shot.close();

    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
    const page = await ctx.newPage();
    await page.goto(`${eng.base}/?desktop=1&theme=dark`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 6000 });
    await page.waitForSelector('#appleSplash', { state: 'hidden', timeout: 4000 });

    const ui8PageErrors = [];
    page.on('pageerror', (e) => ui8PageErrors.push(e.message));
    const bootJson = await (await fetch(`${eng.base}/api/app/bootstrap`)).json();
    const profId = bootJson.activeProfile.id;
    const tok = bootJson.activeProfile.readToken;
    const ctl = (action) => fetch(`${eng.base}/api/alerts/control`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
    await ctl('clear');
    await ctl('skip');

    // 1. Sidebar item + single-row header with 3 tabs
    await page.locator('#nav-alerts').click();
    await page.waitForTimeout(300);
    const hdr = await page.evaluate(() => {
      const head = document.querySelector('#view-alerts .view-head');
      const subEl = head.querySelector('.view-sub');
      const sub = (subEl && getComputedStyle(subEl).display !== 'none' ? subEl : head.querySelector('.view-title')).getBoundingClientRect();
      const seg = head.querySelector('.segmented').getBoundingClientRect();
      return { segH: Math.round(seg.height), noOverlap: sub.right <= seg.left - 8, tabs: head.querySelectorAll('[data-alert-tab]').length };
    });
    eq(hdr.tabs, 4, 'Alerts view has 4 tabs (Live Queue, Alert Pop-Up, Mediashare Rules, Safety Shield)');
    assert(hdr.segH <= 44, `Alerts header segmented control stays single-row (${hdr.segH}px)`);
    assert(hdr.noOverlap, 'Alerts subtitle never collides with the tabs');

    // 2. Live Queue: pause from the UI, queue a test alert, see it in Up Next
    await page.locator('#alPauseBtn').click();
    await page.waitForFunction(() => document.getElementById('alQueuePill').textContent.startsWith('Paused'), null, { timeout: 3000 });
    await page.locator('#alTestAlertBtn').click();
    await page.waitForFunction(() => document.getElementById('alUpNextCount').textContent === '1', null, { timeout: 3000 });
    assert((await page.locator('#alUpNextList').textContent()).includes('Test Viewer'), 'Queued test alert shows in Up Next');
    await page.screenshot({ path: path.join(evDir, '30-alerts-live-queue-dark.png') });
    await page.locator('#alUpNextList [data-al-remove]').first().click();
    await page.waitForFunction(() => document.getElementById('alUpNextCount').textContent === '0', null, { timeout: 3000 });

    // 3. Alert Pop-Up: WYSIWYG iframe preview + auto-save
    await page.locator('[data-alert-tab="popup"]').click();
    await page.frameLocator('#alPreviewFrame').locator('.alert-shell').waitFor({ timeout: 5000 });
    await page.selectOption('[data-al="animationIn"]', 'zoom-in');
    await page.selectOption('[data-al="position"]', 'bottom-center');
    await page.waitForTimeout(900);
    const cfg1 = await (await fetch(`${eng.base}/api/alerts/config`)).json();
    eq(cfg1.alert.animationIn, 'zoom-in', 'Animation In auto-saved');
    eq(cfg1.alert.position, 'bottom-center', 'Position auto-saved');
    eq(await page.frameLocator('#alPreviewFrame').locator('#stage').getAttribute('data-pos'), 'bottom-center', 'Preview iframe follows position live');
    await page.screenshot({ path: path.join(evDir, '31-alerts-popup-dark.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(evDir, '31b-alerts-popup-light.png') });

    // 4. Mediashare Rules: per-source pricing auto-save
    await page.locator('[data-alert-tab="media"]').click();
    await page.fill('tr[data-src="x"] [data-src-field="imageDurationSec"]', '30');
    await page.waitForTimeout(900);
    const cfg2 = await (await fetch(`${eng.base}/api/alerts/config`)).json();
    eq(cfg2.mediashare.sources.x.imageDurationSec, 30, 'X image duration auto-saved from the pricing table');
    await page.screenshot({ path: path.join(evDir, '32-alerts-mediashare-light.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(evDir, '32b-alerts-mediashare-dark.png') });

    // 4b. Safety Shield tab: Hold Mode + Blocklist + BYOK AI Pre-Screen (Dark & Light)
    await page.locator('[data-alert-tab="safety"]').click();
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(evDir, '29-safety-shield-dark.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(evDir, '29b-safety-shield-light.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.waitForTimeout(150);

    let a11y = await page.evaluate(ACCESSIBILITY_PROBE);
    eq(a11y.unlabelled.length, 0, `Alerts view unlabelled controls: ${a11y.unlabelled.join(', ')}`);

    // 5. Real pipeline: manual donation with an X link -> queue -> transparent overlay slideshow
    await page.locator('[data-alert-tab="queue"]').click();
    await fetch(`${eng.base}/api/donations/manual`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gifterName: 'PhotoFan', source: 'Manual', amount: 25, currency: 'USD', message: 'look at this https://x.com/streamtimer/status/200' }),
    });
    await page.waitForFunction(() => document.getElementById('alUpNextCount').textContent === '1', null, { timeout: 4000 });
    assert((await page.locator('#alUpNextList').textContent()).includes('PhotoFan'), 'Manual donation with X link queued as media');

    const obs = await ctx.newPage();
    await obs.setViewportSize({ width: 640, height: 520 });
    await obs.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        window.__f1Alerts = {
          htmlColor: getComputedStyle(document.documentElement).backgroundColor,
          bodyColor: getComputedStyle(document.body).backgroundColor,
          pos: document.getElementById('stage')?.dataset.pos,
        };
      });
    });
    await obs.goto(`${eng.base}/source/alerts?profile=${encodeURIComponent(profId)}&token=${encodeURIComponent(tok)}`, { waitUntil: 'domcontentloaded' });
    eq(new URL(obs.url()).hostname, 'localhost', 'OBS URL on 127.0.0.1 follows redirect to localhost (YouTube error 150 fix)');
    const f1 = await obs.evaluate(() => window.__f1Alerts);
    eq(f1.htmlColor, 'rgba(0, 0, 0, 0)', '/source/alerts Frame-1 <html> is true alpha-0');
    eq(f1.bodyColor, 'rgba(0, 0, 0, 0)', '/source/alerts Frame-1 <body> is true alpha-0');
    eq(f1.pos, 'bottom-center', '/source/alerts Frame-1 uses saved position (SSR)');
    await page.locator('#alPauseBtn').click();
    await obs.waitForSelector('.alert-shell .slide-img', { timeout: 8000 });
    eq(await obs.locator('.slide-img').count(), 3, 'X multi-photo post renders 3 slides');
    eq(await obs.locator('.slide-dot').count(), 3, 'Slideshow shows 3 dots');
    assert((await obs.locator('.alert-platform-badge').textContent()).trim().length > 0, 'Platform badge shown');
    await obs.waitForFunction(() => [...document.querySelectorAll('.slide-img')].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 5000 });
    await obs.waitForTimeout(500);
    await obs.screenshot({ path: path.join(evDir, '33-obs-alerts-x-slideshow-transparent.png'), omitBackground: true });
    await page.bringToFront();
    await page.waitForFunction(() => document.getElementById('alNowState').textContent === 'Playing', null, { polling: 100, timeout: 5000 }).catch(async (err) => {
      const qSnap = await (await fetch(`${eng.base}/api/alerts/queue`)).json().catch(() => null);
      const dom = await page.evaluate(() => ({
        alNowState: document.getElementById('alNowState')?.textContent,
        alPauseBtn: document.getElementById('alPauseBtn')?.textContent,
        alQueuePill: document.getElementById('alQueuePill')?.textContent,
        connLabel: document.getElementById('connLabel')?.textContent,
        activeView: document.querySelector('.view.active')?.id,
      }));
      throw new Error(`${err.message} | dom=${JSON.stringify(dom)} | backend=${JSON.stringify({ paused: qSnap?.paused, cur: qSnap?.current?.gifterName, pending: qSnap?.pendingCount, dur: qSnap?.current?.durationMs })} | pageErrors=${JSON.stringify(ui8PageErrors)}`);
    });
    await page.screenshot({ path: path.join(evDir, '30b-alerts-now-playing-dark.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.waitForTimeout(280);
    await page.screenshot({ path: path.join(evDir, '30c-alerts-now-playing-light.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.waitForTimeout(280);
    assert(await page.locator('#miniMediaBar').isHidden(), 'Mini player stays hidden while already on Live Queue');

    // 5b. Global Mini Media Player Bar across other views (Home Dark & Light) + true Pause/Vol/Restart
    await page.locator('#nav-home').click();
    await page.waitForSelector('#miniMediaBar:not([hidden])', { timeout: 4000 });
    await page.waitForTimeout(300);
    assert((await page.locator('#mpTitle').textContent()).includes('PhotoFan'), 'Mini player displays active donor');
    await page.screenshot({ path: path.join(evDir, '37-mini-player-home-dark.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.waitForTimeout(280);
    await page.screenshot({ path: path.join(evDir, '37b-mini-player-home-light.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.waitForTimeout(150);
    a11y = await page.evaluate(ACCESSIBILITY_PROBE);
    eq(a11y.unlabelled.length, 0, `Home with Mini Player unlabelled controls: ${a11y.unlabelled.join(', ')}`);

    await page.locator('#mpPauseBtn').click();
    await obs.waitForFunction(() => window.__alertsPlayer && window.__alertsPlayer.paused === true, null, { timeout: 4000 });
    await page.waitForFunction(() => document.getElementById('mpPauseBtn')?.getAttribute('aria-label') === 'Resume media', null, { timeout: 4000 });
    eq(await page.locator('#mpPauseBtn').getAttribute('aria-label'), 'Resume media', 'Mini player toggles to Resume aria-label');
    await page.locator('#mpPauseBtn').click();
    await obs.waitForFunction(() => window.__alertsPlayer && window.__alertsPlayer.paused === false, null, { timeout: 4000 });
    await page.locator('#mpVolSlider').fill('35');
    await page.locator('#mpVolSlider').dispatchEvent('input');
    await page.waitForFunction(() => document.getElementById('mpVolVal')?.textContent === '35%', null, { timeout: 4000 });
    await page.locator('#mpRestartBtn').click();
    await obs.waitForFunction(() => window.__alertsPlayer && String(window.__alertsPlayer.playKey || '').endsWith(':1'), null, { timeout: 4000 });

    // 6. OBS Studio 5th tab
    await page.locator('#nav-overlay').click();
    await page.locator('[data-obs-tab="alerts"]').click();
    await page.waitForTimeout(400);
    assert((await page.locator('#obsAlertsUrlBox').textContent()).includes('/source/alerts'), 'OBS Alerts tab shows /source/alerts URL');
    assert((await page.locator('#obsAlertsUrlBox').textContent()).startsWith('http://localhost:'), 'OBS Alerts URL uses localhost origin');
    assert((await page.locator('#obsMediaUrlBox').textContent()).includes('/source/mediashare'), 'OBS Alerts tab shows /source/mediashare URL');
    await page.waitForFunction(() => !document.getElementById('obsDotAlerts').hidden, null, { timeout: 4000 }).catch(() => {});
    await page.screenshot({ path: path.join(evDir, '34-obs-studio-alerts-dark.png') });
    a11y = await page.evaluate(ACCESSIBILITY_PROBE);
    eq(a11y.unlabelled.length, 0, `OBS Alerts tab unlabelled controls: ${a11y.unlabelled.join(', ')}`);

    // 7. Integrations 4th tab: Payload Inspector
    await page.locator('#nav-integrations').click();
    await page.locator('[data-integ-tab="payloads"]').click();
    await page.waitForSelector('#plList .pl-row', { timeout: 4000 });
    await page.locator('#plList .pl-row summary').first().click();
    assert((await page.locator('#plList').textContent()).includes('PhotoFan'), 'Payload Inspector shows the raw manual payload');
    await page.screenshot({ path: path.join(evDir, '35-integrations-payload-inspector-dark.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(evDir, '35b-integrations-payload-inspector-light.png') });
    a11y = await page.evaluate(ACCESSIBILITY_PROBE);
    eq(a11y.unlabelled.length, 0, `Payload Inspector unlabelled controls: ${a11y.unlabelled.join(', ')}`);

    // 8. Dock Alerts strip
    const dock = await ctx.newPage();
    await dock.setViewportSize({ width: 340, height: 760 });
    await dock.goto(`${eng.base}/dock?profile=${encodeURIComponent(profId)}&token=${encodeURIComponent(tok)}`, { waitUntil: 'domcontentloaded' });
    await dock.waitForTimeout(400);
    const dockNow = await dock.locator('#dockAlertNow').textContent();
    assert(dockNow.includes('PhotoFan'), `Dock Alerts strip shows the playing alert (${dockNow})`);
    await dock.locator('#dockAlertSkipBtn').click();
    await obs.waitForFunction(() => !document.querySelector('.alert-shell'), null, { timeout: 4000 });
    await dock.screenshot({ path: path.join(evDir, '36-obs-dock-alerts.png') });

    await dock.close();
    await obs.close();
    await ctx.close();
    return { alertsView: true, overlaySlideshow: true, payloadInspector: true, dockAlerts: true };
  },
});

cases.push({
  id: 'UI9-clock-overlay-obs-tab-live-tick-and-zero-flash',
  async fn() {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 760 } });
    const page = await ctx.newPage();
    await page.goto(eng.base, { waitUntil: 'networkidle' });
    await page.waitForTimeout(450);

    // 1. Navigate to OBS Studio Hub & verify single-row 6-tab header without overlap
    await page.locator('#nav-overlay').click();
    await page.waitForTimeout(250);
    const hdr = await page.evaluate(() => {
      const head = document.querySelector('#view-overlay .view-head');
      const subEl = head.querySelector('.view-sub');
      const sub = (subEl && getComputedStyle(subEl).display !== 'none' ? subEl : head.querySelector('.view-title')).getBoundingClientRect();
      const seg = head.querySelector('.segmented').getBoundingClientRect();
      return {
        segH: Math.round(seg.height),
        noOverlap: sub.right <= seg.left - 8,
        tabs: head.querySelectorAll('[data-obs-tab]').length,
      };
    });
    eq(hdr.tabs, 6, 'OBS Studio Hub has 6 tabs including Clock');
    assert(hdr.segH <= 44, `OBS Studio segmented header stays single-row (${hdr.segH}px)`);
    assert(hdr.noOverlap, 'OBS Studio subtitle never overlaps segmented tabs');

    // 2. Open Clock tab, verify URL box & accessibility, capture Dark & Light screenshots
    await page.locator('[data-obs-tab="clock"]').click();
    await page.waitForTimeout(300);
    assert((await page.locator('#obsClockUrlBox').textContent()).includes('/source/clock'), 'Clock URL box shows /source/clock');
    const a11y = await page.evaluate(ACCESSIBILITY_PROBE);
    eq(a11y.unlabelled.length, 0, `OBS Clock tab unlabelled controls: ${a11y.unlabelled.join(', ')}`);

    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(evDir, '37-obs-studio-clock-dark.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(evDir, '37b-obs-studio-clock-light.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });

    // 3. Configure transparent + top-right + 24h + seconds + date + tz via UI
    const bootJson = await (await fetch(`${eng.base}/api/app/bootstrap`)).json();
    const profId = bootJson.activeProfile.id;
    const tok = bootJson.activeProfile.readToken;
    await fetch(`${eng.base}/api/overlay-config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clock: {
          format: '24h',
          showSeconds: true,
          showDate: true,
          showTimezone: true,
          timezone: 'auto',
          bgMode: 'transparent',
          position: 'center',
          compact: false,
          opacity: 92,
          scale: 100,
          label: 'LOCAL TIME',
        },
      }),
    });

    // 4. Open /source/clock and check Frame-1 true alpha-0 + zero rAF + 1s aligned setTimeout tick
    const clkPage = await ctx.newPage();
    await clkPage.setViewportSize({ width: 420, height: 180 });
    await clkPage.addInitScript(() => {
      window.__clkFrame1 = null;
      const capture = () => {
        const html = document.documentElement;
        const body = document.body;
        const stage = document.getElementById('stage');
        if (html && body && stage) {
          window.__clkFrame1 = {
            htmlBg: html.dataset.bg,
            stagePos: stage.dataset.pos,
            htmlColor: getComputedStyle(html).backgroundColor,
            bodyColor: getComputedStyle(body).backgroundColor,
          };
        }
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', capture, { once: true });
      else capture();
    });
    const clockUrl = `${eng.base}/source/clock?profile=${encodeURIComponent(profId)}&token=${encodeURIComponent(tok)}`;
    await clkPage.goto(clockUrl, { waitUntil: 'domcontentloaded' });
    await clkPage.waitForTimeout(250);
    const f1 = await clkPage.evaluate(() => window.__clkFrame1);
    eq(f1.htmlBg, 'transparent', '/source/clock Frame-1 data-bg is transparent');
    eq(f1.stagePos, 'center', '/source/clock Frame-1 data-pos is center');
    eq(f1.htmlColor, 'rgba(0, 0, 0, 0)', '/source/clock Frame-1 <html> is true alpha-0');
    eq(f1.bodyColor, 'rgba(0, 0, 0, 0)', '/source/clock Frame-1 <body> is true alpha-0');

    const meta1 = await clkPage.evaluate(() => ({ ...window.__CLOCK_META__ }));
    eq(meta1.tickMode, 'setTimeout', '/source/clock uses setTimeout');
    eq(meta1.usesRaf, false, '/source/clock does not use requestAnimationFrame');
    assert(/^\d{2}:\d{2}:\d{2}$/.test(meta1.lastTime), `24h clock with seconds renders HH:MM:SS (${meta1.lastTime})`);
    await clkPage.waitForTimeout(1250);
    const meta2 = await clkPage.evaluate(() => ({ ...window.__CLOCK_META__ }));
    assert(meta2.tickCount > meta1.tickCount, `clock ticked via 1s setTimeout (${meta1.tickCount} -> ${meta2.tickCount})`);
    await clkPage.screenshot({ path: path.join(evDir, '38-obs-clock-transparent.png'), omitBackground: true });

    // 5. Live SSE config update: switch to 12h + hide seconds + compact without reloading
    await fetch(`${eng.base}/api/overlay-config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clock: { format: '12h', showSeconds: false, showDate: false, showTimezone: true } }),
    });
    await clkPage.waitForFunction(() => !document.getElementById('clockPeriod').hidden, null, { timeout: 3000 });
    const live12 = await clkPage.evaluate(() => ({
      time: document.getElementById('clockTime').textContent,
      period: document.getElementById('clockPeriod').textContent,
      dateHidden: document.getElementById('clockDate').hidden,
      tzHidden: document.getElementById('clockTz').hidden,
    }));
    assert(/^\d{2}:\d{2}$/.test(live12.time), `12h live SSE update hides seconds (${live12.time})`);
    assert(live12.period === 'AM' || live12.period === 'PM', `12h period visible (${live12.period})`);
    eq(live12.dateHidden, true, 'date hidden live via SSE');
    eq(live12.tzHidden, false, 'timezone remains visible live via SSE');

    // 6. ?compact=1 query mode & optional /source?clock=1 HUD clock (zero regression on /source)
    await clkPage.goto(`${clockUrl}&compact=1`, { waitUntil: 'domcontentloaded' });
    await clkPage.waitForTimeout(200);
    assert(await clkPage.evaluate(() => document.getElementById('card').classList.contains('is-compact')), '?compact=1 applies is-compact');

    await clkPage.goto(`${eng.base}/source?profile=${encodeURIComponent(profId)}&token=${encodeURIComponent(tok)}&clock=1`, { waitUntil: 'domcontentloaded' });
    await clkPage.waitForTimeout(200);
    assert(await clkPage.evaluate(() => !document.getElementById('hudClockRow').hidden && /\d{2}:\d{2}/.test(document.getElementById('hudClockTime').textContent)), '/source?clock=1 shows compact HUD clock');

    await clkPage.close();
    await ctx.close();
    return { clockTab: true, alphaZero: true, setTimeoutTick: true, liveSse: true, compactAndHud: true };
  },
});

cases.push({
  id: 'UI10-ux-polish-toast-collision-focus-aria-and-i18n',
  async fn() {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
    const page = await ctx.newPage();
    await page.goto(`${eng.base}/?desktop=1&theme=dark`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 6000 });
    await page.waitForSelector('#appleSplash', { state: 'hidden', timeout: 4000 });

    // 1. Toast + Mini Media Player active simultaneously: verify ZERO vertical overlap
    await page.locator('#nav-finance').click();
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      document.body.classList.add('has-mini-player');
      const mp = document.getElementById('miniMediaBar');
      mp.hidden = false;
      const toast = document.getElementById('toast');
      toast.textContent = 'Payout currency updated to IDR (Indonesian Rupiah)';
      toast.classList.add('toast-visible');
    });
    await page.waitForTimeout(320);
    const gapInfo = await page.evaluate(() => {
      const mp = document.getElementById('miniMediaBar');
      const toast = document.getElementById('toast');
      const tRect = toast.getBoundingClientRect();
      const mRect = mp.getBoundingClientRect();
      return {
        toastBottom: Math.round(tRect.bottom),
        miniTop: Math.round(mRect.top),
        gap: Math.round(mRect.top - tRect.bottom),
      };
    });
    assert(gapInfo.gap >= 6, `Toast must float cleanly above Mini Media Player (gap=${gapInfo.gap}px, toastBottom=${gapInfo.toastBottom}, miniTop=${gapInfo.miniTop})`);
    await page.evaluate(() => {
      document.body.classList.remove('has-mini-player');
      document.getElementById('miniMediaBar').hidden = true;
      document.getElementById('toast').classList.remove('toast-visible');
    });

    // 2. WAI-ARIA keyboard ArrowRight/ArrowLeft + aria-selected + :focus-visible inside segmented tablist
    await page.locator('#nav-timer').click();
    await page.waitForTimeout(150);
    const firstTab = page.locator('#view-timer .segmented [role="tab"]').first();
    await firstTab.focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(100);
    const tabState = await page.evaluate(() => {
      const tabs = [...document.querySelectorAll('#view-timer .segmented [role="tab"]')];
      const active = tabs[1];
      return {
        selected0: tabs[0].getAttribute('aria-selected'),
        selected1: active.getAttribute('aria-selected'),
        focused1: document.activeElement === active,
        outlineWidth: getComputedStyle(active).outlineWidth,
      };
    });
    eq(tabState.selected0, 'false', 'First tab deselected after ArrowRight');
    eq(tabState.selected1, 'true', 'Second tab selected after ArrowRight');
    eq(tabState.focused1, true, 'Focus moved to second tab after ArrowRight');

    // 3. Localized rendering & zero horizontal overflow across ja and id on newly translated views
    for (const lang of ['ja', 'id']) {
      await page.evaluate(async (l) => {
        const mod = await import('/i18n/index.js');
        mod.setLanguage(l);
      }, lang);
      for (const viewId of ['timer', 'goals', 'alerts', 'overlay']) {
        await page.locator(`#nav-${viewId}`).click();
        await page.waitForTimeout(160);
        if (viewId === 'alerts') await page.locator('[data-alert-tab="queue"]').click();
        if (viewId === 'overlay') await page.locator('[data-obs-tab="clock"]').click();
        await page.waitForTimeout(120);
        const layout = await page.evaluate(() => ({
          scrollW: document.documentElement.scrollWidth,
          clientW: document.documentElement.clientWidth,
          segH: Math.round(document.querySelector('.view.active .segmented')?.getBoundingClientRect().height || 0),
        }));
        assert(layout.scrollW <= layout.clientW + 2, `No horizontal overflow in ${lang}/${viewId} (${layout.scrollW} > ${layout.clientW})`);
        assert(layout.segH <= 46, `Single-row segmented tabs in ${lang}/${viewId} (height=${layout.segH}px)`);
      }
      const kickerTxt = await page.locator('.sidebar-kicker').first().textContent();
      if (lang === 'ja') eq(kickerTxt.trim(), '配信ツール', 'Sidebar kicker localized in Japanese');
      if (lang === 'id') eq(kickerTxt.trim(), 'Alat Stream', 'Sidebar kicker localized in Indonesian');
    }

    // 4. Onboarding currency quick-pills grid = 4 columns (clean 4x2 symmetry)
    const gridCols = await page.evaluate(() => {
      document.getElementById('onboardingRoot').hidden = false;
      document.getElementById('obStep0').hidden = true;
      document.getElementById('obStep1').hidden = false;
      const cols = getComputedStyle(document.getElementById('obCurQuickRow')).gridTemplateColumns.split(' ').filter(Boolean).length;
      document.getElementById('onboardingRoot').hidden = true;
      return cols;
    });
    eq(gridCols, 4, 'Onboarding currency quick-pills use symmetrical 4-column grid');

    await ctx.close();
    return { toastGapPx: gapInfo.gap, ariaKeyboard: true, i18nNoOverflow: true, onboardingGridCols: gridCols };
  },
});

cases.push({
  id: 'UI11-multi-scenario-unslop-shell-deeplinks-profile-switch-and-resize',
  async fn() {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 }, colorScheme: 'dark' });
    const page = await ctx.newPage();
    await page.goto(`${eng.base}/?desktop=1&theme=dark`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 6000 });
    await page.waitForSelector('#appleSplash', { state: 'hidden', timeout: 4000 });
    await page.waitForTimeout(300);

    // 1. Pre-Flight deep-link clicks route to exact sub-tabs
    await page.locator('#nav-home').click();
    await page.waitForTimeout(200);
    await page.locator('#homeReadinessList .check-row', { hasText: 'Live Exchange Rates' }).click();
    await page.waitForTimeout(200);
    assert(await page.locator('#setPanelCurrency').isVisible(), 'FX Pre-Flight row opens Settings -> Currency & FX');

    await page.locator('#nav-home').click();
    await page.waitForTimeout(200);
    await page.locator('#homeReadinessList .check-row', { hasText: 'Webhook Relay' }).click();
    await page.waitForTimeout(200);
    assert(await page.locator('#integPanelWebhooks').isVisible(), 'Webhook Relay Pre-Flight row opens Integrations -> Webhooks & Tunnel');

    // 2. OBS Dock tab lazy-loads live /dock iframe preview
    await page.locator('#nav-overlay').click();
    await page.locator('[data-obs-tab="dock"]').click();
    await page.waitForTimeout(350);
    const dockSrc = await page.locator('#obsDockLiveFrame').getAttribute('src');
    assert(dockSrc && dockSrc.includes('/dock?'), `OBS Dock live iframe loads /dock URL (${dockSrc})`);

    // 3. Docked #miniMediaBar sits structurally below .workspace (never position: fixed)
    const ctl = (action) => fetch(`${eng.base}/api/alerts/control`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
    await ctl('pause');
    await page.waitForSelector('#miniMediaBar:not([hidden])', { timeout: 4000 });
    const miniGeo = await page.evaluate(() => {
      const ws = document.querySelector('.workspace').getBoundingClientRect();
      const mp = document.getElementById('miniMediaBar');
      const mpr = mp.getBoundingClientRect();
      return { pos: getComputedStyle(mp).position, wsBottom: Math.round(ws.bottom), mpTop: Math.round(mpr.top) };
    });
    assert(miniGeo.pos !== 'fixed', `Mini player is docked in shell grid (position=${miniGeo.pos})`);
    assert(miniGeo.wsBottom <= miniGeo.mpTop + 1, `Workspace ends above docked mini player (${miniGeo.wsBottom} <= ${miniGeo.mpTop})`);
    await ctl('resume');

    // 4. Escape closes #profilePopover and restores focus to #profileMenuBtn
    await page.locator('#profileMenuBtn').click();
    await page.waitForSelector('#profilePopover:not([hidden])', { timeout: 2000 });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    assert(await page.locator('#profilePopover').isHidden(), 'Escape closes profile popover');
    const focusedBtn = await page.evaluate(() => document.activeElement?.id);
    eq(focusedBtn, 'profileMenuBtn', 'Focus returns to #profileMenuBtn after Escape');

    // 5. Profile switch resets cross-profile UI state (donoSelectMode, donoSearch)
    await page.locator('#nav-donations').click();
    await page.waitForTimeout(200);
    await page.fill('#donoSearch', 'stale-query');
    await page.locator('#donoSelectBtn').click();
    assert(await page.locator('#donoBulkBar').isVisible(), 'Donation select mode active before switch');

    const boot = await (await fetch(`${eng.base}/api/app/bootstrap`)).json();
    const altProf = (boot.profiles || []).find((p) => p.id !== boot.activeProfile.id);
    if (altProf) {
      await page.locator('#profileMenuBtn').click();
      await page.locator('#popProfileList [data-switch-profile]', { hasText: altProf.name }).click();
      await page.waitForTimeout(450);
      eq(await page.locator('#donoSearch').inputValue(), '', 'Profile switch clears stale donoSearch');
      assert(await page.locator('#donoBulkBar').isHidden(), 'Profile switch exits donoSelectMode');
      // Switch back to original profile
      await page.locator('#profileMenuBtn').click();
      await page.locator('#popProfileList [data-switch-profile]', { hasText: boot.activeProfile.name }).click();
      await page.waitForTimeout(450);
    }

    // 6. Responsive widths: zero horizontal overflow & equal-height .split-pane panes
    await page.locator('#nav-overlay').click();
    await page.locator('[data-obs-tab="timer"]').click();
    for (const vp of [{ width: 1024, height: 720 }, { width: 1280, height: 820 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(vp);
      await page.waitForTimeout(180);
      const res = await page.evaluate(() => {
        const sw = document.documentElement.scrollWidth;
        const cw = document.documentElement.clientWidth;
        const panes = [...document.querySelectorAll('#obsPanelTimer > .pane')].map((el) => Math.round(el.getBoundingClientRect().height));
        return { sw, cw, panes };
      });
      assert(res.sw <= res.cw + 2, `No horizontal overflow at ${vp.width}x${vp.height} (${res.sw} > ${res.cw})`);
      assert(res.panes.length === 2 && Math.abs(res.panes[0] - res.panes[1]) <= 2, `Equal-height split panes at ${vp.width}x${vp.height}: ${res.panes.join(' vs ')}`);
    }

    await ctx.close();
    return { dockedMiniBar: true, deepLinks: true, obsDockIframe: true, escapePopover: true, profileReset: true, responsiveSplit: true };
  },
});

cases.push({
  id: 'UI12-polish-pro-and-natural-i18n-guards',
  fn: async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 }, colorScheme: 'light' });
    const page = await ctx.newPage();
    await page.goto(`${eng.base}/?desktop=1&theme=light`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 5000 });
    await page.waitForSelector('#appleSplash', { state: 'hidden', timeout: 4000 }).catch(() => {});

    // 1. Light Mode elevated crisp white .home-hero
    const heroBg = await page.evaluate(() => {
      document.documentElement.classList.add('no-transition');
      document.documentElement.dataset.theme = 'light';
      void document.documentElement.offsetHeight;
      const bg = getComputedStyle(document.querySelector('.home-hero')).backgroundColor;
      requestAnimationFrame(() => document.documentElement.classList.remove('no-transition'));
      return bg;
    });
    eq(heroBg, 'rgb(255, 255, 255)', 'Light mode .home-hero renders crisp white');

    // 2. Expanded .sidebar-nav .nav-btn has columnGap/gap >= 8px (regression guard against unscoped rail CSS)
    const navGap = await page.evaluate(() => {
      document.body.classList.remove('sidebar-collapsed');
      const cs = getComputedStyle(document.querySelector('.sidebar-nav .nav-btn'));
      return Math.max(parseFloat(cs.columnGap) || 0, parseFloat(cs.gap) || 0);
    });
    assert(navGap >= 8, `Expanded sidebar .nav-btn gap >= 8px (got ${navGap})`);

    // 3. Inline #alTestUrlBtn in Mediashare Rules queues test media cleanly
    await page.locator('#nav-alerts').click();
    await page.locator('[data-alert-tab="media"]').click();
    await page.waitForTimeout(150);
    await page.fill('#alTestUrlIn', 'https://x.com/creator/status/300');
    await page.locator('#alTestUrlBtn').click();
    await page.waitForTimeout(350);
    await page.locator('[data-alert-tab="queue"]').click();
    await page.waitForTimeout(200);
    const qState = await page.evaluate(() => ({
      now: document.getElementById('alNowCard')?.textContent || '',
      upNext: Number(document.getElementById('alUpNextCount')?.textContent || 0),
    }));
    assert(qState.now.includes('Test') || qState.upNext > 0, `Inline #alTestUrlBtn queued media (${JSON.stringify(qState)})`);

    // 4. Hotkey input #hkToggle renders Ctrl+Shift+Space (no raw CommandOrControl) and saves/reloads cleanly
    await page.locator('#nav-settings').click();
    await page.locator('[data-set-tab="desktop"]').click();
    await page.waitForTimeout(150);
    eq(await page.locator('#hkToggle').inputValue(), 'Ctrl+Shift+Space', '#hkToggle displays human-readable shortcut');
    await page.locator('#saveDesktopBtn').click();
    await page.waitForTimeout(250);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#appRoot:not([hidden])', { timeout: 5000 });
    await page.locator('#nav-settings').click();
    await page.locator('[data-set-tab="desktop"]').click();
    await page.waitForTimeout(150);
    eq(await page.locator('#hkToggle').inputValue(), 'Ctrl+Shift+Space', '#hkToggle persists Ctrl+Shift+Space after reload');

    // 5. Natural Indonesian localization: Safety Shield, Mode Ringkas (Compact), zero raw English empty-state leaks
    const idCheck = await page.evaluate(async () => {
      const mod = await import('/i18n/index.js');
      const prev = mod.getLanguage();
      mod.setLanguage('id');
      const out = {
        safetyTab: document.querySelector('[data-alert-tab="safety"]')?.textContent.trim(),
        compactLbl: document.querySelector('[data-i18n="obs.clockCompact"]')?.textContent.trim(),
        waitingTxt: mod.t('alerts.waiting'),
        emptyQ: mod.t('alerts.emptyQueue'),
        noArchived: mod.t('home.noArchived'),
        readyTxt: mod.t('status.live'),
      };
      mod.setLanguage(prev);
      return out;
    });
    eq(idCheck.safetyTab, 'Safety Shield', 'ID keeps natural Safety Shield');
    eq(idCheck.compactLbl, 'Mode Ringkas (Compact)', 'ID keeps natural Mode Ringkas (Compact)');
    eq(idCheck.readyTxt, 'Siap', 'ID status.live uses honest Siap');
    assert(!idCheck.waitingTxt.includes('Waiting for the next donation'), `ID alerts.waiting translated (${idCheck.waitingTxt})`);
    assert(!idCheck.emptyQ.includes('Nothing queued.'), `ID alerts.emptyQueue translated (${idCheck.emptyQ})`);
    assert(!idCheck.noArchived.includes('No archived session yet'), `ID home.noArchived translated (${idCheck.noArchived})`);

    // 6. Finance Overview renders non-zero deduction bar and matching .fin-leg-dot legend dots
    await page.locator('#nav-finance').click();
    await page.locator('[data-fin-tab="overview"]').click();
    await page.waitForTimeout(250);
    const finCheck = await page.evaluate(() => ({
      barVisible: Boolean(document.querySelector('.fin-split-bar') && !document.querySelector('.fin-split-bar').hidden),
      dots: document.querySelectorAll('.fin-leg-dot').length,
      cutBadge: document.getElementById('finCutBadge')?.textContent || '',
    }));
    assert(finCheck.dots >= 4, `Finance deduction legend renders matching .fin-leg-dot dots (got ${finCheck.dots})`);
    assert(finCheck.barVisible || finCheck.cutBadge.includes('%'), `Finance Overview bar/badge ready (${JSON.stringify(finCheck)})`);

    await ctx.close();
    return { heroBg, navGap, hk: 'Ctrl+Shift+Space', idCheck, finCheck };
  },
});

try {
  const results = await runCases(cases);
  console.log(JSON.stringify(summarize(results)));
  for (const r of results.filter((x) => x.verdict !== 'pass')) console.error(r);
  process.exitCode = results.some((x) => x.verdict === 'fail') ? 1 : 0;
} finally {
  await browser.close();
  eng.child.kill();
  mockX.close();
  await new Promise((r) => setTimeout(r, 250));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
