import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sleep } from '../platform'
import type { LoginFlow } from './harness'

/*
 * Signing Claude Code in from the app. `claude setup-token` prints a claude.ai sign-in link, takes
 * the code that page shows, and prints a long-lived token. It only talks to a terminal, so it runs
 * in a PTY, which the system's `script` command provides. The token ends up in the vault, so every node and container gets it the usual way.
 */

const URL_TIMEOUT_MS = 30_000
const TOKEN_TIMEOUT_MS = 60_000
/** Written together, the code and Enter read as one paste and nothing is submitted */
const SUBMIT_DELAY_MS = 300

/** The link, from the OSC 8 hyperlink around it or else from the text */
const LINK = /\x1b\]8;[^;]*;(https:\/\/[^\x07\x1b]+)|(https:\/\/claude\.ai\/oauth\/authorize\?[^\s\x07\x1b]+)/
const TOKEN = /sk-ant-oat\d+-[A-Za-z0-9_-]+/
const REFUSED = /OAuth error/
/** Escape sequences (CSI, OSC) and box drawing, leaving the words */
const NOISE = /\x1b\[[0-9;?<>=]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-_]|[─-▟]/g

export async function startClaudeLogin(executable: string): Promise<LoginFlow> {
  // A home of its own, so the sign-in leaves nothing behind on the node
  const home = mkdtempSync(join(tmpdir(), 'claude-login-'))
  let output = ''
  let waiter: (() => void) | null = null
  const [program, ...args] = inTerminal(executable, ['setup-token']) as [string, ...string[]]
  const process = spawn(program, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    // Its own process group, so cleaning up stops the whole chain (sh, cat, script, claude)
    detached: true,
    // BROWSER=true: there is no browser here to open, so it just prints the link
    env: { ...globalThis.process.env, HOME: home, BROWSER: 'true', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_API_KEY: '' },
  })
  for (const stream of [process.stdout, process.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      waiter?.()
    })
  }
  let exited = false
  const exit = () => {
    exited = true
    waiter?.()
  }
  process.on('close', exit)
  process.on('error', (error) => {
    output += `\n${error.message}`
    exit()
  })
  const type = (text: string) => {
    if (process.stdin.writable) process.stdin.write(text)
  }

  const cleanUp = () => {
    process.stdin.destroy()
    try {
      globalThis.process.kill(-process.pid!, 'SIGTERM')
    } catch {
      process.kill()
    }
    rmSync(home, { recursive: true, force: true })
  }

  /** Wait until `match` finds something in the output, the process exits, or time runs out */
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
      else if (exited) done(new Error(lastWords(output) || `claude setup-token exited before ${what}`))
    }
    waiter()
  })

  try {
    const url = await waitFor(() => {
      const found = LINK.exec(output)
      return found ? (found[1] ?? found[2]) : undefined
    }, URL_TIMEOUT_MS, 'the sign-in link')
    const shown = output.length

    return {
      url,
      finish: async (code) => {
        if (!code?.trim()) {
          cleanUp()
          throw new Error('Paste the code claude.ai shows you.')
        }
        type(code.trim())
        await sleep(SUBMIT_DELAY_MS)
        type('\r')
        try {
          const result = await waitFor(() => {
            const said = clean(output.slice(shown))
            return TOKEN.exec(said)?.[0] ?? (REFUSED.test(said) ? null : undefined)
          }, TOKEN_TIMEOUT_MS, 'the token')
          if (!result) throw new Error('Claude didn’t accept that code. It may be incomplete or expired; start again for a new one.')
          return { CLAUDE_CODE_OAUTH_TOKEN: result }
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

/** Ink moves the cursor instead of printing spaces, so those become spaces again */
const clean = (text: string) => text.replace(/\x1b\[(\d*)C/g, (_, n: string) => ' '.repeat(Number(n || 1))).replace(NOISE, '')

/** The last thing it said, for an error message */
function lastWords(output: string): string {
  return clean(output).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? ''
}

/**
 * A command line that runs a program in a pseudo-terminal: `script`, with no transcript. Wide, so
 * the link isn't wrapped. macOS has BSD `script`; Linux has util-linux's (or BusyBox's, on Alpine)
 */
function inTerminal(program: string, args: string[]): string[] {
  const shell = ['/bin/sh', '-c', 'stty cols 500 rows 50 2>/dev/null; exec "$@"', 'sh', program, ...args]
  // macOS's script gives up when its input is a socket ("tcgetattr/ioctl: Operation not supported
  // on socket"), which is what Node's stdin pipe is there; through cat it's a plain pipe, which it takes
  if (globalThis.process.platform === 'darwin') return ['/bin/sh', '-c', 'cat | script -q /dev/null "$@"', 'sh', ...shell]
  return ['script', '-q', '-c', shell.map(quote).join(' '), '/dev/null']
}

const quote = (word: string) => `'${word.replace(/'/g, `'\\''`)}'`
