import { afterAll, expect, test } from 'vitest'
import { shallowRef } from 'vue'

import { generateKeypair, MeshView, randomKey, RelayPool, sealRecord } from '@patisserie/core'
import { startRelay } from '@patisserie/core/dev-relay'

import type { Identity } from '@/services/identity'
import type { Connections } from '@/services/connections'
import type { Mesh } from '@/services/mesh'
import { Nostr } from '@/services/nostr'

/* What each relay holds, as developer mode shows it: two relays, one missing a record */

const [first, second] = [await startRelay(0), await startRelay(0)]
afterAll(() => Promise.all([first.stop(), second.stop()]))
const [firstUrl, secondUrl] = [first, second].map((relay) => `ws://localhost:${relay.port}`) as [string, string]

const [account, device, server] = [generateKeypair(), generateKeypair(), generateKeypair()]
const view = new MeshView(account.pubkey)
view.nodes.set(server.pubkey, { type: 'node', subject: server.pubkey, name: 'media', capabilities: [], tags: [] })

test('lists every record, who it’s about by name, and which relays hold its newest copy', async () => {
  const meshKey = randomKey()
  const everywhere = sealRecord({ type: 'node', subject: server.pubkey, name: 'media', capabilities: [], tags: [] }, device, account.pubkey, [meshKey])
  const onlyFirst = sealRecord({ type: 'link', from: server.pubkey, to: device.pubkey }, device, account.pubkey, [meshKey])
  await new RelayPool([firstUrl, secondUrl]).publish(everywhere)
  await new RelayPool([firstUrl]).publish(onlyFirst)

  const relays = new RelayPool([firstUrl, secondUrl])
  const nostr = new Nostr({
    relays,
    identity: { keys: shallowRef({ account: account.pubkey, device }) } as unknown as Identity,
    mesh: { view: shallowRef(view) } as unknown as Mesh,
    connections: {} as Connections,
  })
  const { urls, records } = await nostr.contents()
  expect(urls).toEqual([firstUrl, secondUrl])
  expect(records.map(({ type, about, author, copies }) => ({ type, about, author, copies }))).toEqual([
    { type: 'link', about: 'media → this device', author: 'this device', copies: ['newest', 'missing'] },
    { type: 'node', about: 'media', author: 'this device', copies: ['newest', 'newest'] },
  ])
  await expect.poll(() => nostr.status.value.map(({ state }) => state)).toEqual(['ok', 'ok'])
  relays.close()
}, 20_000)
