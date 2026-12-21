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

const RECENT_KEY = 'fastmediadl:instagram:recent';
const LEGACY_RECENT_KEY = RECENT_KEY.replace('fastmediadl:', 'tokgrab:');
const MAX_RECENT = 5;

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

function mediaTile(item, index) {
  const link = document.createElement('a');
  link.className = 'gallery-item';
  link.href = item.download;
  link.setAttribute('download', '');
  link.title =
    item.kind === 'video'
      ? uiText('downloadVideoN', `Download video ${index + 1}`, { n: index + 1 })
      : uiText('downloadPhotoN', `Download photo ${index + 1}`, { n: index + 1 });

  if (item.kind === 'video') {
    link.classList.add('gallery-video');
    const clip = document.createElement('video');
    clip.muted = true;
    clip.playsInline = true;
    clip.preload = 'metadata';
    if (item.poster) clip.poster = item.poster;
    clip.src = item.url;
    link.appendChild(clip);
    link.classList.add('loaded');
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
  img.src = item.url;
  link.appendChild(img);
  return link;
}

function renderPreview(data) {
  preview.innerHTML = '';
  preview.classList.remove('has-video', 'has-gallery', 'has-image');

  if (data.type === 'photos' && data.images.length === 1) {
    const image = data.images[0];
    preview.classList.add('has-image');
    const link = document.createElement('a');
    link.className = 'preview-image-link';
    link.href = image.download;
    link.setAttribute('download', '');
    link.title = uiText('downloadImage', 'Download image');

    const img = document.createElement('img');
    img.className = 'preview-image';
    img.src = image.url;
    img.alt = 'Instagram post image';
    img.decoding = 'async';
    img.fetchPriority = 'high';
    img.addEventListener(
      'error',
      () =>
        toast(
          uiText('previewFailed', 'Preview failed to load — you can still try the download button.'),
          4200
        ),
      { once: true }
    );
    link.appendChild(img);
    preview.appendChild(link);
    return;
  }

  if (data.type === 'photos' && data.images.length) {
    preview.classList.add('has-gallery');
    const gallery = document.createElement('div');
    gallery.className = 'gallery';
    data.images.forEach((image, index) => {
      gallery.appendChild(mediaTile(image, index));
    });
    preview.appendChild(gallery);
    return;
  }

  if (data.video) {
    preview.classList.add('has-video');
    const video = document.createElement('video');
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    if (data.cover) video.poster = data.cover;
    video.src = data.video.url;
    video.addEventListener(
      'error',
      () =>
        toast(
          uiText('previewFailed', 'Preview failed to load — you can still try the download button.'),
          4200
        ),
      { once: true }
    );
    preview.appendChild(video);
    return;
  }

  const empty = document.createElement('p');
  empty.className = 'preview-empty';
  empty.textContent = uiText('noPlayablePost', 'No playable media was found for this post.');
  preview.appendChild(empty);
}

function render(data) {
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

  $('#resNickname').textContent = data.author.nickname || uiText('instagramUser', 'Instagram user');
  $('#resUsername').textContent = data.author.username
    ? `@${data.author.username}`
    : '';

  const title = $('#resTitle');
  title.textContent = data.title || '';
  title.title = data.title || '';
  title.hidden = !data.title;

  const dateText = formatDate(data.createdAt);
  const durationText = formatDuration(data.duration);
  const resDate = $('#resDate');
  const resDuration = $('#resDuration');
  resDate.textContent = dateText;
  resDuration.textContent = durationText;
  resDate.hidden = !dateText;
  resDuration.hidden = !durationText;

  const type = data.video
    ? uiText('videoType', 'Video')
    : data.images.length > 1
    ? uiText('carouselType', 'Carousel')
    : uiText('photoType', 'Photo');
  $('#resType').textContent = type;
  $('#resBadge').textContent = uiText('publicPost', 'Public post');

  const totalStats =
    Number(data.stats.plays || 0) +
    Number(data.stats.likes || 0) +
    Number(data.stats.comments || 0);
  $('#stats').hidden = totalStats === 0;
  $('#statPlays').textContent = formatCount(data.stats.plays);
  $('#statLikes').textContent = formatCount(data.stats.likes);
  $('#statComments').textContent = formatCount(data.stats.comments);

  const dlVideo = $('#dlVideo');
  if (data.video) {
    dlVideo.hidden = false;
    dlVideo.href = data.video.download;
    dlVideo.setAttribute('download', '');
  } else {
    dlVideo.hidden = true;
    dlVideo.removeAttribute('href');
  }

  const dlImage = $('#dlImage');
  if (data.images.length === 1 && !data.video) {
    dlImage.hidden = false;
    dlImage.href = data.images[0].download;
    dlImage.setAttribute('download', '');
  } else {
    dlImage.hidden = true;
    dlImage.removeAttribute('href');
  }

  copyBtn.hidden = !data.video && !data.images.length;
  $('#carouselNote').hidden = data.images.length <= 1;

  renderPreview(data);
  result.hidden = false;
}

/* ------------------------------------------------------------------ */
/* Fetching                                                            */
/* ------------------------------------------------------------------ */

async function go(raw) {
  const value = String(raw || '').trim();
  if (!value) {
    urlInput.focus();
    showError(uiText('pasteInstagram', 'Paste an Instagram post or reel link.'));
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
    const response = await fetch(
      '/api/instagram/resolve?url=' + encodeURIComponent(value),
      {
        signal: mine.signal,
        headers: { accept: 'application/json' },
      }
    );

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (!data) {
      throw new Error(uiText('serverUnexpected', 'The server gave an unexpected response. Please try again.'));
    }
    if (!response.ok || !data.ok) {
      throw new Error(
      (typeof data.error === 'string' && data.error) ||
        (data.error && data.error.message) ||
        data.message ||
        uiText('couldNotFetchPost', 'Could not fetch this post.')
    );
    }

    render(data);
    // Hide the skeleton and update the recent chips before scrolling: either
    // change moves the result, which would leave the video out of view.
    skeleton.hidden = true;

    const label = data.author.username
      ? `@${data.author.username}`
      : 'Instagram post';
    remember(value, label);

    result.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    if (error.name === 'AbortError') return;
    const message = error.message || uiText('genericError', 'Something went wrong. Please try again.');
    // One inline message under the input; no duplicate toast and no forced
    // scroll away from the box.
    showError(message);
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
  const path =
    (currentData.video && currentData.video.download) ||
    (currentData.images[0] && currentData.images[0].download);
  if (!path) return;

  const ok = await copyText(new URL(path, location.origin).href);
  toast(
    ok
      ? 'Direct download link copied.'
      : 'Could not copy — long-press the download button instead.'
  );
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
