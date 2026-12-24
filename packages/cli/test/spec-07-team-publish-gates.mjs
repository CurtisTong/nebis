import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { readGitHead, readPolicy, renderBody } from '../src/publish.mjs'
import { teamPolicyHash } from '../src/team.mjs'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const cli = path.join(cliRoot, 'bin', 'nebis.mjs')
const provider = path.join(cliRoot, 'examples', 'remote-provider-dir.mjs')
const DIGEST = `node:22@sha256:${'a'.repeat(64)}`

function fixture(t, { policy = {}, gitHead = null, localConfig = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec07-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const team = path.join(root, 'team')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  fs.mkdirSync(team, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: project,
      env: { ...env, ...(opts.env ?? {}) },
      input: opts.input,
      encoding: 'utf8',
    })
  const init = run(['init', '--json'])
  assert.equal(init.status, 0, init.stderr)
  const manifest = {
    schema: 1,
    id: 'team-example',
    name: 'Example Team',
    policy: {
      replay: { requireIsolation: true, requireImageDigest: true },
      autoMergeMemoryAdd: false,
      publish: { enabled: true, allowSkills: true, denyProjects: [], slugPrefix: 'nebis' },
      ...policy,
    },
    skills: {},
  }
  fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify(manifest, null, 2))
  fs.writeFileSync(path.join(project, '.nebis', 'config.json'), JSON.stringify({
    REPLAY_REQUIRE_ISOLATION: false,
    REPLAY_REQUIRE_IMAGE_DIGEST: false,
    AUTO_MERGE_MEMORY_ADD: true,
    PUBLISH_ALLOW_SKILLS: false,
    PUBLISH_SLUG_PREFIX: 'local',
    ...localConfig,
  }))
  if (gitHead) {
    fs.mkdirSync(path.join(team, '.git', 'refs', 'heads'), { recursive: true })
    fs.writeFileSync(path.join(team, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    fs.writeFileSync(path.join(team, '.git', 'refs', 'heads', 'main'), `${gitHead}\n`)
  }
  const envWithTeam = { ...env, NEBIS_TEAM_DIR: team, NEBIS_REMOTE_PROVIDER: provider, NEBIS_REMOTE_DIR: team }
  const teamRun = (args, opts = {}) => run(args, { ...opts, env: { ...envWithTeam, ...(opts.env ?? {}) } })
  return {
    root,
    home,
    project,
    team,
    env: envWithTeam,
    manifest,
    run,
    teamRun,
    policyHash: teamPolicyHash(manifest.policy),
    merged: (proposal) => {
      const dir = path.join(project, '.nebis', 'proposals', 'merged')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, `${proposal.id}.json`), JSON.stringify(proposal))
    },
    runFile: (run) => {
      const dir = path.join(project, '.nebis', 'replay', 'runs')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, `${run.id}.json`), JSON.stringify({
        finished: new Date().toISOString(),
        runs: 3,
        sigma: 0.5,
        delta: 2,
        verdict: 'improved',
        ...run,
      }))
    },
    page: (id) => fs.readFileSync(path.join(team, 'assets', 'nebis', `${id}.md`), 'utf8'),
    job: (id) => JSON.parse(fs.readFileSync(path.join(project, '.nebis', 'publish', 'jobs', `${id}.json`), 'utf8')),
  }
}

function memoryProposal(id, claim, extra = {}) {
  return {
    id,
    ts: '2026-12-24T01:00:00.000Z',
    appliedAt: '2026-12-24T01:01:00.000Z',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    confidence: 'high',
    claim,
    evidence: [{ session: 's', step: 1, signal: 'S1' }],
    risk: 'low',
    ...extra,
  }
}

function skillProposal(id, name, runId, extra = {}) {
  return {
    id,
    ts: '2026-12-24T01:00:00.000Z',
    appliedAt: '2026-12-24T01:01:00.000Z',
    scope: 'skill',
    action: 'add',
    target: name,
    confidence: 'high',
    claim: `adopt the ${name} workflow`,
    evidence: [{ session: 's', step: 1, signal: 'S1' }],
    replay: { runId, verdict: 'improved' },
    patch: {
      after: `---\nname: ${name}\ndescription: the ${name} workflow\n---\n\nWhen the build fails, read the first error line before changing anything.\n`,
    },
    risk: 'low',
    ...extra,
  }
}

