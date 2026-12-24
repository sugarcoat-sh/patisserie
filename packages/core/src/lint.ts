/*
 * Linting: when a turn ends, a thread's node checks the lines it added against rules for the junk
 * agents leave in code (swallowed errors, tests that check nothing, comments about the edit). The rules
 * are a server's own, kept in its state folder: they aren't in the vault, and servers don't share them.
 */

/** `report`: the user is told what was found. `fix`: the agent is too, once, and asked to fix it */
export type LintMode = 'off' | 'report' | 'fix'

export const LINT_MODES: readonly LintMode[] = ['off', 'report', 'fix']

/** A file of ast-grep rules (YAML, one or more documents), by its name in the rules folder */
export type LintRuleFile = { name: string; content: string }

/** The rules a server's threads are checked with, as its thread containers get them (`lint.rules`) */
export type LintRules = {
  mode: LintMode
  /** Of `files`: which version of them these are */
  hash: string
  /** Absent when the asker has them already (`have`), or linting is off */
  files?: LintRuleFile[]
}

/** How linting is set up on a server (`lint.status`) */
export type LintStatus = {
  mode: LintMode
  /** Where the user's own rule files go, on the server */
  folder: string
  /** The rule files that come with meshd and are in use, by name. One of the user's with the same name replaces it */
  starter: string[]
  /** The user's own, by name */
  own: string[]
}

/** Something a rule found in lines a turn added */
export type LintFinding = {
  /** From the thread's folder */
  path: string
  /** The first line of what was found, from 1 */
  line: number
  rule: string
  message: string
}
