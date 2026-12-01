import { existsSync } from 'node:fs'
import { mkdir, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { RpcError, type Api, type Delegation, type FsEntry, type Handlers, type Hello, type MeshSync, type PeerInfo, type Pubkey } from '@patisserie/core'

import type { Credentials } from './credentials'
import type { Links } from './links'
import type { Logins } from './logins'
import type { Spawner } from './spawn'
import type { Threads } from './threads/threads'

/** Who is calling. `admin` is read at call time, so a revocation applies to connections already open */
export type Caller = { pubkey: Pubkey; readonly admin: boolean }

export type HandlersDeps = {
  hello: Hello & { grants: () => Delegation[] }
  info: () => Promise<PeerInfo>
  mesh: MeshSync
  threads: Threads
  credentials: Credentials
  links: Links
  logins: Logins
  spawner?: Spawner
  /** The node that spawned this one, if any: it may push credentials too */
  parent?: Pubkey
  /** A bridge only says who it is: it holds no credentials and runs nothing */
  bridge?: boolean
}

/** What a bridge answers */
const BRIDGE_ANSWERS = new Set<string>(['peer.hello', 'peer.info', 'mesh.refresh'])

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

function allHandlers({ hello, info, mesh, threads, credentials, links, logins, spawner, parent }: HandlersDeps): Handlers<Api, Caller> {
  const spawn = () => {
    if (!spawner) throw RpcError.forbidden('This node can’t start containers')
    return spawner
  }

  return {
    'peer.hello': () => ({ version: hello.version, capabilities: hello.capabilities, grants: hello.grants() }),
    'peer.info': () => info(),
    'link.request': ({ target }, caller) => links.grant(caller.pubkey, target),
    'creds.push': async ({ env }, caller) => {
      if (!caller.admin && caller.pubkey !== parent) throw RpcError.forbidden()
      await credentials.replace(env)
      await spawner?.shareCredentials(env)
    },
    ...adminOnly({
      'fs.list': ({ path }) => listFolder(path),
      'fs.mkdir': ({ path }) => makeFolder(path),

      'thread.list': ({ updatedSince }) => threads.list(updatedSince),
      'thread.create': (request, caller) => threads.create(request, caller.pubkey),
      'thread.update': ({ threadId, title, archived }) => threads.update(threadId, { title, archived }),
      'thread.diff': async ({ threadId, turnId }) => ({ files: await threads.diff(threadId, turnId) }),

      'turn.send': (request, caller) => threads.send({ ...request, by: caller.pubkey }),
      'turn.interrupt': ({ threadId }) => threads.interrupt(threadId),
      'approval.respond': ({ threadId, approvalId, decision }, caller) => threads.respond(threadId, approvalId, decision, caller.pubkey),

      'spawn.thread': (request) => spawn().spawnThread(request),
      'spawn.list': () => spawn().list(),
      'spawn.stop': ({ node }) => spawn().stop(node),

      'harness.login': ({ harness }) => logins.start(harness),
      'harness.login.finish': ({ loginId, code }) => logins.finish(loginId, code),
      'harness.login.cancel': ({ loginId }) => logins.cancel(loginId),
      'mesh.refresh': () => mesh.refresh(),
    }),
  }
}

type AdminHandlers = Omit<Handlers<Api, Caller>, 'peer.hello' | 'peer.info' | 'link.request' | 'creds.push'>

function adminOnly(handlers: AdminHandlers): AdminHandlers {
  return Object.fromEntries(Object.entries(handlers).map(([method, handler]) => [method, (params: unknown, caller: Caller) => {
    if (!caller.admin) throw RpcError.forbidden()
    return (handler as (params: unknown, caller: Caller) => unknown)(params, caller)
  }])) as AdminHandlers
}

/** For the folder picker: visible entries, folders first, noting which are git repositories */
async function listFolder(path: string): Promise<{ path: string; entries: FsEntry[] }> {
  const folder = expand(path)
  const dirents = await readdir(folder, { withFileTypes: true }).catch(() => {
    throw RpcError.notFound(`Can’t open ${folder}`)
  })
  const entries = dirents
    .filter((dirent) => !dirent.name.startsWith('.'))
    .map((dirent): FsEntry => dirent.isDirectory()
      ? { name: dirent.name, kind: 'dir', isGitRepo: existsSync(join(folder, dirent.name, '.git')) }
      : { name: dirent.name, kind: 'file' })
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
  return { path: folder, entries }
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
  return { path: folder }
}
