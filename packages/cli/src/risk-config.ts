/**
 * Risk defaults, recall configuration and config validation rules.
 */
import { oneLine } from './text.js'
import { DEFAULT_SECURITY_PRESET, isValidSecurityPreset, SECURITY_PRESETS } from './policy-presets.js'
import type { RiskProposalLike, RiskUsageContext } from './types.js'

export interface SkillVerificationResolution {
  required: 'replay' | 'before-after'
  ruleIndex: number | null
}

export interface ConfigProblem {
  key: string
  value: unknown
  problem: string
}

export interface ScheduleParts {
  hour: number
  minute: number
  day: string | null
  weekday: number | null
}

export interface BudgetValidation {
  ok: boolean
  reason?: string
}

export const DEFAULTS = {
  N_TASKS: 5,
  DAILY_BATCH: '22:00',
  WEEKLY_REPLAY: 'SUN 21:00',
  MAX_PROPOSALS_PER_BATCH: 3,
  AUTO_MERGE_ROLLBACK_DAYS: 7,
  KNOWLEDGE_EXPIRY_WINDOW_DAYS: 7,
  // B1: off by default (safe-by-default). Set to `true` to let `reflect --done`
  // adopt low-risk memory `add` proposals whose declared and derived confidence
  // reach at least `medium` and whose cited sessions are independent and from
  // trusted (`native-hook`/`plugin`) sources. When `false`, every proposal
  // stays pending for explicit human review.
  AUTO_MERGE_MEMORY_ADD: false,
  MIN_CONFIDENCE: 'medium',
  MAX_SKILLS: 15,
  RECALL_LIMIT: 3,
  RECALL_MAX_BYTES: 1024,
  RECALL_MAX_TOKENS: 320,
  RECALL_SESSION_BYTES: 2048,
  RECALL_MANDATORY_MAX_ITEMS: 5,
  RECALL_MANDATORY_MAX_BYTES: 2048,
  RECALL_MANDATORY_MAX_TOKENS: 512,
  RECALL_MIN_SCORE: 2,
  RECALL_TASK_TYPE: 'auto',
  RECALL_SOURCES: [],
  RECALL_SEMANTIC_GROUPS: [],
  // Optional project tech-stack tags. Only candidates that explicitly declare
  // stack tags are filtered; untagged knowledge stays general-purpose.
  RECALL_STACK_TAGS: [],
  RECALL_TASK_BUDGETS: {
    'simple-qa': { limit: 1, maxBytes: 384, maxTokens: 96 },
    bugfix: { limit: 3, maxBytes: 768, maxTokens: 192 },
    'complex-dev': {},
    default: {},
  },
  CONTEXT_TOKENS: 200000,
  SKILL_DESC_BUDGET_PCT: 1,
  // 5%, not 10%. The renderer caps `nebis-memory` at MAX_MEMORY_ENTRIES x
  // MAX_CLAIM_CHARS (100 x 500 characters), which is 6.25% of a 200k context, so
  // a 10% default could never be reached and `doctor` printed the budget as
  // `unreachable` on every default install — a threshold that cannot fire is
  // worse than none. `checkConfigValues` warns when a configured value is set
  // above that ceiling for the context it is running in.
  BUDGET_RATIO: 0.05,
  SIGMA_MULTIPLIER: 2.0,
  QUEUE_RETENTION_DAYS: 90,
  VERSION_RETENTION: 50,
  REPLAY_RETENTION_DAYS: 90,
  // 0 disables the gate's age check; a positive number refuses runs older than
  // that many days even if GC has not pruned the file yet.
  REPLAY_MAX_RUN_AGE_DAYS: 0,
  BATCH_RETENTION_DAYS: 90,
  REPORT_RETENTION_DAYS: 90,
  USAGE_RETENTION_DAYS: 180,
  // These three were in `builtin/defaults.json` and missing here, so an install
  // that resolved no builtin file fell back to `undefined` for them and
  // `classify` read `undefined === true` as false. That happened to match the
  // shipped value, which is exactly why it survived — a fallback that agrees by
  // accident is still a fallback that will disagree the moment a default moves.
  REPLAY_EXECUTOR: 'local',
  REPLAY_IMAGE: null,
  REPLAY_PROJECT_MOUNT: null,
  REPLAY_REQUIRE_ISOLATION: false,
  REPLAY_REQUIRE_IMAGE_DIGEST: false,
  // SPEC-23: a card without an Evaluator Contract (assertions + receipt) still
  // runs, but cannot be L2 evidence unless the operator explicitly opts in.
  REPLAY_ALLOW_LEGACY_EVALUATOR: false,
  // Copy the local workspace for every sample so writes cannot leak between
  // baseline and candidate (or between runs).
  REPLAY_SAMPLE_ISOLATION: false,
  // Pre-registered minimum pass-rate difference for exit/binary semantic cards.
  // `null` means the default one-sided Fisher exact test (alpha=0.05).
  REPLAY_MIN_PASS_DELTA: null,
  REPLAY_ALPHA: 0.05,
  // Optional seed for the balanced sample order; recorded in the run as
  // `orderSeed` so the order can be replayed. A card's `order_seed` wins.
  REPLAY_ORDER_SEED: null,
  // Default is `before-after` so non-scripted playbooks/SOPs can pass the gate
  // with a distinct before/after pair. Set `replay` to require scripted runs.
  SKILL_VERIFICATION: 'before-after',
  // Per-asset overrides, evaluated in order; the first matching rule wins.
  SKILL_VERIFICATION_RULES: [],
  // Publishing to a hosted team knowledge base is the one path that leaves the
  // machine, so every default here is the conservative side of the switch.
  // Publishing itself is allowed (it is always an explicit `publish <id> --write`
  // on a proposal a human already accepted), but skills are not: a skill changes
  // what every member's agent does, which is a wider blast radius than one claim.
  PUBLISH_ENABLED: true,
  PUBLISH_ALLOW_SKILLS: false,
  PUBLISH_DENY_PROJECTS: [],
  PUBLISH_SLUG_PREFIX: 'nebis',
  REMOTE_PROVIDER: null,
  // SPEC-29: baseline security preset (strict | balanced | permissive).
  SECURITY_PRESET: DEFAULT_SECURITY_PRESET,
  // SPEC-39: max age (hours) of a team manifest's revocation freshness anchor
  // before offline admission fails closed. 0 disables the gate.
  REVOCATION_MAX_AGE_HOURS: 0,
}

