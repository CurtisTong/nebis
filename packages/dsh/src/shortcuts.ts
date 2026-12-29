import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const tool = 'deepseek-harness'
const exportArgs = ['export', '--tool', tool]
const generated = ['memory', 'index']
const language = (locale: any) => locale === 'zh' ? ['--locale', 'zh'] : locale === 'en' ? ['--locale', 'en'] : []
const strings = (values: any) => Array.isArray(values) ? values.filter((item: any) => typeof item === 'string') : []

function refuse(message: any, code: any = undefined) {
  throw Object.assign(new Error(message), { code })
}

function checked(result: any) {
  if (!result?.ok || !result.value) refuse(result?.error || 'Invalid nebis response', result?.code)
  return result.value
}

function shortcut(fn: any) {
  return async (...args: any[]) => {
    try {
      return { ok: true, value: await fn(...args) }
    } catch (err: any) {
      return { ok: false, error: String(err?.message ?? err), ...(Number.isInteger(err?.code) ? { code: err.code } : {}) }
    }
  }
}

// 插件与内核必须同版：新命令只存在于配套版本，混装时静默降级最容易被当成“没有数据”。
const pluginVersion = (() => {
  try {
    const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
    return typeof version === 'string' && /^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version) ? version : null
  } catch { return null }
})()

// 无法读取内核版本时不推断不一致，避免把探测失败报成版本问题。
// RFC-0002 起插件与 CLI 独立 SemVer：0.6.3 的 CLI 配 0.6.2 的插件是正常的，
// 不能再按“必须同版”报错。只有 CLI 比插件旧（可能缺少插件依赖的命令）才提示。
function parseSemver(value: any) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(typeof value === 'string' ? value : '')
  return match ? match.slice(1, 4).map(Number) : null
}

function isOlder(kernel: any, plugin: any) {
  for (let i: any = 0; i < 3; i += 1) {
    if (kernel[i] !== plugin[i]) return kernel[i] < plugin[i]
  }
  return false
}

function compatibility(kernel: any) {
  const known = typeof kernel === 'string' && /^\d+\.\d+\.\d+(?:[-+].*)?$/.test(kernel)
  const current = known ? parseSemver(kernel) : null
  const expected = parseSemver(pluginVersion)
  return {
    pluginVersion,
    kernelVersion: known ? kernel : null,
    versionMismatch: Boolean(current && expected && isOlder(current, expected)),
  }
}

function validText(value: any, limit: any) {
  return typeof value === 'string' && value.length <= limit && value.trim() !== '' &&
    !value.trimStart().startsWith('-') && !/[\u0000-\u001f\u007f]/.test(value)
}

function exportRoot(data: any, scope: any, dryRun: any) {
  const target = data.targets?.[0]
  if (data.scope !== scope || data.dryRun !== dryRun || data.uninstall !== false ||
      data.targets?.length !== 1 || target?.id !== tool || !path.isAbsolute(target.root) ||
      path.basename(target.root) !== 'skills' || path.basename(path.dirname(target.root)) !== '.dsh' ||
      !Array.isArray(data.plans) || generated.some((key: any) => !Number.isInteger(data[key]?.entries))) {
    refuse('Cannot verify the DSH export scope or target')
  }
  for (const plan of data.plans) {
    // 内核清理失效链接时可能省略 target，此时仍须逐项核对目标路径。
    if ((plan.target != null && plan.target !== tool) || path.dirname(plan.dest) !== target.root ||
        path.basename(plan.dest) !== plan.skill || !path.isAbsolute(plan.source)) {
      refuse('Unexpected DSH export path')
    }
  }
  return target.root
}

function digestFile(file: any) {
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile()) refuse(`Expected a regular file at ${file}`)
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function previewExport(data: any, scope: any, root: any, teamRoot: any) {
  const store = path.resolve(root, '..', '..', '.nebis')
  const links = [...data.plans]
  const changes: any[] = []
  const conflicts: any[] = []
  const files = new Set([path.join(store, 'memory.jsonl')])
  const skillFile = (dir: any, name: any) => path.join(dir, 'skills', name, 'SKILL.md')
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
    if (dir && (!dir.isDirectory() || (remove && fs.readdirSync(source).some((name: any) => name !== 'SKILL.md')))) {
      conflicts.push({ skill, action: 'conflict', dest: source, reason: 'Generated skill directory contains unmanaged content' })
      continue
    }
    const action = remove ? 'remove' : exists ? 'update' : 'create'
    changes.push({ skill, action, dest: file, reason: null })
    const index = links.findIndex((plan: any) => plan.skill === skill)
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
  const contents = [...files].map((file: any) => [file, digestFile(file)])
  const fingerprint = createHash('sha256').update(JSON.stringify([data, value, contents])).digest('hex')
  return { value, fingerprint }
}

