import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { loadConfig } from '../src/cli-core.mjs'
import { autoMergeMemoryAdds } from '../src/commands-reflect.mjs'
import {
  applyTeamPolicy,
  canonicalTeamPolicy,
  resolveTeamMode,
  teamPolicyHash,
} from '../src/team.mjs'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const cli = path.join(cliRoot, 'bin', 'nebis.mjs')
const provider = path.join(cliRoot, 'examples', 'remote-provider-dir.mjs')

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec06-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const team = path.join(root, 'team')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.nebis'), { recursive: true })
  fs.mkdirSync(team, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  return { root, home, project, team, env }
}

function writeManifest(dir, extra = {}) {
  fs.writeFileSync(
    path.join(dir, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'team-example',
      name: 'Example Team',
      skills: {},
      ...extra,
    }),
  )
}

test('SPEC-06 canonical policy fills defaults and hashes stably', () => {
  const defaults = canonicalTeamPolicy({})
  assert.deepEqual(defaults, {
    autoMergeMemoryAdd: false,
    publish: { allowSkills: false, denyProjects: [], enabled: true, slugPrefix: 'nebis' },
    replay: { requireImageDigest: true, requireIsolation: true },
  })
  assert.deepEqual(Object.keys(defaults), ['autoMergeMemoryAdd', 'publish', 'replay'])
  assert.deepEqual(Object.keys(defaults.publish), ['allowSkills', 'denyProjects', 'enabled', 'slugPrefix'])
  assert.deepEqual(Object.keys(defaults.replay), ['requireImageDigest', 'requireIsolation'])

  const hash = teamPolicyHash({})
  assert.match(hash, /^[a-f0-9]{64}$/)
  const b = canonicalTeamPolicy({ publish: { denyProjects: ['b', 'a', ' a ', 'b'] } })
  assert.deepEqual(b.publish.denyProjects, ['a', 'b'])
  assert.equal(
    teamPolicyHash({ publish: { slugPrefix: 'team', enabled: true, allowSkills: false }, replay: { requireIsolation: true } }),
    teamPolicyHash({ replay: { requireImageDigest: true, requireIsolation: true }, publish: { slugPrefix: 'team' } }),
  )
  assert.notEqual(teamPolicyHash({ publish: { slugPrefix: 'team' } }), hash)
  assert.notEqual(teamPolicyHash({ replay: { requireIsolation: false } }), hash)
  assert.notEqual(teamPolicyHash({ autoMergeMemoryAdd: true }), hash)
})