/**
 * Read-only configuration tier metadata (SPEC-46). `DEFAULTS` and
 * `builtin/defaults.json` stay the single source of values; this only labels
 * which keys belong to the guided first-run surface and which are advanced.
 */
export const BASIC_CONFIG_KEYS = [
  'SECURITY_PRESET',
  'RECALL_STACK_TAGS',
  'N_TASKS',
  'SKILL_VERIFICATION',
  'KNOWLEDGE_EXPIRY_WINDOW_DAYS',
] as const

export type ConfigTier = 'basic' | 'advanced'

export const CONFIG_TIERS: Record<string, ConfigTier> = Object.fromEntries(
  Object.keys(DEFAULTS).map((key) => [
    key,
    (BASIC_CONFIG_KEYS as readonly string[]).includes(key) ? 'basic' : 'advanced',
  ]),
) as Record<string, ConfigTier>

export const recallTaskTypes = ['auto', ...Object.keys(DEFAULTS.RECALL_TASK_BUDGETS)]

// 配置只决定启用哪些来源，同名技能始终按固定优先级遮蔽。
export function recallSources(value: unknown): string[] | null {
  const order = ['team', 'user', 'builtin']
  if (!Array.isArray(value) || value.length > order.length) return null
  const sources = order.filter((scope) => value.includes(scope))
  return sources.length === value.length ? sources : null
}

export function semanticGroups(value: unknown): string[][] | null {
  if (!Array.isArray(value) || value.length > 64) return null
  const groups: string[][] = []
  const seen = new Set<string>()
  for (const group of value) {
    if (!Array.isArray(group) || group.length < 2 || group.length > 12) return null
    const phrases: string[] = []
    for (const term of group) {
      if (typeof term !== 'string' || term.length > 64 || /[\p{Cc}\p{Cf}]/u.test(term)) return null
      const phrase = oneLine(term.normalize('NFKC')).toLowerCase()
      if (phrase.length < 2 || phrase.length > 64 || !/[\p{L}\p{N}]/u.test(phrase) || seen.has(phrase)) return null
      seen.add(phrase)
      phrases.push(phrase)
    }
    groups.push(phrases)
  }
  return groups
}

