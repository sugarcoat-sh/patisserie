/*
 * Command output as a terminal would show it. Programs that redraw a line (progress bars, spinners,
 * `docker pull`) send carriage returns, erase sequences and cursor moves; shown raw, every redraw
 * piles up as another line. This plays them onto a small screen buffer instead, and keeps colours.
 *
 * Handled: \n, \r, \b, \t, CSI K (erase in line), J (erase in display), A/B/C/D/E/F/G/H (cursor
 * moves), m (colours and styles). Other escapes (OSC titles and links, modes) are dropped.
 */

export type Style = {
  /** A CSS colour: a theme variable for the 16 standard colours, rgb() otherwise */
  fg?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
}

export type Span = { text: string; style: Style | null }
export type Line = Span[]

/** The screen keeps this many lines: older ones scroll off the top */
const MAX_LINES = 5_000
const TAB = 8

const PLAIN: Style | null = null

type Cell = { ch: string; style: Style | null }

const ansi = (index: number) => `var(--ansi-${index})`

/** Colour 0-255 of the xterm palette */
function palette(index: number): string {
  if (index < 16) return ansi(index)
  if (index < 232) {
    const n = index - 16
    const level = (value: number) => (value === 0 ? 0 : 55 + value * 40)
    return `rgb(${level(Math.floor(n / 36))}, ${level(Math.floor(n / 6) % 6)}, ${level(n % 6)})`
  }
  const grey = 8 + (index - 232) * 10
  return `rgb(${grey}, ${grey}, ${grey})`
}

/** The style after an SGR sequence's parameters */
function applySgr(style: Style | null, params: number[]): Style | null {
  let next: Style = { ...style }
  if (params.length === 0) params = [0]
  for (let index = 0; index < params.length; index++) {
    const code = params[index]!
    if (code === 0) next = {}
    else if (code === 1) next.bold = true
    else if (code === 2) next.dim = true
    else if (code === 3) next.italic = true
    else if (code === 4) next.underline = true
    else if (code === 7) next.inverse = true
    else if (code === 22) next.bold = next.dim = false
    else if (code === 23) next.italic = false
    else if (code === 24) next.underline = false
    else if (code === 27) next.inverse = false
    else if (code >= 30 && code <= 37) next.fg = ansi(code - 30)
    else if (code >= 90 && code <= 97) next.fg = ansi(code - 90 + 8)
    else if (code === 39) delete next.fg
    else if (code >= 40 && code <= 47) next.bg = ansi(code - 40)
    else if (code >= 100 && code <= 107) next.bg = ansi(code - 100 + 8)
    else if (code === 49) delete next.bg
    else if (code === 38 || code === 48) {
      const key = code === 38 ? 'fg' : 'bg'
      if (params[index + 1] === 5 && params[index + 2] !== undefined) {
        next[key] = palette(params[index + 2]!)
        index += 2
      } else if (params[index + 1] === 2 && params[index + 4] !== undefined) {
        next[key] = `rgb(${params[index + 2]}, ${params[index + 3]}, ${params[index + 4]})`
        index += 4
      }
    }
  }
  const empty = Object.values(next).every((value) => value === undefined || value === false)
  return empty ? PLAIN : next
}

/**
 * Play `input` onto a screen and return its lines. Pure: the same output always gives the same
 * lines, so it can run again on each chunk that streams in
 */
