import { KERNEL_ROOT, die, loadConfig, out, resolvedScope } from './cli-core.js'
import { allAdapters, observationSource } from './adapters.js'
import { INDEX_SKILL, MEMORY_SKILL } from './export.js'
import { exposureWindow, versionedId } from './exposure-key.js'
import { buildConflicts } from './conflicts.js'
import { governanceReview } from './governance.js'
import { manualPolicies } from './govern-policy.js'
import { buildGaps } from './gaps.js'
import { buildImprove } from './improve.js'
import { isFixture, lifecycleOf } from './lifecycle.js'
import { projectKnowledgeState, projectMemoryState, projectSkillState, projectVerification } from './knowledge-state.js'
import { resolveLocale } from './locale.js'
import { fingerprintsFor, origin, projectOf } from './observations.js'
import { buildPatterns, genericFailure } from './patterns.js'
import { judgeProposal } from './proposal.js'
import { hydrateReplay, verificationStatusOf } from './proposal-validate.js'
import { rankingFor } from './ranking-policy.js'
import { buildHealth } from './health.js'
import { buildEffects } from './exposure.js'
import { buildTasks } from './tasks.js'
import { declaredMemoryStacks, declaredSkillStacks } from './recall.js'
import { buildRecurrence, readRecurrenceSnapshot } from './recurrence.js'
import { assertDays } from './days.js'
import { recallStackTags, recallTaskTypes } from './risk.js'
import { oneLine } from './text.js'
import { discoverProjectRoot } from './scope.js'
import { buildStale } from './stale.js'
import { listProposals, listReplayRuns, listSkills, memoryHash, readMemory, readReplayRun, readSkill, readUsage, showVersion } from './store.js'
import { summarize } from './task-summary.js'
import { sha256, shortSessionId } from './util.js'
import { PROPOSAL_ID, REPLAY_RUN_ID, REPLAY_TASK_ID, SKILL_NAME } from './validate.js'
import { isHostInjectedRef, observedSessions } from './views.js'
import type { CliFlags } from './types.js'
import type { MemoryRecord } from './store-memory.js'
import type { ResolvedConfig } from './scope.js'
import type { Fingerprint } from './observations.js'
import type { ProposalEvidence, ReplayRun, StoredProposal } from './store.js'
import type { TaskGroup, TaskRecord, TasksReport } from './tasks.js'
import type { QueueRow } from './recurrence.js'
import type { PolicyEntry } from './govern-policy.js'
import type {
  GovernanceEvidence,
  GovernanceItem,
  ReviewCurrentEntry,
  ReviewKnowledgeState,
  ReviewRanking,
  ReviewTaskSummary,
  ReviewVersion,
} from './governance.js'

const digest = (text: string) => sha256(text).slice(0, 24)
const time = (value: unknown): number => typeof value === 'string' ? Date.parse(value) : NaN
const validHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{12}$/.test(value)
const key = (project: unknown, tool: unknown, source: unknown, session: unknown) => JSON.stringify([project, tool, source, session])
const skillId = (skill: string, version: string) => `skill:${skill}@${version}`
const countBy = <T>(items: T[], test: (item: T) => unknown): number => items.filter(test).length

interface ExposureEntry {
  at: number
  id: string | null
}

interface ReadEntry {
  at: number
  id: string
}

interface SessionRecord {
  exposures: ExposureEntry[]
  reads: ReadEntry[]
}

interface Occurrence {
  at: number
  root: string
  injected: Set<string | null>
  read: Set<string | null>
  skipped: unknown
  ambiguous: boolean
}

interface Observations {
  reads: Map<string, Set<string>>
  occurrences: Map<string, Map<string, Occurrence>>
  cited: (entry: { evidence?: unknown }, before: number) => Set<string>
}

interface ReviewSnapshot {
  history: ReturnType<typeof readRecurrenceSnapshot>['history']
  rows: QueueRow[]
  queueIncomplete: boolean
}

interface ImproveDraft {
  skill: string
  version: string
  fingerprint: string
  evidence?: { lastSeen: string }
}

interface DiagnosisMatch {
  diagnosis: string
  knowledgeId: string | null
  matchedSessions: number | null
}

interface Diagnosis extends DiagnosisMatch {
  action: string
  why: string
  candidates: DiagnosisMatch[]
}

interface ReviewIssue extends Diagnosis {
  fingerprint: string
  signal: unknown
  firstSeen: string
  lastSeen: string
  sessions: number
  proposals: Array<{ id: string; bucket: string }>
  pattern: { hash: string; category: string; variants: number } | null
}

interface AdoptionEvent {
  time: number
  refs: string[]
  observed: boolean
}

interface AdoptionVersionRow {
  task: TaskRecord
  source: string
  session: string
  events: AdoptionEvent[]
  at: number | null
}

interface AdoptionRow {
  scope: string
  knowledgeId: string
  exposed: number
  read: number
  adopted: number
  accepted: number
  followUpSessions: number
  recurringSessions: number
  recurrenceRate: number | null
  [key: string]: unknown
}

interface WorkflowReplay {
  runId: string | null
  status: string
  verdict: string | null
}

interface WorkflowGate {
  allowed: boolean
  code: string | null
}

interface WorkflowRecurrence {
  status: string
  before: { sessions: number; matchedSessions: number; rate: number | null }
  after: { sessions: number; matchedSessions: number; rate: number | null }
  window: { days: number; beforeStart: string; appliedAt: string; afterEnd: string } | null
  warnings: string[]
}

interface WorkflowLink {
  id: string
  bucket: string
  candidate: string | null
  replay: WorkflowReplay
  gate: WorkflowGate | null
  overridden: boolean
  recurrence: WorkflowRecurrence | null
  next: string
  command: string
}

interface WorkflowRun {
  id: string
  task: string | undefined
  candidateHash: string | null | undefined
}

interface WorkflowFlow {
  id: string
  knowledgeId: string
  fingerprint: string
  draft: ImproveDraft | null
  runs: WorkflowRun[]
  proposals: WorkflowLink[]
  next?: string
  command?: string
}

interface RetireSuggestion {
  knowledgeId: string
  kind: string
  reason: string
  exposures: number
  reads: number
  recurrences: number
  recurrenceRate: number | null
  recurrenceStatus?: string | null
  staleReasons: string[]
  reasonCodes: string[]
  recommendedAction: string | null
  command: string
}

interface PriorityItem {
  kind: string
  id: string
  action: string
  why: string
  evidence?: unknown
  command?: string
  nextCommand?: string | null
  recommendedAction?: string | null
  reasonCodes?: string[]
  _rank?: number
  [key: string]: unknown
}

