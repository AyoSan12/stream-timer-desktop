// End-to-end SQLite WAL Engine + Multi-Profile + Dynamic Base Currency + Global
// Webhooks + Finance Sessions + .stbackup Export/Import verification.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createProfileStore } from '../engine/profiles.js';
import { createAlertsQueue } from '../engine/alerts-queue.js';
import { deriveRelayCredentials } from '../engine/tunnel.js';
import { assert, eq, runCases, summarize } from './harness.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-timer-desktop-test-'));

// Mock X / CDN host for E11 (FxTwitter + VxTwitter JSON, photos and an MP4 clip).
const mockX = http.createServer((rq, rs) => {
  const base = `http://127.0.0.1:${mockX.address().port}`;
  const json = (code, body) => { rs.writeHead(code, { 'content-type': 'application/json' }); rs.end(JSON.stringify(body)); };
  const m = /^\/(fx|vx|syn)\/[^/]+\/status\/(\d+)/.exec(rq.url) || /^\/(syn)\/tweet-result\?id=(\d+)/.exec(rq.url);
  if (rq.url.startsWith('/media/')) {
    const isVid = rq.url.endsWith('.mp4');
    const body = Buffer.alloc(isVid ? 65536 : 2048, isVid ? 7 : 9);
    rs.writeHead(200, { 'content-type': isVid ? 'video/mp4' : 'image/jpeg', 'content-length': body.length });
    return rs.end(body);
  }
  if (!m) return json(404, { code: 404 });
  const [, layer, id] = m;
  const photo = (n) => ({ type: 'photo', url: `${base}/media/p${id}-${n}.jpg` });
  if (layer === 'fx') {
    if (id === '100') return json(200, { code: 200, tweet: { text: 'clip', possibly_sensitive: false, author: { screen_name: 'mockvid' }, media: { all: [{ type: 'video', url: `${base}/media/clip.mp4`, width: 1280, height: 720, duration: 30, thumbnail_url: '', variants: [{ url: `${base}/media/clip.mp4`, bitrate: 2000000, content_type: 'video/mp4' }] }] } } });
    if (id === '200') return json(200, { code: 200, tweet: { text: 'three', possibly_sensitive: false, author: { screen_name: 'mockpics' }, media: { all: [photo(1), photo(2), photo(3)] } } });
    if (id === '300') return json(200, { code: 200, tweet: { text: 'nsfw', possibly_sensitive: true, author: { screen_name: 'nsfw' }, media: { all: [photo(1)] } } });
    return json(500, { code: 500 });
  }
  if (layer === 'vx' && id === '400') {
    return json(200, { possibly_sensitive: false, user_screen_name: 'vxmock', text: 'fallback', media_extended: [{ type: 'image', url: `${base}/media/v1.jpg` }, { type: 'image', url: `${base}/media/v2.jpg` }] });
  }
  return json(404, { code: 404 });
});
await new Promise((r) => mockX.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mockX.address().port}`;

async function startEngine(extraEnv = {}, customDir = tmpDir) {
  const child = spawn(process.execPath, ['engine/main.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: '0',
      STREAM_TIMER_DATA_DIR: customDir,
      FX_AUTO_FETCH: '0',
      STREAM_TIMER_DISABLE_RELAY: '1',
      STREAM_TIMER_FXTWITTER_BASE: `${mockBase}/fx`,
      STREAM_TIMER_VXTWITTER_BASE: `${mockBase}/vx`,
      STREAM_TIMER_SYNDICATION_BASE: `${mockBase}/syn`,
      STREAM_TIMER_MEDIA_ALLOW_LOOPBACK: '1',
      STREAM_TIMER_YTDLP_PATH: 'none',
      STREAM_TIMER_YT_OEMBED: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const port = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('engine startup timeout')), 8000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.event === 'listen' && obj.port) {
            clearTimeout(timer);
            resolve(obj.port);
            return;
          }
        } catch { /* wait */ }
      }
    });
    child.stderr.on('data', (c) => process.stderr.write(c));
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`engine exited early: ${code}`)); });
  });

  return { child, port, base: `http://127.0.0.1:${port}` };
}

