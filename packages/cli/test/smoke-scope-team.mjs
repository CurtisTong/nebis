#!/usr/bin/env node
/**
 * End-to-end smoke test. Runs the real CLI in a scratch directory.
 * No network, no fixtures on disk beyond what the test writes itself.
 */
import { createHash } from 'node:crypto'
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { correctionCategory, looksLikeCorrection, translateHook } from '../dist/hook.js'
import { getAdapter } from '../dist/adapters.js'
import { JSON_CONTRACT, probePayload } from './json-contract.mjs'
import { DEFAULTS, passesGate, validateBudget } from '../dist/risk.js'
import {
  MAX_CLAIM_CHARS,
  MAX_MEMORY_ENTRIES,
  applyExport,
  generateMemorySkill,
  memorySkillText,
  planExport,
  selectTargets,
  skillTargets,
} from '../dist/export.js'
import { planExport as planExportForRace, applyExport as applyExportForRace } from '../dist/export.js'
import { acquireFileLock, writeJsonAtomic } from '../dist/util.js'
import { applyPlan } from '../dist/wire.js'
import { combinedSigma } from '../dist/replay.js'
import { exitVerdict, intervalOf, standardError, stats, verdictOf } from '../dist/replay.js'
import { confidenceOf, lifecycleOf, lifecycleSummary } from '../dist/lifecycle.js'

import {
  BIN, REPO, sandbox, work, run, runAny, observe, wireQuote, check, checkAsync, runAsync, runAnyAsync, rec, finish,
} from './smoke-harness.mjs'

let verifiedRun = null

/** The body `rt-maven` measures and the first accepted skill installs. */
const MAVEN_BODY =
  '---\nname: maven-jdk8\ndescription: Maven/JDK setup for this repo.\n---\nUse Maven 3.6.3 with JDK 8.\n'
const hash12 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12)

function writeVersionFixture(vdir, body) {
  const bytes = Buffer.from(body)
  const hash = hash12(bytes)
  fs.writeFileSync(path.join(vdir, `${hash}.md`), bytes)
  return hash
}


process.stdout.write(`\nnebis smoke (scope & team) — ${sandbox}\n\n`)

check('a team source can withdraw and deprecate its own skills', () => {
  const dir = path.join(sandbox, 'teamgov')
  const teamDir = path.join(sandbox, 'team-gov-src')
  const mk = (name, description) => {
    const skillDir = path.join(teamDir, 'skills', name)
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nbody\n`)
  }
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  mk('keep', 'the current rule')
  mk('legacy', 'the older rule')
  mk('old', 'a withdrawn rule')
  const manifest = (skills) =>
    fs.writeFileSync(
      path.join(teamDir, 'nebis-team.json'),
      JSON.stringify({ schema: 1, id: 'platform', name: 'Platform Team', version: '2026.12', skills }),
    )
  manifest({
    old: { status: 'revoked', reason: 'replaced by keep' },
    legacy: { status: 'deprecated', reason: 'use keep' },
  })
  const env = { ...process.env, NEBIS_TEAM_DIR: teamDir }

  // A revoked skill is not knowledge any more: it is not offered at all.
  const listed = JSON.parse(run(['skills', '--json'], { cwd: dir, env }).stdout).find((row) => row.scope === 'team')
  if (listed.skills.join(',') !== 'keep,legacy') throw new Error(`team skills=${listed.skills}`)
  const report = JSON.parse(run(['doctor', '--json'], { cwd: dir, env }).stdout)
  if (report.team.revoked.map((item) => item.name).join(',') !== 'old') {
    throw new Error(`revoked=${JSON.stringify(report.team.revoked)}`)
  }
  if (report.team.deprecated.map((item) => item.name).join(',') !== 'legacy') {
    throw new Error(`deprecated=${JSON.stringify(report.team.deprecated)}`)
  }
  const text = run(['doctor'], { cwd: dir, env }).stdout
  if (!/withdrawn skill\(s\)/.test(text)) throw new Error('doctor does not name the withdrawal')
  if (!/marks skill\(s\) deprecated/.test(text)) throw new Error('doctor does not name the deprecation')
  if (report.problems.groups.some((group) => group.key === 'teamKnowledge')) {
    throw new Error('a provider decision was counted as a fault')
  }

  // A link made while the skill was published is removed once it is withdrawn.
  manifest({ legacy: { status: 'deprecated', reason: 'use keep' } })
  run(['export', '--write', '--tool', 'agents'], { cwd: dir, env })
  if (!fs.existsSync(path.join(dir, '.agents', 'skills', 'old'))) throw new Error('the published skill was not linked')
  manifest({
    old: { status: 'revoked', reason: 'replaced by keep' },
    legacy: { status: 'deprecated', reason: 'use keep' },
  })
  // REVOCATION-009: a revoked skill makes export refuse (exit 3) after pruning stale links.
  const pruned = JSON.parse(run(['export', '--write', '--tool', 'agents', '--json'], { cwd: dir, env, expectExit: 3 }).stdout)
  const removal = pruned.plans.find((plan) => plan.skill === 'old')
  if (!removal || removal.action !== 'remove') throw new Error(`plan=${JSON.stringify(removal)}`)
  if (!/revoked this skill/.test(removal.note ?? '')) throw new Error(`note=${removal.note}`)
  if (fs.existsSync(path.join(dir, '.agents', 'skills', 'old'))) throw new Error('a revoked skill stayed linked')
  if (!fs.existsSync(path.join(dir, '.agents', 'skills', 'legacy'))) {
    throw new Error('a deprecated skill was removed instead of being kept')
  }

  // A status the kernel does not know is a manifest problem, not a silent keep.
  manifest({ keep: { status: 'retired' } })
  const unknown = JSON.parse(run(['doctor', '--json'], { cwd: dir, env }).stdout)
  if (!unknown.defects.teamKnowledge.some((item) => item.kind === 'manifest-status')) {
    throw new Error(`unknown status=${JSON.stringify(unknown.defects.teamKnowledge)}`)
  }
  if (unknown.team.usable) throw new Error('a manifest with an unknown status was called usable')
})

check('a team skill obeys its own tier, not the exporter\'s default', () => {
  const dir = path.join(sandbox, 'teamtier')
  const teamDir = path.join(sandbox, 'team-tier-src')
  const mk = (name, extra) => {
    const skillDir = path.join(teamDir, 'skills', name)
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} from the team\n${extra}---\nbody\n`,
    )
  }
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  mk('always', '')
  mk('on-demand', 'tier: domain\n')
  fs.writeFileSync(path.join(teamDir, 'nebis-team.json'), JSON.stringify({ schema: 1, id: 't', name: 'T' }))
  const env = { ...process.env, NEBIS_TEAM_DIR: teamDir }

  const out = JSON.parse(run(['export', '--write', '--tool', 'agents', '--json'], { cwd: dir, env }).stdout)
  const linked = out.plans.filter((plan) => plan.action === 'create').map((plan) => plan.skill).sort()
  if (linked.join(',') !== 'always,nebis-index') throw new Error(`linked=${linked.join(',')}`)
  if (fs.existsSync(path.join(dir, '.agents', 'skills', 'on-demand'))) {
    throw new Error('a team skill marked domain was linked anyway')
  }
  // It is listed instead, with a path that survives being committed.
  const index = fs.readFileSync(path.join(dir, '.nebis', 'skills', 'nebis-index', 'SKILL.md'), 'utf8')
  // The entry is `` `name` (tier) — description → path ``; the backticks are the
  // renderer's, so the assertion matches the line rather than a substring.
  if (!/- `on-demand` \(domain\) —/.test(index)) throw new Error(`the index does not list it: ${index}`)
  if (!/\$NEBIS_TEAM_DIR\/skills\/on-demand\/SKILL\.md/.test(index)) {
    throw new Error('the index does not give a portable path')
  }
  if (index.includes(teamDir)) throw new Error('the index baked in a machine-specific path')

  // The listing says which tier a team skill is, like it does for store skills.
  const listed = JSON.parse(run(['skills', '--json'], { cwd: dir, env }).stdout).find((row) => row.scope === 'team')
  if (listed.tiers['on-demand'] !== 'domain' || listed.tiers.always !== 'core') {
    throw new Error(`tiers=${JSON.stringify(listed.tiers)}`)
  }
})

