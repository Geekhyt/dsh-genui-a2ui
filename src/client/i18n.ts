import { useSyncExternalStore } from 'react'
import {
  RUNTIME_MESSAGES,
  type RuntimeUiMessages,
  resolveClientLocale,
  SHELL_MESSAGES,
  type ShellUiMessages,
  subscribeUiLocaleOverride,
  type UiLocale,
} from '../shared/i18n.ts'
import { notifySubscribers } from './notify.ts'

interface SharedLocaleObserverState {
  readonly listeners: Set<() => void>
  observer: MutationObserver | null
  overrideUnsub: (() => void) | null
  languageHandler: (() => void) | null
}

function getSharedLocaleState(): SharedLocaleObserverState {
  const key = '__dshA2uiClientLocale__'
  const bag = globalThis as unknown as Record<string, SharedLocaleObserverState | undefined>
  let state = bag[key]
  if (!state) {
    state = {
      listeners: new Set<() => void>(),
      observer: null,
      overrideUnsub: null,
      languageHandler: null,
    }
    bag[key] = state
  }
  return state
}

export function subscribeClientLocale(listener: () => void): () => void {
  const state = getSharedLocaleState()
  const notify = () => {
    notifySubscribers(state.listeners, 'Locale')
  }
  state.listeners.add(listener)
  if (state.overrideUnsub === null) {
    state.overrideUnsub = subscribeUiLocaleOverride(notify)
  }
  if (
    state.observer === null &&
    typeof document !== 'undefined' &&
    typeof MutationObserver !== 'undefined' &&
    document.documentElement
  ) {
    state.observer = new MutationObserver(notify)
    state.observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['lang'],
    })
  }
  if (
    state.languageHandler === null &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    state.languageHandler = notify
    window.addEventListener('languagechange', notify)
  }
  return () => {
    state.listeners.delete(listener)
    if (state.listeners.size === 0) {
      state.observer?.disconnect()
      state.observer = null
      state.overrideUnsub?.()
      state.overrideUnsub = null
      if (
        state.languageHandler !== null &&
        typeof window !== 'undefined' &&
        typeof window.removeEventListener === 'function'
      ) {
        window.removeEventListener('languagechange', state.languageHandler)
        state.languageHandler = null
      }
    }
  }
}

export function useUiLocale(): UiLocale {
  return useSyncExternalStore(subscribeClientLocale, resolveClientLocale, resolveClientLocale)
}

export function useShellMessages(): ShellUiMessages {
  return SHELL_MESSAGES[useUiLocale()]
}

export function useRuntimeMessages(): RuntimeUiMessages {
  return RUNTIME_MESSAGES[useUiLocale()]
}
