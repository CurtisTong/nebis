/**
 * P1-03: offline recall relevance, applicability, conflict/expiry/paused
 * boundaries and duplicate hints.
 *
 * All checks use isolated temporary stores with an independent HOME /
 * USERPROFILE. No model, embedding, vector store or network call is used.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  evaluateApplicationNotes,
  matchGlob,
  scoreHybridDocuments,
} from '../dist/recall-hybrid.js'
import { memoryHash } from '../dist/store.js'

const BIN = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))

function makeFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-p103-recall-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of Object.keys(env)) if (/^NEBIS_/.test(key)) delete env[key]
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args, opts = {}) => {
    let last
    // Host environments can occasionally stall a fresh Node spawn; retry only
    // the host-side timeout, never a real command failure.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      last = spawnSync(process.execPath, [BIN, ...args], {
        cwd: opts.cwd ?? project,
        env,
        input: opts.input,
        encoding: 'utf8',
        timeout: opts.timeout ?? 8000,
      })
      if (!(last?.error?.code === 'ETIMEDOUT' || (last?.status === null && last?.error))) return last
    }
    return last
  }
  const json = (args, opts) => {
    const separator = args.indexOf('--')
    const input = separator >= 0
      ? [...args.slice(0, separator), '--json', ...args.slice(separator)]
      : [...args, '--json']
    const result = run(input, opts)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    return JSON.parse(result.stdout)
  }
  const init = run(['init', '--scope', 'project', '--json'])
  assert.equal(init.status, 0, init.stderr || init.stdout)
  return { root, home, project, store: path.join(project, '.nebis'), env, run, json }
}

function appendMemory(fx, row) {
  fs.appendFileSync(path.join(fx.store, 'memory.jsonl'), `${JSON.stringify(row)}\n`)
}

function hook(fx, prompt, session = 'p103-session') {
  const result = fx.run(['hook', '--tool', 'zcode'], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt, session_id: session, cwd: fx.project }),
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return JSON.parse(result.stdout || '{}')?.hookSpecificOutput?.additionalContext ?? ''
}

test('P1-03: offline note applicability, directory globs and ranking stay local and deterministic', () => {
  // notWhen strongly matched suppresses; an unrelated partial term overlap does not.
  const localOnly = evaluateApplicationNotes(
    { when: '本地开发调试服务', notWhen: '本地开发 127.0.0.1 调试' },
    '本地开发 127.0.0.1 调试监听配置',
  )
  assert.equal(localOnly.applicable, false)
  assert.equal(localOnly.reason, 'not-when-match')

  const unrelated = evaluateApplicationNotes(
    { when: 'PostgreSQL 数据库迁移', notWhen: 'SQLite 本地测试或 MySQL 迁移' },
    'PostgreSQL 迁移索引优化',
  )
  assert.equal(unrelated.applicable, true)

  const whenHit = evaluateApplicationNotes(
    { when: 'PostgreSQL 数据库表结构迁移或加索引' },
    'PostgreSQL 数据库表结构迁移或加索引',
  )
  assert.equal(whenHit.applicable, true)
  assert.ok(whenHit.boost > 1)

  // `packages/web/**` matches a query that names only the directory.
  assert.equal(matchGlob('packages/web/**', 'packages/web'), true)
  assert.equal(matchGlob('packages/web/**', 'packages/web/src/App.tsx'), true)
  assert.equal(matchGlob('packages/web/**', 'packages/api/src/App.ts'), false)

  // Offline bilingual concept bridge lifts an English postmortem skill for a
  // Chinese root-cause query, and the same scoring is deterministic.
  const docs = [
    { title: 'incident-postmortem', text: 'Blameless production incident postmortem template with timeline, root cause, and action items.', aliases: [] },
    { title: 'database', text: 'PostgreSQL 大表建索引必须避免阻塞线上写入。', aliases: [] },
  ]
  const first = scoreHybridDocuments('线上故障复盘模板和根因分析步骤', docs)
  const second = scoreHybridDocuments('线上故障复盘模板和根因分析步骤', docs)
  assert.deepEqual(first, second)
  assert.ok(first[0].score > first[1].score, JSON.stringify(first))
  assert.ok(first[0].match.bilingualHits >= 1)
})

test('P1-03: conflicts, expired/scheduled/paused items are not mis-recalled and hints are auditable', (t) => {
  const fx = makeFixture(t)
  const ts = '2026-12-20T00:00:00.000Z'
  const soon = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10)
  const activeConflictA = { id: 'm-jdk17', ts, status: 'merged', claim: '本项目使用 JDK 17。' }
  const activeConflictB = { id: 'm-jdk8', ts, status: 'merged', claim: '本项目使用 JDK 8。' }
  appendMemory(fx, activeConflictA)
  appendMemory(fx, activeConflictB)
  appendMemory(fx, { id: 'm-expired', ts, status: 'merged', claim: '边缘项目 exceled 过期规则必须隐藏。', validUntil: '2000-01-01' })
  appendMemory(fx, { id: 'm-scheduled', ts, status: 'merged', claim: '边缘项目未来生效规则必须隐藏。', validFrom: '2999-01-01' })
  appendMemory(fx, { id: 'm-retired', ts, status: 'retired', claim: '边缘项目已退役规则必须隐藏。' })
  appendMemory(fx, { id: 'm-rolled', ts, status: 'rolled_back', claim: '边缘项目已回滚规则必须隐藏。' })
  appendMemory(fx, { id: 'm-expiring', ts, status: 'merged', claim: '边缘项目 expiring rule soon.', validUntil: soon })
  appendMemory(fx, { id: 'm-dup-a', ts, status: 'merged', claim: '边缘项目 duplicate rule.' })
  appendMemory(fx, { id: 'm-dup-b', ts, status: 'merged', claim: '边缘项目 duplicate rule' })
  const pausedRow = { id: 'm-paused', ts, status: 'merged', claim: '边缘项目 pauseproj governed memory rule' }
  appendMemory(fx, pausedRow)

  // Manual recall keeps conflict rows for review, with conflict notices.
  const conflictSearch = fx.json(['recall', '--scope', 'project', '--limit', '10', '--', '本项目 JDK'])
  const jdkHits = conflictSearch.hits.filter((hit) => ['m-jdk17', 'm-jdk8'].includes(hit.id))
  assert.equal(jdkHits.length, 2)
  for (const hit of jdkHits) {
    assert.ok(hit.details.notices.some((notice) => notice.code === 'conflict'), JSON.stringify(hit.details.notices))
  }

  // Automatic preview and hook withhold conflicting guidance.
  const conflictPreview = fx.json(['recall', '--preview', '--tool', 'zcode', '--session', 'p103-c1', '--', '本项目 JDK'])
  assert.equal(conflictPreview.text, null)
  assert.ok(conflictPreview.decision.skipped.conflict >= 2, JSON.stringify(conflictPreview.decision))
  assert.ok(!conflictPreview.selected.some((item) => ['m-jdk17', 'm-jdk8'].includes(item.id)))
  assert.ok(!hook(fx, '本项目 JDK', 'p103-c2').includes('JDK'))

  // Expired, scheduled, retired and rolled-back rows are absent from both paths.
  const hiddenRows = [
    ['边缘项目 exceled', 'm-expired', 'exceled'],
    ['边缘项目 未来生效', 'm-scheduled', '未来生效'],
    ['边缘项目 已退役', 'm-retired', '已退役'],
    ['边缘项目 已回滚', 'm-rolled', '已回滚'],
  ]
  for (const [query, hiddenId, marker] of hiddenRows) {
    const search = fx.json(['recall', '--scope', 'project', '--limit', '10', '--', query])
    assert.ok(!search.hits.some((hit) => hit.id === hiddenId), `${query}: returned hidden ${hiddenId}`)
    assert.ok(!search.hits.some((hit) => hit.text.includes(marker)), `${query}: returned hidden claim`)
    const preview = fx.json(['recall', '--preview', '--tool', 'zcode', '--session', `p103-${hiddenId}`, '--', query])
    assert.ok(!preview.selected.some((item) => item.id === hiddenId), `${query}: preview selected hidden ${hiddenId}`)
    assert.ok(!preview.selected.some((item) => item.text.includes(marker)), `${query}: preview selected hidden claim`)
    assert.ok(!hook(fx, query, `p103-h-${hiddenId}`).includes(marker), `${query}: hook injected hidden claim`)
  }

  // Expiring-soon remains visible with an explicit notice and SPEC-19 state.
  const expiring = fx.json(['recall', '--scope', 'project', '--', '边缘项目 expiring rule'])
  const expiringHit = expiring.hits.find((hit) => hit.id === 'm-expiring')
  assert.ok(expiringHit)
  assert.equal(expiringHit.details.lifecycle.expiringSoon, true)
  assert.equal(expiringHit.details.lifecycle.projectedState, 'Expiring')
  assert.ok(expiringHit.details.notices.some((notice) => notice.code === 'expiring-soon'))

  // Duplicate normalized claims return one item with an auditable duplicate hint.
  const duplicate = fx.json(['recall', '--scope', 'project', '--limit', '10', '--', '边缘项目 duplicate rule'])
  const duplicateHits = duplicate.hits.filter((hit) => ['m-dup-a', 'm-dup-b'].includes(hit.id))
  assert.equal(duplicateHits.length, 1)
  assert.ok(duplicateHits[0].details.notices.some((notice) => notice.code === 'duplicate'))
  const duplicatePreview = fx.json(['recall', '--preview', '--tool', 'zcode', '--session', 'p103-dup', '--', '边缘项目 duplicate 检查重复'])
  assert.ok(duplicatePreview.selected.some((item) => item.details.notices.some((notice) => notice.code === 'duplicate')))

  // Pause through governance: manual recall keeps it with Paused notice;
  // preview and hook withhold it as manual-only.
  const memoryId = `memory:${pausedRow.id}@${memoryHash(pausedRow)}`
  const governArgs = [
    'knowledge', 'govern', '--scope', 'project', '--action', 'pause',
    '--id', memoryId, '--reason', 'temporary pause', '--json',
  ]
  const governPreview = fx.json(governArgs)
  assert.equal(governPreview.written, false)
  const governed = fx.json([...governArgs, '--write', '--review-token', governPreview.reviewToken])
  assert.equal(governed.written, true)

  const pausedSearch = fx.json(['recall', '--scope', 'project', '--limit', '10', '--', '边缘项目 pauseproj'])
  const pausedHit = pausedSearch.hits.find((hit) => hit.id === 'm-paused')
  assert.ok(pausedHit)
  assert.equal(pausedHit.details.lifecycle.projectedState, 'Paused')
  assert.ok(pausedHit.details.notices.some((notice) => notice.code === 'paused'))
  assert.equal(pausedHit.ranking?.manualOnly, true)
  const pausedPreview = fx.json(['recall', '--preview', '--tool', 'zcode', '--session', 'p103-p1', '--', 'pauseproj governed'])
  assert.equal(pausedPreview.text, null)
  assert.equal(pausedPreview.decision.skipped['manual-only'], 1)
  assert.equal(pausedPreview.decision.manualOnly[0].knowledgeId, memoryId)
  assert.equal(hook(fx, 'pauseproj governed', 'p103-p2'), '')
})

test('P1-03: notWhen counter-examples and path applicability filter distractors before ranking', (t) => {
  const fx = makeFixture(t)
  const ts = '2026-12-20T00:00:00.000Z'
  appendMemory(fx, {
    id: 'm-pg', ts, status: 'merged',
    claim: 'Edgeproj database schema migration must run concurrently.',
    when: 'PostgreSQL database migration',
    notWhen: 'SQLite local test',
  })
  appendMemory(fx, {
    id: 'm-sqlite', ts, status: 'merged',
    claim: 'Edgeproj database schema migration can run normally.',
    when: 'SQLite local test',
    notWhen: 'PostgreSQL database migration',
  })
  appendMemory(fx, {
    id: 'm-web', ts, status: 'merged',
    claim: 'Edgeproj frontend component tests use web tooling.',
    applicability: { paths: ['packages/web/**'] },
  })

  const pg = fx.json(['recall', '--scope', 'project', '--limit', '10', '--', 'Edgeproj PostgreSQL database schema migration'])
  assert.ok(pg.hits.some((hit) => hit.id === 'm-pg'))
  assert.ok(!pg.hits.some((hit) => hit.id === 'm-sqlite'), 'notWhen counter-example must not be recalled')

  const sqlite = fx.json(['recall', '--scope', 'project', '--limit', '10', '--', 'Edgeproj SQLite local test database schema migration'])
  assert.ok(sqlite.hits.some((hit) => hit.id === 'm-sqlite'))
  assert.ok(!sqlite.hits.some((hit) => hit.id === 'm-pg'))

  // Mentioning only the package directory satisfies `packages/web/**`.
  const web = fx.json(['recall', '--scope', 'project', '--limit', '10', '--', 'Edgeproj frontend component tests in packages/web'])
  const webHit = web.hits.find((hit) => hit.id === 'm-web')
  assert.ok(webHit, JSON.stringify(web.hits))
  assert.ok(webHit.details.applicability.matchedPaths.includes('packages/web'))

  // The opposite path filters the web-only rule out.
  const api = fx.json(['recall', '--scope', 'project', '--limit', '10', '--path', 'packages/api/src/index.ts', '--', 'Edgeproj frontend component tests'])
  assert.ok(!api.hits.some((hit) => hit.id === 'm-web'))
})
