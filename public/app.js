'use strict';

const $ = (selector, root = document) => root.querySelector(selector);

const uiText = (key, fallback, values) =>
  typeof window.fmdT === 'function' ? window.fmdT(key, fallback, values) : fallback;

const form = $('#form');
const urlInput = $('#url');
const pasteBtn = $('#pasteBtn');
const clearBtn = $('#clearBtn');
const submitBtn = $('#submitBtn');
const submitLabel = $('#submitLabel');
const result = $('#result');
const skeleton = $('#skeleton');
const errorBox = $('#error');
const preview = $('#preview');
const toastEl = $('#toast');
const recentWrap = $('#recent');
const copyBtn = $('#copyBtn');
const detectedEl = $('#detected');

const PLATFORM_LABELS = {
  tiktok: 'TikTok',
  instagram: 'Instagram',
  facebook: 'Facebook',
  pinterest: 'Pinterest',
  threads: 'Threads',
  vk: 'VK',
  vimeo: 'Vimeo',
  dailymotion: 'Dailymotion',
  x: 'X',
  rednote: 'RedNote',
};

const SUPPORTED_LINK_MESSAGE =
  uiText('unsupportedLink', 'That link isn\'t supported. Paste a TikTok, Instagram, Facebook, Pinterest, Threads, VK, Vimeo, Dailymotion, X or RedNote link.');

const RECENT_KEY = 'fastmediadl:recent';
const LEGACY_RECENT_KEY = RECENT_KEY.replace('fastmediadl:', 'tokgrab:');
const MAX_RECENT = 5;
// Set on the TikTok MP3 page so the MP3 button becomes the primary action.
const AUDIO_FIRST = document.body.dataset.audioFirst === 'true';

let currentData = null;
let controller = null;
let toastTimer = null;

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function formatCount(value) {
  const n = Number(value) || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(n);
}

function formatDuration(seconds) {
  const total = Math.round(Number(seconds) || 0);
  if (total <= 0) return '';
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  }
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function formatDate(timestamp) {
  if (!timestamp) return '';
  const date = new Date(Number(timestamp) * 1000);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(document.documentElement.lang || undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function toast(message, duration = 3400) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), duration);
}

function setLoading(loading) {
  submitBtn.disabled = loading;
  submitBtn.classList.toggle('loading', loading);
  submitLabel.textContent = loading ? uiText('fetchingEllipsis', 'Fetching…') : uiText('download', 'Download');
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

function clearError() {
  errorBox.hidden = true;
  errorBox.textContent = '';
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Recent searches                                                     */
/* ------------------------------------------------------------------ */

function readRecent() {
  try {
    const value = JSON.parse(
      localStorage.getItem(RECENT_KEY) ||
        localStorage.getItem(LEGACY_RECENT_KEY) ||
        '[]'
    );
    return Array.isArray(value) ? value.filter((item) => item && item.url) : [];
  } catch {
    return [];
  }
}

function clearRecent() {
  try {
    localStorage.removeItem(RECENT_KEY);
    localStorage.removeItem(LEGACY_RECENT_KEY);
  } catch {
    /* storage may be unavailable */
  }
  renderRecent();
}

function renderRecent() {
  const items = readRecent();
  recentWrap.innerHTML = '';
  recentWrap.hidden = items.length === 0;
  if (!items.length) return;

  const label = document.createElement('span');
  label.className = 'recent-label';
  label.textContent = uiText('recent', 'Recent:');
  recentWrap.appendChild(label);

  for (const item of items) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.textContent = item.label || item.url;
    chip.title = item.url;
    chip.addEventListener('click', () => {
      urlInput.value = item.url;
      updateClearButton();
      updateDetected();
      go(item.url);
    });
    recentWrap.appendChild(chip);
  }

  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'chip recent-clear';
  clear.textContent = uiText('clear', 'Clear');
  clear.title = uiText('clearRecentLinks', 'Clear recent links');
  clear.setAttribute('aria-label', uiText('clearRecentLinks', 'Clear recent links'));
  clear.addEventListener('click', clearRecent);
  recentWrap.appendChild(clear);
}

function remember(url, label) {
  const items = readRecent().filter((item) => item.url !== url);
  items.unshift({ url, label: label || url });
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(items.slice(0, MAX_RECENT)));
  } catch {
    /* storage may be unavailable */
  }
  renderRecent();
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function mediaTile(image, index) {
  const link = document.createElement('a');
  link.className = 'gallery-item';
  link.href = image.download;
  link.setAttribute('download', '');
  link.title =
    image.kind === 'video'
      ? uiText('downloadVideoN', `Download video ${index + 1}`, { n: index + 1 })
      : uiText('downloadPhotoN', `Download photo ${index + 1}`, { n: index + 1 });

  if (image.kind === 'video') {
    link.classList.add('gallery-video', 'loaded');
    const clip = document.createElement('video');
    clip.muted = true;
    clip.playsInline = true;
    clip.preload = 'metadata';
    if (image.poster) clip.poster = image.poster;
    clip.src = image.url;
    link.appendChild(clip);
    return link;
  }

  const img = document.createElement('img');
  img.alt = `Photo ${index + 1}`;
  img.decoding = 'async';
  if (index < 8) {
    img.loading = 'eager';
    if (index < 4) img.fetchPriority = 'high';
  } else {
    img.loading = 'lazy';
  }
  img.addEventListener(
    'load',
    () => {
      img.classList.add('loaded');
      link.classList.add('loaded');
    },
    { once: true }
  );
  img.addEventListener(
    'error',
    () => {
      link.classList.add('failed');
      img.classList.add('loaded');
    },
    { once: true }
  );
  img.src = image.url;
  link.appendChild(img);
  return link;
}

