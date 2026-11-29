import type { InjectionKey, Ref } from 'vue'

/**
 * Whether the scene page a component lives in is the active, interactive one.
 * Goes false the moment the page starts moving away (a drawer opening, a page pushed over it),
 * so floating UI like menus and popovers can close instead of hanging over the next page.
 */
export const pageActiveKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol('page-active')
