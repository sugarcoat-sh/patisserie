# @patisserie/orchestrator

meshd that starts a child node for each new thread. Where the child runs is the runtime (`MESHD_RUNTIME`):

| Runtime  | Each thread runs                                                                 |
| -------- | -------------------------------------------------------------------------------- |
| `docker` | (the default) in its own `patisserie/node` container, seeing only its folder (`/workspace`) |
| `apple`  | in its own Apple container (macOS 26+ on Apple silicon, through the `container` CLI)  |
| `host`   | as a plain meshd process on this machine, in its folder, with the user's full access  |

A thread can also have no folder (`scratch`, "No folder" in the app). Then nothing from the host is
mounted, and it works in the container's own `/workspace`, which is kept while the container is
suspended and removed with it. With the `host` runtime it works in a folder in the child's state, which
is removed with the child. Such a thread suits questions, or work done on linked nodes over SSH or
`meshd spawn-thread`. A spawn grant limited to some paths still allows it, since it gets none of them.

It uses `@patisserie/core` and `@patisserie/meshd` from the workspace (`npm install` at the repository root). `npm run build` bundles it, with meshd beside it (the host runtime runs that), into `dist/`.

### Whose files a thread writes

In a Docker container, root is the host's root. So with the `docker` runtime, the agent (and the
checkpoints' git) runs as the owner of the thread's folder (`MESHD_RUN_AS=<uid>:<gid>`), and what it
writes there is yours, not root's. meshd inside stays root, for sshd and its own state. The orchestrator
skips this for a folder owned by root, and when the container's user ids aren't the host's: rootless
Docker (where container root already is you) or remapped user namespaces. The `apple` runtime and
older thread images run everything as root, as before. The `host` runtime runs as you anyway.

### The orchestrator answers for its threads

Devices only ever talk to the orchestrator, never to its children. Each child reports its threads up
to it over the connection it keeps to its parent, events and all, and the orchestrator keeps them
(beside its own, in `meshd.db`). So the app gets a thread's place in the list, its whole history
and its live stream from the orchestrator, whether or not its container is up:

- A thread is listed from the moment its container is spawned, before the child says anything
- Archiving (or unarchiving) is kept by the orchestrator, for every device now, and passed on to the
  child next time it's up. Archiving never wakes a container, except one whose threads the
  orchestrator doesn't hold yet: a container started before it kept them, and asleep since, never
  reported them. Anything a device asks about such a thread (archiving it, deleting it, a message)
  wakes it once to take its threads on, and from then on they're answered for like any other
- Deleting a thread (`thread.delete`) removes its container and its history, and keeps only a record
  that it was deleted, for good: every device following the orchestrator is told, now or whenever
  it next connects, so none keeps a stale copy. The same goes for threads on the orchestrator itself.
  The snapshots behind its diffs (under `refs/meshd/` in the folder's repository) go too: the child
  removes them before its container is removed, woken for it if it's asleep
- A message, a stop, an approval, a diff or a file read (`fs.*` with a `threadId`) is passed on to
  the child on the device's behalf, waking it if it's asleep. If the child can't be reached, the device
  is told so (`RpcError.UNREACHABLE`) and the app keeps the message in its outbox
- A message to a thread whose container is gone for good (removed by hand, a prune, another
  orchestrator on the same Docker without `MESHD_RUNTIME_OWNER`) starts it again in a new container
  (`meshd/src/recovery.ts`), in the same folder (a new empty one for a thread with no folder). The new
  child gets the thread's history from the orchestrator (`MESHD_RESTORE_THREAD_FROM_PARENT`, then
  `thread.boot`) and keeps it with the same seqs, so the orchestrator's copy carries on. Its agent
  starts a new harness session, told the conversation so far, and the thread records a
  `container_rebuilt` notice saying what was kept (the folder) and what went with the old container.
  Each orchestrator only sweeps containers it can show are its own, whether or not they're labelled

Children from before this (an image from an older release) send no events: the orchestrator passes
the device through to them for those, as it used to. The app does the same with orchestrators from
before this (no `children` capability).

## The published image

`ghcr.io/sugarcoat-sh/patisserie-orchestrator` (amd64 and arm64), with `ghcr.io/sugarcoat-sh/patisserie-node` beside it: the thread image, which it pulls the first time a thread starts. `.github/workflows/images.yml` publishes both with each environment release (`environment-v<version>`: tagged `<version>` and `latest`). Settings → *Run a server elsewhere* in the app gives the `docker run` command and the Compose service, with the account filled in.

