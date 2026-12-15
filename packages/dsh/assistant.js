import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const ok = (value) => ({ ok: true, value })
const fail = (error, code = 400) => ({ ok: false, error, code })
const limited = (n, max) => Number.isInteger(n) && n >= 1 && n <= max
const dayOf = (time) => new Date(time).toLocaleDateString('sv-SE')
const describe = (error) => String(error?.message ?? error).slice(0, 350)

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

  async function configure({ mode, dailyLimit = state.dailyLimit, failureLimit = state.failureLimit, confirmed }) {
    if (configuring) return fail('Settings are being saved', 409)
    refresh()
    if (!['manual', 'auto', 'paused'].includes(mode) || !limited(dailyLimit, 20) || !limited(failureLimit, 5)) {
      return fail('Invalid automation settings')
    }
    if (mode === 'auto' && (confirmed !== true || !model || !active)) return fail('Confirm automation with an available DSH model')
    if (mode === 'paused' && state.mode !== 'auto') return fail('Automation is not running')
    configuring = true
    try {
      if (mode === 'auto' && !(await supported())) return fail('Upgrade nebis to use reflect-submit', 409)
      if (mode !== 'auto' || state.mode !== 'auto') controller?.abort()
      update({ mode, dailyLimit, failureLimit, error: null, failures: 0,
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
      update({ error: reason, failures, ...(pause ? { mode: 'paused' } : {}) },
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
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const pid = Number(fs.readFileSync(file, 'utf8'))
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, 0) } catch (probe) {
          if (probe.code === 'ESRCH') fs.unlinkSync(file)
        }
      }
      return null
    }
    return () => fs.rmSync(file, { force: true })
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

  async function processBatch(automatic, background, signal) {
    const guard = () => {
      refresh()
      signal.throwIfAborted()
      if (!active || (automatic && state.mode !== 'auto')) throw new Error('Automation stopped')
    }
    guard()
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
    guard()
    if (!batch.due || !batch.batch?.id || !Array.isArray(batch.records)) throw new Error('No records to review')
    const { id, attempts } = batch.batch
    update({ day: dayOf(now()), used: snapshot().used + 1, error: null,
      retry: automatic ? { id, attempt: attempts } : null })
    setPhase('analyzing')
    const drafts = await model(batch, { signal })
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
    update({ retry: null, error: null, failures: 0,
      pendingExport: merged.length > 0 && state.mode === 'auto', needsExport: state.needsExport || merged.length > 0 },
      { kind: 'review', count: reviewed.length }, ...reviewed)
    changed()
    guard()
    if (automatic && state.pendingExport) await exportChanges(guard)
  }

  function startJob(background) {
    if (!active || !model || loadError) return fail(loadError ?? 'DSH model unavailable', 409)
    if (job || writing || configuring) return fail('Another operation is running', 409)
    const release = acquire()
    if (!release) return fail('Another instance is reflecting', 409)
    refresh()
    const automatic = state.mode === 'auto'
    if ((background && !automatic) || (snapshot().used >= state.dailyLimit && !state.pendingExport)) {
      release()
      return fail('Daily reflection limit reached or automation paused', 409)
    }
    controller = new AbortController()
    const { signal } = controller
    const timeout = setTimeout(() => controller.abort(new Error('DSH reflection timed out')), 120_000)
    timeout.unref?.()
    setPhase('reading')
    job = processBatch(automatic, background, signal).catch((error) => {
      if (active && (!signal.aborted || signal.reason?.name !== 'AbortError') && (!automatic || state.mode === 'auto')) {
        recordError(signal.aborted ? signal.reason : error, automatic)
      }
    }).finally(() => {
      clearTimeout(timeout)
      controller = null
      job = null
      setPhase('idle')
      release()
    })
    return ok(snapshot())
  }

  function check() {
    if (!active || job || writing || configuring) return
    refresh()
    if (state.mode !== 'auto' || !model || loadError || now() < nextCheck) return
    if (!state.pendingExport && (due() !== true || snapshot().used >= state.dailyLimit)) return
    try { startJob(true) } catch (error) { recordError(error, true) }
  }

  async function write(operation, record) {
    if (job || writing) return fail('Another operation is running', 409)
    writing = true
    try {
      const result = await operation()
      if (result.ok) {
        changed()
        refresh()
        record(result.value)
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
    check, snapshot, configure,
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
      return write(() => shortcuts.rollback(id, reason, locale), () => {
        const history = state.history.map((row) => row.id === id ? { ...row, canRollback: false } : row)
        update({ history, needsExport: true, pendingExport: false }, { kind: 'rollback', id, reason })
      })
    },
  }
}
