/* The main process and the preload script, bundled for Electron (CommonJS, Electron's Node) */
import { build } from 'esbuild'

const root = new URL('..', import.meta.url).pathname
const common = { absWorkingDir: root, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], sourcemap: 'linked', logLevel: 'warning' }

await build({ ...common, entryPoints: ['src/main/main.ts'], outfile: 'build/app/main.cjs' })
await build({ ...common, entryPoints: ['src/preload/preload.ts'], outfile: 'build/app/preload.cjs' })
