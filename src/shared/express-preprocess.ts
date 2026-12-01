import { ALLOWED_CALC_FUNCTIONS, validateCalcExpression } from './calc-engine.ts'
import { isDangerousObjectKey } from './constants.ts'

const CALC_BUILTINS = ALLOWED_CALC_FUNCTIONS
const CALC_CONSTANTS = new Set(['PI', 'E'])
const MAX_PREPROCESS_DEPTH = 64

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch)
}

function scanStringOrComment(src: string, idx: number): number {
  const ch = src[idx]
  if (ch === '#' || (ch === '-' && src[idx + 1] === '-') || (ch === '/' && src[idx + 1] === '/')) {
    const nl = src.indexOf('\n', idx + (ch === '#' ? 1 : 2))
    return nl === -1 ? src.length : nl
  }
  if (ch === '/' && src[idx + 1] === '*') {
    const end = src.indexOf('*/', idx + 2)
    return end === -1 ? src.length : end + 2
  }
  if (
    (ch === 'r' || ch === 'R') &&
    src[idx + 1] === '"' &&
    (idx === 0 || !isIdentChar(src[idx - 1]))
  ) {
    if (src[idx + 2] === '"' && src[idx + 3] === '"') {
      const end = src.indexOf('"""', idx + 4)
      return end === -1 ? src.length : end + 3
    }
    const end = src.indexOf('"', idx + 2)
    return end === -1 ? src.length : end + 1
  }
  if (ch === '"' && src[idx + 1] === '"' && src[idx + 2] === '"') {
    let i = idx + 3
    while (i < src.length) {
      if (src[i] === '\\') {
        i += 2
        continue
      }
      if (src[i] === '"' && src[i + 1] === '"' && src[i + 2] === '"') {
        return i + 3
      }
      i += 1
    }
    return src.length
  }
  if (ch === '"') {
    let i = idx + 1
    while (i < src.length) {
      if (src[i] === '\\') {
        i += 2
        continue
      }
      if (src[i] === '"') return i + 1
      i += 1
    }
    return src.length
  }
  return -1
}

function buildBracketMap(src: string): Int32Array {
  const map = new Int32Array(src.length)
  map.fill(-1)
  const openIdxStack: number[] = []
  const closeCharStack: string[] = []
  let i = 0
  while (i < src.length) {
    const skipped = scanStringOrComment(src, i)
    if (skipped !== -1) {
      i = skipped
      continue
    }
    const ch = src[i]!
    if (ch === '(' || ch === '[' || ch === '{') {
      openIdxStack.push(i)
      closeCharStack.push(ch === '(' ? ')' : ch === '[' ? ']' : '}')
    } else if (ch === ')' || ch === ']' || ch === '}') {
      for (let k = closeCharStack.length - 1; k >= 0; k--) {
        if (closeCharStack[k] === ch) {
          const openIdx = openIdxStack[k]!
          map[openIdx] = i
          openIdxStack.length = k
          closeCharStack.length = k
          break
        }
      }
    }
    i += 1
  }
  return map
}

function isScientificExponentPlus(src: string, plusIdx: number): boolean {
  if (plusIdx < 2 || plusIdx + 1 >= src.length) return false
  const next = src.charCodeAt(plusIdx + 1)
  if (next < 48 || next > 57) return false
  const prev = src[plusIdx - 1]
  if (prev !== 'e' && prev !== 'E') return false
  let j = plusIdx - 2
  let sawDigit = false
  let sawDot = false
  while (j >= 0) {
    const code = src.charCodeAt(j)
    if (code >= 48 && code <= 57) {
      sawDigit = true
      j -= 1
      continue
    }
    if (code === 46 && !sawDot) {
      sawDot = true
      j -= 1
      continue
    }
    break
  }
  if (!sawDigit) return false
  return j < 0 || !isIdentChar(src[j])
}

function scanTopLevelPositions(src: string, sep: string, firstOnly: boolean): number[] {
  const hits: number[] = []
  let depthParen = 0
  let depthBracket = 0
  let depthBrace = 0
  let i = 0
  while (i < src.length) {
    const skipped = scanStringOrComment(src, i)
    if (skipped !== -1) {
      i = skipped
      continue
    }
    const ch = src[i]!
    if (ch === '(') depthParen += 1
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1)
    else if (ch === '[') depthBracket += 1
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === '{') depthBrace += 1
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1)
    else if (
      ch === sep &&
      depthParen === 0 &&
      depthBracket === 0 &&
      depthBrace === 0 &&
      (sep !== '+' || !isScientificExponentPlus(src, i))
    ) {
      hits.push(i)
      if (firstOnly) return hits
    }
    i += 1
  }
  return hits
}

function splitTopLevel(src: string, sep: string): string[] {
  const hits = scanTopLevelPositions(src, sep, false)
  const parts: string[] = []
  let start = 0
  for (const pos of hits) {
    parts.push(src.slice(start, pos))
    start = pos + 1
  }
  parts.push(src.slice(start))
  return parts
}

function findTopLevelChar(src: string, target: string): number {
  return scanTopLevelPositions(src, target, true)[0] ?? -1
}

function splitTrailingLineComment(line: string): { code: string; comment: string } {
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (ch === '#' || (ch === '-' && line[i + 1] === '-') || (ch === '/' && line[i + 1] === '/')) {
      const nl = line.indexOf('\n', i)
      if (nl === -1) {
        return { code: line.slice(0, i), comment: line.slice(i) }
      }
      i = nl + 1
      continue
    }
    const skipped = scanStringOrComment(line, i)
    if (skipped !== -1) {
      i = skipped
      continue
    }
    i += 1
  }
  return { code: line, comment: '' }
}

