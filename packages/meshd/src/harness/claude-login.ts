import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { LoginFlow } from './harness'

/*
 * Signing Claude Code in from the app. `claude setup-token` prints a claude.ai sign-in link, takes
 * the code that page shows, and prints a long-lived token. It only talks to a terminal, so it runs
 * in a PTY. The token ends up in the vault, so every node and container gets it the usual way.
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
  const terminal = new Bun.Terminal({
    cols: 500,
    rows: 50,
    data: (_terminal, data) => {
      output += new TextDecoder().decode(data)
      waiter?.()
    },
  })
  const process = Bun.spawn([executable, 'setup-token'], {
    terminal,
    // BROWSER=true: there is no browser here to open, so it just prints the link
    env: { ...globalThis.process.env, HOME: home, BROWSER: 'true', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_API_KEY: '' },
  })
  let exited = false
  void process.exited.then(() => {
    exited = true
    waiter?.()
  })

  const cleanUp = () => {
    process.kill()
    terminal.close()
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
        terminal.write(code.trim())
        await Bun.sleep(SUBMIT_DELAY_MS)
        terminal.write('\r')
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
