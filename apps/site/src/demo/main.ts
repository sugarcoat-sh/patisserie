import { createApp } from 'vue'
// Router styles first, as in the app
import '@native-vue-router/core/style.css'
import './demo.css'

import AppRoot from '@/App.vue'
import { demoApp } from './app'

/*
 * The demo's page. On its own it starts at once; in the landing page's frame (`?embedded`) it waits to
 * be told that it can be seen, so nobody misses the agent at work. Also `theme` (light, dark), `thread`
 * (the one to open) and `pace` (how many times faster agents work), which tools/shots.mjs uses.
 */
const query = new URLSearchParams(location.search)
const theme = query.get('theme')

if (query.has('embedded')) {
  document.documentElement.classList.add('embedded')
  // The composer takes the focus as a thread opens, which here would take it from the page around this one, and scroll there
  const { focus } = HTMLElement.prototype
  HTMLElement.prototype.focus = () => {}
  const giveBack = () => void (HTMLElement.prototype.focus = focus)
  for (const event of ['pointerdown', 'keydown']) addEventListener(event, giveBack, { capture: true, once: true })
}

const { app, start } = await demoApp({
  theme: theme === 'light' || theme === 'dark' ? theme : 'system',
  pace: Number(query.get('pace')) || undefined,
  thread: query.get('thread') ?? undefined,
})
createApp(AppRoot).provide('app-service', app).mount('#app')

if (query.has('embedded')) {
  addEventListener('message', ({ data, source }) => {
    if (source === parent && data === 'patisserie-demo:start') start()
  })
  parent.postMessage('patisserie-demo:ready', '*')
} else start()
