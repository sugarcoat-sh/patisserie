import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'
import { pageOf, type Envelope, type Question, type QuestionAnswers, type UserInput } from '@patisserie/core'

import { AsyncQueue } from '../src/async-queue'
import type { Credentials } from '../src/credentials'
import { claudeAnswer, claudeQuestions } from '../src/harness/claude'
import { codexQuestion } from '../src/harness/codex/codex'
import type { HarnessAdapter, HarnessEvent, StartOptions } from '../src/harness/harness'
import type { Checkpoints } from '../src/threads/checkpoints'
import { EventLog } from '../src/threads/event-log'
import { pageTitle, parseShowArgs, readPage } from '../src/threads/pages'
import { ASK_WAIT_MS, cleanAnswers, describeAnswers, parseAskArgs } from '../src/threads/questions'
import { Threads } from '../src/threads/threads'

/*
 * The agent asking the user questions (a harness's own tool, or `meshd ask-user`) and showing them
 * pages (`meshd show-page`)
 */

/** A harness whose turns run until the test ends them, and that keeps the answers it's given */
function driven({ asks = true } = {}) {
  let events = new AsyncQueue<HarnessEvent>()
  const answers: [string, QuestionAnswers][] = []
  const sent: UserInput[][] = []
  const starts: StartOptions[] = []
  const harness: HarnessAdapter = {
    id: 'claude',
    supports: { steer: true, approvals: true, resume: false },
    ...(asks ? { asks: true } : {}),
    probe: async () => ({ id: 'claude', installed: true, authed: true, models: [], supports: harness.supports }),
    start: (options) => {
      starts.push(options)
      events = new AsyncQueue<HarnessEvent>()
      return {
        events,
        resumeToken: undefined,
        send: (input: UserInput[]) => void sent.push(input),
        interrupt: async () => {},
        respond: () => {},
        answer: (requestId: string, given: QuestionAnswers) => void answers.push([requestId, given]),
        close: () => events.end(),
      }
    },
  }
  return { harness, answers, sent, starts, emit: (event: HarnessEvent) => events.push(event) }
}

async function setUp(options: { asks?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'questions-'))
  const { harness, ...driving } = driven(options)
  const log = new EventLog(join(dir, 'meshd.db'))
  const threads = Threads.open({
    log,
    checkpoints: { snapshot: async () => undefined, diff: async () => [] } as unknown as Checkpoints,
    harnesses: [harness],
    credentials: { env: {} } as unknown as Credentials,
    node: 'node',
    context: () => '',
    pageDir: join(dir, 'pages'),
    askContext: 'Ask with meshd ask-user.',
  })
  threads.create({ threadId: 't1', cwd: dir, harness: 'claude', approval: 'ask', input: [{ type: 'text', text: 'go' }] }, 'user')
  await until(() => driving.sent.length === 1)
  const events = <T extends Envelope['type']>(type: T) => log.since('t1', 0).filter((event): event is Extract<Envelope, { type: T }> => event.type === type)
  return { dir, threads, log, events, ...driving }
}

