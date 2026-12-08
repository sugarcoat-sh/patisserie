import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'

import { RpcError } from '@patisserie/core'

import { projectMessages } from '../src/lib/thread-projection'
import { Messages } from '../src/services/messages'
import type { Thread } from '../src/services/threads'
import { BaseStorage } from '../src/utils/base-storage'

/*
 * A video (anything but an image) attached to a message is uploaded to the thread's folder in pieces
 * before the message goes, which then tells the agent where it is, and shows as the video
 */

class MemoryStorage extends BaseStorage {
  public data = new Map<string, unknown>()
  public async get(key: string) { return this.data.get(key) ?? null }
  public async set(key: string, value: unknown) { this.data.set(key, value) }
  public async delete(key: string) { this.data.delete(key) }
  public async clear() { this.data.clear() }
  public async has(key: string) { return this.data.has(key) }
}

const options = { model: 'm', harness: 'claude', effort: 'medium', approval: 'auto' } as never

function setup({ uploads = true } = {}) {
  const thread: Thread = {
    id: 't1', name: 'Thread', description: '', status: 'idle' as never, serverId: 's1', nodeId: 'c1', folder: '/code',
    updatedAt: 0, seenAt: null, archivedAt: null, meta: { headSeq: 0, activity: 'idle', cwd: '/workspace' } as never,
  }
  const calls: { method: string; params: Record<string, unknown> }[] = []
  const connections = {
    rpc: vi.fn(async () => ({
      call: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params })
        if (method === 'fs.upload') {
          if (!uploads) throw new RpcError(RpcError.METHOD_NOT_FOUND, 'Method not found')
          return { path: `.patisserie/attachments/${String(params.id)}/${String(params.name)}`, size: 0 }
        }
        return { ok: true }
      },
    })),
    channel: vi.fn(async () => { throw new Error('No route') }),
    drop: vi.fn(),
  }
  const threads = {
    threads: ref([thread]), get: (id: string) => (id === thread.id ? thread : undefined), applyEvent: vi.fn(), applyActivity: vi.fn(), created: vi.fn(),
    route: (of: Thread) => ({ node: of.serverId }), deleted: ref({}),
  }
  const messages = new Messages({ storage: new MemoryStorage(), threads: threads as never, servers: {} as never, connections: connections as never })
  return { messages, calls }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('window', new EventTarget())
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const video = new Uint8Array(9 * 1024 * 1024).map((_, index) => index % 251)

it('uploads a video in pieces to the thread’s folder, then tells the agent where it is', async () => {
  const { messages, calls } = setup()
  await messages.start()
  const url = URL.createObjectURL(new Blob([video], { type: 'video/mp4' }))
  await messages.send('t1', [{ type: 'text', text: 'It flickers here' }, { type: 'media', url, mimeType: 'video/mp4', alt: 'bug.mp4', size: video.length }], options)

  const uploads = calls.filter((call) => call.method === 'fs.upload')
  expect(uploads.map((call) => [call.params.offset, call.params.folder, call.params.threadId, call.params.name])).toEqual([
    [0, '/workspace', 't1', 'bug.mp4'], [4 * 1024 * 1024, '/workspace', 't1', 'bug.mp4'], [8 * 1024 * 1024, '/workspace', 't1', 'bug.mp4'],
  ])
  const sent = Buffer.concat(uploads.map((call) => Buffer.from(String(call.params.base64), 'base64')))
  expect(sent.equals(Buffer.from(video))).toBe(true)

  const turn = calls.find((call) => call.method === 'turn.send')!
  const input = turn.params.input as { type: string; text: string; file?: { path: string } }[]
  expect(input[0]).toEqual({ type: 'text', text: 'It flickers here' })
  expect(input[1]!.file).toEqual({ name: 'bug.mp4', mimeType: 'video/mp4', size: video.length, path: `.patisserie/attachments/${String(uploads[0]!.params.id)}/bug.mp4` })
  expect(input[1]!.text).toMatch(/attached a video, bug\.mp4 .* saved at \.patisserie\/attachments\//)
  // Played from here, not read back
  expect(messages.localCopy('t1', input[1]!.file!.path)).toBe(url)

  // As the thread shows it: the video, not the text telling the agent of it
  const [message] = projectMessages('t1', [{ seq: 1, at: 1, type: 'item.completed', turnId: 'u', item: { id: 'm', kind: 'user_message', status: 'completed', content: input as never } }], new Map(), new Map())
  expect(message!.parts[1]).toEqual({ type: 'media', url: '', mimeType: 'video/mp4', alt: 'bug.mp4', path: input[1]!.file!.path, size: video.length })
})

it('a server that can’t take attachments says so, and the message waits to be sent again', async () => {
  const { messages, calls } = setup({ uploads: false })
  await messages.start()
  const parts = [{ type: 'media' as const, url: URL.createObjectURL(new Blob(['%PDF'])), mimeType: 'application/pdf', alt: 'spec.pdf' }]
  await messages.send('t1', parts, options)
  expect(calls.some((call) => call.method === 'turn.send')).toBe(false)
  expect(messages.failures.value.t1).toMatch(/can’t take attachments/)
  expect(messages.unsent.value.t1?.parts).toEqual(parts)
})