function isStringLikeConcatTerm(term: string): boolean {
  const t = term.trim()
  return (
    t.startsWith('"') ||
    t.startsWith('r"') ||
    t.startsWith('R"') ||
    /^(?:formatNumber|formatCurrency|formatDate|formatString|concat)\s*\(/.test(t)
  )
}

function rewriteInnerBracketsForConcat(src: string, depth: number): string {
  if (depth >= MAX_PREPROCESS_DEPTH) return src
  const brackets = buildBracketMap(src)
  let out = ''
  let i = 0
  while (i < src.length) {
    const skipped = scanStringOrComment(src, i)
    if (skipped !== -1) {
      out += src.slice(i, skipped)
      i = skipped
      continue
    }
    const ch = src[i]!
    if (ch === '(' || ch === '[' || ch === '{') {
      const closeIdx = brackets[i] ?? -1
      if (closeIdx !== -1) {
        const close = src[closeIdx]!
        const inner = src.slice(i + 1, closeIdx)
        const transformed = splitTopLevel(inner, ',')
          .map((item) => transformConcatChunk(item, ch === '{' ? ':' : '=', depth + 1))
          .join(',')
        out += `${ch}${transformed}${close}`
        i = closeIdx + 1
        continue
      }
    }
    out += ch
    i += 1
  }
  return out
}

function transformConcatChunk(chunk: string, kvSep: '=' | ':', depth: number): string {
  if (depth >= MAX_PREPROCESS_DEPTH) return chunk
  const sepIdx = findTopLevelChar(chunk, kvSep)
  if (sepIdx !== -1) {
    const lhs = chunk.slice(0, sepIdx + 1)
    const rhs = chunk.slice(sepIdx + 1)
    if (kvSep === '=' && (chunk[sepIdx + 1] === '=' || /[!<>]/.test(chunk[sepIdx - 1] ?? ''))) {
      return transformConcatRhs(chunk, depth)
    }
    return `${lhs}${transformConcatRhs(rhs, depth)}`
  }
  return transformConcatRhs(chunk, depth)
}

function isWsCharCode(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 12 ||
    code === 11 ||
    code === 160 ||
    code === 65279
  )
}

function splitTrailingWhitespace(src: string): { head: string; trail: string } {
  let end = src.length
  while (end > 0 && isWsCharCode(src.charCodeAt(end - 1))) {
    end -= 1
  }
  return { head: src.slice(0, end), trail: src.slice(end) }
}

function splitLeadingWsAndComments(src: string): { lead: string; rest: string } {
  let i = 0
  while (i < src.length) {
    if (isWsCharCode(src.charCodeAt(i))) {
      i += 1
      continue
    }
    const ch = src[i]
    if (
      ch === '#' ||
      (ch === '-' && src[i + 1] === '-') ||
      (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*'))
    ) {
      const skipped = scanStringOrComment(src, i)
      if (skipped !== -1) {
        i = skipped
        continue
      }
    }
    break
  }
  return { lead: src.slice(0, i), rest: src.slice(i) }
}

function stripAllComments(src: string): string {
  let out = ''
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (
      ch === '#' ||
      (ch === '-' && src[i + 1] === '-') ||
      (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*'))
    ) {
      const skipped = scanStringOrComment(src, i)
      if (skipped !== -1) {
        if (ch === '/' && src[i + 1] === '*') {
          out += ' '
        }
        i = skipped
        continue
      }
    }
    const skipped = scanStringOrComment(src, i)
    if (skipped !== -1) {
      out += src.slice(i, skipped)
      i = skipped
      continue
    }
    out += ch!
    i += 1
  }
  return out
}

function splitEdgeWsAndComments(src: string): { lead: string; core: string; trail: string } {
  const { lead, rest } = splitLeadingWsAndComments(src)
  let lastCodeEnd = 0
  let i = 0
  while (i < rest.length) {
    if (isWsCharCode(rest.charCodeAt(i))) {
      i += 1
      continue
    }
    const ch = rest[i]
    if (
      ch === '#' ||
      (ch === '-' && rest[i + 1] === '-') ||
      (ch === '/' && (rest[i + 1] === '/' || rest[i + 1] === '*'))
    ) {
      const skipped = scanStringOrComment(rest, i)
      if (skipped !== -1) {
        i = skipped
        continue
      }
    }
    const skipped = scanStringOrComment(rest, i)
    if (skipped !== -1) {
      i = skipped
      lastCodeEnd = i
      continue
    }
    i += 1
    lastCodeEnd = i
  }
  return {
    lead,
    core: rest.slice(0, lastCodeEnd),
    trail: rest.slice(lastCodeEnd),
  }
}

function transformConcatRhs(rhs: string, depth: number): string {
  if (depth >= MAX_PREPROCESS_DEPTH) return rhs
  const { lead, core, trail } = splitEdgeWsAndComments(rhs)
  if (core === '') return rhs

  const withInner = rewriteInnerBracketsForConcat(core, depth)
  const terms = splitTopLevel(withInner, '+')
  if (
    terms.length >= 2 &&
    terms.every((t) => stripAllComments(t).trim().length > 0) &&
    terms.some((t) => isStringLikeConcatTerm(stripAllComments(t)))
  ) {
    return `${lead}concat([${terms.map((t) => stripAllComments(t).trim()).join(', ')}])${trail}`
  }
  return `${lead}${withInner}${trail}`
}

export function desugarExpressConcat(ui: string): string {
  if (!ui.includes('+')) return ui
  return splitExpressLogicalLines(ui)
    .map((stmt) => {
      const { code, comment } = splitTrailingLineComment(stmt)
      if (!code.includes('+')) return stmt
      const parts = splitTopLevel(code, ';')
      const rewritten =
        parts.length > 1
          ? parts
              .map((part) => (part.includes('+') ? transformConcatChunk(part, '=', 0) : part))
              .join(';')
          : transformConcatChunk(code, '=', 0)
      return `${rewritten}${comment}`
    })
    .join('\n')
}

function isStaticScalarLiteral(expr: string): boolean {
  const t = expr.trim()
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return true
  if (t === 'true' || t === 'false') return true
  if (t.startsWith('"') && t.endsWith('"')) {
    const end = scanStringOrComment(t, 0)
    return end === t.length
  }
  return false
}

function isNonCanonicalNumericString(str: string): boolean {
  const trimmed = str.trim()
  if (trimmed === '') return false
  if (!/^[+-]?(?:\d[\d,]*(?:\.\d*)?|\.\d+)$/.test(trimmed)) return false
  const cleaned = trimmed.replace(/,/g, '')
  const num = Number(cleaned)
  if (!Number.isFinite(num)) return false
  return String(num) !== str
}

function parseJsonStringLiteral(literal: string): string | null {
  if (!literal.startsWith('"') || !literal.endsWith('"') || !isStaticScalarLiteral(literal)) {
    return null
  }
  try {
    const parsed = JSON.parse(literal)
    return typeof parsed === 'string' ? parsed : null
  } catch {
    return null
  }
}

function parseEqLiteralCall(
  expr: string,
): { keyExpr: string; matchKey: string; decodedKey: string } | null {
  const t = expr.trim()
  if (!t.startsWith('eq(') || !t.endsWith(')')) return null
  const brackets = buildBracketMap(t)
  if (brackets[2] !== t.length - 1) return null
  const args = splitTopLevel(t.slice(3, -1), ',')
  if (args.length !== 2) return null
  const a = args[0]!.trim()
  const b = args[1]!.trim()
  if (findTopLevelChar(a, '=') !== -1 || findTopLevelChar(b, '=') !== -1) return null
  const aStr = parseJsonStringLiteral(a)
  const bStr = parseJsonStringLiteral(b)
  if (
    bStr !== null &&
    aStr === null &&
    !isDangerousObjectKey(bStr) &&
    !bStr.startsWith('@') &&
    !isNonCanonicalNumericString(bStr)
  ) {
    return { keyExpr: a, matchKey: b, decodedKey: bStr }
  }
  if (
    aStr !== null &&
    bStr === null &&
    !isDangerousObjectKey(aStr) &&
    !aStr.startsWith('@') &&
    !isNonCanonicalNumericString(aStr)
  ) {
    return { keyExpr: b, matchKey: a, decodedKey: aStr }
  }
  return null
}

function splitTopLevelRanges(
  src: string,
  from: number,
  to: number,
  sep: string,
): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let depthParen = 0
  let depthBracket = 0
  let depthBrace = 0
  let start = from
  let i = from
  while (i < to) {
    const skipped = scanStringOrComment(src, i)
    if (skipped !== -1) {
      i = Math.min(skipped, to)
      continue
    }
    const ch = src[i]!
    if (ch === '(') depthParen += 1
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1)
    else if (ch === '[') depthBracket += 1
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === '{') depthBrace += 1
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1)
    else if (ch === sep && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      ranges.push([start, i])
      start = i + 1
    }
    i += 1
  }
  ranges.push([start, to])
  return ranges
}

