import { createApp } from 'vue'
// Router styles first so the app stylesheet can override them
import '@native-vue-router/core/style.css'
import './style.css'
import App from './App.vue'
import { App as AppService } from './services/app'
import { pages, scene } from './scene'

// Offline use (tools/service-worker.ts): the built app only, so development always shows the latest
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch((error) => console.warn('No offline use:', error));
}

const appService = await AppService.from({ scene, pages });

const app = createApp(App);
app.provide('app-service', appService);
app.mount('#app')
