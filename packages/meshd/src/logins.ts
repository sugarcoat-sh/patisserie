import { RpcError, type HarnessId, type HarnessLogin } from '@patisserie/core'

import type { HarnessAdapter, LoginFlow } from './harness/harness'

/** Long enough to sign in, short enough that an abandoned sign-in doesn't linger */
const LOGIN_TTL_MS = 15 * 60_000

/** Harness sign-ins under way, run here on behalf of an admin's app */
export class Logins {
  private readonly harnesses: HarnessAdapter[]
  private readonly pending = new Map<string, { flow: LoginFlow; expiry: ReturnType<typeof setTimeout> }>()

  public constructor(harnesses: HarnessAdapter[]) {
    this.harnesses = harnesses
  }

  /** `purpose` `limits`: a sign-in this node keeps to read the plan's usage, rather than credentials for the vault */
  public async start(harness: HarnessId, purpose?: 'limits'): Promise<HarnessLogin> {
    const adapter = this.harnesses.find((candidate) => candidate.id === harness)
    const login = purpose === 'limits' ? adapter?.limitsLogin?.bind(adapter) : adapter?.login?.bind(adapter)
    if (!login) throw RpcError.notFound(`${harness} can’t be signed in ${purpose === 'limits' ? 'to read its usage ' : ''}from the app on this node`)
    const flow = await login()
    const loginId = crypto.randomUUID()
    this.pending.set(loginId, { flow, expiry: setTimeout(() => this.cancel(loginId), LOGIN_TTL_MS) })
    return { loginId, url: flow.url, userCode: flow.userCode }
  }

  /** One go per sign-in: a refused code needs a fresh start */
  public async finish(loginId: string, code?: string): Promise<{ env: Record<string, string> }> {
    const flow = this.take(loginId)
    if (!flow) throw RpcError.notFound('That sign-in has expired. Start again.')
    return { env: await flow.finish(code) }
  }

  public cancel(loginId: string): void {
    this.take(loginId)?.cancel()
  }

  private take(loginId: string): LoginFlow | undefined {
    const pending = this.pending.get(loginId)
    if (!pending) return undefined
    clearTimeout(pending.expiry)
    this.pending.delete(loginId)
    return pending.flow
  }
}