function trimRange(src: string, from: number, to: number): [number, number] {
  let s = from
  let e = to
  while (s < e && isWsCharCode(src.charCodeAt(s))) s += 1
  while (e > s && isWsCharCode(src.charCodeAt(e - 1))) e -= 1
  return [s, e]
}

function tryFoldCondChainIndexed(
  ui: string,
  startIdx: number,
  endIdx: number,
  brackets: Int32Array,
  failedStarts: Set<number>,
): string | null {
  let curStart = startIdx
  let curEnd = endIdx
  let sharedKey: string | null = null
  const entries: Array<[string, string]> = []
  const seenKeys = new Set<string>()
  const visitedCondStarts: number[] = []

  while (ui.startsWith('cond(', curStart) && curEnd > curStart + 5) {
    if (brackets[curStart + 4] !== curEnd - 1) break
    visitedCondStarts.push(curStart)
    const argRanges = splitTopLevelRanges(ui, curStart + 5, curEnd - 1, ',')
    if (argRanges.length !== 3) break
    const [a0s, a0e] = trimRange(ui, argRanges[0]![0], argRanges[0]![1])
    const [a1s, a1e] = trimRange(ui, argRanges[1]![0], argRanges[1]![1])
    const [a2s, a2e] = trimRange(ui, argRanges[2]![0], argRanges[2]![1])
    const eqInfo = parseEqLiteralCall(ui.slice(a0s, a0e))
    const truthy = ui.slice(a1s, a1e)
    if (!eqInfo || !isStaticScalarLiteral(truthy)) break
    if (sharedKey !== null && sharedKey !== eqInfo.keyExpr) break
    sharedKey = eqInfo.keyExpr
    if (!seenKeys.has(eqInfo.decodedKey)) {
      seenKeys.add(eqInfo.decodedKey)
      entries.push([eqInfo.matchKey, truthy])
    }
    curStart = a2s
    curEnd = a2e
  }

  const tail = ui.slice(curStart, curEnd)
  if (sharedKey === null || entries.length < 2 || !isStaticScalarLiteral(tail)) {
    for (const pos of visitedCondStarts) failedStarts.add(pos)
    return null
  }
  const tableBody = entries.map(([k, v]) => `${k}: ${v}`).join(', ')
  return `lookup(${sharedKey}, { ${tableBody} }, ${tail})`
}

export function foldNestedCondToLookup(ui: string): string {
  if (!ui.includes('cond(')) return ui
  const brackets = buildBracketMap(ui)
  const failedStarts = new Set<number>()
  let out = ''
  let i = 0
  while (i < ui.length) {
    const skipped = scanStringOrComment(ui, i)
    if (skipped !== -1) {
      out += ui.slice(i, skipped)
      i = skipped
      continue
    }
    if (!failedStarts.has(i) && ui.startsWith('cond(', i) && (i === 0 || !isIdentChar(ui[i - 1]))) {
      let argStart = i + 5
      while (argStart < ui.length && isWsCharCode(ui.charCodeAt(argStart))) argStart += 1
      if (ui.startsWith('eq(', argStart)) {
        const closeIdx = brackets[i + 4] ?? -1
        if (closeIdx !== -1) {
          const folded = tryFoldCondChainIndexed(ui, i, closeIdx + 1, brackets, failedStarts)
          if (folded !== null) {
            out += folded
            i = closeIdx + 1
            continue
          }
        }
      }
    }
    out += ui[i]!
    i += 1
  }
  return out
}

interface CalcDef {
  readonly expr: string
  readonly vars: Record<string, string>
  readonly decimals: number | null
  readonly hasDynamicDecimals: boolean
}

