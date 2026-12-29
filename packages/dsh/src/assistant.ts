import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { KernelRunner } from './panel-kernel.js'
import type { Reflector, ReflectOptions } from './reflection.js'
import type { ExportChange, PreviewOptions, ShortcutApi, ShortcutResult } from './shortcuts.js'

type OkResult<T> = { ok: true; value: T }
type FailResult = { ok: false; error: string; code: number }
type Phase = 'idle' | 'reading' | 'analyzing' | 'filing' | 'closing' | 'exporting'

interface RetryReceipt {
  id?: unknown
  attempt?: number
}

interface AutomationRow {
  id?: unknown
  kind?: unknown
  canRollback?: unknown
  claim?: unknown
  reason?: unknown
  memoryId?: unknown
  mode?: unknown
  batchId?: unknown
  attempt?: unknown
  count?: unknown
  at?: string
  [key: string]: unknown
}

interface ReversibleRow extends AutomationRow {
  id: string
  kind: string
  canRollback: boolean
}

interface AutomationState {
  format?: unknown
  mode?: string
  dailyLimit: number
  failureLimit: number
  day: string
  used: number
  failures: number
  error: string | null
  history: AutomationRow[]
  reversible: AutomationRow[]
  handoff: string | null
  needsExport: boolean
  retry: RetryReceipt | null
  pendingExport: boolean
  revision?: string
  authorization?: string
  environment?: string | null
  retryAfter?: number
  submitting?: RetryReceipt | null
  [key: string]: unknown
}

interface BatchInfo {
  id?: unknown
  attempts?: number
}

interface StatusResponse {
  batch?: BatchInfo | null
  activeScope?: unknown
  configErrors?: unknown[] | null
  warnings?: unknown[] | null
  reflectWouldOpen?: unknown
}

interface ReflectResponse {
  due?: unknown
  batch?: BatchInfo | null
  warnings?: unknown[] | null
  records?: unknown
}

interface ReviewResponse {
  proposals?: unknown
  autoMerge?: { merged?: unknown; skipped?: unknown; enabled?: unknown } | null
  closed?: unknown
  id?: unknown
}

interface ReviewRow {
  id?: unknown
  claim?: unknown
}

interface ReceiptRow {
  id?: unknown
  memoryId?: unknown
  reason?: unknown
}

interface ExportPreview {
  scope: string
  tool: string
  changes: ExportChange[]
  conflicts: ExportChange[]
  memory: { entries?: unknown; rendered?: unknown; dropped?: unknown; truncated?: unknown }
  token: string | null
  fingerprint: string
}

interface AnalyzeOptions {
  batch?: unknown
  summaries?: string[]
  automatic?: boolean
  background?: boolean
  signal: AbortSignal
  guard: () => void
}

interface AssistantOptions {
  run: KernelRunner
  scope: string
  shortcuts: ShortcutApi
  stateFile: string | null
  reflector: Reflector | null
  due: () => unknown
  changed: () => void
  now: () => number
  environment?: () => string | null
}

const ok = <T>(value: T): OkResult<T> => ({ ok: true, value })
const fail = (error: string, code: number = 400): FailResult => ({ ok: false, error, code })
const limited = (n: unknown, max: number) => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= max
const dayOf = (time: number) => new Date(time).toLocaleDateString('sv-SE')
const describe = (error: unknown) => {
  const detail = error as { message?: unknown } | null | undefined
  return String(detail?.message ?? error).slice(0, 350)
}
// Transient model/reflection failures back off instead of pausing for manual
// recovery. Consecutive failures reach the limit, then the next attempt waits
// several hours so a broken route cannot burn the daily allowance immediately.
function retryDelay(failures: number, limit: number) {
  if (failures >= limit) return 6 * 60 * 60 * 1000
  return Math.min(30 * 60 * 1000, 60 * 1000 * 2 ** Math.max(0, failures - 1))
}
const reasons = {
  ambiguous: 'Check the batch and proposal receipts before resuming automation.',
  stale: 'The open batch was already read by automation. Reflect or cancel it before resuming automation.',
  export: 'Review DSH export changes',
  storage: 'Check the DSH automation settings and store before resuming.',
} as const
type HandoffKind = keyof typeof reasons

