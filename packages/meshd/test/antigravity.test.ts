import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'
import type { Item } from '@patisserie/core'

import { AntigravityHarness, commandResult } from '../src/harness/antigravity'
import type { HarnessEvent, HarnessSession, StartOptions } from '../src/harness/harness'
import { Installer } from '../src/harness/installer'

/*
 * The Antigravity CLI driven over ACP, against a stand-in for `agy acp` (fake-agy.mjs) that answers
 * as the real one does
 */

const FAKE = [process.execPath, fileURLToPath(new URL('./fake-agy.mjs', import.meta.url))]

function setUp(options: { signsInHere?: boolean; dir?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'antigravity-'))
  const logFile = join(dir, 'agy.log')
  const harness = new AntigravityHarness(new Installer(join(dir, 'harnesses')), { signsInHere: true, ...options, command: FAKE })
  /** What the stand-in was sent */
  const sent = (): { argv: string[]; fileTokens: string | null; method?: string; params?: any; result?: any; code?: string }[] =>
    existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []
  const start = (options: Partial<StartOptions> & { env?: Record<string, string> } = {}) => {
    const session = harness.start({ cwd: dir, approval: 'ask', context: '', ...options, env: { FAKE_AGY_LOG: logFile, FAKE_AGY_SIGNED_IN: '1', ...options.env } })
    return { session, ...collect(session) }
  }
  return { dir, logFile, harness, sent, start }
}

