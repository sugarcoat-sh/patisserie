import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, test } from 'vitest'

import type { HarnessEvent, HarnessSession } from '../src/harness/harness'
import type { Installer } from '../src/harness/installer'
import { PiHarness } from '../src/harness/pi'

/* pi's sessions, against a stand-in for its RPC mode (fake-pi.mjs) */

const sessions: HarnessSession[] = []
afterEach(() => sessions.splice(0).forEach((session) => session.close()))

function start(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-'))
  const installer = { has: () => true, command: async () => [process.execPath, join(import.meta.dirname, 'fake-pi.mjs')] } as unknown as Installer
  const session = new PiHarness(installer, join(dir, 'sessions')).start({ cwd: dir, approval: 'auto', env, context: '' })
  sessions.push(session)
  return session
}

/** A session's events until its turn ends */
async function turn(session: HarnessSession): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = []
  for await (const event of session.events) {
    events.push(event)
    if (event.type === 'turn.ended') break
  }
  return events
}
const text = (value: string) => [{ type: 'text' as const, text: value }]
const reply = (events: HarnessEvent[]) => events.flatMap((event) => (event.type === 'item.completed' && event.item.kind === 'assistant_message' ? [event.item] : []))[0]

test.each([['today’s pi', {}], ['one from before a prompt could steer', { FAKE_PI_OLD: '1' }]])('messages sent before pi has started on the first all reach it (%s)', async (_, env) => {
  const session = start(env)
  session.send(text('one'))
  session.send(text('two'))
  session.send(text('three'))
  const events = await turn(session)
  expect(reply(events)).toMatchObject({ text: 'one + two + three' })
  expect(events.at(-1)).toMatchObject({ status: 'completed' })
})

test('a prompt pi refuses fails the turn, and the next can start', async () => {
  const session = start()
  session.send(text('refuse'))
  expect((await turn(session)).at(-1)).toMatchObject({ type: 'turn.ended', status: 'failed', error: 'No model selected.' })
  session.send(text('again'))
  expect(reply(await turn(session))).toMatchObject({ text: 'again' })
})

test('replies of two sessions of one thread have ids of their own', async () => {
  const [first, second] = [start(), start()]
  first.send(text('a'))
  second.send(text('b'))
  const [one, two] = await Promise.all([turn(first), turn(second)])
  expect(reply(one)!.id).not.toBe(reply(two)!.id)
})
