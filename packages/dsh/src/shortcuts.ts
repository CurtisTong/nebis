import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { KernelResult, KernelRunner } from './panel-kernel.js'

const tool = 'deepseek-harness'
const exportArgs = ['export', '--tool', tool]
const generated = ['memory', 'index'] as const
const language = (locale: unknown) => locale === 'zh' ? ['--locale', 'zh'] : locale === 'en' ? ['--locale', 'en'] : []
const strings = (values: unknown): string[] => Array.isArray(values)
  ? (values as unknown[]).filter((item): item is string => typeof item === 'string') : []

/** A shortcut answer: a value on success, or the refusal sentence on failure. */
export type ShortcutResult<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: string; code?: number }

function refuse(message: string, code: unknown = undefined): never {
  throw Object.assign(new Error(message), { code })
}

function checked(result: KernelResult): unknown {
  if (!result?.ok || !result.value) refuse(result?.error || 'Invalid nebis response', result?.code)
  return result.value
}

function shortcut<Args extends unknown[], T>(fn: (...args: Args) => Promise<T>) {
  return async (...args: Args): Promise<ShortcutResult<T>> => {
    try {
      return { ok: true, value: await fn(...args) }
    } catch (err: unknown) {
      const detail = err as { message?: unknown; code?: unknown } | null | undefined
      return { ok: false, error: String(detail?.message ?? err), ...(Number.isInteger(detail?.code) ? { code: detail!.code as number } : {}) }
    }
  }
}

// 插件与内核必须同版：新命令只存在于配套版本，混装时静默降级最容易被当成“没有数据”。
const pluginVersion = (() => {
  try {
    const version = (JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }).version
    return typeof version === 'string' && /^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version) ? version : null
  } catch { return null }
})()

// 无法读取内核版本时不推断不一致，避免把探测失败报成版本问题。
// RFC-0002 起插件与 CLI 独立 SemVer：0.6.3 的 CLI 配 0.6.2 的插件是正常的，
// 不能再按“必须同版”报错。只有 CLI 比插件旧（可能缺少插件依赖的命令）才提示。
function parseSemver(value: unknown): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(typeof value === 'string' ? value : '')
  return match ? match.slice(1, 4).map(Number) : null
}

function isOlder(kernel: number[], plugin: number[]) {
  for (let i = 0; i < 3; i += 1) {
    if (kernel[i] !== plugin[i]) return kernel[i] < plugin[i]
  }
  return false
}

function compatibility(kernel: unknown) {
  const known = typeof kernel === 'string' && /^\d+\.\d+\.\d+(?:[-+].*)?$/.test(kernel)
  const current = known ? parseSemver(kernel) : null
  const expected = parseSemver(pluginVersion)
  return {
    pluginVersion,
    kernelVersion: known ? kernel : null,
    versionMismatch: Boolean(current && expected && isOlder(current, expected)),
  }
}

function validText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && value.trim() !== '' &&
    !value.trimStart().startsWith('-') && !/[\u0000-\u001f\u007f]/.test(value)
}

interface ExportTarget {
  id?: unknown
  root?: unknown
}

interface ExportPlan {
  target?: unknown
  dest: string
  source: string
  skill: string
  action: string
  reason?: unknown
  note?: unknown
  applied?: unknown
}

interface GeneratedInfo {
  entries?: unknown
  wouldWrite?: unknown
  wouldRemove?: unknown
  written?: unknown
  removed?: unknown
}

interface ExportMemory extends GeneratedInfo {
  rendered?: unknown
  dropped?: unknown
  truncated?: unknown
}

interface ExportIndex extends GeneratedInfo {
  names?: string[]
  problems?: Array<{ name: string; detail?: unknown }>
}

interface ExportData {
  scope?: unknown
  dryRun?: unknown
  uninstall?: unknown
  targets?: ExportTarget[]
  plans: ExportPlan[]
  index: ExportIndex
  memory: ExportMemory
}

/** One entry of a DSH export preview or its applied change list. */
export interface ExportChange {
  skill: string
  action: string
  dest: string
  reason: unknown
}

