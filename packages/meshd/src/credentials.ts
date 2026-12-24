import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type { AgentSetup, HomeFile, McpServer, Secret, Skill } from '@patisserie/core'

/** Variables worth picking up from meshd's own environment, so `docker run -e ANTHROPIC_API_KEY=…` just works */
const KNOWN = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY']

/**
 * Credentials, as environment variables for harnesses and child containers, the vault's secrets
 * (see Secrets), its home files (see HomeFiles), its MCP servers (see mcp.ts) and skills (see SkillFolders).
 * An admin pushes them; they live in the run dir (tmpfs in a container), so they survive a meshd restart but
 * not the container.
 */
export class Credentials {
  public env: Record<string, string>
  /** Every secret pushed to this node; which a thread gets depends on its folder (see Secrets) */
  public secrets: Secret[]
  /** Every home file pushed to this node; which a container gets depends on its folder (see HomeFiles) */
  public files: HomeFile[]
  /** Every MCP server pushed to this node; which a thread gets depends on its folder and harness (see mcp.ts) */
  public mcpServers: McpServer[]
  /** Every skill pushed to this node; which a thread gets depends on its folder and harness (see SkillFolders) */
  public skills: Skill[]
  /** Bumped on every change, so a harness started with older ones is started again for its next turn */
  public generation = 0
  /**
   * Which version of the vault these are (see `PeerInfo.vaultRevision`); 0 when not known: never pushed,
   * or by an app that doesn't say
   */
  public revision: number
  /** The version of the vault the MCP servers and skills are from (see `PeerInfo.skillsRevision`); 0 when not known */
  public skillsRevision: number

  private readonly file: string
  private readonly secretsFile: string
  private readonly filesFile: string
  private readonly mcpServersFile: string
  private readonly skillsFile: string
  private readonly revisionFile: string
  private readonly skillsRevisionFile: string
  /** What meshd was started with. Pushed credentials go on top */
  private readonly own: Record<string, string>

  private constructor(runDir: string, own: Record<string, string>, held: Held) {
    this.file = join(runDir, 'credentials.json')
    this.secretsFile = join(runDir, 'secrets.json')
    this.filesFile = join(runDir, 'files.json')
    this.mcpServersFile = join(runDir, 'mcp-servers.json')
    this.skillsFile = join(runDir, 'skills.json')
    this.revisionFile = join(runDir, 'vault-revision.json')
    this.skillsRevisionFile = join(runDir, 'skills-revision.json')
    this.own = own
    this.env = { ...own, ...held.pushed }
    this.secrets = held.secrets
    this.files = held.files
    this.mcpServers = held.mcpServers
    this.skills = held.skills
    this.revision = held.revision
    this.skillsRevision = held.skillsRevision
  }

  static async load(runDir: string): Promise<Credentials> {
    const own = Object.fromEntries(KNOWN.flatMap((name) => process.env[name] ? [[name, process.env[name]]] : []))
    const read = async <T>(name: string, fallback: T): Promise<T> => {
      const file = join(runDir, name)
      return existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) as T : fallback
    }
    return new Credentials(runDir, own, {
      pushed: await read('credentials.json', {}),
      secrets: await read('secrets.json', []),
      files: await read('files.json', []),
      mcpServers: await read('mcp-servers.json', []),
      skills: await read('skills.json', []),
      revision: await read('vault-revision.json', 0),
      skillsRevision: await read('skills-revision.json', 0),
    })
  }

  /**
   * Take an admin's credentials, in place of any pushed before. The rest only when given: an app (or a
   * server) from before a part of it sends none, and what's held stays. The same ones again (each of the
   * user's devices pushes the vault) change nothing, so no agent is restarted for them
   */
  public async replace(pushed: Record<string, string>, setup: AgentSetup = {}, { revision = 0, skillsRevision }: { revision?: number; skillsRevision?: number } = {}): Promise<void> {
    const env = { ...this.own, ...pushed }
    const { secrets, files, mcpServers } = setup
    const skills = setup.skills && this.withFiles(setup.skills)
    const changed = {
      env: !isDeepStrictEqual(env, this.env),
      secrets: secrets && !isDeepStrictEqual(secrets, this.secrets),
      files: files && !isDeepStrictEqual(files, this.files),
      mcpServers: mcpServers && !isDeepStrictEqual(mcpServers, this.mcpServers),
      skills: skills && !isDeepStrictEqual(skills, this.skills),
    }
    const write = (file: string, value: unknown) => writeFile(file, JSON.stringify(value), { mode: 0o600 })
    if (changed.env) {
      this.env = env
      await write(this.file, pushed)
    }
    if (secrets && changed.secrets) await write(this.secretsFile, this.secrets = secrets)
    if (files && changed.files) await write(this.filesFile, this.files = files)
    if (mcpServers && changed.mcpServers) await write(this.mcpServersFile, this.mcpServers = mcpServers)
    if (skills && changed.skills) await write(this.skillsFile, this.skills = skills)
    if (Object.values(changed).some(Boolean)) this.generation++
    // Last, so a push cut short is asked for again
    if (skillsRevision !== undefined && skillsRevision !== this.skillsRevision) await write(this.skillsRevisionFile, this.skillsRevision = skillsRevision)
    if (revision !== this.revision) await write(this.revisionFile, this.revision = revision)
  }

  /** Skills that came without their files keep those held here, when they're the same version */
  private withFiles(skills: Skill[]): Skill[] {
    return skills.map((skill) => {
      const files = skill.files ?? this.skills.find((held) => held.hash === skill.hash)?.files
      return files ? { ...skill, files } : skill
    })
  }
}

type Held = {
  pushed: Record<string, string>
  secrets: Secret[]
  files: HomeFile[]
  mcpServers: McpServer[]
  skills: Skill[]
  revision: number
  skillsRevision: number
}
