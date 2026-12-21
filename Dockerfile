# syntax=docker/dockerfile:1

# FastMediaDL — zero npm dependencies, so the image only needs the Node
# runtime plus the extractor binaries (yt-dlp, gallery-dl, ffmpeg).
# Node 24 is on an active LTS line.
#
# Koyeb note: Koyeb injects $PORT (the lowest EXPOSEd port when unset, here
# 3000) and the app binds 0.0.0.0:$PORT, so no port changes are needed.
# Set a Koyeb service healthcheck of `3000:http:/api/health` (grace ~30s);
# the in-image HEALTHCHECK below uses $PORT and is for plain Docker.
FROM node:24-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    YT_DLP_PATH=yt-dlp \
    GALLERY_DL_PATH=gallery-dl

WORKDIR /app

# Install yt-dlp (final fallback for every platform, primary for VK),
# gallery-dl (OmniDL backend for Pinterest/Instagram) plus ffmpeg for
# video+audio muxing. Alpine uses musl, so pick the musllinux yt-dlp builds.
ARG TARGETARCH
RUN apk add --no-cache curl ca-certificates ffmpeg python3 py3-pip && \
    python3 -m pip install --no-cache-dir --break-system-packages --upgrade gallery-dl && \
    case "${TARGETARCH:-$(uname -m)}" in \
      amd64|x86_64) YT_DLP_ASSET=yt-dlp_musllinux ;; \
      arm64|aarch64) YT_DLP_ASSET=yt-dlp_musllinux_aarch64 ;; \
      *) YT_DLP_ASSET= ;; \
    esac && \
    if [ -n "${YT_DLP_ASSET}" ]; then \
      curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/${YT_DLP_ASSET}" \
        -o /usr/local/bin/yt-dlp && \
      chmod 755 /usr/local/bin/yt-dlp; \
    fi

# Copy the app context (.dockerignore keeps out tools/, test/, zips and
# upload leftovers). The bundled instagram-cookies.txt / threads-cookies.txt
# ARE included when present in the build context, so OmniDL works out of
# the box; panel uploads and admin-settings.json persist in the container's
# writable layer (mount volumes for permanence).
COPY --chown=node:node . ./

# Writable spot for runtime blog posts when running as a read-only container
# (docker-compose mounts the app-data volume here via BLOG_DATA_PATH).
RUN mkdir -p /app/data && chown node:node /app/data

# Run as the unprivileged user that ships with the official Node image.
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"

STOPSIGNAL SIGTERM

CMD ["node", "server.js"]