function renderVideoPreview(url, cover) {
  preview.classList.add('has-video');
  const video = document.createElement('video');
  video.controls = true;
  video.playsInline = true;
  video.preload = 'metadata';
  if (cover) video.poster = cover;
  video.src = url;
  video.addEventListener(
    'error',
    () => toast(uiText('previewFailed', 'Preview failed to load — you can still try the download button.'), 4200),
    { once: true }
  );
  preview.appendChild(video);
}

function renderPreview(data) {
  preview.innerHTML = '';
  preview.classList.remove('has-video', 'has-gallery', 'has-image');

  const images = data.images || [];

  if (data.type === 'photos' && images.length === 1) {
    const single = images[0];
    if (single.kind === 'video') {
      renderVideoPreview(single.url, single.poster);
      return;
    }
    preview.classList.add('has-image');
    const link = document.createElement('a');
    link.className = 'preview-image-link';
    link.href = single.download;
    link.setAttribute('download', '');
    link.title = uiText('downloadImage', 'Download image');

    const img = document.createElement('img');
    img.className = 'preview-image';
    img.src = single.url;
    img.alt = 'Post image';
    img.decoding = 'async';
    img.fetchPriority = 'high';
    img.addEventListener(
      'error',
      () => toast(uiText('previewFailed', 'Preview failed to load — you can still try the download button.'), 4200),
      { once: true }
    );
    link.appendChild(img);
    preview.appendChild(link);
    return;
  }

  if (data.type === 'photos' && images.length) {
    preview.classList.add('has-gallery');
    const gallery = document.createElement('div');
    gallery.className = 'gallery';
    images.forEach((image, index) => {
      gallery.appendChild(mediaTile(image, index));
    });
    preview.appendChild(gallery);
    return;
  }

  if (data.video) {
    renderVideoPreview(data.video.url, data.cover);
    return;
  }

  const empty = document.createElement('p');
  empty.className = 'preview-empty';
  empty.textContent = uiText('noPlayablePost', 'No playable media was found for this post.');
  preview.appendChild(empty);
}

