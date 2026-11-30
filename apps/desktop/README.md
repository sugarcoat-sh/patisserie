# @patisserie/desktop

Patisserie for macOS and Linux: the hosted web app (https://www.patisserie.harvmaster.com) in a [Tauri](https://tauri.app) window (the system's own webview: WebKit on macOS, WebKitGTK on Linux), plus **local environments**, servers on this computer. The app is only the window: the web app isn't built into it, so it's always the current one, and needs the network to open. What servers run on is the **local environment**, which the app downloads and installs the first time someone adds one, instead of shipping it:

- **Node.js**, from nodejs.org, checked against the SHA-256 in the environment's manifest
- **the package**: the supervisor, the orchestrator and meshd (about 250 KB of JavaScript, the same on every platform), `npm install`ed on the user's machine so its native module (WebRTC) suits it, and the thread image's build folder
- **the agents picked**: Claude Code, Codex and/or pi, `npm install`ed into the harness folder. Only the ones picked: a server set up with Codex alone never downloads Claude Code

So the app is small (a 5 MB `.deb`), only it needs signing and notarizing (Node.js comes signed and notarized by its publisher; the rest is JavaScript), and the environment updates on its own schedule.

## Adding a local environment

Settings → This computer → *Add local environment*: a name, the folder it's scoped to (threads start there, and container threads can only use folders inside it), the agents it offers, and how threads run:

- **Apple containers** (macOS 26+ on Apple silicon, with Apple's `container` installed): each thread in its own lightweight VM
- **Docker** (Docker Desktop, or Docker Engine on Linux): each thread in its own container
- **No container**: threads run directly as you, with your full access (the app says so before you pick it)

One button (*Install and start*) installs whatever's missing, with its progress shown, then starts the server. A server joins your account by itself: the app tells it the account and relays, and adopts it the moment it advertises, with a spawn grant covering its folder. Its agents are its own: meshd offers only those (`MESHD_HARNESSES`), and its threads too. Closing the window keeps servers running behind the tray (menu bar) icon; quitting stops them and their threads, and starting the app starts them (and their threads) again.

The thread image isn't pulled from a registry: Docker or `container build` builds `patisserie/node:desktop-<environment version>` from the package's `image/` the first time a server needs it, which takes a few minutes. Containers share a harness cache volume and the app's own Codex sign-in (in the app's data folder, `codex/`; never this computer's `~/.codex`). Servers without a container use your own `~/.codex`.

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

The window loads `PATISSERIE_WEB_URL` (when the app runs, else as it was built), by default the hosted app. Only that origin can call the app: a capability added at startup (`allow_web_app` in `src-tauri/src/lib.rs`) grants it `desktop_call` and the state event, and Tauri refuses commands from any other page; links elsewhere open in the browser. `bridge.js` defines `window.patisserieDesktop` on every load, and the web app uses it when it's there, as before. Because the web app and the app now update separately, `state()` says which API the app has (`api`: 2 has the environment and the choice of agents), and the app accepts a server without agents from an older web app (it gets all of them). To work on the web app and the desktop app together, run the web app's dev server and point the window at it: `PATISSERIE_WEB_URL=http://localhost:5173 npm run dev`.

## Building

Needs Rust (`rustup`), and on Linux Tauri's build dependencies: `sudo apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev libdbus-1-dev pkg-config`, plus `patchelf` for the AppImage.

```sh
npm install           # at the repository root, once
npm run dev           # build the environment, then run the app (debug), showing the hosted web app
npm run environment   # just the environment, into build/environment
npm run dist          # the app, packaged: .deb and AppImage on Linux, .app and .dmg on macOS
```

In development the app installs the environment from `build/environment` (rebuild it with `npm run environment` to try a change: a new version shows as an update). `PATISSERIE_ENVIRONMENT_FEED` (a URL, or a folder) points it elsewhere. `npm run environment`, then `cargo test -- --ignored` in `src-tauri`, installs the environment from there into a temporary folder, with Codex alone, and runs a server on it, without a window.

### Publishing the environment

`npm run environment` writes `manifest.json` and `meshd-<version>.tgz` to `build/environment`: upload both to one folder, and build the app with that folder's URL as `PATISSERIE_ENVIRONMENT_FEED`. The version is `PATISSERIE_ENVIRONMENT_VERSION`, else meshd's and the commit; the Node.js version is `PATISSERIE_NODE_VERSION`, else the one building it. The app checks the feed shortly after starting and every 6 hours; a different version shows as *Update to …* in Settings, and installing it stops the servers, swaps the new version in (a failed download leaves the old one working) and starts them again, reinstalling the agents at the versions that go with it. Where to host it is still open, as for app updates: the code that depends on it is `tools/environment.mjs` and `src-tauri/src/environment.rs`.

### Signing and notarizing (macOS)

With a **Developer ID Application** certificate in the login keychain, `npm run dist` signs with it (hardened runtime, `src-tauri/entitlements.plist`, which only asks for the microphone, for dictation); without one, it signs ad hoc, and the app opens with right-click → Open the first time. To notarize as well, set Apple credentials, which Tauri reads itself: `APPLE_ID` + `APPLE_PASSWORD` (an app-specific password) + `APPLE_TEAM_ID`, or `APPLE_API_ISSUER` + `APPLE_API_KEY` + `APPLE_API_KEY_PATH`. With `APPLE_KEYCHAIN_PROFILE` (`xcrun notarytool store-credentials`) instead, the dmg is notarized and stapled after it's built.

### App updates

The app updates itself with Tauri's updater, from a **feed**: a folder (URL) holding each release and an `update-<os>-<arch>-<bundle>.json` for it. Updates are signed: make a key pair once with `npx tauri signer generate`, then package with

```sh
PATISSERIE_UPDATE_FEED=https://downloads.example.com/patisserie \
PATISSERIE_UPDATE_PUBKEY="$(cat patisserie.key.pub)" \
TAURI_SIGNING_PRIVATE_KEY="$(cat patisserie.key)" npm run dist
```

and upload what `release/` gets (the installers, the update bundles and their `update-*.json`) to the feed. Without a feed the build doesn't update itself, and Settings says so. The app checks shortly after starting and every 6 hours, downloads by itself, and installs when you choose *Restart to update* (in Settings or the tray menu) or on your next quit; either way its servers stop first, like any quit. The AppImage, the .deb and the macOS app all update (macOS needs a signed app).

On Linux, WebKitGTK leaves WebRTC (how the app reaches servers) and the microphone off by default: the app turns them on for its window. They need a WebKitGTK built with WebRTC (2.40 or later, as current distributions ship).

`npx electron tools/icons.cjs` redraws the icons in `assets/`; `npx tauri icon assets/icon.png -o src-tauri/icons` then makes the app's.
