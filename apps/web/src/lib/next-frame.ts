/** How long to wait for a frame that may not come: a window that's hidden, or covered, draws none */
const NO_FRAME_MS = 250

/** Do something with the next frame the browser draws, or soon anyway when it isn't drawing any */
export function nextFrame(task: () => void): void {
  if (typeof requestAnimationFrame !== 'function') return void setTimeout(task)
  let done = false
  const run = () => {
    if (done) return
    done = true
    clearTimeout(timer)
    task()
  }
  const timer = setTimeout(run, NO_FRAME_MS)
  requestAnimationFrame(run)
}
