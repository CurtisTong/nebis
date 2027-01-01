import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from './cli-core.js'
import { projectDigest, versionedId } from './exposure-key.js'
import { confidenceWordOf, lifecycleOf } from './lifecycle.js'
import { applyMemoryHistory, applyRejectionHistory, claimWords, inheritedSkill } from './proposal.js'
import { classify, DEFAULTS, RiskError } from './risk.js'
import { findProjectRoot } from './scope.js'
import { layout, listProposals, memoryHash, readMemory, readSkill } from './store.js'
import { oneLine, readJson, shortSessionId, today } from './util.js'
import { assertProposalShape, assertProposalSkillName, PROPOSAL_ID, ValidationError } from './validate.js'
import { observedSessions, skillDescriptionUsage } from './views.js'
import type { MemoryRecord, StoredProposal } from './store.js'
import type { StoreLayoutPaths } from './store-lock.js'
import type { RiskUsageContext } from './risk.js'

export interface CorrectionProposalRule {
  id?: unknown
  project?: unknown
  solution?: unknown
  object?: unknown
  constraint?: unknown
  text?: unknown
  fingerprints?: unknown
  [key: string]: unknown
}

export interface CorrectionProposal {
  id: string
  ts: string
  status: string
  action: string
  baseHash: null
  claim: string
  evidence: Array<{ session: string; signal: string; step: number }>
  feedback?: { kind: string; candidateId: string; fingerprints: string[] }
  confidence: string
  scope?: string
  target?: string
  patch?: { after: string }
  shadows?: { scope?: string; mandatory?: boolean } | null
  kind?: string
  project?: string | null
  [key: string]: unknown
}

export interface CorrectionProposalResult {
  proposal: CorrectionProposal | null
  next: string
}

export interface CorrectionBinding {
  knowledgeId: string
  appliedAt: string | undefined
}

const manual = (next: string): CorrectionProposalResult => ({ proposal: null, next })

function nextId(paths: StoreLayoutPaths, date: Date, memory: MemoryRecord[]): string | null {
  const used = new Set(memory.flatMap((row) => [row?.proposal, row?.retiredBy]))
  const prefix = `p-${today(date).replaceAll('-', '')}-`
  const dirs = [paths.pending, paths.merged, paths.rejected, paths.rolledBack]
  // 损坏或未完成移动的文件也占用编号。
  for (let n = 1; n <= 999; n++) {
    const id = prefix + String(n).padStart(3, '0')
    if (!used.has(id) && !dirs.some((dir) => fs.lstatSync(path.join(dir, `${id}.json`), { throwIfNoEntry: false }))) return id
  }
  return null
}

