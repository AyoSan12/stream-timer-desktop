// OBS Alert Pop-Up + Mediashare player shared by /source/alerts (unified) and
// /source/mediashare (media-only layer). The engine owns the queue clock; this page
// renders `current`, plays the custom In / Out animation, and acks when it is done.

const boot = window.__INITIAL_ALERTS__ || {};
const MODE = boot.mode === 'mediashare' ? 'mediashare' : 'alerts';
const qs = new URLSearchParams(window.location.search);
const showMedia = MODE === 'mediashare' || qs.get('media') !== '0';
// In-app WYSIWYG preview (iframe in Alerts & Mediashare / OBS Studio): no SSE, no acks, driven by postMessage.
const PREVIEW = qs.get('preview') === '1';
const scopeQs = new URLSearchParams();
if (qs.get('profile') || boot.profileId) scopeQs.set('profile', qs.get('profile') || boot.profileId);
if (qs.get('token')) scopeQs.set('token', qs.get('token'));
const scope = scopeQs.toString() ? `?${scopeQs.toString()}` : '';

const stage = document.getElementById('stage');
let config = boot.config || { alert: {}, mediashare: {} };
let queue = boot.queue || null;
let serverOffsetMs = queue && queue.serverNowMs ? queue.serverNowMs - Date.now() : 0;
let shown = null; // { itemId, playKey, el, outTimer, slideTimer, progTimer, stopSlides, startSlides, progressBar, durationReported, video, yt, leaving }
let knownAppVersion = null;
let audioCtx = null;
let disconnectTimer = null;
const retiredKeys = new Set();

const playKeyFor = (cur) => (cur ? `${cur.itemId}:${cur.playSeq || 0}` : '');
function retireKey(key) {
  if (!key) return;
  retiredKeys.add(key);
  if (retiredKeys.size > 120) retiredKeys.delete(retiredKeys.values().next().value);
}
function clearDisconnect() {
  if (disconnectTimer) { clearTimeout(disconnectTimer); disconnectTimer = null; }
}

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const serverNow = () => Date.now() + serverOffsetMs;

function hexToRgba(hex, alpha) {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(String(hex || ''));
  if (!m) return `rgba(29, 29, 31, ${alpha})`;
  return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${alpha})`;
}

function mediaUrl(key) {
  return `/api/media/cache/${encodeURIComponent(key)}${scope}`;
}

function applyStageConfig() {
  const a = config.alert || {};
  const bg = ['dark', 'transparent', 'chroma', 'color'].includes(a.bgMode) ? a.bgMode : 'transparent';
  document.documentElement.dataset.bg = bg;
  document.body.dataset.bg = bg;
  const color = bg === 'color' && /^#[0-9a-fA-F]{6}$/.test(a.bgColor || '') ? a.bgColor : '';
  document.documentElement.style.setProperty('--bg-color', color || '#00ff00');
  stage.dataset.pos = MODE === 'mediashare' ? 'center' : (a.position || 'top-center');
}

function post(path, body) {
  if (PREVIEW) return Promise.resolve();
  return fetch(`${path}${scope}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => {});
}

function playChime(volume) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const t0 = audioCtx.currentTime + 0.02;
    const master = audioCtx.createGain();
    master.gain.value = Math.max(0, Math.min(1, volume / 100)) * 0.5;
    master.connect(audioCtx.destination);
    [[880, 0], [1318.5, 0.12]].forEach(([freq, delay]) => {
      const osc = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t0 + delay);
      g.gain.exponentialRampToValueAtTime(1, t0 + delay + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + delay + 0.6);
      osc.connect(g);
      g.connect(master);
      osc.start(t0 + delay);
      osc.stop(t0 + delay + 0.65);
    });
  } catch { /* audio is optional */ }
}

function playSound(cur) {
  if (PREVIEW) return;
  if (MODE !== 'alerts' || queue?.muted || cur.textHidden || !cur.sound?.enabled) return;
  if (cur.sound.custom) {
    const a = new Audio(`/api/alerts/sound${scope}`);
    a.volume = Math.max(0, Math.min(1, cur.sound.volume / 100));
    a.play().catch(() => playChime(cur.sound.volume));
  } else {
    playChime(cur.sound.volume);
  }
}

