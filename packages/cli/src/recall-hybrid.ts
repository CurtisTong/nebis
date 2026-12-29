/**
 * Offline Hybrid Retrieval, Knowledge Applicability, and Confidence scoring.
 *
 * Pure, zero-dependency, deterministic L1 primitive (RFC-0002 compliant: no
 * network calls, no model inference, no external vector DB).
 */

import path from 'node:path'
import { oneLine } from './text.js'

const COMMON_WORDS = new Set([
  'the', 'for', 'and', 'with', 'this', 'please', 'to', 'in', 'on', 'of', 'at', 'by', 'as', 'is', 'be',
  'or', 'an', 'it', 'if', 'do', 'we', 'my', 'so', 'no', 'up', 'are', 'was', 'has', 'had', 'can', 'not',
  'but', 'use', 'all', 'any', 'our', 'out', 'how', 'why', 'what', 'when', 'that', 'from', 'into', 'only',
  'must', 'also', 'will', 'your', 'they', 'them', 'then', 'than', 'should', 'would', 'could', 'about',
  'after', 'before', 'where', 'which', 'there', 'their', 'write', 'using', 'does', 'have', 'been',
  '修复', '一下', '帮我', '问题', '如何', '怎么', '什么', '一个', '这个', '那个', '可以', '需要',
  '应该', '进行', '通过', '如果', '以及', '或者', '不要', '不能', '必须', '所有', '还是',
  '请问', '解释', '分析', '生成', '编写', '实现', '为什么', '时间', '方式', '方法', '内容', '结果',
])

const MAX_ALIAS_SCORE = 4

/** One candidate document passed to the hybrid scorer. */
export interface HybridDocument {
  title?: unknown
  text?: unknown
  aliases?: unknown
}

export interface HybridOptions {
  automatic?: boolean
  groups?: readonly (readonly string[])[]
}

export interface HybridBreakdown {
  lexical: number
  bm25: number
  stem: number
  alias: number
  bilingual: number
  semantic: number
}

export interface HybridMatch {
  lexicalScore: number
  bm25Score?: number
  stemScore?: number
  semanticScore: number
  groups: number[]
  bilingualHits?: number
  aliases?: string[]
  [key: string]: unknown
}

export interface HybridScore {
  score: number
  breakdown?: HybridBreakdown
  match?: HybridMatch
}

export interface RecallProvider {
  id: string
  score(query: unknown, docs: readonly HybridDocument[], opts?: HybridOptions): HybridScore[]
}

/**
 * Curated, high-precision built-in bilingual engineering concepts.
 * Kept deliberately tight so negative/off-topic queries do not falsely match.
 */
const BUILTIN_BILINGUAL_CONCEPTS = [
  ['pnpm', 'package manager', '包管理', '安装依赖'],
  ['migration', 'migrations', '数据库迁移', '表结构变更'],
  ['rollback', '回滚', '撤回发布'],
  ['release', 'publish', '发版', '发布检查'],
  ['secret', 'secrets', 'credential', 'credentials', '密钥', '凭据'],
  ['timeout', '超时'],
  ['retry', 'retries', '重试'],
  ['cache', 'caching', '缓存'],
  ['docker', 'container', '容器'],
  ['permission', 'permissions', 'rbac', '权限'],
  ['auth', 'authentication', 'oauth', '鉴权', '认证'],
  ['lint', 'linter', 'eslint', '代码检查'],
  ['cron', 'schedule', '定时任务'],
  ['queue', 'mq', '消息队列'],
  ['transaction', '事务'],
  ['csrf', 'xss', '安全漏洞'],
  ['timestamp', 'timestamps', '时间戳'],
  ['timezone', 'utc', 'iso 8601', 'iso-8601', '时区'],
  ['symlink', 'symbolic link', 'lstat', 'realpath', '符号链接', '软链接', '路径穿越'],
  ['atomic write', 'rename', '原子写入', '半截'],
  ['loopback', 'localhost', '127.0.0.1', 'cors', '监听地址', '跨源', 'local debug', 'dev server', 'developer laptop', 'web dashboard', 'companion ui', 'local http'],
  ['cents', 'payment', 'prices', '金额', '价格', '浮点数', '精度丢失', '小数点'],
  ['tmpdir', 'temporary home', 'personal stores', 'isolated temporary', '个人目录', '隔离本机'],
  ['ddl', 'locking', 'table lock', 'add an index', '锁表', '大表', '加索引'],
  ['quotation', 'commercial quotation', '报价单', '商务报价', '含税', '价格明细', '甲方', '必填条款'],
  ['incident', 'postmortem', 'root cause', '故障', '复盘', '根因', '事后总结'],
]

