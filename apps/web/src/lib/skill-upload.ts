import { skillFilePath, type SkillFile } from '@patisserie/core'

/* Skills from a folder on this device, as the browser gives it: every file in it, with its path */

export type PickedFile = { path: string; bytes: Uint8Array }

/** What systems and editors leave about, which is no part of a skill */
const CLUTTER = /(^|\/)(\.git|\.DS_Store|Thumbs\.db|__MACOSX|node_modules|__pycache__)(\/|$)/

/** A file as a skill has it: text when it is text. Browsers don't say whether one can be run, so a script's first line does */
export function toSkillFile({ path, bytes }: PickedFile): SkillFile {
  try {
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return { path, content, ...(content.startsWith('#!') ? { executable: true as const } : {}) }
  } catch {
    let binary = ''
    for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192))
    return { path, content: btoa(binary), base64: true }
  }
}

/** The skills among some files: each folder with a SKILL.md, and what's in it, less any skill further down */
export function skillsAmong(files: PickedFile[]): SkillFile[][] {
  const kept = files.filter((file) => !CLUTTER.test(file.path) && skillFilePath(file.path))
  const folders = kept.filter(({ path }) => /(^|\/)SKILL\.md$/.test(path)).map(({ path }) => path.slice(0, -'SKILL.md'.length))
  return folders.map((folder) => kept
    .filter(({ path }) => path.startsWith(folder) && !folders.some((other) => other.length > folder.length && other.startsWith(folder) && path.startsWith(other)))
    .map(({ path, bytes }) => toSkillFile({ path: path.slice(folder.length), bytes })))
}

/** Read what a file input was given */
export const readPicked = (list: FileList): Promise<PickedFile[]> => Promise.all([...list]
  .filter((file) => !CLUTTER.test(file.webkitRelativePath || file.name))
  .map(async (file) => ({ path: file.webkitRelativePath || file.name, bytes: new Uint8Array(await file.arrayBuffer()) })))

export const BLANK_SKILL = `---
name: my-skill
description: What it does, and when to use it. Agents go by this to decide whether to read the rest.
---

# My skill

What to do, step by step.
`