async function req(base, p, { method = 'GET', body = null, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== null) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${base}${p}`, init);
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, data };
}

const eng = await startEngine();
const cases = [];

cases.push({
  id: 'E1-fresh-install-requires-onboarding',
  async fn() {
    const boot = await req(eng.base, '/api/app/bootstrap');
    eq(boot.status, 200, 'bootstrap returns 200');
    eq(boot.data.needsOnboarding, true, 'fresh app requires onboarding');
    eq(boot.data.profiles.length, 0, 'zero profiles on first launch');
    assert(boot.data.platforms.length >= 15, 'returns full global donation platform catalog');
    return { platforms: boot.data.platforms.length };
  },
});

let profUsdId = null;
let profJpyId = null;

cases.push({
  id: 'E2-create-multi-profiles-with-different-languages-and-currencies',
  async fn() {
    // Profile 1: English / USD / YouTube + Twitch / Streamlabs + Ko-fi + Chzzk
    const p1 = await req(eng.base, '/api/profiles', {
      method: 'POST',
      body: {
        name: 'Global Main',
        language: 'en',
        baseCurrency: 'USD',
        streamPlatforms: ['youtube', 'twitch'],
        donationPlatforms: ['streamlabs', 'streamelements', 'kofi', 'chzzk'],
        twitchSplitCutPct: 30,
      },
    });
    eq(p1.status, 200, 'USD profile created');
    profUsdId = p1.data.profile.id;
    eq(p1.data.app.needsOnboarding, false, 'onboarding complete');

    // Add timer + manual USD Super Chat + Ko-fi webhook test
    await req(eng.base, '/api/command', { method: 'POST', body: { type: 'set', amountMs: 600_000 } });
    await req(eng.base, '/api/command', { method: 'POST', body: { type: 'resume' } });
    const sc = await req(eng.base, '/api/donations/manual', {
      method: 'POST',
      body: { provider: 'SuperChat', txType: 'yt_superchat', gifterName: 'Alice', amount: 20, currency: 'USD', message: 'Hello!' },
    });
    eq(sc.status, 200, 'USD Super Chat recorded');
    eq(sc.data.grossAmount, 20, 'gross = $20');
    eq(sc.data.creditMs, 3_600_000, '$20 hits $10 USD tier (1h)');

    const kofi = await req(eng.base, '/api/webhooks/test', {
      method: 'POST',
      body: { provider: 'kofi', gifterName: 'Bob', amount: 15, currency: 'USD' },
    });
    eq(kofi.status, 200, 'Ko-fi webhook test succeeded');

    // Profile 2: Japanese / JPY / YouTube / Streamlabs + Doneru
    const p2 = await req(eng.base, '/api/profiles', {
      method: 'POST',
      body: {
        name: 'JP VTuber',
        language: 'ja',
        baseCurrency: 'JPY',
        streamPlatforms: ['youtube'],
        donationPlatforms: ['streamlabs', 'doneru'],
      },
    });
    eq(p2.status, 200, 'JPY profile created');
    profJpyId = p2.data.profile.id;

    // Verify complete isolation: JPY profile has 0 donations & paused 0ms timer!
    const jpyHist = await req(eng.base, '/api/donations');
    eq(jpyHist.data.baseCurrency, 'JPY', 'active profile is JPY');
    eq(jpyHist.data.donations.length, 0, 'JPY profile isolated with 0 donations');

    // Switch back to USD profile -> verify its 2 donations & running timer are intact!
    const sw = await req(eng.base, '/api/profiles/switch', { method: 'POST', body: { profileId: profUsdId } });
    eq(sw.status, 200, 'switched back to USD profile');
    const usdHist = await req(eng.base, '/api/donations');
    eq(usdHist.data.donations.length, 2, 'USD profile retains both donations');
    return { profUsdId, profJpyId };
  },
});

cases.push({
  id: 'E3-finance-non-destructive-reset-exports-and-home-cockpit',
  async fn() {
    // Check Home Cockpit summary
    const home = await req(eng.base, '/api/home');
    eq(home.status, 200, 'Home API returns 200');
    eq(home.data.activeIncome.grossAmount, 35, 'Active cycle gross = $35');
    eq(home.data.recentDonations.length, 2, 'Home lists 2 recent donations');

    // Non-destructive Finance Reset
    const rst = await req(eng.base, '/api/finance/sessions/reset', {
      method: 'POST',
      body: { closingLabel: 'Stream Day 1', nextLabel: 'Stream Day 2' },
    });
    eq(rst.status, 200, 'finance session reset succeeded');

    const curFin = await req(eng.base, '/api/finance/report?session=current');
    eq(curFin.data.summary.grossAmount, 0, 'Day 2 starts at $0');
    const day1Fin = await req(eng.base, '/api/finance/report?session=session-1');
    eq(day1Fin.data.summary.grossAmount, 35, 'Day 1 preserves all $35');

    // Verify all 5 export formats over HTTP
    for (const fmt of ['xlsx', 'csv', 'json', 'md', 'html']) {
      const exp = await req(eng.base, `/api/finance/export?session=all&format=${fmt}`);
      eq(exp.status, 200, `export ${fmt} returns 200`);
    }
    return { day1Net: day1Fin.data.summary.netAmount };
  },
});

cases.push({
  id: 'E4-profile-backup-import-and-delete',
  async fn() {
    // Export .stbackup for USD profile
    const bak = await req(eng.base, `/api/profiles/${profUsdId}/backup`);
    eq(bak.status, 200, 'backup downloaded');
    eq(bak.data.format, 'stream-timer-backup-v1', 'valid backup bundle format');
    eq(bak.data.tables.donation_event.length, 2, 'backup includes all 2 donation events');

    // Import as a fresh 3rd profile
    const imp = await req(eng.base, '/api/profiles/import', { method: 'POST', body: bak.data });
    eq(imp.status, 200, 'backup imported as new profile');
    const impHist = await req(eng.base, '/api/donations');
    eq(impHist.data.donations.length, 2, 'imported profile restored all 2 donations');

    // Delete imported profile cleanly
    const del = await req(eng.base, `/api/profiles/${imp.data.profile.id}`, { method: 'DELETE' });
    eq(del.status, 200, 'deleted imported profile');
    eq(del.data.app.profiles.length, 2, '2 original profiles remain');
    return { backupTx: 2, remainingProfiles: 2 };
  },
});

cases.push({
  id: 'E5-desktop-hotkey-and-tray-commands',
  async fn() {
    const add1 = await req(eng.base, '/api/command', { method: 'POST', body: { type: 'add', amountMs: 60000 } });
    eq(add1.status, 200, 'hotkey add +1m succeeded');
    const t1 = await req(eng.base, '/api/command/toggle', { method: 'POST', body: {} });
    eq(t1.status, 200, 'hotkey toggle 1 succeeded');
    const firstState = t1.data.state;
    const t2 = await req(eng.base, '/api/command/toggle', { method: 'POST', body: {} });
    eq(t2.status, 200, 'hotkey toggle 2 succeeded');
    assert(t2.data.state !== firstState, `state toggled (${firstState} -> ${t2.data.state})`);
    return { firstState, secondState: t2.data.state };
  },
});

cases.push({
  id: 'E6-builtin-software-updater-sha256-and-preupdate-backup',
  async fn() {
    // Stage a mock new binary + valid latest.json manifest in tmpDir
    const fakeBinPath = path.join(tmpDir, 'StreamTimer-v9.9.0-mock.exe');
    const fakeBytes = Buffer.from('MZ-STREAM-TIMER-MOCK-V9.9.0-BINARY');
    fs.writeFileSync(fakeBinPath, fakeBytes);
    const sha256 = crypto.createHash('sha256').update(fakeBytes).digest('hex');

    const manifestPath = path.join(tmpDir, 'latest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({
      version: '9.9.0',
      publishedAt: '2026-11-23T00:00:00Z',
      notes: 'Unified Apple toolbar & 15 audited donation platforms.',
      windows: { url: pathToFileURL(fakeBinPath).href, sha256 },
    }));

    const chk = await req(eng.base, '/api/updates/check', {
      method: 'POST',
      body: { feedUrl: pathToFileURL(manifestPath).href },
    });
    eq(chk.status, 200, 'update check returned 200');
    eq(chk.data.updates.status, 'update_available', 'detected newer semver v9.9.0');
    eq(chk.data.updates.latestVersion, '9.9.0', 'latestVersion = 9.9.0');

    // Download & stage (verifies SHA-256 + creates automatic pre-update .stbackup!)
    const dl = await req(eng.base, '/api/updates/download', { method: 'POST', body: {} });
    eq(dl.status, 200, 'verified update staged successfully');
    eq(dl.data.status.status, 'ready_to_install', 'status = ready_to_install');
    assert(fs.existsSync(dl.data.status.stagedPath), 'staged binary file exists on disk');
    assert(fs.existsSync(dl.data.status.backupDir), 'automatic pre-update backup folder created');
    const bakFiles = fs.readdirSync(dl.data.status.backupDir).filter((f) => f.endsWith('.stbackup'));
    assert(bakFiles.length >= 2, `auto-backed up all ${bakFiles.length} profiles before update`);

    // Verify tampered SHA-256 is strictly rejected!
    fs.writeFileSync(manifestPath, JSON.stringify({
      version: '9.9.1',
      windows: { url: pathToFileURL(fakeBinPath).href, sha256: '0'.repeat(64) },
    }));
    await req(eng.base, '/api/updates/check', { method: 'POST', body: { feedUrl: pathToFileURL(manifestPath).href } });
    const badDl = await req(eng.base, '/api/updates/download', { method: 'POST', body: {} });
    eq(badDl.status, 400, 'tampered SHA-256 update strictly rejected (400)');
    return { staged: true, autoBackedUpProfiles: bakFiles.length };
  },
});

cases.push({
  id: 'E7-youtube-unmatched-discovery-and-1click-retroactive-resolve',
  async fn() {
    // Create an isolated IDR profile for clean YouTube Membership simulations
    const pRes = await req(eng.base, '/api/profiles', {
      method: 'POST',
      body: { name: 'YT Member Sim', language: 'en', baseCurrency: 'IDR', streamPlatforms: ['youtube'] },
    });
    eq(pRes.status, 200, 'created IDR test profile');

    await req(eng.base, '/api/command', { method: 'POST', body: { type: 'set', amountMs: 0 } });
    const startSnap = (await req(eng.base, '/api/state')).data;
    const baseRem = startSnap.remainingMs;

    // 1. Live individual + 10x gift for unknown tier "Anak Sultan" -> zero-drop Default (Rp 10.000, +5m each = 11 * 5m = 55m)
    const ev1 = await req(eng.base, '/api/integrations/streamlabs/test', {
      method: 'POST',
      body: { eventType: 'yt_member', gifterName: 'Budi', levelName: 'Anak Sultan' },
    });
    eq(ev1.status, 200, 'unmatched individual yt_member still applied (zero-drop)');
    eq(ev1.data.grossAmount, 10000, 'temporarily uses Default Supporter price (10000)');
    eq(ev1.data.creditMs, 300000, 'temporarily uses Default Supporter time (+5m)');

    const ev2 = await req(eng.base, '/api/integrations/streamlabs/test', {
      method: 'POST',
      body: { eventType: 'yt_gift_member', gifterName: 'SultanBudi', amount: 10, levelName: 'Anak Sultan' },
    });
    eq(ev2.status, 200, 'unmatched 10x gift yt_gift_member still applied (zero-drop)');
    eq(ev2.data.grossAmount, 100000, '10x Default price = 100000');
    eq(ev2.data.creditMs, 3000000, '10x Default time = 50m');

    // Verify auto-detection banner data appears in /api/rules, /api/home, /api/donations
    const rBefore = (await req(eng.base, '/api/rules')).data;
    eq(rBefore.unmatchedYoutubeLevels.length, 1, '1 unmatched YouTube level auto-detected');
    eq(rBefore.unmatchedYoutubeLevels[0].rawLevelName, 'Anak Sultan', 'exact payload string captured');
    eq(rBefore.unmatchedYoutubeLevels[0].eventCount, 2, '2 events grouped together');
    eq(rBefore.unmatchedYoutubeLevels[0].totalUnits, 11, '11 total memberships');

    // 2. 1-Click Link as Alias -> Champion (Rp 100.000, follow_tiers -> 2h30m each -> 11 * 150m = 27h30m; delta = +26h35m = 95,700,000 ms)
    const champ = rBefore.eventRules.ytLevels.find((l) => l.name === 'Champion');
    const resLink = await req(eng.base, '/api/rules/youtube-resolve', {
      method: 'POST',
      body: {
        rawLevelName: 'Anak Sultan',
        action: 'link_alias',
        targetLevelId: champ.id,
        retroactive: true,
        applyTimerDelta: true,
      },
    });
    eq(resLink.status, 200, '1-click link_alias succeeded');
    eq(resLink.data.updatedEvents, 2, 'retroactively updated both events');
    eq(resLink.data.unmatched.length, 0, 'unmatched alert cleared after resolve');
    assert(resLink.data.timerAppliedMs > 0, `applied missing timer credit (+${resLink.data.timerAppliedMs}ms)`);

    // Check Finance report updated retroactively (11 * 100,000 = 1,100,000 IDR)
    const fin = (await req(eng.base, '/api/finance/report?session=current')).data;
    eq(fin.summary.grossAmount, 1_100_000, 'Finance gross retroactively corrected to Rp 1.100.000');

    // Check future event with "Anak Sultan" matches Champion immediately
    const ev3 = await req(eng.base, '/api/integrations/streamlabs/test', {
      method: 'POST',
      body: { eventType: 'yt_member', gifterName: 'NextMember', levelName: 'Anak Sultan' },
    });
    eq(ev3.data.grossAmount, 100000, 'future Anak Sultan directly matches Champion (Rp 100.000)');

    // 3. Test 1-click Create New Tier ("Mega Patron" Rp 250.000, +3h)
    await req(eng.base, '/api/integrations/streamlabs/test', {
      method: 'POST',
      body: { eventType: 'yt_member', gifterName: 'Patron1', levelName: 'Mega Patron' },
    });
    const resCreate = await req(eng.base, '/api/rules/youtube-resolve', {
      method: 'POST',
      body: {
        rawLevelName: 'Mega Patron',
        action: 'create_level',
        newLevel: { price: 250000, creditMode: 'fixed_time', fixedMs: 10_800_000 },
        retroactive: true,
        applyTimerDelta: true,
      },
    });
    eq(resCreate.status, 200, '1-click create_level succeeded');
    eq(resCreate.data.timerAppliedMs, 10_800_000 - 300_000, 'added exact +2h55m timer diff');

    // 4. Test Dismiss ("Promo Member" -> Keep Default)
    await req(eng.base, '/api/integrations/streamlabs/test', {
      method: 'POST',
      body: { eventType: 'yt_member', gifterName: 'Promo1', levelName: 'Promo Member' },
    });
    const resDism = await req(eng.base, '/api/rules/youtube-resolve', {
      method: 'POST',
      body: { rawLevelName: 'Promo Member', action: 'dismiss' },
    });
    eq(resDism.status, 200, 'dismiss succeeded');
    eq(resDism.data.unmatched.length, 0, 'dismissed level removed from alert list');

    // 5. Test Trigger Disabled (ytGiftMember: false) -> retroactive Finance updates, timerDeltaMs === 0
    const rulesCur = (await req(eng.base, '/api/rules')).data;
    rulesCur.eventRules.timerTriggers.ytGiftMember = false;
    await req(eng.base, '/api/rules', { method: 'PUT', body: rulesCur });
    await req(eng.base, '/api/integrations/streamlabs/test', {
      method: 'POST',
      body: { eventType: 'yt_gift_member', gifterName: 'GifterOff', amount: 2, levelName: 'Silent Tier' },
    });
    const resNoTimer = await req(eng.base, '/api/rules/youtube-resolve', {
      method: 'POST',
      body: {
        rawLevelName: 'Silent Tier',
        action: 'link_alias',
        targetLevelId: champ.id,
        retroactive: true,
        applyTimerDelta: true,
      },
    });
    eq(resNoTimer.status, 200, 'resolved when trigger disabled');
    eq(resNoTimer.data.timerDeltaMs, 0, 'timerDeltaMs stays 0 when ytGiftMember trigger is OFF');

    const finalSnap = (await req(eng.base, '/api/state')).data;
    assert(finalSnap.remainingMs > baseRem, 'timer remaining increased cleanly');
    return { ok: true, resolvedFinanceGross: (await req(eng.base, '/api/finance/report?session=current')).data.summary.grossAmount };
  },
});

cases.push({
  id: 'E8-legacy-registry-upgrade-and-payout-currency',
  async fn() {
    // 1. Pre-v1.0.8 legacy registry.json (missing payoutCurrency) upgrades with ZERO re-onboarding
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-timer-legacy-'));
    try {
      fs.mkdirSync(path.join(legacyDir, 'profiles'), { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'registry.json'), JSON.stringify({
        version: 1,
        activeProfileId: 'prof-legacy1',
        appearance: 'dark',
        closeToTray: false,
        profiles: [{
          id: 'prof-legacy1',
          name: 'Legacy Streamer',
          handle: '@legacy',
          avatarColor: '#0071e3',
          language: 'id',
          baseCurrency: 'USD',
          streamPlatforms: ['twitch'],
          donationPlatforms: ['streamlabs'],
          readToken: 'tok-legacy-read',
          webhookSecret: '0123456789abcdef0123456789abcdef',
          createdAtMs: 1700000000000,
        }],
      }, null, 2));

      const legProc = spawn(process.execPath, ['engine/main.js'], {
        cwd: process.cwd(),
        env: { ...process.env, PORT: '0', STREAM_TIMER_DATA_DIR: legacyDir, FX_AUTO_FETCH: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const legPort = await new Promise((resolve, reject) => {
        let buf = '';
        const t = setTimeout(() => reject(new Error('legacy engine timeout')), 8000);
        legProc.stdout.on('data', (c) => {
          buf += c.toString('utf8');
          for (const l of buf.split('\n')) {
            if (!l.trim()) continue;
            try {
              const obj = JSON.parse(l);
              if (obj.event === 'listen' && obj.port) { clearTimeout(t); resolve(obj.port); return; }
            } catch { /* wait */ }
          }
        });
      });
      try {
        const legBoot = await req(`http://127.0.0.1:${legPort}`, '/api/app/bootstrap');
        eq(legBoot.status, 200, 'legacy registry bootstrap 200');
        eq(legBoot.data.needsOnboarding, false, 'legacy user NEVER forced to re-onboard');
        eq(legBoot.data.activeProfile.name, 'Legacy Streamer', 'legacy profile name preserved');
        eq(legBoot.data.activeProfile.payoutCurrency, null, 'legacy profile defaults payoutCurrency to null');
      } finally {
        legProc.kill();
        await new Promise((r) => setTimeout(r, 200));
      }
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }

    // 2. Active USD profile with optional Home / Payout Currency = IDR
    await req(eng.base, '/api/profiles/switch', { method: 'POST', body: { profileId: profUsdId } });
    const setPay = await req(eng.base, `/api/profiles/${profUsdId}`, {
      method: 'PATCH',
      body: { payoutCurrency: 'IDR' },
    });
    eq(setPay.status, 200, 'PATCH payoutCurrency -> IDR succeeded');
    eq(setPay.data.profile.payoutCurrency, 'IDR', 'profile.payoutCurrency is IDR');

    const home = await req(eng.base, '/api/home');
    eq(home.data.payoutCurrency, 'IDR', '/api/home reports payoutCurrency = IDR');
    eq(home.data.lastArchivedSession.payout.currency, 'IDR', 'Home lastArchivedSession includes IDR payout');
    assert(home.data.lastArchivedSession.payout.netAmount > 0, 'Archived USD session converted to IDR');

    // Timer rules stay strictly in USD!
    const rules = await req(eng.base, '/api/rules');
    eq(rules.data.baseCurrency, 'USD', 'Timer rules remain strictly in operating USD');

    const fin = await req(eng.base, '/api/finance/report?session=all');
    eq(fin.data.payoutCurrency, 'IDR', 'Finance report returns payoutCurrency = IDR');
    assert(fin.data.summary.payout.netAmount > 0, 'Finance summary includes IDR payout netAmount');

    const csvExp = await req(eng.base, '/api/finance/export?session=all&format=csv');
    eq(csvExp.status, 200, 'CSV export with payoutCurrency returns 200');
    assert(csvExp.data.toString('utf8').includes('Est. Payout Net (IDR)'), 'CSV export includes IDR column');

    // 3. .stbackup preserves payoutCurrency
    const bak = await req(eng.base, `/api/profiles/${profUsdId}/backup`);
    eq(bak.data.profile.payoutCurrency, 'IDR', '.stbackup exports payoutCurrency');
    const imp = await req(eng.base, '/api/profiles/import', { method: 'POST', body: bak.data });
    eq(imp.data.profile.payoutCurrency, 'IDR', '.stbackup import restores payoutCurrency');
    await req(eng.base, `/api/profiles/${imp.data.profile.id}`, { method: 'DELETE' });
    await req(eng.base, '/api/profiles/switch', { method: 'POST', body: { profileId: profUsdId } });

    // 4. Clearing payoutCurrency back to null & auto-clear when baseCurrency == payoutCurrency
    const clr = await req(eng.base, `/api/profiles/${profUsdId}`, { method: 'PATCH', body: { payoutCurrency: '' } });
    eq(clr.data.profile.payoutCurrency, null, 'Empty payoutCurrency clears back to null');
    await req(eng.base, `/api/profiles/${profUsdId}`, { method: 'PATCH', body: { payoutCurrency: 'IDR' } });
    const same = await req(eng.base, `/api/profiles/${profUsdId}`, { method: 'PATCH', body: { baseCurrency: 'IDR' } });
    eq(same.data.profile.payoutCurrency, null, 'Setting baseCurrency to IDR auto-clears matching payoutCurrency');
    await req(eng.base, `/api/profiles/${profUsdId}`, { method: 'PATCH', body: { baseCurrency: 'USD', payoutCurrency: null } });

    return { legacySafe: true, payoutVerified: true };
  },
});

