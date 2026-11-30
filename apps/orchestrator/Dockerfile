# syntax=docker/dockerfile:1
# The orchestrator on node:alpine. The build context is this folder after `npm run build` (dist/
# holds the orchestrator and meshd bundles):
#
#   npm run build && docker build -t patisserie/orchestrator .

FROM node:22-alpine
# util-linux-misc: `script`, the terminal Claude Code's sign-in needs
RUN apk add --no-cache openssh-server openssh-client socat git util-linux-misc ca-certificates
# The npm packages the bundles leave out (WebRTC, the Claude CLI, Docker's client), built for Alpine
COPY dist/package.json /app/package.json
RUN cd /app && npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY dist/ /app/
ENV IS_SANDBOX=1
WORKDIR /workspace
VOLUME /var/lib/meshd
ENTRYPOINT ["node", "/app/orchestrator.mjs"]
