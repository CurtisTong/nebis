/**
 * Build the team account from `nebis analytics` reports.
 *
 * The format document ends with "a collector, in outline"; this is that
 * collector. It is deliberately a file-to-file program: reports in, one ledger
 * out, no socket, no model call. Everything here is a decision the format
 * document already made — this module's job is to make the refusals explicit
 * rather than to be clever.
 */

import fs from 'node:fs'
import path from 'node:path'

import { ANALYTICS_FORMAT, ANALYTICS_FORMAT_VERSION, loadSchema, validateReport } from './schema.mjs'
import { mergeReports } from './merge.mjs'
import { DEVIATIONS } from './rules.mjs'

export const LEDGER_FORMAT = 'nebis.ledger'
export const LEDGER_FORMAT_VERSION = 1

/** Which kernel behaviour a report describes. Patches may change counting. */
export function kernelBehaviour(version) {
  const parts = String(version ?? '').split('.')
  return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : String(version ?? 'unknown')
}

export class Refusal extends Error {
  constructor(file, reason) {
    super(reason)
    this.name = 'Refusal'
    this.file = file
  }
}

/**
 * Collect candidate report files from files, directories, or a mix.
 *
 * `exclude` exists because the natural invocation writes the ledger beside the
 * reports it read (`--from ./reports --out ./reports/ledger.json`). Without it
 * the program refuses its own output on the next run and reports a lower bound
 * that is not one.
 */
export function collectReportFiles(inputs, cwd = process.cwd(), exclude = []) {
  const skip = new Set(exclude.map((file) => path.resolve(cwd, file)))
  const files = []
  for (const input of inputs) {
    const resolved = path.resolve(cwd, input)
    let stat
    try {
      stat = fs.statSync(resolved)
    } catch {
      throw new Refusal(input, 'does not exist')
    }
    if (stat.isDirectory()) {
      const found = fs
        .readdirSync(resolved)
        .filter((name) => name.endsWith('.json'))
        .sort()
        .map((name) => path.join(resolved, name))
        .filter((file) => !skip.has(file))
      if (found.length === 0) throw new Refusal(input, 'directory holds no .json report')
      files.push(...found)
      continue
    }
    if (skip.has(resolved)) continue
    files.push(resolved)
  }
  return files
}

/**
 * Read and refuse. A report is taken into the account only if the collector can
 * fully account for it; anything else is recorded as a refusal with its reason,
 * because a silently dropped report is a smaller number that looks like a
 * measurement.
 */
export function readReports(files, schema = loadSchema()) {
  const accepted = []
  const refusals = []
  const ignored = []
  for (const file of files) {
    let raw
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch (err) {
      refusals.push({ file, reason: `cannot be read (${err.code ?? err.message})` })
      continue
    }
    let report
    try {
      report = JSON.parse(raw)
    } catch (err) {
      refusals.push({ file, reason: `is not JSON (${err.message})` })
      continue
    }
    // A ledger is a collector's own output. It is expected to sit beside the
    // reports it was built from, and it is not an input — recognising it and
    // skipping it is different from refusing a file whose format is unknown.
    if (report?.format === LEDGER_FORMAT) {
      ignored.push({ file, reason: 'is a ledger, not a report' })
      continue
    }
    // A collector that does not recognise `format` must refuse rather than
    // guess: a report it half understands produces numbers that look measured.
    if (report?.format !== ANALYTICS_FORMAT) {
      refusals.push({ file, reason: `format is ${JSON.stringify(report?.format)}, not ${JSON.stringify(ANALYTICS_FORMAT)}` })
      continue
    }
    if (report.formatVersion !== ANALYTICS_FORMAT_VERSION) {
      refusals.push({
        file,
        reason: `formatVersion is ${JSON.stringify(report.formatVersion)}, this ledger reads ${ANALYTICS_FORMAT_VERSION}`,
      })
      continue
    }
    const problems = validateReport(report, schema)
    if (problems.length > 0) {
      const head = problems
        .slice(0, 3)
        .map((problem) => `${problem.pointer || 'root'} ${problem.message}`)
        .join('; ')
      refusals.push({
        file,
        reason: `does not match the schema (${problems.length} problem${problems.length === 1 ? '' : 's'}): ${head}`,
      })
      continue
    }
    accepted.push({ file, report })
  }
  return { accepted, refusals, ignored }
}