function exportRoot(data: ExportData, scope: string, dryRun: boolean) {
  const target = data.targets?.[0]
  if (data.scope !== scope || data.dryRun !== dryRun || data.uninstall !== false ||
      data.targets?.length !== 1 || target?.id !== tool || !path.isAbsolute(target.root as string) ||
      path.basename(target.root as string) !== 'skills' || path.basename(path.dirname(target.root as string)) !== '.dsh' ||
      !Array.isArray(data.plans) || generated.some((key) => !Number.isInteger(data[key]?.entries))) {
    refuse('Cannot verify the DSH export scope or target')
  }
  for (const plan of data.plans) {
    // 内核清理失效链接时可能省略 target，此时仍须逐项核对目标路径。
    if ((plan.target != null && plan.target !== tool) || path.dirname(plan.dest) !== target.root ||
        path.basename(plan.dest) !== plan.skill || !path.isAbsolute(plan.source)) {
      refuse('Unexpected DSH export path')
    }
  }
  return target!.root as string
}

function digestFile(file: string): string | null {
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile()) refuse(`Expected a regular file at ${file}`)
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function previewExport(data: ExportData, scope: string, root: string, teamRoot: string | null) {
  const store = path.resolve(root, '..', '..', '.nebis')
  const links = [...data.plans]
  const changes: ExportChange[] = []
  const conflicts: ExportChange[] = []
  const files = new Set([path.join(store, 'memory.jsonl')])
  const skillFile = (dir: string, name: string) => path.join(dir, 'skills', name, 'SKILL.md')
  for (const name of data.index.names ?? []) {
    const local = skillFile(store, name)
    files.add(teamRoot && !fs.existsSync(local) ? skillFile(teamRoot, name) : local)
  }
  for (const problem of data.index.problems ?? []) {
    conflicts.push({ skill: problem.name, action: 'error', dest: skillFile(store, problem.name), reason: problem.detail })
  }

  // 预演按现有目录列链接，实际写入先生成或删除两个技能，再规划链接。
  for (const key of generated) {
    const info = data[key]
    const skill = `nebis-${key}`
    const file = skillFile(store, skill)
    const source = path.dirname(file)
    const dest = path.join(root, skill)
    const exists = fs.existsSync(file)
    files.add(file)
    const remove = info.wouldRemove || (info.entries === 0 && exists)
    if (!remove && !info.wouldWrite) continue
    // 删除生成技能会一并删除目录，不能连带删除用户放在里面的其他文件。
    const dir = fs.lstatSync(source, { throwIfNoEntry: false })
    if (dir && (!dir.isDirectory() || (remove && fs.readdirSync(source).some((name) => name !== 'SKILL.md')))) {
      conflicts.push({ skill, action: 'conflict', dest: source, reason: 'Generated skill directory contains unmanaged content' })
      continue
    }
    const action = remove ? 'remove' : exists ? 'update' : 'create'
    changes.push({ skill, action, dest: file, reason: null })
    const index = links.findIndex((plan) => plan.skill === skill)
    const current = links[index]
    if (current && ['conflict', 'error'].includes(current.action)) continue
    if (remove) {
      if (current?.action === 'create') links.splice(index, 1)
      if (current?.action === 'unchanged') links[index] = { ...current, action: 'remove' }
    } else if (!current || current.action === 'remove') {
      const stat = fs.lstatSync(dest, { throwIfNoEntry: false })
      if (!stat) links.push({ skill, action: 'create', dest, source })
      else if (current?.source === source && stat.isSymbolicLink()) links.splice(index, 1)
      else conflicts.push({ skill, action: 'conflict', dest, reason: 'Existing path blocks the generated skill' })
    }
  }
  for (const { skill, action, dest, source, reason, note } of links) {
    files.add(path.join(source, 'SKILL.md'))
    if (action === 'unchanged') continue
    const item = { skill, action, dest, reason: reason ?? note ?? null }
    if (action === 'create' || action === 'remove') changes.push(item)
    else conflicts.push(item)
  }
  const { entries, rendered = entries, dropped = 0, truncated = 0 } = data.memory
  const value = { scope, tool, changes, conflicts, memory: { entries, rendered, dropped, truncated } }
  // 数量相同也可能换了正文。只保存摘要，不把记忆内容交给页面。
  const contents = [...files].map((file) => [file, digestFile(file)])
  const fingerprint = createHash('sha256').update(JSON.stringify([data, value, contents])).digest('hex')
  return { value, fingerprint }
}

