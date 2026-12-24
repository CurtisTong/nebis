import fs from 'node:fs'
import path from 'node:path'
import {
  appendJsonl,
  ensureDir,
  exists,
  nowIso,
  readJson,
  readJsonl,
  sha256,
  sha256Bytes,
  today,
  acquireFileLock,
  withFileLock,
  writeJson,
  writeJsonAtomic,
  writeJsonl,
  writeText,
  writeTextAtomic,
} from './util.mjs'
import { scopeRoot } from './scope.mjs'
import {
  assertProposalId,
  assertProposalSkillName,
  assertReplayRunId,
  assertReplayTaskId,
  assertSkillBody,
  assertSkillFrontmatter,
  assertSkillName,
  ValidationError,
  assertVersionHash,
} from './validate.mjs'
import { refusalOf } from './refusal.mjs'

/**
 * The store is plain files. No database, no daemon, no network.
 * Anything that the kernel cannot reconstruct from these files is not state.
 */

/** Private files for the user store (0700 root + 0600 files); project files keep the umask. */
function writeMode(scope) {
  return scope === 'user' ? { mode: 0o600 } : {}
}

export function layout(scope, opts) {
  const root = scopeRoot(scope, opts)
  return {
    root,
    config: path.join(root, 'config.json'),
    memory: path.join(root, 'memory.jsonl'),
    skills: path.join(root, 'skills'),
    queue: path.join(root, 'queue'),
    counter: path.join(root, 'counter.json'),
    proposals: path.join(root, 'proposals'),
    pending: path.join(root, 'proposals', 'pending'),
    merged: path.join(root, 'proposals', 'merged'),
    rejected: path.join(root, 'proposals', 'rejected'),
    rolledBack: path.join(root, 'proposals', 'rolled_back'),
    ledger: path.join(root, 'ledger.jsonl'),
    usage: path.join(root, 'usage.jsonl'),
    batch: path.join(root, 'batch.json'),
    batches: path.join(root, 'batches'),
    replayTasks: path.join(root, 'replay', 'tasks'),
    replayRuns: path.join(root, 'replay', 'runs'),
    // The publish queue: one job file per proposal plus an append-only
    // transition log. It is machine-local state, not a copy of the team
    // knowledge — the body is regenerated from the proposal when a retry runs.
    publish: path.join(root, 'publish'),
    publishJobs: path.join(root, 'publish', 'jobs'),
    publishLocks: path.join(root, 'publish', 'locks'),
    publishLog: path.join(root, 'publish', 'log.jsonl'),
    // `reports/` is not created by the kernel: nothing here writes it. It is
    // kept in the layout only so `gc` can prune files a human or an agent put
    // there. `adapters/` used to exist and was read by nothing at all.
    reports: path.join(root, 'reports'),
    versions: path.join(root, 'versions'),
    exports: path.join(root, 'exports'),
    // Daily counts that outlive the files they describe. `gc` is the only writer
    // (it is the only thing that knows what is about to be deleted), and the
    // report is the only reader: a funnel that covers the whole history of the
    // store needs the parts retention removed, or every window before the
    // retention horizon reads as "nothing happened".
    stats: path.join(root, 'stats'),
  }
}

// Files the store treats as machine-local. The allow-list comment in the root
// .gitignore says what is meant to be committed; this list has to match it, or
// `git add` picks up an append-only log that conflicts on every merge.
const MACHINE_LOCAL_IGNORE = `# nebis machine-local state — do not commit
batch.json
batches/
proposals/
queue/
counter.json
ledger.jsonl
reports/
replay/runs/
replay/candidates/
stats/
versions/
exports/
publish/
usage.jsonl
.lock
.lock.steal
`

/** The entries of that file, for callers that have to compare a store's list. */
export const MACHINE_LOCAL_ENTRIES = MACHINE_LOCAL_IGNORE.split('\n')
  .map((line) => line.trim())
  .filter((line) => line !== '' && !line.startsWith('#'))

/**
 * Write the machine-local ignore rules, or add the ones a store is missing.
 *
 * A store created by an older version keeps its file, so a new machine-local
 * path (candidate bodies, the latest) would have been committed. Appending only
 * the missing lines keeps the file the user's: rewording it would discard the
 * rules they added.
 */
function ensureMachineIgnore(root, scope = null) {
  const file = path.join(root, '.gitignore')
  let current = ''
  if (exists(file)) {
    try {
      current = fs.readFileSync(file, 'utf8')
    } catch {
      // An unreadable ignore file is not something init can fix; leave it.
      return
    }
  }
  if (current === '') {
    writeText(file, MACHINE_LOCAL_IGNORE, writeMode(scope))
    return
  }
  const lines = new Set(current.split('\n').map((line) => line.trim()))
  const missing = MACHINE_LOCAL_ENTRIES.filter((entry) => !lines.has(entry))
  if (missing.length === 0) return
  writeText(file, `${current}${current.endsWith('\n') ? '' : '\n'}${missing.join('\n')}\n`, writeMode(scope))
}

// sync 或 experiment 可能先于 init 写入。只在新统计目录内创建忽略规则，不覆盖项目文件。
export function protectStats(dir) {
  const file = path.join(dir, '.gitignore')
  try { fs.writeFileSync(file, '*\n', { flag: 'wx', mode: 0o600 }) } catch (error) {
    if (error.code !== 'EEXIST' || !fs.lstatSync(file).isFile()) throw error
  }
}

/** Serialize read-modify-write sequences for one scope. */
export function withStoreLock(scope, fn, opts = {}) {
  const paths = layout(scope, opts)
  ensureStoreRoot(scope, paths.root)
  return withFileLock(path.join(paths.root, '.lock'), fn, opts)
}

export function acquireStoreLock(scope, opts = {}) {
  const paths = layout(scope, opts)
  ensureStoreRoot(scope, paths.root)
  return acquireFileLock(path.join(paths.root, '.lock'), opts)
}

/**
 * The user store aggregates memory from every repository on this machine, so
 * it is not world-readable: 0700 on the root keeps other accounts out of the
 * whole tree regardless of individual file modes. `initScope` used to be the
 * only place that set it, so `record`/`import` on a fresh machine created the
 * directory 0755 via umask and the comment there was not true until someone
 * ran `init`. Every creation path goes through these two lock helpers.
 *
 * Only a directory we create is chmodded: an existing store may have been made
 * read-only on purpose, and re-granting the owner write bit would silently
 * undo that (a 0555 user store must stay a permission error).
 */
function ensureStoreRoot(scope, root) {
  const created = !exists(root)
  ensureDir(root)
  if (!created || scope !== 'user') return
  try {
    fs.chmodSync(root, 0o700)
  } catch {
    /* an fs that cannot chmod (or a root we do not own) is not fatal */
  }
}