cases.push({
  id: 'E9-obs-source-ssr-zero-flash-and-transparent-bg',
  async fn() {
    await req(eng.base, '/api/profiles/switch', { method: 'POST', body: { profileId: profUsdId } });
    const boot = await req(eng.base, '/api/app/bootstrap');
    const tok = boot.data.activeProfile.readToken;

    const putOv = await req(eng.base, '/api/overlay-config', {
      method: 'PUT',
      body: { bgMode: 'transparent', position: 'center', timerName: 'Center Live', opacity: 75 },
    });
    eq(putOv.status, 200, 'PUT /api/overlay-config succeeded');

    // Even if OBS still has a stale &bg=dark query param, live config wins and SSR renders exact first frame
    const srcRes = await req(eng.base, `/source?profile=${encodeURIComponent(profUsdId)}&token=${encodeURIComponent(tok)}&bg=dark`);
    eq(srcRes.status, 200, 'GET /source returns 200');
    const html = srcRes.data.toString('utf8');
    assert(html.includes('<html lang="en" data-bg="transparent">'), 'SSR sets data-bg="transparent" on root <html>');
    assert(html.includes('<body data-bg="transparent">'), 'SSR sets data-bg="transparent" on <body>');
    assert(html.includes('data-pos="center"'), 'SSR sets data-pos="center" on first byte');
    assert(html.includes('CENTER LIVE'), 'SSR renders timer label on first byte');
    assert(html.includes('"bgMode":"transparent"') && html.includes('"position":"center"'), 'SSR embeds __INITIAL_OBS__ payload');

    return { ssrHydrated: true };
  },
});