function render(data) {
  // Unified resolver responses reuse the legacy shape, but normalize the
  // few fields this renderer dereferences so a provider payload with
  // missing metadata can never break the result panel.
  data.images = Array.isArray(data.images) ? data.images : [];
  data.author = data.author || {};
  data.stats = data.stats || {};
  currentData = data;

  const avatar = $('#resAvatar');
  avatar.onerror = () => {
    avatar.hidden = true;
  };
  avatar.alt = data.author.nickname ? `${data.author.nickname} avatar` : '';
  if (data.author.avatar) {
    avatar.src = data.author.avatar;
    avatar.hidden = false;
  } else {
    avatar.removeAttribute('src');
    avatar.hidden = true;
  }

  const platformKey = String(data.source || data.platform || '').toLowerCase();
  const platformLabel = PLATFORM_LABELS[platformKey] || '';
  $('#resNickname').textContent =
    data.author.nickname || (platformLabel ? uiText('platformCreator', '{platform} creator', { platform: platformLabel }) : uiText('creator', 'Creator'));
  $('#resUsername').textContent = data.author.username ? `@${data.author.username}` : '';
  $('#resBadge').textContent =
    platformKey === 'tiktok' ? uiText('noWatermark', 'No watermark') : platformLabel || uiText('ready', 'Ready');

  const title = $('#resTitle');
  title.textContent = data.title || '';
  title.title = data.title || '';
  title.hidden = !data.title;

  const dateText = formatDate(data.createdAt);
  const durationText = formatDuration(data.duration);
  $('#resDate').textContent = dateText;
  $('#resDuration').textContent = durationText;
  $('#resDate').parentElement.hidden = !dateText && !durationText;

  $('#statPlays').textContent = formatCount(data.stats.plays);
  $('#statLikes').textContent = formatCount(data.stats.likes);
  $('#statComments').textContent = formatCount(data.stats.comments);
  $('#statShares').textContent = formatCount(data.stats.shares);

  const dlVideo = $('#dlVideo');
  const dlLabel = dlVideo.querySelector('span');
  const dlBadge = dlVideo.querySelector('em');
  const singlePhoto =
    data.type === 'photos' && data.images.length === 1 ? data.images[0] : null;
  let primary = null;
  let primaryKind = '';
  if (data.type !== 'photos' && data.video) {
    primary = data.video;
    primaryKind = 'video';
  } else if (singlePhoto) {
    primary = singlePhoto;
    primaryKind = singlePhoto.kind === 'video' ? 'video' : 'photo';
  }
  if (primary && primary.download) {
    dlVideo.hidden = false;
    dlVideo.href = primary.download;
    dlVideo.setAttribute('download', '');
    if (dlLabel) dlLabel.textContent = primaryKind === 'photo' ? uiText('downloadPhotoPlain', 'Download photo') : uiText('downloadVideo', 'Download video');
    if (dlBadge) dlBadge.textContent = primaryKind === 'photo' ? 'JPG' : 'MP4';
  } else {
    dlVideo.hidden = true;
    dlVideo.removeAttribute('href');
  }

  const dlAudio = $('#dlAudio');
  const audioLabel = dlAudio.querySelector('span');
  const audioBadge = dlAudio.querySelector('em');
  const hasMp3 = Boolean(data.audio && data.audio.mp3);
  if (data.audio) {
    dlAudio.hidden = false;
    dlAudio.href = hasMp3 ? data.audio.mp3 : data.audio.download;
    dlAudio.setAttribute('download', '');
    dlAudio.title = data.audio.title
      ? `Audio: ${data.audio.title}`
      : hasMp3
        ? uiText('downloadMp3Audio', 'Download MP3 audio')
        : uiText('downloadAudio', 'Download audio');
    if (audioLabel) audioLabel.textContent = hasMp3 ? uiText('downloadMp3', 'Download MP3') : uiText('downloadAudio', 'Download audio');
    if (audioBadge) audioBadge.textContent = hasMp3 ? 'MP3' : 'AUDIO';
  } else {
    dlAudio.hidden = true;
    dlAudio.removeAttribute('href');
  }

  // On the TikTok MP3 page audio is the main product: promote the MP3 button
  // to primary and keep the MP4 video as a secondary option.
  if (AUDIO_FIRST) {
    if (data.audio) {
      dlAudio.className = 'btn primary';
      dlVideo.className = 'btn ghost';
      dlVideo.parentNode.insertBefore(dlAudio, dlVideo);
    } else {
      dlAudio.className = 'btn ghost';
      dlVideo.className = 'btn primary';
    }
  }

  copyBtn.hidden = !data.video && !data.images.length && !data.audio;

  $('#photoNote').hidden = data.type !== 'photos';

  renderPreview(data);
  result.hidden = false;
}

/* ------------------------------------------------------------------ */
/* Fetching                                                            */
/* ------------------------------------------------------------------ */

function parsePastedUrl(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const withScheme = text.match(/https?:\/\/[^\s<>"'`]+/i);
  let candidate = withScheme ? withScheme[0] : '';
  if (!candidate && /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>"'`]*)?$/i.test(text)) {
    candidate = `https://${text}`;
  }
  if (!candidate) return null;
  try {
    return new URL(candidate.replace(/[)\],.;!?]+$/g, ''));
  } catch {
    return null;
  }
}

