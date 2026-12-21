# FastMediaDL

A small, self-hosted media downloader built with plain Node.js and vanilla
HTML/CSS/JS — no frameworks, no npm dependencies, no build step.

- **Home** (`/`) — all-platform hub: paste a link from any supported platform
  and it is detected and resolved automatically.
- **TikTok** (`/tiktok`) — MP4s raced in parallel through Boxland, tikwm and
  cobalt (first usable result wins), with yt-dlp as fallback.
- **TikTok MP3** (`/tiktok-mp3`) — dedicated audio-first page: converts the
  sound of TikTok videos and photo slideshows to a real 192 kbps MP3 with
  ffmpeg. The MP3 button is also available on `/tiktok` and the hub.
- **Pinterest** (`/pinterest`) - pin videos and images through the OmniDL
  backend (gallery-dl) first, then a direct Pinterest page/CDN scrape, then
  Boxland, then yt-dlp.
- **Facebook** (`/facebook`) — public videos and reels through Boxland first,
  with yt-dlp as fallback.
- **Threads** (`/threads`) — public videos, photos and carousel posts:
  share links are expanded with Threads cookies, then resolved through the
  free public API first, then OmniDL/yt-dlp.
- **Instagram** (`/instagram`) — public reels, videos, photos and carousels
  through the OmniDL backend first (with Instagram cookies), then Boxland,
  then yt-dlp + ffmpeg.
- **VK** (`/vk`) — public VK and VK Video links through yt-dlp.
- **Vimeo** (`/vimeo`) — public and unlisted Vimeo videos through Vimeo's own
  API first, with yt-dlp as fallback.
- **Dailymotion** (`/dailymotion`) — public Dailymotion and dai.ly videos
  through Dailymotion's own player-metadata API + HLS media route first, with
  yt-dlp as fallback.
- **X (Twitter)** (`/x`) — public X and Twitter posts: videos, GIFs and photo
  galleries. fxtwitter supplies metadata and every media rendition first, raced
  with DotPlays, cobalt and yt-dlp; `t.co` short links are expanded
  automatically.
- **RedNote / Xiaohongshu** (`/rednote`) — public RedNote notes (video, MP3
  audio and photo galleries) through DotPlays first, with cobalt and yt-dlp as
  fallbacks; `xhslink.com` / `xhslink.cn` share links are expanded
  server-side.

![FastMediaDL](public/logo-512.png)

## Features

- One downloader UI for TikTok, Pinterest, Facebook, Threads, Instagram, VK,
  Vimeo, Dailymotion, X and RedNote
