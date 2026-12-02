#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { badVersions, currentVersion, isInstalled, isNewer, RESTART_EXIT_CODE, updatesDir, versionDir } from './layout'

/*
 * The orchestrator image's entry point. It runs the orchestrator: the newest release the orchestrator
 * updated itself to (see updater.ts), else the one built into the image. When the orchestrator exits
 * to restart onto a new release, it starts it again. A release that fails within a minute of starting
 * is marked bad and never run again, and the one before takes over, so an update can't leave the
 * server restarting forever. Anything else ends the launcher too, with the same code, for Docker's
 * restart policy to see.
 */

declare const __MESHD_VERSION__: string | undefined
const BUILT_IN = { version: typeof __MESHD_VERSION__ === 'string' ? __MESHD_VERSION__ : '0.0.0-dev', entry: join(import.meta.dirname, 'orchestrator.mjs') }
/** A release that stops sooner than this after starting is taken not to work */
const HEALTHY_AFTER_MS = 60_000

const dir = updatesDir()

/** The release to run: the installed one, when it's newer than the image's and hasn't failed */
function pick(): { version: string; entry: string; updated: boolean } {
  const version = currentVersion(dir)
  if (version && isNewer(version, BUILT_IN.version) && !badVersions(dir).includes(version) && isInstalled(dir, version)) {
    const entry = join(versionDir(dir, version), 'orchestrator.mjs')
    if (existsSync(entry)) return { version, entry, updated: true }
  }
  return { ...BUILT_IN, updated: false }
}

function markBad(version: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ versions: [...new Set([...badVersions(dir), version])] }))
}

let stopping = false
let child: ReturnType<typeof spawn> | null = null
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    stopping = true
    if (child) child.kill(signal)
    else process.exit(0)
  })
}

for (;;) {
  const release = pick()
  if (release.updated) console.log(`Running ${release.version}, which this server updated itself to (the image is ${BUILT_IN.version})`)
  const started = Date.now()
  child = spawn(process.execPath, [release.entry, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, MESHD_LAUNCHER: '1', MESHD_UPDATES_DIR: dir },
  })
  const code = await new Promise<number>((resolve) => {
    child!.on('exit', (exitCode, signal) => resolve(exitCode ?? (signal ? 128 : 1)))
    child!.on('error', (error) => {
      console.error(`Couldn’t start the orchestrator: ${error.message}`)
      resolve(1)
    })
  })
  child = null
  if (stopping) process.exit(code)
  if (code === RESTART_EXIT_CODE) continue
  if (release.updated && code !== 0 && Date.now() - started < HEALTHY_AFTER_MS) {
    console.error(`${release.version} stopped straight after starting (exit code ${code}): going back to ${BUILT_IN.version}, and not running ${release.version} again`)
    markBad(release.version)
    continue
  }
  process.exit(code)
}
