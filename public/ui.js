'use strict';

const $ = (id) => document.getElementById(id);
const screens = { pin: $('screen-pin'), login: $('screen-login'), panel: $('screen-panel') };
const logoutBtn = $('logoutBtn');

const KEEP_SECRET = '__KEEP__';
let blockedIps = [];
let allowIps = [];

function showScreen(name) {
  screens.pin.classList.toggle('hidden', name !== 'pin');
  screens.login.classList.toggle('hidden', name !== 'login');
  screens.panel.classList.toggle('hidden', name !== 'panel');
  logoutBtn.classList.toggle('hidden', name !== 'panel');
  if (name === 'pin') {
    const first = document.querySelector('.pin-digit');
    if (first) first.focus();
  }
  if (name === 'login') $('loginUsername').focus();
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message =
      (typeof data.error === 'string' && data.error) ||
      (data.error && data.error.message) ||
      data.message ||
      `Request failed (${res.status})`;
    const error = new Error(message);
    error.status = res.status;
    throw error;
  }
  return data;
}

/* ---------------- PIN screen ---------------- */

const pinInputs = [...document.querySelectorAll('.pin-digit')];
let pinBusy = false;

function pinValue() {
  return pinInputs.map((input) => input.value).join('');
}

function setPinError(message) {
  const el = $('pinError');
  el.textContent = message || '';
  el.classList.toggle('hidden', !message);
  if (message) {
    screens.pin.classList.remove('shake');
    void screens.pin.offsetWidth;
    screens.pin.classList.add('shake');
  }
}

async function submitPin() {
  if (pinBusy) return;
  const pin = pinValue();
  if (pin.length !== 4) return;
  pinBusy = true;
  try {
    await api('/api/admin/pin', {
      method: 'POST',
      body: JSON.stringify({ pin }),
    });
    setPinError('');
    showScreen('login');
  } catch (error) {
    setPinError(error.message || 'Incorrect PIN.');
    pinInputs.forEach((input) => { input.value = ''; });
    pinInputs[0].focus();
  } finally {
    pinBusy = false;
  }
}

function pinInputAt(index) {
  pinInputs[index].focus();
}

pinInputs.forEach((input, index) => {
  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(-1);
    if (input.value && index < pinInputs.length - 1) pinInputAt(index + 1);
    if (pinValue().length === 4) submitPin();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Backspace' && !input.value && index > 0) {
      pinInputAt(index - 1);
    }
  });
  input.addEventListener('paste', (event) => {
    const text = (event.clipboardData || window.clipboardData || {})
      .getData('text') || '';
    const digits = text.replace(/\D/g, '').slice(0, 4);
    if (!digits) return;
    event.preventDefault();
    pinInputs.forEach((box, i) => { box.value = digits[i] || ''; });
    if (digits.length === 4) submitPin();
    else pinInputAt(Math.min(digits.length, 3));
  });
});

$('numpad').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-key]');
  if (!button) return;
  const key = button.dataset.key;
  const current = pinValue();
  if (key === 'clear') {
    pinInputs.forEach((box) => { box.value = ''; });
    pinInputAt(0);
    return;
  }
  if (key === 'back') {
    const pos = Math.min(current.length, 4) - 1;
    if (pos >= 0) {
      pinInputs[pos].value = '';
      pinInputAt(pos);
    }
    return;
  }
  if (current.length < 4) {
    pinInputs[current.length].value = key;
    if (current.length < 3) pinInputAt(current.length + 1);
    if (pinValue().length === 4) submitPin();
  }
});

/* ---------------- Login screen ---------------- */

$('loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorEl = $('loginError');
  errorEl.classList.add('hidden');
  try {
    await api('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({
        username: $('loginUsername').value.trim(),
        password: $('loginPassword').value,
      }),
    });
    $('loginPassword').value = '';
    await openPanel();
  } catch (error) {
    if (error.status === 403) {
      showScreen('pin');
      setPinError('PIN expired. Enter it again.');
    } else {
      errorEl.textContent = error.message || 'Incorrect username or password.';
      errorEl.classList.remove('hidden');
    }
  }
});

logoutBtn.addEventListener('click', async () => {
  try {
    await api('/api/admin/logout', { method: 'POST', body: '{}' });
  } catch {
    /* still return to the PIN screen */
  }
  showScreen('pin');
});