function parseDecimalsLiteral(arg: string | null): {
  readonly value: number | null
  readonly dynamic: boolean
} {
  if (arg === null) return { value: null, dynamic: false }
  let raw = arg.trim()
  const eqIdx = findTopLevelChar(raw, '=')
  if (eqIdx !== -1 && raw.slice(0, eqIdx).trim() === 'decimals') {
    raw = raw.slice(eqIdx + 1).trim()
  }
  if (/^[0-8]$/.test(raw)) {
    return { value: Number(raw), dynamic: false }
  }
  return { value: null, dynamic: true }
}

function parseSimpleObjectLiteral(src: string): Record<string, string> | null {
  const t = stripAllComments(src).trim()
  if (!t.startsWith('{') || !t.endsWith('}')) return null
  const brackets = buildBracketMap(t)
  if (brackets[0] !== t.length - 1) return null
  const body = t.slice(1, -1).trim()
  const out = Object.create(null) as Record<string, string>
  if (body === '') return out
  const entries = splitTopLevel(body, ',').filter((e) => e.trim() !== '')
  for (const entry of entries) {
    const colonIdx = findTopLevelChar(entry, ':')
    if (colonIdx === -1) return null
    const rawKey = entry.slice(0, colonIdx).trim()
    const key = rawKey.replace(/^["']|["']$/g, '')
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || isDangerousObjectKey(key)) return null
    const val = stripAllComments(entry.slice(colonIdx + 1)).trim()
    if (val === '') return null
    out[key] = val
  }
  return out
}

function parseCalcCall(
  rhs: string,
  localMaps: ReadonlyMap<string, Record<string, string>>,
): { expr: string; vars: Record<string, string>; decimalsArg: string | null } | null {
  const t = rhs.trim()
  if (!t.startsWith('calc(') || !t.endsWith(')')) return null
  const brackets = buildBracketMap(t)
  if (brackets[4] !== t.length - 1) return null
  const args = splitTopLevel(t.slice(5, -1), ',').filter((a) => a.trim() !== '')
  if (args.length < 1 || args.length > 3) return null

  let exprRaw: string | null = null
  let varsRaw: string | null = null
  let decimalsArg: string | null = null
  const positional: string[] = []

  for (const rawArg of args) {
    const trimmed = rawArg.trim()
    const eqIdx = findTopLevelChar(trimmed, '=')
    if (eqIdx !== -1 && trimmed[eqIdx + 1] !== '=' && !/[!<>]/.test(trimmed[eqIdx - 1] ?? '')) {
      const name = trimmed.slice(0, eqIdx).trim()
      const val = trimmed.slice(eqIdx + 1).trim()
      if (name === 'expr') {
        if (exprRaw !== null) return null
        exprRaw = val
        continue
      }
      if (name === 'vars') {
        if (varsRaw !== null) return null
        varsRaw = val
        continue
      }
      if (name === 'decimals') {
        if (decimalsArg !== null) return null
        decimalsArg = trimmed
        continue
      }
      return null
    }
    positional.push(trimmed)
  }

  let posIdx = 0
  if (exprRaw === null && posIdx < positional.length) {
    exprRaw = positional[posIdx++]!
  }
  if (varsRaw === null && posIdx < positional.length) {
    varsRaw = positional[posIdx++]!
  }
  if (decimalsArg === null && posIdx < positional.length) {
    decimalsArg = positional[posIdx++]!
  }
  if (posIdx < positional.length || exprRaw === null) return null

  const expr = parseJsonStringLiteral(exprRaw)
  if (expr === null) return null

  if (varsRaw === null) {
    return { expr, vars: Object.create(null) as Record<string, string>, decimalsArg }
  }

  const vars =
    parseSimpleObjectLiteral(varsRaw) ??
    (/^[A-Za-z_][A-Za-z0-9_]*$/.test(varsRaw) ? (localMaps.get(varsRaw) ?? null) : null)
  if (!vars) return null

  const varsCopy = Object.create(null) as Record<string, string>
  for (const [k, v] of Object.entries(vars)) {
    if (!isDangerousObjectKey(k)) varsCopy[k] = v
  }
  return { expr, vars: varsCopy, decimalsArg }
}

function countFormulaIdentOccurrences(formula: string, name: string): number {
  const re = new RegExp(`\\b${name}\\b`, 'g')
  let count = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(formula)) !== null) {
    const after = formula.slice(m.index + m[0].length).trimStart()
    if (after.startsWith('(') && CALC_BUILTINS.has(name)) continue
    count += 1
  }
  return count
}

function replaceFormulaIdents(formula: string, replacements: ReadonlyMap<string, string>): string {
  if (replacements.size === 0) return formula
  return formula.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, (match, offset: number, full: string) => {
    if (match === 'true' || match === 'false') return match
    const next = replacements.get(match)
    if (next === undefined) return match
    const after = full.slice(offset + match.length).trimStart()
    if (after.startsWith('(') && CALC_BUILTINS.has(match)) return match
    return next
  })
}

function usesUnboundBuiltinConstant(formula: string, vars: Record<string, string>): string[] {
  const used: string[] = []
  for (const c of CALC_CONSTANTS) {
    if (!Object.hasOwn(vars, c) && countFormulaIdentOccurrences(formula, c) > 0) {
      used.push(c)
    }
  }
  return used
}

