import { existsSync } from 'node:fs'
import { mkdir, open, readdir, stat } from 'node:fs/promises'
import { isUtf8 } from 'node:buffer'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { RpcError, type Api, type Delegation as Grant, type FileContent, type FsEntry, type Handlers, type Hello, type MeshSync, type PeerInfo, type Pubkey } from '@patisserie/core'

import type { Credentials } from './credentials'
import type { ChildThreads } from './threads/children'
import type { Delegation } from './delegation'
import type { PlanLimits } from './limits'
import type { Links } from './links'
import type { Logins } from './logins'
import type { SkillRepos } from './skill-repos'
import type { Spawner } from './spawn'
import type { Threads } from './threads/threads'
import type { UsageLog } from './threads/usage-log'
import type { Updater } from './updates'
import type { HarnessUpdates } from './harness/harness-updates'
import type { LintRuleSet } from './lint/lint-rules'
import type { Notifications } from './push/notifications'
import type { Recovery } from './recovery'
import type { NostrCleaner } from './nostr-cleanup'
import { giveToThreadUser } from './thread-user'
import { writeUpload } from './uploads'

/** Who is calling. `admin` is read at call time, so a revocation applies to connections already open */
export type Caller = { pubkey: Pubkey; readonly admin: boolean }

export type HandlersDeps = {
  hello: Hello & { grants: () => Grant[] }
  info: () => Promise<PeerInfo>
  mesh: MeshSync
  threads: Threads
  credentials: Credentials
  links: Links
  logins: Logins
  /** The subscription usage of the harnesses here (`harness.limits`) */
  limits?: PlanLimits
  /** What the turns of the threads here (and children's) used (`usage.turns`) */
  usage?: UsageLog
  spawner?: Spawner
  delegation: Delegation
  /** Finds skills in git repositories, on a server */
  skillRepos?: SkillRepos
  /** The node that spawned this one, if any: it may push credentials too */
  parent?: Pubkey
  /** A bridge only says who it is: it holds no credentials and runs nothing */
  bridge?: boolean
  /** Updates this node, when it can update itself */
  updater?: Updater
  /** Keeps the harness CLIs up to date, on a server */
  harnessUpdates?: HarnessUpdates
  /** The rules what's written here is linted with, on a server */
  lintRules?: LintRuleSet
  /** What a server holds of its children's threads, so it answers for them */
  children?: ChildThreads
  /** Call a child of ours on the caller's behalf (it takes our word on who that is), waking it if it's asleep */
  callChild?: CallChild
  /** Deletes the relay records this server signed that nothing uses any more */
  cleaner?: NostrCleaner
  /** Takes up a child's thread in a new container when its own is gone, on the next message sent to it */
  recovery?: Recovery
  /** Gives back disk space nothing uses any more, on a server. Says how many bytes */
  clearData?: () => number
  /** Notifies the user's devices of the threads here, on a server */
  notifications?: Notifications
}

export type CallChild = <M extends keyof Api & string>(child: Pubkey, caller: Pubkey, method: M, params: Parameters<Api[M]>[0]) => Promise<ReturnType<Api[M]>>

/** What a bridge answers */
const BRIDGE_ANSWERS = new Set<string>(['peer.hello', 'peer.info', 'peer.ping', 'mesh.refresh', 'update.status', 'update.check', 'update.apply', 'update.configure'])

/**
 * The RPC surface. Anyone in the mesh may ask who we are, our children may ask for links, and our
 * parent may pass on credentials; everything else is for admins
 */
export function createHandlers(deps: HandlersDeps): Handlers<Api, Caller> {
  const handlers = allHandlers(deps)
  if (!deps.bridge) return handlers
  const refuse = () => {
    throw RpcError.forbidden('This is a bridge: it only carries connections between your other nodes')
  }
  return Object.fromEntries(Object.entries(handlers).map(([method, handler]) => [method, BRIDGE_ANSWERS.has(method) ? handler : refuse])) as Handlers<Api, Caller>
}

