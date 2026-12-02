import { bundle, MESHD_EXTERNAL } from '../../../packages/meshd/tools/bundle.mjs'

/*
 * The orchestrator and meshd side by side (the host runtime runs meshd.mjs for each thread), and the
 * launcher the image starts, which runs the orchestrator, or a release it updated itself to
 */
await bundle({
  root: new URL('..', import.meta.url).pathname,
  entries: { orchestrator: 'src/main.ts', meshd: '../../packages/meshd/src/main.ts', launcher: 'src/updates/launcher.ts' },
  external: [...MESHD_EXTERNAL, 'dockerode'],
})
