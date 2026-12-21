import { die, out, resolvedScope } from './cli-core.mjs'
import { detectConflicts } from './conflicts.mjs'
import { INDEX_SKILL, MEMORY_SKILL } from './export.mjs'
import { versionedId } from './exposure-key.mjs'
import { memoryHistory, governMemory } from './govern-memory.mjs'
import { policyHistory, governPolicy } from './govern-policy.mjs'
import { governSkill } from './govern-skill.mjs'
import { isFixture, lifecycleOf } from './lifecycle.mjs'
import { findProjectRoot } from './scope.mjs'
import { buildSkillAudit } from './skill-audit.mjs'
import { memoryHash, readMemory, readSkill } from './store.mjs'

const policyActions = ['pause', 'demote', 'resume']
const priority = ['negative', 'conflict', 'expired', 'duplicate', 'stale', 'uncertain']
const validId = (id) => typeof id === 'string' && versionedId.test(id) &&
  ![INDEX_SKILL, MEMORY_SKILL].includes(id.split(':')[1].split('@')[0])

// 同一精确版本、明确采用、人工否定和不同会话同时成立，才建议人工检查负面证据。
function negativeEvidence(tasks, groups, scope) {
  const sessions = new Map()
  for (const task of tasks) {
    const group = groups.get(task.id)
    if (task.accepted !== false || !group?.source || !group.session || task.adoptedIds.length !== 1) continue
    const [id] = task.adoptedIds
    if ((task.knowledgeSources?.[id] ?? scope) !== scope || !task.feedback.some((row) =>
      row.knowledgeId === id && row.status === 'rejected' && row.source === 'manual')) continue
    if (!sessions.has(id)) sessions.set(id, new Map())
    const byHost = sessions.get(id)
    const key = JSON.stringify([group.project, task.tool, group.source])
    if (!byHost.has(key)) byHost.set(key, { tool: task.tool, sessions: new Set() })
    byHost.get(key).sessions.add(group.session)
  }
  return sessions
}

export function governanceReview(scope, cwd, { current, versions, tasks, groups, warnings, now, days }) {
  const project = findProjectRoot(cwd)
  const documents = []
  const items = []
  const names = new Map()
  const duplicates = new Map()
  const negative = negativeEvidence(tasks, groups, scope)
  const add = (kind, ids, action, evidence = null) => {
    if (ids.length && ids.every((id) => validId(id) && current.has(id))) items.push({ kind, ids, action, evidence })
  }
  for (const [id, entry] of current) {
    if (!validId(id) || (scope === 'user' && entry.memory?.project && entry.memory.project !== project)) continue
    const [kind, name] = id.split('@')[0].split(':')
    names.set(`${kind}:${name}`, id)
    if (entry.state === 'expired') {
      add('expired', [id], 'archive')
      continue
    }
    const text = entry.memory?.claim ?? readSkill(scope, name, { cwd })?.text
    if (!text) continue
    documents.push({ id: name, kind, text, scope })
    if (!entry.memory) continue
    const key = JSON.stringify([entry.memory.project, entry.memory.kind, text.trim().replace(/\s+/gu, ' ')])
    const previous = duplicates.get(key)
    if (previous) add('duplicate', [previous, id], 'merge')
    else duplicates.set(key, id)
  }
  const conflicts = detectConflicts(documents)
  for (const conflict of conflicts) {
    const ids = [...new Set(conflict.sources.map((s) => names.get(`${s.kind}:${s.id}`)))]
    add('conflict', ids, 'revise', { reason: conflict.reason })
  }
  const audit = buildSkillAudit(scope, cwd, { now, days, mode: 'overlap' })
  for (const warning of audit.warnings) warnings.add(warning)
  for (const item of audit.overlaps) {
    const ids = item.skills.map((key) => names.get(`skill:${key.slice(scope.length + 1)}`))
    add('duplicate', ids, item.reason === 'duplicate-description' ? 'merge' : 'revise', { reason: item.reason })
  }
  for (const version of versions) {
    const id = version.knowledgeId
    if (names.get(id.split('@')[0]) !== id || version.state !== 'active') continue
    const observed = [...(negative.get(id)?.values() ?? [])].filter((e) => e.sessions.size >= 2)
    for (const { tool, sessions } of observed) {
      const action = sessions.size >= 5 && id.startsWith('memory:') ? 'archive' : sessions.size >= 3 ? 'pause' : 'demote'
      add('negative', [id], action, { tool, sessions: sessions.size })
    }
    if (observed.length) continue
    if (version.staleReasons.length) add('stale', [id], 'inspect')
    else if (!version.tasks.acceptance.known || !version.adoption?.adopted) add('uncertain', [id], 'inspect')
  }
  items.sort((a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind) ||
    (b.evidence?.sessions ?? 0) - (a.evidence?.sessions ?? 0) || a.ids.join().localeCompare(b.ids.join()))
  let history = []
  let policies = []
  try {
    history = memoryHistory(scope, cwd).map(({ id, action, at, canRestore }) => ({ id, action, at, canRestore }))
    policies = policyHistory(scope, cwd).map(({ id, action, at }) => ({ id, action, at }))
  } catch { warnings.add('Cannot verify governance history.') }
  return { first: items[0] ?? null, items, history, policies }
}

