import type { Channel } from './transport'

/*
 * JSON-RPC 2.0 over a channel. An API is described once as a type (method → function signature),
 * and both the client and the server's handlers are checked against it.
 */

/** `any` here lets every concrete signature fit, whatever its parameter type */
export type Methods = Record<string, (params: any) => unknown>

type Params<A extends Methods, M extends keyof A> = Parameters<A[M]>
type Result<A extends Methods, M extends keyof A> = Awaited<ReturnType<A[M]>>

/** Server-side implementations of an API. `caller` is whoever is on the other end */
export type Handlers<A extends Methods, Caller> = {
  [M in keyof A]: (params: Params<A, M>[0], caller: Caller) => Result<A, M> | Promise<Result<A, M>>
}

type Request = { jsonrpc: '2.0'; id: number; method: string; params?: unknown }
type Response = { jsonrpc: '2.0'; id: number } & ({ result: unknown } | { error: { code: number; message: string } })

export class RpcError extends Error {
  public readonly code: number

  public constructor(code: number, message: string) {
    super(message)
    this.code = code
  }

  static forbidden = (message = 'Not allowed') => new RpcError(-32001, message)
  static notFound = (message: string) => new RpcError(-32004, message)
  static invalid = (message: string) => new RpcError(-32602, message)
  /** The call never got where it was going (a thread's container that can't be reached): nothing happened, so it's safe to try again */
  static unreachable = (message: string) => new RpcError(RpcError.UNREACHABLE, message)
  static readonly UNREACHABLE = -32010
  /** The other end has no such method: a peer from before it */
  static readonly METHOD_NOT_FOUND = -32601
}

const METHOD_NOT_FOUND = RpcError.METHOD_NOT_FOUND
const INTERNAL_ERROR = -32603

/** Calls an API on the other end of a channel */
export class RpcClient<A extends Methods> {
  private readonly channel: Channel
  private readonly pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>()
  private retired = false
  private nextId = 1

  public constructor(channel: Channel) {
    this.channel = channel
    channel.onmessage = (data) => this.settle(JSON.parse(String(data)) as Response)
    void channel.closed.then(() => {
      for (const { reject } of this.pending.values()) reject(new Error('Connection closed'))
      this.pending.clear()
    })
  }

  public get closed(): Promise<void> {
    return this.channel.closed
  }

  public async call<M extends keyof A & string>(method: M, ...params: Params<A, M>): Promise<Result<A, M>> {
    const id = this.nextId++
    const request: Request = { jsonrpc: '2.0', id, method, params: params[0] }
    const response = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject }))
    // The channel can close while the request waits to go out (sends queue): the reply then fails
    // before it's returned, and is only the caller's to handle once it is
    response.catch(() => {})
    try {
      await this.channel.send(JSON.stringify(request))
    } catch (error) {
      this.pending.delete(id)
      throw error
    }
    return response as Promise<Result<A, M>>
  }

  public close(): void {
    this.channel.close()
  }

  /** Close once the calls under way have been answered: something else takes the next ones */
  public retire(): void {
    this.retired = true
    if (!this.pending.size) this.close()
  }

  private settle(response: Response): void {
    const call = this.pending.get(response.id)
    if (!call) return
    this.pending.delete(response.id)
    if ('error' in response) call.reject(new RpcError(response.error.code, response.error.message))
    else call.resolve(response.result)
    if (this.retired && !this.pending.size) this.close()
  }
}

/** Serve an API on a channel until it closes */
export function serveRpc<A extends Methods, Caller>(channel: Channel, handlers: Handlers<A, Caller>, caller: Caller): void {
  channel.onmessage = async (data) => {
    const { id, method, params } = JSON.parse(String(data)) as Request
    const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined
    let response: Response
    try {
      if (!handler) throw new RpcError(METHOD_NOT_FOUND, `Unknown method ${method}`)
      response = { jsonrpc: '2.0', id, result: (await handler(params, caller)) ?? null }
    } catch (error) {
      const code = error instanceof RpcError ? error.code : INTERNAL_ERROR
      response = { jsonrpc: '2.0', id, error: { code, message: error instanceof Error ? error.message : String(error) } }
    }
    // A reply that can't be sent (the channel closed, say) is a failed call, not a crashed server: say so if we still can
    await channel.send(JSON.stringify(response)).catch((error: unknown) => {
      if ('error' in response) return
      const message = `Couldn’t send the reply: ${error instanceof Error ? error.message : String(error)}`
      return channel.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: INTERNAL_ERROR, message } })).catch(() => {})
    })
  }
}
