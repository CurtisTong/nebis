import { die, out, resolvedScope } from './cli-core.js'
import { detectConflicts } from './conflicts.js'
import { INDEX_SKILL, MEMORY_SKILL } from './export.js'
import { versionedId } from './exposure-key.js'
import { claimKey, memoryHistory, governMemory } from './govern-memory.js'
import { manualPolicies, policyHistory, governPolicy } from './govern-policy.js'
import { governSkill } from './govern-skill.js'
import { textSimilarity } from './recall-hybrid.js'
import { isFixture, lifecycleOf } from './lifecycle.js'
import { findProjectRoot } from './scope.js'
import { buildSkillAudit } from './skill-audit.js'
import { memoryHash, readMemory, readSkill } from './store.js'
import { validDecayContext, validReasonCodes } from './validate.js'
import type { CliFlags } from './types.js'
import type { TaskGroup, TaskRecord } from './tasks.js'
import type { PolicyEntry, PolicyInput } from './govern-policy.js'
import type { SkillGovernInput } from './govern-skill.js'
import type { MemoryGovernInput } from './govern-memory.js'

/** A memory row as governance reads it; lifecycle and claim fields are untrusted until validated. */
export type ReviewMemory = {
  id: string
  ts?: string
  claim?: string
  project?: string | null
  kind?: string
  status?: string
  validFrom?: string | null
  validUntil?: string | null
  when?: string | null
  notWhen?: string | null
  tags?: string[]
  promotedFrom?: string[]
  evidence?: unknown[]
  [key: string]: unknown
}

/** One current knowledge version indexed by `inventory`. */
export interface ReviewCurrentEntry {
  state: string
  at?: number
  refs?: Set<string>
  memory?: ReviewMemory
  [key: string]: unknown
}

export interface ReviewRanking {
  taskType?: string | null
  reason?: string
  factor?: number
  tasks?: number
  manualOnly?: boolean
  [key: string]: unknown
}

export interface ReviewEffects {
  sessions?: number
  exposures?: number
  readSessions?: number
  postReadFlaggedSessions?: number
  failedSessions?: number
  correctedSessions?: number
  items?: unknown[]
  [key: string]: unknown
}

export interface ReviewAdoption {
  adopted?: number
  accepted?: number
  followUpSessions?: number
  recurringSessions?: number
  recurrenceRate?: number | null
  [key: string]: unknown
}

export interface ReviewTaskRow {
  taskId: string
  tool: string
  type: string
  startedAt: string
  endedAt: string
  accepted?: boolean | null
  corrected?: boolean | null
}

export interface ReviewAcceptance {
  known: number
  accepted: number
  rejected: number
  unknown: number
  coverage: number | null
  rate: number | null
}

export interface ReviewTaskSummary {
  rows: ReviewTaskRow[]
  count: number
  mixed: number
  acceptance: ReviewAcceptance
  firstPass: Record<string, unknown>
  rework: Record<string, unknown>
  wallTime: Record<string, unknown>
  corrected: number
  failed: number
  tokens: number | null
  humanMinutes: number | null
  maintenanceMinutes: number | null
  basis: string | null
  currency: string | null
  amount: number | null
  [key: string]: unknown
}

export interface ReviewDecay {
  status: string
  reasonCodes: string[]
  validUntil: string | null
  scopeWarnings: string[]
  recommendedAction: string | null
  nextCommand: string | null
  [key: string]: unknown
}

export interface ReviewKnowledgeState {
  state?: string
  reason?: string
  verification?: { level?: string; verified?: boolean; [key: string]: unknown }
  [key: string]: unknown
}

export interface ReviewVersion {
  knowledgeId: string
  state: string
  staleReasons: string[]
  action?: string
  ranking?: ReviewRanking[]
  effects?: ReviewEffects | null
  readSessions?: number
  adoption?: ReviewAdoption | null
  tasks: ReviewTaskSummary
  decay?: ReviewDecay
  knowledgeState?: ReviewKnowledgeState
  [key: string]: unknown
}

