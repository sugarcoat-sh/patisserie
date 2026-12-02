import { expect, test } from 'vitest'

import { RpcClient } from '../src/rpc'
import type { Api } from '../src/api'
import type { Channel } from '../src/transport'

/** A channel whose sends wait (queued behind others, say) until it closes */
function closingChannel() {
  let close!: () => void
  const closed = new Promise<void>((resolve) => (close = resolve))
  const channel: Channel = {
    label: 'control',
    closed,
    onmessage: null,
    send: () => closed.then(() => { throw new Error('The channel control is closed') }),
    close: () => close(),
  }
  return channel
}

test('a call whose channel closes before its request goes out fails, and nothing else is left unhandled', async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const channel = closingChannel()
    const rpc = new RpcClient<Api>(channel)
    const call = rpc.call('peer.info')
    channel.close()
    await expect(call).rejects.toThrow(/closed/)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(unhandled).toEqual([])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
