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
    const error = new Error(data.error || `Request failed (${res.status})`);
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
      const error = new Error(data.error || `Upload failed (${res.status})`);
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
    'BOXLAND_API_BASE_URLS', 'BOXLAND_DAILY_LIMIT_PER_KEY', 'THREADS_API_URL',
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
  for (const key of ['BOXLAND_ENABLED', 'THREADS_API_ENABLED', 'OMNIDL_ENABLED', 'GALLERY_DL_ENABLED', 'COOKIES_AUTO_UPDATE', 'BTCH_API_ENABLED']) {
    settings[key] = $(`f_${key}`).checked;
  }
  const secretKeys = [
    'BOXLAND_API_KEYS', 'VIMEO_ACCESS_TOKEN', 'VIMEO_CLIENT_SECRET',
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