/* ---------------- Panel ---------------- */

function renderChips(containerId, list, onRemove) {
  const wrap = $(containerId);
  wrap.innerHTML = '';
  if (!list.length) {
    const empty = document.createElement('span');
    empty.className = 'chip-empty';
    empty.textContent = 'No IPs listed.';
    wrap.appendChild(empty);
    return;
  }
  list.forEach((ip, index) => {
    const chip = document.createElement('span');
    chip.className = 'chip';
    const label = document.createElement('span');
    label.textContent = ip;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = `Remove ${ip}`;
    remove.addEventListener('click', () => onRemove(index));
    chip.append(label, remove);
    wrap.appendChild(chip);
  });
}

function renderIpLists() {
  renderChips('blockedChips', blockedIps, (index) => {
    blockedIps.splice(index, 1);
    renderIpLists();
  });
  renderChips('allowChips', allowIps, (index) => {
    allowIps.splice(index, 1);
    renderIpLists();
  });
}

function addIp(inputId, list) {
  const input = $(inputId);
  const value = input.value.trim().toLowerCase().replace(/^::ffff:/, '');
  if (!value) return;
  const isIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(value) &&
    value.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255);
  const isIpv6 = /^[0-9a-f:]+$/i.test(value) && value.includes(':');
  if (!isIpv4 && !isIpv6) {
    notice(`"${value}" does not look like an IP address.`, true);
    return;
  }
  if (!list.includes(value)) list.push(value);
  input.value = '';
  renderIpLists();
}

$('blockedAdd').addEventListener('click', () => addIp('blockedInput', blockedIps));
$('allowAdd').addEventListener('click', () => addIp('allowInput', allowIps));
for (const id of ['blockedInput', 'allowInput']) {
  $(id).addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      addIp(id, id === 'blockedInput' ? blockedIps : allowIps);
    }
  });
}

function notice(message, isError = false) {
  const el = $('panelNotice');
  el.textContent = message;
  el.style.color = isError ? 'var(--danger)' : '';
  el.classList.remove('hidden');
  clearTimeout(notice.timer);
  notice.timer = setTimeout(() => el.classList.add('hidden'), 5000);
}

function setChecked(id, value) {
  $(id).checked = value === true || value === 'true';
}

/* ---------------- Cobalt endpoint chips ---------------- */

let cobaltEndpoints = [];

function normalizeCobaltEndpointForUi(value) {
  const raw = String(value || '').trim().replace(/\/+$/, '');
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  const host = url.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home') ||
    /^127\.|^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\.|^0\.|^\[?::1\]?$/.test(host)
  ) {
    return null;
  }
  return raw;
}

function renderCobaltEndpoints() {
  const wrap = $('cobaltEndpointChips');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!cobaltEndpoints.length) {
    const empty = document.createElement('span');
    empty.className = 'chip-empty';
    empty.textContent =
      'No Cobalt endpoints listed — Save restores the public defaults (or untick Cobalt enabled to turn it off).';
    wrap.appendChild(empty);
    return;
  }
  cobaltEndpoints.forEach((endpoint, index) => {
    const chip = document.createElement('span');
    chip.className = 'chip';
    const label = document.createElement('span');
    label.textContent = endpoint;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = `Remove ${endpoint}`;
    remove.setAttribute('aria-label', `Remove ${endpoint}`);
    remove.addEventListener('click', () => {
      cobaltEndpoints.splice(index, 1);
      renderCobaltEndpoints();
    });
    chip.append(label, remove);
    wrap.appendChild(chip);
  });
}

function addCobaltEndpoint() {
  const input = $('cobaltEndpointInput');
  if (!input) return;
  const endpoint = normalizeCobaltEndpointForUi(input.value);
  if (!endpoint) {
    notice('Enter a valid https Cobalt API URL (public host, no credentials).', true);
    return;
  }
  if (cobaltEndpoints.includes(endpoint)) {
    notice('That Cobalt endpoint is already in the list.', true);
    return;
  }
  cobaltEndpoints.push(endpoint);
  input.value = '';
  renderCobaltEndpoints();
  notice('Cobalt endpoint added. Press Save to apply.');
}