// 缺少注入日志不能推断未召回。保留实际注入、可信读取和首次信号的先后顺序。
function observations(scope: string, cwd: string, rows: QueueRow[], groups: Map<string, TaskGroup>, start: number, now: number, warnings: Set<string>): Observations {
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const mechanisms = new Map(allAdapters({ cwd, kernelRoot: KERNEL_ROOT }).map((a) => [a.id, a.mechanism]))
  const sessions = new Map<string, SessionRecord>()
  function session(id: string): SessionRecord {
    if (!sessions.has(id)) sessions.set(id, { exposures: [], reads: [] })
    return sessions.get(id)!
  }
  for (const e of exposureWindow(scope, cwd, start, now, warnings)) {
    if (isFixture(e) || (e.scope && e.scope !== scope)) continue
    const source = observationSource(e, mechanisms)
    const s = session(key(e.project, e.tool, source, e.session))
    for (const item of e.items) s.exposures.push({ at: time(e.ts), id: item.scope ? null : item.knowledgeId })
  }
  const reads = new Map<string, Set<string>>()
  // 每行都要给出处，否则无法区分“宿主看到模型打开了它”和“有人说自己读过”。
  // 计数留在最后：只说“有一些”既不告诉读者多少条，也不知道该去补哪一层。
  const unverified = { rows: 0, version: 0, host: 0 }
  for (const r of readUsage(scope, { cwd, onError: () => warnings.add('Incomplete usage history.') })) {
    const at = time(r?.ts)
    if (!(at >= start && at <= now) || isFixture(r) || r.scope !== scope || typeof r.session !== 'string' ||
        /^(?:anon-|unknown$|$)/i.test(r.session.trim()) || !['skill', 'memory'].includes(r.kind)) continue
    const root = r.projectHash ?? (project && digest(project))
    if (!root || (project && root !== digest(project)) || (r.project && digest(projectOf(r, project) ?? '') !== root)) continue
    const id = `${r.kind}:${r.name}@${r.version}`
    const k = key(root, r.tool, r.source, digest(shortSessionId(r.session)))
    if (!versionedId.test(id) || !r.tool || !['native-hook', 'plugin'].includes(r.source)) {
      unverified.rows += 1
      if (!versionedId.test(id)) unverified.version += 1
      if (!r.tool || !['native-hook', 'plugin'].includes(r.source)) unverified.host += 1
      continue
    }
    session(k).reads.push({ at, id })
    if (!reads.has(id)) reads.set(id, new Set<string>())
    reads.get(id)!.add(k)
  }
  if (unverified.rows > 0) {
    const parts = [
      unverified.version > 0 ? `${unverified.version} without a version` : '',
      unverified.host > 0 ? `${unverified.host} without host evidence` : '',
    ].filter(Boolean)
    warnings.add(`Excluded ${unverified.rows} read(s) from adoption evidence: ${parts.join(', ')}. They stay in the read log.`)
  }
  const byEvent = new Map<object, TaskGroup>()
  for (const g of groups.values()) for (const row of g.rows) byEvent.set(row, g)
  const occurrences = new Map<string, Map<string, Occurrence>>()
  const pointers = new Map<string, Map<string, number>>()
  for (const row of rows) {
    const at = time(row?.ts)
    const source = origin(row, project)
    if (!source || !(at >= start && at <= now) || isFixture(row) || (row.scope && row.scope !== scope) ||
        /^(?:anon-|unknown$)/i.test(row.session.trim())) continue
    const root = digest(projectOf(row, project) as string)
    const k = key(root, row.tool, row.source, digest(shortSessionId(row.session)))
    const s = session(k)
    const group = byEvent.get(row)
    const prompts = group?.prompts ?? []
    const since = time(prompts[0]?.ts) || start
    const skipped = group?.exposed === false && prompts.length && prompts.every((p) => time(p.ts) < at) &&
      (group.recall?.reasons?.['no-match'] || group.recall?.reasons?.filtered)
    for (const signal of row.signals) {
      if (!Array.isArray(signal?.refs)) continue
      for (const raw of signal.refs) {
        if (typeof raw !== 'string') continue
        const ref = raw.trim().replace(/\s+/g, ' ')
        const [fp] = fingerprintsFor({ signals: [{ ...signal, refs: [ref] }] }, source)
        if (!fp) continue
        const pointer = JSON.stringify([row.session, fp.signal])
        if (!pointers.has(pointer)) pointers.set(pointer, new Map<string, number>())
        const matches = pointers.get(pointer)!
        matches.set(fp.hash, Math.min(at, matches.get(fp.hash) ?? Infinity))
        if (isHostInjectedRef(ref) || (fp.signal === 'S1' && genericFailure(ref))) continue
        if (!occurrences.has(fp.hash)) occurrences.set(fp.hash, new Map<string, Occurrence>())
        const found = occurrences.get(fp.hash)!
        if ((found.get(k)?.at ?? Infinity) <= at) continue
        const before = (events: ExposureEntry[] | ReadEntry[], ids: Set<string> | undefined) => new Set(events.filter((e) => e.at >= since && e.at < at &&
          (!prompts.length || e.id === null || ids!.has(e.id))).map((e) => e.id))
        const injected = before(s.exposures, group?.knowledgeIds)
        const read = before(s.reads, group?.readIds)
        found.set(k, { at, root, injected, read, skipped,
          ambiguous: !group || injected.has(null) || s.reads.some((e) => e.at === at) || s.exposures.some((e) => e.at === at) })
      }
    }
  }
  // 提案和记忆只记 session + signal。引用有歧义时不选取任一指纹。
  function cited(entry: { evidence?: unknown }, before: number) {
    const hashes = new Set<string>()
    for (const e of Array.isArray(entry.evidence) ? entry.evidence : []) {
      const matches = pointers.get(JSON.stringify([e?.session, e?.signal]))
      if (matches?.size !== 1) continue
      const [hash, at] = matches.entries().next().value!
      if (at <= before) hashes.add(hash)
    }
    return hashes
  }
  return { reads, occurrences, cited }
}

function inventory(scope: string, cwd: string, now: number, history: ReviewSnapshot['history'], observed: Observations, warnings: Set<string>): Map<string, ReviewCurrentEntry> {
  const current = new Map<string, ReviewCurrentEntry>()
  for (const name of listSkills(scope, { cwd })) {
    if (!SKILL_NAME.test(name) || [INDEX_SKILL, MEMORY_SKILL].includes(name)) continue
    try {
      const version = readSkill(scope, name, { cwd })!.hash.slice(0, 12)
      current.set(skillId(name, version), { state: 'active' })
    } catch { warnings.add('Unreadable skill data.') }
  }
  for (const p of history.merged) {
    if (p.scope !== 'skill' || isFixture(p) || typeof p.patch?.after !== 'string' || sha256(p.patch.after).slice(0, 12) !== p.afterHash) continue
    const item = current.get(skillId(p.target, p.afterHash as string))
    const at = time(p.appliedAt)
    if (item && at <= now && (!item.at || at > item.at)) Object.assign(item, { at, refs: observed.cited(p, at) })
  }
  for (const m of readMemory(scope, { cwd, onError: () => warnings.add('Unreadable memory data.') })) {
    if (!m || isFixture(m) || (m.scope && m.scope !== scope)) continue
    const state = lifecycleOf(m, new Date(now).toISOString().slice(0, 10))
    if (!['active', 'expired'].includes(state)) continue
    const id = `memory:${m.id}@${memoryHash(m)}`
    if (!versionedId.test(id) || typeof m.id !== 'string' || typeof m.claim !== 'string') {
      warnings.add('Invalid memory data.')
      continue
    }
    const at = time(m.ts)
    current.set(id, { state, at, refs: observed.cited(m, at), memory: m })
  }
  return current
}

const guidance: Record<string, [string, string, string]> = {
  'no-knowledge': ['draft-knowledge', 'The local inventory is empty. Verify the repeated case and draft guidance.', '当前库没有知识条目，核实重复问题后起草知识。'],
  'not-recalled': ['check-recall', 'Related guidance was absent from observed recall. Review triggers and filters.', '已观测的召回未包含关联版本，检查触发词与过滤条件。'],
  'injected-unread': ['review-description', 'Skill injected with no matching read before the signal. Check the description and read tracking.', '注入技能后到信号出现前未记录匹配读取，核查技能描述和读取记录。'],
  'post-read-failure': ['review-draft', 'The signal repeated after a matching read. Review the draft and regression checks.', '读取同一版本后信号仍重复，复核修改草稿和回归用例。'],
  expired: ['review-expiry', 'Related guidance expired. Recheck its applicability.', '关联知识已过期，复核适用条件。'],
  'insufficient-data': ['check-coverage', 'Verify the original cases, task boundaries and read evidence.', '证据不足，核对原始用例、任务边界和读取记录。'],
}

function diagnose(group: { hash: string; proposals: unknown[] }, samples: Occurrence[], current: Map<string, ReviewCurrentEntry>, drafts: ImproveDraft[], complete: boolean): Diagnosis {
  const matches: DiagnosisMatch[] = []
  const linked = [...current.values()].some((item) => item.refs?.has(group.hash))
  function add(diagnosis: string, knowledgeId: string | null, count: number) {
    if (count >= 2) matches.push({ diagnosis, knowledgeId, matchedSessions: count })
  }
  for (const [id, item] of current) {
    const related = item.refs?.has(group.hash)
    const applicable = samples.filter((s) => !s.ambiguous && s.at > (item.at as number) && related &&
      (!item.memory?.project || (typeof item.memory.project === 'string' && digest(item.memory.project) === s.root)))
    const during = (s: Occurrence, state: string) => !item.memory || lifecycleOf(item.memory, new Date(s.at).toISOString().slice(0, 10)) === state
    if (item.state === 'expired') add('expired', id, countBy(applicable, (s) => during(s, 'expired')))
    if (drafts.some((d) => skillId(d.skill, d.version) === id && d.fingerprint === group.hash)) {
      add('post-read-failure', id, countBy(samples, (s) => !s.ambiguous && s.read.has(id)))
    }
    if (!complete || item.state !== 'active') continue
    add('not-recalled', id, countBy(applicable, (s) => during(s, 'active') && (s.skipped || s.injected.size) &&
      !s.injected.has(id) && !s.read.has(id)))
    if (id.startsWith('skill:') && (related || !linked)) add('injected-unread', id, countBy(samples, (s) => !s.ambiguous &&
      s.injected.size === 1 && s.injected.has(id) && !s.read.size && (!related || s.at > (item.at as number))))
  }
  if (complete && !current.size && !group.proposals.length && samples.every((s) => !s.ambiguous && !s.injected.size && !s.read.size)) {
    add('no-knowledge', null, samples.length)
  }
  const unique: DiagnosisMatch = matches.length === 1 ? matches[0] : { diagnosis: 'insufficient-data', knowledgeId: null, matchedSessions: null }
  const [action, why] = guidance[unique.diagnosis]
  return { ...unique, action, why, candidates: matches }
}