cases.push({
  id: 'E10-goals-crud-atomic-autotrack-calculate-and-ssr',
  async fn() {
    // 1. Legacy pre-v1.1.0 SQLite DB (missing stream_goal table) upgrades seamlessly with 1 default goal & zero re-onboarding
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-timer-v109-'));
    try {
      fs.mkdirSync(path.join(legacyDir, 'profiles'), { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'registry.json'), JSON.stringify({
        version: 1,
        activeProfileId: 'prof-v109',
        appearance: 'dark',
        closeToTray: false,
        profiles: [{
          id: 'prof-v109',
          name: 'Existing v1.0.9 User',
          handle: '@v109',
          avatarColor: '#0071e3',
          language: 'id',
          baseCurrency: 'IDR',
          payoutCurrency: null,
          streamPlatforms: ['youtube'],
          donationPlatforms: ['tako', 'saweria'],
          readToken: 'tok-v109-read',
          webhookSecret: '0123456789abcdef0123456789abcdef',
          createdAtMs: 1700000000000,
        }],
      }, null, 2));

      const legProc = spawn(process.execPath, ['engine/main.js'], {
        cwd: process.cwd(),
        env: { ...process.env, PORT: '0', STREAM_TIMER_DATA_DIR: legacyDir, FX_AUTO_FETCH: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const legPort = await new Promise((resolve, reject) => {
        let buf = '';
        const t = setTimeout(() => reject(new Error('legacy v1.0.9 engine timeout')), 8000);
        legProc.stdout.on('data', (c) => {
          buf += c.toString('utf8');
          for (const l of buf.split('\n')) {
            if (!l.trim()) continue;
            try {
              const obj = JSON.parse(l);
              if (obj.event === 'listen' && obj.port) { clearTimeout(t); resolve(obj.port); return; }
            } catch { /* wait */ }
          }
        });
      });
      try {
        const legBoot = await req(`http://127.0.0.1:${legPort}`, '/api/app/bootstrap');
        eq(legBoot.data.needsOnboarding, false, 'v1.0.9 user NEVER re-onboards on v1.1.0');
        const legGoals = await req(`http://127.0.0.1:${legPort}`, '/api/goals');
        eq(legGoals.status, 200, 'GET /api/goals succeeds after auto-migration');
        eq(legGoals.data.goals.length, 1, '1 default goal auto-seeded for upgraded profile');
        eq(legGoals.data.goals[0].targetAmount, 250000, 'IDR profile gets 250,000 IDR starter target');
      } finally {
        legProc.kill();
        await new Promise((r) => setTimeout(r, 200));
      }
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }

    // 2. Switch to profUsdId & verify cannot delete last remaining goal
    await req(eng.base, '/api/profiles/switch', { method: 'POST', body: { profileId: profUsdId } });
    const boot = await req(eng.base, '/api/app/bootstrap');
    const tok = boot.data.activeProfile.readToken;

    const initialGoals = await req(eng.base, '/api/goals');
    eq(initialGoals.status, 200, 'GET /api/goals returns 200');
    assert(initialGoals.data.goals.length >= 1, 'Default goal exists');
    const g0Id = initialGoals.data.goals[0].goalId;

    const delLast = await req(eng.base, `/api/goals/${encodeURIComponent(g0Id)}`, { method: 'DELETE' });
    eq(delLast.status, 400, 'Deleting the last remaining goal returns 400');
    eq(delLast.data.error, 'cannot_delete_last_goal', 'Returns cannot_delete_last_goal');

    // Reset default goal to 0 and test atomic auto-tracking + idempotency + undo on delete
    await req(eng.base, `/api/goals/${encodeURIComponent(g0Id)}`, {
      method: 'PUT',
      body: { title: 'Billing hari ini', collectedAmount: 0, targetAmount: 100, autoTrack: true, sinceMs: 0 },
    });

    const opId = `goal-dono-${Date.now()}`;
    const d1 = await req(eng.base, '/api/donations/manual', {
      method: 'POST',
      headers: { 'x-operation-id': opId },
      body: { gifterName: 'Raka', source: 'Manual', amount: 15, currency: 'USD', message: 'For goal!' },
    });
    eq(d1.status, 200, 'Manual donation recorded');

    // Duplicate replay with same x-operation-id MUST NOT double-increment goal!
    const d1Dup = await req(eng.base, '/api/donations/manual', {
      method: 'POST',
      headers: { 'x-operation-id': opId },
      body: { gifterName: 'Raka', source: 'Manual', amount: 15, currency: 'USD', message: 'For goal!' },
    });
    eq(d1Dup.status, 200, 'Idempotent replay returns 200');

    const afterAdd = await req(eng.base, '/api/goals');
    const gAfterAdd = afterAdd.data.goals.find((x) => x.goalId === g0Id);
    eq(gAfterAdd.collectedAmount, 15, 'Goal auto-tracked exact $15 once (idempotent)');

    // Deleting donation undoes tracked goal contribution cleanly
    const delEv = await req(eng.base, '/api/donations/delete', {
      method: 'POST',
      body: { eventIds: [d1.data.eventId] },
    });
    eq(delEv.status, 200, 'Soft-deleting donation succeeded');
    const afterDel = await req(eng.base, '/api/goals');
    const gAfterDel = afterDel.data.goals.find((x) => x.goalId === g0Id);
    eq(gAfterDel.collectedAmount, 0, 'Deleting donation cleanly decrements tracked goal back to 0');

    // 3. Create 2nd goal, update multi-target milestones + styles, test Calculate & Set (preset: 'all')
    const created = await req(eng.base, '/api/goals', {
      method: 'POST',
      body: { title: 'Song Request Ladder', mode: 'multi', targetAmount: 200 },
    });
    eq(created.status, 200, 'POST /api/goals creates 2nd goal (200)');
    const g2Id = created.data.goal.goalId;

    const updated = await req(eng.base, `/api/goals/${encodeURIComponent(g2Id)}`, {
      method: 'PUT',
      body: {
        mode: 'multi',
        milestones: [
          { id: 'ms-a', amount: 25, label: 'Acoustic Cover' },
          { id: 'ms-b', amount: 75, label: '24h Marathon' },
        ],
        barStyle: { bgMode: 'transparent', position: 'center', showPercentage: true, showCurrencyCode: true },
        boardStyle: { bgMode: 'transparent', position: 'top-right', layout: 'vertical' },
      },
    });
    eq(updated.status, 200, 'PUT /api/goals/:id saves milestones & styles');
    eq(updated.data.goal.milestones.length, 2, '2 custom milestones saved');

    const calc = await req(eng.base, `/api/goals/${encodeURIComponent(g2Id)}/calculate`, {
      method: 'POST',
      body: { preset: 'all' },
    });
    eq(calc.status, 200, 'POST /api/goals/:id/calculate returns 200');
    assert(calc.data.goal.collectedAmount > 0, 'Calculate & Set summed historical donations into collectedAmount');

    // 4. .stbackup export & import preserves stream_goal rows cleanly
    const bak = await req(eng.base, `/api/profiles/${profUsdId}/backup`);
    assert(Array.isArray(bak.data.tables?.stream_goal) && bak.data.tables.stream_goal.length >= 2, '.stbackup exports stream_goal table');
    const imp = await req(eng.base, '/api/profiles/import', { method: 'POST', body: bak.data });
    eq(imp.status, 200, '.stbackup import with stream_goal succeeded');
    const impGoals = await req(eng.base, '/api/goals');
    assert(impGoals.data.goals.some((x) => x.title === 'Song Request Ladder'), 'Imported profile restored custom goal');
    await req(eng.base, `/api/profiles/${imp.data.profile.id}`, { method: 'DELETE' });
    await req(eng.base, '/api/profiles/switch', { method: 'POST', body: { profileId: profUsdId } });

    // 5. Zero-flash SSR verification on /source/goal, /source/milestones, /dock
    const qScoped = `profile=${encodeURIComponent(profUsdId)}&token=${encodeURIComponent(tok)}`;
    const ssrGoal = await req(eng.base, `/source/goal?${qScoped}&id=${encodeURIComponent(g2Id)}`);
    eq(ssrGoal.status, 200, 'GET /source/goal returns 200');
    const goalHtml = ssrGoal.data.toString('utf8');
    assert(goalHtml.includes('data-bg="transparent"') && goalHtml.includes('data-pos="center"'), 'SSR /source/goal sets data-bg & data-pos on byte 1');
    assert(goalHtml.includes('Song Request Ladder'), 'SSR /source/goal hydrates goal title on byte 1');

    const ssrMs = await req(eng.base, `/source/milestones?${qScoped}&id=${encodeURIComponent(g2Id)}`);
    eq(ssrMs.status, 200, 'GET /source/milestones returns 200');
    const msHtml = ssrMs.data.toString('utf8');
    assert(msHtml.includes('data-bg="transparent"') && msHtml.includes('data-pos="top-right"'), 'SSR /source/milestones sets data-bg & data-pos on byte 1');
    assert(msHtml.includes('Acoustic Cover'), 'SSR /source/milestones hydrates milestone labels on byte 1');

    const ssrDock = await req(eng.base, `/dock?${qScoped}`);
    eq(ssrDock.status, 200, 'GET /dock returns 200');
    assert(ssrDock.data.toString('utf8').includes('window.__INITIAL_DOCK__'), 'SSR /dock hydrates initial state');

    // 6. Scoped /dock mutations via ?profile=&token=
    const beforeDockGoal = (await req(eng.base, `/api/goals?${qScoped}`)).data.goals.find((x) => x.goalId === g2Id).collectedAmount;
    const dockAdd = await req(eng.base, `/api/goals/${encodeURIComponent(g2Id)}?${qScoped}`, {
      method: 'PUT',
      body: { addAmount: 10 },
    });
    eq(dockAdd.status, 200, 'Scoped /dock quick +Add goal amount succeeded');
    eq(dockAdd.data.goal.collectedAmount, beforeDockGoal + 10, 'addAmount incremented goal by exact +10');

    const badTok = await req(eng.base, `/source/goal?profile=${encodeURIComponent(profUsdId)}&token=wrong-token`);
    eq(badTok.status, 401, 'Invalid token rejected on /source/goal');

    // Cleanup 2nd goal
    const del2 = await req(eng.base, `/api/goals/${encodeURIComponent(g2Id)}`, { method: 'DELETE' });
    eq(del2.status, 200, 'DELETE 2nd goal returns 200');

    return { goalsCrudVerified: true, ssrVerified: true, dockVerified: true };
  },
});

cases.push({
  id: 'E11-alerts-queue-x-resolver-payload-log-and-ssr',
  async fn() {
    // 1. Pre-v1.2.0 profile DB (no alert tables) upgrades in place: defaults seeded, data intact, zero re-onboarding
    const { createProfileStore } = await import(pathToFileURL(path.resolve('engine/profiles.js')).href);
    const { recordPayloadLog, readPayloadLogs } = await import(pathToFileURL(path.resolve('engine/payload-log.js')).href);
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-timer-v111-'));
    try {
      const st1 = createProfileStore(legacyDir);
      const prof = st1.createProfile({ name: 'v1.1.1 User', baseCurrency: 'IDR' });
      const db1 = st1.openProfileDb(prof.id);
      db1.exec('DROP TABLE alert_config; DROP TABLE alert_queue; DROP TABLE raw_payload_log;');
      db1.prepare("UPDATE timer_overlay_config SET config_json = ? WHERE id = 1").run(JSON.stringify({ timerName: 'Kept Custom Label' }));
      st1.closeAll();
      const st2 = createProfileStore(legacyDir);
      eq(st2.getAppMeta().needsOnboarding, false, 'v1.1.1 profile needs no re-onboarding');
      const db2 = st2.openProfileDb(prof.id);
      const ac = db2.prepare('SELECT alert_json, mediashare_json FROM alert_config WHERE id = 1').get();
      assert(ac, 'alert_config seeded on upgrade');
      eq(JSON.parse(ac.mediashare_json).sources.x.minAmount, 5000, 'IDR mediashare minimum scaled to 5000');
      eq(JSON.parse(db2.prepare('SELECT config_json FROM timer_overlay_config').get().config_json).timerName, 'Kept Custom Label', 'existing customisation untouched');
      // Payload log 50-row cap + redaction (in-process)
      for (let i = 0; i < 60; i += 1) recordPayloadLog(db2, { provider: 'tako', payload: { i, token: 'tok-secret-xyz' }, headers: { 'x-tako-signature': 'sig-secret-xyz', 'user-agent': 'ua' } });
      eq(db2.prepare('SELECT COUNT(*) AS n FROM raw_payload_log').get().n, 50, 'raw_payload_log capped at 50 rows');
      const logs = readPayloadLogs(db2);
      eq(logs[0].payload.i, 59, 'newest row first');
      assert(!JSON.stringify(logs).includes('secret-xyz'), 'secrets never stored');
      eq(logs[0].headers['x-tako-signature'], '<REDACTED>', 'signature header redacted');
      st2.closeAll();
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }

    // 2. Fresh IDR profile on the live engine
    const mk = await req(eng.base, '/api/profiles', { method: 'POST', body: { name: 'Alerts IDR', baseCurrency: 'IDR', language: 'id' } });
    eq(mk.status, 200, 'create IDR profile');
    const pid = mk.data.profile.id;
    const tok = mk.data.profile.readToken;
    const qScoped = `profile=${encodeURIComponent(pid)}&token=${encodeURIComponent(tok)}`;
    const cfg0 = await req(eng.base, '/api/alerts/config');
    eq(cfg0.data.alert.animationIn, 'slide-up', 'default Animation In');
    eq(cfg0.data.mediashare.sources.x.pricePerSecond, 500, 'IDR price/sec scaled to 500');
    const queue = async () => (await req(eng.base, `/api/alerts/queue?${qScoped}`)).data;
    const waitFor = async (pred, label, ms = 6000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { const q = await queue(); if (pred(q)) return q; await new Promise((r) => setTimeout(r, 120)); }
      throw new Error(`timeout waiting for ${label}`);
    };

    eq((await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'pause' } })).status, 200, 'pause queue');

    // 3. Saweria-style message URL (X 3 photos) + Trakteer structured media.video (YouTube) with secrets
    const man = await req(eng.base, '/api/donations/manual', { method: 'POST', body: { provider: 'saweria', gifterName: 'Budi', amount: 50000, message: 'gas https://x.com/mock/status/200 mantap' } });
    eq(man.status, 200, 'manual saweria donation applied');
    const integ = await req(eng.base, '/api/integrations');
    const trakBody = { transaction_id: 'trk-media-1', supporter_name: 'Sari', supporter_message: 'yt dong', price: 80000, quantity: 1, webhook_token: 'body-secret-777', media: { video: { type: '', id: 'dQw4w9WgXcQ', start: 5 } } };
    const trk = await req(eng.base, `/api/ingest/trakteer/${integ.data.webhookSecret}`, { method: 'POST', body: trakBody, headers: { 'x-webhook-token': 'hdr-secret-777' } });
    eq(trk.status, 200, 'trakteer webhook accepted');
    let q = await queue();
    eq(q.pendingCount, 2, 'two alerts queued');
    eq(q.pending[0].gifterName, 'Budi', 'FIFO: first donation first');
    eq(q.pending[0].mediaSource, 'x', 'Layer B detected X link in message');
    eq(q.pending[0].message, 'gas mantap', 'raw URL cleaned from alert message');
    eq(q.pending[1].mediaSource, 'youtube', 'Layer A detected Trakteer media.video');
    eq(q.pending[0].platformLabel, 'Saweria', 'platform badge label');

    const pl = (await req(eng.base, '/api/integrations/payload-logs?provider=trakteer')).data.logs;
    eq(pl[0].mediaDetected, 'youtube', 'payload log marks detected media');
    eq(pl[0].headers['x-webhook-token'], '<REDACTED>', 'webhook header redacted');
    eq(pl[0].payload.webhook_token, '<REDACTED>', 'body token redacted');
    assert(!JSON.stringify(pl).includes('777'), 'no secret value persisted');

    // Idempotent: same Trakteer transaction again does NOT double-enqueue
    await req(eng.base, `/api/ingest/trakteer/${integ.data.webhookSecret}`, { method: 'POST', body: trakBody });
    eq((await queue()).pendingCount, 2, 'duplicate webhook not re-queued');

    // playHighestFirst reorders
    await req(eng.base, '/api/alerts/config', { method: 'PUT', body: { mediashare: { playHighestFirst: true } } });
    eq((await queue()).pending[0].gifterName, 'Sari', 'playHighestFirst puts 80000 first');
    await req(eng.base, '/api/alerts/config', { method: 'PUT', body: { mediashare: { playHighestFirst: false } } });

    // Remove the Trakteer item from Up Next
    const sariId = (await queue()).pending.find((x) => x.gifterName === 'Sari').itemId;
    eq((await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'skip', itemId: sariId } })).status, 200, 'remove pending item');
    eq((await queue()).pendingCount, 1, 'one left after remove');

    // 4. Resume: X 3-photo slideshow resolved via FxTwitter + cached locally
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'resume' } });
    q = await waitFor((x) => x.current && x.current.gifterName === 'Budi', 'X slideshow start');
    eq(q.current.media.kind, 'images', 'X photos resolved');
    eq(q.current.media.photoKeys.length, 3, '3 photos pre-fetched');
    eq(q.current.media.slideIntervalMs, 3333, 'fixed 10s split evenly across 3 slides');
    eq(q.current.media.resolvedVia, 'fxtwitter', 'layer 1 used');
    eq(q.current.animationIn, 'slide-up', 'current carries Animation In');
    const imgKey = q.current.media.photoKeys[0];
    const full = await fetch(`${eng.base}/api/media/cache/${imgKey}?${qScoped}`);
    eq(full.status, 200, 'cache proxy 200');
    eq(full.headers.get('accept-ranges'), 'bytes', 'accepts ranges');
    const part = await fetch(`${eng.base}/api/media/cache/${imgKey}?${qScoped}`, { headers: { range: 'bytes=0-9' } });
    eq(part.status, 206, 'cache proxy 206 for Range');
    eq(part.headers.get('content-range'), 'bytes 0-9/2048', 'exact content-range');
    eq((await fetch(`${eng.base}/api/media/cache/..%2F..%2Fregistry.json?${qScoped}`)).status, 404, 'path traversal rejected');

    // 5. Skip -> recent, Replay re-queues once
    const budiId = q.current.itemId;
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'skip' } });
    q = await waitFor((x) => x.recent.some((r) => r.itemId === budiId), 'skip to recent');
    eq(q.recent.find((r) => r.itemId === budiId).status, 'skipped', 'skipped item in recent');
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'pause' } });
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'replay', itemId: budiId } });
    const dupReplay = await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'replay', itemId: budiId } });
    eq(dupReplay.data.duplicate, true, 'second replay while queued is a no-op');
    eq((await queue()).pendingCount, 1, 'replay queued exactly once');
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'clear' } });
    eq((await queue()).pendingCount, 0, 'clear empties Up Next');
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'resume' } });

    const playTest = async (body, label) => {
      const t = await req(eng.base, `/api/alerts/test?${qScoped}`, { method: 'POST', body });
      eq(t.status, 200, `test trigger ${label}`);
      const got = await waitFor((x) => x.current && x.current.itemId === t.data.itemId, label);
      await req(eng.base, `/api/alerts/ack?${qScoped}`, { method: 'POST', body: { itemId: t.data.itemId, outcome: 'done' } });
      return got.current;
    };
    // 6. NSFW tweet -> text alert fallback
    const nsfw = await playTest({ kind: 'media', mediaUrl: 'https://x.com/mock/status/300' }, 'nsfw');
    eq(nsfw.media, null, 'NSFW media blocked');
    eq(nsfw.note, 'nsfw_blocked', 'NSFW reason recorded');
    // 7. FxTwitter down -> VxTwitter fallback
    const vx = await playTest({ kind: 'media', mediaUrl: 'https://twitter.com/mock/status/400' }, 'vx fallback');
    eq(vx.media.resolvedVia, 'vxtwitter', 'fell back to layer 2');
    eq(vx.media.photoKeys.length, 2, 'vx photos cached');
    // 8. X video: price/sec clamped to real clip length (25000 / 500 = 50s -> 30s clip)
    const vid = await playTest({ kind: 'media', mediaUrl: 'https://x.com/mock/status/100' }, 'x video');
    eq(vid.media.kind, 'video', 'X video resolved');
    eq(vid.media.durationSec, 30, 'clamped to actual clip duration');
    const vr = await fetch(`${eng.base}/api/media/cache/${vid.media.srcKey}?${qScoped}`, { headers: { range: 'bytes=100-' } });
    eq(vr.status, 206, 'MP4 Range 206');
    eq(vr.headers.get('content-type'), 'video/mp4', 'served as video/mp4');
    // 9. TikTok without yt-dlp -> clean text fallback (donation never dropped)
    const tt = await playTest({ kind: 'media', mediaUrl: 'https://www.tiktok.com/@a/video/7234567890123' }, 'tiktok fallback');
    eq(tt.media, null, 'no media without yt-dlp');
    eq(tt.note, 'ytdlp_not_installed', 'fallback reason recorded');
    eq(tt.durationMs, 10000, 'fallbackDurationSec used');
    eq((await queue()).ytdlp.status, 'not_installed', 'ytdlp status exposed');
    // media_error ack swaps to text fallback
    const ve = await req(eng.base, `/api/alerts/test?${qScoped}`, { method: 'POST', body: { kind: 'media', mediaUrl: 'https://x.com/mock/status/100' } });
    await waitFor((x) => x.current && x.current.itemId === ve.data.itemId && x.current.media, 'video for media_error');
    await req(eng.base, `/api/alerts/ack?${qScoped}`, { method: 'POST', body: { itemId: ve.data.itemId, outcome: 'media_error' } });
    q = await queue();
    eq(q.current.itemId, ve.data.itemId, 'same item keeps playing');
    eq(q.current.media, null, 'media_error falls back to text');
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'skip' } });

    // 10. Byte-1 SSR overlays
    const ssrA = (await req(eng.base, `/source/alerts?${qScoped}`)).data.toString('utf8');
    assert(ssrA.includes('<html lang="en" data-bg="transparent">'), '/source/alerts transparent root on byte 1');
    assert(ssrA.includes('data-pos="top-center"'), '/source/alerts position on byte 1');
    assert(ssrA.includes('window.__INITIAL_ALERTS__ = {'), '/source/alerts hydrates queue');
    const ssrM = (await req(eng.base, `/source/mediashare?${qScoped}`)).data.toString('utf8');
    assert(ssrM.includes('data-bg="transparent"') && ssrM.includes('data-pos="center"') && ssrM.includes('"mode":"mediashare"'), '/source/mediashare SSR');
    eq((await req(eng.base, `/source/alerts?profile=${pid}&token=nope`)).status, 401, 'bad token rejected');
    // OBS browsers on 127.0.0.1 are sent to localhost (YouTube error 150 on 127.0.0.1); preview stays same-origin
    const html = { accept: 'text/html,application/xhtml+xml' };
    for (const route of ['/source/alerts', '/source/mediashare']) {
      const r302 = await fetch(`${eng.base}${route}?${qScoped}`, { headers: html, redirect: 'manual' });
      eq(r302.status, 302, `${route} 127.0.0.1 HTML redirects`);
      eq(r302.headers.get('location'), `http://localhost:${eng.port}${route}?${qScoped}`, `${route} redirect keeps port, path and query`);
      eq(r302.headers.get('cache-control'), 'no-store', `${route} redirect not cached`);
    }
    eq((await fetch(`${eng.base}/source/alerts?${qScoped}&preview=1`, { headers: html, redirect: 'manual' })).status, 200, 'preview=1 never redirected');
    eq((await fetch(`${eng.base}/source/alerts?profile=${pid}&token=nope`, { headers: html, redirect: 'manual' })).status, 401, 'bad token still 401 before redirect');

    // 11. .stbackup round-trip keeps alert_config, drops transient queue/log rows
    await req(eng.base, '/api/alerts/config', { method: 'PUT', body: { alert: { animationIn: 'zoom-in', animationOut: 'slide-left', position: 'bottom-center' } } });
    const bk = await req(eng.base, `/api/profiles/${pid}/backup`);
    const bundle = bk.data;
    assert(Array.isArray(bundle.tables.alert_config) && bundle.tables.alert_config.length === 1, 'backup has alert_config');
    assert(!bundle.tables.alert_queue && !bundle.tables.raw_payload_log, 'backup excludes transient tables');
    const imp = await req(eng.base, '/api/profiles/import', { method: 'POST', body: bundle });
    eq(imp.status, 200, 'import ok');
    const impCfg = await req(eng.base, '/api/alerts/config');
    eq(impCfg.data.alert.animationIn, 'zoom-in', 'imported Animation In');
    eq(impCfg.data.alert.position, 'bottom-center', 'imported position');
    await req(eng.base, '/api/profiles/switch', { method: 'POST', body: { profileId: pid } });

    // 11b. Tako native mediashare priority, below-min message preservation, Smart Replay, and _isNSFW guard
    const takoLow = {
      id: 'tako-low-x-1',
      type: 'alert',
      amount: 1000,
      currency: null,
      gifterName: 'TyoLow',
      message: 'https://x.com/mock/status/100',
      mediaType: null,
      mediaId: null,
      mediaStartTime: null,
      gifUrl: null,
      _isNSFW: false,
    };
    const rLow = await req(eng.base, `/api/ingest/tako/${integ.data.webhookSecret}`, { method: 'POST', body: takoLow });
    eq(rLow.status, 200, 'Tako low-amount X alert accepted');
    const qLow = await waitFor((x) => x.current && x.current.gifterName === 'TyoLow', 'Tako low-amount playing');
    eq(qLow.current.media, null, 'below_min_amount blocks X media');
    eq(qLow.current.note, 'below_min_amount', 'records below_min_amount');
    eq(qLow.current.message, 'https://x.com/mock/status/100', 'preserves original message instead of blanking alert text');
    const lowItemId = qLow.current.itemId;
    await req(eng.base, `/api/alerts/ack?${qScoped}`, { method: 'POST', body: { itemId: lowItemId, outcome: 'done' } });
    const qAfterLow = await waitFor((x) => x.recent.some((r) => r.itemId === lowItemId), 'low-amount moved to recent');
    const lowRecent = qAfterLow.recent.find((r) => r.itemId === lowItemId);
    eq(lowRecent.note, 'below_min_amount', 'below_min_amount stays visible in recent even when status is done');
    eq(lowRecent.message, 'https://x.com/mock/status/100', 'original message stays visible in recent');

    // Lower X minAmount to 1000 and Replay -> Smart Replay re-evaluates and plays the X video!
    await req(eng.base, '/api/alerts/config', { method: 'PUT', body: { mediashare: { sources: { x: { minAmount: 1000 } } } } });
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'replay', itemId: lowItemId } });
    const qReplayX = await waitFor((x) => x.current && x.current.gifterName === 'TyoLow' && x.current.media, 'Smart Replay plays X video');
    eq(qReplayX.current.media.kind, 'video', 'Smart Replay resolved X video under updated minAmount');
    eq(qReplayX.current.message, '', 'URL stripped cleanly when X video actually plays');
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'skip' } });
    await req(eng.base, '/api/alerts/config', { method: 'PUT', body: { mediashare: { sources: { x: { minAmount: 5000 } } } } });

    // Tako native mediashare (YouTube) + X link in message -> prioritizes YouTube, never plays X!
    const takoNativeMs = {
      id: 'tako-ms-yt-vs-x-1',
      type: 'mediashare',
      amount: 10000,
      currency: null,
      gifterName: 'TyoMs',
      message: 'https://x.com/mock/status/100',
      mediaType: 'youtube',
      mediaId: 'jGsmUJWVyTY',
      mediaStartTime: 0,
      gifUrl: null,
      _isNSFW: false,
    };
    const rMs = await req(eng.base, `/api/ingest/tako/${integ.data.webhookSecret}`, { method: 'POST', body: takoNativeMs });
    eq(rMs.status, 200, 'Tako native mediashare accepted');
    const qMs = await waitFor((x) => x.current && x.current.gifterName === 'TyoMs', 'Tako native mediashare playing');
    eq(qMs.current.media.kind, 'youtube', 'Tako native YouTube prioritized over X link in message');
    eq(qMs.current.media.youtubeId, 'jGsmUJWVyTY', 'exact Tako YouTube ID played');
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'skip' } });

    // Tako _isNSFW flag -> blocked before fetch and original message preserved
    const takoNsfw = {
      id: 'tako-nsfw-1',
      type: 'alert',
      amount: 10000,
      currency: null,
      gifterName: 'NsfwDonor',
      message: 'https://x.com/mock/status/100',
      mediaType: null,
      mediaId: null,
      gifUrl: null,
      _isNSFW: true,
    };
    await req(eng.base, `/api/ingest/tako/${integ.data.webhookSecret}`, { method: 'POST', body: takoNsfw });
    const qNsfw = await waitFor((x) => x.current && x.current.gifterName === 'NsfwDonor', 'Tako _isNSFW fallback');
    eq(qNsfw.current.media, null, 'Tako _isNSFW blocked');
    eq(qNsfw.current.note, 'nsfw_blocked', 'nsfw_blocked reason set');
    eq(qNsfw.current.message, 'https://x.com/mock/status/100', 'original message preserved on NSFW fallback');
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'skip' } });

    // Legacy v1.2.0 row (detected null, plain message) -> Smart Replay recovers native Tako YouTube from raw_payload_log
    const legacyRaw = 'd9cf0bf6-0e00-40b6-a617-376290d1e877';
    const pdb = new DatabaseSync(path.join(tmpDir, 'profiles', pid, 'profile.db'));
    const t0 = Date.now() - 60_000;
    pdb.prepare(`INSERT INTO raw_payload_log (log_id, provider, transport, ok, payload_json, received_at_ms) VALUES (?, 'tako', 'webhook', 1, ?, ?)`).run(
      'pl-legacy-tako-1',
      JSON.stringify({ id: legacyRaw, type: 'mediashare', amount: 50000, gifterName: 'Petani.Umbi.Jepang', message: 'Pagi pak', mediaType: 'youtube', mediaId: 'Yj50MLy0CWI', mediaStartTime: 0, gifUrl: null, _isNSFW: false }),
      t0 - 20,
    );
    pdb.prepare(`INSERT INTO alert_queue (item_id, event_id, provider, gifter_name, gross_amount, currency, message, cleaned_message, media_json, duration_ms, status, created_at_ms, finished_at_ms)
      VALUES (?, ?, 'tako', 'Petani.Umbi.Jepang', 50000, 'IDR', 'Pagi pak', 'Pagi pak', ?, 6000, 'done', ?, ?)`).run(
      `aq-wh-tako-${legacyRaw}`, `wh-tako-${legacyRaw}`, JSON.stringify({ detected: null, note: null, textHidden: false, resolved: null }), t0, t0 + 6000,
    );
    pdb.close();
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'replay', itemId: `aq-wh-tako-${legacyRaw}` } });
    const qLegacy = await waitFor((x) => x.current && x.current.gifterName === 'Petani.Umbi.Jepang', 'legacy Smart Replay playing');
    eq(qLegacy.current.media && qLegacy.current.media.kind, 'youtube', 'legacy replay recovered YouTube from raw_payload_log');
    eq(qLegacy.current.media.youtubeId, 'Yj50MLy0CWI', 'exact Tako mediaId replayed');
    eq(qLegacy.current.message, 'Pagi pak', 'legacy message kept');
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'skip' } });

    // 11b. True Media Player transport: pause/resume freeze, restart playSeq, volume, stop panic-pause, duration sync & boot recovery
    await req(eng.base, '/api/alerts/config', { method: 'PUT', body: { mediashare: { sources: { youtube: { minAmount: 1000, pricePerSecond: 10, maxDurationSec: 600 } } } } });
    const takoYt = {
      id: 'tako-yt-ctrl-1',
      type: 'mediashare',
      amount: 50000,
      currency: null,
      gifterName: 'YtCtrl',
      message: 'Pagi',
      mediaType: 'youtube',
      mediaId: 'Yj50MLy0CWI',
      mediaStartTime: 0,
      gifUrl: null,
      _isNSFW: false,
    };
    const takoNext = {
      id: 'tako-yt-ctrl-2',
      type: 'alert',
      amount: 10000,
      currency: null,
      gifterName: 'NextDonor',
      message: 'Queued behind',
      mediaType: null,
      mediaId: null,
      gifUrl: null,
      _isNSFW: false,
    };
    eq((await req(eng.base, `/api/ingest/tako/${integ.data.webhookSecret}`, { method: 'POST', body: takoYt })).status, 200, 'takoYt ingested');
    const qPlay = await waitFor((x) => x.current && x.current.gifterName === 'YtCtrl', 'YtCtrl playing');
    const ytItemId = qPlay.current.itemId;
    eq(qPlay.current.durationMs, 600000, 'initial max YouTube duration 600s before player reports actual');

    // Player reports actual 120s YouTube duration -> server shortens durationMs to 120000
    const durRes = await req(eng.base, `/api/alerts/duration?${qScoped}`, { method: 'POST', body: { itemId: ytItemId, actualDurationSec: 120 } });
    eq(durRes.status, 200, 'duration report accepted');
    eq(durRes.data.durationMs, 120000, 'YouTube duration synced to actual 120s');

    // Pause freezes remainingMs; Restart increments playSeq and unpauses; Volume updates & unmutes
    const pRes = await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'pause' } });
    eq(pRes.data.snapshot.paused, true, 'pause sets paused=true');
    const remAtPause = pRes.data.snapshot.current.remainingMs;
    await new Promise((r) => setTimeout(r, 150));
    const qPaused = (await req(eng.base, `/api/alerts/queue?${qScoped}`)).data;
    assert(Math.abs(qPaused.current.remainingMs - remAtPause) <= 50, 'remainingMs stays frozen while paused');

    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'mute' } });
    const volRes = await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'volume', volume: 42 } });
    eq(volRes.data.snapshot.volume, 42, 'volume updated to 42');
    eq(volRes.data.snapshot.muted, false, 'setting volume > 0 unmutes');
    eq(volRes.data.snapshot.current.media.volume, 42, 'current.media.volume updated live');

    const rstRes = await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'restart' } });
    eq(rstRes.data.snapshot.paused, false, 'restart resumes playback');
    eq(rstRes.data.snapshot.current.playSeq, 1, 'restart increments playSeq');

    // Queue a second item, then Panic Stop -> stops current AND keeps queue paused so NextDonor waits
    await req(eng.base, `/api/ingest/tako/${integ.data.webhookSecret}`, { method: 'POST', body: takoNext });
    await waitFor((x) => x.pendingCount >= 1, 'NextDonor queued');
    const stopRes = await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'stop' } });
    eq(stopRes.data.snapshot.paused, true, 'stop keeps queue paused');
    eq(stopRes.data.snapshot.current, null, 'stop clears current immediately');
    assert(stopRes.data.snapshot.pendingCount >= 1, 'stop does not auto-advance to queued item');
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'clear' } });
    await req(eng.base, `/api/alerts/control?${qScoped}`, { method: 'POST', body: { action: 'resume' } });

    // Startup boot recovery: an interrupted 'playing' row must become skipped ('interrupted'), never zombie-replayed
    const bootDir = fs.mkdtempSync(path.join(tmpDir, 'boot-rec-'));
    const bootStore = createProfileStore(bootDir);
    const bootProf = bootStore.createProfile({ name: 'BootCheck', baseCurrency: 'USD' });
    const bootDb = bootStore.openProfileDb(bootProf.id);
    bootDb.prepare(
      `INSERT INTO alert_queue (item_id, event_id, provider, gifter_name, gross_amount, currency, message, cleaned_message, media_json, duration_ms, status, created_at_ms)
       VALUES ('aq-zombie', 'evt-zombie', 'tako', 'Zombie', 50000, 'USD', 'hi', 'hi', '{}', 10000, 'playing', ?)`,
    ).run(Date.now());
    const bootQ = createAlertsQueue({ store: bootStore, broadcastEvent: () => {}, resolver: { resolve: async () => ({}) }, ytdlp: { getStatus: () => ({ status: 'not_installed', ready: false }) } });
    bootQ.boot(bootProf.id);
    const zRow = bootDb.prepare(`SELECT status, error_reason FROM alert_queue WHERE item_id = 'aq-zombie'`).get();
    eq(zRow.status, 'skipped', 'startup recovery marks interrupted playing row as skipped');
    eq(zRow.error_reason, 'interrupted', 'startup recovery records interrupted reason');
    bootQ.shutdownAll();
    bootStore.closeAll();

    // 12. Clear payload inspector
    eq((await req(eng.base, '/api/integrations/payload-logs', { method: 'DELETE' })).status, 200, 'clear logs');
    eq((await req(eng.base, '/api/integrations/payload-logs')).data.logs.length, 0, 'logs empty');
    return { queueVerified: true, resolverLayers: 2, ssr: true };
  },
});