/* ---------------- Per-platform provider matrix ---------------- */

function renderProviderMatrix(providers, access, platformParallel) {
  const wrap = $('providerMatrix');
  if (!wrap) return;
  wrap.innerHTML = '';
  const platforms = Object.keys(providers || {});
  if (!platforms.length) {
    wrap.textContent = 'No provider data available.';
    return;
  }
  const providerSet = [];
  for (const platform of platforms) {
    for (const provider of providers[platform] || []) {
      if (!providerSet.includes(provider)) providerSet.push(provider);
    }
  }
  const table = document.createElement('table');
  table.className = 'provider-table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  const platformHead = document.createElement('th');
  platformHead.scope = 'col';
  platformHead.textContent = 'Platform';
  headRow.appendChild(platformHead);
  const parallelHead = document.createElement('th');
  parallelHead.scope = 'col';
  parallelHead.textContent = 'Parallel';
  parallelHead.title = 'Uncheck to run this platform’s providers one at a time';
  headRow.appendChild(parallelHead);
  for (const provider of providerSet) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = provider;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const platform of platforms) {
    const row = document.createElement('tr');
    const platformCell = document.createElement('th');
    platformCell.scope = 'row';
    platformCell.textContent = platform;
    row.appendChild(platformCell);
    const parallelCell = document.createElement('td');
    const parallelOn = platformParallel
      ? platformParallel[platform] !== false
      : true;
    parallelCell.classList.toggle('off', !parallelOn);
    const parallelLabel = document.createElement('label');
    parallelLabel.className = 'provider-check';
    const parallelBox = document.createElement('input');
    parallelBox.type = 'checkbox';
    parallelBox.dataset.platform = platform;
    parallelBox.dataset.parallel = '1';
    parallelBox.checked = parallelOn;
    parallelBox.setAttribute('aria-label', `Parallel racing for ${platform}`);
    parallelBox.addEventListener('change', () => {
      parallelCell.classList.toggle('off', !parallelBox.checked);
    });
    parallelLabel.appendChild(parallelBox);
    parallelCell.appendChild(parallelLabel);
    row.appendChild(parallelCell);
    for (const provider of providerSet) {
      const cell = document.createElement('td');
      if ((providers[platform] || []).includes(provider)) {
        const allowed =
          access && access[platform] ? access[platform][provider] !== false : true;
        cell.classList.toggle('off', !allowed);
        const label = document.createElement('label');
        label.className = 'provider-check';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.dataset.platform = platform;
        box.dataset.provider = provider;
        box.checked = allowed;
        box.setAttribute('aria-label', `${provider} for ${platform}`);
        box.addEventListener('change', () => {
          cell.classList.toggle('off', !box.checked);
        });
        label.appendChild(box);
        cell.appendChild(label);
      } else {
        cell.className = 'na';
        cell.textContent = '—';
      }
      row.appendChild(cell);
    }
    tbody.appendChild(row);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
}

function collectPlatformParallel() {
  const parallel = {};
  document
    .querySelectorAll('#providerMatrix input[data-platform][data-parallel]')
    .forEach((box) => {
      parallel[box.dataset.platform] = box.checked;
    });
  return parallel;
}

function collectProviderAccess() {
  const access = {};
  document
    .querySelectorAll('#providerMatrix input[data-platform][data-provider]')
    .forEach((box) => {
      const platform = box.dataset.platform;
      const provider = box.dataset.provider;
      if (!access[platform]) access[platform] = {};
      access[platform][provider] = box.checked;
    });
  return access;
}

if ($('cobaltEndpointAdd')) {
  $('cobaltEndpointAdd').addEventListener('click', addCobaltEndpoint);
}
if ($('cobaltEndpointInput')) {
  $('cobaltEndpointInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      addCobaltEndpoint();
    }
  });
}

