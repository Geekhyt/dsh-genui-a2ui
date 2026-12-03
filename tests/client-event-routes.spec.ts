import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: undefined,
  Checkbox: undefined,
  Input: undefined,
  Pill: undefined,
  SegmentedTabs: undefined,
  Tag: undefined,
  Modal: undefined,
  Menu: undefined,
  Tooltip: undefined,
  CodeBlock: undefined,
  JsonTree: undefined,
  DisclosureRow: undefined,
  MarkdownText: undefined,
  IconAppsAddOutlineRegular: undefined,
  IconSearchOutlineRegular: undefined,
}))

import { apply as applyClient } from '../src/client/index.ts'

describe('client conversation event routes', () => {
  it('registers direct and PTC dispatch event routes during client apply()', () => {
    const cleanups: (() => void)[] = []
    let registeredDef: { readonly match?: Record<string, (evt: unknown) => unknown> } | undefined
    const ctx = {
      slots: {
        inject: () => () => {},
        register: () => () => {},
      },
      sessions: {},
      uiConversation: {
        events: {
          register: (def: { readonly match?: Record<string, (evt: unknown) => unknown> }) => {
            registeredDef = def
            return () => {}
          },
        },
        userText: { register: () => () => {} },
        binding: () => ({
          target: () => ({ subscribe: () => () => {}, getSnapshot: () => undefined }),
        }),
      },
      inject: () => {},
      effect(setup: () => () => void) {
        const teardown = setup()
        cleanups.push(teardown)
        return teardown
      },
    }

    try {
      applyClient(ctx as never)
      const routes = registeredDef?.match
      expect(routes).toBeDefined()
      expect(Object.keys(routes ?? {}).sort()).toEqual([
        'tool/call',
        'tool/ptc-dispatch',
        'tool/ptc-dispatch-start',
        'tool/result',
      ])
      expect(
        routes?.['tool/ptc-dispatch']?.({
          type: 'tool/ptc-dispatch',
          seq: 5,
          data: {
            subCallId: 'rc:ptc:1',
            name: 'a2ui_render',
            isError: false,
            meta: { kind: 'dsh-a2ui', version: 1, messages: [{}] },
          },
        }),
      ).toEqual({ id: 'rc:ptc:1', role: 'start' })
    } finally {
      while (cleanups.length > 0) cleanups.pop()!()
    }
  })
})
