#!/usr/bin/env bash
#
# FastMediaDL one-click installer for Ubuntu / Debian VPS.
#
# Usage (from the project root):
#   sudo bash install-vps.sh
#
# Fully non-interactive example:
#   sudo DOMAIN=fastmediadl.example.com \
#        LETSENCRYPT_EMAIL=you@example.com \
#        CONTACT_EMAIL=support@example.com \
#        ADSENSE_CLIENT=ca-pub-1234567890123456 \
#        GOOGLE_SITE_VERIFICATION=your-token \
#        bash install-vps.sh
#
# What it does:
#   - installs Node.js 24, yt-dlp, gallery-dl, ffmpeg, Nginx, Certbot and the host firewall tools
#   - copies the app to /opt/fastmediadl and runs it as an unprivileged user
#   - creates a systemd service with a private environment file
#   - configures Nginx as a streaming reverse proxy
#   - opens HTTP/HTTPS in UFW or OCI's iptables rules
#   - obtains a free Let's Encrypt certificate when a domain is supplied
#   - prints the next steps
#
# Re-running this script on a server where FastMediaDL is already installed
# performs a safe upgrade: it stops the running service first (so the app
# port is free), updates all app files, preserves your existing config and
# cookie files, then starts the service again.

set -euo pipefail

APP_NAME="fastmediadl"
APP_DIR="/opt/fastmediadl"
CONF_DIR="/etc/fastmediadl"
ENV_FILE="${CONF_DIR}/fastmediadl.env"
SERVICE_FILE="/etc/systemd/system/fastmediadl.service"
NGINX_SITE="/etc/nginx/sites-available/fastmediadl"
APP_PORT="${APP_PORT:-3000}"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log()  { printf '%b[fastmediadl]%b %s\n' "$BLUE" "$NC" "$*"; }
ok()   { printf '%b[ok]%b %s\n' "$GREEN" "$NC" "$*"; }
warn() { printf '%b[warn]%b %s\n' "$YELLOW" "$NC" "$*"; }
die()  { printf '%b[error]%b %s\n' "$RED" "$NC" "$*" >&2; exit 1; }

is_oracle_cloud() {
  local tag=""
  if [[ -r /sys/class/dmi/id/chassis_asset_tag ]]; then
    tag="$(tr -d '\n' < /sys/class/dmi/id/chassis_asset_tag)"
  fi
  [[ "${tag}" == "OracleCloud.com" ]]
}

[[ "${EUID}" -eq 0 ]] || die "Run this script with sudo: sudo bash install-vps.sh"
[[ -f "server.js" && -d "public" ]] || die "Run this from the FastMediaDL project root (the folder containing server.js)."

if [[ -d "${APP_DIR}" && "$(pwd -P)" == "$(cd "${APP_DIR}" && pwd -P)" ]]; then
  die "Run this from the uploaded project directory, not from ${APP_DIR}."
fi

if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
fi
case "${ID:-}" in
  ubuntu|debian) ;;
  *) die "This installer supports Ubuntu and Debian. Detected: ${ID:-unknown}" ;;
esac

command -v systemctl >/dev/null 2>&1 || die "systemd is required."

# ---------------------------------------------------------------------------
# Read existing settings so re-running the installer does not wipe them.
# ---------------------------------------------------------------------------
EXISTING_ORIGIN=""
EXISTING_CONTACT=""
EXISTING_ADSENSE=""
EXISTING_VERIFY=""
EXISTING_YT_DLP_COOKIES=""
EXISTING_BOXLAND_KEYS=""
if [[ -f "${ENV_FILE}" ]]; then
  EXISTING_ORIGIN="$(grep -E '^PUBLIC_ORIGIN=' "${ENV_FILE}" | tail -n1 | cut -d= -f2- || true)"
  EXISTING_CONTACT="$(grep -E '^CONTACT_EMAIL=' "${ENV_FILE}" | tail -n1 | cut -d= -f2- || true)"
  EXISTING_ADSENSE="$(grep -E '^ADSENSE_CLIENT=' "${ENV_FILE}" | tail -n1 | cut -d= -f2- || true)"
  EXISTING_VERIFY="$(grep -E '^GOOGLE_SITE_VERIFICATION=' "${ENV_FILE}" | tail -n1 | cut -d= -f2- || true)"
  EXISTING_YT_DLP_COOKIES="$(grep -E '^YT_DLP_COOKIES=' "${ENV_FILE}" | tail -n1 | cut -d= -f2- || true)"
  EXISTING_BOXLAND_KEYS="$(grep -E '^BOXLAND_API_KEYS=' "${ENV_FILE}" | tail -n1 | cut -d= -f2- || true)"
