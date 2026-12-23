import path from 'node:path'
import { defineConfig, searchForWorkspaceRoot, type Plugin } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'

/** Where the app is published, for links to it and the desktop downloads beside it */
process.env.VITE_APP_URL ??= 'https://patisserie.sugarcoat.sh'
/** Where this page is published, if that's settled: search engines and link previews only take whole addresses */
const SITE_URL = process.env.SITE_URL?.replace(/\/*$/, '/')

const here = (file: string) => path.resolve(import.meta.dirname, file)

/** The headline is the first thing to see: have its lettering come with the page, not after the styles that ask for it */
const preloadLettering: Plugin = {
  name: 'preload-lettering',
  transformIndexHtml: {
    order: 'post',
    handler: (_html, { bundle, path: page }) => Object.keys(bundle ?? {})
      .filter((file) => page === '/index.html' && /sansita-latin-900.*\.woff2$/.test(file))
      .map((file) => ({ tag: 'link', injectTo: 'head-prepend' as const, attrs: { rel: 'preload', as: 'font', type: 'font/woff2', crossorigin: '', href: `./${file}` } })),
  },
}

/** The app has its fonts from Google. Looking at a landing page shouldn't tell them who you are: the demo brings its own (demo.css) */
const ownFonts: Plugin = {
  name: 'own-fonts',
  enforce: 'pre',
  transform: {
    filter: { id: /\/src\/demo\/demo\.css(?:\?|$)/ },
    handler: (code) => ({ code: code.replace(/@import\s+(?:url\()?(['"])https:\/\/fonts\.googleapis\.com.*?\1\)?\s*;/g, ''), map: null }),
  },
}

/** What says where the page is, and has its picture (public/social.jpg) come with a link to it */
const siteAddress: Plugin = {
  name: 'site-address',
  transformIndexHtml: (_html, { path: page }) => (!SITE_URL || page !== '/index.html' ? [] : [
    { tag: 'link', attrs: { rel: 'canonical', href: SITE_URL } },
    { tag: 'meta', attrs: { property: 'og:url', content: SITE_URL } },
    { tag: 'meta', attrs: { property: 'og:image', content: `${SITE_URL}social.jpg` } },
    { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
    { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
    { tag: 'meta', attrs: { property: 'og:image:alt', content: 'Coding agents, boxed to go: the inside of a pink pastry box, with the Patisserie app in it.' } },
  ]),
}

export default defineConfig({
  // Relative addresses: the same build works at the root of a domain or in a folder of one
  base: './',
  // For the demo (demo/), which is the app from apps/web. The landing page itself uses neither
  plugins: [vue(), tailwindcss(), ownFonts, preloadLettering, siteAddress],
  resolve: { alias: { '@': here('../web/src') } },
  build: {
    rolldownOptions: { input: { index: here('index.html'), demo: here('demo/index.html') } },
  },
  server: {
    host: true,
    allowedHosts: true,
    fs: { allow: [searchForWorkspaceRoot(process.cwd())] },
  },
})
