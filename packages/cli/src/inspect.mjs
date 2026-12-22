/**
 * The read-only views: `doctor`, `status` and `audit`.
 *
 * All three answer "what does the kernel actually see right now", and none of
 * them writes to the store, so they share one module and one set of defect
 * helpers. `cmdDoctor` alone was 703 lines inside `cli.mjs`, which made every
 * unrelated change to that file a review of a file that also contained the
 * diagnostic surface.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectAll, verificationBadge } from './adapters.mjs'
import { applyGc } from './gc.mjs'
import { chineseText } from './locale.mjs'
import { MAX_CLAIM_CHARS, MAX_MEMORY_ENTRIES, MEMORY_SKILL, generateMemorySkill, memorySkillText, selectTargets, targetRoot, teamDanglingLinks } from './export.mjs'
import { isLearnable } from './record.mjs'
import { activeMemory, confidenceOf, isFixture, lifecycleOf, lifecycleSummary } from './lifecycle.mjs'
import { defaultWriteScope, discoverProjectRoot, resolveConfig, resolutionOrder } from './scope.mjs'
import { loadTeam } from './team.mjs'
import { ValidationError, assertSkillFrontmatter } from './validate.mjs'
import { MACHINE_LOCAL_ENTRIES, acquireStoreLock, batchAge, layout, listProposals, listSkills, orphanSkillDirs, memoryHash, droppedTurns, readBatch, readCounter, readMemory, readQueue, readSkill, readQueueSince, skillDir, showVersion, readReplayRun, readUsage, retireMemory, rollbackMemoryProposal, summarizeBatch, writeSkill } from './store.mjs'
import { conflictMarker, exists, oneLine, today, readJsonl, resolveOnPath } from './util.mjs'
import { KERNEL_ROOT, VERSION, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { configErrors, configValueWarnings, mergedLiveState, pendingInOtherScopes, rollbackMergedProposal, skillDescriptionSources, skillDescriptionUsage } from './views.mjs'

const scopeLabels = { project: '项目', user: '用户', builtin: '内置', team: '团队' }

function reflectionText(batch) {
  if (!batch) return '复盘  暂无待处理批次'
  return `复盘  待处理 ${batch.id}（${batch.records} 条记录，已等待 ${batch.ageHours ?? '?'} 小时，已尝试 ${batch.attempts} 次），请运行 nebis reflect`
}

function statusTextZh(data, activeRow) {
  const { scopes, team, counter, activeScope, batch, reflectWouldOpen, learnableInWindow } = data
  const { tokens, drops } = activeRow ?? {}
  return [
    `nebis ${VERSION} · 运行状态`,
    ...scopes.map((s) => {
      const { active, expired, scheduled } = s.memoryLifecycle
      const history = s.memoryRows - active - expired - scheduled
      const origins = s.scope === 'user' && s.memory > 0 ? `，涉及 ${s.memoryProjects} 个项目，跨项目 ${s.memoryCrossProject} 条，失效路径 ${s.memoryOriginsMissing} 个` : ''
      return `${scopeLabels[s.scope]}  ${s.root}  ${s.exists ? '' : '未初始化  '}技能 ${s.skills}，有效记忆 ${s.memory}，过期 ${expired}，待生效 ${scheduled}，历史 ${history}${origins}`
    }),
    team.configured && (team.usable ? `团队  ${team.name} ${team.version ?? ''}，只读技能 ${team.skills} 个` : `团队知识不可用，发现 ${team.problems} 个问题，请运行 nebis doctor`),
    `计数  ${scopeLabels[activeScope]}作用域自上次复盘以来共 ${counter.n} 个任务`,
    tokens && (tokens.in || tokens.out) && `令牌  输入 ${tokens.in}，输出 ${tokens.out}，仅统计最近 ${tokens.retentionDays} 天内保留的记录（自 ${tokens.from?.slice(0, 10) ?? '未知日期'} 起）`,
    reflectWouldOpen ? `复盘  有 ${learnableInWindow} 条可学习记录，下次运行 nebis reflect 将创建批次` : reflectionText(batch),
    drops?.count && `近 7 天丢失 ${drops.count} 个回合，最近一次 ${drops.last ?? '未知'}，${drops.current ? '仍在丢失，请运行 nebis doctor' : '之后已恢复记录'}`,
    ...scopes.filter((s) => s.memoryUnreadable).map((s) => `警告  ${s.root}/memory.jsonl 有无法读取的记录，统计不完整。`),
    ...data.configWarnings.map((item) => `配置值无效，已使用默认值  ${item.file}  ${item.key} = ${JSON.stringify(item.value)}`),
    ...data.configErrors.map((item) => `配置解析失败，已使用默认值，请修复 ${item.file}`),
    !batch && !reflectWouldOpen && '运行 nebis doctor 检查宿主接入和存储状态。',
  ].filter(Boolean).map((line) => oneLine(line)).join('\n')
}

const doctorAdvice = {
  kernelNotOnPath: 'PATH 中找不到 nebis，请运行 npm i -g @nebis/cli 或为钩子指定绝对路径',
  configuredNeverTriggered: '保留期内未发现宿主记录，请检查钩子权限并完成一次真实会话',
  mcpConfigInvalid: 'MCP 配置无效，请修复 JSON 或 mcpServers.nebis 条目；命令路径不存在时重新运行 nebis adapters --apply --tool <id> --write 刷新路径',
  unusableSkills: '技能不可用，请检查 SKILL.md 文件、编码和文件头',
  duplicateMemoryIds: '记忆 ID 重复，请核对对应记录',
  unreadableMemory: '记忆读取失败，请修复文件，当前统计不完整',
  droppedTurns: '最近 7 天有回合丢失，请检查存储权限和锁',
  unrollbackable: '无法回滚合并，请运行 nebis versions 核查历史版本',
  vanishedMerges: '合并结果已丢失，请检查技能或记忆',
  blockedPending: '待处理提案的目标已存在，请拒绝或重新提交修改提案',
  unparsableConfig: '配置解析失败，请修复 JSON',
  invalidConfigValues: '配置值无效，已忽略，请核对配置项',
  unreadableProposals: '无法读取提案，请检查对应文件',
  mergeConflicts: '请手动解决存储中的合并冲突',
  gitignoreIneffective: '本机文件可能被 Git 提交，请检查忽略规则',
  expiredClaims: '记忆已过期，请停用或修订',
  teamKnowledge: '团队知识源异常，请检查来源配置',
  danglingTeamLinks: '团队技能链接失效，请先运行 nebis export 预览',
  unreadableBatch: '复盘状态未知，请检查 batch.json',
  emptyBatches: '复盘批次未产生提案，请检查证据和任务记录',
  pendingInOtherScopes: '其他作用域存在待处理提案，请用 nebis proposal list --scope 指定作用域查看',
  pendingMissingReplay: '提案引用的回放记录已丢失，请重新回放或拒绝提案',
}

function doctorTextZh({ kernelOnPath, rows, budget, defects, problemSummary, team, batch }) {
  const states = { live: '已收到记录', configured: '已配置', 'configured-never-triggered': '已配置，保留期内无记录', 'configured-mcp-awaiting-use': '已配置，等待首次写入', 'mcp-config-invalid': '配置无效', 'present-but-unconfigured': '未配置', 'plugin-not-installed': '插件未安装', 'plugin-installed-unconfigured': '插件已安装，未配置', absent: '未检测到' }
  return [
    `nebis ${VERSION} · 本地诊断`,
    `适配器  ${rows.length - defects.pluginNotInstalled.length}/${rows.length} 可用`,
    `问题  ${problemSummary.total} 项`,
    `PATH  ${kernelOnPath ?? '未找到 nebis'}`,
    team.configured && `团队知识  ${team.usable ? `${team.manifest.name}，${team.skills.length} 个技能` : '不可用'}  ${team.root}`,
    ...rows.map((r) => `${r.label}  ${r.tier}  ${r.packageVersion ?? '-'}  验证 ${r.verified}/4  ${states[r.verdict] ?? r.verdict}${r.lastSeen ? `  最后记录 ${r.lastSeen}` : ''}`),
    `技能  可见 ${budget.skills} 个，描述占用 ${budget.descPct.toFixed(2)}% / ${budget.descBudgetPct}%${budget.descOver ? ' 超出预算' : ''}`,
    `记忆  ${budget.memoryTokens} 个令牌，占用 ${(budget.memoryRatio * 100).toFixed(2)}% / ${(budget.memoryBudgetRatio * 100).toFixed(2)}%${budget.memoryOver ? ' 超出预算' : ''}`,
    budget.memoryDropped && `记忆超出上限，${budget.memoryDropped} 条旧记录未写入技能。`,
    !defects.unreadableBatch.length && reflectionText(summarizeBatch(batch)),
    ...problemSummary.groups.flatMap(({ key, count }) => [
      `警告  ${doctorAdvice[key] ?? key}（${count}）`,
      ...defects[key].map((item) => typeof item === 'string' ? item : [item.scope, item.file, item.line, item.key, item.id, item.name, item.skill, item.dest, item.target, item.reason, item.runId, item.message, item.detail, item.count, item.advice].filter(Boolean).join('  ')),
    ]),
    ...defects.ignoreDrift.map((item) => `请运行 nebis init 补齐 ${item.file} 中的忽略规则。`),
    ...defects.scheduledClaims.map((item) => `记忆 ${item.id} 将于 ${item.validFrom} 生效。`),
    ...rows.filter((r) => r.status === 'plugin-not-installed').map((r) => `${r.label} 可选安装  npm i -D ${r.packageName}`),
    '运行 nebis status 查看当前作用域，运行 nebis doctor --json 查看完整诊断。',
  ].filter(Boolean).map((line) => oneLine(line)).join('\n')
}

export function cmdDoctor(flags, cwd) {
  const config = loadConfig(cwd)
  // The external level: configured or not, valid or not. Reading it here (and
  // not in each command) is what lets `doctor` answer "is the team knowledge
  // actually there" without a daemon.
  const team = loadTeam({ cwd, config })
  // A withdrawn team skill leaves a link pointing at nothing, and because the
  // name no longer appears in the source, no plan would mention it. `export`
  // prunes these; `doctor` is where the operator learns they exist.
  const danglingTeam = (() => {
    if (!team.configured || !team.usable) return []
    const home = os.homedir()
    const roots = new Set()
    for (const target of selectTargets({ all: true }, { cwd, home })) {
      try {
        roots.add(targetRoot(target, { scope: 'project', cwd, home }))
      } catch {
        /* a target with no project root is not an export destination here */
      }
    }
    const found = []
    for (const root of roots) {
      for (const link of teamDanglingLinks(team.root, root)) found.push(link)
    }
    return found
  })()
  const reports = inspectAll({ cwd, kernelRoot: KERNEL_ROOT })
  const queueByTool = Object.create(null)
  const observedByTool = new Map()
  const lastSeenByTool = Object.create(null)
  const agentObservedByTool = new Map()
  const agentLastSeenByTool = Object.create(null)
  // `gc` prunes the queue by `QUEUE_RETENTION_DAYS`, so "no records for this
  // adapter" means "none in the retained window" — not "never fired". Without
  // this, pruning turned every live adapter that had gone quiet into a reported
  // defect, and the `problems` total counted it.
  const queueDays = Number(config.QUEUE_RETENTION_DAYS) > 0 ? Number(config.QUEUE_RETENTION_DAYS) : 90
  let oldestQueuedAt = null
  // Each queue directory belongs to the scope it sits in. Reading the project
  // queue for both directories counted project records twice and user records
  // never: the exact wrong answer from the one command people use to find out
  // whether the loop is running.
  const visited = new Set()
  for (const scope of ['project', 'user']) {
    const dir = layout(scope, { cwd }).queue
    if (!exists(dir)) continue
    // 宿主的 HOME 和进程 cwd 可能分别是同一目录的链接路径与真实路径。
    const physical = fs.realpathSync(dir)
    if (visited.has(physical)) continue
    visited.add(physical)
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
      const date = file.replace(/\.jsonl$/, '')
      let dayRecords
      try {
        dayRecords = readQueue(scope, date, { cwd })
      } catch {
        // An unreadable day vouches for nothing; it must not take `doctor` down.
        continue
      }
      for (const rec of dayRecords) {
        if (!rec || typeof rec.tool !== 'string') continue
        queueByTool[rec.tool] = (queueByTool[rec.tool] ?? 0) + 1
        if (rec.source === 'agent' && !isFixture(rec)) {
          agentObservedByTool.set(rec.tool, (agentObservedByTool.get(rec.tool) ?? 0) + 1)
          if (rec.ts && (!agentLastSeenByTool[rec.tool] || rec.ts > agentLastSeenByTool[rec.tool])) {
            agentLastSeenByTool[rec.tool] = rec.ts
          }
        }
        // 保留全部入队量，只有宿主路径的记录能证明接入生效。
        if (rec.source !== 'native-hook' && rec.source !== 'plugin') continue
        observedByTool.set(rec.tool, (observedByTool.get(rec.tool) ?? 0) + 1)
        if (typeof rec.ts === 'string' && (oldestQueuedAt === null || rec.ts < oldestQueuedAt)) {
          oldestQueuedAt = rec.ts
        }
        if (rec.ts && (!lastSeenByTool[rec.tool] || rec.ts > lastSeenByTool[rec.tool])) {
          lastSeenByTool[rec.tool] = rec.ts
        }
      }
    }
  }

  const rows = reports.map((r) => {
    const isMcp = r.mechanism === 'mcp'
    const recorded = isMcp ? agentObservedByTool.get(r.id) ?? 0 : observedByTool.get(r.id) ?? 0
    const lastSeen = isMcp ? agentLastSeenByTool[r.id] ?? null : lastSeenByTool[r.id] ?? null
    let verdict
    let note
    if (isMcp) {
      if (r.status === 'mcp-config-invalid') verdict = 'mcp-config-invalid'
      else if (recorded > 0) verdict = 'live'
      else if (r.status === 'configured') {
        verdict = 'configured-mcp-awaiting-use'
        note = `MCP has no automatic hook; complete one ${r.label} task with capture(write: true) to verify`
      } else {
        verdict = r.status
      }
    } else {
      // A record is direct evidence that the adapter ran; the file check is an
      // inference about configuration. Evidence wins: a tool whose hook file was
      // moved (or installed somewhere this process cannot see) is still live if
      // it produced records, and a missing file is worth reporting next to that
      // fact rather than instead of it.
      verdict = recorded
        ? 'live'
        : r.status === 'configured'
          ? 'configured-never-triggered'
          : r.status
      // `recorded: 0` only means the queue no longer holds a record, which `gc`
      // can cause. Say so, so the verdict reads as "none in the window".
      if (!recorded && r.status === 'configured') {
        note =
          `no records in the retained queue window (${queueDays}d` +
          `${oldestQueuedAt ? `, oldest kept ${String(oldestQueuedAt).slice(0, 10)}` : ''}); ` +
          'it may have fired before the window'
      }
    }
    return {
      ...r,
      recorded,
      lastSeen,
      verdict,
      ...(note ? { note } : {}),
    }
  })

  const activeScope = defaultWriteScope({ cwd })
  const budgetUsage = skillDescriptionUsage(activeScope, cwd, config, {
    sources: skillDescriptionSources(cwd, config, { team }),
  })
  // `doctor` is the command people run when something is wrong, so a torn
  // memory.jsonl must be one of the things it reports — not the thing that stops
  // it. The budget is computed from what parses and says so.
  const mergeConflicts = mergeConflictFiles(cwd)
  const conflictedFiles = new Set(mergeConflicts.map((item) => item.file))
  const unreadableMemory = []
  // `expiredClaims` is what a lifecycle needs and a status cannot express: the
  // row is still merged, but the rule it states stopped applying. Nothing else
  // notices — the export already leaves it out, so the only symptom is a claim
  // that quietly never reaches the agent.
  const expiredClaims = []
  const scheduledClaims = []
  const activeByScope = new Map()
  const memoryEntries = ['project', 'user', 'builtin'].flatMap((scope) => {
    const rows = readMemory(scope, {
      cwd,
      onError: (err) => {
        // One file, one diagnosis: the conflict group names the cause and the
        // line, so counting the same file as "unreadable" too would report one
        // problem twice and teach the reader to skip both.
        if (!conflictedFiles.has(err.file)) {
          unreadableMemory.push({ scope, file: err.file, message: err.message })
        }
      },
    })
    for (const entry of rows) {
      const state = lifecycleOf(entry)
      if (state === 'expired') {
        expiredClaims.push({
          scope,
          id: entry.id ?? null,
          claim: oneLine(entry.claim ?? '', 120),
          validUntil: entry.validUntil ?? null,
        })
      } else if (state === 'scheduled') {
        scheduledClaims.push({ scope, id: entry.id ?? null, validFrom: entry.validFrom ?? null })
      }
    }
    const active = activeMemory(rows)
    activeByScope.set(scope, active)
    return active
  })
  // The budget is about what `export` would actually render into the active
  // store's nebis-memory skill — not a concatenation of project, user and
  // builtin (which also counted other repositories' user entries). The
  // diagnostics above still scan every scope; only the budget narrows.
  const renderedMemory = activeByScope.get(activeScope) ?? []
  const memoryTokens = Math.ceil(memorySkillText(renderedMemory, today(), activeScope).length / 4)
  const memoryRatio = memoryTokens / budgetUsage.contextTokens
  const descBudgetPct = Number(config.SKILL_DESC_BUDGET_PCT) > 0 ? Number(config.SKILL_DESC_BUDGET_PCT) : 1
  const memoryBudgetRatio = Number(config.BUDGET_RATIO) > 0 ? Number(config.BUDGET_RATIO) : 0.1
  // The renderer caps the skill at MAX_MEMORY_ENTRIES x MAX_CLAIM_CHARS, so the
  // ratio can never exceed what those caps allow. A budget above that ceiling
  // cannot fire, and a threshold that cannot fire is worse than none.
  const memoryCapRatio = ((MAX_MEMORY_ENTRIES * MAX_CLAIM_CHARS) / 4) / budgetUsage.contextTokens
  const mergedMemory = renderedMemory.length
  const budget = {
    ...budgetUsage,
    descBudgetPct,
    descOver: budgetUsage.descPct > descBudgetPct,
    memoryTokens,
    memoryRatio,
    memoryBudgetRatio,
    memoryOver: memoryRatio > memoryBudgetRatio,
    memoryCapRatio,
    memoryBudgetReachable: memoryBudgetRatio <= memoryCapRatio,
    memoryRendered: Math.min(mergedMemory, MAX_MEMORY_ENTRIES),
    memoryDropped: Math.max(0, mergedMemory - MAX_MEMORY_ENTRIES),
  }
  // A corrupt `batch.json` used to take `doctor` down — the command people run
  // when something is wrong. The reflection state is then unknown, not absent;
  // say that instead (a conflict is reported by its own group below).
  const batchProblems = []
  const batch = readBatch(activeScope, {
    cwd,
    onError: (err) => batchProblems.push({ file: err.file, message: err.message }),
  })
  const unreadableBatch = batchProblems.filter((item) => !conflictedFiles.has(item.file))
  const pendingElsewhere = pendingInOtherScopes(activeScope, cwd)
  const unreadableProposals = []
  const brokenConfig = configErrors(cwd).filter((item) => !conflictedFiles.has(item.file))
  // Turns the kernel was asked to take and did not. Silent drops made a wedged
  // lock indistinguishable from an idle store.
  const drops = droppedTurns(activeScope, { cwd })
  const dropsByReason = drops.reduce((acc, drop) => {
    acc[drop.reason] = (acc[drop.reason] ?? 0) + 1
    return acc
  }, {})
  // A reflection batch that closed without a proposal is the quiet failure of
  // the whole loop: the observations were read and nothing came out. Whether the
  // loop is idle *now* is a different question from whether it ever was — three
  // empty batches followed by two productive ones is history, three empty ones
  // at the end of the list is a problem.
  const closedBatches = (() => {
    const dir = layout(activeScope, { cwd }).batches
    const rows = []
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.json'))) {
        try {
          const batch = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
          if (batch?.closeReason !== 'done') continue
          rows.push({
            id: batch.id,
            records: (batch.records ?? []).length,
            closedAt: batch.closedAt ?? null,
            // `undefined` when the batch closed before `produced` existed: it is
            // neither an empty batch nor a productive one.
            produced: typeof batch.produced === 'number' ? batch.produced : null,
            source: 'batch',
          })
        } catch {
          /* an unreadable batch is reported by gc, not here */
        }
      }
    }
    // Retention deletes the batch files, so the verdict `applyGc` wrote into the
    // ledger is the only surviving evidence of what a batch yielded.
    try {
      for (const entry of readJsonl(path.join(layout(activeScope, { cwd }).ledger))) {
        if (entry?.event !== 'batch:pruned' || typeof entry.produced !== 'number') continue
        rows.push({
          id: entry.id ?? null,
          records: entry.records ?? 0,
          closedAt: entry.ts ?? null,
          produced: entry.produced,
          source: 'ledger',
        })
      }
    } catch {
      /* an unreadable ledger is its own warning elsewhere */
    }
    // One row per batch: a store written before verdicts were de-duplicated can
    // hold several for the same id, and a live file plus its ledger row are the
    // same batch seen twice.
    const byId = new Map()
    for (const row of rows) {
      const key = row.id ?? `${row.source}:${row.closedAt}`
      const existing = byId.get(key)
      // Prefer the live file (it says whether the batch still exists).
      if (!existing || existing.source === 'ledger') byId.set(key, row)
    }
    return [...byId.values()].sort((a, b) =>
      String(a.closedAt ?? '').localeCompare(String(b.closedAt ?? '')),
    )
  })()
  const emptyBatches = closedBatches.filter((batch) => batch.produced === 0)
  let emptyStreak = 0
  for (let i = closedBatches.length - 1; i >= 0; i -= 1) {
    if (closedBatches[i].produced !== 0) break
    emptyStreak += 1
  }
  const badConfigValues = configValueWarnings(cwd)
  const badSkills = skillFileIssues(cwd)
  const drift = ignoreDrift(cwd)
  const gitLeaks = (() => {
    const root = discoverProjectRoot(cwd, { home: os.homedir() })
    if (!exists(layout('project', { cwd: root }).root)) return []
    return ignoredInGit(root)
  })()
  const ignoreDriftEntries =
    drift.missing.length > 0
      ? [
          {
            file: drift.file,
            missing: drift.missing,
            note: `${drift.file} is missing machine-local entries: ${drift.missing.join(', ')} — run \`nebis init\` to add them`,
          },
        ]
      : []
  const duplicateIds = duplicateMemoryIds(cwd)
  for (const bucket of ['pending', 'merged', 'rejected', 'rolled_back']) {
    listProposals(activeScope, bucket, {
      cwd,
      onError: (err) => unreadableProposals.push({ file: err.file, bucket: err.bucket, message: err.message }),
    })
  }
  // A pending proposal whose cited run is gone can only fail at accept, where
  // the message is `replay-run-missing` — which says nothing about the file
  // having been deleted (by an older gc, or by hand). Name it here instead.
  const danglingReplay = listProposals(activeScope, 'pending', { cwd })
    .map((proposal) => {
      const runId = proposal?.replay?.runId
      if (typeof runId !== 'string' || runId === '') return null
      let run = null
      try {
        run = readReplayRun(activeScope, runId, { cwd })
      } catch {
        run = null
      }
      return run ? null : { id: proposal.id, runId }
    })
    .filter(Boolean)
  // A merged skill change is supposed to be undoable — that is what
  // `proposal rollback` and `audit --rollback` exist for. One whose stored
  // `beforeHash` body is missing, or is itself unrestorable (a body written
  // before the frontmatter rule), silently is not: the merge is permanent and
  // nothing said so.
  // A merged change whose skill is gone: the store says a change is live, the
  // store also says the skill does not exist. `proposal rollback` reports
  // `skill … is missing` on the attempt; nothing said it beforehand.
  const memoryIds = new Set(
    readMemory(activeScope, { cwd, home: os.homedir(), onError: () => {} })
      .filter((entry) => entry && typeof entry.id === 'string')
      .map((entry) => entry.id),
  )
  const vanishedMerges = listProposals(activeScope, 'merged', { cwd })
    .map((proposal) => {
      if (proposal?.scope === 'skill' && typeof proposal.afterHash === 'string') {
        return readSkill(activeScope, proposal.target, { cwd }) === null
          ? { id: proposal.id, kind: 'skill', target: proposal.target, expected: proposal.afterHash }
          : null
      }
      // A memory claim has no version history: if the row is gone, nothing in the
      // store can bring it back, and the audit would otherwise report it as an
      // unread live claim.
      if (proposal?.scope === 'memory' && typeof proposal.memoryId === 'string') {
        return memoryIds.has(proposal.memoryId)
          ? null
          : { id: proposal.id, kind: 'memory', target: proposal.memoryId, expected: null }
      }
      return null
    })
    .filter(Boolean)

  const unrollbackable = listProposals(activeScope, 'merged', { cwd })
    .filter((proposal) => proposal?.scope === 'skill' && typeof proposal.beforeHash === 'string')
    .map((proposal) => {
      let shown = null
      try {
        shown = showVersion(activeScope, proposal.target, proposal.beforeHash, { cwd })
      } catch {
        shown = null
      }
      if (shown === null) return { id: proposal.id, target: proposal.target, beforeHash: proposal.beforeHash, reason: 'missing' }
      if (!shown.restorable) {
        return {
          id: proposal.id,
          target: proposal.target,
          beforeHash: proposal.beforeHash,
          reason: 'unrestorable',
          detail: shown.problems[0] ?? null,
        }
      }
      return null
    })
    .filter(Boolean)
  // A pending proposal whose target now exists cannot be accepted: `accept` refuses
  // it as add-over-existing, and the reviewer only finds out at that point. Two
  // agents reflecting on overlapping evidence file these routinely.
  const blockedPending = listProposals(activeScope, 'pending', { cwd })
    .filter((proposal) => proposal?.scope === 'skill' && proposal.action === 'add')
    .filter((proposal) => readSkill(activeScope, proposal.target, { cwd }) !== null)
    .map((proposal) => ({ id: proposal.id, target: proposal.target }))

  const kernelOnPath = resolveOnPath('nebis')
  const pluginMissing = rows.filter((r) => r.status === 'plugin-not-installed')
  const neverTriggered = rows.filter((r) => r.verdict === 'configured-never-triggered')
  // An adapter that is wired but not fully verified is the one worth saying out
  // loud: the loop depends on it, and the gap says what has not been proven.
  const inUseUnverified = rows.filter(
    (r) =>
      r.verified < 4 &&
      (r.verdict === 'live' || r.verdict === 'configured-never-triggered' || r.verdict === 'configured-mcp-awaiting-use'),
  )
  const mcpConfigInvalid = rows.flatMap((r) =>
    (r.mcp?.entries ?? [])
      .filter((entry) => entry.problem !== null)
      .map((entry) => {
        const commandMissing = String(entry.problem ?? '').startsWith('command does not exist')
        return {
          id: r.id,
          scope: entry.scope,
          file: entry.path,
          reason: entry.problem,
          ...(commandMissing
            ? {
                advice:
                  `Node/CLI path changed; re-run \`nebis adapters --apply --tool ${r.id} --write\` ` +
                  'to refresh the pinned path',
              }
            : {}),
        }
      }),
  )

  const defects = {
    // Not on PATH means every wired hook fails silently: the loop records
    // nothing, ever. That is a bigger problem than a missing plugin, and it used
    // to be a line under the header while the verdict counted only plugins.
    kernelNotOnPath: kernelOnPath
      ? []
      : [{ path: null, warning: KERNEL_PATH_WARNING, advice: KERNEL_PATH_ADVICE }],
    pluginNotInstalled: pluginMissing.map((r) => r.id),
    configuredNeverTriggered: neverTriggered.map((r) => r.id),
    mcpConfigInvalid,
    pendingInOtherScopes: pendingElsewhere,
    pendingMissingReplay: danglingReplay,
    unreadableProposals,
    mergeConflicts,
    gitignoreIneffective: gitLeaks,
    expiredClaims,
    scheduledClaims,
    teamKnowledge: team.problems,
    danglingTeamLinks: danglingTeam,
    ignoreDrift: ignoreDriftEntries,
    unreadableBatch,
    unparsableConfig: brokenConfig,
    invalidConfigValues: badConfigValues,
    emptyBatches,
    emptyStreak,
    unusableSkills: badSkills,
    duplicateMemoryIds: duplicateIds,
    unreadableMemory,
    droppedTurns: drops,
    unrollbackable,
    blockedPending,
    vanishedMerges,
    reflectionDue: Boolean(batch),
  }
  const problemSummary = summarizeProblems(defects)
  const asText = chineseText(flags) ? doctorTextZh({ kernelOnPath, rows, budget, defects, problemSummary, team, batch }) : [
    `nebis ${VERSION}  (kernel @nebis/cli)`,
    kernelOnPath
      ? `binary on PATH: ${kernelOnPath}`
      : 'binary on PATH: NOT FOUND — every hook below would fail silently',
    // The verdict first: with several problems the warnings sit below two
    // tables and a page of adapter notes, so "is anything wrong?" needed a
    // scroll. This line answers it.
    // Availability, not a fault: how many of the known adapters this machine can
    // use, and which are missing. The verdict below is then about things that are
    // actually wrong.
    `adapters: ${
      rows.length - pluginMissing.length
    }/${rows.length} available` +
      (pluginMissing.length > 0 ? ` (${pluginMissing.map((r) => r.id).join(', ')} not installed)` : ''),
    ...(team.configured
      ? [
          `team: ${
            team.usable
              ? `${oneLine(team.manifest.name)}${team.manifest.version ? ` ${oneLine(team.manifest.version)}` : ''} — ${team.skills.length} skill(s) from ${oneLine(team.root)}`
              : `configured but unusable — see below (${oneLine(team.root)})`
          }`,
        ]
      : []),
    `problems: ${
      problemSummary.total === 0
        ? 'none'
        : `${problemSummary.total} — ${problemSummary.groups.map((group) => `${group.label} ${group.count}`).join(', ')}`
    }`,
    '',
    'adapter            tier  source    pkg version  s r e 2e  status',
    ...rows.map(
      (r) =>
        `${r.label.padEnd(18)} ${r.tier.padEnd(5)} ${r.source.padEnd(9)} ${(r.packageVersion ?? '-').padEnd(12)} ${verificationBadge(r.verification)}   ${r.verdict}${r.lastSeen ? `  last=${r.lastSeen}` : ''}`,
    ),
    ...rows
      .filter((r) => r.verdict === 'configured-mcp-awaiting-use')
      .map((r) => `note — ${r.label}: ${r.note}`),
    '',
    `skills: ${budget.skills} visible (${Object.entries(budget.skillsByScope)
      .map(([scope, count]) => `${scope} ${count}`)
      .join(', ')}) / ${Number(config.MAX_SKILLS) > 0 ? Number(config.MAX_SKILLS) : 15} max`,
    `description budget: ${budget.descPct.toFixed(2)}% / ${budget.descBudgetPct}% (${budget.descChars} chars)${budget.descOver ? '  OVER' : ''}`,
    `memory skill budget: ${(budget.memoryRatio * 100).toFixed(2)}% / ${(budget.memoryBudgetRatio * 100).toFixed(0)}% (${budget.memoryTokens} tokens)${budget.memoryOver ? '  OVER' : ''}${budget.memoryBudgetReachable ? '' : `  (unreachable: the renderer caps at ${(budget.memoryCapRatio * 100).toFixed(2)}%)`}`,
    ...(budget.memoryDropped > 0
      ? [
          `memory overflow: ${budget.memoryRendered} of ${mergedMemory} merged entries reach the skill; ${budget.memoryDropped} older one(s) do not`,
        ]
      : []),
    '',
    batch
      ? `reflection: due — ${batch.id} (${Array.isArray(batch.records) ? batch.records.length : 0} record(s), open ${batchAge(batch)?.label ?? '?'}, attempt ${batch.attempts ?? 0}); run \`nebis reflect\``
      : batchProblems.length > 0
        ? 'reflection: unknown — batch.json could not be read'
        : 'reflection: none due',
    '',
    ...(kernelOnPath
      ? []
      : [
          'WARNING — the nebis binary is not on PATH, so every wired hook fails silently:',
          `  ${KERNEL_PATH_ADVICE}`,
          '',
        ]),
    ...(mergeConflicts.length > 0
      ? [
          // The heading carries the advice: an indented sentence below it is
          // compared word by word against --json, and this is guidance rather
          // than data. Ending it with `:` is what marks it as a heading.
          'WARNING — a git merge conflict is left in the store; resolve the files by hand (the kernel reads neither side, and a conflicted skill is not exported):',
          ...mergeConflicts.map((item) => `  ${oneLine(item.file)}  <<<<<<< at line ${item.line}`),
          '',
        ]
      : []),
    ...(gitLeaks.length > 0
      ? [
          'WARNING — these machine-local paths are not ignored by git, so a commit would share a counter or an append-only log:',
          ...gitLeaks.map((entry) => `  .nebis/${entry}`),
          '  check for a later negation rule, a repository-level .gitignore, or a file added before the rule',
          '',
        ]
      : []),
    ...(ignoreDriftEntries.length > 0
      ? [`note — ${ignoreDriftEntries[0].note}`, '']
      : []),
    ...(expiredClaims.length > 0
      ? [
          // The heading carries the fix on purpose: an indented sentence below
          // it is compared word by word against --json, and this is guidance.
          'WARNING — memory claims past their validUntil are no longer rendered into the skill; retire or amend them:',
          ...expiredClaims.map(
            (item) => `  ${item.scope}/${item.id ?? '?'}  until ${item.validUntil ?? '?'}  ${item.claim}`,
          ),
          '',
        ]
      : []),
    ...(scheduledClaims.length > 0
      ? [
          'note — memory claims whose validFrom is still in the future are not rendered yet:',
          ...scheduledClaims.map((item) => `  ${item.scope}/${item.id ?? '?'}  from ${item.validFrom ?? '?'}`),
          '',
        ]
      : []),
    ...(inUseUnverified.length > 0
      ? [
          'note — adapters in use whose behaviour has not been fully verified (`nebis adapters` has the levels):',
          ...inUseUnverified.map(
            (r) => `  ${r.label}  ${r.verified}/4${r.gaps[0] ? `  ${oneLine(r.gaps[0])}` : ''}`,
          ),
          '',
        ]
      : []),
    ...(danglingTeam.length > 0
      ? [
          // The heading carries the fix: an indented advice line is compared
          // word by word against --json, and this is guidance, not data.
          'WARNING — team links that point at a skill the source no longer publishes (run `nebis export --write` to prune them):',
          ...danglingTeam.map((item) => `  ${oneLine(item.skill)}  ${oneLine(item.dest)}`),
          '',
        ]
      : []),
    ...((team.revoked ?? []).length > 0
      ? [
          'note — the team source has withdrawn skill(s); links to them will be pruned by `nebis export --write`:',
          ...team.revoked.map((item) => `  ${oneLine(item.name)}${item.reason ? `  (${oneLine(item.reason)})` : ''}`),
          '',
        ]
      : []),
    ...((team.deprecated ?? []).length > 0
      ? [
          'note — the team source marks skill(s) deprecated; they still load:',
          ...team.deprecated.map((item) => `  ${oneLine(item.name)}${item.reason ? `  (${oneLine(item.reason)})` : ''}`),
          '',
        ]
      : []),
    ...(team.problems.length > 0
      ? [
          'WARNING — the team knowledge source needs attention:',
          ...team.problems.map((item) => `  ${oneLine(item.detail)}  (${oneLine(item.file)})`),
          '',
        ]
      : []),
    ...(unreadableBatch.length > 0
      ? [
          'WARNING — batch.json could not be read, so whether a reflection is open is unknown:',
          ...unreadableBatch.map((item) => `  ${oneLine(item.file)}  (${oneLine(item.message)})`),
          '',
        ]
      : []),
    ...(pluginMissing.length > 0
      ? [
          'missing adapter packages:',
          ...pluginMissing.map((r) => `  ${r.label}: npm i -D ${r.packageName ?? '@nebis/<adapter>'}`),
          '',
        ]
      : []),
    ...(neverTriggered.length > 0
      ? [
          // "never triggered" overstates what `recorded: 0` proves: the queue is
          // pruned by age, so an adapter that fired months ago looks the same.
          'WARNING — configured, but the queue holds no record of it firing:',
          ...neverTriggered.map((r) => `  ${r.label}${r.note ? `  (${r.note})` : ''}`),
          '',
        ]
      : []),
    ...(mcpConfigInvalid.length > 0
      ? [
          'WARNING — invalid MCP server configuration:',
          ...mcpConfigInvalid.map(
            (item) =>
              `  ${item.id}  ${item.scope}  ${oneLine(item.file)}  ${oneLine(item.reason)}` +
              (item.advice ? `  (${oneLine(item.advice)})` : ''),
          ),
          '',
        ]
      : []),
    ...(blockedPending.length > 0
      ? [
          'WARNING — pending proposals whose target now exists (accept will refuse them):',
          ...blockedPending.map((item) => `  ${item.id}  ${item.target}`),
          '  reject them, or re-propose against the current body as an amend',
          '',
        ]
      : []),
    ...(vanishedMerges.length > 0
      ? [
          'WARNING — merged changes whose result no longer exists:',
          ...vanishedMerges.map(
            (item) =>
              `  ${item.id}  ${item.kind === 'memory' ? 'memory claim' : 'skill'} ${item.target}` +
              (item.expected ? `  (expected body ${item.expected})` : ''),
          ),
          // The merged body was never stored — `writeSkill` versions the body it
          // replaces. What is recoverable is the pre-merge body, which is exactly
          // the rollback target, so the advice names that rather than "restore it".
          '  a skill body is not kept once merged, but its pre-merge body is — recreate it with ' +
            '`versions <skill> --show/--restore`; a memory claim has no history, so restore or',
          '  retire it by hand, then roll the merge record back',
          '',
        ]
      : []),
    ...(unrollbackable.length > 0
      ? [
          'WARNING — merged skill changes that cannot be rolled back:',
          ...unrollbackable.map(
            (item) =>
              `  ${item.id}  ${item.target}  beforeHash ${item.beforeHash} is ${item.reason}` +
              (item.detail ? ` (${item.detail})` : ''),
          ),
          '  repair with `versions <skill> --show <hash>` and a fresh proposal, or reject the merge',
          '',
        ]
      : []),
    ...(drops.length > 0
      ? [
          `WARNING — ${drops.length} turn(s) were dropped in the last 7 days (not recorded):`,
          ...Object.entries(dropsByReason).map(([reason, count]) => `  ${reason}  ${count}`),
          '',
        ]
      : []),
    ...(unreadableMemory.length > 0
      ? [
          'WARNING — memory.jsonl could not be read; the budget below counts what parses:',
          ...unreadableMemory.map((item) => `  ${oneLine(item.file)}  (${oneLine(item.message)})`),
          '',
        ]
      : []),
    ...(duplicateIds.length > 0
      ? [
          'WARNING — memory rows sharing an id (amending one would retire the other):',
          ...duplicateIds.map((item) => `  ${item.scope}/${item.id}  ${item.count} merged rows`),
          '',
        ]
      : []),
    ...(badSkills.length > 0
      ? [
          'WARNING — skills the agent cannot use:',
          ...badSkills.map(
            (item) =>
              `  ${item.scope}/${item.name}  ${item.detail}`,
          ),
          '',
        ]
      : []),
    ...(emptyBatches.length > 0
      ? [
          // A recovered loop is history, not a warning: the same words for a
          // current problem and a past one would make the line stop meaning
          // anything.
          (emptyStreak > 0
            ? `WARNING — ${emptyBatches.length} reflection batch(es) closed without a proposal, the last ${emptyStreak} of them consecutively:`
            : `note — ${emptyBatches.length} reflection batch(es) closed without a proposal earlier; later batches produced something:`),
          ...emptyBatches
            .slice(-3)
            .map((batch) => `  ${batch.id}  ${batch.records} record(s), closed ${batch.closedAt ?? 'unknown'}`),
          '',
        ]
      : []),
    ...(badConfigValues.length > 0
      ? [
          'WARNING — config values that will be ignored:',
          ...badConfigValues.map(
            (item) => `  ${item.key} = ${JSON.stringify(item.value)} in ${oneLine(item.file)} (${oneLine(item.problem)})`,
          ),
          '',
        ]
      : []),
    ...(brokenConfig.length > 0
      ? [
          'WARNING — config file(s) that do not parse; every threshold is at its default:',
          ...brokenConfig.map((item) => `  ${oneLine(item.file)}`),
          '',
        ]
      : []),
    ...(unreadableProposals.length > 0
      ? [
          'WARNING — proposal files that could not be read:',
          ...unreadableProposals.map((item) => `  ${oneLine(item.file)}  (${oneLine(item.message)})`),
          '',
        ]
      : []),
    ...(danglingReplay.length > 0
      ? [
          'WARNING — pending proposals cite a replay run that no longer exists:',
          ...danglingReplay.map((item) => `  ${item.id} -> ${item.runId}  (re-run the task or reject the proposal)`),
          '',
        ]
      : []),
    ...(pendingElsewhere.length > 0
      ? [
          'WARNING — pending proposals in another scope are not shown by default:',
          ...pendingElsewhere.map((entry) => `  ${entry.scope}: ${entry.count}  (nebis proposal list --scope ${entry.scope})`),
          '',
        ]
      : []),
    ...rows
      .filter((r) => r.notes.length > 0 || r.status !== 'configured')
      .flatMap((r) => [`${r.label}:`, ...r.notes.map((n) => `  - ${n}`), ...(r.resume ? [`  resume: ${r.resume}`] : [])]),
  ].join('\n')

  out(
    {
      kernel: {
        version: VERSION,
        package: '@nebis/cli',
        onPath: kernelOnPath,
        // Hooks invoke `nebis record`; if that does not resolve, the loop is
        // dead and every adapter reports configured-never-triggered forever.
        pathWarning: kernelOnPath ? null : KERNEL_PATH_WARNING,
        pathAdvice: kernelOnPath ? null : KERNEL_PATH_ADVICE,
      },
      adapters: rows,
      budget,
      queueByTool,
      reflectionDue: Boolean(batch),
      batch: summarizeBatch(batch),
      defects,
      problems: problemSummary,
      // The external level as its own field, not only as a defect when it is
      // broken: a script asking "is team knowledge available here" should not
      // have to infer absence from an empty defects array.
      team: {
        configured: team.configured,
        usable: team.usable,
        root: team.root,
        id: team.manifest?.id ?? null,
        name: team.manifest?.name ?? null,
        version: team.manifest?.version ?? null,
        skills: team.skills.map((skill) => skill.name),
        revoked: team.revoked ?? [],
        deprecated: team.deprecated ?? [],
        problems: team.problems,
      },
    },
    flags.json,
    asText,
  )
}

