#!/usr/bin/env node
/**
 * The registry, end to end, against real directories.
 *
 * No network and no fixtures on disk beyond what the test writes itself: the
 * whole point of this package is that it reads the documented store format, so
 * the test builds that format by hand rather than through the kernel.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { planPublish, previousGovernance } from '../dist/plan.js'
import { readStore, storeRoot } from '../dist/store.js'

const BIN = path.resolve(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'nebis-registry.mjs')
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-registry-'))

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ok    ${name}\n`)
  } catch (err) {
    failed += 1
    process.stdout.write(`  FAIL  ${name}\n        ${String(err.message).split('\n')[0]}\n`)
  }
}

function run(args, { cwd = sandbox, expectExit = 0 } = {}) {
  let stdout = ''
  let stderr = ''
  let code = 0
  try {
    stdout = execFileSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    code = err.status ?? 1
    stdout = err.stdout ?? ''
    stderr = err.stderr ?? ''
  }
  if (code !== expectExit) {
    throw new Error(`expected exit ${expectExit}, got ${code}: ${stderr.trim()}`)
  }
  return { code, stdout, stderr }
}

function runJson(args, opts = {}) {
  return JSON.parse(run([...args, '--json'], opts).stdout)
}

/** A store root holding the given skills, written by hand. */
function makeStore(name, skills, memory = []) {
  const root = path.join(sandbox, name)
  fs.mkdirSync(path.join(root, '.nebis', 'skills'), { recursive: true })
  for (const [skill, body] of Object.entries(skills)) {
    const dir = path.join(root, '.nebis', 'skills', skill)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), body ?? skillBody(skill, `${skill} description`))
  }
  fs.writeFileSync(
    path.join(root, '.nebis', 'memory.jsonl'),
    memory.map((entry) => JSON.stringify(entry)).join('\n') + (memory.length > 0 ? '\n' : ''),
  )
  return root
}

const skillBody = (name, description, extra = '') =>
  `---\nname: ${name}\ndescription: ${description}\n${extra}---\nbody of ${name}\n`

process.stdout.write(`\nnebis registry — ${sandbox}\n\n`)

check('a store root resolves from a checkout or from the store itself', () => {
  const repo = makeStore('resolve', { demo: undefined })
  const fromRepo = storeRoot(repo, { cwd: sandbox })
  const fromStore = storeRoot(path.join(repo, '.nebis'), { cwd: sandbox })
  if (fromRepo !== path.join(repo, '.nebis')) throw new Error(`from repo: ${fromRepo}`)
  if (fromStore !== path.join(repo, '.nebis')) throw new Error(`from store: ${fromStore}`)
  if (storeRoot(path.join(sandbox, 'nowhere'), { cwd: sandbox }) !== null) {
    throw new Error('a directory that is not a store resolved anyway')
  }
})

