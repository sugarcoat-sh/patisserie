import type { Envelope } from '@patisserie/core'
import { describe, expect, it, vi } from 'vitest'

import { ConversationCache } from '../src/services/conversation-cache'
import { MemoryDatabase } from './memory-storage'

const events = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index): Envelope => (
  { seq: from + index, threadId: 't', ts: from + index, type: 'item.completed', turnId: 'x', item: { id: `i${from + index}`, kind: 'assistant_message', status: 'completed', text: 'said' } }
))
const seqs = (kept: Envelope[]) => kept.map(({ seq }) => seq)

describe('conversations kept on this device', () => {
  it('writes only the pieces that grew, and gives back all of them in order', async () => {
    const storage = new MemoryDatabase()
    const cache = new ConversationCache(storage)
    expect(await cache.load('t')).toEqual([])
    await cache.save('t', events(1, 250))

    const set = vi.spyOn(storage, 'set')
    await cache.save('t', events(1, 260))
    expect(set.mock.calls.map(([key]) => key)).toEqual(['events/t/00000002'])
    set.mockClear()
    await cache.save('t', events(1, 260))
    expect(set).not.toHaveBeenCalled()

    // Past ten pieces, whose names sort by number
    await cache.save('t', events(1, 1_250))
    const reopened = new ConversationCache(storage)
    expect(await reopened.load('t')).toEqual(events(1, 1_250))
    // Picks up where that left off
    set.mockClear()
    await reopened.save('t', events(1, 1_251))
    expect(set).toHaveBeenCalledTimes(1)
  })

  it('takes up a conversation an earlier version of the app kept whole', async () => {
    const storage = new MemoryDatabase()
    await storage.set('t', events(1, 150))
    const cache = new ConversationCache(storage)
    expect(await cache.load('t')).toEqual(events(1, 150))
    // Nothing new: it stays as it was
    expect(await storage.keys('')).toEqual(['t'])

    await cache.save('t', events(1, 151))
    expect(await storage.has('t')).toBe(false)
    expect(await new ConversationCache(storage).load('t')).toEqual(events(1, 151))
  })

  it('stops at a gap another window left, so the rest is asked for again, and is whole after', async () => {
    const storage = new MemoryDatabase()
    const [ahead, behind] = [new ConversationCache(storage), new ConversationCache(storage)]
    await Promise.all([ahead.load('t'), behind.load('t')])
    await ahead.save('t', events(1, 320))
    // A window in the background, which heard less before it was closed
    await behind.save('t', events(1, 150))

    const cache = new ConversationCache(storage)
    const kept = await cache.load('t')
    expect(seqs(kept)).toEqual(seqs(events(1, 150)))
    await cache.save('t', [...kept, ...events(151, 330)])
    expect(await new ConversationCache(storage).load('t')).toEqual(events(1, 330))
  })

  it('forgets a deleted thread, however it was kept and whatever was still being written', async () => {
    const storage = new MemoryDatabase()
    await storage.set('old', events(1, 5))
    await storage.set('outbox/t2/m', { id: 'm' })
    const cache = new ConversationCache(storage)
    await cache.load('t')
    void cache.save('t', events(1, 250))
    await Promise.all([cache.delete('t'), cache.delete('old')])
    expect(await storage.keys('')).toEqual(['outbox/t2/m'])
  })

  it('goes on without what couldn’t be written, and tries it again with what comes next', async () => {
    const storage = new MemoryDatabase()
    const cache = new ConversationCache(storage)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(storage, 'set').mockRejectedValueOnce(new Error('No room'))
    await cache.save('t', events(1, 5))
    expect(warn).toHaveBeenCalled()
    await cache.save('t', events(1, 6))
    expect(await new ConversationCache(storage).load('t')).toEqual(events(1, 6))
    warn.mockRestore()
  })
})
