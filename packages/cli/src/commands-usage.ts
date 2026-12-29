/**
 * `usage` command implementation.
 *
 * Records reads of skills, memory entries and merged proposals, and lists them.
 *
 * Extracted from cli.mjs (batch 7b) without behaviour changes.
 */

import os from 'node:os'
import { ValidationError, assertSkillName } from './validate.js'
import { StoreRecoveryError, acquireStoreLock, appendUsage, assertNoPendingStoreTx, listProposals, memoryHash, readMemory, readSkill, readUsage } from './store.js'
import { nowIso, oneLine, shortSessionId } from './util.js'
import { EXIT_CODES, die, finish, out, resolveContext } from './cli-core.js'
import { projectDigest } from './exposure-key.js'
import { adoptionItemId } from './feedback-ids.js'
import type { CliFlags } from './types.js'

interface UsageReadRecord {
  ts: string
  scope: string
  kind: string
  name: string
  session: string | null
  version?: string
  projectHash?: string
  tool?: string
  source?: string
  taskHash?: string
  turn?: string
  [key: string]: unknown
}

interface UsageSummaryRow {
  kind: string
  name: string
  count: number
  last: string | null
  itemId: string
  feedbackKind: string
  review: {
    action: string
    command: string
    trace: string
  }
}

interface UnreadableUsage {
  file: string
  message: string
}

function countUnreadableMemory(scope: string, cwd: string): number {
  let broken = 0
  readMemory(scope, { cwd, onError: () => (broken += 1) })
  return broken
}

/**
 * Whether the artifact a merged proposal produced is still the live one.
 *
 * `live`     — nothing has replaced it.
 * `replaced` — a later decision superseded it (a skill edit, a memory amend).
 * `missing`  — it is gone, with nothing recorded that says why.
 *
 * The distinction matters to the audit: a superseded artifact is history, so
 * "nobody read it" is not evidence of anything and a rollback would be a
 * rollback of the change that superseded it. One helper, because skills and
 * memory claims have to answer this the same way.
 */
/**
 * Does this scope hold the item a read names?
 *
 * One predicate for all three kinds, because `usage` (strict), `elsewhereFor`
 * ("it is in user") and `usage --any-scope` (record it where it lives) ask the
 * same question and must not answer it three ways.
 */
function hasItem(kind: string, name: string, scope: string, cwd: string): boolean {
  return kind === 'skill'
    ? readSkill(scope, name, { cwd }) !== null
    : kind === 'memory'
      ? readMemory(scope, { cwd, onError: () => {} }).some(
          (entry) => entry && entry.id === name && entry.status === 'merged',
        )
      : listProposals(scope, 'merged', { cwd }).some((proposal) => proposal?.id === name)
}

/**
 * "Not here" with the scope that has it, or null.
 *
 * `versions` already says `it lives in user — re-run with --scope user`; `usage`
 * said only `no skill uonly`, which sends the reader looking for a missing item
 * instead of a missing flag. The lookup is the same shape for all three kinds.
 */
function elsewhereFor(kind: string, name: string, scope: string, cwd: string): string | null {
  const others = ['project', 'user', 'builtin'].filter((other) => other !== scope)
  for (const other of others) {
    if (hasItem(kind, name, other, cwd)) return other
  }
  return null
}

/**
 * The session a read is attached to, bounded like the id a record stores.
 *
 * A record keeps at most 128 characters (`MAX_SESSION`), so a longer id cannot
 * name one; folding and cutting here keeps a usage row from carrying an id no
 * reader could ever join it to.
 */
function usageSession(flags: CliFlags): string | null {
  if (typeof flags.session !== 'string') return null
  const value = shortSessionId(oneLine(flags.session))
  return value === '' ? null : value
}

/**
 * Record reads of several skills at once, each in whichever store holds it.
 *
 * The DSH plugin calls this once per turn with the skills the host actually
 * loaded. It cannot re-run with a different `--scope` the way a person can, so
 * the scope question is answered here: the store this command resolved first,
 * then the other one. An explicit `--scope` is a constraint rather than a
 * preference, so it disables the fallback.
 *
 * Nothing here is a guess. A name is recorded only where the item exists; a
 * name in neither store is not a nebis item at all (`dsh-doc`, `graphify`…),
 * and is reported as `unknown` instead of being written somewhere it does not
 * belong. A name that fails validation is reported as `invalid` and does not
 * take the valid names down with it — a turn's reads are independent facts.
 */