// 复发只比较同一项目、宿主、来源和版本的后续独立会话。缺少可比指纹时保留未知。
function adoption(tasks: TaskRecord[], groups: Map<string, TaskGroup>, storeScope: string): AdoptionRow[] {
  const versions = new Map<string, { scope: string; knowledgeId: string; rows: AdoptionVersionRow[] }>()
  for (const task of tasks) {
    const group = groups.get(task.id)!
    const source = JSON.stringify([group.project, group.tool, group.source])
    const events: AdoptionEvent[] = group.rows.map((row) => ({ time: Date.parse(row.ts), refs: fingerprintsFor(row, source).map((f) => f.hash),
      observed: row.outcome === 'success' || row.signals.length > 0 }))
    for (const id of new Set([...task.knowledgeIds, ...task.readIds, ...task.adoptedIds])) {
      const scope = task.knowledgeSources?.[id] ?? storeScope
      const key = JSON.stringify([scope, id])
      if (!versions.has(key)) versions.set(key, { scope, knowledgeId: id, rows: [] })
      const proof = task.feedback.find((row) => row.knowledgeId === id && row.proofHash)
      versions.get(key)!.rows.push({ task, source, session: group.session, events, at: proof ? Date.parse(proof.ts) : null })
    }
  }
  return [...versions.values()].map(({ scope, knowledgeId, rows }) => {
    const proofs = rows.filter((r) => r.at !== null && r.task.adoptedIds.includes(knowledgeId))
    const accepted = proofs.filter((r) => r.task.accepted === true)
    const observed = new Set<string>()
    const matched = new Set<string>()
    for (const prior of accepted) {
      const refs = new Set(prior.events.filter((e) => e.time <= (prior.at as number)).flatMap((e) => e.refs))
      if (!refs.size) continue
      for (const next of rows) {
        if (next.source !== prior.source || next.session === prior.session || Date.parse(next.task.startedAt) <= (prior.at as number)) continue
        const key = JSON.stringify([next.source, next.session])
        for (const event of next.events) {
          if (!event.observed || event.time <= (prior.at as number)) continue
          observed.add(key)
          if (event.refs.some((ref) => refs.has(ref))) matched.add(key)
        }
      }
    }
    return { scope, knowledgeId, exposed: rows.filter((r) => r.task.knowledgeIds.includes(knowledgeId)).length,
      read: rows.filter((r) => r.task.readIds.includes(knowledgeId)).length, adopted: proofs.length, accepted: accepted.length,
      followUpSessions: observed.size, recurringSessions: matched.size, recurrenceRate: observed.size ? matched.size / observed.size : null }
  }).sort((a, b) => b.recurringSessions - a.recurringSessions || b.adopted - a.adopted || a.knowledgeId.localeCompare(b.knowledgeId))
}

// 仅同一任务恰好关联一个版本时，才汇总该任务的验收和采用凭证。
function versionMetrics(
  scope: string,
  cwd: string,
  now: number,
  current: Map<string, ReviewCurrentEntry>,
  observed: Observations,
  measured: TasksReport,
  groups: Map<string, TaskGroup>,
  effects: ReturnType<typeof buildEffects>,
  stale: ReturnType<typeof buildStale>,
  drafts: ImproveDraft[],
  warnings: Set<string>,
): ReviewVersion[] {
  const singles = new Map<string, TaskRecord[]>()
  const mixed = new Map<string, number>()
  for (const task of measured.tasks) {
    const ids = new Set([...task.knowledgeIds, ...task.readIds, ...task.adoptedIds])
    for (const id of ids) {
      const source = task.knowledgeSources?.[id]
      if (source !== undefined && source !== scope) continue
      if (ids.size > 1) mixed.set(id, (mixed.get(id) ?? 0) + 1)
      else {
        if (!singles.has(id)) singles.set(id, [])
        singles.get(id)!.push(task)
      }
    }
  }
  const usage = new Map(adoption([...singles.values()].flat(), groups, scope).map((r) => [r.knowledgeId, r]))
  const impacts = new Map(effects.items.filter((e) => !e.scope).map((e) => [e.knowledgeId, e]))
  const reasons = new Map<string, string[]>(stale.items.map((i) => [i.knowledgeId, i.reasons]))
  const policies = new Map<string, ReviewRanking[]>()
  const notes: string[] = []
  for (const type of [undefined, ...recallTaskTypes.filter((t) => t !== 'auto')]) {
    for (const [id, row] of rankingFor(scope, cwd, notes, now, type)) {
      if (row.taskType !== type || !current.has(id)) continue
      if (!policies.has(id)) policies.set(id, [])
      policies.get(id)!.push({ taskType: type ?? null, reason: row.reason, factor: row.factor, tasks: row.tasks, manualOnly: row.manualOnly === true })
    }
  }
  for (const note of notes) warnings.add(note)
  const ids = new Set([...current.keys(), ...observed.reads.keys(), ...impacts.keys(), ...singles.keys(), ...mixed.keys()])
  return [...ids].filter((id) => versionedId.test(id)).sort().map((knowledgeId): ReviewVersion => {
    const tasks = singles.get(knowledgeId) ?? []
    const summary = summarize(tasks)
    const rows = tasks.map(({ id, tool, type, startedAt, accepted, corrected }) => {
      const group = groups.get(id)!
      let end = Date.parse(startedAt)
      for (const items of [group.prompts, group.rows, group.synced, group.claudeUsage ?? []]) {
        for (const entry of items) if (entry.ts) end = Math.max(end, Date.parse(entry.ts))
      }
      return { taskId: id, tool, type, startedAt, endedAt: new Date(end).toISOString(), accepted, corrected }
    }).sort((a, b) => b.endedAt.localeCompare(a.endedAt)).slice(0, 10)
    const total = (field: 'tokens' | 'humanMinutes' | 'maintenanceMinutes'): number | null => tasks.length && tasks.every((t) => Number.isFinite(t[field]))
      ? Number(tasks.reduce((sum, task) => sum + (task[field] as number), 0).toPrecision(12)) : null
    const currency = tasks.length && tasks.every((t) => t.currency === tasks[0].currency) ? tasks[0].currency : null
    const ranking = policies.get(knowledgeId) ?? []
    const state = current.get(knowledgeId)?.state ?? 'unverified'
    const effect = impacts.get(knowledgeId) ?? null
    const adopted = usage.get(knowledgeId) ?? null
    const staleReasons: string[] = reasons.get(knowledgeId) ?? []
    let action = 'collect-more-data'
    if (state === 'expired') action = 'review-expiry'
    else if (state === 'unverified') action = 'verify-version'
    else if (ranking.some((r) => r.reason === 'regressed')) action = 'review-quality'
    else if (adopted?.recurringSessions) action = 'check-recurrence'
    else if (drafts.some((d) => skillId(d.skill, d.version) === knowledgeId)) action = 'review-draft'
    else if (ranking.some((r) => r.reason === 'higher-cost')) action = 'review-cost'
    else if (ranking.length) action = 'keep-monitoring'
    else if (staleReasons.includes('inactive')) action = 'check-coverage'
    else if (!warnings.size && knowledgeId.startsWith('skill:') && effect && (effect.sessions ?? 0) >= 2 && !effect.readSessions && !observed.reads.has(knowledgeId)) action = 'review-description'
    return { knowledgeId, state, staleReasons, action, ranking, effects: effect, readSessions: observed.reads.get(knowledgeId)?.size ?? 0,
      adoption: adopted, tasks: { rows, count: tasks.length, mixed: mixed.get(knowledgeId) ?? 0, acceptance: summary.acceptance,
        firstPass: summary.firstPass, rework: summary.rework, wallTime: summary.wallTime,
        corrected: summary.correctedTasks, failed: summary.failedTasks, tokens: total('tokens'),
        humanMinutes: total('humanMinutes'), maintenanceMinutes: total('maintenanceMinutes'), basis: null,
        currency: null, amount: null } }
  })
}

