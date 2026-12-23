/** A connection between two machines, by their names */
export type Tie = readonly [string, string]

/**
 * The way a message goes from one machine to another over the connections there are: straight there, or
 * through as few others as it can, as Patisserie routes them. Undefined when there's no way
 */
export function route(from: string, to: string, ties: readonly Tie[]): string[] | undefined {
  const ways: string[][] = [[from]]
  const reached = new Set([from])
  for (const way of ways) {
    const last = way.at(-1)!
    if (last === to) return way
    for (const [a, b] of ties) {
      const next = a === last ? b : b === last ? a : undefined
      if (next === undefined || reached.has(next)) continue
      reached.add(next)
      ways.push([...way, next])
    }
  }
  return undefined
}
