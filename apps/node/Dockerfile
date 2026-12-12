# syntax=docker/dockerfile:1
# The image a thread runs in. The build context is a folder holding meshd's bundle as dist/
# (`npm run build` in meshd makes it; the desktop app ships one), so it builds with Docker or with
# Apple's `container build`:
#
#   docker build -f apps/node/Dockerfile --target <target> -t patisserie/node packages/meshd   (from the repository root)
#
#   --target node    (the default) meshd with sshd, socat and git on Node: what an orchestrator starts
#   --target alpine  meshd on node:alpine, for small images
#
# Harness CLIs (Codex, pi, the Antigravity CLI) install on first use into MESHD_HARNESS_DIR; the Claude CLI comes with meshd.
# Newer Claude and Codex versions than these, which the server keeps up to date, go there too.

FROM node:22-alpine AS alpine
# util-linux-misc: `script`, the terminal Claude Code's sign-in needs
RUN apk add --no-cache openssh-server openssh-client socat git util-linux-misc
COPY dist/package.json /opt/meshd/app/package.json
RUN cd /opt/meshd/app && npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY dist/ /opt/meshd/app/
RUN printf '#!/bin/sh\nexec node /opt/meshd/app/meshd.mjs "$@"\n' > /usr/local/bin/meshd && chmod +x /usr/local/bin/meshd
ENV IS_SANDBOX=1
ENV MESHD_HARNESS_DIR=/opt/harnesses
WORKDIR /workspace
VOLUME /var/lib/meshd
LABEL patisserie.private-child="1"
ENTRYPOINT ["meshd"]

FROM node:22-bookworm AS node
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server openssh-client socat git \
 && rm -rf /var/lib/apt/lists/*
# The npm packages the bundle leaves out (WebRTC, the Claude CLI), built for this image
COPY dist/package.json /opt/meshd/app/package.json
RUN cd /opt/meshd/app && npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY dist/ /opt/meshd/app/
RUN printf '#!/bin/sh\nexec node /opt/meshd/app/meshd.mjs "$@"\n' > /usr/local/bin/meshd && chmod +x /usr/local/bin/meshd
# The container is the sandbox: let Claude Code run without approvals as root
ENV IS_SANDBOX=1
# Codex, pi and the Antigravity CLI install here on first use; mount a volume to share the cache between containers
ENV MESHD_HARNESS_DIR=/opt/harnesses
WORKDIR /workspace
VOLUME /var/lib/meshd
LABEL patisserie.private-child="1"
ENTRYPOINT ["meshd"]