// 草稿没有候选正文。未被提案引用的同基线回放仅供比对，不能算作草稿已验证。
function workflows(
  scope: string,
  cwd: string,
  snapshot: ReviewSnapshot,
  observed: Observations,
  issues: ReviewIssue[],
  drafts: ImproveDraft[],
  days: number,
  now: number,
  warnings: Set<string>,
): WorkflowFlow[] {
  const opts = { cwd, onError: () => warnings.add('Incomplete proposal or replay history.') }
  const runs = listReplayRuns(scope, opts).filter((r) => !isFixture(r) && typeof r.id === 'string' && REPLAY_RUN_ID.test(r.id) &&
    typeof r.task === 'string' && REPLAY_TASK_ID.test(r.task) && time(r.finished) <= now)
  const flows = new Map<string, WorkflowFlow>()
  function flow(skill: string, version: string, fingerprint: string): WorkflowFlow {
    const knowledgeId = skillId(skill, version)
    const id = digest(JSON.stringify([knowledgeId, fingerprint]))
    if (!flows.has(id)) flows.set(id, { id, knowledgeId, fingerprint, draft: null, runs: [], proposals: [] })
    return flows.get(id)!
  }
  for (const draft of drafts) flow(draft.skill, draft.version, draft.fingerprint).draft = draft
  const buckets = { pending: listProposals(scope, 'pending', opts), merged: snapshot.history.merged,
    rejected: listProposals(scope, 'rejected', opts), rolled_back: snapshot.history.rolledBack }
  const ids = new Set<string>()
  const duplicate = new Set<string>()
  for (const { id } of Object.values(buckets).flat()) {
    if (ids.has(id)) duplicate.add(id)
    ids.add(id)
  }
  if (duplicate.size) warnings.add('Skipped ambiguous proposal IDs.')
  for (const [bucket, proposals] of Object.entries(buckets)) {
    for (const p of proposals) {
      if (p.scope !== 'skill' || isFixture(p) || typeof p.id !== 'string' || !PROPOSAL_ID.test(p.id) || duplicate.has(p.id) ||
          typeof p.target !== 'string' || !SKILL_NAME.test(p.target) || !validHash(p.baseHash) || !(time(p.ts) <= now) ||
          (p.appliedAt && !(time(p.appliedAt) <= now))) continue
      const base = skillId(p.target, p.baseHash)
      const hashes = [...observed.cited(p, time(p.ts))].filter((hash) => {
        const samples = [...(observed.occurrences.get(hash)?.values() ?? [])]
        return issues.some((i) => i.fingerprint === hash) &&
          countBy(samples, (s) => !s.ambiguous && s.at <= time(p.ts) && s.read.has(base)) >= 2
      })
      if (!hashes.length) continue
      const candidate = typeof p.patch?.after === 'string' ? sha256(p.patch.after).slice(0, 12) : null
      const runIdValue = p.replay?.runId
      const runId = typeof runIdValue === 'string' && REPLAY_RUN_ID.test(runIdValue) ? runIdValue : null
      let run: ReplayRun | null = null
      try { if (runId) run = readReplayRun(scope, runId, { cwd }) } catch { opts.onError() }
      const bound = run && !isFixture(run) && run.id === runId && typeof run.task === 'string' && REPLAY_TASK_ID.test(run.task) &&
        run.target === p.target && run.targetHash === p.baseHash && candidate && run.candidateHash === candidate &&
        time(run.finished) <= time(p.ts) && (!p.afterHash || p.afterHash === candidate)
      const replay: WorkflowReplay = { runId, status: !run ? 'missing' : bound ? 'bound' : 'mismatch',
        verdict: run && bound && ['improved', 'tie', 'regressed'].includes(run.verdict) ? run.verdict : null }
      let gate: WorkflowGate | null = null
      let recurrence: WorkflowRecurrence | null = null
      if (bucket === 'pending') {
        try {
          const decision = judgeProposal(scope, structuredClone(p), { cwd, config: loadConfig(cwd) })
          gate = { allowed: decision.merge, code: decision.code ?? null }
        } catch { warnings.add('Could not verify a pending proposal.') }
      }
      if (['merged', 'rolled_back'].includes(bucket) && candidate && p.afterHash === candidate && p.beforeHash === p.baseHash) {
        try {
          const result = buildRecurrence(scope, cwd, p.id, { ...snapshot, days, now })
          const { status, before, after, window, warnings } = result
          recurrence = { status, before, after, window, warnings }
        } catch { warnings.add('Could not verify follow-up evidence.') }
      }
      const next = bucket === 'pending' ? (gate?.allowed && bound ? 'review-proposal' : 'inspect-blocker') :
        bucket === 'merged' ? 'check-recurrence' : 'review-decision'
      const inspect = next === 'inspect-blocker' ? 'explain' : 'proposal show'
      const command = next === 'check-recurrence' ? `nebis recurrence ${p.id} --scope ${scope} --days ${days}` : `nebis ${inspect} ${p.id} --scope ${scope}`
      const link: WorkflowLink = { id: p.id, bucket, candidate, replay, gate, overridden: Array.isArray(p.overrode) && p.overrode.length > 0, recurrence, next, command }
      for (const hash of hashes) flow(p.target, p.baseHash, hash).proposals.push(link)
    }
  }
  for (const f of flows.values()) {
    const draft = f.draft
    if (draft) f.runs = runs.filter((r) => r.target === draft.skill && r.targetHash === draft.version &&
      validHash(r.candidateHash) && time(r.finished) >= time(draft.evidence!.lastSeen))
      .map(({ id, task, candidateHash }) => ({ id, task, candidateHash }))
    const proposal = f.proposals.find((p) => p.bucket === 'pending') ??
      f.proposals.find((p) => p.recurrence?.status === 'observed') ?? f.proposals.at(-1)
    f.next = proposal?.next ?? (f.runs.length ? 'inspect-replay' : 'prepare-replay')
    f.command = proposal?.command ?? `nebis replay ${f.runs.length ? `show ${f.runs.at(-1)!.id}` : '--examples'} --scope ${scope}`
  }
  return [...flows.values()]
}

const DECAY_ORDER = ['expired', 'post-read-failing', 'conflicting', 'scope-mismatch', 'unused-stale', 'expiring-soon']
const DAY_MS = 86400000

function strictDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
}

function dayDelta(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS)
}

function scopeTokens(text: unknown): Set<string> {
  if (typeof text !== 'string') return new Set<string>()
  return new Set(oneLine(text).normalize('NFKC').trim().toLowerCase()
    .split(/[\s,，;；、/|]+/u).filter(Boolean))
}

function whenNotWhenOverlap(when: unknown, notWhen: unknown) {
  if (typeof when !== 'string' || typeof notWhen !== 'string') return false
  const a = oneLine(when).normalize('NFKC').trim().toLowerCase()
  const b = oneLine(notWhen).normalize('NFKC').trim().toLowerCase()
  if (!a || !b) return false
  if (a === b) return true
  const tokensA = scopeTokens(when)
  const tokensB = scopeTokens(notWhen)
  for (const token of tokensA) if (tokensB.has(token)) return true
  const shorter = a.length <= b.length ? a : b
  const longer = shorter === a ? b : a
  return shorter.length >= 2 && longer.includes(shorter)
}

function shellQuote(value: unknown) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

function decayCommand(scope: string, action: string, knowledgeId: string, reasonCodes: string[], validUntil: string | null, context: unknown) {
  const reason = validUntil && reasonCodes.includes('expiring-soon')
    ? `${reasonCodes.join('+')}: validUntil ${validUntil}`
    : reasonCodes.join('+')
  const base = `nebis knowledge govern --scope ${scope} --action ${action} --id ${knowledgeId} --reason "${reason}" ` +
    `--reason-codes ${shellQuote(reasonCodes.join(','))} --context ${shellQuote(JSON.stringify(context))}`
  if (action === 'revise') return `${base} --text="<revised-body>" --json`
  return `${base} --json`
}

interface BuildDecayOptions {
  scope: string
  cwd: string
  now: number
  days: number
  versions: ReviewVersion[]
  current: Map<string, ReviewCurrentEntry>
  issues: ReviewIssue[]
  governance: ReturnType<typeof governanceReview>
  health: ReturnType<typeof buildHealth> | null
  config: ResolvedConfig
  warnings: Set<string>
}