/**
 * Reports are comparable only inside one window and one scope.
 *
 * Mixing a 30-day report into a 180-day account reports a bigger number and a
 * lie; mixing a user-scope report (which spans repositories) into a project
 * account double-counts the turns that belong to the project. Both are refused
 * with the fix in the message, because the caller can always re-run the kernel
 * with one window.
 */
export function checkComparable(reports, { days, scope } = {}) {
  const windows = new Map()
  const scopes = new Map()
  for (const { file, report } of reports) {
    windows.set(report.days, [...(windows.get(report.days) ?? []), file])
    scopes.set(report.scope, [...(scopes.get(report.scope) ?? []), file])
  }
  if (days !== undefined && windows.size > 0 && !windows.has(days)) {
    return `window --days ${days} matched no report (found ${[...windows.keys()].join(', ')})`
  }
  if (days === undefined && windows.size > 1) {
    const detail = [...windows.entries()].map(([value, files]) => `${value}d: ${files.length}`).join(', ')
    return `reports cover different windows (${detail}); re-run the kernel with one --days and merge those`
  }
  if (scope === undefined && scopes.size > 1) {
    const detail = [...scopes.entries()].map(([value, files]) => `${value}: ${files.length}`).join(', ')
    return `reports mix scopes (${detail}); a project account and a user account are never merged`
  }
  if (scope !== undefined && !scopes.has(scope)) {
    return `scope --scope ${scope} matched no report (found ${[...scopes.keys()].join(', ')})`
  }
  return null
}

// 递归规范对象键序，保留数组顺序。无机器标签的报告也能按完整内容去重。
function snapshotKey(report) {
  return JSON.stringify(report, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
  })
}

// 已选定 scope 和 days。仅在显式机器标签和原始存储 ID 一致时比较快照时间。
function selectSnapshots(items, ignored, refusals) {
  const seen = new Set()
  const latest = new Map()
  const snapshots = []
  for (const item of items) {
    const { file, report } = item
    const snapshot = snapshotKey(report)
    if (seen.has(snapshot)) {
      ignored.push({ file, reason: 'duplicate report' })
      continue
    }
    seen.add(snapshot)
    const label = report.machine.label?.trim()
    const key = label ? JSON.stringify([label, report.project.id]) : null
    const at = Date.parse(report.generatedAt)
    if (key && Number.isFinite(at)) {
      const current = latest.get(key)
      if (!current || at > current.at) latest.set(key, { at, conflict: false })
      else if (at === current.at) current.conflict = true
    }
    snapshots.push({ item, key, at })
  }
  const selected = []
  for (const { item, key, at } of snapshots) {
    const current = latest.get(key)
    if (current && at < current.at) {
      ignored.push({ file: item.file, reason: 'older snapshot of the same labelled machine and store' })
    } else if (current?.conflict && at === current.at) {
      // 最新时间相同但内容不同，不能按输入顺序选一份，也不能回退到旧快照。
      refusals.push({ file: item.file, reason: 'conflicting snapshots of the same labelled machine and store at the latest timestamp' })
    } else selected.push(item)
  }
  return selected
}

function machineLabel(report) {
  const label = report?.machine?.label
  if (typeof label === 'string' && label !== '') return label
  const parts = [report?.machine?.platform, report?.machine?.arch].filter((part) => typeof part === 'string' && part !== '')
  return parts.length > 0 ? parts.join('-') : 'unlabelled'
}

/**
 * The per-machine rows. These are `not-aggregated` fields: they are shown one
 * machine at a time and never summed, so the ledger keeps them as provenance
 * instead of folding them into the team number.
 */
function machineRow({ file, report }, projectKey) {
  return {
    file,
    label: machineLabel(report),
    platform: report.machine?.platform ?? null,
    arch: report.machine?.arch ?? null,
    node: report.machine?.node ?? null,
    kernel: report.kernel?.version ?? null,
    projectId: report.project?.id ?? null,
    projectKey,
    generatedAt: report.generatedAt,
    records: report.records?.total ?? 0,
    learnable: report.records?.learnable ?? 0,
    warnings: Array.isArray(report.warnings) ? report.warnings.length : 0,
    promotionRoots: report.promotion?.roots ?? [],
  }
}

/**
 * The L4 evidence block.
 *
 * The 上报 asks for seven measured items. Five of them are functions of the
 * merged account; the other two are named here as `not-carried` rather than
 * quietly omitted, because a metric that is missing and a metric that is zero
 * must not look the same to a reviewer.
 */