function inlineSingleCalcCall(
  calcSrc: string,
  localMaps: ReadonlyMap<string, Record<string, string>>,
  calcDefs: ReadonlyMap<string, CalcDef>,
  nextAlias: () => number,
  depth = 0,
): { def: CalcDef; rewritten: string; didInline: boolean } | null {
  if (depth >= MAX_PREPROCESS_DEPTH) return null
  const parsed = parseCalcCall(calcSrc, localMaps)
  if (!parsed) return null

  let mergedExpr = parsed.expr
  const mergedVars = Object.create(null) as Record<string, string>
  let didInline = false
  const outerBuiltins = new Set<string>(usesUnboundBuiltinConstant(parsed.expr, parsed.vars))

  for (const [k, rawVal] of Object.entries(parsed.vars)) {
    let refCalc = /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawVal) ? calcDefs.get(rawVal) : undefined
    if (!refCalc && rawVal.startsWith('calc(')) {
      const nested = inlineSingleCalcCall(rawVal, localMaps, calcDefs, nextAlias, depth + 1)
      if (nested) refCalc = nested.def
    }
    if (!refCalc || refCalc.hasDynamicDecimals) {
      mergedVars[k] = rawVal
      continue
    }

    const refConstants = usesUnboundBuiltinConstant(refCalc.expr, refCalc.vars)
    if (refConstants.some((c) => Object.hasOwn(parsed.vars, c) || Object.hasOwn(mergedVars, c))) {
      mergedVars[k] = rawVal
      continue
    }

    const occurrences = countFormulaIdentOccurrences(mergedExpr, k)
    const extraRoundingLen = refCalc.decimals !== null ? 10 : 0
    const projectedLen =
      mergedExpr.length +
      occurrences * Math.max(0, refCalc.expr.length + 2 + extraRoundingLen - k.length)
    const maxProjectedLen = occurrences <= 2 ? 1200 : 520
    if (occurrences === 0 || projectedLen > maxProjectedLen) {
      mergedVars[k] = rawVal
      continue
    }

    const renameMap = new Map<string, string>()
    const reserved = new Set<string>([
      ...Object.keys(mergedVars),
      ...Object.keys(parsed.vars),
      ...Object.keys(refCalc.vars),
      ...outerBuiltins,
    ])
    const pendingEntries: Array<[string, string]> = []

    for (const [subKey, subVal] of Object.entries(refCalc.vars)) {
      const sameMerged = Object.hasOwn(mergedVars, subKey) && mergedVars[subKey] === subVal
      const sameOuter = Object.hasOwn(parsed.vars, subKey) && parsed.vars[subKey] === subVal
      if (!outerBuiltins.has(subKey) && (sameMerged || sameOuter)) {
        pendingEntries.push([subKey, subVal])
        continue
      }
      let targetKey = subKey
      if (
        outerBuiltins.has(targetKey) ||
        Object.hasOwn(mergedVars, targetKey) ||
        Object.hasOwn(parsed.vars, targetKey)
      ) {
        do {
          targetKey = `_${subKey}_${nextAlias()}`
        } while (reserved.has(targetKey) || CALC_CONSTANTS.has(targetKey))
        reserved.add(targetKey)
        renameMap.set(subKey, targetKey)
      }
      pendingEntries.push([targetKey, subVal])
    }

    const renamedSub = replaceFormulaIdents(refCalc.expr, renameMap)
    const wrappedSub =
      refCalc.decimals !== null ? `round(${renamedSub}, ${refCalc.decimals})` : `(${renamedSub})`
    const nextMergedExpr = replaceFormulaIdents(mergedExpr, new Map([[k, wrappedSub]]))
    if (projectedLen > 520 && validateCalcExpression(nextMergedExpr) !== null) {
      mergedVars[k] = rawVal
      continue
    }

    for (const [targetKey, subVal] of pendingEntries) {
      mergedVars[targetKey] = subVal
    }
    for (const c of refConstants) {
      outerBuiltins.add(c)
    }

    mergedExpr = nextMergedExpr
    didInline = true
  }

  const varsStr = Object.entries(mergedVars)
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ')
  const decSuffix = parsed.decimalsArg !== null ? `, ${parsed.decimalsArg}` : ''
  const decMeta = parseDecimalsLiteral(parsed.decimalsArg)
  return {
    def: {
      expr: mergedExpr,
      vars: mergedVars,
      decimals: decMeta.value,
      hasDynamicDecimals: decMeta.dynamic,
    },
    rewritten: `calc(${JSON.stringify(mergedExpr)}, { ${varsStr} }${decSuffix})`,
    didInline,
  }
}

function rewriteInlineCalcsInStatement(
  stmt: string,
  localMaps: ReadonlyMap<string, Record<string, string>>,
  calcDefs: ReadonlyMap<string, CalcDef>,
  nextAlias: () => number,
  depth = 0,
): string {
  if (depth >= MAX_PREPROCESS_DEPTH || !stmt.includes('calc(')) return stmt
  const brackets = buildBracketMap(stmt)
  let out = ''
  let i = 0
  while (i < stmt.length) {
    const skipped = scanStringOrComment(stmt, i)
    if (skipped !== -1) {
      out += stmt.slice(i, skipped)
      i = skipped
      continue
    }
    if (stmt.startsWith('calc(', i) && (i === 0 || !isIdentChar(stmt[i - 1]))) {
      const closeIdx = brackets[i + 4] ?? -1
      if (closeIdx !== -1) {
        const innerArgs = rewriteInlineCalcsInStatement(
          stmt.slice(i + 5, closeIdx),
          localMaps,
          calcDefs,
          nextAlias,
          depth + 1,
        )
        const callSrc = `calc(${innerArgs})`
        const inlined = inlineSingleCalcCall(callSrc, localMaps, calcDefs, nextAlias, depth + 1)
        if (inlined?.didInline) {
          out += inlined.rewritten
          i = closeIdx + 1
          continue
        }
        out += callSrc
        i = closeIdx + 1
        continue
      }
    }
    out += stmt[i]!
    i += 1
  }
  return out
}

function mapReferencesIdent(vars: Record<string, string>, ident: string): boolean {
  const re = new RegExp(`(?<![A-Za-z0-9_$])${ident}(?![A-Za-z0-9_$])`)
  for (const val of Object.values(vars)) {
    if (re.test(val)) return true
  }
  return false
}

function invalidateDependents(
  varName: string,
  localMaps: Map<string, Record<string, string>>,
  calcDefs: Map<string, CalcDef>,
): void {
  for (const [k, def] of [...calcDefs.entries()]) {
    if (k !== varName && mapReferencesIdent(def.vars, varName)) {
      calcDefs.delete(k)
    }
  }
  for (const [k, map] of [...localMaps.entries()]) {
    if (k !== varName && mapReferencesIdent(map, varName)) {
      localMaps.delete(k)
    }
  }
}

