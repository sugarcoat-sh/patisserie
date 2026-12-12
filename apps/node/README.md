# node

The image a spawned thread runs in, and nothing else: there is no code here, only the `Dockerfile`. The image is built from meshd's bundle (`npm run build` in meshd makes `packages/meshd/dist`), with meshd's folder as the build context:

```sh
npm run image        # builds meshd's bundle, then: docker build -f Dockerfile -t patisserie/node ../../packages/meshd
```

The context needs nothing but `dist/`, so the same Dockerfile builds with Apple's `container build` too; the desktop app ships such a folder and builds the image on the user's machine the first time a server needs it.

| Target   | What it is                                                                  |
| -------- | --------------------------------------------------------------------------- |
| `node`   | (the default) meshd with sshd, socat and git on Node 22, Debian: what an orchestrator starts |
| `alpine` | the same on `node:22-alpine`                                                |

Harness CLIs aren't preinstalled: Codex, pi and the Antigravity CLI (with Google's install script) install on first use into `MESHD_HARNESS_DIR` (a volume the containers share), and the Claude CLI comes with meshd's dependencies. A container runs the versions of Claude Code and Codex its server runs, which the server keeps up to date between releases: newer ones than the image's are installed into the same volume, per platform, by the first container to need them (see meshd's README).

To run threads in your own image, copy `/opt/meshd/app` (the bundle and its `node_modules`) into an image with Node 22.13+, and use `node /opt/meshd/app/meshd.mjs run --` as the entrypoint.