export function cmdStatus(flags, cwd) {
  const config = resolveConfig({ cwd })
  const scopes = resolutionOrder({ cwd }).map(({ scope, root }) => {
    // One read: the counts below all come from the same rows.
    const unreadable = []
    const rows = readMemory(scope, { cwd, onError: (err) => unreadable.push(err) })
    // `merged` is the store's own status; `active` is what still applies. The
    // two differ once a claim has a `validUntil`, and a reader asking "how much
    // memory do I have" means the second.
    const merged = rows.filter((entry) => entry && entry.status === 'merged')
    const lifecycle = lifecycleSummary(rows)
    const active = merged.filter((entry) => lifecycleOf(entry) === 'active')
    // The user store aggregates repositories, so "3 claims" means something
    // different there than in a project store. Say how many projects they came
    // from, and how many are cross-project conclusions.
    // Every repository the store references, not just the ones an entry claims
    // outright: a promoted claim names its origins in `promotedFrom`, and those
    // are repositories the user store knows about. Counting only `project` said
    // "2 projects" for a store spanning four.
    const projects = new Set()
    for (const entry of merged) {
      if (typeof entry.project === 'string' && entry.project) projects.add(entry.project)
      for (const root of Array.isArray(entry.promotedFrom) ? entry.promotedFrom : []) {
        if (typeof root === 'string' && root) projects.add(root)
      }
    }
    // A promoted claim keeps its origins forever, and a repository can be
    // deleted or unmounted after the fact. Counting a path that is no longer
    // there says the store spans more than it can still verify.
    const missingOrigins = [...projects].filter((root) => !fs.existsSync(root))
    return {
      scope,
      root,
      exists: exists(root),
      skills: listSkills(scope, { cwd }).length,
      // `memory` answers "how many claims are active", which is what a reader
      // expects; superseded/rolled_back rows are history and are counted
      // separately instead of inflating the number.
      memory: active.length,
      memoryRows: rows.length,
      // The rest of the life: kept in the store, not in the agent's context.
      memoryLifecycle: {
        active: lifecycle.active,
        scheduled: lifecycle.scheduled,
        expired: lifecycle.expired,
        retired: lifecycle.retired,
        rolledBack: lifecycle.rolled_back,
        superseded: lifecycle.superseded,
      },
      memoryUnreadable: unreadable.length,
      memoryProjects: projects.size,
      memoryOriginsMissing: missingOrigins.length,
      memoryCrossProject: merged.filter((entry) => (entry.promotedFrom ?? []).length >= 2).length,
    // The total can only cover what the queue still holds: `gc` prunes it by
    // `QUEUE_RETENTION_DAYS`, and the number used to drop from 6000 to 3000 after
    // a prune with nothing to say so — read as a lifetime total, it just lied.
    ...(() => {
      const records = readQueueSince(scope, 0, { cwd, onError: () => {} })
      const oldest = records.reduce((min, record) => {
        const when = Date.parse(record?.ts)
        return Number.isFinite(when) && (min === null || when < min) ? when : min
      }, null)
      const newest = records.reduce((max, record) => {
        const when = Date.parse(record?.ts)
        return Number.isFinite(when) && (max === null || when > max) ? when : max
      }, null)
      // "Nothing recorded" and "everything recorded was dropped" look identical
      // from a counter at zero. The newest drop beats the newest record when the
      // loop is losing turns right now, and that difference is the whole point of
      // recording drops in the first place.
      const drops = droppedTurns(scope, { cwd })
      const newestDrop = drops.reduce((max, drop) => {
        const when = Date.parse(drop?.ts)
        return Number.isFinite(when) && (max === null || when > max) ? when : max
      }, null)
      return {
        tokens: {
          in: records.reduce((sum, record) => sum + (Number(record?.tokens?.in) || 0), 0),
          out: records.reduce((sum, record) => sum + (Number(record?.tokens?.out) || 0), 0),
          from: oldest === null ? null : new Date(oldest).toISOString(),
          // `retentionDays`, for the same reason as `usage`: this is the queue's
          // retention, and `audit` uses `windowDays` for its own T+N window.
          retentionDays: Number(loadConfig(cwd).QUEUE_RETENTION_DAYS) > 0 ? Number(loadConfig(cwd).QUEUE_RETENTION_DAYS) : 90,
          // The number, not just the idea: `usage` says `last 30d` for its window,
          // and a note that says "the retained window" without a size leaves the
          // reader to guess what the total covers.
          note: `totals cover the last ${
            Number(loadConfig(cwd).QUEUE_RETENTION_DAYS) > 0 ? Number(loadConfig(cwd).QUEUE_RETENTION_DAYS) : 90
          }d of the queue; pruned records are not included`,
        },
        lastRecorded: newest === null ? null : new Date(newest).toISOString(),
        drops: {
          count: drops.length,
          last: newestDrop === null ? null : new Date(newestDrop).toISOString(),
          // A drop newer than the newest record means the loop is losing turns
          // now, not that it was busy in the past.
          current: newestDrop !== null && (newest === null || newestDrop > newest),
        },
      }
    })(),
    }
  })
  // The counter lives per scope; reading project unconditionally showed 0 for a
  // user-scope install.
  const activeScope = resolvedScope(flags, cwd)
  const activeRow = scopes.find((row) => row.scope === activeScope) ?? null
  // `status` stays strict: a corrupt counter is surfaced, not treated as zero.
  // Only `record` — the loop's front door — heals it, because blocking new turns
  // on derived state is worse than restarting the count and saying so.
  const counter = readCounter(activeScope, { cwd })
  const counters = {
    project: readCounter('project', { cwd, onError: () => {} }),
    user: readCounter('user', { cwd, onError: () => {} }),
  }
  const batch = readBatch(activeScope, { cwd })
  // Whether the *scheduled* `nebis reflect` would open a batch even though the
  // counter has not reached `N_TASKS`.
  const learnableInWindow = (() => {
    const sinceMs = new Date(counter.since ?? 0).getTime()
    const since = Number.isFinite(sinceMs) ? sinceMs : 0
    return readQueueSince(activeScope, since, { cwd, onError: () => {} }).filter(isLearnable).length
  })()
  const reflectWouldOpen = !batch && learnableInWindow > 0
  // The team level is a read-only external source, but "is it there and is it
  // healthy" belongs in the one command people run to see the state of the
  // loop: a store can be perfectly healthy while the skills it exports are
  // missing a level.
  const team = loadTeam({ cwd, config })
  const payload = {
    version: VERSION,
    scopes,
    activeScope,
    team: {
      configured: team.configured,
      usable: team.usable,
      root: team.root,
      id: team.manifest?.id ?? null,
      name: team.manifest?.name ?? null,
      version: team.manifest?.version ?? null,
      skills: team.skills.length,
      revoked: (team.revoked ?? []).length,
      deprecated: (team.deprecated ?? []).length,
      problems: team.problems.length,
    },
    counter,
    counters,
    reflectionDue: Boolean(batch),
    // `reflectionDue` stays "a batch is open right now". These two say what the
    // scheduled command will do next, which is a different question it answers by
    // a different rule.
    reflectWouldOpen,
    learnableInWindow,
    batch: summarizeBatch(batch),
    config,
    configErrors: configErrors(cwd),
    configWarnings: configValueWarnings(cwd),
  }
  out(
    payload,
    flags.json,
    chineseText(flags) ? statusTextZh(payload, activeRow) : [
      `nebis ${VERSION}`,
      '',
      ...scopes.map((s) => {
        // History rows are not pruned — `rollbackMemoryProposal` restores
        // superseded and retired entries from this same file — so the file
        // grows with every amend. Say so rather than showing only the live
        // count, which makes an append-only log look like a fixed-size set.
        // An expired or not-yet-valid claim is neither live nor history: it is
        // still merged, so folding it into "history" would say it was replaced.
        const live = s.memoryLifecycle
        const history = s.memoryRows - live.active - live.expired - live.scheduled
        const historyNote = history > 0 ? ` +${history} history` : ''
        const lifeNote = [
          live.expired > 0 ? `${live.expired} expired` : '',
          live.scheduled > 0 ? `${live.scheduled} scheduled` : '',
        ]
          .filter(Boolean)
          .join(', ')
        const lifeSuffix = lifeNote ? ` (${lifeNote})` : ''
        const missingNote =
          s.memoryOriginsMissing > 0 ? `, ${s.memoryOriginsMissing} origin path(s) gone` : ''
        // Only the user store spans repositories, so only it needs the
        // breakdown; a project store's claims are all its own by definition.
        const origin =
          s.scope === 'user' && s.memory > 0
            ? ` (${s.memoryProjects} project${s.memoryProjects === 1 ? '' : 's'}${s.memoryCrossProject > 0 ? `, ${s.memoryCrossProject} cross-project` : ''}${missingNote})`
            : ''
        return `${s.exists ? '*' : ' '} ${s.scope.padEnd(8)} ${s.root}  skills=${s.skills} memory=${s.memory}${lifeSuffix}${historyNote}${origin}`
      }),
      ...(team.configured
        ? [
            team.usable
              ? `team: ${oneLine(team.manifest.name)}${team.manifest.version ? ` ${oneLine(team.manifest.version)}` : ''} — ${team.skills.length} skill(s), read-only`
              : `team: configured but unusable (${team.problems.length} problem(s)) — run nebis doctor`,
          ]
        : []),
      '',
      `counter: ${counter.n} task(s) since last reflection (${activeScope} scope)`,
      ...(activeRow && (activeRow.tokens.in > 0 || activeRow.tokens.out > 0)
        ? [
            `tokens: ${activeRow.tokens.in} in / ${activeRow.tokens.out} out` +
              `${activeRow.tokens.from ? ` since ${activeRow.tokens.from.slice(0, 10)}` : ''}` +
              ` — ${activeRow.tokens.note}`,
          ]
        : []),
      batch
        ? // The age belongs here as much as in `doctor`. `status` is the command a
          // person actually runs, and without it a batch that has been waiting five
          // days reads exactly like one that opened this morning — which is how a
          // stalled loop looks healthy. Both views name the same number now.
          `reflection: due — ${batch.id} (${Array.isArray(batch.records) ? batch.records.length : 0} record(s), open ${batchAge(batch)?.label ?? '?'}, attempt ${batch.attempts ?? 0}); run \`nebis reflect\``
        : // Two triggers, deliberately different: `record` opens a batch when the
          // counter reaches `N_TASKS`, and the scheduled `nebis reflect` opens one
          // whenever the window holds a learnable record — the daily job is the
          // backstop for a quiet day. `status` used to say `none due` for both,
          // so it contradicted the command it schedules.
          reflectWouldOpen
          ? `reflection: none due yet — ${learnableInWindow} learnable record(s) in the window, so the next scheduled \`nebis reflect\` will open a batch`
          : 'reflection: none due',
      ...(activeRow?.drops?.count > 0
        ? [
            activeRow.drops.current
              ? `DROPPED: the newest drop (${activeRow.drops.last}) is later than the newest recorded turn — the loop is losing turns now`
              : `drops: ${activeRow.drops.count} in the last 7 days, the newest ${activeRow.drops.last ?? 'unknown'} — recorded turns after that, so the loop recovered`,
          ]
        : []),
      ...payload.scopes.some((entry) => entry.memoryUnreadable > 0)
        ? [
            '',
            'WARNING — memory.jsonl has unreadable rows; counts above are partial:',
            ...payload.scopes
              .filter((entry) => entry.memoryUnreadable > 0)
              .map((entry) => `  ${entry.scope}: ${entry.root}/memory.jsonl`),
          ]
        : [],
      ...(payload.configWarnings.length > 0
        ? [
            '',
            'WARNING — config values that will be ignored (the default is used instead):',
            ...payload.configWarnings.map(
              (item) => `  ${item.key} = ${JSON.stringify(item.value)} in ${oneLine(item.file)} (${oneLine(item.problem)})`,
            ),
          ]
        : []),
      ...(payload.configErrors.length > 0
        ? [
            '',
            'WARNING — config file(s) that do not parse, using defaults instead:',
            ...payload.configErrors.map((item) => `  ${oneLine(item.file)}` ),
          ]
        : []),
    ].join('\n'),
  )
}

