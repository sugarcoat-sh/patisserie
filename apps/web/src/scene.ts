import { createOriginScene, originView } from '@native-vue-router/core'

import ChatPage from '@/pages/ChatPage.vue'
import SettingsPage from '@/pages/SettingsPage.vue'
import UsageMetrics from '@/pages/UsageMetrics.vue'
import AddDevicePage from '@/pages/AddDevicePage.vue'

/*
 * The app's single navigation scene. There is no route table: ChatPage is the
 * root, and every other page (settings, usage, the mobile thread drawer) is
 * pushed from whichever mounted page originates it via useOrigin(), or by the
 * Navigation service for chrome outside the scene (the desktop sidebar).
 */
export const scene = createOriginScene({
  initial: originView(ChatPage, undefined, { key: 'chat', name: 'Chat' }),
})

/** Pages that can be opened from anywhere (by name), as fresh recipes each time */
export const pages = {
  settings: () => originView(SettingsPage, undefined, { key: 'settings', name: 'Settings' }),
  usage: () => originView(UsageMetrics, undefined, { key: 'usage', name: 'Usage' }),
  'add-device': () => originView(AddDevicePage, undefined, { key: 'add-device', name: 'Add a device' }),
}

export type PageName = keyof typeof pages
