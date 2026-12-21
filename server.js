'use strict';

/**
 * FastMediaDL — fast, free, no-login downloader for TikTok, Pinterest,
 * Facebook, Threads, Instagram, VK, Vimeo and Dailymotion.
 *
 * Zero dependencies. Node 18+.
 *
 * How it works:
 *  - Instagram resolves through the OmniDL backend first (gallery-dl, then
 *    yt-dlp — with the platform cookie file), then Boxland, then yt-dlp.
 *    Threads share links are expanded with Threads cookies (crawler UA —
 *    browser agents get a JS shell instead of the redirect), then the free
 *    public API, then OmniDL/yt-dlp.
 *  - TikTok and Facebook resolve through Boxland first (round-robin key
 *    rotation + ordered endpoint failover), then yt-dlp + ffmpeg.
 *  - Pinterest uses the OmniDL backend (gallery-dl first, yt-dlp inside
 *    OmniDL) first, then a direct Pinterest page/CDN scrape, then Boxland,
 *    then yt-dlp + ffmpeg.
 *  - Vimeo and Dailymotion resolve through their own APIs first (Vimeo
 *    progressive files; Dailymotion player metadata + HLS media route), then
 *    fall back to yt-dlp + ffmpeg.
 *  - Cookie files (instagram-cookies.txt / threads-cookies.txt) are watched
 *    and reloaded automatically; replacing the file on the server takes
 *    effect without a restart.
 *  - VK uses yt-dlp + ffmpeg only.
 *  - Media is streamed through the local proxy; only allow-listed HTTPS
 *    hosts are reachable and every redirect hop is re-validated.
 */

const http = require('node:http');
const http2 = require('node:http2');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { spawn, spawnSync } = require('node:child_process');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

function envFlag(value) {
  const text = String(value || '').trim().toLowerCase();
  return text === '1' || text === 'true' || text === 'yes' || text === 'on';
}

function isKoyebHosted(env = process.env) {
  return Boolean(
    env.KOYEB_PUBLIC_DOMAIN ||
      env.KOYEB_APP_NAME ||
      env.KOYEB_SERVICE_NAME ||
      env.KOYEB_REGION
  );
}

function normalizeOrigin(value) {
  const text = String(value || '').trim().replace(/\/+$/, '');
  if (!text) return '';
  return /^https?:\/\//i.test(text) ? text : `https://${text}`;
}

// Behind Caddy/Nginx, client IPs live in X-Forwarded-For. Only trust that
// header when explicitly enabled, otherwise it can be spoofed to dodge the
// rate limit. Koyeb always proxies requests, so trust the header there
// automatically unless TRUST_PROXY=0 is set.
function shouldTrustProxy(env = process.env) {
  const raw = String(env.TRUST_PROXY || '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') {
    return false;
  }
  if (envFlag(raw)) {
    return true;
  }
  return isKoyebHosted(env);
}

function resolvePublicOrigin(env = process.env) {
  const explicit = normalizeOrigin(env.PUBLIC_ORIGIN);
  if (explicit) return explicit;

  const koyeb = normalizeOrigin(env.KOYEB_PUBLIC_DOMAIN);
  if (koyeb) return koyeb;

  return '';
}

const TRUST_PROXY = shouldTrustProxy();

// Large videos on slow connections can stream for several minutes.
let MEDIA_TIMEOUT_MS = Number(process.env.MEDIA_TIMEOUT_MS) || 600_000;

// Public site configuration. These are intentionally environment-driven so the
// same build works on localhost, a staging host, and the production domain.
// On Koyeb, KOYEB_PUBLIC_DOMAIN supplies a sensible default when
// PUBLIC_ORIGIN is not configured.
// These are `let` because the admin panel (/ui) can update them live; see
// applyAdminSettings() in the admin section.
let PUBLIC_ORIGIN = resolvePublicOrigin();
let ADSENSE_CLIENT = normalizeAdsenseClient(process.env.ADSENSE_CLIENT);
let GOOGLE_SITE_VERIFICATION = String(
  process.env.GOOGLE_SITE_VERIFICATION || ''
).trim();
let CONTACT_EMAIL = String(
  process.env.CONTACT_EMAIL || 'support@fastmediadl.example'
).trim();

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

// yt-dlp is the resolver for TikTok, Facebook, Pinterest, VK, Vimeo and
// Dailymotion, and the fallback for Instagram and Threads.
function defaultYtDlpPath() {
  const explicit = String(process.env.YT_DLP_PATH || '').trim();
  if (explicit) return explicit;

  // Windows dev bundle: tools/yt-dlp.exe is not on PATH.
  const bundled = path.join(
    __dirname,
    'tools',
    process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
  );
  try {
    if (fs.existsSync(bundled)) return bundled;
  } catch {
    /* fall through to PATH */
  }
  return 'yt-dlp';
}
let YT_DLP_PATH = defaultYtDlpPath();
// Cookies for yt-dlp extraction (mainly Instagram posts that require login).
// An explicit YT_DLP_COOKIES path wins; otherwise a bundled
// instagram-cookies.txt in the app root is used automatically when present.
// The file is a credential: it stays on the server, is never served, and is
// excluded from git/Docker builds (see .gitignore/.dockerignore).
const YT_DLP_COOKIES = (() => {
  const explicit = String(process.env.YT_DLP_COOKIES || '').trim();
  if (explicit) return explicit;
  const bundled = path.join(__dirname, 'instagram-cookies.txt');
  try {
    if (fs.existsSync(bundled)) return bundled;
  } catch {
    /* fall through to no cookies */
  }
  return '';
})();
// Debug switch: ignore sound-bearing progressive streams and always take
// the best video + audio through ffmpeg. Not needed in normal operation.
const YT_DLP_FORCE_MERGE = envFlag(process.env.YT_DLP_FORCE_MERGE);

// yt-dlp hands merged video+audio to ffmpeg. Instagram (and other DASH
// sources) usually expose video-only and audio-only streams, so a merger is
// what makes downloads play with sound.
function defaultFfmpegPath() {
  const explicit = String(process.env.FFMPEG_PATH || '').trim();
  if (explicit) return explicit;
  const bundled = path.join(
    __dirname,
    'tools',
    process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  );
  try {
    if (fs.existsSync(bundled)) return bundled;
  } catch {
    /* fall through to PATH */
  }
  return 'ffmpeg';
}
let FFMPEG_PATH = defaultFfmpegPath();
function probeFfmpeg() {
  try {
    const probe = spawnSync(FFMPEG_PATH, ['-version'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000,
    });
    return probe.status === 0;
  } catch {
    return false;
  }
}
let FFMPEG_AVAILABLE = probeFfmpeg();

const YT_DLP_TEMP_DIR = (() => {
  const explicit = String(process.env.YT_DLP_TEMP_DIR || '').trim();
  if (explicit) return explicit;
  try {
    return require('node:os').tmpdir();
  } catch {
    return '/tmp';
  }
})();

/* --- Platform cookies (Instagram / Threads) with auto-update ---------- */

// Two cookie files live in the app root: instagram-cookies.txt and
// threads-cookies.txt (override per platform with INSTAGRAM_COOKIES /
// THREADS_COOKIES). They are credentials: server-side only, never served,
// excluded from git/Docker builds, and chmod 600 by the VPS installer.
//
// Auto-update: a watcher (and a stat check before each OmniDL/yt-dlp run)
// reloads the file when it changes, so dropping a fresh browser export on
// the server is enough — no restart. Each reload filters the file to the
// platform's own domains, drops expired lines, dedupes, and validates that
// a real session cookie is present. A valid snapshot is written to
// <temp>/cookies/<platform>-<hash>.txt and that path is what yt-dlp /
// gallery-dl receive, so in-flight download tokens keep using the cookies
// that resolved them. An invalid or half-written replacement keeps the last
// good snapshot; deleting the file clears the cookies.
const YT_DLP_COOKIES_EXPLICIT = String(process.env.YT_DLP_COOKIES || '').trim();
let COOKIES_WATCH_INTERVAL_MS = boundedEnvNumber(
  'COOKIES_WATCH_INTERVAL_MS',
  30_000,
  5_000,
  600_000
);
const COOKIES_CHECK_INTERVAL_MS = 5_000;
const COOKIE_DOMAINS = {
  instagram: ['instagram.com'],
  threads: ['threads.com', 'instagram.com'],
};
const COOKIE_SOURCES = {
  instagram: {
    path:
      String(process.env.INSTAGRAM_COOKIES || '').trim() ||
      path.join(__dirname, 'instagram-cookies.txt'),
  },
  threads: {
    path:
      String(process.env.THREADS_COOKIES || '').trim() ||
      path.join(__dirname, 'threads-cookies.txt'),
  },
};
// Snapshots are kept per account (`${platform}:${accountId}`), so several
// uploaded cookie files per platform can be rotated randomly.
const cookieSnapshots = new Map();
const cookieLastCheck = new Map();
// Signature (mtime:size) of the last invalid cookie file we warned about, so a
// bad export is reported once instead of on every resolve.
const cookieInvalidNotice = new Map();

// Resolved fresh on every call (env-driven), so COOKIES_UPLOAD_DIR changes
// and read-only fallbacks take effect without a restart. This never creates
// directories (listing must be side-effect free); the upload handler creates
// the directory when it writes.
function cookieUploadDir(platform) {
  const base =
    String(adminSetting('COOKIES_UPLOAD_DIR') || '').trim() ||
    path.join(__dirname, 'cookies');
  const dir = path.join(base, platform);
  let probe = dir;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    fs.accessSync(probe, fs.constants.W_OK);
    return dir;
  } catch {
    // Read-only app dir (e.g. Docker) — fall back to the writable temp dir
    // (lost on restart; mount a volume or set COOKIES_UPLOAD_DIR to persist).
    return path.join(YT_DLP_TEMP_DIR, 'cookies-uploads', platform);
  }
}

function isValidCookieAccountId(id) {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(String(id || ''));
}

function accountSnapshotKey(platform, accountId) {
  return `${platform}:${accountId}`;
}

// All cookie accounts for a platform: the single-file "default" account
// (instagram-cookies.txt / threads-cookies.txt, or the INSTAGRAM_COOKIES /
// THREADS_COOKIES env paths) plus every uploaded `<name>.txt` in the
// platform's upload directory.
// Effective path of a platform's single (default) cookies file: admin-panel
// override first, then the INSTAGRAM_COOKIES / THREADS_COOKIES env path,
// then the bundled file in the app root.
function cookieSourcePath(platform) {
  const envKey =
    platform === 'instagram' ? 'INSTAGRAM_COOKIES' : 'THREADS_COOKIES';
  const configured = String(adminSetting(envKey) || '').trim();
  if (configured) return configured;
  return path.join(
    __dirname,
    platform === 'instagram' ? 'instagram-cookies.txt' : 'threads-cookies.txt'
  );
}

function listCookieAccounts(platform) {
  const accounts = [];
  if (COOKIE_SOURCES[platform]) {
    accounts.push({
      id: 'default',
      sourcePath: cookieSourcePath(platform),
      kind: 'file',
    });
  }
  try {
    for (const name of fs.readdirSync(cookieUploadDir(platform))) {
      if (!name.endsWith('.txt')) continue;
      const id = name.slice(0, -4);
      if (!isValidCookieAccountId(id)) continue;
      accounts.push({
        id,
        sourcePath: path.join(cookieUploadDir(platform), name),
        kind: 'upload',
      });
    }
  } catch {
    /* no uploads yet */
  }
  return accounts;
}

function cookieDomainMatches(domain, platforms) {
  const bare = String(domain || '')
    .replace(/^#HttpOnly_/i, '')
    .replace(/^\./, '')
    .toLowerCase();
  return platforms.some(
    (platform) => bare === platform || bare.endsWith(`.${platform}`)
  );
}

// Parse a Netscape cookies.txt export, keeping only the platform's domains.
// Returns [{ line, domain, name, value, expiry }] deduped by
// domain|path|name (latest expiry wins) with expired lines dropped.
function parseCookieFile(content, platform) {
  const platforms = COOKIE_DOMAINS[platform] || [];
  const now = Math.floor(Date.now() / 1000);
  const byKey = new Map();
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const httpOnly = rawLine.startsWith('#HttpOnly_');
    const line = httpOnly ? rawLine.slice('#HttpOnly_'.length) : rawLine;
    if (line.startsWith('#')) continue;
    const parts = line.split('\t');
    if (parts.length < 7) continue;
    const [domain, , cookiePath, , expiryRaw, name, value] = parts;
    if (!cookieDomainMatches(domain, platforms)) continue;
    const expiry = Number(expiryRaw) || 0;
    if (expiry > 0 && expiry <= now) continue;
    const key = `${domain.toLowerCase()}|${cookiePath}|${name}`;
    const entry = {
      line: (httpOnly ? '#HttpOnly_' : '') + line,
      domain: domain.replace(/^\./, '').toLowerCase(),
      name,
      value,
      expiry,
    };
    const existing = byKey.get(key);
    if (!existing || expiry >= existing.expiry) byKey.set(key, entry);
  }
  return [...byKey.values()];
}

function cookieFileHasSession(entries, platform) {
  return entries.some(
    (entry) =>
      entry.name === 'sessionid' &&
      entry.value &&
      (platform === 'instagram'
        ? entry.domain.endsWith('instagram.com')
        : entry.domain.endsWith('threads.com') ||
          entry.domain.endsWith('instagram.com'))
  );
}

function refreshCookieAccount(platform, account, options = {}) {
  if (!platform || !account || !account.sourcePath) return null;
  const key = accountSnapshotKey(platform, account.id);
  const sourcePath = String(options.sourcePath || account.sourcePath);
  const force = Boolean(options.force);
  const now = Date.now();
  const current = cookieSnapshots.get(key) || null;
  if (!force && current && !settingEnabled('COOKIES_AUTO_UPDATE')) return current;
  if (!force && now - (cookieLastCheck.get(key) || 0) < COOKIES_CHECK_INTERVAL_MS) {
    return current;
  }
  cookieLastCheck.set(key, now);

  let stat;
  try {
    stat = fs.statSync(sourcePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      if (current) {
        console.log(
          `[cookies] ${platform}/${account.id} cookies file removed; account cleared`
        );
      }
      cookieSnapshots.delete(key);
      return null;
    }
    console.warn(
      `[cookies] cannot stat ${platform}/${account.id} cookies: ${error.message}`
    );
    return current;
  }

  let content;
  try {
    content = fs.readFileSync(sourcePath, 'utf8');
  } catch (error) {
    console.warn(
      `[cookies] cannot read ${platform}/${account.id} cookies: ${error.message}`
    );
    return current;
  }

  const entries = parseCookieFile(content, platform);
  if (!entries.length || !cookieFileHasSession(entries, platform)) {
    const signature = `${stat.mtimeMs}:${stat.size}`;
    if (cookieInvalidNotice.get(key) !== signature) {
      cookieInvalidNotice.set(key, signature);
      console.warn(
        `[cookies] ${platform}/${account.id} cookies file has no usable session cookie; ${
          current
            ? 'keeping the previous snapshot'
            : 'ignoring it until a valid export is provided'
        }`
      );
    }
    return current;
  }
  cookieInvalidNotice.delete(key);
  const lines = entries.map((entry) => entry.line);
  const hash = crypto
    .createHash('sha256')
    .update(lines.join('\n'))
    .digest('hex')
    .slice(0, 12);
  if (current && current.hash === hash) return current;

  const snapshotDir = path.join(YT_DLP_TEMP_DIR, 'cookies');
  const dest = path.join(
    snapshotDir,
    `${platform}-${account.id}-${hash}.txt`
  );
  try {
    fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      dest,
      '# Netscape HTTP Cookie File\n' +
        `# ${platform}/${account.id} cookies snapshot (auto-generated, do not edit)\n` +
        lines.join('\n') +
        '\n',
      { mode: 0o600 }
    );
  } catch (error) {
    console.warn(
      `[cookies] cannot write ${platform}/${account.id} cookie snapshot: ${error.message}`
    );
    return current;
  }

  const snapshot = {
    platform,
    accountId: account.id,
    path: dest,
    sourcePath,
    hash,
    count: entries.length,
    loadedAt: Date.now(),
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
  cookieSnapshots.set(key, snapshot);

  // Prune stale snapshots for this platform (older than a download token's
  // lifetime); every account's current snapshot is always kept.
  try {
    const keep = new Set();
    for (const [snapKey, snap] of cookieSnapshots) {
      if (snapKey.startsWith(`${platform}:`)) keep.add(path.basename(snap.path));
    }
    for (const name of fs.readdirSync(snapshotDir)) {
      if (!name.startsWith(`${platform}-`) || keep.has(name)) continue;
      const stalePath = path.join(snapshotDir, name);
      try {
        if (Date.now() - fs.statSync(stalePath).mtimeMs > 60 * 60 * 1000) {
          fs.unlinkSync(stalePath);
        }
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* snapshot dir listing is best-effort */
  }

  console.log(
    `[cookies] ${platform}/${account.id} cookies loaded (${entries.length} cookies, hash=${hash})`
  );
  return snapshot;
}

// Back-compatible wrapper: refresh the platform's default (single-file)
// account.
function refreshPlatformCookies(platform, options = {}) {
  const account = {
    id: 'default',
    sourcePath: String(
      options.sourcePath ||
        (COOKIE_SOURCES[platform] ? cookieSourcePath(platform) : '')
    ),
    kind: 'file',
  };
  if (!account.sourcePath) return null;
  return refreshCookieAccount(platform, account, options);
}

// Refresh every account (default file + uploads) and return the ready
// snapshots. pickCookieSnapshot chooses one at random so several uploaded
// accounts rotate across extractions.
function readyCookieSnapshots(platform) {
  const ready = [];
  for (const account of listCookieAccounts(platform)) {
    const snapshot = refreshCookieAccount(platform, account);
    if (snapshot) ready.push(snapshot);
  }
  return ready;
}

function pickCookieSnapshot(platform) {
  const ready = readyCookieSnapshots(platform);
  if (!ready.length) return null;
  return ready[Math.floor(Math.random() * ready.length)];
}

function refreshAllCookies(force = false) {
  for (const platform of Object.keys(COOKIE_SOURCES)) {
    for (const account of listCookieAccounts(platform)) {
      try {
        refreshCookieAccount(platform, account, { force });
      } catch (error) {
        console.warn(
          `[cookies] ${platform}/${account.id} refresh failed: ${error.message}`
        );
      }
    }
  }
}

function getCookieSnapshot(platform) {
  return (
    cookieSnapshots.get(accountSnapshotKey(platform, 'default')) || null
  );
}

function cookieAccountsView(platform) {
  return listCookieAccounts(platform).map((account) => {
    const snapshot =
      cookieSnapshots.get(accountSnapshotKey(platform, account.id)) || null;
    return {
      id: account.id,
      kind: account.kind,
      configured: Boolean(snapshot),
      count: snapshot ? snapshot.count : 0,
      loadedAt: snapshot ? snapshot.loadedAt : null,
    };
  });
}

// Cookie file to hand to yt-dlp/gallery-dl for a platform. Instagram and
// Threads randomly pick one of their cookie accounts (default file plus any
// uploads from the admin panel); everything else keeps the legacy
// YT_DLP_COOKIES behavior (explicit env, else bundled IG file).
function cookiesForPlatform(platform) {
  if (platform === 'instagram' || platform === 'threads') {
    const snapshot = pickCookieSnapshot(platform);
    if (snapshot) return snapshot.path;
    if (YT_DLP_COOKIES_EXPLICIT) return YT_DLP_COOKIES_EXPLICIT;
    return '';
  }
  return String(adminSetting('YT_DLP_COOKIES') || YT_DLP_COOKIES);
}

/* --- Admin panel settings store (/ui) ---------------------------------- */

// Settings edited in the admin panel are persisted as overrides in
// admin-settings.json (next to server.js; override with ADMIN_SETTINGS_PATH).
// adminSetting(key) reads the stored override first, then the environment.
// applyAdminSettings() pushes the effective values into the live config
// variables, so panel changes take effect immediately — no restart. The
// The panel itself is defined near the end of this file; the store loads here.
function adminSettingsPath() {
  return (
    String(process.env.ADMIN_SETTINGS_PATH || '').trim() ||
    path.join(__dirname, 'admin-settings.json')
  );
}

function loadAdminSettings() {
  try {
    const raw = fs.readFileSync(adminSettingsPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
    console.warn('[admin] admin-settings.json is not an object; ignoring it');
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.warn(`[admin] cannot read admin settings: ${error.message}`);
    }
  }
  return {};
}

let adminSettings = loadAdminSettings();

function adminSetting(key) {
  if (Object.prototype.hasOwnProperty.call(adminSettings, key)) {
    return adminSettings[key];
  }
  return process.env[key];
}

// Numeric settings editable from the panel, with their clamp bounds.
const NUMBER_SETTINGS = {
  BTCH_API_TIMEOUT_MS: [3000, 30000],
  YT_DLP_TIMEOUT_MS: [5000, 180000],
  THREADS_YTDLP_TIMEOUT_MS: [5000, 60000],
  GALLERY_DL_TIMEOUT_MS: [5000, 120000],
  GALLERY_DL_MAX_CONCURRENT: [1, 8],
  PINTEREST_PAGE_TIMEOUT_MS: [5000, 60000],
  VIMEO_API_TIMEOUT_MS: [5000, 60000],
  DAILYMOTION_API_TIMEOUT_MS: [5000, 60000],
  BOXLAND_TIMEOUT_MS: [2000, 30000],
  BOXLAND_TOTAL_TIMEOUT_MS: [5000, 60000],
  BOXLAND_MAX_CONCURRENCY: [1, 8],
  BOXLAND_DAILY_LIMIT_PER_KEY: [1, 100000],
  COBALT_TIMEOUT_MS: [2000, 30000],
  TIKWM_TIMEOUT_MS: [2000, 30000],
  DOTPLAYS_TIMEOUT_MS: [5000, 90000],
  TIKTOK_TUNNEL_ATTEMPTS: [1, 5],
  MEDIA_TIMEOUT_MS: [5000, 3600000],
  RESOLVE_CACHE_TTL_MS: [0, 600000],
  YT_DLP_CACHE_TTL_MS: [0, 3600000],
  MERGE_TEMP_MAX_AGE_MS: [30000, 3600000],
  MERGE_SWEEP_INTERVAL_MS: [5000, 300000],
  EXPAND_TIMEOUT_MS: [3000, 20000],
  COOKIES_WATCH_INTERVAL_MS: [5000, 600000],
};

function boundedSettingNumber(key, fallback) {
  const bounds = NUMBER_SETTINGS[key] || [0, Number.MAX_SAFE_INTEGER];
  const clamp = (n) => Math.min(Math.max(Math.round(n), bounds[0]), bounds[1]);
  const raw = adminSetting(key);
  const parsed = Number(raw);
  if (raw !== undefined && raw !== '' && Number.isFinite(parsed)) {
    return clamp(parsed);
  }
  // No panel override: fall back to the environment value (clamped), then
  // to the value captured at load time (before any panel save).
  const envRaw = process.env[key];
  const envParsed = Number(envRaw);
  if (envRaw !== undefined && envRaw !== '' && Number.isFinite(envParsed)) {
    return clamp(envParsed);
  }
  const initial = INITIAL_SETTING_VALUES[key];
  return initial === undefined ? fallback : initial;
}

function settingEnabled(key) {
  const stored = adminSettings[key];
  if (typeof stored === 'boolean') return stored;
  if (stored !== undefined) return !envDisabled(String(stored));
  return !envDisabled(process.env[key]);
}

function storeAdminSettings(next) {
  adminSettings = next && typeof next === 'object' ? next : {};
  const target = adminSettingsPath();
  const payload = JSON.stringify(adminSettings, null, 2) + '\n';
  let tmpPath = '';
  try {
    // A unique temp name keeps overlapping saves from clobbering each other.
    tmpPath = `${target}.tmp-${process.pid}-${Date.now()}-${crypto
      .randomBytes(4)
      .toString('hex')}`;
    fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
    // On Windows a virus scanner or indexer can briefly hold the just-written
    // temp file, making rename fail with EPERM/EBUSY. Retry briefly before
    // falling back to the tmpfs copy (which would not survive a restart).
    let renameError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, target);
        renameError = null;
        tmpPath = '';
        break;
      } catch (error) {
        renameError = error;
        const retryable =
          process.platform === 'win32' &&
          ['EPERM', 'EBUSY', 'EACCES'].includes(error && error.code);
        if (!retryable) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
      }
    }
    if (renameError) throw renameError;
  } catch (error) {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        /* best effort cleanup */
      }
    }
    // Read-only app dir (e.g. Docker without a volume): fall back to tmpfs.
    try {
      const fallback = path.join(
        YT_DLP_TEMP_DIR,
        'fastmediadl-admin-settings.json'
      );
      fs.writeFileSync(fallback, payload, { mode: 0o600 });
      console.warn(
        `[admin] cannot write ${target} (${error.message}); saved to ${fallback} (lost on restart)`
      );
    } catch (fallbackError) {
      console.warn(
        `[admin] cannot persist settings: ${fallbackError.message}`
      );
    }
  }
  applyAdminSettings();
}

function applyAdminSettings() {
  BOXLAND_API_KEYS = [
    ...new Set(
      envList(
        adminSetting('BOXLAND_API_KEYS') || adminSetting('BOXLAND_API_KEY')
      )
    ),
  ].slice(0, 20);
  BOXLAND_API_BASES = buildBoxlandBases(
    adminSetting('BOXLAND_API_BASE_URLS') || adminSetting('BOXLAND_API_ENDPOINTS')
  );
  BOXLAND_ENABLED = settingEnabled('BOXLAND_ENABLED');
  const dailyLimit = Number(adminSetting('BOXLAND_DAILY_LIMIT_PER_KEY'));
  BOXLAND_DAILY_LIMIT_PER_KEY = Number.isFinite(dailyLimit) && dailyLimit > 0
    ? Math.min(Math.max(Math.round(dailyLimit), 1), 100000)
    : 100;
  BOXLAND_CONFIGURED =
    BOXLAND_ENABLED &&
    BOXLAND_API_KEYS.length > 0 &&
    BOXLAND_API_BASES.length > 0;

  COBALT_ENABLED = settingEnabled('COBALT_ENABLED');
  COBALT_API_URLS = normalizeCobaltEndpoints(
    adminSetting('COBALT_API_URLS') ||
      adminSetting('COBALT_API_URL') ||
      COBALT_DEFAULT_URLS.join(',')
  );
  if (!COBALT_API_URLS.length) {
    COBALT_API_URLS = normalizeCobaltEndpoints(COBALT_DEFAULT_URLS);
  }
  COBALT_API_KEY = String(adminSetting('COBALT_API_KEY') || '').trim();
  COBALT_TIMEOUT_MS = boundedSettingNumber('COBALT_TIMEOUT_MS', COBALT_TIMEOUT_MS);
  COBALT_CONFIGURED = COBALT_ENABLED && COBALT_API_URLS.length > 0;

  TIKWM_ENABLED = settingEnabled('TIKWM_ENABLED');
  TIKWM_API_URL =
    normalizeTikwmApiUrl(adminSetting('TIKWM_API_URL')) || TIKWM_DEFAULT_API_URL;
  TIKWM_CONFIGURED = TIKWM_ENABLED && Boolean(TIKWM_API_URL);
  TIKWM_TIMEOUT_MS = boundedSettingNumber('TIKWM_TIMEOUT_MS', TIKWM_TIMEOUT_MS);
  TIKTOK_TUNNEL_ATTEMPTS = boundedSettingNumber(
    'TIKTOK_TUNNEL_ATTEMPTS',
    TIKTOK_TUNNEL_ATTEMPTS
  );
  DOTPLAYS_ENABLED = settingEnabled('DOTPLAYS_ENABLED');
  DOTPLAYS_BASE_URL =
    normalizeDotplaysBaseUrl(adminSetting('DOTPLAYS_BASE_URL')) ||
    DOTPLAYS_DEFAULT_BASE_URL;
  DOTPLAYS_COOKIE = String(adminSetting('DOTPLAYS_COOKIE') || '').trim();
  DOTPLAYS_USER_AGENT =
    String(adminSetting('DOTPLAYS_USER_AGENT') || '').trim() ||
    DOTPLAYS_DEFAULT_USER_AGENT;
  DOTPLAYS_TIMEOUT_MS = boundedSettingNumber(
    'DOTPLAYS_TIMEOUT_MS',
    DOTPLAYS_TIMEOUT_MS
  );
  DOTPLAYS_CONFIGURED = DOTPLAYS_ENABLED && Boolean(DOTPLAYS_BASE_URL);
  resetDotplaysState();
  PARALLEL_RACING_ENABLED = settingEnabled('PARALLEL_RACING_ENABLED');
  YT_DLP_ENABLED = settingEnabled('YT_DLP_ENABLED');
  PROVIDER_ACCESS = normalizeProviderAccess(adminSetting('PROVIDER_ACCESS'));
  PLATFORM_PARALLEL = normalizePlatformParallel(adminSetting('PLATFORM_PARALLEL'));

  BTCH_API_ENABLED = settingEnabled('BTCH_API_ENABLED');
  BTCH_API_BASE_URL = normalizeBtchBaseUrl(
    adminSetting('BTCH_API_BASE_URL') || 'https://backend1.tioo.eu.org'
  );
  BTCH_API_TIMEOUT_MS = boundedSettingNumber('BTCH_API_TIMEOUT_MS', BTCH_API_TIMEOUT_MS);

  THREADS_API_ENABLED = settingEnabled('THREADS_API_ENABLED');
  THREADS_API_URL = normalizeThreadsApiUrl(
    adminSetting('THREADS_API_URL') || 'https://backend1.tioo.eu.org/threads'
  );

  const galleryPath =
    String(adminSetting('GALLERY_DL_PATH') || '').trim() ||
    defaultGalleryDlPath();
  if (galleryPath !== GALLERY_DL_PATH) {
    GALLERY_DL_PATH = galleryPath;
    galleryDlUnavailable = false;
  }
  GALLERY_DL_ENABLED = settingEnabled('GALLERY_DL_ENABLED');
  OMNIDL_ENABLED = settingEnabled('OMNIDL_ENABLED');

  PUBLIC_ORIGIN =
    normalizeOrigin(adminSetting('PUBLIC_ORIGIN')) || resolvePublicOrigin();
  ADSENSE_CLIENT = normalizeAdsenseClient(
    String(adminSetting('ADSENSE_CLIENT') || '')
  );
  GOOGLE_SITE_VERIFICATION = String(
    adminSetting('GOOGLE_SITE_VERIFICATION') || ''
  ).trim();
  CONTACT_EMAIL = String(
    adminSetting('CONTACT_EMAIL') || 'support@fastmediadl.example'
  ).trim();

  const ytDlpPath = String(adminSetting('YT_DLP_PATH') || '').trim();
  YT_DLP_PATH = ytDlpPath || defaultYtDlpPath();

  const ffmpegPath = String(adminSetting('FFMPEG_PATH') || '').trim();
  const nextFfmpegPath = ffmpegPath || defaultFfmpegPath();
  if (nextFfmpegPath !== FFMPEG_PATH) {
    FFMPEG_PATH = nextFfmpegPath;
    FFMPEG_AVAILABLE = probeFfmpeg();
  }

  YT_DLP_TIMEOUT_MS = boundedSettingNumber('YT_DLP_TIMEOUT_MS', YT_DLP_TIMEOUT_MS);
  THREADS_YTDLP_TIMEOUT_MS = boundedSettingNumber('THREADS_YTDLP_TIMEOUT_MS', THREADS_YTDLP_TIMEOUT_MS);
  GALLERY_DL_TIMEOUT_MS = boundedSettingNumber('GALLERY_DL_TIMEOUT_MS', GALLERY_DL_TIMEOUT_MS);
  GALLERY_DL_MAX_CONCURRENT = boundedSettingNumber('GALLERY_DL_MAX_CONCURRENT', GALLERY_DL_MAX_CONCURRENT);
  PINTEREST_PAGE_TIMEOUT_MS = boundedSettingNumber('PINTEREST_PAGE_TIMEOUT_MS', PINTEREST_PAGE_TIMEOUT_MS);
  VIMEO_API_TIMEOUT_MS = boundedSettingNumber('VIMEO_API_TIMEOUT_MS', VIMEO_API_TIMEOUT_MS);
  DAILYMOTION_API_TIMEOUT_MS = boundedSettingNumber('DAILYMOTION_API_TIMEOUT_MS', DAILYMOTION_API_TIMEOUT_MS);
  BOXLAND_TIMEOUT_MS = boundedSettingNumber('BOXLAND_TIMEOUT_MS', BOXLAND_TIMEOUT_MS);
  BOXLAND_TOTAL_TIMEOUT_MS = boundedSettingNumber('BOXLAND_TOTAL_TIMEOUT_MS', BOXLAND_TOTAL_TIMEOUT_MS);
  BOXLAND_MAX_CONCURRENCY = boundedSettingNumber('BOXLAND_MAX_CONCURRENCY', BOXLAND_MAX_CONCURRENCY);
  MEDIA_TIMEOUT_MS = boundedSettingNumber('MEDIA_TIMEOUT_MS', MEDIA_TIMEOUT_MS);
  RESOLVE_CACHE_TTL_MS = boundedSettingNumber('RESOLVE_CACHE_TTL_MS', RESOLVE_CACHE_TTL_MS);
  YT_DLP_CACHE_TTL_MS = boundedSettingNumber('YT_DLP_CACHE_TTL_MS', YT_DLP_CACHE_TTL_MS);
  MERGE_TEMP_MAX_AGE_MS = boundedSettingNumber('MERGE_TEMP_MAX_AGE_MS', MERGE_TEMP_MAX_AGE_MS);
  MERGE_SWEEP_INTERVAL_MS = boundedSettingNumber('MERGE_SWEEP_INTERVAL_MS', MERGE_SWEEP_INTERVAL_MS);
  EXPAND_TIMEOUT_MS = boundedSettingNumber('EXPAND_TIMEOUT_MS', EXPAND_TIMEOUT_MS);
  COOKIES_WATCH_INTERVAL_MS = boundedSettingNumber('COOKIES_WATCH_INTERVAL_MS', COOKIES_WATCH_INTERVAL_MS);
}

// Merged download files are scratch data only: they are streamed, deleted
// as soon as the client disconnects (page/tab closed), and anything a crash
// or killed process leaves behind is swept once it is 2 minutes old. In
// Docker, /tmp is a tmpfs, so they never touch persistent disk.
const MERGE_TEMP_PREFIX = 'fastmediadl-merge-';
// Old releases used this prefix; keep sweeping it so upgrades stay clean.
const MERGE_TEMP_PREFIXES = [MERGE_TEMP_PREFIX, 'tokgrab-merge-'];
let MERGE_TEMP_MAX_AGE_MS = boundedEnvNumber('MERGE_TEMP_MAX_AGE_MS', 120000, 30000, 3600000);
// How often the sweeper runs. With the default 2-minute max age, any scratch
// file a crash or a closed page leaves behind is gone within ~30s of turning
// 2 minutes old, even if nobody makes another request.
let MERGE_SWEEP_INTERVAL_MS = boundedEnvNumber(
  'MERGE_SWEEP_INTERVAL_MS',
  30_000,
  5_000,
  300_000
);
// Instagram extraction is intermittently slow (20–45s observed). A 25s cap
// turned legitimate requests into 502s, so allow up to a minute by default;
// results are cached for RESOLVE_CACHE_TTL_MS (120s).
let YT_DLP_TIMEOUT_MS = Math.min(
  Math.max(Number(process.env.YT_DLP_TIMEOUT_MS) || 60_000, 5_000),
  180_000
);
// Threads gets a tighter yt-dlp budget than the general YT_DLP_TIMEOUT_MS.
let THREADS_YTDLP_TIMEOUT_MS = Math.min(
  Math.max(Number(process.env.THREADS_YTDLP_TIMEOUT_MS) || 15_000, 5_000),
  60_000
);
let YT_DLP_CACHE_TTL_MS =
  Number(process.env.YT_DLP_CACHE_TTL_MS) || 2 * 60 * 1000;
const YT_DLP_MAX_CONCURRENT = 2;
const YT_DLP_MAX_STREAMS = 4;
const YT_DLP_MAX_OUTPUT = 8 * 1024 * 1024;
const YT_DLP_CACHE_LIMIT = 200;
const YT_DLP_MEDIA_TTL_MS = 60 * 60 * 1000;
const YT_DLP_MEDIA_LIMIT = 500;

const ytDlpCache = new Map();
const ytDlpMedia = new Map();
let ytDlpInFlight = 0;
let ytDlpStreams = 0;

const YT_DLP_MEDIA_TYPES = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

const MEDIA_SUFFIXES = [
  // TikTok
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokcdn-eu.com',
  'tiktokv.com',
  'tiktokv.us',
  'tiktok.com',
  'ibytedtos.com',
  'ibyteimg.com',
  'muscdn.com',
  'byteoversea.com',
  // Boxland relays Instagram downloads through its own host before the
  // platform CDN. Every redirect hop is re-validated by /api/media.
  'boxland.app',
  // Pinterest
  'pinimg.com',
  // Facebook media is served from fbcdn.net / fbsbx.com only.
  // Facebook page hosts are intentionally excluded so /api/media cannot be
  // used as an open proxy for arbitrary Facebook pages.
  'fbcdn.net',
  'fbsbx.com',
  // Instagram and Threads media (Threads posts use Instagram's CDN)
  'cdninstagram.com',
  // Free Threads API relay (may hand back its own download URL)
  'tioo.eu.org',
  // btch-downloader API tokenized media relay (Instagram/Facebook racers).
  // Every redirect hop is re-validated by /api/media.
  'rapidcdn.app',
  // VK video and cover CDNs
  'okcdn.ru',
  'userapi.com',
  'vkuservideo.net',
  'vk-cdn.net',
  'vkuser.net',
  'mycdn.me',
  // Vimeo progressive redirects, yt-dlp progressive CDN and image CDN
  'player.vimeo.com',
  'vimeocdn.com',
  'vod-progressive.akamaized.net',
  // Dailymotion CDN and yt-dlp progressive URLs
  'dmcdn.net',
  'dailymotion.com',
  // X (Twitter) media CDNs: video.twimg.com / pbs.twimg.com
  'twimg.com',
  // RedNote (Xiaohongshu) media CDNs
  'xhscdn.com',
  'rednotecdn.com',
];

const MEDIA_TYPE_PREFIXES = ['video/', 'audio/', 'image/'];
const MEDIA_TYPE_APPLICATIONS = new Set([
  'application/octet-stream',
  'binary/octet-stream',
  'application/mp4',
  'application/ogg',
]);

function isAllowedMediaType(contentType) {
  const pure = String(contentType || '').split(';')[0].trim().toLowerCase();
  // Some CDNs omit the type; the host allow-list still applies.
  if (!pure) return true;
  if (pure === 'image/svg+xml' || pure === 'image/svg') return false;
  if (MEDIA_TYPE_PREFIXES.some((prefix) => pure.startsWith(prefix))) return true;
  return MEDIA_TYPE_APPLICATIONS.has(pure);
}

const CONTENT_TYPE_EXT = {
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    // Optional machine-readable category (INVALID_URL, NO_MEDIA, ...) so the
    // unified /api/v1 contract can report a stable error code without the
    // legacy frontend needing to change.
    if (code) this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeAdsenseClient(value) {
  const match = String(value || '').match(/pub-\d{10,}/i);
  return match ? 'ca-' + match[0].replace(/^ca-/i, '') : '';
}

function adsensePublisherId(value) {
  const match = String(value || '').match(/pub-\d{10,}/i);
  return match ? match[0].toLowerCase() : null;
}

function requestOrigin(req) {
  if (PUBLIC_ORIGIN) return PUBLIC_ORIGIN;

  let proto = req.socket && req.socket.encrypted ? 'https' : 'http';
  let host = String(req.headers.host || 'localhost');
  if (TRUST_PROXY) {
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const forwardedHost = String(req.headers['x-forwarded-host'] || '')
      .split(',')[0]
      .trim();
    if (forwardedProto === 'https' || forwardedProto === 'http') proto = forwardedProto;
    if (forwardedHost) host = forwardedHost;
  }
  host = host.replace(/[^\w.:\-\[\]]/g, '');
  return `${proto}://${host || 'localhost'}`;
}

// Bare hostname of the current request (no port), honouring X-Forwarded-Host
// only when proxies are trusted. Used for canonical-host redirects.
function requestHostname(req) {
  let host = String((req && req.headers && req.headers.host) || '');
  if (TRUST_PROXY && req && req.headers) {
    const forwarded = String(req.headers['x-forwarded-host'] || '')
      .split(',')[0]
      .trim();
    if (forwarded) host = forwarded;
  }
  host = host.trim().toLowerCase();
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end >= 0 ? host.slice(1, end) : host;
  }
  return host.split(':')[0];
}

// One-hop canonical redirect for page URLs: www <-> apex (only when a public
// origin is configured) and trailing slash -> no slash, combined into a
// single 301. Returns the Location value, or null when no redirect applies.
// API paths and files (anything with an extension) are never redirected.
function canonicalRedirectLocation({ method, pathname, search, host, publicOrigin }) {
  if (method !== 'GET' && method !== 'HEAD') return null;
  const path = String(pathname || '/');
  if (path === '/api' || path.startsWith('/api/')) return null;
  const lastSegment = path.slice(path.lastIndexOf('/') + 1);
  if (lastSegment.includes('.')) return null;
  const trimmed = path.length > 1 ? path.replace(/\/+$/, '') || '/' : path;
  const query = String(search || '');

  const origin = String(publicOrigin || '').replace(/\/+$/, '');
  if (origin) {
    let pubHost = '';
    try {
      pubHost = new URL(origin).hostname.toLowerCase();
    } catch {
      pubHost = '';
    }
    const reqHost = String(host || '').toLowerCase();
    const bareOf = (h) => (h.startsWith('www.') ? h.slice(4) : h);
    if (pubHost && reqHost && bareOf(reqHost) === bareOf(pubHost) && reqHost !== pubHost) {
      return origin + trimmed + query;
    }
  }

  if (trimmed !== path) return trimmed + query;
  return null;
}

/* ------------------------------------------------------------------ */
/* Localization (English default + 9 translated languages)             */
/* ------------------------------------------------------------------ */

// English keeps the original URLs. The other languages live under a path
// prefix (/es, /zh, /hi, /pt, /ar, /fr, /de, /ru, /id) and are rendered from
// the same English templates
// through the dictionary in locales.json (English source string -> localized
// string). Mandarin uses the zh prefix with a zh-Hans language tag.
const ENGLISH_LOCALE = {
  code: 'en',
  prefix: '',
  lang: 'en',
  ogLocale: 'en_US',
  label: 'English',
  short: 'EN',
};
const LOCALES = {
  es: {
    code: 'es',
    prefix: '/es',
    lang: 'es',
    ogLocale: 'es_ES',
    label: 'Español',
    short: 'ES',
  },
  zh: {
    code: 'zh',
    prefix: '/zh',
    lang: 'zh-Hans',
    ogLocale: 'zh_CN',
    label: '简体中文',
    short: '中文',
  },
  hi: {
    code: 'hi',
    prefix: '/hi',
    lang: 'hi',
    ogLocale: 'hi_IN',
    label: 'हिन्दी',
    short: 'HI',
  },
  pt: {
    code: 'pt',
    prefix: '/pt',
    lang: 'pt-BR',
    ogLocale: 'pt_BR',
    label: 'Português',
    short: 'PT',
  },
  ar: {
    code: 'ar',
    prefix: '/ar',
    lang: 'ar',
    dir: 'rtl',
    ogLocale: 'ar_EG',
    label: 'العربية',
    short: 'AR',
  },
  fr: {
    code: 'fr',
    prefix: '/fr',
    lang: 'fr',
    ogLocale: 'fr_FR',
    label: 'Français',
    short: 'FR',
  },
  de: {
    code: 'de',
    prefix: '/de',
    lang: 'de',
    ogLocale: 'de_DE',
    label: 'Deutsch',
    short: 'DE',
  },
  ru: {
    code: 'ru',
    prefix: '/ru',
    lang: 'ru',
    ogLocale: 'ru_RU',
    label: 'Русский',
    short: 'RU',
  },
  id: {
    code: 'id',
    prefix: '/id',
    lang: 'id',
    ogLocale: 'id_ID',
    label: 'Bahasa Indonesia',
    short: 'ID',
  },
};
const ALL_LOCALES = [ENGLISH_LOCALE, ...Object.values(LOCALES)];
const LANGUAGE_WORDS = {
  en: 'Language',
  es: 'Idioma',
  zh: '语言',
  hi: 'भाषा',
  pt: 'Idioma',
  ar: 'اللغة',
  fr: 'Langue',
  de: 'Sprache',
  ru: 'Язык',
  id: 'Bahasa',
};
const LOCALIZABLE_PAGE_PATHS = new Set([
  '/',
  '/tiktok',
  '/tiktok-mp3',
  '/pinterest',
  '/facebook',
  '/threads',
  '/instagram',
  '/vk',
  '/vimeo',
  '/dailymotion',
  '/x',
  '/rednote',
  '/about',
  '/contact',
  '/privacy',
  '/terms',
  '/dmca',
]);
const LOCALIZABLE_PAGE_FILES = new Map([
  ['/', 'index.html'],
  ['/tiktok', 'tiktok.html'],
  ['/tiktok-mp3', 'tiktok-mp3.html'],
  ['/pinterest', 'pinterest.html'],
  ['/facebook', 'facebook.html'],
  ['/threads', 'threads.html'],
  ['/instagram', 'instagram.html'],
  ['/vk', 'vk.html'],
  ['/vimeo', 'vimeo.html'],
  ['/dailymotion', 'dailymotion.html'],
  ['/x', 'x.html'],
  ['/rednote', 'rednote.html'],
  ['/about', 'about.html'],
  ['/contact', 'contact.html'],
  ['/privacy', 'privacy.html'],
  ['/terms', 'terms.html'],
  ['/dmca', 'dmca.html'],
  ['/ui', 'ui.html'],
]);

let LOCALE_STRINGS = {};
try {
  const parsedLocales = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'locales.json'), 'utf8')
  );
  for (const code of Object.keys(LOCALES)) {
    if (parsedLocales && parsedLocales[code] && typeof parsedLocales[code] === 'object') {
      LOCALE_STRINGS[code] = parsedLocales[code];
    }
  }
} catch {
  // Localized pages fall back to English copy if the dictionary is absent.
}

function localeMeta(code) {
  return LOCALES[code] || ENGLISH_LOCALE;
}

const LOCALE_PREFIX_RE = new RegExp(`^/(${Object.keys(LOCALES).join('|')})(?=/|$)`);

function parseLocalePath(pathname) {
  const raw = String(pathname || '/');
  const match = raw.match(LOCALE_PREFIX_RE);
  if (!match) return { locale: 'en', prefix: '', basePath: raw || '/' };
  const rest = raw.slice(match[0].length);
  return { locale: match[1], prefix: match[0], basePath: rest || '/' };
}

function localizedPath(locale, basePath) {
  const meta = localeMeta(locale);
  let base = String(basePath || '/');
  if (!base.startsWith('/')) base = `/${base}`;
  base = base.replace(/\/+$/, '') || '/';
  if (meta.code === 'en') return base;
  return meta.prefix + (base === '/' ? '' : base);
}

function getLocaleInfo(requestUrl, localeOverride) {
  const rawPath = requestUrl ? requestUrl.pathname : '/';
  const parsed = parseLocalePath(rawPath);
  const locale = localeOverride && LOCALES[localeOverride] ? localeOverride : parsed.locale;
  return {
    locale,
    prefix: localeMeta(locale).prefix,
    basePath: parsed.basePath || '/',
    meta: localeMeta(locale),
  };
}

function normalizeI18nText(value) {
  return String(value ?? '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&rsquo;|&#8217;/g, '’')
    .replace(/&lsquo;|&#8216;/g, '‘')
    .replace(/&ldquo;|&#8220;/g, '“')
    .replace(/&rdquo;|&#8221;/g, '”')
    .replace(/&mdash;|&#8212;/g, '—')
    .replace(/&ndash;|&#8211;/g, '–')
    .replace(/&hellip;|&#8230;/g, '…')
    .replace(/&times;/g, '×')
    .replace(/&copy;/g, '©')
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function localeText(locale, value) {
  const source = String(value ?? '');
  if (!locale || locale === 'en' || !LOCALES[locale]) return source;
  const key = normalizeI18nText(source);
  const translated = LOCALE_STRINGS[locale] && LOCALE_STRINGS[locale][key];
  return translated || source;
}

function escapeHtmlText(value) {
  return escapeHtml(value);
}

function isLocalizableBasePath(basePath) {
  const base = String(basePath || '/').replace(/\/+$/, '') || '/';
  return (
    LOCALIZABLE_PAGE_PATHS.has(base) ||
    base === '/blog' ||
    /^\/blog\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(base)
  );
}

function translateHtmlAttributes(tag, locale) {
  const metaMatch = tag.match(/^<meta\s/i);
  if (metaMatch) {
    const nameMatch = tag.match(/\s(?:name|property)="([^"]+)"/i);
    const metaName = nameMatch ? nameMatch[1].toLowerCase() : '';
    if (
      ['description', 'author', 'og:title', 'og:description', 'og:image:alt', 'twitter:title', 'twitter:description', 'twitter:image:alt'].includes(metaName) &&
      /\scontent="[^"]*"/i.test(tag)
    ) {
      return tag.replace(/\scontent="([^"]*)"/i, (whole, value) => {
        const translated = localeText(locale, value);
        return translated === value ? whole : ` content="${escapeHtml(translated)}"`;
      });
    }
    if (metaName === 'og:locale') return tag;
  }
  const attrRe = /\s(placeholder|aria-label|title|alt|data-label|data-badge|data-nickname|data-type-label|data-placeholder)="([^"]*)"/gi;
  return tag.replace(attrRe, (whole, name, value) => {
    const translated = localeText(locale, value);
    return translated === value ? whole : ` ${name}="${escapeHtml(translated)}"`;
  });
}

function translateHtmlSegment(segment, locale) {
  return String(segment)
    .split(/(<[^>]+>)/g)
    .map((part) => {
      if (!part) return part;
      if (part.startsWith('<')) return translateHtmlAttributes(part, locale);
      const match = part.match(/^(\s*)([\s\S]*?)(\s*)$/);
      if (!match || !match[2]) return part;
      const translated = localeText(locale, match[2]);
      if (translated === match[2]) return part;
      return `${match[1]}${escapeHtmlText(normalizeI18nText(translated))}${match[3]}`;
    })
    .join('');
}

function translateHtmlText(html, locale) {
  if (!locale || locale === 'en') return String(html);
  const protectedRe = /<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi;
  let out = '';
  let last = 0;
  let match;
  while ((match = protectedRe.exec(String(html)))) {
    out += translateHtmlSegment(String(html).slice(last, match.index), locale);
    out += match[0];
    last = match.index + match[0].length;
  }
  out += translateHtmlSegment(String(html).slice(last), locale);
  return out;
}

function translateJsonLdValue(node, key, locale) {
  if (typeof node === 'string') {
    if (key === 'inLanguage') return localeMeta(locale).lang;
    if (
      ['@context', '@type', '@id', 'url', 'priceCurrency', 'applicationCategory', 'operatingSystem', 'browserRequirements', 'itemListOrder', 'contactType'].includes(key) ||
      /^(https?:|\/|__SITE)/.test(node)
    ) {
      return node;
    }
    return localeText(locale, node);
  }
  if (Array.isArray(node)) return node.map((item) => translateJsonLdValue(item, key, locale));
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = translateJsonLdValue(v, k, locale);
    return out;
  }
  return node;
}

function translateJsonLd(html, locale) {
  if (!locale || locale === 'en') return String(html);
  return String(html).replace(
    /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g,
    (whole, json) => {
      try {
        const data = JSON.parse(json);
        const translated = translateJsonLdValue(data, '', locale);
        return (
          '<script type="application/ld+json">' +
          JSON.stringify(translated).replace(/</g, '\\u003c') +
          '</script>'
        );
      } catch {
        return whole;
      }
    }
  );
}

function stripHtmlText(value) {
  return normalizeI18nText(
    String(value || '').replace(/<[^>]+>/g, ' ')
  );
}

function syncFaqJsonLd(html) {
  const section = String(html).match(/<section class="faq"[^>]*>[\s\S]*?<\/section>/);
  if (!section) return html;
  const visible = [
    ...section[0].matchAll(
      /<details>\s*<summary>([\s\S]*?)<\/summary>\s*<p>([\s\S]*?)<\/p>\s*<\/details>/g
    ),
  ].map((m) => ({ q: stripHtmlText(m[1]), a: stripHtmlText(m[2]) }));
  if (!visible.length) return html;
  return String(html).replace(
    /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g,
    (whole, json) => {
      try {
        const data = JSON.parse(json);
        const graph = Array.isArray(data['@graph']) ? data['@graph'] : [data];
        const faq = graph.find((node) => node && node['@type'] === 'FAQPage');
        if (!faq) return whole;
        faq.mainEntity = visible.map((item) => ({
          '@type': 'Question',
          name: item.q,
          acceptedAnswer: { '@type': 'Answer', text: item.a },
        }));
        return (
          '<script type="application/ld+json">' +
          JSON.stringify(data).replace(/</g, '\\u003c') +
          '</script>'
        );
      } catch {
        return whole;
      }
    }
  );
}

function rewriteLocalizedLinks(html, locale) {
  if (!locale || locale === 'en') return String(html);
  const prefix = localeMeta(locale).prefix;
  return String(html).replace(/\b(href|action)="(\/[^"]*)"/g, (whole, attr, url) => {
    const hashIndex = url.indexOf('#');
    const hash = hashIndex >= 0 ? url.slice(hashIndex) : '';
    const beforeHash = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
    const queryIndex = beforeHash.indexOf('?');
    const query = queryIndex >= 0 ? beforeHash.slice(queryIndex) : '';
    const path = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
    if (!isLocalizableBasePath(path)) return whole;
    const localized = prefix + (path === '/' ? '' : path.replace(/\/+$/, ''));
    return `${attr}="${localized || '/'}${query}${hash}"`;
  });
}

function languageSwitcherHtml(locale, basePath) {
  const meta = localeMeta(locale);
  const options = ALL_LOCALES;
  const links = options
    .map((option) => {
      const current = option.code === meta.code;
      if (current) {
        return `          <span class="lang-current-option" lang="${option.lang}" aria-current="true">${escapeHtml(option.label)}</span>`;
      }
      return `          <a href="${escapeHtml(localizedPath(option.code, basePath))}" lang="${option.lang}" hreflang="${option.lang}">${escapeHtml(option.label)}</a>`;
    })
    .join('\n');
  return (
    '<details class="nav-drop lang-drop">\n' +
    `        <summary class="nav-drop-toggle lang-toggle" aria-controls="lang-menu" aria-haspopup="true" aria-label="${escapeHtml(LANGUAGE_WORDS[meta.code] || LANGUAGE_WORDS.en)}">` +
    '<svg class="lang-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z"/></svg>' +
    `<span class="lang-current">${escapeHtml(meta.short)}</span>` +
    '<svg class="nav-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m6 9 6 6 6-6"/></svg>' +
    '</summary>\n' +
    '        <div class="nav-drop-panel lang-panel" id="lang-menu">\n' +
    `          <p class="nav-drop-title">${escapeHtml(LANGUAGE_WORDS[meta.code] || LANGUAGE_WORDS.en)}</p>\n` +
    `${links}\n` +
    '        </div>\n' +
    '      </details>'
  );
}

function insertLanguageSwitcher(html, locale, basePath) {
  const source = String(html);
  if (source.includes('lang-drop') || !source.includes('nav-links')) return source;
  const switcher = languageSwitcherHtml(locale, basePath);
  const blogNavRe = /<a class="nav-section" href="[^"]*\/blog"[^>]*>[\s\S]*?<\/a>/;
  if (blogNavRe.test(source)) {
    return source.replace(blogNavRe, (match) => `${match}\n      ${switcher}`);
  }
  const navClose = source.indexOf('</nav>');
  if (navClose < 0) return source;
  return source.slice(0, navClose) + `      ${switcher}\n    ` + source.slice(navClose);
}

function localizeHtml(html, req, requestUrl, localeOverride) {
  const info = getLocaleInfo(requestUrl, localeOverride);
  const { locale, basePath } = info;
  const meta = info.meta;
  let out = String(html);
  out = out.replace(
    /<html lang="[^"]*"/i,
    `<html lang="${meta.lang}"${meta.dir === 'rtl' ? ' dir="rtl"' : ''}`
  );
  const origin = requestOrigin(req);
  const canonical = `${origin}${localizedPath(locale, basePath === '/404' ? '/' : basePath)}`;
  out = out
    .replace(/<link rel="canonical" href="[^"]+">/i, `<link rel="canonical" href="${escapeHtml(canonical)}">`)
    .replace(
      /(<meta property="og:url" content=")[^"]+(")/i,
      `$1${escapeHtml(canonical)}$2`
    )
    .replace(
      /<meta property="og:locale" content="[^"]*">/i,
      `<meta property="og:locale" content="${meta.ogLocale}">`
    );
  if (locale !== 'en') {
    out = translateJsonLd(out, locale);
    out = translateHtmlText(out, locale);
    out = rewriteLocalizedLinks(out, locale);
    out = out.replace(
      /(href="https?:\/\/[^"/]+)(\/blog\/feed\.xml)/g,
      `$1${meta.prefix}$2`
    );
  }
  out = syncFaqJsonLd(out);
  const switchBase =
    basePath === '/404'
      ? '/'
      : isLocalizableBasePath(basePath)
        ? basePath.replace(/\/+$/, '') || '/'
        : null;
  if (switchBase && basePath !== '/ui') {
    out = insertLanguageSwitcher(out, locale, switchBase);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Blog: runtime posts, Markdown subset, pages, feed and admin API     */
/* ------------------------------------------------------------------ */

// Blog posts live in blog-posts.json next to server.js (override with
// BLOG_DATA_PATH). Until the admin panel saves something, the tracked
// blog-seed.json drives the blog. Once the runtime file exists it wins —
// even when it holds an empty list — so edits and deletions stick.
const VIEWS_DIR = path.join(__dirname, 'views');
const BLOG_SEED_PATH = path.join(__dirname, 'blog-seed.json');
const BLOG_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BLOG_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
// Tool pages a post can link to from its "Save it" box (canonical order).
const BLOG_TOOL_LINKS = new Map([
  ['/tiktok', 'TikTok video downloader'],
  ['/tiktok-mp3', 'TikTok MP3 downloader'],
  ['/instagram', 'Instagram downloader'],
  ['/facebook', 'Facebook video downloader'],
  ['/pinterest', 'Pinterest downloader'],
  ['/threads', 'Threads downloader'],
  ['/vk', 'VK video downloader'],
  ['/vimeo', 'Vimeo video downloader'],
  ['/dailymotion', 'Dailymotion downloader'],
  ['/x', 'X (Twitter) video downloader'],
  ['/rednote', 'RedNote downloader'],
]);
const BLOG_INDEX_TITLE = 'FastMediaDL Blog - Social Media Download Guides';
const BLOG_INDEX_DESCRIPTION =
  'Step-by-step guides for saving videos, photos, audio and MP3 from TikTok, Instagram, Facebook, Pinterest, X and more — free, no app, no login.';
const BLOG_INDEX_KEYWORDS =
  'social media download guides, how to download videos from social media, tiktok video downloader guide, tiktok to mp3 guide, download instagram reels guide, facebook video download guide, pinterest video download guide, x twitter video download guide, video downloader safety and legal guide, fastmediadl blog';
const BLOG_FEED_DESCRIPTION =
  'Practical guides for downloading videos, photos and audio from social media.';

function blogDataPath() {
  return (
    String(process.env.BLOG_DATA_PATH || '').trim() ||
    path.join(__dirname, 'blog-posts.json')
  );
}

function blogToday() {
  return new Date().toISOString().slice(0, 10);
}

function cleanBlogText(value, max) {
  const text = String(value ?? '').trim();
  return max && text.length > max ? text.slice(0, max).trim() : text;
}

function normalizeBlogDate(value, fallback) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    const iso = `${match[1]}-${match[2]}-${match[3]}`;
    const date = new Date(`${iso}T00:00:00Z`);
    if (!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso) {
      return iso;
    }
  }
  if (text) {
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  }
  return fallback;
}

function blogTimestamp(date) {
  const value = Date.parse(`${date}T00:00:00Z`);
  return Number.isNaN(value) ? 0 : value;
}

function formatBlogDate(date, locale) {
  const match = String(date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return String(date || '');
  if (locale && locale !== 'en' && LOCALES[locale]) {
    try {
      return new Intl.DateTimeFormat(localeMeta(locale).lang, {
        timeZone: 'UTC',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      }).format(new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`));
    } catch {
      /* fall through to the English format */
    }
  }
  const month = BLOG_MONTHS[Number(match[2]) - 1];
  if (!month) return String(date || '');
  return `${month} ${Number(match[3])}, ${match[1]}`;
}

function blogReadText(minutes, locale) {
  const value = Math.max(1, Number(minutes) || 1);
  if (locale === 'es' || locale === 'pt') return `${value} min de lectura`;
  if (locale === 'zh') return `${value} 分钟阅读`;
  if (locale === 'hi') return `${value} मिनट में पढ़ें`;
  if (locale === 'ar') return `قراءة ${value} دقائق`;
  if (locale === 'fr') return `${value} min de lecture`;
  if (locale === 'de') return `${value} Minuten Lesezeit`;
  if (locale === 'ru') return `${value} мин. чтения`;
  if (locale === 'id') return `${value} menit membaca`;
  return `${value} min read`;
}

function slugifyBlogTitle(value) {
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

// Plain-text projection of a post body: used for word counts, read time
// and auto-generated excerpts when the editor leaves those fields empty.
function blogPlainText(markdown) {
  return String(markdown || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>)\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/[*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function blogTruncate(value, max) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace > max * 0.5 ? cut.slice(0, lastSpace) : cut;
  return base.replace(/[\s.,;:!?–—-]+$/, '') + '…';
}

function blogWordCount(content) {
  const text = blogPlainText(content);
  return text ? text.split(/\s+/).filter(Boolean).length : 0;
}

function blogReadMinutes(content) {
  return Math.max(1, Math.round(blogWordCount(content) / 200));
}

function asBlogStringList(value, limit) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\n,]+/);
  const out = [];
  for (const item of list) {
    const text = cleanBlogText(item, 80);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function normalizeStoredPost(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const slug = cleanBlogText(item.slug, 120).toLowerCase();
  const title = cleanBlogText(item.title, 160);
  const content = String(item.content ?? '').replace(/\r\n?/g, '\n').trim();
  if (!BLOG_SLUG_RE.test(slug) || !title || !content) return null;
  const today = blogToday();
  const publishedAt = normalizeBlogDate(item.publishedAt, today);
  const updatedAt = normalizeBlogDate(item.updatedAt, publishedAt);
  const tags = asBlogStringList(item.tags, 12);
  const toolLinks = asBlogStringList(item.toolLinks || item.tools, 12).filter((link) =>
    BLOG_TOOL_LINKS.has(link)
  );
  const faqs = (Array.isArray(item.faqs) ? item.faqs : [])
    .map((faq) => ({
      q: cleanBlogText(faq && faq.q, 240),
      a: cleanBlogText(faq && faq.a, 1600),
    }))
    .filter((faq) => faq.q && faq.a)
    .slice(0, 12);
  const keywords = Array.isArray(item.keywords)
    ? asBlogStringList(item.keywords, 60).join(', ')
    : cleanBlogText(item.keywords, 1200);
  const excerpt = cleanBlogText(item.excerpt, 400) || blogTruncate(blogPlainText(content), 200);
  const description = cleanBlogText(item.description, 320) || blogTruncate(excerpt, 160);
  return {
    id: cleanBlogText(item.id, 80) || `post-${slug}`,
    slug,
    title,
    seoTitle: cleanBlogText(item.seoTitle, 80),
    description,
    excerpt,
    author: cleanBlogText(item.author, 80) || 'FastMediaDL Team',
    publishedAt,
    updatedAt,
    category: cleanBlogText(item.category, 60) || 'Guides',
    tags,
    keywords,
    toolLinks,
    content,
    faqs,
    status: item.status === 'draft' ? 'draft' : 'published',
  };
}

function dedupeBlogPosts(posts) {
  const seenIds = new Set();
  const seenSlugs = new Set();
  const out = [];
  for (const post of posts) {
    if (seenIds.has(post.id) || seenSlugs.has(post.slug)) continue;
    seenIds.add(post.id);
    seenSlugs.add(post.slug);
    out.push(post);
  }
  return out;
}

function readBlogFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.warn(`[blog] cannot read ${path.basename(file)}: ${error.message}`);
    }
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && Array.isArray(parsed.posts)
        ? parsed.posts
        : null;
    if (list) {
      return {
        posts: dedupeBlogPosts(list.map(normalizeStoredPost).filter(Boolean)),
      };
    }
    console.warn(`[blog] ${path.basename(file)} has no posts array; ignoring it`);
  } catch (error) {
    console.warn(`[blog] cannot parse ${path.basename(file)}: ${error.message}`);
  }
  return null;
}

// Set only when the last save could not reach disk (read-only app dir):
// keeps the new posts live in memory and mirrored to tmpfs.
let blogFallbackPosts = null;
let blogFallbackPath = '';

function loadBlogPosts() {
  const runtimePath = blogDataPath();
  if (blogFallbackPosts && blogFallbackPath === runtimePath) return blogFallbackPosts;
  const runtime = readBlogFile(runtimePath);
  if (runtime) return runtime.posts;
  const seed = readBlogFile(BLOG_SEED_PATH);
  if (seed) return seed.posts;
  return [];
}

function storeBlogPosts(posts) {
  const runtimePath = blogDataPath();
  const payload = JSON.stringify({ version: 1, posts }, null, 2) + '\n';
  let tmpPath = '';
  try {
    fs.mkdirSync(path.dirname(runtimePath), { recursive: true });
    tmpPath = `${runtimePath}.tmp-${process.pid}-${Date.now()}-${crypto
      .randomBytes(4)
      .toString('hex')}`;
    fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
    let renameError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, runtimePath);
        renameError = null;
        tmpPath = '';
        break;
      } catch (error) {
        renameError = error;
        const retryable =
          process.platform === 'win32' &&
          ['EPERM', 'EBUSY', 'EACCES'].includes(error && error.code);
        if (!retryable) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
      }
    }
    if (renameError) throw renameError;
    blogFallbackPosts = null;
    blogFallbackPath = '';
    return { persisted: true, path: runtimePath };
  } catch (error) {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        /* best effort cleanup */
      }
    }
    blogFallbackPosts = posts;
    blogFallbackPath = runtimePath;
    try {
      const fallback = path.join(YT_DLP_TEMP_DIR, 'fastmediadl-blog-posts.json');
      fs.writeFileSync(fallback, payload, { mode: 0o600 });
      console.warn(
        `[blog] cannot write ${runtimePath} (${error.message}); saved to ${fallback} (lost on restart)`
      );
    } catch (fallbackError) {
      console.warn(`[blog] cannot persist blog posts: ${fallbackError.message}`);
    }
    return { persisted: false, path: runtimePath };
  }
}

function sortBlogPostsNewest(posts) {
  return [...posts].sort((a, b) => {
    const byPublished = blogTimestamp(b.publishedAt) - blogTimestamp(a.publishedAt);
    if (byPublished) return byPublished;
    const byUpdated = blogTimestamp(b.updatedAt) - blogTimestamp(a.updatedAt);
    if (byUpdated) return byUpdated;
    return a.title.localeCompare(b.title);
  });
}

function publishedBlogPosts() {
  return sortBlogPostsNewest(
    loadBlogPosts().filter((post) => post.status === 'published')
  );
}

function parseBlogTagsInput(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',');
  const out = [];
  for (const raw of list) {
    const tag = String(raw ?? '').trim();
    if (!tag) continue;
    if (tag.length > 40) throw new ApiError(400, 'Tags must be 40 characters or fewer.');
    if (!out.includes(tag)) out.push(tag);
    if (out.length > 12) throw new ApiError(400, 'Use 12 tags or fewer.');
  }
  return out;
}

function parseBlogToolLinksInput(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\n,]+/);
  const out = [];
  for (const raw of list) {
    const link = String(raw ?? '').trim();
    if (!link) continue;
    const normalized = link.length > 1 ? link.replace(/\/+$/, '') : link;
    if (!BLOG_TOOL_LINKS.has(normalized)) {
      throw new ApiError(
        400,
        `Unknown tool link "${link}". Use one of: ${[...BLOG_TOOL_LINKS.keys()].join(', ')}.`
      );
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  const order = [...BLOG_TOOL_LINKS.keys()];
  out.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return out;
}

// Strict validation for posts coming from the admin panel. Throws ApiError
// with a user-facing message; returns the normalized record ready to store.
function normalizeBlogPostInput(input, existing, allPosts) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError(400, 'Missing post data.');
  }
  const title = String(input.title ?? '').trim();
  if (!title) throw new ApiError(400, 'Title is required.');
  if (title.length > 160) throw new ApiError(400, 'Title is too long (160 characters max).');

  const content = String(input.content ?? '').replace(/\r\n?/g, '\n').trim();
  if (!content) throw new ApiError(400, 'Content is required.');
  if (content.length > 60000) {
    throw new ApiError(400, 'Content is too long (60,000 characters max).');
  }

  let slug = String(input.slug ?? '').trim().toLowerCase();
  if (!slug) slug = slugifyBlogTitle(title);
  if (!slug) {
    throw new ApiError(400, 'Add a slug using lowercase letters, numbers and hyphens.');
  }
  if (!BLOG_SLUG_RE.test(slug)) {
    throw new ApiError(400, 'Slug must use lowercase letters, numbers and single hyphens.');
  }
  if (slug.length > 90) throw new ApiError(400, 'Slug is too long (90 characters max).');
  const conflict = allPosts.find(
    (post) => post.slug === slug && (!existing || post.id !== existing.id)
  );
  if (conflict) {
    throw new ApiError(409, `Another post already uses the slug "${slug}".`);
  }

  const seoTitle = String(input.seoTitle ?? '').trim();
  if (seoTitle.length > 80) {
    throw new ApiError(400, 'SEO title is too long (80 characters max).');
  }
  const author = String(input.author ?? '').trim();
  if (author.length > 80) throw new ApiError(400, 'Author is too long (80 characters max).');
  const category = String(input.category ?? '').trim();
  if (category.length > 60) {
    throw new ApiError(400, 'Category is too long (60 characters max).');
  }

  const rawExcerpt = String(input.excerpt ?? '').trim();
  const rawDescription = String(input.description ?? '').trim();
  if (rawExcerpt.length > 400) {
    throw new ApiError(400, 'Excerpt is too long (400 characters max).');
  }
  if (rawDescription.length > 320) {
    throw new ApiError(400, 'Meta description is too long (320 characters max).');
  }
  const plain = blogPlainText(content);
  if (!rawExcerpt && !rawDescription && !plain) {
    throw new ApiError(400, 'Add an excerpt or some readable content.');
  }
  const excerpt = rawExcerpt || blogTruncate(plain, 200);
  const description =
    rawDescription || (excerpt.length <= 160 ? excerpt : blogTruncate(excerpt, 160));

  let keywords = '';
  if (Array.isArray(input.keywords)) {
    keywords = input.keywords
      .map((item) => String(item ?? '').trim())
      .filter(Boolean)
      .join(', ');
  } else {
    keywords = String(input.keywords ?? '').trim();
  }
  if (keywords.length > 1200) {
    throw new ApiError(400, 'SEO keywords are too long (1,200 characters max).');
  }

  const tags = parseBlogTagsInput(input.tags);
  const toolLinks = parseBlogToolLinksInput(input.toolLinks ?? input.tools);

  const rawFaqs = Array.isArray(input.faqs) ? input.faqs : [];
  const faqs = [];
  for (const raw of rawFaqs) {
    if (!raw || typeof raw !== 'object') continue;
    const q = String(raw.q ?? '').trim();
    const a = String(raw.a ?? '').trim();
    if (!q && !a) continue;
    if (!q || !a) {
      throw new ApiError(400, 'Each FAQ needs both a question and an answer.');
    }
    if (q.length > 240) throw new ApiError(400, 'FAQ questions must be 240 characters or fewer.');
    if (a.length > 1600) throw new ApiError(400, 'FAQ answers must be 1,600 characters or fewer.');
    if (faqs.length >= 12) throw new ApiError(400, 'Use 12 FAQs or fewer.');
    faqs.push({ q, a });
  }

  const today = blogToday();
  const publishedAt = normalizeBlogDate(
    input.publishedAt,
    existing ? existing.publishedAt : today
  );
  const rawUpdatedAt = String(input.updatedAt ?? '').trim();
  // Saving an existing post refreshes its modified date unless the editor
  // picked a different date explicitly.
  const untouchedUpdatedAt =
    existing && (!rawUpdatedAt || rawUpdatedAt === existing.updatedAt);
  let updatedAt = untouchedUpdatedAt
    ? today
    : normalizeBlogDate(rawUpdatedAt, existing ? today : publishedAt || today);
  if (blogTimestamp(updatedAt) < blogTimestamp(publishedAt)) updatedAt = publishedAt;

  return {
    id: existing ? existing.id : '',
    slug,
    title,
    seoTitle,
    description,
    excerpt,
    author: author || 'FastMediaDL Team',
    publishedAt,
    updatedAt,
    category: category || 'Guides',
    tags,
    keywords,
    toolLinks,
    content,
    faqs,
    status: input.status === 'draft' ? 'draft' : 'published',
  };
}

/* --- Safe Markdown subset ------------------------------------------- */
/*
 * Posts are written in a small, predictable Markdown subset. Everything is
 * HTML-escaped before any formatting is applied, so raw HTML in a post is
 * displayed as text, and links are limited to http(s) URLs and root-relative
 * paths (no javascript:, data: or protocol-relative URLs).
 */

function renderBlogInline(raw) {
  const escaped = escapeHtml(String(raw ?? ''));
  return escaped
    .split('`')
    .map((segment, index) => {
      if (index % 2 === 1) {
        return segment ? `<code>${segment}</code>` : '`';
      }
      let text = segment.replace(
        /\[([^\]]+)\]\(([^)\s]+)\)/g,
        (match, label, href) => {
          if (!/^(https?:\/\/|\/(?!\/))[^\s"'<>]*$/i.test(href)) return match;
          const rel = /^https?:\/\//i.test(href) ? ' rel="noopener nofollow"' : '';
          return `<a href="${href}"${rel}>${label}</a>`;
        }
      );
      text = text.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>');
      text = text.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');
      return text;
    })
    .join('');
}

function renderBlogMarkdown(raw) {
  const lines = String(raw ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const blockStart = (line) =>
    /^\s*(#{2,3}\s+|[-*]\s+|\d+\.\s+|>\s?|```)/.test(line);
  const isTableDivider = (line) =>
    /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
  const isTableStart = (index) =>
    index + 1 < lines.length &&
    lines[index].includes('|') &&
    isTableDivider(lines[index + 1]);
  const splitTableRow = (line) => {
    let text = line.trim();
    if (text.startsWith('|')) text = text.slice(1);
    if (text.endsWith('|')) text = text.slice(0, -1);
    return text.split('|').map((cell) => cell.trim());
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (/^\s*```/.test(line)) {
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        code.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = line.match(/^\s*(#{2,3})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderBlogInline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }
    if (isTableStart(i)) {
      const header = splitTableRow(lines[i]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const headHtml = header
        .map((cell) => `<th scope="col">${renderBlogInline(cell)}</th>`)
        .join('');
      const bodyHtml = rows
        .map((row) => {
          const cells = header
            .map((_, col) => `<td>${renderBlogInline(row[col] ?? '')}</td>`)
            .join('');
          return `<tr>${cells}</tr>`;
        })
        .join('\n');
      out.push(
        '<div class="table-wrap"><table>\n' +
          `<thead><tr>${headHtml}</tr></thead>\n` +
          `<tbody>\n${bodyHtml}\n</tbody>\n` +
          '</table></div>'
      );
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote><p>${renderBlogInline(quote.join(' '))}</p></blockquote>`);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ''));
        i += 1;
      }
      out.push(
        `<ul>\n${items.map((item) => `  <li>${renderBlogInline(item)}</li>`).join('\n')}\n</ul>`
      );
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      out.push(
        `<ol>\n${items.map((item) => `  <li>${renderBlogInline(item)}</li>`).join('\n')}\n</ol>`
      );
      continue;
    }
    const paragraph = [line.trim()];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !blockStart(lines[i]) &&
      !isTableStart(i)
    ) {
      paragraph.push(lines[i].trim());
      i += 1;
    }
    out.push(`<p>${renderBlogInline(paragraph.join(' '))}</p>`);
  }
  return out.join('\n');
}

/* --- Blog HTML ------------------------------------------------------- */

async function readBlogTemplate(name) {
  return fsp.readFile(path.join(VIEWS_DIR, name), 'utf8');
}

function fillBlogTemplate(template, values) {
  return String(template).replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match
  );
}

function relatedBlogPosts(post, publishedPosts, limit = 3) {
  const others = publishedPosts.filter(
    (item) => item.id !== post.id && item.slug !== post.slug
  );
  const scoreOf = (item) => {
    let score = 0;
    if (item.category && item.category === post.category) score += 2;
    for (const tag of item.tags) {
      if (post.tags.includes(tag)) score += 1;
    }
    return score;
  };
  return others
    .map((item, index) => ({ item, index, score: scoreOf(item) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((entry) => entry.item);
}

function blogCardHtml(post, locale = 'en') {
  const url = `/blog/${post.slug}`;
  const tags = post.tags
    .slice(0, 3)
    .map((tag) => `<span class="blog-tag">${escapeHtml(tag)}</span>`)
    .join('');
  return (
    '<article class="blog-card">\n' +
    '  <div class="blog-card-meta">' +
    `<span class="blog-cat">${escapeHtml(post.category)}</span>` +
    `<time datetime="${escapeHtml(post.publishedAt)}">${escapeHtml(formatBlogDate(post.publishedAt, locale))}</time>` +
    `<span>${blogReadText(blogReadMinutes(post.content), locale)}</span>` +
    '</div>\n' +
    `  <h2><a href="${url}">${escapeHtml(post.title)}</a></h2>\n` +
    `  <p class="blog-card-excerpt">${escapeHtml(post.excerpt)}</p>\n` +
    '  <div class="blog-card-foot">\n' +
    `    <span class="blog-author">By ${escapeHtml(post.author)}</span>\n` +
    '    <span class="blog-read-more" aria-hidden="true">Read guide <span aria-hidden="true">→</span></span>\n' +
    '  </div>\n' +
    (tags ? `  <div class="blog-card-tags">${tags}</div>\n` : '') +
    '</article>'
  );
}

function renderBlogIndexMain(posts, locale = 'en') {
  const body = posts.length
    ? `<div class="blog-grid">\n${posts.map((post) => blogCardHtml(post, locale)).join('\n')}\n</div>`
    : '<div class="blog-empty">\n  <p>New guides are on the way. In the meantime, try the <a href="/">free social media downloaders</a>.</p>\n</div>';
  return [
    '<section class="blog-hero" aria-labelledby="blog-title">',
    '  <span class="eyebrow">FastMediaDL Blog</span>',
    '  <h1 id="blog-title">Social media download guides, tips and how-tos</h1>',
    '  <p class="blog-hero-sub">Practical, no-nonsense tutorials for saving public videos, photos and audio from TikTok, Instagram, Facebook, Pinterest, Threads, VK, Vimeo, Dailymotion, X and RedNote — free and without an app.</p>',
    '</section>',
    '<section class="blog-list" aria-labelledby="latest-title">',
    '  <div class="section-head">',
    '    <span class="eyebrow">Latest guides</span>',
    '    <h2 id="latest-title">New on the blog</h2>',
    '  </div>',
    `  ${body}`,
    '</section>',
    '<section class="blog-cta" aria-labelledby="blog-cta-title">',
    '  <h2 id="blog-cta-title">Ready to save a video?</h2>',
    '  <p>Every FastMediaDL downloader is free, needs no login and runs right in your browser.</p>',
    '  <div class="blog-cta-links">',
    '    <a class="blog-cta-link" href="/tiktok">TikTok video downloader</a>',
    '    <a class="blog-cta-link" href="/instagram">Instagram downloader</a>',
    '    <a class="blog-cta-link" href="/tiktok-mp3">TikTok MP3 downloader</a>',
    '    <a class="blog-cta-link" href="/">All 10 platforms</a>',
    '  </div>',
    '</section>',
  ].join('\n');
}

function renderBlogPostMain(post, publishedPosts, preview, locale = 'en') {
  const minutes = blogReadMinutes(post.content);
  const updatedHtml =
    post.updatedAt && post.updatedAt !== post.publishedAt
      ? ` <span class="blog-meta-sep" aria-hidden="true">·</span> <span>Updated <time datetime="${escapeHtml(
          post.updatedAt
        )}">${escapeHtml(formatBlogDate(post.updatedAt, locale))}</time></span>`
      : '';
  const lines = [];
  if (preview) {
    lines.push(
      '<div class="blog-preview-note" role="status"><strong>Draft preview.</strong> This post is not published yet — only signed-in admins can see this page. <a href="/ui#blogAdmin">Back to the blog editor</a></div>'
    );
  }
  lines.push(
    '<nav class="breadcrumbs" aria-label="Breadcrumb">',
    '  <ol>',
    '    <li><a href="/">Home</a></li>',
    '    <li><a href="/blog">Blog</a></li>',
    `    <li aria-current="page">${escapeHtml(post.title)}</li>`,
    '  </ol>',
    '</nav>',
    '<article class="prose blog-article">',
    '  <header class="blog-header">',
    `    <span class="eyebrow">${escapeHtml(post.category)}</span>`,
    `    <h1>${escapeHtml(post.title)}</h1>`,
    '    <p class="blog-meta">',
    `      <span>By <span class="blog-author">${escapeHtml(post.author)}</span></span>`,
    '      <span class="blog-meta-sep" aria-hidden="true">·</span>',
    `      <span>Published <time datetime="${escapeHtml(
      post.publishedAt
    )}">${escapeHtml(formatBlogDate(post.publishedAt, locale))}</time></span>${updatedHtml}`,
    '      <span class="blog-meta-sep" aria-hidden="true">·</span>',
    `      <span>${blogReadText(minutes, locale)}</span>`,
    '    </p>',
    `    <p class="blog-lede">${escapeHtml(post.excerpt)}</p>`,
    '  </header>',
    '  <div class="blog-content">',
    renderBlogMarkdown(post.content),
    '  </div>'
  );
  if (post.toolLinks.length) {
    const links = post.toolLinks
      .map(
        (link) =>
          `      <a class="blog-tool-link" href="${escapeHtml(link)}">${escapeHtml(
            BLOG_TOOL_LINKS.get(link)
          )}</a>`
      )
      .join('\n');
    lines.push(
      '  <aside class="blog-tools-box" aria-labelledby="post-tools-title">',
      '    <h2 id="post-tools-title">Save it with FastMediaDL</h2>',
      '    <p>Free, no login, no app — paste a public link and download it right in your browser.</p>',
      '    <div class="blog-tools-links">',
      links,
      '    </div>',
      '  </aside>'
    );
  }
  if (post.tags.length) {
    lines.push(
      '  <div class="blog-tags" aria-label="Tags">',
      ...post.tags.map((tag) => `    <span class="blog-tag">${escapeHtml(tag)}</span>`),
      '  </div>'
    );
  }
  if (post.faqs.length) {
    lines.push(
      '  <section class="blog-faq" aria-labelledby="post-faq-title">',
      '    <h2 id="post-faq-title">Frequently asked questions</h2>',
      ...post.faqs.map(
        (faq) =>
          `    <details>\n      <summary>${escapeHtml(faq.q)}</summary>\n      <p>${escapeHtml(
            faq.a
          )}</p>\n    </details>`
      ),
      '  </section>'
    );
  }
  const related = relatedBlogPosts(post, publishedPosts);
  if (related.length) {
    lines.push(
      '  <aside class="blog-related" aria-labelledby="related-title">',
      '    <h2 id="related-title">More guides</h2>',
      '    <ul class="blog-related-list">',
      ...related.map(
        (item) =>
          `      <li><a href="/blog/${escapeHtml(item.slug)}">${escapeHtml(
            item.title
          )}</a><span class="blog-related-meta">${escapeHtml(
            item.category
          )} · ${blogReadText(blogReadMinutes(item.content), locale)}</span></li>`
      ),
      '    </ul>',
      '  </aside>'
    );
  }
  const safetySlug = 'are-social-media-video-downloaders-safe-and-legal';
  const hasSafety =
    post.slug === safetySlug || publishedPosts.some((item) => item.slug === safetySlug);
  const safetyLink = hasSafety
    ? `<a href="/blog/${safetySlug}">plain-English guide to downloader safety and copyright</a>`
    : '<a href="/terms">terms of use</a>';
  lines.push(
    '  <div class="note-box">',
    `    <p><strong>A quick reminder:</strong> downloaded videos, photos and audio are for personal, offline use. Credit creators, ask before republishing and read our ${safetyLink}.</p>`,
    '  </div>',
    '</article>'
  );
  return lines.join('\n');
}

// SEO metadata for /blog and /blog/:slug, consumed by buildHeadExtras.
function blogSeoContext(pathname) {
  if (pathname === '/blog') {
    return {
      keywords: BLOG_INDEX_KEYWORDS,
      breadcrumbs: [
        { name: 'Home', path: '/' },
        { name: 'Blog', path: '/blog' },
      ],
    };
  }
  if (!pathname.startsWith('/blog/')) return null;
  const slug = pathname.slice('/blog/'.length);
  if (!BLOG_SLUG_RE.test(slug)) return null;
  const post = loadBlogPosts().find((item) => item.slug === slug) || null;
  if (!post) return null;
  const keywords =
    post.keywords ||
    [...new Set([post.category, ...post.tags].filter(Boolean))].join(', ');
  return {
    keywords,
    post,
    breadcrumbs: [
      { name: 'Home', path: '/' },
      { name: 'Blog', path: '/blog' },
      { name: blogTruncate(post.title, 110), path: `/blog/${post.slug}` },
    ],
  };
}

function buildBlogFeed(origin, locale = 'en') {
  const meta = localeMeta(locale);
  const t = (value) => localeText(locale, value);
  const posts = publishedBlogPosts();
  const items = posts
    .map((post) => {
      const url = `${origin}${localizedPath(locale, `/blog/${post.slug}`)}`;
      const published = new Date(`${post.publishedAt}T00:00:00Z`);
      const pubDate = Number.isNaN(published.getTime()) ? '' : published.toUTCString();
      return (
        '    <item>\n' +
        `      <title>${escapeXml(t(post.title))}</title>\n` +
        `      <link>${escapeXml(url)}</link>\n` +
        `      <guid isPermaLink="true">${escapeXml(url)}</guid>\n` +
        (pubDate ? `      <pubDate>${escapeXml(pubDate)}</pubDate>\n` : '') +
        `      <category>${escapeXml(t(post.category))}</category>\n` +
        `      <description>${escapeXml(t(post.description || post.excerpt))}</description>\n` +
        '    </item>'
      );
    })
    .join('\n');
  const blogPath = localizedPath(locale, '/blog');
  const feedPath = localizedPath(locale, '/blog/feed.xml');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n' +
    '  <channel>\n' +
    `    <title>${escapeXml(t('FastMediaDL Blog'))}</title>\n` +
    `    <link>${escapeXml(origin + blogPath)}</link>\n` +
    `    <atom:link href="${escapeXml(origin + feedPath)}" rel="self" type="application/rss+xml"/>\n` +
    `    <description>${escapeXml(t(BLOG_FEED_DESCRIPTION))}</description>\n` +
    `    <language>${escapeXml(meta.lang)}</language>\n` +
    (items ? items + '\n' : '') +
    '  </channel>\n' +
    '</rss>\n'
  );
}

async function sendBlogHtml(req, res, status, html, requestUrl, cache) {
  setSecurityHeaders(res);
  const injected = injectSiteHtml(html, req, requestUrl);
  const body = Buffer.from(localizeHtml(injected, req, requestUrl), 'utf8');
  sendCompressed(res, req, status, 'text/html; charset=utf-8', body, cache, {
    Vary: 'Host, Accept-Encoding',
  });
}

async function renderBlogIndexPage(req, res, requestUrl) {
  const origin = requestOrigin(req);
  const locale = getLocaleInfo(requestUrl).locale;
  const posts = publishedBlogPosts();
  const template = await readBlogTemplate('blog.html');
  const html = fillBlogTemplate(template, {
    TITLE: escapeHtml(BLOG_INDEX_TITLE),
    DESCRIPTION: escapeHtml(BLOG_INDEX_DESCRIPTION),
    ROBOTS: 'index, follow, max-image-preview:large, max-snippet:-1',
    CANONICAL: escapeHtml(`${origin}${localizedPath(locale, '/blog')}`),
    OG_TITLE: escapeHtml(BLOG_INDEX_TITLE),
    OG_DESCRIPTION: escapeHtml(BLOG_INDEX_DESCRIPTION),
    ORIGIN: escapeHtml(origin),
    MAIN: renderBlogIndexMain(posts, locale),
  });
  return sendBlogHtml(req, res, 200, html, requestUrl, 'no-cache');
}

async function renderBlogPostPage(req, res, requestUrl, slug) {
  const origin = requestOrigin(req);
  const locale = getLocaleInfo(requestUrl).locale;
  const post = loadBlogPosts().find((item) => item.slug === slug) || null;
  if (!post) return notFound(res, req, requestUrl.pathname);
  const preview = post.status !== 'published';
  if (preview) {
    const canPreview =
      requestUrl.searchParams.get('preview') === '1' && adminSessionValid(req);
    if (!canPreview) return notFound(res, req, requestUrl.pathname);
  }
  const published = publishedBlogPosts();
  const baseTitle = post.seoTitle || post.title;
  const hasBrand = /\s[|\-–—·]\s*FastMediaDL$/i.test(baseTitle);
  const localizedBaseTitle = localeText(locale, baseTitle);
  const pageTitle =
    hasBrand || baseTitle.length + 14 > 70
      ? localizedBaseTitle
      : `${localizedBaseTitle} | FastMediaDL`;
  const description = localeText(locale, post.description || post.excerpt);
  const canonical = `${origin}${localizedPath(locale, `/blog/${post.slug}`)}`;
  const articleMeta = [
    `  <meta property="article:published_time" content="${escapeHtml(post.publishedAt)}">`,
    `  <meta property="article:modified_time" content="${escapeHtml(post.updatedAt)}">`,
    `  <meta property="article:section" content="${escapeHtml(localeText(locale, post.category))}">`,
    ...post.tags
      .slice(0, 8)
      .map((tag) => `  <meta property="article:tag" content="${escapeHtml(localeText(locale, tag))}">`),
  ].join('\n');
  const template = await readBlogTemplate('blog-post.html');
  const html = fillBlogTemplate(template, {
    TITLE: escapeHtml(pageTitle),
    DESCRIPTION: escapeHtml(description),
    ROBOTS: preview
      ? 'noindex, nofollow'
      : 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1',
    AUTHOR: escapeHtml(localeText(locale, post.author)),
    CANONICAL: escapeHtml(canonical),
    OG_TITLE: escapeHtml(pageTitle),
    OG_DESCRIPTION: escapeHtml(description),
    ORIGIN: escapeHtml(origin),
    ARTICLE_META: articleMeta,
    MAIN: renderBlogPostMain(post, published, preview, locale),
  });
  return sendBlogHtml(req, res, 200, html, requestUrl, preview ? 'no-store' : 'no-cache');
}

async function handleBlogRequest(req, res, requestUrl) {
  const { locale, basePath } = getLocaleInfo(requestUrl);
  const pathname = basePath;
  if (pathname === '/blog/feed.xml') {
    setSecurityHeaders(res);
    return sendText(
      res,
      req,
      200,
      'application/rss+xml; charset=utf-8',
      buildBlogFeed(requestOrigin(req), locale),
      'public, max-age=3600'
    );
  }
  if (pathname === '/blog' || pathname === '/blog/') {
    return renderBlogIndexPage(req, res, requestUrl);
  }
  const match = pathname.match(/^\/blog\/([^/]+)$/);
  if (match) {
    let slug = '';
    try {
      slug = decodeURIComponent(match[1]);
    } catch {
      slug = '';
    }
    if (BLOG_SLUG_RE.test(slug)) {
      return renderBlogPostPage(req, res, requestUrl, slug);
    }
  }
  return notFound(res, req, pathname);
}

/* --- Blog admin API -------------------------------------------------- */

function handleAdminPostsList(req, res) {
  if (!requireAdminSession(req, res)) return;
  const posts = sortBlogPostsNewest(loadBlogPosts());
  const usingSeed =
    !blogFallbackPosts && !fs.existsSync(blogDataPath());
  return sendJson(res, req, 200, { ok: true, posts, usingSeed });
}

async function handleAdminPostSave(req, res) {
  if (!adminOriginOk(req)) {
    return sendJson(res, req, 403, {
      ok: false,
      error: 'Blocked cross-origin admin request.',
    });
  }
  if (!requireAdminSession(req, res)) return;
  const body = await readJsonBody(req, 256 * 1024);
  const input =
    body && typeof body.post === 'object' && body.post ? body.post : body;
  const posts = loadBlogPosts();
  const rawId = String((input && input.id) || '').trim();
  const existingIndex = rawId
    ? posts.findIndex((post) => post.id === rawId)
    : -1;
  if (rawId && existingIndex === -1) {
    return sendJson(res, req, 404, {
      ok: false,
      error: 'Post not found. It may have been deleted.',
    });
  }
  const existing = existingIndex >= 0 ? posts[existingIndex] : null;
  const post = normalizeBlogPostInput(input, existing, posts);
  if (!existing) {
    post.id = `post-${Date.now().toString(36)}-${crypto
      .randomBytes(3)
      .toString('hex')}`;
    while (posts.some((item) => item.id === post.id)) {
      post.id = `post-${Date.now().toString(36)}-${crypto
        .randomBytes(5)
        .toString('hex')}`;
    }
  }
  const next = [...posts];
  if (existing) next[existingIndex] = post;
  else next.push(post);
  const result = storeBlogPosts(next);
  console.log(`[admin] blog post saved: ${post.slug} (${post.status})`);
  return sendJson(res, req, 200, {
    ok: true,
    post,
    persisted: result.persisted,
  });
}

async function handleAdminPostDelete(req, res) {
  if (!adminOriginOk(req)) {
    return sendJson(res, req, 403, {
      ok: false,
      error: 'Blocked cross-origin admin request.',
    });
  }
  if (!requireAdminSession(req, res)) return;
  const body = await readJsonBody(req);
  const id = String((body && body.id) || '').trim();
  if (!id) {
    return sendJson(res, req, 400, { ok: false, error: 'Missing post id.' });
  }
  const posts = loadBlogPosts();
  const index = posts.findIndex((post) => post.id === id);
  if (index === -1) {
    return sendJson(res, req, 404, { ok: false, error: 'Post not found.' });
  }
  const [removed] = posts.splice(index, 1);
  storeBlogPosts(posts);
  console.log(`[admin] blog post deleted: ${removed.slug}`);
  return sendJson(res, req, 200, { ok: true, deleted: id });
}

const SEO_PAGES = {
  '/': {
    keywords:
      'free social media video downloader, social media video downloader, free social media downloader, all in one social media downloader, all social media downloader, social media downloader online, free online video downloader, online video downloader, video downloader without watermark, video downloader no watermark, photo downloader, download social media videos, tiktok video downloader, instagram video downloader, facebook video downloader, pinterest video downloader, threads video downloader, vk video downloader, vimeo video downloader, dailymotion video downloader, twitter video downloader, rednote video downloader, xiaohongshu downloader',
    breadcrumb: null,
    howTo: {
      name: 'How to download videos and photos from social media',
      description:
        'Save public videos, photos and audio from TikTok, Instagram, Facebook, Pinterest, Threads, VK, Vimeo, Dailymotion, X or RedNote with FastMediaDL.',
      steps: [
        ['Copy the link', 'In the app, tap Share then Copy link. Any public video or photo post works.'],
        ['Paste it above', 'Drop the link in the box — the platform is detected automatically and a preview appears.'],
        ['Save it', 'Hit download and the file lands in your Downloads folder — no account, no app, no extra steps.'],
      ],
    },
  },
  '/tiktok': {
    keywords:
      'tiktok video downloader, tiktok downloader, tiktok downloader without watermark, download tiktok video without watermark, tiktok video downloader no watermark, tiktok downloader free online, tiktok downloader hd, tiktok video download, tiktok mp4 download, tiktok downloader online, save tiktok video, tiktok video saver, tik tok downloader, download tiktok videos, tiktok audio download, tiktok mp3 download, tiktok sound downloader, tiktok photo downloader',
    breadcrumb: 'TikTok Downloader',
    howTo: {
      name: 'How to download TikTok videos without a watermark',
      description:
        'Save a public TikTok video as a clean HD MP4 with FastMediaDL — no login, no app, no watermark.',
      steps: [
        ['Copy the link', 'In TikTok, tap Share then Copy link. Any public video or photo post works.'],
        ['Paste it above', 'Drop the link in the box. We’ll find the clean stream and show you a preview.'],
        ['Save it', 'Hit download and the MP4 lands in your Downloads folder — no logo, no extra steps.'],
      ],
    },
  },
  '/tiktok-mp3': {
    keywords:
      'tiktok mp3 downloader, tiktok to mp3, tiktok to mp3 converter, convert tiktok to mp3, convert tiktok video to mp3, tiktok mp3 download, tiktok mp3 converter, tiktok mp3 downloader online, tiktok sound downloader, tiktok audio download, download tiktok mp3, tiktok music download, save tiktok audio, tiktok mp3 download without watermark, tik tok mp3 downloader',
    breadcrumb: 'TikTok MP3 Downloader',
    howTo: {
      name: 'How to convert TikTok videos to MP3',
      description:
        'Convert a public TikTok video to a real MP3 file with FastMediaDL — free, no login, no app.',
      steps: [
        ['Copy the TikTok link', 'In TikTok, tap Share then Copy link on any public video.'],
        ['Paste it above', 'FastMediaDL fetches the video and its audio stream, then shows a preview with a Download MP3 button.'],
        ['Tap Download MP3', 'The MP3 is converted on the server and lands in your Downloads folder. You can still save the full MP4 video too.'],
      ],
    },
  },
  '/pinterest': {
    keywords:
      'pinterest downloader, pinterest video downloader, pinterest video downloader hd, pinterest downloader online, pinterest downloader free, pinterest video downloader online, pinterest image downloader, pinterest photo downloader, high quality pinterest image downloader, pinterest pin downloader, pinterest carousel downloader, download pinterest video, save pinterest video, pinterest mp4 download',
    breadcrumb: 'Pinterest Downloader',
    howTo: {
      name: 'How to download Pinterest videos and images',
      description:
        'Save public Pinterest video pins and images in their original quality with FastMediaDL — no login needed.',
      steps: [
        ['Copy the link', 'In Pinterest, tap Share then Copy link. Any public pin works.'],
        ['Paste it above', "Drop the link in the box. We'll find the media and show you a preview."],
        ['Save it', "Hit download and the file lands in your Downloads folder — no logo, no extra steps."],
      ],
    },
  },
  '/facebook': {
    keywords:
      'facebook video downloader, facebook video downloader online, facebook video downloader online without watermark, facebook video downloader free, facebook video downloader hd, facebook reels downloader, facebook reels downloader without watermark, download facebook reel, download facebook video, fb video downloader, fb.watch downloader, save facebook video, facebook video download, facebook mp4 download',
    breadcrumb: 'Facebook Downloader',
    howTo: {
      name: 'How to download Facebook videos and reels',
      description:
        'Save public Facebook videos and Reels as MP4 with FastMediaDL — no login, no watermark added.',
      steps: [
        ['Copy the link', 'In Facebook, tap Share then Copy link. Any public video or reel works.'],
        ['Paste it above', "Drop the link in the box. We'll find the MP4 and show you a preview."],
        ['Save it', "Hit download and the file lands in your Downloads folder — no login, no extra steps."],
      ],
    },
  },
  '/threads': {
    keywords:
      'threads downloader, threads video downloader, threads video downloader without watermark, threads video downloader online, threads video download, threads photo downloader, threads image downloader, threads carousel download, download threads video, save threads video, threads post downloader',
    breadcrumb: 'Threads Downloader',
    howTo: {
      name: 'How to download Threads videos and photos',
      description:
        'Save public Threads videos, photos and carousels with FastMediaDL — no login or cookies needed.',
      steps: [
        ['Copy the link', 'In Threads, tap Share then Copy link. Any public video, photo or carousel works.'],
        ['Paste it above', "Drop the link in the box. We'll find the media and show you a preview."],
        ['Save it', "Hit download and the file lands in your Downloads folder — no login, no extra steps."],
      ],
    },
  },
  '/instagram': {
    keywords:
      'instagram downloader, instagram video downloader, instagram video downloader without watermark, instagram downloader without watermark, instagram reels downloader, instagram reels video downloader, instagram reels downloader without watermark, download instagram reels, instagram photo downloader, instagram photo downloader full resolution, instagram image downloader, instagram carousel download, save instagram video, download instagram video online, instagram downloader online, ig downloader',
    breadcrumb: 'Instagram Downloader',
    howTo: {
      name: 'How to download Instagram reels, videos and photos',
      description:
        'Save public Instagram reels, videos, photos and carousels with FastMediaDL — no login or cookies needed.',
      steps: [
        ['Copy the link', 'In Instagram, tap Share then Copy link. Any public post, reel or carousel works.'],
        ['Paste it above', "Drop the link in the box. We'll find the media and show you a preview."],
        ['Save it', "Hit download and the file lands in your Downloads folder — no cookies, no extra steps."],
      ],
    },
  },
  '/vk': {
    keywords:
      'vk video downloader, vk downloader, vk video downloader online, vk video downloader hd, vk video downloader free, vk video downloader mp4, vkvideo downloader, download vk video, save vk video, vk clip downloader, vk video download, vk video download free',
    breadcrumb: 'VK Video Downloader',
    howTo: {
      name: 'How to download VK videos in MP4',
      description:
        'Save public VK and VK Video links in the best available MP4 quality with FastMediaDL — no login needed.',
      steps: [
        ['Copy the link', 'Open the VK video and tap Share then Copy link. Make sure the video is public.'],
        ['Paste it above', "Drop the link in the box. We'll read the public page and show you a preview."],
        ['Save it', "Hit download and the MP4 lands in your Downloads folder — no login, no extra steps."],
      ],
    },
  },
  '/vimeo': {
    keywords:
      'vimeo video downloader, vimeo downloader, vimeo video downloader online, vimeo video downloader free, vimeo video downloader 4k, vimeo 4k downloader, vimeo video download hd, vimeo mp4 download, vimeo hd downloader, player.vimeo.com downloader, save vimeo video, download vimeo video',
    breadcrumb: 'Vimeo Video Downloader',
    howTo: {
      name: 'How to download Vimeo videos in HD or 4K',
      description:
        'Save public or unlisted Vimeo videos as MP4, up to 4K when available, with FastMediaDL — no login needed.',
      steps: [
        ['Copy the link', 'Open the Vimeo video and use Share to copy its link. For unlisted videos, keep the h= part.'],
        ['Paste it above', "Drop the link in the box. We'll read the video metadata and show a preview."],
        ['Save it', "Hit download and the MP4 lands in your Downloads folder — no login, no extra steps."],
      ],
    },
  },
  '/dailymotion': {
    keywords:
      'dailymotion video downloader, dailymotion downloader, dailymotion downloader online, dailymotion video downloader hd, dailymotion downloader mp4, dailymotion downloader free, dailymotion video download, download dailymotion video, save dailymotion video, dai.ly downloader',
    breadcrumb: 'Dailymotion Video Downloader',
    howTo: {
      name: 'How to download Dailymotion videos in HD',
      description:
        'Save public Dailymotion videos as MP4 with audio using FastMediaDL — no login needed.',
      steps: [
        ['Copy the link', 'Open the Dailymotion video and use Share to copy its link. Make sure the video is public.'],
        ['Paste it above', "Drop the link in the box. We'll read the public metadata and prepare the stream."],
        ['Save it', "Hit download and the assembled MP4 streams to your Downloads folder — audio included."],
      ],
    },
  },
  '/x': {
    keywords:
      'x video downloader, twitter video downloader, x video downloader online, x video downloader hd, twitter video downloader hd, twitter video downloader online, twitter video downloader free, twitter video download, x photo downloader, twitter gif downloader, x gif downloader, download x video, download twitter video, save twitter video, x mp4 download',
    breadcrumb: 'X Video Downloader',
    howTo: {
      name: 'How to download X (Twitter) videos, GIFs and photos',
      description:
        'Save public X (Twitter) videos, GIFs and photos with FastMediaDL — no login or cookies needed.',
      steps: [
        ['Copy the link', 'Open the X post and use Share → Copy link, or copy the URL from the address bar.'],
        ['Paste it above', "Drop the link in the box. We'll read the public post metadata and prepare the media."],
        ['Save it', 'Hit download to save the MP4, or tap any tile in a photo gallery to save that image.'],
      ],
    },
  },
  '/rednote': {
    keywords:
      'rednote downloader, xiaohongshu downloader, rednote video downloader, xiaohongshu video downloader, rednote photo downloader, xiaohongshu image downloader, rednote gallery downloader, rednote video download, xiaohongshu downloader online, rednote downloader online, xhslink downloader, rednote mp4 download, save rednote video, download rednote video',
    breadcrumb: 'RedNote Downloader',
    howTo: {
      name: 'How to download RedNote (Xiaohongshu) videos and photos',
      description:
        'Save public RedNote (Xiaohongshu) videos, MP3 audio and photo galleries with FastMediaDL — no login needed.',
      steps: [
        ['Copy the link', 'Open the RedNote note and tap Share → Copy link, or copy the page URL from a browser.'],
        ['Paste it above', "Drop the note or xhslink link in the box. Share links are expanded automatically."],
        ['Save it', 'Hit download to save the MP4, the MP3, or tap any photo tile to save that image.'],
      ],
    },
  },
  '/about': {
    keywords:
      'fastmediadl, about fastmediadl, no login media downloader, free social media downloader, free social media video downloader',
    breadcrumb: 'About',
  },
  '/contact': {
    keywords: 'contact fastmediadl, fastmediadl support, copyright contact',
    breadcrumb: 'Contact',
  },
  '/privacy': {
    keywords: 'fastmediadl privacy policy, cookie policy, data protection',
    breadcrumb: 'Privacy Policy',
  },
  '/terms': {
    keywords: 'fastmediadl terms of use, terms and conditions',
    breadcrumb: 'Terms of Use',
  },
  '/dmca': {
    keywords: 'fastmediadl dmca, copyright policy, takedown notice',
    breadcrumb: 'DMCA & Copyright Policy',
  },
};

function normalizeSeoPath(pathname) {
  let value = String(pathname || '/').toLowerCase();
  if (value === '/index.html') value = '/';
  value = value.replace(/\/+$/, '') || '/';
  return value;
}

function jsonLdScript(data) {
  return (
    '<script type="application/ld+json">' +
    JSON.stringify(data).replace(/</g, '\\u003c') +
    '</script>'
  );
}

function buildHeadExtras(req, requestUrl, localeOverride) {
  const origin = requestOrigin(req);
  const localeInfo = getLocaleInfo(
    requestUrl || (req && req.url ? new URL(req.url, 'http://localhost') : null),
    localeOverride
  );
  const locale = localeInfo.locale;
  const meta = localeInfo.meta;
  const t = (value) => localeText(locale, value);
  const pathname = normalizeSeoPath(localeInfo.basePath);
  const blogSeo = blogSeoContext(pathname);
  const page = blogSeo || SEO_PAGES[pathname] || SEO_PAGES['/'];
  const parts = [];

  if (pathname !== '/404' && page.keywords) {
    parts.push(`<meta name="keywords" content="${escapeHtml(t(page.keywords))}">`);
  }

  parts.push(
    '<meta name="application-name" content="FastMediaDL">',
    '<meta name="apple-mobile-web-app-title" content="FastMediaDL">',
    '<meta name="color-scheme" content="light">',
    '<meta name="format-detection" content="telephone=no">'
  );
  // The 404 page has no addressable language alternate; keep hreflang on
  // real pages only.
  if (pathname !== '/404') {
    for (const option of ALL_LOCALES) {
      parts.push(
        `<link rel="alternate" hreflang="${option.lang}" href="${escapeHtml(origin + localizedPath(option.code, pathname))}">`
      );
    }
    parts.push(
      `<link rel="alternate" hreflang="x-default" href="${escapeHtml(origin + pathname)}">`
    );
  }
  parts.push(
    `<link rel="sitemap" type="application/xml" href="${escapeHtml(origin + '/sitemap.xml')}">`,
    '<meta property="og:image:type" content="image/png">',
    `<meta property="og:image:secure_url" content="${escapeHtml(origin + '/og-image.png')}">`,
    `<meta name="twitter:image:alt" content="${escapeHtml(t('FastMediaDL — free downloaders for TikTok, Instagram, Facebook, Pinterest, Threads, VK, Vimeo, Dailymotion, X and RedNote'))}">`,
    '<link rel="apple-touch-icon" sizes="512x512" href="/logo-512.png?v=3">',
    '<link rel="icon" type="image/png" sizes="512x512" href="/logo-512.png?v=3">',
    jsonLdScript({
      '@context': 'https://schema.org',
      '@type': 'Organization',
      '@id': `${origin}/#organization`,
      name: 'FastMediaDL',
      alternateName: 'Fast Media DL',
      slogan: t('Fast, free social media downloader'),
      url: `${origin}/`,
      logo: `${origin}/logo-512.png`,
      description: t(
        'Free, no-login downloaders for TikTok, Instagram, Facebook, Pinterest, Threads, VK, Vimeo, Dailymotion, X and RedNote media.'
      ),
      email: CONTACT_EMAIL,
      contactPoint: {
        '@type': 'ContactPoint',
        contactType: 'customer support',
        email: CONTACT_EMAIL,
        url: `${origin}${localizedPath(locale, '/contact')}`,
      },
    })
  );

  if (pathname !== '/') {
    parts.push(
      jsonLdScript({
        '@context': 'https://schema.org',
        '@type': 'WebSite',
        '@id': `${origin}/#website`,
        name: 'FastMediaDL',
        alternateName: 'Fast Media DL',
        url: `${origin}/`,
        description: t(
          'Free, no-login downloaders for TikTok, Instagram, Facebook, Pinterest, Threads, VK, Vimeo, Dailymotion, X and RedNote media.'
        ),
        inLanguage: meta.lang,
        publisher: { '@id': `${origin}/#organization` },
      })
    );
  }

  if (Array.isArray(page.breadcrumbs) && page.breadcrumbs.length > 1) {
    parts.push(
      jsonLdScript({
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: page.breadcrumbs.map((crumb, index) => ({
          '@type': 'ListItem',
          position: index + 1,
          name: t(crumb.name),
          item: `${origin}${localizedPath(locale, crumb.path)}`,
        })),
      })
    );
  } else if (page.breadcrumb) {
    parts.push(
      jsonLdScript({
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [
          {
            '@type': 'ListItem',
            position: 1,
            name: t('Home'),
            item: `${origin}${localizedPath(locale, '/')}`,
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: t(page.breadcrumb),
            item: `${origin}${localizedPath(locale, pathname)}`,
          },
        ],
      })
    );
  }

  // HowTo markup mirrors the three visible steps on the home and tool pages.
  if (pathname !== '/404' && page.howTo) {
    parts.push(
      jsonLdScript({
        '@context': 'https://schema.org',
        '@type': 'HowTo',
        name: t(page.howTo.name),
        description: t(page.howTo.description),
        step: page.howTo.steps.map(([name, text], index) => ({
          '@type': 'HowToStep',
          position: index + 1,
          name: t(name),
          text: t(text),
        })),
        tool: [{ '@type': 'HowToTool', name: t('Web browser') }],
        publisher: { '@id': `${origin}/#organization` },
      })
    );
  }

  // The homepage lists all ten platform downloaders in canonical order.
  if (pathname === '/') {
    const tools = [
      ['TikTok video downloader', '/tiktok'],
      ['Instagram downloader', '/instagram'],
      ['Facebook video downloader', '/facebook'],
      ['Pinterest video downloader', '/pinterest'],
      ['Threads video downloader', '/threads'],
      ['VK video downloader', '/vk'],
      ['Vimeo video downloader', '/vimeo'],
      ['Dailymotion video downloader', '/dailymotion'],
      ['X (Twitter) video downloader', '/x'],
      ['RedNote (Xiaohongshu) downloader', '/rednote'],
    ];
    parts.push(
      jsonLdScript({
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        name: t('Free social media downloaders on FastMediaDL'),
        numberOfItems: tools.length,
        itemListOrder: 'https://schema.org/ItemListOrderAscending',
        itemListElement: tools.map(([name, path], index) => ({
          '@type': 'ListItem',
          position: index + 1,
          name: t(name),
          url: `${origin}${localizedPath(locale, path)}`,
        })),
      })
    );
  }

  // Blog index and blog posts: BlogPosting, FAQPage, Blog and ItemList
  // markup that mirrors the visible content of each rendered page.
  if (blogSeo && blogSeo.post) {
    const post = blogSeo.post;
    const canonicalUrl = `${origin}${localizedPath(locale, `/blog/${post.slug}`)}`;
    parts.push(
      jsonLdScript({
        '@context': 'https://schema.org',
        '@type': 'BlogPosting',
        '@id': `${canonicalUrl}#article`,
        headline: blogTruncate(t(post.title), 110),
        description: t(post.description || post.excerpt),
        url: canonicalUrl,
        mainEntityOfPage: { '@type': 'WebPage', '@id': canonicalUrl },
        datePublished: post.publishedAt,
        dateModified: post.updatedAt || post.publishedAt,
        inLanguage: meta.lang,
        author: { '@type': 'Organization', name: t(post.author) },
        publisher: { '@id': `${origin}/#organization` },
        image: [`${origin}/og-image.png`],
        articleSection: t(post.category),
        keywords: t(post.keywords || [post.category, ...post.tags].join(', ')),
        wordCount: blogWordCount(post.content),
        timeRequired: `PT${blogReadMinutes(post.content)}M`,
      })
    );
    if (post.faqs.length) {
      parts.push(
        jsonLdScript({
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: post.faqs.map((faq) => ({
            '@type': 'Question',
            name: t(faq.q),
            acceptedAnswer: { '@type': 'Answer', text: t(faq.a) },
          })),
        })
      );
    }
  } else if (pathname === '/blog') {
    const posts = publishedBlogPosts();
    const blogLd = {
      '@context': 'https://schema.org',
      '@type': 'Blog',
      '@id': `${origin}${localizedPath(locale, '/blog')}#blog`,
      name: t('FastMediaDL Blog'),
      description: t(BLOG_INDEX_DESCRIPTION),
      url: `${origin}${localizedPath(locale, '/blog')}`,
      inLanguage: meta.lang,
      publisher: { '@id': `${origin}/#organization` },
    };
    if (posts.length) {
      blogLd.blogPost = posts.slice(0, 20).map((post) => ({
        '@type': 'BlogPosting',
        headline: blogTruncate(t(post.title), 110),
        description: t(post.description || post.excerpt),
        url: `${origin}${localizedPath(locale, `/blog/${post.slug}`)}`,
        datePublished: post.publishedAt,
        dateModified: post.updatedAt || post.publishedAt,
        author: { '@type': 'Organization', name: t(post.author) },
      }));
    }
    parts.push(jsonLdScript(blogLd));
    if (posts.length) {
      parts.push(
        jsonLdScript({
          '@context': 'https://schema.org',
          '@type': 'ItemList',
          name: t('FastMediaDL blog guides'),
          numberOfItems: posts.length,
          itemListOrder: 'https://schema.org/ItemListOrderDescending',
          itemListElement: posts.map((post, index) => ({
            '@type': 'ListItem',
            position: index + 1,
            name: t(post.title),
            url: `${origin}${localizedPath(locale, `/blog/${post.slug}`)}`,
          })),
        })
      );
    }
  }

  if (GOOGLE_SITE_VERIFICATION) {
    for (const token of GOOGLE_SITE_VERIFICATION.split(',').map((item) => item.trim())) {
      if (token) {
        parts.push(
          `<meta name="google-site-verification" content="${escapeHtml(token)}">`
        );
      }
    }
  }

  if (ADSENSE_CLIENT) {
    parts.push(
      `<meta name="google-adsense-account" content="${escapeHtml(ADSENSE_CLIENT)}">`,
      '<link rel="preconnect" href="https://pagead2.googlesyndication.com" crossorigin>',
      // Must run (not defer/async) before the async AdSense tag so Consent
      // Mode v2 defaults are set to denied before any Google script loads.
      '<script src="/consent.js"></script>',
      `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(
        ADSENSE_CLIENT
      )}" crossorigin="anonymous"></script>`
    );
  }

  return parts.join('\n  ');
}

const COOKIE_BANNER_STRINGS = {
  en: {
    aria: 'Cookie and advertising notice',
    before: 'FastMediaDL stores your recent links on your device. When ads are enabled, Google and its partners may use cookies to personalise ads. Read our ',
    link: 'Privacy Policy',
    after: '.',
    decline: 'Decline',
    accept: 'Accept',
  },
  es: {
    aria: 'Aviso de cookies y publicidad',
    before: 'FastMediaDL guarda tus enlaces recientes en tu dispositivo. Cuando los anuncios están activados, Google y sus socios pueden usar cookies para personalizar los anuncios. Lee nuestra ',
    link: 'Política de privacidad',
    after: '.',
    decline: 'Rechazar',
    accept: 'Aceptar',
  },
  zh: {
    aria: 'Cookie 与广告通知',
    before: 'FastMediaDL 会在您的设备上保存您最近使用的链接。启用广告后，Google 及其合作伙伴可能会使用 Cookie 来个性化广告。请阅读我们的',
    link: '隐私政策',
    after: '。',
    decline: '拒绝',
    accept: '接受',
  },
  hi: {
    aria: 'कुकी और विज्ञापन सूचना',
    before: 'FastMediaDL आपकी हाल की लिंक आपके डिवाइस पर सेव करता है। विज्ञापन चालू होने पर, Google और उसके साझेदार विज्ञापनों को व्यक्तिगत बनाने के लिए कुकीज़ का उपयोग कर सकते हैं। हमारी ',
    link: 'गोपनीयता नीति',
    after: ' पढ़ें।',
    decline: 'अस्वीकार करें',
    accept: 'स्वीकार करें',
  },
  pt: {
    aria: 'Aviso de cookies e publicidade',
    before: 'O FastMediaDL guarda seus links recentes no seu dispositivo. Quando os anúncios estão ativados, o Google e seus parceiros podem usar cookies para personalizar os anúncios. Leia nossa ',
    link: 'Política de Privacidade',
    after: '.',
    decline: 'Recusar',
    accept: 'Aceitar',
  },
  ar: {
    aria: 'إشعار ملفات تعريف الارتباط والإعلانات',
    before: 'يحفظ FastMediaDL روابطك الأخيرة على جهازك. عند تفعيل الإعلانات، قد تستخدم Google وشركاؤها ملفات تعريف الارتباط لتخصيص الإعلانات. اقرأ ',
    link: 'سياسة الخصوصية',
    after: '.',
    decline: 'رفض',
    accept: 'قبول',
  },
  fr: {
    aria: 'Avis sur les cookies et la publicité',
    before: 'FastMediaDL conserve vos liens récents sur votre appareil. Lorsque les annonces sont activées, Google et ses partenaires peuvent utiliser des cookies pour personnaliser les annonces. Lisez notre ',
    link: 'Politique de confidentialité',
    after: '.',
    decline: 'Refuser',
    accept: 'Accepter',
  },
  de: {
    aria: 'Hinweis zu Cookies und Werbung',
    before: 'FastMediaDL speichert Ihre zuletzt verwendeten Links auf Ihrem Gerät. Wenn Werbung aktiviert ist, können Google und seine Partner Cookies zur Personalisierung von Werbung verwenden. Lesen Sie unsere ',
    link: 'Datenschutzerklärung',
    after: '.',
    decline: 'Ablehnen',
    accept: 'Akzeptieren',
  },
  ru: {
    aria: 'Уведомление о cookies и рекламе',
    before: 'FastMediaDL сохраняет ваши последние ссылки на вашем устройстве. Когда реклама включена, Google и его партнёры могут использовать файлы cookie для персонализации рекламы. Прочитайте нашу ',
    link: 'Политику конфиденциальности',
    after: '.',
    decline: 'Отклонить',
    accept: 'Принять',
  },
  id: {
    aria: 'Pemberitahuan cookie dan iklan',
    before: 'FastMediaDL menyimpan tautan terbaru Anda di perangkat Anda. Saat iklan diaktifkan, Google dan mitranya dapat menggunakan cookie untuk mempersonalisasi iklan. Baca ',
    link: 'Kebijakan Privasi',
    after: ' kami.',
    decline: 'Tolak',
    accept: 'Terima',
  },
};

function buildCookieBanner(locale = 'en') {
  const strings = COOKIE_BANNER_STRINGS[locale] || COOKIE_BANNER_STRINGS.en;
  const privacyPath = localizedPath(locale, '/privacy');
  return (
    '<div class="cookie-banner" id="cookieBanner" role="dialog" ' +
    `aria-live="polite" aria-label="${escapeHtml(strings.aria)}" hidden>\n` +
    `  <p>${escapeHtml(strings.before)}<a href="${escapeHtml(privacyPath)}">${escapeHtml(strings.link)}</a>${escapeHtml(strings.after)}</p>\n` +
    '  <div class="cookie-actions">\n' +
    `    <button type="button" class="cookie-btn" id="cookieDecline">${escapeHtml(strings.decline)}</button>\n` +
    `    <button type="button" class="cookie-btn primary" id="cookieAccept">${escapeHtml(strings.accept)}</button>\n` +
    '  </div>\n' +
    '</div>'
  );
}

function injectSiteHtml(html, req, requestUrl, localeOverride) {
  const locale = getLocaleInfo(requestUrl, localeOverride).locale;
  return String(html)
    .replaceAll('__SITE_ORIGIN__', requestOrigin(req))
    .replaceAll('__CONTACT_EMAIL__', escapeHtml(CONTACT_EMAIL))
    .replace('<!-- FASTMEDIADL_HEAD -->', buildHeadExtras(req, requestUrl, locale))
    .replace('<!-- FASTMEDIADL_COOKIE_BANNER -->', buildCookieBanner(locale));
}

const COMPRESSIBLE_TYPES = new Set([
  'text/html',
  'text/css',
  'text/javascript',
  'application/json',
  'application/xml',
  'image/svg+xml',
  'text/plain',
  'application/manifest+json',
]);

function gzipSync(buffer) {
  return zlib.gzipSync(buffer, { level: 6 });
}

function shouldCompress(req, contentType) {
  const acceptEncoding = String(req?.headers['accept-encoding'] || '');
  const baseType = String(contentType || '').split(';')[0].trim().toLowerCase();
  return acceptEncoding.includes('gzip') && COMPRESSIBLE_TYPES.has(baseType);
}

function sendCompressed(res, req, status, contentType, body, cache, extraHeaders) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  let finalBody = buffer;
  let finalType = contentType;

  if (shouldCompress(req, contentType)) {
    try {
      finalBody = gzipSync(buffer);
      finalType = contentType + (contentType.includes('charset') ? '' : '; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
    } catch {
      /* send uncompressed on failure */
    }
  }

  res.statusCode = status;
  res.setHeader('Content-Type', finalType);
  res.setHeader('Content-Length', String(finalBody.length));
  res.setHeader('Cache-Control', cache || 'public, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      res.setHeader(name, value);
    }
  }
  res.end(finalBody);
}

function sendText(res, req, status, contentType, body, cache) {
  sendCompressed(res, req, status, contentType, body, cache);
}

function buildAdsTxt() {
  const override = String(adminSettings.adsTxt || '').trim();
  if (override) return override.endsWith('\n') ? override : override + '\n';
  const publisher = adsensePublisherId(ADSENSE_CLIENT);
  if (!publisher) {
    return (
      '# AdSense is not configured on this deployment.\n' +
      '# Set ADSENSE_CLIENT=ca-pub-0000000000000000 to publish your publisher line.\n'
    );
  }
  return `google.com, ${publisher}, DIRECT, f08c47fec0942fa0\n`;
}

function buildRobotsTxt(origin) {
  return (
    'User-agent: *\n' +
    'Allow: /\n' +
    'Disallow: /api/\n' +
    'Disallow: /ui\n' +
    '\n' +
    `Sitemap: ${origin}/sitemap.xml\n`
  );
}

function buildSitemap(origin) {
  const pages = [
    ['/', 'weekly', '1.0'],
    ['/tiktok', 'weekly', '0.9'],
    ['/tiktok-mp3', 'weekly', '0.9'],
    ['/pinterest', 'weekly', '0.9'],
    ['/facebook', 'weekly', '0.9'],
    ['/threads', 'weekly', '0.9'],
    ['/instagram', 'weekly', '0.9'],
    ['/vk', 'weekly', '0.9'],
    ['/vimeo', 'weekly', '0.9'],
    ['/dailymotion', 'weekly', '0.9'],
    ['/x', 'weekly', '0.9'],
    ['/rednote', 'weekly', '0.9'],
    ['/about', 'monthly', '0.5'],
    ['/contact', 'yearly', '0.4'],
    ['/privacy', 'yearly', '0.3'],
    ['/terms', 'yearly', '0.3'],
    ['/dmca', 'yearly', '0.3'],
  ];
  // Published blog posts are listed newest first; /blog gets the most recent
  // post update date as its lastmod.
  const blogPosts = publishedBlogPosts();
  if (blogPosts.length) {
    const blogUpdated = blogPosts
      .map((post) => post.updatedAt || post.publishedAt)
      .sort()
      .pop();
    pages.push(['/blog', 'weekly', '0.8', blogUpdated]);
    for (const post of blogPosts) {
      pages.push([
        `/blog/${post.slug}`,
        'monthly',
        '0.7',
        post.updatedAt || post.publishedAt,
      ]);
    }
  }
  // Real per-page lastmod: the public HTML file's modification date, so
  // pages that changed more recently report a newer date. Falls back to
  // today only when the file cannot be stat'ed.
  const fallbackLastmod = new Date().toISOString().slice(0, 10);
  const pageLastmod = (page) => {
    const file = page === '/' ? 'index.html' : `${page.slice(1)}.html`;
    try {
      return fs.statSync(path.join(PUBLIC_DIR, file)).mtime.toISOString().slice(0, 10);
    } catch {
      return fallbackLastmod;
    }
  };
  const imagePages = new Set([
    '/',
    '/tiktok',
    '/tiktok-mp3',
    '/pinterest',
    '/facebook',
    '/threads',
    '/instagram',
    '/vk',
    '/vimeo',
    '/dailymotion',
    '/x',
    '/rednote',
  ]);
  const imageTitles = {
    '/': 'FastMediaDL free social media video downloader',
    '/tiktok': 'FastMediaDL TikTok video downloader – free, no watermark',
    '/tiktok-mp3': 'FastMediaDL TikTok MP3 downloader – convert TikTok to MP3',
    '/pinterest': 'FastMediaDL Pinterest video and image downloader',
    '/facebook': 'FastMediaDL Facebook video and reel downloader',
    '/threads': 'FastMediaDL Threads video and photo downloader',
    '/instagram': 'FastMediaDL Instagram reel, video and photo downloader',
    '/vk': 'FastMediaDL VK video downloader',
    '/vimeo': 'FastMediaDL Vimeo video downloader',
    '/dailymotion': 'FastMediaDL Dailymotion video downloader',
    '/x': 'FastMediaDL X (Twitter) video and photo downloader',
    '/rednote': 'FastMediaDL RedNote (Xiaohongshu) video and photo downloader',
  };
  const localeOptions = ALL_LOCALES;
  const urlEntries = [];
  for (const [page, changefreq, priority, lastmodOverride] of pages) {
    const lastmod = lastmodOverride || pageLastmod(page);
    const alternates = localeOptions
      .map(
        (option) =>
          `    <xhtml:link rel="alternate" hreflang="${option.lang}" href="${escapeXml(origin + localizedPath(option.code, page))}"/>\n`
      )
      .join('') +
      `    <xhtml:link rel="alternate" hreflang="x-default" href="${escapeXml(origin + page)}"/>\n`;
    for (const option of localeOptions) {
      const localizedPage = localizedPath(option.code, page);
      const image = imagePages.has(page)
        ? '\n' +
          '    <image:image>\n' +
          `      <image:loc>${escapeXml(origin + '/og-image.png')}</image:loc>\n` +
          `      <image:title>${escapeXml(localeText(option.code, imageTitles[page]))}</image:title>\n` +
          '    </image:image>'
        : '';
      urlEntries.push(
        '  <url>\n' +
          `    <loc>${escapeXml(origin + localizedPage)}</loc>\n` +
          alternates +
          `    <lastmod>${escapeXml(lastmod)}</lastmod>\n` +
          `    <changefreq>${changefreq}</changefreq>\n` +
          `    <priority>${priority}</priority>` +
          image +
          '\n  </url>'
      );
    }
  }
  const urls = urlEntries.join('\n');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" ' +
    'xmlns:xhtml="http://www.w3.org/1999/xhtml" ' +
    'xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n' +
    urls +
    '\n</urlset>\n'
  );
}

function buildContentSecurityPolicy() {
  const script = ["'self'"];
  const style = ["'self'"];
  const img = ["'self'", 'data:', 'blob:'];
  const media = ["'self'", 'blob:'];
  const connect = ["'self'"];
  const frame = [];
  const font = ["'self'"];

  if (ADSENSE_CLIENT) {
    script.push(
      'https://pagead2.googlesyndication.com',
      'https://tpc.googlesyndication.com',
      'https://www.googletagservices.com',
      'https://adservice.google.com',
      'https://securepubads.g.doubleclick.net',
      'https://*.googlesyndication.com',
      'https://*.google.com',
      'https://*.gstatic.com',
      'https://*.googleadservices.com',
      'https://*.adtrafficquality.google',
      'https://fundingchoicesmessages.google.com'
    );
    style.push("'unsafe-inline'");
    img.push(
      'https://*.google.com',
      'https://*.gstatic.com',
      'https://*.googleusercontent.com',
      'https://*.doubleclick.net',
      'https://*.googlesyndication.com',
      'https://*.googleadservices.com',
      'https://*.adtrafficquality.google'
    );
    connect.push(
      'https://pagead2.googlesyndication.com',
      'https://*.googlesyndication.com',
      'https://*.doubleclick.net',
      'https://*.google.com',
      'https://*.googleadservices.com',
      'https://*.adtrafficquality.google',
      'https://fundingchoicesmessages.google.com'
    );
    frame.push(
      'https://googleads.g.doubleclick.net',
      'https://tpc.googlesyndication.com',
      'https://www.google.com',
      'https://securepubads.g.doubleclick.net',
      'https://*.doubleclick.net',
      'https://*.googlesyndication.com',
      'https://*.googleadservices.com',
      'https://*.adtrafficquality.google',
      'https://fundingchoicesmessages.google.com'
    );
    font.push('https://fonts.gstatic.com');
  }

  let policy =
    `default-src 'self'; img-src ${img.join(' ')}; ` +
    `media-src ${media.join(' ')}; style-src ${style.join(' ')}; ` +
    `script-src ${script.join(' ')}; connect-src ${connect.join(' ')}; ` +
    `font-src ${font.join(' ')}; object-src 'none'; frame-ancestors 'none'; ` +
    `base-uri 'none'; form-action 'self'`;
  if (frame.length) policy += `; frame-src ${frame.join(' ')}`;
  return policy;
}

const CONTENT_SECURITY_POLICY = buildContentSecurityPolicy();

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
}

function sendJson(res, req, status, payload) {
  const body = JSON.stringify(payload);
  setSecurityHeaders(res);
  sendCompressed(res, req, status, 'application/json; charset=utf-8', body, 'no-store');
}

async function notFound(res, req, pathnameHint) {
  setSecurityHeaders(res);
  let pathname = pathnameHint || '';
  if (!pathname) {
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      pathname = '';
    }
  }
  const method = String(req.method || 'GET').toUpperCase();
  const localeInfo = parseLocalePath(pathname || '/');
  const basePathname = localeInfo.basePath || '/';
  if (basePathname === '/api' || basePathname.startsWith('/api/')) {
    sendJson(res, req, 404, { ok: false, error: 'Not found.' });
    return;
  }
  const lastSegment = basePathname.slice(basePathname.lastIndexOf('/') + 1);
  const looksLikePage =
    (method === 'GET' || method === 'HEAD') &&
    pathname &&
    !basePathname.startsWith('/api/') &&
    basePathname !== '/api' &&
    (basePathname === '/404.html' || !lastSegment.includes('.'));
  if (looksLikePage) {
    try {
      const raw = await fsp.readFile(path.join(PUBLIC_DIR, '404.html'));
      const notFoundUrl = new URL('http://localhost/404');
      const injected = injectSiteHtml(
        raw.toString('utf8'),
        req,
        notFoundUrl,
        localeInfo.locale
      );
      const body = Buffer.from(
        localizeHtml(injected, req, notFoundUrl, localeInfo.locale),
        'utf8'
      );
      sendCompressed(res, req, 404, 'text/html; charset=utf-8', body, 'no-store');
      return;
    } catch {
      /* fall through to the plain-text response */
    }
  }
  sendCompressed(res, req, 404, 'text/plain; charset=utf-8', 'Not found', 'no-store');
}

function methodNotAllowed(res, req, allow) {
  res.setHeader('Allow', allow);
  return sendJson(res, req, 405, { ok: false, error: 'Method not allowed.' });
}

/* ------------------------------------------------------------------ */
/* Universal social URL processing                                     */
/* ------------------------------------------------------------------ */
/*
 * One entry point for every link a user pastes from a mobile app:
 *
 *   normalizeSocialUrl(input, expectedPlatform?)
 *     -> { platform, mediaType, originalUrl, normalizedUrl, url,
 *          mediaId, needsExpansion } | null
 *
 * - Parsed with the WHATWG URL parser (never string surgery).
 * - Tracking/share parameters (cnvx, igsh, utm_*, share_id, mibextid,
 *   fbclid, ...) are dropped because each platform is rebuilt into its
 *   canonical form from the media identifier alone. Facebook's `v`,
 *   `fbid` and `story_fbid` parameters ARE media identifiers and are kept.
 * - Hostnames are validated exactly or as subdomains of an approved
 *   domain, so look-alikes such as `instagram.com.fake-site.com` fail.
 * - Short links (vm/vt.tiktok.com, tiktok.com/t/, fb.watch,
 *   facebook.com/share/, instagram.com/share/) are flagged with
 *   `needsExpansion` and resolved by expandSocialShortLink(), which
 *   follows at most MAX_SHORT_LINK_REDIRECTS manual redirects, validates
 *   every hop (HTTPS, approved social host, no private/local address),
 *   and times out per hop. It never fetches arbitrary user URLs.
 */


function boundedEnvNumber(name, fallback, min, max) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.max(Math.round(value), min), max);
}

let EXPAND_TIMEOUT_MS = boundedEnvNumber('EXPAND_TIMEOUT_MS', 8000, 3000, 20000);

// --- Boxland (primary resolver: Instagram, TikTok, Pinterest, Facebook) --
// Free tier: 100 requests/day, 20/min per key, up to 3 keys per account.
// API keys are read from the server environment only. They are never sent
// to the browser and never written to logs: logs identify a key by index.
// When several keys are configured each resolve starts with the next key
// (round-robin) and then falls through the remaining keys in order, so
// adding more keys spreads the quota instead of always hitting key #1.
let BOXLAND_ENABLED = !envDisabled(process.env.BOXLAND_ENABLED);
let BOXLAND_TIMEOUT_MS = boundedEnvNumber('BOXLAND_TIMEOUT_MS', 8000, 2000, 30000);
let BOXLAND_TOTAL_TIMEOUT_MS = boundedEnvNumber('BOXLAND_TOTAL_TIMEOUT_MS', 25000, 5000, 60000);
let BOXLAND_MAX_CONCURRENCY = boundedEnvNumber('BOXLAND_MAX_CONCURRENCY', 2, 1, 8);
// Per-key daily cap for resolver calls made by this server (the free tier is
// 100/day). Keys that reach the cap are skipped until the next UTC day; when
// every key is capped the request falls through to yt-dlp. Raise this only
// for paid Boxland plans with a higher daily limit.
let BOXLAND_DAILY_LIMIT_PER_KEY = boundedEnvNumber(
  'BOXLAND_DAILY_LIMIT_PER_KEY',
  100,
  1,
  100000
);

function envDisabled(value) {
  const text = String(value || '').trim().toLowerCase();
  return text === '0' || text === 'false' || text === 'no' || text === 'off';
}

function envList(value) {
  return String(value || '')
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeBoxlandEndpoint(value) {
  const raw = String(value || '').trim().replace(/\/+$/, '');
  if (!raw) return null;
  const probe = raw.includes('{url}')
    ? raw.replace(/\{url\}/g, 'https%3A%2F%2Fwww.instagram.com%2Fp%2Fexample%2F')
    : raw;
  let url;
  try {
    url = new URL(probe);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (isPrivateOrLocalHost(url.hostname)) return null;
  return raw;
}

let BOXLAND_API_KEYS = [
  ...new Set(envList(process.env.BOXLAND_API_KEYS || process.env.BOXLAND_API_KEY)),
].slice(0, 20);

function buildBoxlandBases(rawValue) {
  const configured = envList(rawValue);
  if (!configured.length) return ['https://boxland.app/api/v1'];
  return [...new Set(configured.map(normalizeBoxlandEndpoint).filter(Boolean))].slice(0, 8);
}

let BOXLAND_API_BASES = buildBoxlandBases(
  process.env.BOXLAND_API_BASE_URLS || process.env.BOXLAND_API_ENDPOINTS
);

let BOXLAND_CONFIGURED =
  BOXLAND_ENABLED && BOXLAND_API_KEYS.length > 0 && BOXLAND_API_BASES.length > 0;

// Platforms routed through Boxland first (yt-dlp remains the fallback).
// Boxland supports public TikTok, Instagram, Facebook and Pinterest posts.
const BOXLAND_PLATFORMS = new Set([
  'instagram',
  'tiktok',
  'pinterest',
  'facebook',
]);

// --- Threads (free public API first, yt-dlp last) --------------------
// The endpoint is a third-party public service, so it is configurable and
// can be disabled with THREADS_API_ENABLED=0. No key is required.
let THREADS_API_ENABLED = !envDisabled(process.env.THREADS_API_ENABLED);
const THREADS_API_TIMEOUT_MS = boundedEnvNumber('THREADS_API_TIMEOUT_MS', 12000, 3000, 30000);
function normalizeThreadsApiUrl(rawValue) {
  const raw = String(rawValue || '').trim();
  if (!raw) return '';
  const probe = raw.includes('{url}')
    ? raw.replace(/\{url\}/g, 'https%3A%2F%2Fwww.threads.com%2F%40example%2Fpost%2FABC123')
    : raw;
  let url;
  try {
    url = new URL(probe);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:') return '';
  if (url.username || url.password) return '';
  if (isPrivateOrLocalHost(url.hostname)) return '';
  return raw;
}
let THREADS_API_URL = normalizeThreadsApiUrl(
  process.env.THREADS_API_URL || 'https://backend1.tioo.eu.org/threads'
);

// --- Cobalt (multi-instance resolver raced with platform resolvers) + tikwm --
// Ported from downloader-social: cobalt instances (public ones plus any
// self-hosted endpoints configured here) are asked in parallel with the
// platform's existing resolver chain; tikwm is TikTok's dedicated API and
// runs alongside cobalt/Boxland/yt-dlp. Every knob can be changed live in /ui.
const COBALT_DEFAULT_URLS = [
  'https://co.otomir23.me/',
  'https://cobaltapi.cjs.nz/',
];
const COBALT_PUBLIC_INSTANCE_KEYS = new Set(
  COBALT_DEFAULT_URLS.map((value) => value.replace(/\/+$/, ''))
);
// Hosts the public cobalt instances answer for (bare registrable domains,
// matched by suffix). Only the public instances are gated: self-hosted
// endpoints are tried for every URL.
const COBALT_SERVICE_HOSTS = [
  'bilibili.com',
  'bilibili.tv',
  'b23.tv',
  'bsky.app',
  'dailymotion.com',
  'dai.ly',
  'facebook.com',
  'fb.watch',
  'instagram.com',
  'loom.com',
  'ok.ru',
  'pin.it',
  'redd.it',
  'reddit.com',
  'rednote.com',
  'rutube.ru',
  'snapchat.com',
  'snd.sc',
  'soundcloud.com',
  'streamable.com',
  'tiktok.com',
  'tumblr.com',
  'twitch.tv',
  'twitter.com',
  'vimeo.com',
  'vk.com',
  'vk.ru',
  'vkvideo.ru',
  'x.com',
  'xhslink.cn',
  'xhslink.com',
  'xiaohongshu.com',
  'youtu.be',
  'youtube.com',
];
const COBALT_PINTEREST_HOST = /(^|\.)pinterest\.[a-z]{2,3}(\.[a-z]{2})?$/i;
const COBALT_COOLDOWN_MS = 5 * 60_000;
const COBALT_MISS_MS = 2 * 60_000;
const COBALT_MAX_INSTANCES = 10;
const COBALT_VIDEO_EXTENSIONS = ['mp4', 'webm', 'mkv', 'mov', 'm4v'];
const COBALT_IMAGE_EXTENSIONS = [
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'heic',
  'avif',
];
const COBALT_AUDIO_EXTENSIONS = ['mp3', 'm4a', 'opus', 'ogg', 'wav', 'flac'];
const TIKWM_DEFAULT_API_URL = 'https://www.tikwm.com/api/';
let TIKWM_TIMEOUT_MS = boundedEnvNumber('TIKWM_TIMEOUT_MS', 8000, 2000, 30000);
const TIKWM_CODEC_PROBE_TIMEOUT_MS = 2500;
const TIKWM_COMPATIBLE_CODECS = [
  'avc1',
  'avc2',
  'avc3',
  'hvc1',
  'hev1',
  'vp08',
  'vp09',
  'av01',
];
const TIKTOK_TUNNEL_HEDGE_MS = 1200;
let TIKTOK_TUNNEL_ATTEMPTS = boundedEnvNumber('TIKTOK_TUNNEL_ATTEMPTS', 3, 1, 5);
const TIKTOK_META_GRACE_MS = 700;
const TIKTOK_OEMBED_TIMEOUT_MS = 3000;

// --- DotPlays (embedded dotplays.com extractor, raced with other providers) --
// The standalone dotplays-api project is folded into this server: dotplays
// exposes POST {base}/api/extract with {"url": "..."} and answers with
// items/formats whose signed /dl and /thumb links stay valid for about an
// hour. It works for TikTok, Instagram, Facebook, Pinterest, Threads, X and
// RedNote (XiaoHongShu); VK, Vimeo and Dailymotion are not supported upstream.
// Upstream allows 20 extracts per minute, so a 429 benches the provider until
// retryAfter.
const DOTPLAYS_DEFAULT_BASE_URL = 'https://www.dotplays.com';
const DOTPLAYS_DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const DOTPLAYS_PLATFORMS = new Set([
  'tiktok',
  'instagram',
  'facebook',
  'pinterest',
  'threads',
  'x',
  'rednote',
]);
const DOTPLAYS_COOLDOWN_DEFAULT_MS = 30_000;
const DOTPLAYS_COOLDOWN_MAX_MS = 10 * 60_000;
let DOTPLAYS_TIMEOUT_MS = boundedEnvNumber('DOTPLAYS_TIMEOUT_MS', 45000, 5000, 90000);

const PLATFORM_MEDIA_REFERERS = {
  tiktok: 'https://www.tiktok.com/',
  instagram: 'https://www.instagram.com/',
  facebook: 'https://www.facebook.com/',
  pinterest: 'https://www.pinterest.com/',
  threads: 'https://www.threads.com/',
  vk: 'https://vk.com/',
  vimeo: 'https://vimeo.com/',
  dailymotion: 'https://www.dailymotion.com/',
  x: 'https://x.com/',
  rednote: 'https://www.xiaohongshu.com/',
};
const VIDEO_ONLY_COBALT_PLATFORMS = new Set([
  'tiktok',
  'vk',
  'vimeo',
  'dailymotion',
]);

// Which resolver providers exist for each platform. The admin panel renders
// one checkbox per entry so any provider can be turned off per platform; the
// global provider toggles (COBALT_ENABLED, YT_DLP_ENABLED, ...) still act as
// master switches on top of this matrix.
const PLATFORM_PROVIDERS = {
  tiktok: ['boxland', 'tikwm', 'cobalt', 'dotplays', 'ytdlp'],
  instagram: ['omnidl', 'btch', 'cobalt', 'dotplays', 'boxland', 'ytdlp'],
  facebook: ['omnidl', 'btch', 'cobalt', 'dotplays', 'boxland', 'ytdlp'],
  pinterest: ['omnidl', 'btch', 'cobalt', 'dotplays', 'pinterest', 'boxland', 'ytdlp'],
  threads: ['threads-api', 'omnidl', 'cobalt', 'dotplays', 'ytdlp'],
  vk: ['vk-scrape', 'cobalt', 'ytdlp'],
  vimeo: ['vimeo-api', 'cobalt', 'ytdlp'],
  dailymotion: ['dailymotion-api', 'dailymotion-official', 'cobalt', 'ytdlp'],
  x: ['fxtwitter', 'dotplays', 'cobalt', 'ytdlp'],
  rednote: ['dotplays', 'cobalt', 'ytdlp'],
};

function defaultProviderAccess() {
  const access = {};
  for (const [platform, providers] of Object.entries(PLATFORM_PROVIDERS)) {
    access[platform] = {};
    for (const provider of providers) access[platform][provider] = true;
  }
  return access;
}

function normalizeProviderAccess(raw) {
  let source = raw;
  if (typeof source === 'string') {
    const text = source.trim();
    if (!text) source = null;
    else {
      try {
        source = JSON.parse(text);
      } catch {
        source = null;
      }
    }
  }
  const access = defaultProviderAccess();
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return access;
  }
  for (const [platform, providers] of Object.entries(PLATFORM_PROVIDERS)) {
    const entry = source[platform];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    for (const provider of providers) {
      const value = entry[provider];
      if (typeof value === 'boolean') access[platform][provider] = value;
      else if (value === 'false' || value === 0 || value === '0') {
        access[platform][provider] = false;
      } else if (value === 'true' || value === 1 || value === '1') {
        access[platform][provider] = true;
      }
    }
  }
  return access;
}

let PARALLEL_RACING_ENABLED = !envDisabled(process.env.PARALLEL_RACING_ENABLED);
let YT_DLP_ENABLED = !envDisabled(process.env.YT_DLP_ENABLED);
let PROVIDER_ACCESS = normalizeProviderAccess(process.env.PROVIDER_ACCESS);

function defaultPlatformParallel() {
  const parallel = {};
  for (const platform of Object.keys(PLATFORM_PROVIDERS)) parallel[platform] = true;
  return parallel;
}

function normalizePlatformParallel(raw) {
  let source = raw;
  if (typeof source === 'string') {
    const text = source.trim();
    if (!text) source = null;
    else {
      try {
        source = JSON.parse(text);
      } catch {
        source = null;
      }
    }
  }
  const parallel = defaultPlatformParallel();
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return parallel;
  }
  for (const platform of Object.keys(PLATFORM_PROVIDERS)) {
    const value = source[platform];
    if (typeof value === 'boolean') parallel[platform] = value;
    else if (value === 'false' || value === 0 || value === '0') parallel[platform] = false;
    else if (value === 'true' || value === 1 || value === '1') parallel[platform] = true;
  }
  return parallel;
}

let PLATFORM_PARALLEL = normalizePlatformParallel(process.env.PLATFORM_PARALLEL);

function providerAllowed(platform, provider) {
  const entry = PROVIDER_ACCESS && PROVIDER_ACCESS[platform];
  if (!entry) return true;
  return entry[provider] !== false;
}

// True when providers for this platform may race concurrently. The global
// switch turns racing off for every platform; PLATFORM_PARALLEL can stop it
// for one platform at a time (those providers then run one at a time).
function parallelRacingEnabled(platform) {
  if (!PARALLEL_RACING_ENABLED) return false;
  if (platform && PLATFORM_PARALLEL && PLATFORM_PARALLEL[platform] === false) {
    return false;
  }
  return true;
}

function cobaltInstanceKey(instance) {
  return String(instance || '').trim().replace(/\/+$/, '');
}

function normalizeCobaltEndpoint(value) {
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
  if (isPrivateOrLocalHost(url.hostname)) return null;
  return raw;
}

function normalizeCobaltEndpoints(rawValue) {
  if (rawValue === undefined || rawValue === null) return [];
  const values = (Array.isArray(rawValue) ? rawValue : [rawValue]).flatMap(
    (item) => envList(item)
  );
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const normalized = normalizeCobaltEndpoint(value);
    if (!normalized) continue;
    const key = cobaltInstanceKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
    if (out.length >= COBALT_MAX_INSTANCES) break;
  }
  return out;
}

function normalizeTikwmApiUrl(rawValue) {
  const raw = String(rawValue || '').trim();
  if (!raw) return '';
  let url;
  try {
    url = new URL(raw);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:') return '';
  if (url.username || url.password) return '';
  if (url.search || url.hash) return '';
  if (isPrivateOrLocalHost(url.hostname)) return '';
  return raw;
}

function normalizeDotplaysBaseUrl(rawValue) {
  const raw = String(rawValue || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  let url;
  try {
    url = new URL(raw);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:') return '';
  if (url.username || url.password) return '';
  if (url.search || url.hash) return '';
  if (isPrivateOrLocalHost(url.hostname)) return '';
  return raw;
}

function publicCobaltServes(url) {
  let hostname;
  try {
    hostname = new URL(String(url || '')).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (COBALT_PINTEREST_HOST.test(hostname)) return true;
  return COBALT_SERVICE_HOSTS.some(
    (host) => hostname === host || hostname.endsWith(`.${host}`)
  );
}

function isInstagramUrl(url) {
  let hostname;
  try {
    hostname = new URL(String(url || '')).hostname.toLowerCase();
  } catch {
    return false;
  }
  return (
    hostname === 'instagram.com' ||
    hostname.endsWith('.instagram.com') ||
    hostname === 'instagr.am' ||
    hostname.endsWith('.instagr.am')
  );
}

function cobaltMediaKind(filename) {
  if (typeof filename !== 'string') return 'unknown';
  const ext = (filename.match(/\.([A-Za-z0-9]+)$/)?.[1] || '').toLowerCase();
  if (!ext) return 'unknown';
  if (COBALT_VIDEO_EXTENSIONS.includes(ext)) return 'video';
  if (COBALT_IMAGE_EXTENSIONS.includes(ext)) return 'image';
  if (COBALT_AUDIO_EXTENSIONS.includes(ext)) return 'audio';
  return 'unknown';
}

let COBALT_ENABLED = !envDisabled(process.env.COBALT_ENABLED);
let COBALT_TIMEOUT_MS = boundedEnvNumber('COBALT_TIMEOUT_MS', 15000, 2000, 30000);
let COBALT_API_URLS = normalizeCobaltEndpoints(
  process.env.COBALT_API_URLS ||
    process.env.COBALT_API_URL ||
    COBALT_DEFAULT_URLS.join(',')
);
if (!COBALT_API_URLS.length) {
  COBALT_API_URLS = normalizeCobaltEndpoints(COBALT_DEFAULT_URLS);
}
let COBALT_API_KEY = String(process.env.COBALT_API_KEY || '').trim();
let COBALT_CONFIGURED = COBALT_ENABLED && COBALT_API_URLS.length > 0;

let TIKWM_ENABLED = !envDisabled(process.env.TIKWM_ENABLED);
let TIKWM_API_URL =
  normalizeTikwmApiUrl(process.env.TIKWM_API_URL) || TIKWM_DEFAULT_API_URL;
let TIKWM_CONFIGURED = TIKWM_ENABLED && Boolean(TIKWM_API_URL);

let DOTPLAYS_ENABLED = !envDisabled(process.env.DOTPLAYS_ENABLED);
let DOTPLAYS_BASE_URL =
  normalizeDotplaysBaseUrl(process.env.DOTPLAYS_BASE_URL) ||
  DOTPLAYS_DEFAULT_BASE_URL;
let DOTPLAYS_COOKIE = String(process.env.DOTPLAYS_COOKIE || '').trim();
let DOTPLAYS_USER_AGENT =
  String(process.env.DOTPLAYS_USER_AGENT || '').trim() ||
  DOTPLAYS_DEFAULT_USER_AGENT;
let DOTPLAYS_CONFIGURED = DOTPLAYS_ENABLED && Boolean(DOTPLAYS_BASE_URL);
let dotplaysCooldownUntil = 0;

let RESOLVE_CACHE_TTL_MS = boundedEnvNumber('RESOLVE_CACHE_TTL_MS', 120000, 0, 600000);
const MAX_SHORT_LINK_REDIRECTS = 5;
const RESOLVE_CACHE_LIMIT = 200;
const resolveResultCache = new Map();
// Results that must never be cached because their media URLs are short-lived
// (cobalt tunnel URLs expire after roughly a minute and a half).
const ephemeralResolveResults = new WeakSet();

const TRACKING_PARAMS = new Set([
  'cnvx', 'igsh', 'igshid', 'share_id', 'mibextid', 'fbclid', 'gclid',
  'dclid', 'msclkid', 'twclid', 'utm_source', 'utm_medium',
  'utm_campaign', 'utm_term', 'utm_content', 'utm_id', '_r',
  'is_from_webapp', 'is_copy_url', 'is_from_copy_url', 'sender_device',
  'sender_web_id', 'share_item_id', 'share_app_id', 'u_code', 'vid',
  'referrer', 'referer', 'ref', 'source', 'si', 'feature',
]);

const SHORT_LINK_HOSTS = new Set(['vm.tiktok.com', 'vt.tiktok.com', 'fb.watch']);

/* True for localhost, .local/.internal names and every non-routable IPv4 /
 * IPv6 range. Applied to user-supplied URLs and to every redirect hop. */
function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home')) return true;
  if (host.includes(':')) {
    // IPv6 literal (URL hostnames keep the brackets off).
    if (host === '::1' || host === '::') return true;
    const head = host.split(':')[0];
    if (head.startsWith('fe8') || head.startsWith('fe9') || head.startsWith('fea') || head.startsWith('feb')) return true;
    if (head.startsWith('fc') || head.startsWith('fd')) return true;
    return false;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function hostMatchesDomain(hostname, domains) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return (domains || []).some((domain) => host === domain || host.endsWith('.' + domain));
}

function extractUrlCandidate(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  const match = text.match(/https?:\/\/[^\s<>"'`]+/i);
  let candidate = match
    ? match[0].replace(/[)\],.;!?]+$/g, '')
    : text.replace(/[)\],.;!?]+$/g, '');
  // Tolerate a bare "www.instagram.com/..." paste without a scheme.
  if (!/^https?:\/\//i.test(candidate) && /^[\w.-]+\.[a-z]{2,}(?:[/?#]|$)/i.test(candidate)) {
    candidate = 'https://' + candidate;
  }
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== '80' && url.port !== '443') return null;
  if (isPrivateOrLocalHost(url.hostname)) return null;
  return url;
}

function socialInfo(platform, mediaType, originalUrl, canonicalUrl, mediaId, needsExpansion) {
  return {
    platform,
    mediaType,
    originalUrl,
    normalizedUrl: canonicalUrl,
    url: new URL(canonicalUrl),
    mediaId: mediaId || null,
    needsExpansion: Boolean(needsExpansion),
  };
}

const IG_CODE_RE = /^[A-Za-z0-9_-]{5,}$/;

function detectInstagramUrl(url, originalUrl) {
  if (!isInstagramHost(url.hostname)) return null;
  const segments = url.pathname.split('/').filter(Boolean);

  // instagram.com/share/<...> short links carry no shortcode we can use
  // directly; they must be expanded first.
  if (segments[0] === 'share') {
    const code = [...segments].reverse().find((seg) => IG_CODE_RE.test(seg)) || null;
    const kind = segments.includes('reel') || segments.includes('reels') ? 'reel' : 'post';
    return socialInfo(
      'instagram', kind, originalUrl,
      `https://www.instagram.com/share/${segments.slice(1).join('/')}/`,
      code, true
    );
  }

  for (let i = 0; i < segments.length - 1; i += 1) {
    const kind = segments[i].toLowerCase();
    const code = segments[i + 1];
    if (!IG_CODE_RE.test(code)) continue;
    if (kind === 'reel' || kind === 'reels') {
      return socialInfo('instagram', 'reel', originalUrl, `https://www.instagram.com/reel/${code}/`, code, false);
    }
    if (kind === 'p') {
      return socialInfo('instagram', 'post', originalUrl, `https://www.instagram.com/p/${code}/`, code, false);
    }
    if (kind === 'tv') {
      return socialInfo('instagram', 'video', originalUrl, `https://www.instagram.com/tv/${code}/`, code, false);
    }
  }
  return null;
}

function detectTikTokUrl(url, originalUrl) {
  const host = String(url.hostname || '').toLowerCase();
  if (!hostMatchesDomain(host, ['tiktok.com'])) return null;
  const path = url.pathname;

  // Short links: vm.tiktok.com/<code>, vt.tiktok.com/<code>, tiktok.com/t/<code>
  const shortMatch =
    path.match(/^\/t\/([A-Za-z0-9_-]{3,})\/?$/i) ||
    path.match(/^\/(?:t\/)?([A-Za-z0-9_-]{3,})\/?$/i);
  if (SHORT_LINK_HOSTS.has(host) || /^\/t\//i.test(path)) {
    const code = shortMatch ? shortMatch[1] : null;
    const canonical = SHORT_LINK_HOSTS.has(host)
      ? `https://${host}/${code || ''}/`
      : `https://www.tiktok.com/t/${code || ''}/`;
    return socialInfo('tiktok', 'short_link', originalUrl, canonical, code, true);
  }

  const videoMatch = path.match(/@([^/]+)\/(video|photo)\/(\d{5,})/i) ||
    path.match(/\/(video|photo)\/(\d{5,})/i);
  if (videoMatch) {
    const username = videoMatch.length === 4 ? videoMatch[1] : null;
    const kind = videoMatch.length === 4 ? videoMatch[2] : videoMatch[1];
    const id = videoMatch.length === 4 ? videoMatch[3] : videoMatch[2];
    const prefix = username ? `/@${username}` : '';
    return socialInfo(
      'tiktok', kind.toLowerCase(), originalUrl,
      `https://www.tiktok.com${prefix}/${kind.toLowerCase()}/${id}/`,
      id, false
    );
  }

  const mobileMatch = path.match(/^\/v\/(\d{5,})\.html$/i);
  if (mobileMatch) {
    return socialInfo('tiktok', 'video', originalUrl, `https://m.tiktok.com/v/${mobileMatch[1]}.html`, mobileMatch[1], false);
  }
  return null;
}

function detectFacebookUrl(url, originalUrl) {
  const host = String(url.hostname || '').toLowerCase();
  if (!hostMatchesDomain(host, ['facebook.com', 'fb.com', 'fb.watch', 'fb.me'])) return null;
  const path = url.pathname;
  const segments = path.split('/').filter(Boolean);

  // Short / shared links must be expanded to learn the real video.
  if (host === 'fb.watch' || segments[0] === 'share') {
    const code = segments[segments.length - 1] || null;
    const canonical = host === 'fb.watch' && segments[0] !== 'share'
      ? `https://fb.watch/${code}/`
      : `https://www.facebook.com/${segments.join('/')}/`;
    return socialInfo('facebook', 'shared', originalUrl, canonical, null, true);
  }

  const reelMatch = path.match(/\/(?:reel|reels)\/(\d{5,})/i);
  if (reelMatch) {
    return socialInfo('facebook', 'reel', originalUrl, `https://www.facebook.com/reel/${reelMatch[1]}/`, reelMatch[1], false);
  }

  const watchId = url.searchParams.get('v') || url.searchParams.get('video_id');
  if (/^\d{5,}$/.test(watchId || '')) {
    return socialInfo('facebook', 'watch', originalUrl, `https://www.facebook.com/watch/?v=${watchId}`, watchId, false);
  }

  const videosMatch =
    path.match(/^\/([^/]+)\/videos\/(\d{5,})/i) ||
    path.match(/\/(?:videos|video)\/(\d{5,})/i);
  if (videosMatch) {
    const id = videosMatch[videosMatch.length - 1];
    const owner = videosMatch.length === 3 ? videosMatch[1] : null;
    const canonical = owner && !/^(watch|reel|videos)$/i.test(owner)
      ? `https://www.facebook.com/${owner}/videos/${id}/`
      : `https://www.facebook.com/watch/?v=${id}`;
    return socialInfo('facebook', 'public_video', originalUrl, canonical, id, false);
  }

  const fbid = url.searchParams.get('fbid');
  const photoMatch = path.match(/\/photos\/[^/]+\/(\d{5,})/i);
  if ((fbid && /^\d{5,}$/.test(fbid)) || photoMatch) {
    const id = photoMatch ? photoMatch[1] : fbid;
    return socialInfo('facebook', 'photo', originalUrl, `https://www.facebook.com/photo/?fbid=${id}`, id, false);
  }

  const storyFbid = url.searchParams.get('story_fbid');
  const postsMatch = path.match(/\/(?:posts|permalink)\/(\d{5,})/i);
  if (storyFbid || postsMatch) {
    const id = storyFbid || postsMatch[1];
    const pageId = url.searchParams.get('id');
    const canonical = /^[A-Za-z0-9_-]+$/.test(pageId || '')
      ? `https://www.facebook.com/permalink.php?story_fbid=${id}&id=${pageId}`
      : `https://www.facebook.com/posts/${id}/`;
    return socialInfo('facebook', 'post', originalUrl, canonical, id, false);
  }

  // Generic fallback for other public facebook.com permalinks: keep the
  // path, keep only essential identifier parameters (v / fbid /
  // story_fbid / id), drop every tracking parameter.
  const keep = new URL('https://www.facebook.com/');
  keep.pathname = path.replace(/\/{2,}/g, '/');
  for (const key of ['v', 'video_id', 'fbid', 'story_fbid', 'id']) {
    const value = url.searchParams.get(key);
    if (value && !TRACKING_PARAMS.has(key.toLowerCase())) keep.searchParams.set(key, value);
  }
  const mediaType = /photo/i.test(path) ? 'photo' : 'video';
  return socialInfo(
    'facebook', mediaType, originalUrl, keep.href,
    extractFacebookId(url.href), false
  );
}

function detectPinterestUrl(url, originalUrl) {
  if (!isPinterestHost(url.hostname)) return null;
  const host = String(url.hostname || '').toLowerCase();
  const isShort = host === 'pin.it' || host.endsWith('.pin.it');
  const id = extractPinId(url.href);
  if (isShort) {
    const segments = url.pathname.split('/').filter(Boolean);
    const code = segments[0] || '';
    return socialInfo(
      'pinterest', 'pin', originalUrl,
      `https://pin.it/${code}/`, id, true
    );
  }
  if (!id) return null;
  return socialInfo(
    'pinterest', 'pin', originalUrl,
    `https://www.pinterest.com/pin/${id}/`, id, false
  );
}

function detectThreadsUrl(url, originalUrl) {
  if (!isThreadsHost(url.hostname)) return null;
  const code = extractThreadsCode(url.href);
  if (!code) return null;
  const path = url.pathname;
  if (/\/share\//i.test(path)) {
    return socialInfo(
      'threads', 'post', originalUrl,
      `https://www.threads.com/share/${code}/`, code, true
    );
  }
  const userMatch = path.match(/\/@([^/?#]+)\/post\//i);
  if (userMatch) {
    return socialInfo(
      'threads', 'post', originalUrl,
      `https://www.threads.com/@${userMatch[1]}/post/${code}/`, code, false
    );
  }
  if (/\/t\//i.test(path)) {
    return socialInfo(
      'threads', 'post', originalUrl,
      `https://www.threads.com/t/${code}/`, code, true
    );
  }
  return socialInfo(
    'threads', 'post', originalUrl,
    `https://www.threads.com/post/${code}/`, code, false
  );
}

function detectVkUrl(url, originalUrl) {
  if (!isVkHost(url.hostname)) return null;
  const id = normalizeVkVideoId(url.href);
  if (!id) return null;
  const host = String(url.hostname || '').toLowerCase();
  const isClip = /clip/i.test(url.pathname);
  const canonicalHost = host === 'vkvideo.ru' ? 'vkvideo.ru' : 'vk.com';
  return socialInfo(
    'vk', isClip ? 'clip' : 'video', originalUrl,
    `https://${canonicalHost}/${isClip ? 'clip' : 'video'}${id}`,
    id, host === 'vk.me'
  );
}

function detectVimeoUrl(url, originalUrl) {
  if (!isVimeoHost(url.hostname)) return null;
  const id = extractVimeoId(url.href);
  if (!id) return null;
  const hash = extractVimeoHash(url.href);
  const canonical = `https://vimeo.com/${id}${hash ? `?h=${encodeURIComponent(hash)}` : ''}`;
  return socialInfo('vimeo', 'video', originalUrl, canonical, id, false);
}

function detectDailymotionUrl(url, originalUrl) {
  if (!isDailymotionHost(url.hostname)) return null;
  const id = extractDailymotionId(url.href);
  if (!id) return null;
  const host = String(url.hostname || '').toLowerCase();
  if (host === 'dai.ly' || host.endsWith('.dai.ly')) {
    return socialInfo(
      'dailymotion', 'video', originalUrl,
      `https://dai.ly/${id}/`, id, true
    );
  }
  return socialInfo(
    'dailymotion', 'video', originalUrl,
    `https://www.dailymotion.com/video/${id}`, id, false
  );
}

function detectXUrl(url, originalUrl) {
  const host = String(url.hostname || '').toLowerCase();
  if (host === 't.co' || host.endsWith('.t.co')) {
    const code = url.pathname.split('/').filter(Boolean)[0] || '';
    if (!/^[A-Za-z0-9]{3,}$/.test(code)) return null;
    return socialInfo(
      'x', 'short_link', originalUrl, `https://t.co/${code}`, code, true
    );
  }
  if (!isXHost(host)) return null;
  const status = extractXStatus(url.href);
  if (!status) return null;
  const canonical = status.username
    ? `https://x.com/${status.username}/status/${status.id}`
    : `https://x.com/i/status/${status.id}`;
  return socialInfo('x', 'post', originalUrl, canonical, status.id, false);
}

function detectRedNoteUrl(url, originalUrl) {
  if (!isRedNoteHost(url.hostname)) return null;
  const host = String(url.hostname || '').toLowerCase();
  if (isRedNoteShortHost(host)) {
    const segments = url.pathname.split('/').filter(Boolean);
    if (!segments.length) return null;
    let kind = '';
    let code = '';
    if (segments.length >= 2 && /^(o|a|m|s)$/i.test(segments[0])) {
      kind = segments[0].toLowerCase();
      code = segments[1];
    } else {
      code = segments[0];
    }
    if (!/^[A-Za-z0-9_-]{3,}$/.test(code)) return null;
    const canonical = kind
      ? `https://${host}/${kind}/${code}`
      : `https://${host}/${code}`;
    return socialInfo('rednote', 'short_link', originalUrl, canonical, code, true);
  }
  const id = extractRedNoteId(url.href);
  if (!id) return null;
  const canonical = new URL(`https://www.xiaohongshu.com/explore/${id}`);
  const token = url.searchParams.get('xsec_token');
  const source = url.searchParams.get('xsec_source');
  if (token) canonical.searchParams.set('xsec_token', token);
  if (source) canonical.searchParams.set('xsec_source', source);
  return socialInfo('rednote', 'note', originalUrl, canonical.href, id, false);
}

function normalizeSocialUrl(input, expectedPlatform) {
  const parsed = extractUrlCandidate(input);
  if (!parsed) return null;
  const originalUrl = parsed.href;
  parsed.protocol = 'https:';
  parsed.hash = '';

  const info =
    detectInstagramUrl(parsed, originalUrl) ||
    detectTikTokUrl(parsed, originalUrl) ||
    detectFacebookUrl(parsed, originalUrl) ||
    detectPinterestUrl(parsed, originalUrl) ||
    detectThreadsUrl(parsed, originalUrl) ||
    detectVkUrl(parsed, originalUrl) ||
    detectVimeoUrl(parsed, originalUrl) ||
    detectDailymotionUrl(parsed, originalUrl) ||
    detectXUrl(parsed, originalUrl) ||
    detectRedNoteUrl(parsed, originalUrl);
  if (!info) return null;
  if (expectedPlatform && info.platform !== expectedPlatform) return null;
  return info;
}

// Backwards-friendly alias: platform detection == normalization result.
function detectSocialPlatform(input, expectedPlatform) {
  return normalizeSocialUrl(input, expectedPlatform);
}

function approvedSocialHosts(platform) {
  if (platform === 'tiktok') return ['tiktok.com'];
  if (platform === 'instagram') return ['instagram.com', 'instagr.am'];
  if (platform === 'facebook') return ['facebook.com', 'fb.com', 'fb.watch', 'fb.me'];
  if (platform === 'pinterest') return PINTEREST_HOSTS;
  if (platform === 'threads') return ['threads.com', 'threads.net'];
  if (platform === 'vk') return ['vk.com', 'vkvideo.ru', 'vk.me'];
  if (platform === 'vimeo') return ['vimeo.com'];
  if (platform === 'dailymotion') return ['dailymotion.com', 'dai.ly'];
  if (platform === 'x') return ['x.com', 'twitter.com', 't.co'];
  if (platform === 'rednote') {
    return ['xiaohongshu.com', 'rednote.com', 'xhslink.com', 'xhslink.cn'];
  }
  return [];
}

function assertSafeSocialUrl(url, platform) {
  if (url.protocol !== 'https:') {
    throw new ApiError(502, 'That link redirected somewhere we cannot follow safely.', 'UNSAFE_REDIRECT');
  }
  if (url.username || url.password || isPrivateOrLocalHost(url.hostname)) {
    throw new ApiError(502, 'That link redirected somewhere we cannot follow safely.', 'UNSAFE_REDIRECT');
  }
  if (!hostMatchesDomain(url.hostname, approvedSocialHosts(platform))) {
    throw new ApiError(502, 'That short link did not lead to a supported social media page.', 'UNSAFE_REDIRECT');
  }
}

async function cancelResponseBody(res) {
  try {
    if (res && res.body) await res.body.cancel();
  } catch {
    /* already consumed or closed */
  }
}

/*
 * Expand a short link by following redirects manually. Every hop is
 * re-validated, the hop count and per-hop timeout are capped, and bodies
 * are cancelled instead of downloaded. Returns a fresh normalized info
 * object for the final canonical URL (originalUrl is preserved).
 */
// Cookie header built from a Threads snapshot (for share-link expansion).
function threadsCookieHeader() {
  try {
    const snapshot = pickCookieSnapshot('threads');
    if (!snapshot) return '';
    const pairs = fs
      .readFileSync(snapshot.path, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => {
        const parts = line.replace(/^#HttpOnly_/, '').split('\t');
        return parts.length >= 7 ? `${parts[5]}=${parts[6]}` : null;
      })
      .filter(Boolean);
    return pairs.join('; ').slice(0, 8000);
  } catch {
    return '';
  }
}

async function expandSocialShortLink(info, options = {}) {
  if (!info || !info.needsExpansion) return info;
  const timeoutMs = options.timeoutMs || EXPAND_TIMEOUT_MS;
  let current = new URL(info.normalizedUrl);
  // Threads serves /share/<code> links to browser agents as a JS shell with
  // no redirect, but redirects crawler agents (facebookexternalhit, curl,
  // bots) straight to the canonical post. Expansion therefore uses Meta's
  // crawler UA for Threads (plus a Threads cookie snapshot when available);
  // every hop is still re-validated below.
  const isThreads = info.platform === 'threads';
  const expansionCookie = isThreads ? threadsCookieHeader() : '';
  // RedNote's xhslink.com / xhslink.cn short links answer HEAD with a bare
  // 404 (no Location header) and only redirect on GET. Their first redirect
  // already carries the full note id plus xsec_token, so expansion stops at
  // the first recognised note URL instead of following it on to a /404 page.
  const isRedNote = info.platform === 'rednote';
  const finishExpanded = (expanded) => {
    expanded.originalUrl = info.originalUrl;
    console.log(
      `[resolve] expanded ${info.platform} short link -> ${expanded.normalizedUrl} (mediaType=${expanded.mediaType})`
    );
    return expanded;
  };

  for (let hop = 0; hop <= MAX_SHORT_LINK_REDIRECTS; hop += 1) {
    assertSafeSocialUrl(current, info.platform);
    let res;
    try {
      const hopHeaders = {
        'user-agent': isThreads
          ? 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)'
          : DESKTOP_UA,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        ...(expansionCookie ? { cookie: expansionCookie } : {}),
      };
      // HEAD first: expansion only needs the Location header, and the final
      // hop would otherwise download a full page (Threads shells are
      // ~260 KB) just to discard it. Fall back to GET when HEAD is refused.
      res = await fetch(current, {
        method: isRedNote ? 'GET' : 'HEAD',
        redirect: 'manual',
        headers: hopHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!isRedNote && (res.status === 405 || res.status === 501)) {
        await cancelResponseBody(res);
        res = await fetch(current, {
          method: 'GET',
          redirect: 'manual',
          headers: hopHeaders,
          signal: AbortSignal.timeout(timeoutMs),
        });
      }
    } catch (error) {
      throw new ApiError(
        502,
        'Could not expand that short link. Paste the full link from the app and try again.',
        'LINK_EXPANSION_FAILED'
      );
    }

    const isRedirect = [301, 302, 303, 307, 308].includes(res.status);
    const location = res.headers.get('location');
    await cancelResponseBody(res);
    if (!isRedirect || !location) break;
    if (hop === MAX_SHORT_LINK_REDIRECTS) {
      throw new ApiError(
        502,
        'That short link kept redirecting. Paste the full link from the app and try again.',
        'LINK_EXPANSION_FAILED'
      );
    }
    let next;
    try {
      next = new URL(location, current);
    } catch {
      throw new ApiError(502, 'That short link returned an invalid destination.', 'LINK_EXPANSION_FAILED');
    }
    next.protocol = 'https:';
    next.hash = '';
    assertSafeSocialUrl(next, info.platform);
    // The redirect target is already a complete, recognised post URL (for
    // example xhslink -> xiaohongshu.com/explore/<id>?xsec_token=… or t.co ->
    // x.com/<user>/status/<id>). Return it now: fetching the final page can
    // land on a login/404 shell that loses the note id or token.
    const early = normalizeSocialUrl(next.href, info.platform);
    if (early && !early.needsExpansion) return finishExpanded(early);
    current = next;
  }

  const expanded = normalizeSocialUrl(current.href, info.platform);
  if (!expanded) {
    // The redirect landed on a valid platform page our strict patterns do
    // not recognize (for example an Instagram profile page). Hand the
    // canonical URL back untouched; the resolver will produce the final,
    // specific error if it cannot use it.
    return {
      ...info,
      normalizedUrl: current.href,
      url: current,
      mediaType: info.mediaType === 'short_link' || info.mediaType === 'shared' ? 'video' : info.mediaType,
      needsExpansion: false,
    };
  }
  return finishExpanded(expanded);
}

// Expansion is best-effort at the handler layer: if it fails, the resolvers
// still get a chance with the original normalized URL instead of a hard failure.
async function expandSocialInfoSafely(info, label) {
  try {
    return await expandSocialShortLink(info);
  } catch (error) {
    console.warn(`[${label}] short-link expansion failed, continuing with original link:`, error.message);
    return info;
  }
}

// Short-lived cache of successful resolutions only. Failures and private
// content are never stored, and media-token URLs stay fresh because the
// TTL is far shorter than the tokens' own expiry.
function getResolveCache(key) {
  const cached = resolveResultCache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.at > RESOLVE_CACHE_TTL_MS) {
    resolveResultCache.delete(key);
    return null;
  }
  return cached.data;
}

function setResolveCache(key, data) {
  if (!RESOLVE_CACHE_TTL_MS) return;
  if (resolveResultCache.size >= RESOLVE_CACHE_LIMIT) {
    const oldest = resolveResultCache.keys().next().value;
    if (oldest) resolveResultCache.delete(oldest);
  }
  resolveResultCache.set(key, { at: Date.now(), data });
}

function logResolution(fields) {
  const parts = [
    `platform=${fields.platform || 'unknown'}`,
    `mediaType=${fields.mediaType || 'unknown'}`,
    `service=${fields.service || 'unknown'}`,
    `status=${fields.status || 'unknown'}`,
    `durationMs=${fields.durationMs || 0}`,
  ];
  if (fields.errorCategory) parts.push(`error=${fields.errorCategory}`);
  console.log(`[resolve] ${parts.join(' ')}`);
}



/* ------------------------------------------------------------------ */
/* Social URL helpers                                                  */
/* ------------------------------------------------------------------ */

const PINTEREST_HOSTS = [
  'pinterest.com',
  'pinterest.co.uk',
  'pinterest.ca',
  'pinterest.com.au',
  'pinterest.de',
  'pinterest.fr',
  'pinterest.es',
  'pinterest.it',
  'pinterest.jp',
  'pinterest.co.kr',
  'pinterest.com.mx',
  'pinterest.com.br',
  'pin.it',
];

function hostIs(hostname, domains) {
  return hostMatchesDomain(hostname, domains);
}

function isPinterestHost(hostname) {
  return hostIs(hostname, PINTEREST_HOSTS);
}

function extractPinId(value) {
  const match = String(value || '').match(
    /\/pin\/(?:[^/?#]*?--)?(\d+)(?=[/?#]|$)/i
  );
  return match ? match[1] : null;
}

function isInstagramHost(hostname) {
  return hostIs(hostname, ['instagram.com', 'instagr.am']);
}

function isThreadsHost(hostname) {
  return hostIs(hostname, ['threads.com', 'threads.net']);
}

function extractThreadsCode(value) {
  const text = String(value || '');
  const match =
    text.match(/\/(?:@[^/?#]+\/)?post\/([A-Za-z0-9_-]{5,})/i) ||
    text.match(/\/t\/([A-Za-z0-9_-]{5,})/i) ||
    text.match(/\/share\/([A-Za-z0-9_-]{5,})/i);
  return match ? match[1] : null;
}

function isThreadsCdnHost(hostname) {
  return hostIs(hostname, ['cdninstagram.com', 'fbcdn.net', 'fbsbx.com']);
}

function isFacebookHost(hostname) {
  return hostIs(hostname, ['facebook.com', 'fb.com', 'fb.watch', 'fb.me']);
}

function extractFacebookId(value) {
  const text = String(value || '');
  const patterns = [
    /\/videos\/(?:[^/?#]+\/)?(\d{5,})/i,
    /\/reel\/(\d{5,})/i,
    /[?&]v=(\d{5,})/i,
    /[?&]video_id=(\d{5,})/i,
    /[?&]fbid=(\d{5,})/i,
    /\/photos\/[^/?#]+\/(\d{5,})/i,
    /\/posts\/(\d{5,})/i,
    /[?&]story_fbid=(\d{5,})/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[1];
  }
  return null;
}

function isVkHost(hostname) {
  return hostIs(hostname, ['vk.com', 'vkvideo.ru', 'vk.me']);
}

function normalizeVkVideoId(value) {
  const text = String(value || '').trim();
  if (!text) return null;

  try {
    const url = new URL(text);
    if (isVkHost(url.hostname)) {
      const oid = url.searchParams.get('oid');
      const vid = url.searchParams.get('id') || url.searchParams.get('video_id');
      if (oid && vid && /^-?\d+$/.test(oid) && /^\d+$/.test(vid)) {
        return `${Number(oid)}_${vid}`;
      }
    }
  } catch {
    /* plain ids and share text are handled below */
  }

  const match =
    text.match(/(?:video|clip)(-?\d+)_(\d+)/i) ||
    text.match(/(?:^|\s)(-?\d+)_(\d+)(?:\s|$)/);
  return match ? `${match[1]}_${match[2]}` : null;
}

function extractVkUrl(input) {
  const text = String(input || '').trim();
  const match = text.match(/https?:\/\/[^\s<>"'`]+/i);
  const candidate = match ? match[0].replace(/[)\],.;!?]+$/g, '') : text;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    const id = normalizeVkVideoId(text);
    return id ? new URL(`https://vk.com/video${id}`) : null;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!isVkHost(url.hostname)) return null;
  const id = normalizeVkVideoId(url.href);
  if (!id) return null;
  return new URL(`https://vk.com/video${id}`);
}

function isVimeoHost(hostname) {
  return hostIs(hostname, ['vimeo.com']);
}

function extractVimeoId(value) {
  const text = String(value || '').trim();
  if (/^\d{5,}$/.test(text)) return text;

  let url;
  try {
    url = new URL(text.match(/https?:\/\/[^\s<>"'`]+/i)?.[0] || text);
  } catch {
    return null;
  }
  if (!isVimeoHost(url.hostname)) return null;

  const direct = url.pathname.match(/\/(?:video\/)?(\d{5,})(?:\/|$)/);
  if (direct) return direct[1];

  const trailing = url.pathname.match(/\/(\d{5,})\/?$/);
  return trailing ? trailing[1] : null;
}

function extractVimeoHash(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    return '';
  }
  const query = url.searchParams.get('h');
  if (query && /^[A-Za-z0-9]+$/.test(query)) return query;

  const id = extractVimeoId(url.href);
  if (!id) return '';
  const match = url.pathname.match(
    new RegExp(`/${escapeRegExp(id)}/([A-Za-z0-9]+)/?$`)
  );
  return match ? match[1] : '';
}

function extractVimeoUrl(input) {
  const text = String(input || '').trim();
  const match = text.match(/https?:\/\/[^\s<>"'`]+/i);
  const candidate = match ? match[0].replace(/[)\],.;!?]+$/g, '') : text;
  const id = extractVimeoId(candidate);
  if (!id) return null;

  let url;
  try {
    url = new URL(candidate);
  } catch {
    url = new URL(`https://vimeo.com/${id}`);
  }
  if (!isVimeoHost(url.hostname)) return null;
  const hash = extractVimeoHash(url.href);
  const canonical = new URL(`https://vimeo.com/${id}`);
  if (hash) canonical.searchParams.set('h', hash);
  return canonical;
}

function isDailymotionHost(hostname) {
  return hostIs(hostname, ['dailymotion.com', 'dai.ly']);
}

function extractDailymotionId(value) {
  const text = String(value || '').trim();
  if (/^[A-Za-z0-9]{5,}$/.test(text) && !/^https?:/i.test(text)) return text;

  let url;
  try {
    url = new URL(text.match(/https?:\/\/[^\s<>"'`]+/i)?.[0] || text);
  } catch {
    return null;
  }
  if (!isDailymotionHost(url.hostname)) return null;

  const match =
    url.pathname.match(
      /\/(?:video|embed\/video|hub\/[^/]+\/video)\/([A-Za-z0-9]+)/i
    ) || url.pathname.match(/^\/([A-Za-z0-9]{5,})\/?$/);
  return match ? match[1] : null;
}

function extractDailymotionUrl(input) {
  const text = String(input || '').trim();
  const match = text.match(/https?:\/\/[^\s<>"'`]+/i);
  const candidate = match ? match[0].replace(/[)\],.;!?]+$/g, '') : text;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!isDailymotionHost(url.hostname)) return null;
  if (!extractDailymotionId(url.href)) return null;
  url.protocol = 'https:';
  url.hash = '';
  return url;
}

function isPinterestCdnHost(hostname) {
  return hostIs(hostname, ['pinimg.com']);
}

function isFacebookCdnHost(hostname) {
  return hostIs(hostname, ['fbcdn.net', 'fbsbx.com']);
}

function isBoxlandHost(hostname) {
  return hostIs(hostname, ['boxland.app']);
}

function isVkCdnHost(hostname) {
  return hostIs(hostname, ['okcdn.ru', 'userapi.com', 'vkuservideo.net', 'vk-cdn.net']);
}

function isVimeoCdnHost(hostname) {
  return (
    hostIs(hostname, ['vimeocdn.com']) ||
    String(hostname || '').toLowerCase() === 'player.vimeo.com'
  );
}

function isDailymotionCdnHost(hostname) {
  return hostIs(hostname, ['dmcdn.net', 'dailymotion.com']);
}

function isXHost(hostname) {
  return hostIs(hostname, ['x.com', 'twitter.com', 't.co']);
}

function isXCdnHost(hostname) {
  return hostIs(hostname, ['twimg.com']);
}

function extractXStatus(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    return null;
  }
  if (!isXHost(url.hostname)) return null;
  const host = String(url.hostname || '').toLowerCase();
  if (host === 't.co' || host.endsWith('.t.co')) return null;
  const path = url.pathname;
  const match =
    path.match(/^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{5,})(?:\/|$)/i) ||
    path.match(/^\/i\/web\/status(?:es)?\/(\d{5,})(?:\/|$)/i) ||
    path.match(/^\/i\/status(?:es)?\/(\d{5,})(?:\/|$)/i) ||
    path.match(/^\/status(?:es)?\/(\d{5,})(?:\/|$)/i);
  if (!match) return null;
  const id = match[2] || match[1];
  let username = match.length === 3 && match[1] ? match[1] : '';
  if (/^(i|web|intent|share|home|search)$/i.test(username)) username = '';
  return { id, username };
}

function isRedNoteHost(hostname) {
  return hostIs(hostname, ['xiaohongshu.com', 'rednote.com', 'xhslink.com', 'xhslink.cn']);
}

function isRedNoteShortHost(hostname) {
  return hostIs(hostname, ['xhslink.com', 'xhslink.cn']);
}

function isRedNoteCdnHost(hostname) {
  return hostIs(hostname, ['xhscdn.com', 'rednotecdn.com']);
}

function extractRedNoteId(value) {
  const text = String(value || '').trim();
  if (REDNOTE_NOTE_ID_RE.test(text)) return text.toLowerCase();
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!isRedNoteHost(url.hostname)) return null;
  const match =
    url.pathname.match(
      /\/(?:explore|discovery\/item|notes?|note)\/([0-9a-f]{24})(?:\/|$)/i
    ) ||
    url.pathname.match(/\/user\/profile\/[0-9a-f]+\/([0-9a-f]{24})(?:\/|$)/i);
  if (match) return match[1].toLowerCase();
  for (const key of ['noteId', 'note_id', 'id']) {
    const candidate = url.searchParams.get(key) || '';
    if (REDNOTE_NOTE_ID_RE.test(candidate)) return candidate.toLowerCase();
  }
  return null;
}

const REDNOTE_NOTE_ID_RE = /^[0-9a-f]{24}$/i;

/* ------------------------------------------------------------------ */
/* Resolver adapters                                                   */
/* ------------------------------------------------------------------ */

const requestLog = new Map();

function unixSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n > 1e12 ? n / 1000 : n);
}

function textValue(value) {
  if (value && typeof value === 'object') {
    return String(value.text || value.caption || value.title || '').trim();
  }
  return String(value || '').trim();
}

function usernameFromUrl(value) {
  try {
    const match = new URL(String(value || '')).pathname.match(/\/@([^/]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  } catch {
    return '';
  }
}

function normalizeSocialAuthor(value, info) {
  const fallback = usernameFromUrl(info && info.normalizedUrl) || info.platform;
  if (typeof value === 'string') {
    const nickname = value.replace(/^@/, '').trim();
    return {
      username: nickname.replace(/\s+/g, '') || fallback,
      nickname: nickname || fallback,
      avatar: null,
      verified: false,
    };
  }
  if (!value || typeof value !== 'object') {
    return {
      username: fallback,
      nickname: fallback,
      avatar: null,
      verified: false,
    };
  }
  const nickname = String(
    value.nickname ||
      value.full_name ||
      value.name ||
      value.display_name ||
      value.username ||
      value.handle ||
      fallback
  ).trim();
  const username = String(
    value.username ||
      value.handle ||
      value.user ||
      value.name ||
      nickname ||
      fallback
  )
    .replace(/^@/, '')
    .trim();
  const avatar = normalizeMediaUrl(
    value.avatar ||
      value.avatar_url ||
      value.profile_pic_url ||
      value.profile_picture ||
      value.thumbnail
  );
  return {
    username: username || fallback,
    nickname: nickname || username || fallback,
    avatar: avatar ? mediaProxy(avatar) : null,
    verified: Boolean(value.verified || value.is_verified),
  };
}

function normalizeStats(payload) {
  const source =
    payload && payload.stats && typeof payload.stats === 'object'
      ? payload.stats
      : payload || {};
  return {
    plays: toCount(
      source.plays ??
        source.views ??
        source.view_count ??
        source.play_count ??
        payload.view_count ??
        payload.play_count
    ),
    likes: toCount(
      source.likes ?? source.like_count ?? payload.like_count
    ),
    comments: toCount(
      source.comments ?? source.comment_count ?? payload.comment_count
    ),
    shares: toCount(
      source.shares ?? source.reposts ?? source.repost_count ?? payload.repost_count
    ),
  };
}

function normalizeMediaUrl(value, hostCheck = isAllowedMediaHost) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (isPrivateOrLocalHost(url.hostname)) return null;
  if (typeof hostCheck === 'function' && !hostCheck(url.hostname)) return null;
  return url.href;
}

function proxiedMedia(url, filename = '') {
  if (!url) return null;
  return filename
    ? mediaProxy(url, { download: true, filename })
    : mediaProxy(url);
}

function mediaFilename(username, id, suffix, ext) {
  const base = sanitizeFilename(
    `${username || 'media'}-${id || 'post'}${suffix ? `-${suffix}` : ''}`
  );
  return `${base || 'media'}.${String(ext || 'mp4').replace(/^\./, '')}`;
}

/* --- Boxland (primary for Instagram/TikTok/Pinterest/Facebook) ----- */

let boxlandInFlight = 0;
let boxlandKeyCursor = 0;
let boxlandUsageDate = '';
let boxlandKeyUsage = [];

function boxlandTodayUtc(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function ensureBoxlandUsageToday(now = new Date(), minLength = 0) {
  const today = boxlandTodayUtc(now);
  const needed = Math.max(BOXLAND_API_KEYS.length, Number(minLength) || 0);
  if (boxlandUsageDate !== today) {
    boxlandUsageDate = today;
    boxlandKeyUsage = Array.from({ length: needed }, () => 0);
  } else if (boxlandKeyUsage.length < needed) {
    boxlandKeyUsage = [
      ...boxlandKeyUsage,
      ...Array.from({ length: needed - boxlandKeyUsage.length }, () => 0),
    ];
  }
  return today;
}

function resetBoxlandDailyUsage(now = new Date()) {
  boxlandUsageDate = boxlandTodayUtc(now);
  boxlandKeyUsage = Array.from(
    { length: BOXLAND_API_KEYS.length },
    () => 0
  );
}

function getBoxlandKeyUsage(index, now = new Date()) {
  ensureBoxlandUsageToday(now, index + 1);
  return boxlandKeyUsage[index] || 0;
}

function isBoxlandKeyAvailable(index, now = new Date()) {
  return getBoxlandKeyUsage(index, now) < BOXLAND_DAILY_LIMIT_PER_KEY;
}

function recordBoxlandKeyUse(index, now = new Date()) {
  ensureBoxlandUsageToday(now, index + 1);
  boxlandKeyUsage[index] = (boxlandKeyUsage[index] || 0) + 1;
  return boxlandKeyUsage[index];
}

function exhaustBoxlandKey(index, now = new Date()) {
  ensureBoxlandUsageToday(now, index + 1);
  boxlandKeyUsage[index] = BOXLAND_DAILY_LIMIT_PER_KEY;
  return boxlandKeyUsage[index];
}

// Each resolve starts with the next key in the list, then falls through the
// remaining keys in order. With one key this is a no-op; with several keys the
// daily/minute quotas are spread across all of them instead of always hitting
// the first key first.
function boxlandKeyOrder(total, start = 0) {
  const count = Math.max(0, Number(total) || 0);
  if (!count) return [];
  const offset = ((Number(start) || 0) % count + count) % count;
  return Array.from({ length: count }, (_, index) => (offset + index) % count);
}

// Rotated key order with keys that hit today's per-key cap removed. The
// cursor still advances past skipped keys so rotation stays spread out.
function boxlandUsableKeyOrder(total, start = 0, now = new Date()) {
  ensureBoxlandUsageToday(now, total);
  return boxlandKeyOrder(total, start).filter(
    (index) => (boxlandKeyUsage[index] || 0) < BOXLAND_DAILY_LIMIT_PER_KEY
  );
}

function buildBoxlandUrl(base, target) {
  if (String(base).includes('{url}')) {
    return base.replace(/\{url\}/g, encodeURIComponent(target));
  }
  const url = new URL(base);
  if (!/\/video\/info\/?$/i.test(url.pathname)) {
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/video/info`.replace(
      /\/{2,}/g,
      '/'
    );
  }
  url.searchParams.set('url', target);
  return url.href;
}

function boxlandFormats(payload) {
  const formats = [];
  const listed = Array.isArray(payload && payload.formats)
    ? payload.formats
    : [];
  for (const raw of listed) {
    if (!raw || typeof raw !== 'object') continue;
    const download = normalizeMediaUrl(
      raw.download_url || raw.url || raw.download
    );
    if (!download) continue;
    const ext = String(
      raw.ext || extensionFromUrl(download, '')
    )
      .toLowerCase()
      .replace(/^\./, '');
    const kind =
      String(raw.kind || '').toLowerCase() ||
      (['m4a', 'mp3', 'aac', 'ogg', 'opus'].includes(ext) ? 'audio' : 'video');
    formats.push({
      download,
      ext: ext || (kind === 'audio' ? 'm4a' : 'mp4'),
      kind,
      size: Number(raw.size) || 0,
      label: String(raw.label || ''),
      id: String(raw.id || ''),
      hasAudio: raw.has_audio === true || raw.hasAudio === true,
    });
  }

  if (!formats.length && payload && (payload.type === 'video' || payload.video)) {
    const direct = normalizeMediaUrl(
      payload.video || payload.download_url || payload.download
    );
    if (direct) {
      formats.push({
        download: direct,
        ext: extensionFromUrl(direct, '.mp4').replace(/^\./, ''),
        kind: 'video',
        size: 0,
        label: '',
        id: '',
        hasAudio: true,
      });
    }
  }
  return formats;
}

function boxlandPhotoItems(payload) {
  const values = [];
  const seen = new Set();
  const add = (raw) => {
    const value =
      typeof raw === 'string'
        ? raw
        : raw && typeof raw === 'object'
          ? raw.url ||
            raw.download_url ||
            raw.src ||
            raw.image ||
            raw.thumbnail
          : '';
    const normalized = normalizeMediaUrl(value);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      values.push(normalized);
    }
  };

  if (Array.isArray(payload && payload.photos)) {
    for (const photo of payload.photos) add(photo);
  }
  if (!values.length && payload && ['photos', 'photo', 'image'].includes(payload.type)) {
    add(payload.download_url);
    add(payload.url);
    add(payload.image);
    // Only use the thumbnail when the payload exposes no full-size image.
    if (!values.length) add(payload.thumbnail);
  }
  if (!values.length && Array.isArray(payload && payload.images)) {
    for (const image of payload.images) add(image);
  }
  return values;
}

function boxlandFormatRank(format) {
  const label = String((format && format.label) || '');
  const height = Number((label.match(/(\d{3,4})\s*p/i) || [])[1]) || 0;
  return height * 1e9 + (Number(format && format.size) || 0);
}

// Boxland returns video and audio as separate files. Store the pair
// under an unguessable token so /api/ytdlp/media can mux them with ffmpeg
// before streaming; direct video-only downloads would be silent.
function boxlandMergedMedia(
  format,
  audioFormat,
  filename,
  ffmpegAvailable,
  inputUrl = '',
  platform = ''
) {
  if (!ffmpegAvailable || !format || !audioFormat || format.hasAudio) return null;
  const token = storeYtDlpMedia({
    kind: 'boxland-merge',
    platform,
    cookiesPath: platform ? cookiesForPlatform(platform) : '',
    directVideoUrl: format.download,
    directAudioUrl: audioFormat.download,
    // Kept server-side only: if Boxland's audio file turns out to be
    // unavailable at download time, the merge falls back to yt-dlp.
    inputUrl: String(inputUrl || ''),
    filename,
    ext: 'mp4',
  });
  return {
    url: `/api/ytdlp/media?t=${token}`,
    download:
      `/api/ytdlp/media?t=${token}&dl=1&fn=` + encodeURIComponent(filename),
  };
}

function mapBoxlandPayload(payload, info, options = {}) {
  if (!payload || typeof payload !== 'object') return null;
  const ffmpegAvailable =
    typeof options.ffmpegAvailable === 'boolean'
      ? options.ffmpegAvailable
      : FFMPEG_AVAILABLE;

  const formats = boxlandFormats(payload);
  const videoFormats = formats
    .filter(
      (format) =>
        format.kind !== 'audio' &&
        ['mp4', 'webm', 'mov', 'm4v', 'video'].includes(format.ext)
    )
    .sort((a, b) => boxlandFormatRank(b) - boxlandFormatRank(a));
  const audioFormat = formats.find(
    (format) =>
      format.kind === 'audio' ||
      ['m4a', 'mp3', 'aac', 'ogg', 'opus'].includes(format.ext)
  );
  const photos = boxlandPhotoItems(payload);
  // The requested platform wins; Boxland's own `platform` field is only a
  // fallback for direct/mapped calls without a normalized info object.
  const source = String(
    (info && info.platform) || payload.platform || 'instagram'
  ).toLowerCase();
  const id = String(payload.id || info.mediaId || '').trim();
  const author = normalizeSocialAuthor(payload.author || payload.user, info);
  const title = String(
    payload.title || payload.description || ''
  ).trim();
  const coverUrl = normalizeMediaUrl(
    payload.thumbnail || payload.cover || payload.image
  );
  const createdAt = unixSeconds(
    payload.created_at || payload.createdAt || payload.taken_at || payload.timestamp
  );
  const duration = Number(payload.duration) || null;
  const stats = normalizeStats(payload);
  const permalink = String(payload.url || info.normalizedUrl || '');

  if (photos.length) {
    const images = photos.map((source, index) => {
      const filename = mediaFilename(
        author.username,
        id,
        index + 1,
        extensionFromUrl(source, '.jpg')
      );
      return {
        kind: 'image',
        source,
        url: mediaProxy(source),
        download: proxiedMedia(source, filename),
        poster: null,
      };
    });
    return {
      ok: true,
      source,
      engine: 'boxland',
      id,
      type: 'photos',
      title,
      description: '',
      createdAt,
      duration,
      author,
      stats,
      cover: coverUrl ? mediaProxy(coverUrl) : images[0].url,
      video: null,
      audio: null,
      images,
      permalink,
    };
  }

  const videoFormat = videoFormats[0];
  if (!videoFormat) return null;

  const videoExt = videoFormat.ext === 'video' ? 'mp4' : videoFormat.ext;
  const videoName = mediaFilename(author.username, id, '', videoExt);
  const mergedVideo = boxlandMergedMedia(
    videoFormat,
    audioFormat,
    videoName,
    ffmpegAvailable,
    info.normalizedUrl,
    source
  );
  const videoUrl = mergedVideo
    ? mergedVideo.url
    : mediaProxy(videoFormat.download);
  const videoDownload = mergedVideo
    ? mergedVideo.download
    : proxiedMedia(videoFormat.download, videoName);

  let audio = null;
  const mp3Name = mediaFilename(author.username, id, '', 'mp3');
  if (audioFormat) {
    const audioName = mediaFilename(
      author.username,
      id,
      'audio',
      audioFormat.ext
    );
    audio = {
      url: mediaProxy(audioFormat.download),
      download: proxiedMedia(audioFormat.download, audioName),
      title: '',
    };
    if (ffmpegAvailable) {
      if (String(audioFormat.ext).toLowerCase() === 'mp3') {
        // Boxland already returns a real MP3 file — no transcoding needed.
        audio.mp3Url = audio.url;
        audio.mp3 = audio.download;
      } else {
        // Other audio containers (m4a, aac, …) are transcoded to MP3 on
        // demand by the direct-audio token handler.
        const mp3Token = storeYtDlpMedia({
          kind: 'direct-audio',
          platform: source,
          directAudioUrl: audioFormat.download,
          // Only used if Boxland's audio URL fails at download time.
          inputUrl: String((info && info.normalizedUrl) || ''),
          ext: audioFormat.ext,
          filename: audioName,
          audioOnly: true,
        });
        const mp3Url = `/api/ytdlp/media?t=${mp3Token}&fmt=mp3`;
        audio.mp3Url = mp3Url;
        audio.mp3 = `${mp3Url}&dl=1&fn=${encodeURIComponent(mp3Name)}`;
      }
    }
  } else if (ffmpegAvailable && videoFormat.hasAudio) {
    // Combined Boxland video with no separate audio format: keep a token for
    // its stream so the MP3 handler can extract the soundtrack on demand.
    const mp3Token = storeYtDlpMedia({
      kind: 'direct-audio',
      platform: source,
      directAudioUrl: videoFormat.download,
      inputUrl: String((info && info.normalizedUrl) || ''),
      ext: videoExt,
      filename: videoName,
      audioOnly: true,
    });
    const mp3Url = `/api/ytdlp/media?t=${mp3Token}&fmt=mp3`;
    const mp3Download = `${mp3Url}&dl=1&fn=${encodeURIComponent(mp3Name)}`;
    audio = {
      url: mp3Url,
      download: mp3Download,
      mp3: mp3Download,
      mp3Url,
      title: '',
      converted: true,
    };
  }

  const qualities = videoFormats.slice(0, 6).map((format) => {
    const ext = format.ext === 'video' ? 'mp4' : format.ext;
    const filename = mediaFilename(author.username, id, '', ext);
    const merged = boxlandMergedMedia(
      format,
      audioFormat,
      filename,
      ffmpegAvailable,
      info.normalizedUrl,
      source
    );
    return {
      quality: format.label || format.ext.toUpperCase(),
      url: merged ? merged.url : mediaProxy(format.download),
      download: merged ? merged.download : proxiedMedia(format.download, filename),
    };
  });

  return {
    ok: true,
    source,
    engine: 'boxland',
    id,
    type: 'video',
    title,
    description: '',
    createdAt,
    duration,
    author,
    stats,
    cover: coverUrl ? mediaProxy(coverUrl) : null,
    video: {
      url: videoUrl,
      download: videoDownload,
      hasAudio: Boolean(videoFormat.hasAudio || mergedVideo),
      qualities,
    },
    audio,
    images: [],
    permalink,
  };
}

async function requestBoxland(key, base, inputUrl, timeoutMs) {
  let endpoint;
  try {
    endpoint = buildBoxlandUrl(base, inputUrl);
  } catch {
    return { ok: false, status: 0, code: 'invalid_endpoint', transient: true };
  }

  const started = Date.now();
  let res;
  try {
    res = await fetch(endpoint, {
      headers: {
        'x-api-key': key,
        accept: 'application/json',
        'user-agent': DESKTOP_UA,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(
        Math.max(1000, Math.min(timeoutMs, BOXLAND_TIMEOUT_MS))
      ),
    });
  } catch (error) {
    return {
      ok: false,
      status: 0,
      code: error && error.name === 'TimeoutError' ? 'timeout' : 'network',
      transient: true,
      durationMs: Date.now() - started,
    };
  }

  let text = '';
  try {
    const length = Number(res.headers.get('content-length') || 0);
    if (length > 2 * 1024 * 1024) {
      return {
        ok: false,
        status: res.status,
        code: 'response_too_large',
        transient: true,
        durationMs: Date.now() - started,
      };
    }
    text = await res.text();
    if (text.length > 2 * 1024 * 1024) {
      return {
        ok: false,
        status: res.status,
        code: 'response_too_large',
        transient: true,
        durationMs: Date.now() - started,
      };
    }
  } catch {
    return {
      ok: false,
      status: res.status,
      code: 'read_failed',
      transient: true,
      durationMs: Date.now() - started,
    };
  }

  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    /* handled below */
  }

  if (!res.ok) {
    const code =
      (payload && payload.error && payload.error.code) || `http_${res.status}`;
    const message =
      (payload && payload.error && payload.error.message) || '';
    return {
      ok: false,
      status: res.status,
      code,
      message,
      terminal:
        res.status === 422 ||
        code === 'no_media' ||
        code === 'unsupported_or_unavailable',
      transient: res.status >= 500 || res.status === 429,
      durationMs: Date.now() - started,
    };
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      ok: false,
      status: res.status,
      code: 'invalid_response',
      transient: true,
      durationMs: Date.now() - started,
    };
  }

  return {
    ok: true,
    status: res.status,
    payload,
    durationMs: Date.now() - started,
  };
}

async function resolveViaBoxland(info) {
  if (!BOXLAND_CONFIGURED || !info || !BOXLAND_PLATFORMS.has(info.platform)) {
    return null;
  }
  if (!providerAllowed(info.platform, 'boxland')) return null;
  const label = `${info.platform}-resolve`;
  if (boxlandInFlight >= BOXLAND_MAX_CONCURRENCY) {
    console.warn(`[${label}] boxland busy; falling back to yt-dlp`);
    return null;
  }

  boxlandInFlight += 1;
  const started = Date.now();
  const deadline = started + BOXLAND_TOTAL_TIMEOUT_MS;
  const keyStart = boxlandKeyCursor % BOXLAND_API_KEYS.length;
  boxlandKeyCursor = (keyStart + 1) % BOXLAND_API_KEYS.length;
  const keyOrder = boxlandUsableKeyOrder(BOXLAND_API_KEYS.length, keyStart);
  try {
    if (!keyOrder.length) {
      console.warn(
        `[${label}] boxland daily limit reached for all keys ` +
          `(${BOXLAND_DAILY_LIMIT_PER_KEY}/key/day); falling back to yt-dlp`
      );
      return null;
    }
    for (const keyIndex of keyOrder) {
      if (!isBoxlandKeyAvailable(keyIndex)) {
        console.warn(
          `[${label}] boxland key=${keyIndex + 1}/${
            BOXLAND_API_KEYS.length
          } daily limit reached; skipping today`
        );
        continue;
      }
      for (let baseIndex = 0; baseIndex < BOXLAND_API_BASES.length; baseIndex += 1) {
        let result = null;
        let attempt = 0;
        // One bounded retry for transient network/5xx failures. Rate limits
        // (429) are not retried on the same key; the next key is tried
        // instead so a per-key quota does not burn the whole budget.
        while (attempt < 2) {
          const remaining = deadline - Date.now();
          if (remaining < 1000) {
            console.warn(
              `[${label}] boxland total timeout after ${Date.now() - started}ms`
            );
            return null;
          }
          if (!isBoxlandKeyAvailable(keyIndex)) {
            result = {
              ok: false,
              status: 429,
              code: 'daily_limit_reached',
              transient: false,
              durationMs: 0,
            };
            break;
          }
          recordBoxlandKeyUse(keyIndex);
          result = await requestBoxland(
            BOXLAND_API_KEYS[keyIndex],
            BOXLAND_API_BASES[baseIndex],
            info.normalizedUrl,
            remaining
          );
          if (
            result &&
            ['daily_limit_reached', 'invalid_api_key', 'account_blocked'].includes(
              result.code
            )
          ) {
            exhaustBoxlandKey(keyIndex);
          }
          const retryable =
            !result.ok &&
            result.transient &&
            result.status !== 429 &&
            result.code !== 'invalid_endpoint' &&
            result.code !== 'response_too_large' &&
            (result.status === 0 || result.status >= 500);
          if (!retryable || attempt === 1) break;
          attempt += 1;
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 250);
            timer.unref();
          });
        }
        if (result && result.ok) {
          const data = mapBoxlandPayload(result.payload, info);
          if (data) {
            console.log(
              `[${label}] provider=boxland status=success key=${
                keyIndex + 1
              }/${BOXLAND_API_KEYS.length} endpoint=${
                baseIndex + 1
              }/${BOXLAND_API_BASES.length} type=${data.type} durationMs=${
                Date.now() - started
              }`
            );
            return data;
          }
          console.warn(
            `[${label}] boxland key=${keyIndex + 1} endpoint=${
              baseIndex + 1
            } status=${result.status} reason=no_usable_media`
          );
        } else {
          console.warn(
            `[${label}] boxland key=${keyIndex + 1}/${
              BOXLAND_API_KEYS.length
            } endpoint=${baseIndex + 1}/${BOXLAND_API_BASES.length} status=${
              result.status || 0
            } reason=${result.code || 'unknown'} durationMs=${
              result.durationMs || 0
            }`
          );
          if (result.terminal) return null;
          // This key is done for today: do not try its other endpoints,
          // move straight to the next key.
          if (result.code === 'daily_limit_reached') break;
        }
      }
    }
    return null;
  } finally {
    boxlandInFlight = Math.max(0, boxlandInFlight - 1);
  }
}

/* --- Threads public API ------------------------------------------- */

function buildThreadsApiUrl(base, target) {
  if (String(base).includes('{url}')) {
    return base.replace(/\{url\}/g, encodeURIComponent(target));
  }
  const url = new URL(base);
  url.searchParams.set('url', target);
  return url.href;
}

function mapThreadsApiPayload(payload, info) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.status === false) return null;

  const rawType = String(payload.type || '').toLowerCase();
  const id = String(
    payload.id || payload.pk || payload.code || info.mediaId || ''
  ).trim();
  const author = normalizeSocialAuthor(
    payload.author || payload.user || payload.owner,
    info
  );
  const title = textValue(
    payload.title ||
      payload.caption ||
      payload.description ||
      payload.text ||
      ''
  );
  const createdAt = unixSeconds(
    payload.created_at || payload.createdAt || payload.taken_at || payload.timestamp
  );
  const duration = Number(payload.duration) || null;
  const stats = normalizeStats(payload);
  const coverUrl = normalizeMediaUrl(
    payload.image || payload.thumbnail || payload.cover
  );
  const permalink = String(payload.url || info.normalizedUrl || '');

  const imageUrl = normalizeMediaUrl(
    payload.image || payload.thumbnail || payload.cover
  );
  const downloadUrl = normalizeMediaUrl(payload.download);
  const videoUrl = normalizeMediaUrl(payload.video);

  if (rawType === 'video' || videoUrl) {
    if (!videoUrl) return null;
    const videoName = mediaFilename(author.username, id, '', 'mp4');
    const videoFile = downloadUrl || videoUrl;
    return {
      ok: true,
      source: 'threads',
      engine: 'threads-api',
      id,
      type: 'video',
      title,
      description: '',
      createdAt,
      duration,
      author,
      stats,
      cover: coverUrl ? mediaProxy(coverUrl) : null,
      video: {
        url: mediaProxy(videoUrl),
        download: proxiedMedia(videoFile, videoName),
        hasAudio: true,
      },
      audio: null,
      images: [],
      permalink,
    };
  }

  const photoItems = [];
  const addPhoto = (raw) => {
    const source =
      typeof raw === 'string'
        ? raw
        : raw && typeof raw === 'object'
          ? raw.download_url ||
            raw.download ||
            raw.url ||
            raw.src ||
            raw.image
          : '';
    const preview =
      typeof raw === 'object' && raw
        ? raw.url || raw.image || raw.thumbnail || raw.src || source
        : source;
    const download = normalizeMediaUrl(source);
    const shown = normalizeMediaUrl(preview) || download;
    if (!download && !shown) return;
    const key = `${shown || ''}|${download || ''}`;
    if (photoItems.some((item) => item.key === key)) return;
    photoItems.push({ key, preview: shown || download, download: download || shown });
  };
  if (Array.isArray(payload.images)) {
    for (const image of payload.images) addPhoto(image);
  }
  if (downloadUrl || imageUrl) {
    addPhoto({
      url: imageUrl || downloadUrl,
      download_url: downloadUrl || imageUrl,
    });
  }

  if (photoItems.length) {
    const images = photoItems.map((item, index) => {
      const filename = mediaFilename(
        author.username,
        id,
        photoItems.length > 1 ? index + 1 : '',
        extensionFromUrl(item.download, '.jpg')
      );
      return {
        kind: 'image',
        source: item.download,
        url: mediaProxy(item.preview),
        download: proxiedMedia(item.download, filename),
        poster: null,
      };
    });
    return {
      ok: true,
      source: 'threads',
      engine: 'threads-api',
      id,
      type: 'photos',
      title,
      description: '',
      createdAt,
      duration,
      author,
      stats,
      cover: mediaProxy(imageUrl) || images[0].url,
      video: null,
      audio: null,
      images,
      permalink,
    };
  }

  return null;
}

async function resolveViaThreadsApi(info) {
  if (!THREADS_API_ENABLED || !THREADS_API_URL) return null;
  if (!info || !providerAllowed('threads', 'threads-api')) return null;
  let endpoint;
  try {
    endpoint = buildThreadsApiUrl(THREADS_API_URL, info.normalizedUrl);
  } catch {
    return null;
  }

  const started = Date.now();
  try {
    const res = await fetch(endpoint, {
      headers: {
        accept: 'application/json, text/plain, */*',
        'user-agent': DESKTOP_UA,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(THREADS_API_TIMEOUT_MS),
    });
    const length = Number(res.headers.get('content-length') || 0);
    if (length > 2 * 1024 * 1024) {
      console.warn('[threads-resolve] public API response too large');
      return null;
    }
    const text = await res.text();
    if (text.length > 2 * 1024 * 1024) {
      console.warn('[threads-resolve] public API response too large');
      return null;
    }
    if (!res.ok) {
      console.warn(
        `[threads-resolve] provider=public-api status=${res.status} durationMs=${
          Date.now() - started
        }`
      );
      return null;
    }
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      console.warn('[threads-resolve] public API returned invalid JSON');
      return null;
    }
    const data = mapThreadsApiPayload(payload, info);
    if (!data) {
      console.warn('[threads-resolve] public API returned no usable media');
      return null;
    }
    console.log(
      `[threads-resolve] provider=public-api status=success type=${
        data.type
      } durationMs=${Date.now() - started}`
    );
    return data;
  } catch (error) {
    console.warn(
      `[threads-resolve] provider=public-api status=failed durationMs=${
        Date.now() - started
      }:`,
      String((error && error.message) || '').slice(0, 200)
    );
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Platform resolvers                                                  */
/* ------------------------------------------------------------------ */

const PLATFORM_ERROR_MESSAGES = {
  tiktok:
    'Could not read this video. It may be private, deleted, or region-locked.',
  facebook:
    'Could not read this post. It may be private, deleted, or require login.',
  pinterest:
    'Could not read this pin. It may be private, deleted, or require login.',
  vk:
    'Could not read this VK video. It may be private, deleted, or region-locked.',
  vimeo:
    'Could not read this Vimeo video. It may be private, deleted, or region-locked.',
  dailymotion:
    'Could not read this Dailymotion video. It may be private, deleted, or region-locked.',
  x:
    'Could not read this post. It may be private, deleted, or contain no downloadable video or photo.',
  rednote:
    'Could not read this RedNote post. It may be private, deleted, or region-locked.',
};

/* (resolveYtDlpOnly was removed: VK now races scraping vs yt-dlp, and
   every other yt-dlp-only caller has its own multi-stage resolver.) */

// Boxland-first platforms: try every configured Boxland key/endpoint
// (round-robin starting key), then fall back to yt-dlp + ffmpeg.
async function resolveBoxlandThenYtDlp(info, message, timeoutMs, options = {}) {
  maybePruneMergedTempFiles();
  const started = Date.now();
  const label = `${info.platform}-resolve`;
  const boxlandAllowed =
    BOXLAND_CONFIGURED && providerAllowed(info.platform, 'boxland');
  const ytdlpAllowed =
    YT_DLP_ENABLED && providerAllowed(info.platform, 'ytdlp');

  if (boxlandAllowed) {
    try {
      const data = await resolveViaBoxland(info);
      if (data && !isSilentVideoData(data)) return data;
      if (data) {
        // Boxland returned a video with no audio track and no separate audio
        // file to merge - yt-dlp may still find (and merge) the audio.
        console.warn(
          `[${label}] provider=boxland status=silent_video; trying yt-dlp merge`
        );
      }
    } catch (error) {
      console.warn(
        `[${label}] boxland failed unexpectedly:`,
        String((error && error.message) || '').slice(0, 200)
      );
    }
  }
  if (options.signal && options.signal.aborted) {
    throw new ApiError(502, message, 'NO_MEDIA');
  }
  if (!ytdlpAllowed) {
    console.warn(
      `[${label}] provider=boxland status=disabled_or_empty; yt-dlp disabled for ${info.platform}`
    );
    throw new ApiError(502, message, 'NO_MEDIA');
  }

  const fallbackStarted = Date.now();
  try {
    const data = await resolveViaYtDlp(
      info.platform,
      info.normalizedUrl,
      timeoutMs,
      options.signal ? { signal: options.signal } : {}
    );
    console.log(
      `[${label}] provider=ytdlp status=success durationMs=${
        Date.now() - fallbackStarted
      } totalMs=${Date.now() - started}`
    );
    return data;
  } catch (error) {
    console.warn(
      `[${label}] provider=ytdlp status=failed durationMs=${
        Date.now() - fallbackStarted
      } totalMs=${Date.now() - started}:`,
      String((error && error.message) || '').slice(0, 200)
    );
    throw new ApiError(502, message, 'NO_MEDIA');
  }
}

/* --- Pinterest: OmniDL backend (gallery-dl) + page/CDN fallback ------ */

// OmniDL's Pinterest backend runs gallery-dl first and falls back to yt-dlp.
// We keep that order, then add a direct Pinterest page/CDN scrape, Boxland and
// finally yt-dlp. gallery-dl is optional: when it is not installed the page
// scrape takes over immediately.
const PINTEREST_RESOLVER_ORDER = ['omnidl+btch', 'pinterest', 'boxland', 'ytdlp'];

function defaultGalleryDlPath() {
  const explicit = String(process.env.GALLERY_DL_PATH || '').trim();
  if (explicit) return explicit;
  const bundled = path.join(
    __dirname,
    'tools',
    process.platform === 'win32' ? 'gallery-dl.exe' : 'gallery-dl'
  );
  try {
    if (fs.existsSync(bundled)) return bundled;
  } catch {
    /* fall through to PATH */
  }
  return 'gallery-dl';
}
let GALLERY_DL_PATH = defaultGalleryDlPath();
let GALLERY_DL_ENABLED = !envDisabled(process.env.GALLERY_DL_ENABLED);
let GALLERY_DL_TIMEOUT_MS = boundedEnvNumber(
  'GALLERY_DL_TIMEOUT_MS',
  30_000,
  5_000,
  120_000
);
let GALLERY_DL_MAX_CONCURRENT = boundedEnvNumber(
  'GALLERY_DL_MAX_CONCURRENT',
  2,
  1,
  8
);
let PINTEREST_PAGE_TIMEOUT_MS = boundedEnvNumber(
  'PINTEREST_PAGE_TIMEOUT_MS',
  15_000,
  5_000,
  60_000
);

let galleryDlInFlight = 0;
let galleryDlUnavailable = false;

const PINTEREST_IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'];

function pinterestDateSeconds(value) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const number = Number(text);
    if (!Number.isFinite(number) || number <= 0) return null;
    return Math.round(number > 1e12 ? number / 1000 : number);
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? Math.round(parsed / 1000) : null;
}

function pinterestDurationSeconds(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value).trim())) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return null;
    // Pinterest video_list durations are milliseconds; gallery-dl reports
    // seconds. Values above 10 minutes in seconds are almost always ms.
    return Math.round(number > 3600 ? number / 1000 : number);
  }
  const iso = String(value)
    .trim()
    .match(/^P(?:T)?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
  if (!iso) return null;
  const seconds =
    (Number(iso[1]) || 0) * 3600 +
    (Number(iso[2]) || 0) * 60 +
    (Number(iso[3]) || 0);
  return seconds > 0 ? Math.round(seconds) : null;
}

function decodeHtmlAttribute(value) {
  return String(value || '')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function extensionWithoutDot(value, fallback = '') {
  return String(value || '')
    .toLowerCase()
    .replace(/^\./, '')
    .split('?')[0]
    .split('#')[0] || fallback;
}

function pinterestAuthorFrom(raw, info) {
  if (!raw || typeof raw !== 'object') {
    return normalizeSocialAuthor(raw || 'pinterest', info);
  }
  const username =
    typeof raw.username === 'string'
      ? raw.username
      : typeof raw.user === 'string'
        ? raw.user
        : '';
  return normalizeSocialAuthor(
    {
      username,
      nickname:
        raw.full_name ||
        raw.name ||
        raw.nickname ||
        raw.display_name ||
        username,
      avatar:
        raw.image_xlarge_url ||
        raw.image_large_url ||
        raw.image_medium_url ||
        raw.image_small_url ||
        raw.avatar ||
        raw.thumbnail,
      verified: raw.verified || raw.is_verified,
    },
    info
  );
}

function pinterestTitleFrom(pin) {
  const title = textValue(
    pin.title ||
      pin.grid_title ||
      pin.closeup_unified_title ||
      pin.seo_title ||
      ''
  );
  const description = textValue(
    pin.description ||
      pin.closeup_description ||
      pin.grid_description ||
      pin.closeup_unified_description ||
      ''
  );
  return {
    title: title || description,
    description: description && description !== title ? description : '',
  };
}

function pinterestStatsFrom(pin) {
  let likes = 0;
  const reactions = pin && pin.reaction_counts;
  if (reactions && typeof reactions === 'object') {
    for (const value of Object.values(reactions)) {
      likes += Number(value) || 0;
    }
  }
  const repins = toCount(pin && pin.repin_count);
  return {
    plays: 0,
    likes: likes || repins,
    comments: toCount(pin && pin.comment_count),
    shares: repins,
  };
}

function pinterestImageUrl(value) {
  if (!value) return null;
  if (typeof value === 'string') return normalizeMediaUrl(value);
  if (typeof value !== 'object') return null;
  return normalizeMediaUrl(
    value.url ||
      (value.orig && value.orig.url) ||
      (value.image && value.image.url) ||
      value.src ||
      value.thumbnail
  );
}

function addPinterestImage(images, seen, value) {
  const url = pinterestImageUrl(value);
  if (url && !seen.has(url)) {
    seen.add(url);
    images.push(url);
  }
}

function pinterestImagesFromPin(pin) {
  const images = [];
  const seen = new Set();
  if (!pin || typeof pin !== 'object') return images;
  if (pin.images && typeof pin.images === 'object') {
    addPinterestImage(
      images,
      seen,
      pin.images.orig ||
        pin.images['736x'] ||
        pin.images['564x'] ||
        pin.images['474x'] ||
        pin.images
    );
  }
  const slots =
    pin.carousel_data && Array.isArray(pin.carousel_data.carousel_slots)
      ? pin.carousel_data.carousel_slots
      : [];
  for (const slot of slots) {
    if (!slot || typeof slot !== 'object') continue;
    addPinterestImage(images, seen, slot.images);
    if (slot.image) addPinterestImage(images, seen, slot.image);
  }
  const pages =
    pin.story_pin_data && Array.isArray(pin.story_pin_data.pages)
      ? pin.story_pin_data.pages
      : [];
  for (const page of pages) {
    const blocks = page && Array.isArray(page.blocks) ? page.blocks : [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      addPinterestImage(images, seen, block.image);
      if (block.images) addPinterestImage(images, seen, block.images);
    }
  }
  return images;
}

// Pinterest video pins are often HLS-only (gallery-dl gives a `ytdl:` .m3u8
// with no MP4 _fallback). Instead of discarding them (which made the page
// scraper return the poster image as a "photo"), register a token that
// remuxes the HLS stream to MP4 with ffmpeg at download time.
function hlsRemuxToken(hlsUrl, info, filename) {
  if (!FFMPEG_AVAILABLE) return null;
  let parsed;
  try {
    parsed = new URL(String(hlsUrl || ''));
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    isPrivateOrLocalHost(parsed.hostname) ||
    !isPinterestCdnHost(parsed.hostname)
  ) {
    return null;
  }
  const token = storeYtDlpMedia({
    kind: 'hls-remux',
    platform: 'pinterest',
    cookiesPath: '',
    directVideoUrl: parsed.href,
    inputUrl: String((info && info.normalizedUrl) || ''),
    filename: filename || 'pinterest-video.mp4',
    ext: 'mp4',
  });
  return {
    url: `/api/ytdlp/media?t=${token}`,
    download:
      `/api/ytdlp/media?t=${token}&dl=1&fn=` +
      encodeURIComponent(filename || 'pinterest-video.mp4'),
  };
}

async function fetchPinterestHlsText(url, referer = 'https://www.pinterest.com/') {
  const res = await fetch(url, {
    headers: {
      'user-agent': DESKTOP_UA,
      accept: '*/*',
      referer,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HLS playlist returned ${res.status}`);
  const text = await res.text();
  if (text.length > 2 * 1024 * 1024) throw new Error('HLS playlist too large');
  return text;
}

function hlsSegmentFileUrls(playlistText, baseUrl) {
  const files = [];
  const seen = new Set();
  const add = (uri) => {
    if (!uri) return;
    try {
      const url = new URL(uri, baseUrl);
      url.hash = '';
      if (!seen.has(url.href)) {
        seen.add(url.href);
        files.push(url.href);
      }
    } catch {
      /* ignore malformed lines */
    }
  };
  for (const rawLine of String(playlistText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP')) {
      const attrs = parseHlsAttributes(line.slice(line.indexOf(':') + 1));
      if (attrs.URI) add(attrs.URI);
      continue;
    }
    if (line.startsWith('#')) continue;
    add(line);
  }
  return files;
}

// Pinterest HLS playlists reference byte ranges of a single fragmented-MP4
// file per variant (plus a separate audio file). ffmpeg's HLS demuxer
// mishandles those ranges, so resolve the master playlist to the underlying
// media file URLs and remux those directly. Returns null for classic
// multi-file HLS (caller falls back to feeding the .m3u8 to ffmpeg).
async function resolvePinterestHlsFiles(masterUrl, platform = 'pinterest') {
  const referer =
    platform === 'vk' ? 'https://vk.com/' : 'https://www.pinterest.com/';
  const hostAllowed = (hostname) =>
    platform === 'vk' ? isVkCdnHost(hostname) : isPinterestCdnHost(hostname);
  const master = await fetchPinterestHlsText(masterUrl, referer);
  const variants = parseDailymotionMaster(master, masterUrl);
  if (!variants.length) return null;
  const best = variants.reduce((winner, variant) =>
    (variant.bandwidth || 0) > (winner.bandwidth || 0) ? variant : winner
  );
  const variantText = await fetchPinterestHlsText(best.url, referer);
  const videoFiles = hlsSegmentFileUrls(variantText, best.url).filter(
    (url) => normalizeMediaUrl(url) && hostAllowed(new URL(url).hostname)
  );
  if (videoFiles.length !== 1) return null;

  let audioUrl = null;
  const audioMatch = master.match(
    /#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO[^\r\n]*URI="([^"]+)"/i
  );
  if (audioMatch) {
    try {
      const audioPlaylistUrl = new URL(audioMatch[1], masterUrl).href;
      const audioText = await fetchPinterestHlsText(audioPlaylistUrl, referer);
      const audioFiles = hlsSegmentFileUrls(audioText, audioPlaylistUrl).filter(
        (url) => normalizeMediaUrl(url) && hostAllowed(new URL(url).hostname)
      );
      if (audioFiles.length === 1) audioUrl = audioFiles[0];
    } catch {
      audioUrl = null;
    }
  }
  return { videoUrl: videoFiles[0], audioUrl };
}

function pinterestVideoCandidate(value) {
  if (!value || typeof value !== 'object') return null;
  const url = normalizeMediaUrl(value.url || value.contentUrl || value.src);
  if (!url || isHlsUrl(url)) return null;
  const ext = extensionWithoutDot(
    value.extension || extensionFromUrl(url, ''),
    'mp4'
  );
  if (!['mp4', 'webm', 'mov', 'm4v', 'video'].includes(ext)) return null;
  return {
    url,
    ext: ext === 'video' ? 'mp4' : ext,
    width: Number(value.width) || 0,
    height: Number(value.height) || 0,
    duration: pinterestDurationSeconds(value.duration),
    thumbnail: pinterestImageUrl(value.thumbnail || value.thumbnail_url),
  };
}

function addPinterestVideo(videos, seen, value) {
  const candidate = pinterestVideoCandidate(value);
  if (!candidate || seen.has(candidate.url)) return;
  seen.add(candidate.url);
  videos.push(candidate);
}

function pinterestVideosFromPin(pin, info) {
  const videos = [];
  const seen = new Set();
  if (!pin || typeof pin !== 'object') return videos;
  const lists = [];
  if (pin.videos && typeof pin.videos === 'object') {
    if (Array.isArray(pin.videos.video_list)) lists.push(pin.videos.video_list);
    else if (pin.videos.video_list && typeof pin.videos.video_list === 'object') {
      lists.push(Object.values(pin.videos.video_list));
    }
    addPinterestVideo(videos, seen, pin.videos);
  }
  const slots =
    pin.carousel_data && Array.isArray(pin.carousel_data.carousel_slots)
      ? pin.carousel_data.carousel_slots
      : [];
  for (const slot of slots) {
    if (slot && slot.videos) {
      if (Array.isArray(slot.videos.video_list)) lists.push(slot.videos.video_list);
      else if (slot.videos.video_list) {
        lists.push(Object.values(slot.videos.video_list));
      }
      addPinterestVideo(videos, seen, slot.videos);
    }
  }
  const pages =
    pin.story_pin_data && Array.isArray(pin.story_pin_data.pages)
      ? pin.story_pin_data.pages
      : [];
  for (const page of pages) {
    const blocks = page && Array.isArray(page.blocks) ? page.blocks : [];
    for (const block of blocks) {
      if (block && block.video) addPinterestVideo(videos, seen, block.video);
      if (block && block.videos) {
        if (Array.isArray(block.videos.video_list)) lists.push(block.videos.video_list);
        else if (block.videos.video_list) lists.push(Object.values(block.videos.video_list));
        addPinterestVideo(videos, seen, block.videos);
      }
    }
  }
  for (const list of lists) {
    for (const value of list) addPinterestVideo(videos, seen, value);
  }
  if (!videos.length) {
    // HLS-only pin: offer an ffmpeg-remuxed MP4 instead of nothing (the
    // caller then treats this as a video pin, not a photo).
    for (const list of lists) {
      const hlsEntry = list.find(
        (value) =>
          value &&
          typeof value === 'object' &&
          isHlsUrl(String(value.url || ''))
      );
      if (!hlsEntry) continue;
      const remux = hlsRemuxToken(hlsEntry.url, info, 'pinterest-video.mp4');
      if (remux) {
        videos.push({
          url: remux.url,
          download: remux.download,
          preset: true,
          ext: 'mp4',
          width: Number(hlsEntry.width) || 0,
          height: Number(hlsEntry.height) || 0,
          duration: pinterestDurationSeconds(hlsEntry.duration),
          thumbnail: pinterestImageUrl(
            hlsEntry.thumbnail || hlsEntry.thumbnail_url
          ),
        });
      }
      break;
    }
  }
  return videos.sort(
    (a, b) => b.height - a.height || b.width - a.width
  );
}

function buildPinterestMedia(info, options) {
  const engine = options.engine || 'pinterest';
  const id = String(options.id || info.mediaId || 'pin');
  const title = String(options.title || '').trim();
  const description = String(options.description || '').trim();
  const author = options.author || normalizeSocialAuthor('pinterest', info);
  const stats = options.stats || { plays: 0, likes: 0, comments: 0, shares: 0 };
  const createdAt = options.createdAt || null;
  const videos = Array.isArray(options.videos) ? options.videos : [];
  const images = Array.isArray(options.images) ? options.images : [];
  const coverUrl = normalizeMediaUrl(options.coverUrl) || images[0] || null;

  if (videos.length) {
    const best = videos[0];
    const videoName = mediaFilename(author.username, id, '', best.ext || 'mp4');
    const qualities = videos.slice(0, 6).map((video, index) => {
      const suffix = index === 0 ? '' : String(index + 1);
      return {
        quality:
          video.height > 0
            ? `${video.height}p`
            : video.width > 0
              ? `${video.width}w`
              : String(video.ext || 'mp4').toUpperCase(),
        url: video.preset ? video.url : mediaProxy(video.url),
        download: video.preset
          ? video.download
          : proxiedMedia(
              video.url,
              mediaFilename(author.username, id, suffix, video.ext || 'mp4')
            ),
      };
    });
    return {
      ok: true,
      source: 'pinterest',
      engine,
      id,
      type: 'video',
      title,
      description,
      createdAt,
      duration: best.duration || pinterestDurationSeconds(options.duration),
      author,
      stats,
      cover: coverUrl ? mediaProxy(coverUrl) : null,
      video: {
        url: best.preset ? best.url : mediaProxy(best.url),
        download: best.preset ? best.download : proxiedMedia(best.url, videoName),
        hasAudio: true,
        qualities,
      },
      audio: null,
      images: [],
      permalink: String(options.permalink || info.normalizedUrl || ''),
    };
  }

  if (!images.length) return null;

  const imageItems = images.map((source, index) => {
    const filename = mediaFilename(
      author.username,
      id,
      images.length > 1 ? String(index + 1) : '',
      extensionWithoutDot(extensionFromUrl(source, '.jpg'), 'jpg')
    );
    return {
      kind: 'image',
      source,
      url: mediaProxy(source),
      download: proxiedMedia(source, filename),
      poster: null,
    };
  });

  return {
    ok: true,
    source: 'pinterest',
    engine,
    id,
    type: 'photos',
    title,
    description,
    createdAt,
    duration: null,
    author,
    stats,
    cover: coverUrl ? mediaProxy(coverUrl) : imageItems[0].url,
    video: null,
    audio: null,
    images: imageItems,
    permalink: String(options.permalink || info.normalizedUrl || ''),
  };
}

function collectPinterestPinObjects(value, out, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 14) return;
  if (Array.isArray(value)) {
    for (const item of value) collectPinterestPinObjects(item, out, depth + 1);
    return;
  }
  if (
    (value.images || value.videos || value.carousel_data || value.story_pin_data) &&
    (value.id || value.description || value.pinner || value.grid_title)
  ) {
    out.push(value);
  }
  for (const key of Object.keys(value)) {
    if (key === 'images' || key === 'videos') continue;
    collectPinterestPinObjects(value[key], out, depth + 1);
  }
}

function parsePinterestScriptJson(html, id) {
  const pattern = new RegExp(
    `<script[^>]*id=["']${id}["'][^>]*>([\\s\\S]*?)<\\/script>`,
    'i'
  );
  const match = html.match(pattern);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function parsePinterestMetaTags(html) {
  const meta = {};
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attributes = {};
    for (const attribute of match[0].matchAll(
      /([a-zA-Z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
    )) {
      attributes[attribute[1].toLowerCase()] =
        attribute[2] != null ? attribute[2] : attribute[3];
    }
    const key = String(
      attributes.property || attributes.name || ''
    ).toLowerCase();
    if (key && attributes.content) {
      meta[key] = decodeHtmlAttribute(attributes.content);
    }
  }
  return meta;
}

function parsePinterestJsonLd(html) {
  const nodes = [];
  for (const match of html.matchAll(
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  )) {
    try {
      const parsed = JSON.parse(match[1]);
      if (Array.isArray(parsed)) nodes.push(...parsed);
      else if (parsed && typeof parsed === 'object') nodes.push(parsed);
    } catch {
      /* ignore malformed JSON-LD */
    }
  }
  return nodes.find(
    (node) =>
      node &&
      ['SocialMediaPosting', 'VideoObject', 'ImageObject', 'WebPage'].includes(
        String(node['@type'] || '')
      )
  ) || nodes[0] || null;
}

function pinterestImagesFromJsonLd(node) {
  const images = [];
  const seen = new Set();
  if (!node || typeof node !== 'object') return images;
  const add = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) add(item);
      return;
    }
    addPinterestImage(images, seen, value);
  };
  add(node.image);
  add(node.thumbnailUrl);
  if (node.thumbnail) add(node.thumbnail);
  return images;
}

function pinterestVideosFromJsonLd(node) {
  const videos = [];
  const seen = new Set();
  if (!node || typeof node !== 'object') return videos;
  const values = Array.isArray(node.video) ? node.video : [node.video];
  for (const value of values) {
    if (!value || typeof value !== 'object') continue;
    addPinterestVideo(videos, seen, {
      url: value.contentUrl || value.url,
      width: value.width,
      height: value.height,
      duration: value.duration,
      thumbnail: value.thumbnailUrl || value.thumbnail,
    });
  }
  // A bare VideoObject is also a valid JSON-LD node.
  if (String(node['@type'] || '') === 'VideoObject') {
    addPinterestVideo(videos, seen, node);
  }
  return videos;
}

function mapPinterestHtml(html, info) {
  if (!html || typeof html !== 'string') return null;
  const source = String(html);

  const candidates = [];
  for (const id of ['__PWS_INITIAL_PROPS__', '__PWS_DATA__']) {
    const parsed = parsePinterestScriptJson(source, id);
    if (parsed) collectPinterestPinObjects(parsed, candidates);
  }
  const wantedId = String(info.mediaId || '');
  const uniqueCandidates = [];
  const seenPinIds = new Set();
  for (const item of candidates) {
    const key = String(item.id || '');
    if (key && seenPinIds.has(key)) continue;
    if (key) seenPinIds.add(key);
    uniqueCandidates.push(item);
  }
  const pin =
    uniqueCandidates.find(
      (item) => wantedId && String(item.id) === wantedId
    ) ||
    // Fall back to the only pin on the page. With several unrelated pins
    // (recommendations) returning the wrong media would be worse than letting
    // Boxland/yt-dlp resolve the requested pin.
    (uniqueCandidates.length === 1 ? uniqueCandidates[0] : null);

  const jsonLd = parsePinterestJsonLd(source);
  const meta = parsePinterestMetaTags(source);

  const videos = pin ? pinterestVideosFromPin(pin, info) : [];
  const images = pin ? pinterestImagesFromPin(pin) : [];
  if (!videos.length) videos.push(...pinterestVideosFromJsonLd(jsonLd));
  if (meta['og:video'] || meta['og:video:secure_url']) {
    addPinterestVideo(
      videos,
      new Set(videos.map((video) => video.url)),
      {
        url: meta['og:video:secure_url'] || meta['og:video'],
        width: Number(meta['og:video:width']) || 0,
        height: Number(meta['og:video:height']) || 0,
        duration: meta['og:video:duration'],
      }
    );
  }
  if (!images.length) images.push(...pinterestImagesFromJsonLd(jsonLd));
  if (!images.length && meta['og:image']) {
    const image = normalizeMediaUrl(meta['og:image']);
    if (image) images.push(image);
  }

  // A video pin whose payload only exposes HLS is still a video pin. Returning
  // its poster image as a "photo" would be wrong, so let Boxland/yt-dlp try.
  const looksLikeVideoPin = Boolean(
    (pin && pin.videos && (pin.videos.video_list || pin.videos.id)) ||
      (jsonLd && jsonLd.video) ||
      meta['og:video'] ||
      meta['og:video:secure_url']
  );
  if (looksLikeVideoPin && !videos.length) return null;

  if (!videos.length && !images.length) return null;

  const titleParts = pin
    ? pinterestTitleFrom(pin)
    : {
        title: textValue(
          (jsonLd && (jsonLd.headline || jsonLd.name)) ||
            meta['og:title'] ||
            ''
        ),
        description: textValue(
          (jsonLd && (jsonLd.articleBody || jsonLd.description)) ||
            meta['og:description'] ||
            ''
        ),
      };
  const author = pin
    ? pinterestAuthorFrom(pin.pinner || pin.origin_pinner || pin.user, info)
    : normalizeSocialAuthor(
        (() => {
          const ldAuthor = jsonLd && jsonLd.author;
          if (ldAuthor && typeof ldAuthor === 'object') {
            return {
              username:
                ldAuthor.alternateName || usernameFromUrl(ldAuthor.url),
              nickname: ldAuthor.name,
              avatar: ldAuthor.image,
            };
          }
          return ldAuthor || meta['og:site_name'] || 'pinterest';
        })(),
        info
      );
  const createdAt = pin
    ? pinterestDateSeconds(pin.created_at)
    : pinterestDateSeconds(jsonLd && jsonLd.datePublished);
  const videoThumbnail = videos.find((video) => video.thumbnail);

  return buildPinterestMedia(info, {
    engine: 'pinterest',
    id: (pin && pin.id) || info.mediaId || '',
    title: titleParts.title,
    description: titleParts.description,
    createdAt,
    duration: videos[0] ? videos[0].duration : null,
    author,
    stats: pin ? pinterestStatsFrom(pin) : { plays: 0, likes: 0, comments: 0, shares: 0 },
    coverUrl:
      (videoThumbnail && videoThumbnail.thumbnail) ||
      images[0] ||
      meta['og:image'] ||
      null,
    videos,
    images,
    permalink: info.normalizedUrl,
  });
}

function mapGalleryDlRows(rows, info) {
  const videos = [];
  const images = [];
  const seenVideos = new Set();
  const seenImages = new Set();
  let first = null;

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!Array.isArray(row) || row[0] !== 3) continue;
    const meta = row[2] && typeof row[2] === 'object' ? row[2] : {};
    if (!first) first = meta;
    let rawUrl =
      typeof row[1] === 'string' && row[1]
        ? row[1]
        : typeof meta.url === 'string'
          ? meta.url
          : '';
    // gallery-dl wraps HLS manifests as `ytdl:<url>` with _ytdl_manifest set.
    if (rawUrl.startsWith('ytdl:')) rawUrl = rawUrl.slice('ytdl:'.length);

    let remuxUrl = '';
    if (isHlsUrl(rawUrl)) {
      const fallbacks = Array.isArray(meta._fallback)
        ? meta._fallback
        : typeof meta._fallback === 'string'
          ? [meta._fallback]
          : [];
      const fallback = fallbacks.find(
        (candidate) =>
          typeof candidate === 'string' &&
          !isHlsUrl(candidate) &&
          isAllowedYtDlpMediaUrl(candidate)
      );
      if (fallback) {
        rawUrl = fallback;
      } else {
        // HLS-only video pin (no MP4 fallback): remux via ffmpeg token.
        remuxUrl = normalizeMediaUrl(rawUrl);
        if (!remuxUrl || !FFMPEG_AVAILABLE) continue;
        rawUrl = remuxUrl;
      }
    }
    const url = normalizeMediaUrl(rawUrl);
    if (!url) continue;
    if (seenVideos.has(url)) continue;
    const ext = extensionWithoutDot(
      meta.extension || extensionFromUrl(url, ''),
      ''
    );

    if (PINTEREST_IMAGE_EXTENSIONS.includes(ext)) {
      if (!seenImages.has(url)) {
        seenImages.add(url);
        images.push(url);
      }
      continue;
    }

    if (isHlsUrl(url) && !remuxUrl) continue;
    seenVideos.add(url);
    const videoItem = {
      url,
      ext: ext || 'mp4',
      width: Number(meta.width) || 0,
      height: Number(meta.height) || 0,
      duration: pinterestDurationSeconds(meta.duration),
      thumbnail: pinterestImageUrl(
        meta.thumbnail ||
          meta.display_url ||
          (meta.images && meta.images.orig && meta.images.orig.url) ||
          (meta.video && meta.video.cover)
      ),
    };
    if (remuxUrl) {
      const authorName =
        (meta.pinner && meta.pinner.username) || meta.username || 'pinterest';
      const remux = hlsRemuxToken(
        remuxUrl,
        info,
        mediaFilename(authorName, String(meta.id || info.mediaId || 'pin'), '', 'mp4')
      );
      if (remux) {
        videoItem.url = remux.url;
        videoItem.download = remux.download;
        videoItem.preset = true;
        videoItem.ext = 'mp4';
      } else {
        continue;
      }
    }
    videos.push(videoItem);
  }

  videos.sort((a, b) => b.height - a.height || b.width - a.width);
  if (!videos.length && !images.length) return null;

  const meta = first || {};
  const titleParts = pinterestTitleFrom(meta);
  return buildPinterestMedia(info, {
    engine: 'omnidl',
    id: String(meta.id || meta.num || info.mediaId || ''),
    title: titleParts.title,
    description: titleParts.description,
    createdAt: pinterestDateSeconds(meta.created_at || meta.date),
    duration: videos[0] ? videos[0].duration : null,
    author: pinterestAuthorFrom(meta.pinner || meta.user || meta.uploader, info),
    stats: pinterestStatsFrom(meta),
    coverUrl:
      (videos[0] && videos[0].thumbnail) || images[0] || meta.thumbnail || null,
    videos,
    images,
    permalink: info.normalizedUrl,
  });
}

function parseGalleryDlRows(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return [];
  // `--dump-json` pretty-prints a JSON array. Parse the document first; only
  // fall back to concatenated-array / line splitting if that fails.
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      if (parsed.length && Array.isArray(parsed[0])) return parsed;
      return parsed;
    }
    if (parsed && typeof parsed === 'object') return [parsed];
  } catch {
    /* try harder below */
  }

  const rows = [];
  for (const chunk of text.split(/\r?\n(?=\[)/)) {
    const part = chunk.trim();
    if (!part) continue;
    try {
      const parsed = JSON.parse(part);
      if (Array.isArray(parsed)) {
        if (parsed.length && Array.isArray(parsed[0])) rows.push(...parsed);
        else rows.push(parsed);
      } else if (parsed && typeof parsed === 'object') {
        rows.push(parsed);
      }
    } catch {
      /* ignore non-JSON log lines */
    }
  }
  return rows;
}

function runGalleryDl(inputUrl, timeoutMs, options = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      const args = [
        '--config-ignore',
        '--dump-json',
        '--range',
        '1-31',
        '-o',
        'extractor.tiktok.audio=false',
      ];
      // Instagram/Facebook photo posts can carry a separate music track;
      // gallery-dl only emits it (as its own file row) when audio is
      // enabled. "merged" keeps the direct audio URL in the row so it can
      // be muxed onto the still image.
      if (options.audio) {
        args.push('-o', 'extractor.instagram.audio=merged');
        args.push('-o', 'extractor.facebook.audio=merged');
      }
      args.push(
        '-o',
        'extractor.retries=1',
        '-o',
        'extractor.timeout=20'
      );
      if (options.cookiesPath) args.push('--cookies', options.cookiesPath);
      args.push('--', inputUrl);
      child = spawn(GALLERY_DL_PATH, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      error.code = error.code || 'ENOENT';
      reject(error);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const onAbort = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      const error = new Error('gallery-dl aborted');
      error.code = 'ABORTED';
      finish(error);
    };
    const finish = (error, rows) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal) {
        try {
          options.signal.removeEventListener('abort', onAbort);
        } catch {
          /* older signal impls */
        }
      }
      if (error) reject(error);
      else resolve(rows);
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish(new Error('gallery-dl timed out'));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (stdout.length + chunk.length > 8 * 1024 * 1024) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        finish(new Error('gallery-dl response too large'));
        return;
      }
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4 * 1024) stderr += chunk.toString();
    });
    child.on('error', (error) => {
      if (error && error.code === 'ENOENT') galleryDlUnavailable = true;
      finish(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      const rows = parseGalleryDlRows(stdout);
      if (!rows.length) {
        const detail = stderr.trim().split(/\r?\n/).slice(-1)[0] || '';
        const error = new Error(
          `gallery-dl exited with code ${code}${detail ? `: ${detail}` : ''}`
        );
        error.code = code === 0 ? 'EMPTY' : 'EXIT';
        finish(error);
        return;
      }
      finish(null, rows);
    });
  });
}

async function resolveViaGalleryDl(info, options = {}) {
  if (!OMNIDL_ENABLED) return null;
  if (!info || info.platform !== 'pinterest') return null;
  if (!providerAllowed('pinterest', 'omnidl')) return null;
  if (!GALLERY_DL_ENABLED || galleryDlUnavailable) return null;
  if (galleryDlInFlight >= GALLERY_DL_MAX_CONCURRENT) {
    console.warn('[pinterest-resolve] omnidl busy; trying the next resolver');
    return null;
  }

  galleryDlInFlight += 1;
  const started = Date.now();
  try {
    const rows = await runGalleryDl(
      info.normalizedUrl,
      GALLERY_DL_TIMEOUT_MS,
      { signal: options.signal }
    );
    const data = mapGalleryDlRows(rows, info);
    if (data) {
      console.log(
        `[pinterest-resolve] provider=omnidl status=success type=${
          data.type
        } durationMs=${Date.now() - started}`
      );
    } else {
      console.warn(
        `[pinterest-resolve] provider=omnidl status=no_media durationMs=${
          Date.now() - started
        }`
      );
    }
    return data;
  } catch (error) {
    if (options.signal && options.signal.aborted) return null;
    if (error && error.code === 'ENOENT') {
      galleryDlUnavailable = true;
      console.warn(
        '[pinterest-resolve] provider=omnidl status=unavailable ' +
          '(gallery-dl not installed; set GALLERY_DL_PATH or install gallery-dl)'
      );
    } else {
      console.warn(
        `[pinterest-resolve] provider=omnidl status=failed durationMs=${
          Date.now() - started
        }:`,
        String((error && error.message) || '').slice(0, 200)
      );
    }
    return null;
  } finally {
    galleryDlInFlight = Math.max(0, galleryDlInFlight - 1);
  }
}

async function fetchPinterestHtml(info) {
  const res = await fetch(info.normalizedUrl, {
    method: 'GET',
    redirect: 'follow',
    headers: {
      'user-agent': DESKTOP_UA,
      accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      referer: 'https://www.pinterest.com/',
    },
    signal: AbortSignal.timeout(PINTEREST_PAGE_TIMEOUT_MS),
  });
  if (!res.ok) {
    await cancelResponseBody(res);
    return null;
  }
  const contentType = String(res.headers.get('content-type') || '');
  if (contentType && !/text\/html|application\/xhtml/i.test(contentType)) {
    await cancelResponseBody(res);
    return null;
  }
  const html = await res.text();
  return html.length > 6 * 1024 * 1024 ? null : html;
}

async function resolveViaPinterestPage(info) {
  if (!info || info.platform !== 'pinterest') return null;
  if (!providerAllowed('pinterest', 'pinterest')) return null;
  const started = Date.now();
  try {
    const html = await fetchPinterestHtml(info);
    const data = html ? mapPinterestHtml(html, info) : null;
    if (data) {
      console.log(
        `[pinterest-resolve] provider=pinterest status=success type=${
          data.type
        } durationMs=${Date.now() - started}`
      );
    } else {
      console.warn(
        `[pinterest-resolve] provider=pinterest status=no_media durationMs=${
          Date.now() - started
        }`
      );
    }
    return data;
  } catch (error) {
    console.warn(
      `[pinterest-resolve] provider=pinterest status=failed durationMs=${
        Date.now() - started
      }:`,
      String((error && error.message) || '').slice(0, 200)
    );
    return null;
  }
}

/* --- Instagram / Threads: OmniDL backend first ---------------------- */

// OmniDL backend (`backend/src/extractors/common.js`): gallery-dl first
// (`galleryMetadata`), then yt-dlp (`videoMetadata` with the Node JS
// runtime). Instagram uses both stages; Threads has no gallery-dl extractor,
// so it goes straight to the yt-dlp stage. Both stages receive the platform
// cookie snapshot (instagram-cookies.txt / threads-cookies.txt, auto-updated)
// so login-gated posts resolve. Silent videos are merged with their audio
// track through ffmpeg (yt-dlp token merge, or a direct-merge token for
// gallery-dl rows) instead of being returned mute.
let OMNIDL_ENABLED = !envDisabled(process.env.OMNIDL_ENABLED);
const INSTAGRAM_RESOLVER_ORDER = ['omnidl+btch', 'boxland', 'ytdlp'];
const FACEBOOK_RESOLVER_ORDER = ['omnidl+btch', 'boxland', 'ytdlp'];
const THREADS_RESOLVER_ORDER = ['threads-api', 'omnidl', 'ytdlp'];
const OMNI_IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'];
const OMNI_AUDIO_EXTENSIONS = ['mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav', 'flac'];
const OMNI_VIDEO_EXTENSIONS = ['mp4', 'webm', 'mov', 'm4v', 'video'];

function isSilentVideoData(data) {
  return Boolean(data && data.video && data.video.hasAudio === false);
}

function omniAuthor(meta, info) {
  const source = meta && typeof meta === 'object' ? meta : {};
  const username =
    (typeof source.username === 'string' && source.username) ||
    (source.user && typeof source.user === 'object' && source.user.username) ||
    (source.author &&
      typeof source.author === 'object' &&
      (source.author.uniqueId || source.author.username)) ||
    (source.owner && typeof source.owner === 'object' && source.owner.username) ||
    (typeof source.uploader === 'string' && source.uploader) ||
    '';
  return normalizeSocialAuthor(
    {
      username,
      nickname:
        source.fullname ||
        source.full_name ||
        source.name ||
        (source.author && source.author.name) ||
        username,
      avatar:
        source.profile_pic_url ||
        source.avatar_url ||
        source.avatar ||
        (source.user && source.user.profile_pic_url),
      verified: source.verified || source.is_verified,
    },
    info
  );
}

function omniStats(meta) {
  const source = meta && typeof meta === 'object' ? meta : {};
  return {
    plays: toCount(
      source.view_count ?? source.play_count ?? source.plays ?? source.views
    ),
    likes: toCount(source.likes ?? source.like_count),
    comments: toCount(source.comment_count ?? source.comments),
    shares: toCount(source.share_count ?? source.reposts ?? source.shares),
  };
}

function buildOmniMedia(info, items, meta = {}, extra = {}) {
  if (!Array.isArray(items) || !items.length) return null;
  const author = extra.author || omniAuthor(meta, info);
  const id = String(
    meta.post_shortcode || meta.id || meta.pk || info.mediaId || ''
  ).trim();
  const title = textValue(
    meta.title || meta.caption || meta.description || meta.text || ''
  );
  const description =
    textValue(meta.description) && textValue(meta.description) !== title
      ? textValue(meta.description)
      : '';
  const videos = items
    .filter((item) => item.kind === 'video')
    .sort(
      (a, b) =>
        (Number(b.height) || 0) - (Number(a.height) || 0) ||
        (Number(b.width) || 0) - (Number(a.width) || 0)
    );
  const best = videos[0] || null;
  const coverItem =
    items.find((item) => item.thumbnail) ||
    items.find((item) => item.kind === 'image');
  const coverRaw =
    (coverItem && (coverItem.thumbnail || coverItem.directUrl)) ||
    normalizeMediaUrl(meta.thumbnail || meta.display_url) ||
    null;

  const itemUrl = (item) =>
    item.preset ? item.url : mediaProxy(normalizeMediaUrl(item.url));
  const itemDownload = (item, suffix) => {
    if (item.preset) return item.download;
    return proxiedMedia(
      normalizeMediaUrl(item.url),
      mediaFilename(author.username, id, suffix, item.ext || 'mp4')
    );
  };

  let video = null;
  if (best) {
    const qualities = Array.isArray(best.qualities) && best.qualities.length
      ? best.qualities
      : videos.slice(0, 8).map((item, index) => ({
          quality:
            item.height > 0
              ? `${item.height}p`
              : String(item.ext || 'mp4').toUpperCase(),
          url: itemUrl(item),
          download: itemDownload(item, index === 0 ? '' : String(index + 1)),
        }));
    video = {
      url: itemUrl(best),
      download: itemDownload(best, ''),
      hasAudio: best.hasAudio !== false,
      qualities,
    };
  }

  const multi = items.length > 1;
  const images =
    multi || !best
      ? items.map((item, index) => ({
          kind: item.kind,
          source: item.directUrl || item.url,
          url: itemUrl(item),
          download: itemDownload(
            item,
            items.length > 1 ? String(index + 1) : ''
          ),
          poster: item.thumbnail ? mediaProxy(item.thumbnail) : null,
        }))
      : [];

  return {
    ok: true,
    source: info.platform,
    engine: 'omnidl',
    id,
    // A single merged "video" (e.g. an Instagram photo looped over its
    // music track) built from image item(s) is still a video post.
    type:
      best && items.length === 1
        ? 'video'
        : best && best.fromImages
          ? 'video'
          : 'photos',
    title,
    description,
    createdAt:
      pinterestDateSeconds(
        meta.post_date || meta.date || meta.created_at || meta.timestamp
      ) || unixSeconds(meta.timestamp),
    duration: (best && best.duration) || Number(meta.duration) || null,
    author,
    stats: omniStats(meta),
    cover: coverRaw ? mediaProxy(coverRaw) : images[0] ? images[0].url : null,
    video,
    audio: extra.audio || null,
    images,
    permalink: info.normalizedUrl,
  };
}


function mapOmniGalleryRows(rows, info, options = {}) {
  const ffmpegAvailable =
    typeof options.ffmpegAvailable === 'boolean'
      ? options.ffmpegAvailable
      : FFMPEG_AVAILABLE;
  let dirMeta = null;
  let firstMeta = null;
  const items = [];
  const audios = [];
  let needsYtDlp = false;

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!Array.isArray(row)) continue;
    if (row[0] === 2 && row[1] && typeof row[1] === 'object' && !dirMeta) {
      dirMeta = row[1];
      continue;
    }
    if (row[0] !== 3) continue;
    const meta = row[2] && typeof row[2] === 'object' ? row[2] : {};
    if (!firstMeta) firstMeta = meta;

    let rawUrl =
      typeof row[1] === 'string' && row[1]
        ? row[1]
        : typeof meta.url === 'string'
          ? meta.url
          : '';
    // gallery-dl delegates some videos/audio to yt-dlp via a `ytdl:`
    // pseudo-URL; those are resolved by the yt-dlp stage of this same
    // OmniDL resolver. With audio=merged the direct URL rides in
    // meta._fallback, which is used when present.
    if (rawUrl.startsWith('ytdl:')) {
      const fallbacks = Array.isArray(meta._fallback)
        ? meta._fallback
        : typeof meta._fallback === 'string'
          ? [meta._fallback]
          : [];
      const fallback = fallbacks.find(
        (candidate) =>
          typeof candidate === 'string' &&
          !candidate.startsWith('ytdl:') &&
          isAllowedYtDlpMediaUrl(candidate)
      );
      if (!fallback) {
        needsYtDlp = true;
        continue;
      }
      rawUrl = fallback;
    }
    if (isHlsUrl(rawUrl)) {
      const fallbacks = Array.isArray(meta._fallback)
        ? meta._fallback
        : typeof meta._fallback === 'string'
          ? [meta._fallback]
          : [];
      const fallback = fallbacks.find(
        (candidate) =>
          typeof candidate === 'string' &&
          !isHlsUrl(candidate) &&
          isAllowedYtDlpMediaUrl(candidate)
      );
      if (!fallback) {
        needsYtDlp = true;
        continue;
      }
      rawUrl = fallback;
    }
    const url = normalizeMediaUrl(rawUrl);
    if (!url) continue;
    const ext = extensionWithoutDot(
      meta.extension || extensionFromUrl(url, ''),
      ''
    );
    const thumbnail = normalizeMediaUrl(
      meta.thumbnail ||
        meta.display_url ||
        (meta.video && meta.video.cover) ||
        (meta.images && meta.images.orig && meta.images.orig.url) ||
        meta.thumbnail_url
    );
    const base = {
      url,
      directUrl: url,
      width: Number(meta.width) || 0,
      height: Number(meta.height) || 0,
      duration: pinterestDurationSeconds(meta.duration),
      thumbnail,
      ext,
    };
    // A row can carry BOTH its own media (a still image) and the post's
    // music track in meta.audio_url (gallery-dl's progressive_download_url
    // for uploaded audio on photo posts). Queue the track as an audio item
    // and still classify the row's own URL below.
    if (meta.audio_url) {
      const audioUrl = normalizeMediaUrl(meta.audio_url);
      if (audioUrl) {
        audios.push({
          ...base,
          url: audioUrl,
          directUrl: audioUrl,
          kind: 'audio',
          audioDuration: meta.audio_duration,
          ext:
            extensionWithoutDot(extensionFromUrl(audioUrl, ''), '') ||
            'm4a',
        });
      }
    }
    if (OMNI_IMAGE_EXTENSIONS.includes(ext)) {
      items.push({ ...base, kind: 'image', ext: ext || 'jpg' });
    } else if (OMNI_AUDIO_EXTENSIONS.includes(ext)) {
      audios.push({ ...base, kind: 'audio', ext: ext || 'm4a' });
    } else if (OMNI_VIDEO_EXTENSIONS.includes(ext) || !ext) {
      items.push({
        ...base,
        kind: 'video',
        ext: ext === 'video' || !ext ? 'mp4' : ext,
        hasAudio: String(meta.acodec || '').toLowerCase() !== 'none',
      });
    }
  }

  if (!items.length) return null;
  const meta = dirMeta || firstMeta || {};

  // Silent video + separate audio row: mux them through ffmpeg via a
  // direct-merge token instead of serving a mute video.
  // Still photo(s) + separate audio row (Instagram "photo with music"
  // posts): loop the image(s) over the audio via an image-audio token so
  // the post is presented as a video, not a silent picture. Both cases
  // need ffmpeg; without it the audio is dropped (photos stay photos).
  const audioItem = audios[0] || null;
  if (audioItem && ffmpegAvailable) {
    const author = omniAuthor(meta, info);
    const id = String(meta.post_shortcode || meta.id || info.mediaId || '');
    const filename = mediaFilename(author.username, id, '', 'mp4');
    for (const item of items) {
      if (item.kind === 'video' && item.hasAudio === false) {
        const token = storeYtDlpMedia({
          kind: 'direct-merge',
          platform: info.platform,
          cookiesPath: cookiesForPlatform(info.platform),
          directVideoUrl: item.url,
          directAudioUrl: audioItem.url,
          inputUrl: info.normalizedUrl,
          filename,
          ext: 'mp4',
        });
        item.url = `/api/ytdlp/media?t=${token}`;
        item.download = `/api/ytdlp/media?t=${token}&dl=1&fn=${encodeURIComponent(filename)}`;
        item.preset = true;
        item.hasAudio = true;
      }
    }
    const hasVideoItems = items.some((item) => item.kind === 'video');
    if (!hasVideoItems && items.length) {
      const token = storeYtDlpMedia({
        kind: 'image-audio',
        platform: info.platform,
        cookiesPath: cookiesForPlatform(info.platform),
        imageUrls: items.map((item) => item.url),
        directAudioUrl: audioItem.url,
        inputUrl: info.normalizedUrl,
        filename,
        ext: 'mp4',
      });
      const mergedItems = [
        {
          kind: 'video',
          url: `/api/ytdlp/media?t=${token}`,
          download: `/api/ytdlp/media?t=${token}&dl=1&fn=${encodeURIComponent(filename)}`,
          preset: true,
          directUrl: items[0].url,
          width: items[0].width || 0,
          height: items[0].height || 0,
          duration:
            pinterestDurationSeconds(audioItem.audioDuration) ||
            pinterestDurationSeconds(audioItem.duration) ||
            pinterestDurationSeconds(meta.audio_duration) ||
            null,
          thumbnail: items[0].thumbnail || items[0].url,
          ext: 'mp4',
          hasAudio: true,
          fromImages: true,
          qualities: [
            {
              quality: 'MP4',
              url: `/api/ytdlp/media?t=${token}`,
              download: `/api/ytdlp/media?t=${token}&dl=1&fn=${encodeURIComponent(filename)}`,
            },
          ],
        },
        ...items,
      ];
      return buildOmniMedia(info, mergedItems, meta, {
        audio: {
          url: mediaProxy(audioItem.url),
          download: proxiedMedia(
            audioItem.url,
            mediaFilename(author.username, id, 'audio', audioItem.ext || 'm4a')
          ),
          title: '',
        },
      });
    }
  }
  const audibleItems = items.filter(
    (item) => item.kind !== 'video' || item.hasAudio !== false
  );
  if (!audibleItems.length) return null;

  const extra = {};
  if (audioItem && audibleItems.some((item) => item.kind === 'video')) {
    const author = omniAuthor(meta, info);
    const id = String(meta.post_shortcode || meta.id || info.mediaId || '');
    const audioName = mediaFilename(author.username, id, 'audio', audioItem.ext || 'm4a');
    extra.audio = {
      url: mediaProxy(audioItem.url),
      download: proxiedMedia(audioItem.url, audioName),
      title: '',
    };
  }
  return buildOmniMedia(info, audibleItems, meta, extra);
}

function omniImageFromYtInfo(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const direct = normalizeMediaUrl(entry.url);
  const ext = extensionWithoutDot(
    entry.ext || (entry.url ? extensionFromUrl(entry.url, '') : ''),
    ''
  );
  if (direct && (OMNI_IMAGE_EXTENSIONS.includes(ext) || entry.media_type === 1)) {
    return direct;
  }
  const candidates = (Array.isArray(entry.formats) ? entry.formats : [])
    .map((format) => ({
      url: normalizeMediaUrl(format && format.url),
      ext: extensionWithoutDot(format && format.ext, ''),
      area: (Number(format && format.width) || 0) * (Number(format && format.height) || 0),
    }))
    .filter((format) => format.url && OMNI_IMAGE_EXTENSIONS.includes(format.ext));
  candidates.sort((a, b) => b.area - a.area);
  return candidates.length ? candidates[0].url : null;
}

function mapOmniYtDlpInfo(json, info, options = {}) {
  if (!json || typeof json !== 'object') return null;
  const cookiesPath =
    options.cookiesPath !== undefined
      ? options.cookiesPath
      : cookiesForPlatform(info.platform);
  const entries =
    json._type === 'playlist' && Array.isArray(json.entries)
      ? json.entries.filter(Boolean)
      : [json];
  if (!entries.length) return null;

  const mapOptions = {
    cookiesPath,
    engine: 'omnidl',
    ffmpegAvailable: options.ffmpegAvailable,
  };

  if (entries.length === 1) {
    const entry = entries[0];
    const mapped = mapYtDlpInfo(entry, info.platform, info.normalizedUrl, mapOptions);
    if (mapped) {
      // A silent video whose audio track exists but could not be merged
      // (no ffmpeg) must not be served mute — let the API stage try.
      if (isSilentVideoData(mapped) && mapped.audio) return null;
      return mapped;
    }
    const imageUrl = omniImageFromYtInfo(entry);
    if (!imageUrl) return null;
    return buildOmniMedia(
      info,
      [
        {
          kind: 'image',
          url: imageUrl,
          directUrl: imageUrl,
          ext: extensionWithoutDot(extensionFromUrl(imageUrl, '.jpg'), 'jpg'),
          width: Number(entry.width) || 0,
          height: Number(entry.height) || 0,
          thumbnail: imageUrl,
        },
      ],
      entry
    );
  }

  const items = [];
  for (const entry of entries) {
    const mapped = mapYtDlpInfo(entry, info.platform, info.normalizedUrl, mapOptions);
    if (mapped && !(isSilentVideoData(mapped) && mapped.audio)) {
      items.push({
        kind: 'video',
        url: mapped.video.url,
        download: mapped.video.download,
        preset: true,
        directUrl: entry.webpage_url || info.normalizedUrl,
        width: Number(entry.width) || 0,
        height: Number(entry.height) || 0,
        duration: Number(entry.duration) || null,
        thumbnail: mapped.cover
          ? new URL(mapped.cover, 'https://localhost').searchParams.get('u')
          : null,
        ext: 'mp4',
        hasAudio: mapped.video.hasAudio !== false,
        qualities: mapped.video.qualities,
      });
      continue;
    }
    const imageUrl = omniImageFromYtInfo(entry);
    if (imageUrl) {
      items.push({
        kind: 'image',
        url: imageUrl,
        directUrl: imageUrl,
        ext: extensionWithoutDot(extensionFromUrl(imageUrl, '.jpg'), 'jpg'),
        width: Number(entry.width) || 0,
        height: Number(entry.height) || 0,
        thumbnail: imageUrl,
      });
    }
  }
  if (!items.length) return null;
  return buildOmniMedia(info, items, {
    ...entries[0],
    title: json.title || entries[0].title,
  });
}

// Instagram audio check for photo posts: probes the post once with yt-dlp
// (--dump-json is metadata-only). Photo posts with music expose an audio
// format (or an audio URL); plain photos return only image formats, and
// the caller keeps them as photos. Returns { imageUrl, audioUrl, duration }
// or null when no audio exists / the probe fails — never throws.
// Results whose photo-post audio check already ran inside OmniDL. Tracked by
// identity (not in the payload) so the Instagram resolver does not launch the
// same yt-dlp probe a second time right after OmniDL already tried it.
const instagramAudioChecked = new WeakSet();

async function probeInstagramPhotoAudio(info, options = {}) {
  if (!FFMPEG_AVAILABLE || !YT_DLP_ENABLED) return null;
  if (!info || info.platform !== 'instagram') return null;
  if (!providerAllowed('instagram', 'ytdlp')) return null;
  if (info.mediaType === 'reel') return null;
  if (options.signal && options.signal.aborted) return null;
  const cookiesPath = options.cookiesPath || cookiesForPlatform('instagram');
  let json;
  try {
    json = await runYtDlp(
      info.normalizedUrl,
      Math.min(options.timeoutMs || YT_DLP_TIMEOUT_MS, 30_000),
      { cookiesPath, omni: true, platform: 'instagram', signal: options.signal }
    );
  } catch {
    return null;
  }
  const entries =
    json && json._type === 'playlist' && Array.isArray(json.entries)
      ? json.entries.filter(Boolean)
      : json
        ? [json]
        : [];
  for (const entry of entries) {
    const audioFormat = pickYtDlpAudioFormat(entry);
    const audioUrl =
      (audioFormat &&
        normalizeMediaUrl(audioFormat.url || (audioFormat.urls || [])[0])) ||
      normalizeMediaUrl(entry.audio_url) ||
      normalizeMediaUrl(entry.audio) ||
      null;
    if (!audioUrl) continue;
    const imageUrl = omniImageFromYtInfo(entry);
    if (!imageUrl) continue;
    return {
      imageUrl,
      audioUrl,
      duration:
        Number(entry.duration) ||
        Number(audioFormat && audioFormat.duration) ||
        null,
      entry,
    };
  }
  return null;
}

async function instagramPhotoWithAudio(info, probe, options = {}) {
  if (!probe || !FFMPEG_AVAILABLE) return null;
  const author = omniAuthor(probe.entry || {}, info);
  const id = String(probe.entry.id || info.mediaId || '');
  const filename = mediaFilename(author.username, id, '', 'mp4');
  const token = storeYtDlpMedia({
    kind: 'image-audio',
    platform: 'instagram',
    cookiesPath: options.cookiesPath || cookiesForPlatform('instagram'),
    imageUrls: [probe.imageUrl],
    directAudioUrl: probe.audioUrl,
    inputUrl: info.normalizedUrl,
    filename,
    ext: 'mp4',
  });
  const tokenUrl = `/api/ytdlp/media?t=${token}`;
  const tokenDownload = `${tokenUrl}&dl=1&fn=${encodeURIComponent(filename)}`;
  return buildOmniMedia(
    info,
    [
      {
        kind: 'video',
        url: tokenUrl,
        download: tokenDownload,
        preset: true,
        fromImages: true,
        directUrl: probe.imageUrl,
        width: Number(probe.entry.width) || 0,
        height: Number(probe.entry.height) || 0,
        duration: probe.duration,
        thumbnail: probe.imageUrl,
        ext: 'mp4',
        hasAudio: true,
        qualities: [
          { quality: 'MP4', url: tokenUrl, download: tokenDownload },
        ],
      },
      {
        kind: 'image',
        url: probe.imageUrl,
        directUrl: probe.imageUrl,
        ext: extensionWithoutDot(extensionFromUrl(probe.imageUrl, '.jpg'), 'jpg'),
        width: Number(probe.entry.width) || 0,
        height: Number(probe.entry.height) || 0,
        thumbnail: probe.imageUrl,
      },
    ],
    probe.entry || {},
    {
      audio: {
        url: mediaProxy(probe.audioUrl),
        download: proxiedMedia(
          probe.audioUrl,
          mediaFilename(author.username, id, 'audio', 'm4a')
        ),
        title: '',
      },
    }
  );
}

async function resolveViaOmniDl(info, options = {}) {
  if (!OMNIDL_ENABLED) return null;
  if (
    !info ||
    !['instagram', 'threads', 'facebook'].includes(info.platform)
  ) {
    return null;
  }
  if (!providerAllowed(info.platform, 'omnidl')) return null;
  if (options.signal && options.signal.aborted) return null;
  const label = `${info.platform}-resolve`;
  const cookiesPath = cookiesForPlatform(info.platform);

  // Stage 1 (Instagram/Facebook): gallery-dl, OmniDL's galleryMetadata.
  // Instagram reels are skipped: gallery-dl only delegates them back to
  // yt-dlp via a `ytdl:` pseudo-URL, so running it first just adds seconds
  // before the yt-dlp stage that actually resolves them. Photo/carousel
  // posts keep the fast gallery-dl path. Its timeout is capped so a slow
  // gallery-dl run can never starve the yt-dlp stage for long.
  if (
    (info.platform === 'instagram' &&
      info.mediaType !== 'reel' &&
      GALLERY_DL_ENABLED &&
      !galleryDlUnavailable) ||
    (info.platform === 'facebook' &&
      GALLERY_DL_ENABLED &&
      !galleryDlUnavailable)
  ) {
    if (galleryDlInFlight >= GALLERY_DL_MAX_CONCURRENT) {
      console.warn(`[${label}] provider=omnidl-gallery status=busy`);
    } else {
      galleryDlInFlight += 1;
      const started = Date.now();
      try {
        const rows = await runGalleryDl(
          info.normalizedUrl,
          Math.min(GALLERY_DL_TIMEOUT_MS, 12_000),
          {
            cookiesPath,
            signal: options.signal,
            audio: info.platform === 'instagram' || info.platform === 'facebook',
          }
        );
        const data = mapOmniGalleryRows(rows, info, {
          ffmpegAvailable: FFMPEG_AVAILABLE,
        });
        if (data && !isSilentVideoData(data)) {
          // Instagram photo posts: always verify audio availability. A
          // still image with a music track (the gallery audio row, or one
          // found by the yt-dlp probe) is presented as a video with the
          // image looped over the audio — never as a silent picture.
          if (
            info.platform === 'instagram' &&
            data.type === 'photos' &&
            !data.video
          ) {
            if (FFMPEG_AVAILABLE) {
              const probe = await probeInstagramPhotoAudio(info, {
                cookiesPath,
                signal: options.signal,
                timeoutMs: options.timeoutMs,
              });
              if (probe) {
                const withAudio = await instagramPhotoWithAudio(info, probe, {
                  cookiesPath,
                });
                if (withAudio) {
                  console.log(
                    `[${label}] provider=omnidl-gallery+audio-probe status=success type=video durationMs=${
                      Date.now() - started
                    }`
                  );
                  return withAudio;
                }
              }
            }
            instagramAudioChecked.add(data);
          }
          console.log(
            `[${label}] provider=omnidl-gallery status=success type=${
              data.type
            } durationMs=${Date.now() - started}`
          );
          return data;
        }
        console.log(
          `[${label}] provider=omnidl-gallery status=no_media durationMs=${
            Date.now() - started
          }`
        );
      } catch (error) {
        if (options.signal && options.signal.aborted) return null;
        if (error && error.code === 'ENOENT') galleryDlUnavailable = true;
        console.warn(
          `[${label}] provider=omnidl-gallery status=failed durationMs=${
            Date.now() - started
          }:`,
          String((error && error.message) || '').slice(0, 200)
        );
      } finally {
        galleryDlInFlight = Math.max(0, galleryDlInFlight - 1);
      }
    }
  }

  // Stage 2: yt-dlp with OmniDL's videoMetadata arguments.
  const started = Date.now();
  try {
    const json = await runYtDlp(
      info.normalizedUrl,
      options.timeoutMs || YT_DLP_TIMEOUT_MS,
      { cookiesPath, omni: true, platform: info.platform, signal: options.signal }
    );
    const data = mapOmniYtDlpInfo(json, info, { cookiesPath });
    if (data && !isSilentVideoData(data)) {
      // Instagram photo post from yt-dlp: check the SAME payload for an
      // audio format/URL before settling for a still image.
      if (
        info.platform === 'instagram' &&
        data.type === 'photos' &&
        !data.video
      ) {
        if (FFMPEG_AVAILABLE) {
          const entries =
            json && json._type === 'playlist' && Array.isArray(json.entries)
              ? json.entries.filter(Boolean)
              : json
                ? [json]
                : [];
          for (const entry of entries) {
            const audioFormat = pickYtDlpAudioFormat(entry);
            const audioUrl =
              (audioFormat &&
                normalizeMediaUrl(
                  audioFormat.url || (audioFormat.urls || [])[0]
                )) ||
              normalizeMediaUrl(entry.audio_url) ||
              normalizeMediaUrl(entry.audio) ||
              null;
            const imageUrl =
              omniImageFromYtInfo(entry) ||
              (data.images &&
                data.images[0] &&
                new URL(
                  data.images[0].url,
                  'https://localhost'
                ).searchParams.get('u'));
            if (!audioUrl || !imageUrl) continue;
            const withAudio = await instagramPhotoWithAudio(
              info,
              {
                imageUrl,
                audioUrl,
                duration:
                  Number(entry.duration) ||
                  Number(audioFormat && audioFormat.duration) ||
                  null,
                entry,
              },
              { cookiesPath }
            );
            if (withAudio) {
              console.log(
                `[${label}] provider=omnidl-ytdlp+audio status=success type=video durationMs=${
                  Date.now() - started
                }`
              );
              return withAudio;
            }
          }
        }
        instagramAudioChecked.add(data);
      }
      console.log(
        `[${label}] provider=omnidl-ytdlp status=success type=${
          data.type
        } durationMs=${Date.now() - started}`
      );
      return data;
    }
    console.warn(
      `[${label}] provider=omnidl-ytdlp status=no_media durationMs=${
        Date.now() - started
      }`
    );
    return null;
  } catch (error) {
    if (options.signal && options.signal.aborted) return null;
    console.warn(
      `[${label}] provider=omnidl-ytdlp status=failed durationMs=${
        Date.now() - started
      }:`,
      String((error && error.message) || '').slice(0, 200)
    );
    return null;
  }
}

/* --- btch-downloader API (Instagram/Facebook racers) ------------------ */

// Free keyless API at backend1.tioo.eu.org: GET /igdl?url=<post> for
// Instagram and GET /fbdown?url=<post> for Facebook. For Instagram and
// Facebook this runs **in parallel** with the OmniDL backend: whichever
// returns usable media first wins and the loser is aborted. Their media
// links are tokenized rapidcdn.app URLs (allow-listed; every redirect hop
// is re-validated by /api/media).
let BTCH_API_ENABLED = !envDisabled(process.env.BTCH_API_ENABLED);
let BTCH_API_TIMEOUT_MS = boundedEnvNumber(
  'BTCH_API_TIMEOUT_MS',
  12_000,
  3_000,
  30_000
);
function normalizeBtchBaseUrl(rawValue) {
  const normalized = normalizeThreadsApiUrl(rawValue);
  return normalized ? normalized.replace(/\/+$/, '') : '';
}
let BTCH_API_BASE_URL = normalizeBtchBaseUrl(
  process.env.BTCH_API_BASE_URL || 'https://backend1.tioo.eu.org'
);

function btchMediaExt(url) {
  // rapidcdn links carry the original URL inside a JWT query token; decode
  // it just to learn the media extension (the token URL itself is used).
  try {
    const parsed = new URL(String(url || ''));
    const token = parsed.searchParams.get('token') || '';
    const payload = token.split('.')[1];
    if (payload) {
      const inner = JSON.parse(
        Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
      );
      const innerUrl = inner && (inner.url || inner.u);
      if (innerUrl) {
        return extensionWithoutDot(extensionFromUrl(innerUrl, ''), '');
      }
    }
  } catch {
    /* fall through */
  }
  return extensionWithoutDot(extensionFromUrl(url, ''), '');
}

function mapBtchInstagramPayload(payload, info) {
  const items = (Array.isArray(payload) ? payload : [payload]).filter(
    (item) => item && typeof item === 'object' && item.status !== false
  );
  const media = [];
  for (const item of items) {
    const raw =
      item.url || item.download_url || item.video_url || item.download;
    const url = normalizeMediaUrl(raw);
    if (!url) continue;
    const ext = btchMediaExt(url);
    const isVideo =
      ['reel', 'video'].includes(info.mediaType) ||
      ['mp4', 'webm', 'mov', 'm4v'].includes(ext);
    media.push({
      kind: isVideo ? 'video' : 'image',
      url,
      directUrl: url,
      ext: isVideo ? 'mp4' : ext || 'jpg',
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      duration: pinterestDurationSeconds(item.duration),
      thumbnail: normalizeMediaUrl(item.thumbnail),
      hasAudio: true,
    });
  }
  if (!media.length) return null;
  const first = items[0] || {};
  const creator = String(first.creator || '').replace(/^@/, '').trim();
  const built = buildOmniMedia(info, media, {
    username: creator,
    title: first.title || first.caption,
    description: first.caption,
  });
  if (built) built.engine = 'btch-igdl';
  return built;
}

function mapBtchFacebookPayload(payload, info) {
  if (!payload || typeof payload !== 'object' || payload.status === false) {
    return null;
  }
  const candidates = [];
  const add = (raw, quality) => {
    const url = normalizeMediaUrl(raw);
    if (url && !candidates.some((c) => c.url === url)) {
      candidates.push({ url, quality });
    }
  };
  add(payload.HD || payload.hd, 'HD');
  add(payload.Normal_video || payload.normal_video || payload.normal, 'Normal');
  add(payload.url || payload.video || payload.download_url || payload.download, 'MP4');
  if (!candidates.length) return null;

  const qualities = candidates.map((candidate) => ({
    quality: candidate.quality,
    url: mediaProxy(candidate.url),
    download: proxiedMedia(candidate.url, 'facebook-video.mp4'),
  }));
  const authorName = (() => {
    try {
      const segment = new URL(info.normalizedUrl).pathname
        .split('/')
        .filter(Boolean)[0];
      const reserved = ['watch', 'reel', 'share', 'videos', 'video.php', 'groups', 'profile.php'];
      return segment && !reserved.includes(segment.toLowerCase())
        ? decodeURIComponent(segment)
        : '';
    } catch {
      return '';
    }
  })();
  const built = buildOmniMedia(
    info,
    [
      {
        kind: 'video',
        url: candidates[0].url,
        directUrl: candidates[0].url,
        ext: 'mp4',
        width: 0,
        height: 0,
        duration: pinterestDurationSeconds(payload.duration),
        thumbnail: normalizeMediaUrl(payload.thumbnail),
        hasAudio: true,
        qualities,
      },
    ],
    { username: authorName, title: payload.title }
  );
  if (built) built.engine = 'btch-fbdown';
  return built;
}

function mapBtchPinterestPayload(payload, info) {
  const result =
    payload && typeof payload === 'object' ? payload.result || payload : null;
  if (!result || typeof result !== 'object') return null;
  if (payload.status === false || payload.success === false) return null;

  const author = pinterestAuthorFrom(
    result.user && typeof result.user === 'object'
      ? {
          username: result.user.username,
          full_name: result.user.full_name,
          image_xlarge_url: result.user.avatar_url,
        }
      : null,
    info
  );
  const titleParts = pinterestTitleFrom({
    title: result.title,
    description: result.description,
  });
  const posterUrl = normalizeMediaUrl(
    result.image ||
      (result.images && result.images.orig && result.images.orig.url)
  );
  const images = posterUrl ? [posterUrl] : [];

  const videos = [];
  const addVideo = (rawUrl, entry = {}) => {
    const url = normalizeMediaUrl(rawUrl);
    if (!url) return;
    if (isHlsUrl(url)) {
      // HLS through the ffmpeg remux token (pinimg hosts only).
      const filename = mediaFilename(
        author.username,
        String(result.id || info.mediaId || 'pin'),
        '',
        'mp4'
      );
      const remux = hlsRemuxToken(url, info, filename);
      if (remux) {
        videos.push({
          url: remux.url,
          download: remux.download,
          preset: true,
          ext: 'mp4',
          width: Number(entry.width) || 0,
          height: Number(entry.height) || 0,
          duration: pinterestDurationSeconds(entry.duration),
          thumbnail: posterUrl,
        });
      }
      return;
    }
    videos.push({
      url,
      ext: extensionWithoutDot(extensionFromUrl(url, ''), 'mp4') || 'mp4',
      width: Number(entry.width) || 0,
      height: Number(entry.height) || 0,
      duration: pinterestDurationSeconds(entry.duration),
      thumbnail: posterUrl,
    });
  };
  addVideo(result.video_url);
  const videoList =
    result.videos && typeof result.videos === 'object'
      ? result.videos.video_list || result.videos
      : null;
  if (videoList && typeof videoList === 'object') {
    const entries = Array.isArray(videoList)
      ? videoList
      : Object.values(videoList);
    // Progressive MP4 first, then any HLS (remuxed via token above).
    const progressive = entries.find(
      (entry) => entry && entry.url && !isHlsUrl(String(entry.url))
    );
    if (progressive) addVideo(progressive.url, progressive);
    else {
      const hls = entries.find(
        (entry) => entry && entry.url && isHlsUrl(String(entry.url))
      );
      if (hls) addVideo(hls.url, hls);
    }
  }

  if (!videos.length && !images.length) return null;
  return buildPinterestMedia(info, {
    engine: 'btch-pinterest',
    id: String(result.id || info.mediaId || ''),
    title: titleParts.title,
    description: titleParts.description,
    createdAt: null,
    duration: videos[0] ? videos[0].duration : null,
    author,
    stats: { plays: 0, likes: 0, comments: 0, shares: 0 },
    coverUrl: posterUrl,
    videos,
    images,
    permalink: info.normalizedUrl,
  });
}

async function resolveViaBtchApi(info, options = {}) {
  if (!BTCH_API_ENABLED || !BTCH_API_BASE_URL) return null;
  if (
    !info ||
    !['instagram', 'facebook', 'pinterest'].includes(info.platform)
  ) {
    return null;
  }
  if (!providerAllowed(info.platform, 'btch')) return null;
  if (options.signal && options.signal.aborted) return null;
  const label = `${info.platform}-resolve`;
  const pathName =
    info.platform === 'instagram'
      ? '/igdl'
      : info.platform === 'facebook'
        ? '/fbdown'
        : '/pinterest';
  const provider =
    info.platform === 'instagram'
      ? 'btch-igdl'
      : info.platform === 'facebook'
        ? 'btch-fbdown'
        : 'btch-pinterest';
  const started = Date.now();
  const timeoutSignal = AbortSignal.timeout(BTCH_API_TIMEOUT_MS);
  const signal =
    options.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
  try {
    const endpoint =
      BTCH_API_BASE_URL + pathName + '?url=' + encodeURIComponent(info.normalizedUrl);
    const res = await fetch(endpoint, {
      headers: { accept: 'application/json, text/plain, */*', 'user-agent': DESKTOP_UA },
      redirect: 'error',
      signal,
    });
    const length = Number(res.headers.get('content-length') || 0);
    if (length > 2 * 1024 * 1024) return null;
    const text = await res.text();
    if (text.length > 2 * 1024 * 1024 || !res.ok) {
      console.warn(
        `[${label}] provider=${provider} status=${res.status} durationMs=${Date.now() - started}`
      );
      return null;
    }
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      console.warn(`[${label}] provider=${provider} status=invalid_json`);
      return null;
    }
    const data =
      info.platform === 'instagram'
        ? mapBtchInstagramPayload(payload, info)
        : info.platform === 'facebook'
          ? mapBtchFacebookPayload(payload, info)
          : mapBtchPinterestPayload(payload, info);
    if (!data) {
      console.warn(
        `[${label}] provider=${provider} status=no_media durationMs=${Date.now() - started}`
      );
      return null;
    }
    console.log(
      `[${label}] provider=${provider} status=success type=${data.type} durationMs=${Date.now() - started}`
    );
    return data;
  } catch (error) {
    if (options.signal && options.signal.aborted) return null;
    console.warn(
      `[${label}] provider=${provider} status=failed durationMs=${
        Date.now() - started
      }:`,
      String((error && error.message) || '').slice(0, 160)
    );
    return null;
  }
}

// Run resolvers concurrently; the first usable result wins and the others
// are aborted through their AbortSignals. Resolves null when all fail.
async function raceResolvers(label, racers, platform) {
  if (!racers.length) return null;
  // Sequential mode (admin toggle): run providers one at a time in order,
  // never concurrently; the first usable result wins.
  if (!parallelRacingEnabled(platform)) {
    for (const racer of racers) {
      try {
        const data = await racer.run(new AbortController().signal);
        if (data) {
          console.log(`[${label}] sequential winner=${racer.name}`);
          return data;
        }
      } catch {
        /* try the next provider */
      }
    }
    return null;
  }
  if (racers.length === 1) {
    const only = await racers[0].run(new AbortController().signal);
    return only || null;
  }
  const controllers = racers.map(() => new AbortController());
  const winner = await new Promise((resolve) => {
    let pending = racers.length;
    let done = false;
    racers.forEach((racer, index) => {
      Promise.resolve()
        .then(() => racer.run(controllers[index].signal))
        .then((data) => {
          if (done) return;
          if (data) {
            done = true;
            controllers.forEach((controller, other) => {
              if (other !== index) controller.abort();
            });
            resolve({ data, name: racer.name });
          } else if (--pending === 0) {
            resolve(null);
          }
        })
        .catch(() => {
          if (done) return;
          if (--pending === 0) resolve(null);
        });
    });
  });
  if (winner) {
    console.log(`[${label}] race winner=${winner.name}`);
    return winner.data;
  }
  return null;
}

// Pinterest race with type preference: btch's /pinterest returns only the
// poster image for (HLS-only) video pins, so a photo result must not beat
// an OmniDL video that is about to arrive. A video from either side wins
// immediately (loser aborted); a photo result is held and only returned
// once the other side has also finished (with a photo, or nothing).
async function racePinterestResolvers(info) {
  const racers = [];
  if (
    DOTPLAYS_ENABLED &&
    DOTPLAYS_CONFIGURED &&
    providerAllowed('pinterest', 'dotplays')
  ) {
    racers.push(dotplaysExtraRacer(info));
  }
  if (OMNIDL_ENABLED && providerAllowed('pinterest', 'omnidl')) {
    racers.push({
      name: 'omnidl',
      run: (signal) => resolveViaGalleryDl(info, { signal }),
    });
  }
  if (
    BTCH_API_ENABLED &&
    BTCH_API_BASE_URL &&
    providerAllowed('pinterest', 'btch')
  ) {
    racers.push({
      name: 'btch-pinterest',
      run: (signal) => resolveViaBtchApi(info, { signal }),
    });
  }
  if (
    COBALT_ENABLED &&
    COBALT_CONFIGURED &&
    providerAllowed('pinterest', 'cobalt')
  ) {
    racers.push(cobaltExtraRacer(info));
  }
  if (!racers.length) return null;
  if (racers.length === 1) {
    const only = await racers[0].run(new AbortController().signal);
    return only || null;
  }
  // Sequential mode: providers run one after another (no concurrency), but
  // video results still beat photo results as in the parallel race.
  if (!parallelRacingEnabled('pinterest')) {
    let heldPhotos = null;
    for (const racer of racers) {
      try {
        const data = await racer.run(new AbortController().signal);
        if (data && data.type === 'video') {
          console.log(
            `[pinterest-resolve] sequential winner=${racer.name} type=video`
          );
          return data;
        }
        if (data && data.type === 'photos' && !heldPhotos) {
          heldPhotos = { data, name: racer.name };
        }
      } catch {
        /* try the next provider */
      }
    }
    if (heldPhotos) {
      console.log(
        `[pinterest-resolve] sequential winner=${heldPhotos.name} type=photos`
      );
      return heldPhotos.data;
    }
    return null;
  }
  const controllers = racers.map(() => new AbortController());
  return new Promise((resolve) => {
    let pending = racers.length;
    let done = false;
    let heldPhotos = null;
    const finish = (data, winnerName) => {
      if (done) return;
      done = true;
      controllers.forEach((controller) => controller.abort());
      if (data) {
        console.log(`[pinterest-resolve] race winner=${winnerName} type=${data.type}`);
      }
      resolve(data || null);
    };
    racers.forEach((racer, index) => {
      Promise.resolve()
        .then(() => racer.run(controllers[index].signal))
        .then((data) => {
          if (done) return;
          if (data && data.type === 'video') {
            finish(data, racer.name);
            return;
          }
          if (data && data.type === 'photos' && !heldPhotos) {
            heldPhotos = { data, name: racer.name };
          }
          pending -= 1;
          if (pending === 0) {
            finish(
              heldPhotos ? heldPhotos.data : null,
              heldPhotos ? heldPhotos.name : null
            );
          }
        })
        .catch(() => {
          if (done) return;
          pending -= 1;
          if (pending === 0) {
            finish(
              heldPhotos ? heldPhotos.data : null,
              heldPhotos ? heldPhotos.name : null
            );
          }
        });
    });
  });
}

/* --- Cobalt multi-instance resolver + tikwm (raced with platform chains) --- */

const cobaltCooldown = new Map();
const cobaltMiss = new Map();

function resetCobaltState() {
  cobaltCooldown.clear();
  cobaltMiss.clear();
}

function pruneCobaltState(now = Date.now()) {
  for (const [key, until] of cobaltCooldown) {
    if (!(until > now)) cobaltCooldown.delete(key);
  }
  for (const [key, until] of cobaltMiss) {
    if (!(until > now)) cobaltMiss.delete(key);
  }
}

function mediaRefererForUrl(value) {
  let hostname = '';
  try {
    hostname = new URL(String(value || '')).hostname.toLowerCase();
  } catch {
    return '';
  }
  if (!hostname) return '';
  if (hostname === 'tikwm.com' || hostname.endsWith('.tikwm.com')) {
    return 'https://www.tikwm.com/';
  }
  if (
    hostname === 'tiktok.com' ||
    hostname.endsWith('.tiktok.com') ||
    hostname.includes('tiktokcdn') ||
    hostname.includes('tiktokv')
  ) {
    return 'https://www.tiktok.com/';
  }
  if (
    hostname === 'vimeo.com' ||
    hostname.endsWith('.vimeo.com') ||
    hostname.endsWith('vimeocdn.com') ||
    hostname === 'player.vimeo.com'
  ) {
    return 'https://vimeo.com/';
  }
  if (
    hostname === 'dailymotion.com' ||
    hostname.endsWith('.dailymotion.com') ||
    hostname.endsWith('dmcdn.net')
  ) {
    return 'https://www.dailymotion.com/';
  }
  if (
    isXHost(hostname) ||
    isXCdnHost(hostname)
  ) {
    return 'https://x.com/';
  }
  if (
    isRedNoteHost(hostname) ||
    isRedNoteCdnHost(hostname)
  ) {
    return 'https://www.xiaohongshu.com/';
  }
  if (
    hostname === 'vk.com' ||
    hostname.endsWith('.vk.com') ||
    hostname.endsWith('.vk.ru') ||
    hostname.endsWith('.vkvideo.ru') ||
    hostname.endsWith('okcdn.ru') ||
    hostname.endsWith('userapi.com') ||
    hostname.endsWith('vkuservideo.net') ||
    hostname.endsWith('vk-cdn.net') ||
    hostname.endsWith('vkuser.net') ||
    hostname.endsWith('mycdn.me')
  ) {
    return 'https://vk.com/';
  }
  if (
    hostname === 'threads.com' ||
    hostname.endsWith('.threads.com') ||
    hostname === 'threads.net' ||
    hostname.endsWith('.threads.net')
  ) {
    return 'https://www.threads.com/';
  }
  if (hostname.includes('instagram') || hostname.endsWith('cdninstagram.com')) {
    return 'https://www.instagram.com/';
  }
  if (
    hostname.includes('facebook') ||
    hostname.endsWith('fbcdn.net') ||
    hostname.endsWith('fbsbx.com')
  ) {
    return 'https://www.facebook.com/';
  }
  if (
    hostname.includes('pinterest') ||
    hostname.endsWith('pinimg.com') ||
    hostname === 'pin.it'
  ) {
    return 'https://www.pinterest.com/';
  }
  return '';
}

function platformMediaReferer(info, url) {
  const hostReferer = mediaRefererForUrl(url);
  if (hostReferer && hostReferer.includes('tikwm.com')) return hostReferer;
  return (
    PLATFORM_MEDIA_REFERERS[(info && info.platform) || ''] ||
    hostReferer ||
    ''
  );
}

function cobaltAbortError() {
  const error = new Error('Cobalt request aborted');
  error.name = 'AbortError';
  error.aborted = true;
  error.transient = false;
  return error;
}

function cobaltSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(cobaltAbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(cobaltAbortError());
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isTransientCobaltError(error) {
  if (!error) return false;
  if (typeof error.transient === 'boolean') return error.transient;
  const status = Number(error.status || 0);
  if (status) return status === 429 || status >= 500;
  return true;
}

function cobaltErrorCode(error) {
  return error && typeof error.cobaltCode === 'string'
    ? error.cobaltCode
    : undefined;
}

function isCobaltLinkRefusal(code) {
  if (!code) return false;
  return (
    code.startsWith('error.api.content.') ||
    code.startsWith('error.api.link.') ||
    code === 'error.api.fetch.empty'
  );
}

function cobaltTimeoutMs(options = {}) {
  const configured = Number(options.timeoutMs);
  return Number.isFinite(configured) && configured > 0
    ? Math.min(Math.max(Math.round(configured), 1000), 60000)
    : COBALT_TIMEOUT_MS;
}

async function requestCobaltInstance(instance, url, options = {}) {
  const mode = options.mode === 'audio' ? 'audio' : 'video';
  const timeoutMs = cobaltTimeoutMs(options);
  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    'user-agent': DESKTOP_UA,
  };
  // Self-hosted instances may require auth: forward the key when configured.
  if (COBALT_API_KEY) headers.authorization = `Api-Key ${COBALT_API_KEY}`;
  const body =
    mode === 'audio'
      ? {
          url,
          downloadMode: 'audio',
          audioFormat: 'mp3',
          filenameStyle: 'basic',
        }
      : {
          url,
          videoQuality: options.videoQuality === '480' ? '480' : 'max',
          filenameStyle: 'basic',
        };
  const payload = JSON.stringify(body);
  const retries = 2;
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (options.signal && options.signal.aborted) throw cobaltAbortError();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const attemptSignal =
      options.signal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;
    let response;
    try {
      response = await fetch(instance, {
        method: 'POST',
        headers,
        body: payload,
        redirect: 'follow',
        signal: attemptSignal,
      });
    } catch (error) {
      if (options.signal && options.signal.aborted) throw cobaltAbortError();
      const timedOut =
        Boolean(error && error.name === 'TimeoutError') || timeoutSignal.aborted;
      const wrapped = Object.assign(
        new Error(
          timedOut
            ? `Cobalt request timed out after ${timeoutMs}ms`
            : `Cobalt request failed: ${String(
                (error && error.message) || error
              ).slice(0, 160)}`
        ),
        {
          code: timedOut ? 'COBALT_TIMEOUT' : 'COBALT_NETWORK',
          transient: true,
          // A stalled instance will not answer the retry sooner: move on.
          retryable: !timedOut,
        }
      );
      lastError = wrapped;
      if (attempt < retries && wrapped.retryable) {
        await cobaltSleep(
          Math.round(400 * Math.pow(2.2, attempt) + 100 * attempt),
          options.signal
        );
        continue;
      }
      throw wrapped;
    }

    const status = response.status;
    let text = '';
    try {
      const length = Number(response.headers.get('content-length') || 0);
      if (length > 2 * 1024 * 1024) {
        await cancelResponseBody(response);
        throw Object.assign(new Error('Cobalt response too large'), {
          status,
          transient: false,
        });
      }
      text = await response.text();
    } catch (error) {
      if (options.signal && options.signal.aborted) throw cobaltAbortError();
      if (error && error.status) throw error;
      const timedOut = Boolean(error && error.name === 'TimeoutError');
      const readError = Object.assign(
        new Error(
          `Cobalt response could not be read: ${String(
            (error && error.message) || error
          ).slice(0, 120)}`
        ),
        { status, transient: true, retryable: !timedOut }
      );
      lastError = readError;
      if (attempt < retries && readError.retryable) {
        await cobaltSleep(
          Math.round(400 * Math.pow(2.2, attempt)),
          options.signal
        );
        continue;
      }
      throw readError;
    }

    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    const code =
      data &&
      data.error &&
      typeof data.error === 'object' &&
      typeof data.error.code === 'string'
        ? data.error.code
        : '';
    if (status >= 400 || (data && data.status === 'error')) {
      const transient = status === 429 || status >= 500;
      const detail =
        code ||
        (data && data.error
          ? JSON.stringify(data.error).slice(0, 160)
          : `HTTP ${status}`);
      const cobaltError = Object.assign(new Error(`Cobalt error: ${detail}`), {
        status,
        cobaltCode: code || undefined,
        transient,
        retryable: transient,
      });
      lastError = cobaltError;
      if (transient && attempt < retries) {
        await cobaltSleep(
          Math.round(400 * Math.pow(2.2, attempt)),
          options.signal
        );
        continue;
      }
      throw cobaltError;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      const invalid = Object.assign(
        new Error('Cobalt returned an invalid response'),
        { status, transient: false }
      );
      lastError = invalid;
      throw invalid;
    }
    return data;
  }
  throw lastError || new Error('Cobalt request failed');
}

// Resolves a URL returned by cobalt (tunnel/redirect URLs are normally
// absolute, but the API does not promise that) against the instance base and
// validates it as a safe remote media URL.
function cobaltResolveUrl(value, baseUrl) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;
  try {
    const parsed = baseUrl ? new URL(raw, baseUrl) : new URL(raw);
    return isSafeRemoteMediaUrl(parsed.href);
  } catch {
    return null;
  }
}

// What Cobalt actually put in the tunnel, from the filename it names. A
// tunnel that could not extract the clip may carry the post's cover image.
function parseCobaltResponse(data, options = {}) {
  const mode = options.mode === 'audio' ? 'audio' : 'video';
  const status = data && data.status;
  const baseUrl = options.baseUrl || undefined;
  const rawTitle =
    data && typeof data.filename === 'string'
      ? data.filename.replace(/\.[^.]+$/, '')
      : '';
  if (status === 'tunnel' || status === 'redirect') {
    const streamUrl = cobaltResolveUrl(data.url, baseUrl);
    if (!streamUrl) {
      throw Object.assign(new Error('Cobalt returned an unusable media URL'), {
        status: 200,
        transient: false,
      });
    }
    const isAudio = mode === 'audio';
    const kind = cobaltMediaKind(data.filename);
    const base = {
      id: '',
      title: rawTitle || (isAudio ? 'Social Media Audio' : 'Social Media Video'),
      filename: typeof data.filename === 'string' ? data.filename : '',
      url: options.url || '',
      streamUrl,
    };
    // A tunnel carrying a picture: a real single-photo post still resolves,
    // but it is returned as a photo rather than labelled as a video.
    if (kind === 'image') {
      return { ...base, kind: 'image', tunnel: undefined };
    }
    const tunnel = status === 'tunnel';
    if (isAudio || kind === 'audio') {
      return { ...base, kind: 'audio', tunnel };
    }
    return { ...base, kind: 'video', tunnel };
  }
  if (status === 'picker') {
    const items = (Array.isArray(data.picker) ? data.picker : [])
      .map((item) => {
        const safeUrl = cobaltResolveUrl(item && item.url, baseUrl);
        if (!safeUrl) return null;
        return {
          type: item.type === 'video' ? 'video' : 'image',
          url: safeUrl,
          thumb: cobaltResolveUrl(item.thumb, baseUrl) || '',
        };
      })
      .filter(Boolean);
    if (!items.length) return null;
    const videos = items.filter((item) => item.type === 'video');
    // TikTok slideshows include the soundtrack as a top-level `audio` URL
    // (with `audioFilename`); keep it so the gallery also offers the sound.
    const audioUrl = cobaltResolveUrl(data.audio, baseUrl) || '';
    const audioFilename =
      typeof data.audioFilename === 'string' ? data.audioFilename : '';
    return {
      id: '',
      kind: 'picker',
      title: rawTitle || 'Social Media Content',
      filename: typeof data.filename === 'string' ? data.filename : '',
      url: options.url || '',
      items,
      videos,
      audioUrl,
      audioFilename,
      tunnel: undefined,
    };
  }
  return null;
}

async function tryCobaltInstance(baseUrl, url, options = {}) {
  const data = await requestCobaltInstance(baseUrl, url, options);
  return parseCobaltResponse(data, {
    mode: options.mode,
    url,
    baseUrl,
  });
}

// Whether the first bytes of a stream are a still image (JPEG, PNG, GIF or
// WebP). A tunnel declares application/octet-stream for everything it
// carries, so the bytes are the only honest answer about what it is.
function looksLikeImageBytes(bytes) {
  if (!bytes || bytes.length < 4) return false;
  const [a, b, c, d] = bytes;
  if (a === 0xff && b === 0xd8 && c === 0xff) return true; // JPEG
  if (a === 0x89 && b === 0x50 && c === 0x4e && d === 0x47) return true; // PNG
  if (a === 0x47 && b === 0x49 && c === 0x46 && d === 0x38) return true; // GIF8
  if (bytes.length >= 12) {
    const riff = a === 0x52 && b === 0x49 && c === 0x46 && d === 0x46;
    const webp =
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50;
    if (riff && webp) return true;
  }
  return false;
}

// Whole-file size from a ranged probe. A `*` total or a Content-Length on a
// 206 (which describes the slice) are both refused.
function totalStreamBytes(response) {
  const range = response.headers.get('content-range');
  const total = range && range.match(/\/(\d+)\s*$/)?.[1];
  if (total) return Number(total);
  if (response.status === 200) {
    const length = Number(response.headers.get('content-length'));
    if (length > 0) return length;
  }
  const estimated = Number(response.headers.get('estimated-content-length'));
  return estimated > 0 ? estimated : undefined;
}

// Confirms a candidate stream actually serves bytes before it is returned.
// Only the first chunk is read and the connection is torn down afterwards, so
// a tunnel that ignores Range is never buffered here. "unreachable" is a
// maybe (another instance may tunnel), "wrong-type" is a no.
async function probeStream(url, opts = {}) {
  const safeUrl = isSafeRemoteMediaUrl(url);
  if (!safeUrl) return { verdict: 'unreachable' };
  if (opts.signal && opts.signal.aborted) return { verdict: 'unreachable' };
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), opts.timeoutMs || 12000);
  if (typeof timer.unref === 'function') timer.unref();
  const onExternalAbort = () => abort.abort();
  if (opts.signal) {
    opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const referer = mediaRefererForUrl(safeUrl) || opts.pageReferer || '';
    const headers = {
      Range: 'bytes=0-1024',
      'User-Agent': DESKTOP_UA,
    };
    if (referer) headers.Referer = referer;
    const response = await fetch(safeUrl, {
      headers,
      redirect: 'follow',
      signal: abort.signal,
    });
    const statusOk = response.status === 200 || response.status === 206;
    const contentType = (
      response.headers.get('content-type') || ''
    ).toLowerCase();
    const isPage = contentType.includes('text/html');
    if (!statusOk || response.headers.get('content-length') === '0') {
      await cancelResponseBody(response);
      return { verdict: 'unreachable' };
    }
    if (
      (opts.rejectHtml && isPage) ||
      (opts.expect === 'video' &&
        (isPage || contentType.startsWith('image/')))
    ) {
      await cancelResponseBody(response);
      return { verdict: 'wrong-type' };
    }
    const sizeBytes = totalStreamBytes(response);
    if (!response.body) return { verdict: 'unreachable' };
    const reader = response.body.getReader();
    try {
      const { value, done } = await reader.read();
      if (done || !value || value.byteLength === 0) {
        return { verdict: 'unreachable' };
      }
      if (opts.expect === 'video' && looksLikeImageBytes(value)) {
        return { verdict: 'wrong-type' };
      }
      return { verdict: 'ok', sizeBytes };
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch {
    return { verdict: 'unreachable' };
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onExternalAbort);
  }
}

async function defaultCobaltAccept(result, signal) {
  if (!result) return true;
  const stream =
    result.kind === 'video' || result.kind === 'audio' || result.kind === 'image'
      ? result.streamUrl
      : '';
  if (!stream) return true;
  // Every cobalt result is streamed through this server via a remote token,
  // so both tunnels and raw CDN redirects must actually be fetchable from
  // here (a redirect that answers 403 to this host is as broken as an empty
  // tunnel). Only picker answers are left unprobed.
  const probe = await probeStream(stream, {
    expect: result.kind === 'video' ? 'video' : undefined,
    rejectHtml: result.kind === 'image' ? true : undefined,
    signal,
  });
  if (probe.verdict !== 'ok') return false;
  if (!result.sizeBytes && probe.sizeBytes) result.sizeBytes = probe.sizeBytes;
  return true;
}

// Ask every eligible cobalt instance at the same time: the first usable answer
// wins and a slow or stalled instance can never delay a healthy one. A tunnel
// (or picker/image answer) is returned immediately; a validated raw-CDN
// redirect is held as a fallback while other instances are still trying for a
// tunnel. Transient failures bench an instance for 5 minutes (unless every
// instance is cooling, in which case all are tried again); a refusal about
// the link itself from every instance is remembered for 2 minutes.
async function tryCobaltInstances(url, options = {}) {
  if (!COBALT_ENABLED || !COBALT_CONFIGURED) return null;
  if (options.signal && options.signal.aborted) return null;
  const mode = options.mode === 'audio' ? 'audio' : 'video';
  const missKey = `${mode}|${url}`;
  if ((cobaltMiss.get(missKey) || 0) > Date.now()) return null;
  const all = COBALT_API_URLS.map(cobaltInstanceKey).filter(Boolean);
  if (!all.length) return null;
  // Public instances refuse hosts outside cobalt's service list; self-hosted
  // endpoints are tried for every URL.
  const eligible = publicCobaltServes(url)
    ? all
    : all.filter((instance) => !COBALT_PUBLIC_INSTANCE_KEYS.has(instance));
  if (!eligible.length) return null;
  const now = Date.now();
  const ready = eligible.filter(
    (instance) => (cobaltCooldown.get(instance) || 0) <= now
  );
  const instances = ready.length ? ready : eligible;
  // Instagram extraction on public instances can take much longer than other
  // services, so keep a 15 s floor for Instagram unless the caller passed its
  // own timeout. (The stored admin timeout may still be an older 8 s value.)
  const timeoutMs =
    Number(options.timeoutMs) > 0
      ? cobaltTimeoutMs(options)
      : Math.max(COBALT_TIMEOUT_MS, isInstagramUrl(url) ? 15000 : 0);

  // Sequential mode (admin toggle): query instances one at a time in order,
  // never concurrently; a validated redirect is still held while the next
  // instance is asked for a tunnel.
  if (!parallelRacingEnabled(options.platform)) {
    const sequentialAccept =
      options.accept === null
        ? null
        : typeof options.accept === 'function'
          ? options.accept
          : (result) => defaultCobaltAccept(result, options.signal);
    let redirectFallback = null;
    let refusals = 0;
    const errors = [];
    for (const instance of instances) {
      if (options.signal && options.signal.aborted) {
        return redirectFallback || null;
      }
      try {
        const result = await tryCobaltInstance(instance, url, {
          mode,
          signal: options.signal,
          videoQuality: options.videoQuality,
          timeoutMs,
        });
        if (!result) continue;
        if (result.tunnel === false) {
          if (redirectFallback) continue;
          if (sequentialAccept && !(await sequentialAccept(result, instance))) {
            errors.push(`${instance}: media did not pass validation`);
            continue;
          }
          redirectFallback = { ...result, instance };
          continue;
        }
        if (sequentialAccept && !(await sequentialAccept(result, instance))) {
          errors.push(`${instance}: media did not pass validation`);
          continue;
        }
        result.instance = instance;
        return result;
      } catch (error) {
        if (
          (options.signal && options.signal.aborted) ||
          (error && (error.aborted || error.name === 'AbortError'))
        ) {
          return redirectFallback || null;
        }
        if (isTransientCobaltError(error)) {
          cobaltCooldown.set(
            cobaltInstanceKey(instance),
            Date.now() + COBALT_COOLDOWN_MS
          );
          pruneCobaltState();
        }
        if (isCobaltLinkRefusal(cobaltErrorCode(error))) refusals += 1;
        errors.push(
          `${instance}: ${String((error && error.message) || error).slice(
            0,
            160
          )}`
        );
      }
    }
    if (redirectFallback) return redirectFallback;
    if (refusals > 0 && refusals === instances.length) {
      cobaltMiss.set(missKey, Date.now() + COBALT_MISS_MS);
      pruneCobaltState();
    }
    if (errors.length) {
      console.warn(
        '[cobalt] instances failed:',
        errors.join(' | ').slice(0, 400)
      );
    }
    return null;
  }

  const raceAbort = new AbortController();
  const raceSignal =
    options.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([options.signal, raceAbort.signal])
      : raceAbort.signal;
  const accept =
    options.accept === null
      ? null
      : typeof options.accept === 'function'
        ? options.accept
        : (result) => defaultCobaltAccept(result, raceSignal);

  return new Promise((resolve) => {
    let done = false;
    let pending = instances.length;
    let redirectFallback = null;
    let refusals = 0;
    const errors = [];

    const finish = (value) => {
      if (done) return;
      done = true;
      raceAbort.abort();
      if (!value) {
        if (refusals > 0 && refusals === instances.length) {
          cobaltMiss.set(missKey, Date.now() + COBALT_MISS_MS);
          pruneCobaltState();
        }
        if (errors.length) {
          console.warn(
            '[cobalt] instances failed:',
            errors.join(' | ').slice(0, 400)
          );
        }
      }
      resolve(value || null);
    };

    instances.forEach((instance) => {
      (async () => {
        let result = null;
        let refusal = false;
        try {
          result = await tryCobaltInstance(instance, url, {
            mode,
            signal: raceSignal,
            videoQuality: options.videoQuality,
            timeoutMs,
          });
          if (result && accept) {
            const valid = await accept(result, instance);
            if (!valid) {
              if (done || raceAbort.signal.aborted) return;
              errors.push(`${instance}: media did not pass validation`);
              result = null;
            }
          }
        } catch (error) {
          if (done) return;
          if (
            (options.signal && options.signal.aborted) ||
            raceAbort.signal.aborted ||
            (error && (error.aborted || error.name === 'AbortError'))
          ) {
            finish(null);
            return;
          }
          if (isTransientCobaltError(error)) {
            cobaltCooldown.set(
              cobaltInstanceKey(instance),
              Date.now() + COBALT_COOLDOWN_MS
            );
            pruneCobaltState();
          }
          if (isCobaltLinkRefusal(cobaltErrorCode(error))) refusal = true;
          errors.push(
            `${instance}: ${String((error && error.message) || error).slice(
              0,
              160
            )}`
          );
        }
        if (done) return;
        if (refusal) refusals += 1;
        if (result) {
          if (result.tunnel === false) {
            // Raw-CDN redirect: keep as fallback and let the other instances
            // keep trying for a tunnel.
            if (!redirectFallback) {
              redirectFallback = { ...result, instance };
            }
          } else {
            result.instance = instance;
            finish(result);
            return;
          }
        }
        pending -= 1;
        if (pending === 0) finish(redirectFallback);
      })();
    });
  });
}

/* --- Remote token streaming (cobalt / tikwm / oEmbed media) ------------- */

const REMOTE_MEDIA_TYPES = {
  ...YT_DLP_MEDIA_TYPES,
  mkv: 'video/x-matroska',
  wav: 'audio/wav',
  flac: 'audio/flac',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  heic: 'image/heic',
};

function isSafeRemoteMediaUrl(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (isPrivateOrLocalHost(url.hostname)) return null;
  return url.href;
}

function remoteExtFromUrl(value, fallback = 'bin') {
  try {
    const ext = path
      .extname(new URL(String(value || '')).pathname)
      .toLowerCase()
      .replace(/^\./, '');
    if (/^[a-z0-9]{2,5}$/.test(ext)) return ext;
  } catch {
    /* ignore */
  }
  return fallback;
}

// Stores a server-held media token for a URL returned by a trusted provider
// (cobalt, tikwm). The browser only ever sees the opaque token, so cobalt
// instance hosts and tikwm-hosted paths never need to be in the /api/media
// host allowlist and can receive the right Referer/User-Agent on download.
function remoteTokenEntry(remoteUrl, options = {}) {
  const safeUrl = isSafeRemoteMediaUrl(remoteUrl);
  if (!safeUrl) return null;
  const explicitExt = String(options.ext || '')
    .toLowerCase()
    .replace(/^\./, '');
  const ext = /^[a-z0-9]{2,5}$/.test(explicitExt)
    ? explicitExt
    : remoteExtFromUrl(safeUrl, 'mp4');
  const rawName = String(options.filename || '');
  const nameExt = path.extname(rawName);
  const rawBase = nameExt ? rawName.slice(0, -nameExt.length) : rawName;
  const base = sanitizeFilename(rawBase || options.baseName || 'media');
  const filename = `${base}.${ext}`;
  const token = storeYtDlpMedia({
    kind: 'remote',
    platform: options.platform || '',
    remoteUrl: safeUrl,
    ext,
    filename,
    audioOnly: Boolean(options.audioOnly),
    referer:
      options.referer !== undefined
        ? options.referer
        : PLATFORM_MEDIA_REFERERS[options.platform || ''] ||
          mediaRefererForUrl(safeUrl),
    inputUrl: '',
  });
  const url = `/api/ytdlp/media?t=${token}`;
  return {
    token,
    ext,
    filename,
    url,
    download: `${url}&dl=1&fn=${encodeURIComponent(filename)}`,
  };
}

function buildRemoteCover(remoteUrl, options = {}) {
  const safeUrl = isSafeRemoteMediaUrl(remoteUrl);
  if (!safeUrl) return null;
  const ext = remoteExtFromUrl(safeUrl, 'jpg');
  const entry = remoteTokenEntry(safeUrl, {
    platform: options.platform || '',
    ext,
    baseName: `${options.baseName || 'cover'}-cover`,
    referer:
      options.referer !== undefined
        ? options.referer
        : mediaRefererForUrl(safeUrl),
  });
  return entry ? entry.url : null;
}

function buildRemoteAudio(audioUrl, options = {}) {
  const ffmpegAvailable =
    typeof options.ffmpegAvailable === 'boolean'
      ? options.ffmpegAvailable
      : FFMPEG_AVAILABLE;
  const safeUrl = isSafeRemoteMediaUrl(audioUrl);
  if (!safeUrl) return null;
  const explicitExt = String(options.ext || '')
    .toLowerCase()
    .replace(/^\./, '');
  const urlExt = remoteExtFromUrl(safeUrl, '');
  const candidate = explicitExt || urlExt;
  const ext = ['mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav', 'flac'].includes(
    candidate
  )
    ? candidate
    : 'm4a';
  const baseName = sanitizeFilename(options.baseName || 'media');
  const token = remoteTokenEntry(safeUrl, {
    platform: options.platform || '',
    ext,
    audioOnly: true,
    baseName: `${baseName}-audio`,
    referer:
      options.referer !== undefined
        ? options.referer
        : PLATFORM_MEDIA_REFERERS[options.platform || ''] ||
          mediaRefererForUrl(safeUrl),
  });
  if (!token) return null;
  const audio = {
    url: token.url,
    download: token.download,
    title: options.title || '',
  };
  if (ext === 'mp3') {
    // Already a real MP3 file: no transcoding needed.
    audio.mp3Url = token.url;
    audio.mp3 = token.download;
  } else if (ffmpegAvailable) {
    const mp3Url = `${token.url}&fmt=mp3`;
    audio.mp3Url = mp3Url;
    audio.mp3 = `${mp3Url}&dl=1&fn=${encodeURIComponent(
      `${baseName}.mp3`
    )}`;
  }
  return audio;
}

// MP3 extracted on demand from a muxed video/carousel tunnel with ffmpeg.
function buildExtractedAudioFromRemote(remoteUrl, options = {}) {
  const ffmpegAvailable =
    typeof options.ffmpegAvailable === 'boolean'
      ? options.ffmpegAvailable
      : FFMPEG_AVAILABLE;
  if (!ffmpegAvailable) return null;
  const safeUrl = isSafeRemoteMediaUrl(remoteUrl);
  if (!safeUrl) return null;
  const ext = options.ext || remoteExtFromUrl(safeUrl, 'mp4');
  const baseName = sanitizeFilename(options.baseName || 'media');
  const token = remoteTokenEntry(safeUrl, {
    platform: options.platform || '',
    ext,
    audioOnly: true,
    baseName: `${baseName}-audio`,
    referer:
      options.referer !== undefined
        ? options.referer
        : PLATFORM_MEDIA_REFERERS[options.platform || ''] ||
          mediaRefererForUrl(safeUrl),
  });
  if (!token) return null;
  const mp3Base = sanitizeFilename(options.mp3BaseName || baseName);
  const mp3Url = `${token.url}&fmt=mp3`;
  const mp3Download = `${mp3Url}&dl=1&fn=${encodeURIComponent(
    `${mp3Base}.mp3`
  )}`;
  return {
    url: mp3Url,
    download: mp3Download,
    mp3: mp3Download,
    mp3Url,
    title: options.title || '',
    converted: true,
  };
}

function cobaltSourceExt(result, fallback = 'mp4') {
  const fromName =
    result && typeof result.filename === 'string'
      ? (result.filename.match(/\.([A-Za-z0-9]+)$/) || [])[1]
      : '';
  const ext = String(fromName || '').toLowerCase();
  if (ext && /^[a-z0-9]{2,5}$/.test(ext)) return ext;
  return remoteExtFromUrl(result && result.streamUrl, fallback);
}

// Maps a cobalt result (video tunnel/redirect, image, picker, or audio) to
// the site's unified media shape, routing every media URL through a
// server-held token.
function mapCobaltResult(info, result, options = {}) {
  if (!info || !result) return null;
  const platform = info.platform;
  const ffmpegAvailable =
    typeof options.ffmpegAvailable === 'boolean'
      ? options.ffmpegAvailable
      : FFMPEG_AVAILABLE;
  const engine = options.engine || 'cobalt';
  const metaIn =
    options.meta && typeof options.meta === 'object' ? options.meta : {};
  const id = String(
    metaIn.id || options.id || (result && result.id) || info.mediaId || platform
  ).trim();
  const author = normalizeSocialAuthor(
    {
      username: metaIn.username || options.username || undefined,
      nickname: metaIn.nickname || metaIn.full_name || options.nickname || undefined,
      avatar: metaIn.avatar || options.avatar || undefined,
      verified: false,
    },
    info
  );
  const baseName = sanitizeFilename(
    options.baseName ||
      metaIn.baseName ||
      `${author.username || platform}-${id || 'video'}`
  );
  const meta = {
    id,
    title: metaIn.title || options.title || (result && result.title) || '',
    description: metaIn.description || options.description || '',
    username: author.username,
    full_name: author.nickname,
    avatar: metaIn.avatar || '',
    timestamp:
      metaIn.timestamp ||
      metaIn.create_time ||
      options.timestamp ||
      null,
    duration: metaIn.duration || options.duration || null,
    view_count:
      metaIn.view_count !== undefined
        ? metaIn.view_count
        : metaIn.play_count !== undefined
          ? metaIn.play_count
          : options.stats && options.stats.plays,
    like_count:
      metaIn.like_count !== undefined
        ? metaIn.like_count
        : metaIn.digg_count !== undefined
          ? metaIn.digg_count
          : options.stats && options.stats.likes,
    comment_count:
      metaIn.comment_count !== undefined
        ? metaIn.comment_count
        : options.stats && options.stats.comments,
    share_count:
      metaIn.share_count !== undefined
        ? metaIn.share_count
        : options.stats && options.stats.shares,
  };
  const coverUrl = options.coverUrl || metaIn.cover || '';
  const cover = coverUrl
    ? buildRemoteCover(coverUrl, {
        platform,
        baseName,
        referer: platformMediaReferer(info, coverUrl),
      })
    : null;
  const finish = (built) => {
    if (!built) return null;
    built.engine = engine;
    if (cover) built.cover = cover;
    if (options.permalink) built.permalink = options.permalink;
    return built;
  };

  if (result.kind === 'video') {
    const ext = cobaltSourceExt(result, 'mp4');
    const filename = `${baseName}.${ext}`;
    const referer = platformMediaReferer(info, result.streamUrl);
    const video = remoteTokenEntry(result.streamUrl, {
      platform,
      ext,
      filename,
      baseName,
      referer,
    });
    if (!video) return null;
    let audio = null;
    if (options.audioUrl) {
      audio = buildRemoteAudio(options.audioUrl, {
        platform,
        baseName,
        title: options.audioTitle || '',
        ffmpegAvailable,
        referer: platformMediaReferer(info, options.audioUrl),
      });
    }
    if (!audio) {
      audio = buildExtractedAudioFromRemote(result.streamUrl, {
        platform,
        baseName,
        ext,
        title: options.audioTitle || '',
        ffmpegAvailable,
        referer,
        mp3BaseName: baseName,
      });
    }
    const built = buildOmniMedia(
      info,
      [
        {
          kind: 'video',
          url: video.url,
          download: video.download,
          preset: true,
          ext,
          width: 0,
          height: 0,
          duration: Number(meta.duration) || null,
          hasAudio: true,
        },
      ],
      meta,
      { audio }
    );
    if (built && result.sizeBytes) {
      built.video.sizeBytes = result.sizeBytes;
    }
    return finish(built);
  }

  if (result.kind === 'image') {
    const ext = cobaltSourceExt(result, 'jpg');
    const filename = `${baseName}.${ext}`;
    const image = remoteTokenEntry(result.streamUrl, {
      platform,
      ext,
      filename,
      baseName,
      referer: platformMediaReferer(info, result.streamUrl),
    });
    if (!image) return null;
    const built = buildOmniMedia(
      info,
      [
        {
          kind: 'image',
          url: image.url,
          download: image.download,
          preset: true,
          ext,
        },
      ],
      meta,
      {}
    );
    if (built) built.cover = image.url;
    return finish(built);
  }

  if (result.kind === 'picker') {
    const items = Array.isArray(result.items) ? result.items : [];
    if (!items.length) return null;
    const builtItems = [];
    let primaryCover = null;
    items.forEach((item, index) => {
      const safe = isSafeRemoteMediaUrl(item && item.url);
      if (!safe) return;
      const isVideo = item.type === 'video';
      const ext = remoteExtFromUrl(safe, isVideo ? 'mp4' : 'jpg');
      const suffix = items.length > 1 ? `-${index + 1}` : '';
      const entry = remoteTokenEntry(safe, {
        platform,
        ext,
        baseName: `${baseName}${suffix}`,
        referer: platformMediaReferer(info, safe),
      });
      if (!entry) return;
      let poster = null;
      if (item.thumb) {
        const thumbEntry = remoteTokenEntry(item.thumb, {
          platform,
          ext: remoteExtFromUrl(item.thumb, 'jpg'),
          baseName: `${baseName}-thumb-${index + 1}`,
          referer: platformMediaReferer(info, item.thumb),
        });
        if (thumbEntry) poster = thumbEntry.url;
      }
      // First video is the primary stream; every item stays in the gallery.
      if (!primaryCover) primaryCover = poster || (!isVideo ? entry.url : null);
      builtItems.push({
        kind: isVideo ? 'video' : 'image',
        url: entry.url,
        download: entry.download,
        preset: true,
        ext,
        poster,
      });
    });
    if (!builtItems.length) return null;
    const pickerAudioUrl = result.audioUrl || options.audioUrl || '';
    let pickerAudio = null;
    if (pickerAudioUrl) {
      const audioExt = result.audioFilename
        ? path.extname(result.audioFilename).replace(/^\./, '').toLowerCase()
        : '';
      pickerAudio = buildRemoteAudio(pickerAudioUrl, {
        platform,
        baseName,
        ext: audioExt || undefined,
        title: options.audioTitle || '',
        ffmpegAvailable,
        referer: platformMediaReferer(info, pickerAudioUrl),
      });
    }
    const built = buildOmniMedia(info, builtItems, meta, { audio: pickerAudio });
    if (!built) return null;
    builtItems.forEach((item, index) => {
      if (built.images[index]) built.images[index].poster = item.poster || null;
    });
    built.cover = cover || primaryCover || (built.images[0] && built.images[0].url) || null;
    return finish(built);
  }

  if (result.kind === 'audio') {
    const ext = cobaltSourceExt(result, 'mp3');
    const audio = buildRemoteAudio(result.streamUrl, {
      platform,
      baseName,
      ext,
      title: meta.title || '',
      ffmpegAvailable,
      referer: platformMediaReferer(info, result.streamUrl),
    });
    if (!audio) return null;
    return finish({
      ok: true,
      source: platform,
      engine,
      id,
      type: 'video',
      title: meta.title || '',
      description: meta.description || '',
      createdAt: null,
      duration: Number(meta.duration) || null,
      author,
      stats: { plays: 0, likes: 0, comments: 0, shares: 0 },
      cover: cover || null,
      video: null,
      audio,
      images: [],
      permalink: info.normalizedUrl,
    });
  }

  return null;
}

/* --- tikwm (TikTok API) -------------------------------------------------- */

function tikwmAbsoluteUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  if (raw.startsWith('/')) return 'https://www.tikwm.com' + raw;
  return raw;
}

// Prefer a cover the browser can load on its own: tikwm-hosted covers are
// hotlink-gated, the signed tiktokcdn originals are not.
function pickTikwmCover(data) {
  const source = data && typeof data === 'object' ? data : {};
  const candidates = [source.origin_cover, source.cover, source.ai_dynamic_cover];
  for (const candidate of candidates) {
    const absolute = tikwmAbsoluteUrl(candidate);
    if (absolute && !absolute.includes('tikwm.com')) return absolute;
  }
  return tikwmAbsoluteUrl(source.cover) || '';
}

function codecProbeReferer(url) {
  const text = String(url || '');
  if (text.includes('tikwm.com')) return 'https://www.tikwm.com/';
  if (text.includes('tiktok')) return 'https://www.tiktok.com/';
  return '';
}

function tiktokVideoIdFromUrl(value) {
  const text = String(value || '');
  const match =
    text.match(/\/(?:video|photo)\/(\d{6,})/i) ||
    text.match(/[?&](?:item_id|video_id)=(\d{6,})/);
  return match ? match[1] : '';
}

// tikwm's hdplay occasionally uses a proprietary codec (bvc2) that browsers
// cannot render; scan the first 64 KB for a browser-friendly codec signature
// and fall back to `play` when absent. Any failure to probe optimistically
// assumes the codec is fine.
async function checkVideoCodecCompatible(url, options = {}) {
  if (options.signal && options.signal.aborted) return true;
  const timeout = AbortSignal.timeout(TIKWM_CODEC_PROBE_TIMEOUT_MS);
  const signal =
    options.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([options.signal, timeout])
      : timeout;
  let response;
  try {
    const referer = codecProbeReferer(url);
    response = await fetch(url, {
      headers: {
        Range: 'bytes=0-65535',
        'User-Agent': DESKTOP_UA,
        ...(referer ? { Referer: referer } : {}),
      },
      redirect: 'follow',
      signal,
    });
  } catch {
    return true;
  }
  try {
    if (!response.ok) {
      await cancelResponseBody(response);
      return true;
    }
    if (!response.body) return true;
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (total < 65536) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          chunks.push(Buffer.from(value));
          total += value.byteLength;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const bytes = Buffer.concat(chunks).subarray(0, 65536);
    return TIKWM_COMPATIBLE_CODECS.some((codec) =>
      bytes.includes(Buffer.from(codec, 'ascii'))
    );
  } catch {
    return true;
  }
}

async function mapTikwmPayload(data, info, options = {}) {
  if (!data || typeof data !== 'object' || !info) return null;
  const ffmpegAvailable =
    typeof options.ffmpegAvailable === 'boolean'
      ? options.ffmpegAvailable
      : FFMPEG_AVAILABLE;
  const videoId = String(info.mediaId || data.id || 'unknown');
  const authorData =
    data.author && typeof data.author === 'object' ? data.author : {};
  const username = String(authorData.unique_id || authorData.username || '')
    .replace(/^@/, '')
    .trim();
  const nickname = String(authorData.nickname || username || '').trim();
  const title = cleanVideoText(data.title) || 'TikTok Video';
  const baseName = sanitizeFilename(`tiktok_${username || 'video'}_${videoId}`);
  const meta = {
    id: videoId,
    title,
    description: '',
    username: username || 'tiktok',
    full_name: nickname || username || 'TikTok creator',
    avatar: authorData.avatar || '',
    timestamp: data.create_time || null,
    duration: Number(data.duration) || null,
    play_count: data.play_count,
    like_count: data.digg_count,
    comment_count: data.comment_count,
    share_count: data.share_count,
  };
  const coverSource = pickTikwmCover(data);
  const cover = coverSource
    ? buildRemoteCover(coverSource, {
        platform: 'tiktok',
        baseName,
        referer: mediaRefererForUrl(coverSource) || 'https://www.tiktok.com/',
      })
    : null;
  const musicUrl = tikwmAbsoluteUrl(
    (data.music_info && data.music_info.play) || data.music || ''
  );
  const musicTitle =
    (data.music_info && typeof data.music_info.title === 'string' && data.music_info.title) ||
    '';
  const music = buildRemoteAudio(musicUrl, {
    platform: 'tiktok',
    baseName,
    title: musicTitle,
    ffmpegAvailable,
    referer: mediaRefererForUrl(musicUrl) || 'https://www.tiktok.com/',
  });
  const images = Array.isArray(data.images)
    ? data.images
        .map((image) =>
          tikwmAbsoluteUrl(typeof image === 'string' ? image : image && image.url)
        )
        .filter(Boolean)
    : [];

  if (images.length) {
    // Photo carousel: skip tikwm's `play` URL, which is an audio-only MP4
    // with no image frames. The soundtrack is offered as the audio download.
    const builtItems = [];
    images.forEach((imageUrl, index) => {
      const safe = isSafeRemoteMediaUrl(imageUrl);
      if (!safe) return;
      const ext = remoteExtFromUrl(safe, 'jpg');
      const entry = remoteTokenEntry(safe, {
        platform: 'tiktok',
        ext,
        baseName: `${baseName}-${index + 1}`,
        referer: mediaRefererForUrl(safe) || 'https://www.tiktok.com/',
      });
      if (!entry) return;
      builtItems.push({
        kind: 'image',
        url: entry.url,
        download: entry.download,
        preset: true,
        ext,
        poster: cover,
      });
    });
    if (!builtItems.length) return null;
    const built = buildOmniMedia(info, builtItems, meta, { audio: music });
    if (!built) return null;
    built.engine = 'tikwm';
    built.cover = cover || (built.images[0] && built.images[0].url) || null;
    built.images.forEach((image) => {
      image.poster = cover || null;
    });
    return built;
  }

  const hdplayUrl = tikwmAbsoluteUrl(data.hdplay || '');
  const playUrl = tikwmAbsoluteUrl(data.play || '');
  const wmplayUrl = tikwmAbsoluteUrl(data.wmplay || '');
  let downloadUrl = '';
  if (hdplayUrl) {
    const hdCompatible = await checkVideoCodecCompatible(hdplayUrl, {
      signal: options.signal,
    });
    downloadUrl = hdCompatible ? hdplayUrl : playUrl || wmplayUrl || hdplayUrl;
  } else {
    downloadUrl = playUrl || wmplayUrl;
  }
  const safeDownload = isSafeRemoteMediaUrl(downloadUrl);
  if (!safeDownload) return null;
  const urlExt = remoteExtFromUrl(safeDownload, '');
  const videoExt = COBALT_VIDEO_EXTENSIONS.includes(urlExt) ? urlExt : 'mp4';
  const video = remoteTokenEntry(safeDownload, {
    platform: 'tiktok',
    ext: videoExt,
    baseName,
    referer: mediaRefererForUrl(safeDownload) || 'https://www.tiktok.com/',
  });
  if (!video) return null;
  let audio = music;
  if (!audio) {
    audio = buildExtractedAudioFromRemote(safeDownload, {
      platform: 'tiktok',
      baseName,
      ext: videoExt,
      title: musicTitle,
      ffmpegAvailable,
      referer: mediaRefererForUrl(safeDownload) || 'https://www.tiktok.com/',
      mp3BaseName: baseName,
    });
  }
  const built = buildOmniMedia(
    info,
    [
      {
        kind: 'video',
        url: video.url,
        download: video.download,
        preset: true,
        ext: videoExt,
        duration: Number(data.duration) || null,
        hasAudio: true,
      },
    ],
    meta,
    { audio }
  );
  if (!built) return null;
  built.engine = 'tikwm';
  built.cover = cover;
  return built;
}

async function resolveViaTikwm(info, options = {}) {
  if (!TIKWM_ENABLED || !TIKWM_CONFIGURED || !info) return null;
  if (!providerAllowed(info.platform, 'tikwm')) return null;
  const started = Date.now();
  const label = `${info.platform}-resolve`;
  const timeout = AbortSignal.timeout(TIKWM_TIMEOUT_MS);
  const signal =
    options.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([options.signal, timeout])
      : timeout;
  let apiOrigin = 'https://www.tikwm.com';
  try {
    apiOrigin = new URL(TIKWM_API_URL).origin;
  } catch {
    /* keep default */
  }
  try {
    const response = await fetch(TIKWM_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': DESKTOP_UA,
        Accept: 'application/json, text/plain, */*',
        Origin: apiOrigin,
        Referer: `${apiOrigin}/`,
      },
      body: JSON.stringify({
        url: info.normalizedUrl,
        count: 12,
        cursor: 0,
        // No `web: 1`: that switches every URL to tikwm's hotlink-gated host.
        hd: 1,
      }),
      signal,
    });
    if (!response.ok) {
      await cancelResponseBody(response);
      console.warn(
        `[${label}] provider=tikwm status=http_${response.status} durationMs=${
          Date.now() - started
        }`
      );
      return null;
    }
    const payload = await response.json().catch(() => null);
    if (!payload || payload.code !== 0 || !payload.data) {
      console.warn(
        `[${label}] provider=tikwm status=no_data code=${
          payload && payload.code
        } durationMs=${Date.now() - started}`
      );
      return null;
    }
    if (options.signal && options.signal.aborted) return null;
    const mapped = await mapTikwmPayload(payload.data, info, {
      signal: options.signal,
      ffmpegAvailable: FFMPEG_AVAILABLE,
    });
    if (!mapped) return null;
    if (options.signal && options.signal.aborted) return null;
    console.log(
      `[${label}] provider=tikwm status=success type=${mapped.type} durationMs=${
        Date.now() - started
      }`
    );
    return mapped;
  } catch (error) {
    if (!(options.signal && options.signal.aborted)) {
      console.warn(
        `[${label}] provider=tikwm status=failed durationMs=${
          Date.now() - started
        }:`,
        String((error && error.message) || error).slice(0, 160)
      );
    }
    return null;
  }
}

/* --- TikTok via cobalt (staggered tunnel attempts + oEmbed metadata) ----- */

function settleWithin(promise, ms, fallback) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function fetchTikTokMeta(url, signal) {
  const timeout = AbortSignal.timeout(TIKTOK_OEMBED_TIMEOUT_MS);
  const combined =
    signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, timeout])
      : timeout;
  try {
    const response = await fetch(
      `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`,
      {
        headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' },
        signal: combined,
      }
    );
    if (!response.ok) {
      await cancelResponseBody(response);
      return {};
    }
    const data = await response.json().catch(() => null);
    if (!data || typeof data !== 'object') return {};
    return {
      title: typeof data.title === 'string' ? data.title : undefined,
      author: typeof data.author_name === 'string' ? data.author_name : undefined,
      thumbnail:
        typeof data.thumbnail_url === 'string' ? data.thumbnail_url : undefined,
    };
  } catch {
    return {};
  }
}

async function tryTikTokCobaltOnce(url, info, signal) {
  const result = await tryCobaltInstances(url, {
    mode: 'video',
    signal,
    // Probing is done here instead of inside tryCobaltInstances so a dead
    // tunnel can trigger another staggered attempt.
    accept: null,
    platform: (info && info.platform) || 'tiktok',
  });
  if (!result) return 'nothing';
  // A still image tunnel from cobalt is usually its fallback cover, not the
  // post's media; leave TikTok photo posts to tikwm/Boxland/yt-dlp instead of
  // returning a lone cover as a successful download.
  if (result.kind === 'image') return 'nothing';

  // Recover author + numeric id from Cobalt's `tiktok_<author>_<id>`
  // filename. Falls back to the URL.
  const fnMatch = String(result.title || '').match(/^tiktok_(.+)_(\d+)$/);
  const fnAuthor = fnMatch ? fnMatch[1] : '';
  const videoId =
    (fnMatch && fnMatch[2]) || tiktokVideoIdFromUrl(url) || result.id || '';
  result.id = videoId;
  const canonical = fnAuthor
    ? `https://www.tiktok.com/@${fnAuthor}/video/${videoId}`
    : url || info.normalizedUrl;

  let stream = '';
  let expectVideo = false;
  if (result.kind === 'video') {
    stream = result.streamUrl;
    expectVideo = true;
  } else if (result.kind === 'picker' && result.videos.length) {
    stream = result.videos[0].url;
    expectVideo = true;
  } else if (result.kind === 'audio') {
    stream = result.streamUrl;
  }

  // A tunnel is a promise, not a file: read the first bytes before accepting
  // it. The oEmbed lookup runs alongside the probe; its title is nice to
  // have, the file is the answer (the filename stands in after the grace).
  const metaLookup = fetchTikTokMeta(canonical, signal);
  if (stream) {
    const probe = await probeStream(stream, {
      expect: expectVideo ? 'video' : undefined,
      signal,
    });
    if (probe.verdict !== 'ok') return null;
    if (probe.sizeBytes) result.sizeBytes = probe.sizeBytes;
  }
  const meta = await settleWithin(metaLookup, TIKTOK_META_GRACE_MS, {});
  const canonicalUsername = usernameFromUrl(canonical) || fnAuthor;
  result.meta = {
    title:
      meta.title ||
      (fnAuthor ? `TikTok by @${fnAuthor}` : result.title || 'TikTok Video'),
    username: canonicalUsername || '',
    authorName: meta.author || '',
    thumbnail: meta.thumbnail || '',
  };
  result.id = videoId || result.id;
  result.permalink = canonical;
  return result;
}

async function resolveTikTokViaCobalt(info, options = {}) {
  if (!COBALT_ENABLED || !COBALT_CONFIGURED || !info) return null;
  if (!providerAllowed(info.platform, 'cobalt')) return null;
  const started = Date.now();
  const url = info.normalizedUrl;
  let winnerMeta = null;
  if (!parallelRacingEnabled(info.platform)) {
    // Sequential mode: try the staggered tunnel attempts one at a time
    // (no hedge timers, no concurrent requests), stopping at the first one
    // that streams.
    for (let i = 0; i < TIKTOK_TUNNEL_ATTEMPTS; i += 1) {
      if (options.signal && options.signal.aborted) break;
      let result;
      try {
        result = await tryTikTokCobaltOnce(url, info, options.signal);
      } catch {
        break;
      }
      if (result === 'nothing') break;
      if (result) {
        winnerMeta = result;
        break;
      }
    }
  } else {
    const raceAbort = new AbortController();
    const raceSignal =
      options.signal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([options.signal, raceAbort.signal])
        : raceAbort.signal;
    let settled = false;
    const attempt = async () => {
      if (settled || raceSignal.aborted) return null;
      let result;
      try {
        result = await tryTikTokCobaltOnce(url, info, raceSignal);
      } catch (error) {
        if (raceSignal.aborted) return null;
        return null;
      }
      if (result === 'nothing') {
        settled = true;
        return null;
      }
      if (result) {
        settled = true;
        raceAbort.abort();
      }
      return result;
    };
    const attempts = [attempt()];
    for (let i = 1; i < TIKTOK_TUNNEL_ATTEMPTS; i += 1) {
      const previous = attempts[i - 1];
      const hedge = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), TIKTOK_TUNNEL_HEDGE_MS);
        if (typeof timer.unref === 'function') timer.unref();
      });
      attempts.push(
        Promise.race([previous.catch(() => null), hedge]).then(() => attempt())
      );
    }
    await new Promise((resolve) => {
      let pending = attempts.length;
      let done = false;
      attempts.forEach((promise) => {
        promise
          .then((value) => {
            if (done) return;
            if (value) {
              done = true;
              winnerMeta = value;
              resolve();
              return;
            }
            pending -= 1;
            if (pending === 0) resolve();
          })
          .catch(() => {
            if (done) return;
            pending -= 1;
            if (pending === 0) resolve();
          });
      });
    });
  }
  if (!winnerMeta) return null;
  const result = winnerMeta;
  const meta = result.meta || {};
  const mapped = mapCobaltResult(info, result, {
    engine: 'cobalt',
    meta: {
      id: result.id || info.mediaId,
      title: meta.title,
      username: meta.username,
      nickname: meta.authorName || meta.username,
      cover: meta.thumbnail,
    },
    coverUrl: meta.thumbnail,
    audioTitle: meta.title,
    permalink: result.permalink,
    baseName:
      result.id && meta.username
        ? sanitizeFilename(`tiktok_${meta.username}_${result.id}`)
        : undefined,
  });
  if (!mapped) return null;
  ephemeralResolveResults.add(mapped);
  console.log(
    `[tiktok-resolve] provider=cobalt status=success type=${mapped.type} durationMs=${
      Date.now() - started
    }`
  );
  return mapped;
}

/* --- Racing a new provider against an existing resolver chain ------------ */

async function resolveViaCobalt(info, options = {}) {
  if (!COBALT_ENABLED || !COBALT_CONFIGURED || !info) return null;
  if (!providerAllowed(info.platform, 'cobalt')) return null;
  const started = Date.now();
  const label = `${info.platform}-resolve`;
  const result = await tryCobaltInstances(info.normalizedUrl, {
    mode: 'video',
    signal: options.signal,
    platform: info.platform,
  });
  if (!result) return null;
  if (options.signal && options.signal.aborted) return null;
  // Video-only platforms: a still image tunnel or all-photo picker is almost
  // always cobalt's cover fallback, not a result for the pasted link.
  if (VIDEO_ONLY_COBALT_PLATFORMS.has(info.platform)) {
    if (
      result.kind === 'image' ||
      (result.kind === 'picker' && !result.videos.length)
    ) {
      return null;
    }
  }
  const mapped = mapCobaltResult(info, result, { engine: 'cobalt' });
  if (!mapped) return null;
  ephemeralResolveResults.add(mapped);
  console.log(
    `[${label}] provider=cobalt status=success type=${mapped.type} durationMs=${
      Date.now() - started
    }`
  );
  return mapped;
}

/* --- DotPlays embedded extractor ---------------------------------------- */
// Merged from the dotplays-api project. dotplays.com exposes a plain
// POST {base}/api/extract {"url": "<post url>"} endpoint (no CSRF token or
// auth) that answers with:
//   { success: true, platform, expiresAt, metadata: { title, author, duration },
//     items: [{ type, thumbnail, duration,
//               formats: [{ type, ext, label, size, url, silent, merged }] }] }
// Format URLs are relative signed links (/dl?k=..., /thumb?k=...) that stay
// valid for about an hour. Every media link becomes a server-held remote
// token, so dotplays hosts never need to be in the /api/media allowlist.

// Raw upstream media URL (and kind) for the primary media of a mapped result.
const dotplaysProbeTargets = new WeakMap();

function resetDotplaysState() {
  dotplaysCooldownUntil = 0;
}

function dotplaysOrigin() {
  try {
    return new URL(DOTPLAYS_BASE_URL).origin;
  } catch {
    return DOTPLAYS_DEFAULT_BASE_URL;
  }
}

function dotplaysReferer() {
  return `${dotplaysOrigin()}/video-downloader`;
}

function dotplaysAbsoluteUrl(value, baseUrl = DOTPLAYS_BASE_URL) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const base = String(baseUrl || DOTPLAYS_DEFAULT_BASE_URL).replace(/\/+$/, '');
  let resolved;
  try {
    resolved = new URL(raw, `${base}/`);
  } catch {
    return '';
  }
  if (resolved.protocol !== 'https:') return '';
  if (resolved.username || resolved.password) return '';
  if (isPrivateOrLocalHost(resolved.hostname)) return '';
  return resolved.href;
}

function dotplaysQualityRank(label) {
  const text = String(label || '').trim().toLowerCase();
  if (!text) return 0;
  const numeric = text.match(/(\d{3,4})\s*p/);
  if (numeric) return Number(numeric[1]);
  if (/(^|[^a-z])(4k|uhd|2160)/.test(text)) return 2160;
  if (/(^|[^a-z])(2k|1440)/.test(text)) return 1440;
  if (/(^|[^a-z])(fhd|full\s*hd|1080)/.test(text)) return 1080;
  if (/(^|[^a-z])hd([^a-z]|$)/.test(text)) return 900;
  if (/(^|[^a-z])sd([^a-z]|$)/.test(text)) return 480;
  if (/(^|[^a-z])original([^a-z]|$)/.test(text)) return 1;
  return 0;
}

function dotplaysBestFormats(formats) {
  const videos = [];
  const audios = [];
  const images = [];
  for (const format of Array.isArray(formats) ? formats : []) {
    if (!format || typeof format !== 'object') continue;
    const type = String(format.type || '').toLowerCase();
    const ext = String(format.ext || '')
      .toLowerCase()
      .replace(/^\./, '');
    const label = textValue(format.label || '');
    if (type === 'video') {
      videos.push({ ...format, type, ext: ext || 'mp4', label });
    } else if (type === 'audio') {
      audios.push({ ...format, type, ext: ext || 'mp3', label });
    } else if (type === 'image' || type === 'gif') {
      images.push({
        ...format,
        type,
        ext: ext || (type === 'gif' ? 'gif' : 'jpg'),
        label,
      });
    }
  }
  // Prefer video formats that actually carry audio; a silent stream is only
  // used when nothing else exists (and the resolver rejects it downstream).
  const withSound = videos.filter((format) => format.silent !== true);
  const usableVideos = (withSound.length ? withSound : videos).sort(
    (a, b) =>
      dotplaysQualityRank(b.label) - dotplaysQualityRank(a.label) ||
      (Number(b.size) || 0) - (Number(a.size) || 0)
  );
  const audio = audios.find((format) => format.ext === 'mp3') || audios[0] || null;
  const image =
    images.find((format) => /original/i.test(format.label)) ||
    images[0] ||
    null;
  return { videos: usableVideos, audio, image };
}

// POST {base}/api/extract. Returns the validated upstream payload or null.
// A 429 answer benches DotPlays until retryAfter (5 s..10 min) so racing
// providers are not slowed down by repeated rate-limited requests.
async function requestDotplaysExtract(url, options = {}) {
  if (!DOTPLAYS_ENABLED || !DOTPLAYS_CONFIGURED) return null;
  if (options.signal && options.signal.aborted) return null;
  if (dotplaysCooldownUntil > Date.now()) return null;
  const timeoutMs = Math.min(
    Math.max(Number(options.timeoutMs) || DOTPLAYS_TIMEOUT_MS, 1000),
    120000
  );
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal =
    options.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
  const headers = {
    'user-agent': DOTPLAYS_USER_AGENT,
    'content-type': 'application/json',
    accept: 'application/json',
    origin: dotplaysOrigin(),
    referer: dotplaysReferer(),
  };
  if (DOTPLAYS_COOKIE) headers.cookie = DOTPLAYS_COOKIE;
  let response;
  let raw;
  try {
    response = await fetch(`${DOTPLAYS_BASE_URL}/api/extract`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url }),
      redirect: 'follow',
      signal,
    });
    raw = await response.text();
  } catch (error) {
    if (options.signal && options.signal.aborted) return null;
    const timedOut =
      Boolean(error && error.name === 'TimeoutError') || timeoutSignal.aborted;
    console.warn(
      `[dotplays] extract ${timedOut ? 'timed out' : 'failed'}:`,
      String((error && error.message) || error).slice(0, 160)
    );
    return null;
  }
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    /* handled below */
  }
  if (!data || typeof data !== 'object') {
    console.warn(
      `[dotplays] upstream returned a non-JSON response (HTTP ${response.status})`
    );
    return null;
  }
  if (data.success === true) {
    const wellFormed =
      Array.isArray(data.items) &&
      data.items.every((item) => item && Array.isArray(item.formats));
    if (!wellFormed) {
      console.warn('[dotplays] upstream response is missing items/formats');
      return null;
    }
    return data;
  }
  const code =
    (data.error && data.error.code) ||
    (response.status === 429 ? 'RATE_LIMITED' : '');
  if (response.status === 429 || code === 'RATE_LIMITED') {
    const retryAfter = Number(
      data.retryAfter || response.headers.get('retry-after')
    );
    const seconds =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter
        : DOTPLAYS_COOLDOWN_DEFAULT_MS / 1000;
    const waitMs = Math.min(
      Math.max(Math.round(seconds * 1000), 5000),
      DOTPLAYS_COOLDOWN_MAX_MS
    );
    dotplaysCooldownUntil = Date.now() + waitMs;
    console.warn(
      `[dotplays] rate limited (HTTP ${response.status}); pausing DotPlays for ${Math.round(
        waitMs / 1000
      )}s`
    );
    return null;
  }
  if (code === 'PLATFORM_MAINTENANCE') {
    dotplaysCooldownUntil = Date.now() + 60_000;
  }
  console.warn(
    `[dotplays] upstream error code=${code || 'UNKNOWN'} http=${response.status}`
  );
  return null;
}

// Maps a dotplays extract payload to the unified media shape. Every video
// quality, MP3, thumbnail and carousel image is registered as a remote token.
function mapDotplaysPayload(data, info, options = {}) {
  if (!data || !info || data.success !== true) return null;
  const platform = info.platform;
  const baseUrl =
    options.baseUrl || DOTPLAYS_BASE_URL || DOTPLAYS_DEFAULT_BASE_URL;
  const base = String(baseUrl).replace(/\/+$/, '');
  const referer = `${base}/video-downloader`;
  const ffmpegAvailable =
    typeof options.ffmpegAvailable === 'boolean'
      ? options.ffmpegAvailable
      : FFMPEG_AVAILABLE;
  const metaIn =
    data.metadata && typeof data.metadata === 'object' ? data.metadata : {};
  const id = String(info.mediaId || '').trim();
  const authorName = textValue(metaIn.author).replace(/^@+/, '');
  const urlUsername = usernameFromUrl(info.normalizedUrl);
  const author = normalizeSocialAuthor(
    {
      username: urlUsername || authorName || undefined,
      nickname: authorName || urlUsername || undefined,
    },
    info
  );
  const title = textValue(metaIn.title || '');
  const baseName = sanitizeFilename(
    `${author.username || platform}-${id || 'media'}`
  );
  const itemsIn = Array.isArray(data.items) ? data.items : [];
  const mappedItems = [];
  const posters = [];
  let audioSource = null;
  let primaryProbe = null;

  itemsIn.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const formats = dotplaysBestFormats(item.formats);
    const itemType = String(item.type || '').toLowerCase();
    const thumbUrl = dotplaysAbsoluteUrl(item.thumbnail, base);
    const thumbEntry = thumbUrl
      ? remoteTokenEntry(thumbUrl, {
          platform,
          ext: remoteExtFromUrl(thumbUrl, 'jpg'),
          baseName: `${baseName}-thumb-${index + 1}`,
          referer,
        })
      : null;
    const suffix = itemsIn.length > 1 ? `-${index + 1}` : '';
    const hasVideo =
      formats.videos.length > 0 && itemType !== 'image' && itemType !== 'gif';

    if (hasVideo) {
      const tokens = [];
      for (const format of formats.videos) {
        const rawUrl = dotplaysAbsoluteUrl(format.url, base);
        if (!rawUrl) continue;
        const ext = /^[a-z0-9]{2,5}$/.test(format.ext) ? format.ext : 'mp4';
        const token = remoteTokenEntry(rawUrl, {
          platform,
          ext,
          filename: `${baseName}${suffix}.${ext}`,
          baseName: `${baseName}${suffix}`,
          referer,
        });
        if (!token) continue;
        tokens.push({
          rawUrl,
          token,
          ext,
          rank: dotplaysQualityRank(format.label),
          label: format.label || '',
          silent: format.silent === true,
        });
      }
      if (!tokens.length) return;
      const best = tokens[0];
      const qualities = tokens.map((entry) => ({
        quality:
          entry.label || String(entry.ext || 'mp4').toUpperCase(),
        url: entry.token.url,
        download: entry.token.download,
      }));
      mappedItems.push({
        kind: 'video',
        url: best.token.url,
        download: best.token.download,
        preset: true,
        ext: best.ext,
        width: 0,
        height: best.rank || 0,
        duration: Number(item.duration) || null,
        hasAudio: !best.silent,
        qualities,
      });
      posters.push(thumbEntry ? thumbEntry.url : null);
      if (!primaryProbe) primaryProbe = { url: best.rawUrl, video: true };
      if (!audioSource) {
        audioSource = {
          url: formats.audio
            ? dotplaysAbsoluteUrl(formats.audio.url, base)
            : '',
          ext: formats.audio && formats.audio.ext ? formats.audio.ext : 'mp3',
          streamUrl: best.rawUrl,
          videoExt: best.ext,
        };
      }
      return;
    }

    // Photo / carousel item: one image per item.
    const imageFormat = formats.image;
    if (!imageFormat) return;
    const rawUrl = dotplaysAbsoluteUrl(imageFormat.url, base);
    if (!rawUrl) return;
    const ext = /^[a-z0-9]{2,5}$/.test(imageFormat.ext) ? imageFormat.ext : 'jpg';
    const token = remoteTokenEntry(rawUrl, {
      platform,
      ext,
      filename: `${baseName}${suffix}.${ext}`,
      baseName: `${baseName}${suffix}`,
      referer,
    });
    if (!token) return;
    mappedItems.push({
      kind: 'image',
      url: token.url,
      download: token.download,
      preset: true,
      ext,
    });
    posters.push(thumbEntry ? thumbEntry.url : null);
    if (!primaryProbe) primaryProbe = { url: rawUrl, video: false };
  });

  if (!mappedItems.length) return null;

  let audio = null;
  if (audioSource && audioSource.url) {
    audio = buildRemoteAudio(audioSource.url, {
      platform,
      baseName,
      ext: audioSource.ext,
      title,
      ffmpegAvailable,
      referer,
    });
  }
  if (!audio && audioSource && audioSource.streamUrl && ffmpegAvailable) {
    audio = buildExtractedAudioFromRemote(audioSource.streamUrl, {
      platform,
      baseName,
      ext: audioSource.videoExt || 'mp4',
      title,
      ffmpegAvailable,
      referer,
      mp3BaseName: baseName,
    });
  }

  const firstItem = itemsIn.find((item) => item && typeof item === 'object');
  const duration =
    Number(metaIn.duration) || Number(firstItem && firstItem.duration) || null;
  const meta = {
    id,
    title,
    description: '',
    username: author.username,
    full_name: author.nickname,
    duration,
  };
  const built = buildOmniMedia(info, mappedItems, meta, { audio });
  if (!built) return null;
  built.engine = 'dotplays';
  built.source = platform;
  mappedItems.forEach((item, index) => {
    if (built.images[index]) {
      built.images[index].poster = posters[index] || null;
    }
  });
  const primaryPoster = posters.find(Boolean) || null;
  if (primaryPoster) {
    built.cover = primaryPoster;
  } else if (!built.cover && mappedItems[0].kind === 'image') {
    built.cover = mappedItems[0].url;
  }
  if (primaryProbe) dotplaysProbeTargets.set(built, primaryProbe);
  return built;
}

// Races dotplays with the platform resolvers. The primary media link is
// probed before the result is accepted (a signed link can still be dead), so
// a broken answer never wins the race.
// RedNote share links forward an xsec_token that DotPlays rejects on some
// notes (VIDEO_NOT_FOUND), while the same note resolves without it. Try the
// URL as given first, then retry once with the token/source stripped.
function dotplaysCandidateUrls(info) {
  const primary = info && info.normalizedUrl;
  if (!primary) return [];
  if (!info || info.platform !== 'rednote') return [primary];
  try {
    const url = new URL(primary);
    if (!url.searchParams.has('xsec_token')) return [primary];
    const withoutToken = new URL(primary);
    withoutToken.searchParams.delete('xsec_token');
    withoutToken.searchParams.delete('xsec_source');
    return [primary, withoutToken.href];
  } catch {
    return [primary];
  }
}

async function resolveViaDotplays(info, options = {}) {
  if (!DOTPLAYS_ENABLED || !DOTPLAYS_CONFIGURED || !info) return null;
  if (!DOTPLAYS_PLATFORMS.has(info.platform)) return null;
  if (!providerAllowed(info.platform, 'dotplays')) return null;
  if (options.signal && options.signal.aborted) return null;
  if (dotplaysCooldownUntil > Date.now()) return null;
  const started = Date.now();
  const label = `${info.platform}-resolve`;
  let data = null;
  for (const candidate of dotplaysCandidateUrls(info)) {
    data = await requestDotplaysExtract(candidate, options);
    if (data) break;
    if (options.signal && options.signal.aborted) return null;
    if (dotplaysCooldownUntil > Date.now()) return null;
  }
  if (!data) return null;
  if (options.signal && options.signal.aborted) return null;
  const mapped = mapDotplaysPayload(data, info);
  if (!mapped) {
    console.warn(
      `[${label}] provider=dotplays status=no_media durationMs=${
        Date.now() - started
      }`
    );
    return null;
  }
  if (isSilentVideoData(mapped)) {
    console.warn(
      `[${label}] provider=dotplays status=silent_video durationMs=${
        Date.now() - started
      }`
    );
    return null;
  }
  const probeTarget = dotplaysProbeTargets.get(mapped);
  if (probeTarget && probeTarget.url) {
    const probe = await probeStream(probeTarget.url, {
      expect: probeTarget.video ? 'video' : undefined,
      rejectHtml: probeTarget.video ? undefined : true,
      pageReferer: dotplaysReferer(),
      signal: options.signal,
    });
    if (options.signal && options.signal.aborted) return null;
    if (probe.verdict !== 'ok') {
      console.warn(
        `[${label}] provider=dotplays status=probe_${probe.verdict} durationMs=${
          Date.now() - started
        }`
      );
      return null;
    }
    if (probe.sizeBytes && mapped.video && !mapped.video.sizeBytes) {
      mapped.video.sizeBytes = probe.sizeBytes;
    }
  }
  console.log(
    `[${label}] provider=dotplays status=success type=${mapped.type} durationMs=${
      Date.now() - started
    }`
  );
  return mapped;
}

function dotplaysExtraRacer(info, name = 'dotplays') {
  return {
    name,
    run: async (signal) => {
      const data = await resolveViaDotplays(info, { signal });
      return data && !isSilentVideoData(data) ? data : null;
    },
  };
}

// Runs the existing resolver chain alongside the extra racers (cobalt/tikwm).
// The first usable result wins and the losers are aborted. When every racer
// fails, the existing chain's own error is preserved so status codes and
// messages stay unchanged.
async function raceWithExisting(
  label,
  existingRunner,
  extraRacers,
  fallbackError,
  platform
) {
  if (!extraRacers || !extraRacers.length) {
    return existingRunner(new AbortController().signal);
  }
  let existingError = null;
  const existingEntry = {
    name: 'existing',
    run: async (signal) => {
      try {
        return await existingRunner(signal);
      } catch (error) {
        existingError = error;
        throw error;
      }
    },
  };
  // In sequential mode try the extra providers (tikwm/cobalt) before the
  // existing chain, so a slow yt-dlp fallback inside that chain cannot run
  // ahead of them. In parallel mode the existing chain starts first as before.
  const racers = parallelRacingEnabled(platform)
    ? [existingEntry, ...extraRacers]
    : [...extraRacers, existingEntry];
  const winner = await raceResolvers(label, racers, platform);
  if (winner) return winner;
  if (existingError instanceof ApiError) throw existingError;
  if (fallbackError) throw fallbackError;
  return null;
}

function cobaltExtraRacer(info, name = 'cobalt') {
  return {
    name,
    run: async (signal) => {
      const data = await resolveViaCobalt(info, { signal });
      return data && !isSilentVideoData(data) ? data : null;
    },
  };
}

async function resolveTikTokMedia(info) {
  maybePruneMergedTempFiles();
  const message = PLATFORM_ERROR_MESSAGES.tiktok;
  const extraRacers = [];
  if (
    TIKWM_ENABLED &&
    TIKWM_CONFIGURED &&
    providerAllowed('tiktok', 'tikwm')
  ) {
    extraRacers.push({
      name: 'tikwm',
      run: async (signal) => {
        const data = await resolveViaTikwm(info, { signal });
        return data && !isSilentVideoData(data) ? data : null;
      },
    });
  }
  if (
    DOTPLAYS_ENABLED &&
    DOTPLAYS_CONFIGURED &&
    providerAllowed('tiktok', 'dotplays')
  ) {
    extraRacers.push(dotplaysExtraRacer(info));
  }
  if (
    COBALT_ENABLED &&
    COBALT_CONFIGURED &&
    providerAllowed('tiktok', 'cobalt')
  ) {
    extraRacers.push({
      name: 'tiktok-cobalt',
      run: async (signal) => {
        const data = await resolveTikTokViaCobalt(info, { signal });
        return data && !isSilentVideoData(data) ? data : null;
      },
    });
  }
  if (!extraRacers.length) {
    return resolveBoxlandThenYtDlp(info, message);
  }
  return raceWithExisting(
    'tiktok-resolve',
    (signal) => resolveBoxlandThenYtDlp(info, message, undefined, { signal }),
    extraRacers,
    new ApiError(502, message, 'NO_MEDIA'),
    'tiktok'
  );
}

async function resolveFacebookMedia(info) {
  maybePruneMergedTempFiles();
  const label = 'facebook-resolve';

  // 1. Race: OmniDL backend (gallery-dl for photos, yt-dlp for videos),
  //    DotPlays, the btch /fbdown API and cobalt. Whichever returns usable
  //    media first wins and the others are aborted. DotPlays is listed first
  //    so sequential mode tries the fast keyless provider first.
  const racers = [];
  if (
    DOTPLAYS_ENABLED &&
    DOTPLAYS_CONFIGURED &&
    providerAllowed('facebook', 'dotplays')
  ) {
    racers.push(dotplaysExtraRacer(info));
  }
  if (OMNIDL_ENABLED && providerAllowed('facebook', 'omnidl')) {
    racers.push({
      name: 'omnidl',
      run: (signal) => resolveViaOmniDl(info, { signal }),
    });
  }
  if (
    BTCH_API_ENABLED &&
    BTCH_API_BASE_URL &&
    providerAllowed('facebook', 'btch')
  ) {
    racers.push({
      name: 'btch-fbdown',
      run: (signal) => resolveViaBtchApi(info, { signal }),
    });
  }
  if (
    COBALT_ENABLED &&
    COBALT_CONFIGURED &&
    providerAllowed('facebook', 'cobalt')
  ) {
    racers.push(cobaltExtraRacer(info));
  }
  try {
    const raced = await raceResolvers(label, racers, 'facebook');
    if (raced && !isSilentVideoData(raced)) return raced;
  } catch (error) {
    console.warn(
      `[${label}] provider=race-omnidl+btch status=failed:`,
      String((error && error.message) || '').slice(0, 200)
    );
  }

  // 2. Boxland (key rotation + daily cap), then yt-dlp + ffmpeg.
  return resolveBoxlandThenYtDlp(info, PLATFORM_ERROR_MESSAGES.facebook);
}

async function resolvePinterestMedia(info) {
  maybePruneMergedTempFiles();
  const started = Date.now();
  const label = 'pinterest-resolve';

  // 1. Race: OmniDL gallery-dl (the same pipeline OmniDL uses for
  //    Pinterest) against the btch /pinterest API. A video from either side
  //    wins immediately; btch photo results (it returns only the poster for
  //    HLS video pins) are held until OmniDL confirms the pin type.
  try {
    const raced = await racePinterestResolvers(info);
    if (raced) return raced;
  } catch (error) {
    console.warn(
      `[${label}] provider=race-omnidl+btch status=failed:`,
      String((error && error.message) || '').slice(0, 200)
    );
  }

  // 2. Pinterest page + CDN scrape: reads the public pin payload (JSON-LD,
  //    __PWS_INITIAL_PROPS__, og tags) and uses the direct pinimg.com files.
  const scraped = await resolveViaPinterestPage(info);
  if (scraped) return scraped;

  // 3. Boxland as another independent resolver when the first two fail.
  try {
    const boxland = await resolveViaBoxland(info);
    if (boxland) return boxland;
  } catch (error) {
    console.warn(
      `[${label}] provider=boxland status=failed:`,
      String((error && error.message) || '').slice(0, 200)
    );
  }

  // 4. yt-dlp + ffmpeg as the final fallback.
  const fallbackStarted = Date.now();
  try {
    const data = await resolveViaYtDlp(
      'pinterest',
      info.normalizedUrl,
      YT_DLP_TIMEOUT_MS
    );
    console.log(
      `[${label}] provider=ytdlp status=success durationMs=${
        Date.now() - fallbackStarted
      } totalMs=${Date.now() - started}`
    );
    return data;
  } catch (error) {
    console.warn(
      `[${label}] provider=ytdlp status=failed durationMs=${
        Date.now() - fallbackStarted
      } totalMs=${Date.now() - started}:`,
      String((error && error.message) || '').slice(0, 200)
    );
    throw new ApiError(502, PLATFORM_ERROR_MESSAGES.pinterest, 'NO_MEDIA');
  }
}

/* --- VK: al_video.php scraping raced against yt-dlp -------------------- */

// VK's own player endpoint embeds signed HLS playlist URLs in its payload —
// the same data yt-dlp's VK extractor parses, but yt-dlp spends 30-45s on
// retries/challenges where one direct request takes ~1-2s. Both run in
// parallel; first usable result wins and the loser is aborted. The signed
// URLs are IP-bound, so the download token remuxes them server-side via
// ffmpeg (the hls-remux path), never handing them to the browser raw.
const VK_RESOLVER_ORDER = ['vk-scrape', 'ytdlp'];

function vkVideoIdFromUrl(value) {
  let url;
  try {
    url = new URL(String(value || ''));
  } catch {
    return null;
  }
  const pathMatch = url.pathname.match(/\/(?:video|clip)(-?\d+)_(\d+)/i);
  if (pathMatch) return `${pathMatch[1]}_${pathMatch[2]}`;
  const oid = url.searchParams.get('oid');
  const id = url.searchParams.get('id');
  if (oid && id && /^-?\d+$/.test(oid) && /^\d+$/.test(id)) {
    return `${oid}_${id}`;
  }
  const zMatch = String(url.searchParams.get('z') || '').match(
    /(?:video|clip)(-?\d+)_(\d+)/
  );
  if (zMatch) return `${zMatch[1]}_${zMatch[2]}`;
  return null;
}

function extractVkHlsUrl(text) {
  const unescaped = String(text || '')
    .replace(/\\\//g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/&amp;/g, '&');
  for (const key of ['hls_fmp4', 'hls']) {
    const match = unescaped.match(
      new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`)
    );
    if (match && match[1]) return match[1];
  }
  return null;
}

function vkPayloadField(text, key) {
  const match = String(text || '').match(
    new RegExp(`"${key}"\\s*:\\s*("[^"]*"|[0-9]+)`)
  );
  if (!match) return null;
  const raw = match[1];
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw.slice(1, -1);
    }
  }
  return Number(raw);
}

async function resolveViaVkScrape(info, options = {}) {
  if (!FFMPEG_AVAILABLE) return null;
  if (!info || info.platform !== 'vk') return null;
  if (!providerAllowed('vk', 'vk-scrape')) return null;
  if (options.signal && options.signal.aborted) return null;
  const videoId = vkVideoIdFromUrl(info.normalizedUrl);
  if (!videoId) return null;

  const started = Date.now();
  const timeoutSignal = AbortSignal.timeout(15_000);
  const signal =
    options.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
  try {
    const endpoint =
      'https://vk.com/al_video.php?act=show&al=1&video=' +
      encodeURIComponent(videoId);
    const res = await fetch(endpoint, {
      headers: {
        'user-agent': DESKTOP_UA,
        accept: 'text/html,application/xhtml+xml,*/*',
        'accept-language': 'en-US,en;q=0.9',
        referer: info.normalizedUrl,
      },
      redirect: 'error',
      signal,
    });
    if (!res.ok) return null;
    const text = await res.text();
    if (!text || text.length > 4 * 1024 * 1024) return null;

    const hlsUrl = normalizeMediaUrl(extractVkHlsUrl(text));
    if (!hlsUrl || !isVkCdnHost(new URL(hlsUrl).hostname)) {
      console.warn(
        `[vk-resolve] provider=vk-scrape status=no_hls durationMs=${Date.now() - started}`
      );
      return null;
    }
    const filename = mediaFilename('vk', videoId, '', 'mp4');
    const token = storeYtDlpMedia({
      kind: 'hls-remux',
      platform: 'vk',
      cookiesPath: '',
      directVideoUrl: hlsUrl,
      inputUrl: info.normalizedUrl,
      filename,
      ext: 'mp4',
    });
    const tokenUrl = `/api/ytdlp/media?t=${token}`;
    const tokenDownload = `${tokenUrl}&dl=1&fn=${encodeURIComponent(filename)}`;
    const title = cleanVideoText(vkPayloadField(text, 'title'));
    const owner = cleanVideoText(vkPayloadField(text, 'owner_name'));
    const duration = Number(vkPayloadField(text, 'duration')) || null;
    const coverUrl = normalizeMediaUrl(vkPayloadField(text, 'thumb'));
    const built = buildOmniMedia(
      info,
      [
        {
          kind: 'video',
          url: tokenUrl,
          download: tokenDownload,
          preset: true,
          ext: 'mp4',
          width: 0,
          height: 0,
          duration,
          thumbnail: coverUrl,
          hasAudio: true,
          qualities: [
            { quality: 'HD', url: tokenUrl, download: tokenDownload },
          ],
        },
      ],
      { title, description: '', username: owner, full_name: owner, duration },
      {
        author: normalizeSocialAuthor(
          { username: owner || 'vk', nickname: owner || 'VK creator' },
          info
        ),
      }
    );
    if (!built) return null;
    built.engine = 'vk-scrape';
    console.log(
      `[vk-resolve] provider=vk-scrape status=success durationMs=${
        Date.now() - started
      }`
    );
    return built;
  } catch (error) {
    if (options.signal && options.signal.aborted) return null;
    console.warn(
      `[vk-resolve] provider=vk-scrape status=failed durationMs=${
        Date.now() - started
      }:`,
      String((error && error.message) || '').slice(0, 160)
    );
    return null;
  }
}

async function resolveVkMedia(info) {
  maybePruneMergedTempFiles();
  const started = Date.now();
  const label = 'vk-resolve';

  // Race: VK page scraping (al_video.php) against yt-dlp. Both run at the
  // same time; whichever returns usable media first wins and the other is
  // aborted (its child process is killed).
  const racers = [];
  if (providerAllowed('vk', 'vk-scrape')) {
    racers.push({
      name: 'vk-scrape',
      run: (signal) => resolveViaVkScrape(info, { signal }),
    });
  }
  if (
    COBALT_ENABLED &&
    COBALT_CONFIGURED &&
    providerAllowed('vk', 'cobalt')
  ) {
    racers.push(cobaltExtraRacer(info));
  }
  if (YT_DLP_ENABLED && providerAllowed('vk', 'ytdlp')) {
    racers.push({
      name: 'ytdlp',
      run: async (signal) => {
        try {
          return await resolveViaYtDlp('vk', info.normalizedUrl, undefined, {
            signal,
          });
        } catch {
          return null;
        }
      },
    });
  }
  const winner = await raceResolvers(label, racers, 'vk');
  if (winner && !isSilentVideoData(winner)) {
    console.log(
      `[${label}] provider=${
        winner.engine || 'ytdlp'
      } status=success durationMs=${Date.now() - started}`
    );
    return winner;
  }
  console.warn(
    `[${label}] provider=race-vk-scrape+ytdlp status=failed durationMs=${
      Date.now() - started
    }`
  );
  throw new ApiError(502, PLATFORM_ERROR_MESSAGES.vk, 'NO_MEDIA');
}

/* --- Vimeo: its own API first, yt-dlp fallback ----------------------- */

// Vimeo resolves through api.vimeo.com (client-credentials token, then the
// progressive MP4 files in `files`/`download`). yt-dlp is only a fallback:
// on hosts where the yt-dlp binary is missing or slow to start, the API path
// still works. Optional operator credentials (VIMEO_ACCESS_TOKEN or
// VIMEO_CLIENT_ID + VIMEO_CLIENT_SECRET) replace the bundled public client.
const VIMEO_RESOLVER_ORDER = ['vimeo-api', 'ytdlp'];
let VIMEO_API_TIMEOUT_MS = boundedEnvNumber(
  'VIMEO_API_TIMEOUT_MS',
  20_000,
  5_000,
  60_000
);
const VIMEO_DEFAULT_CLIENT_BASIC =
  'NzRmYTg5YjgxMWExY2JiNzUwZDg1MjhkMTYzZjQ4YWYyOGEyZGJlMTp4OGx2NFd3QnNvY1lkamI2UVZsdjdDYlNwSDUrdm50YzdNNThvWDcwN1JrenJGZC9tR1lReUNlRjRSVklZeWhYZVpRS0tBcU9YYzRoTGY2Z1dlVkJFYkdJc0dMRHpoZWFZbU0reDRqZ1dkZ1diZmdIdGUrNUM5RVBySlM0VG1qcw==';
const VIMEO_APP_UA =
  'com.vimeo.android.videoapp (OnePlus, ONEPLUS A6003, OnePlus, Android 14/34 Version 11.8.1) Kotlin VimeoNetworking/3.12.0';
const VIMEO_API_FIELDS =
  'uri,name,description,link,duration,width,height,created_time,files,download,privacy,user.name,user.link,user.pictures.sizes,stats.plays,metadata.connections.likes.total,pictures.sizes';

let vimeoTokenCache = { token: '', expires: 0 };

function cleanVideoText(value) {
  return decodeHtmlAttribute(
    String(value || '').replace(/<[^>]*>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function vimeoBasicCredential() {
  const configured = String(adminSetting('VIMEO_CLIENT_BASIC') || '').trim();
  if (configured) return { basic: configured, operator: true };
  const clientId = String(adminSetting('VIMEO_CLIENT_ID') || '').trim();
  const clientSecret = String(adminSetting('VIMEO_CLIENT_SECRET') || '').trim();
  if (clientId && clientSecret) {
    return {
      basic: Buffer.from(`${clientId}:${clientSecret}`).toString('base64'),
      operator: true,
    };
  }
  return { basic: VIMEO_DEFAULT_CLIENT_BASIC, operator: false };
}

async function getVimeoToken(force = false) {
  const configured = String(adminSetting('VIMEO_ACCESS_TOKEN') || '').trim();
  if (configured) return configured;
  const now = Date.now();
  if (!force && vimeoTokenCache.token && vimeoTokenCache.expires > now) {
    return vimeoTokenCache.token;
  }
  const { basic, operator } = vimeoBasicCredential();
  const scope = operator
    ? 'public private video_files'
    : 'private public create edit delete interact upload purchased stats video_files';
  const res = await fetch('https://api.vimeo.com/oauth/authorize/client', {
    method: 'POST',
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/vnd.vimeo.*+json; version=3.4.10',
      'user-agent': VIMEO_APP_UA,
    },
    body: `grant_type=client_credentials&scope=${encodeURIComponent(scope)}`,
    signal: AbortSignal.timeout(VIMEO_API_TIMEOUT_MS),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || !json.access_token) {
    throw new ApiError(502, 'Could not authenticate with Vimeo. Please try again.', 'SERVICE_ERROR');
  }
  const ttl = Math.max(
    300,
    Math.min(Number(json.expires_in) || 3600, 86400) - 120
  );
  vimeoTokenCache = { token: json.access_token, expires: now + ttl * 1000 };
  return vimeoTokenCache.token;
}

async function fetchVimeoVideo(id, hash) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getVimeoToken(attempt > 0);
    const endpoint = new URL(`https://api.vimeo.com/videos/${encodeURIComponent(id)}`);
    endpoint.searchParams.set('fields', VIMEO_API_FIELDS);
    if (hash) endpoint.searchParams.set('h', hash);

    const res = await fetch(endpoint, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.vimeo.*+json; version=3.4.10',
        'user-agent': VIMEO_APP_UA,
      },
      signal: AbortSignal.timeout(VIMEO_API_TIMEOUT_MS),
    });

    if (res.status === 401 && attempt === 0) continue;
    if (res.status === 404) {
      throw new ApiError(404, 'This Vimeo video was not found. It may be private or deleted.', 'UNAVAILABLE');
    }
    if (!res.ok) {
      throw new ApiError(502, `Vimeo returned ${res.status}. Please try again.`, 'SERVICE_ERROR');
    }
    const json = await res.json().catch(() => null);
    if (!json || typeof json !== 'object') {
      throw new ApiError(502, 'Vimeo returned an invalid response. Please try again.', 'SERVICE_ERROR');
    }
    return json;
  }
  throw new ApiError(502, 'Could not read this Vimeo video. Please try again.', 'SERVICE_ERROR');
}

function vimeoRenditions(data) {
  const out = [];
  const seen = new Set();
  const add = (file) => {
    if (!file || typeof file !== 'object') return;
    const url = normalizeMediaUrl(file.link);
    if (!url || seen.has(url)) return;
    const type = String(file.type || '').toLowerCase();
    if (type && !type.includes('mp4')) return;
    if (isHlsUrl(url) || url.includes('.m3u8')) return;
    // The streaming (`/play/<uuid>`) entry is an HLS manifest, not a file.
    if (url.includes('/play/') && !url.includes('progressive_redirect')) return;
    // `files` and `download` often list the same rendition twice with
    // different signed URLs — keep one entry per resolution.
    const renditionKey =
      file.width && file.height
        ? `${file.width}x${file.height}`
        : url;
    if (seen.has(renditionKey)) return;
    seen.add(url);
    seen.add(renditionKey);
    out.push({
      url,
      width: Number(file.width) || 0,
      height: Number(file.height) || 0,
      size: Number(file.size) || 0,
      quality: String(file.quality || ''),
    });
  };
  for (const file of Array.isArray(data && data.files) ? data.files : []) add(file);
  for (const file of Array.isArray(data && data.download) ? data.download : []) add(file);
  out.sort(
    (a, b) =>
      b.width * b.height - a.width * a.height || b.height - a.height || b.size - a.size
  );
  return out;
}

function pickLargestPicture(sizes) {
  if (!Array.isArray(sizes)) return null;
  let best = null;
  for (const size of sizes) {
    const url = size && normalizeMediaUrl(size.link);
    if (!url) continue;
    const area = (Number(size.width) || 0) * (Number(size.height) || 0);
    if (!best || area > best.area) best = { url, area };
  }
  return best ? best.url : null;
}

function mapVimeoVideo(data, info) {
  const id =
    extractVimeoId(info && info.normalizedUrl) ||
    String((info && info.mediaId) || '');
  if (!id || !data || typeof data !== 'object') return null;
  const renditions = vimeoRenditions(data);
  if (!renditions.length) return null;

  const user = data.user && typeof data.user === 'object' ? data.user : {};
  let username = '';
  try {
    username = decodeURIComponent(
      new URL(String(user.link || '')).pathname.split('/').filter(Boolean).pop() || ''
    );
  } catch {
    username = '';
  }
  const author = normalizeSocialAuthor(
    {
      username: username || 'vimeo',
      nickname: textValue(user.name) || username || 'Vimeo creator',
      avatar:
        pickLargestPicture(user.pictures && user.pictures.sizes) || undefined,
      verified: false,
    },
    info
  );
  const coverUrl =
    pickLargestPicture(data.pictures && data.pictures.sizes) || null;
  const best = renditions[0];
  const qualities = renditions.slice(0, 8).map((rendition, index) => ({
    quality:
      rendition.height > 0
        ? `${rendition.height}p`
        : rendition.quality || 'MP4',
    url: mediaProxy(rendition.url),
    download: proxiedMedia(
      rendition.url,
      mediaFilename(
        author.username,
        id,
        index === 0 ? '' : String(index + 1),
        'mp4'
      )
    ),
  }));
  const permalink =
    typeof data.link === 'string' && /^https:\/\//i.test(data.link)
      ? data.link
      : info.normalizedUrl;

  return {
    ok: true,
    source: 'vimeo',
    engine: 'vimeo-api',
    id,
    type: 'video',
    title: cleanVideoText(data.name) || `Vimeo video ${id}`,
    description: cleanVideoText(data.description),
    createdAt: data.created_time ? pinterestDateSeconds(data.created_time) : null,
    duration: Number(data.duration) || null,
    width: Number(data.width) || null,
    height: Number(data.height) || null,
    author,
    stats: {
      plays: toCount(data.stats && data.stats.plays),
      likes: toCount(
        data.metadata &&
          data.metadata.connections &&
          data.metadata.connections.likes &&
          data.metadata.connections.likes.total
      ),
      comments: 0,
      shares: 0,
    },
    cover: coverUrl ? mediaProxy(coverUrl) : null,
    video: {
      url: mediaProxy(best.url),
      download: proxiedMedia(
        best.url,
        mediaFilename(author.username, id, '', 'mp4')
      ),
      hasAudio: true,
      qualities,
    },
    audio: null,
    images: [],
    permalink,
  };
}

async function resolveViaVimeoApi(info, options = {}) {
  if (options.signal && options.signal.aborted) return null;
  if (!providerAllowed('vimeo', 'vimeo-api')) return null;
  const id = extractVimeoId(info && info.normalizedUrl);
  if (!id) return null;
  const hash = extractVimeoHash(info.normalizedUrl);
  const data = await fetchVimeoVideo(id, hash);
  if (options.signal && options.signal.aborted) return null;
  const renditions = vimeoRenditions(data);
  if (!renditions.length) {
    throw new ApiError(
      404,
      'This Vimeo video does not expose a downloadable MP4. It may be private, embedded-only, or region-locked.',
      'UNAVAILABLE'
    );
  }
  // Progressive links are streamed through this server (both preview and
  // download go through /api/media), so verify the best rendition really
  // streams from here. Vimeo answers some hosting/region IPs with 403 on
  // these signed links; without this check the result would look successful
  // while every download returns 502.
  const probe = await probeStream(renditions[0].url, {
    expect: 'video',
    timeoutMs: 8000,
    signal: options.signal,
  });
  if (probe.verdict !== 'ok') {
    throw new ApiError(
      502,
      'Vimeo did not return a playable stream from this server. It may be region-locked or blocking this host - try again later.',
      'SERVICE_ERROR'
    );
  }
  const mapped = mapVimeoVideo(data, info);
  return mapped;
}

async function resolveVimeoExisting(info, signal) {
  maybePruneMergedTempFiles();
  if (signal && signal.aborted) return null;
  const started = Date.now();

  let directError = null;
  try {
    const data = await resolveViaVimeoApi(info, { signal });
    if (data) {
      console.log(
        `[vimeo-resolve] provider=vimeo-api status=success durationMs=${
          Date.now() - started
        }`
      );
      return data;
    }
  } catch (error) {
    if (signal && signal.aborted) return null;
    directError = error;
    console.warn(
      `[vimeo-resolve] provider=vimeo-api status=failed durationMs=${
        Date.now() - started
      }:`,
      String((error && error.message) || '').slice(0, 200)
    );
  }
  if (signal && signal.aborted) return null;

  if (YT_DLP_ENABLED && providerAllowed('vimeo', 'ytdlp')) {
    const fallbackStarted = Date.now();
    try {
      const data = await resolveViaYtDlp(
        'vimeo',
        info.normalizedUrl,
        undefined,
        signal ? { signal } : {}
      );
      console.log(
        `[vimeo-resolve] provider=ytdlp status=success durationMs=${
          Date.now() - fallbackStarted
        } totalMs=${Date.now() - started}`
      );
      return data;
    } catch (error) {
      if (signal && signal.aborted) return null;
      console.warn(
        `[vimeo-resolve] provider=ytdlp status=failed durationMs=${
          Date.now() - fallbackStarted
        } totalMs=${Date.now() - started}:`,
        String((error && error.message) || '').slice(0, 200)
      );
    }
  }
  if (directError instanceof ApiError && directError.status === 404) {
    throw directError;
  }
  if (directError instanceof ApiError && directError.status === 502) {
    throw directError;
  }
  throw new ApiError(502, PLATFORM_ERROR_MESSAGES.vimeo, 'NO_MEDIA');
}

async function resolveVimeoMedia(info) {
  const extraRacers = [];
  if (
    COBALT_ENABLED &&
    COBALT_CONFIGURED &&
    providerAllowed('vimeo', 'cobalt')
  ) {
    extraRacers.push(cobaltExtraRacer(info));
  }
  if (!extraRacers.length) return resolveVimeoExisting(info);
  return raceWithExisting(
    'vimeo-resolve',
    (signal) => resolveVimeoExisting(info, signal),
    extraRacers,
    new ApiError(502, PLATFORM_ERROR_MESSAGES.vimeo, 'NO_MEDIA'),
    'vimeo'
  );
}

/* --- Dailymotion: its own API first, yt-dlp fallback ------------------- */

// Dailymotion resolves through its player metadata endpoint, which exposes a
// signed HLS master playlist. `/api/dailymotion/media` streams the chosen
// variant (init segment + media segments) as one MP4 over HTTP/2 — the CDN
// intermittently challenges HTTP/1.1 manifest requests. An optional partner
// token (DAILYMOTION_ACCESS_TOKEN or CLIENT_ID + CLIENT_SECRET) enables the
// official downloads endpoint as a middle stage. yt-dlp is the last resort.
const DAILYMOTION_RESOLVER_ORDER = ['dailymotion-api', 'dailymotion-official', 'ytdlp'];
let DAILYMOTION_API_TIMEOUT_MS = boundedEnvNumber(
  'DAILYMOTION_API_TIMEOUT_MS',
  20_000,
  5_000,
  60_000
);

function parseHlsAttributes(value) {
  const attrs = {};
  const pattern = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
  let match;
  while ((match = pattern.exec(String(value || '')))) {
    attrs[match[1].toUpperCase()] =
      match[3] !== undefined ? match[3] : match[2].trim();
  }
  return attrs;
}

function parseDailymotionMaster(text, baseUrl = 'https://www.dailymotion.com/') {
  const lines = String(text || '').split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
    const attrs = parseHlsAttributes(line.slice(line.indexOf(':') + 1));
    let uri = '';
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j].trim();
      if (!next) continue;
      if (next.startsWith('#')) break;
      uri = next;
      break;
    }
    if (!uri) continue;
    const resolution = String(attrs.RESOLUTION || '').match(/(\d+)x(\d+)/);
    let url;
    try {
      url = new URL(uri, baseUrl).href;
    } catch {
      continue;
    }
    variants.push({
      url,
      width: resolution ? Number(resolution[1]) : 0,
      height: resolution ? Number(resolution[2]) : 0,
      bandwidth: Number(attrs.BANDWIDTH) || 0,
      name: attrs.NAME || '',
    });
  }
  return variants;
}

function pickDailymotionVariant(variants, preferred = 'best') {
  const list = (Array.isArray(variants) ? variants : []).filter(
    (item) => item && typeof item.url === 'string' && item.url
  );
  if (!list.length) return null;
  const wanted = String(preferred || '').trim().toLowerCase();
  if (wanted && wanted !== 'best' && wanted !== 'auto') {
    const named = list.find(
      (item) => String(item.name || '').toLowerCase() === wanted
    );
    if (named) return named;
    const height = Number(wanted);
    if (Number.isFinite(height) && height > 0) {
      const sized = list.find(
        (item) => item.height === height || item.width === height
      );
      if (sized) return sized;
    }
  }
  return list.reduce((best, item) =>
    item.width * item.height > best.width * best.height ||
    (item.width * item.height === best.width * best.height &&
      (item.bandwidth || 0) > (best.bandwidth || 0))
      ? item
      : best
  );
}

function parseDailymotionVariant(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/);
  const segments = [];
  let init = null;
  let pending = 0;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP')) {
      const attrs = parseHlsAttributes(line.slice(line.indexOf(':') + 1));
      if (attrs.URI) {
        try {
          init = new URL(attrs.URI, baseUrl).href;
        } catch {
          init = null;
        }
      }
      continue;
    }
    if (line.startsWith('#EXTINF')) {
      pending = Number(line.slice(line.indexOf(':') + 1).split(',')[0]) || 0;
      continue;
    }
    if (line.startsWith('#')) continue;
    try {
      segments.push(new URL(line, baseUrl).href);
      pending = 0;
    } catch {
      /* ignore malformed playlist lines */
    }
  }
  return { init, segments };
}

function decodeH2Body(buffer, headers) {
  const encoding = String(
    (headers && headers['content-encoding']) || ''
  ).toLowerCase();
  try {
    if (encoding.includes('br')) return zlib.brotliDecompressSync(buffer);
    if (encoding.includes('gzip')) return zlib.gunzipSync(buffer);
    if (encoding.includes('deflate')) return zlib.inflateSync(buffer);
  } catch {
    /* leave the body untouched if decompression fails */
  }
  return buffer;
}

function dailymotionCookieHeader(res) {
  try {
    const raw =
      res && res.headers && typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [];
    return raw
      .map((value) => String(value).split(';')[0].trim())
      .filter((value) => /^[A-Za-z0-9_-]+=[^;\r\n]*$/.test(value))
      .join('; ');
  } catch {
    return '';
  }
}

// One reused HTTP/2 session per CDN origin. The metadata response sets
// first-party cookies that the manifest CDN expects, so they are forwarded
// to *.dailymotion.com hosts only (never to the dmcdn.net segment hosts).
function createDailymotionSession(cookieHeader = '') {
  const clients = new Map();

  function clientFor(origin) {
    let client = clients.get(origin);
    if (client && !client.closed && !client.destroyed) return client;
    client = http2.connect(origin, {
      peerMaxConcurrentStreams: 100,
      settings: {
        enablePush: false,
        initialWindowSize: 6291456,
        maxFrameSize: 16384,
      },
    });
    client.on('error', () => clients.delete(origin));
    client.on('goaway', () => {
      clients.delete(origin);
      client.destroy();
    });
    clients.set(origin, client);
    return client;
  }

  function request(client, url) {
    return new Promise((resolve, reject) => {
      let target;
      try {
        target = new URL(url);
      } catch {
        reject(new Error('Invalid HLS URL'));
        return;
      }
      const headers = {
        ':method': 'GET',
        ':path': target.pathname + target.search,
        ':authority': target.host,
        ':scheme': 'https',
        'user-agent': DESKTOP_UA,
        accept: '*/*',
        referer: 'https://www.dailymotion.com/',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
      };
      if (
        cookieHeader &&
        (target.hostname === 'dailymotion.com' ||
          target.hostname.endsWith('.dailymotion.com'))
      ) {
        headers.cookie = cookieHeader;
      }
      const req = client.request(headers);
      let status = 0;
      let responseHeaders = {};
      const chunks = [];
      req.setTimeout(30_000, () =>
        req.destroy(new Error('HLS request timed out'))
      );
      req.on('response', (value) => {
        status = Number(value[':status']) || 0;
        responseHeaders = value;
      });
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        resolve({
          status,
          headers: responseHeaders,
          body: decodeH2Body(Buffer.concat(chunks), responseHeaders),
        });
      });
      req.on('error', reject);
      req.end();
    });
  }

  async function get(url, attempts = 4) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new ApiError(502, 'Invalid Dailymotion CDN URL.', 'SERVICE_ERROR');
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      isPrivateOrLocalHost(parsed.hostname) ||
      !isAllowedMediaHost(parsed.hostname)
    ) {
      throw new ApiError(502, 'Invalid Dailymotion CDN URL.', 'SERVICE_ERROR');
    }
    const origin = parsed.origin;
    let lastStatus = 0;
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const result = await request(clientFor(origin), parsed.href);
        if (result.status === 200) return result;
        lastStatus = result.status;
        if (result.status === 404) break;
        const client = clients.get(origin);
        clients.delete(origin);
        if (client) client.destroy();
      } catch (error) {
        lastError = error;
        const client = clients.get(origin);
        clients.delete(origin);
        if (client) client.destroy();
      }
      await new Promise((resolve) =>
        setTimeout(resolve, 300 + attempt * 350)
      );
    }
    throw new ApiError(
      502,
      lastStatus
        ? `Dailymotion's CDN returned ${lastStatus}. Please try again.`
        : `Could not reach Dailymotion's CDN${
            lastError ? ` (${lastError.message})` : ''
          }. Please try again.`,
      'SERVICE_ERROR'
    );
  }

  function close() {
    for (const client of clients.values()) {
      try {
        client.destroy();
      } catch {
        /* already closed */
      }
    }
    clients.clear();
  }

  return { get, close };
}

async function fetchDailymotionMetadata(id) {
  const endpoint = `https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(id)}`;
  const res = await fetch(endpoint, {
    headers: {
      'user-agent': DESKTOP_UA,
      accept: 'application/json, text/plain, */*',
      'accept-language': 'en-US,en;q=0.9',
      referer: `https://www.dailymotion.com/video/${id}`,
    },
    signal: AbortSignal.timeout(DAILYMOTION_API_TIMEOUT_MS),
  });
  const cookie = dailymotionCookieHeader(res);
  if (res.status === 404 || res.status === 410) {
    throw new ApiError(404, 'This Dailymotion video was not found. It may be deleted or private.', 'UNAVAILABLE');
  }
  if (!res.ok) {
    throw new ApiError(502, `Dailymotion returned ${res.status}. Please try again.`, 'SERVICE_ERROR');
  }
  const data = await res.json().catch(() => null);
  if (!data || typeof data !== 'object' || data.error) {
    throw new ApiError(404, 'This Dailymotion video is unavailable. It may be private or deleted.', 'UNAVAILABLE');
  }
  if (data.private || data.is_password_protected) {
    throw new ApiError(404, 'This Dailymotion video is private or password-protected.', 'UNAVAILABLE');
  }
  const hls = Array.isArray(data.qualities && data.qualities.auto)
    ? data.qualities.auto.find(
        (quality) =>
          /mpegurl/i.test(String(quality.type || '')) ||
          /\.m3u8(?:$|\?)/i.test(String(quality.url || ''))
      )
    : null;
  const hlsUrl = hls && normalizeMediaUrl(hls.url);
  if (!hlsUrl) {
    throw new ApiError(
      404,
      'Dailymotion did not expose a downloadable stream for this video.',
      'UNAVAILABLE'
    );
  }
  return { data, hlsUrl, cookie };
}

function pickDailymotionImage(map) {
  if (!map || typeof map !== 'object') return null;
  let best = null;
  for (const [key, value] of Object.entries(map)) {
    const url = normalizeMediaUrl(value);
    if (!url) continue;
    const size = Number(key) || 0;
    if (!best || size > best.size) best = { url, size };
  }
  return best ? best.url : null;
}

function mapDailymotionVideo(data, id, info) {
  const owner =
    data && data.owner && typeof data.owner === 'object' ? data.owner : {};
  const username =
    textValue(owner.username || owner.screenname) || 'dailymotion';
  const author = normalizeSocialAuthor(
    {
      username,
      nickname: textValue(owner.screenname || owner.username) || username,
      avatar: pickDailymotionImage(owner.avatars) || undefined,
      verified: Boolean(data && data.verified),
    },
    info
  );
  const coverUrl = pickDailymotionImage(data && data.thumbnails);
  const mediaUrl = `/api/dailymotion/media?id=${encodeURIComponent(id)}`;
  const filename = mediaFilename(author.username, id, '', 'mp4');
  const downloadUrl = `${mediaUrl}&dl=1&fn=${encodeURIComponent(filename)}`;

  return {
    ok: true,
    source: 'dailymotion',
    engine: 'dailymotion-api',
    id,
    type: 'video',
    title: cleanVideoText(data && data.title) || `Dailymotion video ${id}`,
    description: cleanVideoText(data && data.description),
    createdAt: unixSeconds(data && data.created_time),
    duration: Number(data && data.duration) || null,
    author,
    stats: {
      plays: toCount(data && (data.views_total ?? data.views)),
      likes: toCount(data && (data.likes_total ?? data.likes)),
      comments: 0,
      shares: 0,
    },
    cover: coverUrl ? mediaProxy(coverUrl) : null,
    video: {
      url: mediaUrl,
      download: downloadUrl,
      hasAudio: true,
      qualities: [
        { quality: 'Best available', url: mediaUrl, download: downloadUrl },
      ],
    },
    audio: null,
    images: [],
    permalink: `https://www.dailymotion.com/video/${id}`,
  };
}

async function resolveViaDailymotionApi(info) {
  if (!providerAllowed('dailymotion', 'dailymotion-api')) return null;
  const id = extractDailymotionId(info && info.normalizedUrl);
  if (!id) return null;
  const { data } = await fetchDailymotionMetadata(id);
  return mapDailymotionVideo(data, id, info);
}

/* Optional partner stage: official downloads endpoint (needs a partner
 * account with the Stream URL add-on). Returns null when not configured. */
let dailymotionTokenCache = { token: '', expires: 0 };

async function getDailymotionToken() {
  const configured = String(adminSetting('DAILYMOTION_ACCESS_TOKEN') || '').trim();
  if (configured) return configured;
  const clientId = String(adminSetting('DAILYMOTION_CLIENT_ID') || '').trim();
  const clientSecret = String(adminSetting('DAILYMOTION_CLIENT_SECRET') || '').trim();
  if (!clientId || !clientSecret) return '';
  const now = Date.now();
  if (
    dailymotionTokenCache.token &&
    dailymotionTokenCache.expires > now
  ) {
    return dailymotionTokenCache.token;
  }
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    scope: 'video.read',
    client_id: clientId,
    client_secret: clientSecret,
  });
  const res = await fetch('https://oauth2.dailymotion.com/v2/token', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(DAILYMOTION_API_TIMEOUT_MS),
  }).catch(() => null);
  if (!res || !res.ok) return '';
  const json = await res.json().catch(() => null);
  if (!json || !json.access_token) return '';
  const ttl = Math.max(
    300,
    Math.min(Number(json.expires_in) || 3600, 86400) - 120
  );
  dailymotionTokenCache = {
    token: json.access_token,
    expires: now + ttl * 1000,
  };
  return json.access_token;
}

async function resolveViaDailymotionOfficial(info) {
  if (!providerAllowed('dailymotion', 'dailymotion-official')) return null;
  const id = extractDailymotionId(info && info.normalizedUrl);
  if (!id) return null;
  const token = await getDailymotionToken();
  if (!token) return null;

  const res = await fetch(
    `https://api.dailymotion.com/v2/videos/${encodeURIComponent(id)}/downloads`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: '{}',
      signal: AbortSignal.timeout(DAILYMOTION_API_TIMEOUT_MS),
    }
  ).catch(() => null);
  if (!res) return null;
  if (res.status === 404) {
    throw new ApiError(404, 'This Dailymotion video was not found. It may be private or deleted.', 'UNAVAILABLE');
  }
  if (!res.ok) {
    console.warn(
      `[dailymotion-resolve] provider=dailymotion-official status=failed http=${res.status}`
    );
    return null;
  }
  const json = await res.json().catch(() => null);
  const entries = (Array.isArray(json && json.downloads) ? json.downloads : [])
    .map((entry) => ({
      type: entry && entry.type === 'audio' ? 'audio' : 'video',
      url: entry && normalizeMediaUrl(entry.download_url),
      quality: String((entry && (entry.label || entry.quality)) || ''),
    }))
    .filter((entry) => entry.url);
  const videos = entries.filter((entry) => entry.type === 'video');
  if (!videos.length) return null;

  let base = null;
  try {
    const { data } = await fetchDailymotionMetadata(id);
    base = mapDailymotionVideo(data, id, info);
  } catch {
    base = null;
  }
  if (!base) {
    base = {
      ok: true,
      source: 'dailymotion',
      engine: 'dailymotion-official',
      id,
      type: 'video',
      title: `Dailymotion video ${id}`,
      description: '',
      createdAt: null,
      duration: null,
      author: normalizeSocialAuthor('dailymotion', info),
      stats: { plays: 0, likes: 0, comments: 0, shares: 0 },
      cover: null,
      audio: null,
      images: [],
      permalink: `https://www.dailymotion.com/video/${id}`,
    };
  }
  base.engine = 'dailymotion-official';
  const qualities = videos.slice(0, 8).map((entry, index) => ({
    quality: entry.quality || 'MP4',
    url: mediaProxy(entry.url),
    download: proxiedMedia(
      entry.url,
      mediaFilename(base.author.username, id, index === 0 ? '' : String(index + 1), 'mp4')
    ),
  }));
  base.video = {
    url: qualities[0].url,
    download: qualities[0].download,
    hasAudio: true,
    qualities,
  };
  return base;
}

async function resolveDailymotionExisting(info, signal) {
  maybePruneMergedTempFiles();
  if (signal && signal.aborted) return null;
  const started = Date.now();
  let directError = null;

  try {
    const data = await resolveViaDailymotionApi(info);
    if (data) {
      console.log(
        `[dailymotion-resolve] provider=dailymotion-api status=success durationMs=${
          Date.now() - started
        }`
      );
      return data;
    }
  } catch (error) {
    if (signal && signal.aborted) return null;
    directError = error;
    console.warn(
      `[dailymotion-resolve] provider=dailymotion-api status=failed durationMs=${
        Date.now() - started
      }:`,
      String((error && error.message) || '').slice(0, 200)
    );
  }
  if (signal && signal.aborted) return null;

  try {
    const official = await resolveViaDailymotionOfficial(info);
    if (official) {
      console.log(
        `[dailymotion-resolve] provider=dailymotion-official status=success durationMs=${
          Date.now() - started
        }`
      );
      return official;
    }
  } catch (error) {
    if (signal && signal.aborted) return null;
    console.warn(
      `[dailymotion-resolve] provider=dailymotion-official status=failed:`,
      String((error && error.message) || '').slice(0, 200)
    );
    if (!directError && error instanceof ApiError) directError = error;
  }
  if (signal && signal.aborted) return null;

  if (YT_DLP_ENABLED && providerAllowed('dailymotion', 'ytdlp')) {
    const fallbackStarted = Date.now();
    try {
      const data = await resolveViaYtDlp(
        'dailymotion',
        info.normalizedUrl,
        undefined,
        signal ? { signal } : {}
      );
      console.log(
        `[dailymotion-resolve] provider=ytdlp status=success durationMs=${
          Date.now() - fallbackStarted
        } totalMs=${Date.now() - started}`
      );
      return data;
    } catch (error) {
      if (signal && signal.aborted) return null;
      console.warn(
        `[dailymotion-resolve] provider=ytdlp status=failed durationMs=${
          Date.now() - fallbackStarted
        } totalMs=${Date.now() - started}:`,
        String((error && error.message) || '').slice(0, 200)
      );
    }
  }
  if (directError instanceof ApiError && directError.status === 404) {
    throw directError;
  }
  throw new ApiError(502, PLATFORM_ERROR_MESSAGES.dailymotion, 'NO_MEDIA');
}

async function resolveDailymotionMedia(info) {
  const extraRacers = [];
  if (
    COBALT_ENABLED &&
    COBALT_CONFIGURED &&
    providerAllowed('dailymotion', 'cobalt')
  ) {
    extraRacers.push(cobaltExtraRacer(info));
  }
  if (!extraRacers.length) return resolveDailymotionExisting(info);
  return raceWithExisting(
    'dailymotion-resolve',
    (signal) => resolveDailymotionExisting(info, signal),
    extraRacers,
    new ApiError(502, PLATFORM_ERROR_MESSAGES.dailymotion, 'NO_MEDIA'),
    'dailymotion'
  );
}

// Dailymotion variants are usually MPEG-TS segments (no init segment), which
// browsers cannot play from a <video> tag. When ffmpeg is available, pipe the
// concatenated segments through it and stream a fragmented MP4 instead
// (`-c copy`, no re-encode). fMP4 variants (init segment present) skip this
// and are concatenated raw, which is already a valid MP4.
function streamDailymotionViaFfmpeg(res, session, parts) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(
        FFMPEG_PATH,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          'pipe:0',
          '-map',
          '0:v:0',
          '-map',
          '0:a?',
          '-c',
          'copy',
          // TS carries AAC as ADTS; the MP4 muxer needs ASC (same fix
          // yt-dlp applies when remuxing HLS) or it aborts with
          // "Operation not permitted" after writing only the init segment.
          '-bsf:a',
          'aac_adtstoasc',
          '-f',
          'mp4',
          '-movflags',
          'frag_keyframe+empty_moov+default_base_moof',
          'pipe:1',
        ],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      );
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    let aborted = false;
    let flushed = false;
    let exited = false;
    let stderr = '';

    const finish = (error) => {
      if (settled) return;
      settled = true;
      res.off('close', onClose);
      if (error) reject(error);
      else resolve();
    };
    const onClose = () => {
      aborted = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      session.close();
    };
    res.on('close', onClose);
    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.stdout.on('data', (chunk) => {
      if (!flushed) {
        flushed = true;
        res.flushHeaders?.();
      }
      if (!res.write(chunk)) child.stdout.pause();
    });
    res.on('drain', () => {
      if (!child.stdout.destroyed) child.stdout.resume();
    });
    child.on('error', (error) => {
      exited = true;
      finish(error);
    });
    child.on('close', (code) => {
      exited = true;
      if (code !== 0 && !aborted) {
        const detail = stderr.trim().split('\n').filter(Boolean).pop() || '';
        finish(
          new Error(
            `ffmpeg exited with code ${code}${detail ? `: ${detail}` : ''}`
          )
        );
      } else {
        finish(null);
      }
    });

    (async () => {
      try {
        for (const part of parts) {
          if (aborted || res.destroyed || exited) break;
          const chunk = await session.get(part, 4);
          if (aborted || res.destroyed || exited) break;
          if (child.stdin.destroyed || child.stdin.writableEnded) break;
          if (!child.stdin.write(chunk.body)) {
            await new Promise((doneWaiting) => {
              const done = () => {
                child.stdin.off('drain', done);
                child.stdin.off('close', done);
                child.off('close', done);
                doneWaiting();
              };
              child.stdin.once('drain', done);
              child.stdin.once('close', done);
              child.once('close', done);
            });
          }
        }
      } catch (error) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        finish(error);
        return;
      }
      try {
        if (!child.stdin.destroyed && !child.stdin.writableEnded) {
          child.stdin.end();
        }
      } catch {
        /* ffmpeg already gone */
      }
    })();
  });
}

async function handleDailymotionMedia(req, res, requestUrl) {
  const id = String(requestUrl.searchParams.get('id') || '').trim();
  if (!id || !/^[A-Za-z0-9]{5,}$/.test(id)) {
    throw new ApiError(400, 'Missing or invalid Dailymotion video id.', 'INVALID_URL');
  }
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.', 'SERVICE_BUSY');
  }

  const preferred = String(requestUrl.searchParams.get('q') || 'best')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 8);
  const download = requestUrl.searchParams.get('dl') === '1';
  const requestedName = String(requestUrl.searchParams.get('fn') || '').trim();

  let meta = await fetchDailymotionMetadata(id);
  let session = createDailymotionSession(meta.cookie);
  let streaming = false;

  try {
    let master;
    try {
      master = await session.get(meta.hlsUrl, 5);
    } catch (firstError) {
      // Signed manifest URLs are short-lived/flaky: refresh the metadata
      // (new signature + cookies) once and retry on a fresh session.
      session.close();
      meta = await fetchDailymotionMetadata(id);
      session = createDailymotionSession(meta.cookie);
      try {
        master = await session.get(meta.hlsUrl, 5);
      } catch {
        throw firstError;
      }
    }
    const variants = parseDailymotionMaster(master.body.toString('utf8'), meta.hlsUrl);
    const variant = pickDailymotionVariant(variants, preferred);
    if (!variant) {
      throw new ApiError(502, 'Dailymotion did not return any downloadable video renditions.', 'SERVICE_ERROR');
    }

    const playlist = await session.get(variant.url, 6);
    const parsed = parseDailymotionVariant(
      playlist.body.toString('utf8'),
      variant.url
    );
    if (!parsed.segments.length) {
      throw new ApiError(502, 'Dailymotion returned an empty video playlist. Please try again.', 'SERVICE_ERROR');
    }
    if (parsed.segments.length > 5000) {
      throw new ApiError(502, 'Dailymotion video is too long to stream as a single file.', 'SERVICE_ERROR');
    }

    res.statusCode = 200;
    res.setHeader('content-type', 'video/mp4');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('accept-ranges', 'none');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (download) {
      const base =
        sanitizeFilename(
          requestedName.replace(/\.[a-z0-9]{2,5}$/i, '') ||
            meta.data.title ||
            `dailymotion-${id}`
        ) || `dailymotion-${id}`;
      res.setHeader(
        'content-disposition',
        contentDisposition(base.endsWith('.mp4') ? base : `${base}.mp4`)
      );
    }

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const parts = parsed.init
      ? [parsed.init, ...parsed.segments]
      : parsed.segments;
    const needsTransmux =
      !parsed.init &&
      FFMPEG_AVAILABLE &&
      parsed.segments.some((segment) => /\.ts(?:$|[?#])/i.test(segment));

    streaming = true;

    let aborted = false;
    res.once('close', () => {
      aborted = true;
      session.close();
    });

    if (needsTransmux) {
      await streamDailymotionViaFfmpeg(res, session, parts);
      if (!aborted && !res.destroyed && !res.writableEnded) res.end();
      return;
    }

    res.flushHeaders?.();

    for (const part of parts) {
      if (aborted || res.destroyed) break;
      const chunk = await session.get(part, 4);
      if (aborted || res.destroyed) break;
      if (!res.write(chunk.body)) {
        await new Promise((resolve) => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
        });
      }
    }

    if (!aborted && !res.destroyed) res.end();
  } catch (error) {
    if (streaming || res.headersSent) {
      console.warn('[dailymotion-media] stream failed:', error.message);
      res.destroy();
      return;
    }
    throw error;
  } finally {
    session.close();
  }
}

async function resolveInstagramMedia(info) {
  maybePruneMergedTempFiles();
  const started = Date.now();
  const label = 'instagram-resolve';

  // 1. Race: DotPlays, the OmniDL backend (gallery-dl, then yt-dlp, with the
  //    Instagram cookies), the btch /igdl API and cobalt. Whichever returns
  //    usable media first wins and the others are aborted. DotPlays is listed
  //    first so sequential mode tries the fast keyless provider first.
  const racers = [];
  if (
    DOTPLAYS_ENABLED &&
    DOTPLAYS_CONFIGURED &&
    providerAllowed('instagram', 'dotplays')
  ) {
    racers.push(dotplaysExtraRacer(info));
  }
  if (OMNIDL_ENABLED && providerAllowed('instagram', 'omnidl')) {
    racers.push({
      name: 'omnidl',
      run: (signal) => resolveViaOmniDl(info, { signal }),
    });
  }
  if (
    BTCH_API_ENABLED &&
    BTCH_API_BASE_URL &&
    providerAllowed('instagram', 'btch')
  ) {
    racers.push({
      name: 'btch-igdl',
      run: (signal) => resolveViaBtchApi(info, { signal }),
    });
  }
  if (
    COBALT_ENABLED &&
    COBALT_CONFIGURED &&
    providerAllowed('instagram', 'cobalt')
  ) {
    racers.push(cobaltExtraRacer(info));
  }
  try {
    const raced = await raceResolvers(label, racers, 'instagram');
    if (raced && !isSilentVideoData(raced)) {
      // Instagram photo posts: always verify audio availability, whichever
      // racer won. If the winner is photos and a yt-dlp probe finds a music
      // track, present the post as a video (image looped over the audio).
      if (
        raced.type === 'photos' &&
        !raced.video &&
        FFMPEG_AVAILABLE &&
        !instagramAudioChecked.has(raced)
      ) {
        const probe = await probeInstagramPhotoAudio(info, {});
        if (probe) {
          const withAudio = await instagramPhotoWithAudio(info, probe, {});
          if (withAudio) {
            console.log(
              `[${label}] provider=audio-check status=success type=video`
            );
            return withAudio;
          }
        }
      }
      return raced;
    }
  } catch (error) {
    console.warn(
      `[${label}] provider=race-omnidl+btch status=failed:`,
      String((error && error.message) || '').slice(0, 200)
    );
  }

  // 2. Boxland API (key rotation + daily cap), merged with ffmpeg when it
  //    hands back separate video/audio files.
  try {
    const boxland = await resolveViaBoxland(info);
    if (boxland && !isSilentVideoData(boxland)) return boxland;
    if (boxland) {
      console.warn(
        `[${label}] provider=boxland status=silent_video; trying yt-dlp merge`
      );
    }
  } catch (error) {
    console.warn(
      `[${label}] provider=boxland status=failed:`,
      String((error && error.message) || '').slice(0, 200)
    );
  }

  // 3. yt-dlp + ffmpeg with the Instagram cookies (silent streams are
  //    merged with their audio track by the token download path).
  const fallbackStarted = Date.now();
  try {
    const data = await resolveViaYtDlp(
      'instagram',
      info.normalizedUrl,
      YT_DLP_TIMEOUT_MS
    );
    console.log(
      `[${label}] provider=ytdlp status=success durationMs=${
        Date.now() - fallbackStarted
      } totalMs=${Date.now() - started}`
    );
    return data;
  } catch (error) {
    console.warn(
      `[${label}] provider=ytdlp status=failed durationMs=${
        Date.now() - fallbackStarted
      } totalMs=${Date.now() - started}:`,
      String((error && error.message) || '').slice(0, 200)
    );
    throw new ApiError(
      502,
      'Could not read this Instagram post. It may be private, deleted, or require login.',
      'NO_MEDIA'
    );
  }
}

async function resolveThreadsExisting(info, signal) {
  maybePruneMergedTempFiles();
  const started = Date.now();
  const label = 'threads-resolve';

  // 1. Free public API (on the expanded canonical post URL — share links
  //    are expanded with Threads cookies + a crawler UA in the handler).
  //    Bundled yt-dlp has no Threads extractor, so putting the OmniDL
  //    yt-dlp stage first only added a slow guaranteed failure there.
  let publicApiData = null;
  if (THREADS_API_ENABLED && providerAllowed('threads', 'threads-api')) {
    publicApiData = await resolveViaThreadsApi(info);
  }
  if (publicApiData && !isSilentVideoData(publicApiData)) {
    return publicApiData;
  }
  if (publicApiData) {
    console.warn(
      `[${label}] provider=public-api status=silent_video; trying OmniDL/yt-dlp merge`
    );
  }
  if (signal && signal.aborted) return null;

  // 2. OmniDL backend (yt-dlp stage) with the Threads cookies - covers
  //    yt-dlp builds that do support Threads and login-gated posts.
  if (OMNIDL_ENABLED && providerAllowed('threads', 'omnidl')) {
    try {
      const omnidl = await resolveViaOmniDl(info, {
        timeoutMs: THREADS_YTDLP_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      });
      if (omnidl) return omnidl;
    } catch (error) {
      console.warn(
        `[${label}] provider=omnidl status=failed:`,
        String((error && error.message) || '').slice(0, 200)
      );
    }
  }
  if (signal && signal.aborted) return null;

  // 3. yt-dlp + ffmpeg with the Threads cookies.
  if (YT_DLP_ENABLED && providerAllowed('threads', 'ytdlp')) {
    const fallbackStarted = Date.now();
    try {
      const data = await resolveViaYtDlp(
        'threads',
        info.normalizedUrl,
        THREADS_YTDLP_TIMEOUT_MS,
        signal ? { signal } : {}
      );
      console.log(
        `[${label}] provider=ytdlp status=success durationMs=${
          Date.now() - fallbackStarted
        } totalMs=${Date.now() - started}`
      );
      return data;
    } catch (error) {
      console.warn(
        `[${label}] provider=ytdlp status=failed durationMs=${
          Date.now() - fallbackStarted
        } totalMs=${Date.now() - started}:`,
        String((error && error.message) || '').slice(0, 200)
      );
      if (signal && signal.aborted) return null;
    }
  }
  throw new ApiError(
    502,
    'Could not read this Threads post. It may be private, deleted, or require login.',
    'NO_MEDIA'
  );
}

async function resolveThreadsMedia(info) {
  const extraRacers = [];
  if (
    DOTPLAYS_ENABLED &&
    DOTPLAYS_CONFIGURED &&
    providerAllowed('threads', 'dotplays')
  ) {
    extraRacers.push(dotplaysExtraRacer(info));
  }
  if (
    COBALT_ENABLED &&
    COBALT_CONFIGURED &&
    providerAllowed('threads', 'cobalt')
  ) {
    extraRacers.push(cobaltExtraRacer(info));
  }
  if (!extraRacers.length) return resolveThreadsExisting(info);
  return raceWithExisting(
    'threads-resolve',
    (signal) => resolveThreadsExisting(info, signal),
    extraRacers,
    new ApiError(
      502,
      'Could not read this Threads post. It may be private, deleted, or require login.',
      'NO_MEDIA'
    ),
    'threads'
  );
}

/* --- X (Twitter): fxtwitter metadata + media, raced with dotplays/cobalt -- */

const FX_TWITTER_API_BASE = 'https://api.fxtwitter.com';
const FX_TWITTER_TIMEOUT_MS = 15000;
const xProbeTargets = new WeakMap();

async function requestFxTwitterStatus(parts, options = {}) {
  if (!parts || !parts.id) return null;
  const path = parts.username
    ? `${encodeURIComponent(parts.username)}/status/${encodeURIComponent(parts.id)}`
    : `i/status/${encodeURIComponent(parts.id)}`;
  const timeoutMs = Math.min(
    Math.max(Number(options.timeoutMs) || FX_TWITTER_TIMEOUT_MS, 1000),
    30000
  );
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal =
    options.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
  let response;
  let raw;
  try {
    response = await fetch(`${FX_TWITTER_API_BASE}/${path}`, {
      headers: {
        'user-agent': DESKTOP_UA,
        accept: 'application/json',
      },
      redirect: 'follow',
      signal,
    });
    raw = await response.text();
  } catch (error) {
    if (options.signal && options.signal.aborted) return null;
    console.warn(
      '[x-resolve] fxtwitter request failed:',
      String((error && error.message) || error).slice(0, 160)
    );
    return null;
  }
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    /* handled below */
  }
  if (response.status === 404 || (data && data.code === 404)) {
    return { notFound: true };
  }
  if (!response.ok || !data || data.code !== 200 || !data.tweet) return null;
  return data;
}

// Maps an api.fxtwitter.com tweet payload to the unified media shape. The
// tweet's `media.all` carries photos (pbs.twimg.com), videos and GIFs
// (video.twimg.com MP4 + thumbnail); every file is served through /api/media
// with the X CDN allow-list and referer.
function mapFxTwitterPayload(payload, info, options = {}) {
  if (!info || info.platform !== 'x') return null;
  const tweet =
    payload && typeof payload === 'object' && payload.tweet && typeof payload.tweet === 'object'
      ? payload.tweet
      : null;
  if (!tweet) return null;
  const mediaIn = tweet.media && typeof tweet.media === 'object' ? tweet.media : {};
  const rawEntries = Array.isArray(mediaIn.all)
    ? mediaIn.all
    : [
        ...(Array.isArray(mediaIn.photos) ? mediaIn.photos : []),
        ...(Array.isArray(mediaIn.videos) ? mediaIn.videos : []),
      ];
  const authorIn = tweet.author && typeof tweet.author === 'object' ? tweet.author : {};
  const author = normalizeSocialAuthor(
    {
      username: authorIn.screen_name || authorIn.username || undefined,
      nickname: authorIn.name || authorIn.screen_name || authorIn.username || undefined,
      avatar: authorIn.avatar_url || undefined,
      verified: Boolean(
        (authorIn.verification && authorIn.verification.verified) ||
          authorIn.verified ||
          authorIn.is_verified
      ),
    },
    info
  );
  const id = String(tweet.id || info.mediaId || '').trim();
  const items = [];
  for (const entry of Array.isArray(rawEntries) ? rawEntries : []) {
    if (!entry || typeof entry !== 'object') continue;
    const type = String(entry.type || '').toLowerCase();
    // Only direct HTTPS CDN files are accepted; fxtwitter also lists HLS
    // playlists in `formats`/`variants`, which are skipped here.
    const rawUrl = normalizeMediaUrl(entry.url);
    if (!rawUrl) continue;
    const urlExt = extensionFromUrl(rawUrl, '').replace(/^\./, '').toLowerCase();
    // Only direct MP4/image files are accepted; HLS playlists (m3u8) are not
    // playable through the media proxy and are skipped.
    if (urlExt === 'm3u8') continue;
    const isVideo =
      type === 'video' ||
      type === 'gif' ||
      ['mp4', 'webm', 'mov', 'm4v'].includes(urlExt);
    if (!isVideo && type && type !== 'photo' && type !== 'image') continue;
    const thumb = normalizeMediaUrl(entry.thumbnail_url || entry.thumbnail);
    const item = {
      kind: isVideo ? 'video' : 'image',
      url: rawUrl,
      directUrl: rawUrl,
      thumbnail: thumb || '',
      width: Number(entry.width) || 0,
      height: Number(entry.height) || 0,
      ext: urlExt || (isVideo ? 'mp4' : 'jpg'),
    };
    if (isVideo) {
      item.duration = Number(entry.duration) || null;
      item.hasAudio = true;
    }
    items.push(item);
  }
  if (!items.length) return null;
  const longestVideo = items.reduce(
    (max, item) =>
      item.kind === 'video' ? Math.max(max, Number(item.duration) || 0) : max,
    0
  );
  const meta = {
    id,
    title: textValue(tweet.text || ''),
    description: '',
    username: author.username,
    full_name: author.nickname,
    timestamp: Number(tweet.created_timestamp) || null,
    duration: longestVideo || null,
    view_count: tweet.views,
    like_count: tweet.likes,
    comment_count: tweet.replies,
    share_count: tweet.retweets,
  };
  const built = buildOmniMedia(info, items, meta, { author });
  if (!built) return null;
  built.engine = 'fxtwitter';
  built.source = 'x';
  built.permalink = info.normalizedUrl;
  const primary = items.find((item) => item.kind === 'video') || items[0];
  if (primary && primary.url) {
    xProbeTargets.set(built, {
      url: primary.url,
      video: primary.kind === 'video',
    });
  }
  return built;
}

async function resolveXViaFxTwitter(info, options = {}) {
  if (!info || info.platform !== 'x') return null;
  if (!providerAllowed('x', 'fxtwitter')) return null;
  if (options.signal && options.signal.aborted) return null;
  const started = Date.now();
  const status = extractXStatus(info.normalizedUrl) || {
    id: info.mediaId,
    username: '',
  };
  if (!status.id) return null;
  const payload = await requestFxTwitterStatus(status, options);
  if (options.signal && options.signal.aborted) return null;
  if (!payload) return null;
  if (payload.notFound) {
    throw new ApiError(
      404,
      'This post could not be found. It may be private or deleted.',
      'NOT_FOUND'
    );
  }
  const mapped = mapFxTwitterPayload(payload, info);
  if (!mapped) {
    console.warn(
      `[x-resolve] provider=fxtwitter status=no_media durationMs=${
        Date.now() - started
      }`
    );
    throw new ApiError(
      422,
      'This post contains no video or photo to download.',
      'NO_MEDIA'
    );
  }
  const target = xProbeTargets.get(mapped);
  if (target && target.url) {
    const probe = await probeStream(target.url, {
      expect: target.video ? 'video' : undefined,
      rejectHtml: target.video ? undefined : true,
      pageReferer: 'https://x.com/',
      signal: options.signal,
    });
    if (options.signal && options.signal.aborted) return null;
    if (probe.verdict !== 'ok') {
      console.warn(
        `[x-resolve] provider=fxtwitter status=probe_${probe.verdict} durationMs=${
          Date.now() - started
        }`
      );
      return null;
    }
    if (probe.sizeBytes && mapped.video && !mapped.video.sizeBytes) {
      mapped.video.sizeBytes = probe.sizeBytes;
    }
  }
  console.log(
    `[x-resolve] provider=fxtwitter status=success type=${mapped.type} durationMs=${
      Date.now() - started
    }`
  );
  return mapped;
}

async function resolveXMedia(info) {
  maybePruneMergedTempFiles();
  const racers = [];
  let explicitError = null;
  if (
    DOTPLAYS_ENABLED &&
    DOTPLAYS_CONFIGURED &&
    providerAllowed('x', 'dotplays')
  ) {
    racers.push(dotplaysExtraRacer(info));
  }
  if (
    COBALT_ENABLED &&
    COBALT_CONFIGURED &&
    providerAllowed('x', 'cobalt')
  ) {
    racers.push(cobaltExtraRacer(info));
  }
  if (YT_DLP_ENABLED && providerAllowed('x', 'ytdlp')) {
    racers.push({
      name: 'ytdlp',
      run: async (signal) => {
        const started = Date.now();
        try {
          const data = await resolveViaYtDlp('x', info.normalizedUrl, undefined, {
            signal,
          });
          console.log(
            `[x-resolve] provider=ytdlp status=success durationMs=${
              Date.now() - started
            }`
          );
          return data;
        } catch (error) {
          if (!(signal && signal.aborted)) {
            console.warn(
              `[x-resolve] provider=ytdlp status=failed durationMs=${
                Date.now() - started
              }:`,
              String((error && error.message) || '').slice(0, 200)
            );
          }
          return null;
        }
      },
    });
  }

  // fxtwitter is preferred for X because it carries the post text, author,
  // stats, cover and every video rendition (1080p/720p/...) or photo in a
  // gallery. It gets a short head start over dotplays/cobalt/yt-dlp; if it is
  // slow or unavailable, the fallback race starts and fxtwitter can still
  // win if it settles first.
  if (providerAllowed('x', 'fxtwitter')) {
    const fxOutcome = resolveXViaFxTwitter(info).then(
      (data) => ({ data }),
      (error) => ({ error })
    );
    const TIMEOUT = Symbol('fxtwitter-headstart');
    let timer = null;
    const headstart = new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT), 3500);
      if (timer.unref) timer.unref();
    });
    const first = await Promise.race([fxOutcome, headstart]);
    clearTimeout(timer);
    if (first !== TIMEOUT) {
      if (first.data) return first.data;
      if (first.error instanceof ApiError) throw first.error;
    }
    if (!racers.length) {
      const outcome = first === TIMEOUT ? await fxOutcome : first;
      if (outcome.data) return outcome.data;
      if (outcome.error instanceof ApiError) throw outcome.error;
      throw new ApiError(502, PLATFORM_ERROR_MESSAGES.x, 'NO_MEDIA');
    }
    const raceEntries =
      first === TIMEOUT
        ? [
            {
              name: 'fxtwitter',
              run: async () => {
                const outcome = await fxOutcome;
                if (outcome.data) return outcome.data;
                if (outcome.error instanceof ApiError) {
                  explicitError = explicitError || outcome.error;
                }
                return null;
              },
            },
            ...racers,
          ]
        : racers;
    const raced = await raceResolvers('x-resolve', raceEntries, 'x');
    if (raced) return raced;
    if (explicitError) throw explicitError;
    throw new ApiError(502, PLATFORM_ERROR_MESSAGES.x, 'NO_MEDIA');
  }

  if (!racers.length) {
    throw new ApiError(502, PLATFORM_ERROR_MESSAGES.x, 'NO_MEDIA');
  }
  const raced = await raceResolvers('x-resolve', racers, 'x');
  if (raced) return raced;
  if (explicitError) throw explicitError;
  throw new ApiError(502, PLATFORM_ERROR_MESSAGES.x, 'NO_MEDIA');
}

/* --- RedNote (XiaoHongShu): DotPlays first, cobalt + yt-dlp fallbacks ---- */

async function resolveRedNoteExisting(info, signal) {
  maybePruneMergedTempFiles();
  const label = 'rednote-resolve';
  if (signal && signal.aborted) return null;
  if (YT_DLP_ENABLED && providerAllowed('rednote', 'ytdlp')) {
    const started = Date.now();
    try {
      const data = await resolveViaYtDlp(
        'rednote',
        info.normalizedUrl,
        undefined,
        signal ? { signal } : {}
      );
      console.log(
        `[${label}] provider=ytdlp status=success durationMs=${
          Date.now() - started
        }`
      );
      return data;
    } catch (error) {
      if (signal && signal.aborted) return null;
      console.warn(
        `[${label}] provider=ytdlp status=failed durationMs=${
          Date.now() - started
        }:`,
        String((error && error.message) || '').slice(0, 200)
      );
    }
  }
  throw new ApiError(502, PLATFORM_ERROR_MESSAGES.rednote, 'NO_MEDIA');
}

async function resolveRedNoteMedia(info) {
  maybePruneMergedTempFiles();
  const extraRacers = [];
  if (
    DOTPLAYS_ENABLED &&
    DOTPLAYS_CONFIGURED &&
    providerAllowed('rednote', 'dotplays')
  ) {
    extraRacers.push(dotplaysExtraRacer(info));
  }
  if (
    COBALT_ENABLED &&
    COBALT_CONFIGURED &&
    providerAllowed('rednote', 'cobalt')
  ) {
    extraRacers.push(cobaltExtraRacer(info));
  }
  if (!extraRacers.length) return resolveRedNoteExisting(info);
  return raceWithExisting(
    'rednote-resolve',
    (signal) => resolveRedNoteExisting(info, signal),
    extraRacers,
    new ApiError(502, PLATFORM_ERROR_MESSAGES.rednote, 'NO_MEDIA'),
    'rednote'
  );
}

const MIME_PARAM_EXT = {
  video_mp4: '.mp4',
  audio_mpeg: '.mp3',
  audio_mp4: '.m4a',
  audio_aac: '.aac',
  audio_ogg: '.ogg',
};

function extensionFromUrl(url, fallback) {
  try {
    const parsed = new URL(url);
    const ext = path.extname(parsed.pathname).toLowerCase();
    if (/^\.[a-z0-9]{2,5}$/.test(ext)) return ext;
    const mime = (parsed.searchParams.get('mime_type') || '').toLowerCase();
    if (MIME_PARAM_EXT[mime]) return MIME_PARAM_EXT[mime];
  } catch {
    /* ignore */
  }
  return fallback;
}

function sanitizeFilename(name) {
  const cleaned = String(name || 'tiktok-download')
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 90);
  return cleaned || 'tiktok-download';
}

function orderedCandidates(urls) {
  const unique = [...new Set((urls || []).filter(Boolean))];
  const isWebappPrime = (value) => {
    try {
      return /webapp-prime/i.test(new URL(value).hostname);
    } catch {
      return true;
    }
  };
  return [
    ...unique.filter((url) => !isWebappPrime(url)),
    ...unique.filter((url) => isWebappPrime(url)),
  ];
}

function mediaProxy(urlOrUrls, options = {}) {
  const list = orderedCandidates(
    Array.isArray(urlOrUrls) ? urlOrUrls : [urlOrUrls]
  );
  if (!list.length) return null;
  let proxy = '/api/media?u=' + encodeURIComponent(list[0]);
  if (list.length > 1) {
    proxy += '&alt=' + encodeURIComponent(list.slice(1).join('\n'));
  }
  if (options.download) proxy += '&dl=1';
  if (options.filename) proxy += '&fn=' + encodeURIComponent(options.filename);
  return proxy;
}

function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/* ------------------------------------------------------------------ */
/* yt-dlp fallback                                                     */
/* ------------------------------------------------------------------ */

function isHlsUrl(value) {
  const text = String(value || '').toLowerCase();
  return text.includes('.m3u8') || text.includes('mpegurl');
}

function isAllowedYtDlpMediaUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    if (isHlsUrl(url.href)) return false;
    return isAllowedMediaHost(url.hostname);
  } catch {
    return false;
  }
}

function isDirectYtDlpFormat(format) {
  if (!format || typeof format !== 'object') return false;
  if (!isAllowedYtDlpMediaUrl(format.url)) return false;
  if (/m3u8|dash/i.test(String(format.protocol || ''))) return false;
  const ext = String(format.ext || extensionFromUrl(format.url, ''))
    .toLowerCase()
    .replace(/^\./, '');
  return ['mp4', 'webm', 'mov', 'm4v'].includes(ext);
}

function formatHasAudio(format) {
  if (!format || typeof format !== 'object') return false;
  const acodec = format.acodec;
  const vcodec = format.vcodec;
  const acodecText = String(acodec == null ? '' : acodec).toLowerCase();
  const vcodecText = String(vcodec == null ? '' : vcodec).toLowerCase();
  // Explicit audio codec: this stream carries sound.
  if (acodecText && acodecText !== 'none') return true;
  // Instagram's progressive format sometimes omits codec metadata entirely
  // (yt-dlp reports "unknown"). Those files are muxed, so treat a format with
  // no codec information at all as having audio; DASH video-only streams
  // always report `acodec: "none"` explicitly.
  if (!acodecText && !vcodecText) return true;
  return false;
}

/** Best direct format that already contains both video and audio. */
function pickCombinedVideoFormat(info) {
  if (!info || typeof info !== 'object') return null;
  const candidates = [];
  if (isDirectYtDlpFormat(info) && formatHasAudio(info)) {
    candidates.push({ format: info, topLevel: true });
  }
  for (const format of Array.isArray(info.formats) ? info.formats : []) {
    if (isDirectYtDlpFormat(format) && formatHasAudio(format)) {
      candidates.push({ format, topLevel: false });
    }
  }
  candidates.sort(
    (a, b) =>
      ytDlpFormatRank(b.format, b.topLevel) -
      ytDlpFormatRank(a.format, a.topLevel)
  );
  return candidates.length ? candidates[0] : null;
}

/** Best direct format that is explicitly video-only (no audio stream). */
function pickSilentVideoFormat(info) {
  if (!info || typeof info !== 'object') return null;
  const candidates = (Array.isArray(info.formats) ? info.formats : []).filter(
    (format) =>
      isDirectYtDlpFormat(format) &&
      String(format.acodec == null ? '' : format.acodec).toLowerCase() === 'none' &&
      String(format.vcodec == null ? '' : format.vcodec).toLowerCase() !== 'none'
  );
  candidates.sort(
    (a, b) => ytDlpFormatRank(b, false) - ytDlpFormatRank(a, false)
  );
  return candidates.length ? { format: candidates[0], topLevel: false } : null;
}

function ytDlpCodecRank(format) {
  const codec = String(format.vcodec || '').toLowerCase();
  if (/^(avc|h264)/.test(codec)) return 5000;
  if (/^(vp0?9|vp9)/.test(codec)) return 1000;
  if (/^av01/.test(codec)) return 0;
  if (/hevc|hvc1|hev1|bytevc1|h265/.test(codec)) return -5000;
  return 0;
}

function ytDlpFormatRank(format, topLevel) {
  const combined =
    String(format.vcodec || '') !== 'none' &&
    String(format.acodec || '') !== 'none';
  const resolution = Math.max(
    Number(format.width) || 0,
    Number(format.height) || 0
  );
  const tbr = Number(format.tbr) || Number(format.abr) || 0;
  const watermarked =
    /(^|[-_])download($|[-_])/i.test(String(format.format_id || '')) ||
    /watermark/i.test(String(format.format_note || ''));
  return (
    (topLevel ? 100_000 : 0) +
    (combined ? 10_000 : 0) +
    ytDlpCodecRank(format) +
    Math.min(resolution, 2160) * 4 +
    tbr / 1000 -
    (watermarked ? 5000 : 0)
  );
}

function pickYtDlpVideoFormat(info) {
  if (!info || typeof info !== 'object') return null;

  const candidates = [];
  if (isDirectYtDlpFormat(info)) {
    candidates.push({ format: info, topLevel: true });
  }
  for (const format of Array.isArray(info.formats) ? info.formats : []) {
    if (isDirectYtDlpFormat(format)) {
      candidates.push({ format, topLevel: false });
    }
  }

  if (!candidates.length && Array.isArray(info.entries)) {
    for (const entry of info.entries) {
      const nested = pickYtDlpVideoFormat(entry);
      if (nested) return nested;
    }
  }

  candidates.sort(
    (a, b) =>
      ytDlpFormatRank(b.format, b.topLevel) -
      ytDlpFormatRank(a.format, a.topLevel)
  );
  return candidates.length ? candidates[0] : null;
}

function pickYtDlpVideo(info) {
  const candidate = pickYtDlpVideoFormat(info);
  return candidate ? candidate.format.url : null;
}

function pickYtDlpAudioFormat(info) {
  if (!info || typeof info !== 'object') return null;
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const candidates = formats.filter((format) => {
    if (!format || !isAllowedYtDlpMediaUrl(format.url)) return false;
    if (String(format.vcodec || '').toLowerCase() !== 'none') return false;
    if (String(format.acodec || '').toLowerCase() === 'none') return false;
    const ext = String(format.ext || '')
      .toLowerCase()
      .replace(/^\./, '');
    return ['m4a', 'mp3', 'aac', 'ogg', 'opus', 'webm', 'mp4'].includes(ext);
  });
  candidates.sort((a, b) => {
    const aRank = (Number(a.abr) || 0) + (Number(a.tbr) || 0);
    const bRank = (Number(b.abr) || 0) + (Number(b.tbr) || 0);
    return bRank - aRank;
  });
  return candidates.length ? candidates[0] : null;
}

function pickYtDlpAudio(info) {
  const format = pickYtDlpAudioFormat(info);
  return format ? format.url : null;
}

function pruneYtDlpMedia(now = Date.now()) {
  for (const [token, entry] of ytDlpMedia) {
    if (now - entry.at > YT_DLP_MEDIA_TTL_MS) ytDlpMedia.delete(token);
  }
  while (ytDlpMedia.size > YT_DLP_MEDIA_LIMIT) {
    const oldest = ytDlpMedia.keys().next().value;
    if (!oldest) break;
    ytDlpMedia.delete(oldest);
  }
}

function storeYtDlpMedia(entry) {
  pruneYtDlpMedia();
  const token = crypto.randomBytes(18).toString('base64url');
  ytDlpMedia.set(token, { at: Date.now(), ...entry });
  return token;
}

function getYtDlpMedia(token) {
  const entry = ytDlpMedia.get(String(token || ''));
  if (!entry) return null;
  if (Date.now() - entry.at > YT_DLP_MEDIA_TTL_MS) {
    ytDlpMedia.delete(String(token));
    return null;
  }
  return entry;
}

function pickYtDlpThumbnail(info) {
  if (!info || typeof info !== 'object') return null;
  const candidates = [];
  if (info.thumbnail) {
    candidates.push({
      url: info.thumbnail,
      width: Number(info.thumbnail_width) || 0,
      height: Number(info.thumbnail_height) || 0,
    });
  }
  for (const thumbnail of Array.isArray(info.thumbnails)
    ? info.thumbnails
    : []) {
    if (thumbnail && thumbnail.url) {
      candidates.push({
        url: thumbnail.url,
        width: Number(thumbnail.width) || 0,
        height: Number(thumbnail.height) || 0,
      });
    }
  }
  const allowed = candidates.filter((item) =>
    isAllowedYtDlpMediaUrl(item.url)
  );
  allowed.sort((a, b) => b.width * b.height - a.width * a.height);
  return allowed.length ? allowed[0].url : null;
}

function mapYtDlpInfo(info, source, inputUrl, options = {}) {
  const ffmpegAvailable =
    typeof options.ffmpegAvailable === 'boolean' ? options.ffmpegAvailable : FFMPEG_AVAILABLE;
  const media =
    info &&
    info._type === 'playlist' &&
    Array.isArray(info.entries) &&
    info.entries.length
      ? info.entries.find((entry) => pickYtDlpVideoFormat(entry)) ||
        info.entries[0]
      : info;

  // Prefer a stream that already carries sound so it can be served directly.
  // Only when the source has none do we take the best video-only stream and
  // merge it with the audio stream through ffmpeg.
  const forceMerge =
    typeof options.forceMerge === 'boolean' ? options.forceMerge : YT_DLP_FORCE_MERGE;
  let videoFormat = forceMerge ? pickSilentVideoFormat(media) : pickCombinedVideoFormat(media);
  // A combined candidate always has audio; a forced silent pick does not.
  let muxedSource = Boolean(videoFormat) && formatHasAudio(videoFormat.format);
  if (!videoFormat) {
    videoFormat = pickYtDlpVideoFormat(media);
    if (!videoFormat) return null;
    muxedSource = formatHasAudio(videoFormat.format);
  }
  // No ffmpeg: a direct muxed stream is the only way to keep sound.
  if (!muxedSource && !ffmpegAvailable) {
    const combined = pickCombinedVideoFormat(media);
    if (combined) {
      videoFormat = combined;
      muxedSource = true;
    }
  }

  const id = String(media.id || '');
  const rawUsername = String(
    media.uploader ||
      media.channel ||
      media.creator ||
      media.uploader_id ||
      media.channel_id ||
      media.creator_id ||
      source
  ).replace(/^@/, '');
  const username = rawUsername || source;
  const nickname = String(
    media.uploader || media.channel || media.creator || username
  );
  const base =
    sanitizeFilename(`${username}-${id || 'video'}`) || `${source}-video`;
  const title = String(media.title || media.description || '').trim();
  const audioFormat = pickYtDlpAudioFormat(media);
  const coverUrl = pickYtDlpThumbnail(media);
  const sourceUrl = media.webpage_url || inputUrl;

  // Instagram/DASH sources expose video-only + audio-only streams; merge
  // them through yt-dlp's ffmpeg pass so the saved video has sound.
  const needsMerge =
    !muxedSource && ffmpegAvailable && Boolean(audioFormat);
  const mergedExt = needsMerge
    ? 'mp4'
    : String(
        videoFormat.format.ext || extensionFromUrl(videoFormat.format.url, '.mp4')
      )
        .toLowerCase()
        .replace(/^\./, '');
  const videoExt = mergedExt || 'mp4';
  const videoName = `${base}.${videoExt}`;
  const cookiesPath =
    options.cookiesPath !== undefined
      ? options.cookiesPath
      : cookiesForPlatform(source);
  const videoToken = storeYtDlpMedia({
    inputUrl: sourceUrl,
    platform: source,
    cookiesPath,
    formatId: String(videoFormat.format.format_id || ''),
    audioFormatId: needsMerge ? String(audioFormat.format_id || '') : '',
    needsMerge,
    ext: videoExt,
    filename: videoName,
  });

  let audio = null;
  if (audioFormat) {
    const audioExt = String(
      audioFormat.ext || extensionFromUrl(audioFormat.url, '.m4a')
    )
      .toLowerCase()
      .replace(/^\./, '');
    const audioName = `${base}-audio.${audioExt || 'm4a'}`;
    const audioToken = storeYtDlpMedia({
      inputUrl: sourceUrl,
      platform: source,
      cookiesPath,
      formatId: String(audioFormat.format_id || ''),
      ext: audioExt || 'm4a',
      filename: audioName,
      audioOnly: true,
    });
    audio = {
      url: `/api/ytdlp/media?t=${audioToken}`,
      download:
        `/api/ytdlp/media?t=${audioToken}&dl=1&fn=` +
        encodeURIComponent(audioName),
      title: '',
    };
    if (ffmpegAvailable) {
      const mp3Name = `${base}.mp3`;
      audio.mp3Url = `/api/ytdlp/media?t=${audioToken}&fmt=mp3`;
      audio.mp3 = `${audio.mp3Url}&dl=1&fn=${encodeURIComponent(mp3Name)}`;
    }
  } else if (ffmpegAvailable && muxedSource && formatHasAudio(videoFormat.format)) {
    // No separate audio stream (many TikTok videos expose only a muxed MP4).
    // Keep a token for that stream so the server can extract its soundtrack
    // and transcode it to MP3 on demand.
    const sourceFormat = videoFormat.format;
    const sourceExt =
      String(
        sourceFormat.ext || extensionFromUrl(sourceFormat.url, '.mp4')
      )
        .toLowerCase()
        .replace(/^\./, '') || 'mp4';
    const audioToken = storeYtDlpMedia({
      inputUrl: sourceUrl,
      platform: source,
      cookiesPath,
      formatId: String(sourceFormat.format_id || ''),
      ext: sourceExt,
      filename: `${base}-audio.${sourceExt}`,
      audioOnly: true,
    });
    const mp3Name = `${base}.mp3`;
    const mp3Url = `/api/ytdlp/media?t=${audioToken}&fmt=mp3`;
    const mp3Download = `${mp3Url}&dl=1&fn=${encodeURIComponent(mp3Name)}`;
    audio = {
      url: mp3Url,
      download: mp3Download,
      mp3: mp3Download,
      mp3Url,
      title: '',
      converted: true,
    };
  }

  return {
    ok: true,
    source,
    engine: options.engine || 'ytdlp',
    id,
    type: 'video',
    title,
    description: String(media.description || '').trim(),
    createdAt:
      Number(media.timestamp || media.release_timestamp) || null,
    duration: Number(media.duration) || null,
    author: {
      username,
      nickname,
      avatar: null,
      verified: false,
    },
    stats: {
      plays: toCount(media.view_count),
      likes: toCount(media.like_count),
      comments: toCount(media.comment_count),
      shares: toCount(media.repost_count),
    },
    cover: coverUrl ? mediaProxy(coverUrl) : null,
    video: {
      url: `/api/ytdlp/media?t=${videoToken}`,
      download:
        `/api/ytdlp/media?t=${videoToken}&dl=1&fn=` +
        encodeURIComponent(videoName),
      hasAudio: muxedSource || needsMerge,
    },
    audio,
    images: [],
    permalink: sourceUrl,
  };
}

function runYtDlp(inputUrl, timeoutMs = YT_DLP_TIMEOUT_MS, options = {}) {
  return new Promise((resolve, reject) => {
    if (!YT_DLP_ENABLED) {
      reject(new Error('yt-dlp is disabled'));
      return;
    }
    if (!YT_DLP_PATH) {
      reject(new Error('yt-dlp is not configured'));
      return;
    }
    if (ytDlpInFlight >= YT_DLP_MAX_CONCURRENT) {
      reject(new Error('yt-dlp is busy'));
      return;
    }

    ytDlpInFlight += 1;

    const args = [
      '--ignore-config',
      '--dump-single-json',
      '--no-playlist',
      '--skip-download',
      '--no-warnings',
      '--no-progress',
      '--no-colors',
      '--no-cache-dir',
      '--socket-timeout',
      '10',
      '--retries',
      '1',
      '--extractor-retries',
      '1',
    ];
    // OmniDL's videoMetadata passes the Node JS runtime so extractors that
    // need a JS engine (Instagram challenges) work.
    if (options.omni) args.push('--js-runtimes', `node:${process.execPath}`);
    const cookiesPath =
      options.cookiesPath !== undefined
        ? options.cookiesPath
        : cookiesForPlatform(options.platform || '');
    if (cookiesPath) args.push('--cookies', cookiesPath);
    args.push(inputUrl);

    let child;
    try {
      child = spawn(YT_DLP_PATH, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      ytDlpInFlight = Math.max(0, ytDlpInFlight - 1);
      reject(new Error(`Could not start ${YT_DLP_PATH}: ${error.message}`));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      const error = new Error('yt-dlp aborted');
      error.code = 'ABORTED';
      finish(error);
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal) {
        try {
          options.signal.removeEventListener('abort', onAbort);
        } catch {
          /* older signal impls */
        }
      }
      ytDlpInFlight = Math.max(0, ytDlpInFlight - 1);
      if (error) reject(error);
      else resolve(value);
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      finish(new Error('yt-dlp timed out'));
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', (chunk) => {
      if (stdout.length >= YT_DLP_MAX_OUTPUT) {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        finish(new Error('yt-dlp returned too much data'));
        return;
      }
      stdout += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });

    child.on('error', (error) => {
      finish(new Error(`Could not start ${YT_DLP_PATH}: ${error.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        const detail =
          stderr
            .trim()
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .pop() || '';
        finish(
          new Error(
            `yt-dlp exited with code ${code}${
              detail ? `: ${detail.slice(0, 300)}` : ''
            }`
          )
        );
        return;
      }

      const start = stdout.indexOf('{');
      const end = stdout.lastIndexOf('}');
      if (start < 0 || end <= start) {
        finish(new Error('yt-dlp returned no JSON'));
        return;
      }
      try {
        finish(null, JSON.parse(stdout.slice(start, end + 1)));
      } catch {
        finish(new Error('yt-dlp returned invalid JSON'));
      }
    });
  });
}

function getYtDlpCache(key) {
  const cached = ytDlpCache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.at > YT_DLP_CACHE_TTL_MS) {
    ytDlpCache.delete(key);
    return null;
  }
  return cached.data;
}

function setYtDlpCache(key, data) {
  if (ytDlpCache.size >= YT_DLP_CACHE_LIMIT) {
    const oldest = ytDlpCache.keys().next().value;
    if (oldest) ytDlpCache.delete(oldest);
  }
  ytDlpCache.set(key, { at: Date.now(), data });
}

async function resolveViaYtDlp(source, inputUrl, timeoutMs, options = {}) {
  if (!YT_DLP_ENABLED) throw new Error('yt-dlp is disabled');
  if (!providerAllowed(source, 'ytdlp')) {
    throw new Error(`yt-dlp is disabled for ${source}`);
  }
  const cookiesPath =
    options.cookiesPath !== undefined
      ? options.cookiesPath
      : cookiesForPlatform(source);
  // Cache key deliberately excludes the cookie snapshot path: with several
  // uploaded accounts the pick is random per run, and including it would
  // slash the hit rate. A cached success is reusable regardless of which
  // account produced it — download tokens keep their own snapshot path.
  const key = `${source}:${inputUrl}:${options.engine || ''}`;
  const cached = getYtDlpCache(key);
  if (cached) return cached;

  const started = Date.now();
  const info = await runYtDlp(inputUrl, timeoutMs, {
    cookiesPath,
    omni: options.omni,
    platform: source,
    signal: options.signal,
  });
  const data = mapYtDlpInfo(info, source, inputUrl, {
    cookiesPath,
    engine: options.engine,
  });
  if (!data) {
    throw new Error('yt-dlp did not return a downloadable MP4');
  }
  setYtDlpCache(key, data);
  console.log(
    `[ytdlp] resolved ${source} in ${Date.now() - started}ms: ${inputUrl}`
  );
  return data;
}

const RATE_LIMIT = 20;
const RATE_WINDOW = 60_000;
const RATE_MAP_LIMIT = 5000;

function pruneRateMap(now) {
  for (const [ip, times] of requestLog) {
    const recent = times.filter((t) => now - t < RATE_WINDOW);
    if (recent.length) requestLog.set(ip, recent);
    else requestLog.delete(ip);
  }
  if (requestLog.size <= RATE_MAP_LIMIT) return;
  // Still oversized (many distinct IPs inside the window): evict the
  // least-recently-seen entries instead of wiping every counter.
  const entries = [...requestLog.entries()].sort(
    (a, b) => (a[1][a[1].length - 1] || 0) - (b[1][b[1].length - 1] || 0)
  );
  for (const [ip] of entries.slice(0, requestLog.size - RATE_MAP_LIMIT)) {
    requestLog.delete(ip);
  }
}

function normalizeIp(value) {
  let ip = String(value || '').trim().toLowerCase();
  if (ip.startsWith('::ffff:')) ip = ip.slice('::ffff:'.length);
  return ip;
}

function clientIp(req) {
  const forwarded = TRUST_PROXY
    ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    : '';
  return normalizeIp(
    forwarded || (req.socket && req.socket.remoteAddress) || 'unknown'
  );
}

function isLoopbackIp(ip) {
  const value = normalizeIp(ip);
  return value === '127.0.0.1' || value === '::1' || value.startsWith('127.');
}

function storedIpList(key) {
  const list = adminSettings[key];
  return Array.isArray(list) ? list.map(normalizeIp).filter(Boolean) : [];
}

function isBlockedIp(ip) {
  const value = normalizeIp(ip);
  return Boolean(value) && storedIpList('blockedIps').includes(value);
}

// The admin panel is open to everyone by default (PIN + login still apply);
// once adminAllowIps is non-empty, only those IPs (plus loopback, so SSH
// access can never lock the owner out) may reach /ui and /api/admin/*.
function isAdminIpAllowed(ip) {
  const allow = storedIpList('adminAllowIps');
  if (!allow.length) return true;
  const value = normalizeIp(ip);
  return isLoopbackIp(value) || allow.includes(value);
}

function isRateLimited(req) {
  const ip = clientIp(req);
  const now = Date.now();
  if (requestLog.size > RATE_MAP_LIMIT) pruneRateMap(now);
  const recent = (requestLog.get(ip) || []).filter((t) => now - t < RATE_WINDOW);
  if (recent.length >= RATE_LIMIT) {
    requestLog.set(ip, recent);
    return true;
  }
  recent.push(now);
  requestLog.set(ip, recent);
  return false;
}

/* ------------------------------------------------------------------ */
/* Route handlers                                                      */
/* ------------------------------------------------------------------ */

function formatFromProxyUrl(proxyUrl, fallback) {
  try {
    const parsed = new URL(String(proxyUrl), 'https://localhost');
    const name = parsed.searchParams.get('fn') || '';
    const ext = path.extname(name).replace(/^\./, '').toLowerCase();
    if (/^[a-z0-9]{2,5}$/.test(ext)) return ext;
    const inner = parsed.searchParams.get('u') || '';
    if (inner) return extensionFromUrl(inner, fallback).replace(/^\./, '');
  } catch {
    /* ignore */
  }
  return fallback;
}

function unifiedMediaType(data, info) {
  if (data && data.type === 'photos') {
    if (
      (info.platform === 'instagram' || info.platform === 'threads') &&
      Array.isArray(data.images) && data.images.length > 1
    ) return 'carousel';
    return Array.isArray(data.images) && data.images.length === 1 ? 'photo' : 'photos';
  }
  if (info.mediaType && info.mediaType !== 'short_link' && info.mediaType !== 'shared') {
    return info.mediaType;
  }
  return 'video';
}

// Adds the unified contract (success/platform/mediaType/originalUrl/
// normalizedUrl/metadata/media) alongside the legacy payload. The legacy
// fields are untouched, so the existing frontend keeps working verbatim.
function enrichUnifiedResponse(data, info) {
  if (!data || typeof data !== 'object') return data;
  if (data.success && data.platform === info.platform && Array.isArray(data.media)) return data;

  const media = [];
  const seen = new Set();
  const push = (entry) => {
    const key = `${entry.type}|${entry.quality || ''}|${entry.url || ''}|${entry.download || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    media.push(entry);
  };

  if (data.video) {
    const qualities = Array.isArray(data.video.qualities) ? data.video.qualities : [];
    if (qualities.length > 1) {
      for (const q of qualities) {
        push({
          type: 'video',
          quality: String(q.quality || ''),
          format: formatFromProxyUrl(q.download || q.url, 'mp4'),
          url: q.url,
          download: q.download,
          hasAudio: true,
        });
      }
    } else {
      push({
        type: 'video',
        quality: qualities.length === 1 ? String(qualities[0].quality || '') : '',
        format: formatFromProxyUrl(data.video.download || data.video.url, 'mp4'),
        url: data.video.url,
        download: data.video.download,
        hasAudio: true,
      });
    }
  }

  for (const image of Array.isArray(data.images) ? data.images : []) {
    if (!image || !image.url) continue;
    if (image.kind === 'video') {
      push({
        type: 'video',
        quality: '',
        format: formatFromProxyUrl(image.download || image.url, 'mp4'),
        url: image.url,
        download: image.download,
        poster: image.poster || null,
        hasAudio: true,
      });
    } else {
      push({
        type: 'image',
        quality: '',
        format: formatFromProxyUrl(image.download || image.url, 'jpg'),
        url: image.url,
        download: image.download,
        hasAudio: false,
      });
    }
  }

  if (data.audio) {
    push({
      type: 'audio',
      quality: '',
      format: formatFromProxyUrl(data.audio.download || data.audio.url, 'm4a'),
      url: data.audio.url,
      download: data.audio.download,
      hasAudio: true,
    });
  }

  const thumbnail =
    data.cover ||
    (Array.isArray(data.images) && data.images[0]
      ? data.images[0].poster || data.images[0].url
      : null);

  return {
    ...data,
    success: true,
    platform: info.platform,
    mediaType: unifiedMediaType(data, info),
    originalUrl: info.originalUrl,
    normalizedUrl: info.normalizedUrl,
    metadata: {
      title: String(data.title || ''),
      author: (data.author && (data.author.nickname || data.author.username)) || '',
      thumbnail,
      duration: data.duration || null,
      createdAt: data.createdAt || null,
    },
    media,
  };
}

async function resolveWithCache(info, resolver, label) {
  const started = Date.now();
  const cacheKey = `${info.platform}:${info.normalizedUrl}`;
  const cached = getResolveCache(cacheKey);
  if (cached) {
    logResolution({
      platform: info.platform, mediaType: cached.mediaType,
      service: 'cache', status: 200, durationMs: Date.now() - started,
    });
    return cached;
  }
  let data;
  try {
    data = await resolver(info);
  } catch (error) {
    logResolution({
      platform: info.platform, mediaType: info.mediaType,
      service: label, status: (error && error.status) || 500,
      durationMs: Date.now() - started,
      errorCategory: (error && error.code) || 'ERROR',
    });
    throw error;
  }
  const enriched = enrichUnifiedResponse(data, info);
  if (!ephemeralResolveResults.has(data)) {
    setResolveCache(cacheKey, enriched);
  }
  logResolution({
    platform: info.platform, mediaType: enriched.mediaType,
    service: data.engine || data.source || label, status: 200,
    durationMs: Date.now() - started,
  });
  return enriched;
}

function prepareSocialResolve(req, raw, expectedPlatform, emptyMessage, invalidMessage, label) {
  if (!String(raw || '').trim()) {
    throw new ApiError(400, emptyMessage, 'INVALID_URL');
  }
  if (String(raw).length > 2048) {
    throw new ApiError(400, 'That link is too long. Please paste the full link from the app.', 'INVALID_URL');
  }
  if (isRateLimited(req)) {
    throw new ApiError(429, 'Too many requests — wait a minute and try again.', 'SERVICE_BUSY');
  }
  let info = normalizeSocialUrl(raw, expectedPlatform);
  if (!info && expectedPlatform === 'vk') {
    // Preserve the legacy behaviour of accepting a bare VK video id.
    const legacy = extractVkUrl(raw);
    if (legacy) info = normalizeSocialUrl(legacy.href, 'vk');
  }
  if (!info && expectedPlatform === 'vimeo') {
    // Preserve the legacy behaviour of accepting a bare Vimeo numeric id.
    const legacy = extractVimeoUrl(raw);
    if (legacy) info = normalizeSocialUrl(legacy.href, 'vimeo');
  }
  if (!info) {
    throw new ApiError(400, invalidMessage, 'INVALID_URL');
  }
  console.log(
    `[${label}] platform=${info.platform} mediaType=${info.mediaType} normalized=${info.normalizedUrl} needsExpansion=${info.needsExpansion}`
  );
  return info;
}

async function handleResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'tiktok',
    'Paste a TikTok link to get started.',
    'That doesn’t look like a TikTok link. Try something like https://www.tiktok.com/@user/video/123…',
    'resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'resolve');
  const data = await resolveWithCache(info, resolveTikTokMedia, 'tiktok');
  sendJson(res, req, 200, data);
}

async function handlePinterestResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'pinterest',
    'Paste a Pinterest link to get started.',
    'That doesn’t look like a Pinterest link. Try something like https://www.pinterest.com/pin/123…',
    'pinterest-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'pinterest-resolve');
  const data = await resolveWithCache(info, resolvePinterestMedia, 'pinterest');
  sendJson(res, req, 200, data);
}

async function handleFacebookResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'facebook',
    'Paste a Facebook link to get started.',
    'That doesn’t look like a Facebook link. Try something like https://www.facebook.com/watch/?v=123…',
    'facebook-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'facebook-resolve');
  const data = await resolveWithCache(info, resolveFacebookMedia, 'facebook');
  sendJson(res, req, 200, data);
}

async function handleThreadsResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'threads',
    'Paste a Threads link to get started.',
    'That doesn’t look like a Threads post link. Try something like https://www.threads.com/@user/post/ABC123…',
    'threads-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'threads-resolve');
  const data = await resolveWithCache(info, resolveThreadsMedia, 'threads');
  sendJson(res, req, 200, data);
}

async function handleInstagramResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'instagram',
    'Paste an Instagram link to get started.',
    'That doesn’t look like an Instagram post link. Try something like https://www.instagram.com/p/ABC123… or /reel/ABC123…',
    'instagram-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'instagram-resolve');
  const data = await resolveWithCache(info, resolveInstagramMedia, 'instagram');
  sendJson(res, req, 200, data);
}

/* ------------------------------------------------------------------ */
/* Unified v1 API (adapters over the existing resolvers)               */
/* ------------------------------------------------------------------ */

function sendV1Error(res, req, status, code, message) {
  sendJson(res, req, status, {
    success: false,
    ok: false,
    error: { code: code || 'ERROR', message },
    message,
  });
}

async function handleV1Resolve(req, res, requestUrl) {
  const raw =
    requestUrl.searchParams.get('url') ||
    requestUrl.searchParams.get('link') ||
    '';
  const started = Date.now();
  try {
    if (!String(raw || '').trim()) {
      return sendV1Error(res, req, 400, 'INVALID_URL', 'Please enter a valid social media URL.');
    }
    if (String(raw).length > 2048) {
      return sendV1Error(res, req, 400, 'INVALID_URL', 'That link is too long. Please paste the full link from the app.');
    }
    if (isRateLimited(req)) {
      return sendV1Error(res, req, 429, 'SERVICE_BUSY', 'Too many requests — wait a minute and try again.');
    }
    const prepared = normalizeSocialUrl(raw);
    if (!prepared) {
      return sendV1Error(
        res, req, 400, 'INVALID_URL',
        'Please enter a valid supported media URL.'
      );
    }
    const resolvers = {
      tiktok: resolveTikTokMedia,
      instagram: resolveInstagramMedia,
      facebook: resolveFacebookMedia,
      pinterest: resolvePinterestMedia,
      threads: resolveThreadsMedia,
      vk: resolveVkMedia,
      vimeo: resolveVimeoMedia,
      dailymotion: resolveDailymotionMedia,
      x: resolveXMedia,
      rednote: resolveRedNoteMedia,
    };
    if (!resolvers[prepared.platform]) {
      return sendV1Error(
        res, req, 400, 'UNSUPPORTED_PLATFORM',
        'Please enter a valid supported media URL.'
      );
    }
    const info = await expandSocialInfoSafely(prepared, 'v1-resolve');
    const resolver = resolvers[info.platform] || resolvers[prepared.platform];
    const data = await resolveWithCache(info, resolver, info.platform);
    logResolution({
      platform: info.platform, mediaType: data.mediaType,
      service: data.engine || data.source || 'v1', status: 200,
      durationMs: Date.now() - started,
    });
    return sendJson(res, req, 200, data);
  } catch (error) {
    if (error instanceof ApiError) {
      return sendV1Error(res, req, error.status, error.code || 'ERROR', error.message);
    }
    console.error('[v1-resolve]', error);
    return sendV1Error(res, req, 500, 'INTERNAL_ERROR', 'Something went wrong on our side. Please try again.');
  }
}

// GET /api/v1/file?url=<media url>&dl=1&fn=<name>
// Thin adapter over the hardened /api/media proxy: the download is
// streamed, only allow-listed HTTPS media hosts are reachable, every
// redirect hop is re-validated, and Range requests pass through.
async function handleV1File(req, res, requestUrl) {
  const adapted = new URL(requestUrl.href, 'https://localhost');
  if (!adapted.searchParams.get('u')) {
    const candidate =
      adapted.searchParams.get('url') ||
      adapted.searchParams.get('file') ||
      adapted.searchParams.get('fileUrl') ||
      '';
    if (candidate) adapted.searchParams.set('u', candidate);
  }
  return handleMedia(req, res, adapted);
}

function handleV1Health(req, res) {
  sendJson(res, req, 200, {
    success: true,
    ok: true,
    status: 'ok',
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
}

async function handleVkResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'vk',
    'Paste a VK video link to get started.',
    'That doesn’t look like a VK video link. Try something like https://vk.com/video-123_456',
    'vk-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'vk-resolve');
  const data = await resolveWithCache(info, resolveVkMedia, 'vk');
  sendJson(res, req, 200, data);
}

async function handleVimeoResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'vimeo',
    'Paste a Vimeo link to get started.',
    'That doesn’t look like a Vimeo link. Try something like https://vimeo.com/123456789',
    'vimeo-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'vimeo-resolve');
  const data = await resolveWithCache(info, resolveVimeoMedia, 'vimeo');
  sendJson(res, req, 200, data);
}

async function handleDailymotionResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'dailymotion',
    'Paste a Dailymotion link to get started.',
    'That doesn’t look like a Dailymotion link. Try something like https://www.dailymotion.com/video/x7tgad0',
    'dailymotion-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'dailymotion-resolve');
  const data = await resolveWithCache(info, resolveDailymotionMedia, 'dailymotion');
  sendJson(res, req, 200, data);
}

async function handleXResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'x',
    'Paste an X link to get started.',
    'That doesn’t look like an X post link. Try something like https://x.com/user/status/123…',
    'x-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'x-resolve');
  const data = await resolveWithCache(info, resolveXMedia, 'x');
  sendJson(res, req, 200, data);
}

async function handleRedNoteResolve(req, res, requestUrl) {
  const raw = requestUrl.searchParams.get('url') || '';
  const prepared = prepareSocialResolve(
    req, raw, 'rednote',
    'Paste a RedNote link to get started.',
    'That doesn’t look like a RedNote link. Try something like https://www.xiaohongshu.com/explore/… or an xhslink.com share link.',
    'rednote-resolve'
  );
  const info = await expandSocialInfoSafely(prepared, 'rednote-resolve');
  const data = await resolveWithCache(info, resolveRedNoteMedia, 'rednote');
  sendJson(res, req, 200, data);
}

async function handleMedia(req, res, requestUrl) {
  const primary = requestUrl.searchParams.get('u');
  const altRaw = requestUrl.searchParams.get('alt') || '';
  const rawCandidates = [primary, ...altRaw.split('\n')]
    .map((value) => (value || '').trim())
    .filter(Boolean)
    .slice(0, 6);
  if (!rawCandidates.length) throw new ApiError(400, 'Missing media URL.');

  const targets = [];
  for (const raw of rawCandidates) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    if (
      parsed.protocol === 'https:' &&
      !isPrivateOrLocalHost(parsed.hostname) &&
      isAllowedMediaHost(parsed.hostname)
    ) {
      targets.push(parsed);
    }
  }
  if (!targets.length) {
    throw new ApiError(403, 'That media host is not allowed.');
  }

  const download = requestUrl.searchParams.get('dl') === '1';
  const requestedName = sanitizeFilename(
    requestUrl.searchParams.get('fn') || 'tiktok-download'
  );

  // Abort the upstream request if the client goes away or the transfer
  // exceeds MEDIA_TIMEOUT_MS, instead of holding the CDN connection open.
  const mediaAbort = new AbortController();
  const timeoutTimer = setTimeout(() => mediaAbort.abort(), MEDIA_TIMEOUT_MS);
  timeoutTimer.unref();
  let clientGone = false;

  res.once('close', () => {
    clientGone = true;
    clearTimeout(timeoutTimer);
    mediaAbort.abort();
  });

  const headers = {
    'user-agent': DESKTOP_UA,
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9',
  };
  // Only well-formed byte ranges are forwarded; anything else is dropped
  // so a crafted Range header cannot smuggle odd values upstream.
  if (
    typeof req.headers.range === 'string' &&
    /^bytes=\d*-\d*(?:\s*,\s*\d*-\d*)*$/.test(req.headers.range.trim())
  ) {
    headers.range = req.headers.range.trim();
  }

  let upstream = null;
  let chosen = null;
  let lastStatus = 0;

  for (const target of targets) {
    try {
      // Manual redirect handling: fetch() with redirect:'follow' would
      // happily chase a token-service redirect into an internal address
      // before we could inspect it. Every hop is re-validated here.
      let current = target;
      let candidate = null;
      for (let hop = 0; hop <= MAX_SHORT_LINK_REDIRECTS; hop += 1) {
        candidate = await fetch(current, {
          headers: {
            ...headers,
            referer: isPinterestCdnHost(current.hostname)
              ? 'https://www.pinterest.com/'
              : isThreadsCdnHost(current.hostname)
                ? 'https://www.threads.com/'
                : isBoxlandHost(current.hostname)
                  ? 'https://boxland.app/'
                  : isFacebookCdnHost(current.hostname)
                    ? 'https://www.facebook.com/'
                    : isVkCdnHost(current.hostname)
                      ? 'https://vk.com/'
                      : isVimeoCdnHost(current.hostname)
                        ? 'https://vimeo.com/'
                        : isDailymotionCdnHost(current.hostname)
                          ? 'https://www.dailymotion.com/'
                          : isXCdnHost(current.hostname)
                            ? 'https://x.com/'
                            : isRedNoteCdnHost(current.hostname)
                              ? 'https://www.xiaohongshu.com/'
                              : 'https://www.tiktok.com/',
          },
          redirect: 'manual',
          signal: mediaAbort.signal,
        });
        const isRedirect = [301, 302, 303, 307, 308].includes(candidate.status);
        const location = candidate.headers.get('location');
        if (!isRedirect || !location) break;
        await cancelResponseBody(candidate);
        if (hop === MAX_SHORT_LINK_REDIRECTS) {
          candidate = null;
          break;
        }
        let next;
        try {
          next = new URL(location, current);
        } catch {
          candidate = null;
          break;
        }
        next.protocol = 'https:';
        if (
          next.username ||
          next.password ||
          isPrivateOrLocalHost(next.hostname) ||
          !isAllowedMediaHost(next.hostname)
        ) {
          console.warn('[media] blocked redirect to disallowed host', next.hostname);
          candidate = null;
          break;
        }
        current = next;
      }
      if (!candidate) continue;
      const type = (candidate.headers.get('content-type') || '').toLowerCase();
      const looksLikeError = /^(text\/html|application\/json|text\/plain)/.test(type);
      const acceptable = !looksLikeError && isAllowedMediaType(type);

      if ((candidate.ok || candidate.status === 206) && acceptable) {
        upstream = candidate;
        chosen = target;
        break;
      }

      lastStatus = candidate.status;
      console.warn('[media] skipping', candidate.status, target.hostname);
      if (candidate.body) candidate.body.cancel().catch(() => {});
    } catch (error) {
      console.warn('[media] fetch failed', target.hostname, error.message);
    }
  }

  if (!upstream || !chosen) {
    if (clientGone) return;
    throw new ApiError(
      502,
      lastStatus
        ? `The media server returned ${lastStatus}. Try fetching this link again.`
        : 'Could not reach the media server. Please try again.'
    );
  }

  let finalHost = '';
  try {
    finalHost = new URL(upstream.url).hostname;
  } catch {
    finalHost = chosen.hostname;
  }
  if (!isAllowedMediaHost(finalHost)) {
    if (upstream.body) upstream.body.cancel().catch(() => {});
    throw new ApiError(403, 'Media redirect went to a host that is not allowed.');
  }

  const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
  const pureType = contentType.split(';')[0].trim().toLowerCase();

  res.statusCode = upstream.status;
  for (const name of [
    'content-type',
    'content-range',
    'accept-ranges',
    'last-modified',
    'etag',
  ]) {
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
  res.setHeader('content-type', contentType);
  res.setHeader('cache-control', 'public, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (!upstream.headers.get('content-encoding')) {
    const length = upstream.headers.get('content-length');
    if (length) res.setHeader('content-length', length);
  }

  if (download) {
    let filename = requestedName;
    if (!/\.[a-z0-9]{2,5}$/i.test(filename)) {
      filename += CONTENT_TYPE_EXT[pureType] || '.bin';
    }
    res.setHeader('content-disposition', contentDisposition(filename));
  }

  if (req.method === 'HEAD') {
    res.end();
    if (upstream.body) upstream.body.cancel().catch(() => {});
    return;
  }

  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// yt-dlp signs some CDN URLs to its own cookie jar (TikTok does), so those
// URLs cannot be replayed by the normal media proxy. Stream the bytes straight
// from yt-dlp instead, using an unguessable server-side token instead of a
// user-supplied URL. This keeps the route from becoming an open downloader.
// Streams a server-held remote URL (cobalt tunnel/redirect, tikwm CDN or
// tikwm-hosted media) through /api/ytdlp/media?t=<token>. Range requests,
// HEAD, Content-Disposition downloads and the provider Referer/User-Agent are
// handled here; the upstream host is never exposed as an open proxy. Redirect
// hops are re-validated (https, public host) before being followed.
async function handleRemoteMedia(req, res, requestUrl, entry) {
  const remoteUrl = isSafeRemoteMediaUrl(entry.remoteUrl);
  if (!remoteUrl) {
    throw new ApiError(
      502,
      'This media link is no longer valid. Resolve the link again.'
    );
  }
  const download = requestUrl.searchParams.get('dl') === '1';
  const ext =
    String(entry.ext || '')
      .toLowerCase()
      .replace(/^\./, '') || 'mp4';
  const requestedName = sanitizeFilename(
    String(requestUrl.searchParams.get('fn') || entry.filename || `media.${ext}`)
  );
  const headers = {
    'user-agent': DESKTOP_UA,
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9',
  };
  if (entry.referer) headers.referer = entry.referer;
  if (
    typeof req.headers.range === 'string' &&
    /^bytes=\d*-\d*(?:\s*,\s*\d*-\d*)*$/.test(req.headers.range.trim())
  ) {
    headers.range = req.headers.range.trim();
  }

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), MEDIA_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  let clientGone = false;
  res.once('close', () => {
    clientGone = true;
    clearTimeout(timer);
    abort.abort();
  });

  const fetchFollowingRedirects = async (requestHeaders) => {
    let current = remoteUrl;
    for (let hop = 0; hop <= MAX_SHORT_LINK_REDIRECTS; hop += 1) {
      let candidate;
      try {
        candidate = await fetch(current, {
          headers: requestHeaders,
          redirect: 'manual',
          signal: abort.signal,
        });
      } catch {
        return null;
      }
      const location = candidate.headers.get('location');
      if ([301, 302, 303, 307, 308].includes(candidate.status) && location) {
        await cancelResponseBody(candidate);
        if (hop === MAX_SHORT_LINK_REDIRECTS) return null;
        let next;
        try {
          next = new URL(location, current);
        } catch {
          return null;
        }
        if (
          next.protocol !== 'https:' ||
          next.username ||
          next.password ||
          isPrivateOrLocalHost(next.hostname)
        ) {
          return null;
        }
        current = next.href;
        continue;
      }
      return candidate;
    }
    return null;
  };

  let upstream = await fetchFollowingRedirects(headers);
  let rangeDowngraded = false;
  // Some tunnels (cobalt) answer ranged requests with 206 but omit the
  // Content-Range header; browsers reject that as a media format error. Retry
  // once without Range and serve the full 200 stream instead.
  if (
    upstream &&
    upstream.status === 206 &&
    !upstream.headers.get('content-range')
  ) {
    await cancelResponseBody(upstream);
    const retryHeaders = { ...headers };
    delete retryHeaders.range;
    upstream = await fetchFollowingRedirects(retryHeaders);
    rangeDowngraded = true;
  }
  if (!upstream) {
    if (clientGone) return;
    throw new ApiError(
      502,
      'Could not reach the media server. Please try again.'
    );
  }
  if (!upstream.ok) {
    const status = upstream.status;
    await cancelResponseBody(upstream);
    if (clientGone) return;
    throw new ApiError(
      502,
      status === 403 || status === 404 || status === 410
        ? 'This media link has expired. Paste the link again to get a fresh one.'
        : `The media server returned ${status}. Try fetching this link again.`
    );
  }
  const upstreamType = (upstream.headers.get('content-type') || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (/^(text\/html|application\/json|text\/plain|application\/xml)/.test(upstreamType)) {
    await cancelResponseBody(upstream);
    throw new ApiError(
      502,
      'The media server returned an unexpected response. Try fetching this link again.'
    );
  }
  const usableType =
    upstreamType && upstreamType !== 'application/octet-stream'
      ? upstreamType
      : REMOTE_MEDIA_TYPES[ext] || 'video/mp4';
  const contentType = usableType;

  const validPartial =
    upstream.status === 206 && Boolean(upstream.headers.get('content-range'));
  res.statusCode = validPartial ? 206 : 200;
  res.setHeader('content-type', contentType);
  res.setHeader('cache-control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const name of ['content-range', 'last-modified', 'etag']) {
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
  if (!rangeDowngraded) {
    const acceptRanges = upstream.headers.get('accept-ranges');
    if (acceptRanges) res.setHeader('accept-ranges', acceptRanges);
  }
  if (!upstream.headers.get('content-encoding')) {
    const length = upstream.headers.get('content-length');
    if (length) res.setHeader('content-length', length);
  }
  if (download) {
    let filename = requestedName;
    if (!/\.[a-z0-9]{2,5}$/i.test(filename)) {
      filename += CONTENT_TYPE_EXT[contentType] || `.${ext}`;
    }
    res.setHeader('content-disposition', contentDisposition(filename));
  }
  if (req.method === 'HEAD') {
    res.end();
    await cancelResponseBody(upstream);
    return;
  }
  if (!upstream.body) {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

async function handleYtDlpMedia(req, res, requestUrl) {
  const token = requestUrl.searchParams.get('t') || '';
  const entry = getYtDlpMedia(token);
  if (!entry) {
    throw new ApiError(
      404,
      'This download link expired. Resolve the link again.'
    );
  }
  // MP3 conversion: only audio tokens can be transcoded. A remote token that
  // is already a real MP3 is streamed as-is (no ffmpeg pass needed).
  if (requestUrl.searchParams.get('fmt') === 'mp3' && entry.audioOnly) {
    if (entry.kind === 'remote' && String(entry.ext || '').toLowerCase() === 'mp3') {
      return handleRemoteMedia(req, res, requestUrl, entry);
    }
    return handleYtDlpAudioMp3(req, res, requestUrl, entry);
  }
  if (entry.kind === 'remote') {
    return handleRemoteMedia(req, res, requestUrl, entry);
  }
  // Boxland hands us separate video/audio files, so the merge path runs
  // ffmpeg directly and does not need yt-dlp.
  if (
    entry.kind === 'boxland-merge' ||
    entry.kind === 'direct-merge' ||
    entry.kind === 'hls-remux' ||
    entry.kind === 'image-audio'
  ) {
    return handleYtDlpMergedMedia(req, res, requestUrl, entry);
  }
  if (!YT_DLP_ENABLED || !YT_DLP_PATH) {
    throw new ApiError(503, 'yt-dlp is disabled on this server.');
  }

  // Merged (video-only + audio) downloads cannot be muxed reliably to
  // stdout: yt-dlp falls back to MPEG-TS in pipe mode and can lose the audio
  // track. Mux to a real temp MP4 and stream that instead.
  if (entry.needsMerge && entry.audioFormatId) {
    return handleYtDlpMergedMedia(req, res, requestUrl, entry);
  }

  const ext = String(entry.ext || 'mp4')
    .toLowerCase()
    .replace(/^\./, '');
  const contentType = YT_DLP_MEDIA_TYPES[ext] || 'video/mp4';
  const download = requestUrl.searchParams.get('dl') === '1';
  const requestedName = String(
    requestUrl.searchParams.get('fn') || entry.filename || `video.${ext}`
  );

  res.setHeader('content-type', contentType);
  res.setHeader('cache-control', 'no-store');
  res.setHeader('accept-ranges', 'none');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (download) {
    res.setHeader('content-disposition', contentDisposition(requestedName));
  }

  if (req.method === 'HEAD') {
    res.statusCode = 200;
    res.end();
    return;
  }

  if (ytDlpStreams >= YT_DLP_MAX_STREAMS) {
    throw new ApiError(
      503,
      'Too many media streams are active. Try again in a moment.'
    );
  }
  ytDlpStreams += 1;

  const args = [
    '--ignore-config',
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--no-colors',
    '--no-cache-dir',
    '--socket-timeout',
    '15',
    '--retries',
    '1',
    '--extractor-retries',
    '1',
    '-o',
    '-',
  ];
  const entryCookies =
    entry.cookiesPath || cookiesForPlatform(entry.platform || '');
  if (entryCookies) args.push('--cookies', entryCookies);
  if (entry.formatId) args.push('-f', entry.formatId);
  args.push(entry.inputUrl);

  let child;
  try {
    child = spawn(YT_DLP_PATH, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    ytDlpStreams = Math.max(0, ytDlpStreams - 1);
    throw new ApiError(502, `Could not start yt-dlp: ${error.message}`);
  }

  let finished = false;
  let headerSent = false;
  let stderr = '';
  let timer;

  const cleanup = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    ytDlpStreams = Math.max(0, ytDlpStreams - 1);
  };
  const kill = () => {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  };

  res.once('close', () => {
    if (!res.writableEnded) kill();
  });

  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000);
  });

  const firstChunk = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      kill();
      reject(new Error('yt-dlp timed out'));
    }, MEDIA_TIMEOUT_MS);
    timer.unref();

    child.stdout.once('data', resolve);
    child.once('error', reject);
    child.once('close', (code) => {
      if (headerSent) return;
      const detail =
        stderr
          .trim()
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .pop() || '';
      reject(
        new Error(
          `yt-dlp exited with code ${code}${
            detail ? `: ${detail.slice(0, 200)}` : ''
          }`
        )
      );
    });
  });

  let first;
  try {
    first = await firstChunk;
  } catch (error) {
    cleanup();
    kill();
    if (res.headersSent) {
      res.destroy();
      return;
    }
    console.warn('[ytdlp-media] failed:', error.message);
    throw new ApiError(
      502,
      'Could not download this video with yt-dlp. Try again in a moment.'
    );
  }

  res.statusCode = 200;
  headerSent = true;
  res.write(first);

  child.stdout.on('data', (chunk) => {
    if (!res.write(chunk)) child.stdout.pause();
  });
  res.on('drain', () => child.stdout.resume());
  child.stdout.on('error', () => {
    cleanup();
    res.destroy();
  });
  child.stdout.on('end', () => {
    cleanup();
    if (!res.writableEnded) res.end();
  });
  child.on('close', () => {
    cleanup();
    if (!res.writableEnded) res.end();
  });
  child.on('error', (error) => {
    console.warn('[ytdlp-media] stream failed:', error.message);
    cleanup();
    res.destroy();
  });
}

/*
 * MP3 conversion path: an audio token (a separate audio stream, or the
 * soundtrack of a muxed video when no audio-only format exists) is fetched to
 * a temp file with yt-dlp, transcoded to a standard 192 kbps MP3 with ffmpeg,
 * and streamed from disk. Both scratch files are removed afterwards (and by
 * the merged-temp sweeper if the process dies mid-way).
 */
// Transcode a direct audio/video URL to MP3 through ffmpeg stdout. Streaming
// starts as soon as ffmpeg emits the first encoded chunk, so the download
// begins in about a second instead of waiting for the whole file to be
// transcoded into a scratch file. Falls back to the scratch-file path when
// ffmpeg fails before sending any bytes.
function streamDirectAudioMp3(req, res, requestUrl, entry, directAudioUrl, ffmpegInputArgs) {
  if (ytDlpStreams >= YT_DLP_MAX_STREAMS) {
    throw new ApiError(503, 'Too many media streams are active. Try again in a moment.');
  }
  ytDlpStreams += 1;
  const download = requestUrl.searchParams.get('dl') === '1';
  const fallbackName =
    String(entry.filename || 'audio').replace(/\.[^.]+$/, '') + '.mp3';
  const requestedName = sanitizeFilename(
    String(requestUrl.searchParams.get('fn') || fallbackName)
  );
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    ...ffmpegInputArgs,
    '-i',
    directAudioUrl,
    '-vn',
    '-map',
    '0:a:0',
    '-c:a',
    'libmp3lame',
    '-b:a',
    '192k',
    '-f',
    'mp3',
    'pipe:1',
  ];
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(FFMPEG_PATH, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      ytDlpStreams = Math.max(0, ytDlpStreams - 1);
      resolve('failed');
      return;
    }
    let finished = false;
    let headersSent = false;
    let clientGone = false;
    let stderr = '';
    let timer;
    const finish = (outcome) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      ytDlpStreams = Math.max(0, ytDlpStreams - 1);
      resolve(outcome);
    };
    const kill = () => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    };
    res.once('close', () => {
      if (!res.writableEnded) {
        clientGone = true;
        kill();
      }
    });
    console.log('[media-mp3] streaming direct audio to MP3 with ffmpeg');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    timer = setTimeout(() => kill(), MEDIA_TIMEOUT_MS);
    timer.unref();
    child.stdout.once('data', (chunk) => {
      if (clientGone || res.headersSent || res.destroyed) {
        kill();
        return;
      }
      headersSent = true;
      res.statusCode = 200;
      res.setHeader('content-type', 'audio/mpeg');
      res.setHeader('cache-control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (download) {
        res.setHeader('content-disposition', contentDisposition(requestedName));
      }
      if (!res.write(chunk)) child.stdout.pause();
      child.stdout.on('data', (more) => {
        if (!res.write(more)) child.stdout.pause();
      });
      res.on('drain', () => {
        if (!child.stdout.destroyed) child.stdout.resume();
      });
    });
    child.stdout.on('error', () => {
      if (headersSent && !res.writableEnded) res.destroy();
    });
    child.once('error', () => {
      if (headersSent) {
        if (!res.writableEnded) res.destroy();
        finish('sent');
      } else {
        finish('failed');
      }
    });
    child.once('close', (code) => {
      if (headersSent) {
        if (code === 0) {
          if (!res.writableEnded) res.end();
        } else if (!res.writableEnded) {
          res.destroy();
        }
        finish('sent');
      } else {
        if (!clientGone && stderr) {
          console.warn(
            '[media-mp3] stream attempt failed:',
            stderr.trim().split('\n').filter(Boolean).pop() || ''
          );
        }
        finish('failed');
      }
    });
  });
}

async function handleYtDlpAudioMp3(req, res, requestUrl, entry) {
  const isRemoteAudio = entry.kind === 'remote';
  const isDirectAudio = entry.kind === 'direct-audio' || isRemoteAudio;
  const ytDlpReady = YT_DLP_ENABLED && Boolean(YT_DLP_PATH);
  if (!FFMPEG_AVAILABLE) {
    throw new ApiError(503, 'MP3 conversion is not available on this server.');
  }
  if (!ytDlpReady && !isDirectAudio) {
    throw new ApiError(503, 'yt-dlp is disabled on this server.');
  }
  // Fast path for direct audio URLs (cobalt/tikwm/Boxland): stream ffmpeg's
  // MP3 output straight to the client when no byte range or HEAD is requested.
  const hasRangeHeader =
    typeof req.headers.range === 'string' && req.headers.range.trim().length > 0;
  if (isDirectAudio && req.method !== 'HEAD' && !hasRangeHeader) {
    const streamUrl = isRemoteAudio
      ? isSafeRemoteMediaUrl(entry.remoteUrl)
      : normalizeMediaUrl(entry.directAudioUrl);
    if (!streamUrl) {
      throw new ApiError(
        502,
        'Could not convert this video to MP3. Try again in a moment.'
      );
    }
    const headerArgs = isRemoteAudio
      ? [
          '-user_agent',
          DESKTOP_UA,
          ...(entry.referer ? ['-referer', entry.referer] : []),
        ]
      : [];
    const outcome = await streamDirectAudioMp3(
      req,
      res,
      requestUrl,
      entry,
      streamUrl,
      headerArgs
    );
    if (outcome === 'sent' || res.headersSent || res.destroyed || req.destroyed) {
      return;
    }
    console.warn('[media-mp3] direct stream could not start; using scratch conversion');
  }
  if (ytDlpStreams >= YT_DLP_MAX_STREAMS) {
    throw new ApiError(503, 'Too many media streams are active. Try again in a moment.');
  }
  ytDlpStreams += 1;

  const download = requestUrl.searchParams.get('dl') === '1';
  const sourceExt =
    String(entry.ext || 'm4a')
      .toLowerCase()
      .replace(/^\./, '') || 'm4a';
  const fallbackName =
    String(entry.filename || 'audio').replace(/\.[^.]+$/, '') + '.mp3';
  const requestedName = String(requestUrl.searchParams.get('fn') || fallbackName);
  const scratchBase = `${MERGE_TEMP_PREFIX}${crypto.randomBytes(9).toString('hex')}`;
  const sourceFile = path.join(YT_DLP_TEMP_DIR, `${scratchBase}.src.${sourceExt}`);
  const mp3File = path.join(YT_DLP_TEMP_DIR, `${scratchBase}.mp3`);
  let child = null;
  let finished = false;
  let clientGone = false;
  let timer;

  const cleanup = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    ytDlpStreams = Math.max(0, ytDlpStreams - 1);
    // Remove the source and MP3 scratch files plus any yt-dlp `.part`
    // leftovers sharing the random scratch basename. On Windows an open read
    // handle can briefly block the delete, so retry once after the stream closes.
    const removeArtifacts = () => {
      fsp
        .readdir(YT_DLP_TEMP_DIR)
        .then((names) =>
          Promise.all(
            names
              .filter((name) => name.startsWith(scratchBase))
              .map((name) => fsp.unlink(path.join(YT_DLP_TEMP_DIR, name)).catch(() => {}))
          )
        )
        .catch(() => {});
    };
    removeArtifacts();
    setTimeout(removeArtifacts, 1500).unref();
  };
  const kill = () => {
    try {
      if (child) child.kill();
    } catch {
      /* already gone */
    }
  };

  res.once('close', () => {
    clientGone = true;
    kill();
  });

  try {
    await fsp.mkdir(YT_DLP_TEMP_DIR, { recursive: true });
  } catch {
    cleanup();
    throw new ApiError(502, 'Could not prepare a temporary download folder.');
  }

  const attempt = (spawnPath, args, label, outputFile) =>
    new Promise((resolveAttempt) => {
      if (clientGone) return resolveAttempt(false);
      let settled = false;
      let attemptStderr = '';
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok && attemptStderr) {
          console.warn('[media-mp3] attempt failed:', attemptStderr.slice(-200));
        }
        resolveAttempt(ok);
      };
      try {
        child = spawn(spawnPath, args, {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
      } catch {
        finish(false);
        return;
      }
      console.log(label);
      child.stderr.on('data', (chunk) => {
        attemptStderr = (attemptStderr + chunk.toString('utf8')).slice(-4000);
      });
      timer = setTimeout(() => {
        kill();
        finish(false);
      }, MEDIA_TIMEOUT_MS);
      timer.unref();
      child.once('error', () => finish(false));
      child.once('close', async (code) => {
        if (code !== 0) {
          finish(false);
          return;
        }
        try {
          const outStat = await fsp.stat(outputFile);
          finish(Boolean(outStat.size));
        } catch {
          finish(false);
        }
      });
    });

  const buildYtArgs = (formatSelector) => {
    const args = [
      '--ignore-config',
      '--no-playlist',
      '--no-warnings',
      '--no-progress',
      '--no-colors',
      '--no-cache-dir',
      '--socket-timeout',
      '15',
      '--retries',
      '1',
      '--extractor-retries',
      '1',
      '--paths',
      `temp:${YT_DLP_TEMP_DIR}`,
    ];
    if (FFMPEG_PATH && FFMPEG_PATH !== 'ffmpeg') {
      args.push('--ffmpeg-location', FFMPEG_PATH);
    }
    const audioCookies =
      entry.cookiesPath || cookiesForPlatform(entry.platform || '');
    if (audioCookies) args.push('--cookies', audioCookies);
    if (formatSelector) args.push('-f', formatSelector);
    args.push('-o', sourceFile, entry.inputUrl);
    return args;
  };

  const fetchFormat = (formatSelector) =>
    attempt(
      YT_DLP_PATH,
      buildYtArgs(formatSelector),
      formatSelector === 'bestaudio/best'
        ? '[media-mp3] fetching audio stream with bestaudio/best'
        : `[media-mp3] fetching audio stream for ${entry.platform || 'media'}`,
      sourceFile
    );

  const ffmpegInputArgs = isRemoteAudio
    ? [
        '-user_agent',
        DESKTOP_UA,
        ...(entry.referer ? ['-referer', entry.referer] : []),
      ]
    : [];
  const convertArgs = (input, extraInputArgs = []) => [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    ...extraInputArgs,
    '-i',
    input,
    '-vn',
    '-map',
    '0:a:0',
    '-c:a',
    'libmp3lame',
    '-b:a',
    '192k',
    '-f',
    'mp3',
    mp3File,
  ];

  // Two kinds of audio tokens:
  //  - direct-audio / remote: Boxland, cobalt or tikwm handed us a playable
  //    audio or muxed video URL, so ffmpeg reads it straight from the CDN
  //    (with a yt-dlp retry for Boxland links if the link has expired).
  //  - yt-dlp tokens: the signed stream is fetched to a scratch file first.
  const directAudioUrl = isRemoteAudio
    ? isSafeRemoteMediaUrl(entry.remoteUrl)
    : isDirectAudio
      ? normalizeMediaUrl(entry.directAudioUrl)
      : null;
  if (isDirectAudio && !directAudioUrl) {
    cleanup();
    throw new ApiError(
      502,
      'Could not convert this video to MP3. Try again in a moment.'
    );
  }

  let ok = false;
  let fetchedSource = false;
  if (isDirectAudio) {
    ok = await attempt(
      FFMPEG_PATH,
      convertArgs(directAudioUrl, ffmpegInputArgs),
      '[media-mp3] extracting direct audio to MP3 with ffmpeg',
      mp3File
    );
    if (!ok && !clientGone && entry.inputUrl && ytDlpReady) {
      await fsp.unlink(mp3File).catch(() => {});
      ok = await fetchFormat('bestaudio/best');
      fetchedSource = ok;
    }
  } else {
    ok = await fetchFormat(String(entry.formatId || ''));
    fetchedSource = ok;
    if (!ok && !clientGone && entry.formatId) {
      await fsp.unlink(sourceFile).catch(() => {});
      // Retry once preferring any audio stream, else the best single stream,
      // in case the available formats changed between resolve and download.
      ok = await fetchFormat('bestaudio/best');
      fetchedSource = ok;
    }
  }

  if (ok && fetchedSource && !clientGone) {
    ok = await attempt(
      FFMPEG_PATH,
      convertArgs(sourceFile),
      '[media-mp3] converting audio to MP3 with ffmpeg',
      mp3File
    );
  }

  if (!ok) {
    cleanup();
    if (clientGone) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    throw new ApiError(
      502,
      'Could not convert this video to MP3. Try again in a moment.'
    );
  }

  let size;
  try {
    size = (await fsp.stat(mp3File)).size;
  } catch {
    cleanup();
    throw new ApiError(502, 'The converted MP3 disappeared before it could be sent.');
  }

  res.setHeader('content-type', 'audio/mpeg');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('accept-ranges', 'bytes');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (download) {
    res.setHeader('content-disposition', contentDisposition(requestedName));
  }

  if (req.method === 'HEAD') {
    res.setHeader('content-length', String(size));
    cleanup();
    res.end();
    return;
  }

  let start = 0;
  let end = size - 1;
  const range = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
  const match = range.match(/^bytes=(\d*)-(\d*)$/);
  if (match) {
    if (match[1] !== '') start = Number(match[1]);
    if (match[2] !== '') end = Number(match[2]);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end < start ||
      start >= size
    ) {
      res.setHeader('content-range', `bytes */${size}`);
      cleanup();
      throw new ApiError(416, 'That byte range cannot be served.');
    }
    end = Math.min(end, size - 1);
    res.statusCode = 206;
    res.setHeader('content-range', `bytes ${start}-${end}/${size}`);
  }
  res.setHeader('content-length', String(end - start + 1));

  const stream = fs.createReadStream(mp3File, { start, end });
  stream.on('error', () => {
    cleanup();
    res.destroy();
  });
  res.once('finish', cleanup);
  res.once('close', () => {
    stream.destroy();
    cleanup();
  });
  stream.pipe(res);
}

/*
 * Muxed download path: either yt-dlp downloads the chosen video-only +
 * audio-only streams and has ffmpeg merge them, or Boxland has already given
 * us direct video/audio URLs and ffmpeg muxes those. The result is a temp
 * MP4 streamed from disk (never buffered in RAM) and deleted afterwards.
 * Range requests are supported on the finished file.
 */
async function handleYtDlpMergedMedia(req, res, requestUrl, entry) {
  const directMergeKinds = new Set([
    'boxland-merge',
    'direct-merge',
    'hls-remux',
    'image-audio',
  ]);
  if (
    !directMergeKinds.has(entry.kind) &&
    (!YT_DLP_ENABLED || !YT_DLP_PATH)
  ) {
    throw new ApiError(503, 'yt-dlp is disabled on this server.');
  }
  if (ytDlpStreams >= YT_DLP_MAX_STREAMS) {
    throw new ApiError(503, 'Too many media streams are active. Try again in a moment.');
  }
  ytDlpStreams += 1;

  const download = requestUrl.searchParams.get('dl') === '1';
  const requestedName = String(
    requestUrl.searchParams.get('fn') || entry.filename || 'video.mp4'
  );
  const tempFile = path.join(
    YT_DLP_TEMP_DIR,
    `${MERGE_TEMP_PREFIX}${crypto.randomBytes(9).toString('hex')}.mp4`
  );
  let child = null;
  let finished = false;
  let clientGone = false;
  let timer;

  const cleanup = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    ytDlpStreams = Math.max(0, ytDlpStreams - 1);
    // Remove the merged file and any yt-dlp leftovers (`.f<id>.mp4`, `.part`)
    // sharing its random basename. On Windows an open read handle can briefly
    // block the delete, so retry once after the stream closes.
    const removeArtifacts = () => {
      const base = path.basename(tempFile);
      fsp
        .readdir(YT_DLP_TEMP_DIR)
        .then((names) =>
          Promise.all(
            names
              .filter((name) => name.startsWith(base))
              .map((name) => fsp.unlink(path.join(YT_DLP_TEMP_DIR, name)).catch(() => {}))
          )
        )
        .catch(() => {});
    };
    removeArtifacts();
    setTimeout(removeArtifacts, 1500).unref();
  };
  const kill = () => {
    try {
      if (child) child.kill();
    } catch {
      /* already gone */
    }
  };

  res.once('close', () => {
    clientGone = true;
    kill();
  });

  try {
    await fsp.mkdir(YT_DLP_TEMP_DIR, { recursive: true });
  } catch {
    cleanup();
    throw new ApiError(502, 'Could not prepare a temporary download folder.');
  }

  const isBoxlandMerge =
    entry.kind === 'boxland-merge' || entry.kind === 'direct-merge';
  const isImageAudio = entry.kind === 'image-audio';
  const imageAudioUrls = isImageAudio
    ? (Array.isArray(entry.imageUrls) ? entry.imageUrls : [])
        .map((value) => normalizeMediaUrl(value))
        .filter(Boolean)
        .slice(0, 10)
    : [];
  const imageAudioUrl = isImageAudio
    ? normalizeMediaUrl(entry.directAudioUrl)
    : null;
  if (
    isImageAudio &&
    (!imageAudioUrls.length || !imageAudioUrl || !FFMPEG_AVAILABLE)
  ) {
    cleanup();
    throw new ApiError(
      502,
      'Could not prepare this video with audio. Try again in a moment.'
    );
  }
  const isHlsRemux = entry.kind === 'hls-remux';
  const hlsRemuxUrl = isHlsRemux ? normalizeMediaUrl(entry.directVideoUrl) : null;
  const hlsHostAllowed =
    hlsRemuxUrl &&
    (isPinterestCdnHost(new URL(hlsRemuxUrl).hostname) ||
      isVkCdnHost(new URL(hlsRemuxUrl).hostname));
  if (isHlsRemux && (!hlsRemuxUrl || !FFMPEG_AVAILABLE || !hlsHostAllowed)) {
    cleanup();
    throw new ApiError(
      502,
      'Could not prepare this video with audio. Try again in a moment.'
    );
  }
  // Direct-merge entries carry direct, already allow-listed download URLs.
  // Re-validate them here so a stored token can never point ffmpeg at an
  // arbitrary host.
  const boxlandVideoUrl = isBoxlandMerge
    ? normalizeMediaUrl(entry.directVideoUrl)
    : null;
  const boxlandAudioUrl = isBoxlandMerge
    ? normalizeMediaUrl(entry.directAudioUrl)
    : null;
  if (
    isBoxlandMerge &&
    (!boxlandVideoUrl || !boxlandAudioUrl || !FFMPEG_AVAILABLE)
  ) {
    cleanup();
    throw new ApiError(
      502,
      'Could not prepare this video with audio. Try again in a moment.'
    );
  }

  const buildYtDlpMergeArgs = (formatId, audioFormatId, inputUrl) => {
    const mergeArgs = [
      '--ignore-config',
      '--no-playlist',
      '--no-warnings',
      '--no-progress',
      '--no-colors',
      '--no-cache-dir',
      '--socket-timeout',
      '15',
      '--retries',
      '1',
      '--extractor-retries',
      '1',
      '--merge-output-format',
      'mp4',
      // ffmpeg's scratch files go to the writable temp dir, not the image.
      '--paths',
      `temp:${YT_DLP_TEMP_DIR}`,
    ];
    if (FFMPEG_PATH && FFMPEG_PATH !== 'ffmpeg') {
      mergeArgs.push('--ffmpeg-location', FFMPEG_PATH);
    }
    const mergeCookies =
      entry.cookiesPath || cookiesForPlatform(entry.platform || '');
    if (mergeCookies) mergeArgs.push('--cookies', mergeCookies);
    mergeArgs.push(
      '-f',
      audioFormatId ? `${formatId}+${audioFormatId}` : String(formatId)
    );
    mergeArgs.push('-o', tempFile);
    mergeArgs.push(inputUrl);
    return mergeArgs;
  };

  const attemptMerge = (spawnPath, mergeArgs, label) =>
    new Promise((resolveAttempt) => {
      let settled = false;
      let attemptStderr = '';
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok && attemptStderr) {
          console.warn(
            '[media-merge] attempt failed:',
            attemptStderr.slice(-200)
          );
        }
        resolveAttempt(ok);
      };
      try {
        child = spawn(spawnPath, mergeArgs, {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
      } catch {
        finish(false);
        return;
      }
      console.log(label);
      child.stderr.on('data', (chunk) => {
        attemptStderr = (attemptStderr + chunk.toString('utf8')).slice(-4000);
      });
      timer = setTimeout(() => {
        kill();
        finish(false);
      }, MEDIA_TIMEOUT_MS);
      timer.unref();
      child.once('error', () => finish(false));
      child.once('close', async (code) => {
        if (code !== 0) {
          finish(false);
          return;
        }
        try {
          const stat = await fsp.stat(tempFile);
          finish(Boolean(stat.size));
        } catch {
          finish(false);
        }
      });
    });

  let merged = false;
  if (isImageAudio) {
    // Instagram photo post with a music track: loop the still image(s)
    // over the audio and mux an MP4 (stream copy for audio; libx264 only
    // when available, else mpeg4 — a still frame re-encodes instantly).
    // -headers is an *input* option: it must sit immediately before each
    // -i (a global placement is rejected by ffmpeg).
    const headerArg = `User-Agent: ${DESKTOP_UA}\r\nReferer: https://www.instagram.com/\r\n`;
    const imageArgs = [];
    for (const imageUrl of imageAudioUrls) {
      imageArgs.push('-headers', headerArg, '-loop', '1', '-framerate', '25', '-i', imageUrl);
    }
    const audioInputIndex = imageAudioUrls.length;
    imageArgs.push('-headers', headerArg, '-i', imageAudioUrl);
    const filterParts = imageAudioUrls
      .map((_, index) => `[${index}:v]format=yuv420p[v${index}]`)
      .join(';');
    const concatInputs = imageAudioUrls
      .map((_, index) => `[v${index}]`)
      .join('');
    const filterGraph =
      imageAudioUrls.length > 1
        ? `${filterParts};${concatInputs}concat=n=${imageAudioUrls.length}:v=1:a=0[vout]`
        : '[0:v]format=yuv420p[vout]';
    const baseArgs = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      ...imageArgs,
      '-filter_complex',
      filterGraph,
      '-map',
      '[vout]',
      '-map',
      `${audioInputIndex}:a:0`,
      '-shortest',
    ];
    merged = await attemptMerge(
      FFMPEG_PATH,
      [...baseArgs, '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'copy', '-f', 'mp4', tempFile],
      '[media-merge] looping instagram photo over its audio track'
    );
    if (!merged && !clientGone) {
      await fsp.unlink(tempFile).catch(() => {});
      merged = await attemptMerge(
        FFMPEG_PATH,
        [...baseArgs, '-c:v', 'mpeg4', '-q:v', '4', '-c:a', 'copy', '-f', 'mp4', tempFile],
        '[media-merge] looping instagram photo over its audio track (mpeg4 fallback)'
      );
    }
  } else if (isHlsRemux) {
    // Pinterest HLS-only video: resolve the master playlist to its single
    // fragmented-MP4 media files (ffmpeg's HLS demuxer mishandles their
    // byte ranges) and remux those; fall back to feeding the .m3u8 itself.
    const headerArg = `User-Agent: ${DESKTOP_UA}\r\nReferer: ${
      entry.platform === 'vk' ? 'https://vk.com/' : 'https://www.pinterest.com/'
    }\r\n`;
    let resolvedFiles = null;
    try {
      resolvedFiles = await resolvePinterestHlsFiles(
        hlsRemuxUrl,
        entry.platform === 'vk' ? 'vk' : 'pinterest'
      );
    } catch (resolveError) {
      console.warn(
        '[media-merge] pinterest HLS resolve failed, trying direct playlist:',
        String((resolveError && resolveError.message) || '').slice(0, 200)
      );
    }
    if (resolvedFiles && resolvedFiles.videoUrl && !clientGone) {
      const fileArgs = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-headers',
        headerArg,
        '-i',
        resolvedFiles.videoUrl,
      ];
      if (resolvedFiles.audioUrl) fileArgs.push('-i', resolvedFiles.audioUrl);
      fileArgs.push(
        '-map',
        '0:v:0',
        '-map',
        resolvedFiles.audioUrl ? '1:a:0' : '0:a?',
        '-c',
        'copy',
        '-f',
        'mp4',
        tempFile
      );
      merged = await attemptMerge(
        FFMPEG_PATH,
        fileArgs,
        '[media-merge] remuxing pinterest video files with ffmpeg'
      );
    }
    if (!merged && !clientGone) {
      await fsp.unlink(tempFile).catch(() => {});
      merged = await attemptMerge(
        FFMPEG_PATH,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-headers',
          headerArg,
          '-i',
          hlsRemuxUrl,
          '-map',
          '0:v:0',
          '-map',
          '0:a?',
          '-c',
          'copy',
          '-bsf:a',
          'aac_adtstoasc',
          '-f',
          'mp4',
          tempFile,
        ],
        '[media-merge] remuxing pinterest HLS video with ffmpeg'
      );
    }
  } else if (isBoxlandMerge) {
    merged = await attemptMerge(
      FFMPEG_PATH,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        boxlandVideoUrl,
        '-i',
        boxlandAudioUrl,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c',
        'copy',
        tempFile,
      ],
      '[media-merge] merging boxland video+audio with ffmpeg'
    );
    if (!merged && !clientGone && entry.inputUrl && YT_DLP_ENABLED && YT_DLP_PATH) {
      // Boxland occasionally hands back an audio file that fails at download
      // time (its server returns 422). Extract the same post with yt-dlp
      // and merge those streams instead of failing the download.
      try {
        console.warn(
          '[media-merge] boxland audio unavailable; falling back to yt-dlp'
        );
        await fsp.unlink(tempFile).catch(() => {});
        const info = await runYtDlp(entry.inputUrl, YT_DLP_TIMEOUT_MS, {
          cookiesPath:
            entry.cookiesPath || cookiesForPlatform(entry.platform || ''),
          platform: entry.platform || '',
        });
        // pickYtDlpVideoFormat returns a { format, topLevel } wrapper.
        const pickedVideo = pickYtDlpVideoFormat(info);
        const videoFormat =
          pickedVideo && pickedVideo.format ? pickedVideo.format : pickedVideo;
        const audioFormat = pickYtDlpAudioFormat(info);
        const videoHasAudio =
          videoFormat &&
          String(videoFormat.acodec || 'none').toLowerCase() !== 'none';
        if (videoFormat && (audioFormat || videoHasAudio)) {
          merged = await attemptMerge(
            YT_DLP_PATH,
            buildYtDlpMergeArgs(
              String(videoFormat.format_id || ''),
              audioFormat ? String(audioFormat.format_id || '') : '',
              entry.inputUrl
            ),
            `[ytdlp-media] merging formats ${videoFormat.format_id}${
              audioFormat ? `+${audioFormat.format_id}` : ''
            }`
          );
        }
      } catch (fallbackError) {
        console.warn(
          '[media-merge] yt-dlp fallback failed:',
          String((fallbackError && fallbackError.message) || '').slice(0, 200)
        );
      }
    }
  } else {
    merged = await attemptMerge(
      YT_DLP_PATH,
      buildYtDlpMergeArgs(entry.formatId, entry.audioFormatId, entry.inputUrl),
      `[ytdlp-media] merging formats ${entry.formatId}+${entry.audioFormatId}`
    );
  }

  if (!merged) {
    cleanup();
    if (clientGone) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    throw new ApiError(
      502,
      'Could not prepare this video with audio. Try again in a moment.'
    );
  }

  if (clientGone) {
    cleanup();
    return;
  }

  let size;
  try {
    size = (await fsp.stat(tempFile)).size;
  } catch {
    cleanup();
    throw new ApiError(502, 'The merged video disappeared before it could be sent.');
  }

  // Only serve the finished MP4 once it exists, so headers stay accurate.
  res.setHeader('content-type', 'video/mp4');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('accept-ranges', 'bytes');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (download) {
    res.setHeader('content-disposition', contentDisposition(requestedName));
  }

  if (req.method === 'HEAD') {
    res.setHeader('content-length', String(size));
    cleanup();
    res.end();
    return;
  }

  let start = 0;
  let end = size - 1;
  const range = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
  const match = range.match(/^bytes=(\d*)-(\d*)$/);
  if (match) {
    if (match[1] !== '') start = Number(match[1]);
    if (match[2] !== '') end = Number(match[2]);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end < start ||
      start >= size
    ) {
      res.setHeader('content-range', `bytes */${size}`);
      cleanup();
      throw new ApiError(416, 'That byte range cannot be served.');
    }
    end = Math.min(end, size - 1);
    res.statusCode = 206;
    res.setHeader('content-range', `bytes ${start}-${end}/${size}`);
  }
  res.setHeader('content-length', String(end - start + 1));

  const stream = fs.createReadStream(tempFile, { start, end });
  stream.on('error', () => {
    cleanup();
    res.destroy();
  });
  // Delete only after all bytes reached the client (or the client vanished).
  res.once('finish', cleanup);
  res.once('close', () => {
    stream.destroy();
    cleanup();
  });
  stream.pipe(res);
}

/**
 * Remove leftover merged-download scratch files. Normal downloads delete
 * their own file as soon as streaming ends or the client disconnects; this
 * catches crashes, hard kills and vanished clients. By default files older
 * than MERGE_TEMP_MAX_AGE_MS (2 minutes) are removed; maxAgeMs 0 removes
 * every scratch file (startup/shutdown). Only our prefixed files are touched.
 */
async function pruneMergedTempFiles(dir = YT_DLP_TEMP_DIR, maxAgeMs = MERGE_TEMP_MAX_AGE_MS) {
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return 0;
  }
  const now = Date.now();
  let removed = 0;
  await Promise.all(
    names
      .filter((name) => MERGE_TEMP_PREFIXES.some((prefix) => name.startsWith(prefix)))
      .map(async (name) => {
        const full = path.join(dir, name);
        try {
          const stat = await fsp.stat(full);
          if (now - stat.mtimeMs < maxAgeMs) return;
          await fsp.unlink(full);
          removed += 1;
        } catch {
          /* already gone or still locked */
        }
      })
  );
  return removed;
}

let lastMergeSweepAt = 0;
function maybePruneMergedTempFiles() {
  // Cheap, throttled housekeeping triggered by user requests (including a
  // page refresh); never blocks the resolve itself.
  if (Date.now() - lastMergeSweepAt < 30_000) return;
  lastMergeSweepAt = Date.now();
  pruneMergedTempFiles().catch(() => {});
}

function isAllowedMediaHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return MEDIA_SUFFIXES.some((suffix) => host === suffix || host.endsWith('.' + suffix));
}

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

const LEGACY_PAGE_REDIRECTS = new Map([
  ['/index.html', '/'],
  ['/tiktok.html', '/tiktok'],
  ['/tiktok-mp3.html', '/tiktok-mp3'],
  ['/pinterest.html', '/pinterest'],
  ['/facebook.html', '/facebook'],
  ['/threads.html', '/threads'],
  ['/instagram.html', '/instagram'],
  ['/vk.html', '/vk'],
  ['/vimeo.html', '/vimeo'],
  ['/dailymotion.html', '/dailymotion'],
  ['/x.html', '/x'],
  ['/rednote.html', '/rednote'],
  ['/about.html', '/about'],
  ['/contact.html', '/contact'],
  ['/privacy.html', '/privacy'],
  ['/terms.html', '/terms'],
  ['/dmca.html', '/dmca'],
  ['/ui.html', '/ui'],
]);

async function serveStatic(req, res, requestUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(requestUrl.pathname);
  } catch {
    return notFound(res, req, requestUrl.pathname);
  }

  const localeInfo = parseLocalePath(pathname);
  const locale = localeInfo.locale;
  const trimmedBase = localeInfo.basePath.length > 1
    ? localeInfo.basePath.replace(/\/+$/, '') || '/'
    : localeInfo.basePath || '/';

  const legacy = LEGACY_PAGE_REDIRECTS.get(locale === 'en' ? pathname : trimmedBase);
  if (legacy) {
    res.statusCode = 301;
    res.setHeader('Location', localizedPath(locale, legacy) + requestUrl.search);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    setSecurityHeaders(res);
    res.end();
    return;
  }

  if (trimmedBase === '/404.html') {
    return notFound(res, req, pathname);
  }
  if (locale !== 'en' && trimmedBase === '/ui') {
    return notFound(res, req, pathname);
  }

  const pageFile = LOCALIZABLE_PAGE_FILES.get(trimmedBase);
  let filePath;
  if (pageFile) {
    filePath = path.join(PUBLIC_DIR, pageFile);
  } else {
    if (locale !== 'en') return notFound(res, req, pathname);
    filePath = path.join(PUBLIC_DIR, path.normalize(pathname));
  }
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return notFound(res, req, pathname);
  }

  let body;
  try {
    body = await fsp.readFile(filePath);
  } catch {
    return notFound(res, req, pathname);
  }

  const ext = path.extname(filePath).toLowerCase();
  const isHtml = ext === '.html';
  if (isHtml) {
    const injected = injectSiteHtml(body.toString('utf8'), req, requestUrl);
    body = Buffer.from(localizeHtml(injected, req, requestUrl), 'utf8');
  }

  const contentType = MIME[ext] || 'application/octet-stream';
  const cache = isHtml ? 'no-cache' : 'public, max-age=3600';
  const extraHeaders = isHtml ? { Vary: 'Host, Accept-Encoding' } : undefined;

  setSecurityHeaders(res);
  if (req.method === 'HEAD') {
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', cache);
    if (isHtml) res.setHeader('Vary', 'Host, Accept-Encoding');
    setSecurityHeaders(res);
    res.end();
    return;
  }
  sendCompressed(res, req, 200, contentType, body, cache, extraHeaders);
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Admin panel (/ui): PIN gate, then username/password, then settings  */
/* ------------------------------------------------------------------ */

// Two-step sign-in: a 4-digit PIN first (short-lived pin token cookie),
// then username + password (session cookie). Credentials default to the
// values below and can be overridden with ADMIN_PIN / ADMIN_USERNAME /
// ADMIN_PASSWORD env vars — change them on the server. ADMIN_SECRET signs
// the session tokens; when unset a random one is generated per boot, so
// sessions simply expire on restart.
// Credentials resolve through the settings store first (panel-editable),
// then the environment, then the built-in defaults.
function adminPinValue() {
  return String(adminSetting('ADMIN_PIN') || '7869').trim();
}
function adminUsernameValue() {
  return String(adminSetting('ADMIN_USERNAME') || 'Umarfarooq').trim() || 'Umarfarooq';
}
function adminPasswordValue() {
  const stored = adminSetting('ADMIN_PASSWORD');
  return stored === undefined || stored === null || stored === ''
    ? String(process.env.ADMIN_PASSWORD || 'Ahmadhafsa786')
    : String(stored);
}
const ADMIN_SECRET =
  String(process.env.ADMIN_SECRET || '').trim() ||
  crypto.randomBytes(32).toString('hex');
const ADMIN_PIN_TTL_MS = 10 * 60 * 1000;
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const ADMIN_MAX_ATTEMPTS = 5;
const ADMIN_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const adminAttempts = new Map();

function adminAttemptKey(scope, req) {
  return `${scope}:${clientIp(req)}`;
}

function adminAttemptBlocked(key) {
  const now = Date.now();
  const recent = (adminAttempts.get(key) || []).filter(
    (at) => now - at < ADMIN_ATTEMPT_WINDOW_MS
  );
  if (recent.length) adminAttempts.set(key, recent);
  else adminAttempts.delete(key);
  // Bound memory: drop fully-expired keys when the map grows large.
  if (adminAttempts.size > 1000) {
    for (const [otherKey, stamps] of adminAttempts) {
      if (!stamps.some((at) => now - at < ADMIN_ATTEMPT_WINDOW_MS)) {
        adminAttempts.delete(otherKey);
      }
    }
  }
  return recent.length >= ADMIN_MAX_ATTEMPTS;
}

// CSRF defense in depth for state-changing admin calls: when a browser sends
// an Origin header, it must match this host. Non-browser clients (no Origin)
// are unaffected; the session cookie is also SameSite=Lax.
function adminOriginOk(req) {
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return true;
  try {
    return new URL(origin).host === String(req.headers.host || '');
  } catch {
    return false;
  }
}

function adminAttemptRecord(key, success) {
  if (success) {
    adminAttempts.delete(key);
    return;
  }
  const list = adminAttempts.get(key) || [];
  list.push(Date.now());
  adminAttempts.set(key, list);
}

function signAdminToken(scope, ttlMs) {
  const payload = Buffer.from(
    JSON.stringify({ scope, exp: Date.now() + ttlMs })
  ).toString('base64url');
  const signature = crypto
    .createHmac('sha256', ADMIN_SECRET)
    .update(payload)
    .digest('base64url');
  return `${payload}.${signature}`;
}

function verifyAdminToken(token, scope) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return false;
    const [payload, signature] = parts;
    const expected = crypto
      .createHmac('sha256', ADMIN_SECRET)
      .update(payload)
      .digest('base64url');
    const given = Buffer.from(signature);
    const wanted = Buffer.from(expected);
    if (given.length !== wanted.length) return false;
    if (!crypto.timingSafeEqual(given, wanted)) return false;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.scope === scope && Number(data.exp) > Date.now();
  } catch {
    return false;
  }
}

function parseRequestCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    let value = part.slice(index + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      /* keep raw value */
    }
    if (name) out[name] = value;
  }
  return out;
}

function requestIsSecure(req) {
  const headers = (req && req.headers) || {};
  if (TRUST_PROXY) {
    return (
      String(headers['x-forwarded-proto'] || '')
        .split(',')[0]
        .trim()
        .toLowerCase() === 'https'
    );
  }
  return Boolean(req && req.socket && req.socket.encrypted);
}

function setAdminCookie(res, req, name, value, maxAgeSeconds) {
  const secure = requestIsSecure(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${name}=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`
  );
}

function clearAdminCookies(req, res) {
  const secure = requestIsSecure(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', [
    `fmd_admin_pin=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure}`,
    `fmd_admin=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure}`,
  ]);
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new ApiError(413, 'Request body too large.', 'PAYLOAD_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError(400, 'Invalid JSON body.', 'INVALID_JSON');
  }
}

function adminSessionValid(req) {
  return verifyAdminToken(parseRequestCookies(req).fmd_admin, 'session');
}

function requireAdminSession(req, res) {
  if (adminSessionValid(req)) return true;
  sendJson(res, req, 401, {
    ok: false,
    error: 'Admin session required. Sign in again.',
  });
  return false;
}

async function handleAdminPin(req, res) {
  if (!adminOriginOk(req)) {
    return sendJson(res, req, 403, { ok: false, error: 'Blocked cross-origin admin request.' });
  }
  const key = adminAttemptKey('pin', req);
  if (adminAttemptBlocked(key)) {
    return sendJson(res, req, 429, {
      ok: false,
      error: 'Too many attempts. Try again in 15 minutes.',
    });
  }
  const body = await readJsonBody(req);
  const pin = String(body.pin || '').trim();
  if (pin !== adminPinValue()) {
    adminAttemptRecord(key, false);
    return sendJson(res, req, 401, { ok: false, error: 'Incorrect PIN.' });
  }
  adminAttemptRecord(key, true);
  setAdminCookie(
    res,
    req,
    'fmd_admin_pin',
    signAdminToken('pin', ADMIN_PIN_TTL_MS),
    Math.round(ADMIN_PIN_TTL_MS / 1000)
  );
  return sendJson(res, req, 200, { ok: true });
}

async function handleAdminLogin(req, res) {
  if (!adminOriginOk(req)) {
    return sendJson(res, req, 403, { ok: false, error: 'Blocked cross-origin admin request.' });
  }
  const cookies = parseRequestCookies(req);
  if (!verifyAdminToken(cookies.fmd_admin_pin, 'pin')) {
    return sendJson(res, req, 403, {
      ok: false,
      error: 'Enter the 4-digit PIN first.',
    });
  }
  const key = adminAttemptKey('login', req);
  if (adminAttemptBlocked(key)) {
    return sendJson(res, req, 429, {
      ok: false,
      error: 'Too many attempts. Try again in 15 minutes.',
    });
  }
  const body = await readJsonBody(req);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const passwordBuffer = Buffer.from(password);
  const expectedBuffer = Buffer.from(adminPasswordValue());
  const passwordOk =
    passwordBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(passwordBuffer, expectedBuffer);
  if (username !== adminUsernameValue() || !passwordOk) {
    adminAttemptRecord(key, false);
    return sendJson(res, req, 401, {
      ok: false,
      error: 'Incorrect username or password.',
    });
  }
  adminAttemptRecord(key, true);
  setAdminCookie(
    res,
    req,
    'fmd_admin',
    signAdminToken('session', ADMIN_SESSION_TTL_MS),
    Math.round(ADMIN_SESSION_TTL_MS / 1000)
  );
  return sendJson(res, req, 200, { ok: true });
}

function handleAdminLogout(req, res) {
  clearAdminCookies(req, res);
  return sendJson(res, req, 200, { ok: true });
}

function handleAdminMe(req, res) {
  const cookies = parseRequestCookies(req);
  return sendJson(res, req, 200, {
    ok: true,
    pinUnlocked: verifyAdminToken(cookies.fmd_admin_pin, 'pin'),
    authenticated: verifyAdminToken(cookies.fmd_admin, 'session'),
  });
}

function maskSecretValue(value) {
  const text = String(value ?? '').trim();
  if (!text) return { configured: false, hint: '' };
  return { configured: true, hint: `••••••••${text.slice(-4)}` };
}

function cookieStatusView(platform) {
  const snapshot = getCookieSnapshot(platform);
  return {
    configured: Boolean(snapshot),
    count: snapshot ? snapshot.count : 0,
    loadedAt: snapshot ? snapshot.loadedAt : null,
    sourcePath: snapshot ? snapshot.sourcePath : null,
    accounts: cookieAccountsView(platform),
  };
}

async function readRawBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new ApiError(413, 'Uploaded file is too large (max 2 MB).', 'PAYLOAD_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function slugifyCookieAccountName(rawName) {
  const base = String(rawName || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/\.txt$/i, '');
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return isValidCookieAccountId(slug)
    ? slug
    : `account-${Date.now().toString(36)}`;
}

const COOKIE_UPLOAD_MAX_BYTES = 2 * 1024 * 1024;
const COOKIE_MAX_ACCOUNTS = 20;

function handleAdminCookiesList(req, res) {
  if (!requireAdminSession(req, res)) return;
  return sendJson(res, req, 200, {
    ok: true,
    cookies: {
      instagram: cookieStatusView('instagram'),
      threads: cookieStatusView('threads'),
    },
  });
}

async function handleAdminCookieUpload(req, res, requestUrl) {
  if (!adminOriginOk(req)) {
    return sendJson(res, req, 403, { ok: false, error: 'Blocked cross-origin admin request.' });
  }
  if (!requireAdminSession(req, res)) return;
  const platform = String(requestUrl.searchParams.get('platform') || '').trim();
  if (platform !== 'instagram' && platform !== 'threads') {
    return sendJson(res, req, 400, {
      ok: false,
      error: 'platform must be instagram or threads.',
    });
  }
  const content = await readRawBody(req, COOKIE_UPLOAD_MAX_BYTES);
  const entries = parseCookieFile(content, platform);
  if (!entries.length || !cookieFileHasSession(entries, platform)) {
    return sendJson(res, req, 400, {
      ok: false,
      error: `No usable ${platform} session cookie (sessionid) was found in that file. Upload a Netscape cookies.txt export from a logged-in ${platform} session.`,
    });
  }
  const requestedName =
    String(requestUrl.searchParams.get('name') || '').trim() ||
    String(req.headers['x-filename'] || '').trim();
  const id = slugifyCookieAccountName(requestedName);
  const uploads = listCookieAccounts(platform).filter(
    (account) => account.kind === 'upload'
  );
  if (!uploads.some((account) => account.id === id) && uploads.length >= COOKIE_MAX_ACCOUNTS) {
    return sendJson(res, req, 400, {
      ok: false,
      error: `This platform already has the maximum of ${COOKIE_MAX_ACCOUNTS} uploaded cookie accounts. Delete one first.`,
    });
  }
  const dir = cookieUploadDir(platform);
  const dest = path.join(dir, `${id}.txt`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      dest,
      '# Netscape HTTP Cookie File\n' +
        `# ${platform} cookies account "${id}" (uploaded via the admin panel)\n` +
        entries.map((entry) => entry.line).join('\n') +
        '\n',
      { mode: 0o600 }
    );
  } catch (error) {
    console.warn(`[admin] cookie upload failed: ${error.message}`);
    return sendJson(res, req, 500, {
      ok: false,
      error: 'Could not save the uploaded cookies file on this server.',
    });
  }
  refreshCookieAccount(
    platform,
    { id, sourcePath: dest, kind: 'upload' },
    { force: true }
  );
  console.log(
    `[admin] uploaded ${platform} cookies account "${id}" (${entries.length} cookies)`
  );
  return sendJson(res, req, 200, {
    ok: true,
    account: id,
    cookies: {
      instagram: cookieStatusView('instagram'),
      threads: cookieStatusView('threads'),
    },
  });
}

async function handleAdminCookieDelete(req, res) {
  if (!adminOriginOk(req)) {
    return sendJson(res, req, 403, { ok: false, error: 'Blocked cross-origin admin request.' });
  }
  if (!requireAdminSession(req, res)) return;
  const body = await readJsonBody(req);
  const platform = String(body.platform || '').trim();
  const id = String(body.name || '').trim();
  if (platform !== 'instagram' && platform !== 'threads') {
    return sendJson(res, req, 400, {
      ok: false,
      error: 'platform must be instagram or threads.',
    });
  }
  if (!isValidCookieAccountId(id) || id === 'default') {
    return sendJson(res, req, 400, {
      ok: false,
      error: 'Only uploaded cookie accounts can be deleted here.',
    });
  }
  const dest = path.join(cookieUploadDir(platform), `${id}.txt`);
  try {
    await fs.promises.unlink(dest);
  } catch {
    return sendJson(res, req, 404, {
      ok: false,
      error: `No uploaded ${platform} cookies account named "${id}".`,
    });
  }
  cookieSnapshots.delete(accountSnapshotKey(platform, id));
  console.log(`[admin] deleted ${platform} cookies account "${id}"`);
  return sendJson(res, req, 200, {
    ok: true,
    cookies: {
      instagram: cookieStatusView('instagram'),
      threads: cookieStatusView('threads'),
    },
  });
}

function adminSettingsView() {
  const boxlandKeys = BOXLAND_API_KEYS;
  const secrets = {};
  for (const key of [
    'VIMEO_ACCESS_TOKEN',
    'VIMEO_CLIENT_SECRET',
    'VIMEO_CLIENT_BASIC',
    'DAILYMOTION_ACCESS_TOKEN',
    'DAILYMOTION_CLIENT_SECRET',
    'COBALT_API_KEY',
    'DOTPLAYS_COOKIE',
  ]) {
    secrets[key] = maskSecretValue(adminSetting(key));
  }
  // The 4-digit PIN is never shown back, not even masked (masking would
  // reveal most of it).
  secrets.ADMIN_PIN = { configured: true, hint: '••••' };
  secrets.ADMIN_PASSWORD = maskSecretValue(adminPasswordValue());

  secrets.BOXLAND_API_KEYS = boxlandKeys.length
    ? {
        configured: true,
        hint: `${boxlandKeys.length} key(s) configured ••••${String(
          boxlandKeys[boxlandKeys.length - 1]
        ).slice(-4)}`,
      }
    : { configured: false, hint: '' };

  return {
    plain: {
      BOXLAND_API_BASE_URLS: BOXLAND_API_BASES.join(', '),
      BOXLAND_ENABLED: BOXLAND_ENABLED,
      BOXLAND_DAILY_LIMIT_PER_KEY: BOXLAND_DAILY_LIMIT_PER_KEY,
      COBALT_ENABLED: COBALT_ENABLED,
      COBALT_API_URLS: COBALT_API_URLS.join('\n'),
      COBALT_TIMEOUT_MS: COBALT_TIMEOUT_MS,
      TIKWM_ENABLED: TIKWM_ENABLED,
      TIKWM_API_URL: TIKWM_API_URL,
      TIKWM_TIMEOUT_MS: TIKWM_TIMEOUT_MS,
      TIKTOK_TUNNEL_ATTEMPTS: TIKTOK_TUNNEL_ATTEMPTS,
      DOTPLAYS_ENABLED: DOTPLAYS_ENABLED,
      DOTPLAYS_BASE_URL: DOTPLAYS_BASE_URL,
      DOTPLAYS_TIMEOUT_MS: DOTPLAYS_TIMEOUT_MS,
      DOTPLAYS_USER_AGENT: DOTPLAYS_USER_AGENT,
      PARALLEL_RACING_ENABLED: PARALLEL_RACING_ENABLED,
      YT_DLP_ENABLED: YT_DLP_ENABLED,
      PROVIDER_ACCESS: PROVIDER_ACCESS,
      PLATFORM_PARALLEL: PLATFORM_PARALLEL,
      THREADS_API_ENABLED: THREADS_API_ENABLED,
      THREADS_API_URL: THREADS_API_URL,
      VIMEO_CLIENT_ID: String(adminSetting('VIMEO_CLIENT_ID') || ''),
      DAILYMOTION_CLIENT_ID: String(
        adminSetting('DAILYMOTION_CLIENT_ID') || ''
      ),
      GALLERY_DL_PATH: GALLERY_DL_PATH,
      GALLERY_DL_ENABLED: GALLERY_DL_ENABLED,
      OMNIDL_ENABLED: OMNIDL_ENABLED,
      BTCH_API_BASE_URL: BTCH_API_BASE_URL,
      BTCH_API_ENABLED: BTCH_API_ENABLED,
      BTCH_API_TIMEOUT_MS: BTCH_API_TIMEOUT_MS,
      PUBLIC_ORIGIN: PUBLIC_ORIGIN || '',
      ADSENSE_CLIENT: ADSENSE_CLIENT || '',
      GOOGLE_SITE_VERIFICATION: GOOGLE_SITE_VERIFICATION || '',
      CONTACT_EMAIL: CONTACT_EMAIL || '',
      YT_DLP_PATH: YT_DLP_PATH,
      FFMPEG_PATH: FFMPEG_PATH,
      INSTAGRAM_COOKIES: cookieSourcePath('instagram'),
      THREADS_COOKIES: cookieSourcePath('threads'),
      YT_DLP_COOKIES: String(adminSetting('YT_DLP_COOKIES') || ''),
      COOKIES_UPLOAD_DIR: String(process.env.COOKIES_UPLOAD_DIR || ''),
      COOKIES_AUTO_UPDATE: settingEnabled('COOKIES_AUTO_UPDATE'),
      ADMIN_USERNAME: adminUsernameValue(),
      YT_DLP_TIMEOUT_MS: YT_DLP_TIMEOUT_MS,
      THREADS_YTDLP_TIMEOUT_MS: THREADS_YTDLP_TIMEOUT_MS,
      GALLERY_DL_TIMEOUT_MS: GALLERY_DL_TIMEOUT_MS,
      GALLERY_DL_MAX_CONCURRENT: GALLERY_DL_MAX_CONCURRENT,
      PINTEREST_PAGE_TIMEOUT_MS: PINTEREST_PAGE_TIMEOUT_MS,
      VIMEO_API_TIMEOUT_MS: VIMEO_API_TIMEOUT_MS,
      DAILYMOTION_API_TIMEOUT_MS: DAILYMOTION_API_TIMEOUT_MS,
      BOXLAND_TIMEOUT_MS: BOXLAND_TIMEOUT_MS,
      BOXLAND_TOTAL_TIMEOUT_MS: BOXLAND_TOTAL_TIMEOUT_MS,
      BOXLAND_MAX_CONCURRENCY: BOXLAND_MAX_CONCURRENCY,
      MEDIA_TIMEOUT_MS: MEDIA_TIMEOUT_MS,
      RESOLVE_CACHE_TTL_MS: RESOLVE_CACHE_TTL_MS,
      YT_DLP_CACHE_TTL_MS: YT_DLP_CACHE_TTL_MS,
      MERGE_TEMP_MAX_AGE_MS: MERGE_TEMP_MAX_AGE_MS,
      MERGE_SWEEP_INTERVAL_MS: MERGE_SWEEP_INTERVAL_MS,
      EXPAND_TIMEOUT_MS: EXPAND_TIMEOUT_MS,
      COOKIES_WATCH_INTERVAL_MS: COOKIES_WATCH_INTERVAL_MS,
    },
    secrets,
    providers: PLATFORM_PROVIDERS,
    adsTxt: String(adminSettings.adsTxt || ''),
    blockedIps: storedIpList('blockedIps'),
    adminAllowIps: storedIpList('adminAllowIps'),
    cookies: {
      instagram: cookieStatusView('instagram'),
      threads: cookieStatusView('threads'),
    },
    meta: { settingsPath: adminSettingsPath() },
  };
}

const ADMIN_PLAIN_KEYS = [
  'BOXLAND_API_BASE_URLS',
  'BOXLAND_ENABLED',
  'BOXLAND_DAILY_LIMIT_PER_KEY',
  'COBALT_ENABLED',
  'COBALT_API_URLS',
  'TIKWM_ENABLED',
  'TIKWM_API_URL',
  'DOTPLAYS_ENABLED',
  'DOTPLAYS_BASE_URL',
  'DOTPLAYS_USER_AGENT',
  'PARALLEL_RACING_ENABLED',
  'YT_DLP_ENABLED',
  'PROVIDER_ACCESS',
  'PLATFORM_PARALLEL',
  'THREADS_API_ENABLED',
  'THREADS_API_URL',
  'VIMEO_CLIENT_ID',
  'DAILYMOTION_CLIENT_ID',
  'GALLERY_DL_PATH',
  'GALLERY_DL_ENABLED',
  'OMNIDL_ENABLED',
  'BTCH_API_BASE_URL',
  'BTCH_API_ENABLED',
  'PUBLIC_ORIGIN',
  'ADSENSE_CLIENT',
  'GOOGLE_SITE_VERIFICATION',
  'CONTACT_EMAIL',
  'YT_DLP_PATH',
  'FFMPEG_PATH',
  'INSTAGRAM_COOKIES',
  'THREADS_COOKIES',
  'YT_DLP_COOKIES',
  'COOKIES_UPLOAD_DIR',
  'COOKIES_AUTO_UPDATE',
  'ADMIN_USERNAME',
  ...Object.keys(NUMBER_SETTINGS),
];
const ADMIN_BOOL_KEYS = new Set([
  'BOXLAND_ENABLED',
  'COBALT_ENABLED',
  'TIKWM_ENABLED',
  'DOTPLAYS_ENABLED',
  'PARALLEL_RACING_ENABLED',
  'YT_DLP_ENABLED',
  'THREADS_API_ENABLED',
  'GALLERY_DL_ENABLED',
  'OMNIDL_ENABLED',
  'BTCH_API_ENABLED',
  'COOKIES_AUTO_UPDATE',
]);
const ADMIN_SECRET_KEYS = [
  'BOXLAND_API_KEYS',
  'COBALT_API_KEY',
  'DOTPLAYS_COOKIE',
  'VIMEO_ACCESS_TOKEN',
  'VIMEO_CLIENT_SECRET',
  'VIMEO_CLIENT_BASIC',
  'DAILYMOTION_ACCESS_TOKEN',
  'DAILYMOTION_CLIENT_SECRET',
  'ADMIN_PIN',
  'ADMIN_PASSWORD',
];
const ADMIN_KEEP_SECRET = '__KEEP__';

async function handleAdminSettingsPost(req, res) {
  if (!adminOriginOk(req)) {
    return sendJson(res, req, 403, { ok: false, error: 'Blocked cross-origin admin request.' });
  }
  if (!requireAdminSession(req, res)) return;
  const body = await readJsonBody(req, 128 * 1024);
  const incoming = body && body.settings;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return sendJson(res, req, 400, {
      ok: false,
      error: 'Missing settings object.',
    });
  }

  const next = { ...adminSettings };
  for (const key of ADMIN_PLAIN_KEYS) {
    if (!(key in incoming)) continue;
    const value = incoming[key];
    if (key === 'PROVIDER_ACCESS') {
      next[key] = normalizeProviderAccess(value);
      continue;
    }
    if (key === 'PLATFORM_PARALLEL') {
      next[key] = normalizePlatformParallel(value);
      continue;
    }
    if (ADMIN_BOOL_KEYS.has(key)) {
      next[key] = value === true || value === 'true' || value === 1;
      continue;
    }
    if (key in NUMBER_SETTINGS) {
      const parsed = Number(value);
      if (value === '' || value === null || !Number.isFinite(parsed)) {
        delete next[key];
      } else {
        const [min, max] = NUMBER_SETTINGS[key];
        next[key] = Math.min(Math.max(Math.round(parsed), min), max);
      }
      continue;
    }
    if (key === 'COBALT_API_URLS') {
      const normalized = normalizeCobaltEndpoints(value);
      if (normalized.length) next[key] = normalized.join(', ');
      else delete next[key];
      continue;
    }
    if (key === 'TIKWM_API_URL') {
      const normalized = normalizeTikwmApiUrl(value);
      if (normalized) next[key] = normalized;
      else delete next[key];
      continue;
    }
    if (key === 'DOTPLAYS_BASE_URL') {
      const normalized = normalizeDotplaysBaseUrl(value);
      if (normalized) next[key] = normalized;
      else delete next[key];
      continue;
    }
    if (key === 'DOTPLAYS_USER_AGENT') {
      const text = String(value ?? '').trim().slice(0, 512);
      if (text) next[key] = text;
      else delete next[key];
      continue;
    }
    if (key === 'PUBLIC_ORIGIN') {
      next[key] = normalizeOrigin(String(value || ''));
      continue;
    }
    if (key === 'ADSENSE_CLIENT') {
      next[key] = normalizeAdsenseClient(String(value || ''));
      continue;
    }
    next[key] = String(value ?? '').trim();
  }

  for (const key of ADMIN_SECRET_KEYS) {
    if (!(key in incoming)) continue;
    const value = incoming[key];
    if (value === ADMIN_KEEP_SECRET || value === undefined) continue;
    const text = String(value ?? '').trim();
    if (text) next[key] = text;
    else delete next[key];
  }

  if ('adsTxt' in incoming) {
    const text = String(incoming.adsTxt || '').slice(0, 16384);
    if (text.trim()) next.adsTxt = text;
    else delete next.adsTxt;
  }

  for (const listKey of ['blockedIps', 'adminAllowIps']) {
    if (!(listKey in incoming)) continue;
    const rawList = Array.isArray(incoming[listKey]) ? incoming[listKey] : [];
    next[listKey] = [
      ...new Set(
        rawList.map((value) => normalizeIp(value)).filter((v) => net.isIP(v))
      ),
    ].slice(0, 200);
  }

  storeAdminSettings(next);
  console.log('[admin] settings updated from the admin panel');
  return sendJson(res, req, 200, { ok: true, settings: adminSettingsView() });
}

function handleAdminSettingsGet(req, res) {
  if (!requireAdminSession(req, res)) return;
  return sendJson(res, req, 200, { ok: true, settings: adminSettingsView() });
}

function handleAdminCacheClear(req, res) {
  if (!adminOriginOk(req)) {
    return sendJson(res, req, 403, { ok: false, error: 'Blocked cross-origin admin request.' });
  }
  if (!requireAdminSession(req, res)) return;
  resolveResultCache.clear();
  ytDlpCache.clear();
  resetCobaltState();
  resetDotplaysState();
  console.log('[admin] resolve caches cleared');
  return sendJson(res, req, 200, { ok: true });
}

function handleAdminCookiesRefresh(req, res) {
  if (!adminOriginOk(req)) {
    return sendJson(res, req, 403, { ok: false, error: 'Blocked cross-origin admin request.' });
  }
  if (!requireAdminSession(req, res)) return;
  refreshAllCookies(true);
  return sendJson(res, req, 200, {
    ok: true,
    cookies: {
      instagram: cookieStatusView('instagram'),
      threads: cookieStatusView('threads'),
    },
  });
}

// Returns an error message when the request must be rejected by the IP
// rules, or null when it may proceed. Blocked IPs are rejected everywhere
// except the admin routes themselves (so a mistake can always be undone
// from the panel); the admin allow-list additionally gates /ui + /api/admin.
function enforceIpRules(req, pathname) {
  const ip = clientIp(req);
  let decodedPath = String(pathname || '');
  try {
    decodedPath = decodeURIComponent(decodedPath);
  } catch {
    /* keep the raw pathname */
  }
  const isAdminPath =
    decodedPath === '/ui' ||
    decodedPath.startsWith('/ui/') ||
    decodedPath.startsWith('/api/admin/');
  if (isAdminPath) {
    return isAdminIpAllowed(ip)
      ? null
      : 'Admin access is restricted to allowed IP addresses.';
  }
  return isBlockedIp(ip) ? 'This IP address is blocked.' : null;
}

async function handleRequest(req, res) {
  let requestUrl;
  try {
    requestUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return notFound(res, req);
  }

  try {
    // Canonical page URLs: one 301 combining www->apex and trailing-slash
    // removal (query string preserved). API/file routes are unaffected.
    const canonicalLocation = canonicalRedirectLocation({
      method: req.method,
      pathname: requestUrl.pathname,
      search: requestUrl.search,
      host: requestHostname(req),
      publicOrigin: PUBLIC_ORIGIN,
    });
    if (canonicalLocation) {
      res.statusCode = 301;
      res.setHeader('Location', canonicalLocation);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      setSecurityHeaders(res);
      res.end();
      return;
    }

    const ipError = enforceIpRules(req, requestUrl.pathname);
    if (ipError) {
      return sendJson(res, req, 403, { ok: false, error: ipError });
    }
    if (requestUrl.pathname === '/api/admin/pin') {
      if (req.method !== 'POST') return methodNotAllowed(res, req, 'POST');
      return await handleAdminPin(req, res);
    }
    if (requestUrl.pathname === '/api/admin/login') {
      if (req.method !== 'POST') return methodNotAllowed(res, req, 'POST');
      return await handleAdminLogin(req, res);
    }
    if (requestUrl.pathname === '/api/admin/logout') {
      if (req.method !== 'POST') return methodNotAllowed(res, req, 'POST');
      return handleAdminLogout(req, res);
    }
    if (requestUrl.pathname === '/api/admin/me') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return handleAdminMe(req, res);
    }
    if (requestUrl.pathname === '/api/admin/settings') {
      if (req.method === 'GET') return handleAdminSettingsGet(req, res);
      if (req.method === 'POST') return await handleAdminSettingsPost(req, res);
      return methodNotAllowed(res, req, 'GET, POST');
    }
    if (requestUrl.pathname === '/api/admin/cache/clear') {
      if (req.method !== 'POST') return methodNotAllowed(res, req, 'POST');
      return handleAdminCacheClear(req, res);
    }
    if (requestUrl.pathname === '/api/admin/cookies/refresh') {
      if (req.method !== 'POST') return methodNotAllowed(res, req, 'POST');
      return handleAdminCookiesRefresh(req, res);
    }
    if (requestUrl.pathname === '/api/admin/cookies') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return handleAdminCookiesList(req, res);
    }
    if (requestUrl.pathname === '/api/admin/cookies/upload') {
      if (req.method !== 'POST') return methodNotAllowed(res, req, 'POST');
      return await handleAdminCookieUpload(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/admin/cookies/delete') {
      if (req.method !== 'POST') return methodNotAllowed(res, req, 'POST');
      return await handleAdminCookieDelete(req, res);
    }
    if (requestUrl.pathname === '/api/admin/posts') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return handleAdminPostsList(req, res);
    }
    if (requestUrl.pathname === '/api/admin/posts/save') {
      if (req.method !== 'POST') return methodNotAllowed(res, req, 'POST');
      return await handleAdminPostSave(req, res);
    }
    if (requestUrl.pathname === '/api/admin/posts/delete') {
      if (req.method !== 'POST') return methodNotAllowed(res, req, 'POST');
      return await handleAdminPostDelete(req, res);
    }
    if (requestUrl.pathname === '/api/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return sendJson(res, req, 200, { ok: true, uptime: Math.round(process.uptime()) });
    }
    if (requestUrl.pathname === '/api/v1/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return handleV1Health(req, res);
    }
    if (requestUrl.pathname === '/api/v1/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleV1Resolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/v1/file') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return await handleV1File(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/pinterest/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handlePinterestResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/facebook/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleFacebookResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/threads/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleThreadsResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/instagram/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleInstagramResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/vk/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleVkResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/vimeo/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleVimeoResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/dailymotion/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleDailymotionResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/dailymotion/media') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return await handleDailymotionMedia(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/x/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleXResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/rednote/resolve') {
      if (req.method !== 'GET') return methodNotAllowed(res, req, 'GET');
      return await handleRedNoteResolve(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/media') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return await handleMedia(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/api/ytdlp/media') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return await handleYtDlpMedia(req, res, requestUrl);
    }
    if (requestUrl.pathname === '/robots.txt') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return sendText(
        res,
        req,
        200,
        'text/plain; charset=utf-8',
        buildRobotsTxt(requestOrigin(req)),
        'public, max-age=3600'
      );
    }
    if (requestUrl.pathname === '/sitemap.xml') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return sendText(
        res,
        req,
        200,
        'application/xml; charset=utf-8',
        buildSitemap(requestOrigin(req)),
        'public, max-age=3600'
      );
    }
    if (requestUrl.pathname === '/ads.txt') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return sendText(
        res,
        req,
        200,
        'text/plain; charset=utf-8',
        buildAdsTxt(),
        'public, max-age=3600'
      );
    }
    const blogBasePath = parseLocalePath(requestUrl.pathname).basePath;
    if (blogBasePath === '/blog' || blogBasePath.startsWith('/blog/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return methodNotAllowed(res, req, 'GET, HEAD');
      }
      return await handleBlogRequest(req, res, requestUrl);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return methodNotAllowed(res, req, 'GET, HEAD');
    }
    return await serveStatic(req, res, requestUrl);
  } catch (error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof ApiError) {
      return sendJson(res, req, error.status, { ok: false, error: error.message });
    }
    console.error('[server]', error);
    return sendJson(res, req, 500, {
      ok: false,
      error: 'Something went wrong on our side. Please try again.',
    });
  }
}

const server = http.createServer(handleRequest);

/* ------------------------------------------------------------------ */
/* Startup / shutdown                                                  */
/* ------------------------------------------------------------------ */

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  ${signal} received — shutting down…`);

  // Leave no scratch downloads behind on the server.
  const sweepScratchFiles = () =>
    pruneMergedTempFiles(YT_DLP_TEMP_DIR, 0).catch(() => 0);

  server.close(async () => {
    await sweepScratchFiles();
    process.exit(0);
  });

  // Give in-flight downloads a few seconds, then force-close.
  setTimeout(async () => {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await sweepScratchFiles();
    process.exit(1);
  }, 10_000).unref();
}

function start() {
  console.log(
    `  yt-dlp: ${YT_DLP_PATH || 'disabled'}` +
      ` (ffmpeg: ${FFMPEG_AVAILABLE ? FFMPEG_PATH : 'not found — video+audio muxing unavailable'})`
  );
  console.log(
    `  boxland (instagram/tiktok/facebook; pinterest fallback): ${
      BOXLAND_CONFIGURED
        ? `${BOXLAND_API_KEYS.length} key(s) / ${BOXLAND_API_BASES.length} endpoint(s) / ${BOXLAND_DAILY_LIMIT_PER_KEY} req/day/key`
        : 'off (set BOXLAND_API_KEYS)'
    } -> yt-dlp fallback`
  );
  console.log(
    `  pinterest: gallery-dl ${
      GALLERY_DL_ENABLED ? GALLERY_DL_PATH : 'disabled'
    } / page scraper -> boxland -> yt-dlp`
  );
  console.log(
    `  instagram: omnidl ${
      OMNIDL_ENABLED ? 'on' : 'off'
    } (cookies) -> boxland -> yt-dlp | threads: api -> omnidl -> yt-dlp | threads API ${
      THREADS_API_ENABLED && THREADS_API_URL ? 'on' : 'off'
    } | vk: scrape + yt-dlp | vimeo/dailymotion: own API -> yt-dlp fallback | x: fxtwitter -> dotplays/cobalt -> yt-dlp | rednote: dotplays/cobalt -> yt-dlp`
  );
  console.log(
    `  cobalt: ${
      COBALT_CONFIGURED
        ? `${COBALT_API_URLS.length} endpoint(s) [${COBALT_API_URLS.join(', ')}]`
        : 'off'
    } | tikwm: ${TIKWM_CONFIGURED ? TIKWM_API_URL : 'off'} | both race every platform`
  );
  console.log(
    `  parallel racing: ${
      PARALLEL_RACING_ENABLED ? 'on' : 'off (providers run one at a time)'
    } | yt-dlp: ${YT_DLP_ENABLED ? 'enabled' : 'disabled'} | per-platform provider switches: /ui`
  );
  console.log('  admin panel: /ui (4-digit PIN + username/password)');

  // Load the Instagram/Threads cookie snapshots now, then watch the files:
  // replacing instagram-cookies.txt / threads-cookies.txt on the server is
  // picked up automatically without a restart.
  refreshAllCookies(true);
  for (const platform of Object.keys(COOKIE_SOURCES)) {
    const accounts = listCookieAccounts(platform);
    const ready = accounts.filter((account) =>
      cookieSnapshots.has(accountSnapshotKey(platform, account.id))
    );
    console.log(
      `  ${platform} cookies: ${ready.length}/${accounts.length} account(s) ready` +
        ` (random pick per extraction; uploads in ${cookieUploadDir(platform)})`
    );
  }
  // Recursive schedulers re-read their interval (and the auto-update
  // toggle) each cycle, so panel changes apply without a restart.
  const scheduleCookieWatch = () => {
    const timer = setTimeout(() => {
      if (settingEnabled('COOKIES_AUTO_UPDATE')) refreshAllCookies(true);
      scheduleCookieWatch();
    }, COOKIES_WATCH_INTERVAL_MS);
    timer.unref();
  };
  scheduleCookieWatch();

  // Clean scratch files from a previous run and keep sweeping periodically.
  // Merged videos are never kept: they are streamed, deleted when the client
  // disconnects, and any leftover is swept once it is 2 minutes old.
  // Files from a previous process are orphans, so startup removes them all.
  pruneMergedTempFiles(YT_DLP_TEMP_DIR, 0).then((removed) => {
    if (removed) console.log(`  removed ${removed} stale merged temp file(s)`);
  });
  const scheduleMergeSweep = () => {
    const timer = setTimeout(() => {
      pruneMergedTempFiles().catch(() => {});
      scheduleMergeSweep();
    }, MERGE_SWEEP_INTERVAL_MS);
    timer.unref();
  };
  scheduleMergeSweep();
  if (YT_DLP_COOKIES) console.log(`  yt-dlp cookies: ${YT_DLP_COOKIES}`);

  server.listen(PORT, HOST, () => {
    const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
    const url = `http://${shown}:${PORT}`;
    console.log(`\n  FastMediaDL running at ${url}\n`);

    if (process.env.OPEN_BROWSER === '1') {
      const { spawn } = require('node:child_process');
      const options = { stdio: 'ignore', detached: true };
      try {
        if (process.platform === 'win32') {
          spawn('cmd', ['/c', 'start', '', url], options).unref();
        } else if (process.platform === 'darwin') {
          spawn('open', [url], options).unref();
        } else {
          spawn('xdg-open', [url], options).unref();
        }
      } catch {
        /* the printed URL is enough */
      }
    }
  });

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`\n  Port ${PORT} is already in use. Set PORT to a free port.\n`);
      process.exit(1);
    }
    throw error;
  });

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  start();
}

// Capture load-time numeric defaults so clearing a panel field restores the
// environment-derived value (see boundedSettingNumber).
const INITIAL_SETTING_VALUES = {
  YT_DLP_TIMEOUT_MS,
  THREADS_YTDLP_TIMEOUT_MS,
  GALLERY_DL_TIMEOUT_MS,
  GALLERY_DL_MAX_CONCURRENT,
  PINTEREST_PAGE_TIMEOUT_MS,
  VIMEO_API_TIMEOUT_MS,
  DAILYMOTION_API_TIMEOUT_MS,
  BOXLAND_TIMEOUT_MS,
  BOXLAND_TOTAL_TIMEOUT_MS,
  BOXLAND_MAX_CONCURRENCY,
  BOXLAND_DAILY_LIMIT_PER_KEY,
  COBALT_TIMEOUT_MS,
  TIKWM_TIMEOUT_MS,
  DOTPLAYS_TIMEOUT_MS,
  TIKTOK_TUNNEL_ATTEMPTS,
  MEDIA_TIMEOUT_MS,
  RESOLVE_CACHE_TTL_MS,
  YT_DLP_CACHE_TTL_MS,
  MERGE_TEMP_MAX_AGE_MS,
  MERGE_SWEEP_INTERVAL_MS,
  EXPAND_TIMEOUT_MS,
  COOKIES_WATCH_INTERVAL_MS,
};

// Apply any settings saved from the admin panel over the env-derived config.
applyAdminSettings();

module.exports = {
  start,
  server,
  handleRequest,
  mapYtDlpInfo,
  resolveViaYtDlp,
  getYtDlpMedia,
  storeYtDlpMedia,
  pruneMergedTempFiles,
  YT_DLP_COOKIES,
  MERGE_TEMP_MAX_AGE_MS,
  MERGE_SWEEP_INTERVAL_MS,
  pickYtDlpVideo,
  pickYtDlpAudio,
  pickYtDlpVideoFormat,
  pickYtDlpAudioFormat,
  isDirectYtDlpFormat,
  isAllowedYtDlpMediaUrl,
  extensionFromUrl,
  sanitizeFilename,
  orderedCandidates,
  mediaProxy,
  isAllowedMediaHost,
  isAllowedMediaType,
  isPinterestCdnHost,
  isFacebookCdnHost,
  isThreadsCdnHost,
  isBoxlandHost,
  isVkCdnHost,
  isVimeoCdnHost,
  isDailymotionCdnHost,
  contentDisposition,
  normalizeSocialUrl,
  detectSocialPlatform,
  expandSocialShortLink,
  isPrivateOrLocalHost,
  enrichUnifiedResponse,
  isPinterestHost,
  extractPinId,
  isInstagramHost,
  isThreadsHost,
  extractThreadsCode,
  isFacebookHost,
  extractFacebookId,
  isVkHost,
  normalizeVkVideoId,
  extractVkUrl,
  isVimeoHost,
  extractVimeoId,
  extractVimeoHash,
  extractVimeoUrl,
  isDailymotionHost,
  extractDailymotionId,
  extractDailymotionUrl,
  buildBoxlandUrl,
  boxlandKeyOrder,
  boxlandUsableKeyOrder,
  BOXLAND_DAILY_LIMIT_PER_KEY,
  getBoxlandKeyUsage,
  isBoxlandKeyAvailable,
  recordBoxlandKeyUse,
  exhaustBoxlandKey,
  resetBoxlandDailyUsage,
  BOXLAND_PLATFORMS,
  mapBoxlandPayload,
  resolveViaBoxland,
  resolveBoxlandThenYtDlp,
  normalizeCobaltEndpoint,
  normalizeCobaltEndpoints,
  providerAllowed,
  parallelRacingEnabled,
  PLATFORM_PROVIDERS,
  defaultProviderAccess,
  normalizeProviderAccess,
  defaultPlatformParallel,
  normalizePlatformParallel,
  publicCobaltServes,
  cobaltMediaKind,
  parseCobaltResponse,
  requestCobaltInstance,
  tryCobaltInstances,
  probeStream,
  looksLikeImageBytes,
  defaultCobaltAccept,
  mapCobaltResult,
  resolveViaCobalt,
  resolveTikTokViaCobalt,
  resetCobaltState,
  DOTPLAYS_DEFAULT_BASE_URL,
  DOTPLAYS_DEFAULT_USER_AGENT,
  DOTPLAYS_PLATFORMS,
  normalizeDotplaysBaseUrl,
  dotplaysQualityRank,
  requestDotplaysExtract,
  mapDotplaysPayload,
  resolveViaDotplays,
  resetDotplaysState,
  fetchTikTokMeta,
  tikwmAbsoluteUrl,
  pickTikwmCover,
  codecProbeReferer,
  checkVideoCodecCompatible,
  mapTikwmPayload,
  resolveViaTikwm,
  settleWithin,
  raceWithExisting,
  mediaRefererForUrl,
  platformMediaReferer,
  isSafeRemoteMediaUrl,
  remoteTokenEntry,
  buildRemoteAudio,
  buildExtractedAudioFromRemote,
  handleRemoteMedia,
  normalizeTikwmApiUrl,
  COBALT_DEFAULT_URLS,
  COBALT_SERVICE_HOSTS,
  TIKTOK_TUNNEL_HEDGE_MS,
  TIKTOK_TUNNEL_ATTEMPTS,
  buildThreadsApiUrl,
  mapThreadsApiPayload,
  resolveViaThreadsApi,
  resolveTikTokMedia,
  resolveFacebookMedia,
  resolvePinterestMedia,
  PINTEREST_RESOLVER_ORDER,
  GALLERY_DL_PATH,
  GALLERY_DL_ENABLED,
  mapGalleryDlRows,
  parseGalleryDlRows,
  mapPinterestHtml,
  pinterestDurationSeconds,
  resolveInstagramMedia,
  resolveThreadsMedia,
  INSTAGRAM_RESOLVER_ORDER,
  FACEBOOK_RESOLVER_ORDER,
  THREADS_RESOLVER_ORDER,
  mapBtchInstagramPayload,
  mapBtchFacebookPayload,
  mapBtchPinterestPayload,
  racePinterestResolvers,
  VK_RESOLVER_ORDER,
  vkVideoIdFromUrl,
  extractVkHlsUrl,
  resolveViaVkScrape,
  resolveViaBtchApi,
  raceResolvers,
  OMNIDL_ENABLED,
  resolveViaOmniDl,
  mapOmniGalleryRows,
  mapOmniYtDlpInfo,
  probeInstagramPhotoAudio,
  instagramPhotoWithAudio,
  isSilentVideoData,
  cookiesForPlatform,
  parseCookieFile,
  refreshPlatformCookies,
  refreshAllCookies,
  getCookieSnapshot,
  COOKIE_SOURCES,
  resolveVkMedia,
  resolveVimeoMedia,
  resolveDailymotionMedia,
  resolveXMedia,
  resolveXViaFxTwitter,
  mapFxTwitterPayload,
  resolveRedNoteMedia,
  isXHost,
  isXCdnHost,
  extractXStatus,
  isRedNoteHost,
  extractRedNoteId,
  isRedNoteCdnHost,
  VIMEO_RESOLVER_ORDER,
  DAILYMOTION_RESOLVER_ORDER,
  mapVimeoVideo,
  vimeoRenditions,
  resolveViaVimeoApi,
  resolveViaDailymotionApi,
  fetchDailymotionMetadata,
  mapDailymotionVideo,
  parseDailymotionMaster,
  pickDailymotionVariant,
  parseDailymotionVariant,
  handleDailymotionMedia,
  hlsSegmentFileUrls,
  resolvePinterestHlsFiles,
  adminSettingsView,
  adminSetting,
  adminOriginOk,
  NUMBER_SETTINGS,
  listCookieAccounts,
  cookieAccountsView,
  isBlockedIp,
  isAdminIpAllowed,
  clientIp,
  enforceIpRules,
  handleV1Resolve,
  handleV1File,
  handleV1Health,
  buildAdsTxt,
  buildRobotsTxt,
  buildSitemap,
  canonicalRedirectLocation,
  requestHostname,
  normalizeAdsenseClient,
  shouldTrustProxy,
  isKoyebHosted,
  resolvePublicOrigin,
  // Blog helpers (exposed for tests and tooling)
  BLOG_TOOL_LINKS,
  blogDataPath,
  loadBlogPosts,
  publishedBlogPosts,
  normalizeBlogPostInput,
  renderBlogMarkdown,
  renderBlogInline,
  buildBlogFeed,
  slugifyBlogTitle,
  blogReadMinutes,
  escapeXml,
  // Localization helpers (exposed for tests and tooling)
  LOCALES,
  ALL_LOCALES,
  ENGLISH_LOCALE,
  parseLocalePath,
  localizedPath,
  localeText,
  localizeHtml,
  formatBlogDate,
};
