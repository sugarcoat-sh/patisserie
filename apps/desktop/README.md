# @patisserie/desktop

Patisserie for macOS and Linux: the hosted web app (https://patisserie.sugarcoat.sh; `npm run dev` shows the development server, https://www.patisserie.harvmaster.com) in a [Tauri](https://tauri.app) window (the system's own webview: WebKit on macOS, WebKitGTK on Linux), plus **local environments**, servers on this computer. The app is only the window: the web app isn't built into it, so it's always the current one, and needs the network to open. What servers run on is the **local environment**, which the app downloads and installs the first time someone adds one, instead of shipping it:

- **Node.js**, from nodejs.org, checked against the SHA-256 in the environment's manifest
- **the package**: the supervisor, the orchestrator and meshd (about 250 KB of JavaScript, the same on every platform), `npm install`ed on the user's machine so its native module (WebRTC) suits it, and the thread image's build folder
- **the agents picked**: Claude Code, Codex and/or pi, `npm install`ed into the harness folder (Antigravity isn't on npm: its servers install it with Google's own install script when they first use it). Only the ones picked: a server set up with Codex alone never downloads Claude Code. Its servers keep Claude Code and Codex up to date between environments themselves, from npm (see meshd's README)

So the app is small (a 5 MB `.deb`), only it needs signing and notarizing (Node.js comes signed and notarized by its publisher; the rest is JavaScript), and the environment updates on its own schedule.

## Adding a local environment

Settings → This computer → *Add local environment*: a name, the folder it's scoped to (threads start there, and container threads can only use folders inside it), the agents it offers, and how threads run:

- **Apple containers** (macOS 26+ on Apple silicon, with Apple's `container` installed): each thread in its own lightweight VM
- **Docker** (Docker Desktop, or Docker Engine on Linux): each thread in its own container
- **No container**: threads run directly as you, with your full access (the app says so before you pick it)

One button (*Install and start*) installs whatever's missing, with its progress shown, then starts the server. A server joins your account by itself: the app tells it the account and relays, and adopts it the moment it advertises, with a spawn grant covering its folder. Its agents are its own: meshd offers only those (`MESHD_HARNESSES`), and its threads too. Closing the window keeps servers running behind the tray (menu bar) icon; quitting stops them and their threads, and starting the app starts them (and their threads) again.

To save power, local servers suspend idle threads after five minutes by default, checked once a minute. Sending a message wakes the thread, so the first reply may take a little longer. Threads with background work or scheduled compaction stay awake. Set `MESHD_CHILD_IDLE_MINUTES` when launching the app to change the delay (`0` disables idle suspension).

The thread image isn't pulled from a registry: Docker or `container build` builds `patisserie/node:desktop-<environment version>` from the package's `image/` the first time a server needs it, which takes a few minutes. Containers share a harness cache volume and the app's own Codex and Antigravity sign-ins (in the app's data folder, `codex/` and `antigravity/`; never this computer's `~/.codex` or `~/.gemini`, and Antigravity's kept in a file there rather than the Keychain). Servers without a container use your own `~/.codex` and Antigravity sign-in.

## How it fits together

```
src-tauri/            the app (Rust): window, tray, installer, app updates
  src/lib.rs            window, tray, quitting, and desktop_call: the web app's calls, by name
  src/bridge.js         window.patisserieDesktop (src/shared/api.ts), over Tauri's IPC
  src/environment.rs    the local environment: manifest, downloads, unpacking, npm, updates
  src/supervisor.rs     starts the supervisor and talks to it
src/shared/api.ts     the API the web app sees (apps/web/src/services/desktop.ts keeps a copy)
supervisor/           the supervisor (TypeScript, shipped in the environment): runs the servers
tools/                building the environment and the packaged app
```

The **supervisor** runs on the environment's Node and owns the servers (their settings in `servers.json`, their processes, logs and restarts). The app starts it once the environment is installed and talks to it over stdin/stdout, a JSON message a line; when the app goes, its stdin closes and it stops the servers. It lives in the environment rather than the app so that fixes to running servers ship with meshd, not as app releases.

Data is where the Electron app kept it (`~/.config/Patisserie`, `~/Library/Application Support/Patisserie`), so servers set up there carry over: the app lists them, and offers to install the environment they need. The web app's own storage doesn't carry over (Electron's Chromium and the system webview keep it separately), so the account has to be added to the app again, as a new device.

### The web app

The window loads `PATISSERIE_WEB_URL` (when the app runs, else as it was built), by default the hosted app: https://patisserie.sugarcoat.sh in a release build, the development server (https://www.patisserie.harvmaster.com) in a debug one. Only that origin can call the app: a capability added at startup (`allow_web_app` in `src-tauri/src/lib.rs`) grants it `desktop_call` and the state event, and Tauri refuses commands from any other page; links elsewhere open in the browser. `bridge.js` defines `window.patisserieDesktop` on every load, and the web app uses it when it's there, as before. Because the web app and the app now update separately, `state()` says which API the app has (`api`: 2 has the environment and the choice of agents, 4 the Antigravity CLI among them), and the app accepts a server without agents from an older web app (it gets all of them). To work on the web app and the desktop app together, run the web app's dev server and point the window at it: `PATISSERIE_WEB_URL=http://localhost:5173 npm run dev`.

## Building

Needs Rust (`rustup`), and on Linux Tauri's build dependencies: `sudo apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev libdbus-1-dev pkg-config`, plus `patchelf` for the AppImage.

```sh
npm install           # at the repository root, once
npm run dev           # build the environment, then run the app (debug), showing the hosted web app
npm run environment   # just the environment, into build/environment
npm run dist          # the app, packaged: .deb and AppImage on Linux, .app and .dmg on macOS
```

In development the app installs the environment from `build/environment` (rebuild it with `npm run environment` to try a change: a new version shows as an update). `PATISSERIE_ENVIRONMENT_FEED` (a URL, or a folder) points it elsewhere. `npm run environment`, then `cargo test -- --ignored` in `src-tauri`, installs the environment from there into a temporary folder, with Codex alone, and runs a server on it, without a window.

## Releasing

Releases are built by GitHub Actions and published at **https://patisserie.sugarcoat.sh** (GitHub Pages): the web app (`apps/web`, with a Download section in Settings), the desktop app's installers and update feed (`/desktop/`), and the environment (`/environment/`). Apps download from the site, not from the releases, so where releases live can change without them noticing. The app and the environment release separately:

```sh
git tag environment-v0.1.1 && git push origin environment-v0.1.1   # the environment (.github/workflows/environment.yml)
git tag desktop-v0.1.0 && git push origin desktop-v0.1.0           # the app, at apps/desktop/package.json's version (.github/workflows/desktop.yml)
```

Each builds, makes a GitHub release of that tag, then republishes the site from the newest release of each kind (`.github/workflows/pages.yml`, which can also be run by hand). A new environment shows in apps as *Update to …* within 6 hours; a new app downloads by itself and installs on *Restart to update* or the next quit. Both workflows can be run by hand to build without releasing.

The desktop build needs these in the repository's settings (Secrets and variables → Actions):

| Name | Kind | What |
| --- | --- | --- |
| `APPLE_CERTIFICATE` | secret | The Developer ID Application certificate with its private key, exported from Keychain Access as a .p12, base64 (`base64 -i cert.p12 \| pbcopy`) |
| `APPLE_CERTIFICATE_PASSWORD` | secret | The password the .p12 was exported with (leave it out if it has none) |
| `APPLE_SIGNING_IDENTITY` | variable | The certificate's name, e.g. `Developer ID Application: Harvey Zuccon (G698BP272N)` |
| `APPLE_ID` | secret | The Apple ID that notarizes |
| `APPLE_PASSWORD` | secret | An app-specific password for it (appleid.apple.com → Sign-In and Security) |
| `APPLE_TEAM_ID` | secret | The team, e.g. `G698BP272N` |
| `TAURI_SIGNING_PRIVATE_KEY` | secret | The private key that signs updates, matching `updater-key.pub` |

GitHub Pages: Settings → Pages → Source *GitHub Actions*, custom domain `patisserie.sugarcoat.sh` (with a DNS `CNAME` record for it pointing to `sugarcoat-sh.github.io`), and *Enforce HTTPS*.

### Update signing

Updates are signed with a minisign key pair (`npx tauri signer generate`). The public key is `updater-key.pub`, built into every app; the private key belongs in the `TAURI_SIGNING_PRIVATE_KEY` secret and somewhere safe. Losing it means installed apps can't be updated any more (they'd have to be reinstalled); replacing it the same. Apps only take an update signed for the version it announces, so an old release can't be passed off as new. The same key signs the environment's manifest (`tools/sign-environment.mjs`, run by the Environment workflow), which servers in Docker check before they update themselves. The desktop app doesn't check that one yet.

### Building a release by hand

`npm run dist` reads the same settings from the environment: `PATISSERIE_ENVIRONMENT_FEED`, `PATISSERIE_UPDATE_FEED` with `TAURI_SIGNING_PRIVATE_KEY`, and Apple's (see `tools/dist.mjs`). On a Mac with the Developer ID in the keychain it signs with it (hardened runtime, `src-tauri/entitlements.plist`, which only asks for the microphone, for dictation); without one, it signs ad hoc, and the app opens with right-click → Open the first time. To notarize as well, set `APPLE_ID` + `APPLE_PASSWORD` + `APPLE_TEAM_ID` (Tauri notarizes as it builds), or use a notarytool keychain profile (`xcrun notarytool store-credentials patisserie` once, then `APPLE_KEYCHAIN_PROFILE=patisserie npm run dist`): the dmg is notarized after it's built, the dmg and app stapled, and the update bundle made again from the stapled app.

On Linux, WebKitGTK leaves WebRTC (how the app reaches servers) and the microphone off by default: the app turns them on for its window. They need a WebKitGTK built with WebRTC (2.40 or later, as current distributions ship).

`npx electron tools/icons.cjs` redraws the icons in `assets/`; `npx tauri icon assets/icon.png -o src-tauri/icons` then makes the app's.