function inspect(scope, cwd, ids) {
  const project = findProjectRoot(cwd)
  const entries = readMemory(scope, { cwd, onError: () => { throw new Error('Invalid memory') } })
  const sources = ids.map((id) => {
    const [key, version] = id.split('@')
    const [kind, name] = key.split(':')
    if (kind === 'skill') {
      const skill = readSkill(scope, name, { cwd })
      if (skill?.hash.slice(0, 12) === version) return { id, text: skill.text }
    } else {
      const found = entries.filter((entry) => entry?.id === name && !isFixture(entry) && (!entry.scope || entry.scope === scope) &&
        ['active', 'expired'].includes(lifecycleOf(entry)) && (scope !== 'user' || !entry.project || entry.project === project))
      if (found.length === 1 && memoryHash(found[0]) === version) return { id, text: found[0].claim }
    }
    throw new Error('Version unavailable')
  })
  return { scope, sources, written: false }
}

export async function cmdGovern(flags, args, cwd, readStdin) {
  if (args.length !== 1 || !['inspect', 'govern'].includes(args[0]) || (flags.write && args[0] === 'inspect') ||
      Object.entries(flags).some(([key, value]) => value !== false && value !== undefined && !['json', 'scope', 'write'].includes(key))) {
    die('Use knowledge inspect or knowledge govern with JSON on stdin.', 2)
  }
  const scope = resolvedScope(flags, cwd)
  let result
  try {
    const input = JSON.parse(await readStdin({ maxBytes: 256 * 1024 }))
    const { ids, action } = input
    if (!Array.isArray(ids) || !ids.length || ids.length > 2 || new Set(ids).size !== ids.length || !ids.every(validId)) throw new Error()
    if (args[0] === 'inspect') {
      if (Object.keys(input).length !== 1) throw new Error()
      result = inspect(scope, cwd, ids)
    } else {
      if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 300 ||
          Object.keys(input).some((key) => !['action', 'ids', 'reason', 'text', 'reviewToken'].includes(key)) ||
          (flags.write && !/^[a-f0-9]{64}$/.test(input.reviewToken))) throw new Error()
      const handler = policyActions.includes(action) ? governPolicy : ids[0].startsWith('skill:') ? governSkill : governMemory
      result = handler(scope, cwd, input, { write: !!flags.write })
    }
  } catch { die('Cannot verify versions, scope, review or local history. Refresh knowledge before retrying.', 3) }
  out(result, flags.json, JSON.stringify(result, null, 2))
}
