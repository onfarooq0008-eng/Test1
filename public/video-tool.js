'use strict';

const $ = (selector, root = document) => root.querySelector(selector);

const config = (() => {
  const data = document.body.dataset;
  return {
    tool: data.tool || 'video',
    endpoint: data.endpoint || '',
    label: data.label || 'Video',
    placeholder: data.placeholder || 'Paste link here',
    recentKey: data.recentKey || 'fastmediadl:video:recent',
    typeLabel: data.typeLabel || 'Video',
    badge: data.badge || 'Public video',
    nickname: data.nickname || 'Video creator',
  };
})();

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
    const legacyKey = String(config.recentKey || '').replace('fastmediadl:', 'tokgrab:');
    const value = JSON.parse(
      localStorage.getItem(config.recentKey) ||
        (legacyKey ? localStorage.getItem(legacyKey) : null) ||
        '[]'
    );
    return Array.isArray(value) ? value.filter((item) => item && item.url) : [];
  } catch {
    return [];
  }
}

function clearRecent() {
  try {
    localStorage.removeItem(config.recentKey);
    const legacyKey = String(config.recentKey || '').replace('fastmediadl:', 'tokgrab:');
    if (legacyKey) localStorage.removeItem(legacyKey);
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
      updateClearButton();
      go(item.url);
    });
    recentWrap.appendChild(chip);
  }

  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'chip recent-clear';
  clear.textContent = 'Clear';
  clear.title = 'Clear recent links';
  clear.setAttribute('aria-label', 'Clear recent links');
  clear.addEventListener('click', clearRecent);
  recentWrap.appendChild(clear);
}

function remember(url, label) {
  const items = readRecent().filter((item) => item.url !== url);
  items.unshift({ url, label: label || url });
  try {
    localStorage.setItem(config.recentKey, JSON.stringify(items.slice(0, MAX_RECENT)));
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
  preview.classList.remove('has-video', 'has-gallery', 'has-image');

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
          'Preview failed to load — you can still try the download button.',
          4200
        ),
      { once: true }
    );
    preview.appendChild(video);
    return;
  }

  const empty = document.createElement('p');
  empty.className = 'preview-empty';
  empty.textContent = 'No playable video was found for this link.';
  preview.appendChild(empty);
}

function render(data) {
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

  $('#resNickname').textContent = data.author.nickname || config.nickname;
  $('#resUsername').textContent = data.author.username
    ? `@${String(data.author.username).replace(/^@/, '')}`
    : '';
  $('#resBadge').textContent = config.badge;

  const title = $('#resTitle');
  title.textContent = data.title || '';
  title.title = data.title || '';
  title.hidden = !data.title;

  const dateText = formatDate(data.createdAt);
  const durationText = formatDuration(data.duration);
  $('#resDate').textContent = dateText;
  $('#resDuration').textContent = durationText;

  const resolution =
    Number(data.width) > 0 && Number(data.height) > 0
      ? `${data.width}×${data.height}`
      : '';
  $('#resType').textContent = [config.typeLabel, resolution].filter(Boolean).join(' · ');
  $('#resDate').parentElement.hidden = !dateText && !durationText;

  const plays = Number(data.stats.plays || 0);
  const likes = Number(data.stats.likes || 0);
  const comments = Number(data.stats.comments || 0);
  $('#stats').hidden = plays + likes + comments === 0;
  $('#statPlays').textContent = formatCount(plays);
  $('#statLikes').textContent = formatCount(likes);
  $('#statComments').textContent = formatCount(comments);

  const dlVideo = $('#dlVideo');
  if (data.video) {
    dlVideo.hidden = false;
    dlVideo.href = data.video.download;
    dlVideo.setAttribute('download', '');
  } else {
    dlVideo.hidden = true;
    dlVideo.removeAttribute('href');
  }

  copyBtn.hidden = !data.video;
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
    showError(`Paste a ${config.label} link.`);
    return;
  }
  if (!config.endpoint) {
    toast('This downloader is not configured correctly.');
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
      config.endpoint + '?url=' + encodeURIComponent(value),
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
      throw new Error('The server gave an unexpected response. Please try again.');
    }
    if (!response.ok || !data.ok) {
      throw new Error(
      (typeof data.error === 'string' && data.error) ||
        (data.error && data.error.message) ||
        data.message ||
        'Could not fetch this video.'
    );
    }

    render(data);
    skeleton.hidden = true;

    const author = data.author && data.author.username;
    remember(value, author ? `@${author}` : config.label);

    result.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    if (error.name === 'AbortError') return;
    const message = error.message || 'Something went wrong. Please try again.';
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
    updateClearButton();
    go(text);
  } catch {
    urlInput.focus();
    toast('Clipboard access was blocked — press Ctrl+V to paste.');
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
  if (!currentData || !currentData.video) return;
  const ok = await copyText(
    new URL(currentData.video.download, location.origin).href
  );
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

urlInput.placeholder = config.placeholder;
renderRecent();
updateClearButton();
