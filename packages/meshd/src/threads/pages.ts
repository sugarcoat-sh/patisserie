import { readFileSync, statSync } from 'node:fs'
import { isUtf8 } from 'node:buffer'
import { basename, extname, resolve } from 'node:path'

/*
 * Pages the agent shows the user in the conversation (`meshd show-page`): a chart, an interactive
 * demo, a mockup. One self-contained HTML file, copied when it's shown, so changing or deleting it
 * afterwards doesn't change what the conversation showed; showing it again shows a new version. The
 * app runs it in a sandboxed frame.
 *
 * The command reads the file itself, as the agent's user, and hands meshd the HTML: meshd may be
 * root (in a thread's container), and mustn't show the user a file the agent couldn't read.
 */

export const SHOW_USAGE = `Usage: meshd show-page [--title <text>] <file.html>
  Show the user an HTML page in the conversation, above your reply. It must be one self-contained
  file: styles and scripts inline (or from a CDN), images as data: URLs. Showing the same file
  again shows a new version of the page`

/** The biggest page shown: the app reads it whole */
export const PAGE_MAX_BYTES = 5 * 1024 * 1024

export type ShowArgs = { file: string; title?: string }

/** A page as the command hands it to meshd */
export type ShownPage = ShowArgs & { html: string }

/** `cwd`: where the command ran, which a relative path is from */
export function parseShowArgs(cwd: string, argv: string[]): ShowArgs {
  let title: string | undefined
  const words: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--title') {
      title = argv[++index]
      if (title === undefined) throw new Error(`--title needs a value\n\n${SHOW_USAGE}`)
    } else if (arg === '--') {
      words.push(...argv.slice(index + 1))
      break
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option ${arg}\n\n${SHOW_USAGE}`)
    } else {
      words.push(arg)
    }
  }
  if (words.length !== 1) throw new Error(`Which file?\n\n${SHOW_USAGE}`)
  return { file: resolve(cwd || '/', words[0]!), ...(title?.trim() ? { title: title.trim().slice(0, 200) } : {}) }
}

/** The page's HTML, once it's checked to be one that can be shown */
export function readPage(file: string): string {
  const info = (() => {
    try {
      return statSync(file)
    } catch {
      throw new Error(`Can’t open ${file}`)
    }
  })()
  if (!info.isFile()) throw new Error(`${file} isn’t a file`)
  if (!['.html', '.htm'].includes(extname(file).toLowerCase())) throw new Error(`${basename(file)} isn’t an .html file`)
  if (info.size > PAGE_MAX_BYTES) throw new Error(`${basename(file)} is ${Math.ceil(info.size / 1024 / 1024)} MB; a page can be at most ${PAGE_MAX_BYTES / 1024 / 1024} MB. Load big libraries from a CDN rather than inlining them`)
  const bytes = readFileSync(file)
  if (!isUtf8(bytes)) throw new Error(`${basename(file)} isn’t UTF-8 text`)
  return bytes.toString('utf8')
}

/** The page's <title>, if it has one */
export function pageTitle(html: string): string | undefined {
  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.replace(/\s+/g, ' ').trim()
  return title ? decodeEntities(title).slice(0, 200) : undefined
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ' }
const decodeEntities = (text: string) => text.replace(/&(#\d+|#x[\da-f]+|\w+);/gi, (whole, name: string) => {
  if (name[0] === '#') {
    const code = name[1]?.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  }
  return ENTITIES[name.toLowerCase()] ?? whole
})

/** What the agent is told about showing pages */
export function pagesContext(cli: string): string {
  return [
    `To show the user something visual or interactive in the conversation (a chart, a diagram, an interactive demo or explainer, a UI mockup), write it as one self-contained .html file and run \`${cli} show-page <file.html>\`; it appears inline in the chat, above your reply.`,
    'Inline your CSS and JavaScript (libraries may load from cdn.jsdelivr.net, unpkg.com, cdnjs.cloudflare.com or esm.sh) and use data: URLs for images: the page can’t fetch anything else, and has no access to the network or the files around it.',
    'It is shown in the app’s colours: CSS variables such as var(--background), var(--foreground), var(--muted), var(--muted-foreground), var(--border), var(--primary), var(--brand) and var(--chart-1) to var(--chart-5) are set for it, light or dark, with a transparent page background; use them rather than fixed colours.',
    'To change a page, edit the same file and show it again: the user sees it as a new version of the page, and can go back to earlier ones.',
    'A page can keep what the user does with it: `window.patisserie.setState(<JSON-able value>)` saves it (at most 16 KB), `window.patisserie.state` holds what was saved when the page loads (or null), so it comes back as they left it; and you are told what each page saved with the next message they send you.',
    'Save what you would want to know of their use of it (the inputs they chose, the result), not the page’s data.',
    '`window.patisserie.send("<text>")` sends you a message as the user, when they click something in the page (a "Use these numbers" button, say).',
    'Only use this for something worth seeing; an ordinary HTML file the user asks you for is just a file.',
  ].join(' ')
}

/**
 * What the agent is told about showing images and videos: the app shows a markdown image of a file in
 * a reply from the thread's node, and plays a video's
 */
export function mediaContext(): string {
  return [
    'To show the user an image or a video file you made or found (a screenshot, a screen recording, a rendered clip), put it in your reply as a markdown image of its path, such as `![The new onboarding flow](out/demo.mp4)`: it shows (or plays) inline in the chat.',
    'Videos play as MP4 (H.264), WebM or MOV; convert others first.',
  ].join(' ')
}
