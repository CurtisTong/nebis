import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildAssetView } from '../src/assets-ui.mjs'
import { checkConfigValues } from '../src/risk.mjs'
import { assertProposalShape } from '../src/validate.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec05-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(cwd, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  const run = (args, { input, status = 0 } = {}) => {
    const result = spawnSync(process.execPath, [BIN, ...args], { cwd, env, input, encoding: 'utf8' })
    assert.equal(result.status, status, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`)
    return result
  }
  return { root, home, cwd, env, run }
}

test('SPEC-05: ui --json and --html include health and conflict summaries', (t) => {
  const { cwd, home, env, run } = sandbox(t)
  run(['init', '--scope', 'project', '--json'])
  const store = path.join(cwd, '.nebis')
  const now = new Date().toISOString()

  // A skill with two S1 sessions in the health window -> review priority.
  const skillDir = path.join(store, 'skills', 'risky-skill')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: risky-skill\ndescription: risky workflow\n---\nDo the work.\n')
  const queue = [
    {
      id: 'obs-20261222-111111111111', ts: now, source: 'plugin', tool: 'claude-code',
      session: 'health-a', project: path.basename(cwd), cwd,
      signals: [{ type: 'S1', name: 'build', refs: ['build failed'] }],
      artifacts: { skills_used: ['risky-skill'], files_written: 0 },
    },
    {
      id: 'obs-20261222-222222222222', ts: now, source: 'plugin', tool: 'claude-code',
      session: 'health-b', project: path.basename(cwd), cwd,
      signals: [{ type: 'S1', name: 'build', refs: ['build failed'] }],
      artifacts: { skills_used: ['risky-skill'], files_written: 0 },
    },
  ]
  fs.writeFileSync(path.join(store, 'queue', '2026-12-22.jsonl'), queue.map((row) => JSON.stringify(row)).join('\n') + '\n')

  // Two contradicting active claims -> one conflict pair.
  fs.writeFileSync(path.join(store, 'memory.jsonl'), [
    { id: 'm-npm', ts: now, scope: 'project', kind: 'rule', claim: '使用 npm', status: 'merged', evidence: [] },
    { id: 'm-no-npm', ts: now, scope: 'project', kind: 'rule', claim: '禁止使用 npm', status: 'merged', evidence: [] },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n')

  const view = buildAssetView('project', cwd, { home, env, locale: 'zh' })
  assert.ok(view.health.issues.some((issue) => issue.name === 'risky-skill' && issue.command === 'nebis asset improve risky-skill'), JSON.stringify(view.health))
  assert.ok(view.health.issueCount >= 1)
  assert.ok(view.conflicts.total >= 1, JSON.stringify(view.conflicts))
  const conflict = view.conflicts.items[0]
  assert.ok(Array.isArray(conflict.sources) && conflict.sources.length >= 2)
  assert.ok(conflict.sources.every((source) => typeof source.scope === 'string' && typeof source.id === 'string'))

  const json = JSON.parse(run(['ui', '--json', '--locale', 'zh']).stdout)
  assert.equal(json.health.issueCount, view.health.issueCount)
  assert.ok(json.health.issues.some((issue) => issue.name === 'risky-skill'))
  assert.ok(json.conflicts.total >= 1)

  const html = run(['ui', '--html', '--locale', 'zh']).stdout
  assert.match(html, /健康与冲突/)
  assert.match(html, /health-alert/)
  assert.match(html, /risky-skill/)
  assert.match(html, /nebis asset improve risky-skill/)
  assert.match(html, /package-manager/)
})

test('SPEC-05: RECALL_STACK_TAGS filters disjoint stack knowledge and keeps general knowledge', (t) => {
  const { cwd, run } = sandbox(t)
  run(['init', '--scope', 'project', '--json'])
  const store = path.join(cwd, '.nebis')
  const now = new Date().toISOString()
  fs.writeFileSync(path.join(store, 'memory.jsonl'), [
    { id: 'm-general', ts: now, scope: 'project', kind: 'rule', claim: 'build failed check logs first', status: 'merged', evidence: [] },
    { id: 'm-react', ts: now, scope: 'project', kind: 'rule', claim: 'build failed check vite react config', status: 'merged', tags: ['stack:react'], evidence: [] },
    { id: 'm-java', ts: now, scope: 'project', kind: 'rule', claim: 'build failed check maven java pom', status: 'merged', tags: ['stack:java'], evidence: [] },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n')
  const mkSkill = (name, frontExtra, description) => {
    const dir = path.join(store, 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n${frontExtra}---\nBody\n`)
  }
  mkSkill('generic-skill', '', 'build failed general checklist')
  mkSkill('react-skill', 'stack: ["react"]\n', 'build failed react checklist')
  mkSkill('java-skill', 'stack:\n  - java\n', 'build failed java checklist')

  const ids = (payload) => payload.hits.map((hit) => hit.id)
  const before = JSON.parse(run(['recall', 'build failed', '--limit', '50', '--json']).stdout)
  assert.ok(ids(before).includes('m-java'))
  assert.ok(ids(before).includes('java-skill'))

  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ RECALL_STACK_TAGS: ['react'] }))
  const filtered = JSON.parse(run(['recall', 'build failed', '--limit', '50', '--json']).stdout)
  const hitIds = ids(filtered)
  assert.ok(hitIds.includes('m-general'), JSON.stringify(hitIds))
  assert.ok(hitIds.includes('m-react'), JSON.stringify(hitIds))
  assert.ok(hitIds.includes('generic-skill'), JSON.stringify(hitIds))
  assert.ok(hitIds.includes('react-skill'), JSON.stringify(hitIds))
  assert.ok(!hitIds.includes('m-java'), JSON.stringify(hitIds))
  assert.ok(!hitIds.includes('java-skill'), JSON.stringify(hitIds))

  // Preview uses the same filter.
  const preview = JSON.parse(run(['recall', '--preview', '--limit', '50', '--json', 'build failed']).stdout)
  const selected = preview.selected.map((item) => item.knowledgeId).join(' ')
  assert.match(selected, /m-react/)
  assert.doesNotMatch(selected, /m-java/)

  assert.deepEqual(checkConfigValues({ RECALL_STACK_TAGS: [] }), [])
  assert.deepEqual(checkConfigValues({ RECALL_STACK_TAGS: ['react', 'spring-boot'] }), [])
  for (const bad of [['React'], ['bad slug'], ['react', 'react'], Array.from({ length: 17 }, (_, i) => `s${i}`), 'react']) {
    const problems = checkConfigValues({ RECALL_STACK_TAGS: bad })
    assert.equal(problems.length, 1, JSON.stringify(bad))
    assert.equal(problems[0].key, 'RECALL_STACK_TAGS')
  }

  // Memory tags accept stack:<slug> through the validator.
  assert.doesNotThrow(() => assertProposalShape({
    id: 'p-20261222-009', scope: 'memory', action: 'add', target: 'memory.jsonl', claim: 'x',
    tags: ['stack:react'], evidence: [{ session: 's', step: 1, signal: 'S1' }],
  }))
})
