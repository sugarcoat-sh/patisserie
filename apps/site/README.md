# @patisserie/site

Patisserie's landing page: one static page, with the app itself running in it on made-up servers.

`npm install` at the repository root installs it with the rest of the workspace; run the commands below in this folder (or `npm run site` from the root).

```sh
npm run dev
npm run build        # to dist/
npm run preview      # what was built
npm run typecheck
npm test
npm run shots        # take the pictures of the app again (see tools/shots.mjs)
```

## Where it can go

The build only uses relative addresses, so `dist/` works at the root of a domain or in a folder of one, on any static host. Two variables are read as it's built:

| Variable | What for |
| --- | --- |
| `SITE_URL` | Where the page will be, as in `https://example.com/`. Adds its canonical address and the picture that comes with a link to it (`public/social.jpg`), which need whole addresses. Without it they're left out. |
| `VITE_APP_URL` | Where the app is: its buttons, and the desktop downloads (`/desktop/latest.json`). `https://patisserie.sugarcoat.sh` unless set. The QR code in `index.html` is drawn for that address, so draw it again if it changes. |

Nothing deploys it yet. Before putting it on the app's own domain, know that:

- The app's service worker answers every page there with the app (`ELSEWHERE` in `apps/web/tools/service-worker.ts` lists what it leaves alone), so people who have the app would never see a landing page at `/`.
- An account's keys are in the browser's storage for that domain. Moving the app to another one signs everybody out, and installed apps and the desktop app go on opening the old address.

## The page

`index.html` has all the words, and reads fine without JavaScript. Each script adds one thing: the demo (`demo-frame.ts`), the box that things move in and out of (`containers.ts`), the twine that can be snipped (`mesh.ts`, with the way messages take in `routes.ts`), and the newest release's downloads (`downloads.ts`). It asks nothing of anyone but the app's domain, for those downloads: fonts are its own.

## The demo

`demo/` is the app from `apps/web/src`, put together by `src/demo/app.ts` as the app's own `App.from` does, on nothing outside the page:

- **Storage and the relay are in memory** (`memory.ts`), so it never touches a real account, even on the app's own domain. The mesh's records are real ones, signed and sealed with keys made as it opens.
- **Servers are scripts** (`server.ts`). They answer the RPC methods and channels a real one does, typed by core's `Api`, and their agents act out turns.
- **What they act out** is in `story.ts`.

As it's the app's own code, it changes when the app does. When a service is added to `App`, add it to `src/demo/app.ts`; the type check says so.

`demo/?embedded` waits until it can be seen, and leaves the focus to the page around it. `theme`, `thread` and `pace` set how it looks, which thread is open, and how fast agents work.
