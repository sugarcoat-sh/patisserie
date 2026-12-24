import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { base64 } from '@scure/base'
import { finalizeEvent } from 'nostr-tools/pure'
import * as nip44 from 'nostr-tools/nip44'

import { randomKey, type Keypair } from './keys'
import { openWithKeys, keyId, type HarnessId } from './mesh'
import { KIND, now, type Event, type Filter } from './nostr'

/*
 * Skills: folders of instructions (SKILL.md, and whatever scripts and references go with it) an agent
 * reads when a task calls for them. What they are is in the vault. Their files aren't: the vault is one
 * Nostr event, which relays only take up to a size, and a single skill can be past it. Each skill's
 * files are records of their own instead, in parts, sealed with a key of their own that the vault holds.
 *
 * That key is new each time a skill is saved, so the vault's key can change (a device revoked) without
 * every skill being sealed again: the revoked device can't read what's saved after. And as the vault
 * holds the files' hash too, it doesn't matter who a relay says wrote the records.
 */

/** One of a skill's files. `path` is within the skill's folder */
export type SkillFile = {
  path: string
  /** Its text, or its bytes in base64 */
  content: string
  base64?: true
  /** A script, to be run as it is */
  executable?: true
}

/** The git repository a skill was taken from, to look there for a newer version */
export type SkillSource = {
  repo: string
  /** The branch or tag it follows; the default branch when absent */
  ref?: string
  /** Its folder in the repository (empty: the repository is the skill) */
  path: string
  /** The commit it was taken at */
  commit: string
}

/** What a skill is, without its files */
export type SkillInfo = {
  /** From its SKILL.md, and its folder's name */
  name: string
  /** From its SKILL.md: what agents go by to decide whether to read it */
  description: string
  /** Of its files (see skillHash): which version of them this is */
  hash: string
  /** The folders (on the server) whose threads get it, as for Secret. Absent: every thread */
  folders?: string[]
  /** The harnesses that get it. Absent: every one */
  harnesses?: HarnessId[]
  /** Kept, but given to no thread */
  disabled?: boolean
  source?: SkillSource
}

/** A skill as nodes are given it. Without `files`: the app couldn't read them, and the node keeps any it has with the same hash */
export type Skill = SkillInfo & { files?: SkillFile[] }

/** A skill as the vault has it: with where its files' records are, and the key they're sealed with */
export type StoredSkill = SkillInfo & { id: string; key: string; parts: number; bytes: number }

/** A skill in a repository. `problem`: why it can't be taken */
export type FoundSkill = { path: string; name: string; description: string; bytes: number; problem?: string }

/** As the skill standard has it: lowercase letters, digits and hyphens */
export const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const SKILL_NAME_MAX = 64
/** The standard says 1024, but skills in use go past it and agents take them. Every agent reads every description, so not without end */
export const SKILL_DESCRIPTION_MAX = 4096
/** How big a skill's files may be together, before they're compressed */
export const SKILL_MAX_BYTES = 4 * 1024 * 1024
export const SKILL_MAX_FILES = 500

/** A skill's file path that stays in its folder, or undefined */
export function skillFilePath(path: string): string | undefined {
  if (!path || path.length > 256) return undefined
  const segments = path.split('/')
  const fine = segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..' && segment !== '.git' && !/[\\\0]/.test(segment))
  return fine ? path : undefined
}

/** A file's size, once written */
export const skillFileBytes = (file: SkillFile): number =>
  file.base64 ? Math.floor(file.content.replace(/=+$/, '').length * 3 / 4) : utf8ToBytes(file.content).length

export type SkillHeader = { name?: string; description?: string }

/** SKILL.md's name and description, from the YAML between the `---` lines it starts with. Only as much YAML as skills use */
export function skillHeader(markdown: string): SkillHeader {
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return {}
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end < 0) return {}
  const header: SkillHeader = {}
  for (let index = 1; index < end; index++) {
    const match = lines[index]!.match(/^(name|description):(?:\s+(.*))?$/)
    if (!match) continue
    // The value goes on for as long as the lines are indented
    const more: string[] = []
    while (index + 1 < end && (/^\s+\S/.test(lines[index + 1]!) || !lines[index + 1]!.trim())) more.push(lines[++index]!)
    header[match[1] as keyof SkillHeader] = yamlText(match[2]?.trim() ?? '', more)
  }
  return header
}

/** A YAML string: plain, quoted, or a block (`|`, `>`) */
function yamlText(first: string, more: string[]): string {
  if (/^[|>][+-]?\d?[+-]?(\s+#.*)?$/.test(first)) {
    const indent = Math.min(...more.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length))
    const lines = more.map((line) => line.slice(indent).trimEnd())
    if (first.startsWith('|')) return lines.join('\n').trim()
    return lines.join('\n').trim().replace(/\n\n+/g, '\0').replace(/\n/g, ' ').replace(/\0/g, '\n')
  }
  const text = [first, ...more.map((line) => line.trim())].filter(Boolean).join(' ')
  if (text.startsWith('"')) {
    const quoted = text.match(/^"((?:[^"\\]|\\.)*)"/)?.[1]
    if (quoted !== undefined) return quoted.replace(/\\(.)/g, (_, char: string) => ({ n: '\n', t: '\t' })[char] ?? char)
  }
  if (text.startsWith("'")) {
    const quoted = text.match(/^'((?:[^']|'')*)'/)?.[1]
    if (quoted !== undefined) return quoted.replace(/''/g, "'")
  }
  return text.replace(/\s+#.*$/, '')
}

