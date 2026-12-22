# @patisserie/web

The Patisserie app (Vue 3 and Vite): account and pairing, adopting servers, credentials, links, threads and chat. It talks to nodes over the mesh, so it needs no server of its own: the static build can be hosted anywhere.

`npm install` at the repository root installs it with the rest of the workspace; run the commands below in this folder.

```sh
npm run dev
npm run build        # to dist/
npm run typecheck
npm test
```

`docker-compose.yml` runs the dev server and serves the build behind Traefik. It mounts the whole repository, since the app uses `@patisserie/core` from the workspace.

App state lives in class services, reached through `useAppService()`, rather than composables.

Threads, conversations, drafts, unsent messages and what turns changed are kept on the device (localStorage
and IndexedDB), so the app opens with them. Signing out reloads the app, which clears them all when it
starts signed out; settings stay.

A reply streams in faster than a phone can draw a long conversation, so only what changed is worked out
and drawn, once a frame. `src/lib/thread-projection.ts` keeps each conversation up event by event, and
hands back the same objects for messages with nothing new; replies are put on the page a block at a time
(`src/lib/patch-blocks.ts`). A conversation is read from the device when it's opened, and written in
pieces of a hundred events (`src/services/conversation-cache.ts`), so saving never copies a long one whole.

Only the last few threads you opened, and those a message is on its way to, are followed as they go.
What's said in any other from the last week is fetched once its agent is done, one thread at a time, so it
opens at once and without its server. What the app missed comes compressed. The changes a turn made are
only asked for when it's about to be seen, as that can wake the thread's container.

A message is in the outbox (`src/services/outbox.ts`) from when it's sent until its thread shows it, so a
lost connection, a reload or a server that's away loses none. Each has an id it's always sent with, and a
server that keeps ids takes it once, so it's sent again whenever its answer was lost. To an older server
it isn't: the app looks for it in the thread once it's back, and otherwise asks the user. A message the
thread turned down (something happened first) waits for the user too, and holds up what's behind it.

A server that restarts says so to the account's devices, so the app is back on it in a moment (one from
before that is found within half a minute). A server that can't be reached directly is reached through
another, and the app moves to a direct connection when it gets one: it keeps trying, and tries again when
the device changes networks.

Each browser tab has a connection of its own to each server. Servers from before that keep only a
device's latest, so with one of those, two tabs take it from each other in turn.

Pages agents show run in a sandboxed frame (`src/lib/page-frame.ts`), filled with `srcdoc`, or a `blob:`
URL in the desktop app, whose releases up to 0.1.3 refuse `about:srcdoc` as a place to go.

Settings → Credentials → Thread title model lets you choose any harness and model advertised
by a connected server, or turn title generation off. Save and push the setting to apply it to
new Codex threads. Automatic uses Codex and prefers Luna, then Terra, then Sol. You can also
opt in to sending opening prompts from other agents to the selected title model.
