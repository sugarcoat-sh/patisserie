# @agint/core

What every Agint package shares: keys, Nostr plumbing, mesh records and how they fold into authority (`foldMesh`, `MeshSync`), mesh-key rotation, the vault, the WebRTC transport, JSON-RPC, the thread event model and the RPC `Api` between apps and nodes.

It runs anywhere: no Node, Bun or DOM globals in `src`. It ships as TypeScript source, which Bun and Vite take as is.

```sh
npm install
npm run typecheck
npm test
npm run relay        # an in-memory Nostr relay on ws://localhost:7777, for development only
```

The relay can also be started from tests with `import { startRelay } from '@agint/core/dev-relay'` (Bun only).
