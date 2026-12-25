/**
 * P2 Dashboard Governance View (N-018) & Non-Mock Held-out External Driver A/B Tests.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildAssetView, renderAssetsHtml } from '../src/assets-ui.mjs'
import { findSecrets } from '../src/secrets.mjs'
import { initScope, layout, writeSkill } from '../src/store.mjs'
import { evaluateE2E } from '../../../benchmarks/eval-e2e.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const holdoutTasksPath = path.join(repoRoot, 'benchmarks', 'e2e', 'holdout-tasks.json')
const holdoutCorpusPath = path.join(repoRoot, 'benchmarks', 'e2e', 'holdout-corpus.json')
const defaultCorpusPath = path.join(repoRoot, 'benchmarks', 'recall', 'corpus.json')
const defaultTasksPath = path.join(repoRoot, 'benchmarks', 'e2e', 'tasks.json')
const cliDriverPath = path.join(repoRoot, 'benchmarks', 'drivers', 'cli-driver.mjs')

const ISOLATED_ENV_KEYS = ['HOME', 'USERPROFILE', 'DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'NEBIS_TEAM_PUBLIC_KEY']

function withIsolatedEnv(t, home) {
  const saved = Object.fromEntries(ISOLATED_ENV_KEYS.map((key) => [key, process.env[key]]))
  process.env.HOME = home
  process.env.USERPROFILE = home
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'NEBIS_TEAM_PUBLIC_KEY']) {
    delete process.env[key]
  }
  t.after(() => {
    for (const key of ISOLATED_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'NEBIS_TEAM_PUBLIC_KEY']) delete env[key]
  return env
}

test('N-018: offline Dashboard buildAssetView and renderAssetsHtml expose governance posture, channels, and ineffective skills', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-n018-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = withIsolatedEnv(t, home)

  initScope('project', { cwd: project })
  writeSkill(
    'project',
    'flaky-rule',
    '---\nname: flaky-rule\ndescription: Flaky rule for dashboard test.\n---\n\nBody.\n',
    { reason: 'seed' },
    { cwd: project },
  )

  const paths = layout('project', { cwd: project })
  const tsNow = new Date().toISOString()
  const rows = [
    {
      ts: tsNow,
      scope: 'project',
      project,
      source: 'native-hook',
      tool: 'claude-code',
      session: 'dash-s1',
      artifacts: { skills_used: ['flaky-rule'] },
      signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }],
    },
    {
      ts: tsNow,
      scope: 'project',
      project,
      source: 'native-hook',
      tool: 'claude-code',
      session: 'dash-s2',
      artifacts: { skills_used: ['flaky-rule'] },
      signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }],
    },
  ]
  fs.writeFileSync(
    path.join(paths.queue, '2026-12-24.jsonl'),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  )

  const view = buildAssetView('project', project, { home, days: 30, locale: 'en', env })
  assert.ok(view.governance, 'buildAssetView must include governance block')
  assert.equal(view.governance.channels.capture.captured, 2)
  assert.equal(view.governance.channels.capture.successRate, 1)
  assert.equal(view.governance.channels.recall.sessionsWithRecall, 2)
  assert.ok(
    view.governance.ineffectiveSkills.some((s) => s.name === 'flaky-rule' && s.effectiveness === 'ineffective'),
    'dashboard governance must surface ineffective skills',
  )

  const html = renderAssetsHtml(view)
  assert.ok(html.includes('"governance":'), 'rendered offline HTML must embed governance payload')
  assert.ok(html.includes('renderGovernanceSection'), 'rendered offline HTML must include Governance UI renderer')
  assert.ok(html.includes('flaky-rule'))
})

test('P2 Holdout: held-out corpus and tasks are clean (no secrets) and disjoint from default fixtures', () => {
  const hoCorpus = JSON.parse(fs.readFileSync(holdoutCorpusPath, 'utf8'))
  const hoTasks = JSON.parse(fs.readFileSync(holdoutTasksPath, 'utf8'))
  const defCorpus = JSON.parse(fs.readFileSync(defaultCorpusPath, 'utf8'))
  const defTasks = JSON.parse(fs.readFileSync(defaultTasksPath, 'utf8'))

  assert.equal(findSecrets(JSON.stringify(hoCorpus)).length, 0)
  assert.equal(findSecrets(JSON.stringify(hoTasks)).length, 0)

  const defMemIds = new Set((defCorpus.memory ?? []).map((m) => m.id))
  for (const m of hoCorpus.memory ?? []) {
    assert.equal(defMemIds.has(m.id), false, `holdout memory ${m.id} must not overlap default corpus`)
  }
  const defTaskIds = new Set(defTasks.map((t) => t.id))
  for (const task of hoTasks) {
    assert.equal(defTaskIds.has(task.id), false, `holdout task ${task.id} must not overlap default tasks`)
  }
})

test('P2 Holdout Simulated Driver: evaluateE2E runs the deterministic simulator protocol but labels it mock-non-causal', () => {
  const result = evaluateE2E({
    tasksPath: holdoutTasksPath,
    corpusPath: holdoutCorpusPath,
    runs: 1,
    driver: `${process.execPath} ${JSON.stringify(cliDriverPath)} --simulate-agent`,
    isolatePerTask: false,
  })
  assert.equal(result.causalValidity, 'mock-non-causal')
  assert.ok(result.warnings.some((warning) => warning.startsWith('mock-non-causal:')))
  assert.equal(result.off.passRate, 0)
  assert.ok(result.on.passRate >= 60, `expected >= 60% pass rate with held-out recall, got ${result.on.passRate}%`)
  assert.ok(result.abAttribution.delta.reworkSaved >= 4, `expected >= 4 reworks saved, got ${result.abAttribution.delta.reworkSaved}`)
  assert.ok(result.abAttribution.attribution.some((a) => a.verdict === 'effective' && a.reworkSaved > 0))
})
