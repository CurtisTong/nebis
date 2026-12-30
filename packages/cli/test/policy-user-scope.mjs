/**
 * POLICY-010: user scope is gated by the team admission gate when a team
 * source is configured.
 *
 * The user-scope gate (REVOCATION-001) landed in the shared preflight; SPEC-25
 * wires `export` and `export --pack` to resolve the team source for every
 * scope, so a same-named local copy cannot silently bypass a team denial or
 * revocation. Residual boundaries (non-colliding user skills still export, no
 * runtime revocation, revocation data model owned by SPEC-26) are documented
 * in known-limitations and pinned here.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const cli = path.join(repoRoot, 'packages', 'cli', 'bin', 'nebis.mjs')

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

function runCli(args, { cwd, env = {}, expectExit = null } = {}) {
  const res = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: cleanEnv(env),
    encoding: 'utf8',
    timeout: 20000,
  })
  if (expectExit !== null) {
    assert.equal(res.status, expectExit, `${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  }
  return res
}

function body(name) {
  return `---\nname: ${name}\ndescription: ${name} workflow\n---\n\nFollow ${name}.\n`
}

function writeSkill(root, name) {
  const dir = path.join(root, 'skills', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body(name), 'utf8')
}

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-policy-user-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const team = path.join(root, 'team')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(team, { recursive: true })
  const baseEnv = { HOME: home, USERPROFILE: home }
  runCli(['init', '--scope', 'project', '--json'], { cwd: project, env: baseEnv, expectExit: 0 })
  runCli(['init', '--scope', 'user', '--json'], { cwd: home, env: baseEnv, expectExit: 0 })
  return { root, home, project, team, baseEnv }
}

function ledgerEvents(storeRoot) {
  const file = path.join(storeRoot, '.nebis', 'ledger.jsonl')
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

test('POLICY-010: user export/pack refuse a same-named copy of a team-denied or team-revoked skill', (t) => {
  const fx = makeSandbox(t)
  // Same-named skills live in the user store.
  writeSkill(path.join(fx.home, '.nebis'), 'shared')
  writeSkill(path.join(fx.home, '.nebis'), 'personal')
  writeSkill(path.join(fx.home, '.nebis'), 'revoked-one')
  writeSkill(fx.team, 'shared')
  writeSkill(fx.team, 'revoked-one')
  fs.writeFileSync(
    path.join(fx.team, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'user-scope-team',
      name: 'User Scope Team',
      skills: {
        shared: { status: 'published' },
        'revoked-one': { status: 'revoked', reason: 'withdrawn' },
      },
      policy: { skills: { deniedSkills: ['shared'] } },
    }, null, 2),
  )
  const env = { ...fx.baseEnv, NEBIS_TEAM_DIR: fx.team }

  // Project export is gated and refuses.
  const projectExport = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.project,
    env,
    expectExit: 3,
  })
  assert.equal(JSON.parse(projectExport.stdout).errorCode, 'ERR_SKILL_ADMISSION')

  // User export now runs the same gate: a local same-name copy cannot bypass
  // the team denial/revocation.
  const userExport = runCli(['export', '--scope', 'user', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.home,
    env,
    expectExit: 3,
  })
  const userPayload = JSON.parse(userExport.stdout)
  assert.equal(userPayload.errorCode, 'ERR_SKILL_ADMISSION')
  assert.ok(userPayload.skillTrust, 'the refusal keeps the shared trust report')
  assert.match(userPayload.error, /team skill admission refused/)
  assert.match(userPayload.error, /shared/)
  assert.match(userPayload.error, /revoked-one/)
  assert.match(userPayload.error, /skill-revoked|skill-denylisted/)
  assert.equal(fs.existsSync(path.join(fx.home, '.agents', 'skills', 'shared')), false)
  assert.equal(fs.existsSync(path.join(fx.home, '.agents', 'skills', 'revoked-one')), false)
  const admission = ledgerEvents(fx.home).filter((row) => row.event === 'skill:admission').at(-1)
  assert.ok(admission, 'the refused user export must be recorded')
  assert.equal(admission.source, 'export')
  assert.equal(admission.ok, false)

  // Default pack is user scope and is gated the same way.
  const pack = runCli(['export', '--pack', 'workbuddy', '--json'], { cwd: fx.home, env, expectExit: 3 })
  const packPayload = JSON.parse(pack.stdout)
  assert.equal(packPayload.scope, 'user')
  assert.equal(packPayload.errorCode, 'ERR_SKILL_ADMISSION')
  assert.match(packPayload.error, /team skill admission refused/)
})

test('POLICY-010: a user export with no team-denied/revoked collision still succeeds and records admission', (t) => {
  const fx = makeSandbox(t)
  writeSkill(path.join(fx.home, '.nebis'), 'personal')
  // The team denies a name the user store does not contain, so there is no
  // collision and no team skill file that would block the report.
  fs.writeFileSync(
    path.join(fx.team, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'clean-team',
      name: 'Clean Team',
      policy: { skills: { deniedSkills: ['shared'] } },
    }, null, 2),
  )
  const env = { ...fx.baseEnv, NEBIS_TEAM_DIR: fx.team }
  const userExport = runCli(['export', '--scope', 'user', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.home,
    env,
    expectExit: 0,
  })
  const payload = JSON.parse(userExport.stdout)
  assert.ok(payload.skillTrust, 'user-scope export now carries the shared trust report')
  assert.equal(fs.existsSync(path.join(fx.home, '.agents', 'skills', 'personal')), true)
  const admission = ledgerEvents(fx.home).filter((row) => row.event === 'skill:admission').at(-1)
  assert.ok(admission, 'user-scope admission is recorded')
  assert.equal(admission.ok, true)

  const pack = runCli(['export', '--pack', 'workbuddy', '--json'], { cwd: fx.home, env, expectExit: 0 })
  const packPayload = JSON.parse(pack.stdout)
  assert.equal(packPayload.scope, 'user')
  assert.ok(packPayload.skillTrust)
})

test('POLICY-010: documentation states the user-scope gate and its residual boundaries', () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')
  const known = read('docs/product/known-limitations.zh-CN.md')
  assert.ok(known.includes('user scope 已纳入团队准入'), 'known-limitations must state the user-scope gate')
  assert.ok(known.includes('REVOCATION-001'), 'known-limitations must name SPEC-26 ownership')
  assert.ok(known.includes('team-content-changed'), 'known-limitations must document content TOCTOU handling')

  const readmeEn = read('README.md')
  assert.ok(readmeEn.includes('User scope is gated by team admission'))
  assert.ok(readmeEn.includes('team-content-changed'))
  const readmeZh = read('README.zh-CN.md')
  assert.ok(readmeZh.includes('user scope 已纳入团队准入'))
  assert.ok(readmeZh.includes('team-content-changed'))

  assert.ok(read('docs/spec-16-enterprise-governance-control-plane.zh-CN.md').includes('user scope 已纳入团队准入'))
  assert.ok(read('docs/spec-16-enterprise-governance-control-plane.zh-CN.md').includes('REVOCATION-001'))
  assert.ok(read('docs/spec-15-per-skill-trust-report-and-unified-admission.zh-CN.md').includes('team-content-changed'))
  const spec17 = read('docs/spec-17-skill-package-integrity-and-audit-chain.zh-CN.md')
  assert.ok(spec17.includes('contentDigests'))
  assert.ok(spec17.includes('team-content-changed'))
  assert.ok(read('docs/team-git-repo.zh-CN.md').includes('user scope 已纳入团队准入'))
  assert.ok(read('packages/skill/skills/nebis/references/risk-rules.md').includes('team-content-changed'))
})
