import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { defineConfig, searchForWorkspaceRoot } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'

import { serviceWorker } from './tools/service-worker.ts'

/** Which build this is: its commit (with when, for a build of uncommitted changes). Settings shows it */
function buildId(): string {
  try {
    const commit = process.env.GITHUB_SHA?.slice(0, 7) ?? execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
    const dirty = !process.env.GITHUB_SHA && execFileSync('git', ['status', '--porcelain', '.'], { encoding: 'utf8' }).trim() !== ''
    return dirty ? `${commit}-dev${Date.now().toString(36)}` : commit
  } catch {
    return `dev${Date.now().toString(36)}`
  }
}
const BUILD_ID = buildId()

export default defineConfig({
  plugins: [vue(), tailwindcss(), serviceWorker(BUILD_ID)],
  // Dictation's (src/lib/dictation/worker.ts): what runs the model comes as a module
  worker: { format: 'es' },
  // It's one module already, and found only once somebody dictates: preparing it then would reload the page
  optimizeDeps: { exclude: ['onnxruntime-web'] },
  define: { __BUILD_ID__: JSON.stringify(BUILD_ID) },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  server: {
    host: true,
    allowedHosts: true,
    // The repository root, so @patisserie/core (packages/core, linked by the workspace) can be served
    fs: { allow: [searchForWorkspaceRoot(process.cwd())] },
  }
})