export function initScope(scope, opts = {}) {
  const paths = layout(scope, opts)
  const created = !exists(paths.root)
  for (const dir of [
    paths.root,
    paths.skills,
    paths.queue,
    paths.pending,
    paths.merged,
    paths.rejected,
    paths.rolledBack,
    paths.batches,
    paths.replayTasks,
    paths.replayRuns,
    paths.publishJobs,
    // Not created on purpose: an empty directory nobody writes is a promise
    // the store does not keep. `reports/` appears the first time something
    // writes into it, and `gc` treats a missing one as empty.
    paths.versions,
  ]) {
    ensureDir(dir)
  }
  if (!exists(paths.ledger)) writeText(paths.ledger, '', writeMode(scope))
  if (!exists(paths.memory)) writeText(paths.memory, '', writeMode(scope))
  if (scope !== 'builtin') ensureMachineIgnore(paths.root, scope)
  // The user store aggregates memory from every repository on this machine, so
  // it is not world-readable: 0700 on the root keeps other accounts out of the
  // whole tree regardless of individual file modes. A project store is meant to
  // be committed and shared, so its mode is left alone.
  if (scope === 'user') {
    try {
      fs.chmodSync(paths.root, 0o700)
    } catch {
      /* an fs that cannot chmod (or a root we do not own) is not fatal */
    }
  }
  return { created, root: paths.root }
}

/* ---------------------------------------------------------------- memory */

/**
 * A new memory id.
 *
 * Time alone is not enough: `promote --write` appends several claims in a loop
 * inside one lock, and a fast machine lands them in the same millisecond — five
 * promoted claims all received `m-mx5isquf`. Every command resolves an id to one
 * claim and then acts on the whole set, so one amend would have superseded all
 * five. The random suffix makes a collision need two machines to agree on both.
 */
