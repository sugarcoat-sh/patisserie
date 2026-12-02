import { describe, expect, it } from 'vitest'

import type { ThreadItem } from '../src/harness/codex/protocol/v2/ThreadItem'
import { toItem } from '../src/harness/codex/codex'
import { imagesIn, isImagePath } from '../src/harness/images'

const generation = (fields: Record<string, unknown>) => ({
  type: 'imageGeneration', id: 'ig_1', status: 'completed', revisedPrompt: 'A red apple', failure: null, generationId: null, result: 'iVBORw0KGgo=', ...fields,
}) as unknown as ThreadItem

describe('Codex images', () => {
  it('points to the file Codex saved, keeping the picture itself out of the item', () => {
    const item = toItem(generation({ savedPath: '/home/me/.codex/generated_images/t/ig_1.png' }))
    expect(item).toMatchObject({ kind: 'image', source: 'generated', status: 'completed', path: '/home/me/.codex/generated_images/t/ig_1.png', caption: 'A red apple' })
    expect(JSON.stringify(item)).not.toContain('iVBORw0KGgo=')
  })

  it('passes the picture on when Codex saved no file, for meshd to save', () => {
    expect(toItem(generation({}))).toMatchObject({ kind: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' })
  })

  it('is being made while in progress, and says why when it failed', () => {
    expect(toItem(generation({ status: 'in_progress', result: '' }))).toMatchObject({ kind: 'image', status: 'in_progress' })
    const failed = toItem(generation({ status: 'failed', result: '', failure: { type: 'usageLimitExceeded', limitId: 'x', resetsAt: null } }))
    expect(failed).toMatchObject({ kind: 'image', status: 'failed', error: 'The image generation limit is used up.' })
  })

  it('shows an image it looked at', () => {
    expect(toItem({ type: 'imageView', id: 'v1', path: '/w/shot.png' } as ThreadItem)).toMatchObject({ kind: 'image', source: 'viewed', path: '/w/shot.png' })
  })
})

describe('images in tool results', () => {
  it('finds Anthropic and MCP image blocks', () => {
    const images = imagesIn([
      { type: 'text', text: 'Here' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAA' } },
      { type: 'image', data: 'BBB', mimeType: 'image/png' },
    ], 'tool_1', 'screenshot', 'parent')
    expect(images).toEqual([
      { id: 'tool_1:image:1', status: 'completed', parentItemId: 'parent', kind: 'image', source: 'tool', data: 'AAA', mimeType: 'image/jpeg', caption: 'screenshot' },
      { id: 'tool_1:image:2', status: 'completed', parentItemId: 'parent', kind: 'image', source: 'tool', data: 'BBB', mimeType: 'image/png', caption: 'screenshot' },
    ])
  })

  it('knows image files by extension', () => {
    expect(['a.png', 'b.JPG', 'c.webp'].every(isImagePath)).toBe(true)
    expect(isImagePath('a.ts')).toBe(false)
  })
})