/**
 * What the loop has actually produced, from the store's own records.
 *
 * Everything here is local: the queue, the usage log, the ledger, the proposal
 * buckets and the replay runs. That is the honest scope of a tool with no
 * daemon and no server — "team analytics" beyond this belongs to whatever
 * aggregates several machines, and this command is the shape such a thing would
 * collect.
 *
 * Every number states its window, because the files it reads are pruned: a count
 * of 3 reads is three in the retained window, not three ever.
 */
function memoryReadHistory(scope, cwd, usage) {
  const reads = new Map()
  for (const row of usage) {
    if (row?.kind !== 'skill' || row.name !== MEMORY_SKILL) continue
    const at = Date.parse(row.ts)
    if (Number.isFinite(at)) reads.set(row.version, Math.max(reads.get(row.version) ?? -Infinity, at))
  }
  const versions = new Map()
  if (reads.size) {
    try {
      for (const row of readJsonl(layout(scope, { cwd }).ledger)) {
        if (row?.event === 'skill:write' && row.skill === MEMORY_SKILL && row.reason === 'memory-export' &&
            typeof row.after === 'string' && reads.has(row.after) && Array.isArray(row.memoryIds) &&
            row.memoryIds.every((id) => typeof id === 'string')) versions.set(row.after, row.memoryIds)
      }
    } catch { /* 无法核实旧版成员时，不据此标记已读或自动退役。 */ }
  }
  const latest = new Map()
  let unknown = -Infinity
  for (const [version, at] of reads) {
    const ids = versions.get(version)
    if (!ids) unknown = Math.max(unknown, at)
    else for (const id of ids) latest.set(id, Math.max(latest.get(id) ?? -Infinity, at))
  }
  return (id, applied) => ({
    via: latest.has(id) && (applied === null || latest.get(id) >= applied),
    unknown: unknown > -Infinity && (applied === null || unknown >= applied),
  })
}