cases.push({
  id: 'E12-permanent-webhook-relay-e2e-and-restart-persistence',
  async fn() {
    // Minimal RFC 6455 WebSocket mock relay server (zero external dependencies)
    const ackedIds = [];
    const authedTokens = [];
    let activeSock = null;
    const encodeWsText = (str) => {
      const data = Buffer.from(str, 'utf8');
      const hdr = data.length < 126
        ? Buffer.from([0x81, data.length])
        : Buffer.from([0x81, 126, (data.length >> 8) & 0xff, data.length & 0xff]);
      return Buffer.concat([hdr, data]);
    };
    const decodeWsFrames = (buf, onMsg) => {
      let off = 0;
      while (off + 2 <= buf.length) {
        const len0 = buf[off + 1] & 0x7f;
        const masked = (buf[off + 1] & 0x80) !== 0;
        let p = off + 2;
        let len = len0;
        if (len0 === 126) { if (p + 2 > buf.length) break; len = buf.readUInt16BE(p); p += 2; }
        const maskLen = masked ? 4 : 0;
        if (p + maskLen + len > buf.length) break;
        const mask = masked ? buf.subarray(p, p + 4) : null;
        p += maskLen;
        const payload = Buffer.from(buf.subarray(p, p + len));
        if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        if ((buf[off] & 0x0f) === 0x01) onMsg(payload.toString('utf8'));
        off = p + len;
      }
      return buf.subarray(off);
    };

    const relaySrv = http.createServer((rq, rs) => { rs.writeHead(200); rs.end('ok'); });
    relaySrv.on('upgrade', (rq, sock) => {
      const key = rq.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sock.on('error', () => {});
      activeSock = sock;
      let acc = Buffer.alloc(0);
      sock.on('data', (chunk) => {
        acc = decodeWsFrames(Buffer.concat([acc, chunk]), (text) => {
          if (text === 'ping') { sock.write(encodeWsText('pong')); return; }
          try {
            const msg = JSON.parse(text);
            if (msg.type === 'auth') {
              authedTokens.push(msg.token);
              sock.write(encodeWsText(JSON.stringify({ type: 'ready', bufferedCount: 0 })));
            } else if (msg.type === 'ack') {
              ackedIds.push(msg.id);
            }
          } catch { /* ignore */ }
        });
      });
    });
    await new Promise((r) => relaySrv.listen(0, '127.0.0.1', r));
    const relayBase = `http://127.0.0.1:${relaySrv.address().port}`;
    const relayDir = fs.mkdtempSync(path.join(tmpDir, 'relay-e2e-'));

    const eng1 = await startEngine({ STREAM_TIMER_DISABLE_RELAY: '0', STREAM_TIMER_RELAY_URL: relayBase }, relayDir);
    try {
      const profRes = await req(eng1.base, '/api/profiles', {
        method: 'POST',
        body: { name: 'RelayStreamer', baseCurrency: 'IDR', streamPlatforms: ['youtube'], donationPlatforms: ['tako'] },
      });
      eq(profRes.status, 200, 'relay profile created');
      const secret = profRes.data.profile.webhookSecret;
      const expectedCreds = deriveRelayCredentials(secret);

      const waitActive = async (baseUrl) => {
        for (let i = 0; i < 40; i += 1) {
          const t = (await req(baseUrl, '/api/tunnel')).data;
          if (t.status === 'active') return t;
          await new Promise((r) => setTimeout(r, 80));
        }
        return (await req(baseUrl, '/api/tunnel')).data;
      };
      const t1 = await waitActive(eng1.base);
      eq(t1.mode, 'relay', 'relay mode active by default');
      eq(t1.permanent, true, 'relay marked permanent');
      eq(t1.status, 'active', 'relay connected to mock WS');
      eq(t1.channelId, expectedCreds.channelId, 'deterministic channelId matches webhookSecret');
      eq(authedTokens[0], expectedCreds.wsAuth, 'WS authenticated with derived private wsAuth');

      // Save Tako HMAC secret locally and deliver a signed Tako webhook over the relay WS
      await req(eng1.base, '/api/integrations/tako', { method: 'PUT', body: { enabled: true, webhookSecret: 'tako-relay-sec-99' } });
      const takoPayload = JSON.stringify({ id: 'relay-tako-1', amount: 50000, gifterName: 'RelayDonor', message: 'Permanent!' });
      const takoSig = crypto.createHmac('sha256', 'tako-relay-sec-99').update(takoPayload).digest('hex');
      const frame = JSON.stringify({
        type: 'webhook',
        id: 'msg-relay-1',
        provider: 'tako',
        bodyBase64: Buffer.from(takoPayload, 'utf8').toString('base64'),
        headers: { 'content-type': 'application/json', 'x-tako-signature': takoSig },
        receivedAtMs: Date.now(),
      });
      activeSock.write(encodeWsText(frame));

      for (let i = 0; i < 30 && !ackedIds.includes('msg-relay-1'); i += 1) {
        await new Promise((r) => setTimeout(r, 80));
      }
      assert(ackedIds.includes('msg-relay-1'), 'engine acked relayed webhook');
      const hist1 = (await req(eng1.base, '/api/donations')).data;
      eq(hist1.donations.length, 1, 'relayed Tako donation recorded once');
      eq(hist1.donations[0].gifterName, 'RelayDonor', 'relayed donor name preserved');

      // Redeliver same webhook frame -> idempotent dedup (no double credit)
      activeSock.write(encodeWsText(JSON.stringify({ ...JSON.parse(frame), id: 'msg-relay-1b' })));
      for (let i = 0; i < 30 && !ackedIds.includes('msg-relay-1b'); i += 1) {
        await new Promise((r) => setTimeout(r, 80));
      }
      const hist2 = (await req(eng1.base, '/api/donations')).data;
      eq(hist2.donations.length, 1, 'redelivered webhook deduplicated cleanly');

      // Ephemeral trycloudflare.com URLs cannot be saved as Custom Domain (keeps relay active!)
      const badCustom = await req(eng1.base, '/api/tunnel/custom', {
        method: 'POST',
        body: { url: 'https://dead-example.trycloudflare.com' },
      });
      eq(badCustom.status, 400, 'ephemeral trycloudflare.com custom URL rejected');
      eq(badCustom.data.rejected, true, 'rejection flag returned');
      const tAfterReject = (await req(eng1.base, '/api/tunnel')).data;
      eq(tAfterReject.mode, 'relay', 'relay mode stays active after rejected custom URL');
      eq(tAfterReject.status, 'active', 'relay status stays active after rejected custom URL');
      eng1.child.kill();

      // Restart engine on same dataDir -> channelId & publicUrl stay identical!
      const eng2 = await startEngine({ STREAM_TIMER_DISABLE_RELAY: '0', STREAM_TIMER_RELAY_URL: relayBase }, relayDir);
      try {
        const t2 = await waitActive(eng2.base);
        eq(t2.channelId, t1.channelId, 'channelId stays 100% identical after restart');
        eq(t2.publicUrl, t1.publicUrl, 'publicUrl stays 100% identical after restart');
      } finally {
        eng2.child.kill();
      }
      await new Promise((r) => setTimeout(r, 150));

      // Legacy upgrade migration: stale customTunnelUrl (*.trycloudflare.com) with unset tunnelMode auto-heals to Permanent Relay
      const regPath = path.join(relayDir, 'registry.json');
      const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      reg.customTunnelUrl = 'https://reply-finite-sandra-dimensions.trycloudflare.com';
      delete reg.tunnelMode;
      fs.writeFileSync(regPath, JSON.stringify(reg, null, 2));

      const eng3 = await startEngine({ STREAM_TIMER_DISABLE_RELAY: '0', STREAM_TIMER_RELAY_URL: relayBase }, relayDir);
      try {
        const t3 = await waitActive(eng3.base);
        eq(t3.mode, 'relay', 'stale trycloudflare.com custom URL auto-healed to relay');
        eq(t3.permanent, true, 'auto-healed relay marked permanent');
        eq(t3.status, 'active', 'auto-healed relay connected');
        eq(t3.channelId, t1.channelId, 'auto-healed relay keeps same deterministic channelId');
        const healedReg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
        eq(healedReg.customTunnelUrl, '', 'stale customTunnelUrl cleared in registry.json');
        eq(healedReg.tunnelMode, 'relay', 'tunnelMode persisted as relay in registry.json');
      } finally {
        eng3.child.kill();
      }
    } finally {
      try { eng1.child.kill(); } catch { /* already exited */ }
      relaySrv.close();
    }
    return { relayActive: true, hmacVerified: true, acked: true, restartStable: true };
  },
});