export function normalizeRecallText(text: unknown, automatic: boolean = false): string {
  let normalized = String(text ?? '').normalize('NFKC')
  // 问句和操作用语不能给自动召回凑分。保留 CAN、FIX 等全大写技术缩写。
  if (automatic) {
    normalized = normalized
      .replace(/为什么|是什么|什么是|什么意思|怎么|如何|请问|解释一下|帮我|修复|排查一下/gu, ' ')
      .replace(/\b(?:what|why|how|is|are|do|does|can|could|you|to|explain|fix|please)\b/gi, (word) =>
        word === word.toUpperCase() ? word : ' ',
      )
  }
  return oneLine(normalized).toLowerCase()
}

/**
 * Lightweight, safe English stemmer for common inflections without mangling
 * short technical identifiers (e.g. `css`, `sql`, `npm`, `pnpm`, `api`).
 */
export function stemToken(word: string): string {
  if (!/^[a-z]{5,}$/.test(word)) return word
  if (word.endsWith('ies') && word.length >= 6) return `${word.slice(0, -3)}y`
  if (word.endsWith('ing') && word.length >= 7) return word.slice(0, -3)
  if (word.endsWith('ed') && word.length >= 6) return word.slice(0, -2)
  if (word.endsWith('es') && word.length >= 6 && /(?:ch|sh|ss|x|z)es$/.test(word)) return word.slice(0, -2)
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) {
    return word.slice(0, -1)
  }
  return word
}

/** Extract term frequencies (for BM25) excluding stopwords in one scan. */
export function extractTermCounts(normalized: string): Map<string, number> {
  const counts = new Map<string, number>()
  const add = (tok: string) => {
    if (!tok || COMMON_WORDS.has(tok)) return
    counts.set(tok, (counts.get(tok) ?? 0) + 1)
  }
  for (const word of normalized.match(/\p{Script=Han}+|[a-z0-9]+/gu) ?? []) {
    if (/^\p{Script=Han}/u.test(word)) {
      const chars = [...word]
      for (let i = 1; i < chars.length; i += 1) add(chars[i - 1] + chars[i])
    } else if (word.length > 1) {
      add(word)
    }
  }
  return counts
}

/** Extract lexical terms (Han bigrams + ASCII identifiers) excluding stopwords. */
export function extractTerms(normalized: string): Set<string> {
  return new Set(extractTermCounts(normalized).keys())
}

export function containsPhrase(text: string, phrase: string): boolean {
  for (let i = text.indexOf(phrase); i !== -1; i = text.indexOf(phrase, i + 1)) {
    if (/^[a-z0-9]/.test(phrase) && /[a-z0-9]/.test(text[i - 1] ?? '')) continue
    if (/[a-z0-9]$/.test(phrase) && /[a-z0-9]/.test(text[i + phrase.length] ?? '')) continue
    return true
  }
  return false
}

/**
 * Deterministic lexical similarity for duplicate guidance hints. Returns the
 * shared term count, Jaccard similarity, and containment of the shorter text.
 */
