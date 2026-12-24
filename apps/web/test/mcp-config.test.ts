import { expect, test } from 'vitest'

import { formatPairs, joinCommand, looksSecret, parseMcpConfig, parsePairs, splitCommand } from '@/lib/mcp-config'

/* MCP servers as they're typed and pasted into Settings */

test('a command line is split as a shell would, and put back together', () => {
  expect(splitCommand('npx -y  @scope/server "/a folder" --x=\'1 2\' a\\ b ""')).toEqual(['npx', '-y', '@scope/server', '/a folder', '--x=1 2', 'a b', ''])
  for (const words of [['a', 'b c', "it's", '', '"q"', 'back\\slash', '${TOKEN}']]) expect(splitCommand(joinCommand(words))).toEqual(words)
})

test('variables and headers are read a line each', () => {
  expect(parsePairs('A=1\n\n B = x=y ', '=')).toEqual({ pairs: { A: '1', B: 'x=y' } })
  expect(parsePairs('Authorization: Bearer a:b', ':')).toEqual({ pairs: { Authorization: 'Bearer a:b' } })
  expect(parsePairs('A=1\nnope', '=').bad).toBe('nope')
  expect(parsePairs(formatPairs({ A: '1', B: '' }, ':'), ':').pairs).toEqual({ A: '1', B: '' })
})

test('other apps’ config is taken as their servers’ instructions give it', () => {
  const local = { command: 'npx', args: ['-y', 'x'], env: { PORT: 1 } }
  const files = { name: 'files', transport: { type: 'stdio', command: 'npx', args: ['-y', 'x'], env: { PORT: '1' } } }
  expect(parseMcpConfig(JSON.stringify({ mcpServers: { files: local } }))).toEqual([files])
  expect(parseMcpConfig(JSON.stringify({ servers: { files: { type: 'stdio', ...local } } }))).toEqual([files])
  expect(parseMcpConfig(`"files": ${JSON.stringify(local)},`)).toEqual([files])
  expect(parseMcpConfig('{"my docs.v2": {"serverUrl": "https://x", "headers": {"A": "b"}}}')).toEqual([{ name: 'my-docs-v2', transport: { type: 'http', url: 'https://x', headers: { A: 'b' } } }])
  for (const bad of ['nope', '{}', '{"command": "npx"}', '{"a": {"type": "sse", "url": "https://x"}}', '{"a": {}}', '{"é": {"command": "x"}}']) expect(() => parseMcpConfig(bad), bad).toThrow()
})

test('a pasted token is noticed, and a named secret isn’t', () => {
  expect(looksSecret('GITHUB_TOKEN', 'ghp_0123456789')).toBe(true)
  expect(looksSecret('Authorization', 'Bearer ${GITHUB_TOKEN}')).toBe(false)
  expect(looksSecret('PORT', '8080808080808080')).toBe(false)
})