function supportLineHtml(cur) {
  const tpl = (config.alert && config.alert.supportTemplate) || '{sender} donated {amount}';
  return tpl.split(/(\{sender\}|\{amount\}|\{platform\})/).map((part) => {
    if (part === '{sender}') return `<span class="alert-sender">${esc(cur.gifterName)}</span>`;
    if (part === '{amount}') return `<span class="alert-amount">${esc(cur.amountText)}</span>`;
    if (part === '{platform}') return esc(cur.platformLabel);
    return esc(part);
  }).join('');
}

let ytApiPromise = null;
function loadYouTubeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (!ytApiPromise) {
    ytApiPromise = new Promise((resolve, reject) => {
      const prev = window.onYouTubeIframeAPIReady;
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      // Reset so a transient network failure does not block YouTube until the overlay reloads.
      const fail = (msg) => { ytApiPromise = null; s.remove(); reject(new Error(msg)); };
      const timer = setTimeout(() => fail('yt_api_timeout'), 8000);
      window.onYouTubeIframeAPIReady = () => { clearTimeout(timer); if (prev) prev(); resolve(window.YT); };
      s.onerror = () => { clearTimeout(timer); fail('yt_api_failed'); };
      document.head.appendChild(s);
    });
  }
  return ytApiPromise;
}

function mediaFailed(itemId) {
  if (shown && shown.itemId === itemId && !shown.failed) {
    shown.failed = true;
    post('/api/alerts/ack', { itemId, outcome: 'media_error' });
  }
}

function reportDurationOnce(holder, itemId, sec) {
  if (PREVIEW || holder.durationReported) return;
  const d = Number(sec);
  if (!Number.isFinite(d) || d <= 0) return;
  holder.durationReported = true;
  post('/api/alerts/duration', { itemId, actualDurationSec: d });
}

function updateProgressBar(holder, cur) {
  if (PREVIEW || !holder?.progressBar || !cur) return;
  const total = Math.max(500, Number(cur.durationMs) || 8000);
  const rem = queue?.paused
    ? Math.max(0, Number(cur.remainingMs ?? total))
    : Math.max(0, Number(cur.endsAtMs) - serverNow());
  const ratio = Math.max(0, Math.min(1, rem / total));
  holder.progressBar.style.transform = `scaleX(${ratio.toFixed(4)})`;
}