export function flattenChainedCalc(ui: string): string {
  if (!ui.includes('calc(')) return ui
  const stmts = splitExpressLogicalLines(ui)
  const localMaps = new Map<string, Record<string, string>>()
  const calcDefs = new Map<string, CalcDef>()
  let aliasSeq = 0
  const nextAlias = (): number => {
    aliasSeq += 1
    return aliasSeq
  }

  const processSingleStmt = (rawPart: string): string => {
    const trimmed = stripAllComments(rawPart).trim()
    if (/^(?:surface|deleteSurface)\s*\(/.test(trimmed)) {
      localMaps.clear()
      calcDefs.clear()
      return rawPart
    }
    const assignMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]+)$/.exec(trimmed)
    if (!assignMatch) {
      return rewriteInlineCalcsInStatement(rawPart, localMaps, calcDefs, nextAlias)
    }

    const varName = assignMatch[1]!
    const rhs = assignMatch[2]!.trim()

    const objMap = parseSimpleObjectLiteral(rhs)
    if (objMap !== null) {
      const rewrittenCode = rewriteInlineCalcsInStatement(rawPart, localMaps, calcDefs, nextAlias)
      calcDefs.delete(varName)
      invalidateDependents(varName, localMaps, calcDefs)
      const rewrittenMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]+)$/.exec(
        stripAllComments(rewrittenCode).trim(),
      )
      const nextObjMap =
        rewrittenMatch !== null ? (parseSimpleObjectLiteral(rewrittenMatch[2]!) ?? objMap) : objMap
      localMaps.set(varName, nextObjMap)
      return rewrittenCode
    }

    let preparedRhs = rhs
    let nestedRewrote = false
    if (rhs.startsWith('calc(') && rhs.indexOf('calc(', 5) !== -1) {
      const bMap = buildBracketMap(rhs)
      if (bMap[4] === rhs.length - 1) {
        const innerRewritten = rewriteInlineCalcsInStatement(
          rhs.slice(5, -1),
          localMaps,
          calcDefs,
          nextAlias,
        )
        const cand = `calc(${innerRewritten})`
        if (cand !== rhs) {
          preparedRhs = cand
          nestedRewrote = true
        }
      }
    }

    const inlined = inlineSingleCalcCall(preparedRhs, localMaps, calcDefs, nextAlias)
    if (!inlined) {
      const rewritten = rewriteInlineCalcsInStatement(rawPart, localMaps, calcDefs, nextAlias)
      calcDefs.delete(varName)
      localMaps.delete(varName)
      invalidateDependents(varName, localMaps, calcDefs)
      return rewritten
    }

    localMaps.delete(varName)
    invalidateDependents(varName, localMaps, calcDefs)
    calcDefs.set(varName, inlined.def)
    if (!inlined.didInline && !nestedRewrote) return rawPart

    const lead = /^\s*/.exec(rawPart)?.[0] ?? ''
    const { trail: trailSpace } = splitTrailingWhitespace(rawPart)
    return `${lead}${varName} = ${inlined.rewritten}${trailSpace}`
  }

  const outStmts = stmts.map((stmt) => {
    const { code, comment } = splitTrailingLineComment(stmt)
    const parts = splitTopLevel(code, ';')
    if (parts.length > 1) {
      return `${parts.map(processSingleStmt).join(';')}${comment}`
    }
    return `${processSingleStmt(code)}${comment}`
  })

  return outStmts.join('\n')
}

interface ShorthandCheckSpec {
  readonly targets: readonly { readonly named: string; readonly pos: number }[]
}

const SHORTHAND_REQUIRED_SPECS: Readonly<Record<string, ShorthandCheckSpec>> = {
  DateRange: {
    targets: [
      { named: 'start', pos: 1 },
      { named: 'end', pos: 2 },
    ],
  },
  RangeSlider: {
    targets: [
      { named: 'start', pos: 3 },
      { named: 'end', pos: 4 },
    ],
  },
  KvEditor: {
    targets: [{ named: 'items', pos: 0 }],
  },
}

function rewriteNonValueShorthandCallArgs(inner: string, spec: ShorthandCheckSpec): string {
  const args = splitTopLevel(inner, ',')
  const namedVals = new Map<string, string>()
  const positional: string[] = []

  for (const arg of args) {
    const trimmed = stripAllComments(arg).trim()
    if (trimmed === '' || trimmed.startsWith('?')) continue
    const eqIdx = findTopLevelChar(trimmed, '=')
    if (eqIdx !== -1 && trimmed[eqIdx + 1] !== '=' && !/[!<>]/.test(trimmed[eqIdx - 1] ?? '')) {
      const key = trimmed.slice(0, eqIdx).trim()
      const val = trimmed.slice(eqIdx + 1).trim()
      namedVals.set(key, val)
    } else {
      positional.push(trimmed)
    }
  }

  const targetExprs: string[] = []
  for (const t of spec.targets) {
    const expr = namedVals.get(t.named) ?? (positional.length > t.pos ? positional[t.pos]! : null)
    if (!expr) return inner
    targetExprs.push(expr)
  }

  const buildRequiredCheck = (msgLiteral?: string): string => {
    if (targetExprs.length === 1) {
      return msgLiteral !== undefined
        ? `?required(${targetExprs[0]}, ${msgLiteral})`
        : `?required(${targetExprs[0]})`
    }
    const items = targetExprs.map((e) => `required(${e})`).join(', ')
    return msgLiteral !== undefined ? `?and([${items}], ${msgLiteral})` : `?and([${items}])`
  }

  let changed = false
  const nextArgs = args.map((arg) => {
    const { lead, core, trail } = splitEdgeWsAndComments(arg)
    const trimmed = stripAllComments(core).trim()
    if (!trimmed.startsWith('?')) return arg
    const afterQ = trimmed.slice(1).trimStart()
    if (afterQ === 'required') {
      changed = true
      return `${lead}${buildRequiredCheck()}${trail}`
    }
    if (!afterQ.startsWith('required(') || !afterQ.endsWith(')')) return arg
    const bMap = buildBracketMap(afterQ)
    if (bMap[8] !== afterQ.length - 1) return arg
    const reqArgs = splitTopLevel(afterQ.slice(9, -1), ',')
      .map((a) => stripAllComments(a).trim())
      .filter((a) => a !== '')
    if (reqArgs.length === 0) {
      changed = true
      return `${lead}${buildRequiredCheck()}${trail}`
    }
    if (reqArgs.length === 1 && parseJsonStringLiteral(reqArgs[0]!) !== null) {
      changed = true
      return `${lead}${buildRequiredCheck(reqArgs[0]!)}${trail}`
    }
    return arg
  })
  return changed ? nextArgs.join(',') : inner
}

