/** A push-based async iterable: producers push, one consumer iterates, and `end()` lets it finish */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = []
  private wake: (() => void) | null = null
  private ended = false

  public push(item: T): void {
    this.items.push(item)
    this.wake?.()
  }

  public end(): void {
    this.ended = true
    this.wake?.()
  }

  public async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.items.length > 0) yield this.items.shift()!
      else if (this.ended) return
      else await new Promise<void>((resolve) => (this.wake = resolve))
    }
  }
}
