import { createApp } from 'vue'
// Router styles first so the app stylesheet can override them
import '@native-vue-router/core/style.css'
import './style.css'
import App from './App.vue'
import { App as AppService } from './services/app'
import { pages, scene } from './scene'

import { watchForUpdates } from './lib/app-update'
import { speechEngine } from './lib/dictation/engine'
import { openFromNotifications } from './lib/notification-tap'

// Offline use (tools/service-worker.ts), and noticing a newer version
watchForUpdates();

const appService = await AppService.from({ scene, pages }, speechEngine());
// A notification tapped while the app was closed or open
openFromNotifications((threadId) => appService.notifications.open(threadId));

const app = createApp(App);
app.provide('app-service', appService);
app.mount('#app')