function detectHomepagePlatform(value) {
  const url = parsePastedUrl(value);
  if (!url) return 'unknown';
  const host = url.hostname.toLowerCase();
  const is = (domain) => host === domain || host.endsWith('.' + domain);
  if (is('tiktok.com')) return 'tiktok';
  if (is('instagram.com') || is('instagr.am')) return 'instagram';
  if (is('facebook.com') || is('fb.com') || is('fb.watch') || is('fb.me')) return 'facebook';
  if (is('threads.com') || is('threads.net')) return 'threads';
  if (is('vk.com') || is('vkvideo.ru') || is('vk.me')) return 'vk';
  if (is('vimeo.com')) return 'vimeo';
  if (is('dailymotion.com') || host === 'dai.ly') return 'dailymotion';
  if (is('x.com') || is('twitter.com') || host === 't.co') return 'x';
  if (is('xiaohongshu.com') || is('rednote.com') || is('xhslink.com') || is('xhslink.cn')) return 'rednote';
  if (/^pinterest\./.test(host) || /\.pinterest\./.test(host) || host === 'pin.it' || host.endsWith('.pin.it')) return 'pinterest';
  return 'unknown';
}

function describePastedLink(value) {
  const url = parsePastedUrl(value);
  if (!url) return '';
  const platform = detectHomepagePlatform(value);
  if (platform === 'unknown') return '';
  const path = url.pathname.toLowerCase();
  if (platform === 'instagram') {
    if (path.includes('/reel/') || path.includes('/reels/')) return uiText('detectedInstagramReel', 'Instagram Reel detected');
    if (path.includes('/tv/')) return uiText('detectedInstagramVideo', 'Instagram video detected');
    if (path.includes('/p/')) return uiText('detectedInstagramPost', 'Instagram post detected');
    return uiText('detectedInstagramLink', 'Instagram link detected');
  }
  if (platform === 'facebook') {
    if (path.includes('/reel/')) return uiText('detectedFacebookReel', 'Facebook Reel detected');
    if (path.includes('/video') || path.includes('/watch')) return uiText('detectedFacebookVideo', 'Facebook video detected');
    return uiText('detectedFacebookLink', 'Facebook link detected');
  }
  if (platform === 'tiktok') {
    if (path.includes('/photo/')) return uiText('detectedTikTokPhoto', 'TikTok photo post detected');
    if (path.includes('/video/')) return uiText('detectedTikTokVideo', 'TikTok video detected');
    return uiText('detectedTikTokLink', 'TikTok link detected');
  }
  if (platform === 'pinterest') return uiText('detectedPinterestPin', 'Pinterest pin detected');
  if (platform === 'threads') return uiText('detectedThreadsPost', 'Threads post detected');
  if (platform === 'vk') return uiText('detectedVkVideo', 'VK video detected');
  if (platform === 'vimeo') return uiText('detectedVimeoVideo', 'Vimeo video detected');
  if (platform === 'dailymotion') return uiText('detectedDailymotionVideo', 'Dailymotion video detected');
  if (platform === 'x') return uiText('detectedXPost', 'X post detected');
  if (platform === 'rednote') return uiText('detectedRedNote', 'RedNote note detected');
  return '';
}

function platformLabelFor(data) {
  const key = String((data && (data.source || data.platform)) || '').toLowerCase();
  return PLATFORM_LABELS[key] || 'Media';
}

function updateDetected() {
  if (!detectedEl) return;
  const text = describePastedLink(urlInput.value);
  detectedEl.textContent = text;
  detectedEl.hidden = !text;
}

