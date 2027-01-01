/**
 * `skills`, `versions` and `promote` command implementations.
 *
 * Skill listing, stored version history and cross-project promotion.
 *
 * Extracted from cli.mjs (batch 7b) without behaviour changes.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { INDEX_SKILL, tierOf } from './export.js'
import { dayOf, lifecycleOf } from './lifecycle.js'
import { discoverProjectRoot, shouldPromote } from './scope.js'
import { readQuarantinedSkills } from './skill-quarantine.js'
import { admittedTeamSkills } from './skill-trust.js'
import { teamForConfig } from './team.js'
import { ValidationError, assertSkillName, assertVersionHash } from './validate.js'
import { StoreRecoveryError, acquireStoreLock, appendLedger, appendMemory, assertLedgerWritable, assertNoPendingStoreTx, initScope, layout, listSkills, foreignVersionFiles, readMemory, readSkill, showVersion, restoreSkill, skillVersions, withStoreLock } from './store.js'
import { nowIso, oneLine, readJsonl } from './util.js'
import { die, loadConfig, out, resolvedScope } from './cli-core.js'
import type { SkillVersion, SkillVersionEntry } from './store.js'
import type { MemoryRecord } from './store.js'
import type { CliFlags } from './types.js'

interface SkillScopeRow {
  scope: string
  skills: string[]
  tiers: Record<string, string>
  notes?: Record<string, { shadows: string[] } | { shadowedBy: string }>
}

interface PromotionEntry extends MemoryRecord {
  project: string
}

interface PromotionGroup {
  key: string
  claim: string
  kind: string
  entries: PromotionEntry[]
}

interface PromotionSource {
  project: string
  evidenceCount: number
  verificationTier: string
  decayStatus: string
  validUntil?: string
}

interface Promotion {
  claim: string
  kind: string
  projects: string[]
  evidence: unknown[]
  readiness: string
  blockers: string[]
  sources: PromotionSource[]
  evidenceCount: number
  verificationTier: string
  decayStatus: string
  tags?: string[]
  validFrom?: string
  validUntil?: string
}

interface PromotionSkip {
  claim: string
  reason: string
  hint?: string
}

export function cmdSkills(flags: CliFlags, cwd: string) {
  // Knowledge precedence: project > team > personal (the user store) > builtin.
  // The team level exists only when a source is configured, so a machine that
  // has none lists exactly what it did before.
  const config = loadConfig(cwd)
  const team = teamForConfig(config, { cwd })
  // POLICY-002: list only the skills the shared diagnosis admits. Denied,
  // revoked, static-blocked and mandatory-denied skills are visible in
  // `doctor --skills` (the diagnostic report), not in the loadable skill list.
  const teamView = team.configured ? admittedTeamSkills(config, { cwd }) : null
  const teamSkills = teamView?.admitted ?? []
  const quarantinedProject = readQuarantinedSkills('project', { cwd })
  const quarantinedUser = readQuarantinedSkills('user', { cwd })
  const quarantinedByScope: Record<string, Record<string, unknown>> = {
    project: quarantinedProject,
    user: quarantinedUser,
  }
  const quarantinedTeamNames = new Set([
    ...Object.keys(quarantinedProject),
    ...Object.keys(quarantinedUser),
  ])
  const order = ['project', 'team', 'user', 'builtin'].filter(
    (scope) => scope !== 'team' || team.configured,
  )
  const rows: SkillScopeRow[] = order.map((scope) => ({
    scope,
    skills:
      scope === 'team'
        ? teamSkills.map((skill) => skill.name).filter((name) => !quarantinedTeamNames.has(name))
        : listSkills(scope, { cwd }).filter(
            (name) => !(scope === 'project' || scope === 'user') || !quarantinedByScope[scope][name],
          ),
    tiers: {},
  }))
  // How each skill is loaded: `core` is linked into the tool directory, `domain`
  // and `case` wait behind the generated `nebis-index`. A human editing a skill
  // needs to know which of the two it is.
  for (const row of rows) {
    for (const name of row.skills) {
      if (row.scope === 'team') {
        // A team skill's tier is its own file's; read it from the source.
        const skill = teamSkills.find((item) => item.name === name)
        row.tiers[name] = skill ? tierOf(skill.text) : 'core'
        continue
      }
      const skill = readSkill(row.scope, name, { cwd })
      row.tiers[name] = skill ? tierOf(skill.text) : 'core'
    }
  }
  // A name can exist in several scopes, and only the most specific copy is
  // loaded. Listing it twice without saying so invites editing a file that never
  // runs, which is the mistake this list exists to prevent.
  const specificity = (scope: string) => order.indexOf(scope)
  const lines: string[] = []
  for (const row of rows) {
    if (row.skills.length === 0) {
      lines.push(`${row.scope.padEnd(8)} (none)`)
      continue
    }
    for (const name of row.skills) {
      const owners = rows.filter((other) => other.skills.includes(name)).map((other) => other.scope)
      const winner = owners.slice().sort((a, b) => specificity(a) - specificity(b))[0]
      const note =
        owners.length < 2
          ? ''
          : winner === row.scope
            ? `  (shadows ${owners.filter((scope) => scope !== row.scope).join(', ')})`
            : `  (shadowed by ${winner} — this copy is not loaded)`
      // The tier is what decides whether the skill costs context on every turn,
      // so it belongs in the listing rather than only in the file.
      const tier = row.tiers[name]
      const tierNote = tier === 'core' ? '' : `  [${tier}: not linked, see ${INDEX_SKILL}]`
      lines.push(`${row.scope.padEnd(8)} ${name}${note}${tierNote}`)
      // Keep the JSON close to the text: same facts, same words.
      const notes = row.notes ?? (row.notes = {})
      notes[name] = winner === row.scope ? { shadows: owners.filter((scope) => scope !== row.scope) } : { shadowedBy: winner }
    }
  }
  out(rows, flags.json, lines.join('\n'))
}

export function cmdVersions(flags: CliFlags, args: string[], cwd: string) {
  const scope = resolvedScope(flags, cwd)
  const name = args[0]
  if (!name) die('versions requires a skill name', 2)

  if (flags.show) {
    // Read-only: the escape hatch for a version `--restore` refuses.
    let shown: SkillVersion | null
    try {
      shown = showVersion(scope, name, flags.show, { cwd })
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 2)
      throw err
    }
    if (!shown) die(`no version ${flags.show} for ${name}`, 2)
    out(
      { hash: shown.hash, file: shown.file, bytes: shown.bytes, restorable: shown.restorable, problems: shown.problems, text: shown.text },
      flags.json,
      [
        ...(shown.restorable ? [] : [`note — --restore would refuse this version:`, ...shown.problems.map((p) => `  ${p}`), '']),
        shown.text.replace(/\n$/, ''),
      ].join('\n'),
    )
    return
  }

  if (flags.restore) {
    // A malformed hash is a bad invocation, not a rule refusal — the same value
    // gives 2 on `--show`, and `--restore zzzz` used to give 3 because every
    // `ValidationError` from `restoreSkill` was mapped to a refusal. Validate the
    // *format* here so the catch below only sees unusable content.
    try {
      assertVersionHash(flags.restore)
      assertSkillName(name)
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 2)
      throw err
    }
    const release = acquireStoreLock(scope, { cwd })
    try {
    let restored: ReturnType<typeof restoreSkill>
    try {
      assertNoPendingStoreTx(scope, { cwd })
      restored = restoreSkill(scope, name, flags.restore, { reason: 'manual' }, { cwd })
    } catch (err) {
      // The *file* is unusable, not the invocation: a version that is too large,
      // not UTF-8, or whose frontmatter names another skill is a rule refusal
      // (3), not a usage error (2). `no version …` below stays 2 — there the id
      // asked for does not exist.
      if (err instanceof ValidationError || err instanceof StoreRecoveryError) die(err.message, 3)
      throw err
    }
    if (!restored) die(`no version ${flags.restore} for ${name}`, 2)
    out(restored, flags.json, `${name} restored from ${flags.restore}`)
    return
    } finally {
      release()
    }
  }

  let rows: SkillVersionEntry[]
  try {
    rows = skillVersions(scope, name, { cwd })
  } catch (err) {
    if (err instanceof ValidationError) die(err.message, 2)
    throw err
  }
  if (rows.length === 0) {
    // A skill can live in another scope. Saying "no versions" while `nebis
    // skills` lists it sends the reader looking for a file that was never
    // there instead of the scope flag that would find it.
    const elsewhere = ['project', 'user', 'builtin']
      .filter((other) => other !== scope)
      .map((other) => ({ scope: other, versions: skillVersions(other, name, { cwd }) }))
      .filter((entry) => entry.versions.length > 0 || readSkill(entry.scope, name, { cwd }))
    if (elsewhere.length > 0) {
      const where = elsewhere.map((entry) => entry.scope).join(', ')
      die(`${name} has no versions in ${scope} scope; it lives in ${where} — re-run with --scope ${elsewhere[0].scope}`, 2)
    }
  }
  // A file in this directory that this kernel did not write is not a version, but
  // hiding it makes the directory look empty when it is not.
  const foreign = foreignVersionFiles(scope, name, { cwd })
  const text = [
    ...(rows.length > 0 ? rows.map((r) => `${r.hash}  ${oneLine(r.file)}`) : [`no stored versions for ${name}`]),
    ...(foreign.length > 0
      ? ['', `note — ${foreign.length} file(s) here are not versions nebis wrote (not restorable):`, ...foreign.map((file) => `  ${oneLine(file)}`)]
      : []),
  ].join('\n')
  out(
    { versions: rows, foreign },
    flags.json,
    text,
  )
}

export function cmdPromote(flags: CliFlags, cwd: string) {
  const home = os.homedir()
  const currentRoot = (() => {
    const root = discoverProjectRoot(cwd, { home })
    return fs.existsSync(path.join(root, '.nebis', 'memory.jsonl')) ? root : null
  })()

  const roots: string[] = []
  if (flags.projects) {
    for (const value of flags.projects.split(',')) {
      if (value.trim()) roots.push(path.resolve(cwd, value.trim()))
    }
  }
  if (currentRoot) roots.push(currentRoot)
  // Canonicalise before de-duplicating. `/tmp/x` and `/private/tmp/x` are one
  // project on macOS, and counting them as two satisfied the "seen in two
  // projects" rule with a single store.
  const uniqueRoots = [
    ...new Set(
      roots.map((root) => {
        try {
          return fs.realpathSync(root)
        } catch {
          return root
        }
      }),
    ),
  ]
  // `--projects /nope/a,/nope/b` satisfied "at least two roots" with two paths
  // that are not stores: both were skipped below, the implicit cwd store was the
  // only real input, and the command planned an empty promotion and exited 0. A
  // named root that is not a nebis project is a typo worth refusing.
  const named = flags.projects
    ? flags.projects
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
        .map((value) => path.resolve(cwd, value))
    : []
  const notStores = named.filter((root) => !fs.existsSync(path.join(root, '.nebis')))
  if (notStores.length > 0) {
    die(
      `not a nebis project (no .nebis directory): ${notStores.join(', ')} — ` +
        'pass roots that have been initialised, or run inside one of them',
      2,
    )
  }
  if (uniqueRoots.length < 2) {
    die('promote needs at least two project roots (--projects a,b, or run inside one of them)', 2)
  }

  const claimKey = (text: unknown) => String(text ?? '').trim().normalize('NFKC').replace(/\s+/gu, ' ').replace(/[。.!?]+$/u, '').toLowerCase()
  const expiredCopies = new Map<string, Array<{ project: string; entry: MemoryRecord }>>()
  const today = new Date().toISOString().slice(0, 10)

  const groups = new Map<string, PromotionGroup>()
  for (const root of uniqueRoots) {
    const file = path.join(root, '.nebis', 'memory.jsonl')
    if (!fs.existsSync(file)) continue
    let rows: MemoryRecord[]
    try {
      rows = readJsonl<MemoryRecord>(file)
    } catch (err) {
      // Promotion writes a conclusion derived from these stores, so a store it
      // cannot read is a refusal, not an input to skip: promoting on partial
      // evidence is exactly the "seen in two projects" claim being faked.
      die(
        `cannot promote: ${file} has unreadable rows (${(err as Error).message}). ` +
          'Fix or restore that store first — promoting from what parses would decide on partial evidence',
        3,
      )
    }
    for (const entry of rows) {
      if (!entry || entry.status !== 'merged') continue
      if (typeof entry.claim !== 'string' || entry.claim.trim() === '') continue
      const claim = entry.claim.trim()
      const key = claimKey(claim)
      const lifecycle = lifecycleOf(entry)
      if (lifecycle === 'expired') {
        if (!expiredCopies.has(key)) expiredCopies.set(key, [])
        expiredCopies.get(key)!.push({ project: root, entry })
        continue
      }
      // Only what still applies is evidence for a wider rule. An expired claim
      // seen in two repositories is still an expired claim.
      if (lifecycle !== 'active') continue
      if (!groups.has(key)) groups.set(key, { key, claim, kind: entry.kind ?? 'fact', entries: [] })
      groups.get(key)!.entries.push({ ...entry, project: root })
    }
  }

  const userMemory = readMemory('user', { cwd, home }).filter((entry) => entry)
  const userClaims = new Set(
    userMemory.filter((entry) => entry.status === 'merged').map((entry) => String(entry.claim ?? '').trim()),
  )
  // A claim a human rolled back must stay rolled back. Treating only `merged`
  // as "already handled" meant the next promote run resurrected exactly what
  // `audit --rollback` had just removed, which makes the rollback pointless.
  const decided = new Map<string, string | undefined>()
  for (const entry of userMemory) {
    const claim = String(entry.claim ?? '').trim()
    if (!claim || entry.status === 'merged') continue
    if (!decided.has(claim)) decided.set(claim, entry.status)
  }
  const evidenceKeys = (entries: MemoryRecord[]) => {
    const keys = new Set<string>()
    for (const entry of entries) {
      for (const item of (Array.isArray(entry?.evidence) ? entry.evidence : []) as Array<{
        session?: unknown
        step?: unknown
        signal?: unknown
      } | null | undefined>) {
        if (item && typeof item === 'object' && typeof item.session === 'string') {
          keys.add(JSON.stringify([item.session, item.step ?? null, item.signal ?? null]))
        }
      }
    }
    return keys.size
  }
  const expiringSoon = (validUntil: unknown) => {
    if (typeof validUntil !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(validUntil)) return false
    const end = Date.parse(`${validUntil}T00:00:00Z`)
    const now = Date.parse(`${today}T00:00:00Z`)
    return Number.isFinite(end) && Number.isFinite(now) && end >= now && end - now <= 7 * 86400000
  }
  const promotions: Promotion[] = []
  const skipped: PromotionSkip[] = []
  for (const group of groups.values()) {
    // A claim held by one project is not promoted, and it used to vanish from the
    // output entirely: `nothing to promote.` for a store that does hold claims
    // reads as "there is nothing to look at" rather than "one project is not
    // enough". Reported as a skip with the counts that decided it.
    const projects = [...new Set(group.entries.map((entry) => entry.project))]
    const expiredHere = expiredCopies.get(group.key) ?? []
    // SPEC-11 §3.5: read the same candidate rule as §3.2. A claim active in one
    // project and expired in another is still reported (as blocked), not
    // dropped for "only one project"; the expired copy is the whole point.
    if (!shouldPromote(group.entries, 2) && expiredHere.length === 0) {
      skipped.push({
        claim: group.claim,
        reason: `seen-in-${projects.length}-project(s), needs 2`,
      })
      continue
    }
    if (userClaims.has(group.claim)) continue
    const previous = decided.get(group.claim)
    if (previous && !flags.force) {
      // The hint belongs to the record, not just to the sentence: a reader of
      // `--json` gets the same advice the text gives.
      skipped.push({
        claim: group.claim,
        reason: `already-${previous}-in-user-scope`,
        hint: 'use --force to promote again',
      })
      continue
    }
    // A promoted rule inherits the strictest bounds of its sources: the latest
    // start and the earliest end. Losing an expiry on the way up would make a
    // time-boxed project rule permanent everywhere at once.
    const bounds = (field: 'validFrom' | 'validUntil', pick: (values: string[]) => string | undefined) => {
      const values = group.entries.map((entry) => dayOf(entry[field])).filter((value): value is string => Boolean(value))
      return values.length === 0 ? undefined : pick(values)
    }
    const earliest = (values: string[]) => values.slice().sort()[0]
    const latest = (values: string[]) => values.slice().sort().slice(-1)[0]
    const tags = [...new Set(group.entries.flatMap((entry) => (Array.isArray(entry.tags) ? entry.tags : [])))]
    const activeByProject = new Map<string, PromotionEntry[]>()
    for (const entry of group.entries) {
      if (!activeByProject.has(entry.project)) activeByProject.set(entry.project, [])
      activeByProject.get(entry.project)!.push(entry)
    }
    const sources = [...activeByProject.entries()].map(([project, entries]) => {
      const evidenceCount = evidenceKeys(entries)
      const ends = entries.map((entry) => entry.validUntil).filter((value): value is string => typeof value === 'string').sort()
      const validUntil = ends[0] ?? null
      const decayStatus = evidenceCount === 0 || expiringSoon(validUntil) ? 'warning' : 'healthy'
      return {
        project,
        evidenceCount,
        verificationTier: evidenceCount > 0 ? 'T1' : 'T0',
        decayStatus,
        ...(validUntil ? { validUntil } : {}),
      }
    }).sort((a, b) => a.project.localeCompare(b.project))
    const expired = (expiredCopies.get(group.key) ?? []).map(({ project, entry }) => ({
      project,
      evidenceCount: 0,
      verificationTier: 'T0',
      decayStatus: 'expired',
      ...(typeof entry.validUntil === 'string' ? { validUntil: entry.validUntil } : {}),
    }))
    const blockers = expired.length > 0 ? ['expired-in-source'] : []
    const evidenceCount = evidenceKeys(group.entries)
    const verificationTier = evidenceCount > 0 ? 'T1' : 'T0'
    const decayStatus = expired.length > 0 ? 'expired'
      : sources.some((source) => source.decayStatus !== 'healthy') ? 'warning' : 'healthy'
    const readiness = blockers.length > 0 ? 'blocked'
      : projects.length >= 2 && sources.every((source) => source.decayStatus === 'healthy') && verificationTier !== 'T0'
        ? 'ready' : 'needs-review'
    const promotion = {
      claim: group.claim,
      kind: group.kind,
      projects,
      evidence: group.entries.flatMap((entry) => entry.evidence ?? []).slice(0, 10),
      readiness,
      blockers,
      sources: [...sources, ...expired].sort((a, b) => a.project.localeCompare(b.project)),
      evidenceCount,
      verificationTier,
      decayStatus,
      ...(tags.length > 0 ? { tags } : {}),
      ...(bounds('validFrom', latest) === undefined ? {} : { validFrom: bounds('validFrom', latest) }),
      ...(bounds('validUntil', earliest) === undefined ? {} : { validUntil: bounds('validUntil', earliest) }),
    }
    promotions.push(promotion)
    if (readiness === 'blocked') {
      skipped.push({ claim: group.claim, reason: 'blocked-by-expired-source' })
    }
  }

  // Two sessions may promote at once. Re-check the user store inside the lock:
  // the `userClaims` snapshot above was taken before the write.
  if (flags.write && promotions.some((promotion) => promotion.readiness !== 'blocked')) {
    initScope('user', { cwd, home })
    try {
      withStoreLock(
        'user',
        () => {
          assertNoPendingStoreTx('user', { cwd, home })
          assertLedgerWritable('user', { cwd, home })
          const memoryFile = layout('user', { cwd, home }).memory
          const written = new Set(
            readMemory('user', { cwd, home })
              .filter((entry) => entry && entry.status === 'merged')
              .map((entry) => String(entry.claim ?? '').trim()),
          )
          for (const promotion of promotions) {
            if (promotion.readiness === 'blocked') continue
            if (written.has(promotion.claim)) continue
            written.add(promotion.claim)
            assertLedgerWritable('user', { cwd, home })
            const existedBefore = fs.existsSync(memoryFile)
            const prevSize = existedBefore ? fs.statSync(memoryFile).size : 0
            const entry = appendMemory(
              'user',
              {
                claim: promotion.claim,
                kind: promotion.kind,
                evidence: promotion.evidence,
                status: 'merged',
                project: null,
                promotedFrom: promotion.projects,
                ...(promotion.tags === undefined ? {} : { tags: promotion.tags }),
                ...(promotion.validFrom === undefined ? {} : { validFrom: promotion.validFrom }),
                ...(promotion.validUntil === undefined ? {} : { validUntil: promotion.validUntil }),
              },
              { cwd, home },
            )
            // The memory row records what was learned; the ledger records that a
            // human action happened. `promote` was the only write path that left
            // nothing in the audit trail, so "when was this promoted, and from
            // where" was only recoverable from a file mtime.
            try {
              appendLedger('user', {
                ts: nowIso(),
                scope: 'user',
                event: 'memory:promote',
                id: entry?.id ?? null,
                claim: promotion.claim,
                projects: promotion.projects,
              }, { cwd, home })
            } catch (ledgerErr) {
              // Compensate: do not leave an un-ledgered promoted memory row behind.
              try {
                if (existedBefore) fs.truncateSync(memoryFile, prevSize)
                else fs.rmSync(memoryFile, { force: true })
              } catch { /* best-effort rollback */ }
              throw ledgerErr
            }
          }
        },
        { cwd, home },
      )
    } catch (err) {
      if (err instanceof StoreRecoveryError) die(err.message, 3)
      throw err
    }
  }

  const promotableCount = promotions.filter((p) => p.readiness !== 'blocked').length
  const text = [
    flags.write ? 'promotion (files written)' : 'promotion plan (dry run — add --write to apply)',
    `roots: ${uniqueRoots.join(', ')}`,
    '',
    ...promotions.map((p) => `  ${oneLine(p.claim)}\n    from ${p.projects.join(', ')}  [${p.readiness}${p.blockers.length ? `: ${p.blockers.join(',')}` : ''}]`),
    '',
    promotableCount === 0 ? 'nothing to promote.' : `${promotableCount} claim(s) ${flags.write ? 'promoted' : 'would be promoted'}.`,
  ].join('\n')
  out(
    { dryRun: !flags.write, roots: uniqueRoots, promotions, skipped },
    flags.json,
    [...text.split('\n'), ...(skipped.length > 0
      ? [
          '',
          ...skipped.map(
            (item) => `  skipped ${oneLine(item.claim)}: ${item.reason}${item.hint ? ` (${item.hint})` : ''}`,
          ),
        ]
      : [])].join('\n'),
  )
}
