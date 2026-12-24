import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { LINT_MODES, RpcError, type LintMode, type LintRuleFile, type LintRules, type LintStatus } from '@patisserie/core'

import { STARTER_RULES } from './starter'

/**
 * How a server lints what its threads write: whether it does, and the rules. Both are its own, in its
 * state folder (`lint/settings.json`, and the user's rule files in `lint/rules/`), beside the ones
 * meshd comes with. The files are read each time they're asked for, so one that's edited counts from
 * the next turn that ends
 */
export class LintRuleSet {
  private readonly settingsFile: string
  private readonly folder: string
  private mode: LintMode

  public constructor(dir: string) {
    this.settingsFile = join(dir, 'settings.json')
    this.folder = join(dir, 'rules')
    this.mode = readMode(this.settingsFile)
  }

  public status(): LintStatus {
    const own = this.own()
    const replaced = new Set(own.map(({ name }) => name))
    return {
      mode: this.mode,
      folder: this.folder,
      starter: STARTER_RULES.map(({ name }) => name).filter((name) => !replaced.has(name)),
      own: own.map(({ name }) => name),
    }
  }

  public configure(mode: LintMode): LintStatus {
    if (!LINT_MODES.includes(mode)) throw RpcError.invalid(`Linting is ${LINT_MODES.join(', ')}, not ${String(mode)}`)
    // Made now, so it's there to put rules in
    mkdirSync(this.folder, { recursive: true })
    writeFileSync(this.settingsFile, JSON.stringify({ mode }))
    this.mode = mode
    return this.status()
  }

  /** The rules in use, without the files when linting is off or the asker `have`s them */
  public rules(have?: string): LintRules {
    if (this.mode === 'off') return { mode: 'off', hash: '' }
    const own = this.own()
    const replaced = new Set(own.map(({ name }) => name))
    // An empty file of the user's turns the starter rule of that name off
    const files = [...STARTER_RULES.filter(({ name }) => !replaced.has(name)), ...own].filter(({ content }) => content.trim())
    const hash = createHash('sha256').update(JSON.stringify(files)).digest('hex')
    return { mode: this.mode, hash, ...(hash === have ? {} : { files }) }
  }

  /** The user's rule files. By the names starter rules have, `.yaml` or `.yml` */
  private own(): LintRuleFile[] {
    if (!existsSync(this.folder)) return []
    return readdirSync(this.folder, { withFileTypes: true })
      .filter((entry) => !entry.isDirectory() && /^[^.].*\.ya?ml$/.test(entry.name))
      .map(({ name }) => ({ name: name.replace(/\.yaml$/, '.yml'), content: readFileSync(join(this.folder, name), 'utf8') }))
      .sort((a, b) => (a.name < b.name ? -1 : 1))
  }
}

/** Off until the user turns it on, and when the file can't be read */
function readMode(file: string): LintMode {
  try {
    const { mode } = JSON.parse(readFileSync(file, 'utf8')) as { mode?: LintMode }
    return mode && LINT_MODES.includes(mode) ? mode : 'off'
  } catch {
    return 'off'
  }
}