function verifyWrite(data: any, scope: any, changes: any) {
  const root = exportRoot(data, scope, false)
  const actual: any[] = []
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
  const expected = changes.map(({ dest, action }: any) => [dest,
    path.dirname(dest) !== root && action !== 'remove' ? 'write' : action])
  if (JSON.stringify(actual.sort()) !== JSON.stringify(expected.sort())) refuse('DSH export differed from the preview')
}

const taskIdPattern = /^[a-f0-9]{24}$/
const reviewPattern = /^[a-f0-9]{64}$/
const matches = (pattern: any, value: any) => typeof value === 'string' && pattern.test(value)
const number = (value: any) => Number.isFinite(value) && value >= 0 ? value : null
const currency = (value: any) => matches(/^[A-Z]{3}$/, value) ? value : null
const timestamp = (value: any) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null

// 只传可辨认的任务元数据。提示词、目录、测试文件、会话名和原始记录留在内核。
function taskSummary(row: any) {
  if (!matches(taskIdPattern, row?.taskId)) refuse('Invalid task id')
  return {
    taskId: row.taskId, startedAt: timestamp(row.startedAt), endedAt: timestamp(row.endedAt),
    tool: matches(/^(?:deepseek-harness|opencode|claude-code|codex|cursor|zcode|custom-[a-f0-9]{24})$/, row.tool) ? row.tool : null,
    type: ['simple-qa', 'complex-dev', 'bugfix', 'review', 'test', 'default'].includes(row.type) ? row.type : null,
    corrected: row.corrected === true, accepted: typeof row.accepted === 'boolean' ? row.accepted : null,
    test: ['passed', 'failed'].includes(row.testResult?.status) ? row.testResult.status : null,
  }
}

function versionSummary(row: any) {
  const { knowledgeId, state, action, tasks, effects, adoption } = row
  if (!matches(/^(?:memory:[a-zA-Z0-9][\w-]{0,63}|skill:[a-z0-9][a-z0-9-]{0,63})@[a-f0-9]{12}$/, knowledgeId)) refuse('Invalid knowledge id')
  return {
    knowledgeId, state: ['active', 'expired'].includes(state) ? state : 'unverified',
    action: matches(/^[a-z-]{1,40}$/, action) ? action : null,
    exposedTasks: number(effects?.tasks), assignedReads: number(effects?.readTasks),
    unattributed: number(effects?.unattributedExposures),
    exposed: number(effects?.sessions), read: number(row.readSessions), adopted: number(adoption?.adopted),
    recurring: number(adoption?.recurringSessions), followed: number(adoption?.followUpSessions),
    count: number(tasks?.count), mixed: number(tasks?.mixed), accepted: number(tasks?.acceptance?.accepted),
    known: number(tasks?.acceptance?.known), failed: number(tasks?.failed), corrected: number(tasks?.corrected),
    tokens: number(tasks?.tokens), humanMinutes: number(tasks?.humanMinutes), maintenanceMinutes: number(tasks?.maintenanceMinutes),
    currency: currency(tasks?.currency), amount: number(tasks?.amount),
    basis: ['estimate', 'scenario'].includes(tasks?.basis) ? tasks.basis : null,
    rows: Array.isArray(tasks?.rows) ? tasks.rows.slice(0, 10).map(taskSummary) : null,
  }
}

