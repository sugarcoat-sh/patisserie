import MarkdownIt from 'markdown-it'
import type Token from 'markdown-it/lib/token.mjs'

import { ABSOLUTE_PATH, fileHref, looksLikeFile, videoType } from './file-links'

/*
 * Markdown for agent replies.
 * html: false escapes any raw HTML in the text, so output is safe to render with v-html.
 * Links open in a new tab without access to this window.
 * File paths (in code spans, links, or plain absolute paths) become file links: `a.file-link` with
 * the path in `data-file-path`, which the message opens in the file viewer (see TextMessagePart).
 * Images of files likewise: `img.file-image`, filled in from the thread's node. An "image" of a
 * video file (`![demo](out/demo.mp4)`) is a `span.file-video`, where the message plays it.
 */
const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  typographer: true,
})

// file: URLs are files on the thread's node: never followed (links get href="#", images no src), so allowed
const defaultValidateLink = md.validateLink.bind(md)
md.validateLink = (url) => /^file:\/\//i.test(url.trim()) || defaultValidateLink(url)

const defaultLinkOpen = md.renderer.rules.link_open
  ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))

md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx]!
  const file = token.meta?.file as string | undefined
  if (file) {
    token.attrSet('href', '#')
    token.attrSet('class', 'file-link')
    token.attrSet('data-file-path', file)
    token.attrSet('title', `${file} · right-click for more`)
  } else {
    token.attrSet('target', '_blank')
    token.attrSet('rel', 'noopener noreferrer')
  }
  return defaultLinkOpen(tokens, idx, options, env, self)
}

/*
 * An image whose source is a file (`![chart](out/chart.png)`) can't be fetched by the browser: it's on
 * the thread's node. It renders with no src, its path in `data-file-path`; the message reads it with
 * fs.read and fills it in (see TextMessagePart). Images on the web load as usual
 */
const defaultImage = md.renderer.rules.image!
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx]!
  const path = imageFile(token.attrGet('src') ?? '')
  if (!path) return defaultImage(tokens, idx, options, env, self)
  const alt = md.utils.escapeHtml(self.renderInlineAsText(token.children ?? [], options, env))
  // A span (it's within a paragraph), which the message fills with a player (see VideoView)
  if (videoType(path)) return `<span class="file-video" data-file-path="${md.utils.escapeHtml(path)}" data-caption="${alt}"></span>`
  return `<img class="file-image" data-file-path="${md.utils.escapeHtml(path)}" alt="${alt}" title="${md.utils.escapeHtml(path)}">`
}

/** An image's source as a file path: anything that isn't a URL (an image's source is a file, spaces and all) */
function imageFile(src: string): string | null {
  if (/^file:\/\//i.test(src)) return fileHref(src)
  if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//') || src.startsWith('#')) return null
  try {
    return decodeURIComponent(src)
  } catch {
    return src
  }
}

/** A link to a file, around whatever tokens it holds */
function fileLink(state: { Token: typeof Token }, path: string, inner: Token[]): Token[] {
  const open = new state.Token('link_open', 'a', 1)
  open.attrs = [['href', '#']]
  open.meta = { file: path }
  const close = new state.Token('link_close', 'a', -1)
  return [open, ...inner, close]
}

md.core.ruler.push('file_links', (state) => {
  for (const block of state.tokens) {
    if (block.type !== 'inline' || !block.children) continue
    const children: Token[] = []
    let insideLink = 0
    for (let index = 0; index < block.children.length; index++) {
      const token = block.children[index]!
      if (token.type === 'link_open') {
        insideLink++
        const href = token.attrGet('href') ?? ''
        const text = block.children[index + 1]?.type === 'text' ? block.children[index + 1]!.content : ''
        // linkify turns `main.ts` into http://main.ts (.ts is a domain): the text says what it was
        const autolinked = token.markup === 'linkify' && !/^[a-z]+:\/\//i.test(text) && !/^www\./i.test(text)
        const path = autolinked ? (looksLikeFile(text) ? text : null) : fileHref(href)
        if (path) token.meta = { ...token.meta, file: path }
        children.push(token)
      } else if (token.type === 'link_close') {
        insideLink--
        children.push(token)
      } else if (insideLink === 0 && token.type === 'code_inline' && looksLikeFile(token.content)) {
        children.push(...fileLink(state, token.content, [token]))
      } else if (insideLink === 0 && token.type === 'text' && ABSOLUTE_PATH.test(token.content)) {
        ABSOLUTE_PATH.lastIndex = 0
        let last = 0
        for (const match of token.content.matchAll(ABSOLUTE_PATH)) {
          const start = match.index!
          if (start > last) children.push(textToken(state, token.content.slice(last, start)))
          const text = textToken(state, match[0])
          children.push(...fileLink(state, match[0], [text]))
          last = start + match[0].length
        }
        if (last < token.content.length) children.push(textToken(state, token.content.slice(last)))
      } else {
        children.push(token)
      }
    }
    block.children = children
  }
})

function textToken(state: { Token: typeof Token }, content: string): Token {
  const token = new state.Token('text', '', 0)
  token.content = content
  return token
}

export const renderMarkdown = (text: string) => md.render(text)

/**
 * The same, a block (a paragraph, a list, a table) at a time: together they're what `renderMarkdown`
 * gives. While a reply streams in, only its last block or so is any different from a moment ago
 */
export function renderMarkdownBlocks(text: string): string[] {
  const env = {}
  const tokens = md.parse(text, env)
  const blocks: string[] = []
  let start = 0
  let depth = 0
  tokens.forEach((token, index) => {
    depth += token.nesting
    if (depth > 0) return
    blocks.push(md.renderer.render(tokens.slice(start, index + 1), md.options, env))
    start = index + 1
  })
  return blocks
}
