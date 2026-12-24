import { execFile } from 'node:child_process'
import { isUtf8 } from 'node:buffer'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { readSkill, RpcError, SKILL_MAX_BYTES, SKILL_MAX_FILES, type FoundSkill, type SkillFile } from '@patisserie/core'

/*
 * Skills in git repositories, read for the app, which can't reach them itself (a browser can't clone).
 * The app saves what it takes in the vault, so a skill stays as it was when it was added, whatever
 * happens to the repository, and threads need nothing from it.
 *
 * Whatever is in the repository is only ever read as git objects: nothing is checked out, so a link
 * in it can't lead to a file of this machine's, and nothing in it is run.
 */

export type SkillReposDeps = {
  /** Where repositories are kept while they're looked through */
  root: string
  /** What git runs with, to reach private repositories: the vault's SSH keys */
  withKeys: <T>(use: (env: Record<string, string>) => Promise<T>) => Promise<T>
  /** Protocols git may use. Only tests need others */
  protocols?: string
}

const FETCH_TIMEOUT_MS = 90_000
/** A repository is kept this long after it was last looked at, as skills are picked from it */
const KEEP_MS = 10 * 60_000
/** More skills than this and the rest aren't listed */
const FOUND_MAX = 200
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/

type Entry = { mode: string; hash: string; bytes: number; path: string }
type Repo = { dir: string; timer: ReturnType<typeof setTimeout> }

export class SkillRepos {
  private readonly deps: SkillReposDeps
  /** By address and commit */
  private readonly repos = new Map<string, Repo>()
  /** What an earlier run was looking through is gone */
  private readonly cleared: Promise<void>

  public constructor(deps: SkillReposDeps) {
    this.deps = deps
    this.cleared = rm(deps.root, { recursive: true, force: true }).catch(() => {})
  }

  /** The skills in a repository: every folder with a SKILL.md */
  public async find(address: string, ref?: string): Promise<{ commit: string; skills: FoundSkill[] }> {
    const { dir, commit } = await this.fetch(address, ref || 'HEAD')
    const entries = await this.entries(dir, commit)
    const mains = entries.filter(({ path }) => path === 'SKILL.md' || path.endsWith('/SKILL.md')).slice(0, FOUND_MAX)
    const skills = await Promise.all(mains.map(async (main): Promise<FoundSkill> => {
      const path = main.path === 'SKILL.md' ? '' : main.path.slice(0, -'/SKILL.md'.length)
      const files = within(entries, path)
      const bytes = files.reduce((total, file) => total + file.bytes, 0)
      const read = main.bytes > SKILL_MAX_BYTES ? { problem: 'Its SKILL.md is too big' } : readSkill([{ path: 'SKILL.md', content: (await this.blob(dir, main.hash)).toString('utf8') }])
      const problem = 'problem' in read ? read.problem : tooMuch(files)
      return { path, bytes, name: 'name' in read ? read.name : path.split('/').at(-1) || address, description: 'description' in read ? read.description : '', ...(problem ? { problem } : {}) }
    }))
    return { commit, skills: skills.sort((a, b) => a.path.localeCompare(b.path)) }
  }

  /** One skill's files. Links in it are left out */
  public async read(address: string, commit: string, path: string): Promise<{ files: SkillFile[] }> {
    if (!COMMIT.test(commit)) throw RpcError.invalid('That isn’t a commit')
    const { dir } = await this.fetch(address, commit)
    const entries = within(await this.entries(dir, commit), path)
    const problem = tooMuch(entries)
    if (problem) throw RpcError.invalid(problem)
    const files: SkillFile[] = []
    for (const entry of entries) {
      const content = await this.blob(dir, entry.hash)
      const executable = entry.mode === '100755' ? { executable: true as const } : {}
      files.push(isUtf8(content) ? { path: entry.path, content: content.toString('utf8'), ...executable } : { path: entry.path, content: content.toString('base64'), base64: true, ...executable })
    }
    const read = readSkill(files)
    if ('problem' in read) throw RpcError.invalid(read.problem)
    return { files }
  }

