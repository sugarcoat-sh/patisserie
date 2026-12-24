import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { expect, test } from 'vitest'
import { skillHash, type Skill, type SkillFile } from '@patisserie/core'

import { mcpServersFor } from '../src/mcp'
import { SkillRepos } from '../src/skill-repos'
import { SkillFolders } from '../src/skills'

/* Skills as threads get them: a folder of each thread's own. And found in git repositories, for the app */

const main = (name: string, body = 'Do it.') => ({ path: 'SKILL.md', content: `---\nname: ${name}\ndescription: What ${name} does\n---\n${body}\n` })
const skill = (name: string, files: SkillFile[] = [main(name)], more: Partial<Skill> = {}): Skill => ({ name, description: '', hash: skillHash(files), files, ...more })
const temporary = (name: string) => mkdtempSync(join(tmpdir(), name))

test('a thread gets the skills for its folder and harness, laid out for any harness, and loses those gone since', () => {
  const root = temporary('skills-')
  const credentials = {
    skills: [
      skill('everywhere', [main('everywhere'), { path: 'scripts/run.sh', content: 'echo hi', executable: true }, { path: 'a.bin', content: 'AP8=', base64: true }]),
      skill('app-only', undefined, { folders: ['/code/app'] }),
      skill('codex-only', undefined, { harnesses: ['codex'] }),
      skill('off', undefined, { disabled: true }),
      { ...skill('not-here-yet'), files: undefined },
      skill('escapes', [main('escapes'), { path: '../../../out', content: 'no' }]),
    ],
  }
  const folders = new SkillFolders({ credentials, root, scoped: true })
  const dir = folders.prepare('t1', '/code/app/web', 'claude')!
  expect(readdirSync(join(dir, 'skills')).sort()).toEqual(['app-only', 'everywhere'])
  expect(statSync(join(dir, 'skills/everywhere/scripts/run.sh')).mode & 0o777).toBe(0o700)
  expect([...readFileSync(join(dir, 'skills/everywhere/a.bin'))]).toEqual([0, 255])
  expect(JSON.parse(readFileSync(join(dir, '.claude-plugin/plugin.json'), 'utf8')).name).toBe('patisserie')
  expect(existsSync(join(dir, '.agents/skills/everywhere/SKILL.md'))).toBe(true)
  expect(existsSync(join(root, 'out')) || existsSync(join(root, '..', 'out'))).toBe(false)

  expect(readdirSync(join(folders.prepare('t2', '/code/other', 'codex')!, 'skills')).sort()).toEqual(['codex-only', 'everywhere'])
  // In a server's container they were picked by the server, whatever the thread sees its folder as
  expect(readdirSync(join(new SkillFolders({ credentials, root, scoped: false }).prepare('t3', '/workspace', 'pi')!, 'skills')).sort()).toEqual(['app-only', 'everywhere'])

  credentials.skills = []
  expect(folders.prepare('t1', '/code/app/web', 'claude')).toBeUndefined()
  expect(existsSync(dir)).toBe(false)
  folders.forget('t2')
  expect(readdirSync(root)).toEqual(['t3'])
})

test('a thread’s MCP servers have its secrets in them, and one whose secret isn’t there is left out', () => {
  const server = (name: string, token: string) => ({ name, transport: { type: 'http' as const, url: 'https://x', headers: { Authorization: `Bearer \${${token}}` } } })
  const servers = [server('one', 'HAS'), server('two', 'HASNT'), { ...server('three', 'HAS'), folders: ['/elsewhere'] }, server('bad name', 'HAS')]
  const query = { harness: 'claude' as const, folder: '/code', lookUp: (name: string) => (name === 'HAS' ? 'secret' : undefined) }
  expect(mcpServersFor(servers, { ...query, scoped: true })).toEqual({
    servers: [{ name: 'one', transport: { type: 'http', url: 'https://x', headers: { Authorization: 'Bearer secret' } } }],
    incomplete: [{ name: 'two', missing: ['HASNT'] }],
  })
  expect(mcpServersFor(servers, { ...query, scoped: false }).servers.map(({ name }) => name)).toEqual(['one', 'three'])
})

/** A git repository with these files */
function repository(files: Record<string, string | Buffer>, prepare?: (dir: string) => void): { dir: string; commit: string } {
  const dir = temporary('skill-repo-')
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content, { mode: path.endsWith('.sh') ? 0o755 : 0o644 })
  }
  prepare?.(dir)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'one')
  return { dir, commit: git('rev-parse', 'HEAD') }
}
const reader = (protocols?: string) => new SkillRepos({ root: join(temporary('skill-repos-'), 'repos'), withKeys: (use) => use({}), protocols })

test('the skills in a repository are found, and one is read with its files', async () => {
  const { dir, commit } = repository({
    'README.md': 'hi',
    'skills/pdf/SKILL.md': main('pdf').content,
    'skills/pdf/run.sh': 'echo hi',
    'skills/pdf/logo.png': Buffer.from([0x89, 0x50, 0xff, 0]),
    'skills/pdf/inner/SKILL.md': main('inner').content,
    'skills/broken/SKILL.md': '# no header',
  }, (folder) => symlinkSync('/etc/passwd', join(folder, 'skills/pdf/link')))
  const repos = reader('file')
  const found = await repos.find(dir)
  expect(found.commit).toBe(commit)
  expect(found.skills.map(({ path, name, problem }) => [path, name, Boolean(problem)])).toEqual([['skills/broken', 'broken', true], ['skills/pdf', 'pdf', false], ['skills/pdf/inner', 'inner', false]])

  const { files } = await repos.read(dir, commit, 'skills/pdf')
  expect(files.map((file) => file.path).sort()).toEqual(['SKILL.md', 'logo.png', 'run.sh'])
  expect(files.find((file) => file.path === 'run.sh')).toMatchObject({ content: 'echo hi', executable: true })
  expect(files.find((file) => file.path === 'logo.png')).toMatchObject({ content: 'iVD/AA==', base64: true })
  await expect(repos.read(dir, commit, 'skills/broken')).rejects.toThrow(/name/)
  await expect(repos.find(dir, 'no-such-branch')).rejects.toThrow(/Couldn’t read/)
})

test('an address that would have git do something else is refused', async () => {
  const marker = join(temporary('ext-'), 'ran')
  const repos = reader()
  await expect(repos.find(`ext::touch ${marker}`)).rejects.toThrow()
  await expect(repos.find('--upload-pack=touch')).rejects.toThrow(/address/)
  await expect(repos.find('https://example.invalid/x', '--upload-pack=touch')).rejects.toThrow(/branch/)
  await expect(repos.find(repository({ a: '1' }).dir)).rejects.toThrow()
  expect(existsSync(marker)).toBe(false)
})