- Instagram through the [OmniDL](https://github.com/DzarelDeveloper/OmniDL)
  backend first (gallery-dl, then yt-dlp) using auto-updated platform cookie
  files (`instagram-cookies.txt` / `threads-cookies.txt`): replacing a cookie
  file on the server is picked up without a restart. If OmniDL fails,
  Instagram falls through to Boxland, then yt-dlp + ffmpeg
- TikTok and Facebook resolution through the
  [Boxland](https://boxland.app/video-downloader-api) API with round-robin key
  rotation and ordered endpoint failover, then yt-dlp + ffmpeg as the fallback
- **Cobalt + tikwm racers**: every supported platform also races cobalt
  (multiple editable instances, tunnel-first, per-instance cooldown, link
  refusal memo) alongside its existing resolver chain, and TikTok additionally
  races tikwm (HD/no-watermark video, photo carousels, music). The first
  usable result wins and the other racers are aborted. Cobalt endpoints, API
  key, timeout and tikwm toggle/URL are editable live in `/ui`
- Any video that comes back without audio is automatically merged with its
  audio track through ffmpeg instead of being served mute
- Real MP3 conversion for TikTok results: ffmpeg transcodes the audio stream
  (or extracts the soundtrack of a muxed video) to a 192 kbps MP3 on the
  server for both Boxland and yt-dlp results. The `/tiktok-mp3` page promotes
  the MP3 button to the primary action
- Pinterest through the [OmniDL](https://github.com/DzarelDeveloper/OmniDL)
  backend (gallery-dl), then a direct pin page/CDN scrape, then Boxland, then
  yt-dlp + ffmpeg
- Threads video, photo and carousel posts: share links expanded with Threads
  cookies, then the free public API, then OmniDL/yt-dlp as fallbacks
- Vimeo through its own API (progressive MP4 files) first, then yt-dlp +
  ffmpeg; Dailymotion through its own player-metadata/HLS API first, then an
  optional partner downloads endpoint, then yt-dlp + ffmpeg
- X posts through fxtwitter first (post text, author, stats, cover, highest MP4
  rendition, photos and GIFs) with a short head start, then DotPlays / cobalt /
  yt-dlp; RedNote notes through DotPlays first (MP4 + MP3, photo galleries),
  then cobalt and yt-dlp. `t.co` and `xhslink` short links are expanded safely
- VK through yt-dlp + ffmpeg only
- No account required; optional cookies are only used by yt-dlp
- No browser extension, build step, or npm install required
- Responsive phone/tablet layouts, large tap targets, and in-flow media previews
- Range requests pass through, so video previews can seek
- In-memory rate limiting, strict security headers, and a host allow-listed
  media proxy (not an open proxy)
- SEO-ready pages: unique titles and descriptions, keywords, canonical URLs,
  hreflang, Open Graph/Twitter cards, JSON-LD (Organization, WebSite,
  WebApplication, FAQPage, BreadcrumbList), an image sitemap, robots.txt and
  ADS.txt
- Keyword-rich “about this tool” copy and internal links between all ten tools
- Cookie notice with Google Consent Mode v2 defaults
- One-click Ubuntu/Debian VPS installer (Node.js + yt-dlp + ffmpeg + Nginx +
  Let's Encrypt)
- Docker image (non-root, healthcheck, read-only friendly) and Compose file
- Mobile share links just work: Instagram, TikTok and Facebook links copied
  straight from the apps are normalized (tracking parameters such as `cnvx`,
  `igsh`, `utm_*`, `share_id` and `mibextid` removed, essential IDs such as
  Facebook's `v` preserved), the platform and media type are detected from the
  validated hostname, and short links (`vm.tiktok.com`, `vt.tiktok.com`,
  `fb.watch`, `tiktok.com/t/`, `facebook.com/share/`, `instagram.com/share/`)
  are expanded automatically — no manual link cleaning needed
- Responses carry both the existing frontend shape and a unified v1 contract
  (`success`, `platform`, `mediaType`, `originalUrl`, `normalizedUrl`,
  `metadata`, `media[]`)

## Run locally

### Windows (bundled Node.js)

Double-click **`start.cmd`**. It uses the portable Node.js in `tools\node`,
starts the server, and opens <http://localhost:3000>. The other pages are at
<http://localhost:3000/tiktok>, <http://localhost:3000/tiktok-mp3>,
<http://localhost:3000/pinterest>, <http://localhost:3000/facebook>,
<http://localhost:3000/threads>, <http://localhost:3000/instagram>,
<http://localhost:3000/vk>, <http://localhost:3000/vimeo>,
<http://localhost:3000/dailymotion>, <http://localhost:3000/x> and
<http://localhost:3000/rednote>.

### Any OS with Node 24+

```bash
npm start
# or
node server.js
```

Press `Ctrl+C` to stop the server. The default bind address is
`127.0.0.1:3000`.

The Windows launcher auto-detects `tools\yt-dlp.exe`. On other systems install
yt-dlp from <https://github.com/yt-dlp/yt-dlp> or set `YT_DLP_PATH` to its
location, and install **ffmpeg** (or set `FFMPEG_PATH`). yt-dlp is required for
TikTok, Facebook and VK, and is the final fallback for Instagram, Pinterest,
Vimeo, Dailymotion, X, RedNote and Threads. Pinterest additionally uses gallery-dl (the
OmniDL backend) and a built-in page scraper, Vimeo and Dailymotion use their
own APIs, and X and RedNote resolve through fxtwitter/DotPlays, so they keep
working when yt-dlp is missing. Install gallery-dl with `pipx install gallery-dl`,
`uv tool install gallery-dl` or your package manager; it is auto-detected from
`tools\gallery-dl(.exe)` or `PATH` (or set `GALLERY_DL_PATH`). If a platform's
resolvers are all unavailable it returns a clear error instead of a fake
download.

### Tests

```bash
npm test
```

The suite uses the built-in `node:test` runner and fixtures — no network access
is required. It covers URL parsing and normalization, Boxland/Threads response
mapping, gallery-dl row parsing, Pinterest page/JSON-LD parsing, the yt-dlp
response mapper, media host allow-lists, the unified response contract, and the
HTTP surface.

## Configuration

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` inside Docker or on a VPS |
| `OPEN_BROWSER` | unset | Set to `1` to open the browser automatically |
| `TRUST_PROXY` | auto | Set to `1` behind a reverse proxy so rate limiting uses `X-Forwarded-For`. Auto-enabled on Koyeb (`KOYEB_*` env vars); set `0` to force it off |
| `YT_DLP_PATH` | `yt-dlp` | Path to the yt-dlp binary. Required for VK; automatic fallback for Instagram, TikTok, Pinterest, Facebook, Vimeo, Dailymotion, X, RedNote and Threads. Set to an empty string to disable all yt-dlp resolution. Vimeo, Dailymotion, X and RedNote still resolve through their own providers without it |
| `VIMEO_ACCESS_TOKEN` / `VIMEO_CLIENT_ID` + `VIMEO_CLIENT_SECRET` / `VIMEO_CLIENT_BASIC` | unset | Optional operator Vimeo credentials replacing the bundled public API client. Server-side only |
| `VIMEO_API_TIMEOUT_MS` | `20000` | Timeout for Vimeo token + video API calls (5–60 s) |
| `DAILYMOTION_ACCESS_TOKEN` / `DAILYMOTION_CLIENT_ID` + `DAILYMOTION_CLIENT_SECRET` | unset | Optional Dailymotion partner credentials enabling the official downloads endpoint. Server-side only |
| `DAILYMOTION_API_TIMEOUT_MS` | `20000` | Timeout for Dailymotion metadata/partner API calls (5–60 s) |
| `OMNIDL_ENABLED` | enabled | Set to `0`/`false` to skip the OmniDL backend stage (Instagram/Threads then start at their API systems; Pinterest starts at the page scraper) |
| `INSTAGRAM_COOKIES` | `instagram-cookies.txt` | Path to the Instagram Netscape cookies file. Auto-reloaded when replaced (see `COOKIES_AUTO_UPDATE`); a full browser export is filtered to Instagram domains automatically |
| `THREADS_COOKIES` | `threads-cookies.txt` | Path to the Threads Netscape cookies file. Auto-reloaded when replaced; a full browser export is filtered to Threads/Instagram domains automatically |
| `COOKIES_AUTO_UPDATE` | enabled | Set to `0`/`false` to disable the cookie watcher (files are then only re-checked before OmniDL/yt-dlp runs) |
| `COOKIES_WATCH_INTERVAL_MS` | `30000` | How often the cookie watcher re-checks `instagram-cookies.txt` / `threads-cookies.txt` (5 s–10 min) |
| `COOKIES_UPLOAD_DIR` | `cookies/` (app root) | Directory holding cookie files uploaded from the admin panel, one subfolder per platform (`cookies/instagram`, `cookies/threads`). Multiple accounts per platform are picked at random per extraction. Falls back to the tmpfs on read-only filesystems (Docker) |
| `GALLERY_DL_PATH` | `gallery-dl` | Path to the gallery-dl binary. Pinterest and Instagram try it first (OmniDL's `galleryMetadata`), then yt-dlp runs inside the same OmniDL stage. Auto-detected from `tools/gallery-dl(.exe)` or `PATH`; missing gallery-dl is not fatal |
| `GALLERY_DL_ENABLED` | enabled | Set to `0`/`false` to skip gallery-dl (Pinterest then starts at the page scraper; Instagram/Threads still run the OmniDL yt-dlp stage) |
| `GALLERY_DL_TIMEOUT_MS` | `30000` | Maximum time for one gallery-dl Pinterest extraction (5–120 s) |
| `GALLERY_DL_MAX_CONCURRENT` | `2` | Maximum concurrent gallery-dl processes (1–8); extra requests go to the page scraper |
| `PINTEREST_PAGE_TIMEOUT_MS` | `15000` | Timeout for the direct Pinterest pin page fetch used by the built-in scraper (5–60 s) |
| `FFMPEG_PATH` | auto | Path to ffmpeg. Auto-detected from `tools/ffmpeg(.exe)` or `PATH`. Used to mux video-only + audio-only streams so downloads have sound |
| `YT_DLP_COOKIES` | unset | Legacy fallback Netscape cookies file for yt-dlp on platforms without their own snapshot (TikTok/Facebook/Pinterest). Instagram and Threads use `INSTAGRAM_COOKIES` / `THREADS_COOKIES` instead. Treat every cookies file as a credential: server-side only, excluded from git and Docker builds; the VPS installer restricts them to the service user (chmod 600). Refresh by replacing the file — the watcher reloads it without a restart |
| `YT_DLP_TIMEOUT_MS` | `60000` | Maximum time for one yt-dlp extraction (5-180 seconds; Instagram can take 20-45s) |
| `THREADS_YTDLP_TIMEOUT_MS` | `15000` | Tighter yt-dlp budget for the Threads fallback (5-60 seconds) |
| `YT_DLP_CACHE_TTL_MS` | `120000` | How long a successful yt-dlp result is cached in memory |
| `MEDIA_TIMEOUT_MS` | `600000` | Max time for a proxied media download (10 minutes) |
| `PUBLIC_ORIGIN` | request host / Koyeb domain | Canonical origin used in canonical links, Open Graph URLs, robots.txt, sitemap.xml, and consent config. Set this in production, e.g. `https://fastmediadl.example.com`. On Koyeb, `KOYEB_PUBLIC_DOMAIN` is used automatically when unset |
| `ADSENSE_CLIENT` | unset | Google AdSense client ID, e.g. `ca-pub-1234567890123456` or `pub-...`. Enables the AdSense script, meta tag, consent script, `ads.txt` line, and CSP entries |
| `GOOGLE_SITE_VERIFICATION` | unset | Search Console verification token(s), comma-separated. Injected as `<meta name="google-site-verification">` on every page |
| `CONTACT_EMAIL` | `support@fastmediadl.example` | Address shown on the contact, privacy, terms, and DMCA pages. Set a real mailbox before submitting to AdSense |
| `EXPAND_TIMEOUT_MS` | `8000` | Per-hop timeout (3–20 s) when expanding TikTok/Facebook/Instagram/Threads/X/RedNote short links |
| `RESOLVE_CACHE_TTL_MS` | `120000` | How long a **successful** resolution is cached in memory (0 disables). Failures are never cached |
| `BOXLAND_API_KEYS` | unset | Comma/newline-separated Boxland API keys for TikTok and Facebook (primary), Instagram (API stage after OmniDL) and the third Pinterest fallback. Each resolve starts with the next key (round-robin), then falls through the rest in order. `BOXLAND_API_KEY` is accepted as a single-key alias. Keys stay server-side and are never logged or sent to the browser |
| `BOXLAND_API_BASE_URLS` | `https://boxland.app/api/v1` | Comma-separated Boxland API bases (or full endpoint URLs, optionally with a `{url}` placeholder). All must be public HTTPS hosts. `BOXLAND_API_ENDPOINTS` is accepted as an alias. Each key is tried against each endpoint in order |
| `BOXLAND_TIMEOUT_MS` | `8000` | Per-attempt Boxland timeout (2–30 s) |
| `BOXLAND_TOTAL_TIMEOUT_MS` | `25000` | Total Boxland budget before yt-dlp takes over (5–60 s) |
| `BOXLAND_MAX_CONCURRENCY` | `2` | Maximum concurrent Boxland requests (1–8). Extra requests go straight to yt-dlp |
| `BOXLAND_DAILY_LIMIT_PER_KEY` | `100` | Resolver calls allowed per Boxland key per UTC day (1–100000). A key at its cap is skipped until the next day; if every key is capped, requests fall through to yt-dlp. Raise only for paid plans with a higher daily limit |
| `COBALT_ENABLED` | enabled | Set to `0`/`false` to skip the cobalt racer on every platform |
| `COBALT_API_URLS` | `https://co.otomir23.me/, https://cobaltapi.cjs.nz/` | Comma/space/newline-separated HTTPS cobalt endpoints (public or self-hosted, up to 10, deduplicated, no private/local hosts). Public instances are only asked for hosts in cobalt's service list; self-hosted endpoints are tried for every URL. Editable in `/ui` |
| `COBALT_API_KEY` | unset | Optional key sent as `Authorization: Api-Key <key>` to self-hosted cobalt instances. Server-side only, masked in `/ui` |
| `COBALT_TIMEOUT_MS` | `15000` | Per-request cobalt timeout (2–30 s). All eligible instances are queried concurrently and the first usable answer wins; Instagram always gets at least 15 s. Transient 429/5xx/network failures retry twice; a timeout does not |
| `TIKWM_ENABLED` | enabled | Set to `0`/`false` to skip the tikwm TikTok racer |
| `TIKWM_API_URL` | `https://www.tikwm.com/api/` | tikwm API endpoint (public HTTPS host) used for TikTok video, carousel and music resolution |
| `TIKWM_TIMEOUT_MS` | `8000` | Timeout for one tikwm API request (2–30 s) |
| `TIKTOK_TUNNEL_ATTEMPTS` | `3` | Staggered cobalt tunnel attempts for TikTok links (1–5; each extra attempt starts when the previous fails or after a 1.2 s hedge) |
| `DOTPLAYS_ENABLED` | enabled | Set to `0`/`false` to skip the DotPlays racer (TikTok, Instagram, Facebook, Pinterest, Threads, X, RedNote) |
| `DOTPLAYS_BASE_URL` | `https://www.dotplays.com` | DotPlays API root (HTTPS public host). The embedded extractor posts to `{base}/api/extract`; editable in `/ui` |
| `DOTPLAYS_COOKIE` | unset | Optional `Cookie` header for DotPlays (e.g. `connect.sid=…`). Server-side only, masked in `/ui` |
| `DOTPLAYS_USER_AGENT` | Chrome 120 UA | User-Agent sent to DotPlays; editable in `/ui` |
| `DOTPLAYS_TIMEOUT_MS` | `45000` | Timeout for one DotPlays extract request (5–90 s) |
| `PARALLEL_RACING_ENABLED` | enabled | Set to `0`/`false` to stop concurrent racing: each platform's providers run one at a time in order instead (Pinterest still prefers videos over photos) |
| `YT_DLP_ENABLED` | enabled | Set to `0`/`false` to turn yt-dlp off everywhere (resolution and token downloads). Editable in `/ui` |
| `PROVIDER_ACCESS` | all enabled | Optional JSON matrix to disable providers per platform, e.g. `{"tiktok":{"cobalt":false}}`. Easier to edit with the checkbox matrix in `/ui` |
| `PLATFORM_PARALLEL` | all enabled | Optional JSON map to stop parallel racing for specific platforms, e.g. `{"tiktok":false}`; those platforms run their remaining providers sequentially. Also a column in the `/ui` provider matrix |
| `THREADS_API_ENABLED` | enabled | Set to `0`/`false` to skip the free public Threads API (runs after the OmniDL stage, before yt-dlp) |
| `THREADS_API_URL` | `https://backend1.tioo.eu.org/threads` | Public Threads resolver endpoint (HTTPS, public host; may contain `{url}`). No key is required |
| `BTCH_API_ENABLED` / `BTCH_API_BASE_URL` / `BTCH_API_TIMEOUT_MS` | enabled / `https://backend1.tioo.eu.org` / `12000` | Free keyless btch-downloader API (`/igdl`, `/fbdown`, `/pinterest`) racing OmniDL for Instagram/Facebook/Pinterest — first usable (video-priority for Pinterest) result wins, loser aborted. Editable in the admin panel |
| `ADMIN_PIN` | `7869` | 4-digit PIN asked first at `/ui`. Change it in production |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `Umarfarooq` / built-in default | Admin panel login after the PIN. Change both in production |
| `ADMIN_SECRET` | random per boot | HMAC secret for admin session tokens. Set a stable value to keep sessions across restarts |
| `ADMIN_SETTINGS_PATH` | `admin-settings.json` (app root) | Where panel-saved settings persist. In Docker (read-only filesystem) saves fall back to the tmpfs and are lost on restart unless you mount a volume |
| `BLOG_DATA_PATH` | `blog-posts.json` (app root) | Where blog posts written in the `/ui` blog editor persist. Until this file exists, the eight starter guides in `blog-seed.json` are served; the first save creates the file and it then replaces the seed. Point it at a writable volume on read-only containers (the bundled compose file uses `/app/data/blog-posts.json`) |
| `THREADS_API_TIMEOUT_MS` | `12000` | Timeout for the public Threads API (3–30 s) |
| `YT_DLP_TEMP_DIR` | system temp | Directory for merged video+audio scratch files. They are streamed and deleted immediately |
| `MERGE_TEMP_MAX_AGE_MS` | `120000` | Age before the periodic sweeper removes a leftover merge temp file (2 minutes by default; 30 s–1 h). Files are also deleted immediately when the client disconnects, all leftovers are cleared at startup, and the temp dir is emptied on shutdown |
| `MERGE_SWEEP_INTERVAL_MS` | `30000` | How often the temp-file sweeper runs (5 s–5 min), so leftovers are deleted within about 30 s of passing the max age even without new requests |

See [`.env.example`](.env.example) for every variable with placeholders.
Boxland keys are read server-side only, are never sent to the browser, and are
redacted from logs (failover logs identify a key by index). The Boxland free
tier is 100 requests/day and 20 requests/minute per key, with up to 3 keys per
account; create keys at <https://boxland.app/register?redirect=%2Fdevelopers>.
Threads uses a third-party free API with no key; it can be disabled or replaced
with another HTTPS endpoint via `THREADS_API_URL`.

Example:

```bash
PUBLIC_ORIGIN=https://fastmediadl.example.com \
ADSENSE_CLIENT=ca-pub-1234567890123456 \
GOOGLE_SITE_VERIFICATION=your-search-console-token \
CONTACT_EMAIL=support@fastmediadl.example.com \
HOST=0.0.0.0 \
TRUST_PROXY=1 \
npm start
```

The HTML is rendered per request, so these values are injected without a
frontend build step. Static assets can stay cached; HTML responses are
`no-cache` and vary on `Host`.

## AdSense and Search Console checklist

The code is wired for both services, but the real publisher ID and verification
token cannot be invented. Before going live:

1. Point a real domain at the deployment and set `PUBLIC_ORIGIN` to its HTTPS
   origin.
2. Set `CONTACT_EMAIL` to a mailbox you actually monitor. AdSense reviewers look
   for a reachable contact method.
3. Set `ADSENSE_CLIENT` to the publisher ID from your AdSense account. Confirm
   the AdSense script appears in the page source and
   `https://your-domain/ads.txt` contains
   `google.com, pub-…, DIRECT, f08c47fec0942fa0`.
4. Set `GOOGLE_SITE_VERIFICATION` to the HTML-tag token from Search Console (or
   verify by DNS instead and leave it unset).
5. In Search Console, submit `https://your-domain/sitemap.xml` and inspect the
   home, Pinterest, Facebook, Threads, Instagram, VK, Vimeo, Dailymotion, X and RedNote URLs.
6. Review the cookie banner wording and your privacy policy against the consent
   requirements for the countries you serve. The bundled banner sets Google
   Consent Mode v2 to denied until the visitor chooses Accept.
7. Make sure the site has original value beyond the tools themselves: the legal,
   about, and contact pages are included for that reason. AdSense approval is
   never guaranteed.

Current crawlable routes:

| Route | Page |
| --- | --- |
| `/` | All-platform hub (auto-detects any supported platform) |
| `/tiktok` | TikTok video downloader |
| `/tiktok-mp3` | TikTok MP3 downloader (audio-first) |
| `/pinterest` | Pinterest downloader |
| `/facebook` | Facebook downloader |
| `/threads` | Threads downloader |
| `/instagram` | Instagram downloader |
| `/vk` | VK video downloader |
| `/vimeo` | Vimeo video downloader |
| `/dailymotion` | Dailymotion video downloader |
| `/x` | X (Twitter) video and photo downloader |
| `/rednote` | RedNote (Xiaohongshu) video and photo downloader |
| `/about` | About FastMediaDL |
| `/contact` | Contact |
| `/privacy` | Privacy Policy |
| `/terms` | Terms of Use |
| `/dmca` | DMCA/copyright policy |

`/robots.txt`, `/sitemap.xml`, and `/ads.txt` are generated by the server.
Legacy `.html` URLs (for example `/pinterest.html`) redirect permanently to the
clean routes.

## SEO and search appearance

The server injects a consistent SEO layer into every page at request time, so
the same source works on localhost, a staging host, and the production domain:

- **Unique metadata** — each page has its own title, meta description, robots
  directives and keyword set. Titles lead with the tool name and “Free HD”.
- **Canonical + hreflang** — canonical URLs and `en` / `x-default` alternates
  use `PUBLIC_ORIGIN` (or the forwarded host behind a proxy).
- **Social cards** — Open Graph and Twitter tags, a 1200×630 `og-image.png`,
  `og:image:type`, `og:image:secure_url` and image alt text.
- **Structured data** — `Organization` (with logo and contact point), `WebSite`,
  `WebApplication`, `FAQPage` and `BreadcrumbList` JSON-LD on the relevant pages.
- **Sitemaps** — `/sitemap.xml` lists all seventeen routes with priorities and
  image entries for the twelve tool pages; `/robots.txt` points at it.
- **On-page keywords** — each tool page has a keyword-rich “about this tool”
  section, descriptive headings, FAQ answers and internal links to the other
  tools. This is what actually helps rankings; `meta keywords` are emitted
  for completeness but Google ignores them.
- **Fast, mobile-first pages** — gzip, responsive layouts, 16px inputs, 44px tap
  targets, lazy-loaded galleries and no third-party JavaScript.
- **Homepage hub + canonical URLs** — `/` is the all-platform hub (title/H1
  cover all ten tools; links from any supported platform are auto-detected),
  the TikTok tool has its own page at `/tiktok`, and the audio-first TikTok MP3
  page lives at `/tiktok-mp3`. Page URLs redirect in one
  301 hop to the canonical form (www → apex when `PUBLIC_ORIGIN` is set, and
  trailing slash removed, query preserved); unknown page URLs return a real
  404 with a branded page that links to every tool.

After deploying:

1. Set `PUBLIC_ORIGIN` to the real HTTPS origin and `CONTACT_EMAIL` to a mailbox
   you monitor.
2. Verify the property in Google Search Console (HTML tag or DNS) and Bing
   Webmaster Tools.
3. Submit `https://your-domain/sitemap.xml`, then use **URL Inspection → Request
   indexing** for the home page and each tool page.
4. Check the Rich Results Test for the FAQ and breadcrumb markup, and the
   PageSpeed Insights report for Core Web Vitals.
5. Keep the content unique and useful — the legal, about, contact and
   “about this tool” pages exist to satisfy AdSense and search quality reviews.

## Endpoints

| Endpoint | What it does |
| --- | --- |
| `GET /api/resolve?url=<tiktok link>` | Resolve a TikTok link to metadata and proxied media links (Boxland→yt-dlp raced with tikwm, DotPlays and cobalt) |
| `GET /api/pinterest/resolve?url=<pin link>` | Resolve a Pinterest pin (DotPlays / OmniDL gallery-dl / btch / cobalt race, page scrape, Boxland, then yt-dlp) |
| `GET /api/facebook/resolve?url=<facebook link>` | Resolve a public Facebook video or reel (DotPlays / OmniDL / btch / cobalt race, then Boxland → yt-dlp) |
| `GET /api/threads/resolve?url=<threads link>` | Resolve a public Threads video, photo or carousel (share-link expansion with cookies, then public API/OmniDL/yt-dlp raced with DotPlays and cobalt) |
| `GET /api/instagram/resolve?url=<instagram link>` | Resolve a public Instagram reel, video, photo or carousel (DotPlays / OmniDL / btch / cobalt race, then Boxland → yt-dlp) |
| `GET /api/vk/resolve?url=<vk link>` | Resolve a public VK or VK Video link (player-page scrape, yt-dlp and cobalt race) |
| `GET /api/vimeo/resolve?url=<vimeo link>` | Resolve a public or unlisted Vimeo video (Vimeo API → yt-dlp raced with cobalt) |
| `GET /api/dailymotion/resolve?url=<dailymotion link>` | Resolve a public Dailymotion video (Dailymotion API → official → yt-dlp raced with cobalt) |
| `GET /api/dailymotion/media?id=<id>&dl=1&fn=<name.mp4>` | Stream/download the Dailymotion HLS variant as a single MP4 (own-API route; `q=720` selects a rendition) |
| `GET /api/x/resolve?url=<x link>` | Resolve a public X (Twitter) post: fxtwitter first (short head start), then DotPlays / cobalt / yt-dlp race; returns MP4 video, animated GIFs as MP4, or photo galleries |
| `GET /api/rednote/resolve?url=<rednote link>` | Resolve a public RedNote (Xiaohongshu) note: expands xhslink share links, then DotPlays / cobalt / yt-dlp; returns MP4 + MP3 or a photo gallery |
| `GET /api/v1/resolve?url=<any supported link>` | Unified resolver for all ten platforms: auto-detects the platform, normalizes and expands the link, and returns the unified v1 contract plus the legacy fields. The homepage input also uses this automatically for non-TikTok links |
| `GET /api/v1/file?url=<media url>&dl=1&fn=<name>` | Same hardened streaming proxy as `/api/media` under the v1 name (`u=` also accepted) |
| `GET /api/v1/health` | Health check (`{success, ok, status, uptime, timestamp}`) |
| `GET /api/media?u=<url>&dl=1&fn=<name>` | Stream allow-listed media, optionally as a download |
| `GET /api/ytdlp/media?t=<token>&dl=1&fn=<name>` | Stream a server-held yt-dlp result, or a cobalt/tikwm/DotPlays remote media token, without exposing the upstream URL. Add `&fmt=mp3` on an audio token to transcode to a 192 kbps MP3 (supports `Range` and `HEAD`) |
| `GET /api/health` | Health check |
| `GET /ui` | Admin panel (4-digit PIN, then username/password; see [Admin panel](#admin-panel-ui)) |
| `GET /ads.txt` | Generated AdSense seller record (or the admin panel's ads.txt override) |
| `GET /robots.txt` | Crawler rules plus sitemap URL |
| `GET /sitemap.xml` | XML sitemap for all public pages |

Only supported platform hosts are proxied. The media proxy enforces HTTPS,
rejects credentials, localhost/private addresses, SVG/HTML responses and
unknown hosts. Threads and Instagram media is served from Meta's CDN
(`fbcdn.net` / `cdninstagram.com`); Boxland download links on `boxland.app` are
followed through the same redirect validation to that CDN. VK media uses
`okcdn.ru`, `userapi.com`, `vkuservideo.net`, `vk-cdn.net`, `vkuser.net` and
`mycdn.me`; Vimeo uses `player.vimeo.com`, `vimeocdn.com` and
`vod-progressive.akamaized.net`; Dailymotion media and thumbnails use
`dmcdn.net` / `dailymotion.com`; X media uses `twimg.com` (`video.twimg.com`,
`pbs.twimg.com`, sent with an `https://x.com/` referer); RedNote media uses
`xhscdn.com` / `rednotecdn.com` (sent with an `https://www.xiaohongshu.com/`
referer); Pinterest uses `pinimg.com`. Resolvers are
limited to 20 requests per minute per IP. The media proxy (`/api/media` and
`/api/v1/file`) streams bytes without buffering whole files, forwards only
well-formed `Range` requests, aborts upstream transfers when the client
disconnects or `MEDIA_TIMEOUT_MS` elapses, and follows redirects manually —
every hop must stay on an allow-listed HTTPS media host. Expired upstream links
surface as a clean 502 instead of a broken stream.

Unified responses (`/api/v1/resolve`, and the TikTok/Facebook/Instagram legacy
endpoints) carry `{success, platform, mediaType, originalUrl, normalizedUrl,
metadata:{title, author, thumbnail}, media:[{type, quality, format, url,
download, hasAudio}]}` alongside the legacy fields the current frontend
consumes, so existing pages keep working unchanged. Errors are consistent
plain-language messages with stable codes on the v1 API (`INVALID_URL`,
`UNSUPPORTED_PLATFORM`, `UNAVAILABLE`, `NO_MEDIA`, `SERVICE_BUSY`,
`SERVICE_ERROR`, `LINK_EXPANSION_FAILED`) — never raw HTML or stack traces.

## How it works

### Mobile share links: normalization, detection and expansion

Instagram, TikTok and Facebook links are processed by one centralized layer
(`normalizeSocialUrl` / `expandSocialShortLink` in `server.js`) before any
resolver runs, so users can paste links exactly as copied from the mobile apps:

1. **Parse, don't string-edit.** The pasted text is scanned for the first
   `http(s)://` URL and parsed with the WHATWG URL parser. Credentials in the
   URL, non-default ports, localhost and private/internal IP hosts are rejected.
2. **Detect by validated hostname.** Instagram (`instagram.com`, `instagr.am`),
   TikTok (`tiktok.com` and subdomains) and Facebook (`facebook.com`, `fb.com`,
   `fb.watch`, `fb.me`) are matched exactly or as subdomains of those domains,
   so look-alikes such as `instagram.com.fake-site.com` never pass. The result
   includes the platform, media type (`reel`, `post`, `video`, `carousel`,
   `watch`, `public_video`, `shared`, `short_link`, …), the extracted media ID
   and whether expansion is required.
3. **Rebuild the canonical URL.** Tracking parameters (`cnvx`, `igsh`,
   `utm_source`, `utm_medium`, `utm_campaign`, `share_id`, `mibextid`, `fbclid`,
   `is_from_webapp`, …) and fragments are dropped; mobile hosts
   (`m.facebook.com`, `m.tiktok.com`, `/reels/<id>`, `/<user>/reel/<id>`, …) are
   canonicalized. Essential identifiers are preserved — Facebook's `v` (watch
   video ID), `fbid` and `story_fbid` are kept on purpose.
4. **Expand short links safely.** `vm.tiktok.com`, `vt.tiktok.com`,
   `tiktok.com/t/…`, `fb.watch`, `facebook.com/share/…` and
   `instagram.com/share/…` are followed with manual redirect handling: at most
   five hops, an 8-second per-hop timeout (`EXPAND_TIMEOUT_MS`), HTTPS only,
   every destination re-checked against the platform's approved hosts and the
   private-IP block-list, and response bodies cancelled instead of downloaded.
   If expansion fails, the resolvers still try the original link rather than
   failing outright.

Successful resolutions are cached in memory for two minutes
(`RESOLVE_CACHE_TTL_MS`, 0 disables); failures and private content are never
cached. Backend logs record the detected platform/media type, the normalized
URL, whether expansion happened, the service that answered, its status and the
resolution time — never cookies or credentials.

### Resolver order

Cobalt and tikwm race in parallel with the chains described below. When
enabled, `cobalt` is added as an extra racer to TikTok, Instagram, Facebook,
Pinterest (video-priority race), Threads, VK, Vimeo, Dailymotion, X and
RedNote: the first usable result wins and the losing racers are aborted. When every racer fails,
the existing chain's own error and status are preserved. TikTok additionally
races tikwm and cobalt (staggered tunnel attempts up to 3, 1.2 s hedge, first
bytes probed, oEmbed metadata) alongside Boxland → yt-dlp. Cobalt queries all
eligible instances concurrently (first usable tunnel/picker/image wins; a
validated redirect is held until the others settle), keeps a 15 s minimum
timeout for Instagram, probes tunnels/redirects/images before accepting
(rejecting empty, HTML and image-for-video answers), benches an instance for
5 minutes after transient 429/5xx/network failures, remembers link refusals
for 2 minutes, and skips public instances for hosts outside cobalt's service
list. Public cobalt instances sometimes fail Instagram themselves with
`error.api.fetch.empty` (Instagram blocking the instance, not this server);
adding a self-hosted cobalt instance with Instagram cookies configured in
`/ui` is the reliable fix. Cobalt and tikwm media URLs are registered as
server-held `remote` tokens and streamed through `/api/ytdlp/media` with the
right Referer/User-Agent, `Range`/`HEAD` support, attachment filenames and
on-demand MP3 extraction — so cobalt instance hosts and tikwm-hosted paths
never need to be in the `/api/media` allowlist. Setting `COBALT_ENABLED=0` or
`TIKWM_ENABLED=0` skips them completely.

**DotPlays** (the extractor from the `dotplays-api` project) is embedded
directly in the server and races on **TikTok, Instagram, Facebook, Pinterest,
Threads, X and RedNote** (VK, Vimeo and Dailymotion are not supported upstream). It posts
the normalized link to `{DOTPLAYS_BASE_URL}/api/extract` with no API key
needed, turns every returned video quality, MP3, thumbnail and carousel photo
into a server-held remote token, and probes the primary media link before
accepting the result. For RedNote, if a note URL carries an `xsec_token` that
DotPlays rejects, the resolver retries once with `xsec_token`/`xsec_source`
removed. DotPlays signed links stay valid for about an hour, so
its results use the normal two-minute resolve cache. Upstream allows 20
extracts per minute; a 429 answer pauses DotPlays for the `Retry-After` time
(5 s–10 min). In parallel mode it races next to the providers below; in
sequential mode it is tried first for Instagram/Facebook/Pinterest/RedNote (and right
after tikwm on TikTok). Every option (`DOTPLAYS_ENABLED`, base URL, cookie,
User-Agent, timeout and the per-platform `dotplays` switch) is editable in
`/ui`. Setting `DOTPLAYS_ENABLED=0` skips it completely.

Instagram and Threads are resolved by the **OmniDL backend first**
(`gallery-dl --dump-json`, then yt-dlp with `--js-runtimes node:…` — OmniDL's
`galleryMetadata` → `videoMetadata` chain), using the auto-updated platform
cookie snapshots (`instagram-cookies.txt` / `threads-cookies.txt`). If OmniDL
fails or returns no usable media, Instagram falls through to Boxland and
Threads to the free public API, and both end at yt-dlp + ffmpeg. A video that
comes back **without audio** is never served mute: video-only + audio-only
streams are merged through ffmpeg (yt-dlp token merge for DASH sources, a
direct-merge token for separate gallery-dl/Boxland audio files), and a
silent result with an unmergeable audio track is rejected so the next stage
can try instead.

TikTok and Facebook are resolved by **Boxland first**.
Each resolve starts with the next configured key (round-robin) and then tries
every remaining key against every configured endpoint in order, with a
per-attempt timeout, a total budget and a concurrency cap. Successful payloads
map into the same response shape the frontend already uses. Boxland returns
video and audio as separate files, so downloads are muxed through ffmpeg
before streaming when needed; if Boxland's audio file fails at download time,
the same post is extracted with yt-dlp and merged from there. If every Boxland
attempt fails, yt-dlp runs as the fallback (video-only + audio streams are
muxed through ffmpeg when needed). Boxland failures are never cached. The
server also counts its own Boxland calls per key and stops using a key at
`BOXLAND_DAILY_LIMIT_PER_KEY` (default 100/day, UTC) until the next day, so
several keys are each used up to their own limit before any fallback. Boxland
counts file downloads toward the same daily quota on its side, so a
`daily_limit_reached` response also marks that key exhausted immediately.

Pinterest uses a **four-stage pipeline** modelled on
[OmniDL's backend](https://github.com/DzarelDeveloper/OmniDL/tree/main/backend):

1. **OmniDL backend** — `gallery-dl --dump-json` reads the pin and returns the
   direct pinimg.com files. HLS-only rows are replaced by gallery-dl's
   `_fallback` MP4 when one exists.
2. **Pinterest page/CDN scrape** — the pin page is fetched once and parsed from
   `__PWS_INITIAL_PROPS__`, JSON-LD and `og:*` tags, then the direct
   `i.pinimg.com` / `v1.pinimg.com` files are used.
3. **Boxland** — the same key rotation and quota rules as the other platforms.
4. **yt-dlp + ffmpeg** — final fallback for pins the first three cannot read.

Every stage logs `[pinterest-resolve] provider=… status=…`, and no stage ever
invents a URL: a pin that none of them can resolve returns a clear error.

If OmniDL fails for Instagram, its **API system** runs next: Boxland (above).
Threads runs the free public API right after share-link expansion (bundled
yt-dlp has no Threads extractor, so putting its stage first only added a slow
guaranteed failure), then OmniDL/yt-dlp with the Threads cookies. API
responses are mapped to the legacy shape and cached like any other successful
resolution. If the API errors, returns no media, is disabled, or returns a
silent video, the OmniDL/yt-dlp stages run as fallbacks.

Vimeo is resolved by **its own API first**: a client-credentials token is
obtained from `api.vimeo.com/oauth/authorize/client` (operator credentials via
`VIMEO_ACCESS_TOKEN` / `VIMEO_CLIENT_ID` + `VIMEO_CLIENT_SECRET` /
`VIMEO_CLIENT_BASIC` replace the bundled public client), then the progressive
MP4 renditions in the video's `files`/`download` arrays are mapped to the
response shape. HLS-only entries are skipped. yt-dlp runs only if the API path
fails.

Dailymotion is resolved by **its own API first**: metadata (title, owner,
thumbnails, signed HLS master) comes from
`www.dailymotion.com/player/metadata/video/<id>`, and
`/api/dailymotion/media?id=<id>` streams the best HLS variant (init segment +
media segments) as a single MP4 over a reused HTTP/2 session — the CDN
intermittently challenges HTTP/1.1 manifest requests, so retries use fresh
connections and a refreshed signed URL. With optional partner credentials
(`DAILYMOTION_ACCESS_TOKEN` or `DAILYMOTION_CLIENT_ID` +
`DAILYMOTION_CLIENT_SECRET`) the official downloads endpoint is tried next.
yt-dlp is the final fallback.

X (Twitter) links (`x.com`, `twitter.com`, `mobile.twitter.com`, `t.co` short
links) are normalized to `https://x.com/<user>/status/<id>` (or
`/i/status/<id>` when no username is known). **fxtwitter** runs first and gets
a short head start because it carries the post text, author (with avatar and
verification), stats, cover, created time, the highest MP4 rendition and every
photo/GIF in a gallery. If fxtwitter is slow or unavailable, DotPlays, cobalt
and yt-dlp race next while a late fxtwitter answer can still win. Text-only
posts return a clear `422` "no video or photo" error. Media URLs on
`video.twimg.com` / `pbs.twimg.com` are served through `/api/media` with an
`https://x.com/` referer (not allowed for arbitrary hosts).

RedNote (Xiaohongshu) links (`xiaohongshu.com/explore/<id>`,
`/discovery/item/<id>`, `/user/profile/<uid>/<id>`, `rednote.com` note links
and `xhslink.com` / `xhslink.cn` share links) are normalized to
`https://www.xiaohongshu.com/explore/<id>`, preserving `xsec_token` and
`xsec_source` when present. Share links are expanded with a GET request (HEAD
returns a bare 404) and expansion stops at the first recognized note URL so it
never follows on to a `/404` page. **DotPlays** resolves the note first
(returning 720p MP4 + MP3 for video notes or a tile list for `multi_media`
photo notes), raced with cobalt and yt-dlp. A note URL carrying an `xsec_token`
is retried once without the token when DotPlays answers `VIDEO_NOT_FOUND`.
Deleted, private or region-locked notes return a clear error.

VK races its **player-page scraper** (`al_video.php`, signed HLS remuxed via
ffmpeg) against yt-dlp (progressive MP4/WebM formats on the media allow-list;
HLS-only results are rejected) and, when enabled, cobalt. No downloadable URL
is ever invented: every link returned comes from an actual resolver response
and passes the media host allow-list.

Some platforms (TikTok in particular) sign CDN URLs to the cookie jar that
created them, so replaying those URLs through `/api/media` returns 403.
FastMediaDL therefore registers each yt-dlp result under an unguessable
in-memory token and streams the bytes from `/api/ytdlp/media`. The token expires
after an hour, the route never accepts a user-supplied URL, and only four
streams run at once. yt-dlp streams do not support byte-range seeking.

yt-dlp itself runs with a timeout, a two-process extraction cap, and a short
in-memory result cache. If yt-dlp is missing, VK returns a clear error rather
than a fake download, and the Boxland platforms, Pinterest, Vimeo, Dailymotion,
X, RedNote and Threads still work through their primary resolvers alone.

### TikTok

TikTok links (`tiktok.com`, `vm.tiktok.com`, `vt.tiktok.com`, or share text
containing one) are normalized and short links are expanded. The link is then
raced in parallel by **tikwm** (video/no-watermark HD, photo carousels, music;
HD `hdplay` is codec-probed for a browser-renderable codec with `play` as
fallback), **DotPlays** (embedded extractor returning HD MP4 + MP3), **cobalt**
(multi-instance, staggered tunnel attempts, oEmbed metadata) and the existing
**Boxland → yt-dlp** chain. The first usable result
wins and the others are aborted. When yt-dlp is used, media is streamed
through `/api/ytdlp/media` because TikTok signs CDN URLs to yt-dlp's cookie
jar; tikwm/cobalt/DotPlays media always uses server-held remote tokens. Photo
carousels from tikwm are returned as galleries with their soundtrack; when no
provider can produce a downloadable video the user gets a clear error.

Every audio result carries a real MP3 option when ffmpeg is available. The
`audio` object gets `mp3Url`/`mp3` fields pointing at
`/api/ytdlp/media?t=<token>&fmt=mp3`, for both providers:

- **Boxland results** (the primary TikTok/Instagram/Facebook/Pinterest path):
  a separate audio format (unless it is already MP3, which is served as-is)
  or a muxed video with sound gets a `direct-audio` token whose
  `directAudioUrl` is validated against the media host allow-list. The handler
  lets ffmpeg read that CDN URL directly, falling back to yt-dlp
  (`bestaudio/best` on the post URL) if the link fails. A video with no
  separate audio format also exposes an `audio` object built from its MP3
  extraction (`converted: true`, `url` = the MP3 URL) so pages that only
  promote the soundtrack still work.
- **yt-dlp results**: the audio token (a separate audio stream, or the muxed
  MP4 when no audio-only format exists) is fetched with yt-dlp to a scratch
  file in `YT_DLP_TEMP_DIR` (retrying with `bestaudio/best` if the original
  format id is gone).

The source is then transcoded with
`ffmpeg -vn -map 0:a:0 -c:a libmp3lame -b:a 192k` and the MP3 is streamed from
disk with `content-type: audio/mpeg`, `Range` and `HEAD` support and an
attachment filename on `dl=1`. Scratch files are deleted when the stream
finishes or the client disconnects, and the temp sweeper clears any leftovers
after a crash. Tokens that are not audio-only ignore `fmt=mp3`, and tokens
created without ffmpeg never advertise MP3.

The `/tiktok-mp3` page is the audio-first landing page for
“TikTok MP3 downloader / sound downloader” searches. It loads the same
`app.js` with `<body data-audio-first="true">`: when a result has audio, the
**Download MP3** button becomes the primary action and the MP4 button moves
to a secondary ghost style (results without an audio track fall back to the
normal video-first layout). `/tiktok` and the hub keep video as the primary
action while still showing the MP3 button as a secondary option.

### Pinterest

Pinterest links are normalized (`pin.it` is expanded) and resolved through a
four-stage pipeline: the **OmniDL gallery-dl backend racing the btch
`/pinterest` API**, a **direct pin page/CDN scrape**, Boxland, and finally
yt-dlp. The race is type-aware: a video from either side wins immediately,
while a photo result is held until the other side finishes — btch returns
only the poster image for HLS video pins, so it must never beat an OmniDL
video. Video pins and image pins come
back as downloadable media (each image individually, carousels included).
Most Pinterest video pins are **HLS-only** (gallery-dl returns a `ytdl:`
`.m3u8` with no MP4 fallback): those are remuxed to a real MP4 at download
time by resolving the master playlist to its single fragmented-MP4 media
files and stream-copying them through ffmpeg (ffmpeg's HLS demuxer mishandles
Pinterest's byte-range segments) — a video pin is never downgraded to its
poster image. Pins none of the resolvers can read return a clear error
instead of a guessed URL. The legacy ZIP route and provider adapters were
removed.

### Facebook

Facebook links (`facebook.com`, `fb.com`, `fb.watch`, `fb.me`, share links) are
normalized and short links expanded. OmniDL (gallery-dl for photos, yt-dlp
for videos) then **races** the free btch-downloader API
(`GET /fbdown?url=…`): both run at the same time, the first usable result
wins, and the loser is aborted. If both fail, Boxland runs, then yt-dlp.
Login-gated, private or region-locked posts return a clear error; yt-dlp
cookies can be supplied through `YT_DLP_COOKIES` for the fallback path.

### Threads

Threads share links (`/share/<code>`) are expanded first: Threads serves
them to browser agents as a JS shell with no redirect, but redirects crawler
agents — so expansion uses Meta's `facebookexternalhit` UA plus a Threads
cookie snapshot, landing on the canonical `@user/post/<code>` URL. The free
public Threads API then runs on that canonical URL:
`GET https://backend1.tioo.eu.org/threads?url=<threads post>` (configurable via
`THREADS_API_URL`). It returns `type`, `image`, `video` and `download` fields,
which are mapped into the legacy response. The endpoint requires no key and is
rate-limited on the provider side; when it fails, is disabled, or returns a
silent video, yt-dlp runs as the final fallback. Private or login-gated posts
are never bypassed.

### Instagram

Instagram photo posts are always audio-checked: still-image posts can carry
a music track (gallery-dl exposes it as a separate audio file when
`extractor.instagram.audio=merged` is enabled; the yt-dlp payload may expose
an audio format/URL). When audio exists, the post is presented as a **video**
— the image(s) looped over the track via ffmpeg — never as a silent picture;
plain photos without audio stay photos. This check runs whichever racer wins.

Instagram is resolved by **racing two resolvers**: the **OmniDL backend**
(gallery-dl with the Instagram cookies, then yt-dlp — gallery-dl delegates
reels to yt-dlp via a `ytdl:` pseudo-URL, which the yt-dlp stage handles, so
reels skip the gallery-dl pass entirely and go straight to yt-dlp) against
the free btch-downloader API (`GET /igdl?url=…`). Both start at the same
time; the first usable media wins, the loser is aborted immediately (the
gallery/yt-dlp child processes are killed, not left running). The
gallery-dl stage is capped at 12s so it can never starve the yt-dlp stage,
short-link expansion uses HEAD requests (only the `Location` header is
needed), and repeat resolutions are served from the 120s cache. Posts need cookies when
Instagram requires a login; drop a Netscape `cookies.txt` browser export at
`instagram-cookies.txt` and the server filters, validates, and hot-reloads it
automatically (see “Platform cookies” under Resolver credentials).

If both racers fail, Instagram is resolved by **Boxland**. Configure one or more keys with
`BOXLAND_API_KEYS` (up to 3 keys per Boxland account; the free tier allows 100
requests/day and 20 requests/minute per key). Keys are rotated round-robin:
each resolve starts with the next key and then falls through the remaining
keys, so traffic is spread across all configured keys. The adapter calls
`GET {base}/video/info?url=…` with `X-API-Key`, tries each key against each
endpoint in order, and maps `formats`, `photos`, `title`, `author`, `thumbnail`,
`duration` and stats into the legacy response. Download links expire after one
hour and are proxied through `/api/media`; every redirect is re-validated.

If every Boxland attempt fails (no keys, invalid key, quota, timeout, no media),
yt-dlp runs as the fallback. When the stream selected by yt-dlp already carries
audio (Instagram's progressive MP4) FastMediaDL serves that file directly. Only
when the best stream is video-only does it merge it with the audio stream
through **ffmpeg**. Merged files are written to a temporary MP4 (the writable
`/tmp` tmpfs in Docker), streamed to the browser, and **deleted immediately**
when streaming ends or the page/tab closes. A sweeper checks every 30 seconds
and clears any leftovers (`fastmediadl-merge-*`) once they are older than
`MERGE_TEMP_MAX_AGE_MS` (default 2 minutes); startup and shutdown clear all
scratch files. If ffmpeg is missing, the best
combined stream is used so downloads still have sound. Private, deleted or
login-gated posts get one clean error and are never bypassed.

Log lines identify the provider by name, key index and endpoint index — never
the key itself.

### VK

VK and VK Video links (`vk.com`, `vkvideo.ru`, `vk.me`, clips and
`video_ext.php`) are normalized and resolved by **racing two resolvers**: a
direct scrape of VK's player endpoint (`al_video.php`, which embeds signed
HLS playlist URLs — resolved in ~2s and remuxed server-side with ffmpeg,
since the signed URLs are IP-bound) against yt-dlp (30–45s). Whichever
returns usable media first wins; the loser is aborted. Media is proxied
through `/api/media` with a VK referer; `/api/ytdlp/media` is used when
yt-dlp signs the URL to its cookie jar. Private, age-restricted, deleted, or
region-locked videos return a clear error.

### Vimeo

Vimeo links, including unlisted links with their `h=` hash, are normalized and
resolved through Vimeo's own API first (progressive MP4 renditions, HLS
entries skipped), with yt-dlp as the fallback. Private, password-protected and
domain-restricted videos return a clear error. No token is required by
default; set `VIMEO_ACCESS_TOKEN`, or `VIMEO_CLIENT_ID` +
`VIMEO_CLIENT_SECRET`, or `VIMEO_CLIENT_BASIC` to use your own Vimeo app
credentials instead of the bundled public client.

### Dailymotion

Dailymotion links (`dailymotion.com`, `dai.ly`) are normalized, short links are
expanded, and the video is resolved through Dailymotion's own player-metadata
API first. Downloads stream through `/api/dailymotion/media?id=<id>`, which
assembles the best HLS variant into one MP4 over HTTP/2 (with signed-URL
refresh retries). The optional official partner downloads endpoint
(`DAILYMOTION_ACCESS_TOKEN` or `DAILYMOTION_CLIENT_ID` +
`DAILYMOTION_CLIENT_SECRET`) runs next when configured, and yt-dlp is the
final fallback. Private, geo-blocked or deleted videos return a clear error.

### Resolver credentials

Only Boxland requires a key. Threads uses a free public API with no key, and
yt-dlp/ffmpeg are local binaries. No other platform adapter or paid provider is
used:

| Platform | Resolver | Key / account |
| --- | --- | --- |
| Instagram | OmniDL (gallery-dl → yt-dlp, cookies) ∥ btch `/igdl` (race), then Boxland, then yt-dlp + ffmpeg | Boxland key(s) for the fallback stage; `instagram-cookies.txt` for OmniDL; btch needs no key |
| TikTok | Boxland, then yt-dlp + ffmpeg | Boxland free tier key(s); optional for the fallback path |
| Pinterest | OmniDL gallery-dl ∥ btch `/pinterest` (type-aware race), page/CDN scrape, Boxland, yt-dlp + ffmpeg | No key needed for the first two stages; Boxland key(s) optional |
| Facebook | OmniDL (gallery-dl/yt-dlp) ∥ btch `/fbdown` (race), then Boxland, then yt-dlp + ffmpeg | Boxland key(s) for the fallback stage; btch needs no key |
| Threads | Share-link expansion (cookies), then free public API, then OmniDL (yt-dlp, cookies), then yt-dlp | `threads-cookies.txt` for expansion/OmniDL; API needs no key |
| VK | VK `al_video.php` scrape ∥ yt-dlp (race) | None |
| Vimeo | Vimeo API, then yt-dlp + ffmpeg | None required; optional own app/token via `VIMEO_*` |
| Dailymotion | Dailymotion API + HLS media, official partner (optional), then yt-dlp | None required; optional partner token via `DAILYMOTION_*` |
| X | fxtwitter (post metadata, MP4 renditions, photos, GIFs) first, then DotPlays / cobalt / yt-dlp race | None |
| RedNote | DotPlays (MP4 + MP3 or photo gallery), then cobalt / yt-dlp | None |

Only Boxland requires a key; the Instagram stage is optional because OmniDL
runs first. Pinterest resolves through gallery-dl and the page scraper without
any key. Vimeo and Dailymotion resolve through their own APIs without yt-dlp.
Missing yt-dlp does not affect Boxland, the page scraper, gallery-dl, the
Vimeo/Dailymotion APIs, fxtwitter, DotPlays or the Threads API.

## Admin panel (`/ui`)

Open `https://your-domain/ui`. Sign-in is two steps:

1. **4-digit PIN** (`ADMIN_PIN`, default `7869`) — issues a 10-minute PIN token.
2. **Username + password** (`ADMIN_USERNAME` / `ADMIN_PASSWORD`, defaults in
   `.env.example`) — issues a 12-hour session. Failed attempts are rate-limited
   (5 per 15 minutes per IP). Change all three values in production.

The panel edits the same settings the environment variables control — Boxland
keys/bases/limits, Cobalt toggle + endpoint chips (add/remove any number of
https instances) + API key + attempt timeout/TikTok tunnel attempts, tikwm
toggle + API URL + timeout, DotPlays toggle + base URL + cookie + User-Agent +
timeout, yt-dlp and parallel-racing switches, a per-platform
provider checkbox matrix (stop any provider or parallel racing for any
platform), Threads
API, Vimeo and Dailymotion credentials, gallery-dl and OmniDL toggles, binary
paths (yt-dlp/ffmpeg), cookie file locations, all timeouts/limits, site
identity (origin, AdSense, verification, contact email), `ads.txt` content, IP
blocklist and admin allow-list, cookie uploads, admin credentials, and cache
clearing. Changes are saved to
`admin-settings.json`, applied **immediately** (no restart), and override the
environment values on later boots. API keys/tokens are shown masked; leave a
masked field blank to keep the current value, and clear a timeout field to
restore its environment default. The panel also includes a **Blog posts**
editor that writes Markdown guides (with FAQ, tool links and SEO fields) to
`blog-posts.json`, shown at `/blog`.

**Languages:** the public site is also available in Spanish (`/es`), Mandarin
Chinese (`/zh`, `zh-Hans`), Hindi (`/hi`), Portuguese (`/pt`, `pt-BR`),
Arabic (`/ar`), French (`/fr`), German (`/de`), Russian (`/ru`) and Indonesian
(`/id`), switchable from the language menu in the header. English remains the
default at the original URLs. Every
localized page has its own canonical URL, `hreflang` alternates and sitemap
entries; translations live in `locales.json` (the eight starter blog posts are
fully translated there, while posts created later in `/ui` keep their original
language on the localized blog routes). Only `PORT`, `HOST`, `TRUST_PROXY`,
`ADMIN_SECRET`, `ADMIN_SETTINGS_PATH` and `BLOG_DATA_PATH` stay
environment-only (they bind the process, sign sessions, or locate the data
files).

**IP management:** blocked IPs are rejected site-wide with 403 (the panel
itself stays reachable so a mistaken block can be undone from the panel).
When the admin allow-list is non-empty, only those IPs (plus loopback, so SSH
access can never lock you out) may open `/ui` and the admin APIs. `/ui` is
excluded from the sitemap and disallowed in `robots.txt`. Behind a reverse
proxy, set `TRUST_PROXY=1` so IP rules see the real client IP.

**Platform cookies (auto-update).** `instagram-cookies.txt` (Instagram) and
`threads-cookies.txt` (Threads) in the app root hold Netscape-format browser
exports. A full export is fine: on every load the server filters it to the
platform's domains, drops expired lines, dedupes by domain/path/name, and
requires a real `sessionid` before accepting it. The validated snapshot is
written to `<tmp>/cookies/<platform>-<hash>.txt` and handed to gallery-dl /
yt-dlp (and kept on download tokens, so already-issued links keep working).
A watcher (`COOKIES_WATCH_INTERVAL_MS`, default 30 s) plus a stat check before
each OmniDL/yt-dlp run reload the files when they change — replacing a cookie
file on the server takes effect without a restart, replacing it with an
invalid/half-written export keeps the last good snapshot, and deleting the
file clears the cookies. Override the paths with `INSTAGRAM_COOKIES` /
`THREADS_COOKIES`, or disable watching with `COOKIES_AUTO_UPDATE=0`. The
files are credentials: server-side only, chmod 600 (the VPS installer does
this), excluded from git and Docker builds, and used only for server-side
extraction — never sent to the browser.

**Multiple cookie accounts (admin panel upload).** Each platform keeps its
own upload area in the admin panel (`/ui` → Platform cookies): upload a
Netscape `cookies.txt` export per account (up to 20 per platform, 2 MB each).
Uploads are filtered/validated exactly like the watched files, stored under
`cookies/instagram/` or `cookies/threads/`, and listed with per-account
cookie counts and a delete button. For every Instagram/Threads extraction,
one ready account — the default file or any upload — is **chosen at random**,
so several logged-in accounts rotate automatically and spread rate limits.
Re-uploading under the same filename updates that account. Uploaded files
survive installer upgrades (the upload directory is excluded from the copy
step and re-chmodded to 600).

## Docker

The image is based on `node:24-alpine`, runs as the unprivileged `node` user,
and sets `HOST=0.0.0.0` so the published port works. The build downloads the
official yt-dlp binary for the target architecture (x86_64 or aarch64) into
`/usr/local/bin/yt-dlp` and installs gallery-dl + ffmpeg, so every resolver
works out of the box. The bundled `instagram-cookies.txt` /
`threads-cookies.txt` are baked into the image; panel-uploaded cookie
accounts persist in `cookies/` (mount a volume for permanence). The Windows
runtime and binaries in `tools/` and the test suite are excluded via
`.dockerignore`.

```bash
docker build -t fastmediadl .
docker run -d --name fastmediadl \
  -p 3000:3000 \
  -e PUBLIC_ORIGIN=https://fastmediadl.example.com \
  -e TRUST_PROXY=1 \
  --restart unless-stopped \
  fastmediadl
```

### Docker Compose

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f
```

The Compose stack runs only FastMediaDL, with the security options, restart
policy, and resource limits from `docker-compose.yml`. Set Boxland keys and other
options in the optional `.env` file next to it:

```dotenv
APP_PORT=3000
BIND_ADDR=127.0.0.1
TRUST_PROXY=1
BOXLAND_API_KEYS=
```

Set `BIND_ADDR=127.0.0.1` and `TRUST_PROXY=1` when Caddy or Nginx sits in front
of the app.

> `TRUST_PROXY=1` trusts `X-Forwarded-For`. Only enable it when the app is
> reachable exclusively through your proxy; otherwise clients can spoof the
> header to bypass the per-IP rate limit. On Koyeb this is detected
> automatically from the `KOYEB_*` environment variables.

## Deploy on Koyeb

The image binds `0.0.0.0:$PORT`; Koyeb injects `PORT` (3000, the exposed
port) and the edge proxy, and `TRUST_PROXY`/`PUBLIC_ORIGIN` are auto-detected
from `KOYEB_*` variables — so a trial needs almost no configuration:

1. Create a **Web Service** from this repository (or upload the project
   files) and choose the **Dockerfile** builder.
2. Optionally set `PUBLIC_ORIGIN=https://<your-service>.koyeb.app` (or your
   custom domain) in **Environment variables** — recommended with a custom
   domain; otherwise `KOYEB_PUBLIC_DOMAIN` is used automatically.
3. Set a service **health check** of `3000:http:/api/health` with a grace
   period of ~30s (the first build pulls yt-dlp/gallery-dl and can take a
   few minutes).
4. Optionally set `CONTACT_EMAIL`, `ADSENSE_CLIENT`,
   `GOOGLE_SITE_VERIFICATION`, `BOXLAND_API_KEYS`, and change the admin panel
   credentials (`ADMIN_PIN`, `ADMIN_USERNAME`, `ADMIN_PASSWORD`,
   `ADMIN_SECRET`).
5. Check the service logs after the first deploy. The health check should pass
   and `/api/health` should return `{"ok":true}`.

Trial caveats: the filesystem is ephemeral — panel-uploaded cookie accounts,
`admin-settings.json` and blog edits to `blog-posts.json` saved from `/ui` are
lost on redeploy (the bundled default cookie files and the starter blog posts
in `blog-seed.json` always work). For a permanent Koyeb
deployment, keep settings in env vars or attach storage; the VPS installer
does not apply here.

### TikTok and Instagram on Koyeb

TikTok and Instagram aggressively block datacenter IP ranges. A request that
works from a home connection can return a WAF challenge or a login shell from
Koyeb even though the same code and version work locally. This is an upstream
IP-reputation block, not a bug in FastMediaDL.

VK is resolved by yt-dlp, which cannot change the server's IP reputation, and
Vimeo/Dailymotion run from the server IP too. Instagram and Threads try the
OmniDL backend first (with their auto-updated cookie files), then their API
systems (Boxland / free public API), then yt-dlp from the server IP. TikTok
and Facebook try Boxland first; if the key quota is exhausted or Boxland
fails, yt-dlp runs as the fallback from the server IP. Pinterest tries
gallery-dl, the pin page scraper and Boxland before yt-dlp. Vimeo and
Dailymotion try their own APIs first, then yt-dlp. If Instagram or Threads
asks for a login, replace `instagram-cookies.txt` / `threads-cookies.txt`
with a fresh browser export — the watcher reloads it without a restart.

Without usable cookies your options are:

- Deploy the app on a network with a residential IP (for example, a home server
  behind a tunnel).
- Use a different platform/region whose egress TikTok and Instagram do not
  flag. Results vary over time and are not guaranteed.
- Accept that TikTok and Instagram may be unavailable on Koyeb; the other eight
  platforms are unaffected.

The resolver logs make the cause explicit:

- `[tiktok-resolve] provider=ytdlp status=failed ...`
- `[instagram-resolve] boxland key=1/3 endpoint=1/1 status=429 reason=rate_limited`
- `[instagram-resolve] provider=ytdlp status=failed ...`
- `[threads-resolve] provider=public-api status=failed ...`

> Full deployment walkthrough and post-deploy SEO checklist:
> [docs/deploy.md](docs/deploy.md).

## One-click VPS install (Ubuntu / Debian)

The included `install-vps.sh` sets up the whole stack on a fresh VPS:

- Node.js 24 LTS
- The official yt-dlp binary for x86_64, aarch64 or armv7l
- ffmpeg (Instagram video+audio muxing; installed via apt)
- Nginx as a streaming reverse proxy (`proxy_buffering off`)
- A hardened systemd service running as the unprivileged `fastmediadl` user
- `/etc/fastmediadl/fastmediadl.env` with `HOST`, `PORT`, `TRUST_PROXY`,
  `PUBLIC_ORIGIN`, `CONTACT_EMAIL`, `ADSENSE_CLIENT`,
  `GOOGLE_SITE_VERIFICATION`, `YT_DLP_PATH` and optional `YT_DLP_COOKIES`
- UFW on regular VPS hosts; native iptables + `netfilter-persistent` on Oracle
  Cloud (see below)
- A free Let's Encrypt certificate when you supply a domain

### Run it

Upload/clone the project to the server, then from the project root:

```bash
sudo bash install-vps.sh
```

The script asks for:

| Prompt | Notes |
| --- | --- |
| Domain | e.g. `fastmediadl.example.com`. Blank serves HTTP on the server IP |
| Let's Encrypt email | Used for certificate expiry notices |
| Public contact email | Shown on the contact/privacy/legal pages |
| AdSense client ID | Optional; can be added later |
| Search Console token | Optional; can be added later |

Point the domain's `A`/`AAAA` record at the server **before** running it if you
want HTTPS on the first pass. If Certbot fails, add the DNS record and rerun
`sudo certbot --nginx -d your-domain`.

### Non-interactive install

```bash
sudo DOMAIN=fastmediadl.example.com \
  LETSENCRYPT_EMAIL=you@example.com \
  CONTACT_EMAIL=support@example.com \
  ADSENSE_CLIENT=ca-pub-1234567890123456 \
  GOOGLE_SITE_VERIFICATION=your-token \
  bash install-vps.sh
```

### Oracle Cloud (OCI)

`install-vps.sh` supports OCI's **Ubuntu 22.04/24.04** images (x86 or Ampere
AArch64). Oracle Linux is not supported by the installer.

1. In **Networking → Virtual Cloud Networks → your VCN → Security Lists** (or
   the instance's NSG), add ingress rules for TCP port `80` and TCP port `443`
   from `0.0.0.0/0`.
2. Upload/clone the project and run `sudo bash install-vps.sh`.
3. The installer detects OCI from the DMI chassis asset tag
   (`OracleCloud.com`) and:
   - adds `ACCEPT` rules for TCP 80/443 to iptables,
   - persists them with `netfilter-persistent` so they survive a reboot,
   - disables UFW if an earlier attempt enabled it. OCI's Ubuntu images use raw
     iptables rules, and UFW conflicts with their default `REJECT` rule.

Verify on the instance:

```bash
sudo iptables -L INPUT -n --line-numbers
curl -I http://127.0.0.1
```

Then open `http://<public-ip>/` or your domain. Point the domain's DNS `A`
record at the instance's **public** IP.

Oracle Cloud egress is a datacenter range, so TikTok and Instagram can still be
IP-blocked even with yt-dlp. For posts that require a login, export cookies from
a logged-in browser in Netscape format, upload the file, and point the service
at it:

```bash
sudo install -m 600 cookies.txt /etc/fastmediadl/cookies.txt
sudo sed -i '/^YT_DLP_COOKIES=/d' /etc/fastmediadl/fastmediadl.env
echo 'YT_DLP_COOKIES=/etc/fastmediadl/cookies.txt' | sudo tee -a /etc/fastmediadl/fastmediadl.env
sudo systemctl restart fastmediadl
```

Cookies expire. Refresh the file and restart the service when Instagram or
Facebook starts asking for a login again.

### Manage the service

```bash
systemctl status fastmediadl
journalctl -u fastmediadl -f
sudo nano /etc/fastmediadl/fastmediadl.env   # edit settings
sudo systemctl restart fastmediadl
```

### Update the app

Upload the new files over the old project directory and re-run the installer.
It preserves the existing environment file and restarts the service:

```bash
sudo bash install-vps.sh
```

> The installer excludes `tools/` (the bundled Windows runtime and
> `yt-dlp.exe`), `test/`, `.git/`, Windows launcher `start.cmd` and `*.zip`
> archives when copying to `/opt/fastmediadl`. It installs a Linux yt-dlp binary
> separately.

## Deploy on a VPS (Ubuntu + Docker + Caddy)

1. Install Docker and upload/clone the project to `/opt/fastmediadl`.
2. Add a DNS `A`/`AAAA` record for your domain.
3. Create `/etc/caddy/Caddyfile`:

   ```caddyfile
   fastmediadl.example.com {
       encode zstd gzip
       reverse_proxy 127.0.0.1:3000 {
           # Stream video instead of buffering whole files in memory.
           flush_interval -1
       }
   }
   ```

4. Set `.env`:

   ```dotenv
   APP_PORT=3000
   BIND_ADDR=127.0.0.1
   TRUST_PROXY=1
   PUBLIC_ORIGIN=https://fastmediadl.example.com
   ADSENSE_CLIENT=ca-pub-1234567890123456
   GOOGLE_SITE_VERIFICATION=your-token
   CONTACT_EMAIL=support@fastmediadl.example.com
   ```

5. Start with `docker compose up -d --build`, reload Caddy, and allow only SSH,
   HTTP, and HTTPS through the firewall.

Nginx works too: proxy to `127.0.0.1:3000`, set `Host` and
`X-Forwarded-Proto`, and disable buffering for streams (`proxy_buffering off`).
For a systemd install, run `node /opt/fastmediadl/server.js` with
`HOST=127.0.0.1`, `TRUST_PROXY=1`, and the SEO/AdSense variables above.

## Project layout

```text
tiktok-downloader/
├── server.js              # HTTP server, Boxland/Threads/Pinterest adapters, yt-dlp, media proxy
├── public/
│   ├── index.html         # Homepage hub (all 10 platforms, auto-detected)
│   ├── tiktok.html        # TikTok UI (/tiktok)
│   ├── tiktok-mp3.html    # TikTok MP3 UI (/tiktok-mp3, audio-first)
│   ├── 404.html           # Branded not-found page
│   ├── pinterest.html     # Pinterest UI
│   ├── facebook.html      # Facebook UI
│   ├── threads.html       # Threads UI
│   ├── instagram.html     # Instagram UI
│   ├── vk.html            # VK UI
│   ├── vimeo.html         # Vimeo UI
│   ├── dailymotion.html   # Dailymotion UI
│   ├── x.html             # X (Twitter) UI
│   ├── rednote.html       # RedNote (Xiaohongshu) UI
│   ├── about.html         # About page
│   ├── contact.html       # Contact page
│   ├── privacy.html       # Privacy policy
│   ├── terms.html         # Terms of use
│   ├── dmca.html          # Copyright policy
│   ├── styles.css         # Shared layout and legal/consent styles
│   ├── pinterest.css      # Pinterest theme overrides
│   ├── facebook.css       # Facebook theme overrides
│   ├── threads.css        # Threads theme overrides
│   ├── instagram.css      # Instagram theme overrides
│   ├── vk.css             # VK theme overrides
│   ├── vimeo.css          # Vimeo theme overrides
│   ├── dailymotion.css    # Dailymotion theme overrides
│   ├── x.css              # X theme overrides
│   ├── rednote.css        # RedNote theme overrides
│   ├── app.js             # Hub, TikTok and TikTok MP3 UI logic (platform auto-detect)
│   ├── pinterest.js       # Pinterest UI logic
│   ├── facebook.js        # Facebook UI logic
│   ├── threads.js         # Threads UI logic
│   ├── instagram.js       # Instagram UI logic
│   ├── video-tool.js      # Shared VK/Vimeo/Dailymotion/X/RedNote UI logic (video, photo gallery, MP3)
│   ├── site.js            # Footer year and cookie choices
│   ├── consent.js         # Consent Mode defaults (loaded with AdSense)
│   ├── og-image.png       # 1200×630 social preview
│   ├── logo-512.png       # 512×512 brand icon (also Organization logo)
│   ├── favicon-48.png / favicon-192.png / apple-touch-icon.png / favicon.ico
│   └── site.webmanifest
├── test/server.test.js    # URL, adapter mapping, proxy and HTTP tests
├── install-vps.sh         # one-click Ubuntu/Debian installer
├── Dockerfile
├── docker-compose.yml
├── .dockerignore
├── tools/
│   ├── node/              # portable Node.js (Windows x64, not in image)
│   ├── yt-dlp.exe         # Windows yt-dlp binary (auto-detected)
│   ├── gallery-dl.exe     # optional Windows gallery-dl binary (auto-detected)
│   └── ffmpeg.exe         # optional Windows ffmpeg binary (auto-detected)
├── start.cmd
├── package.json
└── README.md
```

## Troubleshooting

- **“Could not read this…”** — the post is private, deleted, age-restricted, or
  region-locked, or the platform is temporarily blocking the server. Try another
  public link.
- **A Facebook photo link fails** — Facebook often hides photo pages behind a
  login. Videos, reels, and watch links are the reliable path; both Boxland and
  the yt-dlp fallback may be blocked from seeing photo pages.
- **A Threads link fails** — OmniDL (yt-dlp with the Threads cookies), the free
  public API, and the yt-dlp fallback all failed; check the
  `[threads-resolve] provider=… status=…` logs. The cookie file may be expired
  — replace `threads-cookies.txt` with a fresh export (auto-reloaded, no
  restart). Text posts that merely link to another post have no media on the
  Threads page itself.
- **An Instagram link fails** — OmniDL, every Boxland key/endpoint (missing
  key, quota, timeout) and yt-dlp all failed; check the
  `[instagram-resolve] provider=… status=…` logs. Private, deleted, age-gated
  or region-locked posts cannot be read without valid cookies — replace
  `instagram-cookies.txt` with a fresh export (auto-reloaded, no restart).
  Some public videos are only served as streaming manifests with no
  downloadable MP4; FastMediaDL reports that instead of guessing.
- **Instagram/Threads cookies are not being picked up** — check the startup
  lines (`instagram cookies: …` / `threads cookies: …`) and the
  `[cookies] … loaded` reload logs. The file must be a Netscape `cookies.txt`
  export containing a valid `sessionid` for the platform; a full-browser
  export is fine (it is filtered automatically). An invalid replacement keeps
  the last good snapshot and logs a warning.
- **A Pinterest image link fails** — all four stages failed. gallery-dl may be
  missing or blocked, the pin page may not expose a direct CDN file, Boxland may
  be quota-limited, and yt-dlp may not support the pin. Check the
  `[pinterest-resolve] provider=… status=…` logs. FastMediaDL does not invent
  image URLs.
- **A VK link fails** — the video is private, friends-only, age-restricted,
  deleted or region-locked, or the upload disables playback outside VK. Public
  `vk.com/video…`, `vkvideo.ru/video…` and `video_ext.php` links work.
- **A Vimeo link fails** — the video may be private, password-protected,
  domain-restricted or configured to allow playback only inside Vimeo's player.
  Unlisted links need their full `h=` hash.
- **A Dailymotion link fails** — the video may be private, deleted or
  geo-blocked. The own-API HLS route needs the Dailymotion CDN to accept the
  server's connection; check the server logs for
  `[dailymotion-resolve] provider=dailymotion-api ...` and
  `[dailymotion-media] stream failed` (CDN 403s are retried with a refreshed
  signed URL).
- **An X link fails** — the post may be from a protected account, deleted,
  age-restricted or region-locked, or contain only text (no video or photo).
  Check the log for `[x-resolve] provider=fxtwitter ...`; if fxtwitter is down
  the resolver falls back to DotPlays, cobalt and yt-dlp automatically.
- **A RedNote link fails** — the note may be deleted, private or region-locked.
  `xhslink` share links are expanded first, then DotPlays/cobalt/yt-dlp run;
  check `[rednote-resolve] provider=dotplays ...` in the logs. Notes whose
  origin returns 404 cannot be fetched by any provider.
- **429 Too many requests** — the resolver allows 20 requests per minute per IP;
  wait a minute. Behind a proxy, set `TRUST_PROXY=1` (auto-detected on Koyeb).
- **TikTok/Instagram work locally but fail after deploying to Koyeb, AWS,
  Oracle Cloud, Render, Fly or another cloud** — those platforms use datacenter
  IP ranges. yt-dlp cannot change the server's IP reputation, and Boxland may
  also be quota-limited or blocked. Check the service logs for the failing
  provider and error category. For Instagram or Facebook posts that need a
  login, set `YT_DLP_COOKIES` to a valid Netscape cookies file. Otherwise a
  residential/home connection is the reliable fix.
- **yt-dlp is not used / the VK tool fails** — check the
  startup line (`yt-dlp: ...`) and run that path with `--version`. Set
  `YT_DLP_PATH` to the binary explicitly. yt-dlp is required for VK, and is the
  final fallback for the Boxland platforms, Pinterest, Vimeo, Dailymotion, X,
  RedNote and Threads. Vimeo, Dailymotion, X and RedNote resolve through their
  primary providers first, so a missing/broken yt-dlp binary no longer breaks
  them.
- **Pinterest always starts with the page scraper** — gallery-dl is not
  installed or not found. The startup log prints `gallery-dl: ...`; install it
  (`python3 -m pip install gallery-dl` or the VPS installer does it for you) or
  set `GALLERY_DL_PATH`. Missing gallery-dl is not fatal, but the OmniDL stage
  cannot run without it.
- **A Boxland platform uses yt-dlp even though Boxland keys are set** — check the startup
  line for the Boxland key/endpoint counts, then the resolve logs for
  `provider=boxland ... reason=...` (bad key, quota, timeout, no media). Keys
  are identified only by index, never printed.
- **Paste button does nothing over plain HTTP** — the Clipboard API requires a
  secure context (HTTPS or localhost). `Ctrl+V` still works.
- **AdSense tags are missing** — set `ADSENSE_CLIENT` and restart. Check the page
  source for `google-adsense-account` and the `adsbygoogle.js` script.
- **Wrong canonical/OG URLs behind a proxy** — set `PUBLIC_ORIGIN` explicitly
  and forward `Host` (and `X-Forwarded-Proto` with `TRUST_PROXY=1`).
- **Port already in use** — set `PORT=3001` or another free port.

## Disclaimer

This tool is intended for personal, offline use. Media belongs to its creators.
Do not re-upload or monetise content you do not own, and respect the terms of
TikTok, Pinterest, Meta/Facebook, Threads, Instagram, VK, Vimeo, Dailymotion, X,
RedNote, and any other platform. FastMediaDL is not affiliated with, endorsed by, or sponsored by
those platforms.
