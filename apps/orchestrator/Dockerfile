# syntax=docker/dockerfile:1
# The build context is this folder; core and meshd come in as named contexts:
#
#   docker build --build-context core=../core --build-context meshd=../meshd .
#
# docker compose passes them itself (see additional_contexts in docker-compose.yml).

FROM oven/bun:1.3-debian AS bun

FROM node:22-bookworm-slim AS build
WORKDIR /app
# Side by side, as in the source tree, so the file:../core and file:../meshd links resolve
COPY --from=core package.json package-lock.json core/
RUN cd core && npm ci --omit=dev
COPY --from=meshd package.json package-lock.json meshd/
RUN cd meshd && npm ci --omit=dev
COPY package.json package-lock.json orchestrator/
RUN cd orchestrator && npm ci --omit=dev
COPY --from=core src core/src
COPY --from=meshd src meshd/src
COPY src orchestrator/src

FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server openssh-client socat git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /app /app
ENV IS_SANDBOX=1
WORKDIR /workspace
VOLUME /var/lib/meshd
ENTRYPOINT ["bun", "/app/orchestrator/src/main.ts"]
