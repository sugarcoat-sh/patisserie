import { createDecipheriv, createECDH, createHmac, createPublicKey, verify, type ECDH } from 'node:crypto'
import { mkdtemp, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { summarize, type Envelope, type PushMessage, type PushTarget, type ThreadEvent, type ThreadMeta } from '@patisserie/core'

import { Notifications, type NotificationsDeps } from '../src/push/notifications'
import { authorization, encrypt } from '../src/push/web-push'

/*
 * What the user's devices are notified of, and how it gets there: through the push service of each
 * device's browser, which can't read it
 */

const decode = (text: string) => Buffer.from(text, 'base64url')

/** What a browser does with a push message: RFC 8291 from the other end */
function open(body: Buffer, device: ECDH, auth: Buffer): string {
  const [salt, sender, sealed] = [body.subarray(0, 16), body.subarray(21, 86), body.subarray(86)]
  const hmac = (key: Buffer, data: Buffer) => createHmac('sha256', key).update(data).digest()
  const derive = (salt: Buffer, secret: Buffer, info: Buffer, length: number) => hmac(hmac(salt, secret), Buffer.concat([info, Buffer.from([1])])).subarray(0, length)
  const secret = derive(auth, device.computeSecret(sender), Buffer.concat([Buffer.from('WebPush: info\0'), device.getPublicKey(), sender]), 32)
  const decipher = createDecipheriv('aes-128-gcm', derive(salt, secret, Buffer.from('Content-Encoding: aes128gcm\0'), 16), derive(salt, secret, Buffer.from('Content-Encoding: nonce\0'), 12))
  decipher.setAuthTag(sealed.subarray(-16))
  const padded = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()])
  return padded.subarray(0, padded.lastIndexOf(2)).toString()
}

/** A device that takes notifications at `https://push.example/<name>` */
function phone(name: string) {
  const [keys, vapid, auth] = [createECDH('prime256v1'), createECDH('prime256v1'), Buffer.alloc(16, name)]
  keys.generateKeys()
  vapid.generateKeys()
  const target: PushTarget = {
    endpoint: `https://push.example/${name}`,
    p256dh: keys.getPublicKey('base64url'),
    auth: auth.toString('base64url'),
    // A private key that starts with zeros comes without them
    vapid: { publicKey: vapid.getPublicKey('base64url'), privateKey: Buffer.concat([Buffer.alloc(32), vapid.getPrivateKey()]).subarray(-32).toString('base64url') },
  }
  return { name, target, open: (body: Buffer) => JSON.parse(open(body, keys, auth)) as PushMessage }
}

type Phone = ReturnType<typeof phone>

const stops: (() => void)[] = []
beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-22T12:00:00Z') }))
afterEach(() => {
  stops.splice(0).forEach((stop) => stop())
  vi.useRealTimers()
})

/** A server's notifications, with threads whose events the test makes up */
async function setUp(more: Partial<NotificationsDeps> = {}) {
  const file = more.file ?? join(await mkdtemp(join(tmpdir(), 'push-')), 'push.json')
  const [metas, admins, phones, sent] = [new Map<string, ThreadMeta>(), new Set<string>(), new Map<string, Phone>(), [] as { to: string; message: PushMessage; headers: Record<string, string> }[]]
  let answer = () => new Response(null, { status: 201 })
  const notifications = new Notifications({
    file,
    meta: (threadId) => metas.get(threadId),
    isAdmin: (device) => admins.has(device),
    fetch: (async (url: string, init: RequestInit) => {
      const to = url.split('/').at(-1)!
      sent.push({ to, message: phones.get(to)!.open(Buffer.from(init.body as Uint8Array)), headers: init.headers as Record<string, string> })
      return answer()
    }) as unknown as typeof fetch,
    ...more,
  })
  stops.push(() => notifications.stop())
  let seq = 0
  return {
    file, notifications, sent, admins, metas,
    answers: (status: number) => (answer = () => new Response('no', { status })),
    /** A device that has turned them on */
    add: (name: string) => {
      const added = phone(name)
      phones.set(name, added)
      admins.add(name)
      notifications.subscribe(name, added.target)
      return added
    },
    thread: (id: string, patch: Partial<ThreadMeta> = {}) => void metas.set(id, { id, title: `Thread ${id}`, activity: 'thinking', preview: '', archived: false, headSeq: 0, ...patch } as ThreadMeta),
    /** An event of a thread, as its store reports it */
    event: (threadId: string, event: ThreadEvent, ts = Date.now()) => {
      const envelope = { ...event, threadId, seq: ++seq, ts } as Envelope
      metas.set(threadId, summarize(metas.get(threadId)!, envelope))
      notifications.heard(metas.get(threadId)!, envelope)
    },
    /** What went out once everything has settled: to whom, and what it says */
    said: async () => {
      await vi.advanceTimersByTimeAsync(5_000)
      return sent.splice(0).map(({ to, message }) => `${to}: ${message.body}`).sort()
    },
  }
}

