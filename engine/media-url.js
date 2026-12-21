// Media URL detection and playback calculation utilities.
// Pure functions for detecting supported media URLs and calculating playback durations.
export const MEDIA_SOURCE_TYPES = ['x', 'youtube', 'tiktok', 'instagram', 'image'];
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function parseYouTubeStartSec(url) {
  let raw = url.searchParams.get('t');
  if (raw === null || raw === '') {
    raw = url.searchParams.get('start');
  }
  if (!raw) {
    return 0;
  }
  const value = String(raw).trim();
  if (!value) {
    return 0;
  }
  if (/^\d+$/.test(value)) {
    return parseInt(value, 10);
  }
  const m = value.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/i);
  if (!m) {
    return 0;
  }
  if (!m[1] && !m[2] && !m[3]) {
    return 0;
  }
  const hours = m[1] ? parseInt(m[1], 10) : 0;
  const minutes = m[2] ? parseInt(m[2], 10) : 0;
  const seconds = m[3] ? parseInt(m[3], 10) : 0;
  return hours * 3600 + minutes * 60 + seconds;
}
export function detectMediaUrl(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return null;
  }
  const pattern = /https?:\/\/[^\s<>"']+/gi;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    let rawUrl = match[0];
    while (rawUrl.length > 0 && '.,;:!?)]}'.includes(rawUrl[rawUrl.length - 1])) {
      rawUrl = rawUrl.slice(0, -1);
    }
    if (!rawUrl) {
      continue;
    }
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      continue;
    }
    let host = url.hostname.toLowerCase();
    while (host.startsWith('www.') || host.startsWith('m.') || host.startsWith('mobile.')) {
      if (host.startsWith('www.')) {
        host = host.slice(4);
      } else if (host.startsWith('mobile.')) {
        host = host.slice(7);
      } else if (host.startsWith('m.')) {
        host = host.slice(2);
      } else {
        break;
      }
    }
    const pathname = url.pathname;
    if (host === 'x.com' || host === 'twitter.com' || host === 'fxtwitter.com' || host === 'vxtwitter.com' || host === 'fixupx.com' || host === 'fixvx.com') {
      const m = pathname.match(/^\/[^\/]+\/status\/(\d+)(?:\/|$)/);
      if (m) {
        return { sourceType: 'x', rawUrl, canonicalId: m[1], startSec: 0 };
      }
    }
    if (host === 'youtube.com' || host === 'music.youtube.com' || host === 'youtu.be') {
      let id = null;
      if (host === 'youtu.be') {
        const m = pathname.match(/^\/([A-Za-z0-9_-]{11})(?:\/|$)/);
        if (m) {
          id = m[1];
        }
      } else if (/^\/watch\/?$/.test(pathname)) {
        const v = url.searchParams.get('v');
        if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) {
          id = v;
        }
      } else {
        const m = pathname.match(/^\/(?:shorts|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/);
        if (m) {
          id = m[1];
        }
      }
      if (id) {
        return { sourceType: 'youtube', rawUrl, canonicalId: id, startSec: parseYouTubeStartSec(url) };
      }
    }
    if (host === 'tiktok.com' || host === 'vm.tiktok.com' || host === 'vt.tiktok.com') {
      if (host === 'tiktok.com') {
        let m = pathname.match(/^\/@[^\/]+\/video\/(\d+)(?:\/|$)/);
        if (m) {
          return { sourceType: 'tiktok', rawUrl, canonicalId: m[1], startSec: 0 };
        }
        m = pathname.match(/^\/t\/([A-Za-z0-9]+)(?:\/|$)/);
        if (m) {
          return { sourceType: 'tiktok', rawUrl, canonicalId: 'short:' + m[1], startSec: 0 };
        }
      } else {
        const m = pathname.match(/^\/([A-Za-z0-9]+)(?:\/|$)/);
        if (m) {
          return { sourceType: 'tiktok', rawUrl, canonicalId: 'short:' + m[1], startSec: 0 };
        }
      }
    }
    if (host === 'instagram.com') {
      const m = pathname.match(/^\/(?:reels|reel|p|tv)\/([A-Za-z0-9_-]+)(?:\/|$)/);
      if (m) {
        return { sourceType: 'instagram', rawUrl, canonicalId: m[1], startSec: 0 };
      }
    }
    if (url.protocol === 'https:' && /\.(jpg|jpeg|png|webp|gif)$/i.test(pathname)) {
      return { sourceType: 'image', rawUrl, canonicalId: rawUrl, startSec: 0 };
    }
  }
  return null;
}
export function cleanMessageUrls(message, matchedUrl) {
  if (typeof message !== 'string') {
    return '';
  }
  let result = message;
  if (typeof matchedUrl === 'string' && matchedUrl.length > 0) {
    result = result.split(matchedUrl).join('');
  }
  return result.replace(/\s+/g, ' ').trim();
}
function detectStructured(container) {
  const media = isPlainObject(container.media) ? container.media : null;
  if (media && isPlainObject(media.video)) {
    const video = media.video;
    const id = video.id;
    if (typeof id === 'string' && id.length > 0) {
      if (video.type === 'tiktok') {
        if (/^\d{5,25}$/.test(id)) {
          return { sourceType: 'tiktok', rawUrl: `https://www.tiktok.com/@/video/${id}`, canonicalId: String(id), startSec: 0, fromStructured: true };
        }
        if (/^[A-Za-z0-9_-]{6,20}$/.test(id)) {
          return { sourceType: 'tiktok', rawUrl: `https://vt.tiktok.com/${id}/`, canonicalId: 'short:' + id, startSec: 0, fromStructured: true };
        }
      }
      if (video.type === '' || video.type === 'youtube' || video.type === undefined || video.type === null) {
        if (/^[A-Za-z0-9_-]{11}$/.test(id)) {
          return { sourceType: 'youtube', rawUrl: `https://www.youtube.com/watch?v=${id}`, canonicalId: id, startSec: Math.max(0, Math.floor(Number(video.start) || 0)), fromStructured: true };
        }
      }
    }
  }
  if (media) {
    const gifVal = media.gif;
    let gifUrl = null;
    if (typeof gifVal === 'string' && gifVal.length > 0) {
      gifUrl = gifVal;
    } else if (gifVal && typeof gifVal === 'object' && !Array.isArray(gifVal) && typeof gifVal.url === 'string' && gifVal.url.length > 0) {
      gifUrl = gifVal.url;
    }
    if (gifUrl) {
      if (!/^https?:\/\//i.test(gifUrl) && /^[A-Za-z0-9]{8,32}$/.test(gifUrl)) {
        const giphy = `https://media.giphy.com/media/${gifUrl}/giphy.gif`;
        return { sourceType: 'image', rawUrl: giphy, canonicalId: giphy, startSec: 0, fromStructured: true };
      }
      const hit = detectMediaUrl(gifUrl);
      if (hit) {
        return { sourceType: hit.sourceType, rawUrl: hit.rawUrl, canonicalId: hit.canonicalId, startSec: hit.startSec, fromStructured: true };
      }
      try {
        const u = new URL(gifUrl);
        if (u.protocol === 'https:') {
          return { sourceType: 'image', rawUrl: gifUrl, canonicalId: gifUrl, startSec: 0, fromStructured: true };
        }
      } catch {
      }
    }
  }
  const candidates = [];
  if (media && typeof media.url === 'string' && media.url.length > 0) {
    candidates.push(media.url);
  }
  if (media && typeof media.videoUrl === 'string' && media.videoUrl.length > 0) {
    candidates.push(media.videoUrl);
  }
  if (isPlainObject(container.mediaShare) && typeof container.mediaShare.url === 'string' && container.mediaShare.url.length > 0) {
    candidates.push(container.mediaShare.url);
  }
  if (isPlainObject(container.etc) && isPlainObject(container.etc.media) && typeof container.etc.media.url === 'string' && container.etc.media.url.length > 0) {
    candidates.push(container.etc.media.url);
  }
  if (isPlainObject(container.attachment) && typeof container.attachment.url === 'string' && container.attachment.url.length > 0) {
    candidates.push(container.attachment.url);
  }
  for (const cand of candidates) {
    const hit = detectMediaUrl(cand);
    if (hit) {
      return { sourceType: hit.sourceType, rawUrl: hit.rawUrl, canonicalId: hit.canonicalId, startSec: hit.startSec, fromStructured: true };
    }
  }
  return null;
}
function detectFlatProviderMedia(container) {
  const evtType = typeof container.type === 'string' ? container.type.trim().toLowerCase() : '';
  const mType = typeof container.mediaType === 'string' ? container.mediaType.trim().toLowerCase() : '';
  const mId = typeof container.mediaId === 'string' || typeof container.mediaId === 'number' ? String(container.mediaId).trim() : '';
  const gifUrl = typeof container.gifUrl === 'string' ? container.gifUrl.trim() : '';

  // Tako dashboard "Test Webhook" sends type:"alert" with dummy mediaType + gifUrl together; ignore dummy fields.
  const isTakoAlertSample = evtType === 'alert' && Boolean(mType) && Boolean(gifUrl);
  if (isTakoAlertSample) {
    return { hit: null, suppressMessageScan: false };
  }

  if (mType && mId && evtType !== 'alert') {
    const startSec = Math.max(0, Math.floor(Number(container.mediaStartTime ?? container.mediaStart ?? 0) || 0));
    const urlHit = detectMediaUrl(mId);
    if (urlHit) {
      return {
        hit: { sourceType: urlHit.sourceType, rawUrl: urlHit.rawUrl, canonicalId: urlHit.canonicalId, startSec: startSec || urlHit.startSec, fromStructured: true },
        suppressMessageScan: true,
      };
    }
    if (mType === 'youtube' || mType === 'yt' || mType === 'youtube_shorts' || mType === 'shorts') {
      if (/^[A-Za-z0-9_-]{11}$/.test(mId)) {
        return {
          hit: { sourceType: 'youtube', rawUrl: `https://www.youtube.com/watch?v=${mId}`, canonicalId: mId, startSec, fromStructured: true },
          suppressMessageScan: true,
        };
      }
    } else if (mType === 'tiktok' || mType === 'tt') {
      if (/^\d{5,25}$/.test(mId)) {
        return {
          hit: { sourceType: 'tiktok', rawUrl: `https://www.tiktok.com/@/video/${mId}`, canonicalId: mId, startSec: 0, fromStructured: true },
          suppressMessageScan: true,
        };
      }
    } else if (mType === 'instagram' || mType === 'ig' || mType === 'instagram_reels' || mType === 'reels' || mType === 'reel') {
      if (/^[A-Za-z0-9_-]{5,40}$/.test(mId)) {
        return {
          hit: { sourceType: 'instagram', rawUrl: `https://www.instagram.com/reel/${mId}/`, canonicalId: mId, startSec: 0, fromStructured: true },
          suppressMessageScan: true,
        };
      }
    } else if (mType === 'x' || mType === 'twitter') {
      if (/^\d{5,25}$/.test(mId)) {
        return {
          hit: { sourceType: 'x', rawUrl: `https://x.com/i/status/${mId}`, canonicalId: mId, startSec: 0, fromStructured: true },
          suppressMessageScan: true,
        };
      }
    }
    // Platform explicitly declared a mediashare payload even if mediaType/mediaId is unknown: never hijack with a message link.
    if (evtType === 'mediashare') {
      return { hit: null, suppressMessageScan: true };
    }
  }

  if (gifUrl) {
    const hit = detectMediaUrl(gifUrl);
    if (hit) {
      return {
        hit: { sourceType: hit.sourceType, rawUrl: hit.rawUrl, canonicalId: hit.canonicalId, startSec: hit.startSec, fromStructured: true },
        suppressMessageScan: true,
      };
    }
    try {
      const u = new URL(gifUrl);
      if (u.protocol === 'https:') {
        return {
          hit: { sourceType: 'image', rawUrl: gifUrl, canonicalId: gifUrl, startSec: 0, fromStructured: true },
          suppressMessageScan: true,
        };
      }
    } catch { /* ignore invalid gifUrl */ }
  }

  return { hit: null, suppressMessageScan: evtType === 'mediashare' && Boolean(mType || mId) };
}

