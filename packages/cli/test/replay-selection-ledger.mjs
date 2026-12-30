/**
 * SPEC-22: selection history survives run-file deletion via the append-only ledger.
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
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec22-sel-')))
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
    input: JSON.stringify({ tool: 'claude-code', session: 'sel-s1', outcome: 'failed', signals: [{ type: 'S1', name: 'tests_failed', count: 1, refs: ['npm test'] }] }),
  })
  const body = (word) => `---\nname: sel-skill\ndescription: selection target\n---\n\n${word}\n`
  fs.mkdirSync(path.join(fx.project, '.nebis', 'replay', 'tasks'), { recursive: true })
  fs.writeFileSync(path.join(fx.project, 'check.cjs'), [
    "const bytes = require('node:fs').readFileSync(0)",
    "console.log(require('node:crypto').createHash('sha256').update(bytes).digest('hex'))",
    "process.exitCode = bytes.toString().includes('pass') ? 0 : 1",
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(fx.project, 'before.md'), body('fail'))
  fs.writeFileSync(path.join(fx.project, 'after.md'), body('pass'))
  fs.writeFileSync(path.join(fx.project, '.nebis', 'replay', 'tasks', 'rt-sel.json'), JSON.stringify({
    id: 'rt-sel', target: 'sel-skill', runs: 3, score: { type: 'exit' }, input: 'artifact-stdin',
    baseline: { cmd: 'node check.cjs', artifact: 'before.md' },
    candidate: { cmd: 'node check.cjs', artifact: 'after.md' },
  }))
  return body('pass')
}

function propose(fx, id, body, runId) {
  const file = path.join(fx.project, `${id}.json`)
  fs.writeFileSync(file, JSON.stringify({
    id, scope: 'skill', action: 'add', target: 'sel-skill', confidence: 'high',
    claim: 'Selection ledger probe.',
    evidence: [{ session: 'sel-s1', step: 1, signal: 'S1' }],
    replay: { runId },
    patch: { after: body },
  }))
  return fx.json(['propose', '--file', file, '--json'])
}

test('REPLAY-015: deleting an earlier run file does not reset the ledger attempt count', (t) => {
  const fx = sandbox(t)
  const body = setup(fx)
  const first = fx.json(['replay', 'run', 'rt-sel', '--json', '--allow-unsafe-local'])
  const second = fx.json(['replay', 'run', 'rt-sel', '--json', '--allow-unsafe-local'])
  assert.equal(first.verdict, 'improved')
  assert.equal(second.verdict, 'improved')

  // Simulate an agent/GC deleting the earlier run file while the ledger keeps it.
  fs.rmSync(path.join(fx.project, '.nebis', 'replay', 'runs', `${first.id}.json`))
  const proposed = propose(fx, 'p-20261230-921', body, second.id)
  assert.equal(proposed.replay.selection.attempt, 2, JSON.stringify(proposed.replay.selection))
  assert.equal(proposed.replay.selection.total, 2)
  assert.ok(proposed.escalate.includes('run-selected(2/2)'), JSON.stringify(proposed.escalate))
  assert.equal(proposed.risk, 'high')
})

test('REPLAY-015: a single run still reports attempt 1', (t) => {
  const fx = sandbox(t)
  const body = setup(fx)
  const only = fx.json(['replay', 'run', 'rt-sel', '--json', '--allow-unsafe-local'])
  const proposed = propose(fx, 'p-20261230-922', body, only.id)
  assert.equal(proposed.replay.selection.attempt, 1, JSON.stringify(proposed.replay.selection))
  assert.equal(proposed.replay.selection.total, 1)
  assert.ok(!proposed.escalate.includes('run-selected(2/2)'))
})
