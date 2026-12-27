/**
 * SPEC-18 / P0-05: additive recall result contract for --json and --preview.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const BIN = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))

function makeFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-recall-contract-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of Object.keys(env)) if (/^NEBIS_/.test(key)) delete env[key]
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: opts.cwd ?? project,
      env: { ...env, ...(opts.env ?? {}) },
      input: opts.input,
      encoding: 'utf8',
      timeout: 30000,
    })
  const json = (args, opts) => {
    const result = run([...args, '--json'], opts)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    return JSON.parse(result.stdout)
  }
  assert.equal(run(['init', '--scope', 'project', '--json']).status, 0)
  const store = path.join(project, '.nebis')
  return { root, home, project, store, env, run, json }
}

function snapshot(dir) {
  const out = {}
  if (!fs.existsSync(dir)) return out
  const walk = (current, rel) => {
    for (const name of fs.readdirSync(current).sort()) {
      const childRel = rel ? `${rel}/${name}` : name
      const full = path.join(current, name)
      const stat = fs.lstatSync(full)
      if (stat.isDirectory()) walk(full, childRel)
      else if (stat.isFile()) out[childRel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
    }
  }
  walk(dir, '')
  return out
}

function appendMemory(fx, row) {
  fs.appendFileSync(path.join(fx.store, 'memory.jsonl'), JSON.stringify(row) + '\n')
}

function writeSkill(fx, name, body) {
  const dir = path.join(fx.store, 'skills', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body)
}

test('SPEC-18: recall --json and --preview carry the additive details contract without side effects', (t) => {
  const fx = makeFixture(t)
  // A real accepted memory with proposal provenance.
  const added = fx.json(['add', 'Always state tax on quotes.', '--no-export'])
  const addedRow = fs
    .readFileSync(path.join(fx.store, 'memory.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((row) => row.claim === 'Always state tax on quotes.')
  assert.ok(addedRow)
  assert.ok(addedRow.proposal)

  const soon = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10)
  const ts = '2026-12-20T00:00:00.000Z'
  appendMemory(fx, {
    id: 'm-soon',
    ts,
    status: 'merged',
    kind: 'rule',
    claim: 'invoice export validation covers pagination',
    evidence: [{ session: 'secret-session-a', step: 1, signal: 'S1' }, { session: 'secret-session-b', step: 2, signal: 'S2' }],
    validUntil: soon,
    verificationTier: 'T2',
    when: 'billing export',
    notWhen: 'internal draft',
    applicability: { paths: ['src/**'], taskTypes: ['bugfix'], os: [process.platform], stack: ['typescript'] },
  })
  appendMemory(fx, {
    id: 'm-low',
    ts,
    status: 'merged',
    kind: 'fact',
    claim: 'invoice export validation legacy fallback',
    confidence: 'low',
    evidence: [{ session: 'secret-session-c', step: 1, signal: 'S1' }],
  })
  appendMemory(fx, { id: 'm-jdk17', ts, status: 'merged', claim: '使用 JDK 17' })
  appendMemory(fx, { id: 'm-jdk8', ts, status: 'merged', claim: '使用 JDK 8' })
  writeSkill(
    fx,
    'billing-export',
    '---\nname: billing-export\ndescription: invoice export validation and quotation checks\npaths: src/**\ntaskTypes: bugfix\nlanguages: typescript\naliases: invoice, quotation\n---\nFollow the billing checklist.\n',
  )

  const storeBefore = snapshot(fx.store)

  // Manual search (existing --json shape plus contract + details).
  const search = fx.json(['recall', '--path', 'src/app.js', 'invoice export validation', '--limit', '20'])
  assert.deepEqual(search.contract, { name: 'nebis.recall', version: 1, mode: 'search' })
  assert.ok(Array.isArray(search.hits))
  assert.equal(typeof search.limit, 'number')
  assert.equal(typeof search.total, 'number')
  assert.equal(typeof search.truncated, 'boolean')
  assert.ok(Array.isArray(search.warnings))
  for (const hit of search.hits) {
    for (const key of ['kind', 'id', 'scope', 'text', 'score', 'version']) assert.ok(Object.hasOwn(hit, key), `old hit field ${key}`)
    assert.equal(hit.knowledgeId, `${hit.kind}:${hit.id}@${hit.version}`)
    assert.equal(hit.details.knowledgeId, hit.knowledgeId)
  }
  const byId = Object.fromEntries(search.hits.map((hit) => [hit.id, hit]))
  const soonHit = byId['m-soon']
  assert.ok(soonHit, `missing m-soon: ${Object.keys(byId)}`)
  assert.equal(soonHit.details.content.kind, 'memory')
  assert.equal(soonHit.details.content.id, 'm-soon')
  assert.equal(soonHit.details.content.version, soonHit.version)
  assert.equal(soonHit.details.content.scope, 'project')
  assert.equal(soonHit.details.content.text, 'invoice export validation covers pagination')
  assert.equal(soonHit.details.reason.code, 'matched')
  assert.ok(soonHit.details.reason.channels.includes('lexical'))
  assert.equal(typeof soonHit.details.reason.score, 'number')
  assert.ok(Array.isArray(soonHit.details.reason.groups))
  assert.ok(Array.isArray(soonHit.details.reason.aliases))
  assert.equal(soonHit.details.reason.ranking, null)
  assert.deepEqual(soonHit.details.applicability, {
    scope: 'project',
    when: 'billing export',
    notWhen: 'internal draft',
    paths: ['src/**'],
    taskTypes: ['bugfix'],
    os: [process.platform],
    stack: ['typescript'],
    matchedPaths: ['src/app.js'],
  })
  assert.equal(soonHit.details.provenance.source, 'project')
  assert.equal(soonHit.details.provenance.kind, 'memory')
  assert.equal(soonHit.details.provenance.version, soonHit.version)
  assert.equal(soonHit.details.provenance.recordedAt, ts)
  assert.equal(soonHit.details.provenance.review.status, 'merged')
  assert.equal(soonHit.details.provenance.review.evidenceCount, 2)
  assert.equal(soonHit.details.provenance.review.verificationTier, 'T2')
  assert.equal(soonHit.details.provenance.review.promoted, false)
  assert.equal(soonHit.details.provenance.review.mandatory, false)
  assert.equal(soonHit.details.provenance.review.packageDigest, null)
  assert.equal(soonHit.details.lifecycle.state, 'active')
  assert.equal(soonHit.details.lifecycle.validUntil, soon)
  assert.equal(soonHit.details.lifecycle.expiringSoon, true)
  assert.ok(soonHit.details.notices.some((item) => item.code === 'expiring-soon'))
  assert.equal(soonHit.details.feedback.readCommand, 'nebis usage memory m-soon')
  assert.equal(soonHit.details.feedback.recorded, null)

  const lowHit = byId['m-low']
  assert.ok(lowHit)
  assert.ok(lowHit.details.notices.some((item) => item.code === 'low-confidence'))
  assert.equal(lowHit.details.lifecycle.expiringSoon, false)

  const skillHit = byId['billing-export']
  assert.ok(skillHit, 'missing skill hit')
  assert.equal(skillHit.details.content.kind, 'skill')
  assert.equal(skillHit.details.content.id, 'billing-export')
  assert.equal(skillHit.details.content.version, skillHit.version)
  assert.equal(skillHit.details.content.tier, skillHit.tier ?? null)
  assert.equal(skillHit.details.provenance.source, 'project')
  assert.equal(skillHit.details.provenance.review.status, 'active')
  assert.equal(skillHit.details.provenance.review.mandatory, false)
  assert.equal(skillHit.details.feedback.readCommand, 'nebis usage skill billing-export')
  assert.deepEqual(skillHit.details.applicability.paths, ['src/**'])
  assert.deepEqual(skillHit.details.applicability.taskTypes, ['bugfix'])
  assert.deepEqual(skillHit.details.applicability.stack, ['typescript'])
  assert.equal(skillHit.details.applicability.matchedPaths.includes('src/app.js'), true)

  const taxSearch = fx.json(['recall', 'tax'])
  const taxHit = taxSearch.hits.find((hit) => hit.id === addedRow.id)
  assert.ok(taxHit, 'accepted memory should be recalled by its claim words')
  assert.equal(taxHit.details.provenance.review.proposalId, addedRow.proposal)
  assert.equal(typeof taxHit.details.provenance.review.proposalHash, 'string')
  assert.equal(taxHit.details.provenance.review.evidenceCount, Array.isArray(addedRow.evidence) ? addedRow.evidence.length : 0)

  // Conflict hints are additive and do not alter hit selection.
  const conflict = fx.json(['recall', 'JDK', '--limit', '10'])
  const jdkHits = conflict.hits.filter((hit) => ['m-jdk17', 'm-jdk8'].includes(hit.id))
  assert.equal(jdkHits.length, 2)
  for (const hit of jdkHits) {
    assert.ok(hit.details.notices.some((item) => item.code === 'conflict'), JSON.stringify(hit.details.notices))
  }

  // No evidence sessions or absolute project paths leak through the overlay.
  const serializedDetails = JSON.stringify(search.hits.map((hit) => hit.details))
  assert.doesNotMatch(serializedDetails, /secret-session/)
  assert.equal(serializedDetails.includes(fx.root), false)

  // Default text output stays the old line-oriented form.
  const plain = fx.run(['recall', '--path', 'src/app.js', 'invoice export validation', '--limit', '20'])
  assert.equal(plain.status, 0, plain.stderr)
  assert.match(plain.stdout, /^\[project\/memory\] m-soon — invoice export validation covers pagination/m)
  assert.doesNotMatch(plain.stdout, /"details"|"contract"|notices/)

  // Preview: same additive details, budget/text unchanged, zero side effects.
  assert.deepEqual(snapshot(fx.store), storeBefore)
  const previewArgs = ['recall', '--preview', '--tool', 'zcode', '--session', 'preview-session', 'invoice export validation']
  const preview = fx.json(previewArgs)
  assert.deepEqual(preview.contract, { name: 'nebis.recall', version: 1, mode: 'preview' })
  assert.ok(preview.selected.length > 0)
  for (const item of preview.selected) {
    for (const key of ['knowledgeId', 'bytes', 'estimatedTokens', 'score', 'scope']) assert.ok(Object.hasOwn(item, key), `old selected field ${key}`)
    for (const key of ['id', 'kind', 'version', 'text', 'details']) assert.ok(Object.hasOwn(item, key), `new selected field ${key}`)
    assert.equal(item.details.knowledgeId, item.knowledgeId)
    assert.equal(item.details.content.text, item.text)
    assert.equal(typeof item.details.reason.code, 'string')
    assert.ok(Array.isArray(item.details.notices))
    assert.equal(item.details.feedback.recorded, null)
  }
  assert.equal(preview.bytes, preview.headerBytes + preview.selected.reduce((sum, item) => sum + item.bytes, 0))
  assert.equal(preview.estimatedTokens, Math.ceil(preview.bytes / 4))
  assert.deepEqual(fx.json(previewArgs), preview, 'preview output should be deterministic')
  assert.deepEqual(snapshot(fx.store), storeBefore, '--preview must not write exposure or any store file')
  assert.equal(fs.existsSync(path.join(fx.store, 'stats')), false)

  // A real hook with the same session produces the same text and does record exposure.
  const hook = fx.run(['hook', '--tool', 'zcode'], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'preview-session', prompt: 'invoice export validation', cwd: fx.project }),
  })
  assert.equal(hook.status, 0, hook.stderr)
  const injected = JSON.parse(hook.stdout || '{}')?.hookSpecificOutput?.additionalContext ?? null
  if (preview.text) assert.equal(injected, preview.text)
  assert.ok(fs.existsSync(path.join(fx.store, 'stats', 'recalls')))
})