check('reading a store keeps what is usable and names what is not', () => {
  const root = path.join(sandbox, 'reading', '.nebis')
  fs.mkdirSync(path.join(root, 'skills', 'good'), { recursive: true })
  fs.writeFileSync(path.join(root, 'skills', 'good', 'SKILL.md'), skillBody('good', 'fine'))
  // A body whose frontmatter names a different skill: a host would not load it.
  fs.mkdirSync(path.join(root, 'skills', 'mismatch'), { recursive: true })
  fs.writeFileSync(path.join(root, 'skills', 'mismatch', 'SKILL.md'), skillBody('other', 'x'))
  // A merge conflict outside a fence.
  fs.mkdirSync(path.join(root, 'skills', 'conflicted'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'skills', 'conflicted', 'SKILL.md'),
    `---\nname: conflicted\ndescription: x\n---\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> origin/main\n`,
  )
  // The same marker inside a fence is documentation, not a conflict.
  fs.mkdirSync(path.join(root, 'skills', 'documented'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'skills', 'documented', 'SKILL.md'),
    '---\nname: documented\ndescription: x\n---\n```\n<<<<<<< HEAD\n```\n',
  )
  fs.writeFileSync(
    path.join(root, 'memory.jsonl'),
    [
      { id: 'm1', status: 'merged', claim: 'active claim' },
      { id: 'm2', status: 'merged', claim: 'expired claim', validUntil: '2020-01-01' },
      { id: 'm3', status: 'merged', claim: 'future claim', validFrom: '2999-01-01' },
      { id: 'm4', status: 'retired', claim: 'retired claim' },
      { id: 'm5', status: 'merged', claim: 'torn row' },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n') + '\n{bad json\n',
  )

  const store = readStore(root)
  const names = [...store.skills.keys()].sort()
  if (names.join(',') !== 'documented,good') throw new Error(`skills=${names.join(',')}`)
  if (store.memory.map((entry) => entry.claim).join(',') !== 'active claim,torn row') {
    throw new Error(`memory=${JSON.stringify(store.memory.map((entry) => entry.claim))}`)
  }
  const kinds = store.problems.map((problem) => `${problem.kind}:${problem.name}`).sort()
  if (!kinds.includes('unusable-skill:mismatch')) throw new Error(`problems=${JSON.stringify(kinds)}`)
  if (!kinds.includes('unusable-skill:conflicted')) throw new Error(`problems=${JSON.stringify(kinds)}`)
  if (!kinds.includes('unreadable-memory-row:memory.jsonl')) throw new Error(`problems=${JSON.stringify(kinds)}`)
})

check('a body in two stores is published, one in a single store is not', () => {
  const a = makeStore('plan-a', { shared: undefined, lonely: undefined })
  const b = makeStore('plan-b', { shared: undefined })
  const plan = planPublish({ stores: [readStore(path.join(a, '.nebis')), readStore(path.join(b, '.nebis'))] })
  if (plan.publish.map((item) => item.name).join(',') !== 'shared') {
    throw new Error(`published=${JSON.stringify(plan.publish.map((item) => item.name))}`)
  }
  if (plan.publish[0].evidence !== 2) throw new Error(`evidence=${plan.publish[0].evidence}`)
  const skipped = plan.skipped.find((item) => item.name === 'lonely')
  if (!skipped || !/seen-in-1-store/.test(skipped.reason)) throw new Error(`skipped=${JSON.stringify(plan.skipped)}`)
})

check('two stores that disagree are a conflict, not a coin flip', () => {
  const a = makeStore('conflict-a', { rule: skillBody('rule', 'version one') })
  const b = makeStore('conflict-b', { rule: skillBody('rule', 'version two') })
  const plan = planPublish({ stores: [readStore(path.join(a, '.nebis')), readStore(path.join(b, '.nebis'))] })
  if (plan.publish.length !== 0) throw new Error('a conflicting skill was published anyway')
  if (plan.conflicts.length !== 1) throw new Error(`conflicts=${JSON.stringify(plan.conflicts)}`)
  if (plan.conflicts[0].groups.length !== 2) throw new Error('both sides were not named')
  for (const group of plan.conflicts[0].groups) {
    if (group.stores.length !== 1) throw new Error(`group stores=${JSON.stringify(group)}`)
  }

  const out = path.join(sandbox, 'conflict-out')
  const result = run(['plan', '--from', `${a},${b}`, '--out', out, '--id', 't', '--name', 'T'], { expectExit: 5 })
  if (!/conflicts \(1\)/.test(result.stdout)) throw new Error('the plan did not report the conflict')
  if (fs.existsSync(out)) throw new Error('a dry run created the output directory')
})

check('an operator can allow one store and deny a name', () => {
  const a = makeStore('allow-a', { lonely: undefined, unwanted: undefined })
  const b = makeStore('allow-b', { lonely: undefined, unwanted: undefined })
  const stores = [readStore(path.join(a, '.nebis')), readStore(path.join(b, '.nebis'))]
  const allowed = planPublish({ stores, allow: ['lonely'], deny: ['unwanted'] })
  if (!allowed.publish.some((item) => item.name === 'lonely')) throw new Error('--allow had no effect')
  if (allowed.publish.some((item) => item.name === 'unwanted')) throw new Error('--deny had no effect')
  const denied = allowed.skipped.find((item) => item.name === 'unwanted')
  if (denied.reason !== 'denied-by-operator') throw new Error(`reason=${denied.reason}`)
})

check('重复 --from 时拒绝发布，保留双仓库发布的清单和技能正文', () => {
  const a = makeStore('repeat-a', { shared: undefined })
  const b = makeStore('repeat-b', { shared: undefined })
  const out = path.join(sandbox, 'repeat-team')
  const publish = ['publish', '--out', out, '--write']
  run([...publish, '--from', `${a},${b}`, '--id', 'team', '--name', 'Team'])
  const files = [path.join(out, 'nebis-team.json'), path.join(out, 'skills', 'shared', 'SKILL.md')]
  const before = files.map((file) => fs.readFileSync(file, 'utf8'))
  const { stderr } = run([...publish, '--from', a, '--from', b], { expectExit: 2 })
  if (!/duplicate flag: --from/.test(stderr)) throw new Error(stderr)
  for (const [i, file] of files.entries()) {
    if (fs.readFileSync(file, 'utf8') !== before[i]) throw new Error(`发布内容被改写 ${file}`)
  }
})

check('publishing writes the directory the kernel reads, and is idempotent', () => {
  const a = makeStore('pub-a', { shared: undefined })
  const b = makeStore('pub-b', { shared: undefined })
  const out = path.join(sandbox, 'pub-team')
  const first = runJson(['publish', '--from', `${a},${b}`, '--out', out, '--id', 'platform', '--name', 'Platform Team', '--write'])
  if (first.changes.length === 0) throw new Error('nothing was written')

  const manifestFile = path.join(out, 'nebis-team.json')
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  if (manifest.schema !== 1 || manifest.id !== 'platform' || manifest.name !== 'Platform Team') {
    throw new Error(`manifest=${JSON.stringify(manifest)}`)
  }
  if (manifest.skills.shared?.status !== 'published') throw new Error(`skills=${JSON.stringify(manifest.skills)}`)
  if (manifest.provenance.shared.evidence !== 2) throw new Error('provenance lost the evidence count')
  if (!fs.existsSync(path.join(out, 'skills', 'shared', 'SKILL.md'))) throw new Error('the body was not written')

  // The body is written before the manifest, so a reader never sees a manifest
  // naming a skill whose file is not there yet.
  const order = first.changes.map((change) => change.kind)
  if (order.indexOf('skill') > order.indexOf('manifest')) {
    throw new Error(`changes are in the wrong order: ${JSON.stringify(order)}`)
  }

  const second = run(['publish', '--from', `${a},${b}`, '--out', out, '--write'])
  if (!/changes: none/.test(second.stdout)) throw new Error(`a second publish changed something: ${second.stdout}`)
  const again = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  if (again.publishedAt !== manifest.publishedAt) throw new Error('publishedAt moved on an unchanged publish')
  if (again.version !== manifest.version) throw new Error('version moved on an unchanged publish')
})

check('a revoked skill stays revoked across a republish', () => {
  const a = makeStore('revoke-a', { policy: undefined })
  const b = makeStore('revoke-b', { policy: undefined })
  const out = path.join(sandbox, 'revoke-team')
  run(['publish', '--from', `${a},${b}`, '--out', out, '--id', 't', '--name', 'T', '--write'])
  if (!fs.existsSync(path.join(out, 'skills', 'policy', 'SKILL.md'))) throw new Error('the skill was not published first')

  // A human revokes it in the manifest, the way a provider would.
  const manifestFile = path.join(out, 'nebis-team.json')
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  manifest.skills.policy = { status: 'revoked', reason: 'the rule was wrong' }
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2))

  const republished = runJson(['publish', '--from', `${a},${b}`, '--out', out, '--write'])
  const after = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  if (after.skills.policy?.status !== 'revoked') throw new Error('the revocation was undone by a republish')
  if (after.skills.policy.reason !== 'the rule was wrong') throw new Error('the reason was lost')
  if (!republished.skipped.some((item) => item.reason === 'revoked-in-previous-manifest')) {
    throw new Error(`skipped=${JSON.stringify(republished.skipped)}`)
  }
  // The body is gone from the directory: a revoked skill must not be served.
  if (fs.existsSync(path.join(out, 'skills', 'policy'))) throw new Error('a revoked body is still on disk')

  // And it can be brought back, deliberately.
  const allowed = runJson(['publish', '--from', `${a},${b}`, '--out', out, '--allow', 'policy', '--write'])
  if (!allowed.publish.some((item) => item.name === 'policy')) throw new Error('--allow did not restore it')
  if (!fs.existsSync(path.join(out, 'skills', 'policy', 'SKILL.md'))) throw new Error('the body was not restored')
})