export function cmdAudit(flags, cwd) {
  const scope = resolvedScope(flags, cwd)
  const home = os.homedir()
  const config = loadConfig(cwd)
  const configured = Number(config.AUTO_MERGE_ROLLBACK_DAYS)
  const windowDays = Number.isFinite(configured) && configured > 0 ? configured : 7
  const usageProblems = []
  const usage = readUsage(scope, { cwd, home, onError: (err) => usageProblems.push(err) })
  const now = Date.now()
  // `gc` prunes the usage log by `USAGE_RETENTION_DAYS`. A read older than that
  // horizon has no surviving record, so "not used" stops being evidence and
  // becomes an absence — the same distinction as an unreadable log, one row at a
  // time. Without this, pruning turned a read item into a stale one and
  // `--rollback` would retire it as never read.
  const usageRetentionDays = Number(loadConfig(cwd).USAGE_RETENTION_DAYS) > 0
    ? Number(loadConfig(cwd).USAGE_RETENTION_DAYS)
    : 180
  const usageHorizon = now - usageRetentionDays * 86400000
  const olderThanUsageHorizon = (stamp) => {
    const when = Date.parse(stamp ?? '')
    return Number.isFinite(when) && when < usageHorizon
  }
  const brokenProposals = []
  const mergedProposals = listProposals(scope, 'merged', {
    cwd,
    onError: (err) => brokenProposals.push(err),
  })
  // Ids only: the audit asks whether the claim a proposal created is still the
  // live one, and a map keeps that lookup from being a scan per row.
  const memoryById = new Map(
    readMemory(scope, { cwd, home, onError: () => {} })
      .filter((entry) => entry && typeof entry.id === 'string')
      .map((entry) => [entry.id, entry]),
  )
  const memoryRead = memoryReadHistory(scope, cwd, usage)
  const rows = mergedProposals.map((proposal) => {
    // `appliedAt` must be a string: `Date.parse(12345)` coerces the number and
    // happily returns a date ~1000 years away, which reported an age of
    // -3,768,602 days instead of admitting it could not read the timestamp.
    const applied =
      typeof proposal.appliedAt === 'string' ? Date.parse(proposal.appliedAt) : Number.NaN
    const ageDays = Number.isFinite(applied) ? (now - applied) / 86400000 : null
    // A read only counts if it happened after the merge. Reading the previous
    // body and then replacing it used to satisfy `used`, so a change nobody
    // had read since it landed was reported as in use — the audit hiding
    // exactly the stale item it exists to find.
    const appliedMs = Number.isFinite(applied) ? applied : null
    // A merged skill body can be replaced out of band. After that the name is the
    // same but the artifact is not, so a later read says nothing about this merge
    // — and neither does its absence, because there is nothing left to roll back.
    // `superseded` is that state; `used`/`stale` are claims about a live body.
    // Three states, not two: what this merge produced can still be live, can have
    // been replaced (an edit for a skill, a later amend for a memory claim), or
    // can be gone entirely. The last two both mean the merge is history rather
    // than a candidate for retirement — auditing a superseded claim as "nobody
    // read it" asks for a rollback of the very change that replaced it.
    const liveState = mergedLiveState(scope, proposal, { cwd, memory: memoryById })
    // What a reviewer cannot get from `used`/`stale`: how strong the evidence is
    // (computed, never typed in) and whether the claim still applies.
    const memoryRow =
      proposal.scope === 'memory' && typeof proposal.memoryId === 'string'
        ? memoryById.get(proposal.memoryId) ?? null
        : null
    const superseded = liveState !== 'live'
    const used = usage.some((record) => {
      const matches =
        (record.kind === 'proposal' && record.name === proposal.id) ||
        (proposal.scope === 'skill' && record.kind === 'skill' && record.name === proposal.target) ||
        (proposal.scope === 'memory' && record.kind === 'memory' && record.name === proposal.memoryId)
      if (!matches) return false
      if (appliedMs === null) return true
      const when = Date.parse(record.ts)
      return Number.isFinite(when) && when >= appliedMs
    })
    const history = memoryRow && memoryRead(proposal.memoryId, appliedMs)
    const usedViaMemorySkill = history?.via ?? false
    const read = used || usedViaMemorySkill
    const usageUnknown = usageProblems.length > 0 || (!read && history?.unknown === true)
    return {
      id: proposal.id,
      scope: proposal.scope,
      target: proposal.target,
      appliedAt: proposal.appliedAt ?? null,
      ageDays,
      // `null` when the merged body is gone: a read of the replacement says
      // nothing about this merge, so neither `true` nor `false` is honest.
      used: superseded ? null : used,
      // Same `null` rule: a superseded claim is not on the rendered file any
      // more, so a read of it says nothing about this merge either.
      usedViaMemorySkill: superseded ? null : usedViaMemorySkill,
      // Their absence past the retention horizon says nothing.
      usageTruncated: !read && olderThanUsageHorizon(proposal.appliedAt),
      // A forced merge is the one a reviewer should revisit: it went in
      // against a rule, not on its own evidence.
      forced: Boolean(proposal.forced),
      overrode: proposal.overrode ?? [],
      // No readable timestamp means the age is unknown, not zero: an item that
      // could never go stale would be permanently exempt from the T+7 audit.
      ageUnknown: ageDays === null,
      // With an unreadable usage log, "not used" is unproven: never call an
      // item stale on missing evidence.
      usageUnknown,
      // The merged body is gone: the row is history, not a candidate for
      // retirement, and its `used` flag cannot be trusted either way.
      superseded,
      // Which of the two superseded states, so a reader can tell a hand edit from
      // a deletion without opening the store.
      liveState,
      ...(memoryRow
        ? { lifecycle: lifecycleOf(memoryRow), ...confidenceOf(memoryRow) }
        : {}),
      stale:
        // An expired claim is stale by its own statement, whatever its age: the
        // window asks "has this had time to prove itself", and a rule past its
        // `validUntil` has answered that question already.
        (memoryRow !== null && lifecycleOf(memoryRow) === 'expired') ||
        // Explicit rather than relying on `!null`: a superseded row is history.
        (!superseded &&
          !usageUnknown &&
          !(!read && olderThanUsageHorizon(proposal.appliedAt)) &&
          ageDays !== null &&
          ageDays >= windowDays &&
          !read),
    }
  })
  // Memory claims that no merged proposal accounts for — promoted ones, and
  // entries written into the store directly. `usage memory <id>` has always been
  // recorded for them and nothing ever read it, so a rule that reached every
  // agent on the machine was exempt from the audit that exists to prune unread
  // rules. They cannot be rolled back (there is no proposal), but they can be
  // retired, and `retireMemory` keeps its own hash fence.
  const covered = new Set(mergedProposals.map((proposal) => proposal.memoryId).filter(Boolean))
  const memoryProblems = []
  const standalone = readMemory(scope, { cwd, home, onError: (err) => memoryProblems.push(err) })
    .filter((entry) => entry && entry.status === 'merged' && typeof entry.id === 'string')
    .filter((entry) => !covered.has(entry.id))
    .map((entry) => {
      const merged = Date.parse(entry.ts)
      const appliedMs = Number.isFinite(merged) ? merged : null
      const used = usage.some((record) => {
        if (record.kind !== 'memory' || record.name !== entry.id) return false
        if (appliedMs === null) return true
        const when = Date.parse(record.ts)
        return Number.isFinite(when) && when >= appliedMs
      })
      const ageDays = appliedMs === null ? null : (now - appliedMs) / 86400000
      const history = memoryRead(entry.id, appliedMs)
      const read = used || history.via
      const usageUnknown = usageProblems.length > 0 || memoryProblems.length > 0 || (!read && history.unknown)
      return {
        id: entry.id,
        source: 'memory',
        scope: 'memory',
        target: entry.id,
        lifecycle: lifecycleOf(entry),
        ...confidenceOf(entry),
        claim: typeof entry.claim === 'string' ? entry.claim : '',
        appliedAt: entry.ts ?? null,
        ageDays,
        used,
        forced: false,
        overrode: [],
        ageUnknown: ageDays === null,
        usedViaMemorySkill: history.via,
        usageUnknown,
        usageTruncated: !read && olderThanUsageHorizon(entry.ts),
        stale:
          lifecycleOf(entry) === 'expired' ||
          (!usageUnknown && !olderThanUsageHorizon(entry.ts) && ageDays !== null && ageDays >= windowDays && !read),
      }
    })
  rows.push(...standalone)

  let memorySkillRefreshed = null
  if (flags.rollback) {
    const release = acquireStoreLock(scope, { cwd })
    try {
      for (const row of rows) {
        if (!row.stale) continue
        if (row.source === 'memory') {
          const entry = readMemory(scope, { cwd, home }).find((item) => item?.id === row.id)
          if (!entry) {
            row.retired = false
            row.rollbackError = `memory entry disappeared: ${row.id}`
            continue
          }
          const result = retireMemory(
            scope,
            { id: `audit:t+7:${row.id}`, memoryId: row.id, baseHash: memoryHash(entry) },
            { cwd, home },
          )
          row.retired = !result?.error
          if (result?.error) row.rollbackError = result.error
          continue
        }
        const result = rollbackMergedProposal(scope, row.id, cwd, 'audit:t+7')
        row.rolledBack = result.ok
        if (!result.ok) row.rollbackError = result.error
      }
      // Same rule as `proposal rollback`: a claim the audit just retired is still
      // rendered into `nebis-memory` until the file is rebuilt, and the audit's
      // job is to take unread rules out of the agent's context. Rebuilding once
      // after the loop keeps this a single write instead of one per item.
      if (
        rows.some((row) => row.stale && (row.rolledBack || row.retired)) &&
        readSkill(scope, MEMORY_SKILL, { cwd, home }) !== null
      ) {
        try {
          const rebuilt = generateMemorySkill(scope, { cwd })
          memorySkillRefreshed = rebuilt?.error ? null : Boolean(rebuilt?.written || rebuilt?.removed)
        } catch {
          memorySkillRefreshed = null
        }
      }
    } finally {
      release()
    }
  }

  const forced = rows.filter((row) => row.forced)
  const undated = rows.filter((row) => row.ageUnknown)
  const text = [
    `T+${windowDays} audit (${rows.filter((row) => row.stale).length} stale, ${forced.length} forced${undated.length > 0 ? `, ${undated.length} undated` : ''})`,
    ...(memorySkillRefreshed === null || !rows.some((row) => row.rolledBack || row.retired)
      ? []
      : [memorySkillRefreshed ? '  nebis-memory rebuilt from what is still active' : '  nebis-memory is already current']),
    ...rows.map(
      (row) =>
        `  ${row.id}  ${row.scope}/${row.target}  age=${row.ageDays === null ? 'unknown' : `${row.ageDays.toFixed(1)}d`}  used=${row.used === null ? 'unknown' : row.used}${row.usedViaMemorySkill ? ' (via nebis-memory)' : row.usageUnknown ? ' (incomplete usage history)' : ''}${row.forced ? `  FORCED(${oneLine((row.overrode ?? []).join('+')) || 'unspecified'})` : ''}${row.superseded ? `  SUPERSEDED(the merged ${row.scope === 'memory' ? 'claim' : 'body'} is ${row.liveState === 'missing' ? 'gone' : 'replaced'}; use=unknown)` : ''}${row.lifecycle === 'expired' ? '  EXPIRED' : ''}${row.stale ? '  STALE' : ''}${row.rolledBack ? '  ROLLED BACK' : ''}${row.retired ? '  RETIRED' : ''}${row.rollbackError ? `  ERROR: ${oneLine(row.rollbackError)}` : ''}` +
        // A memory row is identified only by its hash; the claim is what the
        // reviewer actually needs to decide whether it still earns its place.
        (row.source === 'memory' && row.claim ? `  "${row.claim.slice(0, 70)}${row.claim.length > 70 ? '…' : ''}"` : ''),
    ),
    flags.rollback && rows.every((row) => !row.stale) ? 'nothing stale to roll back' : '',
    ...(rows.some((row) => row.usageTruncated)
      ? [
          '',
          `note — ${rows.filter((row) => row.usageTruncated).length} item(s) are older than USAGE_RETENTION_DAYS ` +
            `(${usageRetentionDays}d); a read that old has no surviving record, so they are not reported stale`,
        ]
      : []),
    ...(usageProblems.length > 0
      ? [
          '',
          `WARNING — the usage log could not be read, so nothing is reported stale:`,
          ...usageProblems.map((err) => `  ${err.file}  (${err.message})`),
        ]
      : []),
    ...(brokenProposals.length > 0
      ? [
          '',
          `WARNING — ${brokenProposals.length} merged proposal file(s) could not be read and are not audited:`,
          ...brokenProposals.map((err) => `  ${err.file}  (${err.message})`),
        ]
      : []),
  ]
    .filter(Boolean)
    .join('\n')
  out(
    {
      windowDays,
      rows,
      unreadable: brokenProposals.map((err) => ({ file: err.file, message: err.message })),
      // The text names these; the JSON has to as well, or a reader of the JSON
      // cannot tell why nothing was reported stale.
      usageUnreadable: usageProblems.map((err) => ({
        file: err.file,
        message: err.message,
        detail: 'could not be read, so nothing is reported stale',
      })),
      usageRetentionDays,
      usageTruncated: rows.filter((row) => row.usageTruncated).map((row) => row.id),
    },
    flags.json,
    text,
  )
}

