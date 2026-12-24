import { expect, test } from 'vitest'

import { describeTool, isShownImage, replyStart, segment, summarizeTools, summarizeWork } from '@/lib/tool-summary'
import type { MessagePart, ToolPart } from '@/services/messages'

const tool = (name: string, input: Record<string, unknown>, extra: Partial<ToolPart> = {}): ToolPart => ({ type: 'tool', name, input, state: 'done', ...extra })

test('a run of calls reads as counts, edits counted by file', () => {
  const parts = [
    tool('Bash', { command: 'npm test' }, { kind: 'command' }),
    tool('Read', { file_path: '/w/a.ts' }),
    tool('Read', { file_path: '/w/b.ts' }),
    tool('Edit', {}, { kind: 'edit', changes: [{ path: '/w/a.ts', op: 'modify' }] }),
    tool('Edit', {}, { kind: 'edit', changes: [{ path: '/w/a.ts', op: 'modify' }] }),
    tool('Bash', { command: 'ls' }, { kind: 'command' }),
  ]
  expect(summarizeTools(parts)).toBe('Edited a file, ran 2 commands, read 2 files')
})

test('one call reads as a verb and what it worked on', () => {
  expect(describeTool(tool('Read', { file_path: '/home/me/project/src/a.ts' }))).toMatchObject({ verb: 'Read', target: '…/src/a.ts', path: '/home/me/project/src/a.ts' })
  expect(describeTool(tool('Bash', { command: 'npm test\nmore' }, { kind: 'command', state: 'running' }))).toMatchObject({ verb: 'Running', target: 'npm test' })
})

test('calls and the thinking between them go together; text breaks the run', () => {
  const parts: MessagePart[] = [
    { type: 'reasoning', text: 'first' },
    tool('Read', { file_path: 'a' }),
    { type: 'reasoning', text: 'then' },
    tool('Read', { file_path: 'b' }),
    { type: 'text', text: 'Looked.' },
    { type: 'reasoning', text: 'alone' },
    { type: 'text', text: 'Done.' },
  ]
  const segments = segment(parts)
  expect(segments.map((entry) => entry.type)).toEqual(['tools', 'part', 'part', 'part'])
  expect(segments[0]).toMatchObject({ type: 'tools', tools: [{ input: { file_path: 'a' } }, { input: { file_path: 'b' } }] })
  expect(replyStart(parts)).toBe(6)
  expect(summarizeWork(parts.slice(0, 6))).toBe('Read 2 files, 1 message')
})

test('a reply ending in an image starts before it; made images stay in sight', () => {
  const parts: MessagePart[] = [
    { type: 'tool', name: 'Bash', input: {}, state: 'done' },
    { type: 'image', id: 'g', source: 'generated', path: '/a.png', state: 'done' },
    { type: 'text', text: 'Here it is' },
  ]
  expect(replyStart(parts)).toBe(1)
  expect(isShownImage(parts[1]!)).toBe(true)
  expect(isShownImage({ type: 'image', id: 'v', source: 'viewed', state: 'done' })).toBe(false)
})

test('what linting found comes after the reply, which stays the reply', () => {
  const parts: MessagePart[] = [
    tool('Edit', {}, { kind: 'edit' }),
    { type: 'text', text: 'Done.' },
    { type: 'notice', id: 'l', code: 'lint', text: 'Linting found a problem', state: 'done' },
  ]
  expect(replyStart(parts)).toBe(1)
})
