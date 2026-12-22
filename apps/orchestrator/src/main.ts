#!/usr/bin/env node
import { fingerprint } from '@patisserie/core'
import { configFromEnv, quietExperimentalWarnings, startMeshd, surviveRejections, VERSION, type ContainerRuntime } from '@patisserie/meshd'

import { childImage, meshdCommand, runtimeFromEnv } from './runtimes'
import { cli } from './runtimes/cli'
import { RESTART_EXIT_CODE, updatesDir } from './updates/layout'
import { RELEASE_KEY } from './updates/signature'
import { SelfUpdater } from './updates/updater'

/*
 * An orchestrator is a node that can also start a child node per thread: in a container (Docker,
 * Apple's containers) or as a plain process (MESHD_RUNTIME=host). It hosts threads itself too, in
 * its own workspace, so on a laptop it doubles as a general agent for the whole machine.
 *
 * Started by the desktop app, it reports over the IPC channel (`process.send`) and, with
 * MESHD_SUSPEND_CHILDREN=1, stops its children when it stops and starts them again when it starts.
 */
quietExperimentalWarnings()
surviveRejections()

/** How long after starting the thread images of earlier releases are removed */
const FORGET_IMAGES_MS = 10 * 60_000

const fail = (error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}

const config = (() => {
  try {
    return configFromEnv()
  } catch (error) {
    return fail(error)
  }
})()

const suspendChildren = process.env.MESHD_SUSPEND_CHILDREN === '1'
// A bridge starts no containers, so it needs no runtime (nor the Docker socket)
const runtime = config.bridge ? undefined : await runtimeFromEnv(config, meshdCommand(import.meta.dirname)).catch(fail)
const report = (message: Record<string, unknown>) => process.send?.(message)

// Run by the image's launcher, it updates itself (see updates/): the launcher restarts it onto a new release
const updater = process.env.MESHD_LAUNCHER === '1' && process.env.MESHD_UPDATE_FEED !== 'off' ? selfUpdater(runtime, () => void stop(RESTART_EXIT_CODE)) : undefined

const meshd = await startMeshd(config, { runtime, updater, onadopted: (adopted) => report({ type: 'adopted', adopted }) }).catch(fail)
report({ type: 'started', pubkey: meshd.pubkey, fingerprint: fingerprint(meshd.pubkey), adopted: meshd.adopted })

if (suspendChildren) {
  runtime?.resumeAll?.().catch((error: Error) => console.warn(`Couldn’t start the thread containers again: ${error.message}`))
}

// Once this release has shown it works, as the one before is what a server goes back to
setTimeout(() => {
  runtime?.forgetOldImages?.().then(
    (removed) => removed.length > 0 && console.log(`Removed the thread images of earlier releases: ${removed.join(', ')}`),
    (error: Error) => console.warn(`Couldn’t look for old thread images: ${error.message}`),
  )
}, FORGET_IMAGES_MS).unref()

let stopping = false
async function stop(code = 0) {
  if (stopping) return
  stopping = true
  meshd.stop()
  if (suspendChildren) await runtime?.suspendAll?.().catch((error: Error) => console.warn(`Couldn’t stop the thread containers: ${error.message}`))
  process.exit(code)
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void stop())
// The desktop app went away without saying so
process.on('disconnect', () => void stop())

/**
 * Updates from the release feed (MESHD_UPDATE_FEED, else the one the desktop app installs from):
 * unpacked with tar, installed with npm, and each release's thread image pulled before it runs
 */
function selfUpdater(runtime: ContainerRuntime | undefined, restart: () => void): SelfUpdater {
  return new SelfUpdater({
    current: VERSION,
    ...(process.env.MESHD_UPDATE_FEED ? { feed: process.env.MESHD_UPDATE_FEED } : { feed: 'https://patisserie.sugarcoat.sh/environment/', key: RELEASE_KEY }),
    dir: updatesDir(),
    unpack: async (archive, into) => void await cli('tar', ['-xzf', archive, '-C', into]),
    install: async (folder) => void await cli('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: folder }),
    // Only an image named by release changes with it; one named outright stays as it is
    prepare: (process.env.MESHD_CHILD_IMAGE ?? '').includes('{version}') && runtime?.prepareImage
      ? (version) => runtime.prepareImage!(childImage(process.env, version))
      : undefined,
    restart,
    log: (message) => console.log(message),
  })
}