function newMemoryId() {
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Record a turn the kernel was asked to take and did not.
 *
 * A `hook` that cannot get the lock skips its turn — correctly, since it must not
 * stall the host — but three skipped turns used to leave no trace at all: the
 * queue had no row, the counter had no increment, and `doctor` said the store was
 * healthy. A wedged lock would have silently discarded every turn in every
 * session.
 *
 * Written to the ledger, which is the audit trail, and deliberately *without*
 * acquiring the lock: the usual reason for a drop is that the lock is unavailable.
 * Each record is a single append of one short line, which appended-write semantics
 * keep atomic between processes.
 */
export function recordDroppedTurn(scope, { tool = null, reason, detail = null } = {}, opts = {}) {
  try {
    // Including `layout`: a drop can be reported *because* the scope was
    // unusable, so resolving the path must be inside the guard too.
    if (scope !== 'project' && scope !== 'user') return false
    appendJsonl(layout(scope, opts).ledger, {
      ts: nowIso(),
      scope,
      event: 'hook:dropped',
      tool,
      reason,
      ...(detail ? { detail: String(detail).slice(0, 200) } : {}),
    }, writeMode(scope))
    return true
  } catch {
    // Never throw from the hook path: a record about a failure is not worth
    // becoming one.
    return false
  }
}

/**
 * Turns dropped in the last `days`, newest last.
 *
 * Read tolerantly: the ledger is shared with everything else and may hold a torn
 * line from an interrupted write.
 */
export function droppedTurns(scope, { cwd, home, days = 7, now = Date.now() } = {}) {
  const rows = []
  try {
    for (const entry of readJsonl(layout(scope, { cwd, home }).ledger)) {
      if (entry?.event !== 'hook:dropped') continue
      const when = Date.parse(entry.ts ?? '')
      if (!Number.isFinite(when) || when < now - days * 86400000) continue
      rows.push({ ts: entry.ts, tool: entry.tool ?? null, reason: entry.reason ?? 'unknown' })
    }
  } catch {
    /* an unreadable ledger already has its own warning elsewhere */
  }
  return rows
}

// 读取报告时可以跳过残行，写入时既不能把新记录拼在残行后，也不能静默截去它。
function assertMemoryComplete(file) {
  if (!exists(file)) return
  const fd = fs.openSync(file, 'r')
  try {
    const { size } = fs.fstatSync(fd)
    if (!size) return
    const last = Buffer.alloc(1)
    fs.readSync(fd, last, 0, 1, size - 1)
    if (last[0] !== 10) throw new ValidationError('incomplete memory.jsonl final line, inspect and repair it before writing')
  } finally {
    fs.closeSync(fd)
  }
}

// 项目记忆可跨副本同步，提案目录却是本机的。绑定原提案，排除审阅时重算的风险字段。
function memoryProposalHash(p) {
  const fields = [p.id, p.ts, p.scope, p.action, p.target, p.memoryId, p.baseHash,
    p.claim, p.kind, p.project, p.evidence, p.tags, p.validFrom, p.validUntil]
  if (p.when !== undefined || p.notWhen !== undefined) fields.push(p.when, p.notWhen)
  if (p.aliases !== undefined) fields.push(p.aliases)
  return sha256(JSON.stringify(fields))
}

export function appendProposalMemory(scope, proposal, project, opts = {}) {
  return appendMemory(scope, {
    claim: proposal.claim, evidence: proposal.evidence, status: 'merged', proposal: proposal.id,
    proposalHash: memoryProposalHash(proposal), kind: proposal.kind ?? 'fact', project,
    ...inheritedLifecycle(proposal, {}),
  }, opts)
}

export function appendMemory(scope, entry, opts = {}) {
  const paths = layout(scope, opts)
  const record = {
    id: entry.id ?? newMemoryId(),
    ts: entry.ts ?? nowIso(),
    scope,
    hashVersion: 2,
    kind: entry.kind ?? 'fact',
    claim: entry.claim,
    project: entry.project ?? null,
    evidence: entry.evidence ?? [],
    status: entry.status ?? 'proposed',
    ...entry,
  }
  assertMemoryComplete(paths.memory)
  appendJsonl(paths.memory, record, writeMode(scope))
  return record
}

export function readUsage(scope, opts = {}) {
  const file = layout(scope, opts).usage
  try {
    return readJsonl(file, { sinceMs: opts.sinceMs })
  } catch (err) {
    // The usage log is machine-local telemetry: one torn append must not take
    // down `audit`, `usage` and `gc` together. Callers get the readable rows
    // plus the reason the rest are missing.
    if (typeof opts.onError === 'function') opts.onError({ file, message: err.message })
    return []
  }
}

export function appendUsage(scope, record, opts = {}) {
  const paths = layout(scope, opts)
  appendJsonl(paths.usage, record, writeMode(scope))
  return record
}

export function readMemory(scope, opts = {}) {
  const file = layout(scope, opts).memory
  try {
    return readJsonl(file)
  } catch (err) {
    // Memory is the product, so a caller that *generates* from it must refuse
    // (see generateMemorySkill); callers that only report can keep working with
    // the rows that parse, provided they pass `onError` and say so.
    if (typeof opts.onError === 'function') {
      opts.onError({ file, message: err.message })
      return []
    }
    throw err
  }
}

/** Stable 12-char hash of the fields an amend/retire is allowed to replace. */
export function memoryHash(entry) {
  // Lifecycle fields are part of what an amend fences, but only when they are
  // set: an entry written before they existed must keep hashing to the value a
  // pending proposal already recorded, or every in-flight amend would fail the
  // fence for a reason the reader cannot see. `aliases` entered the hash in
  // hashVersion 2; unmarked rows keep their historical hash so existing
  // governance IDs and usage records stay valid.
  const payload = {
    claim: entry.claim ?? '',
    kind: entry.kind ?? 'fact',
    evidence: entry.evidence ?? [],
  };
  const fields = entry.hashVersion === 2
    ? ['tags', 'validFrom', 'validUntil', 'when', 'notWhen', 'aliases']
    : ['tags', 'validFrom', 'validUntil', 'when', 'notWhen']
  for (const field of fields) {
    if (entry[field] !== undefined && entry[field] !== null) payload[field] = entry[field]
  }
  return sha256(JSON.stringify(payload)).slice(0, 12)
}

/**
 * What stops a memory amend or retire from being applied, and the row it names.
 *
 * The fence is the entry's hash: a proposal was written against one claim, and an
 * amend that landed on a different one would rewrite the wrong row. It is read
 * here so the two writers and the preview cannot disagree about it — `accept`
 * asks `judgeProposal`, which calls this, and gets the same sentence the write
 * path would have died with.
 *
 * `entries` is passed in rather than read here: both writers already hold the
 * parsed memory and the preview must not parse it twice for one proposal.
 * `target` is returned so a writer does not have to find the row again.
 *
 * It asks only about the row the proposal names, so it holds for any caller that
 * has one — `audit --rollback` retires an entry through the same writer without
 * building a proposal. Which proposals it applies to is the caller's question:
 * `judgeProposal` asks it for memory amends and retires only.
 */
export function memoryFence(proposal, entries) {
  const target = entries.find((entry) => entry && entry.id === proposal.memoryId && entry.status === 'merged')
  if (!target) {
    return { error: `memory entry not found or not merged: ${proposal.memoryId ?? 'missing'}`, target: null }
  }
  const current = memoryHash(target)
  if (!proposal.baseHash || proposal.baseHash !== current) {
    return {
      error: `memory base hash mismatch: current ${current} != proposal ${proposal.baseHash ?? 'missing'}`,
      target,
    }
  }
  return { error: null, target }
}

export function memoryWrites(entries, id) {
  return entries.filter((row) => row?.proposal === id || row?.retiredBy === id)
}

// 旧库未记录 scope 时沿用所在存储的作用域，显式冲突始终拒绝。
function memoryScopeMatches(row, scope) {
  return row.scope === scope || (row.scope === undefined && row.proposalHash === undefined)
}

// 只认领本提案唯一且仍处于链尾的写入。相同正文可能来自另一条独立提案。
export function appliedMemory(scope, proposal, entries, writes, { allowLegacy = false } = {}) {
  const [row] = writes
  const unique = (id) => typeof id === 'string' && id && entries.filter((item) => item?.id === id).length === 1
  if (writes.length !== 1 || !unique(row.id) || !memoryScopeMatches(row, scope) || row.governedBy || row.supersededBy) return null
  const hash = proposal.action === 'retire' ? row.retirementHash : row.proposalHash
  if (hash === undefined ? !allowLegacy : hash !== memoryProposalHash(proposal)) return null
  if (proposal.action === 'retire') {
    return row.retiredBy === proposal.id && row.status === 'retired' && row.id === proposal.memoryId &&
      memoryHash(row) === proposal.baseHash ? row.id : null
  }
  if (row.proposal !== proposal.id || row.status !== 'merged' || row.retiredBy) return null
  let previous
  if (proposal.action === 'amend') {
    if (row.supersedes !== proposal.memoryId || !unique(row.supersedes)) return null
    previous = entries.find((item) => item?.id === row.supersedes)
    if (!memoryScopeMatches(previous, scope) || previous.retiredBy || previous.status !== 'superseded' || previous.supersededBy !== row.id || previous.governedBy ||
        memoryHash(previous) !== proposal.baseHash) return null
  } else if (proposal.action !== 'add' || row.supersedes) return null
  const expected = {
    hashVersion: 2,
    claim: proposal.claim, kind: proposal.kind ?? previous?.kind ?? 'fact', evidence: proposal.evidence,
    ...inheritedLifecycle(proposal, previous ?? {}),
  }
  if ((previous || proposal.project != null) && row.project !== (proposal.project ?? previous?.project ?? null)) return null
  return memoryHash(row) === memoryHash(expected) ? row.id : null
}

export function amendMemory(scope, proposal, opts = {}) {
  const paths = layout(scope, opts)
  const entries = readMemory(scope, opts)
  const fence = memoryFence(proposal, entries)
  if (fence.error !== null) return { error: fence.error }
  const target = fence.target

  const now = nowIso()
  // The same generator as `appendMemory`: an amend creates a new claim in the
  // same millisecond as everything else that command writes, and a plain
  // timestamp put them back in the collision the burst fix removed.
  const newId = newMemoryId()
  const replacement = {
    id: newId,
    ts: now,
    scope,
    hashVersion: 2,
    kind: proposal.kind ?? target.kind ?? 'fact',
    claim: proposal.claim,
    project: proposal.project ?? target.project ?? null,
    evidence: proposal.evidence ?? [],
    status: 'merged',
    proposal: proposal.id,
    proposalHash: memoryProposalHash(proposal),
    supersedes: target.id,
    // A promoted claim's cross-project qualification lives in `promotedFrom`
    // (recall/export/govern read it). An amend replaces the row, so dropping
    // the field silently turned a promoted claim into an ordinary one.
    ...(Array.isArray(target.promotedFrom) ? { promotedFrom: target.promotedFrom } : {}),
    // A date the amend does not restate is inherited: "this is still the
    // JDK-8 rule, reworded" must not silently make an expiring claim permanent.
    ...inheritedLifecycle(proposal, target),
  }
  const next = entries.map((entry) =>
    entry && entry.id === target.id
      ? { ...entry, status: 'superseded', supersededBy: newId, supersededAt: now }
      : entry,
  )
  next.push(replacement)
  assertMemoryComplete(paths.memory)
  writeJsonl(paths.memory, next, writeMode(scope))
  appendJsonl(paths.ledger, {
    ts: now,
    scope,
    event: 'memory:amend',
    proposal: proposal.id,
    superseded: target.id,
    id: newId,
  }, writeMode(scope))
  return { amended: true, id: newId, superseded: target.id }
}

export function retireMemory(scope, proposal, opts = {}) {
  const paths = layout(scope, opts)
  const entries = readMemory(scope, opts)
  const fence = memoryFence(proposal, entries)
  if (fence.error !== null) return { error: fence.error }
  const target = fence.target
  const now = nowIso()
  const next = entries.map((entry) =>
    entry && entry.id === target.id
      ? { ...entry, status: 'retired', retiredBy: proposal.id, retirementHash: memoryProposalHash(proposal), retiredAt: now }
      : entry,
  )
  assertMemoryComplete(paths.memory)
  writeJsonl(paths.memory, next, writeMode(scope))
  appendJsonl(paths.ledger, { ts: now, scope, event: 'memory:retire', proposal: proposal.id, id: target.id }, writeMode(scope))
  return { retired: true, id: target.id }
}

/**
 * What the ledger remembers about replay runs, grouped by measurement.
 *
 * `replay/runs/` is pruned (`REPLAY_RETENTION_DAYS`) and the ledger is not, so
 * this is the only place "how many times was this same measurement attempted"
 * can be answered for a run that has already aged out of the store. It answers
 * only that: it never says the run was good, and it never joins the result to a
 * proposal.
 *
 * A row written before the kernel recorded `taskHash`/`candidateHash` carries
 * neither, so it cannot be placed in a measurement. Those are counted in
 * `unplaced` rather than grouped under a name that pretends to be one — the
 * honest answer, and the same rule the audit trail follows everywhere else.
 *
 * The group key is the triple the gate itself uses to decide whether two runs
 * measured the same thing (card, candidate body, target body). Two runs with the
 * same triple are the same measurement however they are named.
 */
export function replayLedger(scope, opts = {}) {
  const paths = layout(scope, opts)
  let rows
  try {
    rows = readJsonl(paths.ledger)
  } catch (err) {
    // An unreadable ledger is not "no history": say so, and let the caller
    // decide. The replay listing shows the files it could read either way.
    if (typeof opts.onError === 'function') {
      opts.onError({ file: paths.ledger, message: err.message })
      return null
    }
    throw err
  }
  const measurements = new Map()
  let runs = 0
  let unplaced = 0
  for (const row of rows) {
    if (!row || typeof row !== 'object' || row.event !== 'replay:run') continue
    runs += 1
    // A `null` on the row is an answer ("this run named no artifact"); a missing
    // key is a row written before the kernel recorded it. Only the second cannot
    // be placed, and the difference is what makes `unplaced` honest.
    const hasCandidate = Object.prototype.hasOwnProperty.call(row, 'candidateHash')
    const hasTarget = Object.prototype.hasOwnProperty.call(row, 'targetHash')
    const taskHash = typeof row.taskHash === 'string' ? row.taskHash : null
    const candidateHash = hasCandidate && typeof row.candidateHash === 'string' ? row.candidateHash : null
    const targetHash = hasTarget && typeof row.targetHash === 'string' ? row.targetHash : null
    if (taskHash === null || !hasCandidate || !hasTarget) {
      unplaced += 1
      continue
    }
    const key = `${taskHash}:${candidateHash ?? 'none'}:${targetHash ?? 'none'}`
    const entry = measurements.get(key) ?? {
      task: typeof row.task === 'string' ? row.task : null,
      taskHash,
      candidateHash,
      targetHash,
      runs: 0,
      first: null,
      last: null,
    }
    entry.runs += 1
    const when = typeof row.ts === 'string' ? row.ts : null
    if (when !== null && (entry.first === null || when < entry.first)) entry.first = when
    if (when !== null && (entry.last === null || when > entry.last)) entry.last = when
    measurements.set(key, entry)
  }
  return {
    // Every `replay:run` line, including the ones that cannot be placed.
    runs,
    unplaced,
    measurements: [...measurements.values()].sort((a, b) => b.runs - a.runs || String(a.task ?? '').localeCompare(String(b.task ?? ''))),
  }
}

/**
 * Lifecycle fields an amend keeps when it does not say otherwise.
 *
 * An amend that *does* set a field wins, including setting it to null
 * (`validUntil: null` lifts an expiry). Only absent fields are inherited.
 */
function inheritedLifecycle(proposal, target) {
  const out = {}
  for (const field of ['validFrom', 'validUntil', 'tags', 'when', 'notWhen', 'aliases']) {
    if (proposal[field] !== undefined) out[field] = proposal[field]
    else if (target[field] !== undefined) out[field] = target[field]
  }
  return out
}

/**
 * Rolling back a memory proposal marks its merged entries instead of deleting
 * history. The generated nebis-memory skill only reads status=merged, so the
 * claim disappears from consumption while memory.jsonl remains auditable.
 */
export function rollbackMemoryProposal(scope, { memoryRollback, ...merged }, opts = {}) {
  const { id, action, memoryId } = merged
  assertProposalId(id)
  const paths = layout(scope, opts)
  const file = path.join(paths.merged, `${id}.json`)
  if (readJson(file)?.id !== id) throw new ValidationError('cannot verify merged proposal')
  assertMemoryComplete(paths.memory)
  const entries = readJsonl(paths.memory)
  const matches = memoryWrites(entries, id)
  const unique = (key) => {
    const rows = entries.filter((row) => row?.id === key)
    if (!key || rows.length !== 1 || !memoryScopeMatches(rows[0], scope)) throw new ValidationError('ambiguous memory proposal history')
    return rows[0]
  }
  const target = unique(memoryId)
  const previous = action === 'amend' ? unique(target.supersedes) : null
  const retiring = action === 'retire'
  const count = previous ? 2 : 1
  // 回滚退役会清除 retiredBy。先在本机提案保存预期结果，重试只认领目标及前驱均未再变化的写入。
  const digest = () => sha256(JSON.stringify([scope, merged, target, previous]))
  const current = digest()
  const done = memoryRollback?.after === current
  if (matches.length !== (done && retiring ? 0 : 1) || (matches.length && matches[0] !== target)) {
    throw new ValidationError('ambiguous memory proposal history')
  }
  if (done) {
    if (readJsonl(paths.ledger).some((row) => row?.event === 'memory:rollback' && row.hash === current)) return count
  } else {
    // 合并时 add 才得到编号，amend 则以替代行编号覆盖原编号。旧库从双向链恢复原目标。
    const original = { ...merged, memoryId: retiring ? memoryId : previous ? merged.sourceMemoryId ?? previous.id : null }
    if ((memoryRollback && memoryRollback.before !== current) ||
        appliedMemory(scope, original, entries, matches, { allowLegacy: true }) !== memoryId) {
      throw new ValidationError('memory changed since merge, undo later changes first')
    }
    const now = nowIso()
    Object.assign(target, retiring ? { status: 'merged', retiredBy: null, retiredAt: null }
      : { status: 'rolled_back', rolledBackAt: now })
    if (retiring) delete target.retirementHash
    if (previous) Object.assign(previous, { status: 'merged', supersededBy: null, supersededAt: null })
    writeJson(file, { ...merged, memoryRollback: { before: current, after: digest() } }, writeMode(scope))
    writeJsonl(paths.memory, entries, writeMode(scope))
  }
  appendJsonl(paths.ledger, { ts: nowIso(), scope, event: 'memory:rollback', proposal: id, count, hash: digest() }, writeMode(scope))
  return count
}

/* ---------------------------------------------------------------- skills */

export function skillDir(scope, name, opts = {}) {
  // A skill name becomes a directory name. The regex admits no separators or
  // dot-dot, so this is the one place traversal has to be stopped.
  assertSkillName(name)
  return path.join(layout(scope, opts).skills, name)
}

export function readSkill(scope, name, opts = {}) {
  const file = path.join(skillDir(scope, name, opts), 'SKILL.md')
  if (!exists(file)) return null
  const text = fs.readFileSync(file, 'utf8')
  return { name, file, text, hash: sha256(text) }
}

/**
 * Directory names under `skills/`, with a symlinked directory followed.
 *
 * A symlinked skill directory is followed for the same reason `readSkill`
 * follows it: the kernel writes real directories, but sharing one skill between
 * stores by symlink is a reasonable thing for a user to do, and `skills` listing
 * nothing while `versions` worked was incoherent.
 *
 * One predicate, because `listSkills` and `orphanSkillDirs` were two copies of
 * it and would eventually disagree about what counts as a skill directory.
 */
function skillDirNames(scope, opts) {
  const dir = layout(scope, opts).skills
  if (!exists(dir)) return []
  const names = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    let isDir = entry.isDirectory()
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(path.join(dir, entry.name)).isDirectory()
      } catch {
        isDir = false
      }
    }
    if (isDir) names.push(entry.name)
  }
  return names.sort()
}