async function go(raw) {
  const value = String(raw || '').trim();
  if (!value) {
    urlInput.focus();
    showError(uiText('pasteFirst', 'Paste a supported link first.'));
    return;
  }

  const platform = detectHomepagePlatform(value);
  if (platform === 'unknown') {
    urlInput.focus();
    showError(SUPPORTED_LINK_MESSAGE);
    return;
  }

  if (controller) controller.abort();
  const mine = new AbortController();
  controller = mine;

  clearError();
  result.hidden = true;
  skeleton.hidden = false;
  setLoading(true);

  try {
    // TikTok keeps its dedicated endpoint. Any other supported platform
    // pasted here is auto-detected and resolved through the unified v1
    // resolver, whose response carries the same fields this page renders.
    const endpoint =
      platform === 'tiktok'
        ? '/api/resolve?url='
        : '/api/v1/resolve?url=';
    const response = await fetch(endpoint + encodeURIComponent(value), {
      signal: mine.signal,
      headers: { accept: 'application/json' },
    });

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (!data) throw new Error(uiText('serverUnexpected', 'The server gave an unexpected response. Please try again.'));
    if (!response.ok || !data.ok) {
      const message =
        typeof data.error === 'string'
          ? data.error
          : (data.error && data.error.message) || data.message || 'Could not fetch this video.';
      throw new Error(message);
    }

    render(data);
    // Hide the skeleton and update the recent chips before scrolling: either
    // change moves the result, which would leave the video out of view.
    skeleton.hidden = true;

    const label = data.author.username
      ? `@${data.author.username}`
      : `${platformLabelFor(data)} ${data.type === 'photos' ? 'photos' : 'video'}`;
    remember(value, label);

    result.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    if (error.name === 'AbortError') return;
    // One inline message under the input; no duplicate toast and no forced
    // scroll away from the box.
    showError(error.message || uiText('genericError', 'Something went wrong. Please try again.'));
    urlInput.focus({ preventScroll: true });
  } finally {
    if (controller === mine) {
      controller = null;
      setLoading(false);
      skeleton.hidden = true;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

form.addEventListener('submit', (event) => {
  event.preventDefault();
  go(urlInput.value);
});

urlInput.addEventListener('input', () => {
  updateClearButton();
  updateDetected();
  if (!errorBox.hidden) clearError();
});

pasteBtn.addEventListener('click', async () => {
  if (!navigator.clipboard || !navigator.clipboard.readText) {
    urlInput.focus();
    toast(uiText('clipboardUnavailable', 'Clipboard is not available — press Ctrl+V to paste.'));
    return;
  }
  try {
    const text = (await navigator.clipboard.readText()).trim();
    if (!text) {
      urlInput.focus();
      toast(uiText('clipboardEmpty', 'Your clipboard is empty.'));
      return;
    }
    urlInput.value = text;
    updateClearButton();
    updateDetected();
    go(text);
  } catch {
    urlInput.focus();
    toast(uiText('clipboardBlocked', 'Clipboard access was blocked — press Ctrl+V to paste.'));
  }
});

function updateClearButton() {
  if (clearBtn) clearBtn.hidden = !urlInput.value;
}

if (clearBtn) {
  clearBtn.addEventListener('click', () => {
    urlInput.value = '';
    updateClearButton();
    if (!errorBox.hidden) clearError();
    if (typeof updateDetected === 'function') updateDetected();
    urlInput.focus();
  });
}

urlInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !urlInput.value) return;
  urlInput.value = '';
  updateClearButton();
  if (!errorBox.hidden) clearError();
  if (typeof updateDetected === 'function') updateDetected();
});

const downloadAnotherBtn = document.querySelector('[data-download-another]');
if (downloadAnotherBtn) {
  downloadAnotherBtn.addEventListener('click', () => {
    result.hidden = true;
    urlInput.value = '';
    updateClearButton();
    if (!errorBox.hidden) clearError();
    if (typeof updateDetected === 'function') updateDetected();
    const form = urlInput.closest('form') || document.getElementById('form');
    const reduceMotion =
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (form) {
      form.scrollIntoView({
        behavior: reduceMotion ? 'auto' : 'smooth',
        block: 'center',
      });
    }
    try {
      urlInput.focus({ preventScroll: true });
    } catch {
      urlInput.focus();
    }
  });
}

copyBtn.addEventListener('click', async () => {
  if (!currentData) return;
  const audioLink =
    currentData.audio && (currentData.audio.mp3 || currentData.audio.download);
  const path =
    (AUDIO_FIRST && audioLink) ||
    (currentData.video && currentData.video.download) ||
    audioLink ||
    (currentData.images[0] && currentData.images[0].download);
  if (!path) return;

  const ok = await copyText(new URL(path, location.origin).href);
  toast(ok ? uiText('copiedLink', 'Direct download link copied.') : uiText('copyFailed', 'Could not copy — long-press the download button instead.'));
});

document.addEventListener('keydown', (event) => {
  if (event.key !== '/') return;
  const active = document.activeElement;
  if (active && /^(input|textarea|select)$/i.test(active.tagName)) return;
  event.preventDefault();
  urlInput.focus();
});

renderRecent();
updateClearButton();
updateDetected();

// Links shared from the 404 page arrive as /?u=<encoded link>: prefill the
// box and fetch right away.
const sharedUrl = new URLSearchParams(location.search).get('u');
if (sharedUrl) {
  urlInput.value = sharedUrl;
  updateClearButton();
  updateDetected();
  go(sharedUrl);
}