export function isProviderNsfw(rawPayload) {
  if (!isPlainObject(rawPayload)) return false;
  const d = isPlainObject(rawPayload.data) ? rawPayload.data : null;
  return Boolean(rawPayload._isNSFW || rawPayload.isNsfw || rawPayload.nsfw || (d && (d._isNSFW || d.isNsfw || d.nsfw)));
}

export function detectMediaFromPayload(rawPayload, message = '') {
  const p = isPlainObject(rawPayload) ? rawPayload : {};
  const containers = [p];
  if (isPlainObject(p.data)) {
    containers.push(p.data);
  }
  let suppressMessageScan = false;
  for (const container of containers) {
    const hit = detectStructured(container);
    if (hit) {
      return { detected: hit, cleanedMessage: cleanMessageUrls(message, '') };
    }
    const flat = detectFlatProviderMedia(container);
    if (flat.hit) {
      return { detected: flat.hit, cleanedMessage: cleanMessageUrls(message, '') };
    }
    if (flat.suppressMessageScan) {
      suppressMessageScan = true;
    }
  }
  if (suppressMessageScan) {
    return { detected: null, cleanedMessage: cleanMessageUrls(message, '') };
  }
  const hitB = detectMediaUrl(message);
  if (hitB) {
    return { detected: { sourceType: hitB.sourceType, rawUrl: hitB.rawUrl, canonicalId: hitB.canonicalId, startSec: hitB.startSec, fromStructured: false }, cleanedMessage: cleanMessageUrls(message, hitB.rawUrl) };
  }
  return { detected: null, cleanedMessage: cleanMessageUrls(message, '') };
}
export function calculateMediaPlayback({ media, mediaKind, actualDurationSec, grossAmount, mediashareConfig } = {}) {
  if (!media || !MEDIA_SOURCE_TYPES.includes(media.sourceType)) {
    return { allowMedia: false, reason: 'no_media', durationSec: 0, slideIntervalMs: null };
  }
  if (!mediashareConfig || !mediashareConfig.enabled) {
    return { allowMedia: false, reason: 'mediashare_disabled', durationSec: 0, slideIntervalMs: null };
  }
  const sources = mediashareConfig.sources;
  const source = sources && typeof sources === 'object' ? sources[media.sourceType] : undefined;
  if (!source || !source.enabled) {
    return { allowMedia: false, reason: 'source_disabled', durationSec: 0, slideIntervalMs: null };
  }
  if (Number(grossAmount) < Number(source.minAmount)) {
    return { allowMedia: false, reason: 'below_min_amount', durationSec: 0, slideIntervalMs: null };
  }
  if (mediaKind === 'images' || mediaKind === 'image' || media.sourceType === 'image') {
    const durationSec = Number(source.imageDurationSec) || 10;
    let n = Array.isArray(media.photos) ? media.photos.length : 1;
    if (n < 1) {
      n = 1;
    }
    const slideIntervalMs = n > 1 ? Math.max(1500, Math.floor(durationSec * 1000 / n)) : null;
    return { allowMedia: true, reason: 'ok', durationSec, slideIntervalMs };
  }
  const pps = Number(source.pricePerSecond) || 0;
  const boughtSec = pps > 0 ? Math.floor(Number(grossAmount) / pps + 1e-9) : Number(source.maxDurationSec);
  const upper = Math.min(Number(source.maxDurationSec), Number(actualDurationSec) > 0 ? Number(actualDurationSec) : Number(source.maxDurationSec));
  const lower = Math.min(Number(source.minDurationSec), upper);
  let durationSec = Math.max(lower, Math.min(upper, boughtSec));
  durationSec = Math.max(1, Math.floor(durationSec));
  return { allowMedia: true, reason: 'ok', durationSec, slideIntervalMs: null };
}
