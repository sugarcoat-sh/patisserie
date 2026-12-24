import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { beforeEach, expect, test, vi } from 'vitest'
import type { Envelope, LintRules, UserInput } from '@patisserie/core'

import { AsyncQueue } from '../src/async-queue'
import type { Credentials } from '../src/credentials'
import type { HarnessAdapter, HarnessEvent } from '../src/harness/harness'
import { AST_GREP_VERSION, astGrepIn, Linter, type LinterDeps } from '../src/lint/linter'
import { LintRuleSet } from '../src/lint/lint-rules'
import { STARTER_RULES } from '../src/lint/starter'
import { addedLines, Checkpoints } from '../src/threads/checkpoints'
import { EventLog } from '../src/threads/event-log'
import { Threads } from '../src/threads/threads'

/* Linting what a turn wrote, with the real ast-grep (a dev dependency, at the version nodes install) */

const manifest = createRequire(import.meta.url).resolve('@ast-grep/cli/package.json')
const program = async () => astGrepIn(join(dirname(manifest), '..', '..'))

let state: string
let repo: string
const git = (...args: string[]) => execFileSync('git', args, {
  cwd: repo, encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@a', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@a' },
})
const write = async (path: string, content: string) => {
  await mkdir(dirname(join(repo, path)), { recursive: true })
  await writeFile(join(repo, path), content)
}

beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), 'lint-state-'))
  repo = await mkdtemp(join(tmpdir(), 'lint-repo-'))
  git('init', '-q')
  await write('old.ts', 'try { a() } catch {}\nconst kept = 1\n')
  git('add', '-A')
  git('commit', '-qm', 'first')
})

const linterFor = (rules: LintRuleSet, deps: Partial<LinterDeps> = {}) =>
  new Linter({ dir: join(state, 'lint-rules'), rules: async (have) => rules.rules(have), program, ...deps })
const everything = (...paths: string[]) => new Map(paths.map((path) => [path, [[1, 1000]] as [number, number][]]))

test('the version nodes install is the one tested here', async () => {
  expect(JSON.parse(await readFile(manifest, 'utf8')).version).toBe(AST_GREP_VERSION)
})

test('the starter rules find what they’re for, and leave alone what’s fine', async () => {
  const rules = new LintRuleSet(join(state, 'lint'))
  rules.configure('report')
  await write('a.ts', [
    'try { a() } catch {}',
    'try { a() } catch { /* it’s gone already */ }',
    'try { a() } catch (error) { throw error }',
    'try { a() } catch (error) { throw new Error("why", { cause: error }) }',
    'const x = y as any',
    'const z = y as Thing',
    'it("works", () => { run() })',
    'it("works", () => { expect(run()).toBe(1) })',
    'expect(true).toBe(true)',
    'const b = c > 1 ? true : false',
    '// ... existing code ...',
    '// Added a handler for the event',
    '// Added to the list, to look over before saving',
    '// Removed from the mesh: every window is',
    '// Step 1: load it',
    '// Relays drop these after a while',
  ].join('\n'))
  await write('b.vue', '<template><p>hi</p></template>\n<script setup lang="ts">\nconst x = y as any\n</script>\n')
  await write('c.py', 'try:\n    a()\nexcept Exception:\n    pass\ntry:\n    a()\nexcept KeyError:\n    pass  # not there: fine\n')
  await write('d.go', 'package main\n// Your code goes here\nfunc main() {}\n')
  await write('e.rs', '// Step 1: go\nfn main() {}\n')

  const { findings } = (await linterFor(rules).check(repo, everything('a.ts', 'b.vue', 'c.py', 'd.go', 'e.rs')))!
  expect(findings.map(({ path, line, rule }) => `${path}:${line} ${rule}`)).toEqual([
    'a.ts:1 swallowed-error-typescript',
    'a.ts:3 rethrown-error-typescript',
    'a.ts:5 any-cast-typescript',
    'a.ts:7 test-without-assertion-typescript',
    'a.ts:9 always-true-assertion-typescript',
    'a.ts:10 boolean-ternary-typescript',
    'a.ts:11 placeholder-comment-typescript',
    'a.ts:12 changelog-comment-typescript',
    'a.ts:15 narrating-comment-typescript',
    'b.vue:3 any-cast-typescript',
    'c.py:3 swallowed-error-python',
    'd.go:2 placeholder-comment-go',
    'e.rs:1 narrating-comment-rust',
  ])
})

