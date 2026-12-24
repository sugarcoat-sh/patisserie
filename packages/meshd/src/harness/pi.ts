import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import type { AgentSessionEvent, RpcCommand, RpcResponse } from '@mariozechner/pi-coding-agent'

import { addUsage, type Decision, type HarnessInfo, type Item, type ModelInfo, type ModelUsage, type Usage, type UserInput } from '@patisserie/core'

import { AsyncQueue } from '../async-queue'
import { agentHome, giveToThreadUser } from '../thread-user'
import type { HarnessAdapter, HarnessEvent, HarnessSession, StartOptions } from './harness'
import type { Installer } from './installer'
import { imagesIn, isImagePath } from './images'
import { endWith, JsonlProcess } from './jsonl-process'

/*
 * pi, driven through `pi --mode rpc`: commands in, responses and agent events out, one JSON per line.
 * pi never asks for approval, and steers natively.
 */

type AssistantEvent = Extract<AgentSessionEvent, { type: 'message_update' }>['assistantMessageEvent']
type AgentMessage = Extract<AgentSessionEvent, { type: 'agent_end' }>['messages'][number]
type PiModel = Extract<RpcResponse, { command: 'get_available_models'; success: true }>['data']['models'][number]

const PACKAGE = '@mariozechner/pi-coding-agent'
const MODELS_TTL_MS = 5 * 60_000

const level = (id: string, label: string, description: string) => ({ id, label, description })
const THINKING = [
  level('off', 'Off', 'Answers straight away without thinking first.'),
  level('minimal', 'Minimal', 'A moment’s thought.'),
  level('low', 'Low', 'Quick answers with a little thinking.'),
  level('medium', 'Medium', 'Balanced thinking for most tasks.'),
  level('high', 'High', 'Thinks longer before acting.'),
]

export class PiHarness implements HarnessAdapter {
  public readonly id = 'pi'
  public readonly supports = { steer: true, approvals: false, resume: true }

  private readonly installer: Installer
  /** pi keeps its sessions here, so a resume token (a session file) survives restarts */
  private readonly sessionDir: string
  private models: { at: number; list: ModelInfo[] } | null = null

  public constructor(installer: Installer, sessionDir: string) {
    this.installer = installer
    this.sessionDir = sessionDir
  }

  public async probe(env: Record<string, string>): Promise<HarnessInfo> {
    const installed = this.installer.has('pi')
    if (!installed) void this.installer.command('pi', PACKAGE).catch((error) => console.warn(`Couldn’t install pi: ${error.message}`))
    const models = installed ? await this.listModels(env) : []
    // pi lists only models it has credentials for
    return { id: 'pi', installed, authed: models.length > 0, models, supports: this.supports }
  }

  public start(options: StartOptions): HarnessSession {
    mkdirSync(this.sessionDir, { recursive: true })
    // pi writes its sessions here, as the thread user when there is one
    giveToThreadUser(this.sessionDir)
    return new PiSession(this.installer.command('pi', PACKAGE), this.sessionDir, options)
  }

  private async listModels(env: Record<string, string>): Promise<ModelInfo[]> {
    if (this.models && Date.now() - this.models.at < MODELS_TTL_MS) return this.models.list
    const process = new JsonlProcess([...await this.installer.command('pi', PACKAGE), '--mode', 'rpc', '--no-session'], { cwd: agentHome(), env: { ...globalThis.process.env, ...env } })
    try {
      const response = await command(process, { type: 'get_available_models' })
      const list = response.success && response.command === 'get_available_models' ? response.data.models.map(toModelInfo) : []
      this.models = { at: Date.now(), list }
      return list
    } catch {
      return []
    } finally {
      process.kill()
    }
  }
}

class PiSession implements HarnessSession {
  public readonly events = new AsyncQueue<HarnessEvent>()
  public resumeToken: string | undefined

  private readonly process: Promise<JsonlProcess>
  /** What ends it, however far it has come: `process` is only there once pi has answered */
  private readonly closing = new AbortController()
  private streaming = false
  /** It has a prompt it hasn't finished with, whether or not it has said it's streaming */
  private busy = false
  private interrupting = false
  /**
   * pi's messages carry no ids, so items are named by message number and content index, within this
   * session of ours: the count starts over when pi is started again, and the thread keeps every item by its id
   */
  private readonly run = crypto.randomUUID().slice(0, 8)
  private messageCount = 0
  /** The last message on its way to pi, which the next waits for: of two prompts at once, pi refuses the second */
  private sending: Promise<void> = Promise.resolve()
  /** Running tools: their started item, and how much of their output has been streamed */
  private readonly tools = new Map<string, { item: Item; sent: number }>()

