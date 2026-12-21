import type { ModelInfo } from '@patisserie/core'

/** How long a list is kept before asking again */
const FRESH_MS = 5 * 60_000
/** How long after failing to ask again, so a harness that can't start isn't started for every caller */
const RETRY_MS = 30_000
/**
 * The longest a caller waits when there's no list for its account yet. The app asks for a node's
 * info once after changing its credentials, so it's worth a moment; but it takes a node that doesn't
 * answer within a few seconds for a dead one, so no more than that
 */
const FIRST_WAIT_MS = 2_000

/** What a list depends on: whose it is, and the copy of the harness that gives it */
type Source = { account: string; copy: string }

const same = (a: Source | null, b: Source): boolean => a?.account === b.account && a.copy === b.copy

/**
 * The models a harness lists, when asking it means starting it, which can be slow or fail. The last
 * list it gave is answered at once, however old, and refreshed in the background, so a node's info
 * doesn't depend on the harness. Another account's list is never answered; one from an older copy of
 * the harness is, until the newer copy has answered
 */
export class ModelList {
  private readonly ask: (source: Source, env: Record<string, string>) => Promise<ModelInfo[]>
  private known: Source & { at: number; list: ModelInfo[] } | null = null
  private asking: Source & { at: number; done: Promise<void> } | null = null
  private failed: Source & { at: number } | null = null

  public constructor(ask: (source: Source, env: Record<string, string>) => Promise<ModelInfo[]>) {
    this.ask = ask
  }

  /** The list, or undefined when the harness hasn't given one for this account. Never rejects */
  public async get({ account, copy }: Source, env: Record<string, string>): Promise<ModelInfo[] | undefined> {
    const source = { account, copy }
    const known = this.listFor(account)
    if (known && same(known, source) && Date.now() - known.at < FRESH_MS) return known.list
    const failedLately = same(this.failed, source) && Date.now() - this.failed!.at < RETRY_MS
    if (!failedLately && !same(this.asking, source)) this.refresh(source, env)
    if (known) return known.list
    if (same(this.asking, source)) await this.settled(this.asking!)
    return this.listFor(account)?.list
  }

  private listFor(account: string): ModelList['known'] {
    return this.known?.account === account ? this.known : null
  }

  /** Ask in the background. An answer for a source asked about no longer (the account changed meanwhile) is dropped */
  private refresh(source: Source, env: Record<string, string>): void {
    const run = async (): Promise<void> => {
      try {
        const list = await this.ask(source, env)
        if (this.asking !== asking) return
        this.known = { ...source, at: Date.now(), list }
        this.failed = null
      } catch (error) {
        console.warn(`Couldn’t list the harness’s models: ${(error as Error).message}`)
        if (this.asking === asking) this.failed = { ...source, at: Date.now() }
      } finally {
        if (this.asking === asking) this.asking = null
      }
    }
    const asking: NonNullable<ModelList['asking']> = { ...source, at: Date.now(), done: Promise.resolve() }
    this.asking = asking
    asking.done = run()
  }

  /** Until it's answered, or it has had its moment: counted from when it was asked, so later callers don't wait again */
  private async settled({ at, done }: NonNullable<ModelList['asking']>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, at + FIRST_WAIT_MS - Date.now()))
    })
    await Promise.race([done, waited])
    clearTimeout(timer)
  }
}
