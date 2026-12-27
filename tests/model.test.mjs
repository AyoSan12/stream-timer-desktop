import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  applyCommand, snapshotOf, effectiveRemainingMs,
  buildDefaultRulesForCurrency, resolveTransactionCredit,
  matchYoutubeLevel, normalizeYoutubeLevelKey,
} from '../engine/domain.js';
import { convertCrossCurrency, BASELINE_RATES_PER_USD } from '../engine/fx.js';
import {
  buildDefaultFinanceConfig, calculateFinanceBreakdown, buildFinanceReport,
  exportFinanceCsv, exportFinanceJson, exportFinanceMarkdown,
  exportFinanceHtmlReport, exportFinanceXlsx,
} from '../engine/finance.js';
import { normalizeStreamlabsEvent } from '../engine/sockets/streamlabs.js';
import { parseWebhookRequest, parseTrakteerAmount, resolveTrakteerChannels } from '../engine/sockets/global-sockets.js';
import { DONATION_PLATFORMS } from '../engine/platforms.js';
import {
  buildDefaultGoal,
  computeGoalProgress,
  formatGoalAmount,
} from '../engine/goals.js';
import { detectMediaUrl, detectMediaFromPayload, cleanMessageUrls, calculateMediaPlayback, isProviderNsfw } from '../engine/media-url.js';
import {
  ALERT_ANIMATIONS_IN, ALERT_ANIMATIONS_OUT, PLATFORM_META_DISPLAY, platformDisplay, niceRoundedAmount,
  buildDefaultAlertConfig, buildDefaultMediashareConfig, sanitizeAlertConfig, sanitizeMediashareConfig, formatAlertSupportLine,
} from '../engine/alerts-defaults.js';
import { redactPayload, redactHeaders } from '../engine/payload-log.js';
import { validateYtdlpUrl } from '../engine/ytdlp.js';
import { isPrivateAddress } from '../engine/media-resolver.js';
import {
  canonicalMediaFingerprint,
  shouldHoldMedia,
  parseAiModerationJson,
  isAiVerdictFlagged,
  createBlocklistStore,
} from '../engine/media-safety.js';
import { sanitizeClockOverlayConfig } from '../engine/mutation.js';
import { DEFAULT_CLOCK_OVERLAY_CONFIG } from '../engine/profiles.js';
import { formatClockDisplay, nextClockTickDelayMs, isValidIanaTimeZone } from '../ui/js/clock-format.js';
import { assert, eq, runCases, summarize } from './harness.mjs';

const cases = [];

cases.push({
  id: 'M1-timer-anti-drift-exact-milliseconds',
  fn() {
    const T0 = 1_750_000_000_000;
    let s = { state: 'paused', deadlineMs: null, pausedRemainingMs: 60_000, revision: 0, updatedAtMs: T0 };
    s = applyCommand(s, { type: 'resume' }, T0).state;
    eq(s.deadlineMs, T0 + 60_000, 'resume anchors exact deadline');
    s = applyCommand(s, { type: 'add', amountMs: 600_000 }, T0 + 12_345).state;
    eq(s.deadlineMs, T0 + 660_000, 'add extends deadline directly with 0 ms drift');
    s = applyCommand(s, { type: 'pause' }, T0 + 25_000).state;
    eq(s.pausedRemainingMs, 635_000, 'pause freezes exact remaining ms');
    const snap = snapshotOf(s, T0 + 999_999);
    eq(snap.remainingMs, 635_000, 'paused timer never drifts');
    return { ok: true };
  },
});

cases.push({
  id: 'M2-dynamic-base-currency-cross-fx-and-tiers',
  fn() {
    const rates = { ...BASELINE_RATES_PER_USD, USD: 1, JPY: 150, IDR: 18_000, EUR: 0.9, BRL: 5, KRW: 1350 };
    // Japanese streamer (baseCurrency = JPY) receives $10 USD Super Chat -> ¥1,500 JPY
    eq(convertCrossCurrency(10, 'USD', 'JPY', rates), 1500, '$10 USD -> 1,500 JPY');
    // US streamer (baseCurrency = USD) receives ¥1,500 JPY Super Chat -> $10.00 USD
    eq(convertCrossCurrency(1500, 'JPY', 'USD', rates), 10, '1,500 JPY -> $10.00 USD');
    // Indonesian streamer (baseCurrency = IDR) receives 20 BRL LivePix -> Rp 72.000
    eq(convertCrossCurrency(20, 'BRL', 'IDR', rates), 72_000, '20 BRL -> Rp 72.000');

    const usdRules = buildDefaultRulesForCurrency('USD', rates);
    const sc = normalizeStreamlabsEvent({
      type: 'superchat',
      for: 'youtube_account',
      message: [{ id: 'sc-1', name: 'Kenji', amount: 1_500_000_000, displayString: '¥1,500', currency: 'JPY' }],
    }, usdRules, { ratesPerUsd: rates });
    eq(sc[0].grossAmount, 10, '¥1,500 micros -> $10 USD base');
    eq(sc[0].creditMs, 3_600_000, '$10 USD hits $10 tier (1h)');

    const jpyRules = buildDefaultRulesForCurrency('JPY', rates);
    const jpyTip = resolveTransactionCredit({ kind: 'cash_tip', amount: 20, currency: 'USD' }, jpyRules, { ratesPerUsd: rates });
    eq(jpyTip.grossAmount, 3000, '$20 USD -> ¥3,000 JPY');
    eq(jpyTip.creditMs, 3_600_000, '¥3,000 hits ¥2,000 JPY tier (1h)');
    return { usdGross: sc[0].grossAmount, jpyGross: jpyTip.grossAmount };
  },
});

cases.push({
  id: 'M3-global-regional-webhooks-and-country-catalog',
  fn() {
    assert(DONATION_PLATFORMS.length >= 15, 'at least 15 global & regional platforms cataloged');
    const rates = { ...BASELINE_RATES_PER_USD, USD: 1, KRW: 1350, BRL: 5, TWD: 30, IDR: 16_000 };
    const usdRules = buildDefaultRulesForCurrency('USD', rates);

    // Ko-fi form-urlencoded with verification_token
    const kofiPayload = `data=${encodeURIComponent(JSON.stringify({ verification_token: 'kofi-sec', from_name: 'Maya', amount: '12.50', currency: 'USD', message: 'Coffee!', kofi_transaction_id: 'kf-1' }))}`;
    const kofi = parseWebhookRequest({ providerId: 'kofi', rawBody: kofiPayload, headers: { 'content-type': 'application/x-www-form-urlencoded' }, secret: 'kofi-sec', rulesConfig: usdRules, fxState: { ratesPerUsd: rates } });
    assert(kofi.ok, 'Ko-fi verified & parsed');
    eq(kofi.event.grossAmount, 12.5, 'Ko-fi $12.50 preserved');

    // Naver Chzzk Korea Cheese (13,500 KRW -> $10 USD)
    const chzzkRaw = JSON.stringify({ data: { nickname: 'Minji', payAmount: 13500, currency: 'KRW', donationText: 'Cheese!', eventId: 'cz-1' } });
    const chzzk = parseWebhookRequest({ providerId: 'chzzk', rawBody: chzzkRaw, headers: { 'content-type': 'application/json' }, urlTokenValid: true, rulesConfig: usdRules, fxState: { ratesPerUsd: rates } });
    assert(chzzk.ok, 'Chzzk parsed');
    eq(chzzk.event.grossAmount, 10, '13,500 KRW -> $10.00 USD');

    // LivePix Brazil (5000 cents = 50 BRL -> $10 USD)
    const pixRaw = JSON.stringify({ resource: { id: 'px-1', username: 'Lucas', amount: 5000, currency: 'BRL', message: 'Salve!' } });
    const pix = parseWebhookRequest({ providerId: 'livepix', rawBody: pixRaw, headers: { 'content-type': 'application/json' }, urlTokenValid: true, rulesConfig: usdRules, fxState: { ratesPerUsd: rates } });
    assert(pix.ok, 'LivePix parsed');
    eq(pix.event.grossAmount, 10, '5000 cents (50 BRL) -> $10.00 USD');

    // ECPay Taiwan (300 TWD -> $10 USD)
    const ecRaw = 'MerchantTradeNo=ec-1&TradeAmt=300&CustomField1=Wei&CustomField2=GG';
    const ec = parseWebhookRequest({ providerId: 'ecpay', rawBody: ecRaw, headers: { 'content-type': 'application/x-www-form-urlencoded' }, urlTokenValid: true, rulesConfig: usdRules, fxState: { ratesPerUsd: rates } });
    assert(ec.ok, 'ECPay form parsed with valid URL token');
    eq(ec.event.grossAmount, 10, '300 TWD -> $10.00 USD');

    return { platforms: DONATION_PLATFORMS.length };
  },
});