  public constructor(argv: Promise<string[]>, sessionDir: string, { cwd, model, effort, resume, env, context, titleOnly, skills }: StartOptions) {
    this.resumeToken = resume
    this.process = argv.then(async (argv) => {
      const process = new JsonlProcess([
        ...argv, '--mode', 'rpc',
        ...(titleOnly ? ['--no-session', '--no-tools', '--no-extensions'] : ['--session-dir', sessionDir]),
        ...(resume ? ['--session', resume] : []),
        ...(model ? ['--model', model] : []),
        ...(effort ? ['--thinking', effort] : []),
        ...(context ? ['--append-system-prompt', context] : []),
        ...(skills ? ['--skill', join(skills, 'skills')] : []),
      ], { cwd, env: { ...globalThis.process.env, ...env } })
      endWith(this.closing.signal, () => process.kill())
      process.onmessage = (message) => this.receive(message as AgentSessionEvent | RpcResponse)
      void process.exited.then(() => this.events.end())

      const state = await command(process, { type: 'get_state' })
      if (state.success && state.command === 'get_state') this.resumeToken = state.data.sessionFile
      return process
    })
    this.process.catch((error: Error) => {
      this.close()
      this.events.push({ type: 'turn.ended', status: 'failed', error: `Couldn’t start pi: ${error.message}` })
      this.events.end()
    })
  }

  public send(input: UserInput[]): void {
    const message = input.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n\n')
    const images = input.flatMap((part) => (part.type === 'image' ? [{ type: 'image' as const, data: part.data, mimeType: part.mimeType }] : []))
    const steer = { type: 'steer', message, images } as const
    this.sending = this.sending.then(async () => {
      const process = await this.process
      if (this.streaming) return void await command(process, steer)
      // pi may have the last message, and be about to start on it, before it says so: then this one steers too
      const { busy } = this
      this.busy = true
      const response = await command(process, { type: 'prompt', message, images, streamingBehavior: 'steer' })
      if (response.success) return
      // A pi from before it could be told that refuses instead
      if (busy) return void await command(process, steer)
      // Refused before it started (no model set up, say): there will be no agent_end, so end the turn here
      this.busy = false
      this.events.push({ type: 'turn.ended', status: 'failed', error: response.error })
    }).catch(() => {
      // It couldn't start, or has exited: its events have ended, and say so
    })
  }

  public async interrupt(): Promise<void> {
    this.interrupting = true
    ;(await this.process).send({ type: 'abort' })
  }

  public respond(_approvalId: string, _decision: Decision): void {
    // pi never asks
  }

  public close(): void {
    this.closing.abort()
  }

  private receive(event: AgentSessionEvent | RpcResponse): void {
    switch (event.type) {
      case 'agent_start':
        this.streaming = true
        return this.events.push({ type: 'thread.activity', activity: 'requesting' })
      case 'agent_end':
        this.streaming = false
        this.busy = false
        this.events.push(this.turnEnded(event.messages))
        this.interrupting = false
        return
      case 'message_start':
        if (event.message.role !== 'assistant') return
        this.messageCount++
        return this.events.push({ type: 'thread.activity', activity: 'thinking' })
      case 'message_update':
        return this.fromStream(event.assistantMessageEvent)
      case 'tool_execution_start': {
        const item = toolItem(event.toolCallId, event.toolName, event.args)
        this.tools.set(event.toolCallId, { item, sent: 0 })
        this.events.push({ type: 'thread.activity', activity: 'running_tool' })
        return this.events.push({ type: 'item.started', item })
      }
      case 'tool_execution_update': {
        // pi sends the output so far; the stream wants only what's new
        const tool = this.tools.get(event.toolCallId)
        const output = resultText(event.partialResult)
        if (!tool || output.length <= tool.sent) return
        this.events.push({ type: 'item.delta', itemId: event.toolCallId, field: 'output', chunk: output.slice(tool.sent) })
        tool.sent = output.length
        return
      }
      case 'tool_execution_end': {
        const item = this.tools.get(event.toolCallId)?.item ?? toolItem(event.toolCallId, event.toolName, undefined)
        this.tools.delete(event.toolCallId)
        this.events.push({ type: 'item.completed', item: withResult(item, resultText(event.result), event.isError) })
        if (event.isError) return
        // An image file it read is shown from the file; images a tool sent back come with the result
        const { name, args } = item.raw as { name: string; args?: Record<string, unknown> }
        const path = name === 'read' ? String(args?.path ?? '') : ''
        const images: Item[] = path && isImagePath(path)
          ? [{ id: `${item.id}:image`, status: 'completed', kind: 'image', source: 'viewed', path }]
          : imagesIn((event.result as { content?: unknown } | undefined)?.content, item.id, name)
        for (const image of images) this.events.push({ type: 'item.completed', item: image })
        return
      }
    }
  }

