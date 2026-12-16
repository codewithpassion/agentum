# B1 VM probe image. It starts from the unchanged VM image
# (apps/web/container/Dockerfile, built by vm.ts) and adds what the spec's
# "Image" paragraph adds: libnss3-tools, Chromium under /opt/ms-playwright and
# the agentum-browser user. openssl is for the probe's test CA only.
ARG BASE=agentum-bc0-vm-base:probe
FROM ${BASE}

RUN apt-get update && apt-get install -y --no-install-recommends libnss3-tools openssl \
    && rm -rf /var/lib/apt/lists/*

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN playwright install chromium && chmod -R a+rX /opt/ms-playwright

RUN useradd --system --create-home --home-dir /home/agentum-browser \
    --shell /usr/sbin/nologin agentum-browser

COPY lib /opt/agentum-browser-probe/lib
COPY vm/in-container.ts /opt/agentum-browser-probe/vm/in-container.ts