cases.push({
  id: 'M5-production-webhook-protocols-all-platforms',
  fn() {
    const rates = { ...BASELINE_RATES_PER_USD, USD: 1, IDR: 16000, BRL: 5, TWD: 30 };
    const idrRules = buildDefaultRulesForCurrency('IDR', rates);
    const usdRules = buildDefaultRulesForCurrency('USD', rates);

    // 1. Tako.id: exact official X-Tako-Signature over JSON.stringify(body) EVEN when raw HTTP body has pretty whitespace!
    const takoObj = { event: 'payment.success', data: { id: 'tako-001', amount: 50000, price: 50000, gifterName: 'Raka', message: 'Semangat!' } };
    const takoPrettyRaw = JSON.stringify(takoObj, null, 2);
    const takoSig = crypto.createHmac('sha256', 'tako-token-xyz').update(JSON.stringify(takoObj)).digest('hex');
    const takoOk = parseWebhookRequest({
      providerId: 'tako',
      rawBody: takoPrettyRaw,
      headers: { 'content-type': 'application/json', 'x-tako-signature': takoSig },
      platformSecret: 'tako-token-xyz',
      urlTokenValid: true,
      rulesConfig: idrRules,
      fxState: { ratesPerUsd: rates },
    });
    assert(takoOk.ok, 'Tako.id nested payment.success + X-Tako-Signature (JSON.stringify canonical) accepted');
    eq(takoOk.event.grossAmount, 50000, 'Tako amount = 50000 IDR');
    eq(takoOk.event.payload.gifterName, 'Raka', 'Tako gifterName extracted');

    // 2. Tako.id with empty token -> secured by URL path token
    const takoOpen = parseWebhookRequest({
      providerId: 'tako',
      rawBody: JSON.stringify({ id: 'tako-002', gifterName: 'Nadia', amount: 25000, message: 'Test' }),
      headers: { 'content-type': 'application/json' },
      platformSecret: '',
      urlTokenValid: true,
      rulesConfig: idrRules,
      fxState: { ratesPerUsd: rates },
    });
    assert(takoOpen.ok, 'Tako.id with empty webhook token accepted via secret URL path');
    // Without URL token AND without secret -> rejected 403
    const takoNoAuth = parseWebhookRequest({
      providerId: 'tako',
      rawBody: JSON.stringify({ id: 'tako-003', amount: 25000 }),
      headers: { 'content-type': 'application/json' },
      platformSecret: '',
      urlTokenValid: false,
      rulesConfig: idrRules,
      fxState: { ratesPerUsd: rates },
    });
    eq(takoNoAuth.status, 403, 'Unauthorized hit without URL token or secret rejected (403)');

    // 3. Saweria: real unsigned JSON payload secured by secret URL path
    const saw = parseWebhookRequest({
      providerId: 'saweria',
      rawBody: JSON.stringify({ version: '2022.01', id: 'saw-99', type: 'donation', amount_raw: 69420, cut: 3471, donator_name: 'Someguy', message: 'Hi!' }),
      headers: { 'content-type': 'application/json' },
      platformSecret: '',
      urlTokenValid: true,
      rulesConfig: idrRules,
      fxState: { ratesPerUsd: rates },
    });
    assert(saw.ok, 'Saweria real unsigned webhook accepted via secret URL path');
    eq(saw.event.grossAmount, 69420, 'Saweria amount_raw = 69420 IDR');

    // 4. Buy Me a Coffee: official `response` wrapper + x-signature-sha256
    const bmcRaw = JSON.stringify({ response: { support_id: 777, supporter_name: 'Elena', total_amount: '15.00', currency: 'USD', support_note: 'Coffee!' } });
    const bmcSig = crypto.createHmac('sha256', 'bmc-sec').update(bmcRaw).digest('hex');
    const bmc = parseWebhookRequest({
      providerId: 'buymeacoffee',
      rawBody: bmcRaw,
      headers: { 'content-type': 'application/json', 'x-signature-sha256': bmcSig },
      platformSecret: 'bmc-sec',
      rulesConfig: usdRules,
      fxState: { ratesPerUsd: rates },
    });
    assert(bmc.ok, 'Buy Me a Coffee response wrapper + x-signature-sha256 accepted');
    eq(bmc.event.grossAmount, 15, 'BMC $15.00 USD');

    // 5. Tiltify v5: Base64 HMAC-SHA256 of `${X-Tiltify-Timestamp}.${rawBody}`
    const tiltRaw = JSON.stringify({ data: { id: 'tf-1', donor_name: 'CharityFan', amount: { value: '25.00', currency: 'USD' }, donor_comment: 'For kids!' } });
    const tiltTs = '1795338000';
    const tiltSig = crypto.createHmac('sha256', 'tilt-key').update(`${tiltTs}.${tiltRaw}`).digest('base64');
    const tilt = parseWebhookRequest({
      providerId: 'tiltify',
      rawBody: tiltRaw,
      headers: { 'content-type': 'application/json', 'x-tiltify-timestamp': tiltTs, 'x-tiltify-signature': tiltSig },
      platformSecret: 'tilt-key',
      rulesConfig: usdRules,
      fxState: { ratesPerUsd: rates },
    });
    assert(tilt.ok, 'Tiltify v5 timestamp.rawBody Base64 HMAC accepted');
    eq(tilt.event.grossAmount, 25, 'Tiltify $25.00 USD');

    // 6. LivePix (BR): integer cents `1000` -> R$ 10.00 BRL -> $2.00 USD (at 5 BRL/USD)
    const pix = parseWebhookRequest({
      providerId: 'livepix',
      rawBody: JSON.stringify({ id: 'pix-1', username: 'Joao', message: 'Salve!', amount: 1000, currency: 'BRL' }),
      headers: { 'content-type': 'application/json' },
      urlTokenValid: true,
      rulesConfig: usdRules,
      fxState: { ratesPerUsd: rates },
    });
    assert(pix.ok, 'LivePix cents webhook parsed');
    eq(pix.event.payload.originalAmount, 10, 'LivePix 1000 cents converted to 10.00 BRL (not 1000!)');
    eq(pix.event.grossAmount, 2, '10 BRL -> $2.00 USD');

    // 7. SociaBuzz nested data + x-webhook-token
    const sb = parseWebhookRequest({
      providerId: 'sociabuzz',
      rawBody: JSON.stringify({ event: 'tribe_support', data: { transaction_id: 'sb-1', amount_raw: 32000, currency: 'IDR', supporter: 'Dina', message: 'Gas!' } }),
      headers: { 'content-type': 'application/json', 'x-webhook-token': 'sb-tok' },
      platformSecret: 'sb-tok',
      rulesConfig: usdRules,
      fxState: { ratesPerUsd: rates },
    });
    assert(sb.ok, 'SociaBuzz nested data + x-webhook-token accepted');
    eq(sb.event.grossAmount, 2, '32000 IDR -> $2.00 USD');

    // 8. Trakteer HTTP X-Webhook-Token
    const trk = parseWebhookRequest({
      providerId: 'trakteer',
      rawBody: JSON.stringify({ transaction_id: 'trk-1', type: 'tip', supporter_name: 'Egis', supporter_message: 'Mantap', price: 16000, quantity: 1 }),
      headers: { 'content-type': 'application/json', 'x-webhook-token': 'trk-tok' },
      platformSecret: 'trk-tok',
      rulesConfig: usdRules,
      fxState: { ratesPerUsd: rates },
    });
    assert(trk.ok, 'Trakteer HTTP X-Webhook-Token accepted');
    eq(trk.event.grossAmount, 1, '16000 IDR -> $1.00 USD');

    return { verifiedProtocols: 8 };
  },
});

