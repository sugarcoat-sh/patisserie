import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { Secret } from '@patisserie/core'

/** Variables worth picking up from meshd's own environment, so `docker run -e ANTHROPIC_API_KEY=…` just works */
const KNOWN = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY']

/**
 * Credentials, as environment variables for harnesses and child containers, and the vault's secrets
 * (see Secrets). An admin pushes them; they live in the run dir (tmpfs in a container), so they
 * survive a meshd restart but not the container.
 */
export class Credentials {
  public env: Record<string, string>
  /** Every secret pushed to this node; which a thread gets depends on its folder (see Secrets) */
  public secrets: Secret[]
  /** Bumped on every change, so a harness started with older ones is started again for its next turn */
  public generation = 0

  private readonly file: string
  private readonly secretsFile: string
  /** What meshd was started with. Pushed credentials go on top */
  private readonly own: Record<string, string>

  private constructor(runDir: string, own: Record<string, string>, pushed: Record<string, string>, secrets: Secret[]) {
    this.file = join(runDir, 'credentials.json')
    this.secretsFile = join(runDir, 'secrets.json')
    this.own = own
    this.env = { ...own, ...pushed }
    this.secrets = secrets
  }

  static async load(runDir: string): Promise<Credentials> {
    const own = Object.fromEntries(KNOWN.flatMap((name) => process.env[name] ? [[name, process.env[name]]] : []))
    const read = async <T>(name: string, fallback: T): Promise<T> => {
      const file = join(runDir, name)
      return existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) as T : fallback
    }
    return new Credentials(runDir, own, await read('credentials.json', {}), await read('secrets.json', []))
  }

  /** Take an admin's credentials, in place of any pushed before. Secrets only when given: an app from before them sends none */
  public async replace(pushed: Record<string, string>, secrets?: Secret[]): Promise<void> {
    this.env = { ...this.own, ...pushed }
    await writeFile(this.file, JSON.stringify(pushed), { mode: 0o600 })
    if (secrets) {
      this.secrets = secrets
      await writeFile(this.secretsFile, JSON.stringify(secrets), { mode: 0o600 })
    }
    this.generation++
  }
}
