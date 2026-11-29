# @agint/orchestrator

meshd with a Docker runtime: each new thread runs in its own `agint/node` container, as a child node reached through the orchestrator. It links `@agint/core` and `@agint/meshd` from the sibling folders.

## Running it

```sh
cp .env.example .env              # MESHD_ACCOUNT, MESHD_RELAYS, CODE_DIR, credentials
npm run build                     # builds agint/orchestrator and agint/node from ../core, ../meshd and ../node
docker compose up -d              # add --profile local-relay for a relay of your own
```

Adopt it in the app; the fingerprint is in `docker compose logs orchestrator`.

The orchestrator reaches Docker only through a socket proxy limited to the container API. Each thread gets its folder (under `CODE_DIR`) mounted at `/workspace`. Children share two volumes with it: the harness install cache, and Codex's login (`docker compose exec orchestrator codex login --device-auth` signs them all in).

Outside Docker it runs as `npm start` against a local Docker daemon (`npm install` first).

## Checks

```sh
npm run typecheck
npm run smoke                     # the whole stack with a throwaway account (build first)
```