cases.push({
  id: 'M4-dynamic-currency-finance-and-5-exporters',
  fn() {
    const usdFin = buildDefaultFinanceConfig('USD');
    // Streamlabs Tip $100: 2.9% ($2.90) + $0.30 fixed = $3.20 deduction -> Net $96.80
    const sl = calculateFinanceBreakdown(100, 'streamlabs', usdFin);
    eq(sl.paymentFee, 2.9, '2.9% payment fee = $2.90');
    eq(sl.fixedFee, 0.3, 'fixed fee = $0.30');
    eq(sl.totalDeductions, 3.2, 'total deductions = $3.20');
    eq(sl.netAmount, 96.8, 'net = $96.80');

    // Chzzk 20% platform cut on $50 = $10 -> Net $40
    const cz = calculateFinanceBreakdown(50, 'chzzk', usdFin);
    eq(cz.platformFee, 10, 'Chzzk 20% = $10');
    eq(cz.netAmount, 40, 'Chzzk Net = $40');

    const rep = buildFinanceReport([
      { eventId: 'e1', provider: 'streamlabs', grossAmount: 100, currency: 'USD', creditMs: 3_600_000, appliedAtMs: 1000, payload: { gifterName: 'Sam', originalAmount: 100, originalCurrency: 'USD' } },
      { eventId: 'e2', provider: 'chzzk', grossAmount: 50, currency: 'USD', creditMs: 3_600_000, appliedAtMs: 2000, payload: { gifterName: 'Minji', originalAmount: 67500, originalCurrency: 'KRW' } },
    ], [{ sessionId: 'session-1', seqNum: 1, label: 'Global Stream #1', startedAtMs: 0, endedAtMs: null, createdAtMs: 0 }], usdFin, { session: 'current' });

    eq(rep.summary.grossAmount, 150, 'Total gross = $150');
    eq(rep.summary.totalDeductions, 13.2, 'Total deductions = $13.20');
    eq(rep.summary.netAmount, 136.8, 'Total net = $136.80 (cent-safe)');

    const xlsx = exportFinanceXlsx(rep);
    eq(xlsx[0], 0x50, 'XLSX ZIP P');
    eq(xlsx[1], 0x4b, 'XLSX ZIP K');
    assert(exportFinanceCsv(rep).includes('Gross (USD)'), 'CSV uses dynamic USD header');
    assert(JSON.parse(exportFinanceJson(rep)).baseCurrency === 'USD', 'JSON carries USD baseCurrency');
    assert(exportFinanceMarkdown(rep).includes('Global Stream #1'), 'Markdown ready');
    assert(exportFinanceHtmlReport(rep).includes('window.print()'), 'HTML print statement ready');
    return { netUsd: rep.summary.netAmount, xlsxBytes: xlsx.length };
  },
});

cases.push({
  id: 'M6-youtube-membership-4-layer-matching-simulations',
  fn() {
    const levels = [
      { id: 'yt-1', name: 'Supporter', price: 10000, creditMode: 'fixed_time', fixedMs: 300_000, isDefault: true, aliases: [] },
      { id: 'yt-2', name: 'Sultan VIP', price: 50000, creditMode: 'fixed_time', fixedMs: 900_000, isDefault: false, aliases: ['Anak Sultan'] },
      { id: 'yt-3', name: 'Tier 1', price: 10000, creditMode: 'fixed_time', fixedMs: 300_000, isDefault: false, aliases: [] },
      { id: 'yt-4', name: 'チャンピオン', price: 150000, creditMode: 'fixed_time', fixedMs: 3_600_000, isDefault: false, aliases: [] },
      { id: 'yt-5', name: 'Level 10', price: 20000, creditMode: 'fixed_time', fixedMs: 600_000, isDefault: false, aliases: [] },
    ];

    // 1. Exact case-insensitive
    const m1 = matchYoutubeLevel('  supporter ', levels);
    eq(m1.matchStatus, 'exact', 'exact match ignores case & outer spaces');
    eq(m1.level.id, 'yt-1', 'matched yt-1');

    // 2. Emoji & punctuation normalization (EN & Unicode JP)
    const m2 = matchYoutubeLevel('👑  Sultan VIP!! ', levels);
    eq(m2.matchStatus, 'normalized', 'emoji + punctuation stripped for normalized match');
    eq(m2.level.id, 'yt-2', 'matched Sultan VIP');

    const mJp = matchYoutubeLevel('⭐ チャンピオン ⭐', levels);
    eq(mJp.matchStatus, 'normalized', 'Unicode Japanese level matched after stripping star emojis');
    eq(mJp.level.id, 'yt-4', 'matched チャンピオン');

    // 3. Saved alias
    const mAlias = matchYoutubeLevel('🔥 Anak Sultan', levels);
    eq(mAlias.matchStatus, 'alias', 'normalized alias match succeeds');
    eq(mAlias.level.id, 'yt-2', 'alias maps to Sultan VIP');

    // 4. Safe 1-char typo (length >= 5, same digit signature, unique)
    const mTypo = matchYoutubeLevel('Suporter', levels);
    eq(mTypo.matchStatus, 'fuzzy_safe', 'safe 1-char typo Suporter -> Supporter');
    eq(mTypo.level.id, 'yt-1', 'matched Supporter');

    // 5. CRITICAL anti-false-positive numeric guard ("Tier 2" must NOT match "Tier 1", "Level 20" must NOT match "Level 10")
    const mNum1 = matchYoutubeLevel('Tier 2', levels);
    eq(mNum1.matchStatus, 'unmatched_fallback', 'Tier 2 NEVER false-matches Tier 1');
    eq(mNum1.level.id, 'yt-1', 'falls back safely to Default');
    eq(mNum1.rawLevelName, 'Tier 2', 'preserves verbatim rawLevelName');

    const mNum2 = matchYoutubeLevel('Level 20', levels);
    eq(mNum2.matchStatus, 'unmatched_fallback', 'Level 20 NEVER false-matches Level 10');

    // 6. Completely unknown tier -> zero-drop fallback + unmatched_fallback flag
    const mUnk = matchYoutubeLevel('Keluarga Cemara', levels);
    eq(mUnk.matchStatus, 'unmatched_fallback', 'unknown tier triggers unmatched_fallback');
    eq(mUnk.level.id, 'yt-1', 'zero-drop fallback to Default');
    eq(mUnk.fallbackLevelName, 'Supporter', 'records fallbackLevelName');

    // 7. Empty string -> empty_default (no noisy alert)
    const mEmpty = matchYoutubeLevel('', levels);
    eq(mEmpty.matchStatus, 'empty_default', 'empty payload uses empty_default quietly');
    eq(normalizeYoutubeLevelKey('  👑 VIP!!  '), 'vip', 'normalizeYoutubeLevelKey strips emojis cleanly');

    return { testedStages: 7 };
  },
});

