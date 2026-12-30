/**
 * Shared fixtures for the SPEC-24 tests.
 *
 * Every test gets an isolated temp root, an isolated HOME/USERPROFILE and a
 * clean environment (no team/remote/profile dirs), so nothing here can write
 * the real ~/.nebis store.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
export const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')

export function sandbox(t, prefix = 'nebis-spec24-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of Object.keys(env)) if (/^NEBIS_/.test(key)) delete env[key]
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args, { input, cwd = project, status = 0, env: extraEnv } = {}) => {
    const result = spawnSync(process.execPath, [BIN, ...args], {
      cwd,
      env: { ...env, ...extraEnv },
      input,
      encoding: 'utf8',
      timeout: 120_000,
    })
    assert.equal(
      result.status,
      status,
      `${args.join(' ')}\nstatus=${result.status}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    )
    return result
  }
  const json = (args, opts = {}) => JSON.parse(run([...args, '--json'], opts).stdout)
  return { root, home, project, env, run, json }
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2))
  return file
}

export function storeRoot(sb, scope = 'project') {
  return scope === 'project' ? path.join(sb.project, '.nebis') : path.join(sb.home, '.nebis')
}

export function queueRows(sb, scope = 'project') {
  const dir = path.join(storeRoot(sb, scope), 'queue')
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .flatMap((name) =>
      fs
        .readFileSync(path.join(dir, name), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    )
}

export function record(sb, { session, source = 'plugin', signals = [{ type: 'S1', name: 'build', count: 1 }], scope = 'project', outcome = 'failed', cwd } = {}) {
  sb.run(['--scope', scope, 'record', '--source', source, '--json'], {
    input: JSON.stringify({ tool: 'claude-code', session, outcome, signals }),
    cwd: cwd ?? sb.project,
  })
  const rows = scope === 'project'
    ? queueRows({ ...sb, project: cwd ?? sb.project }, 'project')
    : queueRows(sb, 'user')
  const row = rows.filter((entry) => entry.session === session).at(-1)
  assert.ok(row, `no queue row recorded for ${session}`)
  return row
}

export function initProject(sb, config = {}) {
  sb.run(['init', '--scope', 'project', '--json'])
  const settings = { MAX_PROPOSALS_PER_BATCH: 50, ...config }
  writeJson(path.join(storeRoot(sb), 'config.json'), settings)
}

export function writeProposalFile(sb, proposal) {
  return writeJson(path.join(sb.project, `proposal-${proposal.id}.json`), proposal)
}

export function propose(sb, proposal, { status = 0 } = {}) {
  const file = writeProposalFile(sb, proposal)
  return sb.json(['propose', '--file', file], { status })
}

export function proposalFile(sb, bucket, id) {
  return path.join(storeRoot(sb), 'proposals', bucket, `${id}.json`)
}

export function ledgerRows(sb) {
  const file = path.join(storeRoot(sb), 'ledger.jsonl')
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

/**
 * A valid artifact-stdin replay card with an Evaluator Contract and receipt.
 * The checker reads the bytes on stdin and emits the required receipt; baseline
 * and candidate artifacts differ so the run measures the candidate body.
 */
export function setupArtifactReplay(sb, { target = 'replay-skill', taskId = 'rt-spec24', baselineWord = 'fail', candidateWord = 'pass' } = {}) {
  const body = (word) => `---\nname: ${target}\ndescription: SPEC-24 replay target\n---\n\n${word}\n`
  const store = storeRoot(sb)
  fs.mkdirSync(path.join(store, 'replay', 'tasks'), { recursive: true })
  fs.writeFileSync(
    path.join(sb.project, 'check.cjs'),
    [
      "const fs = require('node:fs')",
      "const file = process.argv[2]",
      "const bytes = file ? fs.readFileSync(file) : fs.readFileSync(0)",
      "const passed = bytes.toString().includes('pass')",
      'process.exitCode = passed ? 0 : 1',
      "if (!file) console.log(require('node:crypto').createHash('sha256').update(bytes).digest('hex'))",
      "fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify({",
      "  schema: 'nebis-evaluator-receipt/v1',",
      '  evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,',
      '  inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,',
      '  total: 1,',
      '  failed: passed ? 0 : 1,',
      "  assertions: [{ id: 'candidate-behavior', passed }],",
      '}))',
      '',
    ].join('\n'),
  )
  fs.writeFileSync(path.join(sb.project, 'before.md'), body(baselineWord))
  fs.writeFileSync(path.join(sb.project, 'after.md'), body(candidateWord))
  writeJson(path.join(store, 'replay', 'tasks', `${taskId}.json`), {
    id: taskId,
    target,
    runs: 3,
    score: { type: 'exit' },
    input: 'artifact-stdin',
    baseline: { cmd: 'node check.cjs', artifact: 'before.md' },
    candidate: { cmd: 'node check.cjs', artifact: 'after.md' },
    contract: {
      evaluatorPath: 'check.cjs',
      assertions: [{ id: 'candidate-behavior', description: 'candidate passes the check', required: true }],
      minAssertions: 1,
      receipt: { format: 'nebis-evaluator-receipt/v1', required: true },
    },
  })
  return { body: body(candidateWord), taskId, target }
}

export function runReplay(sb, taskId) {
  const run = sb.json(['replay', 'run', taskId, '--json', '--allow-unsafe-local'])
  assert.equal(run.verdict, 'improved', `replay run did not improve: ${JSON.stringify(run)}`)
  return run
}

export function skillProposal(sb, { id, target, body, runId, evidence, action = 'add', claim = 'Replay-checked change.' }) {
  return {
    id,
    scope: 'skill',
    action,
    target,
    confidence: 'high',
    claim,
    evidence,
    replay: { runId },
    patch: { after: body },
  }
}

export function memoryProposal(sb, { id, claim, evidence, action = 'add' }) {
  return {
    id,
    scope: 'memory',
    action,
    target: 'memory.jsonl',
    confidence: 'high',
    claim,
    evidence,
  }
}

export function evidenceFor(row) {
  return { session: row.session, step: 1, signal: row.signals?.[0]?.type ?? 'S1', observationId: row.id }
}
