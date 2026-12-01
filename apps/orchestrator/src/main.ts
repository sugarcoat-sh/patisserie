#!/usr/bin/env node
import { fingerprint } from '@patisserie/core'
import { configFromEnv, quietExperimentalWarnings, startMeshd } from '@patisserie/meshd'

import { meshdCommand, runtimeFromEnv } from './runtimes'

/*
 * An orchestrator is a node that can also start a child node per thread: in a container (Docker,
 * Apple's containers) or as a plain process (MESHD_RUNTIME=host). It hosts threads itself too, in
 * its own workspace, so on a laptop it doubles as a general agent for the whole machine.
 *
 * Started by the desktop app, it reports over the IPC channel (`process.send`) and, with
 * MESHD_SUSPEND_CHILDREN=1, stops its children when it stops and starts them again when it starts.
 */
quietExperimentalWarnings()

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

const meshd = await startMeshd(config, { runtime, onadopted: (adopted) => report({ type: 'adopted', adopted }) }).catch(fail)
report({ type: 'started', pubkey: meshd.pubkey, fingerprint: fingerprint(meshd.pubkey), adopted: meshd.adopted })

if (suspendChildren) {
  runtime?.resumeAll?.().catch((error: Error) => console.warn(`Couldn’t start the thread containers again: ${error.message}`))
}

let stopping = false
const stop = async () => {
  if (stopping) return
  stopping = true
  meshd.stop()
  if (suspendChildren) await runtime?.suspendAll?.().catch((error: Error) => console.warn(`Couldn’t stop the thread containers: ${error.message}`))
  process.exit(0)
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void stop())
// The desktop app went away without saying so
process.on('disconnect', () => void stop())
