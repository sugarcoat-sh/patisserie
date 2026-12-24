import type { HarnessId } from './mesh'

/*
 * MCP servers: tools agents get beyond their harness's own. Set up once, in the vault, and handed to
 * each harness its own way as it starts (see meshd's src/mcp.ts), so nothing is written into anyone's
 * config files, and a server set up in the app works the same in a container and on the machine itself.
 */

/** How an MCP server is reached: a program run beside the agent, or an address (MCP's "streamable HTTP") */
export type McpTransport =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { type: 'http'; url: string; headers?: Record<string, string> }

/**
 * An MCP server, as the vault keeps it. Its values may name secrets (`${NAME}`, see fillIn): the node a
 * thread runs on puts them in as it starts the harness, from the secrets that thread gets
 */
export type McpServer = {
  /** What agents see its tools under: letters, digits, `_` and `-` */
  name: string
  transport: McpTransport
  /** The folders (on the server) whose threads get it, as for Secret. Absent: every thread */
  folders?: string[]
  /** The harnesses that get it. Absent: every one that takes MCP servers */
  harnesses?: HarnessId[]
  /** Kept, but given to no thread */
  disabled?: boolean
}

export const MCP_SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/** The harnesses that can be given MCP servers. pi has no support for them */
export const MCP_HARNESSES: readonly HarnessId[] = ['claude', 'codex', 'antigravity']

/** Of things limited to harnesses, or switched off, those `harness` gets */
export const forHarness = <T extends { harnesses?: HarnessId[]; disabled?: boolean }>(items: T[], harness: HarnessId): T[] =>
  items.filter((item) => !item.disabled && (!item.harnesses?.length || item.harnesses.includes(harness)))

/** `${NAME}`, or `${NAME:-what to use without it}`, as MCP config files have it */
const REFERENCE = /\$\{([A-Za-z0-9_][A-Za-z0-9_.-]{0,63}?)(?::-([^}]*))?\}/g

/** The text of every value of a server that may name secrets */
const values = (transport: McpTransport): string[] => transport.type === 'stdio'
  ? [transport.command, ...transport.args ?? [], ...Object.values(transport.env ?? {})]
  : [transport.url, ...Object.values(transport.headers ?? {})]

/** The names a server's values refer to and can't do without */
export const mcpReferences = (transport: McpTransport): string[] =>
  [...new Set(values(transport).flatMap((value) => [...value.matchAll(REFERENCE)].flatMap(([, name, fallback]) => (fallback === undefined ? [name!] : []))))]

/** A server's transport with what it refers to put in, and the names nothing was found for */
export function fillIn(transport: McpTransport, lookUp: (name: string) => string | undefined): { transport: McpTransport; missing: string[] } {
  const missing = new Set<string>()
  const fill = (text: string) => text.replace(REFERENCE, (_, name: string, fallback: string | undefined) => {
    const value = lookUp(name) ?? fallback
    if (value === undefined) missing.add(name)
    return value ?? ''
  })
  const fillAll = (record: Record<string, string>) => Object.fromEntries(Object.entries(record).map(([key, value]) => [key, fill(value)]))
  const filled: McpTransport = transport.type === 'stdio'
    ? { type: 'stdio', command: fill(transport.command), ...(transport.args ? { args: transport.args.map(fill) } : {}), ...(transport.env ? { env: fillAll(transport.env) } : {}) }
    : { type: 'http', url: fill(transport.url), ...(transport.headers ? { headers: fillAll(transport.headers) } : {}) }
  return { transport: filled, missing: [...missing] }
}