function fillSettings(view) {
  const plain = view.plain || {};
  const secrets = view.secrets || {};
  for (const key of Object.keys(plain)) {
    const input = $(`f_${key}`);
    if (!input) continue;
    if (input.type === 'checkbox') setChecked(input.id, plain[key]);
    else input.value = plain[key] ?? '';
  }
  for (const key of Object.keys(secrets)) {
    const input = $(`f_${key}`);
    if (!input) continue;
    input.value = '';
    input.placeholder = secrets[key].configured
      ? `Configured (${secrets[key].hint}) — leave blank to keep`
      : 'Not configured — leave blank to keep unset';
  }
  cobaltEndpoints = [
    ...new Set(
      String(plain.COBALT_API_URLS || '')
        .split(/[\s,;]+/)
        .map((value) => normalizeCobaltEndpointForUi(value))
        .filter(Boolean)
    ),
  ];
  renderCobaltEndpoints();
  renderProviderMatrix(
    view.providers || {},
    plain.PROVIDER_ACCESS || {},
    plain.PLATFORM_PARALLEL || {}
  );
  $('f_adsTxt').value = view.adsTxt || '';
  blockedIps = [...(view.blockedIps || [])];
  allowIps = [...(view.adminAllowIps || [])];
  renderIpLists();
  renderCookieStatus(view.cookies || {});
}

function renderCookieAccounts(containerId, platform, status) {
  const wrap = $(containerId);
  wrap.innerHTML = '';
  const accounts = (status && status.accounts) || [];
  if (!accounts.length) {
    const empty = document.createElement('span');
    empty.className = 'chip-empty';
    empty.textContent = 'No cookie accounts.';
    wrap.appendChild(empty);
    return;
  }
  for (const account of accounts) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    const label = document.createElement('span');
    label.textContent = account.configured
      ? `${account.id} · ${account.count} cookies`
      : `${account.id} · not ready`;
    chip.appendChild(label);
    if (account.kind === 'upload') {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = `Delete ${account.id}`;
      remove.addEventListener('click', async () => {
        try {
          const data = await api('/api/admin/cookies/delete', {
            method: 'POST',
            body: JSON.stringify({ platform, name: account.id }),
          });
          renderCookieStatus(data.cookies || {});
          notice(`Deleted ${platform} cookies account "${account.id}".`);
        } catch (error) {
          if (error.status === 401) showScreen('pin');
          else notice(error.message || 'Could not delete that account.', true);
        }
      });
      chip.appendChild(remove);
    }
    wrap.appendChild(chip);
  }
}

function renderCookieStatus(cookies) {
  const describe = (label, status) => {
    const ready = (status && status.accounts || []).filter((a) => a.configured).length;
    const total = (status && status.accounts || []).length;
    return `${label}: ${ready}/${total} account(s) ready`;
  };
  $('cookieStatusInstagram').textContent = describe('Instagram', cookies.instagram);
  $('cookieStatusThreads').textContent = describe('Threads', cookies.threads);
  renderCookieAccounts('cookieAccountsInstagram', 'instagram', cookies.instagram);
  renderCookieAccounts('cookieAccountsThreads', 'threads', cookies.threads);
}

async function uploadCookies(platform, inputId) {
  const input = $(inputId);
  const file = input.files && input.files[0];
  if (!file) {
    notice(`Choose a ${platform} cookies.txt file first.`, true);
    return;
  }
  notice(`Uploading ${file.name}…`);
  try {
    const text = await file.text();
    const res = await fetch(
      `/api/admin/cookies/upload?platform=${platform}&name=${encodeURIComponent(file.name)}`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: text,
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const message =
        (typeof data.error === 'string' && data.error) ||
        (data.error && data.error.message) ||
        data.message ||
        `Upload failed (${res.status})`;
      const error = new Error(message);
      error.status = res.status;
      throw error;
    }
    input.value = '';
    renderCookieStatus(data.cookies || {});
    notice(`Uploaded ${platform} cookies account "${data.account}".`);
  } catch (error) {
    if (error.status === 401) showScreen('pin');
    else notice(error.message || 'Upload failed.', true);
  }
}

$('uploadInstagramBtn').addEventListener('click', () =>
  uploadCookies('instagram', 'uploadInstagram')
);
$('uploadThreadsBtn').addEventListener('click', () =>
  uploadCookies('threads', 'uploadThreads')
);

async function openPanel() {
  try {
    const data = await api('/api/admin/settings');
    fillSettings(data.settings || {});
    showScreen('panel');
    await loadBlogPosts();
  } catch (error) {
    if (error.status === 401) showScreen('pin');
    else notice(error.message || 'Could not load settings.', true);
  }
}