fi

DEFAULT_DOMAIN=""
if [[ -n "${DOMAIN:-}" ]]; then
  DEFAULT_DOMAIN="${DOMAIN}"
elif [[ "${EXISTING_ORIGIN}" == https://* ]]; then
  DEFAULT_DOMAIN="${EXISTING_ORIGIN#https://}"
fi

# ---------------------------------------------------------------------------
# Prompts (skipped when stdin is not a terminal or NONINTERACTIVE=1)
# ---------------------------------------------------------------------------
if [[ -t 0 && -z "${NONINTERACTIVE:-}" ]]; then
  printf '\n%b\n' "${BLUE}FastMediaDL VPS setup${NC}"
  printf "A domain with a DNS A record pointing at this server enables free HTTPS.\n"
  printf "Leave the domain blank to serve plain HTTP on the server IP.\n\n"

  read -r -p "Domain (e.g. fastmediadl.example.com) [${DEFAULT_DOMAIN}]: " INPUT_DOMAIN
  DOMAIN="${INPUT_DOMAIN:-${DEFAULT_DOMAIN}}"

  read -r -p "Let's Encrypt email [admin@${DOMAIN:-example.com}]: " INPUT_LE_EMAIL
  LETSENCRYPT_EMAIL="${INPUT_LE_EMAIL:-${LETSENCRYPT_EMAIL:-admin@${DOMAIN:-example.com}}}"

  read -r -p "Public contact email [${EXISTING_CONTACT:-support@${DOMAIN:-example.com}}]: " INPUT_CONTACT
  CONTACT_EMAIL="${INPUT_CONTACT:-${EXISTING_CONTACT:-support@${DOMAIN:-example.com}}}"

  read -r -p "Google AdSense client ID (optional) [${EXISTING_ADSENSE}]: " INPUT_ADSENSE
  ADSENSE_CLIENT="${INPUT_ADSENSE:-${EXISTING_ADSENSE}}"

  read -r -p "Search Console verification token (optional) [${EXISTING_VERIFY}]: " INPUT_VERIFY
  GOOGLE_SITE_VERIFICATION="${INPUT_VERIFY:-${EXISTING_VERIFY}}"
else
  DOMAIN="${DOMAIN:-${DEFAULT_DOMAIN}}"
  LETSENCRYPT_EMAIL="${LETSENCRYPT_EMAIL:-}"
  CONTACT_EMAIL="${CONTACT_EMAIL:-${EXISTING_CONTACT:-support@${DOMAIN:-example.com}}}"
  ADSENSE_CLIENT="${ADSENSE_CLIENT:-${EXISTING_ADSENSE}}"
  GOOGLE_SITE_VERIFICATION="${GOOGLE_SITE_VERIFICATION:-${EXISTING_VERIFY}}"
fi

# Normalise the domain and validate it.
DOMAIN="${DOMAIN#http://}"
DOMAIN="${DOMAIN#https://}"
DOMAIN="${DOMAIN%/}"
DOMAIN="$(printf '%s' "${DOMAIN}" | tr '[:upper:]' '[:lower:]')"
if [[ -n "${DOMAIN}" ]] && ! [[ "${DOMAIN}" =~ ^[A-Za-z0-9.-]+$ ]]; then
  die "Invalid domain: ${DOMAIN}"
fi

if [[ -n "${DOMAIN}" ]]; then
  ORIGIN="https://${DOMAIN}"
  LETSENCRYPT_EMAIL="${LETSENCRYPT_EMAIL:-admin@${DOMAIN}}"
else
  SERVER_IP="$(curl -4 -fsS --max-time 5 https://ifconfig.me 2>/dev/null \
    || ip -4 route get 1.1.1.1 2>/dev/null | awk '{print $7; exit}' \
    || hostname -I | awk '{print $1}')"
  [[ -n "${SERVER_IP}" ]] || die "Could not detect the server IP. Set DOMAIN or PUBLIC_ORIGIN and retry."
  ORIGIN="http://${SERVER_IP}"
  warn "No domain supplied — the site will be served over plain HTTP at ${ORIGIN}."
fi

# Optional cookies file for yt-dlp (Instagram/Facebook often need a login).
YT_DLP_COOKIES="${YT_DLP_COOKIES:-${EXISTING_YT_DLP_COOKIES}}"

# ---------------------------------------------------------------------------
# Packages
# ---------------------------------------------------------------------------
log "Installing system packages…"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends \
  curl ca-certificates gnupg lsb-release rsync ufw ffmpeg \
  nginx certbot python3-certbot-nginx python3 python3-venv python3-pip

NODE_MAJOR="$(node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1 || true)"
if [[ -z "${NODE_MAJOR}" || "${NODE_MAJOR}" -lt 24 ]]; then
  log "Installing Node.js 24 LTS…"
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
fi
ok "Node.js $(node -v) available"

# ---------------------------------------------------------------------------
# yt-dlp + gallery-dl resolvers (+ ffmpeg for audio)
# ---------------------------------------------------------------------------
# yt-dlp resolves VK and is the final fallback for Instagram, TikTok,
# Pinterest, Facebook, Vimeo, Dailymotion, Threads, X and RedNote. gallery-dl
# is the OmniDL backend for Pinterest and Instagram (with the platform
# cookies). Vimeo and Dailymotion use their own APIs first; X uses fxtwitter
# first and RedNote uses DotPlays first. ffmpeg (installed above) muxes
# video-only + audio-only streams so saved videos have sound. Install the
# self-contained official yt-dlp binary (no Python needed) for the machine's
# architecture. Re-running refreshes these binaries too.
YT_DLP_BIN="/usr/local/bin/yt-dlp"
case "$(uname -m)" in
  x86_64|amd64) YT_DLP_ASSET="yt-dlp_linux" ;;
  aarch64|arm64) YT_DLP_ASSET="yt-dlp_linux_aarch64" ;;
  armv7l|armv7) YT_DLP_ASSET="yt-dlp_linux_armv7l" ;;
  *) YT_DLP_ASSET="" ;;
