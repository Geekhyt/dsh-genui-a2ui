import { describe, expect, it } from 'vitest'
import { assertSafeSvg, isSafeStaticSvgImage } from '../src/client/mermaid-safe.ts'
import {
  loadSurfaceDraft,
  removeSurfaceDraftsBySurface,
  sanitizeDataModel,
  saveSurfaceDraft,
} from '../src/client/persistence.ts'
import { StreamingExpressSession } from '../src/client/runtime/streaming.ts'
import { A2UI_LIMITS } from '../src/shared/catalog-schema.ts'

describe('StreamingExpressSession', () => {
  it('progressively emits createSurface and update messages as an unwrapped ui string grows', () => {
    const session = new StreamingExpressSession()
    const full = [
      'surface("demo")',
      '$/user = "DeepSeek"',
      'root = Card(Column([',
      '  Text("### 欢迎使用 A2UI 1.0"),',
      '  TextField(label="用户名", value=$/user),',
      '  Button(Text("提交"), variant="primary", action=Event("submit", {user: $/user}))',
      ']))',
    ].join('\n')

    let prefix = ''
    let firstEmissionAt = -1
    let lastCount = 0

    for (let i = 0; i < full.length; i += 12) {
      prefix = full.slice(0, i + 12)
      const snap = session.advance(prefix)
      if (snap.messages.length > 0 && firstEmissionAt < 0) {
        firstEmissionAt = prefix.length
      }
      expect(snap.messages.length).toBeGreaterThanOrEqual(lastCount)
      lastCount = snap.messages.length
    }

    const finalSnap = session.advance(full, true)
    expect(firstEmissionAt).toBeGreaterThan(0)
    expect(firstEmissionAt).toBeLessThan(full.length)
    expect(finalSnap.surfaceIds).toEqual(['demo'])
    expect(finalSnap.messages.length).toBeGreaterThanOrEqual(2)
  })

  it('validates emitted messages even with trailing syntax errors and enforces maxSurfacesPerCall', () => {
    const session = new StreamingExpressSession()
    const oversized = [
      'surface("big")',
      `$/blob = "${'a'.repeat(A2UI_LIMITS.maxDataModelBytes + 4096)}"`,
      'root = Card(Text("ok"))',
      'broken(((',
    ].join('\n')
    const snap = session.advance(oversized, true)
    expect(snap.messages).toEqual([])
    expect(snap.error).toBeTruthy()

    const tooMany = new StreamingExpressSession()
    const manySurfaces = Array.from(
      { length: A2UI_LIMITS.maxSurfacesPerCall + 2 },
      (_, i) => `surface("s_${i}")\nroot = Text("hi")`,
    ).join('\n')
    const manySnap = tooMany.advance(manySurfaces, true)
    expect(manySnap.messages).toEqual([])
    expect(manySnap.error).toMatch(/maximum surfaces/i)
  })

  it('rejects quote-adjacent SVG event handlers, style @import, and unsafe static SVG tags without DOMParser', () => {
    expect(() =>
      assertSafeSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><rect id="x"onload="alert(1)"/></svg>',
      ),
    ).toThrow(/sanitization check/i)
    expect(() =>
      assertSafeSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.example/a.css");</style></svg>',
      ),
    ).toThrow(/sanitization check/i)
    expect(() =>
      assertSafeSvg('<svg xmlns="http://www.w3.org/2000/svg"><rect data-onclick="safe"/></svg>'),
    ).not.toThrow()

    expect(
      isSafeStaticSvgImage(
        '<svg xmlns="http://www.w3.org/2000/svg"><img src="https://evil.example/p.png"/></svg>',
      ),
    ).toBe(false)
    expect(
      isSafeStaticSvgImage(
        '<svg xmlns="http://www.w3.org/2000/svg"><dialog open>hi</dialog></svg>',
      ),
    ).toBe(false)
    expect(
      isSafeStaticSvgImage(
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" fill="red"/></svg>',
      ),
    ).toBe(true)
  })

  it('isolates draft keys with encoded :: segments and preserves memory fallback on QuotaExceededError', () => {
    saveSurfaceDraft('sess-delim::ask::call42', 'main', 'fp1', { field: 'keep-me' })
    saveSurfaceDraft('sess-delim', 'ask', 'fp1', { field: 'remove-me' })
    removeSurfaceDraftsBySurface('sess-delim', 'ask')
    expect(loadSurfaceDraft('sess-delim', 'ask', 'fp1')).toBeNull()
    expect(loadSurfaceDraft('sess-delim::ask::call42', 'main', 'fp1')).toEqual({ field: 'keep-me' })
    removeSurfaceDraftsBySurface('sess-delim::ask::call42', 'main')

    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    const store = new Map<string, string>()
    let failWrites = false
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          if (failWrites) throw new Error('QuotaExceededError')
          store.set(k, v)
        },
        removeItem: (k: string) => {
          store.delete(k)
        },
      },
    })
    try {
      saveSurfaceDraft('sess-quota', 's1', 'fp1', { v: 1 })
      saveSurfaceDraft('sess-quota', 's2', 'fp1', { v: 2 })
      failWrites = true
      expect(loadSurfaceDraft('sess-quota', 's1', 'fp1')).toEqual({ v: 1 })
      expect(loadSurfaceDraft('sess-quota', 's2', 'fp1')).toEqual({ v: 2 })
    } finally {
      failWrites = false
      removeSurfaceDraftsBySurface('sess-quota', 's1')
      removeSurfaceDraftsBySurface('sess-quota', 's2')
      if (prevStorage) {
        Object.defineProperty(globalThis, 'localStorage', prevStorage)
      } else {
        delete (globalThis as Record<string, unknown>).localStorage
      }
    }
  })

  it('strips shorthand KV secret aliases (k/label + v/val) including short secrets, PINs, and booleans in sanitizeDataModel', () => {
    const cleaned = sanitizeDataModel({
      entries: [
        { k: 'api_key', v: '123' },
        { label: 'pin', val: 12345 },
        { k: 'secret_flag', v: true },
        { k: 'env', v: 'prod' },
      ],
    })
    expect(cleaned).toEqual({
      entries: [{ k: 'api_key' }, { label: 'pin' }, { k: 'secret_flag' }, { k: 'env', v: 'prod' }],
    })
  })
})
