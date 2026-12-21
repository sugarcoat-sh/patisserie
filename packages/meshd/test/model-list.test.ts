import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ModelInfo } from '@patisserie/core'

import { ModelList } from '../src/harness/model-list'

const models = (id: string): ModelInfo[] => [{ id, label: id, efforts: [], defaultEffort: '' }]
const a = { account: 'a', copy: '1' }
const MINUTE = 60_000

/** A ModelList whose harness answers when the test says */
function setUp() {
  const asked: { resolve: (list: ModelInfo[]) => void; reject: (error: Error) => void }[] = []
  const ask = vi.fn(() => new Promise<ModelInfo[]>((resolve, reject) => asked.push({ resolve, reject })))
  return { list: new ModelList(ask), ask, asked }
}

describe('ModelList', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('asks once for callers at the same time, and keeps the answer', async () => {
    const { list, ask, asked } = setUp()
    const both = Promise.all([list.get(a, {}), list.get(a, {})])
    asked[0]!.resolve(models('one'))
    expect(await both).toEqual([models('one'), models('one')])
    await vi.advanceTimersByTimeAsync(4 * MINUTE)
    expect(await list.get(a, {})).toEqual(models('one'))
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('rejects for no caller when asking fails, and doesn’t ask again for a while', async () => {
    const { list, ask, asked } = setUp()
    const both = Promise.all([list.get(a, {}), list.get(a, {})])
    asked[0]!.reject(new Error('no'))
    expect(await both).toEqual([undefined, undefined])
    expect(await list.get(a, {})).toBeUndefined()
    expect(ask).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(31_000)
    const again = list.get(a, {})
    expect(ask).toHaveBeenCalledTimes(2)
    asked[1]!.resolve(models('one'))
    expect(await again).toEqual(models('one'))
  })

  it('waits only a moment for a harness that hangs, once, and takes its answer when it comes', async () => {
    const { list, ask, asked } = setUp()
    const first = list.get(a, {})
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await first).toBeUndefined()
    const second = list.get(a, {})
    await vi.advanceTimersByTimeAsync(0)
    expect(await second).toBeUndefined()
    asked[0]!.resolve(models('one'))
    await vi.advanceTimersByTimeAsync(0)
    expect(await list.get(a, {})).toEqual(models('one'))
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('answers with an old list at once while asking again, and keeps it if that fails', async () => {
    const { list, ask, asked } = setUp()
    const first = list.get(a, {})
    asked[0]!.resolve(models('one'))
    await first
    await vi.advanceTimersByTimeAsync(6 * MINUTE)
    expect(await list.get(a, {})).toEqual(models('one'))
    expect(ask).toHaveBeenCalledTimes(2)
    asked[1]!.reject(new Error('no'))
    await vi.advanceTimersByTimeAsync(0)
    expect(await list.get(a, {})).toEqual(models('one'))
    await vi.advanceTimersByTimeAsync(31_000)
    await list.get(a, {})
    asked[2]!.resolve(models('two'))
    await vi.advanceTimersByTimeAsync(0)
    expect(await list.get(a, {})).toEqual(models('two'))
  })

  it('asks a newer copy of the harness at once, answering with the older one’s list until then', async () => {
    const { list, asked } = setUp()
    const first = list.get(a, {})
    asked[0]!.resolve(models('one'))
    await first
    const newer = { ...a, copy: '2' }
    expect(await list.get(newer, {})).toEqual(models('one'))
    asked[1]!.resolve(models('two'))
    await vi.advanceTimersByTimeAsync(0)
    expect(await list.get(newer, {})).toEqual(models('two'))
  })

  it('never answers with another account’s list, even one that comes late', async () => {
    const { list, asked } = setUp()
    const b = { ...a, account: 'b' }
    const first = list.get(a, {})
    const second = list.get(b, {})
    asked[0]!.resolve(models('for a'))
    await first
    asked[1]!.resolve(models('for b'))
    expect(await second).toEqual(models('for b'))
    expect(await list.get(b, {})).toEqual(models('for b'))
  })
})