cases.push({
  id: 'M7-zero-em-dash-copy-guard',
  fn() {
    const roots = ['ui', 'ui-boot', 'engine', 'src-tauri/src', 'src-tauri/Cargo.toml', 'README.md', 'scripts', '.github/workflows/release.yml'];
    const hits = [];
    function walk(p) {
      if (!fs.existsSync(p)) return;
      if (fs.statSync(p).isDirectory()) {
        for (const f of fs.readdirSync(p)) walk(path.join(p, f));
        return;
      }
      const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
      lines.forEach((l, idx) => {
        if (l.includes('\u2014')) hits.push(`${p}:${idx + 1}`);
      });
    }
    for (const r of roots) walk(r);
    eq(hits.length, 0, `Zero em-dash characters allowed across app/repo (found: ${hits.join(', ')})`);
    return { scannedRoots: roots.length, emDashHits: 0 };
  },
});

cases.push({
  id: 'M8-payout-currency-finance-and-exports',
  fn() {
    const rates = { ...BASELINE_RATES_PER_USD, USD: 1, IDR: 16000 };
    const usdFin = buildDefaultFinanceConfig('USD', rates);
    const rows = [
      { eventId: 'e1', provider: 'streamlabs', grossAmount: 100, currency: 'USD', creditMs: 3_600_000, appliedAtMs: 1000, payload: { gifterName: 'Sam', originalAmount: 100, originalCurrency: 'USD' } },
      { eventId: 'e2', provider: 'chzzk', grossAmount: 50, currency: 'USD', creditMs: 3_600_000, appliedAtMs: 2000, payload: { gifterName: 'Minji', originalAmount: 67500, originalCurrency: 'KRW' } },
    ];
    const sessions = [{ sessionId: 'session-1', seqNum: 1, label: 'Global Stream #1', startedAtMs: 0, endedAtMs: null, createdAtMs: 0 }];

    // 1. Payout Currency ON (USD -> IDR)
    const rep = buildFinanceReport(rows, sessions, usdFin, { session: 'current' }, { payoutCurrency: 'IDR', ratesPerUsd: rates });
    eq(rep.payoutCurrency, 'IDR', 'payoutCurrency set to IDR');
    eq(rep.payoutRate, 16000, 'payoutRate = 16000');
    eq(rep.summary.payout.grossAmount, 2_400_000, 'Gross $150 -> Rp 2.400.000');
    eq(rep.summary.payout.netAmount, 2_188_800, 'Net $136.80 -> Rp 2.188.800');
    eq(rep.sessions[0].payout.netAmount, 2_188_800, 'Session payout Net = Rp 2.188.800');
    eq(rep.transactions[1].payoutNetAmount, 1_548_800, 'Tx e1 ($96.80) -> Rp 1.548.800');

    const csv = exportFinanceCsv(rep);
    assert(csv.includes('Est. Payout Net (IDR)'), 'CSV includes Est. Payout Net (IDR) column');
    const json = JSON.parse(exportFinanceJson(rep));
    eq(json.payoutCurrency, 'IDR', 'JSON includes payoutCurrency');
    const md = exportFinanceMarkdown(rep);
    assert(md.includes('Home / Payout Equivalent (IDR)'), 'Markdown includes payout equivalent');
    const html = exportFinanceHtmlReport(rep);
    assert(html.includes('Payout: <strong>IDR</strong>') && html.includes('≈'), 'HTML report includes Payout summary');
    const xlsx = exportFinanceXlsx(rep);
    eq(xlsx[0], 0x50, 'XLSX ZIP header P');
    eq(xlsx[1], 0x4b, 'XLSX ZIP header K');

    // 2. Payout Currency OFF (null) keeps exports clean
    const repOff = buildFinanceReport(rows, sessions, usdFin, { session: 'current' }, { payoutCurrency: null, ratesPerUsd: rates });
    eq(repOff.payoutCurrency, null, 'payoutCurrency null when off');
    assert(!exportFinanceCsv(repOff).includes('Est. Payout Net'), 'CSV omits payout columns when off');
    assert(!exportFinanceMarkdown(repOff).includes('Home / Payout Equivalent'), 'Markdown omits payout line when off');
    assert(!exportFinanceHtmlReport(repOff).includes('Payout:'), 'HTML omits payout header when off');
    return { netIdr: rep.summary.payout.netAmount };
  },
});

cases.push({
  id: 'M9-goals-single-multi-target-and-formatting',
  fn() {
    const rates = { ...BASELINE_RATES_PER_USD, USD: 1, IDR: 16000 };

    // 1. Default goal seeded for IDR has clean rounded milestones & unified obsidian glass overlay style
    const defIdr = buildDefaultGoal('IDR', rates);
    eq(defIdr.goalId, 'goal-default', 'default goal ID');
    eq(defIdr.mode, 'single', 'defaults to single-target mode');
    eq(defIdr.targetAmount, 250000, 'IDR default target = 250,000');
    eq(defIdr.milestones.length, 3, '3 starter milestones seeded');
    eq(defIdr.barStyle.themePreset, 'midnight', 'default Goal Bar uses unified midnight obsidian theme');
    eq(defIdr.barStyle.cardBg, '#1d1d1f', 'default Goal Bar matches Timer Overlay obsidian cardBg');
    eq(defIdr.barStyle.accentColor, '#2997ff', 'default Goal Bar matches Timer Overlay accentColor');

    // 2. Currency-code vs symbol formatting ("IDR 2.500" vs "Rp 2.500")
    eq(formatGoalAmount(2500, 'IDR', { showCurrencyCode: true }), 'IDR 2.500', 'showCurrencyCode=true -> IDR 2.500');
    assert(formatGoalAmount(2500, 'IDR', { showCurrencyCode: false }).includes('Rp'), 'showCurrencyCode=false uses Rp symbol');
    eq(formatGoalAmount(12.5, 'USD', { showCurrencyCode: true }), 'USD 12.50', 'USD code formatting');
    eq(formatGoalAmount(12.5, 'USD', { showCurrencyCode: false }), '$12.50', 'USD symbol formatting');

    // 3. Single-target progress + open counter (targetAmount = 0)
    const single1 = computeGoalProgress({ ...defIdr, collectedAmount: 2500, targetAmount: 250000 }, 'IDR');
    eq(single1.progress.activeTarget, 250000, 'single active target = 250000');
    eq(single1.progress.pct, 1, '2500 / 250000 = 1%');
    eq(single1.progress.allReached, false, 'not reached yet');

    const openCounter = computeGoalProgress({ ...defIdr, collectedAmount: 50000, targetAmount: 0 }, 'IDR');
    eq(openCounter.progress.activeTarget, 0, 'target 0 runs as open counter');
    eq(openCounter.progress.pct, 0, 'open counter pct = 0');
    eq(openCounter.progress.allReached, false, 'open counter never marked allReached');

    // 4. Multi-target auto-advancing ladder + all-reached state + payoutCurrency equivalent
    const multiGoal = {
      ...buildDefaultGoal('USD', rates),
      mode: 'multi',
      collectedAmount: 30,
      milestones: [
        { id: 'a', amount: 10, label: 'Stretch 1' },
        { id: 'b', amount: 25, label: 'Stretch 2' },
        { id: 'c', amount: 60, label: 'Stretch 3' },
      ],
    };
    const mMid = computeGoalProgress(multiGoal, 'USD', { payoutCurrency: 'IDR', ratesPerUsd: rates });
    eq(mMid.progress.unlockedCount, 2, '2 milestones reached at $30');
    eq(mMid.progress.activeTarget, 60, 'auto-advances to 3rd milestone ($60)');
    eq(mMid.progress.activeMilestone.label, 'Stretch 3', 'active milestone label = Stretch 3');
    eq(mMid.progress.pct, 50, '$30 / $60 = 50%');
    eq(mMid.progress.allReached, false, '3rd milestone not reached yet');
    eq(mMid.progress.payoutCollected, 480000, '$30 -> Rp 480.000 payout equivalent');
    eq(mMid.progress.payoutActiveTarget, 960000, '$60 -> Rp 960.000 payout equivalent');

    const mAll = computeGoalProgress({ ...multiGoal, collectedAmount: 75 }, 'USD');
    eq(mAll.progress.unlockedCount, 3, 'all 3 milestones reached at $75');
    eq(mAll.progress.allReached, true, 'allReached = true');
    eq(mAll.progress.pct, 100, 'pct capped at 100');

    return { unlockedAll: mAll.progress.unlockedCount, idrSample: formatGoalAmount(2500, 'IDR', { showCurrencyCode: true }) };
  },
});

