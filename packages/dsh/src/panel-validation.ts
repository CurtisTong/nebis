/**
 * Input validation and HTTP helpers for the DSH panel routes.
 *
 * Every browser-supplied value that crosses into kernel argv or stdin is fenced
 * here before a subprocess is spawned.
 */

const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export function safeRef(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return REF.test(trimmed) ? trimmed : null
}

const LOCALES = ['en', 'zh'] as const

export function safeLocale(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const tag = value.trim().replace(/_/g, '-').toLowerCase()
  if (tag === '') return null
  const base = tag.split('-')[0]
  return (LOCALES as readonly string[]).includes(base) ? base : null
}

const PROPOSAL_ID = /^p-\d{8}-\d{3}$/

export function safeProposalId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return PROPOSAL_ID.test(trimmed) ? trimmed : null
}

/** 单条审阅只允许接受或拒绝，撤销在单独的入口核对记录。 */
export const ACTIONS = ['accept', 'reject'] as const

export function safeAction(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return (ACTIONS as readonly string[]).includes(trimmed) ? trimmed : null
}

const MAX_REASON = 500

export function safeReason(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return null
  // Control characters would end a line in a JSON file that is read in a
  // terminal; a reason is a sentence, not a payload.
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned === '') return null
  return cleaned.length > MAX_REASON ? cleaned.slice(0, MAX_REASON) : cleaned
}

const CAPTURE_FIELDS = new Set(['scope', 'kind', 'title', 'claim', 'body', 'tool', 'beforeAfter', 'locale'])
const CAPTURE_TEXT_LIMITS: Record<string, number> = { title: 200, claim: 2000, body: 64000 }
const CAPTURE_EXAMPLE_LIMIT = 4000
const SAFE_CAPTURE_KIND = /^[a-z][a-z0-9-]{0,31}$/
const SAFE_CAPTURE_TOOL = /^[a-z0-9][a-z0-9._-]{0,63}$/i

export function safeCaptureInput(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (Object.keys(input).some((key) => !CAPTURE_FIELDS.has(key))) return null
  const out: Record<string, unknown> = {}
  if (input.scope !== undefined) {
    if (input.scope !== 'memory' && input.scope !== 'skill') return null
    out.scope = input.scope
  }
  if (input.kind !== undefined) {
    if (typeof input.kind !== 'string' || !SAFE_CAPTURE_KIND.test(input.kind)) return null
    out.kind = input.kind
  }
  for (const field of ['title', 'claim', 'body']) {
    if (input[field] === undefined) continue
    if (typeof input[field] !== 'string') return null
    const text = input[field].trim()
    if (text === '' || text.length > CAPTURE_TEXT_LIMITS[field]) return null
    out[field] = text
  }
  if (out.title === undefined && out.claim === undefined && out.body === undefined) return null
  if (input.tool !== undefined) {
    if (typeof input.tool !== 'string' || !SAFE_CAPTURE_TOOL.test(input.tool.trim())) return null
    out.tool = input.tool.trim().toLowerCase()
  }
  if (input.beforeAfter !== undefined) {
    const pair = input.beforeAfter
    if (pair === null || typeof pair !== 'object' || Array.isArray(pair)) return null
    const pairRecord = pair as Record<string, unknown>
    if (Object.keys(pairRecord).some((key) => key !== 'before' && key !== 'after')) return null
    if (typeof pairRecord.before !== 'string' || typeof pairRecord.after !== 'string') return null
    const before = pairRecord.before.trim()
    const after = pairRecord.after.trim()
    if (before === '' || after === '' || before === after) return null
    if (before.length > CAPTURE_EXAMPLE_LIMIT || after.length > CAPTURE_EXAMPLE_LIMIT) return null
    out.beforeAfter = { before, after }
  }
  return out
}

export function sameOrigin(request: { headers?: { get?: (name: string) => string | null }; url?: unknown } | null | undefined): boolean {
  const origin = request?.headers?.get?.('origin')
  if (origin === null || origin === undefined || origin === '') return true
  if (typeof request?.url !== 'string') return false
  try {
    return new URL(request.url).origin === origin
  } catch {
    return false
  }
}

export type RequestBody = Record<string, unknown>

export async function readBody(request: { json?: () => Promise<unknown> } | null | undefined): Promise<RequestBody | null> {
  if (typeof request?.json !== 'function') return {}
  try {
    return (await request.json()) as RequestBody ?? {}
  } catch {
    return null
  }
}

/** One JSON response, with the envelope every route uses. */
export function json(value: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}
