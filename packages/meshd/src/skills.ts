import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { forFolder, forHarness, SKILL_NAME, skillFilePath, type HarnessId, type Skill } from '@patisserie/core'

import type { Credentials } from './credentials'
import { giveTreeToThreadUser } from './thread-user'

/*
 * The vault's skills (see Skill in @patisserie/core), as a thread's harness gets them: a folder of the
 * thread's own among meshd's state, which the harness is pointed at as it starts. Nothing goes in the
 * agent's home folder or the project, so threads that run on the machine itself get them too, beside
 * the user's own skills.
 *
 * One folder suits every harness:
 *
 *   skills/<name>/SKILL.md      the skills: Codex and pi are given this folder
 *   .claude-plugin/plugin.json  makes it a Claude Code plugin, whose skills are named patisserie:<name>
 *   .agents/skills              the same skills, where the Antigravity CLI looks in a folder it's given
 */

export type SkillFoldersDeps = {
  credentials: Pick<Credentials, 'skills'>
  /** Where the threads' folders go */
  root: string
  /** Pick by the thread's folder. Not in a server's container: its server did, by the folder on the server */
  scoped: boolean
}

/** Its name is what comes before each skill's in Claude Code */
const PLUGIN = { name: 'patisserie', version: '1.0.0', description: 'Skills from Patisserie’s settings' }

export class SkillFolders {
  private readonly deps: SkillFoldersDeps

  public constructor(deps: SkillFoldersDeps) {
    this.deps = deps
  }

  /**
   * Write a thread's skills out afresh, for a harness about to start: the folder they're in, if it has
   * any. A skill that can't be written is left out, with a warning: the thread still runs
   */
  public prepare(threadId: string, folder: string | undefined, harness: HarnessId): string | undefined {
    const { credentials, scoped } = this.deps
    const skills = forHarness(scoped ? forFolder(credentials.skills, folder) : credentials.skills, harness)
    const dir = this.dir(threadId)
    rmSync(dir, { recursive: true, force: true })
    const written = skills.filter((skill) => this.write(dir, skill))
    if (written.length === 0) return undefined
    this.put(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify(PLUGIN))
    mkdirSync(join(dir, '.agents'))
    symlinkSync('../skills', join(dir, '.agents', 'skills'))
    giveTreeToThreadUser(dir)
    return dir
  }

  /** A thread gone: its skills' folder */
  public forget(threadId: string): void {
    rmSync(this.dir(threadId), { recursive: true, force: true })
  }

  private write(dir: string, { name, files }: Skill): boolean {
    // Its files haven't reached this node yet (see `creds.push`)
    if (!files || !SKILL_NAME.test(name)) return false
    const folder = join(dir, 'skills', name)
    try {
      for (const file of files) {
        const path = skillFilePath(file.path)
        if (!path) throw new Error(`${file.path} isn’t a path in it`)
        this.put(join(folder, path), file.base64 ? Buffer.from(file.content, 'base64') : file.content, file.executable ? 0o700 : 0o600)
      }
      return true
    } catch (error) {
      console.warn(`Couldn’t write the skill ${name}: ${error instanceof Error ? error.message : error}`)
      rmSync(folder, { recursive: true, force: true })
      return false
    }
  }

  private put(path: string, content: string | Buffer, mode = 0o600): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, content, { mode })
  }

  private dir(threadId: string): string {
    return join(this.deps.root, threadId.replace(/[^\w.-]/g, '_'))
  }
}