esac

if [[ -n "${YT_DLP_ASSET}" ]]; then
  log "Installing yt-dlp (${YT_DLP_ASSET})…"
  if curl -fsSL --retry 2 --max-time 120 \
    "https://github.com/yt-dlp/yt-dlp/releases/latest/download/${YT_DLP_ASSET}" \
    -o "${YT_DLP_BIN}.download"; then
    chmod 755 "${YT_DLP_BIN}.download"
    mv -f "${YT_DLP_BIN}.download" "${YT_DLP_BIN}"
    ok "$("${YT_DLP_BIN}" --version 2>/dev/null || echo 'yt-dlp') installed"
  else
    rm -f "${YT_DLP_BIN}.download"
    warn "Could not download yt-dlp. VK and the yt-dlp fallbacks for Vimeo, Dailymotion, Threads, X and RedNote are unavailable until it is installed; the primary resolvers still work."
  fi
else
  warn "No official yt-dlp binary for $(uname -m). Install yt-dlp manually or set YT_DLP_PATH."
fi

# gallery-dl powers the OmniDL Pinterest backend. It is optional: when the
# install fails, Pinterest uses the built-in page/CDN scraper, Boxland and
# yt-dlp instead.
GALLERY_DL_BIN="/usr/local/bin/gallery-dl"
if [[ -x "${GALLERY_DL_BIN}" ]]; then
  ok "gallery-dl $("${GALLERY_DL_BIN}" --version 2>/dev/null || echo 'installed') available"
else
  log "Installing gallery-dl (OmniDL Pinterest backend)…"
  if python3 -m venv /opt/gallery-dl \
    && /opt/gallery-dl/bin/pip install --quiet --upgrade pip gallery-dl; then
    ln -sf /opt/gallery-dl/bin/gallery-dl "${GALLERY_DL_BIN}"
    ok "gallery-dl $("${GALLERY_DL_BIN}" --version 2>/dev/null || echo 'installed') installed"
  else
    warn "Could not install gallery-dl. Pinterest will use the built-in page scraper, then Boxland and yt-dlp."
  fi
fi

# ---------------------------------------------------------------------------
# Application user and files
# ---------------------------------------------------------------------------
log "Creating the ${APP_NAME} service user…"
if ! getent group "${APP_NAME}" >/dev/null 2>&1; then
  groupadd --system "${APP_NAME}"
