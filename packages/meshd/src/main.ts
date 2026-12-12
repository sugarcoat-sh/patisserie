#!/usr/bin/env node
import { spawn } from 'node:child_process'

import { join } from 'node:path'

import { configFromEnv, runDirFromEnv } from './config'
import { callLocal, isServing } from './local'
import { startMeshd } from './meshd'
import { parseShowArgs, readPage } from './threads/pages'
import { quietExperimentalWarnings } from './platform'

quietExperimentalWarnings()

const USAGE = `Usage:
  meshd [run] [-- command…]       Run the node. Anything after -- runs alongside it, and the
                                  node lives as long as that command does (for image entrypoints).
  meshd nostr-stats               Show this node’s Nostr traffic and retries since startup.
  meshd request-link <node> [why] Ask for SSH access to another node. Once linked, reach it
                                  with \`ssh <node>.mesh\`.
  meshd spawn-thread [options] <prompt>
                                  From an agent's shell: start another thread, here or on a
                                  linked node. It reports back when it finishes (or use --wait).
  meshd send-thread [--wait] <id> <message>
                                  From an agent's shell: give a thread it started more to do.
                                  Its reply comes back when the turn ends (or use --wait).
  meshd thread-status [id]        From an agent's shell: how the threads it started are doing.
  meshd request-secret <NAME> [what it's for]
                                  From an agent's shell: ask the user for a secret. Waits for
                                  their answer and prints the file it's in.
  meshd ask-user [options] <question>
                                  From an agent's shell: ask the user a question, with options
                                  to pick from (--option "<label>: <meaning>"). Waits for their
                                  answer and prints it.
  meshd show-page [--title <text>] <file.html>
                                  From an agent's shell: show the user a self-contained HTML
                                  page in the conversation.
  meshd help                      Show this.

Configured with MESHD_* environment variables; see the meshd README.`

const separator = process.argv.indexOf('--')
const args = process.argv.slice(2, separator === -1 ? undefined : separator)
const command = separator === -1 ? [] : process.argv.slice(separator + 1)
const [verb = 'run', ...rest] = args

if (verb === 'help' || verb === '--help' || verb === '-h') {
  console.log(USAGE)
  process.exit(0)
}

const LOCAL_COMMANDS = ['child-offer', 'nostr-stats', 'request-link', 'spawn-thread', 'send-thread', 'thread-status', 'request-secret', 'ask-user', 'show-page']
/** Commands about the thread an agent is in: its id goes first */
const THREAD_COMMANDS = ['spawn-thread', 'send-thread', 'thread-status', 'request-secret', 'ask-user', 'show-page']

if (LOCAL_COMMANDS.includes(verb)) {
  const socket = process.env.MESHD_SOCKET ?? join(runDirFromEnv(), 'meshd.sock')
  try {
    // `-` for the prompt (or message): read it from stdin, which suits long ones
    const words = rest.at(-1) === '-' ? [...rest.slice(0, -1), await readStdin()] : rest
    // A page is read here, as the agent, rather than by meshd (which may be root): see threads/pages.ts
    const page = verb === 'show-page' ? showArgs(words) : words
    const args = THREAD_COMMANDS.includes(verb) ? [process.env.MESHD_THREAD_ID ?? '', ...page] : page
    console.log(await callLocal(socket, verb, args))
    process.exit(0)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}

if (verb !== 'run' || rest.length > 0) {
  console.error(`Unknown command: ${args.join(' ')}\n\n${USAGE}`)
  process.exit(2)
}

/** `show-page`'s arguments as meshd takes them: the page's path, its title (or none), and its HTML */
function showArgs(words: string[]): string[] {
  const { file, title } = parseShowArgs(process.cwd(), words)
  return [file, title ?? '', readPage(file)]
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

const config = (() => {
  try {
    return configFromEnv()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
})()

// One meshd per machine: a second would share the first one's state and take over its threads
const socket = process.env.MESHD_SOCKET ?? join(config.runDir, 'meshd.sock')
if (await isServing(socket)) {
  console.error(`meshd is already running here (${socket}). Run \`meshd help\` for what you can do.`)
  process.exit(1)
}

const meshd = await startMeshd(config)

const exit = (code: number) => {
  meshd.stop()
  process.exit(code)
}
process.on('SIGINT', () => exit(0))
process.on('SIGTERM', () => exit(0))
// A node serves many peers and threads: one thing going wrong (a send on a channel that just closed,
// say) is logged, not a reason to stop them all, and restart into the same thing again
process.on('unhandledRejection', (reason) => {
  console.warn('Unhandled:', reason instanceof Error ? reason.stack ?? reason.message : reason)
})

// A child started as a plain process: its parent holds stdin open, so when the parent goes, so does it
if (process.env.MESHD_EXIT_WITH_STDIN === '1') {
  process.stdin.on('close', () => exit(0)).on('end', () => exit(0)).resume()
}

if (command.length > 0) {
  const [program, ...args] = command as [string, ...string[]]
  spawn(program, args, { stdio: 'inherit' }).on('exit', (code) => exit(code ?? 0))
}