check('a skill can say it should load on demand, and the index is the only cost', () => {
  const dir = path.join(sandbox, 'tiers')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const write = (name, description, extra = '') => {
    const skillDir = path.join(dir, '.nebis', 'skills', name)
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\n${extra}---\nbody of ${name}\n`,
    )
  }
  write('core-rules', 'always on')
  write('java-build', 'maven multi module builds', 'tier: domain\n')
  write('outage-2024', 'history of one outage', 'tier: case\n')

  const listed = JSON.parse(run(['skills', '--json'], { cwd: dir }).stdout)
  const project = listed.find((row) => row.scope === 'project')
  if (project.tiers['java-build'] !== 'domain' || project.tiers['outage-2024'] !== 'case') {
    throw new Error(`tiers=${JSON.stringify(project.tiers)}`)
  }
  if (project.tiers['core-rules'] !== 'core') throw new Error('a body with no tier is not core')
  const text = run(['skills'], { cwd: dir }).stdout
  if (!/java-build  \[domain: not linked, see nebis-index\]/.test(text)) {
    throw new Error(`skills text: ${text}`)
  }

  const out = JSON.parse(run(['export', '--write', '--tool', 'agents', '--json'], { cwd: dir }).stdout)
  if (out.index.entries !== 2) throw new Error(`index entries=${out.index.entries}`)
  const linked = out.plans.filter((plan) => plan.action === 'create').map((plan) => plan.skill).sort()
  if (linked.join(',') !== 'core-rules,nebis-index') throw new Error(`linked=${linked.join(',')}`)
  const indexFile = path.join(dir, '.nebis', 'skills', 'nebis-index', 'SKILL.md')
  const body = fs.readFileSync(indexFile, 'utf8')
  if (!body.includes('- `java-build` (domain) — maven multi module builds')) {
    throw new Error('the index does not list the domain skill with its description')
  }
  if (!body.includes('.nebis/skills/outage-2024/SKILL.md')) throw new Error('the index has no path to read')
  if (!fs.existsSync(path.join(dir, '.agents', 'skills', 'core-rules'))) throw new Error('the core skill was not linked')
  if (fs.existsSync(path.join(dir, '.agents', 'skills', 'java-build'))) throw new Error('a domain skill was linked')

  // Re-running is a no-op: the body is a pure function of the store.
  const again = JSON.parse(run(['export', '--write', '--tool', 'agents', '--json'], { cwd: dir }).stdout)
  if (again.index.written || again.index.unchanged !== true) throw new Error(`second run index=${JSON.stringify(again.index)}`)

  // Promoting a skill back to core links it and drops it from the index.
  write('java-build', 'maven multi module builds')
  const promoted = JSON.parse(run(['export', '--write', '--tool', 'agents', '--json'], { cwd: dir }).stdout)
  if (promoted.index.entries !== 1) throw new Error(`index entries=${promoted.index.entries}`)
  if (!fs.existsSync(path.join(dir, '.agents', 'skills', 'java-build'))) throw new Error('the promoted skill was not linked')

  // A hand-written index is not overwritten, and an empty one is removed.
  fs.writeFileSync(indexFile, '---\nname: nebis-index\ndescription: mine\n---\nmine\n')
  run(['export', '--write', '--tool', 'agents'], { cwd: dir, expectExit: 3 })
  if (fs.readFileSync(indexFile, 'utf8') !== '---\nname: nebis-index\ndescription: mine\n---\nmine\n') {
    throw new Error('a hand-written index was overwritten')
  }
  // The operator resolves it by removing their file; export then regenerates.
  fs.rmSync(indexFile)

  // `--uninstall` still sees a skill whose tier changed, so a link from before
  // the change does not survive it.
  write('java-build', 'maven multi module builds', 'tier: domain\n')
  run(['export', '--write', '--tool', 'agents'], { cwd: dir })
  run(['export', '--uninstall', '--write', '--tool', 'agents'], { cwd: dir })
  for (const name of ['core-rules', 'java-build', 'nebis-index']) {
    if (fs.existsSync(path.join(dir, '.agents', 'skills', name))) throw new Error(`${name} survived --uninstall`)
  }
})

check('a withdrawn team skill is reported and pruned', () => {
  const dir = path.join(sandbox, 'teamwithdraw')
  const teamDir = path.join(sandbox, 'team-withdraw-src')
  const skillDir = path.join(teamDir, 'skills', 'gone')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(teamDir, 'nebis-team.json'), JSON.stringify({ schema: 1, id: 't', name: 'T' }))
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: gone\ndescription: x\n---\nbody\n')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const env = { ...process.env, NEBIS_TEAM_DIR: teamDir }
  run(['export', '--write', '--tool', 'agents'], { cwd: dir, env })
  const link = path.join(dir, '.agents', 'skills', 'gone')
  if (!fs.existsSync(link)) throw new Error('the team skill was not linked')

  // The source withdraws it; the link stays, pointing at nothing.
  fs.rmSync(skillDir, { recursive: true, force: true })
  const report = JSON.parse(run(['doctor', '--json'], { cwd: dir, env }).stdout)
  if (report.defects.danglingTeamLinks.length !== 1) {
    throw new Error(`dangling=${JSON.stringify(report.defects.danglingTeamLinks)}`)
  }
  if (!report.defects.danglingTeamLinks[0].dest.endsWith(path.join('.agents', 'skills', 'gone'))) {
    throw new Error(`dest=${report.defects.danglingTeamLinks[0].dest}`)
  }
  const group = report.problems.groups.find((entry) => entry.key === 'danglingTeamLinks')
  if (!group || group.count !== 1) throw new Error(`summary=${JSON.stringify(report.problems.groups)}`)
  const text = run(['doctor'], { cwd: dir, env }).stdout
  if (!/team links that point at a skill the source no longer publishes/.test(text)) {
    throw new Error('doctor does not say the link is dead')
  }

  // Export prunes it and says why; the next doctor is clean.
  const out = JSON.parse(run(['export', '--write', '--tool', 'agents', '--json'], { cwd: dir, env }).stdout)
  const removal = out.plans.find((plan) => plan.skill === 'gone')
  if (!removal || removal.action !== 'remove') throw new Error(`plan=${JSON.stringify(removal)}`)
  if (!/team source no longer has this skill/.test(removal.note ?? '')) throw new Error(`note=${removal.note}`)
  if (fs.existsSync(link) || fs.lstatSync(link, { throwIfNoEntry: false })) throw new Error('the dead link survived')
  const healed = JSON.parse(run(['doctor', '--json'], { cwd: dir, env }).stdout)
  if (healed.defects.danglingTeamLinks.length !== 0) throw new Error('doctor still reports the pruned link')
})

check('a memory claim has a life, and only the living part is rendered', () => {
  const dir = path.join(sandbox, 'lifecycle')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const today = new Date().toISOString().slice(0, 10)
  const day = (offset) => {
    const d = new Date(`${today}T00:00:00Z`)
    d.setUTCDate(d.getUTCDate() + offset)
    return d.toISOString().slice(0, 10)
  }
  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({ tool: 'claude-code', session: 'life-1', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
  })
  const propose = (id, extra) => {
    const file = path.join(dir, `${id}.json`)
    fs.writeFileSync(
      file,
      JSON.stringify({
        id,
        scope: 'memory',
        action: 'add',
        target: 'memory.jsonl',
        confidence: 'high',
        claim: extra.claim,
        evidence: extra.evidence ?? [{ session: 'life-1', step: 1, signal: 'S1' }],
        ...extra.fields,
      }),
    )
    return run(['propose', '--file', file, '--json'], { cwd: dir })
  }

  // A claim that still applies, one that expired yesterday, one that starts next week.
  propose('p-20261203-950', { claim: 'active claim', fields: { tags: ['java', 'maven'], validFrom: day(-30) } })
  propose('p-20261203-951', {
    claim: 'expired claim',
    fields: { validFrom: day(-40), validUntil: day(-1) },
  })
  propose('p-20261203-952', { claim: 'scheduled claim', fields: { validFrom: day(7) } })
  for (const id of ['p-20261203-950', 'p-20261203-951', 'p-20261203-952']) {
    run(['proposal', 'accept', id], { cwd: dir })
  }

  // The stored rows carry the dates; the amend path inherits what it does not restate.
  const rows = fs
    .readFileSync(path.join(dir, '.nebis', 'memory.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const active = rows.find((row) => row.claim === 'active claim')
  if (active.tags.join(',') !== 'java,maven') throw new Error(`tags=${JSON.stringify(active.tags)}`)
  if (active.validFrom !== day(-30)) throw new Error(`validFrom=${active.validFrom}`)
  const expiredRow = rows.find((row) => row.claim === 'expired claim')
  if (lifecycleOf(expiredRow, today) !== 'expired') throw new Error('a past validUntil is not expired')

  // `status` separates what applies from what is still merged.
  const status = JSON.parse(run(['status', '--json'], { cwd: dir }).stdout)
  const project = status.scopes.find((scope) => scope.scope === 'project')
  if (project.memory !== 1) throw new Error(`active memory=${project.memory}`)
  if (project.memoryLifecycle.expired !== 1) throw new Error(`lifecycle=${JSON.stringify(project.memoryLifecycle)}`)
  if (project.memoryLifecycle.scheduled !== 1) throw new Error(`lifecycle=${JSON.stringify(project.memoryLifecycle)}`)

  // The generated skill carries the active claim and neither of the other two.
  const exported = JSON.parse(run(['export', '--write', '--tool', 'agents', '--json'], { cwd: dir }).stdout)
  if (exported.memory.entries !== 1) throw new Error(`rendered=${exported.memory.entries}`)
  if (exported.memory.lifecycle.expired !== 1) throw new Error(`export lifecycle=${JSON.stringify(exported.memory.lifecycle)}`)
  const skill = fs.readFileSync(path.join(dir, '.nebis', 'skills', 'nebis-memory', 'SKILL.md'), 'utf8')
  if (!skill.includes('active claim')) throw new Error('the active claim is missing')
  if (skill.includes('expired claim')) throw new Error('an expired claim was rendered')
  if (skill.includes('scheduled claim')) throw new Error('a not-yet-valid claim was rendered')

  // `doctor` names the expired row; the scheduled one is a note, not a problem.
  const report = JSON.parse(run(['doctor', '--json'], { cwd: dir }).stdout)
  if (report.defects.expiredClaims.length !== 1) throw new Error(`expired=${JSON.stringify(report.defects.expiredClaims)}`)
  if (report.defects.scheduledClaims.length !== 1) throw new Error('the scheduled claim is not reported')
  if (report.problems.groups.some((group) => group.key === 'scheduledClaims')) {
    throw new Error('a claim that has not started is counted as a fault')
  }
  const text = run(['doctor'], { cwd: dir }).stdout
  if (!/memory claims past their validUntil/.test(text)) throw new Error('doctor does not name the expired claim')

  // The T+7 audit does not wait seven days for a claim that expired on its own,
  // and `--rollback` retires it.
  const audited = JSON.parse(run(['audit', '--json'], { cwd: dir }).stdout)
  const expiredAudit = audited.rows.find((row) => row.id === 'p-20261203-951')
  if (!expiredAudit) throw new Error('the expired merge is not in the audit')
  if (expiredAudit.lifecycle !== 'expired') throw new Error(`lifecycle=${expiredAudit.lifecycle}`)
  if (!expiredAudit.stale) throw new Error('an expired claim was not reported stale')
  if (!(expiredAudit.confidence > 0 && expiredAudit.confidence < 1)) {
    throw new Error(`confidence=${expiredAudit.confidence}`)
  }
  run(['audit', '--rollback'], { cwd: dir })
  const after = fs
    .readFileSync(path.join(dir, '.nebis', 'memory.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((row) => row.claim === 'expired claim')
  // Either undo is fine — `audit --rollback` uses the proposal path where it can
  // (which marks the row rolled_back) and retire otherwise. What must not happen
  // is the expired claim staying merged and therefore staying "active" to a
  // reader that only looks at status.
  if (after.status === 'merged') throw new Error('the expired claim is still merged')
})

check('memory lifecycle fields are validated, and only memory accepts them', () => {
  const dir = path.join(sandbox, 'lifecyclevalid')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({ tool: 'claude-code', session: 'val-1', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
  })
  const attempt = (id, extra) => {
    const file = path.join(dir, `${id}.json`)
    fs.writeFileSync(
      file,
      JSON.stringify({
        id,
        scope: 'memory',
        action: 'add',
        target: 'memory.jsonl',
        confidence: 'high',
        claim: 'validated claim',
        evidence: [{ session: 'val-1', step: 1, signal: 'S1' }],
        ...extra,
      }),
    )
    return run(['propose', '--file', file], { cwd: dir, expectExit: 3 })
  }
  const cases = [
    [{ validUntil: '31/12/2026' }, /validUntil must be a date/],
    [{ validUntil: '2026-02-31' }, /not a real calendar date/],
    [{ validFrom: '2026-06-01', validUntil: '2026-05-01' }, /before validFrom/],
    [{ tags: ['ok', 'ok'] }, /duplicate/],
    [{ tags: ['Not A Slug'] }, /invalid tag/],
  ]
  cases.forEach(([fields, pattern], index) => {
    const refused = attempt(`p-20261203-9${60 + index}`, fields)
    if (!pattern.test(refused.stderr)) throw new Error(`${Object.keys(fields)} said: ${refused.stderr}`)
  })

  // A skill body is versioned by hash; a date on it would be a second, weaker fence.
  const file = path.join(dir, 'skilldate.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261203-970',
      scope: 'skill',
      action: 'add',
      target: 'dated',
      confidence: 'high',
      claim: 'dated skill',
      evidence: [{ session: 'val-1', step: 1, signal: 'S1' }],
      validUntil: '2026-12-31',
      patch: { after: '---\nname: dated\ndescription: x\n---\nbody\n' },
    }),
  )
  const skillRefused = run(['propose', '--file', file], { cwd: dir, expectExit: 3 })
  if (!/belong to a memory claim/.test(skillRefused.stderr)) throw new Error(`skill date said: ${skillRefused.stderr}`)
})

check('promotion carries a lifecycle, and leaves an expired claim behind', () => {
  const home = path.join(sandbox, 'lifecyclepromote-home')
  const a = path.join(sandbox, 'lifecyclepromote-a')
  const b = path.join(sandbox, 'lifecyclepromote-b')
  fs.mkdirSync(home, { recursive: true })
  const env = { ...process.env, HOME: home }
  const today = new Date().toISOString().slice(0, 10)
  const past = '2020-01-01'
  const future = '2999-01-01'
  for (const root of [a, b]) {
    fs.mkdirSync(root, { recursive: true })
    run(['init', '--json'], { cwd: root, env })
  }
  const write = (root, rows) =>
    fs.writeFileSync(path.join(root, '.nebis', 'memory.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  write(a, [
    { id: 'a-1', status: 'merged', claim: 'bounded rule', kind: 'fact', tags: ['java'], evidence: [], validFrom: '2026-01-01', validUntil: future },
    { id: 'a-2', status: 'merged', claim: 'expired rule', kind: 'fact', evidence: [], validUntil: past },
  ])
  write(b, [
    { id: 'b-1', status: 'merged', claim: 'bounded rule', kind: 'fact', tags: ['maven'], evidence: [], validFrom: '2026-06-01', validUntil: future },
    { id: 'b-2', status: 'merged', claim: 'expired rule', kind: 'fact', evidence: [], validUntil: past },
  ])

  const planned = JSON.parse(
    run(['promote', '--projects', `${a},${b}`, '--json'], { cwd: a, env }).stdout,
  )
  const promoted = planned.promotions.find((item) => item.claim === 'bounded rule')
  if (!promoted) throw new Error(`promotions=${JSON.stringify(planned.promotions)}`)
  // The later start and the earlier end: a rule is no safer than its narrowest
  // source, and promotion must not widen it.
  if (promoted.validFrom !== '2026-06-01') throw new Error(`validFrom=${promoted.validFrom}`)
  if (promoted.validUntil !== future) throw new Error(`validUntil=${promoted.validUntil}`)
  if (promoted.tags.join(',') !== 'java,maven') throw new Error(`tags=${JSON.stringify(promoted.tags)}`)
  // An expired claim seen in two repositories is still expired.
  if (planned.promotions.some((item) => item.claim === 'expired rule')) {
    throw new Error('an expired claim was promoted')
  }
  if (!planned.skipped.some((item) => item.claim === 'expired rule' || /expired/.test(item.reason ?? ''))) {
    // It is not a skip either: it was never a candidate. Both are acceptable, but
    // it must not be silently promoted *and* must not be reported as a healthy
    // "seen in one project" either.
    if (planned.promotions.length !== 1) throw new Error(`unexpected promotions: ${JSON.stringify(planned.promotions)}`)
  }

  run(['promote', '--projects', `${a},${b}`, '--write'], { cwd: a, env })
  const userRows = fs
    .readFileSync(path.join(home, '.nebis', 'memory.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const written = userRows.find((row) => row.claim === 'bounded rule')
  if (!written) throw new Error('the promotion was not written')
  if (lifecycleOf(written, today) !== 'active') throw new Error(`promoted lifecycle=${lifecycleOf(written, today)}`)
  if (written.validUntil !== future) throw new Error(`written validUntil=${written.validUntil}`)
})

check('confidence is computed from evidence, not asserted', () => {
  const one = confidenceOf({ evidence: [{ session: 'a', step: 1, signal: 'S2' }] })
  const two = confidenceOf({ evidence: [{ session: 'a', step: 1, signal: 'S2' }, { session: 'b', step: 2, signal: 'S2' }] })
  const mechanical = confidenceOf({ evidence: [{ session: 'a', step: 1, signal: 'S1' }] })
  const promoted = confidenceOf({
    evidence: [{ session: 'a', step: 1, signal: 'S1' }],
    promotedFrom: ['/repo/a', '/repo/b'],
  })
  if (!(one.confidence < two.confidence)) throw new Error('more observations did not raise confidence')
  // Compared at equal observation counts: one mechanical failure outweighs one
  // correction, and two corrections do not outweigh two mechanical failures.
  if (!(one.confidence < mechanical.confidence)) throw new Error('a mechanical failure did not outweigh a correction')
  const twoMechanical = confidenceOf({
    evidence: [{ session: 'a', step: 1, signal: 'S1' }, { session: 'b', step: 2, signal: 'S1' }],
  })
  if (!(two.confidence < twoMechanical.confidence)) throw new Error('observation count and signal strength did not add up')
  if (!(mechanical.confidence < promoted.confidence)) throw new Error('cross-project replication did not raise confidence')
  if (promoted.confidence > 0.95) throw new Error(`confidence=${promoted.confidence} — never certain`)
  const typed = confidenceOf({ evidence: [], confidence: 'high', claim: 'x' })
  if (typed.confidence >= one.confidence) throw new Error('a self-reported field influenced the score')
  if (typed.basis.observations !== 0) throw new Error(`basis=${JSON.stringify(typed.basis)}`)

  // The summary groups a store by life, which is what `status` reports.
  const counts = lifecycleSummary(
    [
      { status: 'merged' },
      { status: 'merged', validUntil: '2020-01-01' },
      { status: 'merged', validFrom: '2999-01-01' },
      { status: 'retired' },
    ],
    '2026-12-03',
  )
  if (counts.active !== 1 || counts.expired !== 1 || counts.scheduled !== 1 || counts.retired !== 1) {
    throw new Error(`counts=${JSON.stringify(counts)}`)
  }
})

check('a hook never fails the host turn, whatever is wrong with the store', () => {
  const dir = path.join(sandbox, 'hookquiet')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const payload = JSON.stringify({ session_id: 's', cwd: dir, hook_event_name: 'Stop' })

  // Read-only store: the lock cannot even be created.
  fs.chmodSync(path.join(dir, '.nebis'), 0o555)
  try {
    const ro = run(['hook', '--tool', 'claude-code', '--json'], { cwd: dir, input: payload })
    if (ro.code !== 0) throw new Error(`exit ${ro.code} on a read-only store`)
    if (ro.stderr !== '') throw new Error(`noisy by default: ${ro.stderr}`)
    const skipped = JSON.parse(ro.stdout)
    if (skipped.queued !== false) throw new Error(`queued anyway: ${JSON.stringify(skipped)}`)
    if (skipped.reason !== 'ingest-failed') throw new Error(`reason=${skipped.reason}`)
  } finally {
    fs.chmodSync(path.join(dir, '.nebis'), 0o755)
  }

  // Corrupt queue, malformed payload, unknown tool: all exit 0 and stay quiet.
  fs.writeFileSync(path.join(dir, '.nebis', 'queue', '2026-12-01.jsonl'), '{broken\n')
  for (const [label, args, input] of [
    ['corrupt queue', ['hook', '--tool', 'claude-code'], payload],
    ['bad payload', ['hook', '--tool', 'claude-code'], 'not json'],
    ['unknown tool', ['hook', '--tool', 'nope'], payload],
    ['empty payload', ['hook', '--tool', 'claude-code'], ''],
  ]) {
    const out = run(args, { cwd: dir, input })
    if (out.code !== 0) throw new Error(`${label}: exit ${out.code}`)
    if (out.stderr !== '') throw new Error(`${label}: noisy: ${out.stderr}`)
  }

  // The trace is still available on demand.
  const debug = run(['hook', '--tool', 'claude-code'], { cwd: dir, input: 'not json', env: { ...process.env, NEBIS_DEBUG: '1' } })
  if (!/hook skipped: payload-not-json/.test(debug.stderr)) throw new Error(`debug hid the reason: ${debug.stderr}`)
})

check('a lock behaves by ownership, and a hook does not wait for it', () => {
  const dir = path.join(sandbox, 'lockpolicy')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const lock = path.join(dir, '.nebis', '.lock')
  const record = (session) =>
    run(['record', '--json', '--source', 'plugin'], {
      cwd: dir,
      input: JSON.stringify({
        tool: 'claude-code',
        session,
        outcome: 'failed',
        signals: [{ type: 'S1', name: 'x', count: 1 }],
      }),
    })

  // A dead owner is broken at once: a killed process must not wedge the store.
  fs.writeFileSync(lock, '999999 1700000000000 dead\n')
  if (JSON.parse(record('dead').stdout).queued !== true) throw new Error('a dead lock was not broken')
  if (fs.existsSync(lock)) throw new Error('the dead lock is still there')

  // A live owner is not overruled inside the wait window. Stealing it would let
  // two writers run at once, which the lock exists to prevent.
  fs.writeFileSync(lock, `${process.pid} 1700000000000 live\n`)
  const blocked = run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({ tool: 'claude-code', session: 'live', outcome: 'failed', signals: [] }),
    expectExit: 1,
  })
  if (!/lock timeout/.test(blocked.stderr)) throw new Error(`unexpected failure: ${blocked.stderr}`)
  if (!fs.existsSync(lock)) throw new Error('a live lock was stolen')

  // A hook gives up quickly and quietly instead of stalling the host.
  const started = Date.now()
  const hook = run(['hook', '--tool', 'claude-code', '--json'], {
    cwd: dir,
    input: JSON.stringify({ session_id: 'h', cwd: dir, hook_event_name: 'Stop' }),
  })
  const elapsed = Date.now() - started
  if (JSON.parse(hook.stdout).reason !== 'ingest-failed') throw new Error('the hook did not report the lock')
  // The hook does not wait at all: one attempt, then skip. That is not a tightened
  // wall-clock bound but the removal of the wait itself, after finding that the
  // lock's retry backoff (`Atomics.wait`) can return 47 seconds late on a throttled
  // process — a timer is not a deadline, and a hook that waits on one can stall the
  // host turn it is supposed to be invisible to. 2s leaves room for a loaded machine
  // and still fails loudly if a sleep ever comes back into this path.
  if (elapsed > 2000) throw new Error(`the hook waited ${elapsed}ms on a held lock`)
  // And the recorded reason is that it did not wait, not that it timed out after a
  // budget it no longer has.
  if (/lock timeout/.test(hook.stderr ?? '')) throw new Error('the hook still reports a lock timeout it cannot have waited for')
  if (!fs.existsSync(lock)) throw new Error('the hook stole a live lock')

  fs.rmSync(lock)
  if (JSON.parse(record('after').stdout).queued !== true) throw new Error('the store did not recover')
})

check('a timed-out run is reported as a timeout, not as an execution failure', () => {
  const dir = path.join(sandbox, 'replaytimeout')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  fs.writeFileSync(
    path.join(dir, '.nebis', 'replay', 'tasks', 'rt-timeout.json'),
    JSON.stringify({
      id: 'rt-timeout',
      target: 'timeout',
      score: { type: 'exit' },
      runs: 3,
      timeout_ms: 1000,
      baseline: { cmd: 'sleep 5' },
      candidate: { cmd: 'true' },
    }),
  )
  const out = JSON.parse(run(['replay', 'run', 'rt-timeout', '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  if (out.baseline.results[0].timedOut !== true) throw new Error('the timeout was not recorded')
  if (!out.warnings.some((warning) => /command-did-not-run.*timed out/.test(warning))) {
    throw new Error(`the timeout is described wrongly: ${JSON.stringify(out.warnings)}`)
  }
  if (out.warnings.some((warning) => /could not be executed/.test(warning))) {
    throw new Error('a timeout is not an execution failure')
  }
})

check('a future-stamped record does not re-enter every reflection window', () => {
  const dir = path.join(sandbox, 'futurets')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const record = (session, ts) =>
    run(['record', '--json', '--source', 'plugin'], {
      cwd: dir,
      input: JSON.stringify({
        tool: 'claude-code',
        session,
        outcome: 'failed',
        signals: [{ type: 'S1', name: 'x', count: 1 }],
        ...(ts ? { ts } : {}),
      }),
    })

  // The reflection window is `ts >= since`, so a record stamped in 2099 would
  // appear in every later batch and inflate each one.
  record('future', '2099-01-01T00:00:00.000Z')
  const queue = path.join(dir, '.nebis', 'queue')
  const file = fs.readdirSync(queue).find((name) => name.endsWith('.jsonl'))
  const stored = JSON.parse(fs.readFileSync(path.join(queue, file), 'utf8').trim())
  if (Date.parse(stored.ts) > Date.now() + 60_000) {
    throw new Error(`a future timestamp was stored: ${stored.ts}`)
  }

  for (let i = 0; i < 4; i += 1) record(`a${i}`)
  const first = JSON.parse(fs.readFileSync(path.join(dir, '.nebis', 'batch.json'), 'utf8'))
  if (first.records.length !== 5) throw new Error(`first batch=${first.records.length}`)
  run(['reflect', '--done'], { cwd: dir })

  for (let i = 0; i < 5; i += 1) record(`b${i}`)
  const second = JSON.parse(fs.readFileSync(path.join(dir, '.nebis', 'batch.json'), 'utf8'))
  if (second.records.length !== 5) throw new Error(`second batch=${second.records.length}, a record repeated`)
  if (second.records.some((entry) => entry.session === 'future')) {
    throw new Error('the future-stamped record reappeared in the next window')
  }

  // A timestamp that is only slightly ahead is ordinary clock skew and is kept.
  const skew = new Date(Date.now() + 5_000).toISOString()
  record('skew', skew)
  const last = JSON.parse(fs.readFileSync(path.join(queue, file), 'utf8').trim().split('\n').pop())
  if (last.ts !== skew) throw new Error(`clock skew was discarded: ${last.ts}`)
})

check('one project spelled two ways is still one project', () => {
  const home = path.join(sandbox, 'promospellhome')
  const repo = path.join(sandbox, 'promospellrepo')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--json'], { cwd: repo, env })
  observe(repo, 's', env)
  const file = path.join(repo, 'p.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261201-362',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim: 'Single project claim.',
      evidence: [{ session: 's', step: 1, signal: 'S1' }],
    }),
  )
  run(['propose', '--file', file], { cwd: repo, env })
  run(['proposal', 'accept', 'p-20261201-362'], { cwd: repo, env })

  // The rule is "seen in two projects". The same store reached by a second
  // spelling — a symlinked /tmp, a `..` segment — must not satisfy it.
  const twin = `${repo}/../${path.basename(repo)}`
  const refused = run(['promote', '--projects', `${repo},${twin}`, '--write'], { cwd: repo, env, expectExit: 2 })
  if (!/at least two project roots/.test(refused.stderr)) {
    throw new Error(`one project was accepted as two: ${refused.stderr}`)
  }
  if (fs.existsSync(path.join(home, '.nebis', 'memory.jsonl'))) {
    throw new Error('a single project promoted on its own')
  }

  // Two genuinely different stores still promote.
  const other = path.join(sandbox, 'promospellother')
  fs.mkdirSync(other, { recursive: true })
  run(['init', '--json'], { cwd: other, env })
  observe(other, 's', env)
  const otherFile = path.join(other, 'p.json')
  fs.writeFileSync(
    otherFile,
    JSON.stringify({
      id: 'p-20261201-363',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim: 'Single project claim.',
      evidence: [{ session: 's', step: 1, signal: 'S1' }],
    }),
  )
  run(['propose', '--file', otherFile], { cwd: other, env })
  run(['proposal', 'accept', 'p-20261201-363'], { cwd: other, env })
  const promoted = JSON.parse(run(['promote', '--projects', `${repo},${other}`, '--write', '--json'], { cwd: repo, env }).stdout)
  if (promoted.promotions.length !== 1) throw new Error(`two real projects did not promote: ${promoted.promotions.length}`)
})

check('a record in a project store is labelled with that project', () => {
  const home = path.join(sandbox, 'labellhome')
  const repo = path.join(sandbox, 'labellrepo')
  const other = path.join(sandbox, 'labellother')
  for (const dir of [home, repo, other]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--json'], { cwd: repo, env })
  run(['init', '--json'], { cwd: other, env })

  const read = (root) => {
    const queue = path.join(root, '.nebis', 'queue')
    return fs
      .readdirSync(queue)
      .filter((name) => name.endsWith('.jsonl'))
      .flatMap((name) =>
        fs
          .readFileSync(path.join(queue, name), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      )
  }

  // NEBIS-013: A hook fired from `repo` whose payload claims `cwd: other`:
  // trusted runtimeCwd (`repo`) owns both `cwd` and `project`; the payload's
  // untrusted directory is preserved only in `payloadCwd`.
  run(['hook', '--tool', 'claude-code'], {
    cwd: repo,
    env,
    input: JSON.stringify({ session_id: 's', cwd: other, hook_event_name: 'Stop', transcript_path: path.join(other, 'none') }),
  })
  const filed = read(repo)
  if (filed.length !== 1) throw new Error(`expected one record in the repo store, got ${filed.length}`)
  if (filed[0].project !== path.basename(repo)) {
    throw new Error(`project=${filed[0].project}, expected ${path.basename(repo)}`)
  }
  if (!String(filed[0].cwd).includes('labellrepo')) throw new Error(`trusted cwd was overwritten: ${filed[0].cwd}`)
  if (!String(filed[0].payloadCwd).includes('labellother')) throw new Error(`payloadCwd missing: ${filed[0].payloadCwd}`)

  // Even in user scope, a payload cannot spoof another project when the CLI
  // itself is running inside a trusted repository (`repo`).
  run(['record', '--json', '--scope', 'user', '--source', 'plugin'], {
    cwd: repo,
    env,
    input: JSON.stringify({
      tool: 'claude-code',
      session: 'u',
      outcome: 'failed',
      signals: [{ type: 'S1', name: 'x', count: 1 }],
      cwd: other,
    }),
  })
  const inUser = read(home)
  if (inUser[0].project !== path.basename(repo)) {
    throw new Error(`user-store project=${inUser[0].project}, expected ${path.basename(repo)}`)
  }
  if (!String(inUser[0].payloadCwd).includes('labellother')) {
    throw new Error(`user-store payloadCwd=${inUser[0].payloadCwd}, expected labellother`)
  }
})

check('a skill body without loadable frontmatter is refused, even with --force', () => {
  const dir = path.join(sandbox, 'frontmatter')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const file = path.join(dir, 'p.json')
  const propose = (id, target, after) => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        id,
        scope: 'skill',
        action: 'add',
        target,
        confidence: 'high',
        claim: 'frontmatter probe',
        evidence: [{ session: 's', step: 1, signal: 'S1' }],
        patch: { after },
      }),
    )
    return run(['propose', '--file', file], { cwd: dir, expectExit: 3 })
  }

  // No frontmatter at all: the skill loader cannot see it, so it would sit in
  // the store, export cleanly and do nothing.
  const none = propose('p-20261201-450', 'bare', 'just a body\n')
  if (!/no frontmatter block/.test(none.stderr)) throw new Error(`bare body accepted: ${none.stderr}`)

  // No description: the agent has nothing to decide with.
  const noDesc = propose('p-20261201-451', 'nodesc', '---\nname: nodesc\n---\nbody\n')
  if (!/no description/.test(noDesc.stderr)) throw new Error(`description-less body accepted: ${noDesc.stderr}`)

  // A name that disagrees with the target would write a skill under one name
  // whose own frontmatter claims another.
  const wrongName = propose('p-20261201-452', 'wanted', '---\nname: other\ndescription: d\n---\nbody\n')
  if (!/names "other" but it is stored as "wanted"/.test(wrongName.stderr)) {
    throw new Error(`mismatched name accepted: ${wrongName.stderr}`)
  }
  if (fs.existsSync(path.join(dir, '.nebis', 'proposals', 'pending', 'p-20261201-452.json'))) {
    throw new Error('a refused proposal was still filed')
  }

  // The valid shape still works.
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261201-453',
      scope: 'skill',
      action: 'add',
      target: 'wanted',
      confidence: 'high',
      claim: 'frontmatter probe',
      evidence: [{ session: 's', step: 1, signal: 'S1' }],
      patch: { after: '---\nname: wanted\ndescription: d\n---\nbody\n' },
    }),
  )
  run(['propose', '--file', file], { cwd: dir })
})


check('a hook with an unusable scope is skipped, not a refusal', () => {
  const home = path.join(sandbox, 'hookscopehome')
  fs.mkdirSync(home, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--scope', 'user', '--json'], { cwd: home, env })
  const payload = JSON.stringify({ session_id: 's', cwd: home, hook_event_name: 'Stop' })

  // `--scope project` from the home directory is refused by `record` — but a
  // hook that exits non-zero can block the host's turn, so it must not.
  const inHome = run(['hook', '--tool', 'claude-code', '--scope', 'project', '--json'], {
    cwd: home,
    env,
    input: payload,
  })
  if (inHome.code !== 0) throw new Error(`exit ${inHome.code} in the home directory`)
  if (inHome.stderr !== '') throw new Error(`noisy: ${inHome.stderr}`)
  const skipped = JSON.parse(inHome.stdout)
  if (skipped.queued !== false) throw new Error('a record was written to a refused scope')
  if (skipped.reason !== 'project-scope-in-home') throw new Error(`reason=${skipped.reason}`)

  const badScope = run(['hook', '--tool', 'claude-code', '--scope', 'nope', '--json'], {
    cwd: home,
    env,
    input: payload,
  })
  if (badScope.code !== 0) throw new Error(`exit ${badScope.code} for a bad scope`)
  if (JSON.parse(badScope.stdout).reason !== 'invalid-scope') throw new Error(badScope.stdout)

  // A real project still records under an explicit project scope.
  const repo = path.join(sandbox, 'hookscoperepo')
  fs.mkdirSync(repo, { recursive: true })
  run(['init', '--json'], { cwd: repo, env })
  const ok = run(['hook', '--tool', 'claude-code', '--scope', 'project', '--json'], {
    cwd: repo,
    env,
    input: JSON.stringify({ session_id: 't', cwd: repo, hook_event_name: 'Stop' }),
  })
  if (JSON.parse(ok.stdout).queued !== true) throw new Error('a valid project scope stopped recording')

  // `record` is not a hook: it still refuses loudly.
  const refused = run(['record', '--json', '--scope', 'project', '--source', 'plugin'], {
    cwd: home,
    env,
    input: JSON.stringify({ tool: 'claude-code', session: 's', outcome: 'failed', signals: [] }),
    expectExit: 2,
  })
  if (!/refusing project scope/.test(refused.stderr)) throw new Error(`record did not explain: ${refused.stderr}`)
})

check('no payload shape can make a hook exit non-zero', () => {
  const dir = path.join(sandbox, 'hookfuzz')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })

  // Each of these used to be able to reach `die()` through a different path.
  // The guard is now an outer try/catch: whatever throws, the hook reports and
  // returns 0, because a non-zero Stop hook can block the host's turn.
  const payloads = [
    '[]',
    'null',
    '"a string"',
    '123',
    '{}',
    '{"cwd":123}',
    '{"cwd":[]}',
    '{"hook_event_name":{"a":1}}',
    '{"transcript_path":123}',
    JSON.stringify({ cwd: '/tmp/a\u0000b' }),
    JSON.stringify({ cwd: '/' + 'x'.repeat(4000) }),
    'not json at all',
  ]
  for (const payload of payloads) {
    const out = run(['hook', '--tool', 'claude-code', '--json'], { cwd: dir, input: payload })
    if (out.code !== 0) throw new Error(`${payload.slice(0, 30)} -> exit ${out.code}`)
    if (out.stderr !== '') throw new Error(`${payload.slice(0, 30)} -> noisy: ${out.stderr}`)
    const result = JSON.parse(out.stdout)
    if (typeof result.queued !== 'boolean') throw new Error(`${payload.slice(0, 30)} -> ${out.stdout}`)
    if (result.queued === false && typeof result.reason !== 'string') {
      throw new Error(`${payload.slice(0, 30)} -> skipped without a reason`)
    }
  }
})

check('a settled proposal exits 4 with a useful message', () => {
  const dir = path.join(sandbox, 'settledcodes')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  observe(dir)
  const file = path.join(dir, 'p.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261202-031',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim: 'Settled once.',
      evidence: [{ session: 's', step: 1, signal: 'S1' }],
    }),
  )
  run(['propose', '--file', file], { cwd: dir })
  run(['proposal', 'accept', 'p-20261202-031'], { cwd: dir })

  // `4` is documented as "duplicate or settled proposal". These said `1` with
  // "no pending proposal", which reads like a crash.
  const again = run(['proposal', 'accept', 'p-20261202-031'], { cwd: dir, expectExit: 4 })
  if (!/already merged/.test(again.stderr)) throw new Error(again.stderr)
  const reject = run(['proposal', 'reject', 'p-20261202-031', '--reason', 'x'], { cwd: dir, expectExit: 4 })
  if (!/already merged/.test(reject.stderr)) throw new Error(reject.stderr)

  run(['proposal', 'rollback', 'p-20261202-031'], { cwd: dir })
  // After a rollback the message has to say where the proposal went, not claim
  // it never existed.
  const twice = run(['proposal', 'rollback', 'p-20261202-031'], { cwd: dir, expectExit: 4 })
  if (!/already rolled_back/.test(twice.stderr)) throw new Error(twice.stderr)

  // An id that exists nowhere is a bad invocation, not a settled one.
  const unknown = run(['proposal', 'accept', 'p-20261202-999'], { cwd: dir, expectExit: 2 })
  if (!/no proposal p-20261202-999 in project scope/.test(unknown.stderr)) throw new Error(unknown.stderr)
})

check('a read-only store is one actionable line, whichever command hit it', () => {
  const home = path.join(sandbox, 'rohome')
  const repo = path.join(sandbox, 'rohome-repo')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  const other = path.join(sandbox, 'rohome-other')
  fs.mkdirSync(other, { recursive: true })
  const env = { ...process.env, HOME: home }

  // Both repos need the same merged claim, or there is nothing to promote and
  // the command exits before it touches the user store.
  for (const [root, id] of [
    [repo, 'p-20261202-050'],
    [other, 'p-20261202-051'],
  ]) {
    run(['init', '--json'], { cwd: root, env })
    observe(root, 's', env)
    const file = path.join(root, 'p.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        id,
        scope: 'memory',
        action: 'add',
        target: 'memory.jsonl',
        confidence: 'high',
        claim: 'Shared claim for the promote probe.',
        evidence: [{ session: 's', step: 1, signal: 'S1' }],
      }),
    )
    run(['propose', '--file', file], { cwd: root, env })
    run(['proposal', 'accept', id], { cwd: root, env })
  }

  // `promote` writes the user store, which is where the permission is missing.
  fs.mkdirSync(path.join(home, '.nebis'), { recursive: true })
  if (process.getuid?.() === 0) return
  fs.chmodSync(path.join(home, '.nebis'), 0o555)
  try {
    const out = run(['promote', '--projects', `${repo},${other}`, '--write'], { cwd: repo, env, expectExit: 1 })
    if (!/permission denied/.test(out.stderr)) throw new Error(`not explained: ${out.stderr}`)
    if (!out.stderr.includes(path.join(home, '.nebis'))) throw new Error(`no path: ${out.stderr}`)
    if (/NEBIS_DEBUG=1/.test(out.stderr)) throw new Error('a trace was offered for a permission error')
    if (/\n\s+at /.test(out.stderr)) throw new Error('a stack trace reached the user')

    // Same store, a different command: same wording.
    const rec = run(['record', '--json', '--scope', 'user', '--source', 'plugin'], {
      cwd: repo,
      env,
      input: JSON.stringify({ tool: 'claude-code', session: 's', outcome: 'failed', signals: [] }),
      expectExit: 1,
    })
    if (!/permission denied/.test(rec.stderr)) throw new Error(`record said: ${rec.stderr}`)
  } finally {
    fs.chmodSync(path.join(home, '.nebis'), 0o755)
  }
})

check('a user-scope memory skill says which project each claim came from', () => {
  const home = path.join(sandbox, 'originshome')
  const repo = path.join(sandbox, 'originsrepo')
  const other = path.join(sandbox, 'originsother')
  for (const dir of [home, repo, other]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--json'], { cwd: repo, env })
  run(['init', '--scope', 'user', '--json'], { cwd: repo, env })

  fs.writeFileSync(
    path.join(home, '.nebis', 'memory.jsonl'),
    [
      JSON.stringify({ id: 'm-1', status: 'merged', claim: 'Repo a uses Maven 3.6.3.', kind: 'fact', project: repo, ts: '2026-11-01T00:00:00.000Z' }),
      JSON.stringify({ id: 'm-2', status: 'merged', claim: 'Repo b uses pnpm.', kind: 'fact', project: other, ts: '2026-11-02T00:00:00.000Z' }),
      JSON.stringify({ id: 'm-3', status: 'merged', claim: 'Build offline first.', kind: 'rule', promotedFrom: [repo, other], ts: '2026-11-03T00:00:00.000Z' }),
    ].join('\n') + '\n',
  )

  run(['export', '--write', '--scope', 'user', '--tool', 'agents', '--json'], { cwd: repo, env })
  const skill = fs.readFileSync(path.join(home, '.nebis', 'skills', 'nebis-memory', 'SKILL.md'), 'utf8')

  // Without the tag, "Repo a uses Maven" reads as if it applied to repo b too.
  if (!skill.includes(`[${path.basename(repo)}] Repo a uses Maven 3.6.3.`)) {
    throw new Error(`repo a claim is not tagged: ${skill.split('\n').filter((l) => l.startsWith('- [')).join(' | ')}`)
  }
  if (!skill.includes(`[${path.basename(other)}] Repo b uses pnpm.`)) throw new Error('repo b claim is not tagged')
  // A promoted claim names its origins, so the agent can judge whether it
  // applies; "[cross-project]" alone says a rule exists but not where from.
  const expected = `[cross-project: ${path.basename(repo)}, ${path.basename(other)}] Build offline first.`
  if (!skill.includes(expected)) {
    throw new Error(`a promoted claim does not name its origins: ${skill.split('\n').filter((l) => l.startsWith('- [')).join(' | ')}`)
  }

  // A project-scope skill is all one project, so it stays untagged.
  fs.copyFileSync(path.join(home, '.nebis', 'memory.jsonl'), path.join(repo, '.nebis', 'memory.jsonl'))
  run(['export', '--write', '--tool', 'agents', '--json'], { cwd: repo, env })
  const projectSkill = fs.readFileSync(path.join(repo, '.nebis', 'skills', 'nebis-memory', 'SKILL.md'), 'utf8')
  if (/\[cross-project\]|\[originsrepo\]/.test(projectSkill)) {
    throw new Error('a project-scope skill was tagged')
  }
})

check('a claim accepted outside any project is not tagged with a directory', () => {
  // `discoverProjectRoot` falls back to the current directory because a store
  // has to go somewhere. Using that fallback as an *origin label* attached
  // `[tmp]` to a machine-wide claim: the tag says nothing, and it says it about
  // a claim that applies everywhere. The label is now `null` when there is no
  // `.nebis` or `.git` to name.
  const home = path.join(sandbox, 'originless-home')
  const scratch = path.join(sandbox, 'originless-scratch')
  const repo = path.join(sandbox, 'originless-repo')
  for (const dir of [home, scratch, repo]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--scope', 'user', '--json'], { cwd: home, env })
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true })

  const accept = (id, claim, where, session) => {
    run(['record', '--json', '--tool', 'deepseek-harness', '--source', 'plugin'], {
      cwd: where,
      env,
      input: JSON.stringify({ tool: 'deepseek-harness', session, outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
    })
    const file = path.join(sandbox, `${id}.json`)
    fs.writeFileSync(
      file,
      JSON.stringify({
        id,
        scope: 'memory',
        action: 'add',
        target: 'memory.jsonl',
        confidence: 'high',
        claim,
        evidence: [{ session, step: 0, signal: 'S1' }],
      }),
    )
    run(['propose', '--file', file], { cwd: where, env })
    run(['proposal', 'accept', id], { cwd: where, env })
  }

  // No `.nebis`, no `.git` above the scratch directory.
  accept('p-20261209-801', 'Web tools fail on this machine.', scratch, 'originless-a')
  // A real repository, so the claim has somewhere to say it came from.
  accept('p-20261209-802', 'This repository pins Maven.', repo, 'originless-b')

  const rows = fs
    .readFileSync(path.join(home, '.nebis', 'memory.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.status === 'merged')
  const originless = rows.find((row) => row.claim === 'Web tools fail on this machine.')
  const located = rows.find((row) => row.claim === 'This repository pins Maven.')
  if (!originless || !located) throw new Error(`merged rows=${JSON.stringify(rows.map((r) => r.claim))}`)
  if (originless.project !== null) {
    throw new Error(`a claim from outside any project recorded project=${JSON.stringify(originless.project)}`)
  }
  // Compare real paths: on macOS `os.tmpdir()` is `/var/...` while the kernel
  // resolves `/private/var/...`, and the label is a resolved path on purpose.
  const real = (p) => {
    try {
      return fs.realpathSync(p)
    } catch {
      return p
    }
  }
  if (located.project !== real(repo)) {
    throw new Error(`a claim from a repository recorded project=${JSON.stringify(located.project)} instead of ${real(repo)}`)
  }

  run(['export', '--write', '--scope', 'user', '--tool', 'agents', '--json'], { cwd: repo, env })
  const skill = fs.readFileSync(path.join(home, '.nebis', 'skills', 'nebis-memory', 'SKILL.md'), 'utf8')
  const line = (claim) => skill.split('\n').find((row) => row.includes(claim)) ?? ''
  // The repository claim is tagged; the machine-wide one carries no bracket at
  // all, because there is no project to name.
  if (!line('This repository pins Maven.').includes(`[${path.basename(repo)}]`)) {
    throw new Error(`a repository claim lost its origin tag: ${line('This repository pins Maven.')}`)
  }
  if (/\[[^\]]*originless-scratch[^\]]*\]/.test(line('Web tools fail on this machine.'))) {
    throw new Error(`a claim from outside any project was tagged: ${line('Web tools fail on this machine.')}`)
  }
  if (!/^- \[[a-z]+\] \(\d{4}-\d{2}-\d{2}\) Web tools fail on this machine\.$/.test(line('Web tools fail on this machine.'))) {
    throw new Error(`a claim from outside any project is not rendered as a bare entry: ${line('Web tools fail on this machine.')}`)
  }
})

check("a user-scope skill's description does not claim to be this repository", () => {
  const home = path.join(sandbox, 'descscopehome')
  const repo = path.join(sandbox, 'descscoperepo')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--json'], { cwd: repo, env })
  run(['init', '--scope', 'user', '--json'], { cwd: repo, env })

  const entry = JSON.stringify({ id: 'm-1', status: 'merged', claim: 'A claim.', kind: 'fact', project: repo })
  fs.writeFileSync(path.join(home, '.nebis', 'memory.jsonl'), entry + '\n')
  fs.writeFileSync(path.join(repo, '.nebis', 'memory.jsonl'), entry + '\n')

  // The description is all the agent sees before opening the skill.
  run(['export', '--write', '--scope', 'user', '--tool', 'agents', '--json'], { cwd: repo, env })
  const userDesc = /^description: (.*)$/m.exec(
    fs.readFileSync(path.join(home, '.nebis', 'skills', 'nebis-memory', 'SKILL.md'), 'utf8'),
  )?.[1]
  if (!/every repository/.test(userDesc ?? '')) throw new Error(`user description: ${userDesc}`)
  if (/this repository/.test(userDesc ?? '')) throw new Error(`user description claims one repo: ${userDesc}`)

  run(['export', '--write', '--tool', 'agents', '--json'], { cwd: repo, env })
  const projectDesc = /^description: (.*)$/m.exec(
    fs.readFileSync(path.join(repo, '.nebis', 'skills', 'nebis-memory', 'SKILL.md'), 'utf8'),
  )?.[1]
  if (!/this repository/.test(projectDesc ?? '')) throw new Error(`project description: ${projectDesc}`)

  // A user-scope description must not eat the whole description budget.
  const budget = JSON.parse(run(['doctor', '--json'], { cwd: repo, env }).stdout).budget
  if (budget.descOver) throw new Error(`the descriptions alone exceed the budget: ${budget.descPct}%`)
})

check('status says the user store spans more than one project', () => {
  const home = path.join(sandbox, 'uviewhome')
  const repo = path.join(sandbox, 'uviewrepo')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--json'], { cwd: repo, env })
  run(['init', '--scope', 'user', '--json'], { cwd: repo, env })

  fs.writeFileSync(
    path.join(home, '.nebis', 'memory.jsonl'),
    [
      JSON.stringify({ id: 'm-1', status: 'merged', claim: 'a', kind: 'fact', project: repo }),
      JSON.stringify({ id: 'm-2', status: 'merged', claim: 'b', kind: 'fact', project: path.join(sandbox, 'elsewhere') }),
      JSON.stringify({ id: 'm-3', status: 'merged', claim: 'c', kind: 'rule', promotedFrom: [repo, path.join(sandbox, 'elsewhere')] }),
      JSON.stringify({ id: 'm-4', status: 'superseded', claim: 'd', kind: 'fact', project: repo }),
    ].join('\n') + '\n',
  )

  const status = JSON.parse(run(['status', '--json'], { cwd: repo, env }).stdout)
  const user = status.scopes.find((scope) => scope.scope === 'user')
  if (user.memory !== 3) throw new Error(`memory=${user.memory}`)
  if (user.memoryRows !== 4) throw new Error(`history rows not counted separately: ${user.memoryRows}`)
  if (user.memoryProjects !== 2) throw new Error(`memoryProjects=${user.memoryProjects}`)
  if (user.memoryCrossProject !== 1) throw new Error(`memoryCrossProject=${user.memoryCrossProject}`)

  const text = run(['status'], { cwd: repo, env }).stdout
  // `+1 history` sits between the count and the origin breakdown.
  // One of the two origins (`sandbox/elsewhere`) does not exist, and saying so is
  // the point: the store references a repository it cannot verify.
  if (!/memory=3 \+1 history \(2 projects, 1 cross-project, 1 origin path\(s\) gone\)/.test(text)) {
    throw new Error(`text: ${text}`)
  }
  // A project store's claims are all its own: no breakdown noise.
  const projectLine = text.split('\n').find((line) => line.includes('project') && line.includes(repo))
  if (/projects?,/.test(projectLine ?? '')) throw new Error(`project line got a breakdown: ${projectLine}`)

  // A promoted claim names its origins in `promotedFrom`; those repositories are
  // ones the store knows about, so counting only `project` understates the span.
  fs.writeFileSync(
    path.join(home, '.nebis', 'memory.jsonl'),
    [
      JSON.stringify({ id: 'm-1', status: 'merged', claim: 'a', kind: 'fact', project: repo }),
      JSON.stringify({
        id: 'm-2',
        status: 'merged',
        claim: 'b',
        kind: 'rule',
        promotedFrom: [path.join(sandbox, 'third'), path.join(sandbox, 'fourth')],
      }),
    ].join('\n') + '\n',
  )
  const spanning = JSON.parse(run(['status', '--json'], { cwd: repo, env }).stdout).scopes.find(
    (scope) => scope.scope === 'user',
  )
  if (spanning.memoryProjects !== 3) {
    throw new Error(`expected 3 distinct origins (1 project + 2 promoted), got ${spanning.memoryProjects}`)
  }

  // Two of those origins do not exist on disk: the count still describes what
  // the store references, and says how much of it is gone.
  if (spanning.memoryOriginsMissing !== 2) {
    throw new Error(`memoryOriginsMissing=${spanning.memoryOriginsMissing}`)
  }
  const missingText = run(['status'], { cwd: repo, env }).stdout
  if (!/3 projects.*2 origin path\(s\) gone/.test(missingText)) {
    throw new Error(`the text hides the vanished origins: ${missingText}`)
  }
})

check('audit covers memory claims that no proposal accounts for', () => {
  const home = path.join(sandbox, 'auditmemhome')
  const repo = path.join(sandbox, 'auditmemrepo')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--json'], { cwd: repo, env })
  run(['init', '--scope', 'user', '--json'], { cwd: repo, env })

  const old = new Date(Date.now() - 40 * 86400000).toISOString()
  const memory = path.join(home, '.nebis', 'memory.jsonl')
  fs.writeFileSync(
    memory,
    [
      JSON.stringify({ id: 'n-a', status: 'merged', claim: 'Unread promoted rule.', kind: 'rule', project: repo, ts: old }),
      JSON.stringify({ id: 'n-b', status: 'merged', claim: 'Read promoted rule.', kind: 'rule', provided: repo, ts: old }),
    ].join('\n') + '\n',
  )

  // `usage memory` was already recorded for these; nothing ever read it.
  run(['usage', 'memory', 'n-b', '--scope', 'user'], {
    cwd: repo,
    env,
    input: JSON.stringify({ tool: 'claude-code', session: 's', outcome: 'success', signals: [] }),
  })

  const before = JSON.parse(run(['audit', '--json', '--scope', 'user'], { cwd: repo, env }).stdout)
  const rows = Object.fromEntries(before.rows.map((row) => [row.id, row]))
  if (!rows['n-a']) throw new Error('a standalone memory claim is not audited at all')
  if (rows['n-a'].source !== 'memory') throw new Error(`source=${rows['n-a'].source}`)
  if (rows['n-a'].used !== false || rows['n-a'].stale !== true) {
    throw new Error(`unread claim: used=${rows['n-a'].used} stale=${rows['n-a'].stale}`)
  }
  if (rows['n-b'].used !== true || rows['n-b'].stale !== false) {
    throw new Error(`read claim reported stale: used=${rows['n-b'].used} stale=${rows['n-b'].stale}`)
  }

  const text = run(['audit', '--scope', 'user'], { cwd: repo, env }).stdout
  if (!/Unread promoted rule/.test(text)) throw new Error(`the claim is not shown: ${text}`)

  // There is no proposal to roll back, so `--rollback` retires instead.
  run(['audit', '--rollback', '--scope', 'user'], { cwd: repo, env })
  const after = fs
    .readFileSync(memory, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  if (after.find((entry) => entry.id === 'n-a')?.status !== 'retired') throw new Error('the stale claim was not retired')
  if (after.find((entry) => entry.id === 'n-b')?.status !== 'merged') throw new Error('a read claim was retired')
})

check('promote refuses to decide on a store it cannot read', () => {
  const home = path.join(sandbox, 'promotehome')
  const a = path.join(sandbox, 'promoterepo-a')
  const b = path.join(sandbox, 'promoterepo-b')
  for (const dir of [home, a, b]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home }

  for (const root of [a, b]) {
    run(['init', '--json'], { cwd: root, env })
    fs.writeFileSync(
      path.join(root, '.nebis', 'memory.jsonl'),
      JSON.stringify({ id: `m-${path.basename(root)}`, status: 'merged', claim: 'Shared claim.', kind: 'fact' }) + '\n',
    )
  }

  // "Seen in two projects" is a conclusion. Deciding it from the one file that
  // happens to parse would be inventing the second observation.
  fs.writeFileSync(path.join(b, '.nebis', 'memory.jsonl'), '{broken\n')
  const refused = run(['promote', '--projects', `${a},${b}`, '--write'], { cwd: a, env, expectExit: 3 })
  if (!/cannot promote/.test(refused.stderr)) throw new Error(`not a refusal: ${refused.stderr}`)
  if (!refused.stderr.includes(path.join(b, '.nebis', 'memory.jsonl'))) throw new Error('the broken store is not named')
  if (/NEBIS_DEBUG=1/.test(refused.stderr)) throw new Error('reported as a crash')
  if (fs.existsSync(path.join(home, '.nebis', 'memory.jsonl'))) throw new Error('a promotion happened anyway')

  // Repairing the store lets it through.
  fs.writeFileSync(
    path.join(b, '.nebis', 'memory.jsonl'),
    JSON.stringify({ id: 'm-b', status: 'merged', claim: 'Shared claim.', kind: 'fact' }) + '\n',
  )
  const ok = JSON.parse(run(['promote', '--projects', `${a},${b}`, '--write', '--json'], { cwd: a, env }).stdout)
  if (ok.promotions.length !== 1) throw new Error(`promotions=${ok.promotions.length}`)
})

check('status shows history rows, which are never pruned', () => {
  const dir = path.join(sandbox, 'historyrows')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  fs.writeFileSync(
    path.join(dir, '.nebis', 'memory.jsonl'),
    [
      JSON.stringify({ id: 'm-1', status: 'merged', claim: 'live', kind: 'fact' }),
      JSON.stringify({ id: 'm-2', status: 'superseded', claim: 'old', kind: 'fact', supersededBy: 'm-1' }),
      JSON.stringify({ id: 'm-3', status: 'retired', claim: 'gone', kind: 'fact' }),
    ].join('\n') + '\n',
  )

  const status = JSON.parse(run(['status', '--json'], { cwd: dir }).stdout)
  const project = status.scopes.find((scope) => scope.scope === 'project')
  if (project.memory !== 1) throw new Error(`memory=${project.memory}`)
  if (project.memoryRows !== 3) throw new Error(`memoryRows=${project.memoryRows}`)

  // `rollbackMemoryProposal` restores superseded and retired rows, so they stay
  // in the file forever. A live count with no history hides that.
  const text = run(['status'], { cwd: dir }).stdout
  if (!/memory=1 \+2 history/.test(text)) throw new Error(`text: ${text}`)

  // `gc` must not touch them: that would break rollback.
  run(['gc', '--write'], { cwd: dir })
  const rows = fs.readFileSync(path.join(dir, '.nebis', 'memory.jsonl'), 'utf8').split('\n').filter(Boolean)
  if (rows.length !== 3) throw new Error(`gc removed history rows: ${rows.length}`)
})

check('version retention actually prunes, and still keeps rollback targets', () => {
  const dir = path.join(sandbox, 'retention')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const vdir = path.join(dir, '.nebis', 'versions', 'demo')
  fs.mkdirSync(vdir, { recursive: true })
  for (const hash of ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc']) {
    fs.writeFileSync(path.join(vdir, `${hash}.md`), `body ${hash}`)
  }
  fs.writeFileSync(path.join(dir, '.nebis', 'config.json'), JSON.stringify({ VERSION_RETENTION: 1 }))

  // Every real write appends a ledger row with a `before` hash. Pinning all of
  // them pinned every version ever written, so retention could never prune —
  // the same defect `after` had.
  fs.writeFileSync(
    path.join(dir, '.nebis', 'ledger.jsonl'),
    [
      JSON.stringify({ ts: '2026-11-01T00:00:00.000Z', event: 'skill:write', skill: 'demo', reason: 'memory-export', before: 'aaaaaaaaaaaa', after: 'bbbbbbbbbbbb' }),
      JSON.stringify({ ts: '2026-11-02T00:00:00.000Z', event: 'skill:write', skill: 'demo', reason: 'memory-export', before: 'bbbbbbbbbbbb', after: 'cccccccccccc' }),
      JSON.stringify({ ts: '2026-11-03T00:00:00.000Z', event: 'skill:write', skill: 'demo', reason: 'restore:cccccccccccc (manual)', before: 'cccccccccccc', after: 'aaaaaaaaaaaa' }),
    ].join('\n') + '\n',
  )

  const plan = JSON.parse(run(['gc', '--json'], { cwd: dir }).stdout)
  if (plan.counts.versions === 0) throw new Error('retention pruned nothing: every version is pinned')
  // A human restore's previous body stays pinned.
  const pruned = plan.plans.versions.map((file) => path.basename(file, '.md'))
  if (pruned.includes('cccccccccccc')) throw new Error('a restore target was pruned')

  // A version a pending proposal rolls back to stays, even past retention.
  fs.writeFileSync(
    path.join(dir, '.nebis', 'proposals', 'pending', 'p-20261202-102.json'),
    JSON.stringify({
      id: 'p-20261202-102',
      scope: 'skill',
      action: 'amend',
      target: 'demo',
      confidence: 'high',
      claim: 'retention probe',
      evidence: [{ session: 's', step: 1, signal: 'S1' }],
      patch: { after: '---\nname: demo\ndescription: x\n---\nx\n' },
      beforeHash: 'aaaaaaaaaaaa',
    }),
  )
  const withProposal = JSON.parse(run(['gc', '--json'], { cwd: dir }).stdout)
  if (withProposal.plans.versions.some((file) => file.includes('aaaaaaaaaaaa'))) {
    throw new Error('the pending rollback target was pruned')
  }
})

check('a skill write names itself in the ledger', () => {
  const dir = path.join(sandbox, 'ledgername')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const skillDir = path.join(dir, '.nebis', 'skills', 'demo')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: v1\n---\nv1\n')
  run(['versions', 'demo', '--restore', 'aaaaaaaaaaaa'], { cwd: dir, expectExit: 2 })

  const rows = fs
    .readFileSync(path.join(dir, '.nebis', 'ledger.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  // Every other ledger event names itself; a skill write was the one row a
  // reader could not identify.
  const updated = rows.filter((row) => row.skill === 'demo')
  if (updated.length > 0 && updated.every((row) => !row.event)) {
    throw new Error('skill writes are anonymous in the ledger')
  }
})

check('a schedule time that is not a time is reported, not printed into a crontab', () => {
  const dir = path.join(sandbox, 'scheduletime')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const configFile = path.join(dir, '.nebis', 'config.json')

  const schedule = (value) => {
    fs.writeFileSync(configFile, JSON.stringify({ DAILY_BATCH: value }))
    return JSON.parse(run(['schedule', '--json'], { cwd: dir }).stdout).daily.at
  }

  // `schedule` prints these verbatim for a crontab, so a nonsense value is a
  // broken entry rather than something the reader can absorb.
  for (const good of ['22:00', '07:05', '23:59', 'SUN 21:00', 'MON 09:30']) {
    if (schedule(good) !== good) throw new Error(`${good} was rejected`)
  }
  for (const bad of ['25:99', '24:00', '22:60', '2200', 'SUN', '']) {
    if (schedule(bad) !== '22:00') throw new Error(`${bad} was accepted and would break a crontab`)
  }

  fs.writeFileSync(configFile, JSON.stringify({ DAILY_BATCH: '25:99', WEEKLY_REPLAY: 'later' }))
  const status = JSON.parse(run(['status', '--json'], { cwd: dir }).stdout)
  const keys = status.configWarnings.map((item) => item.key).sort()
  if (keys.join(',') !== 'DAILY_BATCH,WEEKLY_REPLAY') throw new Error(`reported: ${keys.join(',')}`)
  const report = JSON.parse(run(['doctor', '--json'], { cwd: dir }).stdout)
  if (report.defects.invalidConfigValues.length !== 2) throw new Error('doctor did not report them')
})

check('a payload with no session id gets its own, not the shared word unknown', () => {
  const dir = path.join(sandbox, 'nosession')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const queue = path.join(dir, '.nebis', 'queue')
  const readSessions = () =>
    fs
      .readdirSync(queue)
      .filter((name) => name.endsWith('.jsonl'))
      .flatMap((name) =>
        fs
          .readFileSync(path.join(queue, name), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line).session),
      )

  for (let i = 0; i < 3; i += 1) {
    run(['hook', '--tool', 'claude-code'], { cwd: dir, input: JSON.stringify({ hook_event_name: 'Stop' }) })
  }
  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({ tool: 'claude-code', outcome: 'failed', signals: [] }),
  })

  const sessions = readSessions()
  if (sessions.length !== 4) throw new Error(`records=${sessions.length}`)
  if (sessions.includes('unknown')) throw new Error('a payload without a session id was recorded as "unknown"')
  // Evidence is de-duplicated by session+step+signal, so two unrelated turns
  // sharing an id would collapse into a single observation.
  if (new Set(sessions).size !== sessions.length) {
    throw new Error(`session ids collide: ${sessions.join(', ')}`)
  }

  // A payload that does carry one keeps it.
  run(['hook', '--tool', 'claude-code'], {
    cwd: dir,
    input: JSON.stringify({ session_id: 'real-session', hook_event_name: 'Stop' }),
  })
  if (!readSessions().includes('real-session')) throw new Error('a real session id was replaced')
})

check('evidence that cites a session the store never saw is escalated', () => {
  const dir = path.join(sandbox, 'fabricevidence')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const write = (id, session) => {
    const file = path.join(dir, `${id}.json`)
    fs.writeFileSync(
      file,
      JSON.stringify({
        id,
        scope: 'memory',
        action: 'add',
        target: 'memory.jsonl',
        confidence: 'high',
        claim: `claim ${id}`,
        evidence: [{ session, step: 1, signal: 'S1' }],
      }),
    )
    return file
  }

  // Nothing observed yet: the kernel cannot vouch either way. It says exactly that
  // (`evidence-unverifiable`) instead of staying quiet — silence read as support —
  // and instead of `evidence-not-observed`, which the empty queue cannot prove.
  // Escalating here is what stops a proposal's risk from depending on unrelated
  // data: it used to be `low` on an empty store and `high` as soon as one
  // unrelated record existed.
  const unverifiable = JSON.parse(run(['propose', '--file', write('p-20261202-142', 'fake-1'), '--json'], { cwd: dir }).stdout)
  if (!unverifiable.escalate.some((reason) => reason.startsWith('evidence-unverifiable(fake-1)'))) {
    throw new Error(`an empty queue did not report that it cannot vouch: ${JSON.stringify(unverifiable.escalate)}`)
  }
  if (unverifiable.escalate.includes('evidence-not-observed(fake-1)')) {
    throw new Error('an empty queue cannot prove a session is fabricated')
  }
  if (unverifiable.risk !== 'high') throw new Error(`an unverifiable claim ranked ${unverifiable.risk}`)

  // An observation exists, and it is not this one: the proposal is resting on
  // evidence the store has never seen.
  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({ tool: 'claude-code', session: 'real-1', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
  })
  const fabricated = JSON.parse(
    run(['propose', '--file', write('p-20261202-143', 'fake-2'), '--json'], { cwd: dir }).stdout,
  )
  if (fabricated.risk !== 'high') throw new Error(`risk=${fabricated.risk}`)
  if (!fabricated.escalate.some((reason) => reason.startsWith('evidence-not-observed(fake-2)'))) {
    throw new Error(`not escalated: ${JSON.stringify(fabricated.escalate)}`)
  }

  // A session the store did see needs no human.
  const observed = JSON.parse(
    run(['propose', '--file', write('p-20261202-144', 'real-1'), '--json'], { cwd: dir }).stdout,
  )
  if (observed.escalate.some((reason) => reason.startsWith('evidence-not-observed'))) {
    throw new Error('an observed session was flagged')
  }
})

check('evidence cannot cite a signal the session never produced', () => {
  const dir = path.join(sandbox, 'signalevidence')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({
      tool: 'claude-code',
      session: 's1',
      outcome: 'failed',
      signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }],
    }),
  })
  const proposeWith = (id, signal) => {
    const file = path.join(dir, `${id}.json`)
    fs.writeFileSync(
      file,
      JSON.stringify({
        id,
        scope: 'memory',
        action: 'add',
        target: 'memory.jsonl',
        confidence: 'high',
        claim: `claim ${id}`,
        evidence: [{ session: 's1', step: 1, signal }],
      }),
    )
    return JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  }

  // The session exists but only ever produced S1.
  const wrong = proposeWith('p-20261202-153', 'S2')
  if (wrong.risk !== 'high') throw new Error(`risk=${wrong.risk}`)
  if (!wrong.escalate.some((reason) => reason.startsWith('evidence-signal-unobserved(s1:S2)'))) {
    throw new Error(`not escalated: ${JSON.stringify(wrong.escalate)}`)
  }

  // The signal it did produce is fine.
  const right = proposeWith('p-20261202-154', 'S1')
  if (right.escalate.some((reason) => reason.startsWith('evidence-signal-unobserved'))) {
    throw new Error(`a real signal was flagged: ${JSON.stringify(right.escalate)}`)
  }

  // A session that produced both accepts either.
  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({
      tool: 'claude-code',
      session: 's2',
      outcome: 'failed',
      signals: [
        { type: 'S1', name: 'a', count: 1 },
        { type: 'S2', name: 'b', count: 1 },
      ],
    }),
  })
  const file = path.join(dir, 'p-20261202-155.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261202-155',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim: 'both signals',
      evidence: [{ session: 's2', step: 1, signal: 'S2' }],
    }),
  )
  const both = JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  if (both.escalate.some((reason) => reason.startsWith('evidence-signal-unobserved'))) {
    throw new Error('a signal that was observed was flagged')
  }
})

check('proposal list says why a pending proposal is high risk', () => {
  const dir = path.join(sandbox, 'listreasons')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({ tool: 'claude-code', session: 's1', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
  })
  const propose = (id, session, signal, extra = {}) => {
    const file = path.join(dir, `${id}.json`)
    fs.writeFileSync(
      file,
      JSON.stringify({
        id,
        scope: 'memory',
        action: 'add',
        target: 'memory.jsonl',
        confidence: 'high',
        claim: `claim ${id}`,
        evidence: [{ session, step: 1, signal }],
        ...extra,
      }),
    )
    run(['propose', '--file', file], { cwd: dir })
  }
  propose('p-20261202-163', 'ghost', 'S1')
  propose('p-20261202-164', 's1', 'S1')

  const text = run(['proposal', 'list'], { cwd: dir }).stdout
  const flagged = text.split('\n').find((line) => line.includes('p-20261202-163'))
  const clean = text.split('\n').find((line) => line.includes('p-20261202-164'))
  // `high` alone sends the reviewer into every file to find out whether this is
  // routine or serious.
  if (!flagged.includes('evidence-not-observed(ghost)')) {
    throw new Error(`the reason is missing from the list: ${flagged}`)
  }
  if (/\[/.test(clean)) throw new Error(`a clean proposal got a reason bracket: ${clean}`)
})

check('a batch that closed without a proposal is reported, not forgotten', () => {
  const dir = path.join(sandbox, 'emptybatch')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const record = (session) =>
    run(['record', '--json', '--source', 'plugin'], {
      cwd: dir,
      input: JSON.stringify({
        tool: 'claude-code',
        session,
        outcome: 'failed',
        signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }],
      }),
    })

  // Five observations open a batch; closing it without filing anything means the
  // loop read the evidence and produced nothing.
  for (let i = 0; i < 5; i += 1) record(`empty${i}`)
  const closed = JSON.parse(run(['reflect', '--done', '--json'], { cwd: dir }).stdout)
  if (closed.produced !== 0) throw new Error(`produced=${closed.produced}`)
  const text = run(['reflect', '--done'], { cwd: dir, expectExit: 2 })
  if (!/no open reflection batch/.test(text.stderr)) throw new Error('closing twice should be a bad invocation')

  const report = JSON.parse(run(['doctor', '--json'], { cwd: dir }).stdout)
  const flagged = report.defects.emptyBatches ?? []
  if (flagged.length !== 1) throw new Error(`emptyBatches=${flagged.length}`)
  if (flagged[0].records !== 5) throw new Error(`records=${flagged[0].records}`)
  const doctorText = run(['doctor'], { cwd: dir }).stdout
  if (!/closed without a proposal/.test(doctorText)) throw new Error('doctor hides the empty batch')

  // A batch that did produce a proposal records it and is not flagged.
  for (let i = 0; i < 5; i += 1) record(`full${i}`)
  const file = path.join(dir, 'p.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261202-172',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim: 'From the batch.',
      evidence: [{ session: 'full0', step: 1, signal: 'S1' }],
    }),
  )
  run(['propose', '--file', file], { cwd: dir })
  const productive = JSON.parse(run(['reflect', '--done', '--json'], { cwd: dir }).stdout)
  if (productive.produced !== 1) throw new Error(`produced=${productive.produced}`)
  const after = JSON.parse(run(['doctor', '--json'], { cwd: dir }).stdout)
  if ((after.defects.emptyBatches ?? []).length !== 1) {
    throw new Error(`a productive batch was flagged: ${JSON.stringify(after.defects.emptyBatches)}`)
  }

  // Empty history that later recovered is a note, not a warning: the loop is
  // producing again.
  for (let i = 0; i < 5; i += 1) record(`later${i}`)
  fs.writeFileSync(
    path.join(dir, 'later.json'),
    JSON.stringify({
      id: 'p-20261202-173',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim: 'A later batch produced something.',
      evidence: [{ session: 'later0', step: 1, signal: 'S1' }],
    }),
  )
  run(['propose', '--file', path.join(dir, 'later.json')], { cwd: dir })
  run(['reflect', '--done'], { cwd: dir })
  const recovered = JSON.parse(run(['doctor', '--json'], { cwd: dir }).stdout)
  if (recovered.defects.emptyStreak !== 0) {
    throw new Error(`a recovered loop reported a streak of ${recovered.defects.emptyStreak}`)
  }
  const recoveredText = run(['doctor'], { cwd: dir }).stdout
  if (!/note — 1 reflection batch/.test(recoveredText)) {
    throw new Error(`a recovered loop should be a note: ${recoveredText}`)
  }
  if (/WARNING — \d+ reflection batch/.test(recoveredText)) {
    throw new Error('a recovered loop is still shouted about')
  }

  // Retention deletes the batch files. Without a surviving verdict, a loop that
  // has been idle for months looks healthy the moment gc runs.
  fs.writeFileSync(path.join(dir, '.nebis', 'config.json'), JSON.stringify({ BATCH_RETENTION_DAYS: 30 }))
  run(['gc', '--write'], { cwd: dir })
  const batchesLeft = fs.existsSync(path.join(dir, '.nebis', 'batches'))
    ? fs.readdirSync(path.join(dir, '.nebis', 'batches')).length
    : 0
  const kept = JSON.parse(run(['doctor', '--json'], { cwd: dir }).stdout).defects.emptyBatches ?? []
  if (batchesLeft === 0) {
    if (kept.length !== 1) throw new Error(`the verdict vanished with the file: ${kept.length}`)
    if (kept[0].source !== 'ledger') throw new Error(`source=${kept[0].source}`)
  }
})

check('a batch gets one verdict, however many times gc runs', () => {
  const dir = path.join(sandbox, 'verdictonce')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  for (let i = 0; i < 5; i += 1) {
    run(['record', '--json', '--source', 'plugin'], {
      cwd: dir,
      input: JSON.stringify({
        tool: 'claude-code',
        session: `v${i}`,
        outcome: 'failed',
        signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }],
      }),
    })
  }
  run(['reflect', '--done'], { cwd: dir })

  const bdir = path.join(dir, '.nebis', 'batches')
  const past = new Date(Date.now() - 400 * 86400000)
  for (const name of fs.readdirSync(bdir)) fs.utimesSync(path.join(bdir, name), past, past)

  // A deletion that fails leaves the file in place, so a naive implementation
  // writes a fresh verdict on every run and one batch is counted three times.
  const writable = !(process.getuid?.() === 0)
  if (writable) fs.chmodSync(bdir, 0o555)
  try {
    run(['gc', '--write'], { cwd: dir, expectExit: writable ? 1 : 0 })
    run(['gc', '--write'], { cwd: dir, expectExit: writable ? 1 : 0 })
  } finally {
    if (writable) fs.chmodSync(bdir, 0o755)
  }

  const rows = fs
    .readFileSync(path.join(dir, '.nebis', 'ledger.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.event === 'batch:pruned')
  const ids = rows.map((row) => row.id)
  if (new Set(ids).size !== ids.length) throw new Error(`duplicate verdicts: ${ids.join(', ')}`)
  if (rows.length !== 1) throw new Error(`expected one verdict, got ${rows.length}`)

  const report = JSON.parse(run(['doctor', '--json'], { cwd: dir }).stdout).defects
  if (report.emptyBatches.length !== 1) throw new Error(`counted ${report.emptyBatches.length} times`)

  // A store that already holds duplicates (written before this rule) is
  // collapsed by id rather than reported twice.
  const ledger = path.join(dir, '.nebis', 'ledger.jsonl')
  const [row] = rows
  fs.appendFileSync(ledger, JSON.stringify({ ...row, ts: new Date().toISOString() }) + '\n')
  const deduped = JSON.parse(run(['doctor', '--json'], { cwd: dir }).stdout).defects
  if (deduped.emptyBatches.length !== 1) {
    throw new Error(`an existing duplicate was counted twice: ${deduped.emptyBatches.length}`)
  }
})

check('skills says which copy of a shadowed name is loaded', () => {
  const home = path.join(sandbox, 'shadowhome')
  const repo = path.join(sandbox, 'shadowrepo')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--json'], { cwd: repo, env })
  run(['init', '--scope', 'user', '--json'], { cwd: repo, env })

  const write = (root, name) => {
    const dir = path.join(root, '.nebis', 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} in ${root}\n---\nbody\n`)
  }
  write(repo, 'demo')
  write(home, 'demo')
  write(repo, 'solo')

  const text = run(['skills'], { cwd: repo, env }).stdout
  const lines = text.split('\n')
  const projectDemo = lines.find((line) => line.startsWith('project') && line.includes('demo'))
  const userDemo = lines.find((line) => line.startsWith('user') && line.includes('demo'))
  // Listing the name twice without saying which copy runs invites editing the
  // one that never loads.
  if (!/shadows user/.test(projectDemo)) throw new Error(`project copy does not say it wins: ${projectDemo}`)
  if (!/shadowed by project/.test(userDemo)) throw new Error(`user copy does not say it loses: ${userDemo}`)
  const solo = lines.find((line) => line.includes('solo'))
  if (/shadow/i.test(solo)) throw new Error(`an unshadowed skill was annotated: ${solo}`)

  const rows = JSON.parse(run(['skills', '--json'], { cwd: repo, env }).stdout)
  const byScope = Object.fromEntries(rows.map((row) => [row.scope, row]))
  if (byScope.project.notes.demo.shadows[0] !== 'user') throw new Error('project notes missing')
  if (byScope.user.notes.demo.shadowedBy !== 'project') throw new Error('user notes missing')
})