export function textSimilarity(a: unknown, b: unknown): { shared: number; jaccard: number; containment: number } {
  const left = extractTerms(normalizeRecallText(a))
  const right = extractTerms(normalizeRecallText(b))
  if (!left.size || !right.size) return { shared: 0, jaccard: 0, containment: 0 }
  let shared = 0
  for (const term of left) if (right.has(term)) shared += 1
  const union = left.size + right.size - shared
  return {
    shared,
    jaccard: union === 0 ? 0 : shared / union,
    containment: shared / Math.min(left.size, right.size),
  }
}

function noteMatches(note: unknown, prompt: string, queryTerms: ReadonlySet<string>): { matched: boolean; overlap: number; coverage: number } {
  const text = normalizeRecallText(note)
  if (!text) return { matched: false, overlap: 0, coverage: 0 }
  const terms = extractTerms(text)
  if (text.length >= 2 && containsPhrase(prompt, text)) {
    return { matched: true, overlap: Math.max(1, terms.size), coverage: 1 }
  }
  if (!terms.size || !queryTerms.size) return { matched: false, overlap: 0, coverage: 0 }
  let overlap = 0
  for (const term of terms) if (queryTerms.has(term)) overlap += 1
  const coverage = Number((overlap / terms.size).toFixed(3))
  return { matched: overlap >= 2 && coverage >= 0.75, overlap, coverage }
}

/**
 * Offline applicability notes (`when` / `notWhen`). A query that strongly
 * matches a rule's counter-example is not applicable; a strong `when` match
 * receives a small, bounded boost. Pure lexical/semantic-term matching, with
 * no model or network calls.
 */
export function evaluateApplicationNotes(
  { when = '', notWhen = '' }: { when?: unknown; notWhen?: unknown } = {},
  queryText: unknown = '',
  { automatic = false }: { automatic?: boolean } = {},
): { applicable: boolean; boost: number; reason: string | null; overlap: number; coverage: number; matchedNote?: string; matched?: boolean } {
  const prompt = normalizeRecallText(queryText, automatic)
  const queryTerms = extractTerms(prompt)
  if (!queryTerms.size) return { applicable: true, boost: 1, reason: null, overlap: 0, coverage: 0 }
  if (typeof notWhen === 'string' && notWhen.trim()) {
    const check = noteMatches(notWhen, prompt, queryTerms)
    if (check.matched) {
      return { applicable: false, boost: 0, reason: 'not-when-match', matchedNote: 'notWhen', ...check }
    }
  }
  if (typeof when === 'string' && when.trim()) {
    const check = noteMatches(when, prompt, queryTerms)
    if (check.matched) {
      return { applicable: true, boost: 1.1, reason: 'when-match', matchedNote: 'when', ...check }
    }
  }
  return { applicable: true, boost: 1, reason: null, overlap: 0, coverage: 0 }
}

// ---------------------------------------------------------------------------
// Knowledge Applicability
// ---------------------------------------------------------------------------