check('a skill that leaves every store leaves the directory', () => {
  const a = makeStore('remove-a', { keep: undefined, gone: undefined })
  const b = makeStore('remove-b', { keep: undefined, gone: undefined })
  const out = path.join(sandbox, 'remove-team')
  run(['publish', '--from', `${a},${b}`, '--out', out, '--id', 't', '--name', 'T', '--write'])
  if (!fs.existsSync(path.join(out, 'skills', 'gone'))) throw new Error('the fixture was not published')

  fs.rmSync(path.join(a, '.nebis', 'skills', 'gone'), { recursive: true })
  fs.rmSync(path.join(b, '.nebis', 'skills', 'gone'), { recursive: true })
  const result = runJson(['publish', '--from', `${a},${b}`, '--out', out, '--write'])
  if (fs.existsSync(path.join(out, 'skills', 'gone'))) throw new Error('a withdrawn skill is still published')
  if (!result.changes.some((change) => change.action === 'remove' && change.name === 'gone')) {
    throw new Error(`changes=${JSON.stringify(result.changes)}`)
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'nebis-team.json'), 'utf8'))
  if (manifest.skills.gone) throw new Error('the manifest still lists a skill that is gone')
})

check('a conflict blocks the write instead of deleting the already-published skill', () => {
  const a = makeStore('conflict-keep-a', { rule: skillBody('rule', 'version one') })
  const b = makeStore('conflict-keep-b', { rule: skillBody('rule', 'version one') })
  const out = path.join(sandbox, 'conflict-keep-team')
  run(['publish', '--from', `${a},${b}`, '--out', out, '--id', 't', '--name', 'T', '--write'])
  const manifestFile = path.join(out, 'nebis-team.json')
  const bodyFile = path.join(out, 'skills', 'rule', 'SKILL.md')
  const manifestBefore = fs.readFileSync(manifestFile, 'utf8')
  const bodyBefore = fs.readFileSync(bodyFile, 'utf8')

  fs.writeFileSync(path.join(a, '.nebis', 'skills', 'rule', 'SKILL.md'),
    '---\nname: rule\ndescription: changed\n---\nversion two\n')
  const result = runJson(
    ['publish', '--from', `${a},${b}`, '--out', out, '--id', 't', '--name', 'T', '--write'],
    { expectExit: 5 },
  )
  if (result.conflicts.length !== 1) throw new Error(`conflicts=${JSON.stringify(result.conflicts)}`)
  if (result.dryRun !== true) throw new Error('a blocked publish reported itself as written')
  if (fs.readFileSync(manifestFile, 'utf8') !== manifestBefore) throw new Error('the manifest changed during a conflict')
  if (fs.readFileSync(bodyFile, 'utf8') !== bodyBefore) throw new Error('the published skill body was deleted or changed during a conflict')
})