export function listSkills(scope, opts = {}) {
  return skillDirNames(scope, opts).filter((name) => exists(path.join(layout(scope, opts).skills, name, 'SKILL.md')))
}

/**
 * Directories under `skills/` that hold no `SKILL.md`.
 *
 * `listSkills` filters them out, which is right — they are not skills — but a
 * hand-created directory or an interrupted write then leaves no trace anywhere:
 * `skills` is short by one and `doctor` says nothing.
 */
export function orphanSkillDirs(scope, opts = {}) {
  const dir = layout(scope, opts).skills
  return skillDirNames(scope, opts).filter((name) => !exists(path.join(dir, name, 'SKILL.md')))
}

function snapshotSkill(paths, name, bytes, mode = {}) {
  const hash = sha256Bytes(bytes).slice(0, 12)
  const file = path.join(paths.versions, name, `${hash}.md`)
  if (!exists(file)) writeTextAtomic(file, bytes, mode)
  else if (!fs.readFileSync(file).equals(bytes)) throw new Error(`version ${hash} of ${name} has conflicting bytes`)
  return hash
}

/**
 * Every write is hash-fenced and leaves a version behind, so a bad proposal
 * is always one command away from being undone.
 */
export function writeSkill(scope, name, text, { reason = 'update', memoryIds } = {}, opts = {}) {
  assertSkillBody(text, `${name} body`)
  // The body must be loadable and must name the skill it is stored under — the
  // same rule the proposal path enforces. Restoring a version that predates the
  // rule, or one copied in by hand, could otherwise write a `demo/SKILL.md` whose
  // frontmatter says `name: somethingelse`, and `export` would hand that to the
  // agent as `demo`.
  assertSkillFrontmatter(text, { expectedName: name, label: `${name} body` })
  const paths = layout(scope, opts)
  const dir = skillDir(scope, name, opts)
  const file = path.join(dir, 'SKILL.md')
  ensureDir(dir)

  // Read and keep the previous body as bytes: decoding it to a string would
  // replace invalid sequences, so the version file would stop being a faithful
  // copy of what was there.
  const beforeBytes = exists(file) ? fs.readFileSync(file) : null
  const before = beforeBytes === null ? null : snapshotSkill(paths, name, beforeBytes, writeMode(scope))
  writeTextAtomic(file, text, writeMode(scope))

  const record = {
    ts: nowIso(),
    scope,
    // Every other ledger event names itself (`proposal`, `memory:amend`, …);
    // a skill write was the one row a reader could not identify.
    event: 'skill:write',
    skill: name,
    reason,
    ...(memoryIds ? { memoryIds } : {}),
    before,
    after: sha256(text).slice(0, 12),
  }
  appendJsonl(paths.ledger, record, writeMode(scope))
  return record
}