export interface GovernanceEvidence {
  reason?: string
  review?: string
  similarity?: number
  sessions?: number
  tool?: string
  policyAction?: string
  policyActions?: string[]
  ids?: string[]
  [key: string]: unknown
}

export interface GovernanceCommandEntry {
  id: string
  action: string
  command: string
  [key: string]: unknown
}

export interface GovernanceItem {
  kind: string
  ids: string[]
  action: string
  evidence: GovernanceEvidence | null
  nextCommand?: string
  commands?: GovernanceCommandEntry[]
  knowledgeStates?: Record<string, string | null>
  [key: string]: unknown
}

export interface GovernanceReviewOptions {
  current: Map<string, ReviewCurrentEntry>
  versions: ReviewVersion[]
  tasks: TaskRecord[]
  groups: Map<string, TaskGroup>
  warnings: Set<string>
  now: number
  days: number
}

export interface PolicyHistoryView {
  id: string
  action: string
  at: string
  reason: string
  reasonCodes?: unknown
  context?: unknown
}

interface GovernanceInput {
  action?: string
  ids?: string[]
  reason?: string
  text?: string
  reviewToken?: string
  validUntil?: string
  reasonCodes?: unknown
  context?: unknown
  [key: string]: unknown
}

interface GovernanceDocument {
  id: string
  memory: ReviewMemory
  text: string
}

const policyActions = ['pause', 'demote', 'resume']
const priority = ['negative', 'conflict', 'expired', 'duplicate', 'stale', 'uncertain']
const validId = (id: unknown): id is string => typeof id === 'string' && versionedId.test(id) &&
  ![INDEX_SKILL, MEMORY_SKILL].includes(id.split(':')[1].split('@')[0])
