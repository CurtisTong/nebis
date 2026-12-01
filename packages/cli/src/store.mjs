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
  today,
  writeJson,
  writeText,
} from './util.mjs'
import { scopeRoot } from './scope.mjs'

/**
 * The store is plain files. No database, no daemon, no network.
 * Anything that the kernel cannot reconstruct from these files is not state.
 */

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
    replayTasks: path.join(root, 'replay', 'tasks'),
    replayRuns: path.join(root, 'replay', 'runs'),
    adapters: path.join(root, 'adapters'),
    reports: path.join(root, 'reports'),
    versions: path.join(root, 'versions'),
  }
}

export function initScope(scope, opts = {}) {
  const paths = layout(scope, opts)
  if (exists(paths.root) && scope !== 'builtin') {
    return { created: false, root: paths.root }
  }
  for (const dir of [
    paths.root,
    paths.skills,
    paths.queue,
    paths.pending,
    paths.merged,
    paths.rejected,
    paths.rolledBack,
    paths.replayTasks,
    paths.replayRuns,
    paths.adapters,
    paths.reports,
    paths.versions,
  ]) {
    ensureDir(dir)
  }
  if (!exists(paths.ledger)) writeText(paths.ledger, '')
  if (!exists(paths.memory)) writeText(paths.memory, '')
  return { created: true, root: paths.root }
}

/* ---------------------------------------------------------------- memory */

export function appendMemory(scope, entry, opts = {}) {
  const paths = layout(scope, opts)
  const record = {
    id: entry.id ?? `m-${Date.now().toString(36)}`,
    ts: entry.ts ?? nowIso(),
    scope,
    kind: entry.kind ?? 'fact',
    claim: entry.claim,
    project: entry.project ?? null,
    evidence: entry.evidence ?? [],
    status: entry.status ?? 'proposed',
    ...entry,
  }
  appendJsonl(paths.memory, record)
  return record
}

export function readMemory(scope, opts = {}) {
  return readJsonl(layout(scope, opts).memory)
}

/* ---------------------------------------------------------------- skills */

export function skillDir(scope, name, opts = {}) {
  return path.join(layout(scope, opts).skills, name)
}

export function readSkill(scope, name, opts = {}) {
  const file = path.join(skillDir(scope, name, opts), 'SKILL.md')
  if (!exists(file)) return null
  const text = fs.readFileSync(file, 'utf8')
  return { name, file, text, hash: sha256(text) }
}

export function listSkills(scope, opts = {}) {
  const dir = layout(scope, opts).skills
  if (!exists(dir)) return []
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && exists(path.join(dir, d.name, 'SKILL.md')))
    .map((d) => d.name)
    .sort()
}

/**
 * Every write is hash-fenced and leaves a version behind, so a bad proposal
 * is always one command away from being undone.
 */
export function writeSkill(scope, name, text, { reason = 'update' } = {}, opts = {}) {
  const paths = layout(scope, opts)
  const dir = skillDir(scope, name, opts)
  const file = path.join(dir, 'SKILL.md')
  ensureDir(dir)

  const before = exists(file) ? fs.readFileSync(file, 'utf8') : null
  if (before !== null) {
    const versionDir = path.join(paths.versions, name)
    ensureDir(versionDir)
    writeText(path.join(versionDir, `${sha256(before).slice(0, 12)}.md`), before)
  }
  writeText(file, text)

  const record = {
    ts: nowIso(),
    scope,
    skill: name,
    reason,
    before: before === null ? null : sha256(before).slice(0, 12),
    after: sha256(text).slice(0, 12),
  }
  appendJsonl(paths.ledger, record)
  return record
}

export function skillVersions(scope, name, opts = {}) {
  const dir = path.join(layout(scope, opts).versions, name)
  if (!exists(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => ({ hash: f.replace(/\.md$/, ''), file: path.join(dir, f) }))
    .sort()
}

/* ---------------------------------------------------------------- queue */

export function appendQueue(scope, record, opts = {}) {
  const paths = layout(scope, opts)
  return appendJsonl(path.join(paths.queue, `${today()}.jsonl`), record)
}

export function readQueue(scope, date = today(), opts = {}) {
  return readJsonl(path.join(layout(scope, opts).queue, `${date}.jsonl`))
}

export function bumpCounter(scope, opts = {}) {
  const paths = layout(scope, opts)
  const current = readJson(paths.counter, { n: 0, since: nowIso() })
  current.n = (current.n ?? 0) + 1
  current.updated = nowIso()
  writeJson(paths.counter, current)
  return current
}

export function readCounter(scope, opts = {}) {
  return readJson(layout(scope, opts).counter, { n: 0 })
}

export function resetCounter(scope, opts = {}) {
  const paths = layout(scope, opts)
  const next = { n: 0, since: nowIso(), updated: nowIso() }
  writeJson(paths.counter, next)
  return next
}

/* ------------------------------------------------------------ proposals */

export function writeProposal(scope, proposal, opts = {}) {
  const paths = layout(scope, opts)
  const p = { ...proposal, status: proposal.status ?? 'proposed' }
  writeJson(path.join(paths.pending, `${p.id}.json`), p)
  appendJsonl(paths.ledger, {
    ts: nowIso(),
    scope,
    event: 'proposal',
    id: p.id,
    risk: p.risk,
    scopeOfChange: p.changeScope,
  })
  return p
}

export function listProposals(scope, bucket = 'pending', opts = {}) {
  const dir = layout(scope, opts)[bucket === 'rolled_back' ? 'rolledBack' : bucket]
  if (!exists(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(dir, f)))
    .filter(Boolean)
}

export function moveProposal(scope, id, from, to, extra = {}, opts = {}) {
  const paths = layout(scope, opts)
  const fromDir = paths[from === 'rolled_back' ? 'rolledBack' : from]
  const toDir = paths[to === 'rolled_back' ? 'rolledBack' : to]
  const src = path.join(fromDir, `${id}.json`)
  if (!exists(src)) return null
  const proposal = { ...readJson(src), ...extra, status: extra.status ?? to }
  writeJson(path.join(toDir, `${id}.json`), proposal)
  fs.unlinkSync(src)
  appendJsonl(paths.ledger, {
    ts: nowIso(),
    scope,
    event: `proposal:${to}`,
    id,
    reason: extra.reason ?? null,
  })
  return proposal
}
