import type { Item } from '@patisserie/core'

/*
 * Images in what harnesses report, as `image` items. Each adapter finds them its own way; the shapes of
 * the image blocks themselves are shared: Anthropic's (`source: { type: 'base64', media_type, data }`)
 * and MCP's or pi's (`data`, `mimeType`).
 */

type ImageBlock = { type: 'image'; data?: string; mimeType?: string; source?: { type?: string; media_type?: string; data?: string } }

/** The images among a tool result's content blocks, as items beside the tool call `toolItemId` */
export function imagesIn(content: unknown, toolItemId: string, caption: string, parentItemId?: string): Item[] {
  if (!Array.isArray(content)) return []
  return content.flatMap((block: ImageBlock, index): Item[] => {
    if (block?.type !== 'image') return []
    const data = block.data ?? (block.source?.type === 'base64' ? block.source.data : undefined)
    const mimeType = block.mimeType ?? block.source?.media_type
    if (!data) return []
    return [{ id: `${toolItemId}:image:${index}`, status: 'completed', parentItemId, kind: 'image', source: 'tool', data, mimeType, caption }]
  })
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i

/** Whether a path names an image file, by its extension */
export const isImagePath = (path: string) => IMAGE_FILE.test(path)

/** Content blocks with their images' data replaced, so a tool's raw output stays small */
export function withoutImageData(content: unknown): unknown {
  if (!Array.isArray(content)) return content
  return content.map((block: ImageBlock) => (block?.type === 'image' ? { type: 'image', mimeType: block.mimeType ?? block.source?.media_type } : block))
}
