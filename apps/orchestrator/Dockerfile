# syntax=docker/dockerfile:1
# The orchestrator on node:alpine. The build context is this folder after `npm run build` (dist/
# holds the orchestrator and meshd bundles):
#
#   npm run build && docker build -t patisserie/orchestrator .
#
# Published (.github/workflows/images.yml) as ghcr.io/sugarcoat-sh/patisserie-orchestrator, with
# CHILD_IMAGE naming the thread image published beside it, which it pulls the first time. Run with
# the Docker socket, its state, the shared volumes and the code folder (at any path: it works out the
# host paths for thread containers from its own mounts, and puts them on its own network). Settings →
# Run a server elsewhere has the commands.

FROM node:22-alpine
# util-linux-misc: `script`, the terminal Claude Code's sign-in needs
RUN apk add --no-cache openssh-server openssh-client socat git util-linux-misc ca-certificates
# The npm packages the bundles leave out (WebRTC, the Claude CLI, Docker's client), built for Alpine
COPY dist/package.json /app/package.json
RUN cd /app && npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY dist/ /app/
ENV IS_SANDBOX=1
# The image threads run in, and what they share with it: harness CLIs installed on first use, and
# Codex's and the Antigravity CLI's sign-ins (`docker exec <it> codex login --device-auth`, or signing
# in from the app, signs them all in). Mount these volumes by these names
ARG CHILD_IMAGE=patisserie/node
ENV MESHD_CHILD_IMAGE=$CHILD_IMAGE
ENV MESHD_HARNESS_DIR=/opt/harnesses
ENV MESHD_CHILD_VOLUMES=patisserie-harnesses:/opt/harnesses,patisserie-codex:/root/.codex,patisserie-antigravity:/root/.gemini
WORKDIR /workspace
VOLUME /var/lib/meshd
# The launcher runs the orchestrator: the newest release it updated itself to (kept in
# /var/lib/meshd/updates), else this image's. Turn updating off in the app, or with MESHD_UPDATE_FEED=off
ENTRYPOINT ["node", "/app/launcher.mjs"]
