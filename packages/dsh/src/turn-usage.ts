/**
 * Turn billing/usage accumulation, tool-error ref formatting, and user
 * correction classification helpers for @nebis/dsh.
 */
import { createHash } from 'node:crypto'

type JsonRecord = Record<string, unknown>
interface Route {
  provider: string
  model: string
}

const record = (value: unknown): JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {}

export function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:/@+-]{0,159}$/i.test(value) &&
    !/\/\/|^(?:sk-|gh[pousr]_|github_pat_|AIza|AKIA|Bearer\b)/i.test(value)
}

export function turnMeasurements(data: unknown): JsonRecord {
  const d = record(data)
  const fields: JsonRecord = {}
  const usage = record(d.billing ?? d.usage)
  const provider = usage.provider ?? d.provider
  const model = usage.model ?? d.model
  const input = usage.input ?? usage.input_tokens
  const cacheRead = usage.cacheRead ?? usage.cache_read_input_tokens
  const cacheWrite = usage.cacheWrite ?? usage.cache_creation_input_tokens
  const output = usage.output ?? usage.output_tokens
  if (validIdentifier(provider) && validIdentifier(model) &&
      typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 &&
      typeof cacheRead === 'number' && Number.isSafeInteger(cacheRead) && cacheRead >= 0 &&
      typeof cacheWrite === 'number' && Number.isSafeInteger(cacheWrite) && cacheWrite >= 0 &&
      typeof output === 'number' && Number.isSafeInteger(output) && output >= 0) {
    fields.billing = { provider, model, input, cacheRead, cacheWrite, output }
    fields.usageKind = 'turn'
  }
  const id = d.requestId ?? d.request_id ?? usage.requestId
  if (typeof id === 'string' && id.trim()) fields.requestHash = createHash('sha256').update(id).digest('hex')
  if (typeof d.accepted === 'boolean') fields.accepted = d.accepted
  if (typeof d.humanMinutes === 'number' && Number.isFinite(d.humanMinutes) && d.humanMinutes >= 0) fields.humanMinutes = d.humanMinutes
  return fields
}

function routeOf(event: unknown): Route | null {
  const ev = record(event)
  const data = record(ev.data ?? event)
  const source = ev.type === 'model/selection' ? data
    : ev.type === 'request/header' ? record(record(data.header).config)
      : null
  if (!source) return null
  const { provider, model } = source
  if (!validIdentifier(provider) || !validIdentifier(model)) return null
  return { provider, model }
}

export function createUsageAccumulator(previousRoute: Route | null = null) {
  const routes = new Set<string>()
  let route: Route | null = null
  const totals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  let messages = 0
  let complete = true
  return {
    observe(event: unknown) {
      const ev = record(event)
      const named = routeOf(event)
      if (named) {
        if (!route || ev.type === 'model/selection') route = named
        routes.add(JSON.stringify([named.provider, named.model]))
        return
      }
      const data = record(ev.data ?? event)
      if (ev.type !== 'assistant/message' || record(data.message).role !== 'assistant') return
      messages += 1
      const usage = record(data.usage)
      const input = usage.inputTokens
      const output = usage.outputTokens
      if (typeof input !== 'number' || typeof output !== 'number' || !Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0) { complete = false; return }
      const cacheRead = usage.cacheReadTokens ?? 0
      const cacheWrite = usage.cacheWriteTokens ?? 0
      if (typeof cacheRead !== 'number' || typeof cacheWrite !== 'number' ||
          !Number.isSafeInteger(cacheRead) || !Number.isSafeInteger(cacheWrite) || cacheRead < 0 || cacheWrite < 0) { complete = false; return }
      totals.input += input
      totals.cacheRead += cacheRead
      totals.cacheWrite += cacheWrite
      totals.output += output
    },
    result() {
      if (routes.size > 1) return { route: null }
      const resolved = route ?? (routes.size === 0 ? previousRoute : null)
      if (!complete || messages === 0 || !resolved) return { route: resolved }
      if (!Object.values(totals).every((n) => Number.isSafeInteger(n) && n >= 0)) return { route: resolved }
      return { billing: { provider: resolved.provider, model: resolved.model, ...totals }, usageKind: 'turn', route: resolved }
    },
  }
}

export function accumulateUsage(events: Iterable<unknown>, previousRoute: Route | null = null) {
  const accumulator = createUsageAccumulator(previousRoute)
  for (const event of events) accumulator.observe(event)
  return accumulator.result()
}

export function abortedToolError(data: unknown): boolean {
  const err = record(record(data).error)
  return err.name === 'AbortError' || err.code === 'ABORTED'
}