test('SPEC-07 team mode ignores local config and rejects unsafe skill replays', (t) => {
  const fx = fixture(t)
  const mk = (id, run) => {
    fx.merged(skillProposal(id, `skill-${id.slice(-3)}`, run.id))
    fx.runFile(run)
  }
  mk('p-20261224-101', {
    id: 'r-local',
    target: 'skill-101',
    executor: { type: 'local' },
  })
  mk('p-20261224-102', {
    id: 'r-rw',
    target: 'skill-102',
    executor: { type: 'docker', image: DIGEST, network: 'none', mount: 'rw', args: [] },
  })
  mk('p-20261224-103', {
    id: 'r-nodigest',
    target: 'skill-103',
    executor: { type: 'docker', image: 'node:22', network: 'none', mount: 'ro', args: [] },
  })
  mk('p-20261224-104', {
    id: 'r-noverdict',
    target: 'skill-104',
    verdict: null,
    executor: { type: 'docker', image: DIGEST, network: 'none', mount: 'ro', args: [] },
  })

  const plan = fx.teamRun(['publish', 'plan', '--json'])
  assert.equal(plan.status, 0, `${plan.stdout}\n${plan.stderr}`)
  const payload = JSON.parse(plan.stdout)
  assert.equal(payload.policy.source, 'team')
  assert.equal(payload.policy.allowSkills, true)
  assert.equal(payload.policy.hash, fx.policyHash)
  const byId = new Map(payload.items.map((item) => [item.proposalId, item]))
  assert.ok(byId.get('p-20261224-101').reasons.some((r) => r.startsWith('skill-replay-not-isolated')), JSON.stringify(byId.get('p-20261224-101')))
  assert.ok(byId.get('p-20261224-102').reasons.some((r) => r.startsWith('skill-replay-not-isolated')), JSON.stringify(byId.get('p-20261224-102')))
  assert.ok(byId.get('p-20261224-103').reasons.some((r) => r.startsWith('skill-replay-no-image-digest')), JSON.stringify(byId.get('p-20261224-103')))
  assert.ok(byId.get('p-20261224-104').reasons.some((r) => r.startsWith('skill-replay-not-improved')), JSON.stringify(byId.get('p-20261224-104')))

  for (const id of ['p-20261224-101', 'p-20261224-102', 'p-20261224-103', 'p-20261224-104']) {
    const refused = fx.teamRun(['publish', id, '--write', '--force'], {})
    assert.equal(refused.status, 3, `${id}: ${refused.stderr}`)
    assert.match(refused.stderr, /skill-replay-/)
    assert.equal(fs.existsSync(path.join(fx.team, 'assets', 'nebis', `${id}.md`)), false)
  }
})

test('SPEC-07 valid team skill publishes with replay evidence and audit metadata', (t) => {
  const fx = fixture(t, { gitHead: '1234567890abcdef1234567890abcdef12345678' })
  const id = 'p-20261224-110'
  fx.merged(skillProposal(id, 'spec07-skill', 'r-spec07-ok'))
  fx.runFile({
    id: 'r-spec07-ok',
    target: 'spec07-skill',
    executor: { type: 'docker', image: DIGEST, network: 'none', mount: 'ro', args: [] },
  })
  const res = fx.teamRun(['publish', id, '--write', '--json'])
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.state, 'verified')
  const body = fx.page(id)
  assert.match(body, new RegExp(`nebis_policy_hash: ${fx.policyHash}`))
  assert.match(body, /nebis_auto_merged: false/)
  assert.match(body, /nebis_replay_run: r-spec07-ok/)
  assert.match(body, /nebis_replay_executor: docker/)
  assert.match(body, /nebis_replay_network: none/)
  assert.match(body, /nebis_replay_mount: ro/)
  assert.match(body, /nebis_replay_image: node:22@sha256:a{64}/)
  assert.match(body, /nebis_proposal: p-20261224-110/)
  assert.match(body, /nebis_hash: [a-f0-9]{12}/)
  assert.match(body, /nebis_kind: skill/)
  assert.match(body, /nebis_project: [a-f0-9]{12}/)
  assert.match(body, /来源：Nebis 提案/)
  const job = fx.job(id)
  assert.equal(job.policy.source, 'team')
  assert.equal(job.policy.hash, fx.policyHash)
  assert.equal(job.teamRepoBaseHead, '1234567890abcdef1234567890abcdef12345678')
  assert.equal(job.approval.autoMerged, false)
})

