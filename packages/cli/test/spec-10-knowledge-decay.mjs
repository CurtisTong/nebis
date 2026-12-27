/**
 * SPEC-10: deterministic knowledge decay, scope validation, and retirement loop.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { appendExposure, exposureKey } from '../src/exposure.mjs'
import { buildKnowledgeReview } from '../src/knowledge-review.mjs'
import { buildToday } from '../src/today.mjs'
import { memoryHash } from '../src/store.mjs'
import { sha256 } from '../src/util.mjs'

const BIN = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const NOW = Date.UTC(2026, 11, 24)
const iso = (daysAgo) => new Date(NOW - daysAgo * 86400000).toISOString()
const day = (daysFromNow) => new Date(NOW + daysFromNow * 86400000).toISOString().slice(0, 10)

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec10-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const home = path.join(root, 'home')
  const store = path.join(cwd, '.nebis')
  for (const dir of [home, path.join(cwd, '.git'), '.nebis', '.nebis/queue', '.nebis/stats', '.nebis/skills/demo', '.nebis/proposals/pending', '.nebis/proposals/merged', '.nebis/proposals/rejected', '.nebis/proposals/rolledBack']) {
    fs.mkdirSync(path.join(cwd, dir), { recursive: true })
  }
  fs.mkdirSync(path.join(home, '.nebis'), { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const name of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[name]
  const oldHome = os.homedir
  t.mock.method(os, 'homedir', () => home)
  t.after(() => { os.homedir = oldHome })
  const oldEnv = process.env
  process.env = { ...env, PATH: oldEnv.PATH }
  t.after(() => { process.env = oldEnv })
  const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', input })
  return { root, cwd, home, store, env, run }
}

function jsonRun(run, args, input, status = 0) {
  const res = run(args, input)
  assert.equal(res.status, status, `${args.join(' ')}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
  return JSON.parse(res.stdout)
}

function writeJsonl(file, rows) {
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''))
}

function commandArgs(command) {
  return (command.match(/'[^']*'|"[^"]*"|\S+/g) || []).slice(1)
    .map((token) => {
      const inline = token.match(/^(--[^=]+)="([^"]*)"$/)
      if (inline) return `${inline[1]}=${inline[2]}`
      return token.startsWith("'") || token.startsWith('"') ? token.slice(1, -1) : token
    })
}

test('knowledge --json emits deterministic decay reasons, scope warnings, and today priority', async (t) => {
  const { cwd, store, run } = sandbox(t)
  const body = '---\nname: demo\ndescription: demo\n---\nCheck ENOENT here.\n'
  fs.writeFileSync(path.join(store, 'skills/demo/SKILL.md'), body)
  const version = sha256(body).slice(0, 12)
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ RECALL_STACK_TAGS: ['react'] }))
  const base = { scope: 'project', status: 'merged', kind: 'rule', evidence: [{ session: 's', step: 1, signal: 'S1' }] }
  const rows = [
    { ...base, id: 'm-expired', ts: iso(50), claim: 'Temporary rule expired.', validUntil: day(-1) },
    { ...base, id: 'm-expiring', ts: iso(5), claim: 'Rule expiring soon.', validUntil: day(3) },
    { ...base, id: 'm-unused', ts: iso(60), claim: 'Never recalled legacy rule.' },
    { ...base, id: 'm-scope', ts: iso(5), claim: 'Scope contradiction rule.', when: 'Java Spring project', notWhen: 'Spring' },
    { ...base, id: 'm-stack', ts: iso(5), claim: 'Java only stack rule.', tags: ['stack:java'] },
    { ...base, id: 'm-jdk8', ts: iso(5), claim: '本项目使用 JDK 8。' },
    { ...base, id: 'm-jdk17', ts: iso(5), claim: '本项目使用 JDK 17。' },
  ]
  writeJsonl(path.join(store, 'memory.jsonl'), rows)
  writeJsonl(path.join(store, 'queue/day.jsonl'), ['s1', 's2'].map((session) => ({
    tool: 'zcode', source: 'native-hook', ts: iso(1), scope: 'project', session, project: cwd,
    signals: [{ type: 'S1', refs: ['ENOENT'] }],
  })))
  writeJsonl(path.join(store, 'usage.jsonl'), ['s1', 's2'].map((session) => ({
    tool: 'zcode', source: 'native-hook', ts: iso(1), scope: 'project', kind: 'skill', name: 'demo', session,
    version, projectHash: sha256(cwd).slice(0, 24),
  })))

  const review = await buildKnowledgeReview('project', cwd, { now: NOW, days: 30 })
  const byId = (prefix) => review.versions.find((item) => item.knowledgeId.startsWith(prefix))?.decay
  const compact = (prefix) => byId(prefix)?.reasonCodes ?? []

  assert.ok(compact('memory:m-expired@').includes('expired'))
  assert.equal(byId('memory:m-expired@').recommendedAction, 'archive')
  assert.equal(byId('memory:m-expired@').status, 'retire-recommended')
  assert.match(byId('memory:m-expired@').nextCommand, /nebis knowledge govern --scope project --action archive --id memory:m-expired@/)

  assert.deepEqual(compact('memory:m-expiring@'), ['expiring-soon'])
  assert.equal(byId('memory:m-expiring@').recommendedAction, 'revise')
  assert.equal(byId('memory:m-expiring@').status, 'warning')
  assert.match(byId('memory:m-expiring@').nextCommand, /--action revise .* --text="/)

  assert.ok(compact('memory:m-unused@').includes('unused-stale'))
  assert.equal(byId('memory:m-unused@').recommendedAction, 'pause')
  assert.equal(byId('memory:m-unused@').status, 'retire-recommended')

  assert.ok(byId('memory:m-scope@').scopeWarnings.includes('when-notwhen-overlap'))
  assert.ok(compact('memory:m-scope@').includes('scope-mismatch'))
  assert.equal(byId('memory:m-scope@').recommendedAction, 'revise')

  assert.ok(byId('memory:m-stack@').scopeWarnings.includes('stack-tag-disjoint'))
  assert.ok(compact('memory:m-stack@').includes('scope-mismatch'))
  assert.equal(byId('memory:m-stack@').recommendedAction, 'pause')

  assert.ok(compact('memory:m-jdk8@').includes('conflicting'))
  assert.ok(compact('memory:m-jdk17@').includes('conflicting'))
  assert.equal(byId('memory:m-jdk8@').recommendedAction, 'revise')

  assert.ok(compact('skill:demo@').includes('post-read-failing'))
  assert.equal(byId('skill:demo@').recommendedAction, 'revise')
  assert.equal(byId('skill:demo@').status, 'retire-recommended')

  for (const item of review.versions) {
    const order = ['expired', 'post-read-failing', 'conflicting', 'scope-mismatch', 'unused-stale', 'expiring-soon']
    const ranks = item.decay.reasonCodes.map((code) => order.indexOf(code))
    assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b))
    assert.deepEqual(item.decay.scopeWarnings, [...item.decay.scopeWarnings].sort())
  }

  const today = await buildToday('project', cwd, { now: NOW, days: 30 })
  assert.ok(today.priority.length <= 3)
  assert.ok(today.actions.length <= 5)
  assert.ok(today.priority.every((item) => Array.isArray(item.reasonCodes)))
  assert.ok(today.priority.some((item) => item.reasonCodes.includes('expired')))
  for (const action of today.actions) {
    if (action.reasonCodes) {
      assert.equal(typeof action.recommendedAction, 'string')
      assert.match(action.nextCommand, /^nebis knowledge govern /)
    }
  }

  // The generated preview command must be directly executable and issue a reviewToken.
  const target = today.priority.find((item) => ['pause', 'demote', 'archive'].includes(item.recommendedAction))
  assert.ok(target, 'expected a directly previewable pause/archive recommendation')
  assert.match(target.nextCommand, /--reason-codes '[^']+' --context '\{/)
  const args = commandArgs(target.nextCommand)
  const preview = jsonRun(run, args)
  assert.equal(preview.written, false)
  assert.match(preview.reviewToken, /^[a-f0-9]{64}$/)
  assert.deepEqual(preview.reasonCodes, target.reasonCodes)
  assert.equal(preview.context.windowDays, 30)
  assert.equal(preview.context.asOf, '2026-12-24')
  assert.equal(preview.context.expiryWindowDays, 7)
  assert.deepEqual(preview.context.projectStackTags, ['react'])
  jsonRun(run, [...args, '--write', '--review-token', preview.reviewToken])
  const audit = jsonRun(run, ['audit', '--scope', 'project', '--json'])
  const bucket = target.recommendedAction === 'archive' ? audit.governance.memory : audit.governance.policies
  const event = bucket.find((item) => item.id === target.id && item.action === target.recommendedAction)
  assert.ok(event, `audit governance missing ${target.recommendedAction} event: ${JSON.stringify(audit.governance)}`)
  assert.deepEqual(event.reasonCodes, target.reasonCodes)
  assert.deepEqual(event.context, preview.context)
})

test('malformed expiry dates surface invalid-valid-until without hiding lifecycle expiry', async (t) => {
  const { cwd, store } = sandbox(t)
  const base = { scope: 'project', status: 'merged', kind: 'rule', ts: iso(5), evidence: [{ session: 's', step: 1, signal: 'S1' }] }
  const rows = [
    { ...base, id: 'm-invalid', claim: 'Malformed expiry rule.',
      validUntil: '2026-02-31' },
    { ...base, id: 'm-number', claim: 'Numeric expiry rule.', validUntil: 12345 },
    { ...base, id: 'm-bad-from', claim: 'Bad start but expired rule.', validFrom: '2026-02-31', validUntil: day(-2) },
  ]
  writeJsonl(path.join(store, 'memory.jsonl'), rows)
  const review = await buildKnowledgeReview('project', cwd, { now: NOW, days: 30 })
  const decay = review.versions.find((item) => item.knowledgeId.startsWith('memory:m-invalid@')).decay
  assert.ok(decay.scopeWarnings.includes('invalid-valid-until'))
  assert.deepEqual(decay.reasonCodes, [])
  assert.equal(decay.status, 'healthy')
  const numeric = review.versions.find((item) => item.knowledgeId.startsWith('memory:m-number@'))
  assert.ok(numeric.decay.scopeWarnings.includes('invalid-valid-until'))
  assert.deepEqual(numeric.decay.reasonCodes, [])
  assert.equal(numeric.decay.validUntil, null)
  const badFrom = review.versions.find((item) => item.knowledgeId.startsWith('memory:m-bad-from@'))
  assert.equal(badFrom.state, 'expired')
  assert.ok(badFrom.decay.scopeWarnings.includes('invalid-valid-until'))
  assert.deepEqual(badFrom.decay.reasonCodes, ['expired'])
  assert.equal(badFrom.decay.status, 'retire-recommended')
  assert.equal(badFrom.decay.recommendedAction, 'archive')
})

test('historical skill decay uses its own snapshot and health, and refuses non-current governance', async (t) => {
  const { cwd, store, run } = sandbox(t)
  const oldBody = '---\nname: demo\ndescription: demo\nstack: ["java"]\n---\nOld body.\n'
  const currentBody = '---\nname: demo\ndescription: demo\nstack: ["react"]\n---\nCurrent body.\n'
  const oldHash = sha256(oldBody).slice(0, 12)
  const currentHash = sha256(currentBody).slice(0, 12)
  fs.mkdirSync(path.join(store, 'versions/demo'), { recursive: true })
  fs.writeFileSync(path.join(store, 'versions/demo', `${oldHash}.md`), oldBody)
  fs.writeFileSync(path.join(store, 'skills/demo/SKILL.md'), currentBody)
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ RECALL_STACK_TAGS: ['react'] }))
  const projectHash = sha256(cwd).slice(0, 24)
  const host = { tool: 'zcode', source: 'native-hook', ts: iso(2), scope: 'project', kind: 'skill', name: 'demo', projectHash }
  writeJsonl(path.join(store, 'usage.jsonl'), [
    { ...host, session: 'old-reader', version: oldHash },
    ...['current-one', 'current-two'].map((session) => ({ ...host, session, version: currentHash })),
  ])
  writeJsonl(path.join(store, 'queue/day.jsonl'), ['current-one', 'current-two'].map((session) => ({
    tool: 'zcode', source: 'native-hook', ts: iso(1), scope: 'project', session, project: cwd,
    signals: [{ type: 'S1', refs: ['ENOENT'] }],
  })))
  const review = await buildKnowledgeReview('project', cwd, { now: NOW, days: 30 })
  const old = review.versions.find((item) => item.knowledgeId === `skill:demo@${oldHash}`)
  const current = review.versions.find((item) => item.knowledgeId === `skill:demo@${currentHash}`)
  assert.ok(old)
  assert.deepEqual(old.decay.scopeWarnings, ['stack-tag-disjoint'])
  assert.deepEqual(old.decay.reasonCodes, ['scope-mismatch'])
  assert.equal(old.decay.recommendedAction, null)
  assert.equal(old.decay.nextCommand, null)
  assert.ok(review.warnings.some((warning) => warning.includes(old.knowledgeId) &&
    /Historical skill version .* is read-only/.test(warning)))
  assert.ok(!old.decay.reasonCodes.includes('post-read-failing'))
  assert.deepEqual(current.decay.scopeWarnings, [])
  assert.deepEqual(current.decay.reasonCodes, ['post-read-failing'])
  assert.equal(current.decay.recommendedAction, 'revise')
  assert.match(current.decay.nextCommand, /^nebis knowledge govern --scope project --action revise/)
  const today = await buildToday('project', cwd, { now: NOW, days: 30 })
  assert.ok(!today.priority.some((item) => item.id === old.knowledgeId))
  const refused = run(['knowledge', 'govern', '--scope', 'project', '--action', 'pause',
    '--id', old.knowledgeId, '--reason', 'scope-mismatch', '--json'])
  assert.equal(refused.status, 3)
  assert.match(refused.stderr, /Historical skill version .* is read-only/)
})

test('historical skill without stack does not inherit the current version stack warning', async (t) => {
  const { cwd, store } = sandbox(t)
  const oldBody = '---\nname: demo\ndescription: demo\n---\nOld body without stack tags.\n'
  const currentBody = '---\nname: demo\ndescription: demo\nstack: ["java"]\n---\nCurrent body.\n'
  const oldHash = sha256(oldBody).slice(0, 12)
  const currentHash = sha256(currentBody).slice(0, 12)
  fs.mkdirSync(path.join(store, 'versions/demo'), { recursive: true })
  fs.writeFileSync(path.join(store, 'versions/demo', `${oldHash}.md`), oldBody)
  fs.writeFileSync(path.join(store, 'skills/demo/SKILL.md'), currentBody)
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ RECALL_STACK_TAGS: ['react'] }))
  writeJsonl(path.join(store, 'usage.jsonl'), [{
    tool: 'zcode', source: 'native-hook', ts: iso(2), scope: 'project', kind: 'skill', name: 'demo',
    session: 'old-reader', version: oldHash, projectHash: sha256(cwd).slice(0, 24),
  }])
  const review = await buildKnowledgeReview('project', cwd, { now: NOW, days: 30 })
  const old = review.versions.find((item) => item.knowledgeId === `skill:demo@${oldHash}`)
  const current = review.versions.find((item) => item.knowledgeId === `skill:demo@${currentHash}`)
  assert.ok(old)
  assert.ok(current)
  assert.deepEqual(old.decay.scopeWarnings, [])
  assert.deepEqual(old.decay.reasonCodes, [])
  assert.equal(old.decay.status, 'healthy')
  assert.equal(old.decay.recommendedAction, null)
  assert.equal(old.decay.nextCommand, null)
  assert.deepEqual(current.decay.scopeWarnings, ['stack-tag-disjoint'])
  assert.deepEqual(current.decay.reasonCodes, ['scope-mismatch'])
  assert.equal(current.decay.recommendedAction, 'pause')
  assert.match(current.decay.nextCommand, /^nebis knowledge govern --scope project --action pause/)
})

test('historical skill health uses its own version evidence and historical revise is refused explicitly', async (t) => {
  const { cwd, store, run } = sandbox(t)
  const oldBody = '---\nname: demo\ndescription: demo\nstack: ["java"]\n---\nOld body.\n'
  const currentBody = '---\nname: demo\ndescription: demo\nstack: ["react"]\n---\nCurrent body.\n'
  const oldHash = sha256(oldBody).slice(0, 12)
  const currentHash = sha256(currentBody).slice(0, 12)
  const oldId = `skill:demo@${oldHash}`
  fs.mkdirSync(path.join(store, 'versions/demo'), { recursive: true })
  fs.writeFileSync(path.join(store, 'versions/demo', `${oldHash}.md`), oldBody)
  fs.writeFileSync(path.join(store, 'skills/demo/SKILL.md'), currentBody)
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ RECALL_STACK_TAGS: ['react'] }))
  // The current write happened after the old reads and signals: buildHealth must not lend those sessions to either version by name.
  writeJsonl(path.join(store, 'ledger.jsonl'), [{
    ts: iso(0), scope: 'project', event: 'skill:write', skill: 'demo', reason: 'manual', before: oldHash, after: currentHash,
  }])
  const sessions = ['old-read-one', 'old-read-two']
  const projectHash = sha256(cwd).slice(0, 24)
  writeJsonl(path.join(store, 'usage.jsonl'), sessions.map((session) => ({
    tool: 'zcode', source: 'native-hook', ts: iso(2), scope: 'project', kind: 'skill', name: 'demo', session,
    version: oldHash, projectHash,
  })))
  writeJsonl(path.join(store, 'queue/day.jsonl'), sessions.map((session) => ({
    tool: 'zcode', source: 'native-hook', ts: iso(1), scope: 'project', session, project: cwd,
    signals: [{ type: 'S1', refs: ['ENOENT'] }],
  })))
  for (const session of sessions) {
    appendExposure('project', cwd, exposureKey('zcode', session, cwd),
      [{ knowledgeId: oldId, bytes: 20, estimatedTokens: 5 }], Date.parse(iso(3)))
  }
  const review = await buildKnowledgeReview('project', cwd, { now: NOW, days: 30 })
  const old = review.versions.find((item) => item.knowledgeId === oldId)
  assert.ok(old)
  assert.equal(old.effects.postReadFlaggedSessions, 2)
  assert.deepEqual(old.decay.reasonCodes, ['post-read-failing', 'scope-mismatch'])
  assert.equal(old.decay.recommendedAction, null)
  assert.equal(old.decay.nextCommand, null)
  assert.ok(review.warnings.some((warning) => warning.includes(oldId) && /is read-only/.test(warning)))
  const refused = run(['knowledge', 'govern', '--scope', 'project', '--action', 'revise',
    '--id', oldId, '--reason', 'post-read-failing+scope-mismatch', `--text=${oldBody}Revised.\n`, '--json'])
  assert.equal(refused.status, 3, refused.stderr + refused.stdout)
  assert.match(refused.stderr, /历史版本/)
})

test('knowledge govern flag form previews, confirms, archives, restores, revises expiry, and rejects bad input', (t) => {
  const { cwd, store, run } = sandbox(t)
  const base = { scope: 'project', status: 'merged', kind: 'rule', ts: iso(3), evidence: [{ session: 's', step: 1, signal: 'S1' }] }
  // CLI governance validates against the real current day; keep the fixture future-dated.
  const futureDay = (daysFromNow) => new Date(Date.now() + daysFromNow * 86400000).toISOString().slice(0, 10)
  const rowA = { ...base, id: 'm-a', claim: 'First governed rule.', validUntil: futureDay(2) }
  const rowB = { ...base, id: 'm-b', claim: 'Second governed rule.' }
  const rows = [rowA, rowB]
  writeJsonl(path.join(store, 'memory.jsonl'), rows)
  const idA = `memory:m-a@${memoryHash(rowA)}`
  const idB = `memory:m-b@${memoryHash(rowB)}`
  const before = fs.readFileSync(path.join(store, 'memory.jsonl'), 'utf8')

  const missing = run(['knowledge', 'govern', '--scope', 'project', '--action', 'pause', '--json'])
  assert.equal(missing.status, 2)
  const forced = run(['knowledge', 'govern', '--scope', 'project', '--action', 'pause', '--id', idA, '--reason', 'x', '--force', '--json'])
  assert.equal(forced.status, 2)
  const badContext = run(['knowledge', 'govern', '--scope', 'project', '--action', 'pause', '--id', idA, '--reason', 'x', '--context', '{', '--json'])
  assert.equal(badContext.status, 2)
  assert.match(badContext.stderr, /--context must be valid JSON/)

  const preview = jsonRun(run, ['knowledge', 'govern', '--scope', 'project', '--action', 'pause', '--id', idA, '--reason', 'temporary pause', '--json'])
  assert.equal(preview.written, false)
  assert.match(preview.reviewToken, /^[a-f0-9]{64}$/)
  assert.equal(fs.readFileSync(path.join(store, 'memory.jsonl'), 'utf8'), before)
  const applied = jsonRun(run, ['knowledge', 'govern', '--scope', 'project', '--action', 'pause', '--id', idA, '--reason', 'temporary pause', '--write', '--review-token', preview.reviewToken, '--json'])
  assert.equal(applied.written, true)
  assert.ok(jsonRun(run, ['knowledge', '--scope', 'project', '--json']).governance.policies.some((item) => item.id === idA))
  const badToken = run(['knowledge', 'govern', '--scope', 'project', '--action', 'resume', '--id', idA, '--reason', 'resume', '--write', '--review-token', '0'.repeat(64), '--json'])
  assert.equal(badToken.status, 3)
  const resumePreview = jsonRun(run, ['knowledge', 'govern', '--scope', 'project', '--action', 'resume', '--id', idA, '--reason', 'resume', '--json'])
  jsonRun(run, ['knowledge', 'govern', '--scope', 'project', '--action', 'resume', '--id', idA, '--reason', 'resume', '--write', '--review-token', resumePreview.reviewToken, '--json'])
  assert.equal(jsonRun(run, ['knowledge', '--scope', 'project', '--json']).governance.policies.length, 0)

  // Legacy stdin JSON with governance annotations is recorded and audited.
  const annotations = { reasonCodes: ['expired'], context: { windowDays: 30, asOf: '2026-12-24', exposures: 0, readSessions: 0, flaggedSessions: 0, expiryWindowDays: 7, projectStackTags: ['react'] } }
  const archiveInput = { action: 'archive', ids: [idA], reason: 'expired rule', ...annotations }
  const archivePreview = jsonRun(run, ['knowledge', 'govern', '--scope', 'project', '--json'], JSON.stringify(archiveInput))
  assert.equal(archivePreview.written, false)
  jsonRun(run, ['knowledge', 'govern', '--scope', 'project', '--write', '--json'], JSON.stringify({ ...archiveInput, reviewToken: archivePreview.reviewToken }))
  const retired = fs.readFileSync(path.join(store, 'memory.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  assert.equal(retired.find((row) => row.id === 'm-a').status, 'retired')
  const audit = jsonRun(run, ['audit', '--scope', 'project', '--json'])
  const event = audit.governance.memory.find((item) => item.id === idA && item.action === 'archive')
  assert.ok(event, `audit governance missing archive event: ${JSON.stringify(audit.governance)}`)
  assert.deepEqual(event.reasonCodes, ['expired'])
  assert.equal(event.context.expiryWindowDays, 7)
  assert.equal(event.canRestore, true)
  const knowledge = jsonRun(run, ['knowledge', '--scope', 'project', '--json'])
  assert.ok(knowledge.governance.history.some((item) => item.id === idA && item.reasonCodes?.[0] === 'expired'))

  const restorePreview = jsonRun(run, ['knowledge', 'govern', '--scope', 'project', '--action', 'restore', '--id', idA, '--reason', 'restore expired', '--json'])
  jsonRun(run, ['knowledge', 'govern', '--scope', 'project', '--action', 'restore', '--id', idA, '--reason', 'restore expired', '--write', '--review-token', restorePreview.reviewToken, '--json'])
  const restored = fs.readFileSync(path.join(store, 'memory.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  assert.equal(restored.find((row) => row.id === 'm-a').status, 'merged')

  // Revise only the expiry date (body omitted) updates the replacement row.
  const revisePreview = jsonRun(run, ['knowledge', 'govern', '--scope', 'project', '--action', 'revise', '--id', idA, '--reason', 'extend expiry', '--valid-until', day(30), '--json'])
  const revised = jsonRun(run, ['knowledge', 'govern', '--scope', 'project', '--action', 'revise', '--id', idA, '--reason', 'extend expiry', '--valid-until', day(30), '--write', '--review-token', revisePreview.reviewToken, '--json'])
  assert.ok(revised.newId)
  const rowsAfter = fs.readFileSync(path.join(store, 'memory.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const replacement = rowsAfter.find((row) => `memory:${row.id}@${memoryHash(row)}` === revised.newId)
  assert.equal(replacement.validUntil, day(30))
  assert.equal(replacement.claim, rowA.claim)

  // Skill archive is refused (skills use pause/demote/revise).
  const skillBody = '---\nname: demo\ndescription: demo\n---\nbody\n'
  fs.writeFileSync(path.join(store, 'skills/demo/SKILL.md'), skillBody)
  const skillId = `skill:demo@${sha256(skillBody).slice(0, 12)}`
  const skillArchive = run(['knowledge', 'govern', '--scope', 'project', '--action', 'archive', '--id', skillId, '--reason', 'nope', '--json'])
  assert.equal(skillArchive.status, 3)
  assert.ok(idB)
})

test('knowledge govern flag form accepts policy batches over two and records decay annotations', (t) => {
  const { cwd, store, run } = sandbox(t)
  const base = { scope: 'project', status: 'merged', kind: 'rule', ts: iso(3), evidence: [{ session: 's', step: 1, signal: 'S1' }] }
  const rows = ['a', 'b', 'c'].map((id) => ({ ...base, id: `m-${id}`, claim: `Batch rule ${id}.` }))
  writeJsonl(path.join(store, 'memory.jsonl'), rows)
  const ids = rows.map((row) => `memory:${row.id}@${memoryHash(row)}`)
  const context = {
    windowDays: 30, asOf: '2026-12-24', exposures: 0, readSessions: 0, flaggedSessions: 0,
    expiryWindowDays: 7, projectStackTags: ['react'],
  }
  const head = ['knowledge', 'govern', '--scope', 'project', '--action', 'pause', '--reason', 'batch pause',
    '--reason-codes', 'scope-mismatch', '--context', JSON.stringify(context), '--json']
  const args = [...head]
  for (const id of ids) args.push('--id', id)
  const preview = jsonRun(run, args)
  assert.equal(preview.written, false)
  assert.deepEqual(preview.ids, ids)
  assert.deepEqual(preview.reasonCodes, ['scope-mismatch'])
  assert.deepEqual(preview.context, context)
  assert.match(preview.reviewToken, /^[a-f0-9]{64}$/)
  jsonRun(run, [...args, '--write', '--review-token', preview.reviewToken])
  const audit = jsonRun(run, ['audit', '--scope', 'project', '--json'])
  for (const id of ids) {
    const event = audit.governance.policies.find((item) => item.id === id)
    assert.ok(event, `audit governance missing policy for ${id}`)
    assert.equal(event.action, 'pause')
    assert.deepEqual(event.reasonCodes, ['scope-mismatch'])
    assert.deepEqual(event.context, context)
  }
})
