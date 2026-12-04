import { appendFileSync, chmodSync, chownSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'

/*
 * Who a container's agent runs as. A thread's folder is the host's, and in a Docker container root
 * is the host's root: everything an agent ran as root wrote (files, git objects, refs) came out
 * owned by root on the host, where the user's own git then couldn't write. So a server whose
 * containers share the host's users (Docker) asks its container to run the agent as the folder's
 * owner (MESHD_RUN_AS=<uid>:<gid>), and what they write is the user's.
 *
 * meshd itself stays root: sshd needs it to let other nodes in, and its own state stays out of the
 * agent's reach. What touches the folder runs as the user: the harness and everything the agent
 * runs (Claude Code, Codex, pi), and the checkpoints' git. What the agent uses from meshd (its home
 * folder, its secrets, `meshd …` commands, ssh to other nodes) is handed to the user.
 *
 * Not set (the host runtime, Apple's containers, a plain meshd, a server from before this), all of
 * it runs as meshd does, as before.
 */

export type ThreadUser = { uid: number; gid: number; name: string; home: string }

let current: ThreadUser | undefined

/** The user the agent runs as, when meshd was asked to (and can: it's root) */
export const threadUser = (): ThreadUser | undefined => current

/** `<uid>:<gid>`, as a server sets MESHD_RUN_AS; undefined for anything else, or root */
export function parseRunAs(value: string | undefined): { uid: number; gid: number } | undefined {
  const match = value?.match(/^(\d+):(\d+)$/)
  if (!match) return undefined
  const uid = Number(match[1])
  const gid = Number(match[2])
  return uid > 0 ? { uid, gid } : undefined
}

/**
 * Become able to run the agent as `uid`: it needs a name (ssh refuses to run for a user it can't
 * look up) and a home folder of its own. Once, as root, before anything starts. Does nothing when
 * meshd isn't root, since it couldn't switch users anyway
 */
export function adoptThreadUser(ids: { uid: number; gid: number }): ThreadUser | undefined {
  if (process.getuid?.() !== 0) return undefined
  const user = userFor(ids)
  mkdirSync(user.home, { recursive: true })
  chownSync(user.home, user.uid, user.gid)
  current = user
  return user
}

/**
 * The user with this id, as the image knows it, or added to it. Its group is the folder's, so what it
 * writes is the folder's group too
 */
export function userFor({ uid, gid }: { uid: number; gid: number }, files = { passwd: '/etc/passwd', group: '/etc/group' }): ThreadUser {
  const known = lookUp(files.passwd, uid)
  return known ? { ...known, gid } : addUser(files, uid, gid)
}

/** For tests: run as this user, or (undefined) as meshd does */
export const useThreadUser = (user: ThreadUser | undefined): void => void (current = user)

/** The agent's home folder: the thread user's, or meshd's own */
export const agentHome = (): string => current?.home ?? homedir()

/**
 * Options to start a process as the thread user, in its home: the uid and gid, and the environment
 * with its HOME. As they were without one
 */
export function asThreadUser<T extends { cwd?: string; env?: Record<string, string | undefined> }>(options: T): T & { uid?: number; gid?: number } {
  const user = current
  if (!user) return options
  const env: Record<string, string | undefined> = { ...(options.env ?? process.env), HOME: user.home, USER: user.name, LOGNAME: user.name }
  // meshd's own pointer to the agent's Claude folder (for reading its sessions); Claude finds it from HOME
  if (env.CLAUDE_CONFIG_DIR === claudeDir(user)) delete env.CLAUDE_CONFIG_DIR
  return { ...options, env, uid: user.uid, gid: user.gid }
}

/** Where the agent's Claude Code keeps its sessions, which meshd reads for their titles */
export const claudeDir = (user: ThreadUser): string => join(user.home, '.claude')

/**
 * Hand paths to the thread user, so the agent can use them: what meshd writes for it. Nothing
 * without one. A path that's gone meanwhile is skipped
 */
export function giveToThreadUser(...paths: string[]): void {
  const user = current
  if (!user) return
  for (const path of paths) {
    try {
      chownSync(path, user.uid, user.gid)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

/** Hand a folder and everything in it to the thread user */
export function giveTreeToThreadUser(folder: string): void {
  if (!current) return
  giveToThreadUser(folder)
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) giveTreeToThreadUser(path)
    else giveToThreadUser(path)
  }
}

/** Hand a file to the thread user, and the folders between it and `root` (which it's in) */
export function giveWithFolders(path: string, root: string): void {
  if (!current) return
  const folders: string[] = []
  for (let folder = dirname(path); folder !== root && !relative(root, folder).startsWith('..') && folder !== dirname(folder); folder = dirname(folder)) folders.push(folder)
  giveToThreadUser(path, ...folders)
}

/** Let the thread user through a folder of meshd's (to reach what's handed to it), without listing it */
export function letThreadUserThrough(folder: string): void {
  if (current) chmodSync(folder, 0o711)
}

function lookUp(passwd: string, uid: number): ThreadUser | undefined {
  if (!existsSync(passwd)) return undefined
  for (const line of readFileSync(passwd, 'utf8').split('\n')) {
    const [name, , id, gid, , home] = line.split(':')
    if (name && id === String(uid)) {
      // A system user with no real home (nobody's /nonexistent) gets one of its own
      const usable = home && home !== '/' && !home.startsWith('/nonexistent') ? home : `/home/${name}`
      return { uid, gid: Number(gid), name, home: usable }
    }
  }
  return undefined
}

/** A user for an id the image doesn't know: the folder's owner on the host */
function addUser(files: { passwd: string; group: string }, uid: number, gid: number): ThreadUser {
  const name = 'patisserie'
  const home = `/home/${name}`
  const groups = existsSync(files.group) ? readFileSync(files.group, 'utf8') : ''
  if (!groups.split('\n').some((line) => line.split(':')[2] === String(gid))) appendFileSync(files.group, `${ending(groups)}${name}:x:${gid}:\n`)
  const users = existsSync(files.passwd) ? readFileSync(files.passwd, 'utf8') : ''
  appendFileSync(files.passwd, `${ending(users)}${name}:x:${uid}:${gid}:Patisserie thread:${home}:/bin/sh\n`)
  return { uid, gid, name, home }
}

/** A newline first, when the file doesn't end with one */
const ending = (text: string) => (text && !text.endsWith('\n') ? '\n' : '')
