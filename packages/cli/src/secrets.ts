/**
 * Shared secret scanner for all nebis write and publish entrypoints.
 *
 * Pure local regex + placeholder filtering (zero runtime dependencies, zero
 * network calls). Findings report only `{ field, kind }` — never the matched
 * secret text — so error messages, logs, and JSON outputs cannot echo a leaked
 * credential back to the terminal or store.
 */

const PLACEHOLDER_RE = /^(?:\[redacted\]|<[^>\s]+>|\$\{[^}\s]+\}|\$[A-Z_][A-Z0-9_]*|\{\{[^}\s]+\}\}|(?:your|my|example|dummy|fake|test|sample|mock|placeholder|changeme|replace|insert|todo|none|null|empty|secret|password|passwd|token|apikey|api_key|optional|required|boolean|true|false|enabled|disabled|auto|manual)(?:[_-][a-z0-9_-]*)?|\*{3,}|\.{3,}|x{4,}|0{4,})$/i
const CODE_EXPR_RE = /^(?:process\.env\.[A-Za-z0-9_]+|os\.environ(?:\[[^\]]+\]|\.get\([^)]+\))|env\.[A-Za-z0-9_]+|string|number|boolean)$/i

export interface SecretFinding {
  field: string
  kind: string
}

interface SecretRule {
  kind: string
  re: RegExp
  check: (match: RegExpExecArray) => boolean
}

function isLowEntropyPlaceholder(value: unknown): boolean {
  const cleaned = String(value ?? '').trim().replace(/[.)]+$/, '')
  if (!cleaned) return true
  if (PLACEHOLDER_RE.test(cleaned) || CODE_EXPR_RE.test(cleaned)) return true
  if (/(?:example|placeholder|changeme|your[_-]?key|your[_-]?token|dummy|fake|redacted)$/i.test(cleaned)) {
    return true
  }
  // Repeated filler characters such as `sk-xxxxxxxx` or `ghp_00000000` placeholders.
  const body = cleaned.replace(/^(?:sk-ant-|sk-proj-|sk-live-|sk-test-|sk_|rk_|sk-|gh[pousr]_|github_pat_|glpat-|gldt-|glrt-|glsoat-|AIza|AKIA|ASIA|xox[baprs]-|npm_|Bearer\s+)/i, '')
  const unique = new Set(body.toLowerCase().replace(/[-_]/g, ''))
  if (body.length >= 8 && unique.size <= 2) return true
  return false
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    kind: 'private-key',
    re: /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----/g,
    check: () => true,
  },
  {
    kind: 'github-token',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    check: (match: RegExpExecArray) => !isLowEntropyPlaceholder(match[0]),
  },
  {
    kind: 'gitlab-token',
    re: /\b(?:glpat|gldt|glrt|glsoat)-[A-Za-z0-9_-]{16,}\b/g,
    check: (match: RegExpExecArray) => !isLowEntropyPlaceholder(match[0]),
  },
  {
    kind: 'aws-access-key',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    check: (match: RegExpExecArray) => !isLowEntropyPlaceholder(match[0]),
  },
  {
    kind: 'google-api-key',
    re: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    check: (match: RegExpExecArray) => !isLowEntropyPlaceholder(match[0]),
  },
  {
    kind: 'api-key',
    re: /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,})\b/g,
    check: (match: RegExpExecArray) => !isLowEntropyPlaceholder(match[0]),
  },
  {
    kind: 'slack-token',
    re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    check: (match: RegExpExecArray) => !isLowEntropyPlaceholder(match[0]),
  },
  {
    kind: 'stripe-key',
    re: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
    check: (match: RegExpExecArray) => !isLowEntropyPlaceholder(match[0]),
  },
  {
    kind: 'npm-token',
    re: /\bnpm_[A-Za-z0-9]{20,}\b/g,
    check: (match: RegExpExecArray) => !isLowEntropyPlaceholder(match[0]),
  },
  {
    kind: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    check: (match: RegExpExecArray) => !isLowEntropyPlaceholder(match[0]),
  },
  {
    kind: 'bearer-token',
    re: /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})\b/gi,
    check: (match: RegExpExecArray) => !isLowEntropyPlaceholder(match[1]),
  },
  {
    kind: 'url-credential',
    re: /\b[a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:([^\s/@]{4,})@(?=[A-Za-z0-9.-]+)/gi,
    check: (match: RegExpExecArray) => !isLowEntropyPlaceholder(match[1]),
  },
  {
    kind: 'secret-assignment',
    re: /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{1,120})\s*[:=]\s*(?:\"([^\"\r\n]{8,})\"|'([^'\r\n]{8,})'|([^\s,;'\"`]{8,}))/g,
    check: (match: RegExpExecArray) => {
      const key = match[1].toLowerCase().replace(/-/g, '_')
      if (!/(?:api_?key|access_?key|secret_?key|private_?key|client_?secret|auth_?token|access_?token|refresh_?token|password|passwd|db_pass|credentials?|token|secret)$/.test(key)) return false
      const value = match[2] ?? match[3] ?? match[4] ?? ''
      return !isLowEntropyPlaceholder(value)
    },
  },
]

/**
 * Scan a single string for common secret formats.
 * Returns deduplicated secret kind labels (never the matched secret value).
 */
export function findSecrets(text: unknown): string[] {
  if (typeof text !== 'string' || text.length < 8) return []
  const kinds = new Set<string>()
  for (const rule of SECRET_RULES) {
    rule.re.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = rule.re.exec(text)) !== null) {
      if (rule.check(match)) {
        kinds.add(rule.kind)
        break
      }
    }
  }
  return [...kinds]
}

/**
 * Scan named `[field, value]` pairs and return deduplicated `{ field, kind }` hits.
 */
export function scanFields(fields: Iterable<readonly [string, unknown]>): SecretFinding[] {
  const findings: SecretFinding[] = []
  const seen = new Set<string>()
  for (const [field, value] of fields) {
    const texts = Array.isArray(value) ? value : [value]
    for (const item of texts) {
      if (typeof item !== 'string' || !item) continue
      for (const kind of findSecrets(item)) {
        const key = `${field}\u0000${kind}`
        if (seen.has(key)) continue
        seen.add(key)
        findings.push({ field, kind })
      }
    }
  }
  return findings
}

interface ProposalSecretFields {
  claim?: unknown
  title?: unknown
  when?: unknown
  notWhen?: unknown
  tags?: unknown
  aliases?: unknown
  patch?: { before?: unknown; after?: unknown } | null
  beforeAfter?: { before?: unknown; after?: unknown } | null
}

/** Scan every user/agent-authored text field of a proposal object. */
export function scanProposalSecrets(proposal: unknown): SecretFinding[] {
  if (!proposal || typeof proposal !== 'object') return []
  const p = proposal as ProposalSecretFields
  return scanFields([
    ['claim', p.claim],
    ['title', p.title],
    ['when', p.when],
    ['notWhen', p.notWhen],
    ['tags', p.tags],
    ['aliases', p.aliases],
    ['patch.before', p.patch?.before],
    ['patch.after', p.patch?.after],
    ['beforeAfter.before', p.beforeAfter?.before],
    ['beforeAfter.after', p.beforeAfter?.after],
  ])
}

/** Format findings into a safe, non-leaking human-readable reason. */
export function formatSecretFindings(findings: readonly SecretFinding[]): string {
  return findings.map(({ field, kind }: SecretFinding) => (field ? `${field}:${kind}` : kind)).join(', ')
}