function buildMedia(cur, holder) {
  const m = cur.media;
  const frame = document.createElement('div');
  frame.className = `alert-media-frame${m.portrait ? ' is-portrait' : ''}`;
  frame.dataset.kind = m.kind;
  if (m.kind === 'images') {
    const track = document.createElement('div');
    track.className = 'slide-track';
    const keys = Array.isArray(m.photoKeys) ? m.photoKeys : [];
    keys.forEach((key, i) => {
      const img = document.createElement('img');
      img.className = `slide-img${i === 0 ? ' is-active' : ''}`;
      img.alt = `Shared image ${i + 1} of ${keys.length}`;
      img.src = mediaUrl(key);
      img.onerror = () => { if (keys.length === 1) mediaFailed(cur.itemId); };
      track.appendChild(img);
    });
    frame.appendChild(track);
    if (keys.length > 1) {
      const dots = document.createElement('div');
      dots.className = 'slide-dots';
      keys.forEach((_, i) => {
        const d = document.createElement('span');
        d.className = `slide-dot${i === 0 ? ' is-active' : ''}`;
        dots.appendChild(d);
      });
      frame.appendChild(dots);
      let idx = 0;
      holder.stopSlides = () => { if (holder.slideTimer) { clearInterval(holder.slideTimer); holder.slideTimer = null; } };
      holder.startSlides = () => {
        if (holder.slideTimer || queue?.paused) return;
        holder.slideTimer = setInterval(() => {
          idx = (idx + 1) % keys.length;
          track.querySelectorAll('.slide-img').forEach((el, i) => el.classList.toggle('is-active', i === idx));
          dots.querySelectorAll('.slide-dot').forEach((el, i) => el.classList.toggle('is-active', i === idx));
        }, Math.max(1500, Number(m.slideIntervalMs) || 3000));
      };
      holder.startSlides();
    }
  } else if (m.kind === 'video') {
    const v = document.createElement('video');
    v.src = m.srcKey ? mediaUrl(m.srcKey) : m.remoteSrc;
    v.autoplay = !queue?.paused;
    v.playsInline = true;
    v.loop = Boolean(m.loop);
    v.preload = 'auto';
    v.muted = Boolean(queue?.muted);
    v.volume = Math.max(0, Math.min(1, (Number(m.volume ?? queue?.volume ?? 75)) / 100));
    v.setAttribute('aria-label', 'Shared video');
    v.onerror = () => mediaFailed(cur.itemId);
    v.onended = () => {
      if (!m.loop && shown === holder && !holder.leaving) leave(holder, { ack: MODE === 'alerts' || Boolean(cur.media) });
    };
    if (!queue?.paused) v.play().catch(() => { v.muted = true; v.play().catch(() => mediaFailed(cur.itemId)); });
    holder.video = v;
    frame.appendChild(v);
  } else if (m.kind === 'youtube') {
    const slot = document.createElement('div');
    slot.id = `yt-${cur.itemId.replace(/[^A-Za-z0-9_-]/g, '')}`;
    frame.appendChild(slot);
    loadYouTubeApi().then((YT) => {
      if (!shown || shown.itemId !== cur.itemId) return;
      holder.yt = new YT.Player(slot.id, {
        videoId: m.youtubeId,
        width: '100%',
        height: '100%',
        playerVars: { autoplay: 1, controls: 0, rel: 0, playsinline: 1, modestbranding: 1, enablejsapi: 1, origin: window.location.origin, start: Math.max(0, Number(m.startSec) || 0) },
        events: {
          onReady: (e) => {
            const vol = Math.max(0, Math.min(100, Number(m.volume ?? queue?.volume ?? 75)));
            e.target.setVolume(vol);
            if (queue?.muted) e.target.mute();
            const dur = typeof e.target.getDuration === 'function' ? e.target.getDuration() : 0;
            if (dur > 0) reportDurationOnce(holder, cur.itemId, dur);
            if (queue?.paused) e.target.pauseVideo();
            else e.target.playVideo();
          },
          // Sync actual YouTube duration when playback starts, honor pause, and exit on ENDED.
          onStateChange: (e) => {
            if (e.data === 1) {
              const dur = typeof e.target.getDuration === 'function' ? e.target.getDuration() : 0;
              if (dur > 0) reportDurationOnce(holder, cur.itemId, dur);
              if (queue?.paused) e.target.pauseVideo();
            } else if (e.data === 0 && shown === holder && !holder.leaving) {
              leave(holder, { ack: MODE === 'alerts' || Boolean(cur.media) });
            }
          },
          onError: () => mediaFailed(cur.itemId),
        },
      });
    }).catch(() => mediaFailed(cur.itemId));
  }
  return frame;
}

function buildCard(cur) {
  const a = config.alert || {};
  const op = Math.max(0, Math.min(100, Number(a.opacity ?? 92)));
  const frameless = op === 0 || a.themePreset === 'frameless';
  const hasMedia = Boolean(cur.media) && showMedia;
  const mediaOnly = MODE === 'mediashare' || cur.textHidden;
  const el = document.createElement('section');
  el.className = `alert-shell anim-in-${cur.animationIn || 'slide-up'}${frameless ? ' is-frameless' : ''}${mediaOnly ? ' is-media-only' : ''}`;
  el.setAttribute('aria-live', 'polite');
  el.dataset.itemId = cur.itemId;
  el.dataset.animIn = cur.animationIn || 'slide-up';
  el.dataset.animOut = cur.animationOut || 'fade';
  const remaining = Math.max(500, cur.endsAtMs - serverNow());
  el.style.setProperty('--alert-width', `${hasMedia && cur.media.portrait ? Math.min(Number(a.widthPx) || 520, 420) : Number(a.widthPx) || 520}px`);
  el.style.setProperty('--anim-ms', `${cur.animationDurationMs || 380}ms`);
  el.style.setProperty('--card-bg', frameless ? 'transparent' : hexToRgba(a.cardBg || '#1d1d1f', (op / 100).toFixed(2)));
  el.style.setProperty('--accent', a.accentColor || '#2997ff');
  el.style.setProperty('--text-color', a.textColor || '#ffffff');
  el.style.setProperty('--progress-ms', `${remaining}ms`);

  const holder = {
    itemId: cur.itemId, playKey: playKeyFor(cur), el, outTimer: null, slideTimer: null, progTimer: null,
    stopSlides: null, startSlides: null, progressBar: null, durationReported: false,
    video: null, yt: null, leaving: false, failed: false,
  };
  if (hasMedia) el.appendChild(buildMedia(cur, holder));

  const body = document.createElement('div');
  body.className = 'alert-body';
  const ts = a.showTimestamp ? `<span class="alert-timestamp">${esc(new Date(cur.createdAtMs || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</span>` : '';
  const badge = a.showPlatformBadge !== false
    ? `<span class="alert-platform-badge"><i class="alert-platform-dot" style="background:${esc(cur.platformDot || '#2997ff')}"></i>${esc(cur.platformLabel)}</span>`
    : '';
  body.innerHTML = `${badge || ts ? `<div class="alert-head-row">${badge}${ts}</div>` : ''}
    <div class="alert-support-line">${supportLineHtml(cur)}</div>
    ${cur.chips && cur.chips.length ? `<div class="alert-chips">${cur.chips.map((c) => `<span class="alert-chip">${esc(c)}</span>`).join('')}</div>` : ''}
    ${cur.message ? `<div class="alert-message">${esc(cur.message)}</div>` : ''}
    ${hasMedia && cur.media.authorHandle ? `<div class="alert-media-caption">@${esc(cur.media.authorHandle)}</div>` : ''}`;
  el.appendChild(body);

  if (hasMedia && cur.showMediaProgressBar !== false) {
    const prog = document.createElement('div');
    prog.className = 'alert-progress';
    prog.innerHTML = '<div class="alert-progress-bar"></div>';
    holder.progressBar = prog.firstElementChild;
    if (!PREVIEW) {
      holder.progressBar.style.animation = 'none';
      updateProgressBar(holder, cur);
      holder.progTimer = setInterval(() => {
        if (shown === holder && queue?.current && !holder.leaving) updateProgressBar(holder, queue.current);
      }, 250);
    }
    el.appendChild(prog);
  }
  return holder;
}

