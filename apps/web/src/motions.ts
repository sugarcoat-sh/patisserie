import { defineOriginChoreography } from '@native-vue-router/core'

/*
 * Mobile thread drawer.
 * The drawer is a real scene entry pushed over the chat. At rest the chat stays
 * visible (dimmed and inert) in the strip the drawer doesn't cover, via persistAtRest.
 * Open and close are reciprocal: close at progress 0 matches open at progress 1 exactly.
 */

/** Drawer width as CSS. Must match drawerWidth() so the panel and the motion line up. */
export const DRAWER_WIDTH_CSS = 'min(85%, 340px)'

/** Drawer width in px for a given scene width. Mirrors DRAWER_WIDTH_CSS. */
const drawerWidth = (sceneWidth: number) => Math.min(sceneWidth * 0.85, 340)

/** How far the exposed chat is dimmed while the drawer is open */
const DIM = 0.12

export const threadDrawerOpen = defineOriginChoreography({
  name: 'thread-drawer-open',
  persistAtRest: true,
  commitThreshold: 0.3,
  commitVelocity: 0.65,
  effects: ({ progress, viewport }) => {
    const width = drawerWidth(viewport.width)
    return {
      // Chat slides along with the drawer and dims
      source: {
        transform: `translate3d(${progress * width}px, 0, 0)`,
        style: { filter: `brightness(${1 - progress * DIM})` },
      },
      // Drawer slides in from the left edge
      target: {
        transform: `translate3d(${(progress - 1) * width}px, 0, 0)`,
      },
    }
  },
})

export const threadDrawerClose = defineOriginChoreography({
  name: 'thread-drawer-close',
  commitThreshold: 0.3,
  commitVelocity: 0.65,
  effects: ({ progress, viewport }) => {
    const width = drawerWidth(viewport.width)
    return {
      // Drawer slides back out to the left
      source: {
        transform: `translate3d(${-progress * width}px, 0, 0)`,
      },
      // Chat returns to the full screen and undims
      target: {
        transform: `translate3d(${(1 - progress) * width}px, 0, 0)`,
        style: { filter: `brightness(${1 - (1 - progress) * DIM})` },
      },
    }
  },
})