function buildDecay({ scope, cwd, now, days, versions, current, issues, governance, health, config, warnings }: BuildDecayOptions): ReviewVersion[] {
  const today = new Date(now).toISOString().slice(0, 10)
  const expiryWindow = config.KNOWLEDGE_EXPIRY_WINDOW_DAYS
  const expiryDays = Number.isSafeInteger(expiryWindow) &&
    (expiryWindow as number) >= 1 && (expiryWindow as number) <= 365
    ? expiryWindow as number
    : 7
  const projectStacks = new Set(recallStackTags(config.RECALL_STACK_TAGS) ?? [])
  const healthByName = new Map((health?.skills ?? []).map((item) => [item.name, item] as const))
  const policies = (() => {
    try { return manualPolicies(scope, cwd) }
    catch { return new Map<string, PolicyEntry>() }
  })()
  const mergedProposals = (() => {
    try {
      return listProposals(scope, 'merged', {
        cwd,
        onError: () => warnings.add('Incomplete proposal history.'),
      })
    } catch {
      warnings.add('Incomplete proposal history.')
      return []
    }
  })()
  const mergedById = new Map<string, StoredProposal>()
  const mergedByMemoryId = new Map<string, StoredProposal>()
  const mergedBySkillHash = new Map<string, StoredProposal>()
  for (const proposal of mergedProposals) {
    if (!proposal || typeof proposal !== 'object') continue
    if (typeof proposal.id === 'string') mergedById.set(proposal.id, proposal)
    if (proposal.scope === 'memory' && typeof proposal.memoryId === 'string') {
      mergedByMemoryId.set(proposal.memoryId, proposal)
    }
    if (proposal.scope === 'skill' && typeof proposal.target === 'string' && typeof proposal.afterHash === 'string') {
      mergedBySkillHash.set(`${proposal.target}@${proposal.afterHash}`, proposal)
    }
  }
  // One observation snapshot for the whole review; evidence status is recomputed
  // from the retained queue so a pruned/deleted observation is visible here too.
  const observedQueue = observedSessions(scope, cwd)
  // Historical versions keep their stored status (retired/superseded/rolled_back)
  // even though `current` only indexes active/expired rows.
  const memoryByKnowledgeId = new Map<string, MemoryRecord>()
  try {
    for (const row of readMemory(scope, { cwd, onError: () => warnings.add('Unreadable memory data.') })) {
      if (!row || typeof row !== 'object' || isFixture(row) || (row.scope && row.scope !== scope)) continue
      if (typeof row.id !== 'string' || typeof row.claim !== 'string') continue
      memoryByKnowledgeId.set(`memory:${row.id}@${memoryHash(row)}`, row)
    }
  } catch { /* inventory already reports unreadable memory */ }
  const issueFlags = new Map<string, number>()
  for (const issue of issues) {
    const candidates = Array.isArray(issue.candidates) && issue.candidates.length
      ? issue.candidates.filter((item) => item.diagnosis === 'post-read-failure')
      : issue.diagnosis === 'post-read-failure' && issue.knowledgeId
        ? [{ knowledgeId: issue.knowledgeId, matchedSessions: issue.matchedSessions ?? 0 }]
        : []
    for (const item of candidates) {
      if (!item?.knowledgeId) continue
      issueFlags.set(item.knowledgeId, Math.max(issueFlags.get(item.knowledgeId) ?? 0, Number(item.matchedSessions) || 0))
    }
  }
  const conflictIds = new Set<string>()
  for (const item of governance?.items ?? []) {
    if (item?.kind !== 'conflict') continue
    for (const id of item.ids ?? []) conflictIds.add(id)
  }
  const skills = new Map<string, string>()
  const skillText = (name: string): string => {
    if (!skills.has(name)) {
      try { skills.set(name, readSkill(scope, name, { cwd })?.text ?? '') } catch { skills.set(name, '') }
    }
    return skills.get(name)!
  }
  return versions.map((version) => {
    const id = version.knowledgeId
    const isMemory = id.startsWith('memory:')
    const item = current.get(id)
    const readOnly = !isMemory && !item
    const memory = isMemory ? item?.memory : null
    const name = isMemory ? null : id.slice(6).split('@')[0]
    const skillHash = isMemory ? null : id.slice(6).split('@')[1]
    const scopeWarnings = new Set<string>()
    const reasonCodes: string[] = []
    let validUntil: string | null = null
    let hasScope = false
    let scopeKnown = false
    if (memory) {
      scopeKnown = true
      validUntil = typeof memory.validUntil === 'string' ? memory.validUntil : null
      const from = memory.validFrom
      const until = memory.validUntil
      const untilPresent = until !== undefined && until !== null
      if ((untilPresent && !strictDay(until)) || (from !== undefined && from !== null && !strictDay(from)) ||
          (validUntil !== null && from && strictDay(from) && strictDay(validUntil) && validUntil < from)) {
        scopeWarnings.add('invalid-valid-until')
      }
      if (strictDay(until)) {
        const delta = dayDelta(today, validUntil!)
        if (version.state === 'expired') reasonCodes.push('expired')
        else if (delta >= 0 && delta <= expiryDays && version.state === 'active') reasonCodes.push('expiring-soon')
      }
      if (untilPresent) hasScope = true
      if (whenNotWhenOverlap(memory.when, memory.notWhen)) scopeWarnings.add('when-notwhen-overlap')
      if (memory.when || memory.notWhen) hasScope = true
      const declared = declaredMemoryStacks(memory, Array.isArray(memory.tags) ? memory.tags : [])
      if (declared.length) hasScope = true
      if (projectStacks.size && declared.length && !declared.some((tag) => projectStacks.has(tag))) {
        scopeWarnings.add('stack-tag-disjoint')
      }
    } else if (!isMemory) {
      const stored = item ? null : showVersion(scope, name!, skillHash!, { cwd })
      const versionBody = item ? skillText(name!) : (stored?.restorable ? stored.text : '')
      scopeKnown = Boolean(item) || Boolean(stored?.restorable)
      const declared = versionBody ? declaredSkillStacks(versionBody) : []
      if (declared.length) hasScope = true
      if (projectStacks.size && declared.length && !declared.some((tag) => projectStacks.has(tag))) {
        scopeWarnings.add('stack-tag-disjoint')
      }
    }
    const taskTypes = new Set((version.ranking ?? []).map((row) => row.taskType ?? 'global'))
    if (scopeKnown && !hasScope && taskTypes.size >= 2) scopeWarnings.add('unbounded-scope')

    // buildHealth 按名字汇总并只覆盖当前版本；历史版本只能用自己的版本证据，
    // 否则旧版会继承当前正文的失败会话并把可执行动作指向另一个版本。
    const healthItem = name && item ? healthByName.get(name) : null
    const versionFlagged = !isMemory && !item ? Number(version.effects?.postReadFlaggedSessions) || 0 : 0
    const flagged = Math.max(healthItem?.flaggedSessions ?? 0, issueFlags.get(id) ?? 0, versionFlagged)
    if ((healthItem && healthItem.priority === 'review') || flagged >= 2 || (issueFlags.get(id) ?? 0) > 0) {
      reasonCodes.push('post-read-failing')
    }
    if (conflictIds.has(id)) reasonCodes.push('conflicting')
    if (scopeWarnings.has('when-notwhen-overlap') || scopeWarnings.has('stack-tag-disjoint')) reasonCodes.push('scope-mismatch')
    const staleReasons = Array.isArray(version.staleReasons) ? version.staleReasons : []
    if (staleReasons.includes('inactive') && (version.effects?.exposures ?? 0) === 0) reasonCodes.push('unused-stale')

    const ordered = DECAY_ORDER.filter((code) => reasonCodes.includes(code))
    let recommendedAction: string | null = null
    if (ordered.includes('expired')) recommendedAction = 'archive'
    else if (ordered.includes('post-read-failing')) recommendedAction = flagged >= 3 ? 'demote' : 'revise'
    else if (ordered.includes('conflicting')) recommendedAction = 'revise'
    else if (ordered.includes('scope-mismatch')) recommendedAction = scopeWarnings.has('stack-tag-disjoint') ? 'pause' : 'revise'
    else if (ordered.includes('unused-stale')) recommendedAction = 'pause'
    else if (ordered.includes('expiring-soon')) recommendedAction = 'revise'
    if (readOnly) recommendedAction = null
    const status = ordered.length === 0 ? 'healthy'
      : ordered.some((code) => ['expired', 'post-read-failing', 'unused-stale'].includes(code))
        ? 'retire-recommended' : 'warning'
    if (readOnly && (ordered.length || scopeWarnings.size)) {
      warnings.add(`Historical skill version ${id} is read-only; only the current version can be governed.`)
    }
    const context = {
      windowDays: days,
      asOf: today,
      exposures: version.effects?.exposures ?? 0,
      readSessions: version.readSessions ?? 0,
      flaggedSessions: flagged,
      expiryWindowDays: expiryDays,
      projectStackTags: [...projectStacks].sort(),
    }
    const nextCommand = recommendedAction
      ? decayCommand(scope, recommendedAction, id, ordered, validUntil, context)
      : null
    const policyAction = policies.get(id)?.action ?? null
    const memoryRecord = isMemory ? (memory ?? memoryByKnowledgeId.get(id) ?? null) : null
    const linkedProposal = isMemory
      ? (memoryRecord
          ? (typeof memoryRecord.proposal === 'string' ? mergedById.get(memoryRecord.proposal) : null) ??
            mergedByMemoryId.get(memoryRecord.id) ??
            null
          : null)
      : (name && skillHash ? mergedBySkillHash.get(`${name}@${skillHash}`) ?? null : null)
    const verification = (() => {
      if (!linkedProposal) return null
      const view = structuredClone(linkedProposal) as StoredProposal
      // For a historical version the proof applies to that version's body, not
      // the current live one: compare against `skillHash` for the row.
      const liveState = isMemory
        ? (memoryRecord?.status === 'merged' ? 'live' : 'replaced')
        : (typeof skillHash === 'string' && linkedProposal.afterHash === skillHash ? 'live' : 'replaced')
      const replayRun = hydrateReplay(scope, view, {
        cwd,
        config: config as Record<string, unknown>,
        merged: true,
        ...(isMemory ? {} : { liveHash: typeof skillHash === 'string' ? skillHash : null }),
      })
      return verificationStatusOf(view, {
        replayRun,
        observed: observedQueue,
        cwd,
        bucket: 'merged',
        liveState,
        storeScope: scope,
      })
    })()
    const evidenceLegacy = linkedProposal ? !Array.isArray(linkedProposal.evidenceSnapshot) : undefined
    const evidenceOptions = evidenceLegacy === undefined ? {} : { evidenceLegacy }
    const knowledgeState = isMemory
      ? (memoryRecord
          ? projectKnowledgeState('memory', memoryRecord, { today, expiryWindowDays: expiryDays, policyAction, verification, ...evidenceOptions })
          : {
              ...projectMemoryState({ status: 'merged' }, { today, expiryWindowDays: expiryDays, policyAction }),
              ...(version.state === 'expired' ? { state: 'Archived', reason: 'expired' } : {}),
              verification: projectVerification(verification),
              ...evidenceOptions,
            })
      : projectKnowledgeState('skill', item ? { status: 'active' } : null, { current: !readOnly, policyAction, verification, ...evidenceOptions })
    return {
      ...version,
      knowledgeState,
      decay: {
        status,
        reasonCodes: ordered,
        validUntil,
        scopeWarnings: [...scopeWarnings].sort(),
        recommendedAction,
        nextCommand,
      },
    }
  })
}

