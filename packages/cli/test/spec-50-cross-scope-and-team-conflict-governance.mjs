/**
 * SPEC-50: cross-scope conflict governance and structured team policy inheritance.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { buildConflicts, SCOPE_PRECEDENCE } from '../dist/conflicts.js'
import { policyTighteningConflicts } from '../dist/team-policy.js'

function cleanEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...extra }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'REMOTE_PROVIDER']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

function sandbox(t, prefix = 'nebis-spec50-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const repo = path.join(root, 'project')
  const cwd = path.join(repo, 'src')
  const team = path.join(root, 'team')
  for (const dir of [home, path.join(repo, '.git'), path.join(repo, '.nebis'), path.join(home, '.nebis'), team, cwd]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const env = cleanEnv(home)
  const cliUrl = new URL('../dist/cli.js', import.meta.url).href
  const script = `import { main } from '${cliUrl}'\nawait main(process.argv.slice(1))`
  const run = (args, opts = {}) => spawnSync(process.execPath, ['--input-type=module', '-e', script, ...args], {
    cwd: opts.cwd ?? cwd,
    env: opts.env ?? env,
    input: opts.input,
    encoding: 'utf8',
    timeout: 20000,
  })
  const json = (args, opts = {}, status = 0) => {
    const result = run(args, opts)
    assert.equal(result.status, status, `${args.join(' ')}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
    return JSON.parse(result.stdout)
  }
  const memory = (scopeDir, row) => {
    fs.appendFileSync(path.join(scopeDir, 'memory.jsonl'), JSON.stringify({
      scope: path.basename(path.dirname(scopeDir)) === 'project' ? 'project' : 'user',
      status: 'merged',
      kind: 'rule',
      ts: new Date().toISOString(),
      evidence: [],
      ...row,
    }) + '\n')
  }
  const skill = (dir, name, body, description = 'team policy') => {
    const skillDir = path.join(dir, 'skills', name)
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`)
  }
  const writeJson = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(value, null, 2))
  }
  return { root, home, repo, cwd, team, env, run, json, memory, skill, writeJson }
}

test('SPEC-50: conflicts classify scope precedence, team mandatory overrides and shadows with previewable commands', (t) => {
  const fx = sandbox(t)
  const { repo, cwd, home, team, env, json, memory, skill } = fx
  fx.writeJson(path.join(team, 'nebis-team.json'), {
    schema: 1,
    id: 'spec50-team',
    name: 'Spec 50 Team',
    skills: { 'team-policy': { status: 'published', mandatory: true, kind: 'policy' } },
  })
  skill(team, 'team-policy', '# 规则\n- 本项目使用 JDK 21。')
  const projectStore = path.join(repo, '.nebis')
  const userStore = path.join(home, '.nebis')
  memory(projectStore, { id: 'm-jdk-project', claim: '本项目使用 JDK 8。', project: repo })
  memory(userStore, { id: 'm-jdk-user', claim: '本项目使用 JDK 11。', project: repo })
  memory(projectStore, { id: 'm-docker-project', claim: '必须使用 Docker', project: repo })
  memory(userStore, { id: 'm-docker-user', claim: '禁止使用 Docker', project: repo })
  memory(projectStore, { id: 'm-pnpm', claim: '使用 pnpm', project: repo })
  memory(projectStore, { id: 'm-npm', claim: '使用 npm', project: repo })
  memory(projectStore, { id: 'shadow-mem', claim: '部署前检查健康探针', project: repo })
  memory(userStore, { id: 'shadow-mem', claim: '部署前必须检查健康探针', project: repo })
  const before = fs.readFileSync(path.join(projectStore, 'memory.jsonl'), 'utf8')
  const teamEnv = cleanEnv(home, { NEBIS_TEAM_DIR: team })
  const report = buildConflicts('project', cwd, { home, env: teamEnv })
  assert.deepEqual({ ...SCOPE_PRECEDENCE }, { 'team:mandatory': 5, project: 4, team: 3, user: 2, builtin: 1 })
  for (const item of report.items) {
    assert.ok(['team-mandatory-override', 'cross-scope-contradiction', 'same-scope-contradiction', 'cross-scope-shadow'].includes(item.conflictKind))
    assert.ok(Array.isArray(item.scopes) && item.scopes.length > 0)
    assert.equal(typeof item.resolution.rationale, 'string')
    assert.ok(Array.isArray(item.resolution.suggestedCommands))
  }
  const mandatory = report.items.find((item) => item.conflictKind === 'team-mandatory-override')
  assert.ok(mandatory, JSON.stringify(report.items))
  assert.equal(mandatory.resolution.winner.scope, 'team:mandatory')
  assert.equal(mandatory.resolution.overridable, false)
  assert.ok(mandatory.scopes.includes('team:mandatory'))
  assert.ok(mandatory.resolution.suggestedCommands.length >= 1)
  for (const command of mandatory.resolution.suggestedCommands) {
    assert.match(command, /^nebis knowledge govern --scope (?:project|user) --action (?:pause|archive) --id memory:/)
    assert.match(command, /--reason "[^"]+" --json$/)
  }
  const contradiction = report.items.find((item) => item.conflictKind === 'cross-scope-contradiction')
  assert.ok(contradiction, JSON.stringify(report.items))
  assert.ok(contradiction.scopes.length > 1)
  assert.equal(contradiction.resolution.overridable, true)
  const shadow = report.items.find((item) => item.conflictKind === 'cross-scope-shadow')
  assert.ok(shadow, JSON.stringify(report.items))
  assert.ok(shadow.scopes.includes('project') && shadow.scopes.includes('user'))
  assert.ok(shadow.resolution.winner)
  const same = report.items.find((item) => item.conflictKind === 'same-scope-contradiction')
  assert.ok(same, JSON.stringify(report.items))
  assert.equal(same.resolution.winner, null)
  assert.ok(same.resolution.suggestedCommands.length >= 1)
  for (const command of same.resolution.suggestedCommands) {
    assert.match(command, /^nebis knowledge govern --scope project --action (?:pause|archive) --id memory:/)
  }

  const cliReport = json(['conflicts', '--scope', 'project', '--json'], { env: teamEnv })
  assert.equal(cliReport.total, report.total)
  assert.ok(fs.readFileSync(path.join(projectStore, 'memory.jsonl'), 'utf8') === before)
})

test('SPEC-50: knowledge review surfaces cross-scope conflicts in governance without rewriting data', (t) => {
  const fx = sandbox(t)
  const { repo, cwd, home, team, env, json, memory, skill } = fx
  fx.writeJson(path.join(team, 'nebis-team.json'), {
    schema: 1,
    id: 'spec50-team',
    name: 'Spec 50 Team',
    skills: { 'team-policy': { status: 'published', mandatory: true, kind: 'policy' } },
  })
  skill(team, 'team-policy', '# 规则\n- 本项目使用 JDK 21。')
  const projectStore = path.join(repo, '.nebis')
  const userStore = path.join(home, '.nebis')
  memory(projectStore, { id: 'm-project', claim: '本项目使用 JDK 8。', project: repo })
  memory(userStore, { id: 'm-user', claim: '本项目使用 JDK 11。', project: repo })
  const before = fs.readFileSync(path.join(projectStore, 'memory.jsonl'), 'utf8')
  const review = json(['knowledge', '--scope', 'project', '--json'], { env: cleanEnv(home, { NEBIS_TEAM_DIR: team }) })
  const conflicts = review.governance.items.filter((item) => item.kind === 'conflict')
  const cross = conflicts.find((item) => item.scopeSpan === 'cross-scope')
  assert.ok(cross, JSON.stringify(review.governance.items))
  assert.ok(cross.resolution)
  assert.equal(cross.resolution.overridable, false)
  assert.equal(cross.resolution.winner.scope, 'team:mandatory')
  assert.ok(cross.ids.length >= 1)
  assert.ok(cross.resolution.suggestedCommands.length >= 1)
  const command = cross.resolution.suggestedCommands.find((entry) => /--scope project /.test(entry))
  assert.ok(command, JSON.stringify(cross.resolution))
  const parsed = command.match(/'[^']*'|"[^"]*"|\S+/g).slice(1).map((token) => token.startsWith("'") || token.startsWith('"') ? token.slice(1, -1) : token)
  const preview = json(parsed, { env: cleanEnv(home, { NEBIS_TEAM_DIR: team }) })
  assert.equal(preview.written, false)
  assert.equal(fs.readFileSync(path.join(projectStore, 'memory.jsonl'), 'utf8'), before)
  assert.ok(!JSON.stringify(review).includes('JDK'))
})

test('SPEC-50: remote team validate --explain reports policy inheritance, tightening conflicts, exemptions and revocations', (t) => {
  const fx = sandbox(t, 'nebis-spec50-team-')
  const { root, home, env, json, run, writeJson } = fx
  const org = path.join(root, 'org')
  const child = path.join(root, 'child')
  const exemption = {
    skill: 'bypass-skill',
    code: 'bypass-phrase',
    reason: 'approved exception',
    approvedBy: 'reviewer',
    approvedAt: '2027-01-01',
    expiresAt: '2027-12-31',
  }
  const childOnlyExemption = {
    skill: 'other-skill',
    code: 'second-control-layer',
    reason: 'child only',
    approvedBy: 'child',
    approvedAt: '2027-01-01',
    expiresAt: '2027-06-30',
  }
  const nowIso = new Date().toISOString()
  writeJson(path.join(org, 'nebis-team.json'), {
    schema: 1,
    id: 'org-baseline',
    name: 'Org Baseline',
    publishedAt: nowIso,
    skills: {
      'old-skill': { status: 'revoked', reason: 'retired', since: nowIso, sha256: 'a'.repeat(64) },
    },
    policy: {
      preset: 'balanced',
      autoMergeMemoryAdd: false,
      replay: { requireIsolation: true, requireImageDigest: true },
      publish: { enabled: true, allowSkills: true },
      skills: {
        requireDigest: true,
        staticFindings: 'block',
        revocationMaxAgeHours: 24,
        allowedSkills: ['shared-policy', 'team-a-skill'],
        exemptions: [exemption],
      },
    },
  })
  writeJson(path.join(org, 'assets', 'index.json'), { pages: {} })
  writeJson(path.join(child, 'nebis-team.json'), {
    schema: 1,
    id: 'team-child',
    name: 'Team Child',
    publishedAt: nowIso,
    extends: ['../org'],
    skills: { 'old-skill': { status: 'published', kind: 'knowledge', sha256: 'a'.repeat(64) } },
    policy: {
      autoMergeMemoryAdd: true,
      replay: { requireIsolation: false, requireImageDigest: false },
      publish: { enabled: true, allowSkills: true },
      skills: {
        requireDigest: false,
        requireSignature: false,
        staticFindings: 'warn',
        revocationMaxAgeHours: 0,
        allowedSkills: ['shared-policy', 'team-a-skill', 'extra-skill'],
        exemptions: [exemption, childOnlyExemption],
      },
    },
  })
  writeJson(path.join(child, 'assets', 'index.json'), { pages: {} })
  const validateEnv = cleanEnv(home)
  const payload = json(['remote', 'team', 'validate', '--dir', child, '--explain', '--json'], { env: validateEnv })
  assert.equal(payload.ok, true, JSON.stringify(payload.errors))
  const inheritance = payload.policyInheritance
  assert.ok(inheritance, JSON.stringify(payload))
  assert.deepEqual(inheritance.chain.map((layer) => layer.id), ['team-child', 'org-baseline'])
  assert.equal(inheritance.chain[0].role, 'child')
  assert.equal(inheritance.chain[1].inherited, true)
  const signature = policyTighteningConflicts(
    { skills: { requireSignature: true } },
    { skills: { requireSignature: false } },
  ).find((item) => item.field === 'skills.requireSignature')
  assert.deepEqual(signature, {
    field: 'skills.requireSignature',
    parentValue: true,
    childValue: false,
    effectiveValue: true,
    reason: 'monotonic-tighten',
  })
  const requireDigest = policyTighteningConflicts(
    { skills: { requireDigest: true } },
    { skills: { requireDigest: false } },
  ).find((item) => item.field === 'skills.requireDigest')
  assert.deepEqual(requireDigest, {
    field: 'skills.requireDigest',
    parentValue: true,
    childValue: false,
    effectiveValue: true,
    reason: 'monotonic-tighten',
  })
  assert.ok(inheritance.tighteningConflicts.some((item) => item.field === 'skills.staticFindings'))
  assert.ok(inheritance.tighteningConflicts.some((item) => item.field === 'skills.allowedSkills'))
  assert.equal(inheritance.tighteningConflicts.every((item) => item.reason === 'monotonic-tighten'), true)
  assert.deepEqual(inheritance.exemptionIntersection.map((item) => `${item.skill}/${item.code}`), ['bypass-skill/bypass-phrase'])
  assert.ok(inheritance.exemptionIntersection[0].sources.includes('org-baseline'))
  assert.ok(inheritance.exemptionIntersection[0].sources.includes('team-child'))
  assert.ok(inheritance.revocationPropagation.some((item) => item.name === 'old-skill' && item.inherited === true))
  assert.equal(payload.policyExplanation.effective.staticFindings, 'block')

  const plain = json(['remote', 'team', 'validate', '--dir', child, '--json'], { env: validateEnv })
  assert.equal('policyInheritance' in plain, false)
  const text = run(['remote', 'team', 'validate', '--dir', child, '--explain'], { env: validateEnv })
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /policy inheritance/)
  assert.match(text.stdout, /tighteningConflicts/)
  assert.match(text.stdout, /staticFindings/)
  assert.match(text.stdout, /exemptionIntersection/)
  assert.match(text.stdout, /revocationPropagation/)
  assert.match(text.stdout, /old-skill/)
})

test('SPEC-50: governance authoritative matrix and version are synchronized', () => {
  const doc = fs.readFileSync(new URL('../../../docs/team-multi-team-governance.zh-CN.md', import.meta.url), 'utf8')
  for (const needle of ['0.7.0-beta.1', '策略继承、冲突裁决、豁免交集与撤销传播语义权威矩阵', 'SPEC-06', 'SPEC-25', 'SPEC-26', 'SPEC-50', 'Boolean', 'tombstone']) {
    assert.ok(doc.includes(needle), `team governance doc is missing ${needle}`)
  }
})
