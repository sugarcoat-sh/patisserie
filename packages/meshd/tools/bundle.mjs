/*
 * Bundles meshd (or anything built on it) into single .mjs files for Node, plus a package.json
 * naming the npm packages left out: the ones with native parts or files of their own, which must be
 * installed for the platform they run on (`npm install` in the output folder).
 *
 *   bundle({ entries: { meshd: 'src/main.ts' }, external: [...], outdir: 'dist', root })
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { build } from 'esbuild'

export async function bundle({ root, entries, external, outdir = 'dist' }) {
  const out = join(root, outdir)
  mkdirSync(out, { recursive: true })
  await build({
    absWorkingDir: root,
    entryPoints: Object.fromEntries(Object.entries(entries)),
    outdir: out,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external,
    sourcemap: 'linked',
    logLevel: 'warning',
    // What it says it is: the release (PATISSERIE_ENVIRONMENT_VERSION), else meshd's own version
    define: { __MESHD_VERSION__: JSON.stringify(releaseVersion()) },
    // Bundled CommonJS calls require(); ESM has none of its own
    banner: { js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);" },
  })

  // The versions installed here, so the output gets what was tested
  const dependencies = Object.fromEntries(external.map((name) => [name, installedVersion(root, name)]))
  writeFileSync(join(out, 'package.json'), `${JSON.stringify({ name: 'meshd-bundle', private: true, type: 'module', dependencies }, null, 2)}\n`)
}

/** The version a build reports, and updates compare */
export function releaseVersion() {
  const release = process.env.PATISSERIE_ENVIRONMENT_VERSION?.trim()
  if (release) return release
  return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
}

/** A package's version as installed for `root` (looking up the folders, as Node resolves it) */
function installedVersion(root, name) {
  for (let dir = root; ; dir = dirname(dir)) {
    const manifest = join(dir, 'node_modules', name, 'package.json')
    if (existsSync(manifest)) return JSON.parse(readFileSync(manifest, 'utf8')).version
    if (dirname(dir) === dir) throw new Error(`${name} isn't installed`)
  }
}

/** The packages meshd itself leaves out */
export const MESHD_EXTERNAL = ['node-datachannel', '@anthropic-ai/claude-agent-sdk']
