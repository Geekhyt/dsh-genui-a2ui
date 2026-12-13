import { describe, expect, it } from 'vitest'
import { createAskTool, PendingAskRegistry } from '../src/host/ask-tool.ts'
import { findDeepestFunctionCallSites } from '../src/host/depth-diagnostics.ts'
import { createGenerator, SurfaceSessions } from '../src/host/generator.ts'
import { createRenderTool, isSubagentCall } from '../src/host/render-tool.ts'
import { A2UI_SYSTEM_GUIDANCE } from '../src/index.ts'
import { evaluateCalcExpression } from '../src/shared/calc-engine.ts'
import { A2UI_LIMITS } from '../src/shared/catalog-schema.ts'
import {
  desugarExpressConcat,
  estimateExpressExpansionSize,
  findDangerousCompiledKey,
  flattenChainedCalc,
} from '../src/shared/express-preprocess.ts'
import { escapeCurrencyDollarsForMarkdown } from '../src/shared/markdown-currency.ts'
import { referencesObscuredPointer } from '../src/shared/redaction.ts'

describe('a2ui_render host tool', () => {
  it('compiles a fresh Express program into v1.0 createSurface messages and presentationMeta', async () => {
    const sessions = new SurfaceSessions(createGenerator())
    const tool = createRenderTool(sessions)

    const value = await tool.execute(
      {
        title: '预算面板',
        ui: ['surface("budget")', '$/total = 1280', 'root = Card(Text("预算总计"))'].join('\n'),
      },
      { agent: { session: { id: 'sess-1' } } },
    )

    expect(value.status).toBe('rendered')
    expect(value.title).toBe('预算面板')
    expect(value.surfaceIds).toEqual(['budget'])
    expect(value.messages.length).toBeGreaterThan(0)

    const meta = tool.output.presentationMeta({}, value)
    expect(meta.kind).toBe('dsh-a2ui')
    expect(meta.version).toBe(1)
    expect(meta.surfaceIds).toEqual(['budget'])
    expect(meta.messages).toEqual(value.messages)

    const renderedText = tool.output.render({}, value)
    expect(renderedText[0]?.text).toContain('budget')
    expect(renderedText[0]?.text).toContain('BELOW')
    expect(renderedText[0]?.text).toContain('never above')
  })

  it('accepts compact Table pageSize values of 1 and 2 while still rejecting 0', async () => {
    const sessions = new SurfaceSessions(createGenerator())
    const tool = createRenderTool(sessions)
    const exec = { agent: { session: { id: 'sess-table-pagesize' } } }

    const ok2 = await tool.execute(
      {
        ui: [
          'surface("gpu_cmp")',
          '$/rows = [{ gpu: "H100", tok: 265 }, { gpu: "A100", tok: 146 }]',
          'root = Table($/rows, title="GPU 对比", pageSize=2)',
        ].join('\n'),
      },
      exec,
    )
    expect(ok2.status).toBe('rendered')

    const ok1 = await tool.execute(
      {
        ui: [
          'surface("gpu_cmp_1")',
          '$/rows = [{ gpu: "H100", tok: 265 }, { gpu: "A100", tok: 146 }]',
          'root = Table($/rows, pageSize=1)',
        ].join('\n'),
      },
      exec,
    )
    expect(ok1.status).toBe('rendered')

    await expect(
      tool.execute(
        {
          ui: [
            'surface("gpu_cmp_0")',
            '$/rows = [{ gpu: "H100", tok: 265 }]',
            'root = Table($/rows, pageSize=0)',
          ].join('\n'),
        },
        exec,
      ),
    ).rejects.toThrow(/pageSize/)
  })

  it('maintains per-session RendererState so surface("id", update=true) emits update messages', async () => {
    const sessions = new SurfaceSessions(createGenerator())
    const tool = createRenderTool(sessions)
    const exec = { agent: { session: { id: 'sess-update' } } }

    await tool.execute({ ui: 'surface("calc")\n$/count = "1"\nroot = Card(Text($/count))' }, exec)

    const second = await tool.execute({ ui: 'surface("calc", update=true)\n$/count = "2"' }, exec)

    expect(second.surfaceIds).toEqual(['calc'])
    expect(JSON.stringify(second.messages)).toContain('updateDataModel')
  })

  it('rejects unknown components with actionable diagnostics and preserves prior session state', async () => {
    const sessions = new SurfaceSessions(createGenerator())
    const tool = createRenderTool(sessions)
    const exec = { agent: { session: { id: 'sess-rollback' } } }

    await tool.execute({ ui: 'surface("main")\n$/ok = "yes"\nroot = Card(Text($/ok))' }, exec)

    await expect(
      tool.execute({ ui: 'surface("main", update=true)\nroot = NonExistentWidget(foo=1)' }, exec),
    ).rejects.toThrow(/rejected/)

    const recovered = await tool.execute(
      { ui: 'surface("main", update=true)\n$/ok = "recovered"' },
      exec,
    )
    expect(recovered.surfaceIds).toEqual(['main'])
  })

  it('tolerates accidental <a2ui> tags, markdown fences, or JSON-stringified args', async () => {
    const sessions = new SurfaceSessions(createGenerator())
    const tool = createRenderTool(sessions)

    const wrapped = JSON.stringify({
      title: '容错测试',
      ui: '<a2ui>\n```a2ui\nsurface("wrap")\nroot = Text("hello")\n```\n</a2ui>',
    })
    const res = await tool.execute(wrapped, { agent: { session: { id: 'sess-wrap' } } })
    expect(res.surfaceIds).toEqual(['wrap'])
    expect(res.title).toBe('容错测试')
  })

  it('enforces subagent guard, per-turn repair cap, and maxUiChars safety limits', async () => {
    const sessions = new SurfaceSessions(createGenerator())
    const tool = createRenderTool(sessions)
    expect(tool.description).toContain('Mermaid')
    expect(tool.description).toContain('Accordion')
    expect(tool.description).toContain('JsonTree')
    expect(tool.description).toContain('FileTree')

    await expect(
      tool.execute({ ui: 'surface("sub")\nroot = Text("hi")' }, { parentCallId: 'call_parent_1' }),
    ).rejects.toThrow(/subagent/)

    const disposedExec = { agent: { session: { id: 'sess-disposed' } } }
    await expect(
      tool.execute({ ui: 'surface("bad")\nroot = NopeWidget()' }, disposedExec),
    ).rejects.toThrow(new RegExp(`retry 1/${A2UI_LIMITS.maxRepairsPerTurn}`))
    sessions.forget('sess-disposed')
    await expect(
      tool.execute({ ui: 'surface("bad")\nroot = NopeWidget()' }, disposedExec),
    ).rejects.toThrow(new RegExp(`retry 1/${A2UI_LIMITS.maxRepairsPerTurn}`))

    const exec = { agent: { session: { id: 'sess-cap' } } }
    for (let i = 1; i <= A2UI_LIMITS.maxRepairsPerTurn; i++) {
      await expect(
        tool.execute({ ui: 'surface("bad")\nroot = NopeWidget()' }, exec),
      ).rejects.toThrow(new RegExp(`retry ${i}/${A2UI_LIMITS.maxRepairsPerTurn}`))
    }
    await expect(tool.execute({ ui: 'surface("bad")\nroot = NopeWidget()' }, exec)).rejects.toThrow(
      /STOP calling a2ui_render/,
    )

    const hugeUi = `surface("huge")\nroot = Text("${'x'.repeat(A2UI_LIMITS.maxUiChars + 100)}")`
    await expect(
      tool.execute({ ui: hugeUi }, { agent: { session: { id: 'sess-huge' } } }),
    ).rejects.toThrow(/exceeds maximum/)
  })

  it('hardens redaction depth, delete/recreate KvEditor tracking, per-surface isolation, and compiled key depth', async () => {
    let deepExpr: unknown = { path: '/secret' }
    for (let i = 0; i < 10; i++) deepExpr = { call: 'id', args: { v: deepExpr } }
    expect(referencesObscuredPointer(deepExpr, new Set(['/secret']))).toBe(true)

    let extremeExpr: unknown = { path: '/safe' }
    for (let i = 0; i < 30; i++) extremeExpr = { call: 'id', args: { v: extremeExpr } }
    expect(referencesObscuredPointer(extremeExpr, new Set(['/secret']))).toBe(true)

    const sessions = new SurfaceSessions(createGenerator())
    const sid = 'sess-redaction-recreate'
    sessions.compile(
      sid,
      'surface("kv_s")\n$/env = [{ key: "PUBLIC", value: "ok" }]\nroot = Card(KvEditor(items=$/env))',
    )
    sessions.compile(
      sid,
      'deleteSurface("kv_s")\nsurface("kv_s")\n$/env = [{ key: "DB_TOKEN", value: "tok-999" }]\nroot = Card(KvEditor(items=$/env))',
    )
    expect(sessions.getSessionRedactionState(sid).obscuredPointers.has('/env/0/value')).toBe(true)

    let deepProto: Record<string, unknown> = Object.defineProperty({}, '__proto__', {
      value: { polluted: true },
      enumerable: true,
    })
    for (let i = 0; i < 50; i++) deepProto = { nested: deepProto }
    expect(findDangerousCompiledKey(deepProto)).not.toBeNull()

    const asks = new PendingAskRegistry()
    const perSurface = new Map<string, Set<string>>([['login', new Set(['/value'])]])
    const pending = asks.wait({
      sessionId: 'sess-iso',
      callId: 'call-iso',
      defaultSurfaceId: 'project',
      allowedSurfaceIds: ['project', 'login'],
      obscuredPointers: new Set(['/value']),
      obscuredPointersBySurface: perSurface,
      timeoutSeconds: -1,
    })
    expect(
      asks.settle('sess-iso', {
        callId: 'call-iso',
        action: 'save',
        surfaceId: 'project',
        userMessage: 'project=alpha secret=hunter2-secret',
        dataModels: {
          project: { value: 'alpha-project' },
          login: { value: 'hunter2-secret' },
        },
      }),
    ).toBe(true)
    const outcome = await pending
    expect(outcome.status).toBe('answered')
    if (outcome.status === 'answered') {
      expect((outcome.dataModels.project as Record<string, unknown>).value).toBe('alpha-project')
      expect((outcome.dataModels.login as Record<string, unknown>).value).toBeUndefined()
      expect(outcome.userMessage).not.toContain('hunter2-secret')
    }
  })

  it('fixes compiler preprocess edge cases, safe integer calc, markdown currency spans, and Fast-Path prompt signatures', () => {
    expect(evaluateCalcExpression('a', { a: Number.MAX_SAFE_INTEGER })).toBe(
      Number.MAX_SAFE_INTEGER,
    )

    const flatBool = flattenChainedCalc(
      'surface("b")\n$/a = 1\nx = calc("a + 1", { a: $/a })\ny = calc("true ? x : 0", { x: x })\nroot = Text(y)',
    )
    expect(flatBool).toContain('true ?')

    const multiConcat = desugarExpressConcat(
      'surface("m")\n$/a = 1\nroot = Stat(\n  "L",\n  formatNumber($/a) + " GB"\n)',
    )
    expect(multiConcat).toContain('concat([formatNumber($/a), " GB"])')

    expect(
      estimateExpressExpansionSize('surface("x")\n$/a = 1\nroot = Table($/items)', 64_000),
    ).toBeLessThan(1000)

    const sites = findDeepestFunctionCallSites(
      'surface("d")\nroot = Card(\n  title = "ok",\n  child = Text("hi")\n)',
    )
    expect(sites).toBeDefined()

    expect(escapeCurrencyDollarsForMarkdown('```foo``` $50 and $100')).toBe(
      '```foo``` \\$50 and \\$100',
    )
    expect(escapeCurrencyDollarsForMarkdown('set $0$ and $1$')).toBe('set $0$ and $1$')
    expect(escapeCurrencyDollarsForMarkdown('  ~~~\n  $100\n  ~~~')).toBe('  ~~~\n  $100\n  ~~~')
    expect(escapeCurrencyDollarsForMarkdown('$100M($x+1$)')).toBe('\\$100M($x+1$)')
    expect(escapeCurrencyDollarsForMarkdown('`a `` b` $50 and $100')).toBe(
      '`a `` b` \\$50 and \\$100',
    )

    expect(A2UI_SYSTEM_GUIDANCE).toContain('Button(child, variant?, action)')
    expect(A2UI_SYSTEM_GUIDANCE).toContain(
      'Select(label, options, value=$/str, placeholder?, searchable?)',
    )
  })
})

