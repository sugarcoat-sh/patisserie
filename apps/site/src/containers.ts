/**
 * What an agent can reach, for each way of running threads: with no container everything on the
 * machine moves into the box. The things that change sides slide there from where they were, and the
 * page below stays put
 */
export function packBoxes(kitchen: HTMLElement): void {
  const [inside, outside] = [kitchen.querySelector('[data-place="in"]')!, kitchen.querySelector('[data-place="out"]')!]
  const loose = [...kitchen.querySelectorAll<HTMLElement>('[data-loose]')]
  const worktop = inside.closest<HTMLElement>('.worktop')!
  const still = matchMedia('(prefers-reduced-motion: reduce)')

  /** Gives the worktop the height it has with the most on it, whichever way is chosen */
  const makeRoom = () => {
    const [place, runtime] = [loose[0]!.parentElement!, kitchen.dataset.runtime]
    worktop.style.minHeight = ''
    const heights = [inside, outside].map((side) => {
      side.append(...loose)
      kitchen.dataset.runtime = side === inside ? 'host' : 'docker'
      return worktop.offsetHeight
    })
    place.append(...loose)
    kitchen.dataset.runtime = runtime
    worktop.style.minHeight = `${Math.max(...heights)}px`
  }

  const pack = (runtime: string) => {
    const from = loose.map((thing) => thing.getBoundingClientRect())
    kitchen.dataset.runtime = runtime
    const place = runtime === 'host' ? inside : outside
    if (loose[0]!.parentElement === place) return
    place.append(...loose)
    if (still.matches) return
    loose.forEach((thing, index) => {
      const to = thing.getBoundingClientRect()
      const [x, y] = [from[index]!.left - to.left, from[index]!.top - to.top]
      thing.animate(
        [{ transform: `translate(${x}px, ${y}px)` }, { transform: `translate(${x * 0.4}px, ${y * 0.4 - 28}px) rotate(${index % 2 ? 4 : -4}deg)`, offset: 0.55 }, { transform: 'none' }],
        { duration: 520, delay: index * 45, easing: 'cubic-bezier(0.3, 0.7, 0.2, 1)', fill: 'backwards' },
      )
    })
  }
  kitchen.addEventListener('change', (event) => pack((event.target as HTMLInputElement).value))
  // A browser may put back the choice from before a reload
  const chosen = kitchen.querySelector<HTMLInputElement>('input:checked')
  if (chosen) pack(chosen.value)

  let width = 0
  new ResizeObserver(() => {
    if (worktop.offsetWidth === width) return
    width = worktop.offsetWidth
    makeRoom()
  }).observe(worktop)
  void document.fonts?.ready.then(makeRoom)
}
