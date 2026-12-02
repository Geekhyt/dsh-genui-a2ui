import { useSyncExternalStore } from 'react'
import { notifySubscribers } from './notify.ts'

export const DARK_ATTR = 'data-ds-dark-theme'

export function isDarkTheme(): boolean {
  return typeof document !== 'undefined' && document.body?.hasAttribute(DARK_ATTR) === true
}

interface SharedThemeObserverState {
  readonly listeners: Set<() => void>
  observer: MutationObserver | null
}

function getSharedThemeState(): SharedThemeObserverState {
  const key = '__dshA2uiThemeObserver__'
  const bag = globalThis as unknown as Record<string, SharedThemeObserverState | undefined>
  let state = bag[key]
  if (!state) {
    state = { listeners: new Set<() => void>(), observer: null }
    bag[key] = state
  }
  return state
}

export function subscribeDarkTheme(listener: () => void): () => void {
  if (
    typeof document === 'undefined' ||
    typeof MutationObserver === 'undefined' ||
    !document.body
  ) {
    return () => {}
  }
  const state = getSharedThemeState()
  state.listeners.add(listener)
  if (state.observer === null) {
    state.observer = new MutationObserver(() => {
      notifySubscribers(state.listeners, 'Theme')
    })
    state.observer.observe(document.body, {
      attributes: true,
      attributeFilter: [DARK_ATTR],
    })
  }
  return () => {
    state.listeners.delete(listener)
    if (state.listeners.size === 0 && state.observer !== null) {
      state.observer.disconnect()
      state.observer = null
    }
  }
}

export function useDarkTheme(): boolean {
  return useSyncExternalStore(subscribeDarkTheme, isDarkTheme, () => false)
}