function buildRetireSuggestions(
  scope: string,
  days: number,
  versions: ReviewVersion[],
  { cwd, now, snapshot, current }: {
    cwd: string
    now: number
    snapshot: ReviewSnapshot
    current: Map<string, ReviewCurrentEntry>
  },
): RetireSuggestion[] {
  const suggestions: RetireSuggestion[] = []
  for (const v of versions) {
    const exposures = v.effects?.exposures ?? 0
    const reads = v.readSessions ?? 0
    const staleReasons = Array.isArray(v.staleReasons) ? v.staleReasons : []
    const [kind, versionedName] = v.knowledgeId.split('@')
    const [type, name] = kind.split(':')
    const linkedProposalId = (() => {
      if (type === 'memory') {
        const linked = current.get(v.knowledgeId)?.memory?.proposal
        if (typeof linked === 'string' && PROPOSAL_ID.test(linked)) return linked
        const memoryId = name
        return snapshot.history.merged.find((p) =>
          p.scope === 'memory' && p.memoryId === memoryId)?.id ?? null
      }
      if (type === 'skill') {
        return snapshot.history.merged.find((p) =>
          p.scope === 'skill' && p.target === name && p.afterHash === versionedName)?.id ?? null
      }
      return null
    })()
    // 退役判断要按同一失败指纹的后续复发来算。曝光后出现任意 S1 会把
    // 无关故障（比如一条 Auto review 记忆后面跟着 PATCH_MISMATCH）算成
    // 复发，所以有可关联提案时先用 `recurrence` 的同一套严格归因；没有
    // 提案的手工/历史条目回退到效果计数，保留可解释的退役建议。
    let recurrences = 0
    let recurrenceRate: number | null = null
    let recurrenceStatus: string | null = null
    const rawRecurrences = (v.effects?.failedSessions ?? 0) + (v.effects?.correctedSessions ?? 0)
    const rawRate = typeof v.adoption?.recurrenceRate === 'number' ? v.adoption.recurrenceRate : null
    const rawEffectsSuggest = exposures >= 3 && (rawRecurrences >= 2 || (rawRate !== null && rawRate > 0))
    if (rawEffectsSuggest) {
      if (linkedProposalId) {
        try {
          const strict = buildRecurrence(scope, cwd, linkedProposalId, {
            days, now, history: snapshot.history, rows: snapshot.rows, queueIncomplete: snapshot.queueIncomplete,
          })
          recurrenceStatus = strict.status
          recurrences = strict.after.matchedSessions
          recurrenceRate = strict.after.rate
        } catch {
          recurrenceStatus = 'insufficient-data'
        }
      } else {
        // Hand-authored or pre-proposal knowledge has no merge to attribute a
        // failure fingerprint to. Keep the historical effect count instead of
        // silently dropping a suggestion the operator could see before.
        recurrenceStatus = 'unattributed'
        recurrences = rawRecurrences
        recurrenceRate = rawRate
      }
    }
    let reason: string | null = null
    if (staleReasons.includes('expired')) reason = 'expired'
    else if (exposures >= 3 && (recurrences >= 2 || (typeof recurrenceRate === 'number' && recurrenceRate > 0))) {
      reason = 'recalled-still-recurring'
    } else if (staleReasons.includes('inactive') && exposures === 0) {
      reason = 'inactive-zero-recall'
    }
    if (!reason) continue
    const reasonCodes = reason === 'expired' ? ['expired']
      : reason === 'inactive-zero-recall' ? ['unused-stale'] : []
    suggestions.push({
      knowledgeId: v.knowledgeId,
      kind: v.knowledgeId.startsWith('memory:') ? 'memory' : 'skill',
      reason,
      exposures,
      reads,
      recurrences,
      recurrenceRate,
      ...(recurrenceStatus === null ? {} : { recurrenceStatus }),
      staleReasons,
      reasonCodes,
      recommendedAction: v.decay?.recommendedAction ?? null,
      command: `nebis knowledge --scope ${scope} --days ${days}`,
    })
  }
  return suggestions
}

function mergeCrossScopeConflicts(
  scope: string,
  cwd: string,
  current: Map<string, ReviewCurrentEntry>,
  governance: ReturnType<typeof governanceReview>,
  warnings: Set<string>,
) {
  const report = buildConflicts(scope, cwd)
  for (const warning of report.warnings) warnings.add(warning)
  const idByKey = new Map<string, string>()
  for (const id of current.keys()) {
    if (!versionedId.test(id)) continue
    const [base] = id.split('@')
    const [kind, name] = base.split(':')
    if (kind && name) idByKey.set(`${kind}:${name}`, id)
  }
  const signature = (ids: string[]) => [...ids].sort().join('|')
  const existing = new Map<string, GovernanceItem[]>()
  for (const item of governance.items) {
    if (item.kind !== 'conflict') continue
    const key = signature(item.ids)
    if (!existing.has(key)) existing.set(key, [])
    existing.get(key)!.push(item)
  }
  for (const item of governance.items) {
    if (item.kind !== 'conflict') continue
    item.scopeSpan = item.scopeSpan ?? 'same-scope'
    item.resolution = item.resolution ?? {
      winner: null,
      overridable: true,
      rationale: 'Conflicting knowledge within the same scope requires manual review.',
      suggestedCommands: [],
    }
  }
  for (const conflict of report.items) {
    const localIds: string[] = []
    for (const source of conflict.sources) {
      const id = idByKey.get(`${source.kind}:${source.id}`)
      if (id && !localIds.includes(id)) localIds.push(id)
    }
    if (localIds.length === 0) continue
    const scopeSpan = conflict.scopes.length > 1 ? 'cross-scope' : 'same-scope'
    const existingItem = existing.get(signature(localIds))?.shift()
    if (existingItem) {
      existingItem.scopeSpan = scopeSpan
      existingItem.conflictKind = conflict.conflictKind
      existingItem.scopes = conflict.scopes
      existingItem.resolution = conflict.resolution
      continue
    }
    const commandEntries = conflict.resolution.suggestedCommands.flatMap((command) => {
      const parsed = /--scope (\S+) --action (\S+) --id (\S+)/.exec(command)
      if (!parsed) return []
      const [, , action, id] = parsed
      if (!localIds.includes(id)) return []
      return [{ id, action, command }]
    })
    const action = commandEntries.length > 0 &&
      commandEntries.every((entry) => entry.action === commandEntries[0].action)
      ? commandEntries[0].action
      : 'inspect'
    const evidence: GovernanceEvidence = {
      reason: conflict.reason,
      conflictKind: conflict.conflictKind,
      scopes: conflict.scopes,
      scopeSpan,
      resolution: conflict.resolution,
      ...(commandEntries.length === 0 ? { review: `nebis conflicts --scope ${scope} --json` } : {}),
    }
    const nextCommand = commandEntries.length === 1 && localIds.length === 1
      ? commandEntries[0].command
      : undefined
    governance.items.push({
      kind: 'conflict',
      ids: localIds,
      action,
      evidence,
      conflictKind: conflict.conflictKind,
      scopes: conflict.scopes,
      scopeSpan,
      resolution: conflict.resolution,
      ...(nextCommand ? { nextCommand } : {}),
      ...(commandEntries.length > 1 || (commandEntries.length === 1 && !nextCommand)
        ? { commands: commandEntries }
        : {}),
    })
  }
}

