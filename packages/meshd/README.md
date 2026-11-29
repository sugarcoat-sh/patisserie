# @agint/meshd

The node runtime. It joins an account's mesh, serves RPC and event streams to the account's devices, and runs coding-agent harnesses in threads: Claude Code through its SDK, Codex through `codex app-server`, and pi through `pi --mode rpc`. It also bridges SSH along links, handles link requests (`meshd request-link`), and spawns child nodes through a pluggable `ContainerRuntime`.

Needs [Bun](https://bun.sh); `sshd` and `socat` for the SSH bridge. It links `@agint/core` from `../core`, so install that first.

```sh
npm install
MESHD_ACCOUNT=npub1… MESHD_RELAYS=wss://… npm start
npm run typecheck
npm test             # an in-process mesh: adoption, spawning, links, key rotation
```

State lives in `$XDG_DATA_HOME/meshd` (node key, event log, harness installs); runtime files (sockets, credentials) in `$XDG_RUNTIME_DIR/meshd`. `src/config.ts` lists every `MESHD_*` variable.

As a library, `startMeshd` takes the config and an optional container runtime; the orchestrator is meshd with a Docker one. After upgrading Codex, regenerate its protocol types with `npm run codex-types`.