  private fromStream(event: AssistantEvent): void {
    const id = 'contentIndex' in event ? `${this.run}:${this.messageCount}:${event.contentIndex}` : ''
    switch (event.type) {
      case 'text_start':
      case 'thinking_start':
        return this.events.push({ type: 'item.started', item: textItem(id, event.type === 'text_start' ? 'text' : 'thinking', '', 'in_progress') })
      case 'text_delta':
      case 'thinking_delta':
        return this.events.push({ type: 'item.delta', itemId: id, field: 'text', chunk: event.delta })
      case 'text_end':
      case 'thinking_end':
        return this.events.push({ type: 'item.completed', item: textItem(id, event.type === 'text_end' ? 'text' : 'thinking', event.content, 'completed') })
    }
  }

  private turnEnded(messages: AgentMessage[]): HarnessEvent {
    const replies = messages.flatMap((message) => (message.role === 'assistant' ? [message] : []))
    const usage = replies.reduce<Usage>((sum, reply) => {
      const used: ModelUsage = {
        inputTokens: reply.usage.input, outputTokens: reply.usage.output,
        cacheReadTokens: reply.usage.cacheRead ?? 0, cacheWriteTokens: reply.usage.cacheWrite ?? 0,
        costUsd: reply.usage.cost.total,
      }
      return addUsage(sum, reply.model ? { ...used, models: { [reply.model]: used } } : used)
    }, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 })
    const last = replies.at(-1)
    if (this.interrupting || last?.stopReason === 'aborted') return { type: 'turn.ended', status: 'interrupted', usage }
    if (last?.stopReason === 'error') return { type: 'turn.ended', status: 'failed', usage, error: last.errorMessage }
    return { type: 'turn.ended', status: 'completed', usage }
  }
}

/** Send a command and wait for its response */
function command(process: JsonlProcess, request: RpcCommand): Promise<RpcResponse> {
  const id = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const previous = process.onmessage
    process.onmessage = (message) => {
      const response = message as RpcResponse
      if (response.type === 'response' && response.id === id) {
        process.onmessage = previous
        resolve(response)
      } else {
        previous(message)
      }
    }
    void process.exited.then((stderr) => reject(new Error(stderr || 'pi exited')))
    process.send({ ...request, id })
  })
}

function toModelInfo(model: PiModel): ModelInfo {
  const efforts = model.reasoning ? THINKING : THINKING.slice(0, 1)
  return { id: `${model.provider}/${model.id}`, label: model.name, efforts, defaultEffort: model.reasoning ? 'medium' : 'off' }
}

const textItem = (id: string, kind: 'text' | 'thinking', text: string, status: Item['status']): Item =>
  kind === 'text' ? { id, status, kind: 'assistant_message', text } : { id, status, kind: 'reasoning', text }

/** pi's tools, mapped onto the normalized kinds */
function toolItem(id: string, name: string, args: Record<string, any> | undefined): Item {
  const base = { id, status: 'in_progress', raw: { name, args } } as const
  switch (name) {
    case 'bash': return { ...base, kind: 'command', command: String(args?.command ?? '') }
    case 'write': return { ...base, kind: 'file_change', changes: [{ path: String(args?.path ?? ''), op: 'add' }] }
    case 'edit': return { ...base, kind: 'file_change', changes: [{ path: String(args?.path ?? ''), op: 'modify' }] }
    default: return { ...base, kind: 'tool_call', name, input: args }
  }
}

function withResult(item: Item, output: string, isError: boolean): Item {
  const status = isError ? 'failed' : 'completed'
  switch (item.kind) {
    case 'command': return { ...item, status, output }
    case 'tool_call': return { ...item, status, output, isError }
    default: return { ...item, status }
  }
}

function resultText(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] } | undefined)?.content ?? []
  return content.map((part) => (part.type === 'text' ? part.text : `[${part.type}]`)).join('\n')
}
