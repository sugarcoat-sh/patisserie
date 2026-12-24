import { computed, type Component, type ComputedRef } from 'vue'
import { RiBugLine, RiDeviceLine, RiFileSettingsLine, RiKey2Line, RiLinksLine, RiPlugLine, RiServerLine, RiSettings3Line, RiUserLine } from '@remixicon/vue'

import type { App } from '@/services/app'
import { waitingToAdopt } from './adoption'

import GeneralSettings from './panels/GeneralSettings.vue'
import ServersSettings from './panels/ServersSettings.vue'
import DevicesSettings from './panels/DevicesSettings.vue'
import CredentialsSettings from './panels/CredentialsSettings.vue'
import FilesSettings from './panels/FilesSettings.vue'
import ToolsSettings from './panels/ToolsSettings.vue'
import LinksSettings from './panels/LinksSettings.vue'
import AccountSettings from './panels/AccountSettings.vue'
import DeveloperSettings from './panels/DeveloperSettings.vue'

/** One group of settings: a tab in the desktop rail, a row on the mobile list that pushes its page */
export type SettingsTab = {
  id: string
  label: string
  icon: Component
  /** Something there waiting on the user (servers to adopt, link requests) */
  badge?: number
  /** The panel itself, shown beside the rail on desktop or as its own page on mobile */
  panel: Component
}

/** The groups of settings, in order. Developer only shows in developer mode */
export const settingsTabs = (app: App): ComputedRef<SettingsTab[]> => computed(() => [
  { id: 'general', label: 'General', icon: RiSettings3Line, panel: GeneralSettings },
  { id: 'servers', label: 'Servers', icon: RiServerLine, badge: waitingToAdopt(app).length || undefined, panel: ServersSettings },
  { id: 'devices', label: 'Devices', icon: RiDeviceLine, panel: DevicesSettings },
  { id: 'credentials', label: 'Credentials', icon: RiKey2Line, panel: CredentialsSettings },
  { id: 'tools', label: 'Skills & MCP', icon: RiPlugLine, panel: ToolsSettings },
  { id: 'files', label: 'Files', icon: RiFileSettingsLine, panel: FilesSettings },
  { id: 'links', label: 'Links', icon: RiLinksLine, badge: app.mesh.view.value?.linkRequests?.length || undefined, panel: LinksSettings },
  { id: 'account', label: 'Account', icon: RiUserLine, panel: AccountSettings },
  ...(app.settings.devMode.value ? [{ id: 'developer', label: 'Developer', icon: RiBugLine, panel: DeveloperSettings }] : []),
])