/** What a set of files is as a skill, or why it can't be one */
export function readSkill(files: SkillFile[]): { name: string; description: string } | { problem: string } {
  const main = files.find((file) => file.path === 'SKILL.md')
  if (!main || main.base64) return { problem: 'It has no SKILL.md' }
  const { name, description } = skillHeader(main.content)
  if (!name) return { problem: 'Its SKILL.md doesn’t start with a name (---, name: …, description: …, ---)' }
  if (name.length > SKILL_NAME_MAX || !SKILL_NAME.test(name)) return { problem: `“${name}” can’t be its name: use lowercase letters, digits and hyphens` }
  if (!description) return { problem: 'Its SKILL.md has no description, which agents go by to use it' }
  if (description.length > SKILL_DESCRIPTION_MAX) return { problem: `Its description is longer than ${SKILL_DESCRIPTION_MAX} characters` }
  const bad = files.find((file) => !skillFilePath(file.path))
  if (bad) return { problem: `${bad.path} can’t be a file’s path in it` }
  const paths = new Set(files.map((file) => file.path))
  if (paths.size !== files.length) return { problem: 'Two of its files have the same path' }
  if (files.length > SKILL_MAX_FILES) return { problem: `It has more than ${SKILL_MAX_FILES} files` }
  if (files.reduce((total, file) => total + skillFileBytes(file), 0) > SKILL_MAX_BYTES) return { problem: `It’s bigger than ${SKILL_MAX_BYTES / 1024 / 1024} MB` }
  return { name, description }
}

/** A skill's files as text, always the same for the same files */
export const packFiles = (files: SkillFile[]): string => JSON.stringify([...files]
  .sort((a, b) => (a.path < b.path ? -1 : 1))
  .map(({ path, content, base64, executable }) => ({ path, content, ...(base64 ? { base64 } : {}), ...(executable ? { executable } : {}) })))

export const skillHash = (files: SkillFile[]): string => bytesToHex(sha256(utf8ToBytes(packFiles(files))))

/** Bytes per record: sealed, about 44 KB, well under the 64 KB the strictest common relays take */
const PART_BYTES = 24_000
/** How many records one skill may take: relays limit how much each client writes */
const PARTS_MAX = 20

const partTag = (id: string, part: number) => `skill:${id}:${part}`

/** Where a stored skill's records are */
export const skillFilter = ({ id, parts }: Pick<StoredSkill, 'id' | 'parts'>): Filter =>
  ({ kinds: [KIND.record], '#d': Array.from({ length: parts }, (_, part) => partTag(id, part)) })

/**
 * Seal a skill's files (packed and compressed by the caller) into records, and say where they are.
 * They aren't tagged with the account (`p`), as every other record is: nodes read all of those, and
 * have no use for these. The id is random, so nothing says what they are or whose
 */
export function sealSkill(packed: Uint8Array, signer: Keypair): Pick<StoredSkill, 'id' | 'key' | 'parts'> & { events: Event[] } {
  const parts = Math.max(1, Math.ceil(packed.length / PART_BYTES))
  if (parts > PARTS_MAX) throw new Error(`It’s too big for the relays, even compressed (${Math.round(packed.length / 1024)} KB, of ${PARTS_MAX * PART_BYTES / 1000} at most)`)
  const id = bytesToHex(randomKey()).slice(0, 32)
  const key = randomKey()
  const events = Array.from({ length: parts }, (_, part) => finalizeEvent({
    kind: KIND.record,
    created_at: now(),
    tags: [['d', partTag(id, part)], ['k', keyId(key)]],
    content: nip44.encrypt(JSON.stringify(base64.encode(packed.subarray(part * PART_BYTES, (part + 1) * PART_BYTES))), key),
  }, signer.secret))
  return { id, key: bytesToHex(key), parts, events }
}

/** A stored skill's files, still compressed, from its records; undefined while some are missing */
export function openSkill({ id, key, parts }: Pick<StoredSkill, 'id' | 'key' | 'parts'>, events: Event[]): Uint8Array | undefined {
  const opened = new Map<string, string>()
  for (const event of events) {
    const part = openWithKeys<string>(event, [hexToBytes(key)])
    if (part && typeof part.payload === 'string') opened.set(part.d, part.payload)
  }
  const chunks = Array.from({ length: parts }, (_, part) => opened.get(partTag(id, part)))
  if (chunks.some((chunk) => chunk === undefined)) return undefined
  const bytes = chunks.map((chunk) => base64.decode(chunk!))
  const packed = new Uint8Array(bytes.reduce((total, chunk) => total + chunk.length, 0))
  let at = 0
  for (const chunk of bytes) {
    packed.set(chunk, at)
    at += chunk.length
  }
  return packed
}
