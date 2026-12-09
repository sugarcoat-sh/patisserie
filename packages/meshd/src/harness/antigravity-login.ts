import { spawn } from 'node:child_process'

import { asThreadUser, agentHome } from '../thread-user'
import type { Where } from './antigravity'
import type { LoginFlow } from './harness'

/*
 * Signing the Antigravity CLI in from the app, with a Google account: agy's own `agy acp --login`,
 * the sign-in it offers for a terminal with no browser (over SSH, say). It prints a Google sign-in
 * link, reads the code the page shows back from its input, and keeps the sign-in itself, on this
 * machine (in the system's keyring, else in its own files). meshd only passes the link out and the
 * code in: it never sees the sign-in, which stays agy's, as Google's terms require.
 *
 * It runs as the thread user, when there is one, so the agy that runs the threads is the one signed in,
 * and in agy's folder (`where`), when that's one its server shares with its thread containers.
 */

const LINK_TIMEOUT_MS = 30_000
const SIGN_IN_TIMEOUT_MS = 60_000

const LINK = /https:\/\/accounts\.google\.com\/\S+/

export async function startAntigravityLogin(command: string[], where: Where): Promise<LoginFlow> {
  const [program, ...args] = command as [string, ...string[]]
  // BROWSER=true: there's no browser here to open, so it just prints the link
  const env = { ...globalThis.process.env, ...where.env, BROWSER: 'true' }
  const process = spawn(program, [...args, 'acp', '--login', ...where.args], { ...asThreadUser({ cwd: agentHome(), env }), stdio: ['pipe', 'pipe', 'pipe'] })
  let output = ''
  let waiter: (() => void) | null = null
  for (const stream of [process.stdout, process.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      waiter?.()
    })
  }
  let exitCode: number | null = null
  const exit = (code: number) => {
    exitCode ??= code
    waiter?.()
  }
  process.on('close', (code) => exit(code ?? 1))
  process.on('error', (error) => {
    output += `\n${error.message}`
    exit(1)
  })
  const cleanUp = () => {
    process.stdin.destroy()
    if (exitCode === null) process.kill()
  }

  const waitFor = <T>(match: () => T | undefined, timeoutMs: number, what: string): Promise<T> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(new Error(`Timed out waiting for ${what}`)), timeoutMs)
    const done = (error?: Error, value?: T) => {
      clearTimeout(timer)
      waiter = null
      if (error) reject(error)
      else resolve(value!)
    }
    waiter = () => {
      const found = match()
      if (found !== undefined) done(undefined, found)
      else if (exitCode !== null) done(new Error(lastLine(output) || `agy acp --login exited before ${what}`))
    }
    waiter()
  })

  try {
    const url = await waitFor(() => LINK.exec(output)?.[0], LINK_TIMEOUT_MS, 'the sign-in link')
    const shown = output.length
    return {
      url,
      finish: async (code) => {
        try {
          if (!code?.trim()) throw new Error('Paste the code Google shows you once you’ve signed in.')
          // It takes the code, or the whole address of the page it's on
          process.stdin.write(`${code.trim()}\n`)
          const status = await waitFor(() => exitCode ?? undefined, SIGN_IN_TIMEOUT_MS, 'the sign-in')
          if (status !== 0) throw new Error(lastLine(output.slice(shown)) || 'Google didn’t accept that code. Start again for a new one.')
          // Kept by agy, on this server
          return {}
        } finally {
          cleanUp()
        }
      },
      cancel: cleanUp,
    }
  } catch (error) {
    cleanUp()
    throw error
  }
}

function lastLine(output: string): string {
  return output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? ''
}