// 调用方在同一把存储锁内准备并写入提案。这里只读取，不采纳或导出。
export function prepareCorrectionProposal(scope: string, cwd: string, rule: CorrectionProposalRule, sessions: unknown, { now = Date.now() }: { now?: number } = {}): CorrectionProposalResult {
  if (!['project', 'user'].includes(scope)) return manual('请在项目库或用户库中审阅。')
  if (rule.solution === 'test') return manual('保留补充回归测试的行动项，代码改动需单独审阅。')
  if (rule.solution === 'lint') return manual('保留添加检查工具的行动项，工具和配置改动需单独审阅。')
  if (!['memory', 'rule', 'skill'].includes(rule.solution as string)) return manual('请核对解决方式。')
  if (scope === 'user' && rule.solution !== 'memory') {
    return manual('请在原项目的项目库（--scope project）手工审阅，不写入用户库。')
  }
  const paths = layout(scope, { cwd })
  if (rule.project !== projectDigest(cwd) || (scope === 'project' && paths.root === layout('user', { cwd }).root)) {
    return manual('请回到纠正发生的原项目审阅。')
  }
  if (!Array.isArray(sessions) || sessions.some((s) => typeof s !== 'string' || !s.trim() || s === 'unknown')) {
    return manual('请核对纠正来源会话。')
  }
  if (![rule.object, rule.constraint, rule.text].every((s) => typeof s === 'string' && s.trim())) {
    return manual('请补全适用对象、约束和改法后再审阅。')
  }
  const claim = `处理「${rule.object}」时遵守「${rule.constraint}」。${rule.text}`
  if (rule.solution !== 'skill' && claim.length > 300) {
    return manual('对象、约束和改法合计超过记忆提案的 300 字上限，请精简后手工提交，未截断正文。')
  }
  const unique = [...new Set(sessions.map(shortSessionId))]
  if (unique.length < 2) return manual('请核对至少两个独立会话中的明确纠正。')
  // 纠正只定位到会话，未记录宿主步骤。每个会话只引用一次，保留最近传入的至多 20 项。
  const evidence = unique.slice(-20).map((session) => ({ session, signal: 'S2', step: 0 }))
  const date = new Date(now)
  const config = loadConfig(cwd)
  const opts = { cwd, onError: () => { throw new ValidationError('无法核对已有提案或记忆。') } }
  try {
    const memory: MemoryRecord[] = rule.solution === 'skill' ? [] : readMemory(scope, opts)
    const id = nextId(paths, date, memory)
    if (!id) return manual('今日提案编号已用完，请改日再试。')
    const pending: StoredProposal[] = listProposals(scope, 'pending', opts)
    // checkProposalLimit 会直接退出 CLI，保留行动项时需要返回指引。
    if (pending.length >= Number(config.MAX_PROPOSALS_PER_BATCH ?? DEFAULTS.MAX_PROPOSALS_PER_BATCH)) {
      return manual('待审提案已达上限，请先审阅已有提案。')
    }
    const proposal: CorrectionProposal = { id, ts: date.toISOString(), status: 'proposed', action: 'add', baseHash: null,
      claim: claim.length <= 300 ? claim : `处理「${rule.object}」时的项目操作步骤，详见技能正文。`,
      evidence,
      ...(typeof rule.id === 'string' && Array.isArray(rule.fingerprints)
        ? { feedback: { kind: 'correction', candidateId: rule.id, fingerprints: rule.fingerprints.filter((value) => typeof value === 'string') } }
        : {}),
      confidence: confidenceWordOf({ evidence }) }
    const usage: RiskUsageContext = observedSessions(scope, cwd)
    if (rule.solution === 'skill') {
      const target = assertProposalSkillName(`correction-${rule.id}`)
      if (pending.some((p) => p.scope === 'skill' && p.target === target) || readSkill(scope, target, { cwd })) {
        return manual('已有同名技能或待审提案，请手工审阅现有版本。')
      }
      const description = JSON.stringify(`本项目中处理「${oneLine(rule.object)}」时使用。`)
      const after = `---\nname: ${target}\ndescription: ${description}\n---\n\n${claim}\n`
      Object.assign(proposal, { scope: 'skill', target, patch: { after }, shadows: inheritedSkill(scope, target, cwd) })
      assertProposalShape(proposal)
      Object.assign(usage, skillDescriptionUsage(scope, cwd, config, { proposal }))
    } else {
      Object.assign(proposal, { scope: 'memory', target: 'memory.jsonl', kind: rule.solution === 'rule' ? 'rule' : 'preference' })
      // 用户库提案可能在其他目录被审阅，绑定生成时核实的项目。
      if (scope === 'user') proposal.project = findProjectRoot(cwd)
      assertProposalShape(proposal)
      if (pending.some((p) => p.scope === 'memory' && claimWords(p.claim) === claimWords(proposal.claim))) {
        return manual('已有相同内容的待审记忆，请先审阅该提案。')
      }
      applyMemoryHistory(proposal, memory, { nearDuplicates: true })
    }
    applyRejectionHistory(proposal, config, listProposals(scope, 'rejected', opts))
    Object.assign(proposal, classify(proposal, config, usage, { ...opts, storeScope: scope }))
    const note = proposal.scope === 'skill' ? '技能尚无回放证据。' : ''
    return { proposal, next: `${note}提交后请用 nebis proposal show ${id} --scope ${scope} 审阅。` }
  } catch (error) {
    if (error instanceof RiskError) return manual('技能内容触发审阅保护，请移除干预审阅或预先批准的表述后手工提交。')
    if (error instanceof ValidationError) return manual(`未生成提案，请先核对。${oneLine(error.message, 160)}`)
    throw error
  }
}

export function resolveCorrectionVersion(scope: string, cwd: string, proposalId: string): string | null {
  return resolveCorrectionBinding(scope, cwd, proposalId)?.knowledgeId ?? null
}

export function resolveCorrectionBinding(scope: string, cwd: string, proposalId: string): CorrectionBinding | null {
  if (!['project', 'user'].includes(scope) || typeof proposalId !== 'string' || !PROPOSAL_ID.test(proposalId)) return null
  try {
    const paths = layout(scope, { cwd })
    if (scope === 'project' && paths.root === layout('user', { cwd }).root) return null
    const proposal = readJson<StoredProposal | null>(path.join(paths.merged, `${proposalId}.json`))
    if (proposal?.id !== proposalId || proposal.status !== 'merged' || proposal.action !== 'add') return null
    assertProposalShape(proposal)
    if (proposal.scope === 'skill' && scope === 'project') {
      const skill = readSkill(scope, assertProposalSkillName(proposal.target), { cwd })
      if (!skill || skill.text !== proposal.patch?.after || skill.hash.slice(0, 12) !== proposal.afterHash) return null
      return { knowledgeId: `skill:${proposal.target}@${proposal.afterHash}`, appliedAt: proposal.appliedAt }
    }
    if (proposal.scope !== 'memory' || proposal.target !== 'memory.jsonl') return null
    const entries = readMemory(scope, { cwd }).filter((entry) => entry?.id === proposal.memoryId)
    const [entry] = entries
    if (entries.length !== 1 || entry!.scope !== scope || entry!.proposal !== proposalId || lifecycleOf(entry) !== 'active' ||
        (scope === 'user' && entry!.project && entry!.project !== findProjectRoot(cwd)) || memoryHash(entry) !== memoryHash({ ...proposal, ...(entry!.hashVersion !== undefined ? { hashVersion: entry!.hashVersion } : {}) })) return null
    const id = `memory:${entry!.id}@${memoryHash(entry)}`
    return versionedId.test(id) ? { knowledgeId: id, appliedAt: proposal.appliedAt } : null
  } catch {
    return null
  }
}