/**
 * The "kernel is not on PATH" pair, printed by `doctor` and carried by `--json`.
 *
 * One definition, because the two views drifting apart is exactly what the text/
 * JSON agreement check exists to catch — and it did: the advice sentence was
 * text-only, which a suite run with a clean PATH exposed while `npm test` (npm
 * prepends `node_modules/.bin`, where the workspace bin lives) kept the branch
 * dormant and green.
 */
export const KERNEL_PATH_WARNING = 'nebis is not on PATH — hooks will fail silently'

export const KERNEL_PATH_ADVICE =
  'install it globally (`npm i -g @nebis/cli`) or re-wire with --command "<absolute path>"'


/**
 * Config files that exist but do not parse.
 *
 * `resolveConfig` skipped them so a typo cannot take down the whole CLI — but
 * skipping silently meant every threshold quietly fell back to its default and
 * nothing said so. A broken config is a state the operator has to know about.
 */
/**
 * Does this scope's memory.jsonl parse? Kept separate from the count so
 * `status` can report both without reading the file twice into the same call.
 */
/**
 * Skills the kernel should not hand to an agent.
 *
 * The proposal path caps a body at 256 KiB; a skill that predates that cap (or
 * was written by hand) can still be enormous or not even be text. Neither is a
 * skill an agent can use, and both are invisible from `skills`, which only
 * lists names.
 */