/**
 * Remove a generated skill (currently only `nebis-memory`). The previous body
 * is kept in versions/ first, so export is still reversible.
 */
export function removeSkill(scope, name, { reason = 'remove' } = {}, opts = {}) {
  assertSkillName(name)
  const paths = layout(scope, opts)
  const dir = skillDir(scope, name, opts)
  if (!exists(dir)) return null
  const file = path.join(dir, 'SKILL.md')
  if (exists(file)) snapshotSkill(paths, name, fs.readFileSync(file), writeMode(scope))
  fs.rmSync(dir, { recursive: true, force: true })
  appendJsonl(paths.ledger, {
    ts: nowIso(),
    scope,
    event: 'skill:removed',
    skill: name,
    reason,
  }, writeMode(scope))
  return { name, removed: true }
}

/**
 * Restore a skill body from a version file. Used by `versions --restore` and by
 * proposal rollback; writeSkill() still versions the current body first.
 */
/**
 * Read a stored version's body without applying it.
 *
 * The escape hatch for a version that cannot be restored: a body written before
 * the frontmatter rule, or one whose name does not match its directory. The
 * operator can see exactly what is there, fix the frontmatter, and file a
 * proposal — which is the path that has a gate. Reading is not a write, so this
 * bypasses nothing.
 *
 * `problems` are reported rather than thrown: the whole point is to inspect a
 * version that `--restore` refuses.
 */
