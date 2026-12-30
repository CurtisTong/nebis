import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadConfig } from './cli-core.js'
import { generateMemorySkill } from './export.js'
import { conflictFilter } from './conflicts.js'
import { INDEX_SKILL, MEMORY_SKILL, unusableSkill } from './export.js'
import { projectDigest, versionedId } from './exposure-key.js'
import { confidenceWordOf, isFixture, lifecycleOf } from './lifecycle.js'
import { classify, hasRuleBypassText, passesGate, secondControlLayer } from './risk.js'
import { scanProposalSecrets } from './secrets.js'
import { findProjectRoot } from './scope.js'
import { appendLedger, assertNoPendingStoreTx, layout, listSkills, memoryHash, readSkill, withStoreLock } from './store.js'
import { oneLine, sha256, writeJsonl } from './util.js'
import { assertMemoryLifecycle, assertProposalId, isCalendarDay, validDecayContext, validReasonCodes, ValidationError } from './validate.js'
import { observedSessions } from './views.js'
import { preflightTeamHostExport } from './skill-admission.js'
import type { StoreLayoutPaths } from './store-lock.js'
import type { MemoryRecord } from './store-memory.js'

const digest = (value: unknown) => sha256(JSON.stringify(value))
const version = (row: MemoryRow) => `memory:${row.id}@${memoryHash(row)}`
const validId = (id: unknown): id is string => typeof id === 'string' && id.startsWith('memory:') && versionedId.test(id)
const validText = (s: unknown): s is string => typeof s === 'string' && s.trim() !== '' && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s)
export const claimKey = (s: unknown) => oneLine(s).normalize('NFKC').replace(/[。.!?]+$/u, '').toLowerCase()
const validToken = (token: unknown): boolean => typeof token === 'string' && /^[a-f0-9]{64}$/.test(token)
const actions = ['merge', 'revise', 'archive', 'restore']
const lifetime = 30 * 60 * 1000

type MemoryEvidence = {
  session?: string
  step?: number
  signal?: string
  [key: string]: unknown
}

interface MemoryEvent {
  action: string
  ids: string[]
  at: string
  reason: string
  reasonCodes?: unknown
  context?: unknown
  newId?: string | null
  restored?: { id: string; reason: string; at: string }
  hash?: string
  [key: string]: unknown
}

interface MemoryRow extends MemoryRecord {
  claim: string
  governance?: MemoryEvent[]
  sourceIds?: string[]
  evidence?: MemoryEvidence[]
  [key: string]: unknown
}

interface HistoryEvent {
  event: MemoryEvent
  sources: MemoryRow[]
  replacement: MemoryRow | null | undefined
}

interface MemoryState {
  paths: StoreLayoutPaths
  rows: MemoryRow[]
  byVersion: Map<string, MemoryRow>
  names: Set<string>
  visible: (row: MemoryRow) => boolean
  hash: string
  scope: string
  cwd: string
  events: HistoryEvent[]
  skills?: Array<{ kind: string; scope: string; id: string; text: string }>
}

interface MemoryChoice {
  action: string
  ids: string[]
  reason: string
  text?: string
  validUntil?: string
  reasonCodes?: unknown
  context?: unknown
}

/** Raw `knowledge govern --action merge|revise|archive|restore` input for memory before validation. */
export interface MemoryGovernInput {
  action?: string
  ids?: string[]
  text?: string
  reason?: string
  reviewToken?: string
  validUntil?: string
  reasonCodes?: unknown
  context?: unknown
  [key: string]: unknown
}

type MemoryProposal = {
  scope: string
  target: string
  action: string
  claim: string
  evidence: MemoryEvidence[]
  confidence?: string
  risk?: string
  escalate?: string[]
  [key: string]: unknown
}

interface ExportSync {
  ok: boolean
  refused?: boolean
  reason?: string
  blockingReasons?: unknown[]
  error?: string
  written?: boolean
  removed?: boolean
}

interface MemorySkillSync {
  error?: string
  written?: unknown
  removed?: unknown
  [key: string]: unknown
}

function check(condition: unknown, message: string = '记忆版本或历史记录损坏，请先核对存储。'): asserts condition {
  if (!condition) throw new ValidationError(message)
}