function verifyWrite(data: ExportData, scope: string, changes: ExportChange[]) {
  const root = exportRoot(data, scope, false)
  const actual: string[][] = []
  for (const { action, dest, applied } of data.plans) {
    if (action === 'unchanged') continue
    if (!['create', 'remove'].includes(action) || applied !== true) refuse('DSH link was not applied')
    actual.push([dest, action])
  }
  for (const key of generated) {
    const info = data[key]
    const file = path.resolve(root, '..', '..', '.nebis', 'skills', `nebis-${key}`, 'SKILL.md')
    if (info.written) actual.push([file, 'write'])
    if (info.removed) actual.push([file, 'remove'])
  }
  const expected = changes.map(({ dest, action }) => [dest,
    path.dirname(dest) !== root && action !== 'remove' ? 'write' : action])
  if (JSON.stringify(actual.sort()) !== JSON.stringify(expected.sort())) refuse('DSH export differed from the preview')
}

const taskIdPattern = /^[a-f0-9]{24}$/
const reviewPattern = /^[a-f0-9]{64}$/
const matches = (pattern: RegExp, value: unknown): value is string => typeof value === 'string' && pattern.test(value)
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
const currency = (value: unknown): string | null => matches(/^[A-Z]{3}$/, value) ? value : null
const timestamp = (value: unknown): string | null => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null

// 只传可辨认的任务元数据。提示词、目录、测试文件、会话名和原始记录留在内核。
function taskSummary(row: unknown) {
  const r = row as { taskId?: unknown; startedAt?: unknown; endedAt?: unknown; tool?: unknown; type?: unknown; corrected?: unknown; accepted?: unknown; testResult?: { status?: unknown } | null } | null | undefined
  if (!r || !matches(taskIdPattern, r.taskId)) refuse('Invalid task id')
  const status = r.testResult?.status
  return {
    taskId: r.taskId, startedAt: timestamp(r.startedAt), endedAt: timestamp(r.endedAt),
    tool: matches(/^(?:deepseek-harness|opencode|claude-code|codex|cursor|zcode|custom-[a-f0-9]{24})$/, r.tool) ? r.tool : null,
    type: typeof r.type === 'string' && ['simple-qa', 'complex-dev', 'bugfix', 'review', 'test', 'default'].includes(r.type) ? r.type : null,
    corrected: r.corrected === true, accepted: typeof r.accepted === 'boolean' ? r.accepted : null,
    test: typeof status === 'string' && ['passed', 'failed'].includes(status) ? status : null,
  }
}

interface VersionRow {
  knowledgeId?: unknown
  state?: unknown
  action?: unknown
  tasks?: {
    count?: unknown; mixed?: unknown; failed?: unknown; corrected?: unknown; tokens?: unknown
    humanMinutes?: unknown; maintenanceMinutes?: unknown; currency?: unknown; amount?: unknown; basis?: unknown
    acceptance?: { accepted?: unknown; known?: unknown } | null
    rows?: unknown
  } | null
  effects?: { tasks?: unknown; readTasks?: unknown; unattributedExposures?: unknown; sessions?: unknown } | null
  adoption?: { adopted?: unknown; recurringSessions?: unknown; followUpSessions?: unknown } | null
  readSessions?: unknown
}