export function evidenceBlock(account, { days }) {
  const records = account.records ?? {}
  const skills = account.skills ?? {}
  const proposals = account.proposals ?? {}
  const replay = account.replay ?? {}
  const agents = Array.isArray(account.agents) ? account.agents : []
  const decay = account.decay ?? {}

  const total = records.total ?? 0
  const learnable = records.learnable ?? 0
  const current = new Set(skills.names ?? [])
  const fresh = new Set((decay.fresh ?? []).map((row) => row.name).filter((name) => current.has(name)))
  const survival = current.size ? fresh.size / current.size : null
  const verdicts = replay.window ?? {}
  const decisive = (verdicts.improved ?? 0) + (verdicts.tie ?? 0) + (verdicts.regressed ?? 0)
  const monthly = days > 0 && Number.isInteger(proposals.mergedInWindow) ? proposals.mergedInWindow * 30 / days : null
  const verified = agents.filter((row) => (row.verified ?? 0) >= 3).length

  return [
    {
      id: 'capture-coverage',
      label: '采集覆盖率（含可学习信号的记录占比）',
      value: total === 0 ? null : Number((learnable / total).toFixed(4)),
      target: 0.4,
      status: total === 0 ? 'not-carried' : learnable / total >= 0.4 ? 'met' : 'below',
      source: 'records.learnable / records.total',
      note: '上报模版的口径是 ≥40%。这个数是内核按信号等级算的，不是自述。',
    },
    {
      id: 'loop-closure',
      label: '闭环率（每月合并的提案数）',
      value: monthly === null ? null : Number(monthly.toFixed(2)),
      target: 5,
      status: monthly === null ? 'not-carried' : monthly >= 5 ? 'met' : 'below',
      source: 'proposals.mergedInWindow × 30 / days',
      note: '按窗口内的合并事件折算，含后续回滚。缺少窗口计数时无法判断。',
    },
    {
      id: 'change-effectiveness',
      label: '窗口内可比较回放的改善占比',
      value: decisive === 0 ? null : Number((verdicts.improved / decisive).toFixed(4)),
      target: null,
      status: decisive === 0 ? 'not-carried' : 'measured',
      source: 'replay.window.improved / (improved + tie + regressed)',
      note: '排除未评分基线及无效回放。缺少窗口数据或可比较回放时无法测量。回放结果不能证明采纳后产生了收益。',
    },
    {
      id: 'skill-survival',
      label: '当前技能近 30 天读取占比',
      value: survival === null ? null : Number(survival.toFixed(4)),
      target: 0.6,
      status: survival === null ? 'not-carried' : survival >= 0.6 ? 'met' : 'below',
      source: '|decay.fresh ∩ skills.names| / |skills.names|',
      note: '按收集方时钟和最新读取时间重算，仅统计仍存在的技能名。读取记录无法证明技能有效。',
    },
    {
      id: 'reach',
      label: '覆盖面（机器数 / 项目数 / 适配器数 / 技能数）',
      value: {
        machines: account.__machines ?? null,
        projects: account.__projects ?? 0,
        adapters: agents.length,
        skills: skills.total ?? 0,
      },
      target: { machines: 3, projects: 2 },
      status: account.__machines == null ? 'not-carried'
        : account.__machines >= 3 && account.__projects >= 2 ? 'met'
          : account.__machines > 1 ? 'partial' : 'below',
      source: 'machine.label / project.id (or mapped project)',
      note: '机器按显式标签去重。多个来源缺少完整标签时机器数未知。标签不能证明实际人数。',
    },
    {
      id: 'trust-verification',
      label: '可信度（验证等级 ≥3 的适配器数 / 警告数）',
      value: { verifiedAdapters: verified, adapters: agents.length, warnings: (account.warnings ?? []).length },
      target: null,
      status: (account.warnings ?? []).length > 0 ? 'lower-bound' : 'measured',
      source: 'agents[].verified ≥ 3；warnings[] 长度',
      note: '有 warnings 的报告是下界：读不到的行从每个计数里都缺，不是「没发生」。',
    },
    {
      id: 'business-metric',
      label: '销售业务指标（下单返工率 / 审批一次通过率 / 首次接触回复率）',
      value: null,
      target: null,
      status: 'not-carried',
      source: '不在本格式内',
      note: '这三个指标来自业务埋点，analytics 格式明确不携带业务数据。需在业务侧同口径埋点后另附。',
    },
  ]
}

/**
 * Build the ledger.
 *
 * @param {object} options
 * @param {string[]} options.inputs files or directories of reports
 * @param {Map<string,string>} [options.projectMap] project.id → team project key
 * @param {Date} [options.clock] the collector's clock, used for `decay`
 */