export const MAX_SKILL_BYTES = 256 * 1024


export function skillFileIssues(cwd) {
  const issues = []
  for (const scope of ['project', 'user', 'builtin']) {
    // A directory with no SKILL.md is not a skill, but leaving it unreported
    // means a hand-created one (or an interrupted write) is invisible.
    for (const name of orphanSkillDirs(scope, { cwd })) {
      issues.push({ scope, name, bytes: 0, problem: 'no-skill-md', detail: 'no SKILL.md in this directory' })
    }
    for (const name of listSkills(scope, { cwd })) {
      const file = path.join(skillDir(scope, name, { cwd }), 'SKILL.md')
      let bytes
      try {
        bytes = fs.readFileSync(file)
      } catch {
        continue
      }
      // `detail` is the sentence the text view prints, carried in the JSON so the
      // machine-readable view says the same thing instead of only encoding it in
      // `problem: "not-utf8"`.
      const entry = { scope, name, bytes: bytes.length }
      // One problem per skill: a 300 KiB non-UTF-8 body is reported by its size
      // and encoding, not three times over. The listing prints one line each.
      if (bytes.length > MAX_SKILL_BYTES) {
        issues.push({ ...entry, problem: 'oversized', detail: `${bytes.length} bytes (limit ${MAX_SKILL_BYTES})` })
        continue
      }
      let decoded = null
      try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        decoded = null
      }
      if (decoded === null) {
        issues.push({ ...entry, problem: 'not-utf8', detail: 'not valid UTF-8' })
        continue
      }
      // A conflict is one problem with a file and a line number, reported by
      // `defects.mergeConflicts`; listing the same merge here as an unusable
      // skill too would count one file twice and hide which is the cause.
      if (conflictMarker(decoded, { skipFenced: true }) > 0) continue

      // A SKILL.md that loads as text but has no usable frontmatter is just as
      // unusable to the agent as one that is not UTF-8 — and it used to pass here
      // and then be *exported*, so `.agents/skills/<name>` pointed at a skill no
      // host would load. `assertSkillFrontmatter` guards every write; this is the
      // read-side check for a file that got in another way (hand-written, copied,
      // or written before the rule existed).
      try {
        assertSkillFrontmatter(decoded, { expectedName: name, label: `${name} SKILL.md` })
      } catch (err) {
        // Only a validation refusal is a content problem. A `ReferenceError` here
        // once got recorded as `bad-frontmatter` for every skill in the store,
        // because the import was missing and the catch was wide.
        if (!(err instanceof ValidationError)) throw err
        issues.push({ ...entry, problem: 'bad-frontmatter', detail: err.message })
      }
    }
  }
  return issues
}

