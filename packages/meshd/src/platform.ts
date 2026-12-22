import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/*
 * What meshd needs from the JavaScript runtime it runs on, without depending on one in particular:
 * Node (including Alpine's) or Electron's built-in Node.
 */

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The full path of a program on the PATH, like the `which` command */
export function which(program: string, path = process.env.PATH ?? ''): string | null {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : ['']
  for (const dir of path.split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(dir, program + extension)
      try {
        if (!statSync(candidate).isFile()) continue
        accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // Not here
      }
    }
  }
  return null
}

/**
 * How to run a JavaScript file with the runtime meshd itself runs on, for npm bins (which start
 * `#!/usr/bin/env node`, and there may be no `node` on the PATH) and for child nodes. Electron is
 * only a Node when told so (through `env`, so the switch goes to that program and not to meshd's
 * own environment).
 */
export function nodeCommand(script: string, args: string[] = []): string[] {
  const node = process.versions.electron ? ['/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', process.execPath] : [process.execPath]
  return [...node, script, ...args]
}

/** Node calls node:sqlite experimental (it's stable enough for us); say so once in the docs, not in every log */
export function quietExperimentalWarnings(): void {
  const emit = process.emitWarning.bind(process) as (...args: unknown[]) => void
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === 'string' ? warning : warning.message
    if (/SQLite is an experimental feature/.test(text)) return
    emit(warning, ...rest)
  }) as typeof process.emitWarning
}

/**
 * A node serves many peers and threads: one thing going wrong (a send on a channel that just closed,
 * say) is logged, not a reason to stop them all, and restart into the same thing again
 */
export function surviveRejections(): void {
  process.on('unhandledRejection', (reason) => {
    console.warn('Unhandled:', reason instanceof Error ? reason.stack ?? reason.message : reason)
  })
}