function priorityItems(
  scope: string,
  days: number,
  issues: ReviewIssue[],
  versions: ReviewVersion[],
  workflows: WorkflowFlow[],
  retireSuggestions: RetireSuggestion[] = [],
  governance: ReturnType<typeof governanceReview> | null = null,
) {
  const coveredIds = new Set<string>()
  const decayItems: PriorityItem[] = []
  for (const v of versions) {
    const codes = v.decay?.reasonCodes ?? []
    if (!codes.length || !v.decay?.nextCommand) continue
    coveredIds.add(v.knowledgeId)
    const action = codes.includes('expired') ? 'review-expiry'
      : codes.includes('post-read-failing') ? 'review-draft'
        : codes.includes('conflicting') ? 'review-quality'
          : codes.includes('scope-mismatch') ? 'review-scope'
            : codes.includes('unused-stale') ? 'suggest-retire'
              : 'review-expiry'
    const why = codes.includes('expired') ? guidance.expired[1]
      : codes.includes('unused-stale') ? 'Long-inactive with zero recalls in the window; consider pausing or retiring.'
        : `Knowledge decay signals: ${codes.join(', ')}.`
    decayItems.push({
      kind: 'decay',
      id: v.knowledgeId,
      action,
      why,
      evidence: { reasonCodes: codes, scopeWarnings: v.decay.scopeWarnings, recommendedAction: v.decay.recommendedAction },
      command: v.decay.nextCommand,
      nextCommand: v.decay.nextCommand,
      recommendedAction: v.decay.recommendedAction,
      reasonCodes: codes,
      _rank: DECAY_ORDER.indexOf(codes[0]),
    })
  }
  decayItems.sort((a, b) => (a._rank ?? 0) - (b._rank ?? 0) || a.id.localeCompare(b.id))
  for (const item of decayItems) delete item._rank

  const items: PriorityItem[] = []
  for (const item of governance?.items ?? []) {
    if (item.kind !== 'duplicate' || item.action !== 'merge' || !item.nextCommand) continue
    if (!item.ids.every((id) => id.startsWith('memory:'))) continue
    if (item.ids.some((id) => coveredIds.has(id))) continue
    for (const id of item.ids) coveredIds.add(id)
    items.push({
      kind: 'duplicate',
      id: item.ids.join(' + '),
      action: 'merge-duplicate',
      why: item.evidence?.reason === 'similar-claim'
        ? 'Similar active knowledge versions may duplicate each other; compare both before merging.'
        : 'Identical active knowledge versions; merge them into one reviewed version.',
      evidence: {
        ids: item.ids,
        reason: item.evidence?.reason ?? 'duplicate',
        ...(item.evidence?.similarity === undefined ? {} : { similarity: item.evidence.similarity }),
      },
      command: item.nextCommand,
      nextCommand: item.nextCommand,
      recommendedAction: 'merge',
      reasonCodes: [],
    })
  }
  for (const f of workflows) {
    if (!f.draft && !f.proposals.some((p) => p.recurrence?.status === 'observed')) continue
    if (coveredIds.has(f.knowledgeId)) continue
    coveredIds.add(f.knowledgeId)
    items.push({ kind: 'skill', id: f.id, action: f.next!, command: f.command!,
      why: f.draft ? 'Review the repeated post-read signal and candidate checks.' : 'A cited signal recurred after merge.',
      evidence: { knowledgeId: f.knowledgeId, fingerprint: f.fingerprint, proposals: f.proposals.map((p) => p.id) } })
  }
  for (const v of versions) {
    if (coveredIds.has(v.knowledgeId)) continue
    const ranking = (v.ranking ?? []).find((r) => r.reason === 'regressed') ?? (v.ranking ?? []).find((r) => r.reason === 'higher-cost')
    if (v.action === 'check-recurrence') {
      coveredIds.add(v.knowledgeId)
      items.push({ kind: 'adoption', id: v.knowledgeId, action: v.action,
        why: 'A signal recurred after verified adoption.', evidence: v.adoption, command: `nebis knowledge --scope ${scope} --days ${days}` })
    } else if (ranking && ['review-quality', 'review-cost'].includes(v.action as string)) {
      coveredIds.add(v.knowledgeId)
      items.push({ kind: 'ranking', id: v.knowledgeId, action: v.action!, evidence: ranking,
        why: 'Review the paired task evidence before changing this version.',
        command: `nebis knowledge --scope ${scope} --days ${days}` })
    }
  }
  for (const s of retireSuggestions) {
    if (coveredIds.has(s.knowledgeId)) continue
    coveredIds.add(s.knowledgeId)
    items.push({
      kind: 'retire',
      id: s.knowledgeId,
      action: 'suggest-retire',
      why: s.reason === 'recalled-still-recurring'
        ? `Recalled ${s.exposures} times and the same failure fingerprint recurred (${s.recurrences}); consider retiring or rewriting.`
        : 'Long-inactive with zero recalls in the window; consider retiring.',
      evidence: { reason: s.reason, exposures: s.exposures, reads: s.reads, recurrences: s.recurrences,
        ...(s.recurrenceStatus ? { recurrenceStatus: s.recurrenceStatus } : {}), staleReasons: s.staleReasons },
      command: s.command,
      nextCommand: null,
      recommendedAction: s.recommendedAction ?? null,
      reasonCodes: s.reasonCodes ?? [],
    })
  }
  for (const i of issues) {
    if (['expired', 'post-read-failure'].includes(i.diagnosis)) continue
    items.push({ kind: 'gap', id: i.fingerprint, action: i.action, why: i.why,
      evidence: { sessions: i.sessions, matchedSessions: i.matchedSessions, knowledgeId: i.knowledgeId },
      command: `nebis gaps --show ${i.fingerprint} --scope ${scope} --days ${days}` })
  }
  const order = ['review-quality', 'merge-duplicate', 'check-recurrence', 'review-expiry', 'suggest-retire', 'inspect-blocker', 'review-proposal', 'inspect-replay',
    'prepare-replay', 'review-decision', 'review-cost', 'check-recall', 'review-description', 'draft-knowledge', 'check-coverage']
  const sorted = items.sort((a, b) => order.indexOf(a.action) - order.indexOf(b.action))
  const merged = [...decayItems, ...sorted]
  return { items: merged.slice(0, 3), total: merged.length }
}

export function buildKnowledgeReview(scope: string, cwd: string, { days = 30, now = Date.now() }: { days?: number; now?: number } = {}) {
  const snapshot = readRecurrenceSnapshot(scope, cwd)
  const { rows } = snapshot
  const groups = new Map<string, TaskGroup>()
  const measured = buildTasks(scope, cwd, { days, now, rows, onTask: (task, group) => groups.set(task.id, group) })
  const gaps = buildGaps(scope, cwd, { days, now, limit: Infinity })
  const patterns = buildPatterns(scope, cwd, { days, now })
  const improve = buildImprove(scope, cwd, { days, now, draft: true })
  const effects = buildEffects(scope, cwd, { days, now, rows })
  const stale = buildStale(scope, cwd, { days, now })
  const warnings = new Set<string>([...measured.warnings, ...gaps.warnings, ...patterns.warnings, ...effects.warnings, ...stale.warnings])
  if (snapshot.queueIncomplete || snapshot.history.incomplete) warnings.add('Incomplete host or proposal history.')
  const observed = observations(scope, cwd, rows, groups, time(gaps.window.start), now, warnings)
  const current = inventory(scope, cwd, now, snapshot.history, observed, warnings)
  const issues: ReviewIssue[] = []
  for (const group of gaps.groups) {
    const samples = [...(observed.occurrences.get(group.hash)?.values() ?? [])]
    if (samples.length < 2) continue
    const pattern = patterns.groups.find((p) => p.fingerprints.includes(group.hash))
    const { hash: fingerprint, signal, firstSeen, lastSeen, proposals } = group
    issues.push({ fingerprint, signal, firstSeen, lastSeen, sessions: samples.length, proposals,
      pattern: pattern ? { hash: pattern.hash, category: pattern.category, variants: pattern.variants } : null,
      ...diagnose(group, samples, current, improve.suggestions, !warnings.size) })
  }
  const drafts = improve.suggestions.filter((s) => issues.some((i) => i.fingerprint === s.fingerprint &&
    i.candidates.some((m) => m.diagnosis === 'post-read-failure' && m.knowledgeId === skillId(s.skill, s.version))))
  const measuredVersions = versionMetrics(scope, cwd, now, current, observed, measured, groups, effects, stale, drafts, warnings)
  const governance = governanceReview(scope, cwd, { current, versions: measuredVersions, tasks: measured.tasks, groups, warnings, now, days })
  mergeCrossScopeConflicts(scope, cwd, current, governance, warnings)
  let health: ReturnType<typeof buildHealth> | null = null
  try { health = buildHealth(scope, cwd, { days, now }) }
  catch { warnings.add('Unable to verify skill health.') }
  const config = loadConfig(cwd)
  const versions = buildDecay({ scope, cwd, now, days, versions: measuredVersions, current, issues, governance, health, config, warnings })
  const decayCommands = new Map(versions.map((version) => [version.knowledgeId, version.decay?.nextCommand ?? null]))
  const knowledgeStates = new Map(versions.map((version) => [version.knowledgeId, version.knowledgeState?.state ?? null]))
  const staleById = new Map(stale.items.map((item) => [item.knowledgeId, item]))
  const staleReasonsByVersion = new Map(versions.map((version) => [version.knowledgeId, version.staleReasons ?? []]))
  for (const item of governance.items) {
    item.knowledgeStates = Object.fromEntries(item.ids.map((id) => [id, knowledgeStates.get(id) ?? null]))
    const focus = item.ids.length === 1 ? item.ids[0] : null
    const staleItem = focus ? staleById.get(focus) : undefined
    if (item.kind === 'expired' && item.ids.length === 1) {
      const command = decayCommands.get(item.ids[0])
      if (command) item.nextCommand = command
      if (staleItem) {
        item.freshnessState = staleItem.freshnessState
        item.recommendedAction = staleItem.recommendedAction
      }
    } else if (item.kind === 'stale' && focus) {
      const reasons = staleItem?.reasons ?? staleReasonsByVersion.get(focus) ?? []
      if (focus.startsWith('memory:')) {
        let action = 'revise'
        let reason = 'stale'
        let extra = ' --text="<revised-body>"'
        if (reasons.includes('applicability-path-missing')) {
          action = 'archive'
          reason = 'applicability-path-missing'
          extra = ''
        } else if (reasons.includes('inactive')) {
          action = 'pause'
          reason = 'inactive'
          extra = ` --reason-codes 'unused-stale'`
        }
        const primaryReason = reasons.includes('applicability-path-missing')
          ? 'applicability-path-missing'
          : reasons.includes('inactive') ? 'inactive' : reasons[0] ?? 'stale'
        item.action = action
        item.nextCommand = `nebis knowledge govern --scope ${scope} --action ${action} --id ${focus} --reason "${reason}"${extra} --json`
        item.recommendedAction = action
        item.freshnessState = staleItem?.freshnessState ?? null
        item.evidence = {
          ...(item.evidence ?? {}),
          reason: primaryReason,
          staleReasons: reasons,
          freshnessState: staleItem?.freshnessState ?? null,
          recommendedAction: staleItem?.recommendedAction ?? action,
        }
      } else if (staleItem) {
        item.freshnessState = staleItem.freshnessState
        item.recommendedAction = staleItem.recommendedAction
      }
    } else if (item.kind === 'conflict' && item.action === 'revise') {
      const memoryIds = item.ids.filter((id) => id.startsWith('memory:'))
      const commands = memoryIds.map((id) => ({ id, action: 'revise', command: decayCommands.get(id) }))
        .filter((entry): entry is { id: string; action: string; command: string } => typeof entry.command === 'string' && entry.command !== '')
      if (commands.length === 1 && item.ids.length === 1) item.nextCommand = commands[0].command
      else if (commands.length) item.commands = commands
    }
  }
  const flows = workflows(scope, cwd, snapshot, observed, issues, drafts, days, now, warnings)
  const retireSuggestions = buildRetireSuggestions(scope, days, versions, { cwd, now, snapshot, current })
  const priority = priorityItems(scope, days, issues, versions, flows, retireSuggestions, governance)
  return { scope, window: gaps.window, issues, versions, workflows: flows, retireSuggestions, priority: priority.items,
    priorityTotal: priority.total, truncated: priority.total > priority.items.length, governance, warnings: [...warnings],
    note: 'Read-only review. Associations do not establish causation. Task totals exclude mixed versions. Draft links use shared evidence and base hashes. A bound replay is not approval.' }
}

