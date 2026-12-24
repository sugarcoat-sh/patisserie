import type { Heard } from './recognizer'

/**
 * Puts what's said into a draft, where the caret was, and keeps it up as it's heard better. The user may
 * go on editing meanwhile: a change elsewhere is worked around, and one to what was said makes that text
 * theirs, with what's said next going after it
 */
export class DictatedText {
  private before: string
  /** What was selected, which what's said takes the place of. Kept, as what sounded like a word may turn out not to be one */
  private selected: string
  private after: string
  private readonly said = new Map<number, string>()
  /** Stretches up to this one are the user's now, with the words of it they had when they changed it */
  private theirs: { id: number; words: string[] } = { id: -1, words: [] }
  /** The draft as last written, where what was said begins in it, and whether a space was put before that */
  public draft: string
  private start: number
  private spaced = false
  /** The end of what was said */
  private caret: number
  /** Where that was before the latest words, and whether they're the first in place of the selection */
  private moved = { from: 0, replaced: false }

  public constructor(draft: string, selectionStart = draft.length, selectionEnd = selectionStart) {
    this.before = draft.slice(0, selectionStart)
    this.selected = draft.slice(selectionStart, selectionEnd)
    this.after = draft.slice(selectionEnd)
    this.draft = draft
    this.start = selectionStart
    this.caret = selectionEnd
  }

  /** Returns the draft with it in */
  public hear({ id, text }: Heard): string {
    this.moved = { from: this.caret, replaced: false }
    if (id < this.theirs.id) return this.draft
    const first = ![...this.said.values()].some(Boolean)
    // The user changed this one while it was being said: what's come of it since still goes in
    this.said.set(id, id === this.theirs.id ? since(this.theirs.words, words(text)).join(' ') : text)
    const said = [...this.said].sort(([a], [b]) => a - b).map(([, each]) => each).filter(Boolean).join(' ')
    const selected = said ? '' : this.selected
    this.spaced = said !== '' && /\S$/.test(this.before)
    const front = this.before + selected + (this.spaced ? ' ' : '')
    this.moved.replaced = said !== '' && this.selected !== '' && first
    this.start = said ? front.length : this.before.length
    this.caret = front.length + said.length
    this.draft = front + said + (said && /^[^\s,.?!;:)]/.test(this.after) ? ' ' : '') + this.after
    return this.draft
  }

  /** Where the user's caret goes with the latest words in, from where it was before: on with them, unless it's in front of where they end */
  public follow(at: number): number {
    if (at >= this.moved.from) return at + this.caret - this.moved.from
    // Not left with them selected, or the next key would replace them
    return this.moved.replaced && at >= this.before.length ? this.caret : at
  }

  /** The user changed the draft. What was said stays as they left it if they changed that */
  public edited(draft: string): void {
    const old = this.draft
    const longer = draft.length - old.length
    this.draft = draft

    if (draft.endsWith(old.slice(this.start))) {
      // In front of it. The space between isn't theirs, or they'd have two once they type their own
      this.start += longer
      this.caret += longer
      this.before = draft.slice(0, this.spaced && draft[this.start - 1] === ' ' ? this.start - 1 : this.start)
      return
    }
    if (old.length > this.caret && draft.startsWith(old.slice(0, this.caret + 1))) {
      this.after = draft.slice(this.caret)
      return
    }

    // In it, or right behind it: what's said next goes after what they changed
    let same = 0
    while (same < old.length && old[same] === draft[same]) same++
    let sameEnd = 0
    while (sameEnd < Math.min(old.length, draft.length) - same && old[old.length - 1 - sameEnd] === draft[draft.length - 1 - sameEnd]) sameEnd++
    this.caret = Math.max(old.length - sameEnd, this.caret) + longer
    this.before = draft.slice(0, this.caret)
    this.after = draft.slice(this.caret)
    this.start = this.caret
    this.spaced = false
    this.selected = ''
    const latest = Math.max(-1, ...this.said.keys())
    if (latest >= 0) {
      const had = words(this.said.get(latest)!)
      this.theirs = { id: latest, words: latest === this.theirs.id ? [...this.theirs.words, ...had] : had }
    }
    this.said.clear()
  }
}

const words = (text: string) => text.split(' ').filter(Boolean)
const letters = (said: string[]) => said.join('').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/**
 * What comes after the words they had. A later pass may hear those a little differently ("log in", "login"),
 * so they end where what's before is most like them, letter by letter
 */
function since(had: string[], now: string[]): string[] {
  const theirs = letters(had)
  let [best, end] = [theirs.length, 0]
  // How many letters differ between all of theirs, up to each letter, and what's been gone through of the new ones
  let differ = Array.from({ length: theirs.length + 1 }, (_, i) => i)
  now.forEach((word, i) => {
    for (const letter of letters([word])) {
      const next = [differ[0]! + 1]
      for (let j = 0; j < theirs.length; j++) next.push(Math.min(next[j]! + 1, differ[j + 1]! + 1, differ[j]! + (theirs[j] === letter ? 0 : 1)))
      differ = next
    }
    if (differ[theirs.length]! <= best) [best, end] = [differ[theirs.length]!, i + 1]
  })
  return now.slice(end)
}
