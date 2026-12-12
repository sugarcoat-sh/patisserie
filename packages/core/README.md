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

## Relay traffic

MeshSync uses the live subscription's initial replay to load the mesh. Servers and devices check
for missing records once after a random delay of one to five minutes, then every six hours. A relay
must finish its inventory query and a separate check of up to 50 omitted event IDs. If the check
finds even one of them, the inventory was incomplete and repair skips that relay. Otherwise it
sends up to 20 records, a second apart, stopping at the first failure. A write refusal pauses
publishes to that relay for five minutes. Subscription retries back off from ten seconds to five
minutes. Children never run repair.

## Large messages

WebRTC channels split oversized messages into binary chunks. The low two bits of the flags byte
identify text and the final chunk. The upper six bits count from 1 to 63 and wrap within each
message. This lets the receiver restore order when the native binding delivers nearby callbacks
out of order. Older senders leave those bits zero, so their chunks are still read in arrival order.
Older receivers ignore the counter. Both ends must support numbering to correct reordered chunks.
