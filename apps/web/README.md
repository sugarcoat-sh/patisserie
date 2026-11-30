# @patisserie/web

The Patisserie app (Vue 3 and Vite): account and pairing, adopting servers, credentials, links, threads and chat. It talks to nodes over the mesh, so it needs no server of its own: the static build can be hosted anywhere.

It links `@patisserie/core` from `../core`, so install that first.

```sh
npm install
npm run dev
npm run build        # to dist/
npm run typecheck
npm test
```

`docker-compose.yml` runs the dev server and serves the build behind Traefik. It mounts `../core` beside the app so the link resolves.

App state lives in class services, reached through `useAppService()`, rather than composables.
