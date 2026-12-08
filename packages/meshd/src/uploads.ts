import { existsSync } from 'node:fs'
import { mkdir, open, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import { ATTACHMENTS_FOLDER, RpcError } from '@patisserie/core'

import { giveToThreadUser } from './thread-user'

/*
 * Files the user attaches to a message (a video, a PDF), other than images, which travel inline.
 * They're uploaded in pieces into the thread's folder, where the agent can open them, under a
 * folder git ignores: `.patisserie/attachments/<id>/<name>`. The message then tells the agent where
 * the file is (`fileInput` in core).
 */

/** The most one piece may carry, as base64: well under what one RPC message may */
export const UPLOAD_PIECE_MAX = 8 * 1024 * 1024
/** The most one file may be */
export const UPLOAD_MAX = 2 * 1024 * 1024 * 1024

export type UploadPiece = { folder: string; id: string; name: string; offset: number; base64: string }

/** Write one piece of an attachment: the first makes the file, each after it goes on its end */
export async function writeUpload({ folder, id, name, offset, base64 }: UploadPiece): Promise<{ path: string; size: number }> {
  if (!/^[\w-]{1,64}$/.test(id)) throw RpcError.invalid('That isn’t an upload id')
  if (!Number.isInteger(offset) || offset < 0) throw RpcError.invalid('That isn’t an offset')
  if (typeof base64 !== 'string' || base64.length > UPLOAD_PIECE_MAX) throw RpcError.invalid('That piece is too big')
  const root = resolve(folder.replace(/^~(?=$|\/)/, homedir()))
  const info = await stat(root).catch(() => undefined)
  if (!info?.isDirectory()) throw RpcError.notFound(`Can’t open ${root}`)

  const file = safeName(name)
  const relative = `${ATTACHMENTS_FOLDER}/${id}/${file}`
  const path = join(root, relative)
  const bytes = Buffer.from(base64, 'base64')
  if (offset + bytes.length > UPLOAD_MAX) throw RpcError.invalid(`Attachments can be at most ${UPLOAD_MAX / 1024 / 1024 / 1024} GB`)

  if (offset === 0) await prepare(root, id)
  else {
    // Pieces come in order: one that doesn't follow what's there was sent again, or after a gap
    const size = await stat(path).then((written) => written.size, () => -1)
    if (size !== offset) throw RpcError.invalid(size < 0 ? 'That upload hasn’t started' : `That upload is at ${size} bytes, not ${offset}`)
  }
  const handle = await open(path, offset === 0 ? 'w' : 'a')
  try {
    await handle.write(bytes)
  } finally {
    await handle.close()
  }
  if (offset === 0) giveToThreadUser(path)
  return { path: relative, size: offset + bytes.length }
}

/** The attachments folder, ignored by git, and this upload's folder in it: all the thread user's */
async function prepare(root: string, id: string): Promise<void> {
  const top = join(root, '.patisserie')
  const attachments = join(root, ATTACHMENTS_FOLDER)
  const folder = join(attachments, id)
  const made = [top, attachments, folder].filter((path) => !existsSync(path))
  await mkdir(folder, { recursive: true })
  const ignore = join(top, '.gitignore')
  if (!existsSync(ignore)) {
    await writeFile(ignore, '# Files attached to messages in Patisserie\n*\n')
    made.push(ignore)
  }
  giveToThreadUser(...made)
}

/** A file name to keep: no folders, nothing hidden or empty, nothing a shell would trip on */
export function safeName(name: string): string {
  const cleaned = basename(String(name).replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f/]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(-200)
  return cleaned || 'file'
}
