/*
 * Takes the landing page's pictures of the app from the demo, so they show the app as it is now, and
 * then the picture that comes with a link to the page (public/social.jpg), which has one of them in it:
 *
 *   npm install --no-save playwright && npx playwright install chromium
 *   npm run dev -w @patisserie/site          # in another terminal
 *   npm run shots -w @patisserie/site        # all of them, or: -- usage social
 *
 * SITE says where the dev server is (http://localhost:5173).
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const { chromium } = createRequire(import.meta.url)('playwright')
const SITE = (process.env.SITE ?? 'http://localhost:5173').replace(/\/+$/, '')
const OUT = join(import.meta.dirname, '../src/assets/shots')
const PHONE = { width: 390, height: 844 }

const waiting = (page) => page.getByRole('button', { name: 'Approve' }).waitFor()

/** Each one's window, the demo's address (see src/demo/main.ts), and what to do before it's taken. Returns what to cut it to, if not the window */
const shots = {
  hero: { size: { width: 1224, height: 740 }, query: 'pace=12', ready: waiting },
  'approval-phone': { size: { width: 390, height: 620 }, query: 'pace=12', ready: waiting },
  'question-phone': { size: PHONE, query: 'thread=postgres', ready: (page) => page.getByText('Short outage', { exact: true }).waitFor() },
  'threads-phone': {
    size: PHONE, query: 'pace=12', ready: async (page) => {
      await waiting(page)
      await page.getByRole('button', { name: 'Open threads' }).click()
    },
  },
  usage: {
    size: { width: 1180, height: 900 }, query: 'pace=12', ready: async (page) => {
      await waiting(page)
      await page.getByRole('button', { name: 'Usage' }).click()
      await page.getByText('Weekly').first().waitFor()
      return { x: 311, y: 84, width: 840, height: 451 }
    },
  },
  page: {
    size: { width: 1180, height: 900 }, query: 'thread=slow-checkout&pace=12', ready: async (page) => {
      const cached = page.frameLocator('iframe').locator('#cached')
      await cached.waitFor()
      await cached.fill('60')
      await cached.blur()
      return { x: 362, y: 176, width: 736, height: 480 }
    },
  },
}

const wanted = process.argv.slice(2)
await mkdir(OUT, { recursive: true })
const browser = await chromium.launch()
await Promise.all(Object.entries(shots).filter(([name]) => !wanted.length || wanted.includes(name)).map(async ([name, { size, query, ready }]) => {
  const page = await browser.newPage({ viewport: size, deviceScaleFactor: 2, colorScheme: 'light' })
  await page.goto(`${SITE}/demo/?theme=light&${query}`)
  const clip = await ready(page)
  // Fonts, and whatever was sliding in
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(900)
  const png = (await page.screenshot({ clip: clip ?? undefined, caret: 'hide' })).toString('base64')
  // The browser makes a WebP of it, which saves needing something that does
  const webp = await page.evaluate(async (data) => {
    const image = new Image()
    image.src = `data:image/png;base64,${data}`
    await image.decode()
    const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height })
    canvas.getContext('2d').drawImage(image, 0, 0)
    return canvas.toDataURL('image/webp', 0.88).split(',')[1]
  }, png)
  await writeFile(join(OUT, `${name}.webp`), Buffer.from(webp, 'base64'))
  console.log(`${name}.webp`)
}))

if (!wanted.length || wanted.includes('social')) {
  // The top of the page, less what's there to be pressed
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, reducedMotion: 'reduce' })
  await page.goto(SITE)
  await page.addStyleTag({ content: `
    .flap nav, .flap .button, .actions, .app iframe { display: none !important; }
    .box { padding: 1.5rem 4.5rem 0; }
    .flap { padding-block: 0.9rem; }
    .lid { padding-block: 2rem 1.75rem; }
    .lid-foot p { max-width: none; font-size: 1.5rem; }
  ` })
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(500)
  await page.screenshot({ path: join(import.meta.dirname, '../public/social.jpg'), type: 'jpeg', quality: 88 })
  console.log('social.jpg')
}
await browser.close()
