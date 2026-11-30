import { bundle, MESHD_EXTERNAL } from '../../../packages/meshd/tools/bundle.mjs'

/* The orchestrator and meshd side by side: the host runtime runs meshd.mjs for each thread */
await bundle({
  root: new URL('..', import.meta.url).pathname,
  entries: { orchestrator: 'src/main.ts', meshd: '../../packages/meshd/src/main.ts' },
  external: [...MESHD_EXTERNAL, 'dockerode'],
})
