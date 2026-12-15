import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { die } from './cli-core.mjs'
import { INDEX_MARKER, INDEX_SKILL, descriptionOf, tierOf } from './export.mjs'
import { fingerprintsFor } from './observations.mjs'
import { findProjectRoot } from './scope.mjs'
import { buildMeasuredTasks } from './usage-tasks.mjs'
import { sha256 } from './util.mjs'
import { SKILL_NAME } from './validate.mjs'
import { skillDescriptionUsage } from './views.mjs'

const invalid = () => die('insights --projects requires local project roots with regular files and directories', 2)
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false })
const label = (prefix, value) => `${prefix}-${sha256(value).slice(0, 12)}`

// 逐层检查，避免 realpath 先跟随用户提供的链接。macOS 的临时目录有系统别名。
function localPath(cwd, name) {
  if (typeof name !== 'string' || !name.trim() || /^(?:[a-z]+:)?[\\/]{2}/i.test(name)) invalid()
  let file = path.resolve(cwd, name)
  if (process.platform === 'darwin') file = file.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1')
  const root = path.parse(file).root
  let current = root
  for (const part of file.slice(root.length).split(path.sep)) {
    current = path.join(current, part)
    if (fs.lstatSync(current).isSymbolicLink()) invalid()
  }
  const resolved = fs.realpathSync(file)
  const home = fs.realpathSync(os.homedir())
  const personal = path.join(home, '.nebis')
  if (resolved === home || resolved === personal || resolved.startsWith(personal + path.sep)) invalid()
  return resolved
}

// 显式目录不能回退到上层项目或个人库，也不跟随存储内部指向别处的链接。
function projectRoots(cwd, projects, pricesFile) {
  const roots = new Set()
  if (typeof projects !== 'string') invalid()
  try {
    if (pricesFile !== undefined) {
      pricesFile = localPath(cwd, pricesFile)
      if (!stat(pricesFile).isFile()) invalid()
    }
    for (const name of projects.split(',')) {
      const root = localPath(cwd, name.trim())
      if (roots.has(root)) continue
      const store = path.join(root, '.nebis')
      if (!stat(store)?.isDirectory() || findProjectRoot(root) !== root) invalid()
      if (stat(path.join(store, 'usage.jsonl'))?.isFile() === false || stat(path.join(store, 'stats'))?.isDirectory() === false) invalid()
      if (pricesFile === undefined && stat(path.join(store, 'prices.json'))?.isFile() === false) invalid()
      for (const dir of ['queue', 'stats/recalls', 'stats/boundaries', 'stats/feedback', 'stats/decisions', 'stats/test-results']) {
        const location = path.join(store, dir)
        const info = stat(location)
        if (!info) continue
        if (!info.isDirectory()) invalid()
        for (const file of fs.readdirSync(location, { withFileTypes: true })) {
          if (file.name.endsWith('.jsonl') && !file.isFile()) invalid()
        }
      }
      roots.add(root)
    }
  } catch { invalid() }
  return { roots: [...roots], pricesFile }
}

// 只提供项目层快照，避免预算工具默认加载个人和团队技能。
function skillContext(root, strict, warnings) {
  try {
    const dir = path.join(root, '.nebis', 'skills')
    const costs = new Map()
    const info = stat(dir)
    if (info && !info.isDirectory()) throw new Error()
    for (const entry of info ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      if (entry.isSymbolicLink()) throw new Error()
      if (!entry.isDirectory() || !SKILL_NAME.test(entry.name)) continue
      const file = path.join(dir, entry.name, 'SKILL.md')
      const skill = stat(file)
      if (!skill) continue
      if (!skill.isFile()) throw new Error()
      const text = fs.readFileSync(file, 'utf8')
      if (entry.name === INDEX_SKILL && text.includes(INDEX_MARKER)) continue
      costs.set(entry.name, tierOf(text) === 'core' ? descriptionOf(text, null).length : null)
    }
    const { skills, descChars } = skillDescriptionUsage('project', root, {}, { sources: { project: costs } })
    return { skills, descChars, estimatedTokens: Math.ceil(descChars / 4) }
  } catch {
    if (strict) invalid()
    warnings.add('Could not verify project skill descriptions.')
    return null
  }
}

