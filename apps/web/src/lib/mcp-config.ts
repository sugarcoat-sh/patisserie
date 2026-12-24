import { MCP_SERVER_NAME, type McpServer, type McpTransport } from '@patisserie/core'

/*
 * MCP servers as people have them: a command line, `NAME=value` lines, or the JSON a server's own
 * instructions give for some other app's config file
 */

/** A command line's words, as a shell splits them: quotes keep a word together, a backslash takes the next character as it is */
export function splitCommand(line: string): string[] {
  const words: string[] = []
  let word: string | undefined
  let quote = ''
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!
    if (quote) {
      if (char === quote) quote = ''
      else if (char === '\\' && quote === '"' && /["\\]/.test(line[index + 1] ?? '')) word += line[++index]!
      else word += char
    } else if (char === '"' || char === "'") {
      quote = char
      word ??= ''
    } else if (char === '\\' && index + 1 < line.length) word = (word ?? '') + line[++index]!
    else if (/\s/.test(char)) {
      if (word !== undefined) words.push(word)
      word = undefined
    } else word = (word ?? '') + char
  }
  if (word !== undefined) words.push(word)
  return words
}

/** Words as a command line `splitCommand` gives back */
export const joinCommand = (words: string[]): string =>
  words.map((word) => (word && !/[\s"'\\]/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`)).join(' ')

/** `NAME=value` (or `Name: value`, for headers) lines. `bad`: the first that isn't one */
export function parsePairs(text: string, separator: '=' | ':'): { pairs: Record<string, string>; bad?: string } {
  const pairs: Record<string, string> = {}
  for (const line of text.split('\n').map((each) => each.trim()).filter(Boolean)) {
    const at = line.indexOf(separator)
    const name = line.slice(0, at).trim()
    if (at < 1 || !/^[A-Za-z0-9_.-]+$/.test(name)) return { pairs, bad: line }
    pairs[name] = line.slice(at + 1).trim()
  }
  return { pairs }
}

export const formatPairs = (pairs: Record<string, string> | undefined, separator: '=' | ':'): string =>
  Object.entries(pairs ?? {}).map(([name, value]) => `${name}${separator}${separator === ':' ? ' ' : ''}${value}`).join('\n')

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const texts = (value: unknown): Record<string, string> | undefined => {
  const entries = isRecord(value) ? Object.entries(value).filter(([, each]) => ['string', 'number', 'boolean'].includes(typeof each)) : []
  return entries.length ? Object.fromEntries(entries.map(([name, each]) => [name, String(each)])) : undefined
}

function transportOf(config: Record<string, unknown>): McpTransport | { problem: string } {
  if (config.type === 'sse') return { problem: 'uses SSE, MCP’s older way of connecting, which not every agent takes. See if it has a “streamable HTTP” address' }
  const url = config.url ?? config.serverUrl ?? config.httpUrl
  if (typeof url === 'string') {
    const headers = texts(config.headers ?? config.http_headers)
    return { type: 'http', url, ...(headers ? { headers } : {}) }
  }
  if (typeof config.command === 'string') {
    const args = Array.isArray(config.args) ? config.args.map(String) : []
    const env = texts(config.env)
    return { type: 'stdio', command: config.command, ...(args.length ? { args } : {}), ...(env ? { env } : {}) }
  }
  return { problem: 'has neither a command nor a url' }
}

/**
 * The servers in some app's MCP config: `{ "mcpServers": { name: … } }` (Claude, Cursor, …), VS Code's
 * `servers`, or just the servers by name. Throws, saying why, when there are none to take
 */
export function parseMcpConfig(text: string): McpServer[] {
  let config: unknown
  try {
    // Instructions often show only what goes inside the braces
    const trimmed = text.trim().replace(/,$/, '')
    config = JSON.parse(trimmed.startsWith('{') ? trimmed : `{${trimmed}}`)
  } catch {
    throw new Error('That isn’t JSON. Paste the server’s config as its instructions give it')
  }
  const servers = isRecord(config) ? config.mcpServers ?? config.servers ?? config : undefined
  if (!isRecord(servers) || Object.keys(servers).length === 0) throw new Error('There are no servers in that')
  if ('command' in servers || 'url' in servers) throw new Error('That’s one server without its name: put it in as "name": { … }')
  return Object.entries(servers).map(([given, server]) => {
    const transport = isRecord(server) ? transportOf(server) : { problem: 'isn’t a server' }
    if ('problem' in transport) throw new Error(`${given} ${transport.problem}`)
    const name = given.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 64)
    if (!MCP_SERVER_NAME.test(name)) throw new Error(`“${given}” can’t be a server’s name`)
    return { name, transport }
  })
}

/** A value that looks like a token someone pasted, which is better kept as a secret and named here */
export const looksSecret = (name: string, value: string): boolean =>
  !value.includes('${') && value.length >= 12 && /token|secret|key|password|authorization|credential/i.test(name)
