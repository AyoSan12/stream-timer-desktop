// Mediashare resolver + local LRU pre-fetch cache (zero paid API keys).
//
//   X / Twitter : api.fxtwitter.com -> api.vxtwitter.com -> cdn.syndication.twimg.com
//   YouTube     : official IFrame player in OBS (oEmbed availability check only)
//   TikTok / IG : local yt-dlp (engine/ytdlp.js) downloads the MP4 into the cache
//   Direct image: SSRF-guarded https fetch into the cache
//
// Every remote media byte is fetched through `guardedFetch` (https only, every redirect
// hop re-validated, private / loopback / link-local addresses rejected) and served back
// to OBS from <dataDir>/media-cache via /api/media/cache/:key with HTTP 206 Range support.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import dns from 'node:dns/promises';

const UA = 'StreamTimer/1.2.0';
const API_TIMEOUT_MS = 7_000;
const MAX_FILE_BYTES = 40 * 1024 * 1024;
const CACHE_CAP_BYTES = 150 * 1024 * 1024;
const CACHE_KEY_RE = /^[a-f0-9]{64}\.(mp4|jpg|png|webp|gif)$/;
const IMAGE_EXT_BY_TYPE = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

// Test-only escape hatch so the E11 mock server on 127.0.0.1 can stand in for X / CDN hosts.
const ALLOW_LOOPBACK = process.env.STREAM_TIMER_MEDIA_ALLOW_LOOPBACK === '1';

export function isPrivateAddress(ip) {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isPrivateAddress(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
  }
  return true;
}

/** Throws unless url is https (or loopback http in test mode) and resolves only to public addresses. */
export async function assertPublicUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { throw new Error('invalid_url'); }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const loopbackOk = (ALLOW_LOOPBACK || process.env.STREAM_TIMER_MEDIA_ALLOW_LOOPBACK === '1') && (host === '127.0.0.1' || host === 'localhost');
  if (u.username || u.password) throw new Error('blocked_url');
  if (loopbackOk) return u;
  if (u.protocol !== 'https:') throw new Error('https_only');
  // shortcut: DNS is checked before connect, not pinned (rebinding window); pin via custom agent if this ever proxies untrusted hosts at scale.
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true, verbatim: true });
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw new Error('blocked_private_address');
  return u;
}

async function guardedFetch(rawUrl, { maxBytes = MAX_FILE_BYTES, timeoutMs = 20_000, headers = {} } = {}) {
  let current = rawUrl;
  for (let hop = 0; hop < 5; hop += 1) {
    await assertPublicUrl(current);
    const res = await fetch(current, {
      redirect: 'manual',
      headers: { 'user-agent': UA, ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location'), current).toString();
      continue;
    }
    if (!res.ok) throw new Error(`http_${res.status}`);
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > maxBytes) throw new Error('media_too_large');
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > maxBytes) throw new Error('media_too_large');
      chunks.push(chunk);
    }
    return { buf: Buffer.concat(chunks), contentType: String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() };
  }
  throw new Error('too_many_redirects');
}

async function fetchJson(url, timeoutMs = API_TIMEOUT_MS) {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`http_${res.status}`);
  return res.json();
}

// --------------------------------------------------- X payload normalizers ---

