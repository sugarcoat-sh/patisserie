import type { UpdateStatus } from '@patisserie/core'

/**
 * A node that updates itself (the orchestrator's image, run by its launcher): meshd serves it over
 * RPC and says it can (the `update` capability). What it updates and how is the orchestrator's
 */
export interface Updater {
  status(): UpdateStatus
  check(): Promise<UpdateStatus>
  apply(): Promise<UpdateStatus>
  configure(auto: boolean): Promise<UpdateStatus>
  /** Start looking for releases by itself. `busy`: would restarting now cut a thread here short? */
  start(busy: () => boolean): void
  stop(): void
}
