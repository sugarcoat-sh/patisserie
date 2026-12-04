import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'vitest'
import { forFolder, homeFilePath, type HomeFile } from '@patisserie/core'

import type { Credentials } from '../src/credentials'
import { HomeFiles } from '../src/home-files'

/*
 * The vault's home files land in a container's home folder, in place of what was there, and go
 * again once they're taken out of the vault
 */

async function setUp(files: HomeFile[]) {
  const dir = await mkdtemp(join(tmpdir(), 'home-files-'))
  const home = join(dir, 'home')
  const credentials = { env: {}, secrets: [], files, generation: 0 } as unknown as Credentials
  const writer = new HomeFiles({ credentials, home, manifest: join(dir, 'home-files.json') })
  return { home, credentials, writer }
}

test('A home file’s path is ~/ and then a path that stays in the home folder', () => {
  expect(homeFilePath('~/.claude/settings.json')).toBe('.claude/settings.json')
  expect(homeFilePath('~/.codex/config.toml')).toBe('.codex/config.toml')
  for (const path of ['/etc/passwd', '.claude/settings.json', '~/', '~/../x', '~/a/../../x', '~/a//b', '~/./a', '~/a\\b']) {
    expect(homeFilePath(path), path).toBeUndefined()
  }
})

test('Home files are picked by folder like secrets', () => {
  const files: HomeFile[] = [{ path: '~/a', content: '' }, { path: '~/b', content: '', folders: ['/code/app'] }]
  expect(forFolder(files, '/code/app/web').map((file) => file.path)).toEqual(['~/a', '~/b'])
  expect(forFolder(files, '/code/other').map((file) => file.path)).toEqual(['~/a'])
})

test('Files are written in place of what was there, and removed once out of the vault', async () => {
  const { home, credentials, writer } = await setUp([
    { path: '~/.claude/settings.json', content: '{"attribution":{"commit":""}}' },
    { path: '~/.codex/config.toml', content: 'model = "gpt"' },
  ])
  writer.write()
  expect(readFileSync(join(home, '.claude/settings.json'), 'utf8')).toBe('{"attribution":{"commit":""}}')
  expect(statSync(join(home, '.codex/config.toml')).mode & 0o777).toBe(0o600)

  // The agent (or the harness) changed it: the vault's copy wins at the next start
  writeFileSync(join(home, '.claude/settings.json'), 'changed')
  credentials.files = [{ path: '~/.claude/settings.json', content: '{}' }]
  writer.write()
  expect(readFileSync(join(home, '.claude/settings.json'), 'utf8')).toBe('{}')
  expect(existsSync(join(home, '.codex/config.toml'))).toBe(false)
})

test('A file it never wrote is left alone, and a bad path is skipped', async () => {
  const { home, credentials, writer } = await setUp([{ path: '~/../escape', content: 'no' }, { path: '~/ok', content: 'yes' }])
  writer.write()
  expect(existsSync(join(home, '..', 'escape'))).toBe(false)
  expect(readFileSync(join(home, 'ok'), 'utf8')).toBe('yes')

  writeFileSync(join(home, 'mine'), 'the user’s')
  credentials.files = []
  writer.write()
  expect(existsSync(join(home, 'ok'))).toBe(false)
  expect(readFileSync(join(home, 'mine'), 'utf8')).toBe('the user’s')
})