cases.push({
  id: 'M10-alerts-mediashare-url-pricing-and-sanitizer',
  fn() {
    // URL detection across X / YouTube / TikTok / Instagram / direct image
    eq(detectMediaUrl('hi https://x.com/jack/status/20?s=20 wow').canonicalId, '20', 'x.com status');
    eq(detectMediaUrl('https://twitter.com/a/status/123').sourceType, 'x', 'twitter.com');
    eq(detectMediaUrl('https://vxtwitter.com/a/status/9').sourceType, 'x', 'vxtwitter.com');
    eq(detectMediaUrl('https://youtu.be/dQw4w9WgXcQ?t=45').startSec, 45, 'youtu.be ?t=45');
    eq(detectMediaUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s').startSec, 90, 'watch 1m30s');
    eq(detectMediaUrl('https://youtube.com/shorts/abcdefghijk').canonicalId, 'abcdefghijk', 'shorts');
    eq(detectMediaUrl('https://www.tiktok.com/@u/video/7234567890123').canonicalId, '7234567890123', 'tiktok video');
    eq(detectMediaUrl('https://vt.tiktok.com/ZSabc123/').canonicalId, 'short:ZSabc123', 'vt.tiktok');
    eq(detectMediaUrl('https://www.instagram.com/reel/Cx_ab-12/').sourceType, 'instagram', 'ig reel');
    eq(detectMediaUrl('https://instagram.com/p/ABC123/').sourceType, 'instagram', 'ig post');
    eq(detectMediaUrl('http://example.com/a.png'), null, 'http image rejected');
    eq(detectMediaUrl('https://example.com/a.gif?x=1').sourceType, 'image', 'https gif');
    eq(cleanMessageUrls('watch  https://x.com/a/status/1  pls', 'https://x.com/a/status/1'), 'watch pls', 'message cleaned');
    // Trakteer structured fields
    const ty = detectMediaFromPayload({ media: { video: { type: '', id: 'dQw4w9WgXcQ', start: 12 } } }, 'hello');
    eq(ty.detected.sourceType, 'youtube', 'trakteer media.video youtube');
    eq(ty.detected.fromStructured, true, 'structured flag');
    eq(detectMediaFromPayload({ media: { video: { type: 'tiktok', id: '7234567890123' } } }, '').detected.sourceType, 'tiktok', 'trakteer tiktok');
    eq(detectMediaFromPayload({ media: { video: { type: 'tiktok', id: '1 --exec' } } }, '').detected, null, 'non-numeric tiktok id rejected');
    eq(detectMediaFromPayload({ media: { gif: 'https://media.giphy.com/media/abc/giphy.gif' } }, '').detected.sourceType, 'image', 'trakteer media.gif');
    // Tako.id native flat mediashare priority over message X link (never play double!)
    const takoMs = detectMediaFromPayload(
      { type: 'mediashare', mediaType: 'youtube', mediaId: 'jGsmUJWVyTY', mediaStartTime: 15, gifUrl: null },
      'https://x.com/duli_ii/status/2133539101047689506',
    );
    eq(takoMs.detected.sourceType, 'youtube', 'Tako mediashare prioritizes native YouTube over X link in message');
    eq(takoMs.detected.canonicalId, 'jGsmUJWVyTY', 'Tako YouTube mediaId extracted');
    eq(takoMs.detected.startSec, 15, 'Tako mediaStartTime extracted');
    eq(takoMs.detected.fromStructured, true, 'Tako mediashare marked fromStructured');
    eq(takoMs.cleanedMessage, 'https://x.com/duli_ii/status/2133539101047689506', 'message left intact when structured media wins');
    const takoUnknownMs = detectMediaFromPayload(
      { type: 'mediashare', mediaType: 'soundcloud', mediaId: 'abc999' },
      'https://x.com/duli_ii/status/2133539101047689506',
    );
    eq(takoUnknownMs.detected, null, 'Tako mediashare with unknown mediaType never hijacks message X link');
    const takoAlertX = detectMediaFromPayload(
      { type: 'alert', mediaType: null, mediaId: null, gifUrl: null },
      'https://x.com/sky_ana1220/status/2132466438669816261?s=19',
    );
    eq(takoAlertX.detected.sourceType, 'x', 'Tako alert with X link in message detects X');
    const takoDummySample = detectMediaFromPayload(
      { type: 'alert', mediaType: 'youtube', mediaId: 'feq17t5myJ0', gifUrl: 'https://media.giphy.com/media/3o7aDcz3uEu9Y8XUO4/giphy.gif' },
      'Ini adalah pesan contoh!',
    );
    eq(takoDummySample.detected, null, 'Tako dashboard dummy test alert ignores sample mediaType/gifUrl');
    const takoGif = detectMediaFromPayload(
      { type: 'gif', mediaType: null, mediaId: null, gifUrl: 'https://media.giphy.com/media/abc/giphy.gif' },
      'nice',
    );
    eq(takoGif.detected.sourceType, 'image', 'Tako gifUrl detected as image');
    eq(isProviderNsfw({ _isNSFW: true }), true, 'Tako _isNSFW flag detected');
    eq(isProviderNsfw({ _isNSFW: false }), false, 'non-NSFW flag');
    // Pricing (IDR defaults) and fixed image duration
    const ms = buildDefaultMediashareConfig('IDR');
    eq(ms.sources.x.minAmount, 5000, 'IDR min 5000');
    eq(ms.sources.x.pricePerSecond, 500, 'IDR 500 per second');
    eq(niceRoundedAmount(1, 'USD'), 1, 'USD min 1');
    const play = (media, kind, gross, actual) => calculateMediaPlayback({ media, mediaKind: kind, grossAmount: gross, actualDurationSec: actual, mediashareConfig: ms });
    eq(play({ sourceType: 'x' }, 'video', 4999, 60).reason, 'below_min_amount', 'below minimum -> text alert');
    eq(play({ sourceType: 'youtube' }, 'video', 5000, 120).durationSec, 10, '5000 / 500 = 10s');
    eq(play({ sourceType: 'youtube' }, 'video', 1e6, 120).durationSec, 60, 'capped at maxDurationSec');
    eq(play({ sourceType: 'x' }, 'video', 1e6, 7).durationSec, 7, 'capped at real clip length');
    const multi = play({ sourceType: 'x', photos: [1, 2, 3, 4] }, 'images', 5000, null);
    eq(multi.durationSec, 10, 'X photos use fixed duration');
    eq(multi.slideIntervalMs, 2500, '4 photos auto-transition every 2.5s');
    eq(calculateMediaPlayback({ media: { sourceType: 'x' }, grossAmount: 9e9, mediashareConfig: { ...ms, enabled: false } }).reason, 'mediashare_disabled', 'master switch');
    // Sanitizers + registries
    eq(ALERT_ANIMATIONS_IN.length, 7, '7 In presets');
    eq(ALERT_ANIMATIONS_OUT.length, 6, '6 Out presets');
    assert(Object.keys(PLATFORM_META_DISPLAY).length >= 25, '25+ platform badges');
    eq(platformDisplay('yt-superchat').label, 'YouTube Super Chat', 'yt badge');
    const sa = sanitizeAlertConfig({ animationIn: 'bogus', animationDurationMs: 9999, widthPx: '600', cardBg: 'red', accentColor: '#ABCDEF', position: 'center' }, buildDefaultAlertConfig());
    eq(sa.animationIn, 'slide-up', 'invalid In falls back');
    eq(sa.animationDurationMs, 900, 'duration clamped');
    eq(sa.widthPx, 600, 'numeric string accepted');
    eq(sa.cardBg, '#1d1d1f', 'invalid hex falls back');
    eq(sa.accentColor, '#ABCDEF', 'valid hex kept');
    const sm = sanitizeMediashareConfig({ fallbackDurationSec: 99, sources: { x: { maxDurationSec: 900, imageDurationSec: 1 }, evil: {} } }, ms);
    eq(sm.fallbackDurationSec, 30, 'fallback clamped');
    eq(sm.sources.x.maxDurationSec, 600, 'max 600s');
    eq(sm.sources.x.imageDurationSec, 3, 'image min 3s');
    eq(sm.sources.evil, undefined, 'unknown source dropped');
    eq(formatAlertSupportLine('{sender} sent {amount} via {platform}', { sender: 'A', amount: 'IDR 5.000', platform: 'Saweria' }), 'A sent IDR 5.000 via Saweria', 'template');
    // Security helpers
    eq(redactPayload({ a: 1, verification_token: 'x', nested: { webhook_token: 'y' } }).nested.webhook_token, '<REDACTED>', 'nested token redacted');
    eq(redactHeaders({ Authorization: 'Bearer z', 'User-Agent': 'u' }).authorization, '<REDACTED>', 'auth header redacted');
    eq(validateYtdlpUrl('https://www.tiktok.com/@a/video/1'), 'https://www.tiktok.com/@a/video/1', 'tiktok allowed');
    eq(validateYtdlpUrl('https://evil.com/x'), null, 'foreign host blocked');
    eq(validateYtdlpUrl('http://www.tiktok.com/@a/video/1'), null, 'http blocked');
    assert(isPrivateAddress('127.0.0.1') && isPrivateAddress('10.1.2.3') && isPrivateAddress('192.168.1.1') && isPrivateAddress('::1') && isPrivateAddress('169.254.169.254'), 'private ranges blocked');
    assert(!isPrivateAddress('104.244.42.1'), 'public address allowed');
    return { media: 'ok', pricing: 'ok', sanitizers: 'ok' };
  },
});

cases.push({
  id: 'M11-trakteer-ws-and-saweria-official-spec',
  fn() {
    // 1. Trakteer Base64 Channel ID decode + legacy creator-stream.<hash> preservation
    const sampleHash = 'demo-channel-abc123';
    const b64 = Buffer.from(sampleHash, 'utf8').toString('base64');
    const ch1 = resolveTrakteerChannels(b64);
    eq(ch1.liveChannel, `creator-stream.${sampleHash}`, 'Base64 Channel ID decoded to creator-stream.<hash>');
    eq(ch1.testChannel, `creator-stream-test.${sampleHash}`, 'Base64 Channel ID derives companion test channel');

    const ch2 = resolveTrakteerChannels(`creator-stream.${sampleHash}`);
    eq(ch2.liveChannel, `creator-stream.${sampleHash}`, 'legacy creator-stream.<hash> preserved');
    eq(ch2.testChannel, `creator-stream-test.${sampleHash}`, 'legacy test channel derived');

    // 2. Trakteer Indonesian Rp price parser
    eq(parseTrakteerAmount('Rp 5.000'), 5000, 'parses "Rp 5.000"');
    eq(parseTrakteerAmount('Rp 1.500.000,00'), 1500000, 'parses "Rp 1.500.000,00"');
    eq(parseTrakteerAmount(25000), 25000, 'passes numeric 25000');
    assert(Number.isNaN(parseTrakteerAmount('')), 'empty string returns NaN');

    // 3. Trakteer bare Giphy ID in media.gif
    const trkGif = detectMediaFromPayload({
      type: 'new-tip-success',
      data: {
        supporter_name: 'Seseorang',
        price: 'Rp 5.000',
        supporter_message: 'Selalu Berkarya!',
        media: { gif: '3oEduQAsYcJKQH2XSi' },
      },
    }, 'Selalu Berkarya!');
    eq(trkGif.detected?.sourceType, 'image', 'bare Giphy ID maps to image');
    eq(trkGif.detected?.rawUrl, 'https://media.giphy.com/media/3oEduQAsYcJKQH2XSi/giphy.gif', 'Giphy ID expands to HTTPS gif URL');

    // 4. Saweria keyless (urlTokenValid) vs optional Saweria-Callback-Signature HMAC
    const idrRules = buildDefaultRulesForCurrency('IDR', BASELINE_RATES_PER_USD);
    const sawBodyObj = {
      version: '2022.01',
      id: 'saw-doc-1',
      amount_raw: 10000,
      donator_name: 'Some Donor',
      donator_email: 'donor@example.com',
      message: 'Semangat!',
    };
    const sawRaw = JSON.stringify(sawBodyObj);
    const sawKeyless = parseWebhookRequest({
      providerId: 'saweria',
      rawBody: sawRaw,
      headers: { 'content-type': 'application/json' },
      platformSecret: '',
      urlTokenValid: true,
      rulesConfig: idrRules,
    });
    eq(sawKeyless.ok, true, 'Saweria keyless webhook accepted with valid URL token');
    eq(sawKeyless.event.grossAmount, 10000, 'Saweria keyless amount parsed');

    const sawKey = 'saweria-stream-key-123';
    const sawMsg = `${sawBodyObj.version}${sawBodyObj.id}${sawBodyObj.amount_raw}${sawBodyObj.donator_name}${sawBodyObj.donator_email}`;
    const sawSig = crypto.createHmac('sha256', sawKey).update(sawMsg).digest('hex');
    const sawSigned = parseWebhookRequest({
      providerId: 'saweria',
      rawBody: sawRaw,
      headers: { 'content-type': 'application/json', 'saweria-callback-signature': sawSig },
      platformSecret: sawKey,
      urlTokenValid: true,
      rulesConfig: idrRules,
    });
    eq(sawSigned.ok, true, 'Saweria official Saweria-Callback-Signature accepted');

    const sawBad = parseWebhookRequest({
      providerId: 'saweria',
      rawBody: sawRaw,
      headers: { 'content-type': 'application/json', 'saweria-callback-signature': 'deadbeef'.repeat(8) },
      platformSecret: sawKey,
      urlTokenValid: true,
      rulesConfig: idrRules,
    });
    eq(sawBad.ok, false, 'Saweria tampered signature rejected');
    eq(sawBad.status, 403, 'Saweria tampered signature returns 403');
    eq(sawBad.error, 'invalid_signature', 'Saweria invalid_signature error');

    // 5. Trakteer HTTP webhook with Indonesian Rp string
    const trkHttp = parseWebhookRequest({
      providerId: 'trakteer',
      rawBody: JSON.stringify({ transaction_id: 'trk-http-1', supporter_name: 'Budi', price: 'Rp 15.000', supporter_message: 'Mantap' }),
      headers: { 'content-type': 'application/json', 'x-webhook-token': 'trk-sec-1' },
      platformSecret: 'trk-sec-1',
      urlTokenValid: true,
      rulesConfig: idrRules,
    });
    eq(trkHttp.ok, true, 'Trakteer HTTP Rp string parsed');
    eq(trkHttp.event.grossAmount, 15000, 'Trakteer HTTP Rp 15.000 -> 15000');

    return { trakteerSpec: 'ok', saweriaSpec: 'ok' };
  },
});

cases.push({
  id: 'M12-mediashare-safety-shield-rules-and-blocklist',
  async fn() {
    // 1. Default safety config & clamping
    const defMs = buildDefaultMediashareConfig('USD');
    eq(defMs.safety.holdMode, 'off', 'default holdMode is off');
    eq(defMs.safety.aiEnabled, false, 'default aiEnabled is false');
    eq(defMs.safety.aiPreset, 'openrouter', 'default aiPreset is openrouter');
    eq(defMs.safety.aiModel, 'meta/muse-ember-1.1', 'default aiModel is meta/muse-ember-1.1');

    const san = sanitizeMediashareConfig({
      safety: {
        holdMode: 'sources',
        holdSources: { x: true, youtube: false },
        aiPreset: 'gemini',
        aiSensitivity: 'strict',
        aiOnFlag: 'bogus',
        communityFeedUrl: 'javascript:alert(1)',
      },
    }, defMs);
    eq(san.safety.holdMode, 'sources', 'sources holdMode kept');
    eq(san.safety.aiPreset, 'gemini', 'preset updated to gemini');
    eq(san.safety.aiBaseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai', 'preset baseUrl synced');
    eq(san.safety.aiModel, 'gemini-2.5-flash-lite', 'preset model synced');
    eq(san.safety.aiOnFlag, 'hold', 'invalid aiOnFlag falls back to hold');
    eq(san.safety.communityFeedUrl, '', 'unsafe communityFeedUrl rejected');

    // 2. shouldHoldMedia & canonicalMediaFingerprint
    assert(shouldHoldMedia(san.safety, { sourceType: 'x' }), 'X held under sources mode');
    assert(!shouldHoldMedia(san.safety, { sourceType: 'youtube' }), 'YouTube not held when unchecked');
    const fp = canonicalMediaFingerprint({ sourceType: 'x', canonicalId: '1732824684683784516' });
    eq(fp.key, 'x:1732824684683784516', 'canonical fingerprint key');
    eq(fp.hash.length, 64, 'sha256 fingerprint hash');

    // 3. AI JSON parsing + sensitivity thresholds
    const p1 = parseAiModerationJson('```json\n{"verdict":"suspicious","confidence":0.6,"categories":["suggestive"],"reason":"borderline"}\n```');
    eq(p1.verdict, 'suspicious', 'parsed fenced JSON verdict');
    eq(isAiVerdictFlagged(p1, 'balanced'), false, 'balanced ignores suspicious at 0.6');
    eq(isAiVerdictFlagged(p1, 'strict'), true, 'strict flags suspicious at 0.6');
    const p2 = parseAiModerationJson('{"verdict":"nsfw","confidence":0.95,"categories":["nudity"],"reason":"explicit"}');
    eq(isAiVerdictFlagged(p2, 'balanced'), true, 'balanced flags nsfw');

    // 4. Local blocklist add/check/remove + community feed sync
    const os = await import('node:os');
    const http = await import('node:http');
    const tmpSafe = fs.mkdtempSync(path.join(os.default.tmpdir(), 'st-safety-m12-'));
    const feedSrv = http.default.createServer((rq, rs) => {
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ entries: [{ key: 'youtube:badVid12345', reason: 'community_nsfw' }] }));
    });
    await new Promise((r) => feedSrv.listen(0, '127.0.0.1', r));
    const prevAllow = process.env.STREAM_TIMER_MEDIA_ALLOW_LOOPBACK;
    process.env.STREAM_TIMER_MEDIA_ALLOW_LOOPBACK = '1';
    try {
      const bl = createBlocklistStore({ dataDir: tmpSafe });
      const addRes = bl.addLocal({ rawUrl: 'https://x.com/user/status/999888777', label: 'bad', reason: 'NSFW' });
      eq(addRes.ok, true, 'local URL added to blocklist');
      eq(bl.check({ sourceType: 'x', canonicalId: '999888777' }).blocked, true, 'canonical check matches local block');
      bl.removeLocal(addRes.entry.hash);
      eq(bl.check({ sourceType: 'x', canonicalId: '999888777' }).blocked, false, 'removed entry no longer blocked');

      const syncRes = await bl.syncFeed({ feedUrl: `http://127.0.0.1:${feedSrv.address().port}/feed.json` });
      eq(syncRes.ok, true, 'community feed synced');
      eq(syncRes.communityCount, 1, '1 community entry loaded');
      eq(bl.check({ sourceType: 'youtube', canonicalId: 'badVid12345' }).source, 'community', 'community blocklist hit');
    } finally {
      if (prevAllow === undefined) delete process.env.STREAM_TIMER_MEDIA_ALLOW_LOOPBACK;
      else process.env.STREAM_TIMER_MEDIA_ALLOW_LOOPBACK = prevAllow;
      feedSrv.close();
      fs.rmSync(tmpSafe, { recursive: true, force: true });
    }

    return { safetyRules: 'ok', blocklist: 'ok' };
  },
});

