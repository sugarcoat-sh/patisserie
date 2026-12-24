# AGENTS.md

A guide for coding agents. It covers what isn't obvious from a quick look. The per-package READMEs go into more detail, so read the one for the package you're changing.

## What this is

Patisserie runs coding agents (Claude Code, Codex, pi, Antigravity) on your own machines, and you drive them from a web app on any of your devices. There is **no central server**:

- **Nostr relays** handle discovery, signalling, and storing the account's signed and encrypted "mesh" records. They're interchangeable, so you use whichever ones you pick.
- **WebRTC data channels** connect devices and nodes directly. When a direct connection fails, the channel is routed through other nodes, sealed end to end.
- A **node** (`meshd`) hosts **threads**. Each thread is a conversation with one harness, and its node is the thread's only writer.
- An **orchestrator** is a meshd that starts a child node per thread, in Docker, an Apple container, or a plain host process. It *answers for* its children's threads, so devices only ever talk to the orchestrator.

## Repository map

An npm workspace with one lockfile at the root. Everything is TypeScript run as source with `tsx`, Vite or esbuild. There is no `tsc` emit.

| Path | Role |
| --- | --- |
| `packages/core` | Shared protocol. Keys, Nostr (`nostr.ts`), mesh records and `foldMesh` (`mesh.ts`), `MeshSync`, the vault, the WebRTC transport and channels (`transport.ts`), mesh routing (`relay.ts`), the Noise-KK sealed channel (`secure-channel.ts`), JSON-RPC (`rpc.ts`), the thread event model (`events.ts`), the RPC `Api` type (`api.ts`). It must run in browsers and Node, so it uses no Node or DOM globals beyond `WebSocket` and `crypto`. |
| `packages/meshd` | The node runtime. `meshd.ts` composes everything; `handlers.ts` holds the RPC handlers and who may call what; `threads/` holds the thread engine (`threads.ts`), the SQLite event log (`event-log.ts`, using `node:sqlite`), git checkpoints for diffs, and the child-thread sync (`children.ts`, `feed.ts`); `harness/` holds the adapters (`claude.ts` uses the Agent SDK, `codex/` uses `codex app-server`, `pi.ts` uses `pi --mode rpc`, `antigravity.ts` uses `agy acp`, the Agent Client Protocol); `harness/harness-updates.ts` and `versions.ts` keep Claude and Codex up to date from npm between releases, per platform, in the harness folder; `spawn.ts` holds `Spawner` and the `ContainerRuntime` interface; `mcp.ts`, `skills.ts` and `skill-repos.ts` give agents the vault's MCP servers and skills; `ssh.ts` holds the SSH bridge along links; `delegation.ts` implements `meshd spawn-thread`; `config.ts` lists every `MESHD_*` env var. |
| `apps/orchestrator` | meshd plus a `ContainerRuntime` (`src/runtimes/`: docker, apple, host), a self-updater and launcher (`src/updates/`), the Dockerfile and compose stack, and smoke tests. |
| `apps/node` | A Dockerfile only. It builds the thread image `patisserie/node` from meshd's bundle. |
| `apps/web` | The Vue 3 + Vite + Tailwind 4 app (shadcn-style `components/ui` on reka-ui). It's a static build hosted on GitHub Pages. |
| `apps/site` | The landing page, a static build for any host. Its demo composes the real app from `apps/web/src` on in-memory storage, an in-memory relay and scripted servers (`src/demo/`), so a service added to `App` has to be added in `src/demo/app.ts` too. |
| `apps/desktop` | Tauri (Rust) shell. It loads the **hosted** web app (it doesn't bundle it) and manages "local environments": it downloads Node and a package containing the `supervisor/`, orchestrator and meshd, then runs servers on this machine. |
| `test/` | Scratch fixtures, not a test suite. |
| `diagram.mmd`, README "Earlier protocol notes" | The original design. Superseded where they differ from the code. |

## How the pieces fit

**Identity and authority.** The account key is a 32-byte seed shown as 24 BIP-39 words, and the account's root Nostr key is derived from it. Every device and node has its own key. Authority comes only from **signed mesh records** (`Delegation` with role `admin` or `spawner`, `NodeRecord`, `Revocation`, `Link`, `MeshSettings`, `NeighborsRecord`, …), stored as parameterized-replaceable Nostr events, one record per d-tag. Each record is sealed with the **mesh key**. Every peer folds the same records into the same `MeshView` (`foldMesh`). A capability a peer *advertises* grants nothing. Removing a member rotates the mesh key and the vault key. The keys are kept as a ring, so old records still open.

**Vault.** Credentials such as `CLAUDE_CODE_OAUTH_TOKEN` and `OPENAI_API_KEY` are one record sealed with the vault key, which is wrapped for each admin device. **Nodes never read the vault.** An admin pushes the env to them with `creds.push`, and a node passes it on to its children. Vault `env` goes into the harness's environment, so agents can see it.

**Secrets** (`Secret` in `core/src/vault.ts`, `meshd/src/secrets.ts`). Vault secrets, optionally limited to folders, reach a thread as files in `$MESHD_SECRETS`, never in its environment. SSH keys among them are handed to git through `GIT_SSH_COMMAND`. Containers get theirs from their server with `creds.pull`, never in their container environment. An agent asks for a missing secret with `meshd request-secret`, which records `secret.requested` and waits. The app answers with `secret.provide`, and only `secret.resolved` (given or declined) is recorded, never the value. This hides secrets from transcripts and the model; it isn't a boundary against the agent.

**Questions and pages** (`Question`, `PageItem` in `core/src/events.ts`, `meshd/src/threads/questions.ts`, `pages.ts`). An agent asks the user something through its harness's own tool (Claude's `AskUserQuestion`, routed through `canUseTool` under every approval policy; Codex's `item/tool/requestUserInput`) or `meshd ask-user`. It's recorded as `question.asked` and answered with `question.answer`, which hands the answer to whoever waits and records `question.answered` (without a secret question's answer). Waiters are only in memory: a question whose turn ended is `expired`, and a message sent while one waits answers it as `replied_in_chat`. `meshd show-page <file.html>` reads the page as the agent (never meshd, which may be root), copies it into the node's state and records it as a meshd tool call (`pageCall`/`pageOf`), so apps from before pages show a step rather than an unknown item kind. The app reads it with `fs.read` and runs it in a frame sandboxed to an opaque origin with a CSP (`apps/web/src/lib/page-frame.ts`), and takes it down if it navigates away. Never give that frame `allow-same-origin`: it would reach the app's keys. Pages showing the same file (`source`) are versions of one page, grouped by the app (`groupPages` in `thread-projection.ts`). What a page saves (`window.patisserie.setState`) is recorded with the `page.state` RPC as a `page.state` event, which doesn't move the thread up the list or make a queued message stale, and `Threads` appends what was saved since the agent last heard to the next input it sends the harness (not to the logged user message).

**Home files** (`HomeFile` in `core/src/vault.ts`, `meshd/src/home-files.ts`). Vault files at `~/…` paths (harness config such as `~/.claude/settings.json`), optionally limited to folders, travel like secrets (`creds.push`, `creds.pull`). A node writes them over its home folder before each harness starts, but only when `MESHD_ISOLATED=1`. A spawner sets that only for runtimes with `isolated` (Docker and Apple, not host), so a node running as the user never touches the user's own home folder.

**MCP servers and skills** (`McpServer` in `core/src/mcp.ts`, `Skill` in `core/src/skills.ts`, `meshd/src/mcp.ts`, `skills.ts`, `skill-repos.ts`). In the vault, travelling like secrets, and limited to folders and harnesses. They're handed to a harness as it starts (`StartOptions.mcpServers`, `skills`), so they work on the host too: never write them to the user's home folder or the project. An MCP server names secrets as `${NAME}`, filled in on the thread's own node from the secrets that thread gets, and they never go in a harness's arguments. The vault record only has what each skill is; its files are records of their own (`skill:<id>:<part>`), sealed with a key the vault holds and without the account's `p` tag, so nodes don't fetch them (`apps/web/src/services/skill-files.ts`). A vault saved by an app from before them has no `mcpServers` or `skills`: that means unknown, not none.

**Linting** (`core/src/lint.ts`, `meshd/src/lint/`). Off until turned on for a server. As a turn completes, `Threads.lint` checks the lines it added (`Checkpoints.added`, between the turn's snapshots) with ast-grep, and records what's found as a notice (`code: 'lint'`); with `fix` it also queues one message to the agent (`WaitingTurn.lint`), whose own turn is only reported on. The rules and the setting are the server's own, in its state folder, never in the vault; a child asks for them with `lint.rules`. A turn must end whether or not it can be linted. Keep starter rules (`starter.ts`) to what syntax alone can tell, with few false alarms, and test each both ways.

**Connections.** `Peers` keeps one long-lived WebRTC connection per pair of peers (a node keeps one per window of the app on a device, whose offers say which they're from: `instance`), with labelled channels on top:
- `control`: JSON-RPC typed by `Api` in `core/src/api.ts`
- `events:<threadId>`: a thread's stream. The subscriber sends `{ sinceSeq }`, then gets a replay of durable events, then a `snapshot` of in-progress items, then live events. With `batches: true` a long replay comes as binary messages, each a deflated JSON array of events (`meshd/src/threads/subscribers.ts`). Streamed text is grouped for a few hundredths of a second before it goes out.
- `threads`: the live thread list for a node and its children
- `threads-since`: the same for an app that was following before, which says how far it got and is sent only what has changed since, compressed
- `usage`: what's used, live: each plan's limits with every request the agents make, and each turn's usage as it ends. The app says how much it has (it keeps it on the device), and is sent what's new since (`meshd/src/usage-feed.ts`, `apps/web/src/services/usage-feed.ts`)
- `child-threads`: child → parent sync. The parent sends `sync` with the heads it holds, and the child sends the missing events and then streams.
- `ssh:<id>`: the SSH bridge
- `relay:<hop>:…`: a channel routed through other nodes, sealed between the two ends

Large messages are chunked transparently (see `transport.ts`).

Relays don't keep signals for a peer that's away, so an unanswered offer goes again a few times, and a server that has just started tells the account's devices it's `up` (`Peers.announce`), which dial it at once. The app goes through another server quickly when a direct connection is slow to come, and keeps trying: once there is one, `Connections.moveToDirect` moves calls over and closes the detoured streams, whose owners open them again from where they left off.

A phone stops an app that's out of sight, timers and all, and its connections die without a word. When it's back (`onComeback` in `apps/web/src/lib/comeback.ts`), `Servers.recheck` has the relays' connections work again first (`RelayPool.wake`), as offers and answers go through them, and then checks or redials each server. For when the phone closed the app altogether, the app keeps the mesh's records (`MeshSync.restore`), so it dials before the relays have sent them again.

A relay connection can also die without a word while nobody sleeps, and whoever only listens never finds out: a node would be deaf to every offer from then on. So nodes and the app ask each quiet relay something once a minute (`RelayPool.keepAlive`), connect again to those that don't answer, and a node that was cut off tells the account's devices it's `up` again. Whether a server is still there is asked with `peer.ping`, never `peer.info`, which can wait on a harness.

The app remembers which servers took another to reach (`Connections.remember`), and tries that way almost at once the next time. For a day after reading the relays in full it asks them only for newer records (`MeshSync.start`).

**Thread model** (`core/src/events.ts`). A thread is made of turns, and each turn of items. An item goes started → deltas → completed. **Durable** events (`Envelope`, numbered per thread by `seq`) are stored in the node's SQLite log. **Live** events (`item.delta`, `thread.activity`) are only streamed. `summarize()` turns events into `ThreadMeta`, and nodes and clients both use it. Harness adapters only *translate* into `HarnessEvent` (`harness/harness.ts`). `Threads` stamps turn ids, stores and broadcasts. A user message's item id is the `turnId` it was sent with, and a node takes each once (`ThreadMeta.messageIds`), so a client may send it again after losing the connection. Messages waiting for a turn are kept in the log's `waiting` column. A harness can also start a turn itself (`turn.began`, recorded as `turn.started` with `origin: 'harness'`), when a background task the agent left running wakes it.

**Orchestrator ownership** (the newest architecture, see the recent commits). Children report every thread event up over `child-threads`, and the orchestrator stores them in its own `meshd.db`. List, history, live stream, archive and delete are all served by the orchestrator, even while the child's container is suspended. Messages, stops, approvals, diffs and `fs.*` with a `threadId` are proxied to the child (`callChild`), which wakes it. When the child can't be reached, the call fails with `RpcError.UNREACHABLE` and the app keeps the message in its outbox. Children from labelled images (and host-runtime children) are **private** (`meshd/src/directory.ts`): they're never published to Nostr and hold no mesh key. They're signalled through the runtime (`ContainerRuntime.exchange`), and their server grants their SSH and delegation access locally. See meshd's README.

**Web app.** State lives in **class services** (`src/services/*`, composed in `services/app.ts`, reached through `useAppService()`), not in composables. There is no route table. `scene.ts` uses `@native-vue-router/core` origin views, with ChatPage as the root. `services/messages.ts` builds conversations from event streams (`lib/thread-projection.ts` keeps each up event by event: a message or part that hasn't changed must stay the same object, and one that has must be a new one, as that's what Vue goes by), and sends messages: each is in the outbox (`services/outbox.ts`, kept on the device) until its thread shows it. `services/connections.ts` dials only servers, never their children. The app follows the streams only of the threads opened last and those with a message on its way (`Messages.wanted`); how the others are doing comes from the `threads` channel, and recent ones are fetched once their agent is done.

**Notifications** (`meshd/src/push/`, `apps/web/src/services/notifications.ts`). Each server sends its own, by Web Push, encrypted for the device. Every device makes its own VAPID keys and gives them to its servers with `push.subscribe`; when a server that has them is revoked, the device subscribes again with new ones. Servers decide what to send from the events they record (`onRecorded`), and apps tell them what the user is looking at with `push.presence`. The service worker is generated by `apps/web/tools/service-worker.ts`. The desktop app's window has no push service, so there are none there.

**Desktop.** The Rust side (`src-tauri/src`) handles the window, tray, environment install and updates. The supervisor (`apps/desktop/supervisor`, in TypeScript) runs on the environment's Node and owns the server processes. It talks JSON lines over stdin/stdout. The web app reaches the desktop app through `window.patisserieDesktop` (`bridge.js`).

## Commands

Need Node ≥ 22.13. Run them from the repository root.

```sh
npm install
npm run check                       # typecheck all + vitest in core, meshd, orchestrator, web, site (~1 min, all should pass)
npm test -w @patisserie/meshd       # one package; or `npx vitest run test/foo.test.ts` inside it
npm run build                       # esbuild bundles of meshd and orchestrator, plus the web build
npm run relay                       # in-memory dev Nostr relay on ws://localhost:7777
npm run web                         # Vite dev server
MESHD_ACCOUNT=npub1… MESHD_RELAYS=ws://localhost:7777 npm run meshd
npm run smoke -w @patisserie/orchestrator          # Docker end to end (needs `npm run images`)
npm run smoke:local -w @patisserie/orchestrator -- host|docker|apple
```

meshd's tests (`mesh.integration.test.ts`, `children.test.ts`, …) spin up a whole in-process mesh against the dev relay (`startRelay(0)` from `@patisserie/core/dev-relay`). Prefer writing tests that way over mocking transport. In async tests, wait for a condition rather than sleeping for a fixed time, because CI is slow.

## Conventions and gotchas

- **Stay compatible with older peers.** Nodes, images, desktop apps and the hosted web app all update independently. New behaviour is gated on a `Capability` (e.g. `children`, `update`) or on a field being present. Older peers get the old path ("passed through as before"). Never assume both ends run the same version, and don't break the wire format of `Api`, `ThreadEvent`, `ChildMessage` or mesh records.
- **Authorization lives in `meshd/src/handlers.ts`.** Check `caller.admin`, parent and child relationships, and grant scopes when adding an RPC method. Add its type to `core/src/api.ts` too. A bridge node (`MESHD_BRIDGE=1`) refuses anything not in `BRIDGE_ANSWERS`.
- **Duplicated type:** `apps/web/src/services/desktop.ts` copies `apps/desktop/src/shared/api.ts`. Change both together.
- **Generated code:** `packages/meshd/src/harness/codex/protocol/**` comes from `npm run codex-types -w @patisserie/meshd`. Don't edit it by hand.
- One meshd per machine (it's guarded by `meshd.sock`). State goes in `$XDG_DATA_HOME/meshd` and runtime files in `$XDG_RUNTIME_DIR/meshd`.
- **Who runs as whom in a container.** meshd in a thread container is root, but on Docker (unless it's rootless or remaps users) the agent and the checkpoints' git run as the owner of the thread's folder (`MESHD_RUN_AS`, `meshd/src/thread-user.ts`), so what they write on the host is the user's. Anything meshd starts or writes for the agent goes through `asThreadUser` or `giveToThreadUser`; use `agentHome()`, not `homedir()`, for the agent's home. The Apple runtime and older images still run everything as root, which is why git's `safe.directory` stays set in the container env.
- **Code style:** strict TS (`noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, so no enums or parameter properties). There's no linter or formatter config, so match the surrounding file: core, meshd and orchestrator use single quotes and no semicolons; web services mostly use double quotes and semicolons. Dependencies are injected through `*Deps` constructor objects.
- **Comments** are plain-English prose explaining *why*, in the existing voice. Doc-comment exported types and fields. Keep the READMEs accurate when behaviour they describe changes.
- **Commit messages** are one or two sentences describing the user-visible behaviour change and why (see `git log`), with no `feat:` prefixes.
- **Releases** are tag-driven: `environment-v*` (meshd, orchestrator, supervisor, images) and `desktop-v*` (the app, whose version must match `apps/desktop/package.json`). An environment release's manifest is signed with the desktop updater's key, and servers that update themselves refuse one that isn't (`apps/orchestrator/src/updates/signature.ts`). The web app deploys from `main` through `pages.yml`.
