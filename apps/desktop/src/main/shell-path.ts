import { execFileSync } from 'node:child_process'
import { homedir, userInfo } from 'node:os'
import { delimiter, join } from 'node:path'

/**
 * Apps opened from the Dock, Finder or a desktop launcher get a bare PATH (/usr/bin:/bin…), without
 * where Docker, Apple's `container`, Homebrew or nvm put their programs. Take the PATH the user's
 * login shell sets up, as a terminal would, plus the usual places in case that fails.
 */
export function adoptShellPath(): void {
  const shell = process.env.SHELL || userInfo().shell || '/bin/sh'
  let fromShell = ''
  try {
    const marker = '__PATISSERIE_PATH__'
    const output = execFileSync(shell, ['-ilc', `printf '${marker}%s${marker}' "$PATH"`], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, DISABLE_AUTO_UPDATE: 'true' },
    })
    fromShell = output.split(marker)[1] ?? ''
  } catch {
    // A shell that hangs or fails: the usual places will have to do
  }
  const usual = ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local', 'bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin']
  const parts = [...fromShell.split(delimiter), ...(process.env.PATH ?? '').split(delimiter), ...usual].filter(Boolean)
  process.env.PATH = [...new Set(parts)].join(delimiter)
}