async function until(condition: () => boolean): Promise<void> {
  for (let tries = 0; !condition(); tries++) {
    if (tries > 200) throw new Error('Timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const LIBRARY: Question = {
  id: 'Which library?', header: 'Library', question: 'Which library?',
  options: [{ label: 'date-fns' }, { label: 'dayjs', description: 'Smaller' }],
}
const PASSWORD: Question = { id: 'pw', question: 'The database password?', options: [], secret: true }

test('A question the harness asks waits for the user, whose answer goes to the agent and into the log', async () => {
  const { threads, events, emit, answers } = await setUp()
  emit({ type: 'question.asked', requestId: 'q1', itemId: 'tool-1', questions: [LIBRARY] })
  await until(() => events('question.asked').length === 1)

  const [asked] = events('question.asked')
  expect(asked).toMatchObject({ requestId: 'q1', itemId: 'tool-1', questions: [LIBRARY] })
  expect(asked!.turnId).toBeTruthy()
  expect(threads.meta('t1')?.activity).toBe('awaiting_approval')

  // Only the questions asked, and one answer to a question of one
  threads.answerQuestion('t1', 'q1', { answers: { 'Which library?': ['dayjs', 'moment'], other: ['x'] } }, 'user')
  expect(answers).toEqual([['q1', { answers: { 'Which library?': ['dayjs'] } }]])
  expect(events('question.answered')).toMatchObject([{ requestId: 'q1', answers: { 'Which library?': ['dayjs'] }, by: 'user' }])
  expect(threads.meta('t1')?.activity).toBe('running_tool')

  expect(() => threads.answerQuestion('t1', 'q1', { answers: {} }, 'user')).toThrow('isn’t waiting')
})

test('A secret answer reaches the agent, but not the log', async () => {
  const { threads, events, emit, answers } = await setUp()
  emit({ type: 'question.asked', requestId: 'q1', questions: [PASSWORD] })
  await until(() => events('question.asked').length === 1)
  threads.answerQuestion('t1', 'q1', { answers: { pw: ['hunter2'] } }, 'user')
  expect(answers[0]?.[1]).toEqual({ answers: { pw: ['hunter2'] } })
  expect(JSON.stringify(events('question.answered'))).not.toContain('hunter2')
})

test('Writing to the agent while it waits on a question answers it, and the message still goes', async () => {
  const { threads, events, emit, answers, sent } = await setUp()
  emit({ type: 'question.asked', requestId: 'q1', questions: [LIBRARY] })
  await until(() => events('question.asked').length === 1)
  const result = threads.send({ threadId: 't1', turnId: 'next', input: [{ type: 'text', text: 'Use Temporal' }], by: 'user', basedOn: 0, mode: 'steer' })
  expect(result).toEqual({ ok: true })
  expect(answers).toEqual([['q1', { answers: {}, unanswered: 'replied_in_chat' }]])
  expect(events('question.answered')).toMatchObject([{ unanswered: 'replied_in_chat' }])
  expect(sent.at(-1)).toEqual([{ type: 'text', text: 'Use Temporal' }])
})

test('A question still open when its turn ends is recorded as unanswered, and can’t be answered after', async () => {
  const { threads, events, emit } = await setUp()
  emit({ type: 'question.asked', requestId: 'q1', questions: [LIBRARY] })
  emit({ type: 'turn.ended', status: 'interrupted' })
  await until(() => events('turn.completed').length === 1)
  expect(events('question.answered')).toMatchObject([{ requestId: 'q1', unanswered: 'expired', by: 'node' }])
  expect(() => threads.answerQuestion('t1', 'q1', { answers: { 'Which library?': ['dayjs'] } }, 'user')).toThrow('isn’t waiting')
})

test('`meshd ask-user` asks, waits, and prints the answer', async () => {
  const { threads, events } = await setUp()
  const asking = threads.askUser('t1', ['--option', 'Yes: go ahead', '--option', 'No', 'Deploy', 'now?'])
  const [asked] = events('question.asked')
  expect(asked?.questions).toEqual([{ id: 'answer', question: 'Deploy now?', options: [{ label: 'Yes', description: 'go ahead' }, { label: 'No' }] }])
  threads.answerQuestion('t1', asked!.requestId, { answers: { answer: ['Yes'] } }, 'user')
  await expect(asking).resolves.toBe('The user answered: Yes')

  const dismissed = threads.askUser('t1', ['Anything else?'])
  threads.answerQuestion('t1', events('question.asked')[1]!.requestId, { answers: {}, unanswered: 'dismissed' }, 'user')
  await expect(dismissed).resolves.toMatch('dismissed the question')
})

test('`meshd ask-user` stops waiting in time for the command, and `--wait` picks the answer up later', async () => {
  const { threads, events } = await setUp()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const asking = threads.askUser('t1', ['Ready?'])
    const failed = expect(asking).rejects.toThrow('--wait')
    await vi.advanceTimersByTimeAsync(ASK_WAIT_MS + 1)
    await failed
    const { requestId } = events('question.asked')[0]!
    threads.answerQuestion('t1', requestId, { answers: { answer: ['Yes, go'] } }, 'user')
    await expect(threads.askUser('t1', ['--wait', requestId])).resolves.toBe('The user answered: Yes, go')
    // Picked up: it's gone
    await expect(threads.askUser('t1', ['--wait', requestId])).rejects.toThrow('No question')
  } finally {
    vi.useRealTimers()
  }
})

test('An agent whose harness can’t ask is told about `meshd ask-user`; one that can isn’t', async () => {
  expect((await setUp({ asks: false })).starts[0]?.context).toContain('Ask with meshd ask-user.')
  expect((await setUp()).starts[0]?.context).not.toContain('Ask with meshd ask-user.')
})

test('`meshd show-page` keeps a copy of the page and shows it in the turn; deleting the thread removes it', async () => {
  const { dir, threads, log } = await setUp()
  const file = join(dir, 'chart.html')
  writeFileSync(file, '<!doctype html><title>Sales &amp; costs</title><p>hi</p>')
  expect(threads.showPage('t1', { file, html: readPage(file) })).toMatch('showing')
  expect(() => threads.showPage('t1', { file, html: 'x'.repeat(6 * 1024 * 1024) })).toThrow('at most')

  // As a tool call of meshd's, which an app from before pages shows as a step
  const shown = log.since('t1', 0).flatMap((event) => (event.type === 'item.completed' && pageOf(event.item) ? [event.item] : []))
  expect(shown).toMatchObject([{ kind: 'tool_call', server: 'meshd', name: 'show-page', status: 'completed' }])
  expect(pageOf(shown[0]!)).toMatchObject({ title: 'Sales & costs' })
  const path = pageOf(shown[0]!)!.path
  expect(path.startsWith(join(dir, 'pages'))).toBe(true)
  // A copy: changing the file afterwards doesn't change what was shown
  writeFileSync(file, 'changed')
  expect(readFileSync(path, 'utf8')).toContain('Sales')

  expect(() => readPage(join(dir, 'notes.txt'))).toThrow('Can’t open')
  writeFileSync(join(dir, 'notes.txt'), 'hi')
  expect(() => readPage(join(dir, 'notes.txt'))).toThrow('isn’t an .html file')

  threads.delete('t1')
  expect(existsSync(path)).toBe(false)
})

test('Showing the same file again is a new version; what a page saves reaches the agent with the next message, once', async () => {
  const { dir, threads, log, events, sent, emit } = await setUp()
  const file = join(dir, 'calc.html')
  writeFileSync(file, '<title>Compound interest</title>')
  expect(threads.showPage('t1', { file, html: readPage(file) })).toMatch('edit the same file and show it again')
  expect(threads.showPage('t1', { file, html: readPage(file) })).toMatch('Version 2')
  const pages = log.since('t1', 0).flatMap((event) => (event.type === 'item.completed' && pageOf(event.item) ? [event.item] : []))
  const [first, second] = pages.map((item) => item.id)
  expect(pages.map((item) => pageOf(item)?.source)).toEqual([file, file])
  emit({ type: 'turn.ended', status: 'completed' })
  await until(() => threads.meta('t1')?.activity === 'idle')

  expect(() => threads.savePageState('t1', 'nope', {}, 'user')).toThrow('isn’t a page')
  expect(() => threads.savePageState('t1', second!, 'x'.repeat(20_000), 'user')).toThrow('at most')
  const before = threads.meta('t1')!
  threads.savePageState('t1', first!, { rate: 4 }, 'user')
  threads.savePageState('t1', second!, { rate: 5, years: 10 }, 'user')
  // The same again is nothing new
  threads.savePageState('t1', second!, { rate: 5, years: 10 }, 'user')
  expect(events('page.state')).toHaveLength(2)
  // Using a page doesn't move the thread up the list
  expect(threads.meta('t1')?.updatedAt).toBe(before.updatedAt)

  // Sent from before the page saved: not stale, since only the page moved on
  expect(threads.send({ threadId: 't1', turnId: 'next', input: [{ type: 'text', text: 'What does that come to?' }], by: 'user', basedOn: before.headSeq, mode: 'queue' })).toEqual({ ok: true })
  await until(() => sent.length === 2)
  const told = sent[1]!.map((input) => (input.type === 'text' ? input.text : '')).join('\n')
  expect(told).toContain('What does that come to?')
  expect(told).toContain(`“Compound interest” (${file}, version 1): {"rate":4}`)
  expect(told).toContain(`“Compound interest” (${file}, version 2): {"rate":5,"years":10}`)
  // The log keeps the user's message as they wrote it
  expect(events('turn.started').at(-1)?.input).toEqual([{ type: 'text', text: 'What does that come to?' }])

  // Told once: the next message has nothing more, even if the same is saved again
  threads.savePageState('t1', second!, { rate: 5, years: 10 }, 'user')
  threads.send({ threadId: 't1', turnId: 'after', input: [{ type: 'text', text: 'Thanks' }], by: 'user', basedOn: 0, mode: 'steer' })
  expect(sent[2]).toEqual([{ type: 'text', text: 'Thanks' }])
  // Anything else happening meanwhile still makes a message stale
  expect(threads.send({ threadId: 't1', turnId: 'later', input: [{ type: 'text', text: 'x' }], by: 'user', basedOn: before.headSeq, mode: 'queue' })).toMatchObject({ error: 'stale' })
})

test('Arguments, answers and titles', () => {
  expect(parseAskArgs(['--wait', 'abc'])).toEqual({ wait: 'abc' })
  expect(() => parseAskArgs(['--option', 'Only one', 'Pick?'])).toThrow('at least two')
  expect(() => parseAskArgs(['--only-options', 'Pick?'])).toThrow('needs options')
  expect(parseAskArgs(['--multi', '--header', 'Tools', '--option', 'a', '--option', 'b', 'Which?'])).toEqual({
    question: { id: 'answer', question: 'Which?', header: 'Tools', multiSelect: true, options: [{ label: 'a' }, { label: 'b' }] },
  })

  expect(parseShowArgs('/work', ['--title', 'Chart', 'out/c.html'])).toEqual({ file: '/work/out/c.html', title: 'Chart' })
  expect(parseShowArgs('/work', ['/tmp/c.html'])).toEqual({ file: '/tmp/c.html' })
  expect(() => parseShowArgs('/work', [])).toThrow('Which file?')
  expect(pageTitle('<html><head><title>\n  A  &lt;b&gt; page </title>')).toBe('A <b> page')
  expect(pageTitle('<p>none</p>')).toBeUndefined()

  // Only the options will do: anything else is dropped
  const strict: Question = { ...LIBRARY, noOther: true, multiSelect: true }
  expect(cleanAnswers([strict], { answers: { 'Which library?': ['dayjs', 'mine', 3 as unknown as string] } })).toEqual({ answers: { 'Which library?': ['dayjs'] } })
  expect(cleanAnswers([LIBRARY], { answers: {}, unanswered: 'nonsense' as 'dismissed' })).toEqual({ answers: { 'Which library?': [] } })
  expect(describeAnswers([LIBRARY, PASSWORD], { answers: { 'Which library?': ['dayjs'], pw: [] } }))
    .toBe('The user answered:\n- Which library? dayjs\n- The database password? (no answer)')
})

test('Claude’s AskUserQuestion: its questions as asked, and the answers back in its input', () => {
  const input = {
    questions: [
      { question: 'Which library?', header: 'Library', multiSelect: false, options: [{ label: 'date-fns', description: 'Modular' }, { label: 'dayjs', description: 'Small', preview: '```js\ndayjs()\n```' }] },
      { question: 'Which features?', header: 'Features', multiSelect: true, options: [{ label: 'a', description: '' }, { label: 'b', description: '' }] },
    ],
  }
  const questions = claudeQuestions(input)
  expect(questions).toEqual([
    { id: 'Which library?', question: 'Which library?', header: 'Library', options: [{ label: 'date-fns', description: 'Modular' }, { label: 'dayjs', description: 'Small', preview: '```js\ndayjs()\n```' }] },
    { id: 'Which features?', question: 'Which features?', header: 'Features', multiSelect: true, options: [{ label: 'a' }, { label: 'b' }] },
  ])
  expect(claudeAnswer(input, questions, { answers: { 'Which library?': ['dayjs'], 'Which features?': [] } })).toEqual({
    behavior: 'allow',
    updatedInput: { ...input, answers: { 'Which library?': 'dayjs', 'Which features?': '[No preference]' } },
  })
  expect(claudeAnswer(input, questions, { answers: { 'Which features?': ['a', 'b'] } })).toMatchObject({ updatedInput: { answers: { 'Which features?': 'a, b' } } })
  expect(claudeAnswer(input, questions, { answers: {}, unanswered: 'dismissed' })).toMatchObject({ behavior: 'deny', message: expect.stringContaining('dismissed') })
})

test('Codex’s request_user_input: options, its own answer allowed or not, and secrets', () => {
  expect(codexQuestion({ id: 'q', header: 'Env', question: 'Where?', isOther: false, isSecret: false, options: [{ label: 'prod', description: '' }, { label: 'dev', description: 'Safe' }] }))
    .toEqual({ id: 'q', header: 'Env', question: 'Where?', noOther: true, options: [{ label: 'prod' }, { label: 'dev', description: 'Safe' }] })
  expect(codexQuestion({ id: 'k', header: '', question: 'API key?', isOther: true, isSecret: true, options: null }))
    .toEqual({ id: 'k', question: 'API key?', options: [], secret: true })
})

test('A message from the thread that started this one answers a waiting question; a child’s report doesn’t', async () => {
  const { threads, events, emit, answers } = await setUp()
  emit({ type: 'question.asked', requestId: 'q1', questions: [LIBRARY] })
  await until(() => events('question.asked').length === 1)
  threads.notify('t1', 'A thread you started finished', 'child')
  expect(answers).toEqual([])
  threads.notify('t1', 'Use dayjs', 'parent', { answers: true })
  expect(answers).toEqual([['q1', { answers: {}, unanswered: 'replied_in_chat' }]])
})

test('An answer that came after `meshd ask-user` stopped waiting reaches the agent as the next message', async () => {
  const { threads, events, emit, sent } = await setUp()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const asking = threads.askUser('t1', ['Ready?'])
    const failed = expect(asking).rejects.toThrow('--wait')
    await vi.advanceTimersByTimeAsync(ASK_WAIT_MS + 1)
    await failed
    threads.answerQuestion('t1', events('question.asked')[0]!.requestId, { answers: { answer: ['Yes'] } }, 'user')
  } finally {
    vi.useRealTimers()
  }
  emit({ type: 'turn.ended', status: 'completed' })
  await until(() => sent.length === 2)
  expect(JSON.stringify(sent[1])).toContain('came after you stopped waiting. The user answered: Yes')
})

