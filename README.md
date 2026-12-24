# Patisserie

A decentralised mesh of agent nodes, driven from a web app. Nodes find each other through Nostr relays, talk over WebRTC, and run coding agents (Claude Code, Codex, pi, Google's Antigravity CLI) in threads you can watch and steer from any of your devices. There is no central server: relays and STUN are interchangeable and yours to choose.

## Layout

One repository, one `npm install`: an npm workspace with a single lockfile at the root. Libraries live in `packages/`, the things you run or ship in `apps/`. Each has its own `package.json`, tsconfig and README, and uses the others from the workspace (`"@patisserie/core": "*"`).

| Folder                                     | What it is                                                                                         | Depends on    |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------- | ------------- |
| [`packages/core`](packages/core)           | Keys, mesh records and authority (`foldMesh`), mesh-key rotation, the vault, WebRTC transport, JSON-RPC, the thread event model, the RPC `Api`. A dev relay for tests and local use. | |
| [`packages/meshd`](packages/meshd)         | The node runtime: joins the mesh, serves RPC and event streams, runs harness sessions, bridges SSH, handles link requests, spawns child nodes. | core |
| [`apps/orchestrator`](apps/orchestrator)   | `meshd` that starts a child node per thread: in a container (Docker, or Apple's containers on macOS) or as a plain process. Holds the compose stack and the smoke tests. | core, meshd |
| [`apps/node`](apps/node)                   | The image a spawned thread runs in (`patisserie/node`). Only a Dockerfile: it's built from meshd's bundle. | meshd (its bundle) |
| [`apps/web`](apps/web)                     | The Vue app: account, pairing, adoption, credentials, links, threads, chat.                        | core |
| [`apps/site`](apps/site)                   | The landing page, with the app running in it on made-up servers.                                   | core, web |
| [`apps/desktop`](apps/desktop)             | The Tauri app for macOS and Linux: the web app in the system's webview, plus local environments (orchestrators on this computer, downloaded with only the agents picked), in the tray. | everything above |

Everything runs on Node (22.13 or later, Alpine included). meshd and the orchestrator are bundled with esbuild into single `.mjs` files (`npm run build`); the npm packages they leave out (WebRTC, the Claude CLI, Docker's client) are installed beside the bundle for the platform it runs on. The images are built from those bundles.

## Building

Needs Node 22.13 or later. From the repository root:

```sh
npm install          # every package, once
npm run build        # meshd and orchestrator bundles, the web build
npm run check        # typecheck everything, then run the tests
npm run desktop      # the desktop app, built and running (needs Rust: see apps/desktop)
npm run dist         # the desktop app, packaged for this platform (see apps/desktop)
npm run images       # the orchestrator's and the thread's Docker images
```

Any package's own scripts run from the root with `-w`, as in `npm test -w @patisserie/meshd`, or from its folder as before.

## Trying it locally

Needs `git` too; `sshd` and `socat` for the SSH bridge. In three terminals, from the root:

```sh
npm run relay                                                # ws://localhost:7777, or use public relays
npm run web                                                  # create an account; copy its ID from Settings → Account
MESHD_ACCOUNT=npub1… MESHD_RELAYS=ws://localhost:7777 npm run meshd
```

`meshd` prints its fingerprint. In the app, Settings → Servers → *Waiting to be adopted*: check the fingerprint matches and adopt it. Without Docker, threads run directly on the node, in whatever folder you pick, so one meshd on your laptop is a general agent for the whole machine. For the Docker setup, see [apps/orchestrator](apps/orchestrator); for running servers from the desktop app, [apps/desktop](apps/desktop).

## Using it

- **Harnesses.** Claude Code runs through its SDK. Codex (`codex app-server`) and pi (`pi --mode rpc`) are used from the PATH, or installed into the harness cache the first time a node starts. The Antigravity CLI (`agy acp`, the Agent Client Protocol) is used from the PATH or `~/.local/bin`, or installed into the harness cache with Google's own install script; it signs in with its own Google sign-in (a Google AI subscription; Settings → Credentials signs a server in, its thread containers sharing it as they share Codex's) or a `GEMINI_API_KEY` from the vault (see meshd's README for what Google's terms allow). The app lists the models each server actually offers; for Claude, those its Claude Code lists, then the other models this release knows.
- **Credentials.** Settings → Credentials is the vault: environment variables such as `CLAUDE_CODE_OAUTH_TOKEN` or `OPENAI_API_KEY`, readable by your devices and no node. Saving pushes them to your servers, which hand them to the containers they start; a server that was away gets what changed when it's next connected. Harnesses run with them, so agents can read them too.
- **Secrets.** Settings → Secrets holds what agents should use without seeing: each one reaches a thread as a file (`$MESHD_SECRETS/<NAME>`), which the agent reads only inside the command that needs it, and can be limited to folders. An SSH private key is used by git too: add a deploy key's public half to GitHub and paste the private half here, and threads can clone and push. An agent that needs a secret it doesn't have runs `meshd request-secret <NAME> "<why>"`: the app asks you privately, and the value goes to the thread's server only, never into the conversation. This keeps secrets out of transcripts and the model's context; it doesn't stop an agent that sets out to read one.
- **Questions.** When an agent needs you to decide something, it asks in the conversation: Claude with its AskUserQuestion tool, Codex with request_user_input, and any harness with `meshd ask-user "<question>" --option "<label>: <meaning>" …`. Pick an option or write your own answer; a password question's answer goes to the agent and isn't kept in the thread. Writing to the agent in the chat instead answers it too.
- **Pages.** An agent can show you something visual or interactive (a chart, a demo, a mockup) by writing one self-contained HTML file and running `meshd show-page <file.html>`. It shows inline in the conversation, in the app's colours, in a sandboxed frame that can't reach the app, its storage or your keys, and can only load libraries from a few CDNs; a page that navigates away is stopped. Showing the same file again makes a new version: the latest stands in the conversation, and you can step back through earlier ones. A page keeps what you do with it (a calculator's inputs, say), so it comes back as you left it on any device, and the agent is told what you left it in with your next message; a button in it can send the agent a message for you. A page is the agent's work, so treat what it asks of you as you would the agent itself. Pages Claude publishes to claude.ai with its Artifact tool show as a link.
- **Attachments and videos.** Images you attach go to the agent as images. Anything else (a screen recording, a PDF) is uploaded to the thread's folder, under `.patisserie/attachments/`, which git ignores, and the agent is told where it is: a model can't watch a video, but an agent can pull frames from it with ffmpeg and look at those. A video the agent makes or finds shows in the conversation when it puts it in a reply as a markdown image (`![demo](out/demo.mp4)`), which agents are told they can do; videos also play in the file viewer, and in the message you attached them to. They're read from the thread's server a piece at a time, up to 512 MB; a server from before this plays only those up to 8 MB.
- **Home files.** Settings → Files holds config for any harness, at a path in the home folder: `~/.claude/settings.json` (to drop Claude's co-author line, say), `~/.codex/config.toml`, or a homemade harness's own. Each thread container gets them in its home folder before the agent starts, in place of what's there, and they can be limited to folders. Only threads in containers (Docker, Apple's) get them: a server that runs threads on the machine itself (the host runtime, or a plain meshd) runs them as you, with your own files, and never writes these.
- **Skills.** Settings → Skills & MCP holds skills: folders of instructions (a `SKILL.md`, and the scripts and references that go with it) which agents read when a task calls for them. Write one there, take one from a folder on your device, or pick from a git repository, which one of your servers looks through (with the SSH keys in your secrets that are for every thread). What you take from a repository stays as it was at that commit until you press Update. Every harness gets them, from each thread's next message, in containers and on the machine itself, beside any the project or the machine has; they can be limited to folders and to agents, or switched off. In Claude Code they're named `patisserie:<skill>`. An agent does what a skill says with everything the thread can reach, so only add ones you trust.
- **MCP servers.** The same page holds MCP servers: a command to run beside the agent, or an address. Paste the JSON from a server's own instructions, or fill it in. Name a secret where a token goes (`${GITHUB_TOKEN}`): the thread's server puts it in as the agent starts, so it isn't in the config, on a command line or in the conversation, and a thread that doesn't get that secret goes without the server and says so. Claude Code, Codex and the Antigravity CLI take them; pi doesn't. A command runs where the thread does, so it has to be there: the thread image has Node (`npx`), not Python's `uvx`. Servers that need you to sign in through a browser aren't supported yet, only ones that take a token.
- **Devices.** Settings → Devices → *Add a device* pairs a new device by QR code or by swapping codes. Adding or removing a device takes the account key (your 24 words); a device can keep it, or ask each time. Removing a device rotates the mesh and vault keys.
- **Notifications.** Settings → General → *Notify this device* has your servers tell a phone or browser when a thread is done or needs you, with the app closed too. On an iPhone or iPad, add the app to the Home Screen first. Each server sends its own through the browser's push service (Apple's, Google's or Mozilla's), encrypted, so the service can't read them. You aren't notified of the thread you're looking at, and while you're using one device the others stay quiet. The desktop app can't show them yet.
- **Links.** A link A → B lets agents on A `ssh b.mesh`. Draw them in Settings → Links. An agent can ask for one itself with `meshd request-link <node> "<why>"`: inside its spawner's own links it is granted at once, otherwise it waits in Settings for you.

## Checks

`npm run check` at the root typechecks every package and runs the tests (core, meshd, orchestrator and web have them). CI does so on Node 26, and runs the tests on Node 22 as well, which is what servers run on; the site and every release wait for it. `npm run smoke -w @patisserie/orchestrator` tests the Docker stack end to end, and `npm run smoke:local -w @patisserie/orchestrator -- host|docker|apple` an orchestrator on this machine with each runtime.

## Earlier protocol notes

These were the starting notes, kept for reference; the design doc supersedes them where they differ (adverts are signed rather than per-device encrypted, for one).

- **User identity:** `uPriv/uPub` is the root identity; it authorizes devices and adopted servers.
- **Device identity:** Each client has its own `dPriv/dPub`, signed by `uPriv`.
- **Server discovery:** Clients can see all publicly advertised servers, but treat them as untrusted.
- **Server adoption:** The user explicitly adopts a server by signing its `sPub` with `uPriv`.
- **Per-device rendezvous:** Each `(server, device)` pair derives a unique address from `DH(sPriv, dPub)`.
- **Nostr storage/signaling:** Servers publish encrypted per-device adverts and WebRTC signaling messages through Nostr.
- **Connection authorization:** A client only connects if the server presents a valid authorization signed by `uPriv`.
- **WebRTC session:** Each device/server connection uses its own `sessionId`, avoiding ambiguity and stale signaling races.
- **New device pairing:** An existing device shows a one-time QR code that bootstraps an encrypted transfer of account state to the new device.
- **Revocation:** Removing a device or server means updating/revoking its signed authorization so future connections are rejected.
