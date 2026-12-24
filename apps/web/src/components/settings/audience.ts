import type { HarnessId } from '@patisserie/core'

/** Who gets something, as AudienceFields edits it */
export type Audience = { folders: string; harnesses: HarnessId[] }

export const toAudience = ({ folders, harnesses }: { folders?: string[]; harnesses?: HarnessId[] }): Audience =>
  ({ folders: (folders ?? []).join(', '), harnesses: [...harnesses ?? []] })

/** Back to what's saved: nothing for everyone */
export const fromAudience = ({ folders, harnesses }: Audience): { folders?: string[]; harnesses?: HarnessId[] } => {
  const list = folders.split(',').map((folder) => folder.trim()).filter(Boolean)
  return { ...(list.length ? { folders: list } : {}), ...(harnesses.length ? { harnesses: [...harnesses] } : {}) }
}
