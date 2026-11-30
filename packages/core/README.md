# @patisserie/core

What every Patisserie package shares: keys, Nostr plumbing, mesh records and how they fold into authority (`foldMesh`, `MeshSync`), mesh-key rotation, the vault, the WebRTC transport, JSON-RPC, the thread event model and the RPC `Api` between apps and nodes.

It runs anywhere: no Node or DOM globals in `src` beyond `WebSocket` and `crypto`, which browsers and Node 22 both have. It ships as TypeScript source, which esbuild, tsx and Vite take as is.

`npm install` at the repository root installs it with the rest of the workspace; run the commands below in this folder.

```sh
npm run typecheck
npm test
npm run relay        # an in-memory Nostr relay on ws://localhost:7777, for development only
```

The relay can also be started from tests with `import { startRelay } from '@patisserie/core/dev-relay'` (it's async: `const relay = await startRelay(0)`).
