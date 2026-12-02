import { inject, type ComputedRef, type InjectionKey } from 'vue'

/** The thread a conversation shows, for parts deep inside it (file links open on its node) */
export const threadIdKey: InjectionKey<ComputedRef<string | null>> = Symbol('threadId')

export const useThreadId = (): ComputedRef<string | null> | undefined => inject(threadIdKey, undefined)