export function showVersion(scope, name, hash, opts = {}) {
  assertSkillName(name)
  assertVersionHash(hash)
  const file = path.join(layout(scope, opts).versions, name, `${hash}.md`)
  if (!exists(file)) return null
  const raw = fs.readFileSync(file)
  const problems = []
  try {
    assertSkillBody(raw, `version ${hash} of ${name}`)
  } catch (err) {
    problems.push(err.message)
  }
  const text = raw.toString('utf8')
  try {
    assertSkillFrontmatter(text, { expectedName: name, label: `version ${hash} of ${name}` })
  } catch (err) {
    problems.push(err.message)
  }
  const actual = sha256Bytes(raw).slice(0, 12)
  if (actual !== hash) problems.push(`version ${hash} of ${name} has a hash mismatch (found ${actual})`)
  return { hash, file, text, bytes: raw.length, restorable: problems.length === 0, problems }
}

export function restoreSkill(scope, name, hash, { reason = 'restore' } = {}, opts = {}) {
  const version = showVersion(scope, name, hash, opts)
  if (!version) return null
  if (!version.restorable) {
    throw new ValidationError(`${version.problems[0]} — inspect it with \`nebis versions ${name} --show ${hash}\``)
  }
  const skill = writeSkill(scope, name, version.text, { reason: `restore:${hash} (${reason})` }, opts)
  return { name, hash, skill }
}

/**
 * What counts as a stored version.
 *
 * One rule, used by `skillVersions`, `versions --restore` and `gc`: a 12-hex
 * name with a `.md` extension. `gc` used to prune any `.md` in a versions
 * directory (so a stray `notes.md` was deleted as if it were history) while
 * never touching a `…​.md`-less one, and `versions` hid everything that did not
 * match — two different answers to "is this ours".
 */
export const VERSION_FILE = /^[a-f0-9]{12}\.md$/

/**
 * Files this kernel writes into its history directories.
 *
 * `gc` used to prune *every* file in `replay/runs/` and `batches/`, so a
 * hand-written `notes.txt` or a copied `backup.json` was deleted as if it were
 * history. The names are the ids the validators already require, so the same
 * rule decides "ours" in the writer, the reader and the pruner.
 */
export const REPLAY_RUN_FILE = /^r-[a-z0-9][a-z0-9-]{0,63}\.json$/
export const BATCH_FILE = /^b-[a-z0-9][a-z0-9-]{0,63}\.json$/

/**
 * Files in a versions directory that this kernel did not write.
 *
 * Reported rather than deleted: a hand-copied backup is not history, and
 * removing it because of its name would be the same overreach in the other
 * direction.
 */