check('claims seen in two stores are reported, never published', () => {
  const a = makeStore('claims-a', {}, [{ id: 'a1', status: 'merged', claim: 'build with -am' }])
  const b = makeStore('claims-b', {}, [{ id: 'b1', status: 'merged', claim: 'build with -am' }])
  const plan = planPublish({ stores: [readStore(path.join(a, '.nebis')), readStore(path.join(b, '.nebis'))] })
  if (plan.claims.length !== 1 || plan.claims[0].claim !== 'build with -am') {
    throw new Error(`claims=${JSON.stringify(plan.claims)}`)
  }
  if (plan.claims[0].stores.length !== 2) throw new Error('the candidate did not name both stores')
  if (plan.publish.length !== 0) throw new Error('a memory claim was published as a skill')

  const out = path.join(sandbox, 'claims-team')
  const reported = runJson(['plan', '--from', `${a},${b}`, '--out', out, '--id', 't', '--name', 'T'])
  if (reported.claims.length !== 1) throw new Error('the plan did not report the candidate')
})

check('two paths to one store count as one store', () => {
  const a = makeStore('dedupe-a', { solo: undefined })
  const alias = path.join(sandbox, 'dedupe-link')
  try {
    fs.symlinkSync(a, alias)
  } catch {
    // A filesystem without symlinks skips the check rather than failing it.
    return
  }
  const plan = planPublish({ stores: [readStore(path.join(a, '.nebis')), readStore(path.join(alias, '.nebis'))] })
  if (plan.publish.length !== 0) throw new Error('one store reached by two paths was counted as two')
  if (!/seen-in-1-store/.test(plan.skipped[0].reason)) throw new Error(`reason=${plan.skipped[0].reason}`)
})

check('a root that is not a store is refused, not skipped', () => {
  const bad = path.join(sandbox, 'not-a-store')
  fs.mkdirSync(bad, { recursive: true })
  const result = run(['plan', '--from', `${bad}`, '--out', path.join(sandbox, 'nope'), '--id', 't', '--name', 'T'], {
    expectExit: 2,
  })
  if (!/not a nebis store/.test(result.stderr)) throw new Error(`stderr=${result.stderr}`)
})

check('status reports what the directory publishes', () => {
  const a = makeStore('status-a', { one: undefined })
  const b = makeStore('status-b', { one: undefined })
  const out = path.join(sandbox, 'status-team')
  run(['publish', '--from', `${a},${b}`, '--out', out, '--id', 'platform', '--name', 'Platform Team', '--write'])
  const manifestFile = path.join(out, 'nebis-team.json')
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  manifest.skills.one = { status: 'deprecated', reason: 'use two' }
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2))

  const text = run(['status', '--out', out]).stdout
  if (!/Platform Team/.test(text)) throw new Error('the name is missing')
  if (!/one: deprecated — use two/.test(text)) throw new Error(`text=${text}`)
  const json = JSON.parse(run(['status', '--out', out, '--json']).stdout)
  if (json.present.join(',') !== 'one') throw new Error(`present=${JSON.stringify(json.present)}`)
  // The kernel reads the same file; the governance kept here is what it sees.
  const kept = previousGovernance(out)
  if (kept.skills.one.status !== 'deprecated') throw new Error('status lost the governance map')
})

check('--json is a document, and a dry run touches nothing', () => {
  const a = makeStore('json-a', { doc: undefined })
  const b = makeStore('json-b', { doc: undefined })
  const out = path.join(sandbox, 'json-team')
  const dry = runJson(['plan', '--from', `${a},${b}`, '--out', out, '--id', 't', '--name', 'T'])
  for (const key of ['command', 'dryRun', 'out', 'publish', 'skipped', 'conflicts', 'claims', 'problems', 'stores', 'manifest', 'changes']) {
    if (!(key in dry)) throw new Error(`missing ${key}`)
  }
  if (dry.dryRun !== true) throw new Error('a plan reported itself as a write')
  if (fs.existsSync(out)) throw new Error('a dry run created the output directory')

  const written = runJson(['publish', '--from', `${a},${b}`, '--out', out, '--id', 't', '--name', 'T', '--write'])
  if (written.dryRun !== false) throw new Error('a write reported itself as a dry run')
})

check('the kernel reads what this package publishes', () => {
  // The whole point of the format: a registry that produces something the kernel
  // cannot load is a very elaborate no-op. The kernel is not a dependency of this
  // package, so the check skips on a machine where the monorepo is not checked
  // out next to it.
  const kernel = path.resolve(fileURLToPath(new URL('..', import.meta.url)), '..', 'cli', 'bin', 'nebis.mjs')
  if (!fs.existsSync(kernel)) return

  const a = makeStore('kernel-a', { published: undefined })
  const b = makeStore('kernel-b', { published: undefined })
  const out = path.join(sandbox, 'kernel-team')
  run(['publish', '--from', `${a},${b}`, '--out', out, '--id', 'platform', '--name', 'Platform Team', '--write'])

  const project = path.join(sandbox, 'kernel-project')
  const fakeHome = path.join(sandbox, 'kernel-home')
  fs.mkdirSync(project, { recursive: true })
  fs.mkdirSync(fakeHome, { recursive: true })
  const baseEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, NEBIS_TEAM_DIR: out }
  delete baseEnv.DSH_PROFILE_DIR
  delete baseEnv.NEBIS_REMOTE_DIR
  const nebis = (args, env) =>
    JSON.parse(
      execFileSync(process.execPath, [kernel, ...args, '--json'], {
        cwd: project,
        encoding: 'utf8',
        env: { ...baseEnv, ...env },
      }),
    )
  nebis(['init'])
  const listed = nebis(['skills']).find((row) => row.scope === 'team')
  if (!listed || listed.skills.join(',') !== 'published') {
    throw new Error(`the kernel does not see the published skill: ${JSON.stringify(listed)}`)
  }
  const report = nebis(['doctor'])
  if (!report.team?.usable || report.team.name !== 'Platform Team') {
    throw new Error(`the kernel does not accept the directory: ${JSON.stringify(report.team)}`)
  }
  if (report.defects.teamKnowledge.length !== 0) {
    throw new Error(`the kernel found problems in it: ${JSON.stringify(report.defects.teamKnowledge)}`)
  }
})