function versionSummary(row: unknown) {
  const r = row as VersionRow
  const { knowledgeId, state, action, tasks, effects, adoption } = r
  if (!matches(/^(?:memory:[a-zA-Z0-9][\w-]{0,63}|skill:[a-z0-9][a-z0-9-]{0,63})@[a-f0-9]{12}$/, knowledgeId)) refuse('Invalid knowledge id')
  const basis = tasks?.basis
  return {
    knowledgeId, state: typeof state === 'string' && ['active', 'expired'].includes(state) ? state : 'unverified',
    action: matches(/^[a-z-]{1,40}$/, action) ? action : null,
    exposedTasks: number(effects?.tasks), assignedReads: number(effects?.readTasks),
    unattributed: number(effects?.unattributedExposures),
    exposed: number(effects?.sessions), read: number(r.readSessions), adopted: number(adoption?.adopted),
    recurring: number(adoption?.recurringSessions), followed: number(adoption?.followUpSessions),
    count: number(tasks?.count), mixed: number(tasks?.mixed), accepted: number(tasks?.acceptance?.accepted),
    known: number(tasks?.acceptance?.known), failed: number(tasks?.failed), corrected: number(tasks?.corrected),
    tokens: number(tasks?.tokens), humanMinutes: number(tasks?.humanMinutes), maintenanceMinutes: number(tasks?.maintenanceMinutes),
    currency: currency(tasks?.currency), amount: number(tasks?.amount),
    basis: typeof basis === 'string' && ['estimate', 'scenario'].includes(basis) ? basis : null,
    rows: Array.isArray(tasks?.rows) ? (tasks.rows as unknown[]).slice(0, 10).map(taskSummary) : null,
  }
}

/** Options for the shortcut table the panel calls. */
export interface ShortcutOptions {
  run: KernelRunner
  scope: string
  runFeedback?: KernelRunner
  taskProject?: string | null
  readReceipt?: () => unknown
  now?: () => number
}

interface CorrectionDecision {
  id?: unknown
  reviewToken?: unknown
  [key: string]: unknown
}

interface GovernanceDecision {
  action?: unknown
  ids?: unknown
  reviewToken?: unknown
  [key: string]: unknown
}

interface CorrectionPreviewResponse {
  scope?: unknown
  written?: unknown
  decision?: { id?: unknown } | null
  reviewToken?: unknown
  next?: unknown
  claim?: unknown
}

interface CorrectionWriteResponse {
  scope?: unknown
  written?: unknown
  reviewToken?: unknown
  proposalId?: unknown
  next?: unknown
}

interface SourceRow {
  id?: unknown
  text?: unknown
}

interface KnowledgeInspectResponse {
  scope?: unknown
  written?: unknown
  sources?: unknown
}

interface GovernancePreviewResponse {
  scope?: unknown
  action?: unknown
  written?: unknown
  ids?: unknown
  reviewToken?: unknown
  next?: unknown
  risk?: unknown
  after?: Array<{ id?: unknown; text?: unknown }> | null
}

interface GovernanceWriteResponse {
  scope?: unknown
  action?: unknown
  written?: unknown
  ids?: unknown
  next?: unknown
  proposalId?: unknown
}

interface GovernanceItem {
  kind?: unknown
  ids?: unknown
  action?: unknown
  evidence?: { tool?: unknown; sessions?: unknown } | null
}

interface PolicyRow {
  id?: unknown
  action?: unknown
  at?: unknown
}

interface HistoryRow {
  id?: unknown
  action?: unknown
  at?: unknown
  canRestore?: unknown
}

interface KnowledgeResponse {
  scope?: unknown
  versions?: unknown
  warnings?: unknown[] | null
  governance?: { items?: unknown; policies?: unknown; history?: unknown } | null
}

interface StatusResponse {
  counters?: Record<string, { n?: unknown }> | null
  counter?: { n?: unknown } | null
  config?: { N_TASKS?: unknown } | null
  reflectionDue?: unknown
  batch?: { id?: unknown } | null
  learnableInWindow?: unknown
  version?: unknown
  team?: { root?: unknown } | null
}

interface TodayAction {
  action?: unknown
  command?: unknown
  count?: unknown
}

interface TodayResponse {
  scope?: unknown
  warnings?: unknown
  corrections?: unknown
  proposals?: unknown
  actions?: TodayAction[] | null
}

interface DoctorAdapter {
  id?: unknown
  status?: unknown
  verdict?: unknown
  recorded?: unknown
  lastSeen?: unknown
  packageVersion?: unknown
  note?: unknown
  gaps?: unknown[] | null
}

interface DoctorResponse {
  adapters?: DoctorAdapter[] | null
  kernel?: { pathWarning?: unknown } | null
}