export function renderTerminal(input: string): Line[] {
  const screen: Cell[][] = [[]]
  let row = 0
  let col = 0
  let style: Style | null = PLAIN

  const line = () => {
    while (screen.length <= row) screen.push([])
    return screen[row]!
  }
  const put = (ch: string) => {
    const cells = line()
    while (cells.length < col) cells.push({ ch: ' ', style: PLAIN })
    cells[col] = { ch, style }
    col++
  }
  const newline = () => {
    row++
    col = 0
    line()
    if (screen.length > MAX_LINES) {
      const drop = screen.length - MAX_LINES
      screen.splice(0, drop)
      row -= drop
    }
  }

  for (let index = 0; index < input.length; index++) {
    const ch = input[index]!
    if (ch === '\n') newline()
    else if (ch === '\r') {
      // \r\n is just a newline
      if (input[index + 1] === '\n') continue
      col = 0
    } else if (ch === '\b') col = Math.max(0, col - 1)
    else if (ch === '\t') col = (Math.floor(col / TAB) + 1) * TAB
    else if (ch === '\x07') continue
    else if (ch === '\x1b') {
      const next = input[index + 1]
      if (next === '[') {
        // CSI: parameters, then a final byte in @-~
        let end = index + 2
        while (end < input.length && !/[@-~]/.test(input[end]!)) end++
        const body = input.slice(index + 2, end)
        const final = input[end]
        index = end
        if (final === undefined) break
        const params = body.replace(/^[?>=]/, '').split(';').map((value) => (value === '' ? NaN : Number(value)))
        const count = Number.isNaN(params[0]!) ? 1 : Math.max(1, params[0]!)
        switch (final) {
          case 'm':
            style = applySgr(style, params.filter((value) => !Number.isNaN(value)))
            break
          case 'K': {
            const cells = line()
            const mode = Number.isNaN(params[0]!) ? 0 : params[0]
            if (mode === 0) cells.length = Math.min(cells.length, col)
            else if (mode === 1) for (let i = 0; i <= col && i < cells.length; i++) cells[i] = { ch: ' ', style: PLAIN }
            else cells.length = 0
            break
          }
          case 'J': {
            const mode = Number.isNaN(params[0]!) ? 0 : params[0]
            if (mode === 2 || mode === 3) {
              screen.length = 0
              screen.push([])
              row = 0
              col = 0
            } else if (mode === 0) {
              line().length = Math.min(line().length, col)
              screen.length = row + 1
            }
            break
          }
          case 'A': row = Math.max(0, row - count); break
          case 'B': row += count; line(); break
          case 'C': col += count; break
          case 'D': col = Math.max(0, col - count); break
          case 'E': row += count; col = 0; line(); break
          case 'F': row = Math.max(0, row - count); col = 0; break
          case 'G': col = Math.max(0, count - 1); break
          case 'H':
          case 'f': {
            const wanted = Number.isNaN(params[0]!) ? 1 : params[0]!
            row = Math.max(0, wanted - 1)
            col = Math.max(0, (Number.isNaN(params[1] ?? NaN) ? 1 : params[1]!) - 1)
            line()
            break
          }
          default:
            break
        }
      } else if (next === ']') {
        // OSC: up to BEL or ST (ESC \)
        let end = index + 2
        while (end < input.length && input[end] !== '\x07' && !(input[end] === '\x1b' && input[end + 1] === '\\')) end++
        index = input[end] === '\x1b' ? end + 1 : end
      } else {
        // Two-character escapes (ESC 7, ESC 8, ESC =, ...): dropped
        index++
      }
    } else if (ch < ' ' && ch !== '\t') continue
    else put(ch)
  }

  // Trailing empty lines (a final newline) aren't shown
  while (screen.length > 1 && screen.at(-1)!.length === 0) screen.pop()
  return screen.map(toSpans)
}

function toSpans(cells: Cell[]): Line {
  const spans: Line = []
  for (const cell of cells) {
    const last = spans.at(-1)
    if (last && last.style === cell.style) last.text += cell.ch
    else spans.push({ text: cell.ch, style: cell.style })
  }
  return spans
}

/** The text alone: what a copy should give */
export function terminalText(lines: Line[]): string {
  return lines.map((line) => line.map((span) => span.text).join('')).join('\n')
}

/** Whether output has anything the plain view would get wrong */
export const needsTerminal = (text: string) => /[\r\x1b\b]/.test(text)