export function expandDateRangeShorthandChecks(ui: string): string {
  if (!ui.includes('?')) return ui
  const targetNames = Object.keys(SHORTHAND_REQUIRED_SPECS)
  if (!targetNames.some((n) => ui.includes(`${n}(`))) return ui
  const brackets = buildBracketMap(ui)
  let out = ''
  let i = 0
  while (i < ui.length) {
    const skipped = scanStringOrComment(ui, i)
    if (skipped !== -1) {
      out += ui.slice(i, skipped)
      i = skipped
      continue
    }
    let matched = false
    if (i === 0 || !isIdentChar(ui[i - 1])) {
      for (const name of targetNames) {
        const prefix = `${name}(`
        if (ui.startsWith(prefix, i)) {
          const openIdx = i + name.length
          const closeIdx = brackets[openIdx] ?? -1
          if (closeIdx !== -1) {
            const inner = ui.slice(openIdx + 1, closeIdx)
            out += `${name}(${rewriteNonValueShorthandCallArgs(inner, SHORTHAND_REQUIRED_SPECS[name]!)})`
            i = closeIdx + 1
            matched = true
            break
          }
        }
      }
    }
    if (matched) continue
    out += ui[i]!
    i += 1
  }
  return out
}

export function extractUpdateSurfaceIds(cleanedUi: string): string[] {
  if (!cleanedUi.includes('surface(')) return []
  const brackets = buildBracketMap(cleanedUi)
  const ids: string[] = []
  const seenUpdate = new Set<string>()
  const createdIds = new Set<string>()
  let i = 0
  while (i < cleanedUi.length) {
    const skipped = scanStringOrComment(cleanedUi, i)
    if (skipped !== -1) {
      i = skipped
      continue
    }
    if (cleanedUi.startsWith('surface(', i) && (i === 0 || !isIdentChar(cleanedUi[i - 1]))) {
      const closeIdx = brackets[i + 7] ?? -1
      if (closeIdx !== -1) {
        const args = splitTopLevel(cleanedUi.slice(i + 8, closeIdx), ',')
        let surfaceId: string | null = null
        let isUpdate = false
        let posIdx = 0
        for (const rawArg of args) {
          const arg = stripAllComments(rawArg).trim()
          if (arg === '') continue
          const eqIdx = findTopLevelChar(arg, '=')
          if (eqIdx !== -1 && arg[eqIdx + 1] !== '=' && !/[!<>]/.test(arg[eqIdx - 1] ?? '')) {
            const k = arg.slice(0, eqIdx).trim()
            const v = arg.slice(eqIdx + 1).trim()
            if (k === 'id' || k === 'surfaceId') {
              surfaceId = parseJsonStringLiteral(v)
            } else if (k === 'update' && v === 'true') {
              isUpdate = true
            }
          } else {
            if (posIdx === 0) {
              surfaceId = parseJsonStringLiteral(arg)
            } else if (posIdx === 1 && arg === 'true') {
              isUpdate = true
            }
            posIdx += 1
          }
        }
        if (surfaceId !== null && surfaceId !== '') {
          if (isUpdate) {
            if (!createdIds.has(surfaceId) && !seenUpdate.has(surfaceId)) {
              seenUpdate.add(surfaceId)
              ids.push(surfaceId)
            }
          } else {
            createdIds.add(surfaceId)
          }
        }
        i = closeIdx + 1
        continue
      }
    }
    i += 1
  }
  return ids
}

const POINTER_STOP_CHARS = new Set(' \t\n\r=,)]}([ {;:+#"\'')

function prevNonWsChar(src: string, idx: number): string {
  let k = idx - 1
  while (k >= 0 && isWsCharCode(src.charCodeAt(k))) k -= 1
  return k >= 0 ? src[k]! : ''
}

function nextNonWsChar(src: string, idx: number): string {
  let k = idx
  while (k < src.length && isWsCharCode(src.charCodeAt(k))) k += 1
  return k < src.length ? src[k]! : ''
}