interface RecallHit {
  kind?: unknown
  id?: unknown
  scope?: unknown
  text?: unknown
  score?: unknown
}

interface RecallResponse {
  hits: RecallHit[]
  warnings?: unknown
}

interface TraceResponse {
  storeScope?: unknown
  bucket?: unknown
  proposal?: { id?: unknown; status?: unknown; scope?: unknown; action?: unknown; memoryId?: unknown } | null
  merge?: { kind?: unknown; id?: unknown; present?: unknown; status?: unknown; supersedes?: unknown } | null
}

interface RollbackResponse {
  id?: unknown
  rolledBack?: unknown
}

/** Options for one export preview. */
export interface PreviewOptions {
  issueToken?: boolean
}

export function createShortcuts({ run, scope, runFeedback = run, taskProject = null, readReceipt = () => null, now = Date.now }: ShortcutOptions) {
  const confirmations = new Map<string, { fingerprint: string; expires: number }>()
  const decisions = new Map<string, { decision: CorrectionDecision; expires: number }>()
  const governance = new Map<string, { decision: GovernanceDecision; expires: number }>()
  const call = async (args: string[]): Promise<unknown> => checked(await run(args))

  async function plan() {
    const result = await run([...exportArgs])
    // 冲突会让内核以 5 退出，但仍有完整的预演可供展示。
    const data = (result?.code === 5 && result.value ? result.value : checked(result)) as ExportData
    const root = exportRoot(data, scope, true)
    const teamRoot = scope === 'project' && data.index.names?.length
      ? ((await call(['status']) as StatusResponse).team?.root as string | null)
      : null
    const preview = previewExport(data, scope, root, teamRoot)
    if (result.code && !preview.value.conflicts.length) refuse('DSH export preview failed', result.code)
    return preview
  }

  return {
    receipt() {
      return readReceipt()
    },

    corrections: shortcut(async () => {
      const data = checked(await runFeedback(['corrections'])) as { scope?: unknown; project?: unknown; candidates?: unknown; rules?: unknown }
      if (data.scope !== scope || !matches(taskIdPattern, data.project) || !Array.isArray(data.candidates) ||
          !Array.isArray(data.rules)) refuse('Cannot verify correction scope')
      return { ...data, taskProject }
    }),

    correctionPreview: shortcut(async (decision: unknown) => {
      const d = decision as CorrectionDecision | null | undefined
      if (!d || typeof d !== 'object' || d.reviewToken !== undefined) refuse('Invalid decision')
      const preview = checked(await runFeedback(['corrections', 'review'], d)) as CorrectionPreviewResponse
      if (preview.scope !== scope || preview.written !== false || preview.decision?.id !== d.id ||
          !matches(reviewPattern, preview.reviewToken)) refuse('Cannot verify correction')
      const token = randomUUID()
      if (decisions.size >= 32) decisions.delete(decisions.keys().next().value as string)
      decisions.set(token, { decision: { ...d, reviewToken: preview.reviewToken }, expires: now() + 300000 })
      return { scope, taskProject, token, decision: preview.decision, next: preview.next, claim: preview.claim }
    }),

    correctionConfirm: shortcut(async (token: unknown) => {
      const key = token as string
      const pending = decisions.get(key)
      decisions.delete(key)
      if (!pending || pending.expires <= now()) refuse('Refresh the correction')
      const saved = checked(await runFeedback(['corrections', 'review', '--write'], pending.decision)) as CorrectionWriteResponse
      if (saved.scope !== scope || saved.written !== true || saved.reviewToken !== pending.decision.reviewToken) refuse('Cannot verify decision')
      return { scope, taskProject, proposalId: saved.proposalId, next: saved.next }
    }),

    governInspect: shortcut(async (ids: unknown) => {
      const data = checked(await runFeedback(['knowledge', 'inspect'], { ids })) as KnowledgeInspectResponse
      if (data.scope !== scope || data.written !== false || !Array.isArray(data.sources) ||
          data.sources.length !== (ids as unknown[] | null | undefined)?.length ||
          (data.sources as SourceRow[]).some((row, i) => row.id !== (ids as unknown[])[i] || typeof row.text !== 'string')) {
        refuse('Cannot verify knowledge versions')
      }
      return { scope, taskProject, sources: (data.sources as SourceRow[]).map(({ id, text }) => ({ id, text })) }
    }),

    governPreview: shortcut(async (decision: unknown) => {
      const d = decision as GovernanceDecision | null | undefined
      if (!d || d.reviewToken !== undefined || !Array.isArray(d.ids)) refuse('Invalid decision')
      const preview = checked(await runFeedback(['knowledge', 'govern'], d)) as GovernancePreviewResponse
      if (preview.scope !== scope || preview.action !== d.action || preview.written !== false ||
          JSON.stringify(preview.ids) !== JSON.stringify(d.ids)) {
        refuse('Cannot verify governance preview')
      }
      const token = randomUUID()
      if (preview.reviewToken === null && preview.next) return { scope, taskProject, decision: d, next: preview.next, token: null }
      if (!matches(reviewPattern, preview.reviewToken)) refuse('Missing governance token')
      if (governance.size >= 32) governance.delete(governance.keys().next().value as string)
      governance.set(token, { decision: { ...d, reviewToken: preview.reviewToken }, expires: now() + 300000 })
      return { scope, taskProject, token, decision: d, next: preview.next ?? null, risk: preview.risk ?? null,
        restored: d.action === 'restore' ? preview.after?.map(({ id, text }) => ({ id, text })) : null }
    }),

    governConfirm: shortcut(async (token: unknown) => {
      const key = token as string
      const pending = governance.get(key)
      governance.delete(key)
      if (!pending || pending.expires <= now()) refuse('Refresh knowledge')
      const { decision } = pending
      const saved = checked(await runFeedback(['knowledge', 'govern', '--write'], decision)) as GovernanceWriteResponse
      if (saved.scope !== scope || saved.action !== decision.action || saved.written !== true ||
          JSON.stringify(saved.ids) !== JSON.stringify(decision.ids)) refuse('Cannot verify knowledge change')
      return { scope, taskProject, action: saved.action, ids: saved.ids, next: saved.next ?? null, proposalId: saved.proposalId ?? null }
    }),

    knowledge: shortcut(async () => {
      const data = checked(await runFeedback(['knowledge', '--days', '30'])) as KnowledgeResponse
      if (data.scope !== scope || !Array.isArray(data.versions)) refuse('Cannot verify knowledge scope')
      const { items = [], policies = [], history = [] } = data.governance ?? {}
      return { scope, taskProject, versions: (data.versions as unknown[]).map(versionSummary), incomplete: !!data.warnings?.length,
        governance: data.governance ? {
          items: (items as GovernanceItem[]).map(({ kind, ids, action, evidence }) => ({ kind, ids, action, tool: evidence?.tool, sessions: number(evidence?.sessions) })),
          policies: (policies as PolicyRow[]).map(({ id, action, at }) => ({ id, action, at })),
          history: (history as HistoryRow[]).map(({ id, action, at, canRestore }) => ({ id, action, at, canRestore })),
        } : null }
    }),

    today: shortcut(async (locale: unknown) => {
      const flags = language(locale)
      // 仅在目录与报告目录不同时单独查询重复纠正，读取失败不能借用另一目录的计数。
      const separate = scope === 'user' && runFeedback !== run
      const [status, result, directoryReview] = await Promise.all([
        call(['status', ...flags]),
        run(['today', ...flags]),
        separate ? runFeedback(['corrections']).catch(() => null) : null,
      ])
      const statusRow = status as StatusResponse
      const resultValue = result.value as TodayResponse | null | undefined
      const day = result.ok && resultValue?.scope === scope ? resultValue : null
      const warnings = day ? strings(day.warnings) : [result.error || 'nebis today unavailable']
      const reviewValue = directoryReview?.value as { candidates?: unknown[] } | null | undefined
      return {
        scope, counter: statusRow.counters?.[scope]?.n ?? statusRow.counter?.n ?? null,
        threshold: statusRow.config?.N_TASKS ?? null, due: statusRow.reflectionDue ?? null,
        batch: statusRow.batch?.id ?? null, learnable: statusRow.learnableInWindow ?? null,
        corrections: separate
          ? number(directoryReview?.ok && reviewValue?.candidates?.length)
          : number(day?.corrections ?? day?.actions?.find((item) => item.action === 'review-corrections')?.count),
        taskProject, proposals: day?.proposals ?? null,
        actions: strings(day?.actions?.map((item) => item.command)), warnings, degraded: !day,
        ...compatibility(statusRow.version),
      }
    }),

    doctor: shortcut(async (locale: unknown) => {
      const data = await call(['doctor', ...language(locale)]) as DoctorResponse
      const row = data.adapters?.find((item) => item.id === tool)
      if (!row) refuse('DSH adapter not found in nebis doctor')
      return {
        status: row.status, verdict: row.verdict ?? row.status, recorded: row.recorded ?? 0,
        lastSeen: row.lastSeen ?? null, version: row.packageVersion ?? null,
        warnings: strings([row.note, data.kernel?.pathWarning, ...(row.gaps ?? [])]),
        ...compatibility(row.packageVersion),
      }
    }),

    search: shortcut(async (query: unknown, locale: unknown) => {
      if (!validText(query, 1000)) refuse('Invalid recall query', 2)
      const data = await call(['recall', query.trim(), ...language(locale)]) as RecallResponse
      const hits = data.hits.map(({ kind, id, scope, text, score }) => ({ kind, name: id, scope, text, score }))
      return { hits, warnings: strings(data.warnings) }
    }),

    preview: shortcut(async ({ issueToken = true }: PreviewOptions = {}) => {
      const { value, fingerprint } = await plan()
      let token: string | null = null
      if (issueToken && value.changes.length && !value.conflicts.length) {
        token = randomUUID()
        if (confirmations.size >= 32) confirmations.delete(confirmations.keys().next().value as string)
        confirmations.set(token, { fingerprint, expires: Date.now() + 5 * 60_000 })
      }
      return { ...value, token }
    }),

    apply: shortcut(async (token: unknown, beforeWrite?: () => void) => {
      const key = token as string
      const confirmed = confirmations.get(key)
      confirmations.delete(key)
      if (!confirmed || confirmed.expires <= Date.now()) refuse('Preview the DSH export again', 2)
      const { value, fingerprint } = await plan()
      if (value.conflicts.length || fingerprint !== confirmed.fingerprint) refuse('DSH export changed. Preview again', 3)
      beforeWrite?.()
      const result = await run([...exportArgs, '--write'])
      const written = checked(result)
      if (result.code) refuse('DSH export failed', result.code)
      verifyWrite(written as ExportData, scope, value.changes)
      const after = await plan()
      if (after.value.changes.length || after.value.conflicts.length) refuse('DSH export is incomplete')
      return { scope, tool, applied: value.changes.length, changes: value.changes, memory: value.memory }
    }),

    rollback: shortcut(async (id: unknown, reason: unknown, locale: unknown) => {
      if (typeof id !== 'string' || !/^p-\d{8}-\d{3}$/.test(id) || !validText(reason, 500)) {
        refuse('Invalid proposal id or rollback reason', 2)
      }
      const flags = language(locale)
      const { storeScope, bucket, proposal, merge } = await call(['trace', id, '--kind', 'proposal', ...flags]) as TraceResponse
      if (storeScope !== scope || bucket !== 'merged' || proposal?.id !== id || proposal?.status !== 'merged' ||
          proposal?.scope !== 'memory' || proposal?.action !== 'add' || !proposal?.memoryId ||
          merge?.kind !== 'memory' || merge?.id !== proposal?.memoryId || !merge?.present || merge?.status !== 'merged' || merge?.supersedes) {
        refuse('Only a merged memory addition can be rolled back', 3)
      }
      const result = await call(['proposal', 'rollback', id, '--reason', reason.trim(), ...flags]) as RollbackResponse
      if (result.id !== id || result.rolledBack !== true) refuse('Cannot verify the rollback')
      return { id, rolledBack: true }
    }),
  }
}

/** The shortcut table returned by {@link createShortcuts}. */
export type ShortcutApi = ReturnType<typeof createShortcuts>
