import path from 'node:path'
import { defineConfig, searchForWorkspaceRoot } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'

import { serviceWorker } from './tools/service-worker.ts'

export default defineConfig({
  plugins: [vue(), tailwindcss(), serviceWorker()],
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