/** A session's events as they come, and a wait for the next end of a turn */
function collect(session: HarnessSession) {
  const events: HarnessEvent[] = []
  let wake = null as (() => void) | null
  const finished = (async () => {
    for await (const event of session.events) {
      events.push(event)
      wake?.()
    }
  })()
  const waitFor = (match: (event: HarnessEvent) => boolean, from = 0) => new Promise<HarnessEvent>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out; got ${JSON.stringify(events.map((event) => event.type))}`)), 10_000)
    const check = () => {
      const found = events.slice(from).find(match)
      if (!found) return
      clearTimeout(timer)
      wake = null
      resolve(found)
    }
    wake = check
    check()
  })
  return { events, waitFor, turnEnded: (from = 0) => waitFor((event) => event.type === 'turn.ended', from), finished }
}

const completed = (events: HarnessEvent[]) => events.flatMap((event) => (event.type === 'item.completed' ? [event.item] : []))

describe('AntigravityHarness.probe', () => {
  it('says it isn’t signed in when agy has no sign-in and there is no key', async () => {
    const { harness, logFile } = setUp()
    const info = await harness.probe({ FAKE_AGY_LOG: logFile })
    expect(info).toMatchObject({ id: 'antigravity', installed: true, authed: false, models: [] })
  })

  it('lists each model with its own thinking levels, agy’s default first, using a key from the vault', async () => {
    const { harness, logFile, sent } = setUp()
    const info = await harness.probe({ FAKE_AGY_LOG: logFile, GEMINI_API_KEY: 'key' })
    expect(info.authed).toBe(true)
    expect(info.models.map((model) => [model.id, model.efforts.map((effort) => effort.id), model.defaultEffort])).toEqual([
      ['gemini-3.1-pro', ['low', 'high'], 'high'],
      ['gemini-4-neon', ['low', 'medium', 'high', 'xhigh'], 'medium'],
    ])
    expect(info.models[1]!.efforts[3]!.label).toBe('Extra')
    expect(sent().find((message) => message.method === 'authenticate')?.params).toEqual({ methodId: 'gemini-api-key' })
    // The session made to ask is closed, and never prompted
    expect(sent().map((message) => message.method)).toContain('session/close')
    expect(sent().map((message) => message.method)).not.toContain('session/prompt')
  })

  it('offers signing in from the app only where that sign-in is its threads’', () => {
    const installer = new Installer(join(tmpdir(), 'unused'))
    expect(new AntigravityHarness(installer, { signsInHere: true, command: FAKE }).login).toBeTypeOf('function')
    expect(new AntigravityHarness(installer, { signsInHere: false, command: FAKE }).login).toBeUndefined()
  })

  it('doesn’t count agy’s own sign-in on a server whose containers don’t share it: only a key reaches them', async () => {
    const { harness, logFile, sent } = setUp({ signsInHere: false })
    expect(await harness.probe({ FAKE_AGY_LOG: logFile, FAKE_AGY_SIGNED_IN: '1' })).toMatchObject({ authed: false, models: [] })
    // agy wasn't even asked
    expect(sent()).toEqual([])
    expect((await harness.probe({ FAKE_AGY_LOG: logFile, GEMINI_API_KEY: 'key' })).authed).toBe(true)
  })

  it('runs agy in the folder shared with the containers, keeping its sign-in in that folder', async () => {
    const shared = mkdtempSync(join(tmpdir(), 'antigravity-shared-'))
    const { harness, logFile, sent, start } = setUp({ dir: shared })
    await harness.probe({ FAKE_AGY_LOG: logFile, FAKE_AGY_SIGNED_IN: '1' })
    const { session, turnEnded } = start({ approval: 'auto' })
    session.send([{ type: 'text', text: 'hi' }])
    await turnEnded()
    session.close()
    const starts = sent().filter((message) => message.method === 'initialize')
    expect(starts).toHaveLength(2)
    for (const { argv, fileTokens } of starts) {
      expect(argv.slice(0, 3)).toEqual(['acp', '--gemini-dir', shared])
      expect(fileTokens).toBe('1')
    }
    expect(starts[1]!.argv).toContain('--dangerously-skip-permissions')
  })
})

describe('AntigravityHarness.login', () => {
  /** The login runs with meshd's own environment, as on a server */
  async function withLog<T>(logFile: string, run: () => Promise<T>): Promise<T> {
    process.env.FAKE_AGY_LOG = logFile
    try {
      return await run()
    } finally {
      delete process.env.FAKE_AGY_LOG
    }
  }

  it('signs agy in with Google’s own sign-in: the link out, the code in, nothing back', async () => {
    const shared = mkdtempSync(join(tmpdir(), 'antigravity-shared-'))
    const { harness, logFile, sent } = setUp({ dir: shared })
    await withLog(logFile, async () => {
      const flow = await harness.login!()
      expect(flow.url).toBe('https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=fake&state=xyz')
      expect(flow.userCode).toBeUndefined()
      // agy keeps the sign-in: meshd gets no credentials for the vault
      expect(await flow.finish('  good-code\n')).toEqual({})
    })
    expect(sent().find((message) => message.code)).toMatchObject({ code: 'good-code', fileTokens: '1', argv: ['acp', '--login', '--gemini-dir', shared] })
  })

  it('says what Google said when the code is refused', async () => {
    const { harness, logFile } = setUp()
    await withLog(logFile, async () => {
      const flow = await harness.login!()
      await expect(flow.finish('bad-code')).rejects.toThrow('couldn\'t log in: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."')
    })
  })

  it('asks for the code when none is given', async () => {
    const { harness, logFile } = setUp()
    await withLog(logFile, async () => {
      const flow = await harness.login!()
      await expect(flow.finish('')).rejects.toThrow(/Paste the code/)
    })
  })
})

describe('commandResult', () => {
  it('takes the exit code agy puts ahead of a command’s output, and the terminal’s line ends', () => {
    expect(commandResult('Command exited with code 2.\n\nCommand output:\nno such file\r\n')).toEqual({ output: 'no such file\n', exitCode: 2 })
    expect(commandResult('Command exited with code 0.\n\nCommand output:\n')).toEqual({ output: '', exitCode: 0 })
    expect(commandResult('partial output\r\nso far')).toEqual({ output: 'partial output\nso far' })
  })
})

describe('AntigravitySession', () => {
  it('runs a turn: thinking, a command and its output, the reply, the title and usage', async () => {
    const { start, sent } = setUp()
    const { session, events, turnEnded } = start({ model: 'gemini-4-neon', effort: 'xhigh', approval: 'risky', context: 'You can reach node-b over SSH.' })
    session.send([{ type: 'text', text: 'hello' }])
    expect(await turnEnded()).toEqual({ type: 'turn.ended', status: 'completed', usage: { inputTokens: 100, outputTokens: 80, cacheReadTokens: 40 } })

    const items = completed(events)
    expect(items.map((item) => item.kind)).toEqual(['reasoning', 'command', 'assistant_message'])
    expect(items[1]).toMatchObject({ id: expect.stringMatching(/:call-1$/), kind: 'command', command: 'ls', status: 'completed', output: 'a.txt\nb.txt', exitCode: 0 })
    expect(items[2]).toMatchObject({ kind: 'assistant_message', text: 'Hello there.' })
    // The command's output streams as it grows, only what's new each time
    const output = events.flatMap((event) => (event.type === 'item.delta' && event.field === 'output' ? [event.chunk] : []))
    expect(output).toEqual(['a.txt', '\nb.txt'])
    expect(events).toContainEqual({ type: 'title', title: 'Saying hello' })

    const calls = sent()
    expect(calls.find((call) => call.method === 'session/new')?.params._meta).toEqual({ antigravity: { systemPrompt: { append: 'You can reach node-b over SSH.' } } })
    // The model first, since which levels there are depends on it
    expect(calls.filter((call) => call.method === 'session/set_config_option').map((call) => [call.params.configId, call.params.value]))
      .toEqual([['model', 'gemini-4-neon'], ['thought_level', 'xhigh']])
    expect(calls.find((call) => call.method === 'session/set_mode')?.params.modeId).toBe('accept-edits')
    expect(calls[0]!.argv).toEqual(['acp'])
    expect(calls.find((call) => call.method === 'initialize')?.params.clientInfo.name).toBe('patisserie')
    expect(session.resumeToken).toBe('session-1')
    session.close()
  })

  it('lets agy run without asking only under the auto policy, with its own flag', async () => {
    const { start, sent } = setUp()
    const { session, turnEnded } = start({ approval: 'auto' })
    session.send([{ type: 'text', text: 'hi' }])
    await turnEnded()
    expect(sent()[0]!.argv).toEqual(['acp', '--dangerously-skip-permissions'])
    session.close()
  })

  it('asks the user before a tool call agy asks about, and tells agy what they decided', async () => {
    const { start, sent } = setUp()
    const { session, events, waitFor, turnEnded } = start()
    session.send([{ type: 'text', text: 'edit' }])
    const asked = await waitFor((event) => event.type === 'approval.requested')
    expect(asked).toMatchObject({ itemId: expect.stringMatching(/:call-2$/), request: { tool: 'file_change', input: { paths: ['/work/notes.md'] } } })
    session.respond((asked as { approvalId: string }).approvalId, 'allow')
    expect(await turnEnded()).toMatchObject({ status: 'completed' })
    expect(completed(events).find((item) => item.id.endsWith(':call-2'))).toMatchObject({ kind: 'file_change', status: 'completed', changes: [{ path: '/work/notes.md', op: 'modify' }] })
    // Just this once, not always
    expect(sent().find((call) => call.result?.outcome)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } })
    session.close()
  })

  it('fails the turn with a model error agy reports as text, rather than showing it as a reply', async () => {
    const { start } = setUp()
    const { session, events, turnEnded } = start()
    session.send([{ type: 'text', text: 'fail' }])
    const ended = await turnEnded()
    expect(ended).toMatchObject({ status: 'failed', error: 'generating and executing: Error 400, Message: API key not valid., Status: INVALID_ARGUMENT' })
    expect(completed(events).some((item: Item) => item.kind === 'assistant_message')).toBe(false)
    session.close()
  })

  it('fails the turn when Google has no room for it, and not for a reply that starts with a warning', async () => {
    const { start } = setUp()
    const { session, events, turnEnded } = start()
    session.send([{ type: 'text', text: 'busy' }])
    expect(await turnEnded()).toMatchObject({
      status: 'failed',
      error: 'Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-hydrogen)',
    })
    const from = events.length
    session.send([{ type: 'text', text: 'warn' }])
    expect(await turnEnded(from)).toMatchObject({ status: 'completed' })
    expect(completed(events)).toContainEqual(expect.objectContaining({ kind: 'assistant_message', text: '⚠️ This deletes everything.' }))
    session.close()
  })

  it('steers a running turn, which ends once, when it’s interrupted', async () => {
    const { start, sent } = setUp()
    const { session, events, waitFor, turnEnded } = start()
    session.send([{ type: 'text', text: 'wait' }])
    await waitFor((event) => event.type === 'item.started')
    session.send([{ type: 'text', text: 'steer: also this' }])
    // The steering prompt is answered at once (after this, in agy's output), and the turn goes on
    await waitFor((event) => event.type === 'item.delta' && event.chunk === 'Steered.')
    await session.interrupt()
    expect(await turnEnded()).toMatchObject({ status: 'interrupted' })
    expect(sent().map((call) => call.method)).toContain('session/cancel')
    expect(events.filter((event) => event.type === 'turn.ended')).toHaveLength(1)
    // The reply so far is kept
    expect(completed(events)).toContainEqual(expect.objectContaining({ kind: 'assistant_message', text: 'Working…' }))
    session.close()
  })

  it('resumes the conversation it had, without replaying it', async () => {
    const { start, sent } = setUp()
    const { session, turnEnded } = start({ resume: 'session-1' })
    session.send([{ type: 'text', text: 'again' }])
    await turnEnded()
    expect(sent().map((call) => call.method)).toContain('session/resume')
    expect(sent().map((call) => call.method)).not.toContain('session/new')
    expect(session.resumeToken).toBe('session-1')
    session.close()
  })

  it('fails the turn once when agy exits, during it or before it got going', async () => {
    const { start } = setUp()
    const during = start()
    during.session.send([{ type: 'text', text: 'crash' }])
    expect(await during.turnEnded()).toMatchObject({ status: 'failed', error: 'agy: something broke' })

    const before = start({ env: { FAKE_AGY_CRASH: '1' } })
    before.session.send([{ type: 'text', text: 'hi' }])
    expect(await before.turnEnded()).toMatchObject({ status: 'failed' })
    // Both sessions' streams end, each with just the one end of a turn
    await Promise.all([during.finished, before.finished])
    for (const { events } of [during, before]) expect(events.filter((event) => event.type === 'turn.ended')).toHaveLength(1)
  })

  it('says how to sign in when agy isn’t signed in', async () => {
    const { start } = setUp()
    const { session, turnEnded } = start({ env: { FAKE_AGY_SIGNED_IN: '0' } })
    session.send([{ type: 'text', text: 'hi' }])
    const ended = await turnEnded()
    expect(ended).toMatchObject({ status: 'failed' })
    expect((ended as { error: string }).error).toMatch(/isn’t signed in.*GEMINI_API_KEY/)
    session.close()
  })

  it('fails the turn, naming the model, when agy doesn’t have it', async () => {
    const { start } = setUp()
    const { session, turnEnded } = start({ model: 'gemini-0' })
    session.send([{ type: 'text', text: 'hi' }])
    const ended = await turnEnded()
    expect(ended).toMatchObject({ status: 'failed' })
    expect((ended as { error: string }).error).toContain('Unknown model: gemini-0')
    expect(session).toBeDefined()
  })
})
