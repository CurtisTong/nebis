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

function exactFields(value: any, fields: any, label: any) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || !fields.every((key: any) => Object.hasOwn(value, key))) {
    die(`${label} requires exactly ${fields.join(', ')}`, 3)
  }
}

function parseSubmission(text: any) {
  let input: any
  try {
    input = JSON.parse(text)
  } catch {
    die('reflect-submit expects JSON on stdin', 2)
  }
  exactFields(input, ['batchId', 'attempt', 'auto', 'drafts'], 'reflect-submit')
  const { batchId, attempt, auto, drafts } = input
  if (typeof batchId !== 'string' || batchId.length > 128 || !BATCH_ID.test(batchId) ||
      !Number.isSafeInteger(attempt) || attempt < 1 || typeof auto !== 'boolean') {
    die('invalid batchId, attempt or auto', 3)
  }
  if (!Array.isArray(drafts) || drafts.length > 8) die('expected at most 8 drafts', 3)
  return input
}

function validateDraft(draft: any, id: any, records: any) {
  exactFields(draft, ['scope', 'action', 'target', 'claim', 'confidence', 'evidence'], 'draft')
  if (draft.scope !== 'memory' || draft.action !== 'add' || draft.target !== 'memory.jsonl') {
    die('only memory additions to memory.jsonl are allowed', 3)
  }
  const proposal = { ...draft, id }
  assertProposalShape(proposal)
  if (/[\p{Cc}\u2028\u2029]/u.test(draft.claim)) die('claim must be a single line', 3)
  for (const item of draft.evidence) {
    exactFields(item, ['session', 'step', 'signal'], 'evidence')
    // compact 不保存宿主步骤。step 从 1 开始，索引过滤后的原始 records 数组。
    const row = records[item.step - 1]
    if (row?.session !== item.session || !row.signals.some((signal: any) => signal?.type === item.signal)) {
      die('evidence does not match the compact batch record', 3)
    }
  }
  return proposal
}

function allocateIds(paths: any, count: any, memory: any) {
  const dirs = [paths.pending, paths.merged, paths.rejected, paths.rolledBack]
  const referenced = new Set(memory.flatMap((row: any) => [row?.proposal, row?.retiredBy]))
  const prefix = `p-${today().replaceAll('-', '')}-`
  const ids: any[] = []
  for (let n = 1; ids.length < count; n++) {
    if (n > 999) die('proposal ids exhausted for today', 3)
    const id = prefix + String(n).padStart(3, '0')
    if (referenced.has(id)) continue
    // 按文件名保留所有已用编号，包括正文损坏或内部 id 不一致的文件。
    if (!dirs.some((dir: any) => fs.lstatSync(path.join(dir, `${id}.json`), { throwIfNoEntry: false }))) ids.push(id)
  }
  return ids
}

function prepare(scope: any, cwd: any, paths: any, config: any, drafts: any, records: any, usage: any) {
  if (!drafts.length) return []
  const opts = { cwd, onError: () => die('cannot verify existing proposals', 3) }
  const pending = listProposals(scope, 'pending', opts)
  checkProposalLimit(config, pending.length, drafts.length)
  const claims = new Set(pending.filter((p: any) => p.scope === 'memory').map((p: any) => claimWords(p.claim)))
  const rejected = listProposals(scope, 'rejected', opts)
  const memory = readMemory(scope, opts)
  const ids = allocateIds(paths, drafts.length, memory)
  return drafts.map((draft: any, index: any) => {
    const proposal = validateDraft(draft, ids[index], records)
    applyMemoryHistory(proposal, memory)
    const key = claimWords(proposal.claim)
    if (claims.has(key) || proposal.duplicates.length) die('duplicate memory claim', 3)
    claims.add(key)
    applyRejectionHistory(proposal, config, rejected)
    return { ...proposal, ...classify(proposal, config, usage, { cwd }) }
  })
}

export function submissionSkipReason(proposal: any, { records, usage }: any) {
  const sessions = new Set()
  for (const { step, session, signal } of proposal.evidence) {
    const { source, signals } = records[step - 1]
    if (!['plugin', 'native-hook'].includes(source) || !usage.observedSources[session]?.[signal]?.includes(source)) {
      return 'evidence-untrusted-source'
    }
    // 其他行的明确纠正不能为引用行里的弱反馈背书。
    if (signal === 'S2' && signals.some((s: any) => s?.type === 'S2' && !s.categories?.explicit &&
        Object.values(s.categories ?? {}).some((n: any) => n > 0))) return 'evidence-correction-weak'
    if (session === 'unknown' || !session.trim() || sessions.has(session)) return 'evidence-not-independent'
    sessions.add(session)
  }
  return null
}

export function submitReflection(scope: any, cwd: any, text: any, autoMergeMemoryAdds: any) {
  const { batchId, attempt, auto, drafts } = parseSubmission(text)
  return withStoreLock(scope, () => {
    try {
      assertNoPendingStoreTx(scope, { cwd })
    } catch (err: any) {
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
    let prepared: any
    try {
      prepared = prepare(scope, cwd, paths, config, drafts, records, usage)
    } catch (err: any) {
      if (err instanceof ValidationError || err instanceof RiskError) die(err.message, 3)
      throw err
    }
    // 跨多个文件的写入可能中断。先原子标记批次，再落提案，禁止重试时重复写入或采纳。
    writeBatch(scope, { ...batch, submission: { attempt, ids: prepared.map((p: any) => p.id) } }, { cwd })
    const candidates = prepared.map((proposal: any) => writeProposal(scope, proposal, { cwd }))
    const autoMerge = autoMergeMemoryAdds(scope, batch, config, cwd, { auto, candidates, records, usage })
    closeBatch(scope, { produced: candidates.length }, { cwd })
    return { closed: true, id: batch.id, proposals: candidates.map(({ id, claim }: any) => ({ id, claim })), autoMerge }
  }, { cwd })
}