test('SPEC-07 auto-merged history is a hard refusal, human-approved memory publishes', (t) => {
  const fx = fixture(t)
  const autoId = 'p-20261224-120'
  fx.merged(memoryProposal(autoId, 'Auto merged knowledge cannot enter the team repository.', {
    overrode: ['auto-merge'],
    forced: true,
  }))
  const plan = fx.teamRun(['publish', 'plan', '--json'])
  assert.equal(plan.status, 0, plan.stderr)
  const autoItem = JSON.parse(plan.stdout).items.find((item) => item.proposalId === autoId)
  assert.ok(
    autoItem.reasons.includes('auto-merged-not-human-approved(re-record or accept manually before publishing to team)'),
    JSON.stringify(autoItem.reasons),
  )
  const refused = fx.teamRun(['publish', autoId, '--write', '--force'])
  assert.equal(refused.status, 3, refused.stderr)
  assert.match(refused.stderr, /auto-merged-not-human-approved/)
  assert.equal(fs.existsSync(path.join(fx.team, 'assets', 'nebis', `${autoId}.md`)), false)

  // `publish all --write` must skip it too (and not let --force near it).
  const allForce = fx.teamRun(['publish', 'all', '--force'])
  assert.equal(allForce.status, 2)

  const okId = 'p-20261224-121'
  fx.merged(memoryProposal(okId, 'A human-approved claim that can travel to the team.'))
  const ok = fx.teamRun(['publish', okId, '--write', '--json'])
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`)
  const body = fx.page(okId)
  assert.match(body, new RegExp(`nebis_policy_hash: ${fx.policyHash}`))
  assert.match(body, /nebis_auto_merged: false/)
  assert.doesNotMatch(body, /nebis_replay_run/)
  const job = fx.job(okId)
  assert.equal(job.policy.source, 'team')
  assert.equal(job.policy.hash, fx.policyHash)
  assert.equal(job.teamRepoBaseHead, null)
  assert.equal(job.approval.autoMerged, false)
})

test('SPEC-07 readGitHead works for loose, detached, packed, worktree and non-git roots', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-githead-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const loose = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const detached = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  const packed = 'cccccccccccccccccccccccccccccccccccccccc'
  const worktree = 'dddddddddddddddddddddddddddddddddddddddd'

  const normal = path.join(root, 'normal')
  fs.mkdirSync(path.join(normal, '.git', 'refs', 'heads'), { recursive: true })
  fs.writeFileSync(path.join(normal, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  fs.writeFileSync(path.join(normal, '.git', 'refs', 'heads', 'main'), `${loose}\n`)
  assert.equal(readGitHead(normal), loose)

  const det = path.join(root, 'detached')
  fs.mkdirSync(path.join(det, '.git'), { recursive: true })
  fs.writeFileSync(path.join(det, '.git', 'HEAD'), `${detached}\n`)
  assert.equal(readGitHead(det), detached)

  const pack = path.join(root, 'packed')
  fs.mkdirSync(path.join(pack, '.git'), { recursive: true })
  fs.writeFileSync(path.join(pack, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  fs.writeFileSync(path.join(pack, '.git', 'packed-refs'), `# pack-refs\n${packed} refs/heads/main\n`)
  assert.equal(readGitHead(pack), packed)

  const wt = path.join(root, 'worktree')
  const gitdir = path.join(root, 'gitdirs', 'wt')
  const common = path.join(root, 'main-git')
  fs.mkdirSync(wt, { recursive: true })
  fs.mkdirSync(gitdir, { recursive: true })
  fs.mkdirSync(path.join(common, 'refs', 'heads'), { recursive: true })
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ../gitdirs/wt\n`)
  fs.writeFileSync(path.join(gitdir, 'HEAD'), 'ref: refs/heads/topic\n')
  fs.writeFileSync(path.join(gitdir, 'commondir'), '../../main-git\n')
  fs.writeFileSync(path.join(common, 'refs', 'heads', 'topic'), `${worktree}\n`)
  assert.equal(readGitHead(wt), worktree)

  const notGit = path.join(root, 'not-git')
  fs.mkdirSync(notGit)
  assert.equal(readGitHead(notGit), null)
  assert.equal(readGitHead(null), null)
})

test('SPEC-07 renderBody keeps metadata fields and policy hash readable', () => {
  const proposal = { id: 'p-20261224-777', scope: 'memory', action: 'add', claim: 'Use the wrapper.' }
  const policy = readPolicy({}, {
    teamMode: true,
    valid: true,
    root: '/tmp/team',
    policy: {
      autoMergeMemoryAdd: false,
      publish: { enabled: true, allowSkills: false, denyProjects: [], slugPrefix: 'team' },
      replay: { requireIsolation: true, requireImageDigest: true },
    },
  })
  const item = {
    proposalId: proposal.id,
    kind: 'memory',
    title: 'Use the wrapper.',
    bodyHash: createHash('sha256').update('placeholder').digest('hex').slice(0, 12),
    project: { name: 'acme', id: 'pid123456789' },
  }
  const body = renderBody({ proposal, item, policy, publishedAt: '2026-12-24T00:00:00Z' })
  assert.match(body, new RegExp(`nebis_policy_hash: ${teamPolicyHash({
    autoMergeMemoryAdd: false,
    publish: { enabled: true, allowSkills: false, denyProjects: [], slugPrefix: 'team' },
    replay: { requireIsolation: true, requireImageDigest: true },
  })}`))
  assert.match(body, /nebis_auto_merged: false/)
  assert.match(body, /来源：Nebis 提案/)
  assert.match(body, /策略 sha256:[a-f0-9]{12}/)
})
