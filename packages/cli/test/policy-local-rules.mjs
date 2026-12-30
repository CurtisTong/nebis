/**
 * POLICY-001: a local SKILL_VERIFICATION_RULES entry may tighten team
 * verification to `replay`, but a local `before-after` rule must not downgrade
 * a team `verification: replay` requirement.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { applyTeamPolicy, resolveTeamMode } from '../dist/team.js'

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

function makeSandbox(t, { teamPolicy = null } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-policy-rules-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const team = path.join(root, 'team')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(team, { recursive: true })
  const env = { HOME: home, USERPROFILE: home }
  if (teamPolicy) {
    fs.writeFileSync(
      path.join(team, 'nebis-team.json'),
      JSON.stringify({ schema: 1, id: 'rules-team', name: 'Rules Team', policy: teamPolicy }, null, 2),
    )
    env.NEBIS_TEAM_DIR = team
  }
  runCli(['init', '--scope', 'project', '--json'], { cwd: project, env, expectExit: 0 })
  return { root, home, project, team, env }
}

function seedProposal(fx, target, id) {
  // Record one observation so the proposal has evidence the gate accepts.
  const recorded = runCli(['record', '--source', 'plugin', '--json'], {
    cwd: fx.project,
    env: fx.env,
    input: JSON.stringify({ tool: 'claude-code', session: 's-1', outcome: 'failed', signals: [{ type: 'S1', name: 'build', count: 1 }] }),
    expectExit: 0,
  })
  assert.ok(recorded)
  const proposal = {
    id,
    scope: 'skill',
    action: 'add',
    target,
    confidence: 'high',
    claim: `adopt the ${target} workflow`,
    patch: { before: null, after: `---\nname: ${target}\ndescription: ${target} workflow\n---\n\nBody for ${target}.\n` },
    evidence: [{ session: 's-1', step: 1, signal: 'S1' }],
    verification: 'before-after',
    beforeAfter: { before: 'vague answer', after: 'clear answer' },
  }
  const file = path.join(fx.project, `${id}.json`)
  fs.writeFileSync(file, JSON.stringify(proposal, null, 2))
  runCli(['propose', '--file', file, '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  return id
}

function writeLocalConfig(fx, config) {
  fs.writeFileSync(path.join(fx.project, '.nebis', 'config.json'), JSON.stringify(config, null, 2))
}

test('POLICY-001: team verification replay + local before-after rule still refuses accept', (t) => {
  const fx = makeSandbox(t, {
    teamPolicy: {
      skills: {
        // Only the team fallback requires replay; no team rule matches
        // `doc-rule`, so the local before-after rule is the path that could
        // silently downgrade it (POLICY-001 regression guard).
        verification: 'replay',
      },
    },
  })
  writeLocalConfig(fx, {
    SKILL_VERIFICATION: 'before-after',
    SKILL_VERIFICATION_RULES: [{ match: { namePrefix: 'doc-' }, require: 'before-after' }],
  })
  const id = seedProposal(fx, 'doc-rule', 'p-20261230-001')
  const res = runCli(['proposal', 'accept', id, '--json'], { cwd: fx.project, env: fx.env, expectExit: 3 })
  assert.match(res.stdout, /replay-required-by-policy/)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'skills', 'doc-rule', 'SKILL.md')), false)
})

test('POLICY-001: a local replay rule still tightens team before-after verification', (t) => {
  const fx = makeSandbox(t, { teamPolicy: { skills: { verification: 'before-after' } } })
  writeLocalConfig(fx, {
    SKILL_VERIFICATION: 'before-after',
    SKILL_VERIFICATION_RULES: [{ match: { namePrefix: 'sec-' }, require: 'replay' }],
  })
  const id = seedProposal(fx, 'sec-rule', 'p-20261230-002')
  const res = runCli(['proposal', 'accept', id, '--json'], { cwd: fx.project, env: fx.env, expectExit: 3 })
  assert.match(res.stdout, /replay-required-by-policy/)
})

test('POLICY-001: without team replay, local rules keep their original behaviour', (t) => {
  const fx = makeSandbox(t)
  writeLocalConfig(fx, {
    SKILL_VERIFICATION: 'before-after',
    SKILL_VERIFICATION_RULES: [{ match: { namePrefix: 'doc-' }, require: 'before-after' }],
  })
  const id = seedProposal(fx, 'doc-personal', 'p-20261230-003')
  const res = runCli(['proposal', 'accept', id, '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.applied, true)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'skills', 'doc-personal', 'SKILL.md')), true)
})

test('POLICY-001: applyTeamPolicy drops relaxing local before-after rules but keeps stricter replay rules', (t) => {
  const fx = makeSandbox(t, {
    teamPolicy: {
      skills: {
        verification: 'replay',
        verificationRules: [{ match: { namePrefix: 'team-' }, require: 'replay' }],
      },
    },
  })
  const state = resolveTeamMode({ cwd: fx.project, home: fx.home, env: cleanEnv(fx.env), config: {} })
  assert.equal(state.valid, true)
  const effective = applyTeamPolicy(
    {
      SKILL_VERIFICATION_RULES: [
        { match: { namePrefix: 'doc-' }, require: 'before-after' },
        { match: { namePrefix: 'sec-' }, require: 'replay' },
      ],
    },
    state,
  )
  const rules = effective.SKILL_VERIFICATION_RULES
  assert.equal(rules.some((rule) => rule.require === 'before-after'), false, JSON.stringify(rules))
  assert.ok(rules.some((rule) => rule.match.namePrefix === 'team-' && rule.require === 'replay'), JSON.stringify(rules))
  assert.ok(rules.some((rule) => rule.match.namePrefix === 'sec-' && rule.require === 'replay'), JSON.stringify(rules))
})