function groupBy(rows, field) {
  const groups = new Map()
  for (const row of rows) {
    const key = row[field]
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return [...groups].sort(([a], [b]) => String(a).localeCompare(String(b)))
}

function metrics(rows) {
  const priced = rows.filter((r) => r.amount !== null)
  const measured = rows.filter((r) => r.tokens !== null)
  const tokens = measured.reduce((sum, r) => sum + r.tokens, 0)
  const costs = groupBy(priced, 'currency').map(([currency, group]) => {
    const amount = Number(group.reduce((sum, r) => sum + r.amount, 0).toPrecision(15))
    return { currency, tasks: group.length, amount, perTask: Number((amount / group.length).toPrecision(15)) }
  })
  const count = (key) => rows.filter((r) => r[key] === true).length
  return {
    tasks: rows.length, tokenTasks: measured.length, tokens: measured.length && Number.isSafeInteger(tokens) ? tokens : null,
    pricedTasks: priced.length, coverage: rows.length ? Number((priced.length / rows.length).toFixed(4)) : null, costs,
    failedTasks: count('failed'), correctedTasks: count('corrected'),
    acceptedTasks: count('accepted'), acceptanceKnown: rows.filter((r) => r.accepted != null).length,
    firstPassTasks: count('firstPass'), firstPassKnown: rows.filter((r) => r.firstPass != null).length,
  }
}

// 按事件发生月记录复发。同一指纹只在出现于另一个会话后才计作复发。
function observations(summary, group) {
  const source = JSON.stringify([group.project, group.tool, group.source])
  for (const row of group.rows) {
    for (const { hash } of fingerprintsFor(row, source)) {
      summary.signals.push({ hash, session: group.session, ts: new Date(row.ts).toISOString() })
    }
  }
}

function monthly(rows, signals) {
  const months = new Map(groupBy(rows, 'month'))
  const first = new Map()
  const counts = new Map()
  for (const { hash, session, ts } of signals.sort((a, b) => a.ts.localeCompare(b.ts))) {
    const month = ts.slice(0, 7)
    if (!months.has(month)) months.set(month, [])
    if (!counts.has(month)) counts.set(month, { observed: new Set(), repeated: new Set() })
    const set = counts.get(month)
    set.observed.add(session)
    if (!first.has(hash)) first.set(hash, { session, ts })
    const prior = first.get(hash)
    if (prior.session !== session && prior.ts < ts) set.repeated.add(session)
  }
  return [...months.keys()].sort().map((month) => {
    const entries = months.get(month)
    const observed = counts.get(month)?.observed.size ?? 0
    const repeated = counts.get(month)?.repeated.size ?? 0
    return { month, ...metrics(entries), signalSessions: observed, recurringSessions: repeated,
      recurrenceRate: observed ? repeated / observed : null,
      types: groupBy(entries, 'type').map(([type, tasks]) => ({ type, ...metrics(tasks) })) }
  })
}

function knowledgeKey(task, id) {
  const origin = task.knowledgeSources?.[id]
  return label('K', origin ? `${origin}:${id}` : id)
}

function observeKnowledge({ recall, knowledge }, task) {
  const exposed = new Set(task.knowledgeIds)
  const read = new Set(task.readIds)
  const adopted = new Set(task.adoptedIds)
  if (exposed.size || task.exposed) recall.exposedTasks++
  if (read.size || task.used) recall.readTasks++
  if (adopted.size) recall.adoptedTasks++
  for (const key of new Set([...exposed, ...read, ...adopted])) {
    const id = knowledgeKey(task, key)
    if (!knowledge.has(id)) knowledge.set(id, { id, scope: task.knowledgeSources?.[key] ?? null, exposedTasks: 0, readTasks: 0, adoptedTasks: 0, acceptedTasks: 0, flaggedTasks: 0 })
    const item = knowledge.get(id)
    if (exposed.has(key)) item.exposedTasks++
    if (read.has(key)) item.readTasks++
    if (adopted.has(key)) item.adoptedTasks++
    if (!read.has(key) && !adopted.has(key)) continue
    if (task.accepted === true) item.acceptedTasks++
    if (task.failed || task.corrected || task.accepted === false) item.flaggedTasks++
  }
}

export function buildDashboard(scope, cwd, { days, now, projects, pricesFile, tool, model }) {
  const explicit = projects !== undefined
  const input = explicit ? projectRoots(cwd, projects, pricesFile) : { roots: [cwd], pricesFile }
  const source = explicit ? 'project' : scope
  const rows = []
  const warnings = new Set()
  const groups = new Map()
  function register(project) {
    if (!groups.has(project)) groups.set(project, { project, rows: [], signals: [], skillContext: null, knowledge: new Map(), recall: { exposedTasks: 0, readTasks: 0, adoptedTasks: 0 } })
    return groups.get(project)
  }
  let excluded = 0
  for (const [index, root] of input.roots.entries()) {
    const local = source === 'project' ? register(`P${index + 1}`) : null
    if (local) local.skillContext = skillContext(explicit ? root : findProjectRoot(root) ?? root, explicit, warnings)
    const report = buildMeasuredTasks(source, root, { days, now, pricesFile: input.pricesFile, tool, model, onTask(task, group) {
      const summary = local ?? register(`P-${group.project.slice(0, 12)}`)
      const last = [...group.rows, ...group.synced, ...group.prompts].reduce((max, row) => Math.max(max, Date.parse(row.ts)), Date.parse(task.startedAt))
      summary.basis = task.basis
      const model = task.model === 'mixed' ? 'mixed' : task.model ? label('M', task.model) : null
      const skills = [...(group.skills ?? [])].filter((name) => SKILL_NAME.test(name)).map((name) => label('S', name)).sort()
      const { tool, tokens, accepted, failed, corrected, turns, firstPass } = task
      const priced = Number.isFinite(task.amount) && /^[A-Z]{3}$/.test(task.currency)
      const date = new Date(last).toISOString().slice(0, 10)
      const ids = new Set([...task.knowledgeIds, ...task.readIds, ...task.adoptedIds])
      const row = { id: label('T', task.id), date, month: date.slice(0, 7), type: task.type,
        knowledge: [...ids].map((id) => knowledgeKey(task, id)).sort(),
        reasons: Object.keys(task.recall?.reasons ?? {}), skipped: Object.keys(task.recall?.skipped ?? {}),
        project: summary.project, tool, model, skills, tokens, accepted, failed, corrected,
        turns, firstPass, amount: priced ? task.amount : null, currency: priced ? task.currency : null }
      rows.push(row)
      summary.rows.push(row)
      observeKnowledge(summary, task)
      observations(summary, group)
    } })
    excluded += report.excluded
    for (const warning of report.warnings) warnings.add(warning)
  }
  rows.sort((a, b) => b.date.localeCompare(a.date) || a.project.localeCompare(b.project) || a.tool.localeCompare(b.tool))
  const summaries = [...groups.values()].map(({ project, rows, recall, knowledge, skillContext, basis, signals }) => ({
    project, basis: basis ?? null, ...metrics(rows), recall, skillContext,
    knowledge: [...knowledge.values()].sort((a, b) => b.flaggedTasks - a.flaggedTasks || a.id.localeCompare(b.id)),
    models: groupBy(rows, 'model').map(([model, group]) => ({ model, ...metrics(group) })),
    monthly: monthly(rows, signals),
    daily: groupBy(rows, 'date').map(([date, group]) => ({ date, ...metrics(group) })),
  }))
  // 只能在相同计价依据和币种内比较。没有计价记录的项目只留在覆盖率表。
  const costRanking = summaries.flatMap((item) => item.costs.map((cost) => ({
    project: item.project, basis: item.basis, totalTasks: item.tasks, ...cost,
  }))).sort((a, b) => a.basis.localeCompare(b.basis) || a.currency.localeCompare(b.currency) ||
    b.amount - a.amount || a.project.localeCompare(b.project))
  return { projects: [...groups.keys()], rows, summaries, costRanking, excluded, warnings: [...warnings].sort() }
}