function usageAnyScope(flags: CliFlags, names: string[], scope: string, cwd: string): void {
  const fallback = flags.scope === undefined ? (scope === 'project' ? 'user' : 'project') : null
  const session = usageSession(flags)
  const invalid: string[] = []
  const unknown: string[] = []
  const groups = new Map<string, string[]>()
  for (const name of names) {
    try {
      assertSkillName(name)
    } catch (err: unknown) {
      if (err instanceof ValidationError) {
        invalid.push(name)
        continue
      }
      throw err
    }
    const target = hasItem('skill', name, scope, cwd)
      ? scope
      : fallback !== null && hasItem('skill', name, fallback, cwd)
        ? fallback
        : null
    if (target === null) {
      unknown.push(name)
      continue
    }
    const list = groups.get(target) ?? []
    list.push(name)
    groups.set(target, list)
  }

  const recorded: UsageReadRecord[] = []
  for (const [target, list] of groups) {
    const release = acquireStoreLock(target, { cwd })
    try {
      try {
        assertNoPendingStoreTx(target, { cwd })
      } catch (err: unknown) {
        if (err instanceof StoreRecoveryError) die(err.message, 3)
        throw err
      }
      for (const name of list) {
        const skill = readSkill(target, name, { cwd })
        if (!skill) { unknown.push(name); continue }
        const record: UsageReadRecord = { ts: nowIso(), scope: target, kind: 'skill', name, session,
          version: skill.hash.slice(0, 12), projectHash: projectDigest(cwd) }
        // 宿主插件每次都带 --tool/--source：没有这两项，读取永远进不了采纳证据，
        // 只能让 Knowledge impact 一直报“缺少版本或宿主证据”。
        if (session && flags.tool) record.tool = oneLine(flags.tool, 64)
        if (session && flags.source) record.source = flags.source
        if (flags.delivery) {
          const [kind, hash] = flags.delivery.split('-')
          record[kind === 'task' ? 'taskHash' : 'turn'] = hash
        }
        appendUsage(target, record, { cwd })
        recorded.push(record)
      }
    } finally {
      release()
    }
  }

  const where = fallback === null ? scope : `${scope} or ${fallback}`
  const payload = { recorded, unknown, invalid }
  finish(
    payload,
    flags.json,
    [
      ...recorded.map((record) => `skill:${record.name} used (${record.scope})`),
      ...unknown.map((name) => `skill:${oneLine(name)} is not a store skill in ${where}; skipped`),
      ...invalid.map((name) => `skill:${oneLine(name)} is not a valid skill name; skipped`),
    ].join('\n'),
    recorded.length === 0
      ? {
          code: EXIT_CODES.FAILURE,
          error: `no skill read was recorded (unknown: ${unknown.length}, invalid: ${invalid.length})`,
        }
      : {},
  )
}