function teardown(holder) {
  clearTimeout(holder.outTimer);
  clearInterval(holder.slideTimer);
  clearInterval(holder.progTimer);
  if (holder.video) { try { holder.video.pause(); holder.video.removeAttribute('src'); holder.video.load(); } catch { /* ignore */ } }
  if (holder.yt) { try { holder.yt.destroy(); } catch { /* ignore */ } }
  holder.el.remove();
}

function leave(holder, { ack }) {
  if (holder.leaving) return;
  holder.leaving = true;
  clearTimeout(holder.outTimer);
  clearInterval(holder.progTimer);
  holder.stopSlides?.();
  if (ack) retireKey(holder.playKey);
  const el = holder.el;
  const outName = el.dataset.animOut || 'fade';
  el.className = el.className.replace(/\banim-in-[a-z-]+/, `anim-out-${outName}`);
  const ms = (config.alert && config.alert.animationDurationMs) || 380;
  setTimeout(() => {
    teardown(holder);
    if (shown === holder) shown = null;
    if (ack) post('/api/alerts/ack', { itemId: holder.itemId, outcome: 'done' });
    render();
  }, ms + 40);
}

function shouldDisplay(cur) {
  if (!cur) return false;
  if (MODE === 'mediashare') return Boolean(cur.media);
  return !(cur.textHidden && !showMedia);
}

function syncShownPlayback(holder, cur) {
  const isPaused = Boolean(queue?.paused);
  holder.el.classList.toggle('is-paused', isPaused);
  const vol = Math.max(0, Math.min(100, Number(cur.media?.volume ?? queue?.volume ?? 75)));
  if (holder.video) {
    holder.video.muted = Boolean(queue?.muted);
    holder.video.volume = vol / 100;
    if (isPaused && !holder.video.paused) { try { holder.video.pause(); } catch { /* ignore */ } }
    else if (!isPaused && holder.video.paused) { holder.video.play().catch(() => {}); }
  }
  if (holder.yt) {
    try {
      if (typeof holder.yt.setVolume === 'function') holder.yt.setVolume(vol);
      if (queue?.muted) holder.yt.mute?.(); else holder.yt.unMute?.();
      if (isPaused && typeof holder.yt.pauseVideo === 'function') holder.yt.pauseVideo();
      else if (!isPaused && typeof holder.yt.playVideo === 'function') holder.yt.playVideo();
    } catch { /* ignore */ }
  }
  if (isPaused) {
    clearTimeout(holder.outTimer);
    holder.outTimer = null;
    holder.stopSlides?.();
  } else {
    holder.startSlides?.();
    schedule(holder, cur);
  }
  updateProgressBar(holder, cur);
}

