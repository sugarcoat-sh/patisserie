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
