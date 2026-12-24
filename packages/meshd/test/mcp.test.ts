import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, expect, test } from 'vitest'
import type { Decision, McpServer, Secret, Skill } from '@patisserie/core'

import type { Credentials } from '../src/credentials'
import { AntigravityHarness } from '../src/harness/antigravity'
import { CodexHarness } from '../src/harness/codex/codex'
import type { HarnessAdapter, HarnessEvent, HarnessSession, StartOptions } from '../src/harness/harness'
import { Installer } from '../src/harness/installer'
import { PiHarness } from '../src/harness/pi'
import type { ReadyMcpServer } from '../src/mcp'
import { Secrets } from '../src/secrets'
import { SkillFolders } from '../src/skills'
import type { Checkpoints } from '../src/threads/checkpoints'
import { EventLog } from '../src/threads/event-log'
import { Threads } from '../src/threads/threads'
import { AsyncQueue } from '../src/async-queue'

/* The vault's MCP servers and skills, from the thread to each harness, against stand-ins for them */

const sessions: HarnessSession[] = []
afterEach(() => sessions.splice(0).forEach((session) => session.close()))

const LOCAL: ReadyMcpServer = { name: 'files', transport: { type: 'stdio', command: 'npx', args: ['-y', 'files'], env: { TOKEN: 'secret' } } }
const REMOTE: ReadyMcpServer = { name: 'docs', transport: { type: 'http', url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer secret' } } }

/** Send one message, answer what it asks, and gather everything until its turn ends */
async function turn(harness: HarnessAdapter, text: string, options: Partial<StartOptions>, decision: Decision = 'allow'): Promise<HarnessEvent[]> {
  const session = harness.start({ cwd: tmpdir(), approval: 'ask', env: {}, context: '', ...options })
  sessions.push(session)
  session.send([{ type: 'text', text }])
  const events: HarnessEvent[] = []
  for await (const event of session.events) {
    events.push(event)
    if (event.type === 'approval.requested') session.respond(event.approvalId, decision)
    if (event.type === 'turn.ended') break
  }
  return events
}

/** Codex's app-server, cut down: it says what it was sent as its reply, and asks about a tool as 0.180 does */
const CODEX = `
const send = message => console.log(JSON.stringify(message))
const sent = []
const item = (type, item) => send({ method: 'item/' + type, params: { threadId: 't', item } })
const end = () => {
  item('completed', { type: 'agentMessage', id: 'm', text: JSON.stringify(sent) })
  send({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'turn', status: 'completed' } } })
}
const call = { type: 'mcpToolCall', id: 'call-1', server: 'files', tool: 'read', arguments: { path: 'a' } }
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  if (method === 'initialize') send({ id, result: {} })
  if (method === 'skills/extraRoots/set') { sent.push({ method, params }); send(process.env.OLD ? { id, error: { code: -32601, message: 'unknown' } } : { id, result: {} }) }
  if (method === 'thread/start') {
    sent.push({ method, params })
    send({ id, result: { thread: { id: 't' }, model: 'm' } })
    send({ method: 'mcpServer/startupStatus/updated', params: { threadId: 't', name: 'docs', status: 'failed', error: 'no route' } })
    send({ method: 'mcpServer/startupStatus/updated', params: { threadId: 't', name: 'the-users-own', status: 'failed', error: 'no route' } })
  }
  if (method === 'turn/start') {
    send({ id, result: { turn: { id: 'turn' } } })
    const ask = params.input[0].text
    if (ask === 'plain') return end()
    if (ask === 'tool') item('started', { ...call, status: 'inProgress' })
    const _meta = ask === 'form' ? null : { codex_approval_kind: 'mcp_tool_call', tool_name: 'read', tool_params: { path: 'a' } }
    send({ id: 7, method: 'mcpServer/elicitation/request', params: { threadId: 't', turnId: 'turn', serverName: 'files', mode: 'form', message: 'Allow?', _meta } })
  }
  if (id === 7 && !method) { sent.push(result); if (result.action === 'accept') item('completed', { ...call, status: 'completed', result: { content: [] } }); end() }
})
`
const codex = new CodexHarness({ command: async () => [process.execPath, '-e', CODEX] } as unknown as Installer)
const reply = (events: HarnessEvent[]) => JSON.parse(events.flatMap((event) => (event.type === 'item.completed' && event.item.kind === 'assistant_message' ? [event.item.text] : []))[0]!)
const notices = (events: HarnessEvent[]) => events.flatMap((event) => (event.type === 'item.completed' && event.item.kind === 'notice' ? [event.item.text] : []))

test('Codex gets them for the thread alone, beside those in its config, and says when one of them didn’t start', async () => {
  const events = await turn(codex, 'plain', { mcpServers: [LOCAL, REMOTE], skills: '/state/skills/t' })
  const [roots, start] = reply(events) as { params: any }[]
  expect(roots!.params).toEqual({ extraRoots: ['/state/skills/t/skills'] })
  expect(start!.params.config).toMatchObject({
    'mcp_servers.files': { command: 'npx', args: ['-y', 'files'], env: { TOKEN: 'secret' } },
    'mcp_servers.docs': { url: 'https://docs.example/mcp', http_headers: { Authorization: 'Bearer secret' } },
  })
  // Not one of the user's own that didn't
  expect(notices(events)).toEqual([expect.stringMatching(/docs.*no route/)])
})

test('a Codex that can’t be told of skills runs without them', async () => {
  expect((await turn(codex, 'plain', { skills: '/s', env: { OLD: '1' } })).at(-1)).toMatchObject({ status: 'completed' })
})

test('Codex asking about an MCP tool is an approval on that call, and the answer goes back', async () => {
  const allowed = await turn(codex, 'tool', { mcpServers: [LOCAL] })
  expect(allowed.find((event) => event.type === 'approval.requested')).toMatchObject({ itemId: 'call-1', request: { tool: 'mcp__files__read', input: { path: 'a' } } })
  expect(reply(allowed).at(-1)).toEqual({ action: 'accept', content: {}, _meta: null })
  expect(reply(await turn(codex, 'tool', {}, 'deny')).at(-1)).toMatchObject({ action: 'decline' })
})

test('one it never said it started still has a step to show the approval on, which ends', async () => {
  const events = await turn(codex, 'unsaid', {})
  const asked = events.find((event) => event.type === 'approval.requested')
  const steps = events.flatMap((event) => ('item' in event && event.item.id === asked?.itemId ? [event.type] : []))
  expect(steps).toEqual(['item.started', 'item.completed'])
})

test('an MCP server’s own question, which can’t be shown, is cancelled rather than approved', async () => {
  const events = await turn(codex, 'form', {})
  expect(events.some((event) => event.type === 'approval.requested')).toBe(false)
  expect(reply(events).at(-1)).toMatchObject({ action: 'cancel', content: null })
})

test('Antigravity gets them as its session opens, new or picked up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-'))
  const log = join(dir, 'log')
  const agy = new AntigravityHarness(new Installer(dir), { signsInHere: true, command: [process.execPath, fileURLToPath(new URL('./fake-agy.mjs', import.meta.url))] })
  const options = { mcpServers: [LOCAL, REMOTE], skills: '/state/skills/t', env: { FAKE_AGY_LOG: log, FAKE_AGY_SIGNED_IN: '1' } }
  await turn(agy, 'one', options)
  await turn(agy, 'two', { ...options, resume: 'session-1' })
  const opened = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter(({ method }) => method === 'session/new' || method === 'session/resume')
  expect(opened).toHaveLength(2)
  for (const { params, argv } of opened) {
    expect(params).toMatchObject({
      additionalDirectories: ['/state/skills/t'],
      mcpServers: [
        { name: 'files', command: 'npx', args: ['-y', 'files'], env: [{ name: 'TOKEN', value: 'secret' }] },
        { type: 'http', name: 'docs', url: 'https://docs.example/mcp', headers: [{ name: 'Authorization', value: 'Bearer secret' }] },
      ],
    })
    expect(JSON.stringify(argv)).not.toContain('secret')
  }
})

