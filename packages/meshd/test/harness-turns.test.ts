import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'
import { turnUsage, type Envelope, type HarnessId, type UserInput } from '@patisserie/core'

import { AsyncQueue } from '../src/async-queue'
import type { Credentials } from '../src/credentials'
import type { HarnessAdapter, HarnessEvent, StartOptions } from '../src/harness/harness'
import type { Checkpoints } from '../src/threads/checkpoints'
import { EventLog } from '../src/threads/event-log'
import { Threads } from '../src/threads/threads'

/*
 * Turns a harness starts itself: a background task the agent left running (a monitor, say) wakes it
 * with nothing sent. They're kept like any other turn, and what's running in the background is
 * recorded, for the app to show and so the thread's container isn't suspended under it
 */

/** A harness that answers each send with "echo: <input>", and that a test can drive between turns */
function scripted(id: HarnessId = 'claude') {
  const prompts: UserInput[][] = []
  let events = new AsyncQueue<HarnessEvent>()
  const starts: StartOptions[] = []
  const harness: HarnessAdapter = {
    id,
    supports: { steer: false, approvals: false, resume: true },
    probe: async () => ({ id, installed: true, authed: true, models: [], supports: harness.supports }),
    start: (options) => {
      starts.push(options)
      events = new AsyncQueue<HarnessEvent>()
      const mine = events
      return {
        events: mine,
        resumeToken: `${id}-conversation`,
        send: (input: UserInput[]) => {
          prompts.push(input)
          const text = `echo: ${input.map((part) => (part.type === 'text' ? part.text : '')).join('')}`
          mine.push({ type: 'item.completed', item: { id: crypto.randomUUID(), kind: 'assistant_message', status: 'completed', text } })
          mine.push({ type: 'turn.ended', status: 'completed' })
        },
        interrupt: async () => {},
        respond: () => {},
        close: () => mine.end(),
      }
    },
  }
  return { prompts, starts, harness, emit: (...emitted: HarnessEvent[]) => { for (const event of emitted) events.push(event) }, exit: () => events.end() }
}

async function setUp(env: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'harness-turns-'))
  const { starts, harness, prompts, emit, exit } = scripted()
  const codex = scripted('codex')
  const ended: string[] = []
  let log: EventLog
  const open = () => Threads.open({
    log: log = new EventLog(join(dir, 'meshd.db')),
    checkpoints: { snapshot: async () => undefined, diff: async () => [] } as unknown as Checkpoints,
    harnesses: [harness, codex.harness],
    credentials: { env } as unknown as Credentials,
    node: 'node',
    context: () => '',
    onTurnEnded: (_meta, status, turnId) => void ended.push(`${turnId}:${status}`),
  })
  const threads = open()
  threads.create({ threadId: 't1', cwd: '/work', harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'watch the deploy' }] }, 'phone')
  await vi.waitFor(() => expect(threads.meta('t1')?.lastTurn).toBe('completed'))
  return { starts, harness, prompts, codex, threads, reopen: open, emit, exit, ended, history: () => log.since('t1', 0) as Envelope[] }
}

const monitor = { id: 'w', kind: 'monitor', description: 'Watch the deploy' }
const said = (text: string): HarnessEvent => ({ type: 'item.completed', item: { id: crypto.randomUUID(), kind: 'assistant_message', status: 'completed', text } })

test('a turn the harness starts itself is kept, by the node, with no input, and reported like any other', async () => {
  const { threads, emit, ended, history } = await setUp()
  const before = history().length

  emit({ type: 'turn.began' }, said('it shipped'), { type: 'turn.ended', status: 'completed' })
  await vi.waitFor(() => expect(ended).toHaveLength(2))

  const added = history().slice(before)
  expect(added.map((event) => event.type)).toEqual(['turn.started', 'item.completed', 'turn.completed'])
  const started = added[0] as Extract<Envelope, { type: 'turn.started' }>
  expect(started).toMatchObject({ input: [], by: 'node', origin: 'harness' })
  expect(added[1]).toMatchObject({ turnId: started.turnId, item: { text: 'it shipped' } })
  expect(ended[1]).toBe(`${started.turnId}:completed`)
  expect(threads.meta('t1')).toMatchObject({ activity: 'idle', preview: 'it shipped' })
})

test('a send while the harness’s own turn runs waits for it, then runs as usual', async () => {
  const { threads, emit, history } = await setUp()
  emit({ type: 'turn.began' })
  await vi.waitFor(() => expect(threads.meta('t1')?.activity).toBe('thinking'))

  expect(threads.send({ threadId: 't1', turnId: 'mine', input: [{ type: 'text', text: 'and then?' }], by: 'phone', basedOn: 0, mode: 'queue' })).toEqual({ error: 'stale', headSeq: expect.any(Number) })
  const headSeq = threads.meta('t1')!.headSeq
  expect(threads.send({ threadId: 't1', turnId: 'mine', input: [{ type: 'text', text: 'and then?' }], by: 'phone', basedOn: headSeq, mode: 'queue' })).toEqual({ ok: true })
  emit(said('done watching'), { type: 'turn.ended', status: 'completed' })

  await vi.waitFor(() => expect(history().filter((event) => event.type === 'turn.completed')).toHaveLength(3))
  const replies = history().flatMap((event) => (event.type === 'item.completed' && event.item.kind === 'assistant_message' ? [event.item.text] : []))
  expect(replies).toEqual(['echo: watch the deploy', 'done watching', 'echo: and then?'])
})

