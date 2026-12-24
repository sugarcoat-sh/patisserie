/*
 * A stand-in for `pi --mode rpc`: it takes a moment over a prompt before it starts, and refuses a second
 * one meanwhile, as pi does. Its reply is every message it was given, once it has stopped listening
 */
import { createInterface } from 'node:readline'

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** Set by the test: a pi from before a prompt could say to steer when it's running already */
const old = process.env.FAKE_PI_OLD === '1'
let state = 'idle'
let heard = []

async function prompt({ id, message, streamingBehavior }) {
  if (state === 'starting') return send({ type: 'response', id, command: 'prompt', success: false, error: 'Agent is already processing a prompt.' })
  if (state === 'running') {
    if (old || streamingBehavior !== 'steer') return send({ type: 'response', id, command: 'prompt', success: false, error: 'Agent is already processing.' })
    heard.push(message)
    return send({ type: 'response', id, command: 'prompt', success: true })
  }
  state = 'starting'
  await wait(30)
  if (message === 'refuse') {
    state = 'idle'
    return send({ type: 'response', id, command: 'prompt', success: false, error: 'No model selected.' })
  }
  heard = [message]
  state = 'running'
  send({ type: 'response', id, command: 'prompt', success: true })
  await wait(30)
  send({ type: 'agent_start' })
  await wait(100)
  // Asked for, what it was started with
  const text = message === 'argv' ? JSON.stringify(process.argv.slice(2)) : heard.join(' + ')
  send({ type: 'message_start', message: { role: 'assistant' } })
  send({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } })
  send({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: text } })
  state = 'idle'
  send({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'stop', usage: { input: 1, output: 1, cost: { total: 0 } } }] })
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line)
  if (request.type === 'get_state') send({ type: 'response', id: request.id, command: 'get_state', success: true, data: { sessionFile: '/sessions/one.jsonl' } })
  if (request.type === 'prompt') void prompt(request)
  if (request.type === 'steer') {
    heard.push(request.message)
    send({ type: 'response', id: request.id, command: 'steer', success: true })
  }
})
