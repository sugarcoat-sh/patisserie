import { computed, type ComputedRef, type Ref } from "vue";
import { back, forward, replace, slideLeft, slideRight, type createOriginScene, type OriginAction, type OriginView } from "@native-vue-router/core";

/** The scene type (the package's `OriginScene` name is taken by the component export) */
type Scene = ReturnType<typeof createOriginScene>;

export type NavigationDeps<Page extends string> = {
  scene: Scene;
  /** Recipes for pages that can be opened by name */
  pages: Record<Page, () => OriginView>;
  /** On desktop, pages are sidebar destinations rather than a stack, so they switch without sliding */
  isDesktop: Readonly<Ref<boolean>>;
}

/**
 * Opens pages in the scene from places that aren't scene pages themselves (the desktop sidebar).
 * Pages inside the scene can still navigate from their own origin with useOrigin().
 *
 * History stays shallow: Chat -> one page. Opening another page from a page replaces it,
 * so Back always returns straight to the chat.
 *
 * Desktop switches pages instantly: they're peers in the sidebar, and a directional slide
 * would suggest a hierarchy that isn't there. Mobile keeps the push / swipe-back slides.
 */
export class Navigation<Page extends string = string> {
  public readonly scene: Scene;
  public readonly pages: Record<Page, () => OriginView>;
  public readonly isDesktop: Readonly<Ref<boolean>>;

  /** The page currently in front (not mid-transition) */
  public activeNode = computed(() => this.scene.nodes.value.find((node) => node.state === 'active'));

  /** Key of the page in front: 'chat', 'settings', 'usage', 'thread-drawer', ... */
  public current: ComputedRef<string | undefined> = computed(() => this.activeNode.value?.view.key);

  public constructor(deps: NavigationDeps<Page>) {
    this.scene = deps.scene;
    this.pages = deps.pages;
    this.isDesktop = deps.isDesktop;
  }

  static async from<Page extends string>(deps: NavigationDeps<Page>): Promise<Navigation<Page>> {
    return new Navigation(deps);
  }

  public async open(page: Page): Promise<void> {
    const node = this.activeNode.value;
    if (!node || node.view.key === page) return;

    const target = this.pages[page]();
    // From the chat, push. From another page, swap it so Back still goes to the chat
    const action = node.view.key === 'chat' ? forward(target, slideLeft) : replace(target, slideLeft);
    await this.run(node.key, action);
  }

  /** Drill into a sub-page on top of the current page (e.g. Settings -> Add a device) */
  public async push(page: Page): Promise<void> {
    const node = this.activeNode.value;
    if (!node || node.view.key === page) return;
    await this.run(node.key, forward(this.pages[page](), slideLeft));
  }

  /** One step back (a sub-page returns to its page, a page to the chat) */
  public async back(): Promise<void> {
    const node = this.activeNode.value;
    if (node && this.scene.contextFor(node.key).canGoBack) await this.run(node.key, back(slideRight));
  }

  /** All the way back to the chat from whatever is in front */
  public async home(): Promise<void> {
    for (let node = this.activeNode.value; node && node.view.key !== 'chat'; node = this.activeNode.value) {
      if (!this.scene.contextFor(node.key).canGoBack) return;
      await this.run(node.key, back(slideRight));
    }
  }

  /** Animated on mobile; an instant switch on desktop */
  private async run(nodeKey: string, action: OriginAction): Promise<void> {
    if (!this.isDesktop.value) {
      await this.scene.perform(nodeKey, action);
      return;
    }
    const operation = await this.scene.begin(nodeKey, action);
    await operation.finish({ commit: true, animate: false });
  }
}
