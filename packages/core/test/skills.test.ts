import { expect, test } from 'vitest'

import { fillIn, forHarness, generateKeypair, mcpReferences, openSkill, readSkill, sealSkill, skillFilePath, skillFilter, skillHash, skillHeader, type McpTransport } from '../src'

/* What skills and MCP servers are, wherever they're read: in the app as they're added, and on nodes */

test('SKILL.md’s name and description are read however the YAML writes them', () => {
  const header = (yaml: string) => skillHeader(`---\n${yaml}\n---\n# Body\nname: not this`)
  expect(header('name: a-skill\ndescription: Does it: well')).toEqual({ name: 'a-skill', description: 'Does it: well' })
  expect(header('name: "a"\ndescription: \'It\'\'s fine\'\nlicense: MIT')).toEqual({ name: 'a', description: 'It’s fine'.replace('’', "'") })
  expect(header('name: a\ndescription: >-\n  Over two\n  lines.\n\n  And a paragraph.\nmetadata:\n  name: inner')).toEqual({ name: 'a', description: 'Over two lines.\nAnd a paragraph.' })
  expect(header('name: a\ndescription: |\n  One\n  Two')).toEqual({ name: 'a', description: 'One\nTwo' })
  expect(header('name: a # why\ndescription: goes on\n  here')).toEqual({ name: 'a', description: 'goes on here' })
  expect(skillHeader('---\r\nname: a\r\ndescription: b\r\n---\r\n')).toEqual({ name: 'a', description: 'b' })
  expect(skillHeader('# No header')).toEqual({})
  expect(skillHeader('---\nname: never ends')).toEqual({})
})

test('what can’t be a skill says why', () => {
  const main = (name: string, description = 'What it does') => ({ path: 'SKILL.md', content: `---\nname: ${name}\ndescription: ${description}\n---\n` })
  expect(readSkill([main('pdf-forms'), { path: 'scripts/run.sh', content: '' }])).toEqual({ name: 'pdf-forms', description: 'What it does' })
  for (const files of [[], [main('Bad Name')], [main('../up')], [main('a', '')], [main('a'), { path: '../x', content: '' }], [main('a'), main('a')]]) {
    expect(readSkill(files)).toHaveProperty('problem')
  }
  for (const path of ['', '/etc/passwd', 'a/../b', '.git/hooks/x', 'a//b', 'a\\b']) expect(skillFilePath(path), path).toBeUndefined()
})

test('a skill’s files come back out of its records, whoever wrote them and in any order, and not with parts missing', () => {
  const packed = new Uint8Array(60_000).map((_, index) => (index * 31) % 251)
  const { events, ...stored } = sealSkill(packed, generateKeypair())
  expect(stored.parts).toBe(3)
  expect(openSkill(stored, [...events].reverse())).toEqual(packed)
  expect(openSkill(stored, events.slice(1))).toBeUndefined()
  expect(openSkill({ ...stored, key: 'ab'.repeat(32) }, events)).toBeUndefined()
  // Small enough for the strictest relays, and nothing says whose they are, so nodes don't fetch them
  for (const event of events) {
    expect(JSON.stringify(event).length).toBeLessThan(64_000)
    expect(event.tags.some(([name]) => name === 'p')).toBe(false)
  }
  expect(skillFilter(stored)['#d']).toEqual(events.map((event) => event.tags[0]![1]))
  expect(() => sealSkill(new Uint8Array(1_000_000), generateKeypair())).toThrow(/too big/)
})

test('a skill’s hash is of its files, in whatever order they come', () => {
  const [a, b] = [{ path: 'a', content: '1' }, { path: 'b', content: '2' }]
  expect(skillHash([a, b])).toBe(skillHash([b, a]))
  expect(skillHash([a, b])).not.toBe(skillHash([a, { ...b, executable: true }]))
})

test('an MCP server’s secrets are put in where it names them, and those not found are said', () => {
  const transport: McpTransport = { type: 'stdio', command: 'npx', args: ['-y', 'it', '--region=${REGION:-eu}'], env: { TOKEN: 'Bearer ${API_TOKEN}', PLAIN: '$HOME ${}' } }
  expect(mcpReferences(transport)).toEqual(['API_TOKEN'])
  expect(fillIn(transport, (name) => ({ API_TOKEN: 'a$&b' })[name])).toEqual({
    transport: { type: 'stdio', command: 'npx', args: ['-y', 'it', '--region=eu'], env: { TOKEN: 'Bearer a$&b', PLAIN: '$HOME ${}' } }, missing: [],
  })
  expect(fillIn({ type: 'http', url: 'https://x/${A}', headers: { B: '${B}${A}' } }, () => undefined).missing).toEqual(['A', 'B'])
})

test('things limited to harnesses, or switched off, stay with them', () => {
  const items = [{ name: 'all' }, { name: 'codex', harnesses: ['codex' as const] }, { name: 'off', disabled: true }]
  expect(forHarness(items, 'claude').map(({ name }) => name)).toEqual(['all'])
  expect(forHarness(items, 'codex').map(({ name }) => name)).toEqual(['all', 'codex'])
})
