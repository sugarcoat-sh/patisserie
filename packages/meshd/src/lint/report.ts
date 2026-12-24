import type { Item, LintFinding } from '@patisserie/core'

/** More than this and the rest are only counted: the user and the agent need to see what kind of thing it is, not all of it */
const LISTED_MAX = 20

const listed = (findings: LintFinding[]): string => [
  ...findings.slice(0, LISTED_MAX).map(({ path, line, rule, message }) => `- \`${path}:${line}\` ${message} (${rule})`),
  ...(findings.length > LISTED_MAX ? [`- and ${findings.length - LISTED_MAX} more`] : []),
].join('\n')

/** What linting found, for the user */
export const lintNotice = (findings: LintFinding[]): Item => ({
  id: crypto.randomUUID(), kind: 'notice', level: 'warn', code: 'lint', status: 'completed', lint: findings.slice(0, LISTED_MAX),
  text: `Linting found ${findings.length === 1 ? 'a problem' : `${findings.length} problems`} in what this turn wrote:\n\n${listed(findings)}`,
})

/** Why linting couldn't be done, for the user */
export const lintFailed = (reason: string): Item => ({
  id: crypto.randomUUID(), kind: 'notice', level: 'warn', code: 'lint', status: 'failed', text: `Couldn’t lint what this turn wrote: ${reason}`,
})

/** And for the agent, which is asked to fix it */
export const lintRequest = (findings: LintFinding[]): string => [
  '(meshd: linting found these in the lines you wrote in the last turn:',
  '',
  listed(findings),
  '',
  'Fix the ones that are real problems. A rule only sees syntax, so if one is wrong here, or the code is that way for a reason, leave it and say why in a line. Change nothing else.)',
].join('\n')