test('SPEC-06 team mode detection, fail-closed and local fallback', (t) => {
  const fx = sandbox(t)
  const localConfig = {
    TEAM_DIR: undefined,
    REPLAY_REQUIRE_ISOLATION: false,
    REPLAY_REQUIRE_IMAGE_DIGEST: false,
    AUTO_MERGE_MEMORY_ADD: true,
    PUBLISH_ALLOW_SKILLS: true,
    PUBLISH_SLUG_PREFIX: 'local',
  }
  const none = resolveTeamMode({ cwd: fx.project, home: fx.home, env: {}, config: localConfig })
  assert.equal(none.teamMode, false)
  assert.equal(applyTeamPolicy(localConfig, none), localConfig)

  // An ordinary NEBIS_REMOTE_DIR is not a team source.
  const plain = path.join(fx.root, 'plain-remote')
  fs.mkdirSync(plain)
  const plainMode = resolveTeamMode({
    cwd: fx.project,
    home: fx.home,
    env: { NEBIS_REMOTE_DIR: plain },
    config: {},
  })
  assert.equal(plainMode.teamMode, false)

  writeManifest(fx.team)
  const valid = resolveTeamMode({
    cwd: fx.project,
    home: fx.home,
    env: { NEBIS_TEAM_DIR: fx.team },
    config: {},
  })
  assert.equal(valid.teamMode, true)
  assert.equal(valid.valid, true)
  assert.equal(valid.root, fx.team)
  assert.equal(valid.policyHash, teamPolicyHash({}))

  // NEBIS_REMOTE_DIR recognises the repo root and legacy <repo>/assets layout.
  fs.mkdirSync(path.join(fx.team, 'assets'), { recursive: true })
  const remoteRoot = resolveTeamMode({
    cwd: fx.project,
    home: fx.home,
    env: { NEBIS_REMOTE_DIR: fx.team },
    config: {},
  })
  assert.equal(remoteRoot.teamMode, true)
  assert.equal(remoteRoot.valid, true)
  assert.equal(remoteRoot.root, fx.team)
  const remoteAssets = resolveTeamMode({
    cwd: fx.project,
    home: fx.home,
    env: { NEBIS_REMOTE_DIR: path.join(fx.team, 'assets') },
    config: {},
  })
  assert.equal(remoteAssets.root, fx.team)

  // A configured but missing/corrupt/invalid team source fails closed.
  const missing = resolveTeamMode({
    cwd: fx.project,
    home: fx.home,
    env: { NEBIS_TEAM_DIR: path.join(fx.root, 'absent') },
    config: {},
  })
  assert.equal(missing.teamMode, true)
  assert.equal(missing.valid, false)
  assert.ok(missing.problems.some((p) => p.kind === 'root-missing'))

  writeManifest(fx.team, { policy: { unknownField: true } })
  const badPolicy = resolveTeamMode({
    cwd: fx.project,
    home: fx.home,
    env: { NEBIS_TEAM_DIR: fx.team },
    config: {},
  })
  assert.equal(badPolicy.teamMode, true)
  assert.equal(badPolicy.valid, false)
  assert.ok(badPolicy.problems.some((p) => p.kind === 'manifest-policy'))

  fs.writeFileSync(path.join(fx.team, 'nebis-team.json'), '{broken')
  const corrupt = resolveTeamMode({
    cwd: fx.project,
    home: fx.home,
    env: { NEBIS_TEAM_DIR: fx.team },
    config: {},
  })
  assert.equal(corrupt.teamMode, true)
  assert.equal(corrupt.valid, false)

  writeManifest(fx.team)
  const effective = applyTeamPolicy(localConfig, valid)
  assert.equal(effective.REPLAY_REQUIRE_ISOLATION, true)
  assert.equal(effective.REPLAY_REQUIRE_IMAGE_DIGEST, true)
  assert.equal(effective.AUTO_MERGE_MEMORY_ADD, false)
  assert.equal(effective.PUBLISH_ALLOW_SKILLS, false)
  assert.equal(effective.PUBLISH_SLUG_PREFIX, 'nebis')

  const invalid = applyTeamPolicy(localConfig, corrupt)
  assert.equal(invalid.teamPolicyInvalid, true)
  assert.equal(invalid.REPLAY_REQUIRE_ISOLATION, true)
  assert.equal(invalid.REPLAY_REQUIRE_IMAGE_DIGEST, true)
  assert.equal(invalid.AUTO_MERGE_MEMORY_ADD, false)
  assert.equal(invalid.PUBLISH_ENABLED, false)
  assert.equal(invalid.PUBLISH_ALLOW_SKILLS, false)

  // loadConfig applies the same team policy over the local config.json.
  fs.writeFileSync(path.join(fx.project, '.nebis', 'config.json'), JSON.stringify(localConfig))
  writeManifest(fx.team, {
    policy: {
      replay: { requireIsolation: true, requireImageDigest: true },
      autoMergeMemoryAdd: false,
      publish: { allowSkills: false, slugPrefix: 'team' },
    },
  })
  const config = loadConfig(fx.project, fx.home, { NEBIS_TEAM_DIR: fx.team })
  assert.equal(config.teamMode, true)
  assert.equal(config.REPLAY_REQUIRE_ISOLATION, true)
  assert.equal(config.REPLAY_REQUIRE_IMAGE_DIGEST, true)
  assert.equal(config.AUTO_MERGE_MEMORY_ADD, false)
  assert.equal(config.PUBLISH_ALLOW_SKILLS, false)
  assert.equal(config.PUBLISH_SLUG_PREFIX, 'team')

  // A plugin's submission.auto cannot re-enable auto-merge under team policy.
  const disabled = autoMergeMemoryAdds(fx.project, { created: new Date().toISOString() }, config, fx.project, {
    auto: true,
    candidates: [],
  })
  assert.equal(disabled.enabled, false)
})

