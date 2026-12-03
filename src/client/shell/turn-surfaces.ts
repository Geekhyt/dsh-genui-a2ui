import type { AgentToRendererMessage } from '@a2ui/agent'
import {
  ASK_TOOL,
  normalizePlacement,
  RENDER_TOOL,
  type SurfacePlacement,
} from '../../shared/constants.ts'
import type { AskMeta, RenderMeta } from '../../shared/wire-types.ts'

export const A2UI_SURFACE_NODE_KIND = 'a2ui-surface'

export interface SettledA2uiCall {
  readonly callId: string
  readonly turn: number
  readonly seq: number
  readonly title: string | null
  readonly placement: SurfacePlacement
  readonly surfaceIds: readonly string[]
  readonly messages: readonly AgentToRendererMessage[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractSurfaceIds(messages: readonly AgentToRendererMessage[]): string[] {
  const ids = new Set<string>()
  for (const msg of messages) {
    if (!isRecord(msg)) continue
    for (const val of Object.values(msg)) {
      if (isRecord(val) && typeof val.surfaceId === 'string') {
        ids.add(val.surfaceId)
      }
    }
  }
  return [...ids]
}

export function parseRenderMeta(meta: unknown): RenderMeta | null {
  if (!isRecord(meta)) return null
  if (meta.kind !== undefined && meta.kind !== 'dsh-a2ui') return null
  if (meta.version !== 1 || !Array.isArray(meta.messages)) return null
  const messages = meta.messages.filter((m): m is AgentToRendererMessage => isRecord(m))
  if (messages.length === 0) return null
  const title =
    typeof meta.title === 'string' && meta.title.trim() !== '' ? meta.title.trim() : null
  const placement = normalizePlacement(meta.placement)
  const surfaceIds = Array.isArray(meta.surfaceIds)
    ? meta.surfaceIds.filter((s): s is string => typeof s === 'string')
    : extractSurfaceIds(messages)
  return {
    kind: 'dsh-a2ui',
    version: 1,
    title,
    placement,
    surfaceIds,
    messages,
  }
}

export function parseAskMeta(meta: unknown): AskMeta | null {
  if (!isRecord(meta) || meta.kind !== 'dsh-a2ui-ask' || meta.version !== 1) return null
  if (!Array.isArray(meta.messages)) return null
  const messages = meta.messages.filter((m): m is AgentToRendererMessage => isRecord(m))
  if (messages.length === 0) return null
  const status = meta.status
  if (status !== 'answered' && status !== 'skipped' && status !== 'timed_out') return null
  return {
    kind: 'dsh-a2ui-ask',
    version: 1,
    status,
    callId: typeof meta.callId === 'string' ? meta.callId : '',
    title: typeof meta.title === 'string' && meta.title.trim() !== '' ? meta.title.trim() : null,
    action: typeof meta.action === 'string' ? meta.action : null,
    userMessage: typeof meta.userMessage === 'string' ? meta.userMessage : null,
    context: isRecord(meta.context) ? meta.context : null,
    surfaceIds: Array.isArray(meta.surfaceIds)
      ? meta.surfaceIds.filter((s): s is string => typeof s === 'string')
      : extractSurfaceIds(messages),
    messages,
  }
}

interface ConversationEvent {
  readonly type: string
  readonly seq: number
  readonly surfaceOp?: string
  readonly data?: Record<string, unknown>
}

interface EventMatch {
  readonly event: ConversationEvent
  readonly location: {
    readonly kind?: string
    readonly turn?: { readonly turn?: number; readonly status?: string }
  }
}

interface NodeContext {
  readonly key: string
  readonly id: string
  readonly start?: EventMatch
  readonly matches: readonly EventMatch[]
  readonly state?: {
    readonly isRenderTool: boolean
    readonly settled?: SettledA2uiCall
  }
}

function turnNumberOf(match: EventMatch | undefined): number {
  const fromLoc = match?.location?.turn?.turn
  if (typeof fromLoc === 'number') return fromLoc
  const fromData = match?.event.data?.turn
  return typeof fromData === 'number' ? fromData : 0
}

function extractSettledFromResult(
  match: EventMatch,
  requireExplicitKind: boolean,
): SettledA2uiCall | undefined {
  const event = match.event
  const data = event.data
  if (!isRecord(data)) return undefined
  let callId = ''
  if (event.type === 'tool/result') {
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return undefined
    const message = data.message
    if (!isRecord(message) || message.isError === true) return undefined
    const source = message.source
    callId = isRecord(source) && typeof source.callId === 'string' ? source.callId : ''
  } else if (event.type === 'tool/ptc-dispatch') {
    if (data.isError === true) return undefined
    callId = typeof data.subCallId === 'string' ? data.subCallId : ''
  } else {
    return undefined
  }
  if (callId === '') return undefined
  if (requireExplicitKind && (!isRecord(data.meta) || data.meta.kind !== 'dsh-a2ui'))
    return undefined
  const meta = parseRenderMeta(data.meta)
  if (meta === null) return undefined
  return {
    callId,
    turn: turnNumberOf(match),
    seq: event.seq,
    title: meta.title,
    placement: meta.placement,
    surfaceIds: meta.surfaceIds,
    messages: meta.messages,
  }
}

export const a2uiSurfaceNodeDefinition = {
  kind: A2UI_SURFACE_NODE_KIND,
  target: 'chat',
  match: (event: ConversationEvent) => {
    const data = event.data
    if (!isRecord(data)) return null
    if (
      event.type === 'tool/call' &&
      data.name === RENDER_TOOL &&
      typeof data.callId === 'string' &&
      data.callId !== ''
    ) {
      return { id: data.callId, role: 'start' as const }
    }
    if (event.type === 'tool/result') {
      const msg = data.message
      const source = isRecord(msg) ? msg.source : undefined
      const callId = isRecord(source) && typeof source.callId === 'string' ? source.callId : ''
      if (callId === '') return null
      if (isRecord(data.meta) && data.meta.kind === 'dsh-a2ui') {
        return { id: callId, role: 'start' as const }
      }
      return { id: callId, role: 'update' as const }
    }
    if (
      event.type === 'tool/ptc-dispatch-start' &&
      data.name === RENDER_TOOL &&
      typeof data.subCallId === 'string' &&
      data.subCallId !== ''
    ) {
      return { id: data.subCallId, role: 'start' as const }
    }
    if (event.type === 'tool/ptc-dispatch') {
      if (data.isError === true || !isRecord(data.meta)) return null
      const subCallId = typeof data.subCallId === 'string' ? data.subCallId : ''
      if (subCallId === '') return null
      if (data.meta.kind === 'dsh-a2ui') {
        return { id: subCallId, role: 'start' as const }
      }
      return data.name === RENDER_TOOL ? { id: subCallId, role: 'update' as const } : null
    }
    return null
  },
  start: (_ctx: unknown, match: EventMatch) => {
    if (match.event.type === 'tool/call' || match.event.type === 'tool/ptc-dispatch-start') {
      return { isRenderTool: true }
    }
    const settled = extractSettledFromResult(match, true)
    return settled !== undefined ? { isRenderTool: true, settled } : { isRenderTool: false }
  },
  update: (ctx: NodeContext, match: EventMatch) => {
    const prev = ctx.state ?? { isRenderTool: false }
    if (!prev.isRenderTool) {
      const standalone = extractSettledFromResult(match, true)
      return standalone !== undefined ? { isRenderTool: true, settled: standalone } : prev
    }
    const settled = extractSettledFromResult(match, false)
    return settled !== undefined ? { ...prev, settled } : prev
  },
  buildViewNode: (ctx: NodeContext) => {
    const settled = ctx.state?.settled
    const anchorMatch = ctx.start ?? ctx.matches[0]
    if (settled === undefined || anchorMatch === undefined) return null
    return {
      key: ctx.key,
      kind: A2UI_SURFACE_NODE_KIND,
      id: ctx.id,
      target: 'chat',
      anchorSeq: settled.seq,
      location: anchorMatch.location,
      visibility: 'hidden' as const,
      data: settled,
    }
  },
}

export interface ChatTargetSnapshot {
  readonly order?: readonly string[]
  readonly nodes: {
    get?(key: string): { readonly kind: string } | undefined
    values(): Iterable<{
      readonly kind: string
      readonly id?: string
      readonly anchorSeq: number
      readonly location?: { readonly turn?: { readonly turn?: number; readonly status?: string } }
      readonly data: unknown
    }>
  }
}

export function isChatTimelineActive(snapshot: ChatTargetSnapshot | undefined): boolean {
  if (snapshot === undefined) return false
  if (Array.isArray(snapshot.order) && typeof snapshot.nodes.get === 'function') {
    return snapshot.order.some((key) => snapshot.nodes.get!(key)?.kind !== 'command')
  }
  for (const node of snapshot.nodes.values()) {
    if (node.kind !== 'command') return true
  }
  return false
}

const MAX_SUBCALL_DEPTH = 12

interface RawToolCallBlock {
  readonly kind?: string
  readonly phase?: string
  readonly seq?: unknown
  readonly callId?: unknown
  readonly name?: unknown
  readonly interrupted?: boolean
  readonly args?: {
    text?(field: string): string | undefined
  }
  readonly subCalls?: readonly RawToolCallBlock[]
}

function isToolCallBlock(value: unknown): value is RawToolCallBlock {
  return isRecord(value)
}

function findToolCallBlock(
  block: unknown,
  callId: string,
  preceding?: { maxSeq: number | undefined },
  depth = 0,
): RawToolCallBlock | undefined {
  if (!isToolCallBlock(block) || depth > MAX_SUBCALL_DEPTH) return undefined
  if (block.callId === callId) return block
  if (preceding !== undefined && typeof block.seq === 'number') {
    preceding.maxSeq =
      preceding.maxSeq === undefined ? block.seq : Math.max(preceding.maxSeq, block.seq)
  }
  const subCalls = block.subCalls
  if (!Array.isArray(subCalls)) return undefined
  for (let i = 0; i < subCalls.length; i += 1) {
    const found = findToolCallBlock(subCalls[i], callId, preceding, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

export function isTurnClosedForCall(
  snapshot: ChatTargetSnapshot | undefined,
  callId: string,
): boolean {
  if (snapshot === undefined || callId === '') return false
  for (const node of snapshot.nodes.values()) {
    if (node.kind === A2UI_SURFACE_NODE_KIND) {
      const data = node.data as SettledA2uiCall | undefined
      if (node.id === callId || data?.callId === callId) {
        return node.location?.turn?.status === 'closed'
      }
      continue
    }
    if (node.kind === 'tool-call') {
      const root = isRecord(node.data) ? node.data.root : undefined
      if (node.id === callId || findToolCallBlock(root, callId) !== undefined) {
        return node.location?.turn?.status === 'closed'
      }
    }
  }
  return false
}

const orderedCallsCache = new WeakMap<ChatTargetSnapshot, readonly SettledA2uiCall[]>()

function collectOrderedCalls(snapshot: ChatTargetSnapshot | undefined): readonly SettledA2uiCall[] {
  if (snapshot === undefined) return []
  const cached = orderedCallsCache.get(snapshot)
  if (cached !== undefined) return cached
  const calls: SettledA2uiCall[] = []
  for (const node of snapshot.nodes.values()) {
    if (node.kind !== A2UI_SURFACE_NODE_KIND) continue
    const data = node.data as SettledA2uiCall | undefined
    if (data !== undefined) {
      calls.push({
        ...data,
        placement: data.placement ?? 'answer',
      })
    }
  }
  calls.sort((a, b) => a.seq - b.seq)
  orderedCallsCache.set(snapshot, calls)
  return calls
}

export function filterMessagesBySurfaceIds(
  messages: readonly AgentToRendererMessage[],
  allowedIds: ReadonlySet<string>,
): AgentToRendererMessage[] {
  if (allowedIds.size === 0) return []
  const out: AgentToRendererMessage[] = []
  for (const msg of messages) {
    if (!isRecord(msg)) continue
    let keep = false
    for (const val of Object.values(msg)) {
      if (isRecord(val) && typeof val.surfaceId === 'string' && allowedIds.has(val.surfaceId)) {
        keep = true
        break
      }
    }
    if (keep) out.push(msg)
  }
  return out
}

export function resolveSessionMessages(
  snapshot: ChatTargetSnapshot | undefined,
): AgentToRendererMessage[] {
  return collectOrderedCalls(snapshot).flatMap((c) => c.messages)
}

export function findCallSeq(
  snapshot: ChatTargetSnapshot | undefined,
  callId: string,
): number | undefined {
  if (snapshot === undefined || callId === '') return undefined
  let best: number | undefined
  for (const node of snapshot.nodes.values()) {
    if (node.kind === A2UI_SURFACE_NODE_KIND) {
      const data = node.data as SettledA2uiCall | undefined
      if (node.id === callId || data?.callId === callId) {
        const seq = typeof data?.seq === 'number' ? data.seq : node.anchorSeq
        best = best === undefined ? seq : Math.max(best, seq)
      }
      continue
    }
    if (node.kind === 'tool-call') {
      const root = isRecord(node.data) ? node.data.root : undefined
      const preceding: { maxSeq: number | undefined } = { maxSeq: undefined }
      const matched = findToolCallBlock(root, callId, preceding)
      if (matched !== undefined || node.id === callId) {
        if (typeof matched?.seq === 'number') {
          best = best === undefined ? matched.seq : Math.max(best, matched.seq)
        } else if (preceding.maxSeq !== undefined) {
          const bound = Math.max(node.anchorSeq, preceding.maxSeq + 1)
          best = best === undefined ? bound : Math.max(best, bound)
        } else if (best === undefined) {
          best = node.anchorSeq
        }
      }
    }
  }
  return best
}

export function resolveSupersededSurfaceIdsAfterCall(
  snapshot: ChatTargetSnapshot | undefined,
  surfaceIds: readonly string[],
  callSeq: number | undefined,
): ReadonlySet<string> {
  if (snapshot === undefined || callSeq === undefined || surfaceIds.length === 0) {
    return new Set()
  }
  const targetSet = new Set(surfaceIds)
  const superseded = new Set<string>()
  for (const call of collectOrderedCalls(snapshot)) {
    if (call.seq <= callSeq) continue
    for (const id of call.surfaceIds) {
      if (targetSet.has(id)) superseded.add(id)
    }
    for (const msg of call.messages) {
      const del = (msg as { deleteSurface?: { surfaceId?: unknown } }).deleteSurface
      if (del && typeof del.surfaceId === 'string' && targetSet.has(del.surfaceId)) {
        superseded.add(del.surfaceId)
      }
    }
  }
  return superseded
}

export function buildReplayMessagesForSurfaceCall(
  snapshot: ChatTargetSnapshot | undefined,
  currentMessages: readonly AgentToRendererMessage[],
  targetSurfaceIds: readonly string[] | ReadonlySet<string>,
  beforeSeq?: number,
): readonly AgentToRendererMessage[] {
  const targets =
    targetSurfaceIds instanceof Set ? [...targetSurfaceIds] : [...new Set(targetSurfaceIds)]
  if (targets.length === 0) return currentMessages
  const createdInCurrent = new Set<string>()
  for (const msg of currentMessages) {
    if (!isRecord(msg)) continue
    const created = (msg as Record<string, unknown>).createSurface
    if (isRecord(created) && typeof created.surfaceId === 'string') {
      createdInCurrent.add(created.surfaceId)
    }
  }
  const missingIds = new Set<string>()
  for (const id of targets) {
    if (!createdInCurrent.has(id)) missingIds.add(id)
  }
  if (missingIds.size === 0) return currentMessages
  const priorCalls = collectOrderedCalls(snapshot).filter(
    (call) => beforeSeq === undefined || call.seq < beforeSeq,
  )
  const prior = filterMessagesBySurfaceIds(
    priorCalls.flatMap((call) => call.messages),
    missingIds,
  )
  return prior.length > 0 ? [...prior, ...currentMessages] : currentMessages
}

export interface TurnTailBatch {
  readonly title: string | null
  readonly surfaceTitles: ReadonlyMap<string, string>
  readonly visibleSurfaceIds: ReadonlySet<string>
  readonly supersededSurfaceIds: ReadonlySet<string>
  readonly messages: readonly AgentToRendererMessage[]
  readonly latestSeq: number
  readonly superseded: boolean
  readonly allSuperseded: boolean
}

function buildVisibleSurfaceTitles(
  titles: ReadonlyMap<string, string>,
  visibleIds: ReadonlySet<string>,
): { readonly surfaceTitles: ReadonlyMap<string, string>; readonly sharedTitle: string | null } {
  const surfaceTitles = new Map<string, string>()
  const uniqueTitles = new Set<string>()
  for (const id of visibleIds) {
    const t = titles.get(id)
    if (t !== undefined) {
      surfaceTitles.set(id, t)
      uniqueTitles.add(t)
    }
  }
  if (visibleIds.size === 1) {
    const onlyTitle = surfaceTitles.values().next().value
    return { surfaceTitles, sharedTitle: onlyTitle ?? null }
  }
  if (uniqueTitles.size === 1 && surfaceTitles.size === visibleIds.size) {
    const onlyTitle = uniqueTitles.values().next().value
    return { surfaceTitles, sharedTitle: onlyTitle ?? null }
  }
  return { surfaceTitles, sharedTitle: null }
}

function serializeSurfaceTitles(surfaceTitles: ReadonlyMap<string, string>): string {
  if (surfaceTitles.size === 0) return ''
  const parts: string[] = []
  for (const [id, title] of surfaceTitles) {
    parts.push(`${id}=${title}`)
  }
  return parts.join('\u001f')
}

const turnTailBySnapshot = new WeakMap<ChatTargetSnapshot, Map<number, TurnTailBatch | null>>()
const turnTailMemo = new Map<string, { sig: string; batch: TurnTailBatch }>()
const MAX_TURN_TAIL_MEMO = 256

export function resolveTurnTailBatch(
  snapshot: ChatTargetSnapshot | undefined,
  turnNumber: number,
): TurnTailBatch | null {
  if (snapshot === undefined) return null
  const snapMap = turnTailBySnapshot.get(snapshot)
  if (snapMap?.has(turnNumber)) {
    return snapMap.get(turnNumber) ?? null
  }
  const allCalls = collectOrderedCalls(snapshot)
  let targetSnapMap = snapMap
  if (allCalls.length === 0) {
    if (targetSnapMap === undefined) {
      targetSnapMap = new Map()
      turnTailBySnapshot.set(snapshot, targetSnapMap)
    }
    targetSnapMap.set(turnNumber, null)
    return null
  }

  const upToTurn: SettledA2uiCall[] = []
  const inThisTurnAnswer: SettledA2uiCall[] = []
  const laterUpdatedIds = new Set<string>()
  const dockedIdsUpToTurn = new Set<string>()
  const visibleSurfaceIds = new Set<string>()
  const titleBySurface = new Map<string, string>()
  let lastTitle: string | null = null
  let latestSeq = 0

  for (const call of allCalls) {
    if (call.turn <= turnNumber) {
      upToTurn.push(call)
      if (call.placement === 'dock') {
        for (const id of call.surfaceIds) {
          dockedIdsUpToTurn.add(id)
          visibleSurfaceIds.delete(id)
        }
        for (const msg of call.messages) {
          const del = (msg as { deleteSurface?: { surfaceId?: unknown } }).deleteSurface
          if (del && typeof del.surfaceId === 'string') {
            dockedIdsUpToTurn.delete(del.surfaceId)
            titleBySurface.delete(del.surfaceId)
          }
          const created = (msg as { createSurface?: { surfaceId?: unknown } }).createSurface
          if (created && typeof created.surfaceId === 'string') {
            dockedIdsUpToTurn.add(created.surfaceId)
            visibleSurfaceIds.delete(created.surfaceId)
          }
        }
      } else {
        if (call.title !== null) {
          for (const id of call.surfaceIds) {
            if (!dockedIdsUpToTurn.has(id)) {
              titleBySurface.set(id, call.title)
            }
          }
        }
        if (call.turn === turnNumber && call.placement === 'answer') {
          inThisTurnAnswer.push(call)
          if (call.title !== null) lastTitle = call.title
          if (call.seq > latestSeq) latestSeq = call.seq
          for (const id of call.surfaceIds) {
            if (!dockedIdsUpToTurn.has(id)) {
              visibleSurfaceIds.add(id)
            }
          }
        }
        for (const msg of call.messages) {
          const del = (msg as { deleteSurface?: { surfaceId?: unknown } }).deleteSurface
          if (del && typeof del.surfaceId === 'string') {
            dockedIdsUpToTurn.delete(del.surfaceId)
            visibleSurfaceIds.delete(del.surfaceId)
            titleBySurface.delete(del.surfaceId)
          }
          const created = (msg as { createSurface?: { surfaceId?: unknown } }).createSurface
          if (created && typeof created.surfaceId === 'string') {
            dockedIdsUpToTurn.delete(created.surfaceId)
            if (call.title !== null) {
              titleBySurface.set(created.surfaceId, call.title)
            }
            if (call.turn === turnNumber && call.placement === 'answer') {
              visibleSurfaceIds.add(created.surfaceId)
            }
          }
        }
      }
    } else {
      for (const id of call.surfaceIds) laterUpdatedIds.add(id)
    }
  }

  if (targetSnapMap === undefined) {
    targetSnapMap = new Map()
    turnTailBySnapshot.set(snapshot, targetSnapMap)
  }

  if (inThisTurnAnswer.length === 0 || visibleSurfaceIds.size === 0) {
    targetSnapMap.set(turnNumber, null)
    return null
  }

  const supersededSurfaceIds = new Set<string>()
  for (const id of visibleSurfaceIds) {
    if (laterUpdatedIds.has(id)) {
      supersededSurfaceIds.add(id)
    }
  }
  const superseded = supersededSurfaceIds.size > 0
  const allSuperseded = supersededSurfaceIds.size === visibleSurfaceIds.size

  const messages = filterMessagesBySurfaceIds(
    upToTurn.flatMap((call) => call.messages),
    visibleSurfaceIds,
  )

  const { surfaceTitles, sharedTitle } = buildVisibleSurfaceTitles(
    titleBySurface,
    visibleSurfaceIds,
  )
  const batchTitle = visibleSurfaceIds.size === 1 ? (sharedTitle ?? lastTitle) : sharedTitle

  const firstCallId = inThisTurnAnswer[0]?.callId ?? String(turnNumber)
  const memoKey = `${firstCallId}::${turnNumber}`
  const sig = `${latestSeq}|${superseded ? 1 : 0}|${allSuperseded ? 1 : 0}|${[...supersededSurfaceIds].join(',')}|${messages.length}|${[...visibleSurfaceIds].join(',')}|${batchTitle ?? ''}|${serializeSurfaceTitles(surfaceTitles)}`
  const prev = turnTailMemo.get(memoKey)
  if (
    prev !== undefined &&
    prev.sig === sig &&
    prev.batch.messages.length === messages.length &&
    prev.batch.messages.every((m, idx) => m === messages[idx])
  ) {
    turnTailMemo.delete(memoKey)
    turnTailMemo.set(memoKey, prev)
    targetSnapMap.set(turnNumber, prev.batch)
    return prev.batch
  }

  const batch: TurnTailBatch = {
    title: batchTitle,
    surfaceTitles,
    visibleSurfaceIds,
    supersededSurfaceIds,
    messages,
    latestSeq,
    superseded,
    allSuperseded,
  }
  turnTailMemo.delete(memoKey)
  if (turnTailMemo.size >= MAX_TURN_TAIL_MEMO) {
    const oldest = turnTailMemo.keys().next().value
    if (oldest !== undefined) turnTailMemo.delete(oldest)
  }
  turnTailMemo.set(memoKey, { sig, batch })
  targetSnapMap.set(turnNumber, batch)
  return batch
}

export interface DockBatch {
  readonly title: string | null
  readonly surfaceTitles: ReadonlyMap<string, string>
  readonly visibleSurfaceIds: ReadonlySet<string>
  readonly messages: readonly AgentToRendererMessage[]
  readonly latestSeq: number
}

const dockBySnapshot = new WeakMap<ChatTargetSnapshot, DockBatch | null>()
const dockMemoByKey = new Map<string, { sig: string; batch: DockBatch }>()
const MAX_DOCK_MEMO = 64

export function collectDeletedSurfaceIds(
  snapshot: ChatTargetSnapshot | undefined,
): ReadonlySet<string> {
  const deleted = new Set<string>()
  for (const call of collectOrderedCalls(snapshot)) {
    for (const msg of call.messages) {
      const del = (msg as { deleteSurface?: { surfaceId?: unknown } }).deleteSurface
      if (del && typeof del.surfaceId === 'string' && del.surfaceId !== '') {
        deleted.add(del.surfaceId)
        continue
      }
      const created = (msg as { createSurface?: { surfaceId?: unknown } }).createSurface
      if (created && typeof created.surfaceId === 'string' && created.surfaceId !== '') {
        deleted.delete(created.surfaceId)
      }
    }
  }
  return deleted
}

export function resolveDockBatch(snapshot: ChatTargetSnapshot | undefined): DockBatch | null {
  if (snapshot === undefined) return null
  if (dockBySnapshot.has(snapshot)) {
    return dockBySnapshot.get(snapshot) ?? null
  }
  const allCalls = collectOrderedCalls(snapshot)
  if (allCalls.length === 0) {
    dockBySnapshot.set(snapshot, null)
    return null
  }

  const dockedIds = new Set<string>()
  const titleBySurface = new Map<string, string>()
  let lastTitle: string | null = null
  let latestSeq = 0

  for (const call of allCalls) {
    const touchesDock = call.placement === 'dock' || call.surfaceIds.some((id) => dockedIds.has(id))
    if (!touchesDock) continue

    let updatedExistingDocked = false
    const touchedDockedIds = new Set<string>()
    for (const msg of call.messages) {
      const del = (msg as { deleteSurface?: { surfaceId?: unknown } }).deleteSurface
      if (del && typeof del.surfaceId === 'string') {
        dockedIds.delete(del.surfaceId)
        titleBySurface.delete(del.surfaceId)
        continue
      }
      const created = (msg as { createSurface?: { surfaceId?: unknown } }).createSurface
      if (created && typeof created.surfaceId === 'string') {
        if (call.placement === 'dock') {
          dockedIds.add(created.surfaceId)
          touchedDockedIds.add(created.surfaceId)
          updatedExistingDocked = true
        } else {
          dockedIds.delete(created.surfaceId)
          titleBySurface.delete(created.surfaceId)
        }
        continue
      }
      const sid = extractSurfaceIds([msg])[0] ?? null
      if (sid !== null) {
        if (call.placement === 'dock') {
          dockedIds.add(sid)
          touchedDockedIds.add(sid)
          updatedExistingDocked = true
        } else if (dockedIds.has(sid)) {
          touchedDockedIds.add(sid)
          updatedExistingDocked = true
        }
      }
    }
    if (updatedExistingDocked) {
      if (call.title !== null) {
        lastTitle = call.title
        for (const sid of touchedDockedIds) {
          titleBySurface.set(sid, call.title)
        }
      }
      if (call.seq > latestSeq) latestSeq = call.seq
    }
  }

  if (dockedIds.size === 0) {
    dockBySnapshot.set(snapshot, null)
    return null
  }

  const messages = filterMessagesBySurfaceIds(
    allCalls.flatMap((call) => call.messages),
    dockedIds,
  )
  const { surfaceTitles, sharedTitle } = buildVisibleSurfaceTitles(titleBySurface, dockedIds)
  const batchTitle = dockedIds.size === 1 ? (sharedTitle ?? lastTitle) : sharedTitle
  const memoKey = allCalls[0]?.callId ?? 'dock'
  const sig = `${memoKey}::${latestSeq}|${messages.length}|${[...dockedIds].join(',')}|${batchTitle ?? ''}|${serializeSurfaceTitles(surfaceTitles)}`
  const prev = dockMemoByKey.get(memoKey)
  if (
    prev !== undefined &&
    prev.sig === sig &&
    prev.batch.messages.length === messages.length &&
    prev.batch.messages.every((m, idx) => m === messages[idx])
  ) {
    dockMemoByKey.delete(memoKey)
    dockMemoByKey.set(memoKey, prev)
    dockBySnapshot.set(snapshot, prev.batch)
    return prev.batch
  }
  const batch: DockBatch = {
    title: batchTitle,
    surfaceTitles,
    visibleSurfaceIds: dockedIds,
    messages,
    latestSeq,
  }
  dockMemoByKey.delete(memoKey)
  if (dockMemoByKey.size >= MAX_DOCK_MEMO) {
    const oldest = dockMemoByKey.keys().next().value
    if (oldest !== undefined) dockMemoByKey.delete(oldest)
  }
  dockMemoByKey.set(memoKey, { sig, batch })
  dockBySnapshot.set(snapshot, batch)
  return batch
}

export function parseA2uiEnabledFromStatusText(text: string): boolean | null {
  if (text.includes('已开启') || /\benabled\b/i.test(text)) return true
  if (text.includes('已关闭') || /\bdisabled\b/i.test(text)) return false
  return null
}

export function resolveLatestA2uiCommandState(
  snapshot: ChatTargetSnapshot | undefined,
): { readonly seq: number; readonly enabled: boolean } | null {
  if (snapshot === undefined) return null
  let latest: { seq: number; enabled: boolean } | null = null
  for (const node of snapshot.nodes.values()) {
    if (node.kind !== 'command') continue
    const data = node.data as
      | {
          readonly name?: unknown
          readonly seq?: unknown
          readonly outcome?: { readonly kind?: unknown; readonly text?: unknown } | null
        }
      | undefined
    if (data?.name !== 'a2ui') continue
    if (data.outcome?.kind !== 'success' || typeof data.outcome.text !== 'string') continue
    const enabled = parseA2uiEnabledFromStatusText(data.outcome.text)
    if (enabled === null) continue
    const seq = typeof data.seq === 'number' ? data.seq : node.anchorSeq
    if (latest === null || seq >= latest.seq) {
      latest = { seq, enabled }
    }
  }
  return latest
}

export interface ActiveAskCall {
  readonly callId: string
  readonly phase: 'preparing' | 'start'
  readonly title: string | undefined
  readonly ui: string
}

interface LatestActiveAsk {
  readonly seq: number
  readonly ask: ActiveAskCall
}

function scanActiveAskBlock(
  block: unknown,
  anchorSeq: number,
  latest: LatestActiveAsk | null,
  depth = 0,
): LatestActiveAsk | null {
  if (!isToolCallBlock(block) || depth > MAX_SUBCALL_DEPTH) return latest
  if ('kind' in block || block.interrupted === true) return latest
  let best = latest
  if (
    block.name === ASK_TOOL &&
    (block.phase === 'preparing' || block.phase === 'start') &&
    typeof block.callId === 'string' &&
    block.callId !== ''
  ) {
    const seq = typeof block.seq === 'number' ? block.seq : anchorSeq
    if (best === null || seq >= best.seq) {
      const rawTitle =
        typeof block.args?.text === 'function' ? block.args.text('title')?.trim() : undefined
      const ui = typeof block.args?.text === 'function' ? (block.args.text('ui') ?? '') : ''
      best = {
        seq,
        ask: {
          callId: block.callId,
          phase: block.phase,
          title: rawTitle && rawTitle !== '' ? rawTitle : undefined,
          ui,
        },
      }
    }
  }
  const subCalls = block.subCalls
  if (!Array.isArray(subCalls)) return best
  for (let i = 0; i < subCalls.length; i += 1) {
    best = scanActiveAskBlock(subCalls[i], anchorSeq, best, depth + 1)
  }
  return best
}

export function resolveActiveAskCall(
  snapshot: ChatTargetSnapshot | undefined,
): ActiveAskCall | null {
  if (snapshot === undefined) return null
  let latest: LatestActiveAsk | null = null
  for (const node of snapshot.nodes.values()) {
    if (node.kind !== 'tool-call') continue
    if (node.location?.turn?.status === 'closed') continue
    const root = isRecord(node.data) ? node.data.root : undefined
    latest = scanActiveAskBlock(root, node.anchorSeq, latest)
  }
  return latest?.ask ?? null
}
