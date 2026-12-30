/**
 * SPEC-22: a deleted/unreadable task card cannot silently pass the replay gate.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec22-task-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'REMOTE_PROVIDER']) delete env[key]
  const run = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd: project, env, input: opts.input, encoding: 'utf8', timeout: 60_000 })
  const json = (args, opts) => {
    const res = run(args, opts)
    assert.equal(res.status, 0, `${args.join(' ')}\n${res.stderr}\n${res.stdout}`)
    return JSON.parse(res.stdout)
  }
  return { root, project, run, json }
}

function setup(fx) {
  fx.json(['init', '--json'])
  fx.json(['record', '--source', 'plugin', '--json'], {
    input: JSON.stringify({ tool: 'claude-code', session: 'fresh-s1', outcome: 'failed', signals: [{ type: 'S1', name: 'tests_failed', count: 1, refs: ['npm test'] }] }),
  })
  const body = '---\nname: fresh-skill\ndescription: freshness target\n---\n\npass\n'
  fs.mkdirSync(path.join(fx.project, '.nebis', 'replay', 'candidates'), { recursive: true })
  fs.mkdirSync(path.join(fx.project, '.nebis', 'replay', 'tasks'), { recursive: true })
  fs.writeFileSync(path.join(fx.project, '.nebis', 'replay', 'candidates', 'fresh-skill.md'), body)
  fs.writeFileSync(path.join(fx.project, '.nebis', 'replay', 'tasks', 'rt-fresh.json'), JSON.stringify({
    id: 'rt-fresh', target: 'fresh-skill', runs: 3, score: { type: 'exit' },
    baseline: { cmd: "sh -c 'if [ -f warm ]; then exit 1; else touch warm; exit 0; fi'" },
    candidate: { cmd: 'true', artifact: '.nebis/replay/candidates/fresh-skill.md' },
  }))
  return body
}

function propose(fx, id, body, runId) {
  const file = path.join(fx.project, `${id}.json`)
  fs.writeFileSync(file, JSON.stringify({
    id, scope: 'skill', action: 'add', target: 'fresh-skill', confidence: 'high',
    claim: 'Freshness probe.', evidence: [{ session: 'fresh-s1', step: 1, signal: 'S1' }],
    replay: { runId }, patch: { after: body },
  }))
  return fx.run(['propose', '--file', file, '--json'])
}

test('REPLAY-012: a deleted task card is not treated as unchanged', (t) => {
  const fx = sandbox(t)
  const body = setup(fx)
  const run = fx.json(['replay', 'run', 'rt-fresh', '--json', '--allow-unsafe-local'])
  const proposed = propose(fx, 'p-20261230-931', body, run.id)
  assert.equal(proposed.status, 0, proposed.stderr)
  fs.rmSync(path.join(fx.project, '.nebis', 'replay', 'tasks', 'rt-fresh.json'))
  const accepted = fx.run(['proposal', 'accept', 'p-20261230-931', '--json'])
  assert.notEqual(accepted.status, 0, accepted.stdout + accepted.stderr)
  assert.ok(/replay-task-changed|replay-task-missing/.test(accepted.stderr + accepted.stdout), accepted.stderr)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'skills', 'fresh-skill', 'SKILL.md')), false)
})

test('REPLAY-012: an unreadable task card is not treated as unchanged', (t) => {
  const fx = sandbox(t)
  const body = setup(fx)
  const run = fx.json(['replay', 'run', 'rt-fresh', '--json', '--allow-unsafe-local'])
  const proposed = propose(fx, 'p-20261230-932', body, run.id)
  assert.equal(proposed.status, 0, proposed.stderr)
  fs.writeFileSync(path.join(fx.project, '.nebis', 'replay', 'tasks', 'rt-fresh.json'), '{not json')
  const accepted = fx.run(['proposal', 'accept', 'p-20261230-932', '--json'])
  assert.notEqual(accepted.status, 0, accepted.stdout + accepted.stderr)
  assert.ok(/replay-task-changed|replay-task-unreadable/.test(accepted.stderr + accepted.stdout), accepted.stderr)
})