function decodeExpressStringKey(raw: string): string | null {
  if (raw.startsWith('r"""') || raw.startsWith('R"""')) {
    return raw.endsWith('"""') && raw.length >= 7 ? raw.slice(4, -3) : null
  }
  if (raw.startsWith('r"') || raw.startsWith('R"')) {
    return raw.endsWith('"') && raw.length >= 3 ? raw.slice(2, -1) : null
  }
  if (raw.startsWith('"""') && raw.endsWith('"""') && raw.length >= 6) {
    const inner = raw.slice(3, -3)
    const escaped = inner
      .replace(/\\.|"/g, (m) => (m === '"' ? '\\"' : m))
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
    try {
      const parsed = JSON.parse(`"${escaped}"`)
      return typeof parsed === 'string' ? parsed : inner
    } catch {
      return inner
    }
  }
  return parseJsonStringLiteral(raw)
}

const CONTINUATION_END_RE = /[=+\-*/%,:?|&!<>]$/
const CONTINUATION_START_RE = /^(?:[+?:.]|&&|\|\|)/

function splitExpressLogicalLines(ui: string): string[] {
  const rawLines = splitTopLevel(ui, '\n')
  const merged: string[] = []
  let activeClean = ''
  for (const line of rawLines) {
    const cleanLine = stripAllComments(line).trim()
    const shouldJoin =
      merged.length > 0 &&
      activeClean !== '' &&
      (CONTINUATION_END_RE.test(activeClean) || CONTINUATION_START_RE.test(cleanLine))
    if (shouldJoin) {
      merged[merged.length - 1] = `${merged[merged.length - 1]!}\n${line}`
      if (cleanLine !== '') activeClean = `${activeClean} ${cleanLine}`
    } else {
      merged.push(line)
      activeClean = cleanLine
    }
  }
  return merged
}

function splitTopLevelStatements(ui: string): string[] {
  const out: string[] = []
  for (const line of splitExpressLogicalLines(ui)) {
    for (const part of splitTopLevel(line, ';')) {
      out.push(part)
    }
  }
  return out
}

const SPLIT_DATA_PATH_CONT_RE = /^[ \t]*\r?\n[ \t]*([A-Za-z0-9_~./-]+)/

function scanRawExpressPointers(ui: string): string | null {
  let i = 0
  while (i < ui.length) {
    const ch = ui[i]!
    if (ch === '$' && (i === 0 || !isIdentChar(ui[i - 1]))) {
      const next = ui[i + 1]
      if (next === '/' || (next !== undefined && !POINTER_STOP_CHARS.has(next))) {
        let j = next === '/' ? i + 2 : i + 1
        let pointerBody = ''
        while (j < ui.length) {
          const segStart = j
          while (j < ui.length && !POINTER_STOP_CHARS.has(ui[j]!)) j += 1
          pointerBody += ui.slice(segStart, j)
          const endsWithSlash = pointerBody === '' || pointerBody.endsWith('/')
          if (endsWithSlash) {
            const cont = SPLIT_DATA_PATH_CONT_RE.exec(ui.slice(j))
            if (cont) {
              j += cont[0].length - cont[1]!.length
              continue
            }
          }
          break
        }
        const pointer = next === '/' ? `$/${pointerBody}` : `$${pointerBody}`
        const segs = pointerBody.split('/')
        for (const rawSeg of segs) {
          const seg = rawSeg.replace(/~1/g, '/').replace(/~0/g, '~')
          if (isDangerousObjectKey(seg)) return pointer
        }
        i = j
        continue
      }
    }
    const skipped = scanStringOrComment(ui, i)
    if (skipped !== -1) {
      i = skipped
      continue
    }
    i += 1
  }
  return null
}

export function findDangerousExpressPointer(ui: string): string | null {
  const rawPointerHit = scanRawExpressPointers(ui)
  if (rawPointerHit !== null) return rawPointerHit
  const clean = stripAllComments(ui)
  let i = 0
  while (i < clean.length) {
    const ch = clean[i]!
    if (
      ch === '"' ||
      ((ch === 'r' || ch === 'R') &&
        clean[i + 1] === '"' &&
        (i === 0 || !isIdentChar(clean[i - 1])))
    ) {
      const skipped = scanStringOrComment(clean, i)
      const end = skipped !== -1 ? skipped : clean.length
      const prevCh = prevNonWsChar(clean, i)
      if ((prevCh === '{' || prevCh === ',') && nextNonWsChar(clean, end) === ':') {
        const decoded = decodeExpressStringKey(clean.slice(i, end))
        if (decoded === '__proto__') return decoded
      }
      i = end
      continue
    }
    if ((i === 0 || !isIdentChar(clean[i - 1])) && ch === '_') {
      let j = i
      while (j < clean.length && isIdentChar(clean[j])) j += 1
      const ident = clean.slice(i, j)
      if (ident === '__proto__') {
        const prevCh = prevNonWsChar(clean, i)
        if ((prevCh === '{' || prevCh === ',') && nextNonWsChar(clean, j) === ':') return ident
      }
      i = j
      continue
    }
    i += 1
  }
  return null
}

export function findDangerousCompiledKey(node: unknown, depth = 0): string | null {
  if (typeof node !== 'object' || node === null) return null
  if (depth > 48) return '<max-depth-exceeded>'
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findDangerousCompiledKey(item, depth + 1)
      if (hit !== null) return hit
    }
    return null
  }
  const rec = node as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (key === '__proto__') return key
    const val = rec[key]
    if ((key === '@path' || key === 'path') && typeof val === 'string') {
      const segs = val.split('/')
      for (const rawSeg of segs) {
        const seg = rawSeg.replace(/~1/g, '/').replace(/~0/g, '~')
        if (isDangerousObjectKey(seg)) return val
      }
    }
    const hit = findDangerousCompiledKey(val, depth + 1)
    if (hit !== null) return hit
  }
  return null
}

export function assertSafeExpressProgram(ui: string): void {
  const dangerous = findDangerousExpressPointer(ui)
  if (dangerous !== null) {
    throw new Error(`Forbidden prototype property key "${dangerous}" in A2UI Express program.`)
  }
}

export function estimateExpressExpansionSize(ui: string, maxChars: number): number {
  const stmts = splitTopLevelStatements(ui)
  const varSizes = new Map<string, number>()
  let total = 0
  for (const stmt of stmts) {
    const { code } = splitTrailingLineComment(stmt)
    const trimmed = stripAllComments(code).trim()
    if (trimmed === '') continue
    if (/^(?:surface|deleteSurface)\s*\(/.test(trimmed)) {
      varSizes.clear()
      continue
    }
    const eqIdx = findTopLevelChar(trimmed, '=')
    const lhs = eqIdx !== -1 ? trimmed.slice(0, eqIdx).trim() : ''
    const rhs = eqIdx !== -1 ? trimmed.slice(eqIdx + 1) : trimmed
    let expanded = rhs.length
    let i = 0
    while (i < rhs.length) {
      const skipped = scanStringOrComment(rhs, i)
      if (skipped !== -1) {
        i = skipped
        continue
      }
      const ch = rhs[i]!
      if (
        /[A-Za-z_]/.test(ch) &&
        (i === 0 || (!isIdentChar(rhs[i - 1]) && rhs[i - 1] !== '.' && rhs[i - 1] !== '/'))
      ) {
        let j = i + 1
        while (j < rhs.length && isIdentChar(rhs[j])) j += 1
        const ident = rhs.slice(i, j)
        const refSize = varSizes.get(ident)
        if (refSize !== undefined) {
          const nextCh = nextNonWsChar(rhs, j)
          if (nextCh !== '(' && nextCh !== ':' && nextCh !== '=') {
            expanded += Math.max(0, refSize - ident.length)
            if (expanded > maxChars) return maxChars + 1
          }
        }
        i = j
        continue
      }
      i += 1
    }
    total += expanded
    if (total > maxChars) return maxChars + 1
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhs)) {
      varSizes.set(lhs, expanded)
    }
  }
  return total
}

export function preprocessExpressProgram(ui: string): string {
  const step0 = expandDateRangeShorthandChecks(ui)
  const step1 = desugarExpressConcat(step0)
  const step2 = foldNestedCondToLookup(step1)
  return flattenChainedCalc(step2)
}