function succeeded(answer: unknown): answer is { ok: true; value: unknown; code?: number | null } {
  const a = answer as { ok?: unknown; code?: unknown } | null | undefined
  return a?.ok === true && (a.code === undefined || a.code === 0)
}
const identified = (id: unknown): id is string => typeof id === 'string' && !!id.trim() && id !== 'unknown'
const reversible = (row: unknown): row is ReversibleRow => {
  const r = row as Partial<ReversibleRow> | null | undefined
  return r?.kind === 'merged' && r.canRollback === true && identified(r.id)
}

function trustedRecords(records: unknown) {
  return Array.isArray(records) && (records as unknown[]).some((row) => {
    const r = row as { source?: unknown; session?: unknown; signals?: unknown } | null | undefined
    return typeof r?.source === 'string' && ['plugin', 'native-hook'].includes(r.source) && identified(r?.session) &&
      Array.isArray(r?.signals) && (r.signals as unknown[]).some((signal) => {
        const s = signal as { type?: unknown } | null | undefined
        return typeof s?.type === 'string' && ['S1', 'S2'].includes(s.type)
      })
  })
}

function ownsBatch(current: unknown, retry: unknown) {
  if (!current) return true
  const c = current as { id?: unknown; attempts?: unknown }
  const r = retry as { id?: unknown; attempt?: unknown } | null | undefined
  if (!identified(c.id) || !Number.isSafeInteger(c.attempts) || (c.attempts as number) < 0) return false
  return c.attempts === 0 || (r?.id === c.id && r.attempt === c.attempts)
}

function reviewReceipts(result: unknown, batchId: unknown, attempt: unknown, automatic: boolean) {
  const r = result as ReviewResponse | null | undefined
  const proposals = r?.proposals
  const { merged, skipped, enabled } = r?.autoMerge ?? {}
  if (r?.closed !== true || r.id !== batchId || ![proposals, merged, skipped].every(Array.isArray)) {
    throw new Error(reasons.ambiguous)
  }
  const proposalRows = proposals as ReviewRow[]
  const mergedRows = merged as ReceiptRow[]
  const skippedRows = skipped as ReceiptRow[]
  const ids = new Set(proposalRows.map((row) => row?.id))
  const decisions = [...mergedRows, ...skippedRows].map((row) => row?.id)
  if (ids.size !== proposalRows.length || proposalRows.some((row) => !identified(row?.id) || !identified(row.claim)) ||
      new Set(decisions).size !== decisions.length || decisions.some((id) => !ids.has(id)) ||
      (enabled !== undefined && enabled !== automatic) || (!automatic && mergedRows.length)) {
    throw new Error(reasons.ambiguous)
  }
  return proposalRows.map(({ id, claim }) => {
    const receipt = mergedRows.find((row) => row.id === id)
    if (receipt) return { kind: 'merged', id, claim, canRollback: true, mode: 'auto', batchId, attempt,
      ...(identified(receipt.memoryId) ? { memoryId: receipt.memoryId } : {}) }
    const skip = skippedRows.find((row) => row.id === id)
    // 部分内核拒绝原因括号中含原始会话标识，只保留原因码。
    const reason = (skip?.reason as string | null | undefined)?.match?.(/^[a-z-]+/)?.[0]
    return { kind: skip ? 'skipped' : 'review', id, claim, canRollback: false, reason }
  })
}