check('export says when the copy it links will not be loaded', () => {
  const home = path.join(sandbox, 'exportshadowhome')
  const repo = path.join(sandbox, 'exportshadowrepo')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--json'], { cwd: repo, env })
  run(['init', '--scope', 'user', '--json'], { cwd: repo, env })

  const write = (root, body) => {
    const dir = path.join(root, '.nebis', 'skills', 'demo')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: demo\ndescription: ${body}\n---\n${body}\n`)
  }
  write(repo, 'project copy')
  write(home, 'user copy')

  // Exporting the user copy links a file the agent never loads in this repo.
  const userPlan = JSON.parse(
    run(['export', '--write', '--scope', 'user', '--tool', 'agents', '--json'], { cwd: repo, env }).stdout,
  )
  if (!/shadowed by the project copy/.test(userPlan.plans[0].note ?? '')) {
    throw new Error(`no shadow note: ${JSON.stringify(userPlan.plans[0].note)}`)
  }
  const userText = run(['export', '--scope', 'user', '--tool', 'agents'], { cwd: repo, env }).stdout
  if (!/shadowed by the project copy/.test(userText)) throw new Error('the note is missing from the text view')

  const projectPlan = JSON.parse(
    run(['export', '--write', '--scope', 'project', '--tool', 'agents', '--json'], { cwd: repo, env }).stdout,
  )
  if (!/shadows the user-scope copy/.test(projectPlan.plans[0].note ?? '')) {
    throw new Error(`no shadows note: ${JSON.stringify(projectPlan.plans[0].note)}`)
  }

  // With only one copy there is nothing to say.
  fs.rmSync(path.join(home, '.nebis', 'skills', 'demo'), { recursive: true })
  const single = JSON.parse(
    run(['export', '--write', '--scope', 'project', '--tool', 'agents', '--json'], { cwd: repo, env }).stdout,
  )
  if (single.plans[0].note) throw new Error(`an unshadowed export got a note: ${single.plans[0].note}`)
})

check('doctor states its verdict at the top, in both views', () => {
  const dir = path.join(sandbox, 'doctorverdict')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })

  // One problem, deliberately placed where the report is long.
  const skillDir = path.join(dir, '.nebis', 'skills', 'binary')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), Buffer.from([0xff, 0xfe, 0x41]))

  const text = run(['doctor'], { cwd: dir }).stdout
  const head = text.split('\n').slice(0, 4).join('\n')
  // The warnings sit below two tables and a page of adapter notes, so the
  // answer to "is anything wrong?" has to be near the top.
  if (!/problems: \d+ — .*unusable skill 1/.test(head)) throw new Error(`no verdict near the top:\n${head}`)

  const json = JSON.parse(run(['doctor', '--json'], { cwd: dir }).stdout)
  if (!json.problems || typeof json.problems.total !== 'number') throw new Error('the JSON has no summary')
  if (json.problems.total !== json.problems.groups.reduce((sum, group) => sum + group.count, 0)) {
    throw new Error('the total disagrees with the groups')
  }
  if (!json.problems.groups.some((group) => group.key === 'unusableSkills' && group.count === 1)) {
    throw new Error(`the unusable skill is not in the summary: ${JSON.stringify(json.problems.groups)}`)
  }

  // A clean store still says so rather than staying silent.
  const clean = path.join(sandbox, 'doctorverdict-clean')
  fs.mkdirSync(clean)
  run(['init', '--json'], { cwd: clean })
  const cleanOut = JSON.parse(run(['doctor', '--json'], { cwd: clean }).stdout)
  const cleanText = run(['doctor'], { cwd: clean }).stdout
  if (cleanOut.problems.groups.length > 0) {
    // Only plugin-not-installed is expected here; assert the counts agree.
    if (cleanOut.problems.total !== cleanOut.problems.groups.reduce((sum, g) => sum + g.count, 0)) {
      throw new Error('the clean total disagrees with its groups')
    }
  }
  if (!/problems: (none|\d+ —)/.test(cleanText)) throw new Error('no verdict line on a clean store')
})


check('every warning the text shows is also in the JSON', () => {
  // Two rounds in a row a field was printed in the text view and dropped by the
  // JSON projection. Rather than patch a third case, assert the invariant: a
  // message the reader is shown has to exist in the machine-readable view too.
  const home = path.join(sandbox, 'viewshome')
  const repo = path.join(sandbox, 'viewsrepo')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  // A pinned PATH, on purpose. With the inherited one this check's input depended
  // on how the suite was started: `npm test` prepends `node_modules/.bin` (where
  // the workspace `nebis` bin lives), so `doctor` saw the kernel on PATH and the
  // "not on PATH" warning never rendered; a direct `node test/smoke.mjs` rendered
  // it and failed, because the advice was text-only. A check about what the two
  // views say must not silently change what it is looking at with the caller's
  // shell — and the branch it skipped is the one this guard exists for.
  const env = { ...process.env, HOME: home, PATH: '/usr/bin:/bin' }
  run(['init', '--json'], { cwd: repo, env })
  run(['init', '--scope', 'user', '--json'], { cwd: repo, env })

  const squash = (value) => String(value).replace(/\s+/g, ' ')
  const normalise = (line) =>
    squash(line)
      .replace(/^\s*(WARNING|note)\s*[:—-]\s*/, '')
      .replace(/^\s*skipped\s+/, '')
      .replace(/^\s*!\s*/, '')
      .replace(/^\s+/, '')
      .trim()

  const assertAgree = (label, args, cwd = repo) => {
    // Both views print whatever the exit code is (export/adapters refuse with
    // 5); this compares output, not status.
    const text = runAny([...args], { cwd, env })
    const json = squash(runAny([...args, '--json'], { cwd, env }))
    // A warning is either a one-line message or a heading followed by indented
    // items (a path per line). Both forms carry data the JSON must also have.
    const raw = text.split('\n')

    const messages = []
    for (let i = 0; i < raw.length; i += 1) {
      const line = raw[i]
      if (/^\s+!\s/.test(line)) {
        messages.push(normalise(line))
        continue
      }
      // `promote` says `skipped <claim>: <reason>` — the same kind of annotation.
      if (/^\s+skipped\b/.test(line)) {
        messages.push(normalise(line))
        continue
      }
      if (!/^\s*(WARNING|note)\b/.test(line)) continue
      const heading = normalise(line)
      if (!heading.endsWith(':')) {
        messages.push(heading)
        continue
      }
      // Heading: compare the items beneath it, not the heading itself.
      for (let j = i + 1; j < raw.length; j += 1) {
        if (raw[j].trim() === '') break
        if (!/^\s+\S/.test(raw[j])) break
        messages.push(normalise(raw[j]))
      }
    }
    // `- item` is a bullet (pure presentation); `--command` is not.
    const compared = messages.filter((line) => line.length > 12 && !/^-\s/.test(line))
    const lowerJson = json.toLowerCase()
    for (const message of compared) {
      // A composed line ("scope/name  detail") cannot appear verbatim in a
      // structured JSON, so the invariant is that every significant word the
      // reader is shown also exists somewhere in the machine-readable view.
      const words = message
        .toLowerCase()
        // `/` separates the parts of a path or a `scope/name` pair, which a
        // structured JSON stores as separate fields.
        .split(/[^a-z0-9_.-]+/)
        .filter((word) => word.length >= 4)
      const missing = words.filter((word) => !lowerJson.includes(word))
      if (missing.length > 0) {
        throw new Error(
          `${label}: "${message.slice(0, 60)}…" is in the text but its words ${JSON.stringify(missing)} are not in --json`,
        )
      }
    }
    if (process.env.NEBIS_DEBUG_VIEWS === '1') {
      process.stderr.write(`${label}: ${compared.length} message(s)\n`)
      for (const message of compared) process.stderr.write(`  · ${message.slice(0, 70)}\n`)
    }
    return compared.length
  }

  // A store with several simultaneous problems, so most warnings fire.
  const skillDir = path.join(repo, '.nebis', 'skills', 'binary')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), Buffer.from([0xff, 0xfe, 0x41]))
  fs.writeFileSync(path.join(repo, '.nebis', 'proposals', 'pending', 'p-20261202-777.json'), '{broken\n')
  // A torn replay task makes `replay` warn; a bad config value makes `status`.
  fs.mkdirSync(path.join(repo, '.nebis', 'replay', 'tasks'), { recursive: true })
  fs.writeFileSync(path.join(repo, '.nebis', 'replay', 'tasks', 'rt-torn.json'), '{broken\n')
  // A merge conflict and a .gitignore that predates the latest machine-local
  // entry: the two team-shaped problems `doctor` reports, so the comparison
  // below covers their text as well.
  const conflictedDir = path.join(repo, '.nebis', 'skills', 'conflicted')
  fs.mkdirSync(conflictedDir, { recursive: true })
  fs.writeFileSync(
    path.join(conflictedDir, 'SKILL.md'),
    '---\nname: conflicted\ndescription: two sides\n---\n<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> origin/main\n',
  )
  fs.writeFileSync(
    path.join(repo, '.nebis', 'replay', 'tasks', 'rt-conflict.json'),
    '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> origin/main\n',
  )
  const ignoreFile = path.join(repo, '.nebis', '.gitignore')
  fs.writeFileSync(ignoreFile, fs.readFileSync(ignoreFile, 'utf8').replace('replay/candidates/\n', ''))
  const configFile = path.join(repo, '.nebis', 'config.json')
  const config = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {}
  fs.writeFileSync(configFile, JSON.stringify({ ...config, DAILY_BATCH: '25:99' }))

  // A shadowed skill makes `export` print its `!` note, so the comparison has an
  // annotation to find as well as warnings.
  const writeSkill = (root) => {
    const dir = path.join(root, '.nebis', 'skills', 'demo')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: demo\ndescription: shadowed\n---\nbody\n')
  }
  writeSkill(repo)
  writeSkill(home)

  let checked = 0
  checked += assertAgree('doctor', ['doctor'])
  checked += assertAgree('status', ['status'])
  checked += assertAgree('gc', ['gc'])
  checked += assertAgree('proposal list', ['proposal', 'list'])
  checked += assertAgree('replay', ['replay'])
  checked += assertAgree('export', ['export', '--scope', 'user', '--tool', 'agents'])
  checked += assertAgree('adapters', ['adapters', '--apply', '--tool', 'claude-code', '--command', '/tmp/bin/nebis'])

  // The usage log has its own warning pair; both views carry it.
  const usageStore = path.join(sandbox, 'viewsusage')
  fs.mkdirSync(usageStore)
  run(['init', '--json'], { cwd: usageStore, env })
  fs.writeFileSync(path.join(usageStore, '.nebis', 'usage.jsonl'), '{broken\n')
  checked += assertAgree('usage', ['usage'], usageStore)
  checked += assertAgree('audit', ['audit'], usageStore)

  // `promote` prints `skipped` lines: a claim a human retired in user scope must
  // not come back, and the run says so.
  const promoteA = path.join(sandbox, 'viewspromote-a')
  const promoteB = path.join(sandbox, 'viewspromote-b')
  for (const root of [promoteA, promoteB]) {
    fs.mkdirSync(root, { recursive: true })
    run(['init', '--json'], { cwd: root, env })
    fs.writeFileSync(
      path.join(root, '.nebis', 'memory.jsonl'),
      JSON.stringify({ id: `m-${path.basename(root)}`, status: 'merged', claim: 'Shared retired claim.', kind: 'fact' }) + '\n',
    )
  }
  fs.mkdirSync(path.join(promoteA, '.nebis', 'memory.jsonl') ? promoteA : promoteA, { recursive: true })
  fs.writeFileSync(
    path.join(home, '.nebis', 'memory.jsonl'),
    JSON.stringify({ id: 'm-user', status: 'retired', claim: 'Shared retired claim.', kind: 'fact' }) + '\n',
  )
  checked += assertAgree('promote', ['promote', '--projects', `${promoteA},${promoteB}`], promoteA)

  // A corrupt batch: `doctor` used to die on it, and the warning that replaced
  // the crash has to be in both views.
  const corruptStore = path.join(sandbox, 'viewscorrupt')
  fs.mkdirSync(corruptStore)
  run(['init', '--json'], { cwd: corruptStore, env })
  fs.writeFileSync(path.join(corruptStore, '.nebis', 'batch.json'), '{broken')
  checked += assertAgree('doctor (corrupt batch)', ['doctor'], corruptStore)

  // A vacuous guard is worse than none: require most commands to contribute.
  if (checked < 8) throw new Error(`only ${checked} message(s) were compared; the assertion is weak`)
})

check('replay runs its command through a shell that exists on this platform', () => {
  const dir = path.join(sandbox, 'replayshell')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  fs.writeFileSync(
    path.join(dir, '.nebis', 'replay', 'tasks', 'rt-shell.json'),
    JSON.stringify({
      id: 'rt-shell',
      target: 'shell',
      score: { type: 'exit' },
      runs: 3,
      baseline: { cmd: 'true' },
      candidate: { cmd: 'true' },
    }),
  )
  const out = JSON.parse(run(['replay', 'run', 'rt-shell', '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  // `/bin/sh` is hard-coded nowhere: on Windows it does not exist, and the run
  // failed with ENOENT before the command started.
  if (out.warnings.some((warning) => /could not be executed/.test(warning))) {
    throw new Error(`the shell could not be started: ${JSON.stringify(out.warnings)}`)
  }
  if (out.warnings.length > 0) throw new Error(`unexpected warnings: ${JSON.stringify(out.warnings)}`)
  if (out.baseline.results.some((result) => result.runError)) {
    throw new Error(`a run failed to execute: ${JSON.stringify(out.baseline.results)}`)
  }

  const source = fs.readFileSync(path.join(REPO, 'packages', 'cli', 'src', 'replay.ts'), 'utf8')
  if (/spawnSync\('\/bin\/sh'/.test(source)) throw new Error("the shell path is hard-coded to '/bin/sh'")
  if (!/process\.platform === 'win32'/.test(source)) throw new Error('no Windows branch for the shell')
})

check('the ledger remembers a run whose file retention deleted, and what it measured', () => {
  // `replay/runs/` is pruned by `REPLAY_RETENTION_DAYS`; the ledger is not. So the
  // only surviving answer to "how many times was this same measurement attempted"
  // after a prune is the ledger — and it can only answer it if the append-only
  // line records which measurement the run belonged to.
  const dir = path.join(sandbox, 'replayledger')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  fs.mkdirSync(path.join(dir, '.nebis', 'replay', 'tasks'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, '.nebis', 'replay', 'tasks', 'rt-ledger.json'),
    JSON.stringify({
      id: 'rt-ledger',
      target: 'ledger-target',
      score: { type: 'exit' },
      runs: 3,
      baseline: { cmd: 'true' },
      candidate: { cmd: 'true' },
    }),
  )
  run(['replay', 'run', 'rt-ledger', '--json', '--allow-unsafe-local'], { cwd: dir })
  run(['replay', 'run', 'rt-ledger', '--json', '--allow-unsafe-local'], { cwd: dir })

  const ledgerFile = path.join(dir, '.nebis', 'ledger.jsonl')
  const rows = fs
    .readFileSync(ledgerFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((row) => row.event === 'replay:run')
  if (rows.length !== 2) throw new Error(`ledger rows: ${rows.length}`)
  for (const row of rows) {
    if (typeof row.taskHash !== 'string') throw new Error(`a run line lost its taskHash: ${JSON.stringify(row)}`)
    // `null` is an answer ("this run named no artifact"); the key has to be there.
    if (!Object.prototype.hasOwnProperty.call(row, 'candidateHash')) throw new Error(`no candidateHash key: ${JSON.stringify(row)}`)
    if (!Object.prototype.hasOwnProperty.call(row, 'targetHash')) throw new Error(`no targetHash key: ${JSON.stringify(row)}`)
  }

  // A row written before the kernel recorded those fields cannot be placed. It is
  // counted and said to be unplaced rather than grouped under a made-up name.
  fs.appendFileSync(
    ledgerFile,
    JSON.stringify({ ts: new Date().toISOString(), scope: 'project', event: 'replay:run', id: 'r-old', task: 'rt-ledger', verdict: 'tie' }) + '\n',
  )

  let listing = JSON.parse(run(['replay', '--json'], { cwd: dir }).stdout)
  if (listing.ledger.runs !== 3 || listing.ledger.unplaced !== 1) throw new Error(JSON.stringify(listing.ledger))
  if (listing.ledger.measurements.length !== 1 || listing.ledger.measurements[0].runs !== 2) {
    throw new Error(`measurements: ${JSON.stringify(listing.ledger.measurements)}`)
  }
  // The legacy row names a run the store does not hold, so it is one run the files
  // no longer cover — the count is by id, not by subtracting totals.
  if (listing.pruned !== 1) throw new Error(`pruned=${listing.pruned}`)

  // Now delete the run files, which is what retention would do. The count has to
  // survive them, and the text view has to say where it came from.
  for (const name of fs.readdirSync(path.join(dir, '.nebis', 'replay', 'runs'))) {
    if (name.endsWith('.json')) fs.rmSync(path.join(dir, '.nebis', 'replay', 'runs', name))
  }
  listing = JSON.parse(run(['replay', '--json'], { cwd: dir }).stdout)
  if (listing.runs.length !== 0) throw new Error('the run files were not deleted by the test')
  if (listing.ledger.runs !== 3 || listing.ledger.measurements[0].runs !== 2) {
    throw new Error(`the ledger forgot the runs: ${JSON.stringify(listing.ledger)}`)
  }
  if (listing.pruned !== 3) throw new Error(`pruned=${listing.pruned}`)
  const text = run(['replay'], { cwd: dir }).stdout
  if (!/the ledger records 3 replay run\(s\); 3 are no longer in replay\/runs\//.test(text)) {
    throw new Error(`the text view does not say where the count came from: ${text}`)
  }
  if (!/1 predate the grouping fields/.test(text)) throw new Error(`unplaced rows are not admitted: ${text}`)
})

check('an atomic write leaves no temp file behind', () => {
  const dir = path.join(sandbox, 'atomicwrite')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })

  // Writes go through tmp+rename all over the store: counter, batch, memory.
  for (let i = 0; i < 5; i += 1) {
    run(['record', '--json', '--source', 'plugin'], {
      cwd: dir,
      input: JSON.stringify({
        tool: 'claude-code',
        session: `atomic${i}`,
        outcome: 'failed',
        signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }],
      }),
    })
  }
  run(['reflect', '--done'], { cwd: dir })

  const leftovers = []
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.tmp-/.test(entry.name)) leftovers.push(full)
    }
  }
  walk(path.join(dir, '.nebis'))
  // A failed rename must not leave its half-written copy where gc and the
  // readers will trip over it.
  if (leftovers.length > 0) throw new Error(`temp files left behind: ${leftovers.join(', ')}`)
})

check('export uses a link type the platform can actually create', () => {
  const source = fs.readFileSync(path.join(REPO, 'packages', 'cli', 'src', 'export.ts'), 'utf8')
  // A directory symlink on Windows needs Developer Mode or elevation, which
  // would make `export` unusable there; a junction needs neither but needs an
  // absolute target.
  if (!/windows \? 'junction' : 'dir'/.test(source)) throw new Error('no junction branch for Windows')
  if (!/windows \? sourceReal : relative/.test(source)) throw new Error('the junction target is not absolute')
  if (!/cannot create a directory link here/.test(source)) {
    throw new Error('a refused link creation has no advice')
  }

  // On this platform the relative form is used and still resolves.
  const dir = path.join(sandbox, 'linktype')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const skillDir = path.join(dir, '.nebis', 'skills', 'demo')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: d\n---\nb\n')
  run(['export', '--write', '--tool', 'agents'], { cwd: dir })
  const link = path.join(dir, '.agents', 'skills', 'demo')
  if (!fs.existsSync(link)) throw new Error('the link was not created')
  if (process.platform !== 'win32' && path.isAbsolute(fs.readlinkSync(link))) {
    throw new Error('POSIX should keep the relative link so the repo can move')
  }
})

check('a hook command survives a path the shell would expand', () => {
  const dir = path.join(sandbox, 'quotepath')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })

  // One script per awkward directory, each reporting how it was reached.
  const awkwards = ['bin dir', 'q$d', "it's", 'back`tick']
  const scripts = []
  for (const name of awkwards) {
    const quotaDir = path.join(dir, name)
    fs.mkdirSync(quotaDir, { recursive: true })
    const file = path.join(quotaDir, 'nebis')
    fs.writeFileSync(file, '#!/bin/sh\necho "invoked:$0"\n')
    fs.chmodSync(file, 0o755)
    scripts.push(file)
  }

  const wire = fs.readFileSync(path.join(REPO, 'packages', 'cli', 'src', 'wire.ts'), 'utf8')
  if (!/[^\\]\$|backtick/.test(wire) && !/quoteCommand/.test(wire)) throw new Error('quoteCommand is gone')

  // Round-trip each path through the real shell: the old quoting left `$` and
  // backticks unquoted, so `/tmp/q$d` became `/tmp/q` and a backtick was
  // executed as a command substitution.
  for (const script of scripts) {
    const command = `${wireQuote(script, REPO)} logged`
    const result = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`${script}: shell exited ${result.status}: ${result.stderr}`)
    if (!result.stdout.includes(`invoked:${script}`)) {
      throw new Error(`${script} was not reached literally: ${result.stdout.trim()}`)
    }
  }

  // And nebis still recognises the entries it writes: a quoted command must not
  // break idempotency, or every `adapters --apply` would rewrite the file.
  const home = path.join(dir, 'home')
  fs.mkdirSync(home, { recursive: true })
  const env = { ...process.env, HOME: home }
  // What nebis would itself write for that path: `--command` is taken verbatim,
  // so the quoted form is exactly what the hook command builder produces.
  const awkward = path.join(dir, 'bin dir', 'nebis')
  const quoted = wireQuote(awkward) + ' hook --tool claude-code'
  // `--write`, or every run is a dry run and the second would say `create` again.
  const args = ['adapters', '--apply', '--write', '--scope', 'user', '--tool', 'claude-code', '--command', 'x', '--json']
  const applyWith = (command) => {
    const list = args.slice()
    list[list.indexOf('x')] = command
    return JSON.parse(run(list, { cwd: dir, env }).stdout)
  }
  const written = applyWith(quoted)
  if (written.plans[0].action !== 'create') throw new Error(`create=${written.plans[0].action}`)
  const again = applyWith(quoted)
  if (again.plans[0].action !== 'unchanged') {
    throw new Error(`a quoted command was not recognised on the second run: ${again.plans[0].action}`)
  }
  const removed = JSON.parse(
    run(['adapters', '--uninstall', '--scope', 'user', '--tool', 'claude-code', '--json'], { cwd: dir, env }).stdout,
  )
  if (removed.plans[0].action !== 'update') throw new Error(`uninstall=${removed.plans[0].action}`)
})