function render() {
  applyStageConfig();
  const cur = queue && queue.current;
  const nextKey = playKeyFor(cur);
  if (cur && retiredKeys.has(nextKey)) return;
  if (shown) {
    if (!cur || nextKey !== shown.playKey) {
      if (cur && cur.itemId === shown.itemId) {
        teardown(shown);
        shown = null;
      } else {
        leave(shown, { ack: false }); // server already moved on (skip / stop / watchdog / other overlay ack)
        return;
      }
    } else if (!cur.media && shown.hadMedia && !shown.leaving) {
      teardown(shown);
      shown = null;
    } else {
      syncShownPlayback(shown, cur);
      return;
    }
  }
  if (!shouldDisplay(cur)) return;
  const remaining = queue?.paused ? Number(cur.remainingMs ?? cur.durationMs ?? 8000) : (cur.endsAtMs - serverNow());
  if (remaining < 300) {
    retireKey(nextKey);
    if (MODE === 'alerts' || cur.media) post('/api/alerts/ack', { itemId: cur.itemId, outcome: 'done' });
    return;
  }
  const holder = buildCard(cur);
  holder.hadMedia = Boolean(cur.media);
  if (queue?.paused) holder.el.classList.add('is-paused');
  stage.replaceChildren(holder.el);
  shown = holder;
  playSound(cur);
  if (!queue?.paused) schedule(holder, cur);
}

function schedule(holder, cur) {
  clearTimeout(holder.outTimer);
  const ackOwner = MODE === 'alerts' || Boolean(cur.media);
  holder.outTimer = setTimeout(() => leave(holder, { ack: ackOwner }), Math.max(0, cur.endsAtMs - serverNow()));
}

function ingestQueue(snap) {
  if (!snap) return;
  if (snap.serverNowMs) serverOffsetMs = snap.serverNowMs - Date.now();
  queue = snap;
  render();
}

applyStageConfig();

if (PREVIEW) {
  queue = null;
  window.addEventListener('message', (ev) => {
    if (ev.origin !== window.location.origin || !ev.data || ev.data.type !== 'alerts-preview') return;
    if (ev.data.config) config = ev.data.config;
    const cur = ev.data.current ? { ...ev.data.current, endsAtMs: Date.now() + 3_600_000 } : null;
    queue = { current: cur, muted: true, serverNowMs: Date.now() };
    serverOffsetMs = 0;
    if (ev.data.replay && shown) { leave(shown, { ack: false }); return; }
    if (shown) { teardown(shown); shown = null; }
    render();
    if (shown && !ev.data.animate) shown.el.style.animation = 'none';
  });
  window.parent.postMessage({ type: 'alerts-preview-ready' }, window.location.origin);
} else {
render();

const streamQs = new URLSearchParams(scopeQs);
streamQs.set('role', 'obs');
streamQs.set('widget', MODE);
const es = new EventSource(`/api/stream?${streamQs.toString()}`);
es.onopen = clearDisconnect;
es.addEventListener('hello', (ev) => {
  clearDisconnect();
  try {
    const info = JSON.parse(ev.data);
    if (knownAppVersion && info.appVersion && info.appVersion !== knownAppVersion) { window.location.reload(); return; }
    if (info.appVersion) knownAppVersion = info.appVersion;
  } catch { /* ignore */ }
});
es.addEventListener('alerts', (ev) => { clearDisconnect(); try { ingestQueue(JSON.parse(ev.data)); } catch { /* ignore */ } });
es.addEventListener('alerts-config', (ev) => {
  try { config = JSON.parse(ev.data) || config; applyStageConfig(); } catch { /* ignore */ }
});
// If the desktop app shuts down while OBS stays open, stop playback after a brief grace window.
es.onerror = () => {
  if (!disconnectTimer) {
    disconnectTimer = setTimeout(() => {
      disconnectTimer = null;
      if (es.readyState !== EventSource.OPEN) {
        if (shown) { teardown(shown); shown = null; }
        queue = null;
      }
    }, 2500);
  }
};
}

window.__alertsPlayer = {
  get queue() { return queue; },
  get shownItemId() { return shown ? shown.itemId : null; },
  get playKey() { return shown ? shown.playKey : null; },
  get paused() { return Boolean(shown?.el.classList.contains('is-paused')); },
};