function decision(input: MemoryGovernInput, write: boolean): MemoryChoice {
  const { action, ids, reason, text, reviewToken, validUntil, reasonCodes, context } = input ?? {}
  check(actions.includes(action as string) &&
    Object.keys(input).every((key) => ['action', 'ids', 'text', 'reason', 'reviewToken', 'validUntil', 'reasonCodes', 'context'].includes(key)) &&
    Array.isArray(ids) && ids.length === (action === 'merge' ? 2 : 1) && new Set(ids).size === ids.length &&
    [...ids].every(validId) && validText(reason) && reason.length <= 300, '请指定操作、完整的记忆版本和非空原因。')
  check(text === undefined ? action !== 'revise' || validUntil !== undefined
    : ['merge', 'revise'].includes(action as string) && validText(text) && text.length <= 300,
  '修订需要非空正文，只有合并和修订可编辑正文，最多 300 字。')
  check(validUntil === undefined || (action === 'revise' && isCalendarDay(validUntil)),
    'validUntil 只适用于记忆修订，格式须为真实日期 YYYY-MM-DD。')
  check(validReasonCodes(reasonCodes) && validDecayContext(context), '治理原因码或触发窗口快照无效。')
  check(write ? validToken(reviewToken) : reviewToken === undefined, '请先预览并人工确认记忆变更。')
  return {
    action: action as string,
    ids: ids as string[],
    reason: (reason as string).trim(),
    ...(text === undefined ? {} : { text: text.trim() }),
    ...(validUntil === undefined ? {} : { validUntil }),
    ...(reasonCodes === undefined ? {} : { reasonCodes }),
    ...(context === undefined ? {} : { context }),
  }
}

function storePaths(scope: string, cwd: string): StoreLayoutPaths {
  check(['project', 'user'].includes(scope), '只能审阅项目库或用户库。')
  const paths = layout(scope, { cwd })
  const root = fs.lstatSync(paths.root, { throwIfNoEntry: false })
  const file = fs.lstatSync(paths.memory, { throwIfNoEntry: false })
  check((!root || root.isDirectory()) && (!file || (file.isFile() && file.nlink === 1)), '记忆库路径无效。')
  if (scope === 'project' && root) {
    const user = layout('user', { cwd }).root
    check(findProjectRoot(cwd) && (!fs.existsSync(user) || fs.realpathSync(user) !== fs.realpathSync(paths.root)),
      '无法确认项目库归属。')
  }
  return paths
}

// 普通 readJsonl 容忍最后一行被截断。整库重写前必须严格读取，避免把残行永久丢掉。
function snapshot(scope: string, cwd: string): MemoryState {
  const paths = storePaths(scope, cwd)
  let raw = ''
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(paths.memory))
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const rows = raw.split('\n').filter((line) => line.trim()).map((line): MemoryRow => {
    try { return JSON.parse(line) as MemoryRow } catch { throw new ValidationError('记忆文件有损坏或未解决的合并冲突。') }
  })
  const project = findProjectRoot(cwd)
  // 项目库随目录迁移，旧路径只记录来源。用户库中的项目记忆仍须匹配当前项目。
  const visible = (row: MemoryRow) => !isFixture(row) && (scope === 'project' || row.project == null || row.project === project)
  const byVersion = new Map<string, MemoryRow>()
  const names = new Set<string>()
  for (const row of rows) {
    check(typeof row?.id === 'string' && validId(version(row)) && !names.has(row.id) &&
      (row.scope === undefined || row.scope === scope) && typeof row.claim === 'string' && row.claim.trim() &&
      ['proposed', 'merged', 'retired', 'superseded', 'rolled_back'].includes(row.status as string) &&
      (row.project == null || validText(row.project)) && (row.kind === undefined || /^[a-z][a-z0-9-]{0,23}$/.test(row.kind)) &&
      (row.evidence === undefined || (Array.isArray(row.evidence) && row.evidence.every((e) => validText(e?.session)))) &&
      (row.promotedFrom === undefined || (scope === 'user' && row.project == null && Array.isArray(row.promotedFrom) && row.promotedFrom.every(validText))))
    assertMemoryLifecycle({ ...row, scope: 'memory' })
    names.add(row.id)
    byVersion.set(version(row), row)
  }
  const state: MemoryState = { paths, rows, byVersion, names, visible, hash: sha256(raw), scope, cwd, events: [] }
  state.events = historyEvents(state)
  return state
}