describe('Issue #29: forked, rewind, and side main sessions vs delegated subagents', () => {
  const issue29RenderPayload = {
    title: 'A2UI 主会话身份核验',
    ui: 'surface("a2ui-identity-check")\nroot = Callout("主会话展示测试", tone="info")',
  }

  const allowedMainCases = [
    {
      label: 'historical ordinary fork',
      sid: 'sess-fork',
      exec: {
        agent: {
          session: {
            header: { id: 'sess-fork', parentSession: 'sess-main', isSeeded: true },
          },
        },
      },
    },
    {
      label: 'rewind session',
      sid: 'sess-rewind',
      exec: {
        agent: {
          session: {
            header: { id: 'sess-rewind', parentSession: 'sess-main', origin: 'rewind' },
          },
        },
      },
    },
    {
      label: 'side conversation',
      sid: 'sess-side',
      exec: {
        agent: {
          session: {
            header: { id: 'sess-side', parentSession: 'sess-main', origin: 'side' },
          },
        },
      },
    },
    {
      label: 'flat session parentId',
      sid: 'sess-fork-flat',
      exec: {
        agent: {
          session: {
            id: 'sess-fork-flat',
            parentId: 'sess-main',
          },
        },
      },
    },
  ]

  const blockedSubagentCases = [
    {
      label: 'header origin=subagent',
      exec: {
        agent: {
          session: {
            header: { parentSession: 'sess-main', origin: 'subagent' },
          },
        },
      },
    },
    {
      label: 'session origin=subagent',
      exec: {
        agent: {
          session: {
            id: 'sess-sub-origin',
            origin: 'subagent',
          },
        },
      },
    },
    {
      label: 'header delegationDepth=1',
      exec: {
        agent: {
          session: {
            header: { parentSession: 'sess-main', delegationDepth: 1 },
          },
        },
      },
    },
    {
      label: 'options subagentDepth=1',
      exec: {
        agent: {
          options: { subagentDepth: 1 },
        },
      },
    },
  ]

  const boundaryNonSubagentCases = [
    { agent: { session: { header: { delegationDepth: 0 } } } },
    { agent: { options: { subagentDepth: 0 } } },
    { agent: { session: { header: { delegationDepth: -1 } } } },
    { agent: { session: { header: { delegationDepth: Number.NaN } } } },
    { agent: { session: { header: { origin: '  ' } } } },
    { agent: { session: { header: { origin: 'user' } } } },
  ]

  it('returns false in isSubagentCall for forked, rewind, side, and boundary non-subagent sessions while blocking delegated subagents', () => {
    for (const item of allowedMainCases) {
      expect(isSubagentCall(item.exec), item.label).toBe(false)
    }
    for (const item of blockedSubagentCases) {
      expect(isSubagentCall(item.exec), item.label).toBe(true)
    }
    for (const exec of boundaryNonSubagentCases) {
      expect(isSubagentCall(exec)).toBe(false)
    }
  })

  it('allows a2ui_render for forked, rewind, and side main sessions while rejecting delegated subagents', async () => {
    const sessions = new SurfaceSessions(createGenerator())
    const renderTool = createRenderTool(sessions)

    for (const item of allowedMainCases) {
      const rendered = await renderTool.execute(issue29RenderPayload, item.exec)
      expect(rendered.status, item.label).toBe('rendered')
      expect(rendered.title, item.label).toBe('A2UI 主会话身份核验')
      expect(rendered.surfaceIds, item.label).toEqual(['a2ui-identity-check'])
    }

    for (const item of blockedSubagentCases) {
      await expect(renderTool.execute(issue29RenderPayload, item.exec), item.label).rejects.toThrow(
        /subagent/,
      )
    }
  })

  it('allows a2ui_ask for forked, rewind, and side main sessions while rejecting delegated subagents', async () => {
    const sessions = new SurfaceSessions(createGenerator())
    const asks = new PendingAskRegistry()
    const askTool = createAskTool(sessions, asks)
    const askPayload = {
      title: '分叉会话交互确认',
      ui: 'surface("ask_fork")\nroot = Card(Button(Text("确认"), action=Event("confirm")))',
    }

    for (const item of allowedMainCases) {
      const callId = `call_${item.sid}`
      const pending = askTool.execute(askPayload, { callId, ...item.exec })
      const settled = asks.settle(item.sid, {
        callId,
        action: 'confirm',
        surfaceId: 'ask_fork',
      })
      const result = await pending
      expect(settled, item.label).toBe(true)
      expect(result.status, item.label).toBe('answered')
      expect(result.action, item.label).toBe('confirm')
    }

    for (const item of blockedSubagentCases) {
      await expect(askTool.execute(askPayload, item.exec), item.label).rejects.toThrow(/subagent/)
    }
  })
})
