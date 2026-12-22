import type { UpdateStatus } from '@patisserie/core'

/**
 * A node that updates itself (the orchestrator's image, run by its launcher): meshd serves it over
 * RPC and says it can (the `update` capability). What it updates and how is the orchestrator's
 */
/** What restarting would cut short: a turn, or only what an agent left running in the background (a monitor, say) */
export type Busy = 'turn' | 'background' | undefined

export interface Updater {
  status(): UpdateStatus
  check(): Promise<UpdateStatus>
  apply(): Promise<UpdateStatus>
  configure(auto: boolean): Promise<UpdateStatus>
  /** Start looking for releases by itself. `busy`: would restarting now cut a thread here short? */
  start(busy: () => Busy): void
  stop(): void
}
