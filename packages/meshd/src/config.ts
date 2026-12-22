import { existsSync } from 'node:fs'
import { homedir, hostname, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'

import { parsePubkey, type HarnessId, type NewThread, type Pubkey } from '@patisserie/core'

import { parseRunAs } from './thread-user'

/** Set when bundled (tools/bundle.mjs): the release this is */
declare const __MESHD_VERSION__: string | undefined
/** The release this is, as updates compare it; 0.0.0-dev unbundled */
export const VERSION: string = typeof __MESHD_VERSION__ === 'string' ? __MESHD_VERSION__ : '0.0.0-dev'

export type MeshdConfig = {
  /** The account this node belongs to: the only setting a user must supply */
  account: Pubkey
  name: string
  relays: string[]
  stun: string[]
  tags: string[]
  /** Durable: node key, SSH key, event log */
  stateDir: string
  /** Container lifetime: sockets and credentials (tmpfs in a container) */
  runDir: string
  /** Where threads start by default */
  workspace: string
  /** Run the SSH bridge, making this node an SSH target */
  ssh: boolean
  /** Where harness CLIs that aren't on the PATH get installed on first use */
  harnessDir: string
  /**
   * In a thread container, the folder of the Antigravity CLI's its server shares with it
   * (MESHD_ANTIGRAVITY_DIR, set by the server), Google sign-in and all
   */
  antigravityDir?: string
  /** The harnesses this node offers (MESHD_HARNESSES); all of them when not set */
  harnesses?: HarnessId[]
  /**
   * A bridge (MESHD_BRIDGE=1) only carries connections between the other nodes: no threads, no
   * harnesses, no SSH, no containers. One somewhere easy to reach links up the ones that aren't
   */
  bridge?: boolean
  /**
   * Thread containers whose threads have all been idle this long are suspended until they're needed
   * (MESHD_CHILD_IDLE_MINUTES, default 30; 0 keeps them running)
   */
  childIdleMinutes: number
  /**
   * Now and then, ask relays to delete the records this server signed that nothing uses any more,
   * such as a gone thread container's (MESHD_NOSTR_CLEANUP, on unless `0`). It can always be run from the app
   */
  nostrCleanup: boolean

  /* Set by a spawner for the containers it creates; absent for nodes that wait to be adopted */
  parent?: Pubkey
  /** The parent supplies signed mesh records over child-threads (MESHD_PARENT_FEED=1) */
  parentFeed?: boolean
  /** Runtime signaling only. No public relay or mesh key (MESHD_PRIVATE_CHILD=1). */
  privateChild?: boolean
  /**
   * In a container of its own (MESHD_ISOLATED=1, set by a server whose runtime is Docker or Apple's):
   * its home folder is the container's, so the vault's home files are written there (see HomeFiles).
   * Never set for a node running on the machine itself, whose home folder is the user's
   */
  isolated?: boolean
  /**
   * Run the agent as this user (MESHD_RUN_AS=<uid>:<gid>, set by a server whose containers share the
   * host's users: the thread folder's owner), so what it writes there is theirs, not root's. See thread-user.ts
   */
  runAs?: { uid: number; gid: number }
  nodeKey?: string
  /** Hex, newest first */
  meshKeys?: string[]
  sshKey?: string
  bootThread?: NewThread
  /** The first thread's id, when it was too big to come in the environment: the parent has it */
  bootThreadFromParent?: string
  /**
   * A thread to take up from the parent, its container lost (see `RestoredThread`): asked for like a
   * first thread too big for the environment. Its own variable, so an image from before restoring
   * doesn't start it as a new thread over the history its server holds
   */
  restoreThreadFromParent?: string
}

const inContainer = existsSync('/.dockerenv') || existsSync('/run/.containerenv')

const list = (value: string | undefined) => value?.split(',').map((item) => item.trim()).filter(Boolean) ?? []

/**
 * Configuration from the environment. The defaults differ by where meshd runs: a container gets
 * the conventional paths (/var/lib/meshd, /run/meshd, /workspace); a user's machine gets their
 * home directory and the folder meshd was started in.
 */
export function configFromEnv(env: Record<string, string | undefined> = process.env): MeshdConfig {
  const account = env.MESHD_ACCOUNT ?? env.ACCOUNT_PUBKEY
  if (!account) throw new Error('Set MESHD_ACCOUNT to your account’s public key (Settings → Account in the app).')
  const privateChild = env.MESHD_PRIVATE_CHILD === '1'
  if (privateChild && (!env.MESHD_PARENT || !env.MESHD_NODE_KEY)) throw new Error('A private child needs its parent and its own identity')
  const relays = privateChild ? [] : list(env.MESHD_RELAYS)
  if (!privateChild && relays.length === 0) throw new Error('Set MESHD_RELAYS to one or more Nostr relay URLs, comma separated.')

  const dataHome = env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share')
  const stateDir = env.MESHD_STATE_DIR ?? (inContainer ? '/var/lib/meshd' : join(dataHome, 'meshd'))

  return {
    account: parsePubkey(account),
    name: env.MESHD_NAME ?? hostname(),
    relays,
    stun: env.MESHD_STUN ? list(env.MESHD_STUN) : ['stun:stun.l.google.com:19302'],
    tags: list(env.MESHD_TAGS),
    stateDir,
    runDir: runDirFromEnv(env),
    workspace: env.MESHD_WORKSPACE ?? (inContainer ? '/workspace' : process.cwd()),
    ssh: env.MESHD_SSH ? env.MESHD_SSH === '1' : inContainer && existsSync('/usr/sbin/sshd'),
    harnessDir: env.MESHD_HARNESS_DIR ?? join(stateDir, 'harnesses'),
    harnesses: env.MESHD_HARNESSES ? harnessList(env.MESHD_HARNESSES) : undefined,
    antigravityDir: env.MESHD_ANTIGRAVITY_DIR || undefined,
    bridge: env.MESHD_BRIDGE === '1',
    childIdleMinutes: minutes(env.MESHD_CHILD_IDLE_MINUTES, 30),
    nostrCleanup: env.MESHD_NOSTR_CLEANUP !== '0',
    privateChild,
    parentFeed: env.MESHD_PARENT_FEED === '1',
    parent: env.MESHD_PARENT ? parsePubkey(env.MESHD_PARENT) : undefined,
    isolated: env.MESHD_ISOLATED === '1',
    runAs: parseRunAs(env.MESHD_RUN_AS),
    nodeKey: env.MESHD_NODE_KEY,
    meshKeys: !privateChild && env.MESHD_MESH_KEY ? list(env.MESHD_MESH_KEY) : undefined,
    sshKey: env.MESHD_SSH_KEY,
    bootThread: env.MESHD_BOOT_THREAD ? JSON.parse(env.MESHD_BOOT_THREAD) : undefined,
    bootThreadFromParent: env.MESHD_BOOT_THREAD_FROM_PARENT,
    restoreThreadFromParent: env.MESHD_RESTORE_THREAD_FROM_PARENT,
  }
}

/** What only meshd is to read: this node's keys, and its first thread's prompt (which can be long) */
const OWN = ['MESHD_NODE_KEY', 'MESHD_SSH_KEY', 'MESHD_MESH_KEY', 'MESHD_BOOT_THREAD']

/**
 * Take them out of the environment once the config has them. Harnesses get a copy of meshd's own, so an
 * agent that ran `env` put this node's keys in its conversation, and so with the model's provider. (Not a
 * boundary against the agent: where it runs as the same user as meshd, it can still go and find them.)
 */
export function dropKeys(env: Record<string, string | undefined> = process.env): void {
  for (const name of OWN) delete env[name]
}

/** The run dir on its own, for the CLI commands that only need to find the running meshd */
export function runDirFromEnv(env: Record<string, string | undefined> = process.env): string {
  if (env.MESHD_RUN_DIR) return env.MESHD_RUN_DIR
  if (inContainer) return '/run/meshd'
  return join(env.XDG_RUNTIME_DIR ?? join(tmpdir(), `meshd-${userInfo().uid}`), 'meshd')
}

function minutes(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Expected a number of minutes, not ${value}`)
  return parsed
}

const HARNESS_IDS: readonly HarnessId[] = ['claude', 'codex', 'pi', 'antigravity']

/** MESHD_HARNESSES: some of claude, codex, pi and antigravity, comma separated */
function harnessList(value: string): HarnessId[] {
  const ids = list(value)
  const unknown = ids.filter((id) => !HARNESS_IDS.includes(id as HarnessId))
  if (unknown.length > 0) throw new Error(`MESHD_HARNESSES takes ${HARNESS_IDS.join(', ')}, not ${unknown.join(', ')}`)
  return ids as HarnessId[]
}
