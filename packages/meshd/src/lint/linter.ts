import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import type { LintFinding, LintMode, LintRules } from '@patisserie/core'

import { isMusl, type HarnessVersions } from '../harness/versions'
import { asThreadUser, giveToThreadUser, giveTreeToThreadUser } from '../thread-user'

/*
 * Checks the lines a turn added with ast-grep, which reads code as syntax trees, in many languages, and
 * takes rules as YAML. It's a native program, installed from npm on first use into the harness folder
 * (which a server shares with its thread containers), at a version of our choosing: rules that worked
 * go on working.
 */

export const AST_GREP_VERSION = '0.51.4'

/** The lines of a file a turn added: first and last of each run, from 1 */
export type AddedLines = Map<string, [first: number, last: number][]>

export type LinterDeps = {
  /** Where the rules are written out for ast-grep to read */
  dir: string
  /** The rules in use, without the files when `have` is still what they are. Undefined: there's nobody to ask, or they don't lint */
  rules: (have?: string) => Promise<LintRules | undefined>
  /** The ast-grep program, installed if it isn't yet */
  program: () => Promise<string>
}

export type LintResult = { mode: Exclude<LintMode, 'off'>; findings: LintFinding[] }

/** More changed files than this weren't written by an agent in one turn: a branch was checked out, or something generated */
const FILES_MAX = 300
const SCAN_TIMEOUT_MS = 10_000

/** Vue, Svelte and Astro files are read as HTML, whose scripts are read as the language they say */
const SG_CONFIG = 'ruleDirs: [rules]\nlanguageGlobs:\n  html: ["*.vue", "*.svelte", "*.astro"]\n'

export class Linter {
  private readonly deps: LinterDeps
  /** The rules written out last, and where */
  private held: { hash: string; config: string } | undefined
  private installing: Promise<string> | undefined

  public constructor(deps: LinterDeps) {
    this.deps = deps
  }

  /** Have what linting takes ready, if it's on: installing ast-grep can take a while, so it's asked for as a turn starts */
  public async prepare(): Promise<{ mode: LintResult['mode']; config: string; program: string } | undefined> {
    const rules = await this.deps.rules(this.held?.hash)
    if (!rules || rules.mode === 'off') return undefined
    const config = this.write(rules)
    this.installing ??= this.deps.program()
    try {
      return { mode: rules.mode, config, program: await this.installing }
    } catch (error) {
      // Tried again next time
      this.installing = undefined
      throw error
    }
  }

  /** What the rules find in the lines a turn added to the files of `cwd`. Undefined when linting is off */
  public async check(cwd: string, added: AddedLines): Promise<LintResult | undefined> {
    const ready = await this.prepare()
    if (!ready) return undefined
    const { mode, config, program } = ready
    // Not what a link leads to, which may be outside the folder, nor a file that's gone again
    const paths = [...added.keys()].filter((path) => lstatSync(join(cwd, path), { throwIfNoEntry: false })?.isFile())
    if (paths.length === 0 || paths.length > FILES_MAX) return { mode, findings: [] }
    const matches = await scan(program, ['scan', '--config', config, '--json=compact', '--', ...paths], cwd)
    const findings = matches.flatMap(({ file, range, ruleId, message }): LintFinding[] => {
      const [first, last] = [range.start.line + 1, range.end.line + 1]
      const touched = added.get(file)?.some(([from, to]) => from <= last && to >= first)
      return touched ? [{ path: file, line: first, rule: ruleId, message }] : []
    })
    return { mode, findings: findings.sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1)) }
  }

  /** The rules as ast-grep reads them: a config, and the folder of rules beside it. Where the config is */
  private write({ hash, files }: LintRules): string {
    if (this.held?.hash === hash && existsSync(this.held.config)) return this.held.config
    // Held by hash, but gone from the disk: asked for in full the next time
    if (!files) {
      this.held = undefined
      throw new Error('The lint rules are gone from this node’s disk')
    }
    const folder = join(this.deps.dir, hash)
    const building = `${folder}.new`
    rmSync(building, { recursive: true, force: true })
    mkdirSync(join(building, 'rules'), { recursive: true, mode: 0o700 })
    writeFileSync(join(building, 'sgconfig.yml'), SG_CONFIG)
    for (const { name, content } of files) writeFileSync(join(building, 'rules', basename(name)), content)
    rmSync(folder, { recursive: true, force: true })
    renameSync(building, folder)
    for (const old of readdirSync(this.deps.dir)) if (old !== hash) rmSync(join(this.deps.dir, old), { recursive: true, force: true })
    giveToThreadUser(this.deps.dir)
    giveTreeToThreadUser(folder)
    this.held = { hash, config: join(folder, 'sgconfig.yml') }
    return this.held.config
  }
}

/** The program itself, not npm's launcher for it, which a package installed without its scripts lacks */
export async function installAstGrep(versions: HarnessVersions): Promise<string> {
  const root = await versions.install('ast-grep', '@ast-grep/cli', AST_GREP_VERSION)
  return astGrepIn(join(root, 'node_modules'))
}

/** ast-grep for this machine, in a `node_modules` */
export function astGrepIn(modules: string): string {
  const suffix = process.platform === 'linux' ? (isMusl() ? '-musl' : '-gnu') : process.platform === 'win32' ? '-msvc' : ''
  const program = join(modules, '@ast-grep', `cli-${process.platform}-${process.arch}${suffix}`, process.platform === 'win32' ? 'ast-grep.exe' : 'ast-grep')
  if (!existsSync(program)) throw new Error(`ast-grep has no program for ${process.platform} on ${process.arch}`)
  return program
}

type Match = { file: string; ruleId: string; message: string; range: { start: { line: number }; end: { line: number } } }

/** Run ast-grep as the agent, whose files it reads. It exits with 1 when a rule of severity `error` found something, which is no failure */
function scan(program: string, args: string[], cwd: string): Promise<Match[]> {
  return new Promise((resolve, reject) => {
    execFile(program, args, asThreadUser({ cwd, timeout: SCAN_TIMEOUT_MS, maxBuffer: 64 << 20 }), (error, stdout, stderr) => {
      if (error && error.code !== 1) return reject(new Error(error.killed ? 'it took too long' : stderr.trim() || error.message))
      try {
        resolve(JSON.parse(stdout) as Match[])
      } catch {
        reject(new Error(stderr.trim() || 'ast-grep said nothing it could be understood by'))
      }
    })
  })
}