cases.push({
  id: 'E13-trakteer-live-ws-base64-and-saweria-signature',
  async fn() {
    const subscribedChannels = [];
    let trkSock = null;
    const encodeWsText = (str) => {
      const data = Buffer.from(str, 'utf8');
      const hdr = data.length < 126
        ? Buffer.from([0x81, data.length])
        : Buffer.from([0x81, 126, (data.length >> 8) & 0xff, data.length & 0xff]);
      return Buffer.concat([hdr, data]);
    };
    const decodeWsFrames = (buf, onMsg) => {
      let off = 0;
      while (off + 2 <= buf.length) {
        const len0 = buf[off + 1] & 0x7f;
        const masked = (buf[off + 1] & 0x80) !== 0;
        let p = off + 2;
        let len = len0;
        if (len0 === 126) { if (p + 2 > buf.length) break; len = buf.readUInt16BE(p); p += 2; }
        const maskLen = masked ? 4 : 0;
        if (p + maskLen + len > buf.length) break;
        const mask = masked ? buf.subarray(p, p + 4) : null;
        p += maskLen;
        const payload = Buffer.from(buf.subarray(p, p + len));
        if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        if ((buf[off] & 0x0f) === 0x01) onMsg(payload.toString('utf8'));
        off = p + len;
      }
      return buf.subarray(off);
    };

    const trkWsSrv = http.createServer((rq, rs) => { rs.writeHead(200); rs.end('ok'); });
    trkWsSrv.on('upgrade', (rq, sock) => {
      const key = rq.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sock.on('error', () => {});
      trkSock = sock;
      sock.write(encodeWsText(JSON.stringify({ event: 'pusher:connection_established', data: JSON.stringify({ socket_id: '1.1', activity_timeout: 30 }) })));
      let acc = Buffer.alloc(0);
      sock.on('data', (chunk) => {
        acc = decodeWsFrames(Buffer.concat([acc, chunk]), (text) => {
          try {
            const pkt = JSON.parse(text);
            if (pkt.event === 'pusher:subscribe' && pkt.data?.channel) {
              subscribedChannels.push(pkt.data.channel);
            }
          } catch { /* ignore */ }
        });
      });
    });
    await new Promise((r) => trkWsSrv.listen(0, '127.0.0.1', r));
    const trkWsUrl = `ws://127.0.0.1:${trkWsSrv.address().port}/app/test`;
    const trkDir = fs.mkdtempSync(path.join(tmpDir, 'trk-e2e-'));

    const engTrk = await startEngine({ STREAM_TIMER_DISABLE_RELAY: '1', TRAKTEER_WS_URL: trkWsUrl }, trkDir);
    try {
      const profRes = await req(engTrk.base, '/api/profiles', {
        method: 'POST',
        body: { name: 'TrakteerStreamer', baseCurrency: 'IDR', streamPlatforms: ['youtube'], donationPlatforms: ['trakteer', 'saweria'] },
      });
      eq(profRes.status, 200, 'Trakteer profile created');
      const urlSecret = profRes.data.profile.webhookSecret;

      const rawHash = 'e13-channel-hash-xyz';
      const b64ChannelId = Buffer.from(rawHash, 'utf8').toString('base64');
      await req(engTrk.base, '/api/integrations/trakteer', {
        method: 'PUT',
        body: { enabled: true, channelId: b64ChannelId },
      });

      for (let i = 0; i < 40 && subscribedChannels.length < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 60));
      }
      assert(subscribedChannels.includes(`creator-stream.${rawHash}`), 'subscribed to decoded creator-stream.<hash>');
      assert(subscribedChannels.includes(`creator-stream-test.${rawHash}`), 'subscribed to decoded creator-stream-test.<hash>');

      // Push official trws-data.example.json payload with "Rp 5.000" and bare Giphy ID
      trkSock.write(encodeWsText(JSON.stringify({
        event: 'Illuminate\\Notifications\\Events\\BroadcastNotificationCreated',
        channel: `creator-stream.${rawHash}`,
        data: {
          type: 'new-tip-success',
          data: {
            supporter_name: 'Seseorang',
            unit: 'Cendol',
            quantity: 2,
            supporter_message: 'Selalu Berkarya!',
            price: 'Rp 5.000',
            media: { gif: '3oEduQAsYcJKQH2XSi' },
          },
        },
      })));

      let dons = [];
      for (let i = 0; i < 30; i += 1) {
        dons = (await req(engTrk.base, '/api/donations')).data.donations || [];
        if (dons.length >= 1) break;
        await new Promise((r) => setTimeout(r, 70));
      }
      eq(dons.length, 1, 'Trakteer WS tip recorded');
      eq(dons[0].gifterName, 'Seseorang', 'Trakteer supporter_name preserved');
      eq(dons[0].grossAmount, 5000, 'Trakteer "Rp 5.000" parsed to 5000 IDR');

      // Saweria official Saweria-Callback-Signature verification
      const sawStreamKey = 'saweria-key-e13';
      await req(engTrk.base, '/api/integrations/saweria', {
        method: 'PUT',
        body: { enabled: true, webhookSecret: sawStreamKey },
      });
      const sawPayloadObj = {
        version: '2022.01',
        id: 'saw-e13-1',
        amount_raw: 25000,
        donator_name: 'SaweriaSupporter',
        donator_email: 'sup@example.com',
        message: 'Gas!',
      };
      const sawRaw = JSON.stringify(sawPayloadObj);
      const sawMsg = `${sawPayloadObj.version}${sawPayloadObj.id}${sawPayloadObj.amount_raw}${sawPayloadObj.donator_name}${sawPayloadObj.donator_email}`;
      const goodSig = crypto.createHmac('sha256', sawStreamKey).update(sawMsg).digest('hex');

      const badSaw = await req(engTrk.base, `/api/ingest/saweria/${urlSecret}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'saweria-callback-signature': '0'.repeat(64) },
        body: sawPayloadObj,
      });
      eq(badSaw.status, 403, 'Saweria rejects bad Saweria-Callback-Signature');

      const okSaw = await req(engTrk.base, `/api/ingest/saweria/${urlSecret}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'saweria-callback-signature': goodSig },
        body: sawPayloadObj,
      });
      eq(okSaw.status, 200, 'Saweria accepts valid official Saweria-Callback-Signature');
      eq(okSaw.data.grossAmount, 25000, 'Saweria donation credited');
    } finally {
      try { engTrk.child.kill(); } catch { /* already exited */ }
      trkWsSrv.close();
    }
    return { trakteerWsBase64: true, trakteerRpParsed: true, saweriaHmacVerified: true };
  },
});