const reply = (text: string): ThreadEvent => ({ type: 'item.completed', turnId: 't', item: { id: 'i', kind: 'assistant_message', status: 'completed', text } }) as ThreadEvent
const started = (turnId = 't', origin?: 'compact'): ThreadEvent => ({ type: 'turn.started', turnId, input: [], basedOn: 0, by: 'phone', ...(origin ? { origin } : {}) })
const done = (status: 'completed' | 'failed' | 'interrupted' = 'completed', error?: string, turnId = 't'): ThreadEvent => ({ type: 'turn.completed', turnId, status, ...(error ? { error } : {}) })
const approval = (approvalId: string): ThreadEvent => ({ type: 'approval.requested', turnId: 't', approvalId, itemId: 'i', request: { tool: 'Bash', input: { command: 'rm -rf dist' } } }) as unknown as ThreadEvent
const question: ThreadEvent = { type: 'question.asked', requestId: 'q', turnId: 't', questions: [{ question: 'Which database?' }] } as unknown as ThreadEvent

test('messages are encrypted as RFC 8291 has it (its example, section 5)', () => {
  const sender = createECDH('prime256v1')
  sender.setPrivateKey(decode('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'))
  const expected = 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
  expect(encrypt('When I grow up, I want to be a watermelon', {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  }, sender, decode(expected).subarray(0, 16)).toString('base64url')).toBe(expected)
})

test('they’re signed with the key the device subscribed with, for its push service, for less than a day', () => {
  const { target } = phone('a')
  const [, token, key] = /^vapid t=(\S+), k=(\S+)$/.exec(authorization(target))!
  expect(key).toBe(target.vapid.publicKey)
  const [header, claims, signature] = token!.split('.')
  const point = decode(key!)
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } })
  expect(verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, decode(signature!))).toBe(true)
  expect(JSON.parse(decode(claims!).toString())).toEqual({ aud: 'https://push.example', exp: Date.now() / 1000 + 12 * 60 * 60, sub: 'https://patisserie.sugarcoat.sh' })
})

test('a finished turn, with what the agent said as plain text; a failed one, with why', async () => {
  const { add, thread, event, said, sent } = await setUp()
  add('phone')
  thread('a')
  event('a', reply('## Done\n\nFixed **the build** in [`ci.yml`](.github/ci.yml):\n\n- Node 26'))
  event('a', done())
  expect(sent).toEqual([])
  expect(await said()).toEqual(['phone: Done Fixed the build in ci.yml: Node 26'])
  event('a', started('t2'))
  event('a', done('failed', 'Out of credit', 't2'))
  await vi.advanceTimersByTimeAsync(5_000)
  expect(sent[0]).toMatchObject({ message: { title: 'Thread a', body: 'Failed: Out of credit', threadId: 'a' }, headers: { TTL: '86400', Urgency: 'high' } })
  expect(sent[0]!.headers.Topic).toMatch(/^[\w-]{32}$/)
})

test('an agent that needs the user, unless they answer at once', async () => {
  const { add, thread, event, said } = await setUp()
  add('phone')
  thread('a')
  event('a', approval('1'))
  event('a', approval('2'))
  event('a', { type: 'approval.resolved', approvalId: '2', decision: 'allow', by: 'phone' } as unknown as ThreadEvent)
  expect(await said()).toEqual(['phone: Needs your approval: Bash rm -rf dist'])
  event('a', question)
  expect(await said()).toEqual(['phone: Which database?'])
  // Asked, and the turn stopped right away
  event('a', { ...question, requestId: 'q2' } as ThreadEvent)
  event('a', done('interrupted'))
  expect(await said()).toEqual([])
})

