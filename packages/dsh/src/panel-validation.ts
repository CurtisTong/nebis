/**
 * Input validation and HTTP helpers for the DSH panel routes.
 *
 * Every browser-supplied value that crosses into kernel argv or stdin is fenced
 * here before a subprocess is spawned.
 */

const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export function safeRef(value: any) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return REF.test(trimmed) ? trimmed : null
}

const LOCALES = ['en', 'zh']

export function safeLocale(value: any) {
  if (typeof value !== 'string') return null
  const tag = value.trim().replace(/_/g, '-').toLowerCase()
  if (tag === '') return null
  const base = tag.split('-')[0]
  return LOCALES.includes(base) ? base : null
}

const PROPOSAL_ID = /^p-\d{8}-\d{3}$/

export function safeProposalId(value: any) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return PROPOSAL_ID.test(trimmed) ? trimmed : null
}

/** 单条审阅只允许接受或拒绝，撤销在单独的入口核对记录。 */
export const ACTIONS = ['accept', 'reject']

export function safeAction(value: any) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return ACTIONS.includes(trimmed) ? trimmed : null
}

const MAX_REASON = 500

export function safeReason(value: any) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return null
  // Control characters would end a line in a JSON file that is read in a
  // terminal; a reason is a sentence, not a payload.
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned === '') return null
  return cleaned.length > MAX_REASON ? cleaned.slice(0, MAX_REASON) : cleaned
}

const CAPTURE_FIELDS = new Set(['scope', 'kind', 'title', 'claim', 'body', 'tool', 'beforeAfter', 'locale'])
const CAPTURE_TEXT_LIMITS: any = { title: 200, claim: 2000, body: 64000 }
const CAPTURE_EXAMPLE_LIMIT = 4000
const SAFE_CAPTURE_KIND = /^[a-z][a-z0-9-]{0,31}$/
const SAFE_CAPTURE_TOOL = /^[a-z0-9][a-z0-9._-]{0,63}$/i

export function safeCaptureInput(value: any) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (Object.keys(value).some((key: any) => !CAPTURE_FIELDS.has(key))) return null
  const out: any = {}
  if (value.scope !== undefined) {
    if (value.scope !== 'memory' && value.scope !== 'skill') return null
    out.scope = value.scope
  }
  if (value.kind !== undefined) {
    if (typeof value.kind !== 'string' || !SAFE_CAPTURE_KIND.test(value.kind)) return null
    out.kind = value.kind
  }
  for (const field of ['title', 'claim', 'body']) {
    if (value[field] === undefined) continue
    if (typeof value[field] !== 'string') return null
    const text = value[field].trim()
    if (text === '' || text.length > CAPTURE_TEXT_LIMITS[field]) return null
    out[field] = text
  }
  if (out.title === undefined && out.claim === undefined && out.body === undefined) return null
  if (value.tool !== undefined) {
    if (typeof value.tool !== 'string' || !SAFE_CAPTURE_TOOL.test(value.tool.trim())) return null
    out.tool = value.tool.trim().toLowerCase()
  }
  if (value.beforeAfter !== undefined) {
    const pair = value.beforeAfter
    if (pair === null || typeof pair !== 'object' || Array.isArray(pair)) return null
    if (Object.keys(pair).some((key: any) => key !== 'before' && key !== 'after')) return null
    if (typeof pair.before !== 'string' || typeof pair.after !== 'string') return null
    const before = pair.before.trim()
    const after = pair.after.trim()
    if (before === '' || after === '' || before === after) return null
    if (before.length > CAPTURE_EXAMPLE_LIMIT || after.length > CAPTURE_EXAMPLE_LIMIT) return null
    out.beforeAfter = { before, after }
  }
  return out
}

export function sameOrigin(request: any) {
  const origin = request?.headers?.get?.('origin')
  if (origin === null || origin === undefined || origin === '') return true
  try {
    return new URL(request.url).origin === origin
  } catch {
    return false
  }
}

export async function readBody(request: any) {
  if (typeof request?.json !== 'function') return {}
  try {
    return (await request.json()) ?? {}
  } catch {
    return null
  }
}

/** One JSON response, with the envelope every route uses. */
export function json(value: any, status: any = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}
