import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const tool = 'deepseek-harness'
const exportArgs = ['export', '--tool', tool]
const generated = ['memory', 'index']
const language = (locale) => locale === 'zh' ? ['--locale', 'zh'] : locale === 'en' ? ['--locale', 'en'] : []
const strings = (values) => Array.isArray(values) ? values.filter((item) => typeof item === 'string') : []

function refuse(message, code) {
  throw Object.assign(new Error(message), { code })
}

function checked(result) {
  if (!result?.ok || !result.value) refuse(result?.error || 'Invalid nebis response', result?.code)
  return result.value
}

function shortcut(fn) {
  return async (...args) => {
    try {
      return { ok: true, value: await fn(...args) }
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err), ...(Number.isInteger(err?.code) ? { code: err.code } : {}) }
    }
  }
}

function validText(value, limit) {
  return typeof value === 'string' && value.length <= limit && value.trim() !== '' &&
    !value.trimStart().startsWith('-') && !/[\u0000-\u001f\u007f]/.test(value)
}

function exportRoot(data, scope, dryRun) {
  const target = data.targets?.[0]
  if (data.scope !== scope || data.dryRun !== dryRun || data.uninstall !== false ||
      data.targets?.length !== 1 || target?.id !== tool || !path.isAbsolute(target.root) ||
      path.basename(target.root) !== 'skills' || path.basename(path.dirname(target.root)) !== '.dsh' ||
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
  return target.root
}

function digestFile(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile()) refuse(`Expected a regular file at ${file}`)
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function previewExport(data, scope, root, teamRoot) {
  const store = path.resolve(root, '..', '..', '.nebis')
  const links = [...data.plans]
  const changes = []
  const conflicts = []
  const files = new Set([path.join(store, 'memory.jsonl')])
  const skillFile = (dir, name) => path.join(dir, 'skills', name, 'SKILL.md')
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

function verifyWrite(data, scope, changes) {
  const root = exportRoot(data, scope, false)
  const actual = []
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

export function createShortcuts({ run, scope }) {
  const confirmations = new Map()
  const call = async (args) => checked(await run(args))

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
    today: shortcut(async (locale) => {
      const flags = language(locale)
      const [status, result] = await Promise.all([call(['status', ...flags]), run(['today', ...flags])])
      const day = result.ok && result.value?.scope === scope ? result.value : null
      const warnings = day ? strings(day.warnings) : [result.error || 'nebis today unavailable']
      return {
        scope, counter: status.counters?.[scope]?.n ?? status.counter?.n ?? null,
        threshold: status.config?.N_TASKS ?? null, due: status.reflectionDue ?? null,
        batch: status.batch?.id ?? null, learnable: status.learnableInWindow ?? null,
        tasks: day?.tasks?.tasks ?? null, pending: day?.pending?.total ?? null, proposals: day?.proposals ?? null,
        actions: strings(day?.actions?.map((item) => item.command)), warnings, degraded: !day,
      }
    }),

    doctor: shortcut(async (locale) => {
      const data = await call(['doctor', ...language(locale)])
      const row = data.adapters?.find((item) => item.id === tool)
      if (!row) refuse('DSH adapter not found in nebis doctor')
      return {
        status: row.status, verdict: row.verdict ?? row.status, recorded: row.recorded ?? 0,
        lastSeen: row.lastSeen ?? null, version: row.packageVersion ?? null,
        warnings: strings([row.note, data.kernel?.pathWarning, ...(row.gaps ?? [])]),
      }
    }),

    search: shortcut(async (query, locale) => {
      if (!validText(query, 1000)) refuse('Invalid recall query', 2)
      const data = await call(['recall', query.trim(), ...language(locale)])
      const hits = data.hits.map(({ kind, id, scope, text, score }) => ({ kind, name: id, scope, text, score }))
      return { hits, warnings: strings(data.warnings) }
    }),

    preview: shortcut(async () => {
      const { value, fingerprint } = await plan()
      let token = null
      if (value.changes.length && !value.conflicts.length) {
        token = randomUUID()
        if (confirmations.size >= 32) confirmations.delete(confirmations.keys().next().value)
        confirmations.set(token, { fingerprint, expires: Date.now() + 5 * 60_000 })
      }
      return { ...value, token }
    }),

    apply: shortcut(async (token, beforeWrite) => {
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

    rollback: shortcut(async (id, reason, locale) => {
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
