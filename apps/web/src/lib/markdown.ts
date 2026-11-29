import MarkdownIt from 'markdown-it'

/*
 * Markdown for agent replies.
 * html: false escapes any raw HTML in the text, so output is safe to render with v-html.
 * Links open in a new tab without access to this window.
 */
const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  typographer: true,
})

const defaultLinkOpen = md.renderer.rules.link_open
  ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))

md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx]!
  token.attrSet('target', '_blank')
  token.attrSet('rel', 'noopener noreferrer')
  return defaultLinkOpen(tokens, idx, options, env, self)
}

export const renderMarkdown = (text: string) => md.render(text)