$('settingsForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const status = $('saveStatus');
  status.textContent = 'Saving…';
  const settings = {};
  const plainKeys = [
    'BOXLAND_API_BASE_URLS', 'BOXLAND_DAILY_LIMIT_PER_KEY',
    'COBALT_TIMEOUT_MS', 'TIKWM_API_URL',
    'TIKWM_TIMEOUT_MS', 'TIKTOK_TUNNEL_ATTEMPTS',
    'DOTPLAYS_BASE_URL', 'DOTPLAYS_USER_AGENT', 'DOTPLAYS_TIMEOUT_MS',
    'THREADS_API_URL',
    'VIMEO_CLIENT_ID', 'DAILYMOTION_CLIENT_ID', 'GALLERY_DL_PATH',
    'PUBLIC_ORIGIN', 'ADSENSE_CLIENT', 'GOOGLE_SITE_VERIFICATION', 'CONTACT_EMAIL',
    'YT_DLP_PATH', 'FFMPEG_PATH', 'INSTAGRAM_COOKIES', 'THREADS_COOKIES',
    'YT_DLP_COOKIES', 'COOKIES_UPLOAD_DIR', 'ADMIN_USERNAME',
    'YT_DLP_TIMEOUT_MS', 'THREADS_YTDLP_TIMEOUT_MS', 'GALLERY_DL_TIMEOUT_MS',
    'GALLERY_DL_MAX_CONCURRENT', 'PINTEREST_PAGE_TIMEOUT_MS',
    'VIMEO_API_TIMEOUT_MS', 'DAILYMOTION_API_TIMEOUT_MS', 'BOXLAND_TIMEOUT_MS',
    'BOXLAND_TOTAL_TIMEOUT_MS', 'BOXLAND_MAX_CONCURRENCY', 'MEDIA_TIMEOUT_MS',
    'RESOLVE_CACHE_TTL_MS', 'YT_DLP_CACHE_TTL_MS', 'MERGE_TEMP_MAX_AGE_MS',
    'MERGE_SWEEP_INTERVAL_MS', 'EXPAND_TIMEOUT_MS', 'COOKIES_WATCH_INTERVAL_MS',
    'BTCH_API_BASE_URL', 'BTCH_API_TIMEOUT_MS',
  ];
  for (const key of plainKeys) {
    const input = $(`f_${key}`);
    if (input) settings[key] = input.value;
  }
  for (const key of ['BOXLAND_ENABLED', 'COBALT_ENABLED', 'TIKWM_ENABLED', 'DOTPLAYS_ENABLED', 'PARALLEL_RACING_ENABLED', 'YT_DLP_ENABLED', 'THREADS_API_ENABLED', 'OMNIDL_ENABLED', 'GALLERY_DL_ENABLED', 'COOKIES_AUTO_UPDATE', 'BTCH_API_ENABLED']) {
    settings[key] = $(`f_${key}`).checked;
  }
  settings.COBALT_API_URLS = cobaltEndpoints.join('\n');
  settings.PROVIDER_ACCESS = collectProviderAccess();
  settings.PLATFORM_PARALLEL = collectPlatformParallel();
  const secretKeys = [
    'BOXLAND_API_KEYS', 'COBALT_API_KEY', 'DOTPLAYS_COOKIE', 'VIMEO_ACCESS_TOKEN', 'VIMEO_CLIENT_SECRET',
    'VIMEO_CLIENT_BASIC', 'DAILYMOTION_ACCESS_TOKEN', 'DAILYMOTION_CLIENT_SECRET',
    'ADMIN_PIN', 'ADMIN_PASSWORD',
  ];
  for (const key of secretKeys) {
    const input = $(`f_${key}`);
    settings[key] = input && input.value.trim() ? input.value.trim() : KEEP_SECRET;
  }
  settings.adsTxt = $('f_adsTxt').value;
  settings.blockedIps = blockedIps;
  settings.adminAllowIps = allowIps;

  try {
    const data = await api('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify({ settings }),
    });
    fillSettings(data.settings || {});
    status.textContent = 'Saved.';
    notice('Settings saved.');
  } catch (error) {
    status.textContent = '';
    if (error.status === 401) showScreen('pin');
    else notice(error.message || 'Could not save settings.', true);
  }
});

