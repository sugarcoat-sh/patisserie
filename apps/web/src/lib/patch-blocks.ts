/** A block of HTML as it's shown: what it was made from, and what it became */
export type ShownBlock = { html: string; nodes: ChildNode[] }

/**
 * Show blocks of HTML in `root` in place of those there (`shown`), leaving alone each that's the same:
 * the browser needn't lay it out again, what's selected in it stays selected, and what was filled in
 * (a picture, a video playing) stays. Whatever else is in `root` isn't looked at
 */
export function patchBlocks(root: HTMLElement, blocks: string[], shown: ShownBlock[]): ShownBlock[] {
  const next = blocks.map((html, index): ShownBlock => {
    const before = shown[index]
    if (before?.html === html) return before
    const template = document.createElement('template')
    template.innerHTML = html
    const nodes = [...template.content.childNodes]
    const place = before?.nodes[0]
    if (place) place.before(template.content)
    else root.append(template.content)
    for (const node of before?.nodes ?? []) node.remove()
    return { html, nodes }
  })
  for (const { nodes } of shown.slice(blocks.length)) for (const node of nodes) node.remove()
  return next
}
