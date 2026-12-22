import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type { HomeFile, Secret } from '@patisserie/core'

/** Variables worth picking up from meshd's own environment, so `docker run -e ANTHROPIC_API_KEY=…` just works */
const KNOWN = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY']

/**
 * Credentials, as environment variables for harnesses and child containers, the vault's secrets
 * (see Secrets) and its home files (see HomeFiles). An admin pushes them; they live in the run dir (tmpfs in a container), so they
 * survive a meshd restart but not the container.
 */
export class Credentials {
  public env: Record<string, string>
  /** Every secret pushed to this node; which a thread gets depends on its folder (see Secrets) */
  public secrets: Secret[]
  /** Every home file pushed to this node; which a container gets depends on its folder (see HomeFiles) */
  public files: HomeFile[]
  /** Bumped on every change, so a harness started with older ones is started again for its next turn */
  public generation = 0
  /**
   * Which version of the vault these are (see `PeerInfo.vaultRevision`); 0 when not known: never pushed,
   * or by an app that doesn't say
   */
  public revision: number

  private readonly file: string
  private readonly secretsFile: string
  private readonly filesFile: string
  private readonly revisionFile: string
  /** What meshd was started with. Pushed credentials go on top */
  private readonly own: Record<string, string>

  private constructor(runDir: string, own: Record<string, string>, pushed: Record<string, string>, secrets: Secret[], files: HomeFile[], revision: number) {
    this.file = join(runDir, 'credentials.json')
    this.secretsFile = join(runDir, 'secrets.json')
    this.filesFile = join(runDir, 'files.json')
    this.revisionFile = join(runDir, 'vault-revision.json')
    this.own = own
    this.env = { ...own, ...pushed }
    this.secrets = secrets
    this.files = files
    this.revision = revision
  }

  static async load(runDir: string): Promise<Credentials> {
    const own = Object.fromEntries(KNOWN.flatMap((name) => process.env[name] ? [[name, process.env[name]]] : []))
    const read = async <T>(name: string, fallback: T): Promise<T> => {
      const file = join(runDir, name)
      return existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) as T : fallback
    }
    return new Credentials(runDir, own, await read('credentials.json', {}), await read('secrets.json', []), await read('files.json', []), await read('vault-revision.json', 0))
  }

  /**
   * Take an admin's credentials, in place of any pushed before. Secrets and files only when given: an
   * app (or a server) from before them sends none, and those held stay. The same ones again (each of the
   * user's devices pushes the vault) change nothing, so no agent is restarted for them
   */
  public async replace(pushed: Record<string, string>, secrets?: Secret[], files?: HomeFile[], revision = 0): Promise<void> {
    const env = { ...this.own, ...pushed }
    const same = isDeepStrictEqual(env, this.env) && (!secrets || isDeepStrictEqual(secrets, this.secrets)) && (!files || isDeepStrictEqual(files, this.files))
    if (same && revision === this.revision) return
    // Last, so a push cut short is asked for again
    const noted = async () => {
      this.revision = revision
      await writeFile(this.revisionFile, JSON.stringify(revision), { mode: 0o600 })
    }
    if (same) return noted()
    this.env = env
    await writeFile(this.file, JSON.stringify(pushed), { mode: 0o600 })
    if (secrets) {
      this.secrets = secrets
      await writeFile(this.secretsFile, JSON.stringify(secrets), { mode: 0o600 })
    }
    if (files) {
      this.files = files
      await writeFile(this.filesFile, JSON.stringify(files), { mode: 0o600 })
    }
    this.generation++
    await noted()
  }
}