cases.push({
  id: 'M13-clock-overlay-config-and-formatter',
  fn() {
    // 1. Default config & sanitizer clamping + invalid timezone fallback
    eq(DEFAULT_CLOCK_OVERLAY_CONFIG.format, '24h', 'default clock format is 24h');
    eq(DEFAULT_CLOCK_OVERLAY_CONFIG.bgMode, 'transparent', 'default clock bgMode is transparent');
    const san = sanitizeClockOverlayConfig({
      format: '12h',
      showSeconds: false,
      dateFormat: 'iso',
      timezone: 'Invalid/Zone_XYZ',
      fontSize: 999,
      scale: 10,
      opacity: -5,
      label: '   ',
      bgMode: 'chroma',
      position: 'top-right',
    });
    eq(san.format, '12h', '12h format kept');
    eq(san.showSeconds, false, 'showSeconds false kept');
    eq(san.dateFormat, 'iso', 'iso dateFormat kept');
    eq(san.timezone, 'auto', 'invalid timezone falls back to auto');
    eq(san.fontSize, 96, 'fontSize clamped to 96');
    eq(san.scale, 50, 'scale clamped to 50');
    eq(san.opacity, 0, 'opacity clamped to 0');
    eq(san.label, '', 'empty label allowed');
    eq(san.bgMode, 'chroma', 'chroma bgMode kept');
    eq(san.position, 'top-right', 'top-right position kept');

    // 2. Timezone validator + pure formatter (UTC vs Asia/Jakarta)
    assert(isValidIanaTimeZone('Asia/Jakarta'), 'Asia/Jakarta is valid IANA zone');
    assert(!isValidIanaTimeZone('auto'), 'auto is handled separately from IANA zone');
    assert(!isValidIanaTimeZone('Mars/Olympus'), 'fake zone rejected');

    const midnightUtc = new Date('2026-12-26T00:05:09.250Z');
    const f24 = formatClockDisplay(midnightUtc, { format: '24h', showSeconds: true, dateFormat: 'iso', timezone: 'UTC' });
    eq(f24.timeText, '00:05:09', '24h uses h23 midnight 00:05:09 (never 24:05:09)');
    eq(f24.period, '', '24h has empty period');
    eq(f24.dateText, '2026-12-26', 'ISO date exact');
    eq(f24.tzText, 'UTC', 'UTC timezone label exact');

    const f12 = formatClockDisplay(midnightUtc, { format: '12h', showSeconds: false, dateFormat: 'numeric', timezone: 'UTC' });
    eq(f12.timeText, '12:05', '12h midnight without seconds formats as 12:05');
    eq(f12.period, 'AM', '12h midnight period is AM');
    eq(f12.dateText, '26/12/2026', 'numeric DD/MM/YYYY exact');

    const fWib = formatClockDisplay(midnightUtc, { format: '24h', showSeconds: false, dateFormat: 'iso', timezone: 'Asia/Jakarta' });
    eq(fWib.timeText, '07:05', 'Asia/Jakarta shifts UTC+7 correctly');
    assert(fWib.tzText.length > 0, 'timezone label non-empty for Asia/Jakarta');

    // 3. Aligned setTimeout tick delays (no 60fps polling)
    const dSec = nextClockTickDelayMs(1700000000250, true);
    eq(dSec, 765, 'second-aligned delay matches next second + 15ms buffer');
    const dMin = nextClockTickDelayMs(1700000000000, false);
    assert(dMin >= 200 && dMin <= 60025, `minute-aligned delay in valid range (${dMin}ms)`);

    return { clockConfig: 'ok', clockFormat: 'ok' };
  },
});

