# node

The image a spawned thread runs in, and nothing else: there is no code here, only `Dockerfile` and the `meshd` launcher. The image is built from `../core` and `../meshd`, which come in as named build contexts:

```sh
docker build --build-context core=../core --build-context meshd=../meshd --target node -t agint/node .
```

| Target   | What it is                                                                 |
| -------- | -------------------------------------------------------------------------- |
| `bundle` | `/opt/meshd` alone (Bun, meshd and its dependencies), to copy into any glibc-based image |
| `node`   | meshd with sshd, socat and git on Node 22: what the orchestrator starts    |
| `full`   | `node` with the Claude Code, Codex and pi CLIs preinstalled                |

To run threads in your own image, copy `/opt/meshd` from the `bundle` target into it and use `/opt/meshd/bin/meshd run --` as the entrypoint.
