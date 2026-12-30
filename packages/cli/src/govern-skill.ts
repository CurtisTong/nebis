import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from './cli-core.js'
import { projectDigest, versionedId } from './exposure-key.js'
import { confidenceWordOf, isFixture } from './lifecycle.js'
import { applyRejectionHistory, hydrateReplay } from './proposal.js'
import { classify, DEFAULTS, passesGate } from './risk.js'
import { assertNoPendingStoreTx, layout, listProposals, listReplayRuns, readSkill, showVersion, withStoreLock, writeProposal } from './store.js'
import { readJson, sha256, today } from './util.js'
import { assertProposalShape, assertProposalSkillName, assertSkillBody, assertSkillFrontmatter, REPLAY_RUN_ID, validDecayContext, validReasonCodes, ValidationError } from './validate.js'
import { observedSessions, skillDescriptionUsage } from './views.js'
import type { StoreLayoutPaths } from './store-lock.js'
import type { ResolvedConfig } from './scope.js'
import type { StoredProposal } from './store.js'

/** Raw `knowledge govern --action merge|revise` input for skills before validation. */
export interface SkillGovernInput {
  action?: string
  ids?: string[]
  text?: string
  reason?: string
  reviewToken?: string
  reasonCodes?: unknown
  context?: unknown
  [key: string]: unknown
}

interface SkillVersion {
  id: string
  name: string
  hash: string
  text: string
}

interface ObservedUsage {
  observedSources: Record<string, Record<string, string[]>>
  [key: string]: unknown
}

type SkillProposalEvidence = {
  session: string
  signal: string
  step?: number
  [key: string]: unknown
}

interface SkillReplay {
  runId?: string
  stale?: boolean
  candidateVerified?: boolean
  [key: string]: unknown
}

type SkillProposal = {
  id: string
  scope: string
  action: string
  target: string
  baseHash: string
  claim: string
  patch: { after: string }
  evidence: SkillProposalEvidence[]
  confidence?: string
  governance?: Record<string, unknown>
  replay?: SkillReplay
  ts?: string
  [key: string]: unknown
}

interface SkillGovernResult {
  scope: string
  action: string
  ids: string[]
  written: boolean
  reviewToken: string | null
  proposalId: string | null
  next?: string
  [key: string]: unknown
}

type WellFormedString = string & { isWellFormed(): boolean }

function check(condition: unknown, message: string): void {
  if (!condition) throw new ValidationError(message)
}

const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false })

function proposalId(paths: StoreLayoutPaths, date: Date) {
  const prefix = `p-${today(date).replaceAll('-', '')}-`
  const dirs = [paths.pending, paths.merged, paths.rejected, paths.rolledBack]
  for (let n = 1; n <= 999; n++) {
    const id = prefix + String(n).padStart(3, '0')
    if (!dirs.some((dir) => stat(path.join(dir, `${id}.json`)))) return id
  }
  throw new ValidationError('今日提案编号已用完。')
}

function currentSkill(scope: string, cwd: string, id: string): SkillVersion {
  check(typeof id === 'string' && id.startsWith('skill:') && versionedId.test(id), '需要完整的技能版本标识。')
  const [name, hash] = id.slice(6).split('@')
  const skill = readSkill(scope, assertProposalSkillName(name), { cwd })
  if (!skill || skill.hash.slice(0, 12) !== hash) {
    const error = new ValidationError('技能版本已变化或为历史版本；只能审阅当前版本，请刷新 knowledge 后重试。')
    error.userMessage = error.message
    throw error
  }
  assertSkillBody(fs.readFileSync(skill.file))
  assertSkillFrontmatter(skill.text, { expectedName: name })
  return { id, name, hash, text: skill.text }
}