test('nothing of what isn’t news: stopped, compacted, another agent’s, archived, going on, or from long ago', async () => {
  const { add, thread, event, said, metas } = await setUp()
  add('phone')
  thread('stopped')
  event('stopped', done('interrupted'))
  thread('compacted')
  event('compacted', started('c', 'compact'))
  event('compacted', done('completed', undefined, 'c'))
  thread('child', { parent: { threadId: 'a', node: 'n' } as unknown as ThreadMeta['parent'] })
  event('child', done())
  thread('archived')
  event('archived', done())
  metas.set('archived', { ...metas.get('archived')!, archived: true })
  thread('next')
  event('next', done())
  event('next', started('t2'))
  thread('watching', { background: [{ id: 'm', kind: 'monitor', description: 'CI' }] as unknown as ThreadMeta['background'] })
  event('watching', done())
  thread('old')
  event('old', done(), Date.now() - 60 * 60_000)
  thread('gone')
  event('gone', done())
  metas.delete('gone')
  expect(await said()).toEqual([])

  // A command left running may be a dev server, which never ends
  thread('server', { background: [{ id: 'b', kind: 'local_bash', description: 'npm run dev' }] as unknown as ThreadMeta['background'] })
  event('server', done())
  expect(await said()).toEqual(['phone: Done'])
})

test('nobody is told of the thread in front of them, and of others only where they are', async () => {
  const { notifications, add, thread, event, said } = await setUp()
  add('phone')
  add('laptop')
  thread('a')
  thread('b')
  notifications.presence('laptop', { window: '1', active: true, threadId: 'a' })
  event('a', done())
  event('b', done())
  expect(await said()).toEqual(['laptop: Done'])

  // They closed the laptop, which didn't get to say so
  await vi.advanceTimersByTimeAsync(60_000)
  event('a', done())
  expect(await said()).toEqual(['laptop: Done', 'phone: Done'])

  // In use, but not taking any: the others get them
  notifications.presence('desktop', { window: '1', active: true, threadId: 'b' })
  event('a', done())
  event('b', done())
  expect(await said()).toEqual(['laptop: Done', 'phone: Done'])
  notifications.presence('desktop', { window: '1', active: false })
  event('b', done())
  expect(await said()).toEqual(['laptop: Done', 'phone: Done'])
})

test('devices are kept in a file only this user reads, until they turn them off, go, or leave the mesh', async () => {
  const first = await setUp()
  const { file, notifications, add, thread, event, said, answers, admins } = first
  const [a] = [add('a'), add('b'), add('c')]
  expect((await stat(file)).mode & 0o777).toBe(0o600)
  thread('t')
  admins.delete('b')
  notifications.subscribe('c', null)
  event('t', done())
  expect(await said()).toEqual(['a: Done'])

  // The server started again
  const posted: string[] = []
  const again = await setUp({ file, fetch: (async (url: string) => (posted.push(url), new Response())) as unknown as typeof fetch })
  again.admins.add('a')
  await again.notifications.test('a')
  expect(posted).toEqual([a!.target.endpoint])

  answers(410)
  await expect(notifications.test('a')).rejects.toThrow('push.example answered 410: no')
  await expect(notifications.test('a')).rejects.toThrow('hasn’t turned notifications on')
})

test('a push service that’s down gets another go, and one that refuses doesn’t', async () => {
  const { add, thread, event, answers, sent } = await setUp({ warn: () => {} })
  add('phone')
  thread('t')
  answers(503)
  event('t', done())
  await vi.advanceTimersByTimeAsync(60_000)
  expect(sent.splice(0)).toHaveLength(2)
  answers(403)
  event('t', done())
  await vi.advanceTimersByTimeAsync(60_000)
  expect(sent).toHaveLength(1)
})

test('only a push service’s address and keys are taken', async () => {
  const { notifications } = await setUp()
  const { target } = phone('a')
  expect(() => notifications.subscribe('a', { ...target, endpoint: 'http://push.example/a' })).toThrow('Not the address')
  expect(() => notifications.subscribe('a', { ...target, p256dh: 'AAAA' })).toThrow('Not the keys')
})