export const knowledgeActionsZh: Record<string, string> = { 'review-expiry': '核实有效期', 'review-scope': '核查适用范围', 'suggest-retire': '建议下线长期无效规则', 'review-quality': '核查质量退化', 'merge-duplicate': '合并重复知识', 'check-recurrence': '复查复发情况',
  'review-cost': '核查成本上升', 'review-draft': '复核改进草稿', 'check-coverage': '补充观测证据', 'review-description': '检查技能描述和读取记录',
  'keep-monitoring': '继续观察', 'verify-version': '确认历史版本', 'collect-more-data': '补充独立样本', 'check-recall': '核查召回条件',
  'draft-knowledge': '核实问题并起草知识', 'inspect-blocker': '核实阻塞原因', 'review-proposal': '人工审阅提案', 'review-decision': '复核处理结果',
  'prepare-replay': '查看回放示例，人工检查任务卡和脚本', 'inspect-replay': '核对候选正文和回放结果再准备提案' }

export async function cmdKnowledgeReview(flags: CliFlags, args: string[], cwd: string) {
  if (args.length || Object.entries(flags).some(([k, v]) => v !== false && v !== undefined && !['json', 'scope', 'locale', 'days'].includes(k)) ||
      (flags.scope !== undefined && !['project', 'user'].includes(flags.scope))) {
    die('knowledge is read-only and accepts --scope project|user, --days, --locale and --json', 2)
  }
  const scope = resolvedScope(flags, cwd)
  const days = Number(flags.days ?? 30)
  assertDays(days, 'knowledge')
  const zh = resolveLocale(flags.locale) === 'zh'
  let result: ReturnType<typeof buildKnowledgeReview>
  try { result = buildKnowledgeReview(scope, cwd, { days }) }
  catch { die(zh ? '无法读取知识复核数据，请检查本地存储。' : 'Cannot read knowledge review data. Check local history.', 2) }
  if (flags.json) return out(result, true)
  const label = (action: string) => zh ? knowledgeActionsZh[action] ?? action : action
  const lines = [zh ? `知识复核（${scope === 'project' ? '项目库' : '个人库'}，近 ${days} 天）` : `Knowledge review (${scope}, last ${days}d)`]
  const first = result.governance.first
  if (first) lines.push(`${zh ? '优先复核' : 'Review first'} · ${first.kind} · ${first.action} · ${first.ids.join(' + ')}`)
  for (const item of result.priority) lines.push(`- ${label(item.action)}  ${item.command}`)
  const maintenance = result.governance.items.filter((item) => ['duplicate', 'conflict', 'expired', 'stale'].includes(item.kind))
  if (maintenance.length) {
    lines.push(zh ? `维护建议（${maintenance.length} 条，先预览再确认）` : `Maintenance suggestions (${maintenance.length}; preview before confirming)`)
    for (const item of maintenance) {
      if (item.nextCommand) lines.push(`- ${item.kind} · ${item.action} · ${item.ids.join(' + ')}  ${item.nextCommand}`)
      else if (item.commands?.length) for (const entry of item.commands) lines.push(`- ${item.kind} · ${item.action} · ${entry.id}  ${entry.command}`)
      else lines.push(`- ${item.kind} · ${item.action} · ${item.ids.join(' + ')}`)
    }
  }
  for (const i of result.issues) lines.push(`${i.fingerprint}  ${i.signal}  ${i.sessions} ${zh ? '个会话' : 'sessions'}  ${guidance[i.diagnosis][zh ? 2 : 1]}`)
  for (const v of result.versions) {
    const { tasks, adoption } = v
    const basis = zh ? (({ estimate: '估算价', scenario: '情景价' } as Record<string, string>)[tasks.basis ?? ''] ?? '价格依据未知') : tasks.basis
    lines.push(`${v.knowledgeId}  ${label(v.action as string)}  ${zh ? '注入' : 'exposed'} ${v.effects?.sessions ?? 0}  ${zh ? '读取' : 'read'} ${v.readSessions}  ` +
      `${zh ? '凭证采用' : 'adopted'} ${adoption?.adopted ?? '—'}  ${zh ? '验收通过' : 'accepted'} ${tasks.acceptance.accepted}/${tasks.acceptance.known}  ` +
      `${zh ? '复发率' : 'recurrence'} ${adoption?.recurrenceRate ?? '—'}  ${basis} ${tasks.currency ?? ''} ${tasks.amount ?? '—'}  ` +
      `${v.knowledgeState!.state}/${v.knowledgeState!.verification!.level}${v.knowledgeState!.verification!.verified ? ' (verified)' : ''}`)
    for (const r of v.ranking!) lines.push(`  ${r.taskType ?? 'global'}  ${r.reason}  ${r.tasks} ${zh ? '个独立任务' : 'independent tasks'}  ×${r.factor}`)
  }
  for (const f of result.workflows) {
    lines.push(`${f.knowledgeId}  ${f.fingerprint}  ${label(f.next!)}  ${f.command}`)
    if (f.draft) lines.push(`  nebis improve --skill ${f.draft.skill} --draft --scope ${scope} --days ${days}`)
    for (const p of f.proposals) lines.push(`  ${p.id}  ${p.bucket}  ${p.replay.runId ?? '—'}  ${p.replay.status}  ${p.replay.verdict ?? '—'}  ${p.recurrence?.status ?? '—'}`)
  }
  if (result.retireSuggestions.length > 0) {
    lines.push(zh ? `建议下线候选（${result.retireSuggestions.length} 条）` : `Retire suggestions (${result.retireSuggestions.length})`)
    for (const s of result.retireSuggestions) {
      lines.push(`  ${s.knowledgeId}  ${s.reason}  ${zh ? '召回' : 'exposures'}=${s.exposures}  ${zh ? '读取' : 'reads'}=${s.reads}  ${zh ? '后续复发' : 'recurrences'}=${s.recurrences}`)
    }
  }
  lines.push(...result.warnings, zh ? '只读复核。关联不证明因果，混合版本任务不计入单版本成本。回放哈希匹配仍需经过提案审核。' : result.note)
  out(result, false, lines.join('\n'))
}