const shellQuote = (value: unknown) => `'${String(value).replaceAll("'", "'\\''")}'`
const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`)
const negation = /禁止|不得|不要|不允许|严禁|禁用|不能|避免|\bnever\b|\bdo not\b|\bdon't\b|\bmust not\b|\bavoid\b|\bforbid\b/iu

// Mirrors governMemory.combine's merge fence so a suggested merge is previewable.
function mergeCompatible(a: ReviewMemory, b: ReviewMemory) {
  const same = (key: string) => (a[key] ?? null) === (b[key] ?? null)
  if (!same('project') || !same('validFrom') || !same('validUntil') || (a.kind ?? 'fact') !== (b.kind ?? 'fact')) return false
  if (JSON.stringify(a.promotedFrom ?? null) !== JSON.stringify(b.promotedFrom ?? null)) return false
  for (const field of ['when', 'notWhen']) {
    const leftValue = a[field]
    const rightValue = b[field]
    const left = typeof leftValue === 'string' && leftValue.trim() ? leftValue : null
    const right = typeof rightValue === 'string' && rightValue.trim() ? rightValue : null
    if (left && right && left !== right) return false
  }
  return true
}

const mergeGroupKey = (memory: ReviewMemory) => JSON.stringify([memory.project ?? null, memory.kind ?? 'fact',
  memory.validFrom ?? null, memory.validUntil ?? null, memory.promotedFrom ?? null])

const negationMismatch = (a: string, b: string) => negation.test(a) !== negation.test(b)

function governanceCommand(
  scope: string,
  action: string,
  ids: string[],
  reason: string,
  { text = null, reasonCodes = [] }: { text?: string | null; reasonCodes?: string[] } = {},
) {
  const idFlags = ids.map((id) => `--id ${id}`).join(' ')
  const codes = reasonCodes.length ? ` --reason-codes ${shellQuote(reasonCodes.join(','))}` : ''
  const body = text ? ` --text="<${text}>"` : ''
  return `nebis knowledge govern --scope ${scope} --action ${action} ${idFlags} --reason "${reason}"${codes}${body} --json`
}

// Only emit preview commands the flag CLI accepts: multi-target revise gets one
// command per memory id; skill-only suggestions stay review-only because skill
// governance needs provenance and a full body.
function governanceCommands(scope: string, item: Pick<GovernanceItem, 'kind' | 'ids' | 'action' | 'evidence'>) {
  const { kind, ids, action, evidence } = item
  if (action === 'inspect') return evidence?.review ? { nextCommand: evidence.review } : {}
  const memoryIds = ids.filter((id) => id.startsWith('memory:'))
  if (action === 'merge') {
    if (!ids.length || memoryIds.length !== ids.length) return {}
    return { nextCommand: governanceCommand(scope, 'merge', ids, 'duplicate',
      { text: evidence?.reason === 'similar-claim' ? 'merged-body' : null }) }
  }
  if (action === 'archive') {
    if (ids.length !== 1 || memoryIds.length !== 1) return {}
    const expired = kind === 'expired'
    return { nextCommand: governanceCommand(scope, 'archive', ids, expired ? 'expired' : 'negative-evidence',
      { reasonCodes: expired ? ['expired'] : [] }) }
  }
  if (action === 'revise') {
    if (!memoryIds.length) return {}
    const conflict = kind === 'conflict'
    const reason = conflict ? 'conflicting' : 'duplicate'
    const commands: GovernanceCommandEntry[] = memoryIds.map((id) => ({ id, action: 'revise',
      command: governanceCommand(scope, 'revise', [id], reason,
        { text: 'revised-body', reasonCodes: conflict ? ['conflicting'] : [] }) }))
    if (commands.length === 1 && ids.length === 1) return { nextCommand: commands[0].command }
    return { commands }
  }
  if (action === 'pause' || action === 'demote') {
    return { nextCommand: governanceCommand(scope, action, ids, 'negative-evidence') }
  }
  return {}
}

// 同一精确版本、明确采用、人工否定和不同会话同时成立，才建议人工检查负面证据。
function negativeEvidence(tasks: TaskRecord[], groups: Map<string, TaskGroup>, scope: string) {
  const sessions = new Map<string, Map<string, { tool: string; sessions: Set<string> }>>()
  for (const task of tasks) {
    const group = groups.get(task.id)
    if (task.accepted !== false || !group?.source || !group.session || task.adoptedIds.length !== 1) continue
    const [id] = task.adoptedIds
    if ((task.knowledgeSources?.[id] ?? scope) !== scope || !task.feedback.some((row) =>
      row.knowledgeId === id && row.status === 'rejected' && row.source === 'manual')) continue
    if (!sessions.has(id)) sessions.set(id, new Map<string, { tool: string; sessions: Set<string> }>())
    const byHost = sessions.get(id)!
    const key = JSON.stringify([group.project, task.tool, group.source])
    if (!byHost.has(key)) byHost.set(key, { tool: task.tool, sessions: new Set<string>() })
    byHost.get(key)!.sessions.add(group.session)
  }
  return sessions
}

export function governanceReview(scope: string, cwd: string, { current, versions, tasks, groups, warnings, now, days }: GovernanceReviewOptions) {
  const project = findProjectRoot(cwd)
  const documents: Array<{ id: string; kind: string; text: string; scope: string }> = []
  const items: GovernanceItem[] = []
  const names = new Map<string, string>()
  const duplicates = new Map<string, GovernanceDocument>()
  const memoryDocuments: GovernanceDocument[] = []
  const negative = negativeEvidence(tasks, groups, scope)
  const policies = (() => {
    try { return manualPolicies(scope, cwd) } catch { return new Map<string, PolicyEntry>() }
  })()
  const policyActions = (ids: string[]) => [...new Set(ids.map((id) => policies.get(id)?.action).filter((action): action is string => Boolean(action)))]
  const add = (kind: string, ids: string[], action: string, evidence: GovernanceEvidence | null = null) => {
    if (ids.length && ids.every((id) => validId(id) && current.has(id))) {
      items.push({ kind, ids, action, evidence, ...governanceCommands(scope, { kind, ids, action, evidence }) })
    }
  }
  for (const [id, entry] of current) {
    if (!validId(id) || (scope === 'user' && entry.memory?.project && entry.memory.project !== project)) continue
    const [kind, name] = id.split('@')[0].split(':')
    names.set(`${kind}:${name}`, id)
    if (entry.state === 'expired') {
      add('expired', [id], 'archive')
      continue
    }
    const text = entry.memory?.claim ?? readSkill(scope, name, { cwd })?.text
    if (!text) continue
    documents.push({ id: name, kind, text, scope })
    if (!entry.memory) continue
    const memory = entry.memory
    const document = { id, memory, text: memory.claim ?? text }
    memoryDocuments.push(document)
    const key = claimKey(text)
    const previous = duplicates.get(key)
    if (!previous) {
      duplicates.set(key, document)
      continue
    }
    const governed = policyActions([previous.id, id])
    if (governed.length) add('duplicate', [previous.id, id], 'inspect', { reason: 'policy-governed', policyAction: governed[0], policyActions: governed })
    else if (mergeCompatible(previous.memory, memory)) add('duplicate', [previous.id, id], 'merge', { reason: 'duplicate' })
    else add('duplicate', [previous.id, id], 'inspect', { reason: 'duplicate-incompatible' })
  }
  const conflicts = detectConflicts(documents)
  const conflictPairs = new Set<string>()
  for (const conflict of conflicts) {
    const ids: string[] = [...new Set(conflict.sources.map((s) => names.get(`${s.kind}:${s.id}`)).filter((value): value is string => Boolean(value)))]
    for (let i = 0; i < ids.length; i += 1) for (let j = i + 1; j < ids.length; j += 1) conflictPairs.add(pairKey(ids[i], ids[j]))
    if (ids.some((id) => id.startsWith('memory:'))) add('conflict', ids, 'revise', { reason: conflict.reason })
    else if (ids.length) add('conflict', ids, 'inspect', { reason: conflict.reason, review: `nebis conflicts --scope ${scope} --json` })
  }
  // Deterministic near-duplicate discovery over merge-compatible active memories.
  // Reuses the recall lexical similarity threshold; conflict pairs and one-sided
  // negation are skipped, and both group size and emitted pairs are bounded.
  const nearGroups = new Map<string, GovernanceDocument[]>()
  for (const document of memoryDocuments) {
    const key = mergeGroupKey(document.memory)
    if (!nearGroups.has(key)) nearGroups.set(key, [])
    nearGroups.get(key)!.push(document)
  }
  const seenPairs = new Set<string>()
  let nearCount = 0
  for (const group of nearGroups.values()) {
    const docs = group.slice(0, 200)
    for (let i = 0; i < docs.length && nearCount < 20; i += 1) {
      for (let j = i + 1; j < docs.length && nearCount < 20; j += 1) {
        const left = docs[i]
        const right = docs[j]
        const pair = pairKey(left.id, right.id)
        if (seenPairs.has(pair) || conflictPairs.has(pair)) continue
        if (claimKey(left.text) === claimKey(right.text)) continue
        if (!mergeCompatible(left.memory, right.memory)) continue
        if (negationMismatch(left.text, right.text)) continue
        const similarity = textSimilarity(left.text, right.text)
        if (!(similarity.shared >= 3 && (similarity.jaccard >= 0.6 || similarity.containment >= 0.85))) continue
        seenPairs.add(pair)
        nearCount += 1
        const governed = policyActions([left.id, right.id])
        const evidence: GovernanceEvidence = {
          reason: governed.length ? 'policy-governed' : 'similar-claim',
          similarity: Number(similarity.jaccard.toFixed(3)),
          ...(governed.length ? { policyAction: governed[0], policyActions: governed } : {}),
        }
        add('duplicate', [left.id, right.id], governed.length ? 'inspect' : 'merge', evidence)
      }
    }
  }
  const audit = buildSkillAudit(scope, cwd, { now, days, mode: 'overlap' })
  for (const warning of audit.warnings) warnings.add(warning)
  for (const item of audit.overlaps) {
    const ids = item.skills.map((key) => names.get(`skill:${key.slice(scope.length + 1)}`)) as string[]
    // Skill governance needs provenance and a full body; keep these review-only.
    add('duplicate', ids, 'inspect', { reason: item.reason, review: `nebis skills overlap --scope ${scope} --json` })
  }
  for (const version of versions) {
    const id = version.knowledgeId
    if (names.get(id.split('@')[0]) !== id || version.state !== 'active') continue
    const observed = [...(negative.get(id)?.values() ?? [])].filter((e) => e.sessions.size >= 2)
    for (const { tool, sessions } of observed) {
      const action = sessions.size >= 5 && id.startsWith('memory:') ? 'archive' : sessions.size >= 3 ? 'pause' : 'demote'
      add('negative', [id], action, { tool, sessions: sessions.size })
    }
    if (observed.length) continue
    if (version.staleReasons.length) add('stale', [id], 'inspect')
    else if (!version.tasks.acceptance.known || !version.adoption?.adopted) add('uncertain', [id], 'inspect')
  }
  items.sort((a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind) ||
    (b.evidence?.sessions ?? 0) - (a.evidence?.sessions ?? 0) || a.ids.join().localeCompare(b.ids.join()))
  let history: ReturnType<typeof memoryHistory> = []
  let policiesHistory: PolicyHistoryView[] = []
  try {
    history = memoryHistory(scope, cwd).map(({ id, ids, action, at, reason, newId, canRestore, restoredAt, restoreReason, reasonCodes, context }) => ({
      id, ids, action, at, reason, newId, canRestore, restoredAt, restoreReason,
      ...(reasonCodes === undefined ? {} : { reasonCodes }),
      ...(context === undefined ? {} : { context }),
    }))
    policiesHistory = policyHistory(scope, cwd).map(({ id, action, at, reason, reasonCodes, context }) => ({
      id, action, at, reason,
      ...(reasonCodes === undefined ? {} : { reasonCodes }),
      ...(context === undefined ? {} : { context }),
    }))
  } catch { warnings.add('Cannot verify governance history.') }
  return { first: items[0] ?? null, items, history, policies: policiesHistory }
}

function inspect(scope: string, cwd: string, ids: string[]) {
  const project = findProjectRoot(cwd)
  const entries = readMemory(scope, { cwd, onError: () => { throw new Error('Invalid memory') } })
  const sources = ids.map((id) => {
    const [key, version] = id.split('@')
    const [kind, name] = key.split(':')
    if (kind === 'skill') {
      const skill = readSkill(scope, name, { cwd })
      if (skill?.hash.slice(0, 12) === version) return { id, text: skill!.text }
    } else {
      const found = entries.filter((entry) => entry?.id === name && !isFixture(entry) && (!entry.scope || entry.scope === scope) &&
        ['active', 'expired'].includes(lifecycleOf(entry)) && (scope !== 'user' || !entry.project || entry.project === project))
      if (found.length === 1 && memoryHash(found[0]) === version) return { id, text: found[0].claim }
    }
    throw new Error('Version unavailable')
  })
  return { scope, sources, written: false }
}

export async function cmdGovern(
  flags: CliFlags,
  args: string[],
  cwd: string,
  readStdin: (opts?: { idleMs?: number; maxMs?: number; maxBytes?: number | null }) => Promise<string>,
) {
  const subcommand = args[0]
  const flagInput = ['action', 'id', 'reason', 'text', 'valid-until', 'reason-codes', 'context'].some((key) =>
    flags[key] !== undefined && flags[key] !== false)
  const allowed = subcommand === 'govern'
    ? ['json', 'scope', 'write', 'review-token', 'action', 'id', 'reason', 'text', 'valid-until', 'reason-codes', 'context']
    : ['json', 'scope']
  if (args.length !== 1 || !['inspect', 'govern'].includes(subcommand) || (flags.write && subcommand === 'inspect') ||
      (subcommand === 'inspect' && flagInput) ||
      Object.entries(flags).some(([key, value]) => value !== false && value !== undefined && !allowed.includes(key))) {
    die('Use knowledge inspect or knowledge govern with JSON on stdin, or knowledge govern --action <action> --id <id> --reason <reason>.', 2)
  }
  const scope = resolvedScope(flags, cwd)
  let result: unknown = undefined
  try {
    let input: GovernanceInput
    if (subcommand === 'govern' && flagInput) {
      const rawId: unknown = flags.id
      const ids: string[] = Array.isArray(rawId) ? rawId as string[] : rawId === undefined ? [] : [rawId as string]
      if (!flags.action) {
        die('knowledge govern --action <merge|revise|archive|restore|pause|demote|resume> is required with flags.', 2)
      }
      if (!ids.length) die('knowledge govern requires at least one --id <knowledgeId> with flags.', 2)
      if (flags.reason === undefined) die('knowledge govern requires --reason <text> with flags.', 2)
      let context: unknown
      if (flags.context !== undefined) {
        try {
          context = JSON.parse(flags.context)
        } catch {
          die('--context must be valid JSON.', 2)
        }
      }
      input = {
        action: flags.action,
        ids,
        reason: flags.reason,
        ...(flags.text === undefined ? {} : { text: flags.text }),
        ...(flags['valid-until'] === undefined ? {} : { validUntil: flags['valid-until'] }),
        ...(flags['reason-codes'] === undefined ? {} : {
          reasonCodes: (flags['reason-codes'] as string).split(',').map((code) => code.trim()).filter(Boolean),
        }),
        ...(context === undefined ? {} : { context }),
        ...(flags['review-token'] === undefined ? {} : { reviewToken: flags['review-token'] }),
      }
    } else {
      input = JSON.parse(await readStdin({ maxBytes: 256 * 1024 })) as GovernanceInput
    }
    const { ids, action } = input ?? {}
    if (!input || typeof input !== 'object' || !Array.isArray(ids) || !ids.length ||
        (subcommand === 'inspect' && ids.length > 2) ||
        new Set(ids).size !== ids.length || !ids.every(validId)) throw new Error()
    if (subcommand === 'inspect') {
      if (Object.keys(input).length !== 1) throw new Error()
      result = inspect(scope, cwd, ids)
    } else {
      if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 300 ||
          Object.keys(input).some((key) => !['action', 'ids', 'reason', 'text', 'reviewToken', 'validUntil', 'reasonCodes', 'context'].includes(key)) ||
          !validReasonCodes(input.reasonCodes) || !validDecayContext(input.context) ||
          (flags.write && !/^[a-f0-9]{64}$/.test(input.reviewToken as string))) throw new Error()
      if (action === 'archive' && ids[0].startsWith('skill:')) {
        const err: Error & { userMessage?: string } = new Error('Skills cannot be archived; use pause, demote, or skill revise.')
        err.userMessage = err.message
        throw err
      }
      const handler: (scope: string, cwd: string, input: GovernanceInput, options: { write?: boolean; now?: number }) => unknown =
        action !== undefined && policyActions.includes(action) ? governPolicy : ids[0].startsWith('skill:') ? governSkill : governMemory
      result = handler(scope, cwd, input, { write: !!flags.write })
    }
  } catch (err: unknown) {
    const detail = err as { userMessage?: string } | null | undefined
    die(detail?.userMessage ?? 'Cannot verify versions, scope, review or local history. Refresh knowledge before retrying.', 3)
  }
  out(result, flags.json, JSON.stringify(result, null, 2))
}