test('the user’s rule files add to the starter rules, replace them by name, or turn them off', async () => {
  const rules = new LintRuleSet(join(state, 'lint'))
  expect(rules.status()).toMatchObject({ mode: 'off', own: [] })
  expect(rules.rules()).toEqual({ mode: 'off', hash: '' })
  const { folder } = rules.configure('fix')
  const before = rules.rules()
  expect(rules.rules(before.hash).files).toBeUndefined()

  await writeFile(join(folder, 'any-cast.yml'), '')
  await writeFile(join(folder, 'no-log.yaml'), 'id: no-log\nlanguage: TypeScript\nseverity: error\nmessage: No logs\nrule: { pattern: console.log($$$) }\n')
  const status = rules.status()
  expect(status.own).toEqual(['any-cast.yml', 'no-log.yml'])
  expect(status.starter).toHaveLength(STARTER_RULES.length - 1)
  expect(rules.rules(before.hash).files).toBeDefined()

  await write('a.ts', 'console.log(1 as any)\n')
  const result = await linterFor(rules).check(repo, everything('a.ts'))
  // Of severity `error`, which ast-grep exits with 1 for
  expect(result).toMatchObject({ mode: 'fix', findings: [{ rule: 'no-log', message: 'No logs' }] })

  // Kept through a restart
  expect(new LintRuleSet(join(state, 'lint')).status().mode).toBe('fix')
  expect(() => rules.configure('loudly' as never)).toThrow(/off, report, fix/)
})

test('rules are only sent when they changed, and nothing outside the folder is read', async () => {
  const rules = new LintRuleSet(join(state, 'lint'))
  rules.configure('report')
  const sent: LintRules[] = []
  const linter = linterFor(rules, { rules: async (have) => {
    sent.push(rules.rules(have))
    return sent.at(-1)
  } })
  const outside = join(state, 'outside.ts')
  await writeFile(outside, 'const x = y as any\n')
  await symlink(outside, join(repo, 'link.ts'))
  expect((await linter.check(repo, everything('link.ts', 'gone.ts')))?.findings).toEqual([])
  await linter.check(repo, everything('old.ts'))
  expect(sent.map(({ files }) => files !== undefined)).toEqual([true, false])
})

test('added lines are read from a patch, whatever the code in it looks like', async () => {
  expect(addedLines([
    'diff --git a/x.sql b/x.sql', '--- a/x.sql', '+++ b/x.sql',
    '@@ -1,2 +1,2 @@', '--- a/old comment', '-@@ -9 +9 @@', '+++ b/not a file', '+two', '\\ No newline at end of file',
    '@@ -7,0 +8 @@ func', '+eight',
    'diff --git a/a b.ts b/a b.ts', '--- a/a b.ts\t', '+++ b/a b.ts\t', '@@ -3,2 +2,0 @@', '-x', '-y', '@@ -9 +7 @@', '-z', '+w',
  ].join('\n'))).toEqual(new Map([['x.sql', [[1, 2], [8, 8]]], ['a b.ts', [[7, 7]]]]))

  const checkpoints = new Checkpoints()
  const before = await checkpoints.snapshot(repo, 't/before')
  git('mv', 'old.ts', 'moved.ts')
  await write('new.ts', 'one\ntwo\n')
  const after = await checkpoints.snapshot(repo, 't/after')
  expect(await checkpoints.added(repo, before!, after!)).toEqual(new Map([['new.ts', [[1, 2]]]]))
})