// 只复用能追溯到当前正文的原提案证据。宿主记录只能核对会话和信号，不能推算步骤。
function provenance(skills: SkillVersion[], merged: StoredProposal[], usage: ObservedUsage, paths: StoreLayoutPaths) {
  const sources: Array<{ id: string; proposalId: string }> = []
  const evidence = new Map<string, SkillProposalEvidence>()
  for (const skill of skills) {
    const matches = merged.filter((p) => p.scope === 'skill' && p.status === 'merged' && !isFixture(p) &&
      ['add', 'amend'].includes(p.action as string) && p.target === skill.name && p.afterHash === skill.hash && p.patch?.after === skill.text)
    if (matches.length !== 1) return null
    const [source] = matches
    assertProposalShape(source)
    const file = `${source.id}.json`
    if ([paths.pending, paths.rejected, paths.rolledBack].some((dir) => stat(path.join(dir, file))) ||
        readJson<StoredProposal>(path.join(paths.merged, file))?.id !== source.id || merged.filter((p) => p.id === source.id).length !== 1) return null
    sources.push({ id: skill.id, proposalId: source.id as string })
    let verified = false
    for (const { session, signal, step } of source.evidence as SkillProposalEvidence[]) {
      if (/^(?:anon-|unknown$|$)/i.test(session.trim())) continue
      const layers = usage.observedSources[session]?.[signal]
      if (!layers?.some((layer) => ['plugin', 'native-hook'].includes(layer))) continue
      verified = true
      evidence.set(JSON.stringify([session, signal, step]), { session, signal, step })
    }
    if (!verified) return null
  }
  return { sources, evidence: [...evidence.values()] }
}

// 仅引用最近一次实际测量这对正文的记录，不按结果挑选，也不执行任务卡。
function attachReplay(scope: string, cwd: string, proposal: SkillProposal, config: ResolvedConfig) {
  const candidate = sha256(proposal.patch.after).slice(0, 12)
  const latest = listReplayRuns(scope, { cwd }).findLast((run) => run.target === proposal.target &&
    run.targetHash === proposal.baseHash && run.candidateHash === candidate)
  let run: ReturnType<typeof hydrateReplay> = null
  if (latest) {
    check(typeof latest.id === 'string' && REPLAY_RUN_ID.test(latest.id), '无法核对回放编号。')
    proposal.replay = { runId: latest.id } as SkillReplay
    run = hydrateReplay(scope, proposal, { cwd, config })
    check(run?.id === latest.id && !proposal.replay?.stale && proposal.replay?.candidateVerified, '回放与技能版本不匹配。')
  }
  return passesGate(proposal, config, run)
}