test('pi gets the skills, and nothing of MCP servers, which it doesn’t take', async () => {
  const installer = { has: () => true, command: async () => [process.execPath, join(import.meta.dirname, 'fake-pi.mjs')] } as unknown as Installer
  const pi = new PiHarness(installer, join(mkdtempSync(join(tmpdir(), 'pi-mcp-')), 'sessions'))
  const argv = reply(await turn(pi, 'argv', { mcpServers: [LOCAL], skills: '/state/skills/t' })) as string[]
  expect(argv.slice(argv.indexOf('--skill'))).toEqual(['--skill', '/state/skills/t/skills'])
  expect(argv.join()).not.toContain('secret')
})

test('a thread’s harness starts with what’s for its folder, its own secrets in it, and the user is told what’s missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'threads-mcp-'))
  const secrets: Secret[] = [{ name: 'DOCS', value: 'secret\n', folders: ['/code/app'] }]
  const mcpServers: McpServer[] = [
    { name: 'docs', transport: { type: 'http', url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer ${DOCS}' } } },
    { name: 'home', transport: { type: 'stdio', command: '${MESHD_THREAD_ID}' } },
    { name: 'codex-only', transport: { type: 'stdio', command: 'x' }, harnesses: ['codex'] },
  ]
  const skills: Skill[] = [{ name: 'greet', description: '', hash: 'h', files: [{ path: 'SKILL.md', content: 'hi' }] }]
  const credentials = { env: {}, secrets, files: [], mcpServers, skills, generation: 0 } as unknown as Credentials
  const starts: StartOptions[] = []
  const adapter = {
    id: 'claude', supports: { steer: false, approvals: false, resume: false },
    start: (options: StartOptions) => {
      starts.push(options)
      const events = new AsyncQueue<HarnessEvent>()
      return { events, resumeToken: undefined, send: () => events.push({ type: 'turn.ended', status: 'completed' }), interrupt: async () => {}, respond: () => {}, close: () => events.end() }
    },
  } as unknown as HarnessAdapter
  const log = new EventLog(join(dir, 'meshd.db'))
  const threads = Threads.open({
    log, credentials, harnesses: [adapter], node: 'node', context: () => '',
    checkpoints: { snapshot: async () => undefined, diff: async () => [] } as unknown as Checkpoints,
    secrets: new Secrets({ credentials, runDir: dir, scoped: true, cli: 'meshd' }),
    skills: new SkillFolders({ credentials, root: join(dir, 'skills'), scoped: true }),
  })
  const start = async (threadId: string, cwd: string) => {
    threads.create({ threadId, cwd, harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'go' }] }, 'user')
    await expect.poll(() => threads.meta(threadId)?.activity).toBe('idle')
    return starts.at(-1)!
  }

  const inside = await start('t1', '/code/app')
  expect(inside.mcpServers).toEqual([REMOTE, { name: 'home', transport: { type: 'stdio', command: 't1' } }])
  expect(readFileSync(join(inside.skills!, 'skills/greet/SKILL.md'), 'utf8')).toBe('hi')
  expect(JSON.stringify(log.since('t1', 0))).not.toContain('secret')

  // A secret for one folder isn't handed out through a server that's for all of them
  const outside = await start('t2', '/code/other')
  expect(outside.mcpServers?.map(({ name }) => name)).toEqual(['home'])
  expect(outside.context).toContain('docs: DOCS')
  expect(log.since('t2', 0).flatMap((event) => (event.type === 'item.completed' && event.item.kind === 'notice' ? [event.item.text] : []))).toEqual([expect.stringContaining('DOCS')])
})
