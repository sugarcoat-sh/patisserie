import { spawn } from 'node:child_process'

import type { LoginFlow } from '../harness'

/*
 * Signing Codex in from the app, with a ChatGPT account. `codex login --device-auth` prints a link
 * and a one-time code, then waits while the user types that code in at the link, and saves the
 * sign-in to its home ($CODEX_HOME, or ~/.codex) itself. So it stays on this node (and the
 * containers that share that folder) rather than going in the vault: Codex refreshes it in place, which copies elsewhere would undo.
 */

const PROMPT_TIMEOUT_MS = 30_000
/** The code is good for 15 minutes; a little longer for the last moment */
const SIGN_IN_TIMEOUT_MS = 16 * 60_000

const LINK = /https:\/\/auth\.openai\.com\/\S+/
const USER_CODE = /one-time code[^\n]*\n\s*([A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+)/
const COLOURS = /\x1b\[[0-9;]*m/g

export async function startCodexLogin(command: string[]): Promise<LoginFlow> {
  const [program, ...args] = command as [string, ...string[]]
  const process = spawn(program, [...args, 'login', '--device-auth'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  let waiter: (() => void) | null = null
  for (const stream of [process.stdout, process.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk.replace(COLOURS, '')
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
      else if (exitCode !== null) done(new Error(lastLine(output) || `codex login exited before ${what}`))
    }
    waiter()
  })

  try {
    const { url, userCode } = await waitFor(() => {
      const url = LINK.exec(output)?.[0]
      const userCode = USER_CODE.exec(output)?.[1]
      return url && userCode ? { url, userCode } : undefined
    }, PROMPT_TIMEOUT_MS, 'the sign-in code')

    return {
      url,
      userCode,
      finish: async () => {
        try {
          // Done when it exits: 0 once signed in
          const code = await waitFor(() => (exitCode === null ? undefined : exitCode), SIGN_IN_TIMEOUT_MS, 'you to sign in')
          if (code !== 0) throw new Error(lastLine(output) || 'Codex couldn’t sign in. Start again for a new code.')
          return {}
        } finally {
          process.kill()
        }
      },
      cancel: () => process.kill(),
    }
  } catch (error) {
    process.kill()
    throw error
  }
}

const lastLine = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? ''
