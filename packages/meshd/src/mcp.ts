import { fillIn, forFolder, forHarness, MCP_SERVER_NAME, type HarnessId, type Item, type McpServer, type McpTransport } from '@patisserie/core'

/*
 * The vault's MCP servers (see McpServer in @patisserie/core), as a harness is started with them: those
 * for its thread's folder and for that harness, with the secrets they name put in. Each adapter hands
 * them over its own way, through the harness's stdin rather than its arguments or a config file, so
 * the tokens in them don't turn up in a process list or on disk.
 *
 * As with secrets, that's no boundary: an MCP server started here runs as the agent does.
 */

/** An MCP server ready to use: its values are the real ones */
export type ReadyMcpServer = { name: string; transport: McpTransport }

export type McpSelection = {
  servers: ReadyMcpServer[]
  /** Those left out, as nothing was found for some name they refer to */
  incomplete: { name: string; missing: string[] }[]
}

export type McpQuery = {
  harness: HarnessId
  /** The thread's folder; undefined for one with none of the user's (`scratch`) */
  folder: string | undefined
  /** Pick by folder. Not in a server's container: its server did, by the folder on the server */
  scoped: boolean
  /** What a name stands for: a secret of the thread's, or a variable of its agent's */
  lookUp: (name: string) => string | undefined
}

/** The MCP servers a thread's harness is started with */
export function mcpServersFor(servers: McpServer[], { harness, folder, scoped, lookUp }: McpQuery): McpSelection {
  const selection: McpSelection = { servers: [], incomplete: [] }
  for (const { name, transport } of forHarness(scoped ? forFolder(servers, folder) : servers, harness)) {
    if (!MCP_SERVER_NAME.test(name)) continue
    const filled = fillIn(transport, lookUp)
    if (filled.missing.length > 0) selection.incomplete.push({ name, missing: filled.missing })
    else selection.servers.push({ name, transport: filled.transport })
  }
  return selection
}

/** What the agent is told of the servers it should have had */
export const incompleteContext = (incomplete: McpSelection['incomplete']): string => incomplete.length === 0 ? '' : [
  'These MCP servers the user set up for you couldn’t be started, as a secret they need isn’t there. If you need one, tell the user which secret to add in Settings → Credentials:',
  ...incomplete.map(({ name, missing }) => `- ${name}: ${missing.join(', ')}`),
].join('\n')

/** Shown in the conversation when an MCP server isn't there for the agent */
export const mcpNotice = (name: string, why: string): Item => ({
  id: crypto.randomUUID(), kind: 'notice', level: 'warn', status: 'completed',
  text: `The MCP server ${name} isn’t available: ${why}`,
})
