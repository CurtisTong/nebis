/**
 * SPEC-49: knowledge freshness, validity baselines and retirement governance.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { buildKnowledgeReview } from '../dist/knowledge-review.js'
import { FRESHNESS_TTL_DAYS, computeFreshness } from '../dist/lifecycle.js'
import { buildStale } from '../dist/stale.js'
import { memoryHash } from '../dist/store.js'
import { buildToday } from '../dist/today.js'

const NOW = Date.UTC(2027, 0, 10)
const iso = (daysFromNow) => new Date(NOW + daysFromNow * 86400000).toISOString()
const day = (daysFromNow) => new Date(NOW + daysFromNow * 86400000).toISOString().slice(0, 10)

function cleanEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...extra }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'REMOTE_PROVIDER']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

function sandbox(t, prefix = 'nebis-spec49-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
  const env = cleanEnv(home)
  const cliUrl = new URL('../dist/cli.js', import.meta.url).href
  const script = `import { main } from '${cliUrl}'
Date.now = () => ${NOW}
await main(process.argv.slice(1))`
  const run = (args, input, opts = {}) => spawnSync(process.execPath, ['--input-type=module', '-e', script, ...args], {
    cwd: opts.cwd ?? cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 20000,
  })
  const json = (args, input, status = 0) => {
    const result = run(args, input)
    assert.equal(result.status, status, `${args.join(' ')}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
    return JSON.parse(result.stdout)
  }
  assert.equal(json(['init', '--scope', 'project', '--json']).created, true)
  const store = path.join(cwd, '.nebis')
  const memoryFile = path.join(store, 'memory.jsonl')
  const writeMemory = (rows) => fs.writeFileSync(memoryFile, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  const baseRow = (id, claim, extra = {}) => ({
    id, scope: 'project', status: 'merged', kind: 'rule', ts: iso(-5), claim,
    evidence: [{ session: 's1', step: 1, signal: 'S1' }], ...extra,
  })
  const commandArgs = (command) => (command.match(/'[^']*'|"[^"]*"|\S+/g) || []).slice(1)
    .map((token) => {
      const inline = token.match(/^(--[^=]+)="([^"]*)"$/)
      if (inline) return `${inline[1]}=${inline[2]}`
      return token.startsWith("'") || token.startsWith('"') ? token.slice(1, -1) : token
    })
  return { root, cwd, home, store, env, memoryFile, run, json, writeMemory, baseRow, commandArgs }
}

test('SPEC-49: deterministic freshness model and TTL tiers', () => {
  assert.deepEqual({ ...FRESHNESS_TTL_DAYS }, { ephemeral: 30, standard: 90, evergreen: null })
  const entry = { status: 'merged', ts: new Date(NOW - 2 * 86400000).toISOString() }
  const opts = { nowMs: NOW, lastUsedMs: NOW - 2 * 86400000, expiryWindowDays: 7, staleDays: 30 }
  assert.equal(computeFreshness(entry, opts), 'fresh')
  assert.equal(computeFreshness({ ...entry, validUntil: day(3) }, opts), 'stale')
  assert.equal(computeFreshness({ ...entry, validUntil: day(10) }, opts), 'aging')
  assert.equal(computeFreshness({ ...entry, validUntil: day(-1) }, opts), 'expired')
  assert.equal(computeFreshness(entry, { ...opts, pathMissing: true }), 'stale')
  assert.equal(computeFreshness(entry, { ...opts, lastUsedMs: NOW - 19 * 86400000 }), 'aging')
  assert.equal(computeFreshness(entry, { ...opts, lastUsedMs: NOW - 31 * 86400000 }), 'stale')
  assert.equal(computeFreshness({ status: 'merged', ts: iso(-5) }, { nowMs: NOW, lastUsedMs: NOW, staleDays: 30 }), 'fresh')
})

test('SPEC-49: add --ttl computes validUntil and validates bad combinations', (t) => {
  const { cwd, memoryFile, run, json } = sandbox(t)
  const expected = day(30)
  const added = json(['add', 'Quote rules expire after a month.', '--ttl', '30', '--no-export', '--scope', 'project', '--json'])
  assert.equal(added.applied, true)
  assert.equal(added.validUntil, expected)
  const rows = fs.readFileSync(memoryFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(rows.at(-1).validUntil, expected)

  const draft = json(['add', 'Draft with ttl.', '--ttl', '7', '--draft', '--scope', 'project', '--json'])
  assert.equal(draft.draft, true)
  assert.equal(draft.validUntil, day(7))

  const before = fs.readFileSync(memoryFile, 'utf8')
  for (const ttl of ['0', '3651', '-1', 'abc', '1.5', '']) {
    const result = run(['add', 'invalid', '--ttl', ttl, '--no-export', '--scope', 'project', '--json'])
    assert.equal(result.status, 2, `--ttl ${JSON.stringify(ttl)}: ${result.stderr}`)
  }
  const both = run(['add', 'both', '--ttl', '5', '--valid-until', '2027-02-01', '--no-export', '--scope', 'project', '--json'])
  assert.equal(both.status, 2)
  assert.match(both.stderr, /--ttl.*--valid-until|mutually exclusive/i)
  const skill = run(['add', 'playbook', '--skill', 'demo-ttl', '--ttl', '30', '--scope', 'project', '--json'])
  assert.equal(skill.status, 2)
  const wrongCommand = run(['status', '--ttl', '30', '--json'], undefined, { cwd })
  assert.equal(wrongCommand.status, 2)
  assert.match(wrongCommand.stderr, /--ttl is only for add/)
  assert.equal(fs.readFileSync(memoryFile, 'utf8'), before)
})

test('SPEC-49: stale checks literal applicability.paths safely and attaches freshness/action', (t) => {
  const { cwd, home, writeMemory, baseRow } = sandbox(t)
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src', 'app.ts'), 'export {}\n')
  fs.writeFileSync(path.join(home, 'secret.txt'), 'private\n')
  fs.symlinkSync(home, path.join(cwd, 'link'))
  const rows = [
    baseRow('m-missing', 'Missing path rule.', { ts: iso(-2), applicability: { paths: ['src/missing.ts'] } }),
    baseRow('m-present', 'Present path rule.', { ts: iso(-2), applicability: { paths: ['src', 'does/not/matter.ts'] } }),
    baseRow('m-glob', 'Glob path rule.', { ts: iso(-2), applicability: { paths: ['src/**/*.ts'] } }),
    baseRow('m-traversal', 'Traversal rule.', { ts: iso(-2), applicability: { paths: ['../home/secret.txt'] } }),
    baseRow('m-symlink', 'Symlink escape rule.', { ts: iso(-2), applicability: { paths: ['link/secret.txt'] } }),
    baseRow('m-inactive', 'Old unused rule.', { ts: iso(-60) }),
    baseRow('m-expired', 'Expired rule.', { ts: iso(-10), validUntil: day(-2) }),
  ]
  writeMemory(rows)
  const report = buildStale('project', cwd, { now: NOW, days: 30 })
  const byId = (id) => report.items.find((item) => item.knowledgeId === `memory:${id}@${memoryHash(rows.find((row) => row.id === id))}`)
  const missing = byId('m-missing')
  assert.ok(missing)
  assert.ok(missing.reasons.includes('applicability-path-missing'))
  assert.equal(missing.freshnessState, 'stale')
  assert.equal(missing.recommendedAction, 'archive')
  assert.equal(byId('m-present'), undefined)
  assert.equal(byId('m-glob'), undefined)
  assert.equal(byId('m-traversal'), undefined)
  const linked = byId('m-symlink')
  assert.ok(linked)
  assert.ok(linked.reasons.includes('applicability-path-missing'))
  const inactive = byId('m-inactive')
  assert.ok(inactive.reasons.includes('inactive'))
  assert.equal(inactive.recommendedAction, 'review')
  assert.equal(inactive.freshnessState, 'stale')
  const expired = byId('m-expired')
  assert.ok(expired.reasons.includes('expired'))
  assert.equal(expired.freshnessState, 'expired')
  assert.equal(expired.recommendedAction, 'archive')
  assert.doesNotMatch(JSON.stringify(report), /private|secret/)
})

