import type { Pubkey } from './keys'
import { matchesScope } from './mesh'
import type { McpServer } from './mcp'
import type { StoredSkill } from './skills'

/*
 * The credential vault: the secrets harnesses run with (API keys, subscription tokens), kept where
 * every admin device can read and edit them, and no node can. It is one record, sealed with the
 * vault key (see sealWithKey); the vault key is wrapped for each admin device (see wrapKeys).
 * Nodes never read the vault: an admin pushes them its contents with `creds.push`.
 */

export type Vault = {
  /** Environment variables, e.g. CLAUDE_CODE_OAUTH_TOKEN. Harnesses run with them, so their agents can read them too */
  env: Record<string, string>
  /** Secrets for agents to use without them being in their environment (see Secret). Absent from vaults from before them */
  secrets?: Secret[]
  /** Files put in thread containers' home folders (see HomeFile). Absent from vaults from before them */
  files?: HomeFile[]
  /** MCP servers agents are started with (see McpServer). Absent from vaults from before them */
  mcpServers?: McpServer[]
  /** Skills agents are started with: what they are, and where their files are kept (see StoredSkill). Absent from vaults from before them */
  skills?: StoredSkill[]
}

/**
 * A secret an agent uses without it ever being in its environment or its conversation: a file of its
 * own on the thread's node, which the agent reads only in the command that needs it
 * (`"$(cat "$MESHD_SECRETS/NAME")"`). An SSH private key is used by git too (GIT_SSH_COMMAND), so a
 * deploy key added to GitHub lets threads clone and push.
 *
 * Kept out of sight, not out of reach: an agent that wants to read the file can. It keeps secrets out
 * of what the agent prints and says, and so out of transcripts and the provider's logs
 */
export type Secret = {
  /** Its file's name: letters, digits, `_`, `.` and `-` */
  name: string
  value: string
  /** What it's for, told to the agent */
  description?: string
  /**
   * The folders (on the server) whose threads get it, as glob patterns (`*` matches anything,
   * `/` included). Absent: every thread
   */
  folders?: string[]
}

/**
 * A file put in the home folder of a thread's container before its harness starts, whatever the
 * harness: `~/.claude/settings.json` for Claude Code, `~/.codex/config.toml` for Codex, or a homemade
 * harness's own. meshd doesn't read it, only writes it, in place of whatever was there.
 *
 * Only in containers (Docker, Apple's): a thread running on the machine itself (the host runtime, or
 * a plain meshd) runs as the user, in their real home folder, so it never gets these. Agents can read
 * them: what they shouldn't see goes in Secrets
 */
export type HomeFile = {
  /** Where, in the home folder: `~/` and then a relative path, with no `.` or `..` in it */
  path: string
  content: string
  /** The folders (on the server) whose threads get it, as for Secret. Absent: every thread */
  folders?: string[]
}

export const SECRET_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/

/**
 * A home file's path, without its `~/`, if it's one: it stays inside the home folder, so a file can't
 * land anywhere surprising
 */
export const homeFilePath = (path: string): string | undefined => {
  if (!path.startsWith('~/') || path.length > 256) return undefined
  const segments = path.slice(2).split('/')
  const fine = segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..' && !/[\\\0]/.test(segment))
  return fine ? segments.join('/') : undefined
}

/**
 * Of things limited to folders (secrets, home files, MCP servers, skills), those a thread working in `folder` gets. A
 * thread with no folder of the user's (`scratch`, folder undefined) gets only those for every thread
 */
export const forFolder = <T extends { folders?: string[] }>(items: T[], folder: string | undefined): T[] =>
  items.filter((item) => (folder === undefined ? !item.folders?.length : matchesScope(folder, item.folders?.length ? item.folders.flatMap(withSubfolders) : undefined)))

/** The secrets a thread working in `folder` gets */
export const secretsFor = (secrets: Secret[], folder: string | undefined): Secret[] => forFolder(secrets, folder)

/** A folder pattern covers the folder and everything in it: `/code/app` matches `/code/app/web` too */
const withSubfolders = (pattern: string): string[] => {
  const folder = pattern.replace(/\/+$/, '')
  return folder.endsWith('*') ? [folder] : [folder, `${folder}/*`]
}

/** An SSH private key (OpenSSH, PEM or PKCS#8): handed to ssh, and so git, as well as kept as a file */
export const isSshKey = (value: string): boolean => /-----BEGIN (OPENSSH |RSA |EC |DSA )?PRIVATE KEY-----/.test(value)

export const VAULT_TAG = 'vault'

/** Where the vault key wrapped for one admin device lives */
export const vaultKeysTag = (admin: Pubkey) => `vault-key:${admin}`
