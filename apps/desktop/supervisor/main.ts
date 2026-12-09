import { createInterface } from 'node:readline'

import type { DesktopAccount, HarnessId, NewLocalServer, ServerPatch } from '../src/shared/api'
import { LocalServers } from './servers'

/*
 * The local environment's supervisor: runs the servers on this computer for the desktop app, which
 * starts it once the environment is installed and talks to it over stdin and stdout, one JSON
 * message a line:
 *
 *   app → supervisor   {"id": 1, "method": "add", "params": [{…}]}
 *   supervisor → app   {"id": 1, "result": …}  or  {"id": 1, "error": "what went wrong"}
 *                      {"event": "state", "state": {"account": …, "servers": […]}}  whenever it changes
 *
 * It lives in the environment rather than the app so that it updates with meshd. When the app goes
 * (stdin closes), it stops the servers, and their threads, and exits.
 *
 * PATISSERIE_DATA is the app's data folder; PATISSERIE_HARNESSES the harnesses installed.
 */

// stdout is the channel: anything else said goes to stderr, which the app keeps in its log
console.log = console.info = console.debug = console.error

const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`)

const servers = new LocalServers()
servers.load()
servers.setInstalled(harnessList(process.env.PATISSERIE_HARNESSES))
servers.onchange = () => send({ event: 'state', state: state() })
// The ones set to start with the app, with the account they were saved with
servers.startAutomatically()

function state() {
  return { account: servers.getAccount(), servers: servers.list() }
}

type Methods = Record<string, (...params: never[]) => unknown>

const methods = {
  state: () => state(),
  setAccount: (account: DesktopAccount | null) => servers.setAccount(account),
  setInstalled: (harnesses: HarnessId[]) => servers.setInstalled(harnesses),
  add: (server: NewLocalServer) => servers.add(server),
  update: (id: string, patch: ServerPatch) => servers.update(id, patch),
  remove: (id: string) => servers.remove(id),
  start: (id: string) => servers.start(id),
  stop: (id: string) => servers.stop(id),
  logs: (id: string) => servers.logText(id),
  stopAll: () => servers.stopAll(),
  running: () => servers.running,
} satisfies Methods

createInterface({ input: process.stdin })
  .on('line', (line) => void handle(line))
  .on('close', () => void shutDown())

async function handle(line: string): Promise<void> {
  if (!line.trim()) return
  let request: { id?: unknown; method?: unknown; params?: unknown }
  try {
    request = JSON.parse(line)
  } catch {
    console.error(`Not a message: ${line.slice(0, 200)}`)
    return
  }
  const { id, method, params = [] } = request
  try {
    const call = (methods as Methods)[String(method)]
    if (!call) throw new Error(`No such method: ${String(method)}`)
    const result = await (call as (...args: unknown[]) => unknown)(...(Array.isArray(params) ? params : [params]))
    send({ id, result: result ?? null })
  } catch (error) {
    send({ id, error: error instanceof Error ? error.message : String(error) })
  }
}

let stopping = false
async function shutDown(): Promise<void> {
  if (stopping) return
  stopping = true
  await servers.stopAll()
  process.exit(0)
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void shutDown())

function harnessList(value: string | undefined): HarnessId[] {
  return (value ?? '').split(',').map((item) => item.trim()).filter((item): item is HarnessId => item === 'claude' || item === 'codex' || item === 'pi' || item === 'antigravity')
}