/**
 * Merged memory rows sharing an id.
 *
 * Ids come from `Date.now().toString(36)` plus random, so a clash needs an
 * outside cause — a bad merge, a hand edit, a copied store. It matters because
 * amend and retire resolve an id to *one* claim and then act on the whole set:
 * amending one duplicate supersedes both, so a separate claim disappears without
 * ever being named. Reported rather than resolved, because the kernel cannot
 * know which row is the real one.
 */
export function duplicateMemoryIds(cwd) {
  const found = []
  for (const scope of ['project', 'user', 'builtin']) {
    const counts = new Map()
    for (const entry of readMemory(scope, { cwd, onError: () => {} })) {
      if (!entry || entry.status !== 'merged' || typeof entry.id !== 'string' || entry.id === '') continue
      counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1)
    }
    for (const [id, count] of counts) {
      if (count > 1) found.push({ scope, id, count })
    }
  }
  return found
}

/**
 * One verdict for `doctor`, used by both the text and the JSON view.
 *
 * With several problems the warnings sit below two tables and a page of adapter
 * notes, so "is anything wrong?" needed a scroll; and a summary that only exists
 * in one view drifts from the other.
 */
export const PROBLEM_GROUPS = [
  ['kernelNotOnPath', 'kernel not on PATH'],
  // `pluginNotInstalled` is deliberately NOT counted here. It means "a known
  // adapter whose package is not installed on this machine", which is a capability
  // the machine does not have rather than a fault in the setup — and on a fresh
  // install it made every verdict read `problems: 2`, a constant offset that
  // teaches the reader to ignore the number. It is reported as availability in the
  // header instead, and stays in `defects` for anything that wants the list.
  ['configuredNeverTriggered', 'adapter with no records in the window'],
  ['mcpConfigInvalid', 'invalid MCP config'],
  ['unusableSkills', 'unusable skill'],
  // The entries carry `count`, which `summarizeProblems` sums — so the label
  // names the unit: two rows sharing one id shows as 2, not as one duplicate.
  ['duplicateMemoryIds', 'memory row sharing an id'],
  ['unreadableMemory', 'unreadable memory file'],
  // A dropped turn means the loop missed an observation it was handed.
  ['droppedTurns', 'dropped turn'],
  ['unrollbackable', 'merge that cannot be rolled back'],
  ['vanishedMerges', 'merged change whose result is gone'],
  ['blockedPending', 'pending proposal that can no longer apply'],
  ['unparsableConfig', 'unparsable config'],
  ['invalidConfigValues', 'invalid config value'],
  ['unreadableProposals', 'unreadable proposal'],
  ['mergeConflicts', 'file with a merge conflict'],
  ['gitignoreIneffective', 'machine-local path that git would still commit'],
  ['expiredClaims', 'expired memory claim still merged'],
  ['teamKnowledge', 'team knowledge problem'],
  ['danglingTeamLinks', 'team link that points at nothing'],
  ['unreadableBatch', 'unreadable batch file'],
  ['emptyBatches', 'empty reflection batch'],
  ['pendingInOtherScopes', 'pending proposal in another scope'],
  ['pendingMissingReplay', 'pending without its replay run'],
]


