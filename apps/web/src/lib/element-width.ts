import { onBeforeUnmount, ref, watch, type Ref } from 'vue'

/** How wide an element is, as it changes: for charts, which are drawn to their size so their text isn't stretched with them */
export function useElementWidth(element: Ref<Element | null>): Ref<number> {
  const width = ref(0)
  const observer = new ResizeObserver(([entry]) => {
    if (entry) width.value = Math.round(entry.contentRect.width)
  })
  watch(element, (now, before) => {
    if (before) observer.unobserve(before)
    if (now) observer.observe(now)
  }, { flush: 'post', immediate: true })
  onBeforeUnmount(() => observer.disconnect())
  return width
}