cases.push({
  id: 'E14-mediashare-safety-shield-hold-blocklist-and-ai',
  async fn() {
    let aiModeReply = 'safe';
    let aiCalls = 0;
    const mockAiSrv = http.createServer((rq, rs) => {
      if (rq.url !== '/chat/completions') { rs.writeHead(404); rs.end(); return; }
      let body = '';
      rq.on('data', (c) => { body += c; });
      rq.on('end', () => {
        aiCalls += 1;
        if (aiModeReply === 'error') {
          rs.writeHead(500, { 'content-type': 'application/json' });
          rs.end(JSON.stringify({ error: 'upstream_500' }));
          return;
        }
        const reply = aiModeReply === 'nsfw'
          ? '{"verdict":"nsfw","confidence":0.96,"categories":["nudity"],"reason":"explicit visual"}'
          : '{"verdict":"safe","confidence":0.98,"categories":[],"reason":"clean"}';
        rs.writeHead(200, { 'content-type': 'application/json' });
        rs.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
      });
    });
    const mockFeedSrv = http.createServer((rq, rs) => {
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ entries: [{ key: 'youtube:commBadVid9', reason: 'community_ban' }] }));
    });
    await new Promise((r) => mockAiSrv.listen(0, '127.0.0.1', r));
    await new Promise((r) => mockFeedSrv.listen(0, '127.0.0.1', r));

    const aiBase = `http://127.0.0.1:${mockAiSrv.address().port}`;
    const feedUrl = `http://127.0.0.1:${mockFeedSrv.address().port}/feed.json`;
    const safeDir = fs.mkdtempSync(path.join(tmpDir, 'safety-e14-'));
    const engSafe = await startEngine({
      STREAM_TIMER_DISABLE_RELAY: '1',
      STREAM_TIMER_AI_SAFETY_BASE_URL: aiBase,
      STREAM_TIMER_MEDIA_ALLOW_LOOPBACK: '1',
    }, safeDir);

    try {
      const prof = await req(engSafe.base, '/api/profiles', {
        method: 'POST',
        body: { name: 'SafeStreamer', baseCurrency: 'USD', streamPlatforms: ['youtube'], donationPlatforms: ['tako'] },
      });
      eq(prof.status, 200, 'Safety profile created');
      const pid = prof.data.profile.id;

      const waitQ = async (pred, label) => {
        for (let i = 0; i < 40; i += 1) {
          const snap = (await req(engSafe.base, '/api/alerts/queue')).data;
          if (pred(snap)) return snap;
          await new Promise((r) => setTimeout(r, 70));
        }
        throw new Error(`Timeout waiting for ${label}`);
      };

      // 1. Hold Mode = 'all': text-only plays immediately, media is held until approved
      await req(engSafe.base, '/api/alerts/config', {
        method: 'PUT',
        body: { mediashare: { safety: { holdMode: 'all', blocklistEnabled: true, aiEnabled: false } } },
      });
      const txtRes = await req(engSafe.base, '/api/alerts/test', { method: 'POST', body: { kind: 'alert', gifterName: 'TextDonor', message: 'Hi!' } });
      eq(txtRes.status, 200, 'text alert enqueued');
      const qTxt = await waitQ((s) => s.current?.gifterName === 'TextDonor', 'text alert playing immediately');
      await req(engSafe.base, '/api/alerts/ack', { method: 'POST', body: { itemId: qTxt.current.itemId, outcome: 'done' } });

      const holdRes = await req(engSafe.base, '/api/alerts/test', { method: 'POST', body: { kind: 'media', gifterName: 'HoldDonor', mediaUrl: 'https://x.com/mock/status/100' } });
      eq(holdRes.data.held, true, 'media held on enqueue');
      const qHeld = await waitQ((s) => s.heldCount === 1, 'held list populated');
      eq(qHeld.current, null, 'held media does not auto-play');

      await req(engSafe.base, '/api/alerts/control', { method: 'POST', body: { action: 'approve', itemId: holdRes.data.itemId } });
      const qApproved = await waitQ((s) => s.current?.gifterName === 'HoldDonor' && s.current.media, 'approved media plays');
      eq(qApproved.current.media.kind, 'video', 'approved X video playing');

      // 2. Panic Block URL while playing -> skips, adds to local blocklist, and blocks repeat URL
      await req(engSafe.base, '/api/alerts/control', { method: 'POST', body: { action: 'block_media', itemId: qApproved.current.itemId } });
      await waitQ((s) => !s.current, 'blocked current item stopped');
      const repeatRes = await req(engSafe.base, '/api/alerts/test', {
        method: 'POST',
        body: { kind: 'media', gifterName: 'RepeatBad', message: 'watch this', mediaUrl: 'https://x.com/mock/status/100' },
      });
      eq(repeatRes.data.note, 'blocklist_blocked', 'repeat blocked URL rejected');
      const qRep = await waitQ((s) => s.current?.gifterName === 'RepeatBad', 'blocked repeat falls back to text');
      eq(qRep.current.media, null, 'blocked repeat has no media');
      eq(qRep.current.message, 'watch this', 'blocked URL stripped from display message');
      await req(engSafe.base, '/api/alerts/control', { method: 'POST', body: { action: 'skip' } });

      // 3. Reject held media -> plays text alert only without leaking URL
      const rejRes = await req(engSafe.base, '/api/alerts/test', {
        method: 'POST',
        body: { kind: 'media', gifterName: 'RejDonor', message: 'check', mediaUrl: 'https://x.com/mock/status/200' },
      });
      await waitQ((s) => s.heldCount === 1, 'second media held');
      await req(engSafe.base, '/api/alerts/control', { method: 'POST', body: { action: 'reject_media', itemId: rejRes.data.itemId } });
      const qRej = await waitQ((s) => s.current?.gifterName === 'RejDonor', 'rejected item plays text-only');
      eq(qRej.current.media, null, 'rejected media stripped');
      eq(qRej.current.message, 'check', 'rejected URL stripped from message');
      await req(engSafe.base, '/api/alerts/control', { method: 'POST', body: { action: 'skip' } });

      // 4. Community blocklist sync
      const syncOut = await req(engSafe.base, '/api/alerts/safety/blocklist/sync', { method: 'POST', body: { feedUrl } });
      eq(syncOut.status, 200, 'community feed sync 200');
      eq(syncOut.data.communityCount, 1, '1 community entry synced');
      const commHit = await req(engSafe.base, '/api/alerts/test', {
        method: 'POST',
        body: { kind: 'media', gifterName: 'CommBad', message: 'bad yt', mediaUrl: 'https://www.youtube.com/watch?v=commBadVid9' },
      });
      eq(commHit.data.note, 'blocklist_blocked', 'community blocklist blocks matching YouTube ID');
      await waitQ((s) => s.current?.gifterName === 'CommBad', 'community blocked falls back to text');
      await req(engSafe.base, '/api/alerts/control', { method: 'POST', body: { action: 'skip' } });

      // 5. BYOK AI Pre-Screen: secret hygiene + Safe -> Play, NSFW + Hold -> Held, NSFW + Block -> Text, Error + Hold -> Held
      const secretVal = 'sk-or-secret-test-99998888';
      const secPut = await req(engSafe.base, '/api/alerts/safety/secret', { method: 'PUT', body: { apiKey: secretVal } });
      eq(secPut.data.hasApiKey, true, 'API key saved');
      assert(!JSON.stringify(secPut.data).includes(secretVal), 'API key never returned in secret PUT');

      const stRes = await req(engSafe.base, '/api/alerts/safety/status');
      assert(!JSON.stringify(stRes.data).includes(secretVal), 'API key never returned in safety status');
      const bkRes = await req(engSafe.base, `/api/profiles/${pid}/backup`);
      assert(!JSON.stringify(bkRes.data).includes(secretVal), 'API key never exported in .stbackup');

      await req(engSafe.base, '/api/alerts/config', {
        method: 'PUT',
        body: { mediashare: { safety: { holdMode: 'off', aiEnabled: true, aiMode: 'simple', aiPreset: 'openrouter', aiOnFlag: 'hold', aiOnError: 'hold' } } },
      });

      const testAi = await req(engSafe.base, '/api/alerts/safety/test-ai', { method: 'POST', body: {} });
      eq(testAi.status, 200, 'test-ai succeeded against mock AI');

      aiModeReply = 'safe';
      await req(engSafe.base, '/api/alerts/test', { method: 'POST', body: { kind: 'media', gifterName: 'AiSafe', mediaUrl: 'https://x.com/mock/status/200' } });
      const qAiSafe = await waitQ((s) => s.current?.gifterName === 'AiSafe' && s.current.media, 'AI safe plays');
      eq(qAiSafe.current.media.kind, 'images', 'AI safe X photos played');
      await req(engSafe.base, '/api/alerts/control', { method: 'POST', body: { action: 'skip' } });

      aiModeReply = 'nsfw';
      await req(engSafe.base, '/api/alerts/test', { method: 'POST', body: { kind: 'media', gifterName: 'AiHold', mediaUrl: 'https://x.com/mock/status/200' } });
      const qAiHold = await waitQ((s) => s.held.some((h) => h.gifterName === 'AiHold'), 'AI NSFW held for review');
      eq(qAiHold.held.find((h) => h.gifterName === 'AiHold').review.aiVerdict, 'nsfw', 'AI verdict recorded on held item');

      await req(engSafe.base, '/api/alerts/config', { method: 'PUT', body: { mediashare: { safety: { aiOnFlag: 'block' } } } });
      await req(engSafe.base, '/api/alerts/test', { method: 'POST', body: { kind: 'media', gifterName: 'AiBlock', mediaUrl: 'https://x.com/mock/status/200' } });
      const qAiBlock = await waitQ((s) => s.current?.gifterName === 'AiBlock', 'AI NSFW auto-blocked to text');
      eq(qAiBlock.current.media, null, 'AI auto-block strips media');
      eq(qAiBlock.current.note, 'ai_blocked', 'ai_blocked note recorded');
      await req(engSafe.base, '/api/alerts/control', { method: 'POST', body: { action: 'skip' } });

      aiModeReply = 'error';
      await req(engSafe.base, '/api/alerts/test', { method: 'POST', body: { kind: 'media', gifterName: 'AiErr', mediaUrl: 'https://x.com/mock/status/200' } });
      const qAiErr = await waitQ((s) => s.held.some((h) => h.gifterName === 'AiErr'), 'AI 500 fail-safes to Hold');
      eq(qAiErr.held.find((h) => h.gifterName === 'AiErr').review.reason, 'ai_error', 'ai_error reason recorded');
      assert(aiCalls >= 4, 'AI endpoint was invoked');
    } finally {
      try { engSafe.child.kill(); } catch { /* already exited */ }
      mockAiSrv.close();
      mockFeedSrv.close();
    }
    return { holdMode: true, blocklist: true, aiSafety: true, secretHygiene: true };
  },
});