$('cacheClearBtn').addEventListener('click', async () => {
  try {
    await api('/api/admin/cache/clear', { method: 'POST', body: '{}' });
    notice('Resolver caches cleared.');
  } catch (error) {
    if (error.status === 401) showScreen('pin');
    else notice(error.message || 'Could not clear caches.', true);
  }
});

$('cookieRefreshBtn').addEventListener('click', async () => {
  try {
    const data = await api('/api/admin/cookies/refresh', { method: 'POST', body: '{}' });
    renderCookieStatus(data.cookies || {});
    notice('Cookie files reloaded.');
  } catch (error) {
    if (error.status === 401) showScreen('pin');
    else notice(error.message || 'Could not reload cookies.', true);
  }
});

/* ---------------- Blog posts editor ---------------- */

const BLOG_TOOL_OPTIONS = [
  ['/tiktok', 'TikTok video'],
  ['/tiktok-mp3', 'TikTok MP3'],
  ['/instagram', 'Instagram'],
  ['/facebook', 'Facebook'],
  ['/pinterest', 'Pinterest'],
  ['/threads', 'Threads'],
  ['/vk', 'VK'],
  ['/vimeo', 'Vimeo'],
  ['/dailymotion', 'Dailymotion'],
  ['/x', 'X (Twitter)'],
  ['/rednote', 'RedNote'],
];

let blogPosts = [];
let editingPostId = null;
let blogSlugTouched = false;
let deleteArmed = false;
let deleteTimer = null;

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

function blogSlugify(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90)
    .replace(/-+$/g, '');
}

function buildBlogToolChecks() {
  const wrap = $('bf_toolLinks');
  if (!wrap) return;
  wrap.innerHTML = '';
  for (const [path, label] of BLOG_TOOL_OPTIONS) {
    const labelEl = document.createElement('label');
    labelEl.className = 'toggle blog-tool-check';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = path;
    box.dataset.toolLink = path;
    const text = document.createElement('span');
    text.textContent = label;
    labelEl.append(box, text);
    wrap.appendChild(labelEl);
  }
}

function addBlogFaqRow(question = '', answer = '') {
  const wrap = $('bf_faqs');
  if (!wrap) return null;
  const row = document.createElement('div');
  row.className = 'blog-faq-row';
  const qInput = document.createElement('input');
  qInput.type = 'text';
  qInput.placeholder = 'Question';
  qInput.maxLength = 240;
  qInput.value = question;
  qInput.dataset.faq = 'q';
  qInput.setAttribute('aria-label', 'FAQ question');
  const aInput = document.createElement('textarea');
  aInput.rows = 2;
  aInput.placeholder = 'Answer';
  aInput.maxLength = 1600;
  aInput.value = answer;
  aInput.dataset.faq = 'a';
  aInput.setAttribute('aria-label', 'FAQ answer');
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'btn btn-ghost';
  remove.textContent = 'Remove';
  remove.setAttribute('aria-label', 'Remove FAQ');
  remove.addEventListener('click', () => row.remove());
  row.append(qInput, aInput, remove);
  wrap.appendChild(row);
  return row;
}

function resetBlogDeleteButton() {
  deleteArmed = false;
  clearTimeout(deleteTimer);
  deleteTimer = null;
  const btn = $('blogDeleteBtn');
  if (!btn) return;
  btn.textContent = 'Delete post';
  btn.classList.remove('is-armed');
}

function closeBlogEditor() {
  editingPostId = null;
  resetBlogDeleteButton();
  $('blogForm').classList.add('hidden');
  $('blogAdminList').classList.remove('hidden');
}