function dimsFromUrl(u) {
  const m = /\/(\d{2,5})x(\d{2,5})\//.exec(String(u || ''));
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

function pickBestMp4(variants) {
  const mp4 = (Array.isArray(variants) ? variants : [])
    .filter((v) => v && typeof v.url === 'string' && /mp4/i.test(v.content_type || v.contentType || v.url))
    .map((v) => ({ url: v.url, bitrate: Number(v.bitrate) || 0, dims: dimsFromUrl(v.url) }))
    .filter((v) => !v.dims || Math.min(v.dims.w, v.dims.h) <= 1080);
  mp4.sort((a, b) => b.bitrate - a.bitrate);
  return mp4[0] || null;
}

function normalizeFx(json) {
  const t = json && json.tweet;
  if (!t) throw new Error('fx_no_tweet');
  const all = Array.isArray(t.media?.all) ? t.media.all : [...(t.media?.photos || []), ...(t.media?.videos || [])];
  const vid = all.find((m) => m.type === 'video' || m.type === 'gif');
  const base = { isNsfw: Boolean(t.possibly_sensitive), authorHandle: t.author?.screen_name || '', caption: String(t.text || '').slice(0, 280) };
  if (vid) {
    const best = pickBestMp4(vid.variants) || { url: vid.url, dims: null };
    const w = Number(vid.width) || best.dims?.w || 16;
    const h = Number(vid.height) || best.dims?.h || 9;
    return { ...base, mediaKind: 'video', videoUrl: best.url, posterUrl: vid.thumbnail_url || '', actualDurationSec: Number(vid.duration) || null, portrait: h > w, loop: vid.type === 'gif' };
  }
  const photos = all.filter((m) => m.type === 'photo').map((m) => m.url).filter(Boolean).slice(0, 4);
  if (!photos.length) throw new Error('x_no_media');
  return { ...base, mediaKind: 'images', photos };
}

function normalizeVx(json) {
  if (!json || typeof json !== 'object') throw new Error('vx_invalid');
  const ext = Array.isArray(json.media_extended) ? json.media_extended : [];
  const base = { isNsfw: Boolean(json.possibly_sensitive), authorHandle: json.user_screen_name || '', caption: String(json.text || '').slice(0, 280) };
  const vid = ext.find((m) => m.type === 'video' || m.type === 'gif');
  if (vid && vid.url) {
    const dims = vid.size || {};
    return { ...base, mediaKind: 'video', videoUrl: vid.url, posterUrl: vid.thumbnail_url || '', actualDurationSec: Number(vid.duration_millis) > 0 ? Number(vid.duration_millis) / 1000 : null, portrait: Number(dims.height) > Number(dims.width), loop: vid.type === 'gif' };
  }
  const photos = ext.filter((m) => m.type === 'image').map((m) => m.url).filter(Boolean).slice(0, 4);
  if (!photos.length) throw new Error('x_no_media');
  return { ...base, mediaKind: 'images', photos };
}

function normalizeSyndication(json) {
  const md = Array.isArray(json?.mediaDetails) ? json.mediaDetails : [];
  const base = { isNsfw: Boolean(json?.possibly_sensitive), authorHandle: json?.user?.screen_name || '', caption: String(json?.text || '').slice(0, 280) };
  const vid = md.find((m) => m.type === 'video' || m.type === 'animated_gif');
  if (vid) {
    const best = pickBestMp4(vid.video_info?.variants);
    if (!best) throw new Error('x_no_mp4');
    const ar = vid.video_info?.aspect_ratio || [16, 9];
    return { ...base, mediaKind: 'video', videoUrl: best.url, posterUrl: vid.media_url_https || '', actualDurationSec: Number(vid.video_info?.duration_millis) > 0 ? Number(vid.video_info.duration_millis) / 1000 : null, portrait: ar[1] > ar[0], loop: vid.type === 'animated_gif' };
  }
  const photos = md.filter((m) => m.type === 'photo').map((m) => m.media_url_https).filter(Boolean).slice(0, 4);
  if (!photos.length) throw new Error('x_no_media');
  return { ...base, mediaKind: 'images', photos };
}

// ------------------------------------------------------------------ Factory ---

export function createMediaResolver({ dataDir, ytdlp = null, logger = () => {} }) {
  const cacheDir = path.join(dataDir, 'media-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const xBases = {
    fx: process.env.STREAM_TIMER_FXTWITTER_BASE || 'https://api.fxtwitter.com',
    vx: process.env.STREAM_TIMER_VXTWITTER_BASE || 'https://api.vxtwitter.com',
    syn: process.env.STREAM_TIMER_SYNDICATION_BASE || 'https://cdn.syndication.twimg.com',
  };

  function cachePath(key) {
    return CACHE_KEY_RE.test(String(key || '')) ? path.join(cacheDir, key) : null;
  }

  function evictLru() {
    let files = [];
    try {
      files = fs.readdirSync(cacheDir).filter((f) => CACHE_KEY_RE.test(f)).map((f) => {
        const st = fs.statSync(path.join(cacheDir, f));
        return { f, size: st.size, t: st.mtimeMs };
      });
    } catch { return; }
    let total = files.reduce((s, x) => s + x.size, 0);
    files.sort((a, b) => a.t - b.t);
    while (total > CACHE_CAP_BYTES && files.length > 1) {
      const victim = files.shift();
      try { fs.unlinkSync(path.join(cacheDir, victim.f)); total -= victim.size; } catch { /* in use */ }
    }
  }

  function keyFor(sourceUrl, ext) {
    return `${crypto.createHash('sha256').update(sourceUrl).digest('hex')}.${ext}`;
  }

  function touch(file) {
    const now = new Date();
    try { fs.utimesSync(file, now, now); } catch { /* ignore */ }
  }

  async function cacheRemote(remoteUrl, { expect }) {
    const guessExt = expect === 'video' ? 'mp4' : (/\.(png|webp|gif)(?:$|\?)/i.exec(remoteUrl)?.[1]?.toLowerCase() || 'jpg');
    const known = path.join(cacheDir, keyFor(remoteUrl, guessExt));
    if (fs.existsSync(known)) { touch(known); return path.basename(known); }
    const { buf, contentType } = await guardedFetch(remoteUrl);
    let ext = guessExt;
    if (expect === 'image') {
      ext = IMAGE_EXT_BY_TYPE[contentType];
      if (!ext) throw new Error('not_an_image');
    } else if (!/^video\/|application\/octet-stream|binary/.test(contentType)) {
      throw new Error('not_a_video');
    }
    const key = keyFor(remoteUrl, ext);
    const file = path.join(cacheDir, key);
    fs.writeFileSync(`${file}.tmp`, buf);
    fs.renameSync(`${file}.tmp`, file);
    evictLru();
    return key;
  }

  async function lookupX(detected) {
    let user = 'i';
    try { user = new URL(detected.rawUrl).pathname.split('/').filter(Boolean)[0] || 'i'; } catch { /* keep i */ }
    if (!/^[A-Za-z0-9_]{1,30}$/.test(user)) user = 'i';
    const id = detected.canonicalId;
    const layers = [
      ['fxtwitter', () => fetchJson(`${xBases.fx}/${user}/status/${id}`).then(normalizeFx)],
      ['vxtwitter', () => fetchJson(`${xBases.vx}/${user}/status/${id}`).then(normalizeVx)],
      ['syndication', () => fetchJson(`${xBases.syn}/tweet-result?id=${id}&token=a`).then(normalizeSyndication)],
    ];
    let lastErr = null;
    for (const [layer, run] of layers) {
      try {
        const out = await run();
        return { ...out, resolvedVia: layer };
      } catch (err) {
        lastErr = err;
        logger('x_resolver_layer_failed', { layer, error: String(err && err.message || err).slice(0, 80) });
      }
    }
    throw new Error(`x_unresolved:${lastErr ? lastErr.message : 'unknown'}`);
  }

  /**
   * Resolve + pre-fetch one detected media item. Resolves to the overlay-ready shape:
   * { sourceType, kind: 'video'|'images'|'youtube', srcKey, remoteSrc, photoKeys, posterUrl, youtubeId,
   *   startSec, actualDurationSec, isNsfw, portrait, loop, authorHandle, caption, resolvedVia }
   */
  async function resolve(detected) {
    if (!detected || !detected.sourceType) throw new Error('no_media');
    const out = {
      sourceType: detected.sourceType, kind: 'video', srcKey: null, remoteSrc: null, photoKeys: [],
      posterUrl: '', youtubeId: null, startSec: Number(detected.startSec) || 0, actualDurationSec: null,
      isNsfw: false, portrait: false, loop: false, authorHandle: '', caption: '', resolvedVia: '',
    };

    if (detected.sourceType === 'x') {
      const x = await lookupX(detected);
      Object.assign(out, {
        isNsfw: x.isNsfw, authorHandle: x.authorHandle, caption: x.caption, resolvedVia: x.resolvedVia,
        posterUrl: x.posterUrl || '', portrait: Boolean(x.portrait), loop: Boolean(x.loop), actualDurationSec: x.actualDurationSec || null,
      });
      if (x.mediaKind === 'images') {
        out.kind = 'images';
        const keys = [];
        for (const ph of x.photos) {
          try { keys.push(await cacheRemote(ph, { expect: 'image' })); } catch (err) { logger('x_photo_prefetch_failed', { error: String(err.message).slice(0, 60) }); }
        }
        if (!keys.length) throw new Error('x_photos_unavailable');
        out.photoKeys = keys;
      } else {
        try {
          out.srcKey = await cacheRemote(x.videoUrl, { expect: 'video' });
        } catch (err) {
          if (String(err.message) !== 'media_too_large') throw err;
          await assertPublicUrl(x.videoUrl);
          out.remoteSrc = x.videoUrl; // too big to cache: let OBS stream it directly
        }
      }
      return out;
    }

    if (detected.sourceType === 'youtube') {
      if (!/^[A-Za-z0-9_-]{11}$/.test(detected.canonicalId)) throw new Error('youtube_invalid_id');
      out.kind = 'youtube';
      out.youtubeId = detected.canonicalId;
      out.posterUrl = `https://i.ytimg.com/vi/${out.youtubeId}/hqdefault.jpg`;
      if (process.env.STREAM_TIMER_YT_OEMBED !== '0') {
        try {
          const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${out.youtubeId}`)}&format=json`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(4_000) });
          if (res.status === 401 || res.status === 403 || res.status === 404) throw new Error('youtube_unavailable');
          if (res.ok) {
            const j = await res.json();
            out.caption = String(j.title || '').slice(0, 200);
            out.authorHandle = String(j.author_name || '').slice(0, 80);
            if (typeof j.thumbnail_url === 'string' && /^https:\/\//i.test(j.thumbnail_url)) {
              out.posterUrl = String(j.thumbnail_url).slice(0, 400);
            }
          }
        } catch (err) {
          if (String(err.message) === 'youtube_unavailable') throw err; // offline / slow oEmbed must not block playback
        }
      }
      return out;
    }

    if (detected.sourceType === 'tiktok' || detected.sourceType === 'instagram') {
      if (!ytdlp || !ytdlp.getStatus().ready) throw new Error('ytdlp_not_installed');
      const key = keyFor(detected.rawUrl, 'mp4');
      const file = path.join(cacheDir, key);
      out.portrait = true;
      if (fs.existsSync(file)) { touch(file); out.srcKey = key; return out; }
      const tmp = `${file}.dl`;
      try {
        const meta = await ytdlp.downloadTo(detected.rawUrl, tmp, { maxBytes: MAX_FILE_BYTES });
        fs.renameSync(tmp, file);
        evictLru();
        Object.assign(out, { srcKey: key, actualDurationSec: meta.durationSec, caption: meta.title, authorHandle: meta.uploader, isNsfw: meta.ageLimit >= 18 });
      } finally {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      }
      return out;
    }

    if (detected.sourceType === 'image') {
      out.kind = 'images';
      out.photoKeys = [await cacheRemote(detected.rawUrl, { expect: 'image' })];
      return out;
    }
    throw new Error('unsupported_media');
  }

  return { resolve, cachePath };
}
