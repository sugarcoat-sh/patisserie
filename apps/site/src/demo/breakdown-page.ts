import inter from '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?inline'

/** The page an agent in the demo made: where checkout's time goes, and what a cache would save. In the app's colours, as pages are told to be */
export const breakdownPage = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Where checkout spends its time</title>
<style>
  @font-face { font-family: Inter; font-weight: 100 900; src: url(${inter}) format('woff2'); }
  body { margin: 0; padding: 20px; font: 14px/1.45 var(--font-sans); color: var(--foreground); }
  h1 { font-size: 15px; font-weight: 600; margin: 0 0 2px; }
  .total { color: var(--muted-foreground); margin: 0 0 18px; }
  .total b { color: var(--foreground); font-variant-numeric: tabular-nums; }
  .row { display: grid; grid-template-columns: 5.5rem 1fr 4rem; gap: 10px; align-items: center; margin: 7px 0; }
  .row span:last-child { text-align: right; font-variant-numeric: tabular-nums; color: var(--muted-foreground); }
  .bar { height: 18px; border-radius: 0 4px 4px 0; background: var(--brand); transition: width .25s; min-width: 2px; }
  .bar.rest { background: color-mix(in oklab, var(--brand) 38%, var(--muted)); }
  label { display: grid; gap: 6px; margin-top: 20px; padding-top: 16px; border-top: 1px solid var(--border); }
  input { width: 100%; accent-color: var(--brand); }
</style>
<h1>Where checkout spends its time</h1>
<p class="total">Median, last 24 hours: <b id="total"></b></p>
<div id="rows"></div>
<label><span>Stock answers served from a cache: <b id="share"></b></span>
  <input id="cached" type="range" min="0" max="95" step="5" aria-label="Share of stock answers served from a cache">
</label>
<script>
  const steps = [['Stock', 412], ['Payment', 318], ['Email', 141], ['Tax', 96], ['Render', 58]]
  const cached = document.getElementById('cached')
  cached.value = (window.patisserie && window.patisserie.state && window.patisserie.state.cached) || 0
  const draw = () => {
    const share = cached.value / 100
    const now = steps.map(([name, ms]) => [name, name === 'Stock' ? Math.round(ms * (1 - share) + 6 * share) : ms])
    document.getElementById('rows').innerHTML = now.map(([name, ms]) =>
      '<div class="row"><span>' + name + '</span><div class="bar' + (name === 'Stock' ? '' : ' rest') + '" style="width:' + ms / 4.12 + '%"></div><span>' + ms + ' ms</span></div>').join('')
    document.getElementById('total').textContent = now.reduce((sum, step) => sum + step[1], 0).toLocaleString('en-GB') + ' ms'
    document.getElementById('share').textContent = cached.value + '%'
  }
  cached.addEventListener('input', draw)
  cached.addEventListener('change', () => window.patisserie && window.patisserie.setState({ cached: Number(cached.value) }))
  draw()
</script>
</html>`