// 授权保存在宿主的个人目录，不能由检出的项目或模型生成的内容开启。
function readState(file: string): AutomationState | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as AutomationState
    if (value.format !== 1 || !['manual', 'auto', 'paused'].includes(value.mode as string) ||
        !limited(value.dailyLimit, 20) || !limited(value.failureLimit, 5) || !Array.isArray(value.history)) {
      throw new Error('Invalid DSH automation settings')
    }
    // 旧设置只能从尚未截断的历史恢复撤销入口。
    if (value.reversible === undefined) value.reversible = value.history.filter(reversible)
    if (!Array.isArray(value.reversible) || !value.reversible.every(reversible) ||
        !Number.isSafeInteger(value.used) || value.used < 0 || !Number.isSafeInteger(value.failures) || value.failures < 0) {
      throw new Error('Invalid DSH automation receipts')
    }
    return value
  } catch (error: unknown) {
    if ((error as { code?: unknown }).code !== 'ENOENT') throw error
    return null
  }
}

function persist(file: string, state: AutomationState) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 })
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

export function createAssistant({ run, scope, shortcuts, stateFile, reflector, due, changed, now, environment }: AssistantOptions) {
  const initial: AutomationState = {
    format: 1, mode: 'auto', dailyLimit: 3, failureLimit: 2, day: dayOf(now()), used: 0,
    failures: 0, error: null, history: [], reversible: [], handoff: null, needsExport: false, retry: null, pendingExport: false,
  }
  let state: AutomationState = initial
  let version = 0
  let phase: Phase = 'idle'
  let timer: ReturnType<typeof setInterval> | null = null
  let active = false
  let job: Promise<OkResult<unknown> | undefined> | null = null
  let controller: AbortController | null = null
  let writing = false
  let configuring = false
  let nextCheck = 0
  let model: Reflector | null = reflector
  let loadError: string | null = null
  let dirty = false

  function storageFailure(next: AutomationState = state) {
    loadError = reasons.storage
    state = { ...next, revision: state.revision, mode: 'paused', authorization: randomUUID(),
      handoff: 'storage', error: loadError, pendingExport: false }
    version++
  }

  function refresh() {
    if (!stateFile) return
    try {
      const saved = readState(stateFile) ?? initial
      if (loadError) {
        // 写入恢复后先补存已发生的操作。不得用旧授权覆盖其他窗口的新设置。
        if (dirty && saved.revision !== state.revision) return
        if (!dirty) state = saved
        loadError = null
        if (dirty || saved.mode === 'auto') handoff('storage')
        version++
      } else if (saved.revision !== state.revision || (!saved.revision && saved !== initial)) {
        state = saved
        version++
      }
    } catch {
      storageFailure()
    }
  }

  const usedToday = () => state.day === dayOf(now()) ? state.used : 0

  function snapshot() {
    return {
      version, phase, scope, settingsRevision: state.revision ?? null, available: typeof model === 'function' && !loadError,
      mode: state.mode, dailyLimit: state.dailyLimit, failureLimit: state.failureLimit,
      used: usedToday(), failures: state.failures,
      error: loadError ?? state.error, needsExport: state.needsExport, history: state.history.map((row) => ({ ...row })),
      handoff: state.handoff ?? null, reversible: state.reversible.map((row) => ({ ...row })),
    }
  }

  function update(patch: Partial<AutomationState>, ...events: AutomationRow[]) {
    const at = new Date(now()).toISOString()
    const rows: AutomationRow[] = events.map((event) => ({ at, ...event }))
    const history = [...rows, ...(patch.history ?? state.history)].slice(0, 30)
    const receipts = new Map<unknown, AutomationRow>((patch.reversible ?? state.reversible).map((row) => [row.id, row]))
    for (const row of rows) {
      if (reversible(row)) receipts.set(row.id, row)
      if (row.kind === 'rollback') receipts.delete(row.id)
    }
    const next = { ...state, ...patch, history, reversible: [...receipts.values()], revision: randomUUID() }
    try {
      if (loadError) throw new Error(loadError)
      if (stateFile) persist(stateFile, next)
    } catch {
      dirty = true
      storageFailure(next)
      throw new Error(reasons.storage)
    }
    dirty = false
    state = next
    version++
  }

  function handoff(kind: HandoffKind, patch: Partial<AutomationState> = {}, ...events: AutomationRow[]) {
    const reason = reasons[kind]
    update({ mode: 'paused', authorization: randomUUID(), pendingExport: false, error: reason, handoff: kind, ...patch },
      { kind: 'skipped', reason }, ...events)
  }

  function fingerprint() {
    try {
      const value = environment!()
      return typeof value === 'string' && value.trim() ? value : null
    } catch { return null }
  }

  // The model route and project dependencies are recorded for diagnostics, not
  // used as a pause gate: default-on automation must not freeze on a lockfile or
  // model change. Only an unreadable fingerprint is skipped; the next check
  // updates the baseline once the host can report it.
  function syncEnvironment() {
    if (state.mode !== 'auto' || environment === undefined) return true
    const current = fingerprint()
    if (current && state.environment !== current) update({ environment: current })
    return true
  }

  function setPhase(value: Phase) {
    phase = value
    version++
  }

  const valueOf = <T = unknown>(answer: unknown): T => {
    if (!succeeded(answer)) throw new Error((answer as { error?: string } | null | undefined)?.error ?? 'Command failed')
    return answer.value as T
  }

  async function supported() {
    const result = await run(['reflect-submit', '--check'])
    const value = result.value as { supported?: unknown } | null | undefined
    return result.ok && (result.code === undefined || result.code === 0) && value?.supported === true
  }

  async function configure(settings: unknown, expectedRevision: unknown) {
    if (configuring) return fail('Settings are being saved', 409)
    refresh()
    const s = settings as { mode?: string; dailyLimit?: number; failureLimit?: number; confirmed?: unknown; limitsOnly?: unknown }
    const { mode, dailyLimit = state.dailyLimit, failureLimit = state.failureLimit, confirmed } = s
    const limitsOnly = s.limitsOnly === true
    const revision = state.revision
    if (!limited(dailyLimit, 20) || !limited(failureLimit, 5) ||
        (limitsOnly ? mode !== undefined || confirmed !== undefined
          : !(typeof mode === 'string' && ['manual', 'auto', 'paused'].includes(mode)))) {
      return fail('Invalid automation settings')
    }
    if (loadError) return fail(loadError, 409)
    if ((limitsOnly || mode === 'auto') && expectedRevision !== undefined && expectedRevision !== (revision ?? null)) {
      return fail('Settings changed in another window', 409)
    }
    if (mode === 'auto' && (confirmed !== true || typeof model !== 'function' || !active)) return fail('Confirm automation with an available DSH model')
    if (mode === 'paused' && state.mode !== 'auto') return fail('Automation is not running')
    configuring = true
    try {
      if (limitsOnly) {
        if (state.mode !== 'auto') return fail('Automation is not running', 409)
        syncEnvironment()
        update({ dailyLimit, failureLimit })
        return ok(snapshot())
      }
      const baseline = mode === 'auto' && environment !== undefined ? fingerprint() : null
      if (mode === 'auto' && !(await supported())) return fail('Upgrade nebis to use reflect-submit', 409)
      refresh()
      if (loadError || state.revision !== revision) return fail(loadError ?? 'Settings changed in another window', 409)
      if (mode === 'auto' && (!active || !model)) return fail('Confirm automation with an available DSH model')
      if (mode !== 'auto' || state.mode !== 'auto') controller?.abort()
      update({ mode, dailyLimit, failureLimit, error: null, failures: 0, retryAfter: 0,
        handoff: null, environment: baseline, authorization: mode === state.mode ? state.authorization : randomUUID(),
        ...(mode === 'manual' ? { pendingExport: false, retry: null } : {}) }, { kind: mode })
      nextCheck = 0
    } catch (error: unknown) {
      return fail(loadError ?? describe(error), 409)
    } finally {
      configuring = false
    }
    check()
    return ok(snapshot())
  }

  function recordError(error: unknown, automatic: boolean) {
    const reason = describe(error)
    const failures = automatic ? state.failures + 1 : state.failures
    nextCheck = now() + 60_000
    if (loadError) return
    try {
      // A submit that failed after the kernel may already have written results
      // is genuinely ambiguous; transient reading/model failures stay automatic.
      if (automatic && phase === 'filing') return handoff('ambiguous', { retry: null, submitting: null, needsExport: true })
      if (automatic && phase === 'exporting' && reason !== 'busy') return handoff('export', { needsExport: true })
      const retryAfter = automatic ? now() + retryDelay(failures, state.failureLimit) : nextCheck
      update({ error: reason, failures, retryAfter }, { kind: 'error', reason })
    } catch {
      // update 已保留待补写的暂停状态。
    }
  }

  // CLI 的批次锁只覆盖单次命令。跨模型调用另持有一个宿主租约，防止两个窗口重复付费。
  function acquire(): (() => void) | null {
    if (!stateFile) return () => {}
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 })
    const file = `${stateFile}.running`
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 })
        return () => fs.rmSync(file, { force: true })
      } catch (error: unknown) {
        if ((error as { code?: unknown }).code !== 'EEXIST') throw error
      }
      try {
        const info = fs.lstatSync(file)
        const pid = Number(fs.readFileSync(file, 'utf8'))
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); return null } catch (error: unknown) {
            if ((error as { code?: unknown }).code !== 'ESRCH') return null
          }
        } else if (Date.now() - info.mtimeMs < 30_000) return null
        // 清理退出进程遗留的租约后仍以独占方式重新竞争。
        if (fs.lstatSync(file).ino === info.ino) fs.unlinkSync(file)
      } catch (error: unknown) {
        if ((error as { code?: unknown }).code !== 'ENOENT') throw error
      }
    }
    return null
  }

  async function exportChanges(guard: () => void) {
    setPhase('exporting')
    const preview = valueOf<ExportPreview>(await shortcuts.preview())
    guard()
    // 自动复盘只授权新增记忆。其他技能的安装、移除或冲突交给人核对。
    if (!state.pendingExport) return
    if (!Array.isArray(preview?.conflicts) || preview.conflicts.length || preview.memory?.dropped || preview.memory?.truncated ||
        !Array.isArray(preview.changes) || (preview.changes.length && !identified(preview.token)) ||
        preview.changes.some((row) => row?.skill !== 'nebis-memory' || !['create', 'update'].includes(row.action))) {
      return handoff('export', { needsExport: true })
    }
    const beforeWrite = () => {
      guard()
      if (!state.pendingExport) throw new Error(reasons.export)
    }
    const count = preview.changes.length ? valueOf<{ applied: number }>(await shortcuts.apply(preview.token, beforeWrite)).applied : 0
    guard()
    if (count !== preview.changes.length || !state.pendingExport) return handoff('export', { needsExport: true })
    update({ pendingExport: false, needsExport: false, error: null, failures: 0 }, { kind: 'exported', count })
    changed()
  }

  async function analyze({ batch, summaries, automatic = false, background = false, signal, guard }: AnalyzeOptions) {
    const mode = automatic ? 'auto' : 'manual'
    const trigger = background ? 'background' : 'manual'
    const reflector = model as Reflector
    let usage: { tokens?: unknown } = {}
    let invoked = false
    const invoke = async (call: () => Promise<unknown>) => {
      invoked = true
      let start: number | undefined, result: unknown
      let outcome: 'skipped' | 'failed' | 'success' | 'cancelled' = 'skipped'
      try {
        guard()
        if (usedToday() >= state.dailyLimit) throw new Error('Daily reflection limit reached')
        update({ day: dayOf(now()), used: usedToday() + 1 })
        start = now()
        outcome = 'failed'
        result = await call()
        guard()
        if (!summaries && !Array.isArray(result)) throw new Error('Invalid reflection response')
        outcome = 'success'
        return result
      } catch (error: unknown) {
        refresh()
        if (start !== undefined && ((error as { name?: unknown } | null | undefined)?.name === 'AbortError' || signal.aborted || !active || (automatic && state.mode !== 'auto'))) {
          outcome = 'cancelled'
        }
        throw error
      } finally {
        refresh()
        const events: AutomationRow[] = start === undefined ? [] : [{ kind: 'reflection', mode, trigger, outcome, tokens: usage.tokens ?? null,
          durationMs: Math.max(0, now() - start), count: Array.isArray(result) ? result.length : 0 }]
        if (events.length) update({}, ...events)
      }
    }
    const options: ReflectOptions = { signal, invoke, onUsage: (value: unknown) => { usage = value as { tokens?: unknown } } }
    if (summaries) return reflector.suggest(summaries, options)
    if (!reflector.reportsUsage) return invoke(() => reflector(batch, { signal }))
    const drafts = await reflector(batch, options)
    // 宿主过滤掉全部观测时不会调用模型：自动模式把空结果提交以关闭批次，
    // 而不是把批次留成需要人工恢复的暂停状态。
    if (automatic && !invoked) guard()
    return drafts
  }

  async function processJob(automatic: boolean, background: boolean, signal: AbortSignal, summaries: string[] | undefined): Promise<OkResult<unknown> | undefined> {
    const authorization = state.authorization
    const guard = () => {
      refresh()
      signal.throwIfAborted()
      if (loadError || !active || authorization !== state.authorization || (automatic && state.mode !== 'auto')) {
        throw new DOMException('Automation stopped', 'AbortError')
      }
    }
    guard()
    // 单次授权只覆盖这两条摘要，不读取复盘批次、不提交或导出提案。
    if (summaries) {
      if (usedToday() >= state.dailyLimit) return undefined
      setPhase('analyzing')
      const suggestion = await analyze({ summaries, signal, guard })
      guard()
      return ok(suggestion)
    }
    if (automatic && state.pendingExport) {
      await exportChanges(guard)
      return undefined
    }
    if (usedToday() >= state.dailyLimit) return undefined
    const status = valueOf<StatusResponse>(await run(['status']))
    guard()
    const current = status?.batch
    // 配置、作用域或批次本身有问题时先报那个：批次恰好被读过一次，也不能让
    // “已读”盖住“这个存储库根本没有可读的配置”这种真正的原因。
    if (automatic && (current === undefined || (status.activeScope && status.activeScope !== scope) ||
        status.configErrors?.length || status.warnings?.length)) {
      handoff('ambiguous', { retry: null })
      return undefined
    }
    // 已被读取过、又不是本窗口自己的重试回执：批次已经处理过，重读只会再消耗一次尝试。
    if (automatic && current && identified(current.id) && Number.isSafeInteger(current.attempts) &&
        (current.attempts as number) > 0 && !ownsBatch(current, state.retry)) {
      handoff('stale', { retry: null })
      return undefined
    }
    if (automatic && !ownsBatch(current, state.retry)) {
      handoff('ambiguous', { retry: null })
      return undefined
    }
    if (background && !current) return undefined
    if (!current && !status.reflectWouldOpen) return undefined
    if (!(await supported())) throw new Error('Upgrade nebis to use reflect-submit')
    guard()
    const args = ['reflect', '--compact']
    if (current) args.push('--expect-batch', current.id as string, '--expect-attempt', String(current.attempts))
    const batch = valueOf<ReflectResponse>(await run(args))
    if (automatic && (batch?.due !== true || !identified(batch.batch?.id) || (current && batch.batch?.id !== current.id) ||
        batch.batch?.attempts !== (current?.attempts ?? 0) + 1 || batch.warnings?.length)) {
      guard()
      handoff('ambiguous', { retry: null })
      return undefined
    }
    if (!batch.due || !batch.batch?.id) throw new Error('No records to review')
    const { id, attempts } = batch.batch!
    // 手动复盘也记下本次读取回执：失败后用户明确切回全自动时，只有这次
    // 本窗口刚读过的尝试可以续接，外部或更早的批次仍按 stale 暂停。
    const retry = { id, attempt: attempts }
    try {
      guard()
    } catch (error: unknown) {
      // 读取已在内核递增次数。取消时只保留本次条件读取的回执，恢复后仍须重新核对批次和授权。
      if (automatic && state.mode !== 'manual' && current?.id === id && attempts === ((current as BatchInfo).attempts as number) + 1) update({ retry })
      throw error
    }
    if (!Array.isArray(batch.records)) throw new Error('No records to review')
    // 先保存本次读取回执，再做任何筛选：崩溃或跳过时下一轮仍能认出自己的尝试。
    update({ error: null, retry })
    let drafts: unknown
    if (automatic && !trustedRecords(batch.records)) {
      // 批次里没有可自动处理的可信观测（例如全是人工导入）：以空草稿关闭，
      // 不调用模型也不暂停；人工记录仍留在历史里供审阅。
      drafts = []
    } else {
      setPhase('analyzing')
      drafts = await analyze({ batch, automatic, background, signal, guard })
      guard()
      if (!Array.isArray(drafts)) throw new Error('Invalid reflection response')
    }
    setPhase('filing')
    // 提交可能先改变内核，再丢失回执。下次取得租约时不得重放未确认的提交。
    if (automatic) update({ submitting: retry, retry: null })
    const result = valueOf<ReviewResponse>(await run(['reflect-submit'], { batchId: id, attempt: attempts, auto: automatic, drafts }))
    const reviewed = reviewReceipts(result, id, attempts, automatic)
    setPhase('closing')
    refresh()
    const merged = reviewed.some(reversible)
    const authorized = automatic && state.mode === 'auto' && state.authorization === authorization
    const patch = { retry: null, submitting: null, needsExport: state.needsExport || merged }
    const events: AutomationRow[] = [{ kind: 'review', count: reviewed.length }, ...reviewed]
    // 未自动合并的提案是正常产出，留在收件箱即可；继续自动导出已合并项，
    // 不因为有一条待人工审阅就暂停整个自动化。
    update({ ...patch, ...(state.handoff ? {} : { error: null, failures: 0, retryAfter: 0 }),
      pendingExport: merged && authorized && !state.needsExport }, ...events)
    changed()
    guard()
    if (automatic && state.pendingExport) await exportChanges(guard)
  }

  function startJob(background: boolean, summaries: string[] | undefined = undefined) {
    if (!active || !model || loadError) return fail(loadError ?? 'DSH model unavailable', 409)
    if (job || writing || configuring) return fail('Another operation is running', 409)
    let release: (() => void) | null | undefined
    try {
      release = acquire()
      if (!release) return fail('Another instance is reflecting', 409)
      refresh()
      if (state.mode === 'auto' && state.submitting) {
        handoff('ambiguous', { submitting: null, retry: null, needsExport: true })
        release()
        return fail(reasons.ambiguous, 409)
      }
    } catch {
      release?.()
      storageFailure()
      return fail(reasons.storage, 409)
    }
    const automatic = !summaries && state.mode === 'auto'
    if (loadError || (background && now() < (state.retryAfter as number)) ||
        !model || (background && !automatic) || (usedToday() >= state.dailyLimit && !(automatic && state.pendingExport))) {
      release()
      return fail('Daily reflection limit reached or automation paused', 409)
    }
    const controllerRef = new AbortController()
    controller = controllerRef
    const { signal } = controllerRef
    const timeout = setTimeout(() => controllerRef.abort(new Error('DSH reflection timed out')), 120_000)
    timeout.unref?.()
    setPhase('reading')
    job = processJob(automatic, background, signal, summaries).catch((error: unknown) => {
      refresh()
      const reason: unknown = signal.aborted ? signal.reason : error
      if (active && (reason as { name?: unknown } | null | undefined)?.name !== 'AbortError' && (!automatic || state.mode === 'auto')) {
        recordError(reason, automatic)
      } else if (automatic && state.mode === 'auto') {
        nextCheck = now() + 60_000
      }
      return undefined
    }).finally(() => {
      clearTimeout(timeout)
      controller = null
      job = null
      setPhase('idle')
      release()
    })
    return summaries ? job : ok(snapshot())
  }

  async function suggest(input: unknown) {
    const unavailable = { ok: false as const, errorKey: 'quick.unavailable' }
    const candidate = input as { confirmed?: unknown; context?: unknown } | null | undefined
    if (candidate?.confirmed !== true || !model?.reportsUsage || typeof model.suggest !== 'function') return unavailable
    const context = candidate.context
    if (typeof context !== 'string' || context.length > 1000 || /[a-f0-9]{16}/i.test(context)) return unavailable
    const summaries = context.split(/\r?\n/).map((line) => line.trim())
    if (summaries.length !== 2 || summaries.some((line) => !line || /[\p{Cc}\u2028\u2029]/u.test(line))) return unavailable
    try {
      const result = await startJob(false, summaries)
      return result?.ok ? result : unavailable
    } catch {
      return unavailable
    }
  }

  function check() {
    if (!active || configuring) return
    refresh()
    try {
      if (loadError || job || writing || now() < nextCheck || now() < (state.retryAfter as number)) return
      if (state.mode !== 'auto' || !model) return
      syncEnvironment()
      if (!state.submitting && !state.pendingExport && (due() !== true || usedToday() >= state.dailyLimit)) return
      startJob(true)
    } catch (error: unknown) { recordError(error, state.mode === 'auto') }
  }

  async function preview(options: PreviewOptions | undefined = undefined) {
    refresh()
    const revision = state.revision
    const result = await shortcuts.preview(options)
    if (result.ok && result.value.changes.length === 0 && result.value.conflicts.length === 0) {
      // 预演期间其他窗口可能已采纳新提案，不能清除新变更的提示。
      refresh()
      if (state.needsExport && state.revision === revision) update({ needsExport: false, pendingExport: false })
    }
    return result
  }

  async function write<T>(operation: () => Promise<ShortcutResult<T>>, record: (value: T) => void | Promise<void>): Promise<ShortcutResult<T> | FailResult> {
    if (job || writing) return fail('Another operation is running', 409)
    refresh()
    if (loadError) return fail(loadError, 409)
    writing = true
    try {
      const result = await operation()
      if (result.ok) {
        changed()
        refresh()
        await record(result.value)
      }
      return result
    } catch (error: unknown) {
      if (loadError) return fail(loadError, 409)
      throw error
    } finally {
      writing = false
    }
  }

  return {
    start() {
      if (active) return
      active = true
      refresh()
      timer = setInterval(check, 60_000)
      timer.unref?.()
    },
    stop() {
      active = false
      clearInterval(timer ?? undefined)
      controller?.abort()
    },
    setModel(next: Reflector | null) {
      if (!next) controller?.abort()
      model = next
      version++
      check()
    },
    check, snapshot, configure, preview, suggest,
    reflect: () => startJob(false),
    settled: () => job ?? Promise.resolve(),
    accepted(id: unknown, result: unknown, row: unknown) {
      const r = result as { applied?: unknown; rollbackWarning?: unknown } | null | undefined
      if (r?.applied !== true) return
      try {
        refresh()
        const rec = row as { claim?: unknown; scope?: unknown; action?: unknown } | null | undefined
        update({ needsExport: true }, { kind: 'merged', id, claim: rec?.claim,
          canRollback: rec?.scope === 'memory' && rec?.action === 'add' && !r?.rollbackWarning })
      } catch (error: unknown) { recordError(error, false) }
    },
    govern: (token: unknown) => write(() => shortcuts.governConfirm(token), (result) => {
      if (typeof result.action === 'string' && ['merge', 'revise', 'archive', 'restore'].includes(result.action)) update({ needsExport: true, pendingExport: false })
    }),
    apply: (token: unknown) => write(() => shortcuts.apply(token), (result) => {
      update({ needsExport: false, pendingExport: false, error: null }, { kind: 'exported', count: result.applied })
    }),
    rollback(id: unknown, reason: unknown, locale: unknown) {
      refresh()
      if (!id || !reason || !state.reversible.some((row) => row.id === id)) return fail('No reversible memory or missing reason')
      return write(() => shortcuts.rollback(id, reason, locale), async () => {
        const history = state.history.map((row) => row.id === id ? { ...row, canRollback: false } : row)
        update({ history, needsExport: true, pendingExport: false }, { kind: 'rollback', id, reason })
        await preview({ issueToken: false })
      })
    },
  }
}
