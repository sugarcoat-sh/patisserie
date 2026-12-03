import type { Pubkey } from './keys'
import { matchesScope } from './mesh'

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

export const SECRET_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/

/** The secrets a thread working in `folder` gets */
export const secretsFor = (secrets: Secret[], folder: string): Secret[] =>
  secrets.filter((secret) => matchesScope(folder, secret.folders?.length ? secret.folders.flatMap(withSubfolders) : undefined))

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
