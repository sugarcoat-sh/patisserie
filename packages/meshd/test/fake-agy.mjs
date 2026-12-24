/*
 * A stand-in for `agy acp`, for antigravity.test.ts: ACP over stdio, answering the way Antigravity
 * CLI 1.5.27 does (its session/new is copied from one, cut down). What a prompt does depends on its
 * text. Every message it gets is appended to $FAKE_AGY_LOG, one JSON per line, for the test to read.
 */
import { appendFileSync } from 'node:fs'

const log = (message) => process.env.FAKE_AGY_LOG && appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify({ argv: process.argv.slice(2), fileTokens: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null, ...message })}\n`)
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const update = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } })

const SETUP = {
  models: {
    availableModels: [
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
      { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
      { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
      { modelId: 'gemini-3.1-pro-high', name: 'Gemini 3.1 Pro (High)' },
      { modelId: 'gemini-3.1-pro-low', name: 'Gemini 3.1 Pro (Low)' },
    ],
    currentModelId: 'gemini-3.1-pro-low',
  },
  modes: {
    currentModeId: 'default',
    availableModes: [
      { id: 'default', name: 'Default', description: 'Ask before edits and commands, per your permission settings.' },
      { id: 'accept-edits', name: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
      { id: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
    ],
  },
  configOptions: [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-3.1-pro', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' }] },
    { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  ],
}
const NEON_LEVELS = [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }]

let authed = process.env.FAKE_AGY_SIGNED_IN === '1'
let nextId = 1000
const waiting = new Map()
let cancel = null

const handlers = {
  initialize: () => process.env.FAKE_AGY_CRASH === '1' ? process.exit(4) : ({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {}, additionalDirectories: {} }, mcpCapabilities: { http: true } },
    agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
    authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }, { id: 'gemini-api-key', name: 'Gemini API key' }],
  }),
  authenticate: ({ methodId }) => {
    if (methodId === 'gemini-api-key' && !process.env.GEMINI_API_KEY) throw { code: -32602, message: 'GEMINI_API_KEY is not set' }
    authed = true
    return {}
  },
  'session/new': () => {
    if (!authed) throw { code: -32000, message: 'Authentication required' }
    return { sessionId: 'session-1', ...SETUP }
  },
  'session/resume': () => {
    if (!authed) throw { code: -32000, message: 'Authentication required' }
    return { modes: SETUP.modes, configOptions: SETUP.configOptions }
  },
  'session/close': () => ({}),
  'session/set_mode': () => ({}),
  'session/set_config_option': ({ configId, value }) => {
    if (configId === 'model' && value === 'gemini-4-neon') {
      return { configOptions: [{ ...SETUP.configOptions[0], currentValue: value }, { ...SETUP.configOptions[1], options: NEON_LEVELS }] }
    }
    if (configId === 'model') throw { code: -32602, message: `Unknown model: ${value}` }
    return { configOptions: SETUP.configOptions }
  },
  'session/prompt': async ({ sessionId, prompt }) => {
    const text = prompt.map((block) => block.text ?? `[${block.type}]`).join(' ')
    if (text.startsWith('steer')) {
      update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Steered.' } })
      return { stopReason: 'end_turn' }
    }
    if (text === 'hello') {
      update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking it over.' } })
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Running ls', kind: 'execute', status: 'in_progress', rawInput: { command: 'ls' } })
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }] })
      // As agy ends a command: its exit code, then its output with the terminal's line ends
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Command exited with code 0.\n\nCommand output:\na.txt\r\nb.txt' } }] })
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } })
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'there.' } })
      update(sessionId, { sessionUpdate: 'session_info_update', title: 'Saying hello' })
      return { stopReason: 'end_turn', usage: { totalTokens: 180, inputTokens: 100, outputTokens: 50, thoughtTokens: 30, cachedReadTokens: 40 } }
    }
    if (text === 'edit') {
      const toolCall = { toolCallId: 'call-2', title: 'Edit notes.md', kind: 'edit', status: 'pending', content: [{ type: 'diff', path: '/work/notes.md', oldText: 'a', newText: 'b' }] }
      update(sessionId, { sessionUpdate: 'tool_call', ...toolCall })
      const id = nextId++
      send({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'call-2' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }] } })
      const { outcome } = await new Promise((resolve) => waiting.set(id, resolve))
      const allowed = outcome.outcome === 'selected' && outcome.optionId === 'yes'
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call-2', status: allowed ? 'completed' : 'failed' })
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? 'Edited.' : 'Not allowed.' } })
      return { stopReason: 'end_turn' }
    }
    if (text === 'crash') {
      process.stderr.write('agy: something broke\n')
      process.exit(3)
    }
    if (text === 'fail') {
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ agent executor error: generating and executing: Error 400, Message: API key not valid., Status: INVALID_ARGUMENT, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo reason:API_KEY_INVALID]]\n' } })
      return { stopReason: 'end_turn' }
    }
    if (text === 'busy') {
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-hydrogen)\n' } })
      return { stopReason: 'end_turn' }
    }
    if (text === 'warn') {
      // A model's own warning, which is its reply
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠️ This deletes everything.' } })
      return { stopReason: 'end_turn' }
    }
    if (text === 'wait') {
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working…' } })
      await new Promise((resolve) => (cancel = resolve))
      return { stopReason: 'cancelled' }
    }
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `You said: ${text}` } })
    return { stopReason: 'end_turn' }
  },
}

// `agy acp --login`: Google's link, then the code from the user, as the real one says them
if (process.argv.includes('--login')) {
  log({ login: true })
  process.stdout.write('Open this link in a browser to log in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=fake&state=xyz\n\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n')
  process.stdin.setEncoding('utf8').once('data', (line) => {
    log({ code: line.trim() })
    if (line.trim() === 'good-code') process.exit(0)
    process.stderr.write('Error: couldn\'t log in: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."\n')
    process.exit(1)
  })
} else {
  serve()
}

function serve() {
let buffered = ''
process.stdin.setEncoding('utf8').on('data', (chunk) => {
  const lines = (buffered + chunk).split('\n')
  buffered = lines.pop()
  for (const line of lines.filter(Boolean)) {
    const message = JSON.parse(line)
    log(message)
    if (message.method === 'session/cancel') cancel?.()
    else if (message.method) void answer(message)
    else waiting.get(message.id)?.(message.result)
  }
})
process.stdin.on('end', () => process.exit(0))
}

async function answer({ id, method, params }) {
  const handler = handlers[method]
  if (!handler) return send({ id, error: { code: -32601, message: `Method not found: ${method}` } })
  try {
    send({ id, result: await handler(params) })
  } catch (error) {
    send({ id, error })
  }
}