export function buildLedger({
  inputs,
  projectMap = new Map(),
  clock = new Date(),
  days,
  scope,
  cwd = process.cwd(),
  exclude = [],
}) {
  const schema = loadSchema()
  const files = collectReportFiles(inputs, cwd, exclude)
  const { accepted, refusals, ignored } = readReports(files, schema)

  const refusalsOut = [...refusals]
  const comparableProblem = checkComparable(accepted, { days, scope })
  if (comparableProblem !== null) {
    // Not a per-file refusal: the whole collection is unusable, and saying which
    // file is at fault would suggest that dropping it would fix the account.
    return { error: comparableProblem, ledger: null, refusals: refusalsOut }
  }
  if (accepted.length === 0) {
    return { error: 'no usable report', ledger: null, refusals: refusalsOut }
  }

  // `--days` / `--scope` select rather than merely validate: a caller with a
  // mixed pile of reports wants the account for one window, not an error telling
  // them to go and re-run the kernel.
  const selected = accepted.filter(
    (item) => (days === undefined || item.report.days === days) && (scope === undefined || item.report.scope === scope),
  )
  if (selected.length === 0) {
    return { error: 'no report matched the requested window and scope', ledger: null, refusals: refusalsOut }
  }
  const usable = selectSnapshots(selected, ignored, refusalsOut)
  if (usable.length === 0) {
    return { error: 'no usable report after refusing conflicting snapshots', ledger: null, refusals: refusalsOut }
  }

  const context = { clock }
  const windowDays = days ?? usable[0].report.days
  const selectedScope = scope ?? usable[0].report.scope

  // Group by (scope, kernel behaviour, project key): two behaviours are never
  // averaged, and two projects are two accounts.
  const groups = new Map()
  for (const item of usable) {
    const projectKey = projectMap.get(item.report.project?.id) ?? item.report.project?.id ?? 'unknown'
    const key = `${selectedScope}\u0000${kernelBehaviour(item.report.kernel?.version)}\u0000${projectKey}`
    const group = groups.get(key) ?? {
      key: {
        scope: selectedScope,
        kernel: kernelBehaviour(item.report.kernel?.version),
        project: projectKey,
      },
      reports: [],
    }
    group.reports.push({ ...item, projectKey })
    groups.set(key, group)
  }

  const groupRows = []
  for (const [key, group] of [...groups.entries()].sort()) {
    if (group.reports.length === 0) continue
    groupRows.push({
      key: group.key,
      machines: group.reports.map((item) => machineRow(item, item.projectKey)),
      analytics: mergeReports(
        group.reports.map((item) => item.report),
        schema,
        context,
      ),
    })
  }

  const team =
    selectedScope === undefined || groups.size === 0
      ? null
      : mergeReports(
          usable.map((item) => item.report),
          schema,
          context,
        )

  const machines = new Set()
  const projects = new Set()
  for (const item of usable) {
    machines.add(item.report.machine.label?.trim() || null)
    projects.add(projectMap.get(item.report.project?.id) ?? item.report.project?.id ?? 'unknown')
  }
  if (team !== null) {
    // Kept out of the merged body because they are provenance, not analytics.
    const count = usable.length > 1 && machines.has(null) ? null : machines.size
    Object.defineProperty(team, '__machines', { value: count, enumerable: false })
    Object.defineProperty(team, '__projects', { value: projects.size, enumerable: false })
  }

  const ledger = {
    format: LEDGER_FORMAT,
    formatVersion: LEDGER_FORMAT_VERSION,
    generatedAt: new Date().toISOString(),
    clock: (clock instanceof Date ? clock : new Date(clock)).toISOString(),
    window: { days: windowDays, since: usable[0].report.since },
    sources: usable.map((item) => ({
      file: item.file,
      machine: machineRow(item, projectMap.get(item.report.project?.id) ?? item.report.project?.id ?? 'unknown'),
      kernel: item.report.kernel?.version ?? null,
      generatedAt: item.report.generatedAt,
      warnings: item.report.warnings ?? [],
    })),
    groups: groupRows,
    team,
    evidence: team === null ? [] : evidenceBlock(team, { days: windowDays }),
    // Where this collector knowingly read the meaning instead of the letter.
    // Empty is the normal case; a non-empty list is a claim a reviewer can check.
    deviations: DEVIATIONS,
    refusals: refusalsOut,
    // 区分已识别的账本、重复或较旧的快照和被拒的输入。
    ignored,
  }
  return { error: null, ledger, refusals: refusalsOut }
}
