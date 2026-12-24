/** Sounds of thinking. Not "mm-hmm", which is an answer, nor "er" and "ah", which may be words */
const FILLER = /^(?:um+|uh+m*|erm+|hmm+)([,.?!…]*)$/i
const SENTENCE_END = /[.?!…]$/

/** What was said without its ums and uhs, with the capitals and full stops that were theirs passed on */
export function tidy(text: string): string {
  const words: string[] = []
  /** The next word begins the sentence in place of a filler */
  let begins = false
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const mark = FILLER.exec(word)?.[1]
    const last = words.at(-1)
    if (mark === undefined) {
      words.push(begins ? word.charAt(0).toUpperCase() + word.slice(1) : word)
      begins = false
    } else if (last === undefined || SENTENCE_END.test(last)) begins = true
    else if (SENTENCE_END.test(mark)) words[words.length - 1] = last.replace(/,$/, '') + mark
  }
  return words.join(' ')
}