export function createShortcuts({ run, scope, runFeedback = run, taskProject = null, readReceipt = () => null, now = Date.now }: any) {
  const confirmations = new Map()
  const decisions = new Map()
  const governance = new Map()
  const call = async (args: any) => checked(await run(args))

  async function plan() {
    const result = await run([...exportArgs])
    // 冲突会让内核以 5 退出，但仍有完整的预演可供展示。
    const data = result?.code === 5 && result.value ? result.value : checked(result)
    const root = exportRoot(data, scope, true)
    const teamRoot = scope === 'project' && data.index.names?.length ? (await call(['status'])).team?.root : null
    const preview = previewExport(data, scope, root, teamRoot)
    if (result.code && !preview.value.conflicts.length) refuse('DSH export preview failed', result.code)
    return preview
  }

  return {
    receipt() {
      return readReceipt()
    },

    corrections: shortcut(async () => {
      const data = checked(await runFeedback(['corrections']))
      if (data.scope !== scope || !matches(taskIdPattern, data.project) || !Array.isArray(data.candidates) ||
          !Array.isArray(data.rules)) refuse('Cannot verify correction scope')
      return { ...data, taskProject }
    }),

    correctionPreview: shortcut(async (decision: any) => {
      if (!decision || typeof decision !== 'object' || decision.reviewToken !== undefined) refuse('Invalid decision')
      const preview = checked(await runFeedback(['corrections', 'review'], decision))
      if (preview.scope !== scope || preview.written !== false || preview.decision?.id !== decision.id ||
          !matches(reviewPattern, preview.reviewToken)) refuse('Cannot verify correction')
      const token = randomUUID()
      if (decisions.size >= 32) decisions.delete(decisions.keys().next().value)
      decisions.set(token, { decision: { ...decision, reviewToken: preview.reviewToken }, expires: now() + 300000 })
      return { scope, taskProject, token, decision: preview.decision, next: preview.next, claim: preview.claim }
    }),

    correctionConfirm: shortcut(async (token: any) => {
      const pending = decisions.get(token)
      decisions.delete(token)
      if (!pending || pending.expires <= now()) refuse('Refresh the correction')
      const saved = checked(await runFeedback(['corrections', 'review', '--write'], pending.decision))
      if (saved.scope !== scope || saved.written !== true || saved.reviewToken !== pending.decision.reviewToken) refuse('Cannot verify decision')
      return { scope, taskProject, proposalId: saved.proposalId, next: saved.next }
    }),

    governInspect: shortcut(async (ids: any) => {
      const data = checked(await runFeedback(['knowledge', 'inspect'], { ids }))
      if (data.scope !== scope || data.written !== false || !Array.isArray(data.sources) ||
          data.sources.length !== ids?.length || data.sources.some((row: any, i: any) => row.id !== ids[i] || typeof row.text !== 'string')) {
        refuse('Cannot verify knowledge versions')
      }
      return { scope, taskProject, sources: data.sources.map(({ id, text }: any) => ({ id, text })) }
    }),

    governPreview: shortcut(async (decision: any) => {
      if (!decision || decision.reviewToken !== undefined || !Array.isArray(decision.ids)) refuse('Invalid decision')
      const preview = checked(await runFeedback(['knowledge', 'govern'], decision))
      if (preview.scope !== scope || preview.action !== decision.action || preview.written !== false ||
          JSON.stringify(preview.ids) !== JSON.stringify(decision.ids)) {
        refuse('Cannot verify governance preview')
      }
      const token = randomUUID()
      if (preview.reviewToken === null && preview.next) return { scope, taskProject, decision, next: preview.next, token: null }
      if (!matches(reviewPattern, preview.reviewToken)) refuse('Missing governance token')
      if (governance.size >= 32) governance.delete(governance.keys().next().value)
      governance.set(token, { decision: { ...decision, reviewToken: preview.reviewToken }, expires: now() + 300000 })
      return { scope, taskProject, token, decision, next: preview.next ?? null, risk: preview.risk ?? null,
        restored: decision.action === 'restore' ? preview.after?.map(({ id, text }: any) => ({ id, text })) : null }
    }),

    governConfirm: shortcut(async (token: any) => {
      const pending = governance.get(token)
      governance.delete(token)
      if (!pending || pending.expires <= now()) refuse('Refresh knowledge')
      const { decision } = pending
      const saved = checked(await runFeedback(['knowledge', 'govern', '--write'], decision))
      if (saved.scope !== scope || saved.action !== decision.action || saved.written !== true ||
          JSON.stringify(saved.ids) !== JSON.stringify(decision.ids)) refuse('Cannot verify knowledge change')
      return { scope, taskProject, action: saved.action, ids: saved.ids, next: saved.next ?? null, proposalId: saved.proposalId ?? null }
    }),

    knowledge: shortcut(async () => {
      const data = checked(await runFeedback(['knowledge', '--days', '30']))
      if (data.scope !== scope || !Array.isArray(data.versions)) refuse('Cannot verify knowledge scope')
      const { items = [], policies = [], history = [] } = data.governance ?? {}
      return { scope, taskProject, versions: data.versions.map(versionSummary), incomplete: !!data.warnings?.length,
        governance: data.governance ? {
          items: items.map(({ kind, ids, action, evidence }: any) => ({ kind, ids, action, tool: evidence?.tool, sessions: number(evidence?.sessions) })),
          policies: policies.map(({ id, action, at }: any) => ({ id, action, at })),
          history: history.map(({ id, action, at, canRestore }: any) => ({ id, action, at, canRestore })),
        } : null }
    }),

    today: shortcut(async (locale: any) => {
      const flags = language(locale)
      // 仅在目录与报告目录不同时单独查询重复纠正，读取失败不能借用另一目录的计数。
      const separate = scope === 'user' && runFeedback !== run
      const [status, result, directoryReview] = await Promise.all([
        call(['status', ...flags]),
        run(['today', ...flags]),
        separate ? runFeedback(['corrections']).catch(() => null) : null,
      ])
      const day = result.ok && result.value?.scope === scope ? result.value : null
      const warnings = day ? strings(day.warnings) : [result.error || 'nebis today unavailable']
      return {
        scope, counter: status.counters?.[scope]?.n ?? status.counter?.n ?? null,
        threshold: status.config?.N_TASKS ?? null, due: status.reflectionDue ?? null,
        batch: status.batch?.id ?? null, learnable: status.learnableInWindow ?? null,
        corrections: separate
          ? number(directoryReview?.ok && directoryReview.value?.candidates?.length)
          : number(day?.corrections ?? day?.actions?.find((item: any) => item.action === 'review-corrections')?.count),
        taskProject, proposals: day?.proposals ?? null,
        actions: strings(day?.actions?.map((item: any) => item.command)), warnings, degraded: !day,
        ...compatibility(status.version),
      }
    }),

    doctor: shortcut(async (locale: any) => {
      const data = await call(['doctor', ...language(locale)])
      const row = data.adapters?.find((item: any) => item.id === tool)
      if (!row) refuse('DSH adapter not found in nebis doctor')
      return {
        status: row.status, verdict: row.verdict ?? row.status, recorded: row.recorded ?? 0,
        lastSeen: row.lastSeen ?? null, version: row.packageVersion ?? null,
        warnings: strings([row.note, data.kernel?.pathWarning, ...(row.gaps ?? [])]),
        ...compatibility(row.packageVersion),
      }
    }),

    search: shortcut(async (query: any, locale: any) => {
      if (!validText(query, 1000)) refuse('Invalid recall query', 2)
      const data = await call(['recall', query.trim(), ...language(locale)])
      const hits = data.hits.map(({ kind, id, scope, text, score }: any) => ({ kind, name: id, scope, text, score }))
      return { hits, warnings: strings(data.warnings) }
    }),

    preview: shortcut(async ({ issueToken = true }: any = {}) => {
      const { value, fingerprint } = await plan()
      let token: any = null
      if (issueToken && value.changes.length && !value.conflicts.length) {
        token = randomUUID()
        if (confirmations.size >= 32) confirmations.delete(confirmations.keys().next().value)
        confirmations.set(token, { fingerprint, expires: Date.now() + 5 * 60_000 })
      }
      return { ...value, token }
    }),

    apply: shortcut(async (token: any, beforeWrite: any) => {
      const confirmed = confirmations.get(token)
      confirmations.delete(token)
      if (!confirmed || confirmed.expires <= Date.now()) refuse('Preview the DSH export again', 2)
      const { value, fingerprint } = await plan()
      if (value.conflicts.length || fingerprint !== confirmed.fingerprint) refuse('DSH export changed. Preview again', 3)
      beforeWrite?.()
      const result = await run([...exportArgs, '--write'])
      const written = checked(result)
      if (result.code) refuse('DSH export failed', result.code)
      verifyWrite(written, scope, value.changes)
      const after = await plan()
      if (after.value.changes.length || after.value.conflicts.length) refuse('DSH export is incomplete')
      return { scope, tool, applied: value.changes.length, changes: value.changes, memory: value.memory }
    }),

    rollback: shortcut(async (id: any, reason: any, locale: any) => {
      if (typeof id !== 'string' || !/^p-\d{8}-\d{3}$/.test(id) || !validText(reason, 500)) {
        refuse('Invalid proposal id or rollback reason', 2)
      }
      const flags = language(locale)
      const { storeScope, bucket, proposal, merge } = await call(['trace', id, '--kind', 'proposal', ...flags])
      if (storeScope !== scope || bucket !== 'merged' || proposal?.id !== id || proposal.status !== 'merged' ||
          proposal.scope !== 'memory' || proposal.action !== 'add' || !proposal.memoryId ||
          merge?.kind !== 'memory' || merge.id !== proposal.memoryId || !merge.present || merge.status !== 'merged' || merge.supersedes) {
        refuse('Only a merged memory addition can be rolled back', 3)
      }
      const result = await call(['proposal', 'rollback', id, '--reason', reason.trim(), ...flags])
      if (result.id !== id || result.rolledBack !== true) refuse('Cannot verify the rollback')
      return { id, rolledBack: true }
    }),
  }
}