// 版本正文和来源固定，状态及后续变更可以继续演进。一次操作只在首条来源记录上保存一份历史。
function immutable({ status, governance, governedBy, supersededAt, supersededBy, retiredBy, retiredAt, rolledBackAt, ...row }: MemoryRow) {
  return row
}

function seal({ hash, ...event }: MemoryEvent, sources: MemoryRow[], replacement: MemoryRow | null | undefined) {
  return digest([event, sources.map(immutable), replacement && immutable(replacement)])
}

function historyEvents({ rows, byVersion }: { rows: MemoryRow[]; byVersion: Map<string, MemoryRow> }): HistoryEvent[] {
  const events: HistoryEvent[] = []
  const pending = new Map<MemoryRow, MemoryEvent>()
  const created = new Set<MemoryRow>()
  for (const row of rows) {
    if (row.governance === undefined) continue
    check(Array.isArray(row.governance))
    for (const event of row.governance as MemoryEvent[]) {
      check(event && ['merge', 'revise', 'archive'].includes(event.action) && validText(event.reason) &&
        Array.isArray(event.ids) && event.ids[0] === version(row) && event.ids.length === (event.action === 'merge' ? 2 : 1) &&
        new Set(event.ids).size === event.ids.length && (event.action === 'archive' ? event.newId === null : validId(event.newId)) &&
        validReasonCodes(event.reasonCodes) && validDecayContext(event.context))
      const sources = event.ids.map((id) => byVersion.get(id)!)
      const replacement = (event.newId && byVersion.get(event.newId)) as MemoryRow | null | undefined
      check(sources.every(Boolean) && (!event.newId || replacement) && seal(event, sources, replacement) === event.hash)
      if (replacement) {
        check(!created.has(replacement) && digest(replacement.sourceIds) === digest(event.ids))
        created.add(replacement)
      }
      if (!event.restored) {
        for (const source of sources) {
          check(!pending.has(source) && source.governedBy === event.hash && (replacement
            ? source.status === 'superseded' && source.supersededBy === replacement.id && source.supersededAt === event.at
            : source.status === 'retired' && source.retiredAt === event.at && source.retiredBy === event.hash))
          pending.set(source, event)
        }
      } else if (replacement) check(replacement.status === 'rolled_back' && replacement.rolledBackAt === event.restored.at)
      events.push({ event, sources, replacement })
    }
  }
  for (const row of rows) {
    if (row.governedBy !== undefined) check(pending.has(row))
    if (row.sourceIds !== undefined) check(created.has(row))
  }
  return events
}

function evidenceOf(sources: MemoryRow[]): MemoryEvidence[] {
  const evidence = new Map<string, MemoryEvidence>()
  for (const source of sources) {
    for (const item of source.evidence ?? []) evidence.set(JSON.stringify([item.session, item.step, item.signal]), item)
  }
  return [...evidence.values()]
}