check('SPEC-11: promotions aggregate evidence, tiers, decay and readiness, and block expired memory copies', () => {
  const a = makeStore('promo-a', { shared: undefined })
  const b = makeStore('promo-b', { shared: undefined })
  const body = skillBody('shared', 'shared description')
  const afterHash = createHash('sha256').update(body).digest('hex').slice(0, 12)
  for (const [root, id, ev] of [
    [a, 'p-20261224-001', [{ session: 's1', step: 1, signal: 'S2' }]],
    [b, 'p-20261224-002', [{ session: 's1', step: 1, signal: 'S2' }, { session: 's2', step: 1, signal: 'S2' }]],
  ]) {
    const dir = path.join(root, '.nebis', 'proposals', 'merged')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
      id, scope: 'skill', action: 'amend', target: 'shared', ts: '2026-12-20T00:00:00.000Z',
      appliedAt: '2026-12-20T00:00:00.000Z', afterHash, patch: { after: body },
      evidence: ev,
    }))
  }
  const writeMemory = (root, rows) =>
    fs.writeFileSync(path.join(root, '.nebis', 'memory.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  writeMemory(a, [
    { id: 'a1', status: 'merged', claim: 'shared rule', kind: 'rule', evidence: [{ session: 's1', step: 1, signal: 'S1' }] },
    { id: 'a2', status: 'merged', claim: 'partly expired rule', kind: 'rule', evidence: [{ session: 's2', step: 1, signal: 'S1' }] },
  ])
  writeMemory(b, [
    { id: 'b1', status: 'merged', claim: 'shared rule', kind: 'rule', evidence: [{ session: 's3', step: 1, signal: 'S1' }] },
    { id: 'b2', status: 'merged', claim: 'partly expired rule', kind: 'rule', validUntil: '2020-01-01', evidence: [] },
  ])
  const stores = [readStore(path.join(a, '.nebis')), readStore(path.join(b, '.nebis'))]
  const plan = planPublish({ stores, minStores: 2 })
  const skill = plan.promotions.find((item) => item.kind === 'skill' && item.id === 'shared')
  if (!skill) throw new Error(`missing skill promotion: ${JSON.stringify(plan.promotions)}`)
  if (skill.readiness !== 'ready' || skill.verificationTier !== 'T1' || skill.evidenceCount !== 2 || skill.decayStatus !== 'healthy') {
    throw new Error(`unexpected skill promotion: ${JSON.stringify(skill)}`)
  }
  if (skill.sources.length !== 2 || !skill.stores.every((store) => store.endsWith('.nebis'))) {
    throw new Error(`sources=${JSON.stringify(skill.sources)}`)
  }
  const memory = plan.promotions.find((item) => item.kind === 'memory' && item.claim === 'shared rule')
  if (!memory || memory.readiness !== 'ready' || memory.verificationTier !== 'T1' || memory.evidenceCount !== 2) {
    throw new Error(`unexpected memory promotion: ${JSON.stringify(memory)}`)
  }
  const blocked = plan.promotions.find((item) => item.kind === 'memory' && item.claim === 'partly expired rule')
  if (!blocked || blocked.readiness !== 'blocked' || !blocked.blockers.includes('expired-in-source') || blocked.stores.length !== 1) {
    throw new Error(`unexpected blocked promotion: ${JSON.stringify(blocked)}`)
  }
  const cli = runJson(['plan', '--from', `${a},${b}`, '--out', path.join(sandbox, 'promo-team'), '--id', 't', '--name', 'T'])
  if (!Array.isArray(cli.promotions) || cli.promotions.length < 3) throw new Error('plan --json lost promotions')
})