  /** The repository at `ref`, in a bare repository of ours with that one commit */
  private async fetch(address: string, ref: string): Promise<{ dir: string; commit: string }> {
    const repo = address.trim()
    if (!repo || repo.startsWith('-') || /[\0\n]/.test(repo)) throw RpcError.invalid('That isn’t a repository’s address')
    if (ref.startsWith('-') || /[\s\0:]/.test(ref)) throw RpcError.invalid('That isn’t a branch, tag or commit')
    const held = this.repos.get(`${repo} ${ref}`)
    if (held) {
      this.keep(`${repo} ${ref}`, held.dir)
      return { dir: held.dir, commit: ref }
    }
    await this.cleared
    await mkdir(this.deps.root, { recursive: true, mode: 0o700 })
    const dir = await mkdtemp(join(this.deps.root, 'repo-'))
    try {
      await this.git(dir, ['init', '--bare', '--quiet', '.'])
      await this.deps.withKeys((env) => this.git(dir, ['fetch', '--quiet', '--depth=1', '--no-tags', '--', repo, ref], env))
      const commit = (await this.git(dir, ['rev-parse', 'FETCH_HEAD^{commit}'])).toString('utf8').trim()
      const key = `${repo} ${commit}`
      const before = this.repos.get(key)
      if (before) void rm(before.dir, { recursive: true, force: true }).catch(() => {})
      this.keep(key, dir)
      return { dir, commit }
    } catch (error) {
      await rm(dir, { recursive: true, force: true })
      throw RpcError.invalid(`Couldn’t read the repository: ${error instanceof Error ? error.message : error}`)
    }
  }

  private keep(key: string, dir: string): void {
    clearTimeout(this.repos.get(key)?.timer)
    const timer = setTimeout(() => {
      this.repos.delete(key)
      void rm(dir, { recursive: true, force: true }).catch(() => {})
    }, KEEP_MS)
    timer.unref()
    this.repos.set(key, { dir, timer })
  }

  /** Every file of a commit. Not links, nor other repositories in it (submodules) */
  private async entries(dir: string, commit: string): Promise<Entry[]> {
    const listed = (await this.git(dir, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit])).toString('utf8')
    return listed.split('\0').flatMap((line) => {
      const match = line.match(/^(100644|100755) blob ([0-9a-f]+) +(\d+)\t(.+)$/s)
      return match ? [{ mode: match[1]!, hash: match[2]!, bytes: Number(match[3]), path: match[4]! }] : []
    })
  }

  private blob(dir: string, hash: string): Promise<Buffer> {
    return this.git(dir, ['cat-file', 'blob', hash])
  }

  private git(dir: string, args: string[], env: Record<string, string> = {}): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      execFile('git', args, {
        cwd: dir,
        encoding: 'buffer',
        maxBuffer: 64 << 20,
        timeout: FETCH_TIMEOUT_MS,
        env: {
          ...process.env, ...env,
          // Never waits for a password, and only goes where a repository can be (not `ext::`, which runs a command)
          GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: this.deps.protocols ?? 'https:http:ssh:git',
          GIT_SSH_COMMAND: `${env.GIT_SSH_COMMAND ?? process.env.GIT_SSH_COMMAND ?? 'ssh -o StrictHostKeyChecking=accept-new'} -o BatchMode=yes`,
          // The messages below are matched and shown
          LC_ALL: 'C',
        },
      }, (error, stdout, stderr) => {
        if (!error) return resolve(stdout)
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return reject(new Error('git isn’t installed on this server'))
        if (error.killed) return reject(new Error('it took too long'))
        reject(new Error(stderr.toString('utf8').trim().split('\n').at(-1)?.replace(/^(fatal|error): /, '') || error.message))
      })
    })
  }
}

/** The files in a folder of the repository, by their path in it. Not those of a skill further down */
function within(entries: Entry[], folder: string): Entry[] {
  const prefix = folder ? `${folder}/` : ''
  const inside = entries.filter(({ path }) => path.startsWith(prefix)).map((entry) => ({ ...entry, path: entry.path.slice(prefix.length) }))
  const others = inside.filter(({ path }) => path.endsWith('/SKILL.md')).map(({ path }) => path.slice(0, -'SKILL.md'.length))
  return inside.filter(({ path }) => !others.some((other) => path.startsWith(other)))
}

const tooMuch = (files: Entry[]): string | undefined =>
  files.length > SKILL_MAX_FILES ? `It has more than ${SKILL_MAX_FILES} files`
    : files.reduce((total, file) => total + file.bytes, 0) > SKILL_MAX_BYTES ? `It’s bigger than ${SKILL_MAX_BYTES / 1024 / 1024} MB`
      : undefined