function combine(
  state: MemoryState,
  sources: MemoryRow[],
  text: string | undefined,
  token: string,
  at: string,
  evidence: MemoryEvidence[],
  overrides: { validUntil?: string } = {},
): MemoryRow {
  const [first, second] = sources
  const kind = first.kind ?? 'fact'
  if (second) {
    check((second.kind ?? 'fact') === kind && ['project', 'validFrom', 'validUntil'].every((key) => (first[key] ?? null) === (second[key] ?? null)) &&
      digest(first.promotedFrom ?? null) === digest(second.promotedFrom ?? null), '不同项目、来源范围、类型或有效期的记忆不能合并。')
    check(text || claimKey(first.claim) === claimKey(second.claim), '合并不同正文时请提供审阅后的正文。')
  } else {
    check(text !== undefined ? text !== first.claim : overrides.validUntil !== undefined && overrides.validUntil !== first.validUntil,
      '修订后的正文没有变化。')
  }
  const row: MemoryRow = { id: `m-${token.slice(-24)}`, scope: state.scope, status: 'merged', ts: at, hashVersion: 2, claim: text ?? first.claim,
    kind, project: first.project ?? null, evidence, supersedes: first.id, sourceIds: sources.map(version) }
  for (const field of ['validFrom', 'validUntil', 'promotedFrom']) if (field in first) row[field] = first[field]
  if (overrides.validUntil !== undefined) row.validUntil = overrides.validUntil
  for (const field of ['when', 'notWhen']) {
    const values = sources.map((source) => {
      const value = source[field]
      return typeof value === 'string' && value.trim() ? value : null
    }).filter(Boolean)
    const unique = [...new Set(values)]
    check(unique.length <= 1, '不同适用条件的记忆不能直接合并，请先修订或归档其中一条。')
    if (unique.length === 1) row[field] = unique[0]
  }
  if (sources.some((row) => row.tags)) row.tags = [...new Set(sources.flatMap((row) => row.tags ?? []))]
  const aliases = new Map<string, string>()
  for (const source of sources) {
    for (const alias of source.aliases ?? []) {
      const key = oneLine(alias).normalize('NFKC').toLowerCase()
      if (key && !aliases.has(key)) aliases.set(key, oneLine(alias).trim())
    }
  }
  if (aliases.size > 0) row.aliases = [...aliases.values()].slice(0, 12)
  for (const field of ['applicability', 'confidence', 'verificationTier']) {
    if (sources.every((source) => source[field] !== undefined &&
      JSON.stringify(source[field]) === JSON.stringify(sources[0][field]))) {
      row[field] = sources[0][field]
    }
  }
  assertMemoryLifecycle({ ...row, scope: 'memory' })
  check(!state.names.has(row.id), '新记忆编号冲突，请重新预览。')
  return row
}

// 只检查即将生效的正文，仍允许归档或修复有害的旧内容。
function checkActivation(state: MemoryState, before: MemoryRow[], after: MemoryRow[]) {
  for (const row of after) {
    const claim = oneLine(row.claim).normalize('NFKC')
    check(validText(row.claim) && row.claim.length <= 300 && claimKey(claim) && !hasRuleBypassText(row) &&
      !secondControlLayer({ ...row, scope: 'memory' }), '正文不符合记忆审阅规则。')
    check(scanProposalSecrets(row).length === 0, '正文包含疑似密钥或凭据，请先脱敏后再保存。')
  }
  const overlaps = (a: MemoryRow, b: MemoryRow) => !(a.validUntil && b.validFrom && a.validUntil < b.validFrom || b.validUntil && a.validFrom && b.validUntil < a.validFrom)
  const others = state.rows.filter((row) => row.status === 'merged' && state.visible(row) && !before.includes(row) && overlaps(row, after[0]))
  const keys = new Set(after.map((row) => claimKey(row.claim)))
  check(!others.some((row) => keys.has(claimKey(row.claim))), '已有相同正文的记忆，请先核对版本。')
  const document = (row: MemoryRow) => ({ scope: state.scope, kind: 'memory', id: row.id, text: row.claim })
  // 和规则冲突报告一样排除生成物。在同一轮历史查询中只读取一次本库技能。
  const { scope, cwd } = state
  state.skills ??= listSkills(scope, { cwd }).flatMap((id) => {
    if ([INDEX_SKILL, MEMORY_SKILL].includes(id)) return []
    const skill = readSkill(scope, id, { cwd })
    return skill && !unusableSkill(skill.file) ? [{ kind: 'skill', scope, id, text: skill.text }] : []
  })
  const blocked = conflictFilter([...others.map(document), ...after.map(document), ...state.skills])
  check(!after.some((row) => blocked(document(row))), '与现有规则冲突，请先核对。')
}