check('SPEC-11: conflicts expose digests and line diffs and resolution pick/defer/deprecate blocks drift', () => {
  const a = makeStore('resolve-a', { rule: skillBody('rule', 'version one') })
  const b = makeStore('resolve-b', { rule: skillBody('rule', 'version two') })
  const out = path.join(sandbox, 'resolve-team')
  const base = ['plan', '--from', `${a},${b}`, '--out', out, '--id', 't', '--name', 'T']
  const planned = runJson(base, { expectExit: 5 })
  const conflict = planned.conflicts[0]
  if (!conflict || conflict.groups.flatMap((g) => g.copies).length !== 2) throw new Error(`conflict=${JSON.stringify(conflict)}`)
  for (const group of conflict.groups) {
    for (const copy of group.copies) {
      if (!/^sha256:[a-f0-9]{64}$/.test(copy.digest)) throw new Error(`bad digest: ${JSON.stringify(copy)}`)
      if (!copy.alias) throw new Error(`missing alias: ${JSON.stringify(copy)}`)
    }
  }
  if (!conflict.diffs.length || !conflict.diffs[0].lines.some((line) => line.type === 'add') ||
      !conflict.diffs[0].lines.some((line) => line.type === 'del')) {
    throw new Error(`missing line diff: ${JSON.stringify(conflict.diffs)}`)
  }
  const winnerCopy = conflict.groups[1].copies[0]
  const resolutionFile = path.join(sandbox, 'resolution.json')
  const save = (data) => fs.writeFileSync(resolutionFile, typeof data === 'string' ? data : JSON.stringify(data))
  // Malformed / unexpected decisions fail closed with usage exit 2.
  save('{')
  run([...base, '--resolution', resolutionFile], { expectExit: 2 })
  save({ schema: 2, decisions: {} })
  run([...base, '--resolution', resolutionFile], { expectExit: 2 })
  save({ schema: 1, decisions: { ghost: { action: 'defer', reason: 'no conflict' } } })
  run([...base, '--resolution', resolutionFile], { expectExit: 2 })
  save({ schema: 1, decisions: { rule: { action: 'pick', winnerStore: 'resolve-b', reason: 'missing digest' } } })
  run([...base, '--resolution', resolutionFile], { expectExit: 2 })

  // Uncovered conflict remains blocking and touches nothing.
  save({ schema: 1, decisions: {} })
  const uncovered = runJson([...base, '--resolution', resolutionFile], { expectExit: 5 })
  if (uncovered.resolution.unresolved.join(',') !== 'rule') throw new Error(`unresolved=${JSON.stringify(uncovered.resolution)}`)
  if (fs.existsSync(out)) throw new Error('blocked plan created the team directory')

  // Digest drift fails closed without writing.
  save({ schema: 1, decisions: { rule: { action: 'pick', winnerStore: winnerCopy.alias, winnerDigest: `sha256:${'0'.repeat(64)}`, reason: 'stale digest' } } })
  const drift = runJson([...base, '--resolution', resolutionFile], { expectExit: 5 })
  if (!drift.resolution.errors.some((item) => item.code === 'resolution-digest-mismatch')) throw new Error(`errors=${JSON.stringify(drift.resolution.errors)}`)
  if (fs.existsSync(out)) throw new Error('digest drift created the team directory')

  // Valid pick publishes the chosen body and records audit metadata.
  save({ schema: 1, decisions: { rule: { action: 'pick', winnerStore: winnerCopy.alias, winnerDigest: winnerCopy.digest, reason: 'stricter verification' } } })
  const picked = runJson(['publish', '--from', `${a},${b}`, '--out', out, '--id', 't', '--name', 'T', '--resolution', resolutionFile, '--write'])
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'nebis-team.json'), 'utf8'))
  if (manifest.resolutions.rule.action !== 'pick' || manifest.resolutions.rule.winnerDigest !== winnerCopy.digest) {
    throw new Error(`manifest resolutions=${JSON.stringify(manifest.resolutions)}`)
  }
  if (!picked.resolution || picked.resolution.applied.length !== 1) throw new Error(`resolution=${JSON.stringify(picked.resolution)}`)
  if (fs.readFileSync(path.join(out, 'skills', 'rule', 'SKILL.md'), 'utf8') !== skillBody('rule', 'version two')) {
    throw new Error('pick did not publish the winning body')
  }

  // Defer keeps the previously published body on a new conflict.
  fs.writeFileSync(path.join(a, '.nebis', 'skills', 'rule', 'SKILL.md'), skillBody('rule', 'version three'))
  save({ schema: 1, decisions: { rule: { action: 'defer', reason: 'decide later' } } })
  const deferred = runJson(['publish', '--from', `${a},${b}`, '--out', out, '--resolution', resolutionFile, '--write'])
  if (deferred.resolution.applied[0].action !== 'defer') throw new Error('defer not recorded')
  if (fs.readFileSync(path.join(out, 'skills', 'rule', 'SKILL.md'), 'utf8') !== skillBody('rule', 'version two')) {
    throw new Error('defer did not preserve the published body')
  }
  const deferredManifest = JSON.parse(fs.readFileSync(path.join(out, 'nebis-team.json'), 'utf8'))
  if (deferredManifest.version !== manifest.version) {
    throw new Error(`defer changed the derived version: ${deferredManifest.version} != ${manifest.version}`)
  }
  // Deprecate removes the body and marks the manifest.
  save({ schema: 1, decisions: { rule: { action: 'deprecate', reason: 'replaced by policy' } } })
  runJson(['publish', '--from', `${a},${b}`, '--out', out, '--resolution', resolutionFile, '--write'])
  const deprecatedManifest = JSON.parse(fs.readFileSync(path.join(out, 'nebis-team.json'), 'utf8'))
  if (deprecatedManifest.skills.rule.status !== 'deprecated' || deprecatedManifest.skills.rule.reason !== 'replaced by policy') {
    throw new Error(`deprecated manifest=${JSON.stringify(deprecatedManifest.skills.rule)}`)
  }
  if (fs.existsSync(path.join(out, 'skills', 'rule', 'SKILL.md'))) throw new Error('deprecate left the body on disk')
  if (deprecatedManifest.resolutions.rule.action !== 'deprecate') throw new Error('deprecate not in manifest resolutions')
  // Verify the release directory stays valid after a deprecate resolution removes SKILL.md.
  const verified = runJson(['verify', '--out', out])
  if (verified.digest !== deprecatedManifest.digest) throw new Error(`verify mismatch after deprecate: ${JSON.stringify(verified)}`)
})

