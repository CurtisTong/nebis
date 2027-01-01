import fs from 'node:fs'
import path from 'node:path'
import { die, loadConfig } from './cli-core.js'
import { applyMemoryHistory, applyRejectionHistory, checkProposalLimit, claimWords } from './proposal.js'
import { isLearnable } from './record.js'
import { classify, RiskError } from './risk.js'
import { BATCH_ID, StoreRecoveryError, assertNoPendingStoreTx, closeBatch, layout, listProposals, readBatch, readMemory, withStoreLock, writeBatch, writeProposal } from './store.js'
import { today } from './util.js'
import { assertProposalShape, ValidationError } from './validate.js'
import { observedSessions } from './views.js'
import type { ResolvedConfig } from './scope.js'
import type { BatchRecord, MemoryRecord, QueueRecord, StoredProposal, StoreLayoutPaths } from './store.js'

/** One observation row as `observedSessions` returns it. */
export interface ReflectionObservedRecord {
  session: string
  signals: string[]
  source: string
  correctionCategories: Record<string, number>
  [key: string]: unknown
}

/** What `observedSessions` returns; a structural view of the evidence map. */
export type ReflectionUsage = {
  observedSessions?: readonly unknown[]
  observedRecords?: Record<string, ReflectionObservedRecord>
  observedSignals?: Record<string, string[]>
  observedCategories?: Record<string, Record<string, Record<string, number>>>
  observedSources?: Record<string, Record<string, string[]>>
  observedLayerCounts?: Record<string, Record<string, Record<string, number>>>
  [key: string]: unknown
}

/** A proposal queued by `reflect-submit`, before auto-merge decides its fate. */
export interface MergeSubmission {
  auto: boolean
  candidates: StoredProposal[]
  records: QueueRecord[]
  usage: ReflectionUsage | null
}

export interface AutoMergeSkip {
  id: string
  reason: string
}

export interface AutoMergeMerged {
  id: string
  memoryId: string
}

export interface AutoMergeResult {
  enabled: boolean
  merged: AutoMergeMerged[]
  skipped: AutoMergeSkip[]
}

/** The narrow B1 auto-merge, injected by `commands-reflect` to avoid a cycle. */
export type AutoMergeMemoryAdds = (
  scope: string,
  batch: BatchRecord,
  config: ResolvedConfig,
  cwd: string,
  submission?: MergeSubmission | null,
) => AutoMergeResult

interface EvidenceInput {
  session: string
  step: number
  signal: string
  [key: string]: unknown
}

interface RawDraft {
  scope: string
  action: string
  target: string
  claim: string
  confidence?: string
  evidence: EvidenceInput[]
  [key: string]: unknown
}

interface DraftProposal extends RawDraft {
  id: string
  baseHash?: string | null
  revives?: Array<{ id: string; status?: string }>
  duplicates?: string[]
  repeatRejected?: number
}

interface ReflectionSubmission {
  batchId: string
  attempt: number
  auto: boolean
  drafts: RawDraft[]
}

function exactFields(value: unknown, fields: readonly string[], label: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || !fields.every((key) => Object.hasOwn(value, key))) {
    die(`${label} requires exactly ${fields.join(', ')}`, 3)
  }
}

function parseSubmission(text: string): ReflectionSubmission {
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch {
    die('reflect-submit expects JSON on stdin', 2)
  }
  exactFields(input, ['batchId', 'attempt', 'auto', 'drafts'], 'reflect-submit')
  const submission = input as ReflectionSubmission
  const { batchId, attempt, auto, drafts } = submission
  if (typeof batchId !== 'string' || batchId.length > 128 || !BATCH_ID.test(batchId) ||
      !Number.isSafeInteger(attempt) || attempt < 1 || typeof auto !== 'boolean') {
    die('invalid batchId, attempt or auto', 3)
  }
  if (!Array.isArray(drafts) || drafts.length > 8) die('expected at most 8 drafts', 3)
  return submission
}

function validateDraft(draft: unknown, id: string, records: QueueRecord[]): DraftProposal {
  exactFields(draft, ['scope', 'action', 'target', 'claim', 'confidence', 'evidence'], 'draft')
  const value = draft as RawDraft
  if (value.scope !== 'memory' || value.action !== 'add' || value.target !== 'memory.jsonl') {
    die('only memory additions to memory.jsonl are allowed', 3)
  }
  const proposal: DraftProposal = { ...value, id }
  assertProposalShape(proposal)
  if (/[\p{Cc}\u2028\u2029]/u.test(value.claim)) die('claim must be a single line', 3)
  for (const item of value.evidence) {
    exactFields(item, ['session', 'step', 'signal'], 'evidence')
    // compact 不保存宿主步骤。step 从 1 开始，索引过滤后的原始 records 数组。
    const row = records[item.step - 1]
    if (row?.session !== item.session || !row!.signals!.some((signal) => signal?.type === item.signal)) {
      die('evidence does not match the compact batch record', 3)
    }
  }
  return proposal
}