export function summarizeProblems(defects) {
  const groups = PROBLEM_GROUPS.map(([key, label]) => {
    const value = defects?.[key]
    if (!Array.isArray(value)) return { key, label, count: 0 }
    // Some entries carry a count of their own (`pendingInOtherScopes` is one
    // entry per scope). Counting entries would say "1" for a scope holding five
    // proposals, which is the number the reader is deciding about.
    const counted = value.every((entry) => entry && typeof entry.count === 'number')
    return {
      key,
      label,
      count: counted ? value.reduce((sum, entry) => sum + entry.count, 0) : value.length,
    }
  }).filter((group) => group.count > 0)
  return { total: groups.reduce((sum, group) => sum + group.count, 0), groups }
}

/**
 * Store files with an unresolved git merge in them.
 *
 * A conflict is not corruption the kernel can repair: two people changed the
 * same line, and only a human knows which side is right. What the kernel can do
 * is refuse to pretend it read the file, and name the conflict before the reader
 * meets `Unexpected token '<'` in five different commands. Machine-local files
 * (queue, proposals, runs) are skipped: they are gitignored, so a conflict there
 * means a hand edit, and the unreadable-file warnings already carry the message.
 */
export function mergeConflictFiles(cwd) {
  const found = []
  const inspect = (scope, file, options) => {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      return
    }
    const line = conflictMarker(text, options)
    if (line > 0) found.push({ scope, file, line })
  }
  for (const scope of ['project', 'user']) {
    const paths = layout(scope, { cwd })
    for (const file of [paths.config, paths.memory, paths.counter, paths.batch]) inspect(scope, file)
    // A skill body is the one place a marker can hide inside a fenced example of
    // a conflict, so fences are skipped there and only there.
    for (const name of listSkills(scope, { cwd })) {
      inspect(scope, path.join(skillDir(scope, name, { cwd }), 'SKILL.md'), { skipFenced: true })
    }
    if (exists(paths.replayTasks)) {
      for (const name of fs.readdirSync(paths.replayTasks)) {
        if (name.endsWith('.json')) inspect(scope, path.join(paths.replayTasks, name))
      }
    }
  }
  return found.sort((a, b) => a.file.localeCompare(b.file))
}

/**
 * Machine-local entries a project store's .gitignore does not carry.
 *
 * `init` adds them, and this is the check that says a store created by an older
 * version still needs it. A missing entry is not fatal on its own; it becomes a
 * committed counter or queue the first time someone runs `git add -A`.
 */
export function ignoreDrift(cwd) {
  const file = path.join(layout('project', { cwd }).root, '.gitignore')
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    // A store whose file is gone predates the rule or had it removed; both are
    // drift, and reporting every entry is the honest answer.
  }
  const lines = new Set(text.split('\n').map((line) => line.trim()))
  return { file, missing: MACHINE_LOCAL_ENTRIES.filter((entry) => !lines.has(entry)) }
}

/**
 * Machine-local files a real git repository would still commit.
 *
 * The `.nebis/.gitignore` can be right on paper and wrong in effect: a later
 * negation rule, a repository-level `.gitignore`, or a file that was force-added
 * before the rule existed all leave `queue/` and `counter.json` committable. The
 * consequence is exactly the multi-person failure the audit named — two people
 * whose counters and append-only logs fight on every merge — so it is worth
 * checking with git itself rather than trusting that the file exists.
 *
 * Silent when the store is not inside a git work tree, or when git is not
 * available: there is nothing to be wrong about there.
 */
export function ignoredInGit(storeRoot) {
  const result = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: storeRoot,
    encoding: 'utf8',
    timeout: 2000,
  })
  if (result.status !== 0 || String(result.stdout ?? '').trim() !== 'true') return []
  const leaked = []
  for (const entry of MACHINE_LOCAL_ENTRIES) {
    const check = spawnSync('git', ['check-ignore', '--quiet', path.join('.nebis', entry)], {
      cwd: storeRoot,
      encoding: 'utf8',
      timeout: 2000,
    })
    // 0 = ignored, 1 = not ignored, anything else (no git, no repo) = unknown.
    if (check.status === 1) leaked.push(entry)
  }
  return leaked
}

