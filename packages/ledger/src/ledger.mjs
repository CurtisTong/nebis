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
  const verdicts = replay.verdicts ?? {}
  const decisive = (verdicts.improved ?? 0) + (verdicts.tie ?? 0) + (verdicts.regressed ?? 0)
  const months = days > 0 ? days / 30 : 1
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
      value: Number(((proposals.merged ?? 0) / months).toFixed(2)),
      target: 5,
      status: (proposals.merged ?? 0) / months >= 5 ? 'met' : 'below',
      source: 'proposals.merged / (window days ÷ 30)',
      note: '上报模版的口径是 ≥5 条/月。窗口内合并数除以月数，不是平均月合并数。',
    },
    {
      id: 'change-effectiveness',
      label: '改动有效性（回放判定为 improved 的占比）',
      value: decisive === 0 ? null : Number(((verdicts.improved ?? 0) / decisive).toFixed(4)),
      target: null,
      status: decisive === 0 ? 'not-carried' : 'measured',
      source: 'replay.verdicts.improved / (improved + tie + regressed)',
      note: '口径要求「每条采纳须有 improved 回放记录」；回放 0 次时该项未测量，不是 0 分。',
    },
    {
      id: 'skill-survival',
      label: '沉淀存活率（30 天内被读过的技能占比）',
      value: (skills.total ?? 0) === 0 ? null : Number(((decay.fresh?.length ?? 0) / skills.total).toFixed(4)),
      target: 0.6,
      status: (skills.total ?? 0) === 0 ? 'not-carried' : (decay.fresh?.length ?? 0) / skills.total >= 0.6 ? 'met' : 'below',
      source: 'decay.fresh.length / skills.total（技能名按并集计，不按机器累加）',
      note: '上报模版的口径是 ≥60%。分桶按收集方时钟重算，不合并各机器的分桶。',
    },
    {
      id: 'reach',
      label: '覆盖面（机器数 / 项目数 / 适配器数 / 技能数）',
      value: {
        machines: account.__machines ?? 0,
        projects: account.__projects ?? 0,
        adapters: agents.length,
        skills: skills.total ?? 0,
      },
      target: { machines: 3, projects: 2 },
      status:
        (account.__machines ?? 0) >= 3 && (account.__projects ?? 0) >= 2
          ? 'met'
          : (account.__machines ?? 0) > 1
            ? 'partial'
            : 'below',
      source: 'sources[].machine / sources[].project',
      note: '上报模版是「1 人 → ≥3 人 → 2 个岗位」。机器数是它的可核查代理：一台机器装不出跨团队。',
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
  const usable = accepted.filter(
    (item) => (days === undefined || item.report.days === days) && (scope === undefined || item.report.scope === scope),
  )
  if (usable.length === 0) {
    return { error: 'no report matched the requested window and scope', ledger: null, refusals: refusalsOut }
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
    machines.add(`${machineLabel(item.report)}|${item.report.project?.id ?? ''}`)
    projects.add(projectMap.get(item.report.project?.id) ?? item.report.project?.id ?? 'unknown')
  }
  if (team !== null) {
    // Kept out of the merged body because they are provenance, not analytics.
    Object.defineProperty(team, '__machines', { value: machines.size, enumerable: false })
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
    // Files recognised as this collector's own output, listed so that "skipped"
    // is never confused with "missing".
    ignored,
  }
  return { error: null, ledger, refusals: refusalsOut }
}