function allHandlers({ hello, info, mesh, threads, credentials, links, logins, limits, usage, spawner, delegation, skillRepos, parent, updater, harnessUpdates, lintRules, children, callChild, recovery, cleaner, notifications, clearData }: HandlersDeps): Handlers<Api, Caller> {
  const spawn = () => {
    if (!spawner) throw RpcError.forbidden('This node can’t start containers')
    return spawner
  }
  const updating = () => {
    if (!updater) throw RpcError.invalid('This server doesn’t update itself: update it the way it was installed (a new image, or the desktop app)')
    return updater
  }
  const harnessUpdating = () => {
    if (!harnessUpdates) throw RpcError.invalid('This server doesn’t keep its harnesses up to date itself: update it the way it was installed')
    return harnessUpdates
  }
  const linting = () => {
    if (!lintRules) throw RpcError.invalid('This node doesn’t say how it lints: its server does')
    return lintRules
  }
  const repos = () => {
    if (!skillRepos) throw RpcError.invalid('This node doesn’t look for skills: its server does')
    return skillRepos
  }
  const notifying = () => {
    if (!notifications) throw RpcError.invalid('This node doesn’t send notifications: its server does')
    return notifications
  }
  /** The child a thread runs on, when it's one of our children's rather than ours: calls about it go there */
  const childOf = (threadId: string | undefined): Pubkey | undefined =>
    threadId && callChild && !threads.has(threadId) ? children?.nodeOf(threadId) : undefined
  /**
   * `childOf`, after holding the thread if it's in a container of ours whose threads aren't held here:
   * one started before servers kept their children's threads, and asleep since, never reported them.
   * Without this a call about it fell through to this node, which doesn't have it, and the app kept
   * an archive (or a deletion) on the one device that asked. Asking the child wakes it
   */
  const childOrAdopt = async (threadId: string, caller: Pubkey): Promise<Pubkey | undefined> => {
    const known = childOf(threadId)
    if (known || !spawner || !children || !callChild || threads.has(threadId) || children.wasDeleted(threadId)) return known
    const container = await spawner.childFor(threadId)
    if (!container) return undefined
    children.adopt(container.node, container.folder, await callChild(container.node, caller, 'thread.list', {}))
    return childOf(threadId)
  }
  /** A thread method: ours handles it here, a child's is passed on to the child */
  const onThread = <M extends 'thread.diff' | 'thread.compact' | 'turn.interrupt' | 'approval.respond' | 'secret.provide' | 'question.answer' | 'page.state'>(method: M, here: Handlers<Api, Caller>[M]) =>
    (async (params: Parameters<Api[M]>[0], caller: Caller) => {
      const child = await childOrAdopt(params.threadId, caller.pubkey)
      return child ? callChild!(child, caller.pubkey, method, params) : here(params as never, caller)
    }) as Handlers<Api, Caller>[M]

  return {
    'peer.hello': () => ({ version: hello.version, capabilities: hello.capabilities, grants: hello.grants() }),
    'peer.info': () => info(),
    'peer.ping': () => null,
    'link.request': ({ target }, caller) => links.grant(caller.pubkey, target),
    // Threads that start threads: each checks who's asking itself (linked nodes, children, the parent thread's node)
    'thread.delegate': (request, caller) => delegation.start(request, caller.pubkey, caller.admin),
    'thread.read': ({ threadId }, caller) => delegation.read(threadId, caller.pubkey, caller.admin),
    'thread.message': (params, caller) => delegation.message(params, caller.pubkey, caller.admin),
    'thread.childDone': (params, caller) => delegation.childDone(params, caller.pubkey),
    'thread.boot': (_, caller) => spawn().bootThread(caller.pubkey),
    'creds.push': async ({ env, secrets, files, mcpServers, skills, revision, skillsRevision }, caller) => {
      if (!caller.admin && caller.pubkey !== parent) throw RpcError.forbidden()
      await credentials.replace(env, { secrets, files, mcpServers, skills }, { revision, skillsRevision })
      // Skills as they're held here: some may have come without their files
      await spawner?.shareCredentials(env, { secrets, files, mcpServers, ...(skills ? { skills: credentials.skills } : {}) })
    },
    // Only a child of ours: the spawner checks
    'creds.pull': (_, caller) => spawn().credentialsFor(caller.pubkey),
    // Only a child of ours: it runs the harness versions we do
    'harness.versions': (_, caller) => {
      if (!spawner?.isChild(caller.pubkey)) throw RpcError.forbidden('Only a thread container of this server can ask')
      return harnessUpdates?.versionsHere() ?? {}
    },
    // Only a child of ours: it lints with the rules we do
    'lint.rules': ({ have }, caller) => {
      if (!spawner?.isChild(caller.pubkey)) throw RpcError.forbidden('Only a thread container of this server can ask')
      return linting().rules(have)
    },
    ...adminOnly({
      'skills.find': ({ repo, ref }) => repos().find(repo, ref),
      'skills.read': ({ repo, commit, path }) => repos().read(repo, commit, path),
      'fs.list': ({ path, hidden, threadId }, caller) => {
        const child = childOf(threadId)
        return child ? callChild!(child, caller.pubkey, 'fs.list', { path, hidden }) : listFolder(path, { hidden })
      },
      'fs.read': ({ path, limit, offset, threadId }, caller) => {
        const child = childOf(threadId)
        return child ? callChild!(child, caller.pubkey, 'fs.read', { path, limit, ...(offset ? { offset } : {}) }) : readFile(path, limit, offset)
      },
      'fs.upload': ({ threadId, ...piece }, caller) => {
        const child = childOf(threadId)
        return child ? callChild!(child, caller.pubkey, 'fs.upload', piece) : writeUpload(piece)
      },
      'fs.mkdir': ({ path }) => makeFolder(path),

      'thread.list': ({ updatedSince }) => threads.list(updatedSince),
      'thread.create': (request, caller) => threads.create(request, caller.pubkey),
      'thread.update': async ({ threadId, title, archived, idleCompaction }, caller) => {
        const child = await childOrAdopt(threadId, caller.pubkey)
        if (!child) return threads.update(threadId, { title, archived, idleCompaction })
        // A new title, and compacting while idle, are the child's to record. An archive is kept here, for every client now, and the child hears when it's up
        if (title !== undefined || idleCompaction !== undefined) {
          children!.report(child, await callChild!(child, caller.pubkey, 'thread.update', { threadId, ...(title !== undefined ? { title } : {}), ...(idleCompaction ? { idleCompaction } : {}) }))
        }
        if (archived !== undefined) children!.archive(threadId, archived, caller.pubkey)
        return children!.meta(threadId)!
      },
      'thread.delete': async ({ threadId }, caller) => {
        const child = await childOrAdopt(threadId, caller.pubkey)
        if (!child) {
          // Deleted already: done
          if (children?.wasDeleted(threadId)) return
          return threads.delete(threadId)
        }
        const snapshots = children!.hasSnapshots(threadId)
        // Gone for every client now, whatever becomes of its container
        children!.delete(threadId)
        const forget = () => callChild!(child, caller.pubkey, 'thread.delete', { threadId })
        if (spawner && children!.threadsOf(child).length === 0) {
          // Its container's only thread: the container goes too. Its snapshots are in the folder's
          // repository, so they'd outlast it: it lets go of them first. Not done from here, as git runs
          // what a repository's settings say to, and the agent could write those
          await spawner.discard(child, snapshots ? forget : undefined).catch((error: Error) => console.warn(`Couldn’t remove the container of deleted thread ${threadId}: ${error.message}`))
        } else {
          // The container runs other threads too: it forgets this one if it can (one from before deleting
          // keeps its history, which nothing asks it for)
          await forget().catch(() => {})
        }
      },
      'thread.diff': onThread('thread.diff', async ({ threadId, turnId }) => ({ files: await threads.diff(threadId, turnId) })),
      'thread.compact': onThread('thread.compact', ({ threadId }, caller) => threads.compact(threadId, caller.pubkey)),

      'turn.send': async (request, caller) => {
        const child = await childOrAdopt(request.threadId, caller.pubkey)
        if (!child) return threads.send({ ...request, by: caller.pubkey })
        // Its container gone for good (not asleep): a new one takes the thread up, starting with this message
        if (recovery && await recovery.lost(child)) return recovery.rebuild(child, request, caller.pubkey)
        return callChild!(child, caller.pubkey, 'turn.send', request)
      },
      'turn.interrupt': onThread('turn.interrupt', ({ threadId }) => threads.interrupt(threadId)),
      'approval.respond': onThread('approval.respond', ({ threadId, approvalId, decision }, caller) => threads.respond(threadId, approvalId, decision, caller.pubkey)),
      'secret.provide': onThread('secret.provide', ({ threadId, requestId, value }, caller) => threads.provideSecret(threadId, requestId, value, caller.pubkey)),
      'question.answer': onThread('question.answer', ({ threadId, requestId, answers, unanswered }, caller) =>
        threads.answerQuestion(threadId, requestId, { answers, ...(unanswered ? { unanswered } : {}) }, caller.pubkey)),
      'page.state': onThread('page.state', ({ threadId, itemId, state }, caller) => threads.savePageState(threadId, itemId, state, caller.pubkey)),

      'spawn.thread': (request) => spawn().startThread(request),
      'spawn.list': () => spawn().list(),
      'spawn.stop': ({ node }) => spawn().stop(node),

      'harness.login': ({ harness, purpose }) => logins.start(harness, purpose),
      'harness.login.finish': ({ loginId, code }) => logins.finish(loginId, code),
      'harness.login.cancel': ({ loginId }) => logins.cancel(loginId),
      'harness.limits': (params) => limits?.read(params ?? {}) ?? [],
      'harness.limits.history': ({ since } = {}) => limits?.history(since) ?? [],
      'usage.turns': ({ after } = {}) => usage?.read(after) ?? { turns: [], cursor: 0 },
      'mesh.refresh': () => mesh.refresh(),
      'push.subscribe': ({ target }, caller) => notifying().subscribe(caller.pubkey, target),
      'push.presence': (presence, caller) => notifying().presence(caller.pubkey, presence),
      'push.test': (_, caller) => notifying().test(caller.pubkey),
      'data.clear': () => {
        if (!clearData) throw RpcError.invalid('This node doesn’t clear its own data: its server does')
        return { freed: clearData() }
      },
      'nostr.cleanup': ({ dryRun = true } = {}) => {
        if (!cleaner) throw RpcError.invalid('This node doesn’t clean up relay records: its server does')
        return cleaner.run({ dryRun })
      },

      'update.status': () => updating().status(),
      'update.check': () => updating().check(),
      'update.apply': () => updating().apply(),
      'update.configure': ({ auto }) => updating().configure(auto),

      'harness.updates.status': () => harnessUpdating().status(),
      'harness.updates.check': () => harnessUpdating().check(),
      'harness.updates.apply': () => harnessUpdating().apply(),
      'harness.updates.configure': ({ auto }) => harnessUpdating().configure(auto),

      'lint.status': () => linting().status(),
      'lint.configure': ({ mode }) => linting().configure(mode),
    }),
  }
}

