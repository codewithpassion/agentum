# The Linux VM of a cloud agent session (task C.14). `@cloudflare/sandbox` talks
# to it through `sandbox-shim`, whose tag must match the package version in
# apps/web/package.json.
FROM node:24-trixie-slim AS vm

COPY --from=docker.io/cloudflare/sandbox:1.0.1 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
# bun runs the skill scripts' .ts files directly. Keep the tag near the bun in package.json's packageManager.
COPY --from=docker.io/oven/bun:1.3.11 /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    git \
    jq \
    libnss3-tools \
    python3 \
    ripgrep \
    unzip \
    && rm -rf /var/lib/apt/lists/*

# Playwright with Chromium, for skills that render pages to images or video.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN npm install -g playwright@1.65.1 \
    && playwright install --with-deps chromium \
    && chmod -R a+rX /opt/ms-playwright \
    && useradd --system --create-home agentum-browser \
    && ln -s /usr/local/lib/node_modules /root/.node_modules \
    && rm -rf /var/lib/apt/lists/* /root/.npm

# No /workspace here: the VM makes it after it starts (or restores it from the
# session's snapshot), because a restore cannot replace a folder that comes from
# the image when it runs under wrangler dev.
CMD ["sleep", "infinity"]

# Build from the repository root. Only the bundled supervisor enters the VM.
FROM vm AS bundle
WORKDIR /build
RUN npm install --ignore-scripts zod@4.6.7
COPY packages/db/package.json node_modules/@repo/db/
COPY packages/db/src/shared.ts node_modules/@repo/db/src/
COPY packages/protocol/package.json node_modules/@repo/protocol/
COPY packages/protocol/src node_modules/@repo/protocol/src
COPY packages/browser-engine/package.json node_modules/@repo/browser-engine/
COPY packages/browser-engine/src node_modules/@repo/browser-engine/src
COPY apps/web/container/browser browser
RUN bun build browser/helper.ts browser/supervisor.ts --target=node --outdir=/bundle

FROM vm
COPY --from=bundle /bundle /opt/agentum-browser
