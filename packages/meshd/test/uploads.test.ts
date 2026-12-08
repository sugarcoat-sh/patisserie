import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterAll, expect, test } from 'vitest'

import { fileInput } from '@patisserie/core'

import { createHandlers, readFile, type CallChild, type Caller, type HandlersDeps } from '../src/handlers'
import { titleFrom } from '../src/threads/threads'
import { safeName, writeUpload } from '../src/uploads'

/*
 * Files the user attaches (a video, say) are uploaded in pieces into the thread's folder, where git
 * doesn't see them, and the agent is told where they are. Big files are read back in pieces too
 */

const folder = mkdtempSync(join(tmpdir(), 'uploads-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const video = Buffer.from(Array.from({ length: 300_000 }, (_, index) => index % 251))
const pieces = [video.subarray(0, 100_000), video.subarray(100_000, 250_000), video.subarray(250_000)]

test('an attachment arrives in pieces, in order, in a folder git ignores', async () => {
  execFileSync('git', ['init', '-q'], { cwd: folder })
  let offset = 0
  let answer = { path: '', size: 0 }
  for (const piece of pieces) {
    answer = await writeUpload({ folder, id: 'u1', name: 'screen recording.mp4', offset, base64: piece.toString('base64') })
    offset += piece.length
  }
  expect(answer).toEqual({ path: '.patisserie/attachments/u1/screen recording.mp4', size: video.length })
  expect(readFileSync(join(folder, answer.path)).equals(video)).toBe(true)
  expect(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: folder, encoding: 'utf8' })).toBe('')
})

test('a piece out of order, a bad id or a name with folders in it gets nowhere', async () => {
  await expect(writeUpload({ folder, id: 'u2', name: 'a.mp4', offset: 10, base64: 'AAAA' })).rejects.toThrow(/hasn’t started/)
  await writeUpload({ folder, id: 'u2', name: 'a.mp4', offset: 0, base64: 'AAAA' })
  await expect(writeUpload({ folder, id: 'u2', name: 'a.mp4', offset: 1, base64: 'AAAA' })).rejects.toThrow(/at 3 bytes/)
  await expect(writeUpload({ folder, id: '../x', name: 'a.mp4', offset: 0, base64: 'AAAA' })).rejects.toThrow(/upload id/)
  await expect(writeUpload({ folder: join(folder, 'nope'), id: 'u3', name: 'a', offset: 0, base64: '' })).rejects.toThrow(/Can’t open/)
  expect(safeName('../../etc/passwd')).toBe('passwd')
  expect(safeName('..')).toBe('file')
  expect(safeName('.bashrc')).toBe('bashrc')
})

test('a big file reads back in pieces, from where each is asked to start', async () => {
  const path = join(folder, 'clip.bin')
  writeFileSync(path, video)
  const first = await readFile(path, 100_000)
  expect(first).toMatchObject({ size: video.length, offset: 0, truncated: true, binary: true })
  const rest = await readFile(path, 1_000_000, 100_000)
  expect(rest).toMatchObject({ offset: 100_000, truncated: false })
  expect(Buffer.concat([Buffer.from(first.base64!, 'base64'), Buffer.from(rest.base64!, 'base64')]).equals(video)).toBe(true)
  // Past the end: nothing more
  expect(await readFile(path, 10, video.length + 5)).toMatchObject({ offset: video.length, text: '', truncated: false })
})

test('the agent is told where an attachment is, and a thread named by it if that’s all there is', () => {
  const input = fileInput({ name: 'bug.mov', mimeType: 'video/quicktime', size: 3_145_728, path: '.patisserie/attachments/u1/bug.mov' })
  expect(input.type === 'text' && input.text).toMatch(/attached a video, bug\.mov \(video\/quicktime, 3\.0 MB\), saved at \.patisserie\/attachments\/u1\/bug\.mov/)
  expect(titleFrom([input])).toBe('bug.mov')
  expect(titleFrom([input, { type: 'text', text: 'Why does this flicker?' }])).toBe('Why does this flicker?')
})

test('a thread in a container has its attachments, and its pieces of a video, passed to the container', async () => {
  const passed: [string, unknown][] = []
  const callChild = (async (_child, _caller, method, params) => {
    passed.push([method, params])
    return method === 'fs.upload' ? { path: 'p', size: 3 } : { offset: 5 }
  }) as CallChild
  const threads = { has: (threadId: string) => threadId === 'here' }
  const children = { nodeOf: (threadId: string) => (threadId === 'boxed' ? 'child' : undefined) }
  const handlers = createHandlers({ threads, children, callChild } as unknown as HandlersDeps)
  const call = (method: 'fs.upload' | 'fs.read', params: unknown, caller: Caller = { pubkey: 'phone', admin: true }) =>
    (handlers[method] as (params: unknown, caller: Caller) => Promise<unknown>)(params, caller)

  await call('fs.upload', { folder: '/workspace', id: 'u', name: 'a.mp4', offset: 0, base64: 'AAAA', threadId: 'boxed' })
  await call('fs.read', { path: '/workspace/a.mp4', limit: 8, offset: 5, threadId: 'boxed' })
  expect(passed).toEqual([
    ['fs.upload', { folder: '/workspace', id: 'u', name: 'a.mp4', offset: 0, base64: 'AAAA' }],
    ['fs.read', { path: '/workspace/a.mp4', limit: 8, offset: 5 }],
  ])
  // One of this node's own threads: written here
  expect(await call('fs.upload', { folder, id: 'u4', name: 'b.webm', offset: 0, base64: 'AAAA', threadId: 'here' })).toEqual({ path: '.patisserie/attachments/u4/b.webm', size: 3 })
  // Only admins
  await expect(async () => call('fs.upload', { folder, id: 'u5', name: 'c', offset: 0, base64: '' }, { pubkey: 'stranger', admin: false })).rejects.toThrow(/Not allowed/)
})
