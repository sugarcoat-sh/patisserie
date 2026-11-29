import { bundle, MESHD_EXTERNAL } from './bundle.mjs'

await bundle({ root: new URL('..', import.meta.url).pathname, entries: { meshd: 'src/main.ts' }, external: MESHD_EXTERNAL })