function renderBlogAdminList() {
  const wrap = $('blogAdminList');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!blogPosts.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = 'No blog posts yet. Click “New post” to write the first one.';
    wrap.appendChild(empty);
    return;
  }
  for (const post of blogPosts) {
    const item = document.createElement('article');
    item.className = 'blog-admin-item';
    item.dataset.postId = post.id;

    const main = document.createElement('div');
    main.className = 'blog-admin-item-main';
    const title = document.createElement('h3');
    title.textContent = post.title;
    const meta = document.createElement('p');
    meta.className = 'muted small blog-admin-meta';
    const badge = document.createElement('span');
    badge.className = `blog-status-badge ${post.status === 'draft' ? 'is-draft' : 'is-published'}`;
    badge.textContent = post.status === 'draft' ? 'Draft' : 'Published';
    meta.appendChild(badge);
    meta.appendChild(
      document.createTextNode(
        ` /blog/${post.slug} · ${post.category || 'Guides'} · ${post.publishedAt || ''}`
      )
    );
    main.append(title, meta);

    const actions = document.createElement('div');
    actions.className = 'blog-admin-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'btn';
    edit.textContent = 'Edit';
    edit.addEventListener('click', () => openBlogEditor(post));
    const view = document.createElement('a');
    view.className = 'btn btn-link';
    view.href = `/blog/${post.slug}${post.status === 'draft' ? '?preview=1' : ''}`;
    view.target = '_blank';
    view.rel = 'noopener';
    view.textContent = post.status === 'draft' ? 'Preview' : 'View';
    actions.append(edit, view);

    item.append(main, actions);
    wrap.appendChild(item);
  }
}

async function loadBlogPosts() {
  try {
    const data = await api('/api/admin/posts');
    blogPosts = data.posts || [];
    const note = $('blogAdminNote');
    if (note) {
      note.textContent = data.usingSeed
        ? 'Showing the starter posts from blog-seed.json. Saving any change creates blog-posts.json, which then replaces the seed.'
        : 'Write and publish guides. Drafts stay hidden from visitors until you publish them.';
    }
    renderBlogAdminList();
    return true;
  } catch (error) {
    if (error.status === 401) {
      showScreen('pin');
      return false;
    }
    notice(error.message || 'Could not load blog posts.', true);
    return false;
  }
}

function openBlogEditor(post) {
  editingPostId = post ? post.id : null;
  $('blogFormTitle').textContent = post ? 'Edit post' : 'New post';
  $('bf_id').value = post ? post.id : '';
  $('bf_title').value = post ? post.title || '' : '';
  $('bf_slug').value = post ? post.slug || '' : '';
  $('bf_status').value = post ? post.status || 'published' : 'published';
  $('bf_excerpt').value = post ? post.excerpt || '' : '';
  $('bf_content').value = post ? post.content || '' : '';
  $('bf_category').value = post ? post.category || '' : 'Guides';
  $('bf_author').value = post ? post.author || '' : 'FastMediaDL Team';
  $('bf_publishedAt').value = post ? post.publishedAt || '' : todayIsoDate();
  $('bf_updatedAt').value = post ? post.updatedAt || '' : todayIsoDate();
  $('bf_tags').value = post ? (post.tags || []).join(', ') : '';
  $('bf_seoTitle').value = post ? post.seoTitle || '' : '';
  $('bf_description').value = post ? post.description || '' : '';
  $('bf_keywords').value = post ? post.keywords || '' : '';
  const selectedLinks = new Set((post && post.toolLinks) || []);
  document
    .querySelectorAll('#bf_toolLinks input[data-tool-link]')
    .forEach((box) => {
      box.checked = selectedLinks.has(box.value);
    });
  $('bf_faqs').innerHTML = '';
  for (const faq of (post && post.faqs) || []) addBlogFaqRow(faq.q, faq.a);
  blogSlugTouched = Boolean(post);
  resetBlogDeleteButton();
  $('blogDeleteBtn').classList.toggle('hidden', !post);
  const view = $('blogViewLink');
  if (post && post.slug) {
    view.href = `/blog/${post.slug}${post.status === 'draft' ? '?preview=1' : ''}`;
    view.textContent = post.status === 'draft' ? 'Preview draft' : 'View post';
    view.classList.remove('hidden');
  } else {
    view.classList.add('hidden');
    view.href = '/blog';
  }
  $('blogAdminList').classList.add('hidden');
  $('blogForm').classList.remove('hidden');
  $('blogAdmin').scrollIntoView({ block: 'start' });
  $('bf_title').focus();
}

