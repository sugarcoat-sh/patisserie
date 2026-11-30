/*
 * Builds the web app into build/web, which is what the Tauri window shows (src-tauri/tauri.conf.json,
 * frontendDist). Not into apps/web/dist, which is what the hosted web app serves.
 */
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..', '..', '..')
const out = join(import.meta.dirname, '..', 'build', 'web')

// --configLoader runner: node_modules/.vite-temp may not be writable
execFileSync('npx', ['vite', 'build', '--configLoader', 'runner', '--outDir', out, '--emptyOutDir'], { cwd: join(root, 'apps', 'web'), stdio: 'inherit' })
console.log(`\n✓ The web app is in ${out}`)