function allocateIds(paths: StoreLayoutPaths, count: number, memory: MemoryRecord[]): string[] {
  const dirs = [paths.pending, paths.merged, paths.rejected, paths.rolledBack]
  const referenced = new Set(memory.flatMap((row) => [row?.proposal, row?.retiredBy]))
  const prefix = `p-${today().replaceAll('-', '')}-`
  const ids: string[] = []
  for (let n = 1; ids.length < count; n++) {
    if (n > 999) die('proposal ids exhausted for today', 3)
    const id = prefix + String(n).padStart(3, '0')
    if (referenced.has(id)) continue
    // 按文件名保留所有已用编号，包括正文损坏或内部 id 不一致的文件。
    if (!dirs.some((dir) => fs.lstatSync(path.join(dir, `${id}.json`), { throwIfNoEntry: false }))) ids.push(id)
  }
  return ids
}

function prepare(
  scope: string,
  cwd: string,
  paths: StoreLayoutPaths,
  config: ResolvedConfig,
  drafts: RawDraft[],
  records: QueueRecord[],
  usage: ReflectionUsage | null,
) {
  if (!drafts.length) return []
  const opts = { cwd, onError: () => die('cannot verify existing proposals', 3) }
  const pending = listProposals(scope, 'pending', opts)
  checkProposalLimit(config, pending.length, drafts.length)
  const claims = new Set(pending.filter((p) => p.scope === 'memory').map((p) => claimWords(p.claim)))
  const rejected = listProposals(scope, 'rejected', opts)
  const memory = readMemory(scope, opts)
  const ids = allocateIds(paths, drafts.length, memory)
  return drafts.map((draft, index) => {
    const proposal = validateDraft(draft, ids[index], records)
    applyMemoryHistory(proposal, memory, { nearDuplicates: true })
    const key = claimWords(proposal.claim)
    if (claims.has(key) || proposal.duplicates!.length) die('duplicate memory claim', 3)
    claims.add(key)
    applyRejectionHistory(proposal, config, rejected)
    // `usage` is only null when there are no drafts, which returned above.
    return { ...proposal, ...classify(proposal, config, usage!, { cwd, storeScope: scope }) }
  })
}

export function submissionSkipReason(proposal: StoredProposal, { records, usage }: { records: QueueRecord[]; usage: ReflectionUsage | null }) {
  const sessions = new Set<unknown>()
  // `usage` is only null when there are no candidates, so the loop never runs.
  const observed = usage!
  for (const { step, session, signal } of proposal.evidence!) {
    const { source, signals } = records[(step as number) - 1]
    if (!['plugin', 'native-hook'].includes(source ?? '') || !observed.observedSources![session as string]?.[signal as string]?.includes(source ?? '')) {
      return 'evidence-untrusted-source'
    }
    // 其他行的明确纠正不能为引用行里的弱反馈背书。
    if (signal === 'S2' && signals!.some((s) => s?.type === 'S2' && !s.categories?.explicit &&
        Object.values(s.categories ?? {}).some((n) => (n as number) > 0))) return 'evidence-correction-weak'
    if (session === 'unknown' || !(session as string).trim() || sessions.has(session)) return 'evidence-not-independent'
    sessions.add(session)
  }
  return null
}

export function submitReflection(scope: string, cwd: string, text: string, autoMergeMemoryAdds: AutoMergeMemoryAdds) {
  const { batchId, attempt, auto, drafts } = parseSubmission(text)
  return withStoreLock(scope, () => {
    try {
      assertNoPendingStoreTx(scope, { cwd })
    } catch (err) {
      if (err instanceof StoreRecoveryError) die(err.message, 3)
      throw err
    }
    const batch = readBatch(scope, { cwd })
    if (batch?.id !== batchId || batch.attempts !== attempt) die('reflection batch or attempt changed', 3)
    const paths = layout(scope, { cwd })
    if (batch.submission || fs.existsSync(path.join(paths.batches, `${batch.id}.json`))) {
      die('reflection submission interrupted, inspect pending proposals before closing manually', 3)
    }
    if (!Array.isArray(batch.records) || !Number.isFinite(Date.parse(batch.created))) die('invalid reflection batch', 3)
    const records = batch.records.filter(isLearnable)
    const config = loadConfig(cwd)
    const usage = drafts.length ? observedSessions(scope, cwd) : null
    let prepared: ReturnType<typeof prepare>
    try {
      prepared = prepare(scope, cwd, paths, config, drafts, records, usage)
    } catch (err) {
      if (err instanceof ValidationError || err instanceof RiskError) die(err.message, 3)
      throw err
    }
    // 跨多个文件的写入可能中断。先原子标记批次，再落提案，禁止重试时重复写入或采纳。
    writeBatch(scope, { ...batch, submission: { attempt, ids: prepared.map((p) => p.id) } }, { cwd })
    const candidates = prepared.map((proposal) => writeProposal(scope, proposal, { cwd, observed: usage }))
    const autoMerge = autoMergeMemoryAdds(scope, batch, config, cwd, { auto, candidates, records, usage })
    closeBatch(scope, { produced: candidates.length }, { cwd })
    return { closed: true, id: batch.id, proposals: candidates.map(({ id, claim }) => ({ id, claim })), autoMerge }
  }, { cwd })
}
