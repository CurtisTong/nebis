import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const ok = (value) => ({ ok: true, value })
const fail = (error, code = 400) => ({ ok: false, error, code })
const limited = (n, max) => Number.isInteger(n) && n >= 1 && n <= max
const dayOf = (time) => new Date(time).toLocaleDateString('sv-SE')
const describe = (error) => String(error?.message ?? error).slice(0, 350)
const usageError = 'Unable to record reflection-usage. Check the nebis version and store.'

// 授权保存在宿主的个人目录，不能由检出的项目或模型生成的内容开启。
function readState(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (value.format !== 1 || !['manual', 'auto', 'paused'].includes(value.mode) ||
        !limited(value.dailyLimit, 20) || !limited(value.failureLimit, 5) || !Array.isArray(value.history)) {
      throw new Error('Invalid DSH automation settings')
    }
    return value
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return null
  }
}

function persist(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomUUID()}.tmp`
  fs.writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 })
  try {
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

export function createAssistant({ run, scope, shortcuts, stateFile, reflector, due, changed, now }) {
  const initial = {
    format: 1, mode: 'manual', dailyLimit: 3, failureLimit: 2, day: dayOf(now()), used: 0,
    failures: 0, error: null, history: [], needsExport: false, retry: null, pendingExport: false,
  }
  let state = initial
  let version = 0
  let phase = 'idle'
  let timer = null
  let active = false
  let job = null
  let controller = null
  let writing = false
  let configuring = false
  let nextCheck = 0
  let model = reflector
  let loadError = null

  function refresh() {
    if (!stateFile) return
    try {
      const saved = readState(stateFile) ?? initial
      if (loadError || saved.revision !== state.revision) {
        state = saved
        version++
      }
      loadError = null
    } catch (error) {
      state = initial
      loadError = describe(error)
      version++
    }
  }

  function snapshot() {
    return {
      version, phase, scope, available: typeof model === 'function' && !loadError,
      mode: state.mode, dailyLimit: state.dailyLimit, failureLimit: state.failureLimit,
      used: state.day === dayOf(now()) ? state.used : 0, failures: state.failures,
      error: loadError ?? state.error, needsExport: state.needsExport, history: state.history,
    }
  }

  function update(patch, ...events) {
    if (loadError) throw new Error(loadError)
    const at = new Date(now()).toISOString()
    const history = [...events.map((event) => ({ at, ...event })), ...(patch.history ?? state.history)].slice(0, 30)
    const next = { ...state, ...patch, history, revision: randomUUID() }
    if (stateFile) persist(stateFile, next)
    state = next
    version++
  }

  function setPhase(value) {
    phase = value
    version++
  }

  const valueOf = (answer) => {
    if (!answer?.ok) throw new Error(answer?.error ?? 'Command failed')
    return answer.value
  }

  async function supported() {
    const result = await run(['reflect-submit', '--check'])
    return result.ok && (result.code === undefined || result.code === 0) && result.value?.supported === true
  }

  async function configure(settings) {
    if (configuring) return fail('Settings are being saved', 409)
    refresh()
    const { mode, dailyLimit = state.dailyLimit, failureLimit = state.failureLimit, confirmed } = settings
    const revision = state.revision
    if (!['manual', 'auto', 'paused'].includes(mode) || !limited(dailyLimit, 20) || !limited(failureLimit, 5)) {
      return fail('Invalid automation settings')
    }
    if (mode === 'auto' && (confirmed !== true || !model || !active)) return fail('Confirm automation with an available DSH model')
    if (mode === 'paused' && state.mode !== 'auto') return fail('Automation is not running')
    configuring = true
    try {
      if (mode === 'auto' && !(await supported())) return fail('Upgrade nebis to use reflect-submit', 409)
      refresh()
      if (state.revision !== revision) return fail('Settings changed in another window', 409)
      if (mode !== 'auto' || state.mode !== 'auto') controller?.abort()
      update({ mode, dailyLimit, failureLimit, error: state.pendingUsage ? usageError : null, failures: 0, retryAfter: 0,
        authorization: mode === state.mode ? state.authorization : randomUUID(),
        ...(mode === 'manual' ? { pendingExport: false, retry: null } : {}) }, { kind: mode })
      nextCheck = 0
    } finally {
      configuring = false
    }
    check()
    return ok(snapshot())
  }

  function recordError(error, automatic) {
    const reason = describe(error)
    const failures = automatic ? state.failures + 1 : state.failures
    const pause = automatic && failures >= state.failureLimit
    nextCheck = now() + 60_000
    try {
      update({ error: reason, failures, retryAfter: nextCheck, ...(pause ? { mode: 'paused' } : {}) },
        ...(pause ? [{ kind: 'paused', reason }] : []), { kind: 'error', reason })
    } catch (writeError) {
      loadError = describe(writeError)
      state = { ...state, mode: 'paused' }
      version++
    }
  }

  // CLI 的批次锁只覆盖单次命令。跨模型调用另持有一个宿主租约，防止两个窗口重复付费。
  function acquire() {
    if (!stateFile) return () => {}
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 })
    const file = `${stateFile}.running`
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 })
        return () => fs.rmSync(file, { force: true })
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
      try {
        const info = fs.lstatSync(file)
        const pid = Number(fs.readFileSync(file, 'utf8'))
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); return null } catch (error) {
            if (error.code !== 'ESRCH') return null
          }
        } else if (Date.now() - info.mtimeMs < 30_000) return null
        // 清理退出进程遗留的租约后仍以独占方式重新竞争。
        if (fs.lstatSync(file).ino === info.ino) fs.unlinkSync(file)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    return null
  }

  async function exportChanges(guard) {
    setPhase('exporting')
    const preview = valueOf(await shortcuts.preview())
    guard()
    // 自动复盘只授权新增记忆。其他技能的安装、移除或冲突交给人核对。
    if (preview.conflicts.length || preview.memory?.dropped || preview.memory?.truncated ||
        preview.changes.some((row) => row.skill !== 'nebis-memory' || row.action === 'remove')) {
      update({ pendingExport: false, needsExport: true }, { kind: 'skipped', reason: 'Review DSH export changes' })
      return
    }
    if (preview.changes.length && !preview.token) throw new Error('Missing DSH export preview')
    const count = preview.token ? valueOf(await shortcuts.apply(preview.token, guard)).applied : 0
    refresh()
    update({ pendingExport: false, needsExport: false, error: null, failures: 0 }, { kind: 'exported', count })
    changed()
  }

  async function reportUsage(payload) {
    try {
      const result = await run(['reflection-usage'], payload)
      if (result?.ok && (result.code ?? 0) === 0 && result.value?.recorded === true) return
    } catch {
      // 不将外部命令的错误正文保存到历史。
    }
    throw new Error(usageError)
  }

  async function flushUsage() {
    await reportUsage(state.pendingUsage)
    refresh()
    update({ pendingUsage: null, ...(state.error === usageError ? { error: null } : {}) })
    changed()
  }

  async function analyze({ batch, summaries, automatic = false, background = false, signal, guard }) {
    const mode = automatic ? 'auto' : 'manual'
    const trigger = background ? 'background' : 'manual'
    const reflector = model
    let usage = {}
    const invoke = async (call) => {
      const entry = reflector.reportsUsage ? { id: randomUUID(), mode } : null
      if (entry) await reportUsage({ ...entry, outcome: 'started' })
      let start, result
      let outcome = 'skipped'
      try {
        guard()
        if (snapshot().used >= state.dailyLimit) throw new Error('Daily reflection limit reached')
        update({ day: dayOf(now()), used: snapshot().used + 1 })
        start = now()
        outcome = 'failed'
        result = await call()
        guard()
        if (!summaries && !Array.isArray(result)) throw new Error('Invalid reflection response')
        outcome = 'success'
        return result
      } catch (error) {
        refresh()
        if (start !== undefined && (error?.name === 'AbortError' || signal.aborted || !active || (automatic && state.mode !== 'auto'))) {
          outcome = 'cancelled'
        }
        throw error
      } finally {
        refresh()
        const events = start === undefined ? [] : [{ kind: 'reflection', mode, trigger, outcome, tokens: usage.tokens ?? null,
          durationMs: Math.max(0, now() - start), count: Array.isArray(result) ? result.length : 0 }]
        // 先保存结算结果，进程退出或命令失败时可用原 UUID 补报，无需再次请求模型。
        const pendingUsage = entry && { ...entry, outcome, ...usage }
        update({ pendingUsage }, ...events)
        if (pendingUsage) {
          try { await flushUsage() } catch (error) {
            refresh()
            update({ error: usageError })
            if (outcome !== 'success') throw error
          }
        }
      }
    }
    const options = { signal, invoke, onUsage: (value) => { usage = value } }
    if (summaries) return reflector.suggest(summaries, options)
    return reflector.reportsUsage ? reflector(batch, options) : invoke(() => reflector(batch, { signal }))
  }

  async function processJob(automatic, background, signal, summaries) {
    const authorization = state.authorization
    const guard = () => {
      refresh()
      signal.throwIfAborted()
      if (!active || authorization !== state.authorization || (automatic && state.mode !== 'auto')) {
        throw new DOMException('Automation stopped', 'AbortError')
      }
    }
    guard()
    if (state.pendingUsage) {
      await flushUsage()
      guard()
      if (background || !model) return
    }
    // 单次授权只覆盖这两条摘要，不读取复盘批次、不提交或导出提案。
    if (summaries) {
      if (snapshot().used >= state.dailyLimit) return
      setPhase('analyzing')
      const suggestion = await analyze({ summaries, signal, guard })
      guard()
      if (state.pendingUsage) throw new Error(usageError)
      return ok(suggestion)
    }
    if (automatic && state.pendingExport) {
      await exportChanges(guard)
      return
    }
    if (snapshot().used >= state.dailyLimit) return
    const status = valueOf(await run(['status']))
    guard()
    const current = status.batch
    if (background && !current) return
    if (background && current.attempts !== 0 && (state.retry?.id !== current.id || state.retry.attempt !== current.attempts)) {
      nextCheck = now() + 60_000
      return
    }
    if (!current && !status.reflectWouldOpen) return
    if (!(await supported())) throw new Error('Upgrade nebis to use reflect-submit')
    guard()
    const args = ['reflect', '--compact']
    if (current) args.push('--expect-batch', current.id, '--expect-attempt', String(current.attempts))
    const batch = valueOf(await run(args))
    if (!batch.due || !batch.batch?.id || !Array.isArray(batch.records)) throw new Error('No records to review')
    const { id, attempts } = batch.batch
    const retry = automatic ? { id, attempt: attempts } : null
    try {
      guard()
    } catch (error) {
      // 读取已在内核递增次数。取消时只保留本次条件读取的回执，恢复后仍须重新核对批次和授权。
      if (automatic && state.mode !== 'manual' && current?.id === id && attempts === current.attempts + 1) update({ retry })
      throw error
    }
    update({ error: null, retry })
    setPhase('analyzing')
    const drafts = await analyze({ batch, automatic, background, signal, guard })
    guard()
    if (!Array.isArray(drafts)) throw new Error('Invalid reflection response')
    setPhase('filing')
    const result = valueOf(await run(['reflect-submit'], { batchId: id, attempt: attempts, auto: automatic, drafts }))
    if (!result.closed || result.id !== id) throw new Error('Reflection batch was not closed')
    setPhase('closing')
    refresh()
    const merged = result.autoMerge.merged
    const reviewed = result.proposals.map((proposal) => {
      const approved = merged.some((row) => row.id === proposal.id)
      const skip = result.autoMerge.skipped.find((row) => row.id === proposal.id)
      return { kind: approved ? 'merged' : skip ? 'skipped' : 'review', id: proposal.id,
        claim: proposal.claim, canRollback: approved, reason: skip?.reason }
    })
    update({ retry: null, ...(state.pendingUsage ? {} : { error: null, failures: 0, retryAfter: 0 }),
      pendingExport: merged.length > 0 && state.mode === 'auto', needsExport: state.needsExport || merged.length > 0 },
      { kind: 'review', count: reviewed.length }, ...reviewed)
    changed()
    guard()
    if (state.pendingUsage) throw new Error(usageError)
    if (automatic && state.pendingExport) await exportChanges(guard)
  }

  function startJob(background, summaries) {
    if (!active || (!model && !state.pendingUsage) || loadError) return fail(loadError ?? 'DSH model unavailable', 409)
    if (job || writing || configuring) return fail('Another operation is running', 409)
    const release = acquire()
    if (!release) return fail('Another instance is reflecting', 409)
    refresh()
    const automatic = !summaries && state.mode === 'auto'
    if (loadError || (background && now() < state.retryAfter) || (!state.pendingUsage &&
        (!model || (background && !automatic) || (snapshot().used >= state.dailyLimit && !(automatic && state.pendingExport))))) {
      release()
      return fail('Daily reflection limit reached or automation paused', 409)
    }
    controller = new AbortController()
    const { signal } = controller
    const timeout = setTimeout(() => controller.abort(new Error('DSH reflection timed out')), 120_000)
    timeout.unref?.()
    setPhase('reading')
    job = processJob(automatic, background, signal, summaries).catch((error) => {
      refresh()
      const reason = signal.aborted ? signal.reason : error
      if (active && reason?.name !== 'AbortError' && (!automatic || state.mode === 'auto')) {
        recordError(state.pendingUsage ? new Error(usageError) : reason, automatic)
      } else if (automatic && state.mode === 'auto') {
        nextCheck = now() + 60_000
      }
    }).finally(() => {
      clearTimeout(timeout)
      controller = null
      job = null
      setPhase('idle')
      release()
    })
    return summaries ? job : ok(snapshot())
  }

  async function suggest(input) {
    const unavailable = { ok: false, errorKey: 'quick.unavailable' }
    if (input?.confirmed !== true || !model?.reportsUsage || typeof model.suggest !== 'function') return unavailable
    const { context } = input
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
    if (!active || job || writing || configuring) return
    refresh()
    if (loadError || now() < nextCheck || now() < state.retryAfter) return
    if (!state.pendingUsage) {
      if (state.mode !== 'auto' || !model) return
      if (!state.pendingExport && (due() !== true || snapshot().used >= state.dailyLimit)) return
    }
    try { startJob(true) } catch (error) { recordError(error, state.mode === 'auto') }
  }

  async function preview(options) {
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

  async function write(operation, record) {
    if (job || writing) return fail('Another operation is running', 409)
    writing = true
    try {
      const result = await operation()
      if (result.ok) {
        changed()
        refresh()
        await record(result.value)
      }
      return result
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
      clearInterval(timer)
      controller?.abort()
    },
    setModel(next) {
      if (!next) controller?.abort()
      model = next
      version++
      check()
    },
    check, snapshot, configure, preview, suggest,
    reflect: () => startJob(false),
    settled: () => job ?? Promise.resolve(),
    accepted(id, result, row) {
      if (result?.applied !== true) return
      try {
        refresh()
        update({ needsExport: true }, { kind: 'merged', id, claim: row?.claim,
          canRollback: row?.scope === 'memory' && row.action === 'add' && !result.rollbackWarning })
      } catch (error) { recordError(error, false) }
    },
    apply: (token) => write(() => shortcuts.apply(token), (result) => {
      update({ needsExport: false, pendingExport: false, error: null }, { kind: 'exported', count: result.applied })
    }),
    rollback(id, reason, locale) {
      refresh()
      if (!id || !reason || !state.history.some((row) => row.id === id && row.canRollback)) return fail('No reversible memory or missing reason')
      return write(() => shortcuts.rollback(id, reason, locale), async () => {
        const history = state.history.map((row) => row.id === id ? { ...row, canRollback: false } : row)
        update({ history, needsExport: true, pendingExport: false }, { kind: 'rollback', id, reason })
        await preview({ issueToken: false })
      })
    },
  }
}