cases.push({
  id: 'E15-clock-overlay-ssr-auth-and-config-persistence',
  async fn() {
    const profRes = await req(eng.base, '/api/profiles', {
      method: 'POST',
      body: { name: 'ClockStreamer', baseCurrency: 'IDR', streamPlatforms: ['youtube'], donationPlatforms: ['tako'] },
    });
    eq(profRes.status, 200, 'clock profile created');
    const pid = profRes.data.profile.id;
    const tok = profRes.data.profile.readToken;

    // 1. Default Byte-1 SSR transparent /source/clock + 401 bad token guard
    const ssrRes = await req(eng.base, `/source/clock?profile=${encodeURIComponent(pid)}&token=${encodeURIComponent(tok)}`);
    eq(ssrRes.status, 200, '/source/clock returns 200');
    const ssrHtml = ssrRes.data.toString('utf8');
    assert(ssrHtml.includes('<html lang="en" data-bg="transparent">'), '/source/clock root is transparent on byte 1');
    assert(ssrHtml.includes('data-pos="bottom-left"'), '/source/clock default position SSR');
    assert(ssrHtml.includes('window.__INITIAL_CLOCK__ = {'), '/source/clock hydrates initial config');
    eq((await req(eng.base, `/source/clock?profile=${encodeURIComponent(pid)}&token=invalid-tok`)).status, 401, '/source/clock rejects invalid token');

    // 2. Partial PUT preserves Timer fields when updating Clock, and preserves Clock when updating Timer
    const putTimer = await req(eng.base, '/api/overlay-config', {
      method: 'PUT',
      body: { timerName: 'Subathon Live', bgMode: 'dark' },
    });
    eq(putTimer.status, 200, 'PUT timer overlay config ok');
    const putClk = await req(eng.base, '/api/overlay-config', {
      method: 'PUT',
      body: { clock: { format: '12h', showSeconds: false, bgMode: 'chroma', position: 'top-right', label: 'WIB TIME', scale: 120, compact: true } },
    });
    eq(putClk.status, 200, 'PUT clock overlay config ok');
    eq(putClk.data.timerName, 'Subathon Live', 'updating clock preserves timerName');
    eq(putClk.data.clock.format, '12h', 'clock format persisted');
    eq(putClk.data.clock.showSeconds, false, 'clock showSeconds persisted');
    eq(putClk.data.clock.bgMode, 'chroma', 'clock bgMode persisted');

    const putTimerAgain = await req(eng.base, '/api/overlay-config', {
      method: 'PUT',
      body: { timerName: 'Updated Timer' },
    });
    eq(putTimerAgain.data.clock.format, '12h', 'updating timer preserves clock format');
    eq(putTimerAgain.data.clock.label, 'WIB TIME', 'updating timer preserves clock label');

    // 3. Query param compact override renders compact class in SSR
    const ssrCompact = (await req(eng.base, `/source/clock?profile=${encodeURIComponent(pid)}&token=${encodeURIComponent(tok)}&compact=1&bg=transparent`)).data.toString('utf8');
    assert(ssrCompact.includes('is-compact'), 'SSR renders is-compact class');
    assert(ssrCompact.includes('data-bg="transparent"'), 'query bg override works on SSR');

    // 4. .stbackup export + import preserves clock overlay configuration
    const bk = await req(eng.base, `/api/profiles/${encodeURIComponent(pid)}/backup`);
    eq(bk.status, 200, 'backup ok');
    const imp = await req(eng.base, '/api/profiles/import', { method: 'POST', body: bk.data });
    eq(imp.status, 200, 'import ok');
    await req(eng.base, '/api/profiles/switch', { method: 'POST', body: { profileId: imp.data.profile.id } });
    const impOv = await req(eng.base, '/api/overlay-config');
    eq(impOv.data.clock.format, '12h', 'imported profile preserves clock format');
    eq(impOv.data.clock.position, 'top-right', 'imported profile preserves clock position');
    eq(impOv.data.clock.scale, 120, 'imported profile preserves clock scale');

    // Restore original profile
    await req(eng.base, '/api/profiles/switch', { method: 'POST', body: { profileId: pid } });
    return { ssr: true, auth: true, partialMerge: true, backup: true };
  },
});

try {
  const results = await runCases(cases);
  console.log(JSON.stringify(summarize(results)));
  for (const r of results.filter((x) => x.verdict !== 'pass')) console.error(r);
  process.exitCode = results.some((x) => x.verdict === 'fail') ? 1 : 0;
} finally {
  eng.child.kill();
  mockX.close();
  await new Promise((r) => setTimeout(r, 250));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