export function foreignVersionFiles(scope, name, opts = {}) {
  assertSkillName(name)
  const dir = path.join(layout(scope, opts).versions, name)
  if (!exists(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((file) => !VERSION_FILE.test(file))
    .sort()
}

export function skillVersions(scope, name, opts = {}) {
  assertSkillName(name)
  const dir = path.join(layout(scope, opts).versions, name)
  if (!exists(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    // `versions --restore` validates a 12-hex hash, so a file with any other
    // name is listed but can never be used. Showing it invites a command that
    // is guaranteed to fail.
    .filter((f) => VERSION_FILE.test(f))
    .map((f) => ({ hash: f.replace(/\.md$/, ''), file: path.join(dir, f) }))
    .sort()
}

/* ---------------------------------------------------------------- queue */

export function appendQueue(scope, record, opts = {}) {
  const paths = layout(scope, opts)
  return appendJsonl(path.join(paths.queue, `${today()}.jsonl`), record, writeMode(scope))
}

export function readQueue(scope, date = today(), opts = {}) {
  return readJsonl(path.join(layout(scope, opts).queue, `${date}.jsonl`))
}

/**
 * All queued records at or after a timestamp, across day files.
 *
 * The first version only read today's file, so a failure at 23:50 followed by
 * five clean tasks after midnight was silently dropped and the counter reset.
 * The window is a time range, not a filename.
 */
export function readQueueSince(scope, sinceMs, opts = {}) {
  const dir = layout(scope, opts).queue
  if (!exists(dir)) return []
  const records = []
  // Day files are named by UTC date (`today()`); a file older than the day
  // before the window cannot hold a row at or after it. One day of slack
  // covers a payload timestamp that crosses midnight relative to the file
  // name. Non-date names (hand-written fixtures, legacy files) are still read.
  const floorDay = Number.isFinite(sinceMs) ? new Date(sinceMs - 86400000).toISOString().slice(0, 10) : null
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
    const dated = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file)
    if (floorDay !== null && dated && dated[1] < floorDay) continue
    const full = path.join(dir, file)
    let rows
    try {
      rows = readJsonl(full)
    } catch (err) {
      // One torn day must not stop the loop. `record` and `reflect` read the whole
      // queue, so a single malformed line in an old file used to make the front
      // door of the loop fail — and `status`/`doctor` with it. The file is named
      // and skipped; its rows are lost, which is what "unreadable" means.
      if (typeof opts.onError === 'function') opts.onError({ file: full, message: err.message })
      else throw err
      continue
    }
    for (const record of rows) {
      const ts = new Date(record?.ts).getTime()
      if (!Number.isFinite(ts)) {
        opts.onError?.({ file: full, message: 'invalid queue timestamp' })
        continue
      }
      if (ts >= sinceMs) records.push(record)
    }
  }
  return records.sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
}

/**
 * Every queued row, whatever its timestamp.
 *
 * `readQueueSince` answers "what happened in this window"; this answers "has this
 * session been seen at all", which must not depend on the row being recent or
 * its `ts` being parseable.
 */
export function readQueueRows(scope, opts = {}) {
  const dir = layout(scope, opts).queue
  if (!exists(dir)) return []
  const rows = []
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'))) {
    try {
      rows.push(...readJsonl(path.join(dir, file)))
    } catch {
      /* a torn queue vouches for nothing; the caller decides what to report */
    }
  }
  return rows
}

export function bumpCounter(scope, opts = {}) {
  const paths = layout(scope, opts)
  // `since` is not stamped at first record: the record was appended just before
  // this call, so "now" would exclude it from its own reflection window. A new
  // counter starts at epoch; a reset writes an explicit timestamp.
  // A torn counter is rewritten whole just below, so reading it tolerantly here
  // both keeps the caller working and heals the file. A silent reset is not
  // acceptable though — the caller reports `onError` through its own channel.
  const current = readCounter(scope, { ...opts, onError: opts.onError ?? (() => {}) })
  current.n = (current.n ?? 0) + 1
  if (current.since === undefined || current.since === null) current.since = 0
  current.updated = nowIso()
  writeJsonAtomic(paths.counter, current, writeMode(scope))
  return current
}

/**
 * The reflection counter.
 *
 * A torn file must not stop the loop: `record` reads this before deciding
 * whether a batch is due. It is derived state — the queue is the record of what
 * happened — so a caller may pass `onError` and receive a fresh counter, which
 * `bumpCounter` then rewrites whole (healing it). Without `onError` the error
 * still propagates, because a silent reset would skip a reflection.
 */
export function readCounter(scope, opts = {}) {
  const file = layout(scope, opts).counter
  try {
    return readJson(file, { n: 0 })
  } catch (err) {
    if (typeof opts.onError === 'function') {
      opts.onError({ file, message: err.message })
      return { n: 0 }
    }
    throw err
  }
}

export function resetCounter(scope, opts = {}) {
  const paths = layout(scope, opts)
  const next = { n: 0, since: nowIso(), updated: nowIso() }
  writeJsonAtomic(paths.counter, next, writeMode(scope))
  return next
}

/* ----------------------------------------------------------- reflection */

/**
 * The durable "reflection is due" marker. One open batch per scope.
 *
 * The counter says how many tasks accumulated. The batch says what those tasks
 * were, so a reflection run does not have to re-read queue files that may have
 * rotated, crossed midnight, or been pruned. A batch stays open until an agent
 * (or a human) closes it with `nebis reflect --done`.
 */
export function readBatch(scope, opts = {}) {
  const file = layout(scope, opts).batch
  try {
    return readJson(file, null)
  } catch (err) {
    // "Is a batch open?" cannot be answered from a torn file. Treating it as
    // absent lets a new window form (writeBatch rewrites the file whole, so it
    // heals), while the caller reports that it happened.
    if (typeof opts.onError === 'function') {
      opts.onError({ file, message: err.message })
      return null
    }
    throw err
  }
}

export function writeBatch(scope, batch, opts = {}) {
  const paths = layout(scope, opts)
  writeJsonAtomic(paths.batch, batch, writeMode(scope))
  return batch
}

/** What a batch id may be. `reflect --done` refuses anything else as corrupt. */
export const BATCH_ID = /^b-[a-z0-9-]+$/

/**
 * How long the open batch has waited. A batch is only closed by
 * `nebis reflect --done`, so an open one never expires on its own: showing the
 * age is what turns "due" into "stuck since Tuesday".
 */
export function batchAge(batch, now = Date.now()) {
  const created = Date.parse(batch?.created ?? '')
  if (!Number.isFinite(created)) return null
  const hours = Math.max(0, Math.floor((now - created) / 3600000))
  return { hours, days: Math.floor(hours / 24), label: hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d` }
}

/**
 * A compact view of the open batch, for `status`, `doctor` and `report`. Full
 * records stay in batch.json.
 *
 * `ageHours` lives here rather than at each call site: `doctor` added it and
 * `status --json` did not, so the two machine views of the same batch disagreed
 * about the one number that says whether the loop is stalled. `now` is a
 * parameter for the same reason: a report written against a stated date must
 * not read the wall clock a second time.
 */
export function summarizeBatch(batch, now = Date.now()) {
  if (!batch) return null
  return {
    id: batch.id ?? null,
    created: batch.created ?? null,
    reason: batch.reason ?? null,
    records: Array.isArray(batch.records) ? batch.records.length : 0,
    attempts: batch.attempts ?? 0,
    lastAttempt: batch.lastAttempt ?? null,
    ageHours: batchAge(batch, now)?.hours ?? null,
  }
}

export function closeBatch(scope, { reason = 'done', produced = null } = {}, opts = {}) {
  const paths = layout(scope, opts)
  const batch = readJson(paths.batch, null)
  if (!batch) return null
  ensureDir(paths.batches)
  writeJson(path.join(paths.batches, `${batch.id}.json`), {
    ...batch,
    closedAt: nowIso(),
    closeReason: reason,
    // How many proposals came out of this batch. A batch closed with zero means
    // the loop read the observations and produced nothing, which is the failure
    // nobody would otherwise notice.
    ...(produced === null ? {} : { produced }),
  }, writeMode(scope))
  fs.unlinkSync(paths.batch)
  appendJsonl(paths.ledger, {
    ts: nowIso(),
    scope,
    event: 'reflect:done',
    id: batch.id,
    reason,
  }, writeMode(scope))
  return batch
}

/* ----------------------------------------------------------------- replay */

export function readReplayTask(scope, id, opts = {}) {
  assertReplayTaskId(id)
  return readJson(path.join(layout(scope, opts).replayTasks, `${id}.json`), null)
}

export function listReplayTasks(scope, opts = {}) {
  const dir = layout(scope, opts).replayTasks
  if (!exists(dir)) return []
  const tasks = []
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
    const full = path.join(dir, file)
    try {
      const parsed = readJson(full)
      if (parsed) tasks.push(parsed)
    } catch (err) {
      // Same rule as proposals: one torn task file must not hide the others.
      if (typeof opts.onError === 'function') opts.onError({ file: full, message: err.message })
    }
  }
  return tasks.sort((a, b) => String(a.id).localeCompare(String(b.id)))
}

export function readReplayRun(scope, id, opts = {}) {
  assertReplayRunId(id)
  return readJson(path.join(layout(scope, opts).replayRuns, `${id}.json`), null)
}

export function writeReplayRun(scope, run, opts = {}) {
  assertReplayRunId(run.id)
  const file = path.join(layout(scope, opts).replayRuns, `${run.id}.json`)
  writeJsonAtomic(file, run, writeMode(scope))
  appendJsonl(layout(scope, opts).ledger, {
    ts: nowIso(),
    scope,
    event: 'replay:run',
    id: run.id,
    task: run.task,
    verdict: run.verdict,
    // Which measurement the run belongs to, so the ledger can be grouped after
    // `replay/runs/` has pruned the file: the ledger has no retention and is the
    // only place a cross-window attempt count can come from. Written only when the
    // run records the field — an old run's missing `targetHash` means
    // "unverifiable", and `null` in the ledger would mean "measured no body",
    // which is a different claim.
    ...(typeof run.taskHash === 'string' ? { taskHash: run.taskHash } : {}),
    ...(Object.prototype.hasOwnProperty.call(run, 'candidateHash') ? { candidateHash: run.candidateHash } : {}),
    ...(Object.prototype.hasOwnProperty.call(run, 'targetHash') ? { targetHash: run.targetHash } : {}),
  }, writeMode(scope))
  return file
}

export function listReplayRuns(scope, opts = {}) {
  const dir = layout(scope, opts).replayRuns
  if (!exists(dir)) return []
  const runs = []
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
    const full = path.join(dir, file)
    try {
      const parsed = readJson(full)
      if (parsed) runs.push(parsed)
    } catch (err) {
      if (typeof opts.onError === 'function') opts.onError({ file: full, message: err.message })
    }
  }
  return runs.sort((a, b) => String(a.finished ?? a.id).localeCompare(String(b.finished ?? b.id)))
}

/* ------------------------------------------------------------ proposals */

/**
 * The ledger record written when a proposal was applied. Older merged
 * proposals predate beforeHash/afterHash on the proposal itself; their ledger
 * record is the fallback for rollback.
 */
export function findSkillWrite(scope, proposalId, opts = {}) {
  assertProposalId(proposalId)
  const paths = layout(scope, opts)
  if (!exists(paths.ledger)) return null
  const records = readJsonl(paths.ledger)
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i]
    if (record && record.skill && record.reason === `proposal:${proposalId}`) return record
  }
  return null
}

export function writeProposal(scope, proposal, opts = {}) {
  const paths = layout(scope, opts)
  // `ts` is part of the schema and was never set: the file mtime is not part of
  // the record, so a proposal had no creation time anyone could read.
  const p = { ts: proposal.ts ?? nowIso(), ...proposal, status: proposal.status ?? 'proposed' }
  delete p.memoryRollback
  delete p.sourceMemoryId
  // The id is a filename stem. Validation here is a second line of defence:
  // cmdPropose already checked the same thing, but writeProposal is also
  // reachable from tests and future callers.
  assertProposalId(p.id)
  if (p.scope === 'skill') assertProposalSkillName(p.target)
  writeJson(path.join(paths.pending, `${p.id}.json`), p, writeMode(scope))
  appendJsonl(paths.ledger, {
    ts: nowIso(),
    scope,
    event: 'proposal',
    id: p.id,
    risk: p.risk,
  }, writeMode(scope))
  return p
}

/**
 * List one proposal bucket.
 *
 * A single unreadable file used to throw and take down every command that
 * lists proposals — `proposal list`, `proposal show`, `doctor`. One torn file
 * must not hide the readable ones; callers that care pass `onError` and report
 * the file by name.
 */
export function listProposals(scope, bucket = 'pending', opts = {}) {
  const dir = layout(scope, opts)[bucket === 'rolled_back' ? 'rolledBack' : bucket]
  if (!exists(dir)) return []
  const proposals = []
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const file = path.join(dir, name)
    try {
      const parsed = readJson(file)
      if (parsed) proposals.push(parsed)
    } catch (err) {
      if (typeof opts.onError === 'function') opts.onError({ file, bucket, message: err.message })
    }
  }
  return proposals
}

/**
 * How many proposals were written at or after a moment, whichever bucket they
 * ended in — and how many could not be placed.
 *
 * `reflect --done` records `produced` as the batch's own count, and `report`
 * shows it beside a batch that is still open: the question is whether the loop
 * turned observations into a decision, not whether a human accepted it. One
 * definition, because two would answer "this batch produced nothing"
 * differently the day one of them changed. `null` when the moment is unknown —
 * an unparseable `created` is not "none". A proposal whose `ts` cannot be read
 * is counted in `unknown` rather than in either: "written before the batch
 * opened" and "written after it" are different answers, and a file that cannot
 * say which must not be given one silently. The timestamp is read the way
 * `reflect --done` has always read it, so this helper changes no count it
 * used to make.
 */
export function proposalsSince(proposals, openedAt) {
  if (!Number.isFinite(openedAt)) return null
  let produced = 0
  let unknown = 0
  for (const proposal of proposals) {
    const when = Date.parse(proposal?.ts ?? '')
    if (!Number.isFinite(when)) unknown += 1
    else if (when >= openedAt) produced += 1
  }
  return { produced, unknown }
}

/**
 * The bucket timestamp, stamped by the mover rather than by each caller.
 *
 * `appliedAt` was recorded at the one accept site; `rolledBackAt` and
 * `rejectedAt` were not recorded anywhere, so "when was this decided" was only
 * answerable from the ledger — and `proposal show` could print nothing for it.
 * Seven call sites move a proposal to `rejected`; a timestamp that has to be
 * remembered at each of them will be forgotten at the eighth.
 */
function decidedAt(to, extra) {
  if (to === 'merged' && !extra.appliedAt) return { appliedAt: nowIso() }
  if (to === 'rejected' && !extra.rejectedAt) return { rejectedAt: nowIso() }
  if (to === 'rolled_back' && !extra.rolledBackAt) return { rolledBackAt: nowIso() }
  return {}
}

/**
 * The refusal code, stamped where the decision is made rather than at each site.
 *
 * Nine call sites move a proposal to `rejected/` (and a tenth is a human running
 * `proposal reject`). A field every caller has to remember is a field the tenth
 * caller forgets, which is the same argument `decidedAt` above is written from.
 * Derivation lives in `refusal.mjs` so a reader of an old proposal, which has no
 * stamp, gets the identical answer.
 */
function refusalStamp(to, extra) {
  if (to !== 'rejected') return {}
  const source = extra.reasonSource === 'human' ? 'human' : 'kernel'
  const { code, category } = refusalOf(extra.reason, { source })
  return {
    ...(extra.reasonCode ? {} : { reasonCode: code }),
    ...(extra.reasonCategory ? {} : { reasonCategory: category }),
    ...(extra.reasonSource ? {} : { reasonSource: source }),
  }
}

/**
 * Move a proposal between buckets. The destination is written before the
 * source is unlinked, so a crash can leave the id in both buckets; that is
 * recoverable (the duplicate is visible) whereas unlinking first would lose
 * the proposal. `propose` and `proposal accept` refuse an id that already sits
 * in a settled bucket, which is what stops the duplicate from applying twice.
 */
export function moveProposal(scope, id, from, to, extra = {}, opts = {}) {
  assertProposalId(id)
  extra = { ...decidedAt(to, extra), ...refusalStamp(to, extra), ...extra }
  const paths = layout(scope, opts)
  const fromDir = paths[from === 'rolled_back' ? 'rolledBack' : from]
  const toDir = paths[to === 'rolled_back' ? 'rolledBack' : to]
  const src = path.join(fromDir, `${id}.json`)
  if (!exists(src)) return null
  const proposal = { ...readJson(src), ...extra, status: extra.status ?? to }
  writeJson(path.join(toDir, `${id}.json`), proposal, writeMode(scope))
  fs.unlinkSync(src)
  appendJsonl(paths.ledger, {
    ts: nowIso(),
    scope,
    event: `proposal:${to}`,
    id,
    reason: extra.reason ?? null,
  }, writeMode(scope))
  return proposal
}
