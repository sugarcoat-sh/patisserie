# @patisserie/desktop

Patisserie for macOS and Linux: the web app in a window, plus orchestrators running on this computer. Servers are set up in the app (Settings → This computer): a name, a workspace, and how threads run:

- **Apple containers** (macOS 26+ on Apple silicon, with Apple's `container` installed): each thread in its own lightweight VM
- **Docker** (Docker Desktop, or Docker Engine on Linux): each thread in its own container
- **No container**: threads run directly as you, with your full access (the app says so before you pick it)

A server joins your account by itself: the app tells it the account and relays, and adopts it the moment it advertises, with a spawn grant covering its workspace. Closing the window keeps servers running behind the tray (menu bar) icon; quitting stops them and their threads, and starting the app starts them (and their threads) again.

The thread image isn't pulled from a registry: the app ships its build folder (`apps/node/Dockerfile` and meshd's bundle) and Docker or `container build` builds `patisserie/node:desktop-<version>` the first time a server needs it, which takes a few minutes. Containers share a harness cache volume and the app's own Codex sign-in (in the app's data folder, `codex/`; never this computer's `~/.codex`), so signing Codex in once, on any server in containers, covers them all. Servers without a container use your own `~/.codex`.

## Building

```sh
npm install           # at the repository root, once
npm run dev           # stage (build web, meshd, the orchestrator), bundle the main process, run it
npm run dist          # the same, then package: AppImage and .deb on Linux, a dmg and zip on macOS (arm64)
```

`tools/stage.mjs` assembles `build/resources` (the web build, the server bundles with their native modules installed for this platform, and the image's build folder), so package on each platform you ship for. `tools/dist.mjs` then runs electron-builder (`electron-builder.yml`) with the signing and update settings below.

### Signing and notarizing (macOS)

With a **Developer ID Application** certificate in the login keychain, `npm run dist` signs with it (hardened runtime, `assets/entitlements.mac.plist`); without one, it signs ad hoc, and the app opens with right-click → Open the first time. To notarize as well, store an app-specific password for your Apple ID once, then package with that profile:

```sh
xcrun notarytool store-credentials patisserie --apple-id <apple id> --team-id <team id>   # asks for the app-specific password
APPLE_KEYCHAIN_PROFILE=patisserie npm run dist
```

(electron-builder also takes `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`, or an App Store Connect API key: `APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER`, for CI.)

### Updates

The app updates itself with electron-updater from a **feed**, set when packaging: `PATISSERIE_UPDATE_FEED`, electron-updater's publish options as JSON, or a URL for a plain HTTPS folder:

```sh
PATISSERIE_UPDATE_FEED=https://downloads.example.com/patisserie npm run dist
PATISSERIE_UPDATE_FEED='{"provider":"github","owner":"…","repo":"…"}' npm run dist
```

The feed is baked into the app (`resources/update-feed.json`), and `release/` gets the `latest-linux.yml` / `latest-mac.yml` it reads: upload them with the AppImage, .deb and mac zip to wherever the feed points. Without a feed the build doesn't update itself, and Settings says so. The app checks shortly after starting and every 6 hours, downloads by itself, and installs when you choose *Restart to update* (in Settings or the tray menu) or on your next quit; either way its servers stop first, like any quit. macOS updates need a signed app (ad hoc builds can't update). `PATISSERIE_UPDATE_FEED` set when running overrides the baked-in feed, for trying one out. Where to host releases is the open question: the code that depends on it is `tools/dist.mjs` (build side) and `src/main/updates.ts` (app side).

Orchestrators run on Electron's own Node (`ELECTRON_RUN_AS_NODE`), one process each, with their settings, state and logs under the app's data folder (`servers/<id>`).

Chromium's own logging (mostly WebRTC trying STUN on every network interface) is limited to fatal errors; `PATISSERIE_DEBUG=1` shows it all.

Without a display (CI, a server), `PATISSERIE_HEADLESS=1` skips the tray and renders offscreen: run with `--ozone-platform=headless --no-sandbox --remote-debugging-port=9333` and drive it over the DevTools protocol. `npx electron tools/icons.cjs` redraws the icons in `assets/`.
