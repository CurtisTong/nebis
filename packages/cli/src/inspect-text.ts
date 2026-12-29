/**
 * Text renderers shared by the read-only inspection views.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectAll, verificationBadge } from './adapters.js'
import { applyGc } from './gc.js'
import { chineseText } from './locale.js'
import { MAX_CLAIM_CHARS, MAX_MEMORY_ENTRIES, MEMORY_SKILL, generateMemorySkill, memorySkillText, selectTargets, targetRoot, teamDanglingLinks } from './export.js'
import { isLearnable } from './record.js'
import { activeMemory, confidenceOf, isFixture, lifecycleOf, lifecycleSummary } from './lifecycle.js'
import { defaultWriteScope, discoverProjectRoot, resolveConfig, resolutionOrder } from './scope.js'
import { loadTeam } from './team.js'
import { ValidationError, assertSkillFrontmatter } from './validate.js'
import { MACHINE_LOCAL_ENTRIES, acquireStoreLock, batchAge, layout, listProposals, listSkills, orphanSkillDirs, memoryHash, droppedTurns, readBatch, readCounter, readMemory, readQueue, readSkill, readQueueSince, skillDir, showVersion, readReplayRun, readUsage, retireMemory, rollbackMemoryProposal, summarizeBatch, writeSkill } from './store.js'
import { conflictMarker, exists, oneLine, today, readJsonl, resolveOnPath } from './util.js'
import { KERNEL_ROOT, VERSION, loadConfig, out, resolvedScope } from './cli-core.js'
import { renderSkillTrustLines } from './skill-trust.js'
import { doctorAdvice, renderDiagnosisLines } from './doctor-diagnosis.js'
import { configErrors, configValueWarnings, mergedLiveState, pendingInOtherScopes, rollbackMergedProposal, skillDescriptionSources, skillDescriptionUsage } from './views.js'

export const scopeLabels: any = { project: '项目', user: '用户', builtin: '内置', team: '团队' }

export function reflectionText(batch: any) {
  if (!batch) return '复盘  暂无待处理批次'
  return `复盘  待处理 ${batch.id}（${batch.records} 条记录，已等待 ${batch.ageHours ?? '?'} 小时，已尝试 ${batch.attempts} 次），请运行 nebis reflect`
}

export function statusTextZh(data: any, activeRow: any) {
  const { scopes, team, counter, activeScope, batch, reflectWouldOpen, learnableInWindow } = data
  const { tokens, drops } = activeRow ?? {}
  return [
    `nebis ${VERSION} · 运行状态`,
    ...scopes.map((s: any) => {
      const { active, expired, scheduled } = s.memoryLifecycle
      const history = s.memoryRows - active - expired - scheduled
      const origins = s.scope === 'user' && s.memory > 0 ? `，涉及 ${s.memoryProjects} 个项目，跨项目 ${s.memoryCrossProject} 条，失效路径 ${s.memoryOriginsMissing} 个` : ''
      return `${scopeLabels[s.scope]}  ${s.root}  ${s.exists ? '' : '未初始化  '}技能 ${s.skills}，有效记忆 ${s.memory}，过期 ${expired}，待生效 ${scheduled}，历史 ${history}${origins}`
    }),
    team.configured && (team.usable ? `团队  ${team.name} ${team.version ?? ''}，只读技能 ${team.skills} 个` : `团队知识不可用，发现 ${team.problems} 个问题，请运行 nebis doctor`),
    `计数  ${scopeLabels[activeScope]}作用域自上次复盘以来共 ${counter.n} 个任务`,
    tokens && (tokens.in || tokens.out) && `令牌  输入 ${tokens.in}，输出 ${tokens.out}，仅统计最近 ${tokens.retentionDays} 天内保留的记录（自 ${tokens.from?.slice(0, 10) ?? '未知日期'} 起）`,
    reflectWouldOpen ? `复盘  有 ${learnableInWindow} 条可学习记录，下次运行 nebis reflect 将创建批次` : reflectionText(batch),
    ...((data.lifecycle?.nextActions ?? []).map((item: any) => `下一步  ${item.stage}  ${item.command}`)),
    drops?.count && `近 7 天丢失 ${drops.count} 个回合，最近一次 ${drops.last ?? '未知'}，${drops.current ? '仍在丢失，请运行 nebis doctor' : '之后已恢复记录'}`,
    ...scopes.filter((s: any) => s.memoryUnreadable).map((s: any) => `警告  ${s.root}/memory.jsonl 有无法读取的记录，统计不完整。`),
    ...data.configWarnings.map((item: any) => `配置值无效，已使用默认值  ${item.file}  ${item.key} = ${JSON.stringify(item.value)}`),
    ...data.configErrors.map((item: any) => `配置解析失败，已使用默认值，请修复 ${item.file}`),
    !batch && !reflectWouldOpen && '运行 nebis doctor 检查宿主接入和存储状态。',
  ].filter(Boolean).map((line: any) => oneLine(line)).join('\n')
}

export { doctorAdvice }

export function doctorTextZh({ kernelOnPath, rows, budget, defects, problemSummary, team, batch, skillTrust, diagnostics = [] }: any) {
  const states: any = { live: '已收到记录', configured: '已配置', 'configured-never-triggered': '已配置，保留期内无记录', 'configured-mcp-awaiting-use': '已配置，等待首次写入', 'mcp-config-invalid': '配置无效', 'present-but-unconfigured': '未配置', 'plugin-not-installed': '插件未安装', 'plugin-installed-unconfigured': '插件已安装，未配置', absent: '未检测到' }
  return [
    `nebis ${VERSION} · 本地诊断`,
    `适配器  ${rows.length - defects.pluginNotInstalled.length}/${rows.length} 可用`,
    `问题  ${problemSummary.total} 项`,
    `PATH  ${kernelOnPath ?? '未找到 nebis'}`,
    team.configured && `团队知识  ${team.usable ? `${team.manifest.name}，${team.skills.length} 个技能` : '不可用'}  ${team.root}`,
    ...rows.map((r: any) => `${r.label}  ${r.supportLevel ?? 'unverified'}  ${r.tier ?? '—'}  ${r.packageVersion ?? '-'}  验证 ${r.verified}/4  ${states[r.verdict] ?? r.verdict}${r.lastSeen ? `  最后记录 ${r.lastSeen}` : ''}`),
    `技能  可见 ${budget.skills} 个，描述占用 ${budget.descPct.toFixed(2)}% / ${budget.descBudgetPct}%${budget.descOver ? ' 超出预算' : ''}`,
    `记忆  ${budget.memoryTokens} 个令牌，占用 ${(budget.memoryRatio * 100).toFixed(2)}% / ${(budget.memoryBudgetRatio * 100).toFixed(2)}%${budget.memoryOver ? ' 超出预算' : ''}`,
    budget.memoryDropped && `记忆超出上限，${budget.memoryDropped} 条旧记录未写入技能。`,
    !defects.unreadableBatch.length && reflectionText(summarizeBatch(batch)),
    ...problemSummary.groups.flatMap(({ key, count }: any) => [
      `警告  ${doctorAdvice[key] ?? key}（${count}）`,
      ...defects[key].map((item: any) => typeof item === 'string' ? item : [item.scope, item.file, item.line, item.key, item.id, item.name, item.skill, item.dest, item.target, item.reason, item.runId, item.message, item.detail, item.count, item.advice].filter(Boolean).join('  ')),
    ]),
    ...defects.ignoreDrift.map((item: any) => `请运行 nebis init 补齐 ${item.file} 中的忽略规则。`),
    ...defects.scheduledClaims.map((item: any) => `记忆 ${item.id} 将于 ${item.validFrom} 生效。`),
    ...rows.filter((r: any) => r.status === 'plugin-not-installed').map((r: any) => `${r.label} 可选安装  npm i -D ${r.packageName}`),
    ...renderDiagnosisLines(diagnostics, 'zh'),
    '运行 nebis status 查看当前作用域，运行 nebis doctor --json 查看完整诊断。',
    ...(skillTrust ? ['', ...renderSkillTrustLines(skillTrust, { zh: true })] : []),
  ].filter(Boolean).map((line: any) => oneLine(line)).join('\n')
}
