import { RpcError, type Pubkey, type SendResult, type Api } from '@patisserie/core'

import type { Spawner } from './spawn'
import type { ChildThreads } from './threads/children'

export type RecoveryDeps = {
  spawner: Pick<Spawner, 'lost' | 'spawnThread'> & Partial<Pick<Spawner, 'replaced'>>
  children: Pick<ChildThreads, 'meta' | 'mirrored' | 'folder' | 'history' | 'rehome'>
  /** Whether a child is connected to us now: one that is isn't lost, whatever its runtime says */
  connected: (node: Pubkey) => boolean
}

type Send = Parameters<Api['turn.send']>[0]

/**
 * Threads whose containers are gone for good (removed by hand, a prune, another server sweeping a
 * shared Docker daemon), taken up in new ones. A server keeps every event of its children's threads,
 * so a message to one whose container is gone starts a new container with the thread's history, and
 * the message as its first turn there. The agent starts a new harness session told the conversation so
 * far (its old session went with the container), and the thread says what happened. The thread's folder
 * is the user's, mounted, so its files are as they were; what was in the container besides is lost
 */
export class Recovery {
  private readonly deps: RecoveryDeps
  /** Threads being taken up, so a message sent twice meanwhile doesn't start two containers */
  private readonly rebuilding = new Map<string, Promise<SendResult>>()

  public constructor(deps: RecoveryDeps) {
    this.deps = deps
  }

  /**
   * A child of ours that can't come back: no container of ours runs it, and it isn't connected. Only
   * one whose threads' events are all kept here (it sends them up), since only those can be taken up
   */
  public async lost(node: Pubkey): Promise<boolean> {
    if (this.deps.connected(node) || !this.deps.children.mirrored(node)) return false
    return this.deps.spawner.lost(node)
  }

  /** Take a thread up in a new container, starting with this message. Its result is the send's */
  public rebuild(node: Pubkey, request: Send, by: Pubkey): Promise<SendResult> {
    let rebuilding = this.rebuilding.get(request.threadId)
    if (!rebuilding) {
      rebuilding = this.start(node, request, by).finally(() => this.rebuilding.delete(request.threadId))
      this.rebuilding.set(request.threadId, rebuilding)
    }
    return rebuilding
  }

  private async start(node: Pubkey, { threadId, turnId, input, basedOn, selection }: Send, by: Pubkey): Promise<SendResult> {
    const { spawner, children } = this.deps
    const meta = children.meta(threadId)
    if (!meta) throw RpcError.notFound(`No thread ${threadId} here`)
    const history = children.history(threadId)
    // Written without seeing something since (a turn the agent finished before the container went, say):
    // the app shows it, and the user sends again. A page's saved state isn't news
    const since = history.filter((event) => event.seq > basedOn)
    if (basedOn > meta.headSeq || since.some((event) => event.type !== 'page.state')) return { error: 'stale', headSeq: meta.headSeq }
    if (history[0]?.type !== 'thread.created') throw RpcError.unreachable('The thread’s container is gone, and this server doesn’t have its whole history to start it again from')
    const folder = meta.scratch ? undefined : children.folder(node)
    if (!meta.scratch && !folder) throw RpcError.unreachable('The thread’s container is gone, and this server doesn’t know which folder it worked in')

    console.log(`Starting thread ${threadId} again in a new container: its container is gone`)
    let moved = false
    try {
      // A steer has no turn to join: it's the new container's first turn either way
      await spawner.spawnThread(
        { threadId, cwd: folder ?? '', ...(meta.scratch ? { scratch: true } : {}), harness: selection?.harness ?? meta.harness, model: selection?.model ?? meta.model, effort: selection?.effort ?? meta.effort, approval: meta.approval, input, ...(meta.parent ? { parent: meta.parent } : {}) },
        {
          restore: { events: history, turnId, by, ...(meta.scratch ? { scratch: true } : {}) },
          // Before the container starts: what it sends up as it comes up belongs to this thread
          beforeRun: (child) => void (moved = children.rehome(threadId, child) !== undefined),
        },
      )
      spawner.replaced?.(node)
      return { ok: true }
    } catch (error) {
      if (moved) children.rehome(threadId, node)
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`Couldn’t start thread ${threadId} again: ${message}`)
      throw error instanceof RpcError ? error : RpcError.unreachable(`The thread’s container is gone, and a new one couldn’t be started: ${message}`)
    }
  }
}
