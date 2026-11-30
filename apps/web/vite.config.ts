import { realpathSync } from 'node:fs'
import path from 'node:path'
import { defineConfig, searchForWorkspaceRoot } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  plugins: [vue(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  server: {
    host: true,
    allowedHosts: true,
    // @patisserie/core may be linked from a sibling folder (file:../core) rather than installed
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), realpathSync(path.resolve(import.meta.dirname, 'node_modules/@patisserie/core'))] },
  }
})
