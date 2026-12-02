# @patisserie/orchestrator

meshd that starts a child node for each new thread, reached through the orchestrator. Where the child runs is the runtime (`MESHD_RUNTIME`):

| Runtime  | Each thread runs                                                                 |
| -------- | -------------------------------------------------------------------------------- |
| `docker` | (the default) in its own `patisserie/node` container, seeing only its folder (`/workspace`) |
| `apple`  | in its own Apple container (macOS 26+ on Apple silicon, through the `container` CLI)  |
| `host`   | as a plain meshd process on this machine, in its folder, with the user's full access  |

It uses `@patisserie/core` and `@patisserie/meshd` from the workspace (`npm install` at the repository root). `npm run build` bundles it, with meshd beside it (the host runtime runs that), into `dist/`.

## The published image

`ghcr.io/sugarcoat-sh/patisserie-orchestrator` (amd64 and arm64), with `ghcr.io/sugarcoat-sh/patisserie-node` beside it: the thread image, which it pulls the first time a thread starts. `.github/workflows/images.yml` publishes both with each environment release (`environment-v<version>`: tagged `<version>` and `latest`). Settings → *Run a server elsewhere* in the app gives the `docker run` command and the Compose service, with the account filled in.

## Running it in Docker (from source)

```sh
cp .env.example .env              # MESHD_ACCOUNT, MESHD_RELAYS, CODE_DIR, credentials
npm run images                    # bundles, then builds patisserie/orchestrator (node:alpine) and patisserie/node
docker compose up -d              # add --profile local-relay for a relay of your own
```

Adopt it in the app; the fingerprint is in `docker compose logs orchestrator`.

The orchestrator reaches Docker only through a socket proxy limited to the container and image APIs. Each thread gets its folder (under `CODE_DIR`) mounted at `/workspace`. Children share two volumes with it: the harness install cache, and Codex's login (`docker compose exec orchestrator codex login --device-auth` signs them all in).

## Running it on a machine

`npm start` (from source) or `node dist/orchestrator.mjs`, with meshd's settings plus:

| Variable                 | What it does                                                                      |
| ------------------------ | --------------------------------------------------------------------------------- |
| `MESHD_RUNTIME`          | `docker`, `apple` or `host`                                                       |
| `MESHD_CHILD_IMAGE`      | the image threads run in (`patisserie/node`)                                           |
| `MESHD_IMAGE_CONTEXT`    | a folder holding that image's Dockerfile and `dist/`, to build it if it's missing |
| `MESHD_CHILD_VOLUMES`    | `name:/path` or `/host/path:/path`, comma separated, mounted in every child        |
| `MESHD_CHILD_NETWORK`    | Docker only: the children's network (in a container, the orchestrator's own by default) |
| `MESHD_RUNTIME_OWNER`    | labels its containers, so orchestrators sharing a Docker keep to their own        |
| `MESHD_SUSPEND_CHILDREN` | `1`: stop the children when it stops, start them again when it starts             |
| `MESHD_CHILD_IDLE_MINUTES` | suspend a child whose threads have all been idle this long (default `30`; `0`: never) |

Thread containers are looked after once a minute: a child whose threads are all archived, or all idle
for `MESHD_CHILD_IDLE_MINUTES`, is suspended (its container stops but stays), and starts again by
itself the next time anything asks it to act (a message, an archive, a report from a thread it
started). A child revoked from the mesh (its thread removed in the app) has its container removed,
and a long-lived child's record is renewed before it lapses.

The desktop app runs it this way, and reads what it reports over the IPC channel (`process.send`).

## A bridge

`MESHD_BRIDGE=1` makes a node that only carries connections between your other servers and devices,
for when they can't reach each other directly. It runs no threads and no harnesses, takes no
credentials, and needs no Docker socket. What it carries stays encrypted end to end. Adopt it like any
server; the app labels it Bridge and doesn't offer it for threads. It helps most somewhere easy to
reach, such as a VPS:

```yaml
services:
  bridge:
    image: ghcr.io/sugarcoat-sh/patisserie-orchestrator:latest
    restart: unless-stopped
    environment:
      MESHD_BRIDGE: "1"
      MESHD_ACCOUNT: npub1…
      MESHD_RELAYS: wss://relay.damus.io,wss://relay.primal.net,wss://relay.nostr.net,wss://nostr.oxtr.dev
      MESHD_NAME: bridge
    volumes:
      - ./data:/var/lib/meshd
```

## Checks

```sh
npm run typecheck
npm run smoke                     # the Docker stack with a throwaway account (npm run images first)
npm run smoke:local -- host       # an orchestrator on this machine with a runtime (npm run build first):
                                  # adopt, spawn, reach the child, quit and restart (children stop and
                                  # come back), stop. docker and apple build the image if
                                  # MESHD_CHILD_IMAGE/MESHD_IMAGE_CONTEXT say so
```