check('SPEC-11: defer after deprecate keeps the manifest entry and does not delete the body', () => {
  const a = makeStore('defer-keep-a', { rule: skillBody('rule', 'version one') })
  const b = makeStore('defer-keep-b', { rule: skillBody('rule', 'version two') })
  const out = path.join(sandbox, 'defer-keep-team')
  const resolutionFile = path.join(sandbox, 'defer-keep-resolution.json')
  const save = (decision) => fs.writeFileSync(resolutionFile, JSON.stringify({ schema: 1, decisions: { rule: decision } }))
  const publish = ['publish', '--from', `${a},${b}`, '--out', out, '--id', 't', '--name', 'T', '--resolution', resolutionFile, '--write']

  save({ action: 'deprecate', reason: 'retired for now' })
  runJson(publish)
  let manifest = JSON.parse(fs.readFileSync(path.join(out, 'nebis-team.json'), 'utf8'))
  if (manifest.skills.rule.status !== 'deprecated') throw new Error(`deprecate lost: ${JSON.stringify(manifest.skills.rule)}`)

  // A later conflict choosing defer must restore the prior deprecated entry,
  // not drop it from the manifest or resurrect/remove files.
  save({ action: 'defer', reason: 'wait' })
  const deferred = runJson(publish)
  manifest = JSON.parse(fs.readFileSync(path.join(out, 'nebis-team.json'), 'utf8'))
  if (manifest.skills.rule?.status !== 'deprecated' || manifest.skills.rule.reason !== 'retired for now') {
    throw new Error(`defer lost previous state: ${JSON.stringify(manifest.skills.rule)}`)
  }
  if (deferred.resolution.applied[0].action !== 'defer') throw new Error('defer not recorded')
  runJson(['verify', '--out', out])
})

check('SPEC-11: a skill unreadable in one store blocks readiness instead of vanishing', () => {
  const body = skillBody('shared', 'shared description')
  const a = makeStore('unread-a', { shared: body })
  const b = makeStore('unread-b', { shared: body })
  const c = makeStore('unread-c', {})
  fs.mkdirSync(path.join(c, '.nebis', 'skills', 'shared'), { recursive: true })
  fs.writeFileSync(path.join(c, '.nebis', 'skills', 'shared', 'SKILL.md'), Buffer.from([0xff, 0xfe]))
  const afterHash = createHash('sha256').update(body).digest('hex').slice(0, 12)
  for (const store of [a, b]) {
    const dir = path.join(store, '.nebis', 'proposals', 'merged')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'p-20261224-001.json'), JSON.stringify({
      id: 'p-20261224-001', scope: 'skill', action: 'amend', target: 'shared',
      appliedAt: '2026-12-20T00:00:00.000Z', afterHash, patch: { after: body },
      evidence: [{ session: store, step: 1, signal: 'S1' }],
    }))
  }
  const stores = [a, b, c].map((store) => readStore(path.join(store, '.nebis')))
  const plan = planPublish({ stores, minStores: 2 })
  const promotion = plan.promotions.find((item) => item.kind === 'skill' && item.id === 'shared')
  if (!promotion) throw new Error(`missing promotion: ${JSON.stringify(plan.promotions)}`)
  if (promotion.readiness !== 'blocked') throw new Error(`expected blocked: ${JSON.stringify(promotion)}`)
  if (!promotion.blockers.includes('unreadable-source')) throw new Error(`blockers=${JSON.stringify(promotion.blockers)}`)
  const unreadableRoot = fs.realpathSync(path.join(c, '.nebis'))
  if (!promotion.sources.some((source) => source.store === unreadableRoot && source.decayStatus === 'unknown')) {
    throw new Error(`unreadable source missing: ${JSON.stringify(promotion.sources)}`)
  }
})

check('SPEC-11: skill directory/body symlinks escaping the store are rejected', () => {
  const outside = path.join(sandbox, 'outside-skill')
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(outside, 'SKILL.md'), skillBody('leak', 'external body'))
  const store = makeStore('escape', { ok: undefined })
  fs.symlinkSync(outside, path.join(store, '.nebis', 'skills', 'leak'))
  const fileDir = path.join(store, '.nebis', 'skills', 'leakfile')
  fs.mkdirSync(fileDir, { recursive: true })
  fs.symlinkSync(path.join(outside, 'SKILL.md'), path.join(fileDir, 'SKILL.md'))
  const read = readStore(path.join(store, '.nebis'))
  if (read.skills.has('leak') || read.skills.has('leakfile')) {
    throw new Error('a symlink escaping the store was read as a skill')
  }
  for (const name of ['leak', 'leakfile']) {
    if (!read.problems.some((problem) => problem.name === name && /symbolic link escapes/.test(problem.detail))) {
      throw new Error(`missing escape problem for ${name}: ${JSON.stringify(read.problems)}`)
    }
  }
})

check('SPEC-11: a symlinked memory file escaping the store is rejected', () => {
  const outside = path.join(sandbox, 'outside-memory.jsonl')
  fs.writeFileSync(outside, `${JSON.stringify({
    id: 'outside', status: 'merged', kind: 'rule', claim: 'Secret from outside the store.',
  })}\n`)
  const store = makeStore('escape-memory', { ok: undefined })
  const memoryFile = path.join(store, '.nebis', 'memory.jsonl')
  fs.rmSync(memoryFile, { force: true })
  fs.symlinkSync(outside, memoryFile)
  const read = readStore(path.join(store, '.nebis'))
  if (read.memory.length !== 0 || read.memoryAll.length !== 0) {
    throw new Error('a symlinked memory.jsonl escaped the store')
  }
  if (!read.problems.some((problem) => problem.kind === 'unreadable-memory' && /symlink|symbolic link/.test(problem.detail))) {
    throw new Error(`missing escape problem: ${JSON.stringify(read.problems)}`)
  }
})

