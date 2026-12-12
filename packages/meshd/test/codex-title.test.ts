import { expect, test } from 'vitest'
import { CodexHarness } from '../src/harness/codex/codex'
import type { Installer } from '../src/harness/installer'

// Exercise the stdio protocol without a sign-in. The fake server reports the model it was
// asked to run as the title, so a fallback to the conversation model fails these tests.
const server = `
const send = message => console.log(JSON.stringify(message))
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') send({ id, result: {} })
  if (method === 'model/list') send({ id, result: {
    data: process.env.MODELS.split(',').map(id => ({ id, model: id, supportedReasoningEfforts: [] }))
  } })
  if (method === 'thread/start' && params.ephemeral && params.sandbox === 'read-only') {
    send({ id, result: { thread: { id: 'title' }, model: process.env.SUBSTITUTE || params.model } })
  }
  if (method === 'turn/start') {
    send({ id, result: {} })
    send({ method: 'item/completed', params: { threadId: 'title', item: { type: 'agentMessage', text: params.model } } })
    send({ method: 'turn/completed', params: { threadId: 'title', turn: { status: 'completed' } } })
  }
})
`
const harness = new CodexHarness({ command: async () => [process.execPath, '-e', server] } as unknown as Installer)

test.each([
  ['astra,gpt-6.1-terra,gpt-6-luna', '', '', 'gpt-6-luna'],
  ['astra,sol,terra', '', '', 'terra'],
  ['astra,sol', '', '', 'sol'],
  ['astra', '', '', undefined],
  ['astra,terra,luna', 'terra', '', 'terra'],
  ['astra,luna', 'terra', '', undefined],
  ['astra,luna', '', 'astra', undefined],
] as const)('titles with %s, preference "%s", substitution "%s"', async (MODELS, PATISSERIE_TITLE_MODEL, SUBSTITUTE, expected) => {
  expect(await harness.generateTitle('prompt', { MODELS, SUBSTITUTE }, new AbortController().signal, PATISSERIE_TITLE_MODEL)).toBe(expected)
})
