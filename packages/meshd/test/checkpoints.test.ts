import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, expect, test } from 'vitest'

import { Checkpoints } from '../src/threads/checkpoints'

let repo: string
const checkpoints = new Checkpoints()
const git = (args: string[], cwd = repo) => execFileSync('git', args, {
  cwd, encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@a', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@a' },
})
const files = (commit: string) => git(['ls-tree', '-r', '-z', '--name-only', commit]).split('\0').filter(Boolean).sort()

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'checkpoints-'))
  git(['init', '-q'])
  await writeFile(join(repo, '.gitignore'), 'ignored\n')
  await writeFile(join(repo, 'kept.ts'), 'one\n')
  await writeFile(join(repo, 'removed.ts'), 'two\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'first'])
})

test('a snapshot is the working tree as it is, and leaves the user’s index alone', async () => {
  await writeFile(join(repo, 'staged.ts'), 'staged\n')
  git(['add', 'staged.ts'])
  await writeFile(join(repo, 'staged.ts'), 'staged, then changed\n')
  await writeFile(join(repo, 'untracked.ts'), 'new\n')
  await writeFile(join(repo, 'ignored'), 'x')
  await rm(join(repo, 'removed.ts'))
  const before = git(['status', '--porcelain'])

  const commit = await checkpoints.snapshot(repo, 't/before')
  expect(files(commit!)).toEqual(['.gitignore', 'kept.ts', 'staged.ts', 'untracked.ts'])
  expect(git(['show', `${commit}:staged.ts`])).toBe('staged, then changed\n')
  expect(git(['status', '--porcelain'])).toBe(before)
})

test('a snapshot reuses what git already knows of the files, rather than reading them all again', async () => {
  // Older than the index: git reads a file again when it's as new as that
  const old = new Date(Date.now() - 60_000)
  await utimes(join(repo, 'kept.ts'), old, old)
  git(['add', '-A'])
  const blob = git(['rev-parse', 'HEAD:kept.ts']).trim()
  // With its object gone, reading the file again would write it back
  await rm(join(repo, '.git/objects', blob.slice(0, 2), blob.slice(2)), { force: true })
  await checkpoints.snapshot(repo, 't/before').catch(() => undefined)
  expect(() => git(['cat-file', '-e', blob])).toThrow()
})

test('works before anything is staged, and in a linked worktree', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'checkpoints-empty-'))
  git(['init', '-q'], empty)
  await writeFile(join(empty, 'a.ts'), 'a\n')
  expect(await checkpoints.snapshot(empty, 't/before')).toMatch(/^[0-9a-f]{40}/)

  const linked = join(await mkdtemp(join(tmpdir(), 'checkpoints-linked-')), 'tree')
  git(['worktree', 'add', '-q', linked, '-b', 'other'])
  await writeFile(join(linked, 'b.ts'), 'b\n')
  expect(files((await checkpoints.snapshot(linked, 't/linked'))!)).toEqual(['.gitignore', 'b.ts', 'kept.ts', 'removed.ts'])
})

test('a diff covers every file, whatever it’s called and however it changed', async () => {
  const before = await checkpoints.snapshot(repo, 't/before')
  await mkdir(join(repo, 'a folder'))
  await writeFile(join(repo, 'café.ts'), 'diff --git a/x b/x\n')
  await writeFile(join(repo, 'a folder/with "quotes".ts'), 'q\n')
  await writeFile(join(repo, 'empty.ts'), '')
  await rm(join(repo, 'removed.ts'))
  await rm(join(repo, 'kept.ts'))
  await symlink('empty.ts', join(repo, 'kept.ts'))
  const after = await checkpoints.snapshot(repo, 't/after')

  const changes = await checkpoints.diff(repo, before!, after!)
  expect(changes.map(({ path, op }) => [path, op])).toEqual([
    ['a folder/with "quotes".ts', 'add'], ['café.ts', 'add'], ['empty.ts', 'add'], ['kept.ts', 'modify'], ['removed.ts', 'delete'],
  ])
  const diffs = Object.fromEntries(changes.map(({ path, diff }) => [path, diff]))
  expect(diffs['café.ts']).toContain('+diff --git a/x b/x')
  expect(diffs['a folder/with "quotes".ts']).toContain('+q')
  expect(diffs['empty.ts']).toContain('new file mode')
  // Git shows a file turned into a link as one deleted and one added
  expect(diffs['kept.ts']).toContain('-one')
  expect(diffs['kept.ts']).toContain('+empty.ts')
  expect(diffs['removed.ts']).toContain('-two')
  expect(diffs['removed.ts']).not.toContain('empty.ts')
})

test('nothing changed is no changes', async () => {
  const before = await checkpoints.snapshot(repo, 't/before')
  expect(await checkpoints.diff(repo, before!, (await checkpoints.snapshot(repo, 't/after'))!)).toEqual([])
})

const refs = () => git(['for-each-ref', '--format=%(refname)', 'refs/meshd/']).split('\n').filter(Boolean)

test('forgetting turns removes their snapshots and nobody else’s', async () => {
  for (const name of ['t1/before', 't1/after', 't2/before', 'elsewhere/before']) await checkpoints.snapshot(repo, name)
  await checkpoints.forget(repo, ['t1', 't2', 'never-snapshotted'])
  expect(refs()).toEqual(['refs/meshd/elsewhere/before'])
  // The user's own branches are never looked at, whatever a turn is called
  const branch = git(['symbolic-ref', '--short', 'HEAD']).trim()
  await checkpoints.forget(repo, [branch, `../heads/${branch}`, ''])
  expect(git(['rev-parse', '--verify', branch])).toMatch(/^[0-9a-f]{40}/)
  // Nor is a folder that's gone, or was never a repository, a problem
  await checkpoints.forget(join(repo, 'no-such-folder'), ['t1'])
})