function checkRestore(state: MemoryState, { event, sources, replacement }: HistoryEvent) {
  check(!event.restored && sources.every(state.visible) && (!replacement || (state.visible(replacement) && replacement.status === 'merged')),
    '当前版本已变化，请先撤回后续变更。')
  // 旧库可能已越级回滚来源提案。提案目录不随项目分发，仍需单独核对前驱。
  for (const source of sources) {
    if (source.proposal != null) {
      const id = assertProposalId(source.proposal)
      check(!fs.lstatSync(path.join(state.paths.rolledBack, `${id}.json`), { throwIfNoEntry: false }), '来源提案已回滚。')
    }
    if (source.supersedes) {
      const previous = state.rows.find((row) => row.id === source.supersedes)
      check(previous?.status === 'superseded' && previous.supersededBy === source.id, '来源版本的前驱已变化。')
    }
  }
  checkActivation(state, replacement ? [replacement] : [], sources)
}

function restorable(state: MemoryState, entry: HistoryEvent) {
  try { checkRestore(state, entry); return true } catch (error: unknown) {
    if (error instanceof ValidationError) return false
    throw error
  }
}

export function memoryHistory(scope: string, cwd: string) {
  const state = snapshot(scope, cwd)
  return state.events.filter(({ sources }) => sources.every(state.visible)).flatMap((entry) => {
    const { ids, action, at, reason, newId, restored, reasonCodes, context } = entry.event
    const canRestore = restorable(state, entry)
    return ids.map((id) => ({ id, ids, action, at, reason, newId, canRestore,
      restoredAt: restored?.at ?? null, restoreReason: restored?.reason ?? null,
      ...(reasonCodes === undefined ? {} : { reasonCodes }),
      ...(context === undefined ? {} : { context }) }))
  }).sort((a, b) => b.at.localeCompare(a.at))
}

function change(state: MemoryState, choice: MemoryChoice, sources: MemoryRow[], replacement: MemoryRow | null, at: string) {
  const { action, reason, ids, reasonCodes, context } = choice
  const event: MemoryEvent = { action, reason, ids, at, newId: replacement && version(replacement),
    ...(reasonCodes === undefined ? {} : { reasonCodes }),
    ...(context === undefined ? {} : { context }) }
  event.hash = seal(event, sources, replacement)
  ;(sources[0].governance ??= []).push(event)
  for (const row of sources) {
    row.governedBy = event.hash
    Object.assign(row, replacement ? { status: 'superseded', supersededBy: replacement.id, supersededAt: at }
      : { status: 'retired', retiredBy: event.hash, retiredAt: at })
  }
  if (replacement) state.rows.push(replacement)
  return restorable(state, { event, sources, replacement }) ? ids : []
}

function undo({ event, sources, replacement }: HistoryEvent, choice: MemoryChoice, at: string) {
  if (replacement) Object.assign(replacement, { status: 'rolled_back', rolledBackAt: at })
  for (const row of sources) {
    row.status = 'merged'
    delete row.governedBy
    delete row[replacement ? 'supersededBy' : 'retiredBy']
    delete row[replacement ? 'supersededAt' : 'retiredAt']
  }
  event.restored = { id: choice.ids[0], reason: choice.reason, at }
  event.hash = seal(event, sources, replacement)
}

