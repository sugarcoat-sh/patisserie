# syntax=docker/dockerfile:1
# The build context is this folder; core and meshd come in as named contexts:
#
#   docker build --build-context core=../core --build-context meshd=../meshd --target <target> .
#
#   --target bundle  /opt/meshd and nothing else, to copy into any glibc-based image (see BYO below)
#   --target node    the internal test image: meshd plus sshd, socat and git on a Node toolchain
#   --target full    the same with the Claude Code, Codex and pi CLIs preinstalled

FROM oven/bun:1.3-debian AS bun

FROM node:22-bookworm-slim AS build
# Side by side, as in the source tree, so meshd's file:../core link resolves
WORKDIR /opt/meshd/app
COPY --from=core package.json package-lock.json core/
RUN cd core && npm ci --omit=dev
COPY --from=meshd package.json package-lock.json meshd/
RUN cd meshd && npm ci --omit=dev
COPY --from=core src core/src
COPY --from=meshd src meshd/src
COPY --from=bun /usr/local/bin/bun /opt/meshd/bin/bun
COPY meshd /opt/meshd/bin/meshd

FROM scratch AS bundle
COPY --from=build /opt/meshd /opt/meshd

# Bring your own image: any glibc-based dev image becomes a node with two lines
#
#   COPY --from=agint/meshd-bundle /opt/meshd /opt/meshd
#   ENTRYPOINT ["/opt/meshd/bin/meshd", "run", "--"]
#
# Add openssh-server and socat to make it an SSH target and let its agent ssh to others.

FROM node:22-bookworm AS node
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server openssh-client socat git \
 && rm -rf /var/lib/apt/lists/*
COPY --from=bundle /opt/meshd /opt/meshd
RUN ln -s /opt/meshd/bin/meshd /usr/local/bin/meshd
# The container is the sandbox: let Claude Code run without approvals as root
ENV IS_SANDBOX=1
# Codex and pi install here on first use; mount a volume to share the cache between containers
ENV MESHD_HARNESS_DIR=/opt/harnesses
WORKDIR /workspace
VOLUME /var/lib/meshd
ENTRYPOINT ["meshd"]

FROM node AS full
RUN npm install -g @anthropic-ai/claude-code @openai/codex @mariozechner/pi-coding-agent && npm cache clean --force