export function cmdUsage(flags: CliFlags, args: string[], cwd: string): void {
  if (flags.delivery !== undefined && (!flags['any-scope'] || !flags.session || args[0] !== 'skill' ||
      !/^(task|turn)-[a-f0-9]{24}$/.test(flags.delivery))) die('Invalid DSH skill delivery reference', 2)
  // 读取来源决定这条记录能不能作为采纳证据。`native-hook` 只能由 `nebis hook` 写，
  // 和 `record` 的同一道门槛：否则人工调用就能把自己冒充成宿主观测。
  if (flags.source !== undefined && !['plugin', 'agent'].includes(flags.source)) {
    die('usage --source is plugin or agent; native-hook is written by `nebis hook`', 2)
  }
  const { scope, config } = resolveContext({ flags, cwd })
  const home = os.homedir()

  if (args.length === 0 || args[0] === 'list') {
    const broken: UnreadableUsage[] = []
    const usage = readUsage(scope, { cwd, home, onError: (err) => broken.push(err) })
    const summary = new Map<string, UsageSummaryRow>()
    for (const record of usage) {
      const key = `${record.kind}:${record.name}`
      const current = summary.get(key) ?? {
        kind: record.kind,
        name: record.name,
        count: 0,
        last: null,
        itemId: adoptionItemId(scope, record.kind, record.name),
        feedbackKind: 'adoption',
        review: {
          action: 'review-adoption',
          command: `nebis knowledge --scope ${scope}`,
          trace: ['skill', 'proposal'].includes(record.kind)
            ? `nebis trace ${record.name} --scope ${scope}`
            : `nebis knowledge --scope ${scope}`,
        },
      }
      current.count += 1
      if (!current.last || record.ts > current.last) current.last = record.ts
      summary.set(key, current)
    }
    const rows = [...summary.values()]
    // `gc` prunes this log by `USAGE_RETENTION_DAYS`, so an empty file is "no
    // usage in the retained window", not "nothing was ever read" — and a count
    // of 3 is three reads in that window, not three ever.
    const usageWindowDays = Number(config.USAGE_RETENTION_DAYS) > 0
      ? Number(config.USAGE_RETENTION_DAYS)
      : 180
    const usageNote = `counts cover the last ${usageWindowDays}d; older records are pruned by gc`
    const lines = rows.length > 0
      ? [...rows.map((row) => `${row.kind}:${row.name}  ${row.count}  ${row.last ?? ''}`), '', usageNote].join('\n')
      : `no usage recorded in the retained window (${usageWindowDays}d)`
    // The JSON says what the warning means, not only which file it is about.
    const unreadable = broken.map((err) => ({ file: err.file, detail: 'has unreadable lines; counts may be incomplete' }))
    out(
      // `retentionDays`, not `windowDays`: in `audit` the same key means the
      // *audit* window (`AUTO_MERGE_ROLLBACK_DAYS`), and two commands answering
      // different questions with one name is a trap for anything reading both.
      // `audit` calls this quantity `usageRetentionDays` because it needs the
      // prefix to tell it from its own window.
      { usage, summary: rows, unreadable, retentionDays: usageWindowDays, note: usageNote },
      flags.json,
      broken.length > 0 ? `${lines}\n\nWARNING — ${oneLine(unreadable[0].file)} ${oneLine(unreadable[0].detail)}` : lines,
    )
    return
  }

  const kind = args[0]
  const names = args.slice(1)
  if (kind === undefined || !['skill', 'memory', 'proposal'].includes(kind)) die(`usage kind must be skill, memory or proposal`, 2)
  if (names.length === 0) die(`usage ${kind} needs a name/id`, 2)

  if (flags['any-scope']) {
    if (kind !== 'skill') die('--any-scope records skill reads; a memory or proposal read names one item in one scope', 2)
    return usageAnyScope(flags, names, scope, cwd)
  }
  if (names.length > 1) die('usage takes one name; pass --any-scope to record several reads at once', 2)
  const name = names[0]

  const release = acquireStoreLock(scope, { cwd })
  try {
    try {
      assertNoPendingStoreTx(scope, { cwd })
    } catch (err: unknown) {
      if (err instanceof StoreRecoveryError) die(err.message, 3)
      throw err
    }
    // Every "not here" names the scope that has it, like `versions` does.
    const missing = (message: string): never => {
      const other = elsewhereFor(kind, name, scope, cwd)
      die(other ? `${message} in ${scope} scope; it is in ${other} — re-run with --scope ${other}` : `${message}`, 2)
    }
    let version: string | undefined
    if (kind === 'skill') {
      // `readSkill` validates the name and throws; unmapped, that reached the
      // crash path — `usage skill ../../x` exited 1 while `usage memory ../../x`
      // exited 2. A malformed name on the command line is a bad invocation.
      try {
        assertSkillName(name)
      } catch (err: unknown) {
        if (err instanceof ValidationError) die(err.message, 2)
        throw err
      }
      const skill = readSkill(scope, name, { cwd })
      if (!skill) {
        missing(`no skill ${name}`)
        return
      }
      version = skill.hash.slice(0, 12)
    }
    if (kind === 'memory') {
      const problems: UnreadableUsage[] = []
      const entries = readMemory(scope, { cwd, onError: (err) => problems.push(err) })
      if (problems.length > 0) {
        // Cannot verify the id, so do not claim it does not exist.
        die(
          `${problems[0].file} could not be read (${problems[0].message}); ` +
            `fix or restore it before recording a read of ${name}`,
          3,
        )
      }
      const memory = entries.find((entry) => entry?.id === name && entry.status === 'merged')
      if (!memory) {
        missing(`no merged memory entry ${name}`)
        return
      }
      version = memoryHash(memory)
    }
    if (kind === 'proposal' && !listProposals(scope, 'merged', { cwd }).some((proposal) => proposal.id === name)) {
      missing(`no merged proposal ${name}`)
    }
    const session = usageSession(flags)
    const record = {
      ts: nowIso(), scope, kind, name, session,
      ...(session ? { projectHash: projectDigest(cwd) } : {}),
      ...(session && flags.tool ? { tool: oneLine(flags.tool, 64) } : {}),
      ...(session && flags.source ? { source: flags.source } : {}),
      ...(version ? { version } : {}),
    }
    appendUsage(scope, record, { cwd })
    out(record, flags.json, `${kind}:${name} used`)
  } finally {
    release()
  }
}
