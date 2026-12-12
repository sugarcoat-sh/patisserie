import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { bindChild, generateKeypair, MeshView, type Channel, type NodeRecord } from '@patisserie/core'

import { Directory } from '../src/directory'

const node = (subject: string, parent?: string): NodeRecord => ({ type: 'node', subject, parent, name: 'test', capabilities: [], tags: [] })

test('local ownership and explicit grants survive restart, without changing signed membership', () => {
  const dir = mkdtempSync(join(tmpdir(), 'directory-'))
  try {
    const a = generateKeypair()
    const b = generateKeypair()
    const base = new MeshView('account')
    base.nodes.set('server', node('server'))
    base.spawners.set('server', { type: 'delegation', role: 'spawner', subject: 'server' })
    let view = base
    const load = () => new Directory(dir, 'server', base, (next) => { view = next })
    const first = load()
    first.add(node(a.pubkey, 'server'), a)
    first.add(node(b.pubkey, 'server'), b)
    expect(view.linked('server', a.pubkey)).toBe(true)
    expect(view.linked(a.pubkey, b.pubkey)).toBe(false)
    expect(first.grant(a.pubkey, 'other')).toBe(false)
    expect(first.grant(a.pubkey, b.pubkey)).toBe(true)
    const restarted = load()
    restarted.refresh()
    expect(view.linked(a.pubkey, b.pubkey)).toBe(true)
    expect(view.linked(b.pubkey, a.pubkey)).toBe(false)
    expect(view.members()).toEqual(base.members())
    expect(base.nodes.size).toBe(1)
    base.spawners.clear()
    restarted.refresh()
    expect(view.isMember(a.pubkey)).toBe(false)
    expect(restarted.owns(a.pubkey)).toBe(true)
    restarted.remove(a.pubkey)
    expect(load().owns(a.pubkey)).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a remote directory cannot claim another server’s child and loses access on unlink', () => {
  const dir = mkdtempSync(join(tmpdir(), 'directory-'))
  try {
    const remote = generateKeypair().pubkey
    const child = generateKeypair()
    const base = new MeshView('account')
    for (const key of ['here', remote]) {
      base.nodes.set(key, node(key))
      base.spawners.set(key, { type: 'delegation', role: 'spawner', subject: key })
    }
    base.links.set(remote, new Set(['here']))
    let view = base
    const directory = new Directory(dir, 'here', base, (next) => { view = next })
    const announce = (proof: string) => {
      let closed = false
      const channel = { label: 'private-children-v1', closed: new Promise<void>(() => {}), close: () => { closed = true } } as Channel
      directory.receive(channel, remote)
      channel.onmessage?.(JSON.stringify([{ node: node(child.pubkey, remote), grants: [], proof }]))
      return closed
    }
    expect(announce(bindChild(child, generateKeypair().pubkey))).toBe(true)
    expect(view.isMember(child.pubkey)).toBe(false)
    expect(announce(bindChild(child, remote))).toBe(false)
    expect(view.linked(child.pubkey, 'here')).toBe(true)
    base.links.clear()
    directory.refresh()
    expect(view.isMember(child.pubkey)).toBe(false)
    expect(directory.owner(child.pubkey)).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