The Environment workflow runs the checks and builds the bundles in parallel. It hands those bundles to Images, which builds on native AMD64 and ARM64 runners and reuses layers from the previous release. Only once both images have both architectures does Environment create the GitHub release and request a Pages deployment. To publish an edge build without releasing an environment, run Images manually.

### Updates, without pulling

The image updates itself. Its entry point is a launcher (`src/updates/launcher.ts`) that runs the orchestrator, and the orchestrator checks the release feed (`MESHD_UPDATE_FEED`, else `https://patisserie.sugarcoat.sh/environment/`: the environment the desktop app installs) a minute after starting and every six hours (`src/updates/updater.ts`). A newer release is:

1. downloaded, and checked against the SHA-256 in the manifest, which has to be signed with Patisserie's key (`manifest.signed.json`, `src/updates/signature.ts`). A feed of your own isn't checked for a signature
2. unpacked into `/var/lib/meshd/updates/versions/<version>`, beside the state (so it outlives the container), and its npm packages installed there for this platform
3. given its thread image: the published image names it `patisserie-node:{version}`, filled in with the release running, so threads started after an update run the new release too. It's pulled before the switch, so a thread image that isn't published yet holds the update back rather than new threads
4. run: once no thread on the orchestrator itself is working, it exits for the launcher to start the new release. What such a thread's agent left running in the background holds it up too, for six hours at most, unless you asked for the update. Threads in containers carry on; the app reconnects

Ten minutes after starting, a server on Docker removes the thread images earlier releases left behind, apart from the last one and any a container still uses. Only images named by release, like its own, are looked at.

A release that fails within a minute of starting is marked bad (`updates/bad.json`) and the image's own release runs instead. A release that needs a newer Node.js than the image has (the manifest's `node.minimum`) says it needs a new image, and isn't installed. Servers from before `minimum` go by the major version the release comes with, so that stays the one this image is on, whatever CI builds it with (`apps/desktop/tools/environment.mjs`). A newer image than the installed release wins: pulling stays a way to update.

Settings → Servers in the app shows each server's version, with *Check for updates*, *Update to …*, and *Update automatically* (on by default; kept in `updates/settings.json`). `MESHD_UPDATE_FEED=off` turns updating off altogether. Images from before 0.1.16 have no launcher: pull once.

Claude Code and Codex update on their own schedule, without a release: the orchestrator installs new versions from npm into the shared harness volume, and threads pick them up when their containers next start (see meshd's README). Settings → Servers has *Update agents* and *Update agents automatically* for them, below the server's own updates.

## Running it in Docker (from source)

```sh
cp .env.example .env              # MESHD_ACCOUNT, MESHD_RELAYS, CODE_DIR, credentials
npm run images                    # bundles, then builds patisserie/orchestrator (node:alpine) and patisserie/node
docker compose up -d              # add --profile local-relay for a relay of your own
```

Adopt it in the app; the fingerprint is in `docker compose logs orchestrator`.

The orchestrator reaches Docker only through a socket proxy limited to the container and image APIs. Each thread gets its folder (under `CODE_DIR`) mounted at `/workspace`. Children share three volumes with it: the harness install cache, Codex's login (`docker compose exec orchestrator codex login --device-auth` signs them all in), and Antigravity's (`/root/.gemini`, signed in from Settings → Credentials in the app; without that volume, its sign-in is kept in the harness cache instead).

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
started). A thread whose agent has something running in the background (a monitor, say) isn't
idle, because that work may wake the agent, and suspending the container would stop it. Nor is one its
node plans to compact before its prompt cache expires (`compaction.plannedAt`; see meshd's README),
which would otherwise not happen. Children from current images are private (see meshd's README): they
have no mesh record and nothing about them reaches Nostr. The orchestrator signals them through the
runtime and removes the container when their thread is removed. A child from an older image is still a
mesh member: when it's revoked (its thread removed in the app), its container is removed, and a
long-lived child's record is renewed before it lapses.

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
      MESHD_RELAYS: wss://relay.damus.io,wss://relay.primal.net,wss://relay.nostr.net,wss://nostr.oxtr.dev,wss://nostr.harvmaster.com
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