test('nothing turns up between turns without the harness starting one: a harness that still says something there isn’t kept', async () => {
  const { emit, history } = await setUp()
  const before = history().length
  emit(said('stray'))
  emit({ type: 'title', title: 'Deploy watch' })
  await vi.waitFor(() => expect(history().at(-1)).toMatchObject({ type: 'thread.updated', patch: { title: 'Deploy watch' } }))
  expect(history().length).toBe(before + 1)
})

test('what runs in the background is recorded as it changes, and cleared when the harness exits or meshd restarts', async () => {
  const { threads, reopen, emit, exit, history } = await setUp()

  emit({ type: 'background', tasks: [monitor] })
  await vi.waitFor(() => expect(threads.meta('t1')?.background).toEqual([monitor]))
  // Said again unchanged: nothing more to record
  const recorded = history().length
  emit({ type: 'background', tasks: [monitor] }, { type: 'title', title: 'Deploy watch' })
  await vi.waitFor(() => expect(threads.meta('t1')?.title).toBe('Deploy watch'))
  expect(history().length).toBe(recorded + 1)

  // Its process gone, so is everything it ran
  exit()
  await vi.waitFor(() => expect(threads.meta('t1')?.background).toEqual([]))

  // And after a restart, whatever a harness had running is gone with it (a send starts a new one first)
  threads.send({ threadId: 't1', turnId: 'again', input: [{ type: 'text', text: 'watch it again' }], by: 'phone', basedOn: threads.meta('t1')!.headSeq, mode: 'queue' })
  await vi.waitFor(() => expect(threads.meta('t1')?.preview).toBe('echo: watch it again'))
  emit({ type: 'turn.began' }, { type: 'background', tasks: [monitor] })
  await vi.waitFor(() => expect(threads.meta('t1')?.background).toEqual([monitor]))
  const restarted = reopen()
  expect(restarted.meta('t1')?.background).toEqual([])
  expect(restarted.meta('t1')?.lastTurn).toBe('failed')
})

test('a model change sent during a turn resumes the conversation after that turn finishes', async () => {
  const { threads, starts, harness, reopen, emit, ended } = await setUp()
  harness.supports.steer = true
  emit({ type: 'turn.began' })
  await vi.waitFor(() => expect(threads.meta('t1')?.activity).toBe('thinking'))
  const selection = { model: 'second', effort: 'high' }
  const send = { threadId: 't1', input: [{ type: 'text' as const, text: 'follow up' }], by: 'phone', selection }
  expect(threads.send({ ...send, turnId: 'next', basedOn: 0, mode: 'steer' })).toEqual({ ok: true })
  expect(starts).toHaveLength(1)
  expect(threads.meta('t1')?.model).toBeUndefined()
  emit({ type: 'turn.ended', status: 'completed' })
  await vi.waitFor(() => expect(ended).toHaveLength(3))
  expect(starts[1]).toMatchObject({ ...selection, resume: 'claude-conversation' })
  threads.send({ ...send, turnId: 'again', basedOn: threads.meta('t1')!.headSeq, mode: 'queue' })
  await vi.waitFor(() => expect(ended).toHaveLength(4))
  expect(starts).toHaveLength(2)
  expect(reopen().meta('t1')).toMatchObject(selection)
})

