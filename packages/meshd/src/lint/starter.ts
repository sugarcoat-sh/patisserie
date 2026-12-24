import type { LintRuleFile } from '@patisserie/core'

/*
 * The rules every server starts with: junk agents leave in code that can be told from the syntax alone,
 * with few false alarms. What takes judgement (a wrapper nobody needs, support for a version nobody
 * runs) isn't here: a rule can't tell it from code that's there for a reason.
 *
 * ast-grep wants a rule per language, each with an id of its own, so they're made from a table. The
 * JavaScript ones cover Vue, Svelte and Astro files too, whose scripts are read as TypeScript or
 * JavaScript, as their `lang` says (see SG_CONFIG in linter.ts).
 */

type Rule = { languages: string[]; message: string; rule: string }

const SCRIPT = ['TypeScript', 'Tsx', 'JavaScript']
const COMMENTED = [...SCRIPT, 'Python', 'Go', 'Rust', 'Java', 'Kotlin', 'CSharp', 'Php', 'Ruby', 'Swift', 'C', 'Cpp']

/** What a language's grammar calls a comment on one line */
const commentKind = (language: string) => (['Rust', 'Java', 'Kotlin'].includes(language) ? 'line_comment' : 'comment')

const STARTER: Record<string, Rule[]> = {
  'swallowed-error': [
    {
      languages: SCRIPT,
      message: 'This catch block hides the error. Handle it, let it through, or say in a comment why it’s fine to ignore',
      rule: `
kind: catch_clause
has:
  field: body
  kind: statement_block
  not: { has: { pattern: $ANY } }`,
    },
    {
      languages: ['Python'],
      message: 'This except block hides the error. Handle it, let it through, or say in a comment why it’s fine to ignore',
      rule: `
kind: except_clause
not: { has: { kind: comment, stopBy: end } }
has:
  kind: block
  regex: '^\\s*(pass|\\.\\.\\.)\\s*$'`,
    },
  ],
  'rethrown-error': [{
    languages: SCRIPT,
    message: 'This catch block only throws the same error again: the try does nothing',
    rule: `
kind: catch_clause
pattern: { context: 'try {} catch ($E) { throw $E }', selector: catch_clause }`,
  }],
  'any-cast': [{
    languages: ['TypeScript', 'Tsx'],
    message: '`as any` turns type checking off here. Use the real type, or narrow it',
    rule: `
pattern: $A as any`,
  }],
  'test-without-assertion': [
    {
      languages: SCRIPT,
      message: 'This test checks nothing, so it can only fail if something throws',
      rule: `
any:
  - pattern: it($NAME, $BODY)
  - pattern: test($NAME, $BODY)
not: { regex: '(?i)expect|assert|should|verify|check|throws|todo' }`,
    },
    {
      languages: ['Python'],
      message: 'This test checks nothing, so it can only fail if something raises',
      rule: `
kind: function_definition
has: { field: name, regex: ^test_ }
not: { regex: '(?i)assert|raises|expect|verify|check|fail' }`,
    },
  ],
  'always-true-assertion': [
    {
      languages: SCRIPT,
      message: 'This compares something with itself, so it can’t fail',
      rule: `
any:
  - pattern: expect($A).toBe($A)
  - pattern: expect($A).toEqual($A)
  - pattern: expect($A).toStrictEqual($A)
  - pattern: expect(true).toBeTruthy()`,
    },
    {
      languages: ['Python'],
      message: 'This can’t fail',
      rule: `
any:
  - pattern: assert True
  - pattern: assert $A == $A`,
    },
  ],
  'boolean-ternary': [{
    languages: SCRIPT,
    message: 'The condition is the answer already: use it, or Boolean(…) of it',
    rule: `
any:
  - pattern: '$A ? true : false'
  - pattern: '$A ? false : true'`,
  }],
  'placeholder-comment': [{
    languages: COMMENTED,
    message: 'This stands in for code that isn’t there. Write it, or say plainly that it’s missing',
    rule: `
kind: COMMENT
regex: '(?i)^\\W*(rest of|remaining|existing|previous) (the )?(code|implementation|logic|function|methods?)\\b.{0,30}$|in a real (app|application|implementation|world)|(implement|add) (the )?(actual|real) (logic|implementation)|your (code|logic|implementation) (goes )?here'`,
  }],
  'changelog-comment': [{
    languages: COMMENTED,
    message: 'This says what was changed, which is for the commit message. Say what the code does or why, or nothing',
    rule: `
kind: COMMENT
regex: '^(//|#|/\\*+)\\s*((NEW|CHANGED|UPDATED|FIXED|REMOVED|MODIFIED)\\s*:|(Added|Removed|Updated|Changed|Refactored|Fixed)\\s+(the|an?|new|old|unused|support)\\s)'`,
  }],
  'narrating-comment': [{
    languages: COMMENTED,
    message: 'This repeats what the next line says. Say why, or nothing',
    rule: `
kind: COMMENT
regex: '^(//|#)\\s*(Step \\d+\\s*[:.-]|(Now|First|Next|Then|Finally),? (we|let.s)\\s|(Import|Initialize|Define|Declare|Loop (through|over)|Iterate (through|over)|Create an?|Set the|Get the|Call the)\\s+\\S+(\\s+\\S+){0,3}$)'`,
  }],
}

/** The starter rules, a file for each */
export const STARTER_RULES: LintRuleFile[] = Object.entries(STARTER).map(([name, variants]) => ({
  name: `${name}.yml`,
  content: variants.flatMap(({ languages, message, rule }) => languages.map((language) => [
    `id: ${name}-${language.toLowerCase()}`,
    `language: ${language}`,
    'severity: warning',
    `message: ${JSON.stringify(message)}`,
    `rule:${rule.replace('kind: COMMENT', `kind: ${commentKind(language)}`).replaceAll('\n', '\n  ')}`,
    '',
  ].join('\n'))).join('---\n'),
}))