cases.push({
  id: 'M14-ui-wcag-contrast-and-i18n-parity',
  async fn() {
    // 1. Parse Light & Dark color tokens from ui/styles/tokens.css and verify WCAG 2.1 AA >= 4.5:1
    const tokensCss = fs.readFileSync('ui/styles/tokens.css', 'utf8');
    const parseBlock = (re) => {
      const m = tokensCss.match(re);
      assert(m, `tokens.css block missing: ${re}`);
      const out = {};
      for (const line of m[1].matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
        out[line[1]] = line[2].toLowerCase();
      }
      return out;
    };
    const light = parseBlock(/:root,\s*\[data-theme="light"\]\s*\{([\s\S]*?)\}/);
    const dark = parseBlock(/\[data-theme="dark"\]\s*\{([\s\S]*?)\}/);
    const lum = (hex) => {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const v = parseInt(hex.slice(i, i + 2), 16) / 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a, b) => {
      const l1 = lum(a), l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const checks = [
      ['light --fg/--bg', light['--fg'], light['--bg']],
      ['light --fg-2/--surface', light['--fg-2'], light['--surface']],
      ['light --muted/--surface', light['--muted'], light['--surface']],
      ['light --meta/--surface', light['--meta'], light['--surface']],
      ['light --meta/--bg', light['--meta'], light['--bg']],
      ['light --accent-text/--surface', light['--accent-text'], light['--surface']],
      ['light --success/--bg', light['--success'], light['--bg']],
      ['light --danger/--surface', light['--danger'], light['--surface']],
      ['light #fff/--accent', '#ffffff', light['--accent']],
      ['light #fff/--danger-fill', '#ffffff', light['--danger-fill']],
      ['dark --fg/--bg', dark['--fg'], dark['--bg']],
      ['dark --fg-2/--surface', dark['--fg-2'], dark['--surface']],
      ['dark --muted/--surface-2', dark['--muted'], dark['--surface-2']],
      ['dark --meta/--surface', dark['--meta'], dark['--surface']],
      ['dark --meta/--bg', dark['--meta'], dark['--bg']],
      ['dark --accent-text/--surface', dark['--accent-text'], dark['--surface']],
      ['dark --accent-text/--surface-2', dark['--accent-text'], dark['--surface-2']],
      ['dark --danger/--surface', dark['--danger'], dark['--surface']],
      ['dark #fff/--accent', '#ffffff', dark['--accent']],
      ['dark #fff/--danger-fill', '#ffffff', dark['--danger-fill']],
    ];
    for (const [label, a, b] of checks) {
      assert(a && b, `Missing token for WCAG check: ${label}`);
      const r = ratio(a, b);
      assert(r >= 4.5, `WCAG AA failed for ${label}: ${r.toFixed(2)}:1 (${a} on ${b})`);
    }

    // 2. 100% i18n key parity across all 8 languages + zero empty values
    const { LOCALES, LANGUAGE_META } = await import('../ui/i18n/locales.js');
    const enKeys = Object.keys(LOCALES.en);
    eq(LANGUAGE_META.length, 8, '8 languages defined');
    for (const meta of LANGUAGE_META) {
      const dict = LOCALES[meta.code];
      assert(dict, `Missing LOCALES block for ${meta.code}`);
      const missing = enKeys.filter((k) => !(k in dict));
      const empty = enKeys.filter((k) => !String(dict[k] ?? '').trim());
      eq(missing.length, 0, `Locale ${meta.code} missing keys: ${missing.join(', ')}`);
      eq(empty.length, 0, `Locale ${meta.code} empty keys: ${empty.join(', ')}`);
    }

    // 3. CSS & HTML accessibility/hygiene invariants
    const appCss = fs.readFileSync('ui/styles/app.css', 'utf8');
    const dockCss = fs.readFileSync('ui/dock.css', 'utf8');
    const indexHtml = fs.readFileSync('ui/index.html', 'utf8');
    assert(appCss.includes(':focus-visible'), 'app.css includes :focus-visible rules');
    assert(appCss.includes('scroll-padding-bottom'), 'app.css includes scroll-padding-bottom');
    assert(appCss.includes('body.has-mini-player .toast-message'), 'app.css offsets toast above mini-player');
    assert(dockCss.includes(':focus-visible'), 'dock.css includes :focus-visible rules');
    assert(dockCss.includes('prefers-reduced-motion'), 'dock.css respects prefers-reduced-motion');

    // Every .seg-btn inside .segmented[role="tablist"] must have role="tab" & aria-selected
    let tablistBtnsMissing = 0;
    for (const m of indexHtml.matchAll(/<div\s+class="segmented"\s+role="tablist"[^>]*>([\s\S]*?)<\/div>/g)) {
      for (const b of m[1].matchAll(/<button\b[^>]*class="[^"]*seg-btn[^"]*"[^>]*>/g)) {
        if (!/role="tab"/.test(b[0]) || !/aria-selected=/.test(b[0])) tablistBtnsMissing++;
      }
    }
    eq(tablistBtnsMissing, 0, 'Every segmented tablist button has role="tab" and aria-selected');

    const inlineStyles = [...indexHtml.matchAll(/\sstyle="([^"]*)"/g)].map((m) => m[1]);
    assert(inlineStyles.length < 15, `Static inline styles kept minimal in index.html (found ${inlineStyles.length})`);

    return { wcagPairs: checks.length, locales: LANGUAGE_META.length, keysPerLocale: enKeys.length, inlineStyles: inlineStyles.length };
  },
});

const results = await runCases(cases);
console.log(JSON.stringify(summarize(results)));
for (const r of results.filter((x) => x.verdict !== 'pass')) console.error(r);
process.exit(results.some((x) => x.verdict === 'fail') ? 1 : 0);