fi
if ! id -u "${APP_NAME}" >/dev/null 2>&1; then
  useradd --system --gid "${APP_NAME}" --home "${APP_DIR}" --shell /usr/sbin/nologin "${APP_NAME}"
fi

# ---------------------------------------------------------------------------
# Upgrade: stop the running app FIRST so its port is free and no process is
# executing files that are about to be replaced. (Re-running the installer
# while the old instance holds the port previously failed with
# "address already in use" and left the old version running.)
# ---------------------------------------------------------------------------
FASTMDL_WAS_ACTIVE=0
if systemctl cat fastmediadl >/dev/null 2>&1; then
  if systemctl is-active --quiet fastmediadl; then
    FASTMDL_WAS_ACTIVE=1
    log "Existing FastMediaDL service detected — stopping it for the upgrade…"
    systemctl stop fastmediadl || true
  fi
fi

port_is_free() {
  if ! command -v ss >/dev/null 2>&1; then
    return 0
  fi
  ! ss -ltn 2>/dev/null | grep -qE "[:.]${APP_PORT}[[:space:]]"
}

for _ in $(seq 1 15); do
  if port_is_free; then
    break
  fi
  sleep 1
done

if ! port_is_free; then
  LEFTOVER_PID="$(ss -ltnp 2>/dev/null | grep -E "[:.]${APP_PORT}[[:space:]]" | grep -oE 'pid=[0-9]+' | head -n1 | cut -d= -f2 || true)"
  if [[ -n "${LEFTOVER_PID}" ]] && grep -q "${APP_DIR}/server.js" "/proc/${LEFTOVER_PID}/cmdline" 2>/dev/null; then
    warn "Stopping leftover FastMediaDL process (PID ${LEFTOVER_PID}) holding port ${APP_PORT}…"
    kill "${LEFTOVER_PID}" 2>/dev/null || true
    for _ in $(seq 1 10); do
      if port_is_free; then
        break
      fi
      sleep 1
    done
  fi
fi

if ! port_is_free; then
  warn "Port ${APP_PORT} is still in use:"
  ss -ltnp 2>/dev/null | grep -E "[:.]${APP_PORT}[[:space:]]" >&2 || true
  die "Port ${APP_PORT} is busy. Stop the process shown above and re-run this installer."
fi

if [[ "${FASTMDL_WAS_ACTIVE}" == "1" ]]; then
  ok "Previous FastMediaDL instance stopped; port ${APP_PORT} is free."
fi

# Back up server-side cookie files so the rsync below never overwrites or
# deletes them (they may be newer than the ones in the uploaded folder).
COOKIE_BACKUP_DIR="$(mktemp -d)"
for cookie_file in instagram-cookies.txt threads-cookies.txt; do
  if [[ -f "${APP_DIR}/${cookie_file}" ]]; then
    cp -a "${APP_DIR}/${cookie_file}" "${COOKIE_BACKUP_DIR}/${cookie_file}"
  fi
done

log "Copying the application to ${APP_DIR}…"
mkdir -p "${APP_DIR}"
rsync -a --delete \
  --exclude 'tools' \
  --exclude 'test' \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude 'install-vps.sh' \
  --exclude 'start.cmd' \
  --exclude '.env' \
  --exclude 'admin-settings.json' \
  --exclude 'admin-settings.json.tmp-*' \
  --exclude 'blog-posts.json' \
  --exclude 'blog-posts.json.tmp-*' \
  --exclude 'cookies' \
  --exclude '*.zip' \
  --exclude '*.log' \
  ./ "${APP_DIR}/"

# Restore the server's own cookie files (they win over the uploaded copies).
for cookie_file in instagram-cookies.txt threads-cookies.txt; do
  if [[ -f "${COOKIE_BACKUP_DIR}/${cookie_file}" ]]; then
    cp -a "${COOKIE_BACKUP_DIR}/${cookie_file}" "${APP_DIR}/${cookie_file}"
    log "Preserved existing ${cookie_file}."
  fi
done
rm -rf "${COOKIE_BACKUP_DIR}"