type AdminHandlers = Omit<Handlers<Api, Caller>, 'peer.hello' | 'peer.info' | 'peer.ping' | 'link.request' | 'creds.push' | 'creds.pull' | 'harness.versions' | 'lint.rules' | 'thread.delegate' | 'thread.read' | 'thread.message' | 'thread.childDone' | 'thread.boot'>

function adminOnly(handlers: AdminHandlers): AdminHandlers {
  return Object.fromEntries(Object.entries(handlers).map(([method, handler]) => [method, (params: unknown, caller: Caller) => {
    if (!caller.admin) throw RpcError.forbidden()
    return (handler as (params: unknown, caller: Caller) => unknown)(params, caller)
  }])) as AdminHandlers
}

/**
 * For the folder picker and the file browser: entries, folders first, noting which are git
 * repositories. Hidden ones (dotfiles) only when asked for
 */
async function listFolder(path: string, { hidden = false }: { hidden?: boolean } = {}): Promise<{ path: string; entries: FsEntry[] }> {
  const folder = expand(path)
  const dirents = await readdir(folder, { withFileTypes: true }).catch(() => {
    throw RpcError.notFound(`Can’t open ${folder}`)
  })
  const entries = dirents
    .filter((dirent) => hidden ? dirent.name !== '.git' : !dirent.name.startsWith('.'))
    .map((dirent): FsEntry => dirent.isDirectory()
      ? { name: dirent.name, kind: 'dir', isGitRepo: existsSync(join(folder, dirent.name, '.git')) }
      : { name: dirent.name, kind: 'file' })
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
  return { path: folder, entries }
}