function collectBlogForm() {
  const faqs = [];
  $('bf_faqs')
    .querySelectorAll('.blog-faq-row')
    .forEach((row) => {
      const q = row.querySelector('[data-faq="q"]').value.trim();
      const a = row.querySelector('[data-faq="a"]').value.trim();
      if (q || a) faqs.push({ q, a });
    });
  const toolLinks = [
    ...document.querySelectorAll('#bf_toolLinks input[data-tool-link]:checked'),
  ].map((box) => box.value);
  return {
    id: editingPostId || undefined,
    title: $('bf_title').value.trim(),
    slug: $('bf_slug').value.trim().toLowerCase(),
    status: $('bf_status').value,
    excerpt: $('bf_excerpt').value.trim(),
    content: $('bf_content').value,
    category: $('bf_category').value.trim(),
    author: $('bf_author').value.trim(),
    publishedAt: $('bf_publishedAt').value,
    updatedAt: $('bf_updatedAt').value,
    tags: $('bf_tags')
      .value.split(',')
      .map((tag) => tag.trim())
      .filter(Boolean),
    seoTitle: $('bf_seoTitle').value.trim(),
    description: $('bf_description').value.trim(),
    keywords: $('bf_keywords').value.trim(),
    toolLinks,
    faqs,
  };
}

if ($('blogNewBtn')) {
  $('blogNewBtn').addEventListener('click', () => openBlogEditor(null));
}
if ($('blogCancelBtn')) {
  $('blogCancelBtn').addEventListener('click', closeBlogEditor);
}
if ($('blogAddFaq')) {
  $('blogAddFaq').addEventListener('click', () => {
    const row = addBlogFaqRow();
    const input = row && row.querySelector('input');
    if (input) input.focus();
  });
}
if ($('bf_title')) {
  $('bf_title').addEventListener('input', () => {
    if (editingPostId || blogSlugTouched) return;
    $('bf_slug').value = blogSlugify($('bf_title').value);
  });
}
if ($('bf_slug')) {
  $('bf_slug').addEventListener('input', () => {
    blogSlugTouched = true;
    const input = $('bf_slug');
    const lowered = input.value.toLowerCase();
    if (lowered !== input.value) input.value = lowered;
  });
}
if ($('blogForm')) {
  $('blogForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const saveBtn = $('blogSaveBtn');
    if (saveBtn.disabled) return;
    saveBtn.disabled = true;
    const originalLabel = saveBtn.textContent;
    saveBtn.textContent = 'Saving…';
    try {
      const post = collectBlogForm();
      const data = await api('/api/admin/posts/save', {
        method: 'POST',
        body: JSON.stringify({ post }),
      });
      if (data.persisted === false) {
        notice(
          'Saved in memory only — the app folder is read-only, so this change is lost on restart.',
          true
        );
      } else {
        notice(data.post && data.post.status === 'draft' ? 'Draft saved.' : 'Post saved.');
      }
      const loaded = await loadBlogPosts();
      if (loaded) {
        const saved = data.post
          ? blogPosts.find((item) => item.id === data.post.id)
          : null;
        if (saved) openBlogEditor(saved);
        else closeBlogEditor();
      }
    } catch (error) {
      if (error.status === 401) showScreen('pin');
      else notice(error.message || 'Could not save the post.', true);
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = originalLabel;
    }
  });
}
if ($('blogDeleteBtn')) {
  $('blogDeleteBtn').addEventListener('click', async () => {
    if (!editingPostId) return;
    if (!deleteArmed) {
      deleteArmed = true;
      $('blogDeleteBtn').textContent = 'Click again to delete';
      $('blogDeleteBtn').classList.add('is-armed');
      deleteTimer = setTimeout(resetBlogDeleteButton, 4000);
      return;
    }
    const id = editingPostId;
    resetBlogDeleteButton();
    try {
      await api('/api/admin/posts/delete', {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
      closeBlogEditor();
      await loadBlogPosts();
      notice('Post deleted.');
    } catch (error) {
      if (error.status === 401) showScreen('pin');
      else notice(error.message || 'Could not delete the post.', true);
    }
  });
}
buildBlogToolChecks();

/* ---------------- Boot ---------------- */

(async () => {
  try {
    const me = await api('/api/admin/me');
    if (me.authenticated) {
      await openPanel();
      return;
    }
    showScreen(me.pinUnlocked ? 'login' : 'pin');
  } catch {
    showScreen('pin');
  }
})();