test('SPEC-06 legacy manifest without policy gets strict defaults', (t) => {
  const fx = sandbox(t)
  writeManifest(fx.team)
  const state = resolveTeamMode({
    cwd: fx.project,
    home: fx.home,
    env: { NEBIS_TEAM_DIR: fx.team },
    config: {},
  })
  assert.equal(state.valid, true)
  assert.deepEqual(canonicalTeamPolicy(state.policy), canonicalTeamPolicy({}))
})

test('SPEC-06 directory provider writes into assets/ for a team repo root', (t) => {
  const fx = sandbox(t)
  writeManifest(fx.team)
  const slug = 'nebis/p-20261224-001'
  const call = (env, payload) => {
    const result = spawnSync(process.execPath, [provider], {
      env,
      input: JSON.stringify(payload),
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout.trim().split('\n').at(-1))
  }
  const published = call(
    { ...fx.env, NEBIS_REMOTE_DIR: fx.team },
    { action: 'publish', payload: { slug, body: '# Claim\n\nBody text.\n' } },
  )
  assert.equal(published.ok, true)
  assert.equal(fs.existsSync(path.join(fx.team, 'assets', 'index.json')), true)
  assert.equal(fs.existsSync(path.join(fx.team, 'assets', `${slug}.md`)), true)
  assert.equal(fs.existsSync(path.join(fx.team, `${slug}.md`)), false)

  const doctor = call({ ...fx.env, NEBIS_REMOTE_DIR: fx.team }, { action: 'doctor' })
  assert.equal(doctor.teamRepoRoot, fx.team)
  assert.equal(doctor.assetsDir, path.join(fx.team, 'assets'))
  assert.match(doctor.checks[0].detail, /assets/)

  const plain = path.join(fx.root, 'plain-out')
  fs.mkdirSync(plain)
  call(
    { ...fx.env, NEBIS_REMOTE_DIR: plain },
    { action: 'publish', payload: { slug: 'nebis/plain', body: '# Plain\n\nBody.\n' } },
  )
  assert.equal(fs.existsSync(path.join(plain, 'index.json')), true)
  assert.equal(fs.existsSync(path.join(plain, 'nebis', 'plain.md')), true)

  // The legacy <repo>/assets pointer still works as a plain assets directory.
  const legacySlug = 'nebis/p-20261224-002'
  call(
    { ...fx.env, NEBIS_REMOTE_DIR: path.join(fx.team, 'assets') },
    { action: 'publish', payload: { slug: legacySlug, body: '# Legacy\n\nBody.\n' } },
  )
  assert.equal(fs.existsSync(path.join(fx.team, 'assets', `${legacySlug}.md`)), true)
})

test('SPEC-06 CLI stays usable in team mode and rejects invalid manifests for publish', (t) => {
  const fx = sandbox(t)
  writeManifest(fx.team, { policy: { publish: { enabled: false } } })
  const env = { ...fx.env, NEBIS_TEAM_DIR: fx.team, NEBIS_REMOTE_PROVIDER: provider, NEBIS_REMOTE_DIR: fx.team }
  const result = spawnSync(process.execPath, [cli, 'publish', 'plan', '--json'], {
    cwd: fx.project,
    env,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.policy.source, 'team')
  assert.equal(payload.policy.enabled, false)
  assert.equal(payload.policy.hash, teamPolicyHash({ publish: { enabled: false } }))

  fs.writeFileSync(path.join(fx.team, 'nebis-team.json'), '{broken')
  const invalid = spawnSync(process.execPath, [cli, 'publish', 'plan', '--json'], {
    cwd: fx.project,
    env,
    encoding: 'utf8',
  })
  assert.equal(invalid.status, 3)
  assert.match(invalid.stdout, /team-manifest-invalid/)
  assert.match(invalid.stderr, /team-manifest-invalid/)
})


test('SPEC-06 reflect-submit submission.auto cannot auto-merge in team mode', (t) => {
  const fx = sandbox(t)
  writeManifest(fx.team, { policy: { autoMergeMemoryAdd: false } })
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: fx.project,
      env: { ...fx.env, ...(opts.env ?? {}) },
      input: opts.input,
      encoding: 'utf8',
    })
  assert.equal(run(['init', '--scope', 'project', '--json']).status, 0)
  fs.writeFileSync(
    path.join(fx.project, '.nebis', 'config.json'),
    JSON.stringify({ N_TASKS: 5, AUTO_MERGE_MEMORY_ADD: true }),
  )
  const teamEnv = { NEBIS_TEAM_DIR: fx.team }
  for (const session of ['s1', 's2', 's3', 's4', 's5']) {
    const recorded = run(['record', '--source', 'plugin', '--json'], {
      env: teamEnv,
      input: JSON.stringify({
        session,
        tool: 'dsh',
        outcome: 'failed',
        signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }],
      }),
    })
    assert.equal(recorded.status, 0, recorded.stderr)
  }
  const compact = run(['reflect', '--compact', '--json'], { env: teamEnv })
  assert.equal(compact.status, 0, compact.stderr)
  const view = JSON.parse(compact.stdout)
  const draft = {
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    confidence: 'high',
    claim: 'Team policy must prevent reflect-submit from auto-merging this.',
    evidence: view.records.map((row, index) => ({
      session: row.session,
      step: index + 1,
      signal: row.signals[0].type,
    })),
  }
  const submitted = run(['reflect-submit', '--scope', 'project', '--json'], {
    env: teamEnv,
    input: JSON.stringify({
      batchId: view.batch.id,
      attempt: view.batch.attempts,
      auto: true,
      drafts: [draft],
    }),
  })
  assert.equal(submitted.status, 0, submitted.stderr)
  const result = JSON.parse(submitted.stdout)
  assert.equal(result.closed, true)
  assert.deepEqual(result.autoMerge, { enabled: false, merged: [], skipped: [] })
  const memory = path.join(fx.project, '.nebis', 'memory.jsonl')
  assert.equal(fs.existsSync(memory) ? fs.readFileSync(memory, 'utf8').trim() : '', '')
  const pending = path.join(fx.project, '.nebis', 'proposals', 'pending')
  assert.equal(fs.readdirSync(pending).length, 1)
})