const RECALL_STACK_SLUG = /^[a-z][a-z0-9-]{0,23}$/

/** Up to 16 unique lowercase stack slugs, or null when the value is invalid. */
export function recallStackTags(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 16) return null
  const seen = new Set<string>()
  const tags: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !RECALL_STACK_SLUG.test(item) || seen.has(item)) return null
    seen.add(item)
    tags.push(item)
  }
  return tags
}

export const SKILL_VERIFICATION_CATEGORIES = ['dev', 'doc', 'review', 'comms', 'general']

function skillFrontmatter(text: unknown): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text ?? ''))
  return match ? match[1] : ''
}

function frontmatterList(front: string, key: string): string[] {
  const inline = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(front)
  if (!inline) return []
  const raw = inline[1].trim()
  if (raw.startsWith('[') && raw.endsWith(']')) {
    return raw.slice(1, -1).split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  }
  if (raw !== '') return raw.split(/[,\s]+/).map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  // YAML block list:
  // tags:
  //   - payment
  const lines = front.split(/\r?\n/)
  const start = lines.findIndex((line) => new RegExp(`^${key}:\\s*$`).test(line.trim()))
  if (start < 0) return []
  const items: string[] = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const item = /^\s*-\s*(.+?)\s*$/.exec(lines[i])
    if (!item) break
    items.push(item[1].replace(/^['"]|['"]$/g, ''))
  }
  return items
}

function proposalCategory(proposal: RiskProposalLike | null | undefined): string | null {
  const category = proposal?.category
  if (typeof category === 'string' && category.trim()) return category.trim().toLowerCase()
  const front = skillFrontmatter(proposal?.patch?.after)
  const declared = /^category:\s*(\S.*?)\s*$/m.exec(front)?.[1]?.trim().replace(/^['"]|['"]$/g, '').toLowerCase()
  return declared || null
}

function proposalTags(proposal: RiskProposalLike | null | undefined): string[] {
  const tags = new Set<string>()
  const declared = proposal?.tags
  if (Array.isArray(declared)) {
    for (const tag of declared) if (typeof tag === 'string' && tag.trim()) tags.add(tag.trim().toLowerCase())
  }
  const front = skillFrontmatter(proposal?.patch?.after)
  for (const tag of frontmatterList(front, 'tags')) tags.add(tag.toLowerCase())
  return [...tags]
}

/**
 * The verification level a skill proposal must satisfy.
 *
 * Rules are checked in order and the first match wins; `match` fields are ANDed.
 * An unmatched proposal falls back to the store-wide `SKILL_VERIFICATION`.
 */
export function resolveSkillVerification(
  proposal: Record<string, unknown> | null | undefined,
  cfg: Record<string, unknown> = {},
): SkillVerificationResolution {
  const config = { ...DEFAULTS, ...cfg }
  const rules: unknown[] = Array.isArray(config.SKILL_VERIFICATION_RULES) ? config.SKILL_VERIFICATION_RULES : []
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index] as { match?: unknown; require?: unknown } | null | undefined
    const match = rule?.match
    if (!match || typeof match !== 'object' || Array.isArray(match)) continue
    const fields = match as { namePrefix?: unknown; category?: unknown; tag?: unknown }
    if (fields.namePrefix !== undefined &&
        (typeof proposal?.target !== 'string' || !proposal.target.startsWith(fields.namePrefix as string))) continue
    if (fields.category !== undefined && proposalCategory(proposal) !== (fields.category as string | null)) continue
    if (fields.tag !== undefined && !proposalTags(proposal).includes(String(fields.tag).toLowerCase())) continue
    return { required: rule.require === 'replay' ? 'replay' : 'before-after', ruleIndex: index + 1 }
  }
  return {
    required: config.SKILL_VERIFICATION === 'replay' ? 'replay' : 'before-after',
    ruleIndex: null,
  }
}

/** True when the attached team policy itself requires replay verification. */
export function teamRequiresReplay(cfg: Record<string, unknown> = {}): boolean {
  if (cfg.TEAM_SKILL_VERIFICATION === 'replay') return true
  const state = (cfg as { __teamState?: Record<string, unknown> } | null | undefined)?.__teamState
  if (!state || typeof state !== 'object') return false
  const candidates = [state.effectivePolicy, state.policy, (state.team as { policy?: unknown } | null | undefined)?.policy]
  return candidates.some((policy) => {
    const skills = (policy as { skills?: { verification?: unknown } } | null | undefined)?.skills
    return skills?.verification === 'replay'
  })
}

export function skillVerificationRulesError(value: unknown): string | null {
  if (!Array.isArray(value)) return 'must be an array of verification rules'
  if (value.length > 32) return 'may contain at most 32 rules'
  for (let index = 0; index < value.length; index += 1) {
    const rule = value[index]
    const label = `rule #${index + 1}`
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return `${label} must be an object`
    const record = rule as { match?: unknown; require?: unknown }
    for (const key of Object.keys(record)) {
      if (!['match', 'require'].includes(key)) return `${label} has unknown key ${JSON.stringify(key)}`
    }
    if (!record.match || typeof record.match !== 'object' || Array.isArray(record.match)) {
      return `${label} needs a non-empty match object`
    }
    const match = record.match as Record<string, unknown>
    const matchKeys = Object.keys(match)
    if (matchKeys.length === 0) return `${label} match must not be empty`
    for (const key of matchKeys) {
      if (!['namePrefix', 'category', 'tag'].includes(key)) {
        return `${label} match has unknown key ${JSON.stringify(key)}`
      }
      const fieldValue = match[key]
      if (typeof fieldValue !== 'string' || fieldValue === '') return `${label} match.${key} must be a non-empty string`
      if (fieldValue.length > 64) return `${label} match.${key} is longer than 64 characters`
      if (/[\p{Cc}\p{Cf}]/u.test(fieldValue)) return `${label} match.${key} contains control characters`
      if (key === 'category' && !SKILL_VERIFICATION_CATEGORIES.includes(fieldValue)) {
        return `${label} match.category must be one of ${SKILL_VERIFICATION_CATEGORIES.join(', ')}`
      }
    }
    if (typeof record.require !== 'string' || !['before-after', 'replay'].includes(record.require)) {
      return `${label} require must be before-after or replay`
    }
  }
  return null
}

function validRecallBudgets(budgets: unknown): boolean {
  const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
  return object(budgets) && Object.entries(budgets).every(([type, budget]) =>
    Object.hasOwn(DEFAULTS.RECALL_TASK_BUDGETS, type) && object(budget) &&
    Object.entries(budget).every(([key, value]) => ['limit', 'maxBytes', 'maxTokens'].includes(key) &&
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && (key !== 'limit' || value <= 50)))
}

/** Weekday tokens a crontab and a launchd plist both understand. */
const SCHEDULE_DAYS: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 }

/**
 * Parse a schedule value (`22:00`, `SUN 21:00`) into the parts a unit needs.
 *
 * One parser for both sides: `checkConfigValues` decides whether a value may
 * stay in the merged config, and `schedule --emit` turns it into a crontab line
 * or a plist. A value one accepted and the other refused would be a unit with a
 * clean bill of health that schedules nothing.
 */
export function parseSchedule(value: unknown): ScheduleParts | null {
  const text = String(value ?? '').trim().toUpperCase()
  const match = /^(?:([A-Z]{3})\s+)?(\d{1,2}):(\d{2})$/.exec(text)
  if (!match) return null
  const hour = Number(match[2])
  const minute = Number(match[3])
  if (hour > 23 || minute > 59) return null
  const day = match[1] ?? null
  if (day !== null && !(day in SCHEDULE_DAYS)) return null
  return { hour, minute, day, weekday: day === null ? null : SCHEDULE_DAYS[day] }
}


/**
 * Values that parse but cannot mean what the operator wrote.
 *
 * `resolveConfig` reports a file that does not parse; this reports a file that
 * parses into nonsense, e.g. `N_TASKS: 0` or `MIN_CONFIDENCE: "HIGH"`, which
 * silently fall back to the default and change behaviour with no signal.
 */
export function checkConfigValues(raw: Record<string, unknown> = {}): ConfigProblem[] {
  const problems: ConfigProblem[] = []
  const bad = (key: string, why: string) => problems.push({ key, value: raw[key], problem: why })

  const atLeastOne = (key: string) => {
    if (!(key in raw)) return
    const value = Number(raw[key])
    if (!Number.isInteger(value) || value < 1) bad(key, 'must be an integer of at least 1')
  }
  for (const key of [
    'N_TASKS',
    'MAX_PROPOSALS_PER_BATCH',
    'MAX_SKILLS',
    'CONTEXT_TOKENS',
    'QUEUE_RETENTION_DAYS',
    'REPLAY_RETENTION_DAYS',
    'BATCH_RETENTION_DAYS',
    'REPORT_RETENTION_DAYS',
    'USAGE_RETENTION_DAYS',
    'AUTO_MERGE_ROLLBACK_DAYS',
  ]) {
    atLeastOne(key)
  }
  if ('REPLAY_MAX_RUN_AGE_DAYS' in raw) {
    const value = Number(raw.REPLAY_MAX_RUN_AGE_DAYS)
    if (!Number.isInteger(value) || value < 0) bad('REPLAY_MAX_RUN_AGE_DAYS', 'must be an integer of at least 0')
  }
  if ('REVOCATION_MAX_AGE_HOURS' in raw) {
    const value = raw.REVOCATION_MAX_AGE_HOURS
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > 87600) {
      bad('REVOCATION_MAX_AGE_HOURS', 'must be an integer from 0 to 87600')
    }
  }
  for (const key of [
    'RECALL_MAX_BYTES',
    'RECALL_MAX_TOKENS',
    'RECALL_SESSION_BYTES',
    'RECALL_MANDATORY_MAX_BYTES',
    'RECALL_MANDATORY_MAX_TOKENS',
    'RECALL_MIN_SCORE',
  ]) {
    const value = raw[key]
    if (key in raw && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) bad(key, 'must be a non-negative integer')
  }
  const mandatoryMaxItems = raw.RECALL_MANDATORY_MAX_ITEMS
  if ('RECALL_MANDATORY_MAX_ITEMS' in raw &&
      (typeof mandatoryMaxItems !== 'number' || !Number.isSafeInteger(mandatoryMaxItems) || mandatoryMaxItems < 0 || mandatoryMaxItems > 50)) {
    bad('RECALL_MANDATORY_MAX_ITEMS', 'must be an integer from 0 to 50')
  }
  const recallLimit = raw.RECALL_LIMIT
  if ('RECALL_LIMIT' in raw && (typeof recallLimit !== 'number' || !Number.isSafeInteger(recallLimit) || recallLimit < 1 || recallLimit > 50)) {
    bad('RECALL_LIMIT', 'must be an integer from 1 to 50')
  }
  if ('RECALL_TASK_TYPE' in raw && (typeof raw.RECALL_TASK_TYPE !== 'string' || !recallTaskTypes.includes(raw.RECALL_TASK_TYPE))) {
    bad('RECALL_TASK_TYPE', `must be one of ${recallTaskTypes.join(', ')}`)
  }
  if ('RECALL_SOURCES' in raw && !recallSources(raw.RECALL_SOURCES)) {
    bad('RECALL_SOURCES', 'expected an array of distinct team, user or builtin sources')
  }
  if ('RECALL_SEMANTIC_GROUPS' in raw && !semanticGroups(raw.RECALL_SEMANTIC_GROUPS)) {
    bad('RECALL_SEMANTIC_GROUPS', 'expected up to 64 groups of 2–12 unique phrases (2–64 characters each)')
  }
  if ('RECALL_TASK_BUDGETS' in raw && !validRecallBudgets(raw.RECALL_TASK_BUDGETS)) {
    bad('RECALL_TASK_BUDGETS', 'expected task types with non-negative integer limit (0–50), maxBytes or maxTokens')
  }
  if ('RECALL_STACK_TAGS' in raw && !recallStackTags(raw.RECALL_STACK_TAGS)) {
    bad('RECALL_STACK_TAGS', 'expected up to 16 unique lowercase stack slugs (e.g. java, spring-boot)')
  }
  const expiryWindowDays = raw.KNOWLEDGE_EXPIRY_WINDOW_DAYS
  if ('KNOWLEDGE_EXPIRY_WINDOW_DAYS' in raw &&
      (typeof expiryWindowDays !== 'number' || !Number.isSafeInteger(expiryWindowDays) || expiryWindowDays < 1 || expiryWindowDays > 365)) {
    bad('KNOWLEDGE_EXPIRY_WINDOW_DAYS', 'must be an integer from 1 to 365')
  }
  if ('VERSION_RETENTION' in raw) {
    const value = Number(raw.VERSION_RETENTION)
    if (!Number.isInteger(value) || value < 0) bad('VERSION_RETENTION', 'must be an integer of at least 0')
  }
  if ('MIN_CONFIDENCE' in raw && !((raw.MIN_CONFIDENCE as PropertyKey) in { low: 1, medium: 1, high: 1 })) {
    bad('MIN_CONFIDENCE', 'must be low, medium or high')
  }
  // A boolean knob read as `raw[key] === true`: a JSON string "false" would be
  // truthy in a careless check, and "true" would be falsy here. Reject anything
  // that is not a real boolean so the merge cannot be enabled by a typo.
  if ('AUTO_MERGE_MEMORY_ADD' in raw && typeof raw.AUTO_MERGE_MEMORY_ADD !== 'boolean') {
    bad('AUTO_MERGE_MEMORY_ADD', 'must be true or false')
  }
  if ('REPLAY_REQUIRE_ISOLATION' in raw && typeof raw.REPLAY_REQUIRE_ISOLATION !== 'boolean') {
    bad('REPLAY_REQUIRE_ISOLATION', 'must be true or false')
  }
  if ('REPLAY_REQUIRE_IMAGE_DIGEST' in raw && typeof raw.REPLAY_REQUIRE_IMAGE_DIGEST !== 'boolean') {
    bad('REPLAY_REQUIRE_IMAGE_DIGEST', 'must be true or false')
  }
  if ('REPLAY_ALLOW_LEGACY_EVALUATOR' in raw && typeof raw.REPLAY_ALLOW_LEGACY_EVALUATOR !== 'boolean') {
    bad('REPLAY_ALLOW_LEGACY_EVALUATOR', 'must be true or false')
  }
  if ('REPLAY_SAMPLE_ISOLATION' in raw && typeof raw.REPLAY_SAMPLE_ISOLATION !== 'boolean') {
    bad('REPLAY_SAMPLE_ISOLATION', 'must be true or false')
  }
  if ('REPLAY_MIN_PASS_DELTA' in raw && raw.REPLAY_MIN_PASS_DELTA !== null) {
    const value = Number(raw.REPLAY_MIN_PASS_DELTA)
    if (typeof raw.REPLAY_MIN_PASS_DELTA !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
      bad('REPLAY_MIN_PASS_DELTA', 'must be null or a number greater than 0 and at most 1')
    }
  }
  if ('REPLAY_ALPHA' in raw) {
    const value = Number(raw.REPLAY_ALPHA)
    if (typeof raw.REPLAY_ALPHA !== 'number' || !Number.isFinite(value) || value <= 0 || value > 0.05) {
      bad('REPLAY_ALPHA', 'must be a number greater than 0 and at most 0.05 (the gate must not be relaxed after the run)')
    }
  }
  if (
    'REPLAY_ORDER_SEED' in raw &&
    raw.REPLAY_ORDER_SEED !== null &&
    (typeof raw.REPLAY_ORDER_SEED !== 'string' || !raw.REPLAY_ORDER_SEED.trim() || raw.REPLAY_ORDER_SEED.length > 128)
  ) {
    bad('REPLAY_ORDER_SEED', 'must be null or a non-empty string of at most 128 characters')
  }
  // A typo here would silently fall back to `local`, which is the one value a
  // team that asked for isolation must not get by accident.
  if ('REPLAY_EXECUTOR' in raw && (typeof raw.REPLAY_EXECUTOR !== 'string' || !['local', 'docker'].includes(raw.REPLAY_EXECUTOR))) {
    bad('REPLAY_EXECUTOR', 'must be local or docker')
  }
  if ('SKILL_VERIFICATION' in raw && (typeof raw.SKILL_VERIFICATION !== 'string' || !['replay', 'before-after'].includes(raw.SKILL_VERIFICATION))) {
    bad('SKILL_VERIFICATION', 'must be replay or before-after')
  }
  if ('SKILL_VERIFICATION_RULES' in raw) {
    const problem = skillVerificationRulesError(raw.SKILL_VERIFICATION_RULES)
    if (problem) bad('SKILL_VERIFICATION_RULES', problem)
  }
  if ('REMOTE_PROVIDER' in raw && raw.REMOTE_PROVIDER !== null && (typeof raw.REMOTE_PROVIDER !== 'string' || !raw.REMOTE_PROVIDER.trim())) {
    bad('REMOTE_PROVIDER', 'must be a non-empty command/path string or null')
  }
  if ('REPLAY_IMAGE' in raw && raw.REPLAY_IMAGE !== null && typeof raw.REPLAY_IMAGE !== 'string') {
    bad('REPLAY_IMAGE', 'must be an image reference or null')
  }
  if ('REPLAY_PROJECT_MOUNT' in raw && raw.REPLAY_PROJECT_MOUNT !== null &&
      (typeof raw.REPLAY_PROJECT_MOUNT !== 'string' || !['ro', 'snapshot', 'rw'].includes(raw.REPLAY_PROJECT_MOUNT))) {
    bad('REPLAY_PROJECT_MOUNT', 'must be ro, snapshot, rw or null')
  }
  // Schedule times end up in a crontab or a launchd plist, where `25:99` is a
  // broken entry rather than a typo the tool can absorb. `schedule` prints them
  // verbatim, so they have to be validated here like any other enforced value.
  for (const key of ['DAILY_BATCH', 'WEEKLY_REPLAY']) {
    if (!(key in raw)) continue
    if (!parseSchedule(raw[key])) {
      bad(key, 'must be a time like 22:00 (optionally prefixed with a day, e.g. SUN 21:00)')
    }
  }

  for (const key of ['SIGMA_MULTIPLIER', 'SKILL_DESC_BUDGET_PCT', 'BUDGET_RATIO']) {
    if (!(key in raw)) continue
    const value = Number(raw[key])
    if (!Number.isFinite(value) || value <= 0) bad(key, 'must be a positive number')
    else if (key === 'BUDGET_RATIO' && value > 1) bad(key, 'must be at most 1')
  }
  // The publish policy decides what may leave the machine. A typo must not turn
  // a switch on: `"false"` is truthy to a careless reader, and `"true"` is falsy
  // to `=== true`, so both are refused rather than interpreted.
  for (const key of ['PUBLISH_ENABLED', 'PUBLISH_ALLOW_SKILLS']) {
    if (key in raw && typeof raw[key] !== 'boolean') bad(key, 'must be true or false')
  }
  if ('PUBLISH_DENY_PROJECTS' in raw) {
    const value = raw.PUBLISH_DENY_PROJECTS
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
      bad('PUBLISH_DENY_PROJECTS', 'must be an array of non-empty project names')
    }
  }
  // The prefix becomes a remote slug component. Anything that is not a slug
  // makes every publish fail at the platform instead of here.
  if ('PUBLISH_SLUG_PREFIX' in raw && !/^[a-z0-9][a-z0-9-]*$/.test(String(raw.PUBLISH_SLUG_PREFIX))) {
    bad('PUBLISH_SLUG_PREFIX', 'must be lowercase letters, digits and dashes (e.g. nebis)')
  }
  if ('SECURITY_PRESET' in raw && !isValidSecurityPreset(raw.SECURITY_PRESET)) {
    bad('SECURITY_PRESET', `must be one of ${SECURITY_PRESETS.join(', ')}`)
  }
  return problems
}

export function validateBudget(scopeUsage: RiskUsageContext, config: Record<string, unknown> = {}): BudgetValidation {
  const cfg = { ...DEFAULTS, ...config }
  const skills = scopeUsage.skills as number | undefined
  if ((skills ?? 0) > cfg.MAX_SKILLS) {
    return { ok: false, reason: `skill-count-exceeds-max(${scopeUsage.skills}/${cfg.MAX_SKILLS})` }
  }
  const descPct = scopeUsage.descPct as number | undefined
  if ((descPct ?? 0) > cfg.SKILL_DESC_BUDGET_PCT) {
    return { ok: false, reason: `description-budget-exceeded(${scopeUsage.descPct}% > ${cfg.SKILL_DESC_BUDGET_PCT}%)` }
  }
  return { ok: true }
}
