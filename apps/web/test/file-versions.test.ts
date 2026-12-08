import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { FileContent } from '@patisserie/core'

import { Files } from '../src/services/files'

/*
 * The agent may write over an image it showed (a chart drawn again): the app reads it again once it
 * has changed, rather than showing what it read first for as long as it's open
 */

function setup() {
  const file = { bytes: 'first', modifiedAt: 1 }
  const reads: { limit?: number; offset?: number }[] = []
  const rpc = {
    call: async (_method: string, { limit, offset }: { limit?: number; offset?: number }): Promise<FileContent> => {
      reads.push({ limit, offset })
      const bytes = file.bytes.slice(offset ?? 0, (offset ?? 0) + (limit ?? Infinity))
      return { path: '/w/chart.png', size: file.bytes.length, modifiedAt: file.modifiedAt, binary: true, base64: btoa(bytes), truncated: false, offset: offset ?? 0 }
    },
  }
  const thread = { id: 't1', serverId: 's1', nodeId: 's1', folder: '/w', meta: { cwd: '/w' } }
  const threads = { get: () => thread, route: () => ({ node: 's1' }) }
  const files = new Files({ storage: {} as never, threads: threads as never, servers: {} as never, connections: { rpc: async () => rpc } as never, desktop: {} as never })
  const shown = async (url: Promise<string>) => (await (await fetch(await url)).text())
  return { files, file, reads, shown }
}

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }))
afterEach(() => vi.useRealTimers())

it('an image the agent draws again shows as it is now; one that hasn’t changed isn’t read again', async () => {
  const { files, file, reads, shown } = setup()
  expect(await shown(files.image('t1', 'chart.png'))).toBe('first')

  // Straight after: taken as it was (a streaming reply asks with every word)
  file.bytes = 'second'
  file.modifiedAt = 2
  expect(await shown(files.image('t1', 'chart.png'))).toBe('first')
  expect(reads).toHaveLength(1)

  // A moment later: asked, found changed, read again
  vi.setSystemTime(Date.now() + 5_000)
  expect(await shown(files.image('t1', 'chart.png'))).toBe('second')
  expect(reads.map((read) => read.limit)).toEqual([8 * 1024 * 1024, 1, 8 * 1024 * 1024])

  // Unchanged: only asked
  vi.setSystemTime(Date.now() + 5_000)
  expect(await shown(files.image('t1', 'chart.png'))).toBe('second')
  expect(reads.map((read) => read.limit)).toEqual([8 * 1024 * 1024, 1, 8 * 1024 * 1024, 1])
})

it('the file viewer asks every time, and a video is read again too', async () => {
  const { files, file, shown } = setup()
  expect(await shown(files.image('t1', '/w/chart.png'))).toBe('first')
  file.bytes = 'redrawn'
  file.modifiedAt = 2
  expect(await shown(files.image('t1', '/w/chart.png', { maxAge: 0 }))).toBe('redrawn')

  expect(await shown(files.video('t1', 'clip.mp4').url)).toBe('redrawn')
  file.bytes = 'recorded again'
  file.modifiedAt = 3
  const again = files.video('t1', 'clip.mp4', { maxAge: 0 })
  expect(await shown(again.url)).toBe('recorded again')
  expect(again.loaded.value).toBe('recorded again'.length)
})
