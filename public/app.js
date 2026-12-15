'use strict';

const $ = (selector, root = document) => root.querySelector(selector);

const form = $('#form');
const urlInput = $('#url');
const pasteBtn = $('#pasteBtn');
const submitBtn = $('#submitBtn');
const submitLabel = $('#submitLabel');
const result = $('#result');
const skeleton = $('#skeleton');
const errorBox = $('#error');
const preview = $('#preview');
const toastEl = $('#toast');
const recentWrap = $('#recent');
const copyBtn = $('#copyBtn');

const RECENT_KEY = 'fastmediadl:recent';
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
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function formatDate(timestamp) {
  if (!timestamp) return '';
  const date = new Date(Number(timestamp) * 1000);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, {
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
  submitLabel.textContent = loading ? 'Fetching…' : 'Download';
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

function renderRecent() {
  const items = readRecent();
  recentWrap.innerHTML = '';
  recentWrap.hidden = items.length === 0;
  if (!items.length) return;

  const label = document.createElement('span');
  label.className = 'recent-label';
  label.textContent = 'Recent:';
  recentWrap.appendChild(label);

  for (const item of items) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.textContent = item.label || item.url;
    chip.title = item.url;
    chip.addEventListener('click', () => {
      urlInput.value = item.url;
      go(item.url);
    });
    recentWrap.appendChild(chip);
  }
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

function renderPreview(data) {
  preview.innerHTML = '';
  preview.classList.remove('has-video', 'has-gallery');

  if (data.type === 'photos' && data.images.length) {
    preview.classList.add('has-gallery');
    const gallery = document.createElement('div');
    gallery.className = 'gallery';
    data.images.forEach((image, index) => {
      const link = document.createElement('a');
      link.className = 'gallery-item';
      link.href = image.download;
      link.setAttribute('download', '');
      link.title = `Download photo ${index + 1}`;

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
      gallery.appendChild(link);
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
      () => toast('Preview failed to load — you can still try the download button.', 4200),
      { once: true }
    );
    preview.appendChild(video);
    return;
  }

  const empty = document.createElement('p');
  empty.className = 'preview-empty';
  empty.textContent = 'No playable media was found for this post.';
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
  avatar.hidden = !data.author.avatar;
  avatar.src = data.author.avatar || '';
  avatar.alt = data.author.nickname ? `${data.author.nickname} avatar` : '';
  avatar.onerror = () => {
    avatar.hidden = true;
  };

  $('#resNickname').textContent = data.author.nickname || 'TikTok creator';
  $('#resUsername').textContent = data.author.username ? `@${data.author.username}` : '';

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
  if (data.video && data.type !== 'photos') {
    dlVideo.hidden = false;
    dlVideo.href = data.video.download;
    dlVideo.setAttribute('download', '');
  } else {
    dlVideo.hidden = true;
    dlVideo.removeAttribute('href');
  }

  const dlAudio = $('#dlAudio');
  if (data.audio) {
    dlAudio.hidden = false;
    dlAudio.href = data.audio.download;
    dlAudio.setAttribute('download', '');
    dlAudio.title = data.audio.title ? `Audio: ${data.audio.title}` : 'Download audio';
  } else {
    dlAudio.hidden = true;
    dlAudio.removeAttribute('href');
  }

  copyBtn.hidden = !data.video && !data.images.length;

  $('#photoNote').hidden = data.type !== 'photos';

  renderPreview(data);
  result.hidden = false;
}

/* ------------------------------------------------------------------ */
/* Fetching                                                            */
/* ------------------------------------------------------------------ */

function detectHomepagePlatform(value) {
  try {
    const match = String(value || '').match(/https?:\/\/[^\s<>"'`]+/i);
    if (!match) return 'unknown';
    const host = new URL(match[0].replace(/[)\],.;!?]+$/g, '')).hostname.toLowerCase();
    const is = (domain) => host === domain || host.endsWith('.' + domain);
    if (is('tiktok.com')) return 'tiktok';
    if (is('instagram.com') || is('instagr.am')) return 'instagram';
    if (is('facebook.com') || is('fb.com') || is('fb.watch') || is('fb.me')) return 'facebook';
    if (is('threads.com') || is('threads.net')) return 'threads';
    if (is('vk.com') || is('vkvideo.ru') || is('vk.me')) return 'vk';
    if (is('vimeo.com')) return 'vimeo';
    if (is('dailymotion.com') || host === 'dai.ly') return 'dailymotion';
    if (/^pinterest\./.test(host) || /\.pinterest\./.test(host) || host === 'pin.it' || host.endsWith('.pin.it')) return 'pinterest';
  } catch {
    /* fall through to the TikTok endpoint, which reports invalid links */
  }
  return 'unknown';
}

async function go(raw) {
  const value = String(raw || '').trim();
  if (!value) {
    urlInput.focus();
    toast('Paste a TikTok link first.');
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
    const platform = detectHomepagePlatform(value);
    const endpoint =
      platform === 'tiktok' || platform === 'unknown'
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

    if (!data) throw new Error('The server gave an unexpected response. Please try again.');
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

    const label = data.author.username ? `@${data.author.username}` : 'TikTok video';
    remember(value, label);

    result.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    if (error.name === 'AbortError') return;
    const message = error.message || 'Something went wrong. Please try again.';
    showError(message);
    toast(message, 4600);
    skeleton.hidden = true;
    errorBox.scrollIntoView({ behavior: 'smooth', block: 'start' });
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

pasteBtn.addEventListener('click', async () => {
  if (!navigator.clipboard || !navigator.clipboard.readText) {
    urlInput.focus();
    toast('Clipboard is not available — press Ctrl+V to paste.');
    return;
  }
  try {
    const text = (await navigator.clipboard.readText()).trim();
    if (!text) {
      urlInput.focus();
      toast('Your clipboard is empty.');
      return;
    }
    urlInput.value = text;
    go(text);
  } catch {
    urlInput.focus();
    toast('Clipboard access was blocked — press Ctrl+V to paste.');
  }
});

copyBtn.addEventListener('click', async () => {
  if (!currentData) return;
  const path =
    (currentData.video && currentData.video.download) ||
    (currentData.images[0] && currentData.images[0].download);
  if (!path) return;

  const ok = await copyText(new URL(path, location.origin).href);
  toast(ok ? 'Direct download link copied.' : 'Could not copy — long-press the download button instead.');
});

document.addEventListener('keydown', (event) => {
  if (event.key !== '/') return;
  const active = document.activeElement;
  if (active && /^(input|textarea|select)$/i.test(active.tagName)) return;
  event.preventDefault();
  urlInput.focus();
});

renderRecent();