/** A thread whose agent, for each message, does what `work` says, over the real checkpoints and linter */
async function thread(rules: LintRuleSet, work: (turn: number) => Promise<void>, linter = linterFor(rules), steer = false) {
  const prompts: string[] = []
  const ended: string[] = []
  let working = false
  const log = new EventLog(join(state, 'meshd.db'))
  const harness: HarnessAdapter = {
    id: 'claude',
    supports: { steer, approvals: false, resume: true },
    probe: async () => ({ id: 'claude', installed: true, authed: true, models: [], supports: harness.supports }),
    start: () => {
      const events = new AsyncQueue<HarnessEvent>()
      return {
        events,
        resumeToken: 'token',
        send: (input: UserInput[]) => {
          prompts.push(input.map((part) => (part.type === 'text' ? part.text : '')).join(''))
          // One that can be steered takes what's sent meanwhile into the turn it's running, which ends when its work does
          if (working && steer) return
          working = true
          void work(prompts.length).then(() => {
            working = false
            events.push({ type: 'turn.ended', status: 'completed' })
          })
        },
        interrupt: async () => {}, respond: () => {}, close: () => events.end(),
      }
    },
  }
  const threads = Threads.open({
    log, checkpoints: new Checkpoints(), harnesses: [harness], credentials: { env: {} } as unknown as Credentials,
    node: 'node', context: () => '', linter, onTurnEnded: (_meta, status) => void ended.push(status),
  })
  threads.create({ threadId: 't1', cwd: repo, harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'go' }] }, 'phone')
  const history = () => log.since('t1', 0) as Envelope[]
  const turns = (count: number) => vi.waitFor(() => {
    expect(history().filter((event) => event.type === 'turn.completed')).toHaveLength(count)
    expect(threads.meta('t1')?.activity).toBe('idle')
  }, 10_000)
  const notices = () => history().flatMap((event) => (event.type === 'item.completed' && event.item.kind === 'notice' ? [event.item] : []))
  return { threads, prompts, ended, notices, history, turns }
}

test('reporting: the user is told of what the turn wrote, not of what was there, and the agent isn’t', async () => {
  const rules = new LintRuleSet(join(state, 'lint'))
  rules.configure('report')
  const { prompts, notices, history, turns } = await thread(rules, async () => {
    await write('old.ts', 'try { a() } catch {}\nconst kept = 1\nconst x = y as any\n')
  })
  await turns(1)
  expect(notices()).toMatchObject([{ code: 'lint', status: 'completed', lint: [{ path: 'old.ts', line: 3, rule: 'any-cast-typescript' }] }])
  // Part of the turn it's about
  expect(history().at(-1)?.type).toBe('turn.completed')
  expect(prompts).toEqual(['go'])
})

test('fixing: the agent is asked once, and what it leaves is only reported', async () => {
  const rules = new LintRuleSet(join(state, 'lint'))
  rules.configure('fix')
  const { prompts, ended, notices, turns } = await thread(rules, async (turn) => {
    await write('new.ts', turn === 1 ? 'const x = y as any\n' : 'const x = y as Thing\ntry { a() } catch {}\n')
  })
  await turns(2)
  expect(prompts).toHaveLength(2)
  expect(prompts[1]).toContain('`new.ts:1`')
  expect(notices().map(({ lint }) => lint?.[0]?.rule)).toEqual(['any-cast-typescript', 'swallowed-error-typescript'])
  // A thread that started this one hears of its answer, not of the tidying up
  expect(ended).toEqual(['completed'])
})

test('more work sent while the agent fixes what was found is reported to whoever sent it', async () => {
  const rules = new LintRuleSet(join(state, 'lint'))
  rules.configure('fix')
  let finish = () => {}
  const { threads, prompts, ended, turns } = await thread(rules, async (turn) => {
    if (turn === 1) return write('new.ts', 'const x = y as any\n')
    await new Promise<void>((resolve) => { finish = resolve })
  }, undefined, true)
  await vi.waitFor(() => expect(prompts).toHaveLength(2), 10_000)
  const landed = threads.notify('t1', 'and do this', 'starter')
  finish()
  await turns(2)
  expect(prompts.at(-1)).toBe('and do this')
  expect(landed).toBeTruthy()
  expect(ended).toEqual(['completed', 'completed'])
})

test('off, nothing is looked at; and when it can’t be done, the turn still ends, and that’s said once', async () => {
  const rules = new LintRuleSet(join(state, 'lint'))
  const install = vi.fn(async (): Promise<string> => { throw new Error('no network') })
  const { threads, notices, turns } = await thread(rules, async (turn) => { await write(`n${turn}.ts`, 'const x = y as any\n') }, linterFor(rules, { program: install }))
  await turns(1)
  expect(install).not.toHaveBeenCalled()

  rules.configure('report')
  for (const count of [2, 3]) {
    threads.send({ threadId: 't1', turnId: `turn-${count}`, input: [{ type: 'text', text: 'more' }], basedOn: threads.meta('t1')!.headSeq, mode: 'queue', by: 'phone' })
    await turns(count)
  }
  expect(notices()).toMatchObject([{ code: 'lint', status: 'failed', text: expect.stringContaining('no network') }])
})
