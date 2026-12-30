/**
 * POLICY-008: `audit --rollback` reports a team admission refusal structurally.
 *
 * The text must not claim `nebis-memory is already current` when the refresh
 * was refused, the JSON carries `hostExport` / `memorySkillRefreshed`, the
 * ledger records the refusal, and ledger write failures are never swallowed.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = path.resolve(fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url)))

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

function runCli(args, { cwd, env = {}, input, expectExit = null } = {}) {
  const res = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: cleanEnv(env),
    input,
    encoding: 'utf8',
    timeout: 20000,
  })
  if (expectExit !== null) {
    assert.equal(res.status, expectExit, `${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  }
  return res
}

function ledgerEvents(project) {
  const file = path.join(project, '.nebis', 'ledger.jsonl')
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function makeFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-policy-audit-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const team = path.join(root, 'team')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(path.join(team, 'skills', 'denied'), { recursive: true })
  const baseEnv = { HOME: home, USERPROFILE: home }
  runCli(['init', '--scope', 'project', '--json'], { cwd: project, env: baseEnv, expectExit: 0 })

  // A merged memory item that the audit will consider stale and roll back.
  const id = 'p-20261230-010'
  const file = path.join(project, `${id}.json`)
  // Record the observation the proposal cites so the evidence gate can verify it.
  runCli(['record', '--source', 'plugin', '--json'], {
    cwd: project,
    env: baseEnv,
    input: JSON.stringify({ tool: 'claude-code', session: 's', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
    expectExit: 0,
  })
  fs.writeFileSync(
    file,
    JSON.stringify({
      id,
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim: 'Audit rollback claim.',
      evidence: [{ session: 's', step: 1, signal: 'S1' }],
    }),
  )
  runCli(['propose', '--file', file, '--json'], { cwd: project, env: baseEnv, expectExit: 0 })
  runCli(['proposal', 'accept', id, '--json'], { cwd: project, env: baseEnv, expectExit: 0 })
  // Make sure nebis-memory exists so the rollback attempts a refresh.
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: project, env: baseEnv, expectExit: 0 })
  const mergedFile = path.join(project, '.nebis', 'proposals', 'merged', `${id}.json`)
  const merged = JSON.parse(fs.readFileSync(mergedFile, 'utf8'))
  merged.appliedAt = new Date(Date.now() - 30 * 86400000).toISOString()
  fs.writeFileSync(mergedFile, JSON.stringify(merged, null, 2) + '\n')

  // The team now denies a skill, so the automatic memory refresh is refused.
  fs.writeFileSync(
    path.join(team, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'audit-team',
      name: 'Audit Team',
      policy: { skills: { deniedSkills: ['denied'] } },
    }),
  )
  fs.writeFileSync(
    path.join(team, 'skills', 'denied', 'SKILL.md'),
    '---\nname: denied\ndescription: denied workflow\n---\n\nDenied.\n',
  )
  return { root, home, project, team, env: { ...baseEnv, NEBIS_TEAM_DIR: team }, ledger: path.join(project, '.nebis', 'ledger.jsonl') }
}

test('POLICY-008: audit --rollback refusal is structured, recorded and never says "already current"', (t) => {
  const fx = makeFixture(t)
  const res = runCli(['audit', '--rollback', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.memorySkillRefreshed, false)
  assert.ok(payload.hostExport, JSON.stringify(payload))
  assert.equal(payload.hostExport.refused, true)
  assert.equal(payload.hostExport.reason, 'team-admission-refused')
  assert.ok(payload.hostExport.blockingReasons.includes('skill-denylisted'), JSON.stringify(payload.hostExport))
  assert.equal(payload.hostExport.code, 'ERR_SKILL_ADMISSION')
  assert.ok(!JSON.stringify(payload).includes('already current'))
  const rolled = payload.rows.find((row) => row.id === 'p-20261230-010')
  assert.equal(Boolean(rolled.rolledBack || rolled.retired), true, JSON.stringify(rolled))

  const admission = ledgerEvents(fx.project).filter((row) => row.event === 'skill:admission').at(-1)
  assert.ok(admission, 'refusal ledger event missing')
  assert.equal(admission.source, 'auto-export')
  assert.equal(admission.ok, false)
  assert.ok(admission.decisions.some((row) => row.skill === 'denied' && row.admission === 'denied'))
})

test('POLICY-008: audit --rollback text names the refusal instead of "already current"', (t) => {
  const fx = makeFixture(t)
  const res = runCli(['audit', '--rollback'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  assert.ok(!res.stdout.includes('already current'), res.stdout)
  assert.match(res.stdout, /nebis-memory refresh refused/)
  assert.match(res.stdout, /team admission gate/)
  assert.match(res.stdout, /skill-denylisted/)
})

test('POLICY-008: a ledger write failure during rollback is reported, not swallowed', (t) => {
  const fx = makeFixture(t)
  fs.chmodSync(fx.ledger, 0o444)
  try {
    const res = runCli(['audit', '--rollback', '--json'], { cwd: fx.project, env: fx.env })
    assert.notEqual(res.status, 0, res.stdout)
    const payload = JSON.parse(res.stdout)
    assert.match(String(payload.errorCode ?? ''), /^ERR_LEDGER_/)
  } finally {
    fs.chmodSync(fx.ledger, 0o644)
  }
})