chown -R "${APP_NAME}:${APP_NAME}" "${APP_DIR}"
chmod -R u=rwX,go=rX "${APP_DIR}"
# Platform cookies are credentials: keep them owner-only. The server watches
# these files and reloads them automatically when they are replaced. Uploaded
# multi-account cookie files live in cookies/<platform>/ (rsync-excluded, so
# upgrades never touch them) and get the same treatment.
for cookie_file in instagram-cookies.txt threads-cookies.txt; do
  if [[ -f "${APP_DIR}/${cookie_file}" ]]; then
    chmod 600 "${APP_DIR}/${cookie_file}"
    log "${cookie_file} found in the app folder; restricted to the service user (chmod 600)."
  fi
done
if [[ -d "${APP_DIR}/cookies" ]]; then
  chmod 600 "${APP_DIR}"/cookies/*/*.txt 2>/dev/null || true
fi
# Panel-saved settings hold API keys and admin credentials; keep them owner-only.
if [[ -f "${APP_DIR}/admin-settings.json" ]]; then
  chmod 600 "${APP_DIR}/admin-settings.json"
fi

# ---------------------------------------------------------------------------
# Environment file (kept outside the app directory)
# ---------------------------------------------------------------------------
log "Writing ${ENV_FILE}…"
mkdir -p "${CONF_DIR}"
# Managed keys are rewritten from the prompts/flags above. Every other
# KEY=value already in the env file (BOXLAND_API_KEYS, VIMEO_*, THREADS_*,
# INSTAGRAM_COOKIES, custom keys, ...) is carried over untouched, so an
# upgrade never wipes server-side configuration.
MANAGED_ENV_KEYS="NODE_ENV|HOST|PORT|TRUST_PROXY|PUBLIC_ORIGIN|CONTACT_EMAIL|ADSENSE_CLIENT|GOOGLE_SITE_VERIFICATION|YT_DLP_PATH|YT_DLP_TIMEOUT_MS|BOXLAND_API_KEYS|YT_DLP_COOKIES"
EXISTING_ENV_PRESERVED=""
if [[ -f "${ENV_FILE}" ]]; then
  EXISTING_ENV_PRESERVED="$(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "${ENV_FILE}" | grep -Ev "^(${MANAGED_ENV_KEYS})=" || true)"
fi
{
  cat <<EOF
NODE_ENV=production
HOST=127.0.0.1
PORT=${APP_PORT}
TRUST_PROXY=1
PUBLIC_ORIGIN=${ORIGIN}
CONTACT_EMAIL=${CONTACT_EMAIL}
ADSENSE_CLIENT=${ADSENSE_CLIENT}
GOOGLE_SITE_VERIFICATION=${GOOGLE_SITE_VERIFICATION}
YT_DLP_PATH=${YT_DLP_BIN}
# Instagram / fallback extraction can take 20-45s; keep the app's 60s default.
YT_DLP_TIMEOUT_MS=60000
EOF
  if [[ -n "${BOXLAND_API_KEYS:-${EXISTING_BOXLAND_KEYS}}" ]]; then
    printf 'BOXLAND_API_KEYS=%s\n' "${BOXLAND_API_KEYS:-${EXISTING_BOXLAND_KEYS}}"
  else
    printf '# BOXLAND_API_KEYS=key1,key2\n'
  fi
  if [[ -n "${YT_DLP_COOKIES}" ]]; then
    printf 'YT_DLP_COOKIES=%s\n' "${YT_DLP_COOKIES}"
  fi
  if [[ -n "${EXISTING_ENV_PRESERVED}" ]]; then
    printf '# --- preserved from previous install ---\n%s\n' "${EXISTING_ENV_PRESERVED}"
  fi
} > "${ENV_FILE}.new"
chmod 600 "${ENV_FILE}.new"
mv -f "${ENV_FILE}.new" "${ENV_FILE}"
chown root:root "${ENV_FILE}"

# ---------------------------------------------------------------------------
# systemd service
# ---------------------------------------------------------------------------
log "Creating the systemd service…"
NODE_BIN="$(command -v node)"
cat > "${SERVICE_FILE}" <<EOF
[Unit]
Description=FastMediaDL media downloader
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${APP_NAME}
Group=${APP_NAME}
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_BIN} ${APP_DIR}/server.js
Restart=always
RestartSec=3
SyslogIdentifier=fastmediadl
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF

# ---------------------------------------------------------------------------
# Nginx reverse proxy
# ---------------------------------------------------------------------------
log "Configuring Nginx…"
if [[ -n "${DOMAIN}" ]]; then
  SERVER_NAME="${DOMAIN}"
else
  SERVER_NAME="_"
fi

cat > "${NGINX_SITE}" <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name ${SERVER_NAME};

    client_max_body_size 1m;

    location / {
        proxy_pass http://127.0.0.1:${APP_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Host \$host;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }
}
EOF

ln -sf "${NGINX_SITE}" /etc/nginx/sites-enabled/fastmediadl
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable --now nginx
systemctl reload nginx

# ---------------------------------------------------------------------------
# Start the app (restart picks up the just-updated files on upgrades)
# ---------------------------------------------------------------------------
log "Starting FastMediaDL…"
systemctl daemon-reload
systemctl enable fastmediadl >/dev/null 2>&1 || true
systemctl restart fastmediadl

HEALTH_OK=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${APP_PORT}/api/health" >/dev/null 2>&1; then
    HEALTH_OK=1
    break
  fi
  sleep 1
done

if [[ "${HEALTH_OK}" != "1" ]]; then
  journalctl -u fastmediadl -n 40 --no-pager || true
  die "FastMediaDL failed to start. Check the log above."
fi
ok "FastMediaDL is healthy on 127.0.0.1:${APP_PORT}"

# ---------------------------------------------------------------------------
# Firewall (before Certbot so HTTP-01 validation can reach Nginx)
# ---------------------------------------------------------------------------
if is_oracle_cloud; then
  log "Oracle Cloud detected — configuring the OCI iptables firewall…"

  # OCI's Ubuntu images use raw iptables + netfilter-persistent. UFW conflicts
  # with the default REJECT rule, so disable it if a previous run enabled it.
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi '^Status: active'; then
    warn "UFW is active; disabling it to avoid conflicting with OCI's iptables rules."
    ufw --force disable >/dev/null 2>&1 || true
  fi

  if command -v iptables >/dev/null 2>&1; then
    for port in 80 443; do
      if ! iptables -C INPUT -p tcp -m state --state NEW --dport "${port}" -j ACCEPT 2>/dev/null; then
        iptables -I INPUT 1 -p tcp -m state --state NEW --dport "${port}" -j ACCEPT \
          || warn "Could not add the IPv4 rule for TCP ${port}."
      fi
      if command -v ip6tables >/dev/null 2>&1; then
        if ! ip6tables -C INPUT -p tcp -m state --state NEW --dport "${port}" -j ACCEPT 2>/dev/null; then
          ip6tables -I INPUT 1 -p tcp -m state --state NEW --dport "${port}" -j ACCEPT 2>/dev/null || true
        fi
      fi
    done

    if command -v netfilter-persistent >/dev/null 2>&1; then
      netfilter-persistent save >/dev/null 2>&1 || warn "Could not save the iptables rules."
      systemctl enable netfilter-persistent >/dev/null 2>&1 || true
    else
      warn "netfilter-persistent is missing; install iptables-persistent so the rules survive a reboot."
    fi
  else
    warn "iptables was not found; open TCP 80 and 443 manually."
  fi

  warn "In the Oracle Cloud console, add ingress rules for TCP 80 and 443 to the VCN Security List or NSG."
else
  if command -v ufw >/dev/null 2>&1; then
    log "Configuring UFW…"
    warn "UFW will allow OpenSSH (port 22) and Nginx. If your SSH runs on another port, press Ctrl+C now."
    sleep 3
    ufw allow OpenSSH >/dev/null 2>&1 || true
    ufw allow 'Nginx Full' >/dev/null 2>&1 || true
    ufw --force enable >/dev/null 2>&1 || true
  fi
fi

# ---------------------------------------------------------------------------
# HTTPS
# ---------------------------------------------------------------------------
if [[ -n "${DOMAIN}" ]]; then
  log "Requesting a Let's Encrypt certificate for ${DOMAIN}…"
  if [[ -n "${LETSENCRYPT_EMAIL}" ]]; then
    CERTBOT_ARGS=(--nginx -d "${DOMAIN}" --non-interactive --agree-tos --redirect -m "${LETSENCRYPT_EMAIL}")
  else
    CERTBOT_ARGS=(--nginx -d "${DOMAIN}" --non-interactive --agree-tos --redirect --register-unsafely-without-email)
  fi

  if certbot "${CERTBOT_ARGS[@]}"; then
    ok "HTTPS enabled"
  else
    warn "Certbot could not issue a certificate yet."
    warn "Point the DNS A record for ${DOMAIN} at this server, then run:"
    warn "  sudo certbot --nginx -d ${DOMAIN}"
  fi
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
if [[ "${FASTMDL_WAS_ACTIVE}" == "1" ]]; then
  printf '\n%b\n\n' "${GREEN}FastMediaDL has been updated.${NC}"
else
  printf '\n%b\n\n' "${GREEN}FastMediaDL is installed.${NC}"
fi
printf "  URL:       %s\n" "${ORIGIN}"
printf "  Service:   systemctl status fastmediadl\n"
printf "  Logs:      journalctl -u fastmediadl -f\n"
printf "  Config:    %s\n" "${ENV_FILE}"
printf "  App files: %s\n\n" "${APP_DIR}"

cat <<'EOF'
Next steps:
  1. Point your domain's DNS A/AAAA records at this server.
  2. Set ADSENSE_CLIENT and GOOGLE_SITE_VERIFICATION in the config file if needed:
       sudo nano /etc/fastmediadl/fastmediadl.env
       sudo systemctl restart fastmediadl
  3. Open the admin panel at https://your-domain/ui — first enter the
     4-digit PIN (default 7869), then the admin username/password (defaults
     Umarfarooq / see .env.example). Change them immediately in the panel
     config file:
       sudo nano /etc/fastmediadl/fastmediadl.env   # ADMIN_PIN / ADMIN_USERNAME / ADMIN_PASSWORD
       sudo systemctl restart fastmediadl
     From the panel you can update API keys, Cobalt endpoints (multiple
     public/self-hosted instances), tikwm, DotPlays (base URL, cookie,
     User-Agent, timeout), Boxland, ads.txt, IP block/allow lists and the
     other settings without editing files.
  4. Submit https://your-domain/sitemap.xml in Google Search Console.
  5. Check /robots.txt, /ads.txt and /sitemap.xml in a browser.
  6. Every platform races Cobalt (multiple public instances by default, plus
     any self-hosted endpoints you add in the admin panel) alongside its
     existing resolvers; TikTok also races tikwm, and TikTok, Instagram,
     Facebook, Pinterest and Threads also race DotPlays (embedded, no extra
     service). X resolves through fxtwitter first, then DotPlays/cobalt/yt-dlp;
     RedNote resolves through DotPlays first, then cobalt/yt-dlp. First usable
     result wins.
     Instagram and Threads use the OmniDL backend first (gallery-dl, then
     yt-dlp, with instagram-cookies.txt / threads-cookies.txt). If OmniDL
     fails, Instagram falls through to Boxland (set BOXLAND_API_KEYS in the
     config file, up to 3 keys per account; add more keys and every request
     rotates to the next key) and Threads to the free public API, then
     yt-dlp. TikTok and Facebook use Boxland first, then yt-dlp. Pinterest
     uses the OmniDL gallery-dl backend first, then the built-in page
     scraper, then Boxland, then yt-dlp. Vimeo and Dailymotion use their own
     APIs first, then yt-dlp. VK uses its player-page scraper and yt-dlp.
     Videos that come back
     without audio are merged with their audio track through ffmpeg
     automatically. On a cloud VPS, TikTok/Instagram may still block the
     server IP. If they do, export cookies from a logged-in browser (a full
     cookies.txt export is fine) and save it as instagram-cookies.txt and/or
     threads-cookies.txt in the app folder:
       sudo cp cookies.txt /opt/fastmediadl/instagram-cookies.txt
       sudo chown fastmediadl:fastmediadl /opt/fastmediadl/instagram-cookies.txt
       sudo chmod 600 /opt/fastmediadl/instagram-cookies.txt
     The server watches both files and reloads them automatically — no
     restart needed. Keep the cookies files at chmod 600 and replace them
     when they expire.
EOF

if is_oracle_cloud; then
  printf '\n%bOracle Cloud:%b also add ingress rules for TCP 80 and 443 in the\n' "${YELLOW}" "${NC}"
  printf 'VCN Security List (or the instance NSG). The host firewall is already configured.\n'
fi

if [[ -n "${DOMAIN}" ]]; then
  printf "\nThen open: https://%s\n\n" "${DOMAIN}"
else
  printf "\nThen open: %s\n\n" "${ORIGIN}"
fi