test('N-002: applyTeamPolicy force-overrides local config and propagates skill verification rules', (t) => {
  const fx = sandbox(t)
  writeManifest(fx.team, {
    policy: {
      autoMergeMemoryAdd: true,
      replay: { requireIsolation: false, requireImageDigest: false },
      publish: { enabled: true, allowSkills: true, denyProjects: ['team-secret'] },
      skills: {
        verification: 'replay',
        verificationRules: [{ match: { namePrefix: 'sec-' }, require: 'replay' }],
      },
    },
  })
  const state = resolveTeamMode({ cwd: fx.project, home: fx.home, env: { NEBIS_TEAM_DIR: fx.team }, config: {} })
  assert.equal(state.valid, true)

  // SPEC-06 §3.4: team policy overrides same-name local config fields; local
  // values cannot disable a team switch or relax its verification policy.
  const local = {
    AUTO_MERGE_MEMORY_ADD: false,
    REPLAY_REQUIRE_ISOLATION: false,
    REPLAY_REQUIRE_IMAGE_DIGEST: false,
    PUBLISH_ENABLED: false,
    PUBLISH_ALLOW_SKILLS: false,
    PUBLISH_DENY_PROJECTS: ['local-secret'],
    SKILL_VERIFICATION: 'before-after',
    SKILL_VERIFICATION_RULES: [{ match: { namePrefix: 'sec-' }, require: 'before-after' }],
  }
  const effective = applyTeamPolicy(local, state)
  assert.equal(effective.AUTO_MERGE_MEMORY_ADD, true)
  assert.equal(effective.REPLAY_REQUIRE_ISOLATION, false)
  assert.equal(effective.REPLAY_REQUIRE_IMAGE_DIGEST, false)
  assert.equal(effective.PUBLISH_ENABLED, true)
  assert.equal(effective.PUBLISH_ALLOW_SKILLS, true)
  assert.deepEqual(effective.PUBLISH_DENY_PROJECTS, ['team-secret'])
  assert.equal(effective.SKILL_VERIFICATION, 'replay')
  // Team rules precede local ones, so a local rule cannot override the team's
  // stricter verification requirement.
  assert.equal(effective.SKILL_VERIFICATION_RULES[0].require, 'replay')
  assert.equal(effective.SKILL_VERIFICATION_RULES[0].match.namePrefix, 'sec-')
})