check('SPEC-11: unreadable proposal metadata is reported and decays to unknown', () => {
  const store = makeStore('bad-proposal', { shared: undefined })
  const dir = path.join(store, '.nebis', 'proposals', 'merged')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'bad.json'), '{')
  const read = readStore(path.join(store, '.nebis'))
  if (!read.problems.some((problem) => problem.kind === 'unreadable-proposal' && problem.name === 'bad.json')) {
    throw new Error(`unreadable proposal not reported: ${JSON.stringify(read.problems)}`)
  }
  const meta = read.skills.get('shared').meta
  if (meta.decayStatus !== 'unknown') throw new Error(`expected unknown decay, got ${JSON.stringify(meta)}`)
  const plan = planPublish({ stores: [read], minStores: 1 })
  const promotion = plan.promotions.find((item) => item.kind === 'skill' && item.id === 'shared')
  if (promotion?.decayStatus !== 'unknown') {
    throw new Error(`an all-unknown source must not be aggregated as healthy: ${JSON.stringify(promotion)}`)
  }
})

check('REVOCATION-003/006: revoke keeps digest/version + ISO timestamps/tombstones; new version publishes with old tombstone; rollback keeps tombstone', () => {
  const out = path.join(sandbox, 'tombstone-team')
  const a = makeStore('tomb-a', { rule: skillBody('rule', 'v1 rule') })
  const b = makeStore('tomb-b', { rule: skillBody('rule', 'v1 rule') })
  const from = `${a},${b}`
  run(['publish', '--from', from, '--out', out, '--id', 'tomb', '--name', 'Tomb', '--write'])
  const manifestFile = path.join(out, 'nebis-team.json')
  const m1 = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  const v1 = m1.skills.rule
  const revoked = runJson(['revoke', '--out', out, '--skill', 'rule', '--reason', 'regression', '--write'])
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(revoked.revokedAt)) throw new Error(`revokedAt=${revoked.revokedAt}`)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(revoked.since)) throw new Error(`since=${revoked.since}`)
  const mRev = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  const r1 = mRev.skills.rule
  if (r1.status !== 'revoked' || r1.sha256 !== v1.sha256 || r1.packageDigest !== v1.packageDigest || r1.version !== v1.version) {
    throw new Error(`revoke lost metadata: ${JSON.stringify(r1)}`)
  }
  if (!Array.isArray(mRev.revokedVersions) || !mRev.revokedVersions.some((entry) => entry.name === 'rule' && entry.sha256 === v1.sha256 && entry.status === 'tombstone')) {
    throw new Error(`missing tombstone: ${JSON.stringify(mRev.revokedVersions)}`)
  }
  run(['verify', '--out', out])

  // Same unchanged body stays blocked; a real v2 publishes and keeps the v1 tombstone.
  const same = runJson(['publish', '--from', from, '--out', out, '--write'])
  if (!same.skipped.some((item) => item.reason === 'revoked-in-previous-manifest')) throw new Error('unchanged revoked body was not blocked')
  const v2Body = skillBody('rule', 'v2 rule')
  fs.writeFileSync(path.join(a, '.nebis', 'skills', 'rule', 'SKILL.md'), v2Body)
  fs.writeFileSync(path.join(b, '.nebis', 'skills', 'rule', 'SKILL.md'), v2Body)
  const pub2 = runJson(['publish', '--from', from, '--out', out, '--write'])
  if (!pub2.publish.some((item) => item.name === 'rule')) throw new Error(`v2 not published: ${JSON.stringify(pub2.publish)}`)
  const m2 = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  if (m2.skills.rule.status !== 'published' || m2.skills.rule.version !== '1.1.0') throw new Error(`v2 entry=${JSON.stringify(m2.skills.rule)}`)
  const v2Sha = m2.skills.rule.sha256
  if (!m2.revokedVersions.some((entry) => entry.sha256 === v1.sha256)) throw new Error('v1 tombstone lost after v2 publish')
  run(['verify', '--out', out])

  // Revoke v2, then rollback to v1: v2 tombstone is preserved while v1 becomes published.
  run(['revoke', '--out', out, '--skill', 'rule', '--reason', 'v2 bad', '--write'])
  const rollback = runJson(['rollback', '--out', out, '--skill', 'rule', '--to', '1.0.0', '--reason', 'restore v1', '--write'])
  if (rollback.newVersion !== '1.1.1') throw new Error(`rollback version=${rollback.newVersion}`)
  const m3 = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  if (m3.skills.rule.status !== 'published' || m3.skills.rule.sha256 !== v1.sha256) throw new Error(`rollback entry=${JSON.stringify(m3.skills.rule)}`)
  if (!m3.revokedVersions.some((entry) => entry.sha256 === v2Sha && entry.name === 'rule')) throw new Error('rollback lost revoked v2 tombstone')
  run(['verify', '--out', out])
})

fs.rmSync(sandbox, { recursive: true, force: true })
process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
process.exit(failed > 0 ? 1 : 0)