check('a redirect is recognised even when lstat calls it a directory', () => {
  const dir = path.join(sandbox, 'redirectid')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const skillDir = path.join(dir, '.nebis', 'skills', 'demo')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: d\n---\nb\n')

  // `isSymbolicLink()` is not enough on Windows: whether a directory junction is
  // reported as a symlink has varied, and if it is reported as a directory then
  // nebis calls its own link a conflict and refuses to remove it.
  const source = fs.readFileSync(path.join(REPO, 'packages', 'cli', 'src', 'export-primitives.ts'), 'utf8')
  if (!/function isLink\(/.test(source)) throw new Error('no redirect-aware check')
  if (!/realOrSelf\(dest\) !== directPath\(dest\)/.test(source)) {
    throw new Error('the redirect check must resolve the parent without following the last component')
  }

  // Behaviour: our own link is unchanged then removed; someone else's directory
  // is left alone.
  run(['export', '--write', '--tool', 'agents'], { cwd: dir })
  const link = path.join(dir, '.agents', 'skills', 'demo')
  if (!fs.existsSync(link)) throw new Error('no link created')
  const second = JSON.parse(run(['export', '--write', '--tool', 'agents', '--json'], { cwd: dir }).stdout)
  if (second.plans[0].action !== 'unchanged') throw new Error(`second run=${second.plans[0].action}`)
  const removed = JSON.parse(
    run(['export', '--write', '--uninstall', '--tool', 'agents', '--json'], { cwd: dir }).stdout,
  )
  if (removed.plans[0].action !== 'remove') throw new Error(`uninstall=${removed.plans[0].action}`)

  fs.mkdirSync(link, { recursive: true })
  fs.writeFileSync(path.join(link, 'mine.txt'), 'not ours')
  // A refused path is exit 5; the plan still prints.
  const conflict = JSON.parse(
    run(['export', '--write', '--tool', 'agents', '--json'], { cwd: dir, expectExit: 5 }).stdout,
  )
  if (conflict.plans[0].action !== 'conflict') throw new Error(`a real directory was not respected: ${conflict.plans[0].action}`)
  // `skip` is not a refusal (nothing was asked for that could not be done), so
  // only `conflict`/`error` raise the exit code.
  const skipped = JSON.parse(
    run(['export', '--write', '--uninstall', '--tool', 'agents', '--json'], { cwd: dir }).stdout,
  )
  if (skipped.plans[0].action !== 'skip') throw new Error(`uninstall touched a foreign directory: ${skipped.plans[0].action}`)
  if (!fs.existsSync(path.join(link, 'mine.txt'))) throw new Error('a foreign file was removed')
})

finish()