function normalizeSlash(value: unknown): string {
  return String(value ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

/** Convert a simple glob pattern (*, **, ?) into a RegExp. */
export function globToRegExp(pattern: unknown): RegExp {
  const normalized = normalizeSlash(pattern)
  let regex = '^'
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?'
          i += 2
        } else {
          regex += '.*'
          i += 1
        }
      } else {
        regex += '[^/]*'
      }
    } else if (ch === '?') {
      regex += '[^/]'
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`
    } else {
      regex += ch
    }
  }
  regex += '$'
  return new RegExp(regex, 'i')
}

export function matchGlob(pattern: unknown, filePath: unknown): boolean {
  const target = normalizeSlash(filePath).replace(/\/+$/, '')
  const pat = normalizeSlash(pattern).replace(/\/+$/, '')
  if (!target || !pat) return false
  if (globToRegExp(pat).test(target)) return true
  // A directory-scoped glob such as `packages/web/**` also matches the
  // directory path itself when a prompt mentions only `packages/web`.
  if (pat.endsWith('/**') && target === pat.slice(0, -3)) return true
  // Bare basename patterns like `*.sql` or `Dockerfile` also match nested paths.
  if (!pat.includes('/')) {
    return globToRegExp(pat).test(path.posix.basename(target))
  }
  return false
}

/**
 * Extract file-like paths mentioned in a prompt plus any explicit caller paths.
 */
export function extractContextPaths(prompt: unknown = '', explicitPaths: unknown = []): string[] {
  const found = new Set<string>()
  if (Array.isArray(explicitPaths)) {
    for (const p of explicitPaths) {
      if (typeof p === 'string' && p.trim()) found.add(normalizeSlash(p))
    }
  } else if (typeof explicitPaths === 'string' && explicitPaths.trim()) {
    for (const p of explicitPaths.split(',')) {
      if (p.trim()) found.add(normalizeSlash(p))
    }
  }
  const text = String(prompt ?? '')
  // Match relative paths with at least one slash or a known file extension.
  const pathPattern = /(?:^|[\s`'"(\[])((?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+|[a-zA-Z0-9._-]+\.(?:mjs|cjs|js|ts|tsx|jsx|java|py|go|rs|sql|yaml|yml|json|toml|md|css|scss|html|sh|xml|gradle|kt))(?=$|[\s`'".,:;)\]])/g
  let m: RegExpExecArray | null
  while ((m = pathPattern.exec(text)) !== null) {
    const candidate = normalizeSlash(m[1])
    if (candidate && !/^https?:\/\//i.test(candidate)) {
      found.add(candidate)
    }
  }
  return [...found]
}

/**
 * Normalize applicability metadata from either a memory entry or skill frontmatter.
 */
export interface Applicability {
  paths: string[]
  taskTypes: string[]
  os: string[]
  stack: string[]
}

export interface ApplicabilityContext {
  platform?: string
  taskType?: string
  activeStacks?: ReadonlySet<unknown>
  paths?: readonly string[]
}

export interface ApplicabilityResult {
  applicable: boolean
  boost: number
  reason?: string
  matchedPaths?: string[]
}

export function normalizeApplicability(raw: Record<string, unknown> | null | undefined = {}): Applicability {
  const app = (raw && typeof raw.applicability === 'object' && !Array.isArray(raw.applicability)
    ? raw.applicability
    : {}) as Record<string, unknown>
  const listOf = (val: unknown): string[] =>
    Array.isArray(val)
      ? [...new Set(val.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()))]
      : []
  const paths = [...new Set([...listOf(app.paths), ...listOf(raw?.paths)])].map(normalizeSlash)
  const taskTypes = [...new Set([...listOf(app.taskTypes), ...listOf(raw?.taskTypes)])].map((t) => t.toLowerCase())
  const osList = [...new Set([...listOf(app.os), ...listOf(raw?.os)])].map((o) => o.toLowerCase())
  const stack = [...new Set([...listOf(app.stack), ...listOf(app.languages), ...listOf(raw?.languages)])].map((s) =>
    s.toLowerCase(),
  )
  return { paths, taskTypes, os: osList, stack }
}

/**
 * Evaluate whether a knowledge item applies to the current task context.
 * Returns `{ applicable, boost, reason?, matchedPaths? }`.
 */
export function evaluateApplicability(declared: Applicability | null | undefined, context: ApplicabilityContext = {}): ApplicabilityResult {
  const app = declared ?? { paths: [], taskTypes: [], os: [], stack: [] }
  const platform = (context.platform ?? process.platform).toLowerCase()
  if (app.os.length > 0 && !app.os.includes(platform)) {
    return { applicable: false, boost: 0, reason: 'os-mismatch' }
  }
  const taskType = typeof context.taskType === 'string' ? context.taskType.toLowerCase() : null
  if (app.taskTypes.length > 0 && taskType && taskType !== 'default' && !app.taskTypes.includes(taskType)) {
    return { applicable: false, boost: 0, reason: 'task-type-mismatch' }
  }
  const activeStacks = context.activeStacks instanceof Set ? context.activeStacks : new Set<unknown>()
  if (app.stack.length > 0 && activeStacks.size > 0 && !app.stack.some((s) => activeStacks.has(s))) {
    return { applicable: false, boost: 0, reason: 'stack-mismatch' }
  }
  const ctxPaths: readonly string[] = Array.isArray(context.paths) ? context.paths : []
  if (app.paths.length > 0 && ctxPaths.length > 0) {
    const matchedPaths = ctxPaths.filter((fp) => app.paths.some((pat) => matchGlob(pat, fp)))
    if (matchedPaths.length === 0) {
      return { applicable: false, boost: 0, reason: 'path-mismatch' }
    }
    return { applicable: true, boost: 1.25, matchedPaths }
  }
  let boost = 1
  if (app.taskTypes.length > 0 && taskType && app.taskTypes.includes(taskType)) boost *= 1.1
  return { applicable: true, boost }
}

// ---------------------------------------------------------------------------
// Knowledge Confidence
// ---------------------------------------------------------------------------

const CONFIDENCE_WORDS = { high: 0.85, medium: 0.65, low: 0.4 }

/**
 * Resolve deterministic confidence in [0.2, 1.0] for a memory or skill entry.
 */
export function resolveConfidence(
  entry: { confidence?: unknown; promotedFrom?: unknown; evidence?: unknown; verificationTier?: unknown } = {},
  { kind = 'memory', scope = 'project', mandatory = false }: { kind?: string; scope?: string; mandatory?: boolean } = {},
): number {
  if (mandatory === true) return 1.0
  const raw = entry?.confidence
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Number(Math.min(1, Math.max(0.2, raw)).toFixed(3))
  }
  if (typeof raw === 'string' && raw.trim().toLowerCase() in CONFIDENCE_WORDS) {
    return (CONFIDENCE_WORDS as Record<string, number>)[raw.trim().toLowerCase()]
  }
  let score = kind === 'skill' ? (scope === 'team' ? 0.75 : 0.7) : 0.65
  if (Array.isArray(entry?.promotedFrom)) {
    const uniqueRoots = new Set(entry.promotedFrom.filter((r): r is string => typeof r === 'string' && r.trim() !== '').map((r) => path.resolve(r.trim())))
    if (uniqueRoots.size >= 2) score += 0.12
  }
  if (Array.isArray(entry?.evidence) && entry.evidence.length >= 2) {
    score += Math.min(0.1, (entry.evidence.length - 1) * 0.04)
  }
  const tier = typeof entry?.verificationTier === 'string' ? entry.verificationTier.toUpperCase() : ''
  if (tier === 'T3') score += 0.15
  else if (tier === 'T2') score += 0.1
  else if (tier === 'T1') score += 0.05
  return Number(Math.min(1, Math.max(0.2, score)).toFixed(3))
}

/**
 * Map confidence [0.2, 1.0] to a bounded ranking multiplier [0.85, 1.15].
 * Only explicit confidence values (or verified T2/T3 tiers) adjust ranking order
 * so implicit scope priority (`project > team > user > builtin`) stays intact
 * on equal-relevance hits.
 */
export function confidenceFactor(confidence: unknown, { explicit = true }: { explicit?: boolean } = {}): number {
  if (!explicit) return 1
  const c = typeof confidence === 'number' && Number.isFinite(confidence) ? Math.min(1, Math.max(0.2, confidence)) : 0.65
  return Number((0.85 + ((c - 0.2) / 0.8) * 0.3).toFixed(4))
}

// ---------------------------------------------------------------------------
// Offline Hybrid Retrieval (BM25 + Stemming + Aliases + Bilingual Concepts)
// ---------------------------------------------------------------------------

/**
 * Score a set of candidate documents against a query using offline Hybrid
 * Retrieval:
 *   1. Exact lexical + BM25/IDF channel (title weighted 2x, body 1x)
 *   2. Lightweight stem overlap channel (catches singular/plural/verb forms)
 *   3. Capped per-entry alias matching
 *   4. Custom semantic groups + curated built-in bilingual concept bridge
 *
 * Each doc in `docs` has: `{ title, text, aliases }`.
 * Returns an array of `{ score, match }` aligned with `docs`.
 */
export function scoreHybridDocuments(
  queryText: unknown,
  docs: readonly HybridDocument[],
  { automatic = false, groups = [] }: HybridOptions = {},
): HybridScore[] {
  const prompt = normalizeRecallText(queryText, automatic)
  const queryTerms = extractTerms(prompt)
  const queryStems = new Set([...queryTerms].map(stemToken))

  const customConcepts = groups
    .map((phrases, i) => ({
      index: i + 1,
      phrases,
      stated: phrases.filter((phrase) => containsPhrase(prompt, phrase)),
    }))
    .filter((group) => group.stated.length > 0)

  const builtinConcepts = BUILTIN_BILINGUAL_CONCEPTS.map((phrases, i) => ({
    index: i + 1,
    phrases,
    stated: phrases.filter((phrase) => containsPhrase(prompt, phrase)),
  })).filter((group) => group.stated.length > 0)

  if (!queryTerms.size && !customConcepts.length && !builtinConcepts.length) {
    return docs.map(() => ({ score: 0 }))
  }

  // Pre-tokenize corpus to compute document frequencies (IDF) and avgdl for BM25.
  const tokenized = docs.map((doc) => {
    const label = normalizeRecallText(doc.title ?? '')
    const content = normalizeRecallText(doc.text ?? '')
    const labelCounts = extractTermCounts(label)
    const bodyCounts = extractTermCounts(content)
    const labelTerms = new Set(labelCounts.keys())
    const bodyTerms = new Set(bodyCounts.keys())
    const docTerms = new Set([...labelTerms, ...bodyTerms])
    const docStems = new Set([...docTerms].map(stemToken))
    let docLen = 0
    for (const c of labelCounts.values()) docLen += c
    for (const c of bodyCounts.values()) docLen += c
    return {
      label,
      content,
      labelTerms,
      bodyTerms,
      labelCounts,
      bodyCounts,
      docTerms,
      docStems,
      docLen: Math.max(1, docLen),
      aliases: (Array.isArray(doc.aliases) ? doc.aliases : []) as unknown[],
    }
  })

  const N = Math.max(1, tokenized.length)
  const avgdl = tokenized.reduce((sum, d) => sum + d.docLen, 0) / N
  const df = new Map<string, number>()
  for (const d of tokenized) {
    for (const term of d.docTerms) df.set(term, (df.get(term) ?? 0) + 1)
  }
  const idf = (term: string) => Math.log(1 + (N - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5))

  const k1 = 1.2
  // Nebis memory claims and skill descriptions are already bounded short summaries;
  // keeping b = 0 preserves IDF discrimination without penalizing slightly longer
  // rules or breaking equal-match scope precedence (project > team > user > builtin).
  const b = 0

  return tokenized.map((doc) => {
    // Channel 1: Exact lexical + BM25/IDF
    let lexicalScore = 0
    let bm25Raw = 0
    for (const word of queryTerms) {
      const inLabel = doc.labelTerms.has(word)
      const inBody = doc.bodyTerms.has(word)
      if (!inLabel && !inBody) continue
      lexicalScore += inLabel ? 2 : 1
      const tf = (doc.labelCounts.get(word) ?? 0) * 2 + (doc.bodyCounts.get(word) ?? 0)
      const denom = tf + k1 * (1 - b + b * (doc.docLen / Math.max(1, avgdl)))
      bm25Raw += idf(word) * ((tf * (k1 + 1)) / Math.max(0.001, denom))
    }
    const bm25Score = Number(bm25Raw.toFixed(3))

    // Channel 2: Lightweight stem overlap (only for query stems not already matched verbatim)
    let stemScore = 0
    for (const stem of queryStems) {
      if (queryTerms.has(stem) && doc.docTerms.has(stem)) continue
      if (doc.docStems.has(stem)) stemScore += 0.75
    }
    stemScore = Number(Math.min(2.25, stemScore).toFixed(3))

    // Channel 3: Per-entry aliases (capped)
    let aliasScore = 0
    const matchedAliases: string[] = []
    if (doc.aliases.length > 0) {
      let phraseHits = 0
      const aliasTermHits = new Set()
      for (const raw of doc.aliases) {
        if (typeof raw !== 'string') continue
        const phrase = normalizeRecallText(raw)
        if (phrase.length < 2) continue
        if (containsPhrase(prompt, phrase)) {
          phraseHits += 1
          matchedAliases.push(raw.trim())
          continue
        }
        const aliasTerms = extractTerms(phrase)
        if (aliasTerms.size > 0) {
          let hitCount = 0
          for (const word of aliasTerms) {
            if (queryTerms.has(word)) {
              hitCount += 1
              aliasTermHits.add(word)
            }
          }
          if (hitCount === aliasTerms.size) {
            phraseHits += 1
            matchedAliases.push(raw.trim())
          }
        }
      }
      aliasScore = Math.min(MAX_ALIAS_SCORE, phraseHits * 3 + aliasTermHits.size)
    }

    // Channel 4: Custom semantic groups + built-in bilingual concept bridge
    // When custom semantic groups already matched, do not double-count with built-in concepts.
    const present = (phrase: string) => containsPhrase(doc.label, phrase) || containsPhrase(doc.content, phrase)
    const matchedGroups: number[] = []
    for (const { index, phrases, stated } of customConcepts) {
      if (!stated.some(present) && phrases.some(present)) matchedGroups.push(index)
    }
    let bilingualHits = 0
    if (matchedGroups.length === 0) {
      for (const { phrases, stated } of builtinConcepts) {
        if (!stated.some(present) && phrases.some(present)) bilingualHits += 1
      }
    }
    // Keep one concept below the default automatic minScore (2) so a single
    // loose bridge cannot trigger auto-recall on its own; multiple independent
    // concepts reinforce each other (1.75 each, capped at 4).
    const bilingualScore = Math.min(4, bilingualHits * 1.75)
    const semanticScore = Number((matchedGroups.length * 2 + aliasScore + bilingualScore).toFixed(3))

    // Hybrid fusion: preserve backward-compatible score magnitude while letting
    // BM25/IDF break ties and lift rare, discriminative technical matches.
    const hybridRaw = lexicalScore + bm25Score * 0.3 + stemScore + semanticScore
    const score = hybridRaw > 0 ? Number(hybridRaw.toFixed(3)) : 0
    if (score === 0) return { score: 0 }

    return {
      score,
      breakdown: {
        lexical: lexicalScore,
        bm25: bm25Score,
        stem: stemScore,
        alias: aliasScore,
        bilingual: bilingualScore,
        semantic: semanticScore,
      },
      match: {
        lexicalScore,
        ...(bm25Score > 0 ? { bm25Score } : {}),
        ...(stemScore > 0 ? { stemScore } : {}),
        semanticScore,
        groups: matchedGroups,
        ...(bilingualHits > 0 ? { bilingualHits } : {}),
        ...(matchedAliases.length ? { aliases: [...new Set(matchedAliases)].slice(0, 4) } : {}),
      },
    }
  })
}

/**
 * N-008: Pluggable RecallProvider interface.
 * Default kernel provider is purely offline (zero external dependencies, zero
 * network/vector DB calls). Custom providers only need `{ id, score(query, docs, opts) }`.
 */
export function createHybridRecallProvider(): RecallProvider {
  return {
    id: 'hybrid-offline',
    score(query: unknown, docs: readonly HybridDocument[], opts: HybridOptions = {}) {
      return scoreHybridDocuments(query, docs, opts)
    },
  }
}

export function resolveRecallProvider(custom: unknown = null): RecallProvider {
  const candidate = custom as { id?: unknown; score?: unknown } | null | undefined
  if (candidate && typeof candidate.id === 'string' && typeof candidate.score === 'function') {
    return custom as RecallProvider
  }
  return createHybridRecallProvider()
}