export function toolErrorRef(data: unknown, skill: unknown): string {
  const d = record(data)
  const err = d.error
  const e = record(err)
  const name = e.name ?? e.type ?? null
  const code = typeof err === 'object' ? e.code ?? null : null
  const exit = Number(d.exitCode) > 0 ? `exit ${d.exitCode}` : null
  const parts = [name, code].filter(validIdentifier)
  if (exit) parts.push(exit)
  if (parts.length === 0) {
    const message = record(d.message)
    const blocks = message.content
    const block = Array.isArray(blocks) ? record(blocks[0]) : {}
    if (skill && message.isError === true && Array.isArray(blocks) && blocks.length === 1 &&
        block.type === 'text' && block.text === `Error: skill "${skill}" is unknown or no longer available`) return 'SKILL_UNAVAILABLE'
    return 'tool:error'
  }
  const head = parts[0]
  const rest = parts.slice(1)
  return rest.length > 0 ? `${head}(${rest.join(', ')})` : head
}

export function correctionRef(text: string): string {
  const digest = createHash('sha256').update(text.replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex')
  const kind = correctionCategory(text)
  const temporary = /这次|这回|这轮|这一次|本次|本轮|临时|暂时|仅限当前|只限当前|\b(?:this (?:time|once|turn|task|session)|for now|temporar(?:y|ily)|one[- ]off|just once)\b/i.test(text)
  return `${temporary && kind === 'explicit' ? 'temporary' : kind}#${digest.slice(0, 16)}`
}

const EXPLICIT_CORRECTION = /不对(?!称)|不是这样|不是这个|(?<!不)错了|又错|重做|重新来|重新做|还是不行|\bwrong\b|\bredo\b|\bthat'?s not\b|\bnot what\b/i
const CHINESE_PREFERENCE = /^以后(?!\s*再(?:说|讲|看|聊|讨论))|(?:以后|往后)[^。\n]{0,12}都|以后(?:不要|别)|不要再/

const CORRECTION_PATTERNS = [
  EXPLICIT_CORRECTION, CHINESE_PREFERENCE, /改一下/, /改成/,
  /\balways do\b/i, /\binstead\b/i, /\bno[,.]\s/i, /\bnope\b/i, /\bdon'?t\b/i,
]
const NON_CORRECTION_PATTERNS = [
  /\bno problem\b/i, /\bno worries\b/i, /\bnot sure\b/i, /\bno idea\b/i, /\bnot now\b/i,
  /\bdon'?t know\b/i,
]
const STRONG_CORRECTION = /重做|重新|不对(?!称)|(?<!不)错了|wrong|redo|instead/i

const QUESTION_OR_NEGATED = {
  question: /[?？]\s*$|^(?:what|why|how|where|when|who|which|is|are|was|were|do|does|did|can|could|should|would|will|have|has)\b|^(?:为什么|为何|怎么|怎样|如何|哪|是否|是不是|能不能|可不可以|有没有)/i,
  negated: /(?:不|别|不要|不用|不必|无需|没必要|没有必要)(?:用|要|必)?(?:重做|重新来|重新做|改|错|动)|没(?:有)?错|不是错|(?:n'?t|\bnot|\bnever)\s+(?:wrong|redo|redo it|change|be wrong)\b|\b(?:no|don'?t)\s+(?:need|have)\s+to\s+(?:redo|change)\b/i,
}
function isQuestionOrNegated(text: string): boolean {
  return QUESTION_OR_NEGATED.question.test(text) || QUESTION_OR_NEGATED.negated.test(text)
}
const CLAUSE_SPLIT = /(?<=[，；;。！!？?\n])|\b(?:but|however)\b|(?=但(?:是)?)/i
function correctionClauses(text: string): string[] {
  return text.split(CLAUSE_SPLIT).map((clause) => clause.trim()).filter((clause) =>
    clause !== '' && !isQuestionOrNegated(clause))
}

const STANDING_PREFERENCE = /以后就|不再|\balways do\b|\bfrom now on\b|\bnever\b|\bdon'?t ever\b/i
const NEW_INSTRUCTION = /改一下|改成|换成|用.+代替|\binstead\b|\buse .+ instead\b/i
const BARE_NEGATION = /^(no|nope|nah)\b/i

export function correctionCategory(text: unknown): 'explicit' | 'instruction' | 'preference' | 'negation' | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed === '') return null
  const clauses = correctionClauses(trimmed)
  if (clauses.length === 0) return null
  if (clauses.some((clause) => EXPLICIT_CORRECTION.test(clause))) return 'explicit'
  if (clauses.some((clause) => CHINESE_PREFERENCE.test(clause) || STANDING_PREFERENCE.test(clause))) return 'preference'
  if (clauses.some((clause) => NEW_INSTRUCTION.test(clause))) return 'instruction'
  if (clauses.some((clause) => BARE_NEGATION.test(clause))) return 'negation'
  return 'negation'
}

export function looksLikeCorrection(text: unknown): boolean {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > 2000) return false
  if (NON_CORRECTION_PATTERNS.some((re) => re.test(trimmed)) && !STRONG_CORRECTION.test(trimmed)) {
    return false
  }
  return correctionClauses(trimmed).some((clause) => CORRECTION_PATTERNS.some((re) => re.test(clause)))
}