export function governMemory(
  scope: string,
  cwd: string,
  input: MemoryGovernInput,
  { write = false, now = Date.now() }: { write?: boolean; now?: number } = {},
) {
  check(typeof write === 'boolean' && Number.isSafeInteger(now) && now >= 0 && now < 2 ** 48, '无效的审阅参数。')
  const choice = decision(input, write)
  const { action, ids, reason, text, validUntil, reasonCodes, context } = choice
  const issued = write ? Number.parseInt((input.reviewToken as string).slice(0, 12), 16) : now
  check(now >= issued && now - issued < lifetime, '确认已过期，请重新预览。')
  const at = new Date(now).toISOString()
  const apply = () => {
    const state = snapshot(scope, cwd)
    const selected = ids.map((id) => state.byVersion.get(id)!)
    check(selected.every((row) => row && state.visible(row)), '请核对项目、作用域和完整的记忆版本。')
    const restoring = action === 'restore'
    const entry = restoring ? state.events.find(({ event }) => !event.restored && event.ids.includes(ids[0])) : undefined
    if (restoring) {
      check(entry, '没有可恢复的历史版本。')
      checkRestore(state, entry)
    } else check(selected.every((row) => row.status === 'merged'), '只能处理已采纳的当前版本。')
    const before: MemoryRow[] = restoring ? ([entry!.replacement].filter(Boolean) as MemoryRow[]) : selected
    const sources = restoring ? entry!.sources : selected
    const config = loadConfig(cwd)
    if (write) {
      check(config.teamPolicyInvalid !== true, 'team-manifest-invalid: 团队策略清单无效，请先修复 nebis-team.json 后再写入。')
      assertNoPendingStoreTx(scope, { cwd })
    }
    const proposal: MemoryProposal = { scope: 'memory', target: 'memory.jsonl', action: action === 'archive' ? 'retire' : 'amend',
      claim: restoring ? sources.map((row) => row.claim).join('\n') : text ?? selected[0].claim,
      evidence: evidenceOf(sources) }
    proposal.confidence = confidenceWordOf(proposal)
    const classification = classify(proposal, config, observedSessions(scope, cwd), { cwd, storeScope: scope })
    Object.assign(proposal, classification)
    // 记忆修订和退役均属高风险。回放门只说明需人工审阅，写入仍须核对这次预览的完整风险和版本。
    const gate = passesGate(proposal, config)
    check(gate.pass && gate.reason === 'memory-review-is-human', '记忆未通过审阅检查。')
    const binding = [scope, state.paths.root, projectDigest(cwd), state.hash, choice, issued, classification.risk, classification.escalate,
      sources.map((row) => lifecycleOf({ ...row, status: 'merged' }, at.slice(0, 10)))]
    const reviewToken = issued.toString(16).padStart(12, '0') + digest(binding).slice(12)
    check(!write || reviewToken === input.reviewToken, '确认内容或存储已变化，请重新预览。')
    const replacement = ['revise', 'merge'].includes(action)
      ? combine(state, sources, text, reviewToken, at, proposal.evidence, validUntil === undefined ? {} : { validUntil })
      : null
    if (replacement) checkActivation(state, sources, [replacement])
    const after: MemoryRow[] = restoring ? sources : replacement ? [replacement] : []
    const restorableIds = restoring ? [] : change(state, choice, sources, replacement, at)
    if (restoring) undo(entry!, choice, at)
    let exportSync: ExportSync | null = null
    if (write) {
      writeJsonl(state.paths.memory, state.rows)
      // Refresh exported nebis-memory skill immediately so archived/superseded
      // claims do not linger in host-linked skill directories. Every host-visible
      // refresh goes through the same team admission preflight as export.
      const home = os.homedir()
      const preflight = preflightTeamHostExport({
        config: loadConfig(cwd, home),
        scope,
        cwd,
        home,
        source: 'auto-export',
      })
      if (preflight.applicable && !preflight.blocking.ok) {
        appendLedger(scope, preflight.ledgerRecord, { cwd, home })
        exportSync = {
          ok: false,
          refused: true,
          reason: 'team-admission-refused',
          blockingReasons: preflight.blocking.blockingReasons,
        }
      } else {
        const synced = generateMemorySkill(scope, { cwd, home }) as MemorySkillSync
        if (preflight.applicable) appendLedger(scope, preflight.ledgerRecord, { cwd, home })
        exportSync = synced.error
          ? { ok: false, error: synced.error }
          : { ok: true, written: Boolean(synced.written), removed: Boolean(synced.removed) }
      }
    }
    const describe = (row: MemoryRow) => ({ id: version(row), text: row.claim })
    return { scope, action, ids, reason, reviewToken, written: write, newId: replacement && version(replacement),
      restorableIds, restoredIds: restoring ? entry!.event.ids : [], before: before.map(describe), after: after.map(describe),
      expiresAt: new Date(issued + lifetime).toISOString(), risk: classification.risk,
      ...(exportSync ? { exportSync } : {}),
      ...(reasonCodes === undefined ? {} : { reasonCodes }),
      ...(context === undefined ? {} : { context }),
      escalate: [...new Set(classification.escalate.map((item) => item.split('(')[0]))] }
  }
  if (!write) return apply()
  check(fs.existsSync(storePaths(scope, cwd).memory), '记忆库不存在。')
  return withStoreLock(scope, apply, { cwd })
}