test('A question no one waits on any more (from before a restart) is closed when someone tries to answer it', async () => {
  const { dir, threads, log, events } = await setUp()
  void threads.askUser('t1', ['Still there?']).catch(() => {})
  const { requestId } = events('question.asked')[0]!
  // meshd starts again: the question is in the log, with no one waiting for it
  threads.stop()
  const again = Threads.open({
    log: new EventLog(join(dir, 'meshd.db')),
    checkpoints: { snapshot: async () => undefined, diff: async () => [] } as unknown as Checkpoints,
    harnesses: [driven().harness],
    credentials: { env: {} } as unknown as Credentials,
    node: 'node',
    context: () => '',
  })
  expect(() => again.answerQuestion('t1', requestId, { answers: { answer: ['Yes'] } }, 'user')).toThrow('isn’t waiting')
  expect(log.since('t1', 0).filter((event) => event.type === 'question.answered')).toMatchObject([{ requestId, unanswered: 'expired' }])
})

test('A harness asking with no turn running isn’t left waiting', async () => {
  const { events, emit, answers } = await setUp()
  emit({ type: 'turn.ended', status: 'completed' })
  await until(() => events('turn.completed').length === 1)
  emit({ type: 'question.asked', requestId: 'q1', questions: [LIBRARY] })
  await until(() => answers.length === 1)
  expect(answers[0]).toEqual(['q1', { answers: {}, unanswered: 'expired' }])
})