test('SPEC-49: knowledge review surfaces previewable stale/expired governance commands without writing', async (t) => {
  const { cwd, memoryFile, run, json, writeMemory, baseRow, commandArgs } = sandbox(t)
  const rows = [
    baseRow('m-path', 'Path-specific rule.', { ts: iso(-2), applicability: { paths: ['removed/config.yaml'] } }),
    baseRow('m-old', 'Long unused rule.', { ts: iso(-50) }),
    baseRow('m-expired', 'Expired rule.', { ts: iso(-10), validUntil: day(-1) }),
    baseRow('m-expiring', 'Expiring soon rule.', { ts: iso(-2), validUntil: day(3) }),
  ]
  writeMemory(rows)
  const before = fs.readFileSync(memoryFile, 'utf8')
  const review = await buildKnowledgeReview('project', cwd, { now: NOW, days: 30 })
  const pathId = `memory:m-path@${memoryHash(rows[0])}`
  const oldId = `memory:m-old@${memoryHash(rows[1])}`
  const pathItem = review.governance.items.find((item) => item.ids.includes(pathId))
  assert.ok(pathItem, JSON.stringify(review.governance.items))
  assert.equal(pathItem.kind, 'stale')
  assert.equal(pathItem.action, 'archive')
  assert.match(pathItem.nextCommand, /^nebis knowledge govern --scope project --action archive --id memory:.* --reason "applicability-path-missing" --json$/)
  const oldItem = review.governance.items.find((item) => item.ids.includes(oldId))
  assert.ok(oldItem, JSON.stringify(review.governance.items))
  assert.equal(oldItem.action, 'pause')
  assert.match(oldItem.nextCommand, /--action pause .* --reason "inactive"/)

  const cli = json(['knowledge', '--scope', 'project', '--json'])
  assert.deepEqual(cli, JSON.parse(JSON.stringify(review)))
  assert.equal(fs.readFileSync(memoryFile, 'utf8'), before)

  const args = commandArgs(pathItem.nextCommand)
  assert.ok(args.includes('archive'))
  const preview = json(args)
  assert.equal(preview.written, false)
  assert.match(preview.reviewToken, /^[a-f0-9]{64}$/)
  assert.equal(fs.readFileSync(memoryFile, 'utf8'), before)
  const applied = json([...args, '--write', '--review-token', preview.reviewToken])
  assert.equal(applied.written, true)
  const after = fs.readFileSync(memoryFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(after.find((row) => row.id === 'm-path').status, 'retired')

  const today = await buildToday('project', cwd, { now: NOW, days: 30 })
  assert.ok(today.freshness.retirementCandidates >= 2)
  assert.ok(today.freshness.expired >= 1)
  assert.ok(today.freshness.expiringSoon >= 1)
  assert.ok(today.freshness.stale >= 1)
  assert.ok(today.freshness.commands.some((command) => /nebis knowledge govern/.test(command)))
  const cliToday = json(['today', '--scope', 'project', '--json'])
  assert.equal(typeof cliToday.freshness.retirementCandidates, 'number')
  assert.ok(Array.isArray(cliToday.freshness.commands))
})

test('SPEC-49: clean today keeps freshness summary low-noise', async (t) => {
  const { cwd } = sandbox(t, 'nebis-spec49-clean-')
  const today = await buildToday('project', cwd, { now: NOW, days: 30 })
  assert.deepEqual(today.freshness, { stale: 0, expired: 0, expiringSoon: 0, retirementCandidates: 0, commands: [] })
  assert.deepEqual(today.actions, [])
})