test('Claude hands a running conversation to Codex and back, preserving turns and workspace', async () => {
  const { threads, starts, prompts, codex, reopen, emit, ended, history } = await setUp()
  emit({ type: 'turn.began' })
  await vi.waitFor(() => expect(threads.meta('t1')?.activity).toBe('thinking'))
  const send = (harness: HarnessId, turnId: string, mode: 'steer' | 'queue') => threads.send({
    threadId: 't1', turnId, by: 'phone', basedOn: threads.meta('t1')!.headSeq, mode,
    input: [{ type: 'text', text: turnId }], selection: { harness, model: 'shared-id', effort: 'high' },
  })
  expect(send('codex', 'review the deploy', 'steer')).toEqual({ ok: true })
  expect(codex.starts).toHaveLength(0)
  emit(said('deploy is green'), { type: 'turn.ended', status: 'completed' })
  await vi.waitFor(() => expect(ended).toHaveLength(3))
  expect(codex.starts[0]).toMatchObject({ cwd: '/work', model: 'shared-id', resume: undefined })
  expect(codex.prompts[0]).toEqual([
    { type: 'text', text: expect.stringContaining('Agent: deploy is green') },
    { type: 'text', text: 'review the deploy' },
  ])
  expect(send('claude', 'finish up', 'queue')).toEqual({ ok: true })
  await vi.waitFor(() => expect(ended).toHaveLength(4))
  expect(starts[1]).toMatchObject({ cwd: '/work', model: 'shared-id', resume: undefined })
  expect(prompts[1]?.[0]).toMatchObject({ text: expect.stringContaining('User: review the deploy') })
  expect(prompts[1]?.[0]).toMatchObject({ text: expect.stringContaining('User: watch the deploy') })
  expect(turnUsage(history(), threads.meta('t1')!).map((turn) => turn.harness)).toEqual(['claude', 'claude', 'codex', 'claude'])
  threads.stop()
  const restarted = reopen()
  restarted.send({ threadId: 't1', turnId: 'again', by: 'phone', basedOn: restarted.meta('t1')!.headSeq, mode: 'queue', input: [{ type: 'text', text: 'continue' }] })
  await vi.waitFor(() => expect(ended).toHaveLength(5))
  expect(starts[2]?.resume).toBe('claude-conversation')
  expect(prompts[2]).toEqual([{ type: 'text', text: 'continue' }])
})

test('a title arrives outside the conversation and does not invalidate a queued reply', async () => {
  const { threads, codex } = await setUp()
  let finish!: (title: string) => void
  const generate = vi.fn(() => new Promise<string>(resolve => { finish = resolve }))
  codex.harness.generateTitle = generate
  threads.create({ threadId: 't2', cwd: '/work', harness: 'codex', model: 'gpt-6-astra', approval: 'auto', input: [{ type: 'text', text: 'please fix the tray' }] }, 'phone')
  await vi.waitFor(() => expect(generate).toHaveBeenCalledWith('please fix the tray', {}, expect.any(AbortSignal), undefined))
  const basedOn = threads.meta('t2')!.headSeq
  finish('Fix the tray')
  await vi.waitFor(() => expect(threads.meta('t2')?.title).toBe('Fix the tray'))
  expect(threads.send({ threadId: 't2', turnId: 'again', input: [{ type: 'text', text: 'thanks' }], by: 'phone', basedOn, mode: 'queue' })).toEqual({ ok: true })
  await vi.waitFor(() => expect(codex.prompts).toHaveLength(2))
  expect(generate).toHaveBeenCalledTimes(1)
  expect(threads.meta('t2')?.model).toBe('gpt-6-astra')
})

test('a manual title wins while the summary is being generated', async () => {
  const { threads, codex } = await setUp()
  codex.harness.generateTitle = async () => {
    threads.update('t2', { title: 'Mine' })
    return 'Generated'
  }
  threads.create({ threadId: 't2', cwd: '/work', harness: 'codex', approval: 'auto', input: [{ type: 'text', text: 'fix the tray' }] }, 'phone')
  await vi.waitFor(() => expect(threads.meta('t2')?.title).toBe('Mine'))
})

test('a Codex thread can use a separate Claude model for just the opening text', async () => {
  const { threads, harness, starts, codex } = await setUp({ PATISSERIE_TITLE_MODEL: 'claude/haiku' })
  harness.probe = async () => ({
    id: 'claude', installed: true, authed: true, supports: harness.supports,
    models: [{ id: 'haiku', label: 'Haiku', efforts: [], defaultEffort: 'off' }],
  })
  threads.create({
    threadId: 't2', cwd: '/work', harness: 'codex', model: 'astra', approval: 'auto',
    input: [{ type: 'text', text: 'fix the tray' }, { type: 'text', text: 'private', file: { name: 'attachment.txt', mimeType: 'text/plain', size: 7, path: 'attachment.txt' } }],
  }, 'phone')
  await vi.waitFor(() => expect(threads.meta('t2')?.title).toBe('echo: fix the tray'))
  expect(starts.at(-1)).toMatchObject({ titleOnly: true, model: 'haiku', approval: 'ask' })
  expect(starts.at(-1)?.cwd).not.toBe('/work')
  expect(codex.starts).toHaveLength(1)
  expect(codex.starts[0]?.model).toBe('astra')
})

test('turning title generation off keeps the opening line', async () => {
  const { threads, codex } = await setUp({ PATISSERIE_TITLE_MODEL: 'off' })
  codex.harness.generateTitle = vi.fn(async () => 'Generated')
  threads.create({ threadId: 't2', cwd: '/work', harness: 'codex', approval: 'auto', input: [{ type: 'text', text: 'fix the tray' }] }, 'phone')
  await vi.waitFor(() => expect(threads.meta('t2')?.lastTurn).toBe('completed'))
  expect(codex.harness.generateTitle).not.toHaveBeenCalled()
  expect(threads.meta('t2')?.title).toBe('fix the tray')
})