export function governSkill(
  scope: string,
  cwd: string,
  input: SkillGovernInput,
  { write = false, now = Date.now() }: { write?: boolean; now?: number } = {},
) {
  const { action, ids, text, reason, reviewToken, reasonCodes, context } = input ?? {}
  check(['project', 'user'].includes(scope) && ['merge', 'revise'].includes(action as string) &&
    Object.keys(input).every((key) => ['action', 'ids', 'text', 'reason', 'reviewToken', 'reasonCodes', 'context'].includes(key)) &&
    Array.isArray(ids) && ids.length === (action === 'merge' ? 2 : 1) && new Set(ids).size === ids.length &&
    typeof text === 'string' && text.trim() && (text as WellFormedString).isWellFormed() && !text.includes('\0') &&
    typeof reason === 'string' && reason.trim() && reason.length <= 300 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(reason) &&
    validReasonCodes(reasonCodes) && validDecayContext(context),
    '请核对作用域、操作、版本、技能全文和原因。')
  check(typeof write === 'boolean' && (write ? typeof reviewToken === 'string' && /^[a-f0-9]{64}$/.test(reviewToken) : reviewToken === undefined),
    '写入需要预览返回的 reviewToken。')
  const paths = layout(scope, { cwd })
  check(scope !== 'project' || paths.root !== layout('user', { cwd }).root, '项目库不能指向用户库。')
  check(stat(paths.root)?.isDirectory(), '找不到技能库。')
  const selectedIds = ids as string[]
  const body = text as string
  const reasonText = reason as string
  const apply = () => {
    for (const dir of [paths.proposals, paths.pending, paths.merged, paths.rejected, paths.rolledBack]) {
      check(stat(dir)?.isDirectory() !== false, '无法核对提案目录。')
    }
    const ledger = stat(paths.ledger)
    check(!ledger || (ledger.isFile() && ledger.nlink === 1), '无法核对提案台账。')
    const skills = selectedIds.map((id) => currentSkill(scope, cwd, id))
    const [primary] = skills
    check(primary.text !== text, '修订后正文未变化。')
    assertSkillBody(body)
    assertSkillFrontmatter(body, { expectedName: primary.name })
    const previous = showVersion(scope, primary.name, primary.hash, { cwd })
    check(!previous || (previous.restorable && previous.text === primary.text), '已有版本快照与原文不符，无法保证恢复。')
    const config = loadConfig(cwd)
    if (write) {
      check(config.teamPolicyInvalid !== true, 'team-manifest-invalid: 团队策略清单无效，请先修复 nebis-team.json 后再写入。')
      assertNoPendingStoreTx(scope, { cwd })
    }
    const opts = { cwd, onError: () => { throw new ValidationError('无法核对提案历史。') } }
    const pending = listProposals(scope, 'pending', opts)
    check(!pending.some((p) => p.scope === 'skill' && p.target === primary.name), '请先审阅主技能已有的待审提案。')
    check(pending.length < Number(config.MAX_PROPOSALS_PER_BATCH ?? DEFAULTS.MAX_PROPOSALS_PER_BATCH), '待审提案已达上限。')
    const usage = observedSessions(scope, cwd)
    const origin = provenance(skills, listProposals(scope, 'merged', opts), usage, paths)
    const note = action === 'merge' ? ` ${selectedIds[1]} 保持原样，如需暂停只能另行人工暂停。` : ''
    const result: SkillGovernResult = { scope, action: action as string, ids: selectedIds, written: false, reviewToken: null, proposalId: null }
    if (!origin) {
      check(!write, '来源证据不足，请重新预览。')
      return { ...result, next: `来源证据不足。请保留草稿，核对各版本的原提案和宿主会话，补充真实证据后另行人工审阅。${note}` }
    }
    const date = new Date(now)
    const proposal: SkillProposal = {
      id: proposalId(paths, date), scope: 'skill', action: 'amend', target: primary.name, baseHash: primary.hash,
      claim: reasonText, patch: { after: body }, evidence: origin.evidence, confidence: confidenceWordOf(origin),
      governance: { action: action as string, ids: selectedIds, reason: reasonText, sources: origin.sources,
        ...(reasonCodes === undefined ? {} : { reasonCodes }),
        ...(context === undefined ? {} : { context }) },
    }
    assertProposalShape(proposal)
    applyRejectionHistory(proposal, config, listProposals(scope, 'rejected', opts))
    const gate = attachReplay(scope, cwd, proposal, config)
    Object.assign(proposal, classify(proposal, config, { ...usage, ...skillDescriptionUsage(scope, cwd, config, { proposal }) }, { cwd, storeScope: scope }))
    const issued = write ? Number.parseInt((reviewToken as string).slice(0, 12), 16) : now
    check(issued <= now && now - issued <= 15 * 60 * 1000, '预览已过期，请重新核对。')
    // `runAgeDays` is derived from the wall clock; including it in the preview
    // token made a token minted at preview time stale a millisecond later.
    const bindingProposal = proposal.replay
      ? { ...proposal, replay: { ...proposal.replay, runAgeDays: undefined } }
      : proposal
    const binding = [scope, paths.root, projectDigest(cwd), bindingProposal, gate, issued]
    result.reviewToken = issued.toString(16).padStart(12, '0') + sha256(JSON.stringify(binding)).slice(12)
    if (write) {
      check(reviewToken === result.reviewToken, '预览已过期，请重新核对技能和证据。')
      writeProposal(scope, { ...proposal, ts: date.toISOString() }, { cwd, observed: usage })
      result.written = true
      result.proposalId = proposal.id
    }
    const replay = gate.pass ? '回放通过，仍须人工审阅。' : `回放未通过（${gate.reason}），请核对任务卡和脚本，补充回放后另行人工审阅。`
    const review = write ? `请用 nebis proposal show ${proposal.id} --scope ${scope} 查看待审提案。` : '确认后仅提交待审提案，不改动技能。'
    return { ...result, next: `${review}${replay}${note}` }
  }
  return write ? withStoreLock(scope, apply, { cwd }) : apply()
}
