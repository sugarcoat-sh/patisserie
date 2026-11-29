import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Variables worth picking up from meshd's own environment, so `docker run -e ANTHROPIC_API_KEY=…` just works */
const KNOWN = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY']

/**
 * Credentials, as environment variables for harnesses and child containers. An admin pushes them;
 * they live in the run dir (tmpfs in a container), so they survive a meshd restart but not the container.
 */
export class Credentials {
  public env: Record<string, string>

  private readonly file: string
  /** What meshd was started with. Pushed credentials go on top */
  private readonly own: Record<string, string>

  private constructor(file: string, own: Record<string, string>, pushed: Record<string, string>) {
    this.file = file
    this.own = own
    this.env = { ...own, ...pushed }
  }

  static async load(runDir: string): Promise<Credentials> {
    const file = join(runDir, 'credentials.json')
    const own = Object.fromEntries(KNOWN.flatMap((name) => process.env[name] ? [[name, process.env[name]]] : []))
    const pushed = existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : {}
    return new Credentials(file, own, pushed)
  }

  /** Take an admin's credentials, in place of any pushed before */
  public async replace(pushed: Record<string, string>): Promise<void> {
    this.env = { ...this.own, ...pushed }
    await writeFile(this.file, JSON.stringify(pushed), { mode: 0o600 })
  }
}