const READ_LIMIT = 1024 * 1024
const READ_LIMIT_MAX = 8 * 1024 * 1024

/**
 * A file for the app's viewer: text when it reads as text, otherwise its bytes; up to `limit` either
 * way, from `offset` (a piece of a video, say)
 */
export async function readFile(path: string, limit = READ_LIMIT, offset = 0): Promise<FileContent> {
  const file = expand(path)
  const info = await stat(file).catch(() => {
    throw RpcError.notFound(`Can’t open ${file}`)
  })
  if (!info.isFile()) throw RpcError.invalid(`${file} isn’t a file`)
  const start = Number.isInteger(offset) && offset > 0 ? Math.min(offset, info.size) : 0
  const size = Math.min(info.size - start, Math.max(1, Math.min(limit, READ_LIMIT_MAX)))
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(size)
    const { bytesRead } = await handle.read(buffer, 0, size, start)
    const bytes = buffer.subarray(0, bytesRead)
    const binary = bytes.includes(0) || !isUtf8(bytes)
    const truncated = info.size > start + bytesRead
    return {
      path: file,
      size: info.size,
      modifiedAt: info.mtimeMs,
      truncated,
      binary,
      offset: start,
      ...(binary ? { base64: bytes.toString('base64') } : { text: bytes.toString('utf8') }),
    }
  } finally {
    await handle.close()
  }
}

/** Paths as the app sends them: absolute, or under ~ */
const expand = (path: string) => resolve(path.replace(/^~(?=$|\/)/, homedir()))

async function makeFolder(path: string): Promise<{ path: string }> {
  const folder = expand(path)
  const name = basename(folder)
  if (!name || name === '.' || name === '..') throw RpcError.invalid(`${path} isn’t a folder name`)
  if (existsSync(folder)) throw RpcError.invalid(`${name} already exists`)
  if (!existsSync(dirname(folder))) throw RpcError.notFound(`Can’t open ${dirname(folder)}`)
  await mkdir(folder)
  // In a thread's container, the folder is its user's, like everything else the agent makes
  giveToThreadUser(folder)
  return { path: folder }
}
