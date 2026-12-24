import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { bodyHashOf, renderBody } from '../src/publish.mjs'
import { teamPolicyHash } from '../src/team.mjs'
import { sha256 } from '../src/util.mjs'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const cli = path.join(cliRoot, 'bin', 'nebis.mjs')
const DIGEST = `node:22@sha256:${'a'.repeat(64)}`

const BASE_POLICY = {
  replay: { requireIsolation: true, requireImageDigest: true },
  autoMergeMemoryAdd: false,
  publish: { enabled: true, allowSkills: true, denyProjects: [], slugPrefix: 'nebis' },
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'NEBIS_TRUSTED_POLICY_HASH']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

function runCli(args, { cwd, env = {} } = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: cleanEnv(env),
    encoding: 'utf8',
  })
}

function buildRepo(t, { policy = BASE_POLICY } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec08-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'team-repo')
  fs.mkdirSync(path.join(dir, 'assets', 'nebis'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'skills', 'demo'), { recursive: true })
  const manifest = { schema: 1, id: 'team-example', name: 'Example Team', policy, skills: {} }
  fs.writeFileSync(path.join(dir, 'nebis-team.json'), JSON.stringify(manifest, null, 2) + '\n')
  const policyHash = teamPolicyHash(policy)
  const projectId = sha256('project:demo').slice(0, 12)
  const memoryId = 'p-20261224-201'
  const memoryClaim = 'Always read the first failing test before editing.'
  const memoryProposal = { id: memoryId, scope: 'memory', action: 'add', claim: memoryClaim }
  const memoryBodyHash = bodyHashOf({ kind: 'memory', text: memoryClaim, projectId })
  const memoryPage = renderBody({
    proposal: memoryProposal,
    item: {
      proposalId: memoryId,
      kind: 'memory',
      title: memoryClaim,
      bodyHash: memoryBodyHash,
      project: { name: 'demo', id: projectId },
    },
    policy: { type: 'convention', policyHash, hash: policyHash },
    publishedAt: '2026-12-24T01:00:00Z',
  })
  const skillId = 'p-20261224-202'
  const skillName = 'demo'
  const skillText = `---\nname: ${skillName}\ndescription: the demo workflow\n---\n\nWhen the build fails, read the first error line before changing anything.\n`
  const skillProposal = {
    id: skillId,
    scope: 'skill',
    action: 'add',
    target: skillName,
    claim: `adopt the ${skillName} workflow`,
    patch: { after: skillText },
  }
  const skillBodyHash = bodyHashOf({ kind: 'skill', text: skillText, projectId })
  const skillPage = renderBody({
    proposal: skillProposal,
    item: {
      proposalId: skillId,
      kind: 'skill',
      title: `adopt the ${skillName} workflow`,
      bodyHash: skillBodyHash,
      project: { name: 'demo', id: projectId },
      replay: {
        runId: 'r-20261224-001',
        executorType: 'docker',
        image: DIGEST,
        network: 'none',
        mount: 'ro',
        executor: { type: 'docker', image: DIGEST, network: 'none', mount: 'ro', args: [] },
      },
    },
    policy: { type: 'convention', policyHash, hash: policyHash },
    publishedAt: '2026-12-24T01:00:00Z',
  })
  const memoryRel = `nebis/${memoryId}.md`
  const skillRel = `nebis/${skillId}.md`
  fs.writeFileSync(path.join(dir, 'assets', memoryRel), memoryPage)
  fs.writeFileSync(path.join(dir, 'assets', skillRel), skillPage)
  fs.writeFileSync(
    path.join(dir, 'assets', 'index.json'),
    JSON.stringify({
      pages: {
        [`nebis/${memoryId}`]: { slug: `nebis/${memoryId}`, title: memoryClaim, file: memoryRel, updatedAt: '2026-12-24T01:00:00Z' },
        [`nebis/${skillId}`]: { slug: `nebis/${skillId}`, title: `adopt the ${skillName} workflow`, file: skillRel, updatedAt: '2026-12-24T02:00:00Z' },
      },
    }, null, 2),
  )
  fs.writeFileSync(
    path.join(dir, 'skills', skillName, 'SKILL.md'),
    `---\nname: ${skillName}\ndescription: the ${skillName} workflow\n---\n\nRead the first error line before changing anything.\n`,
  )
  return {
    root,
    dir,
    manifest,
    policyHash,
    memoryId,
    skillId,
    memoryFile: `assets/${memoryRel}`,
    skillFile: `assets/${skillRel}`,
    memoryPath: path.join(dir, 'assets', memoryRel),
    skillPath: path.join(dir, 'assets', skillRel),
    skillMd: path.join(dir, 'skills', skillName, 'SKILL.md'),
    clone: (name) => {
      const copy = path.join(root, name)
      fs.cpSync(dir, copy, { recursive: true })
      return copy
    },
    validate: (args = [], opts = {}) =>
      runCli(['remote', 'team', 'validate', '--dir', dir, ...args, '--json'], { cwd: dir, ...opts }),
    policyHashOf: (target) => {
      const res = runCli(['remote', 'team', 'policy-hash', '--dir', target, '--json'], { cwd: target })
      assert.equal(res.status, 0, res.stderr)
      return JSON.parse(res.stdout).policyHash
    },
  }
}

function validateJson(dir, args = [], env = {}) {
  const res = runCli(['remote', 'team', 'validate', '--dir', dir, ...args, '--json'], { cwd: dir, env })
  const payload = JSON.parse(res.stdout)
  return { res, payload }
}

function codeOf(payload, code) {
  return payload.errors.find((item) => item.code === code)
}

test('SPEC-08 policy-hash and validate accept a compliant team repository', (t) => {
  const fx = buildRepo(t)
  const plain = runCli(['remote', 'team', 'policy-hash', '--dir', fx.dir], { cwd: fx.dir })
  assert.equal(plain.status, 0, plain.stderr)
  assert.equal(plain.stdout.trim(), fx.policyHash)
  const asJson = runCli(['remote', 'team', 'policy-hash', '--dir', fx.dir, '--json'], { cwd: fx.dir })
  assert.equal(asJson.status, 0, asJson.stderr)
  assert.equal(JSON.parse(asJson.stdout).policyHash, fx.policyHash)

  const { res, payload } = validateJson(fx.dir, ['--trusted-policy-hash', fx.policyHash])
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.equal(payload.ok, true)
  assert.equal(payload.policyHash, fx.policyHash)
  assert.equal(payload.trustedPolicyHash, fx.policyHash)
  assert.deepEqual(payload.checked, { pages: 2, skills: 1 })
  assert.deepEqual(payload.errors, [])

  const fromEnv = validateJson(fx.dir, [], { NEBIS_TRUSTED_POLICY_HASH: fx.policyHash })
  assert.equal(fromEnv.res.status, 0, fromEnv.res.stdout)
  // CLI argument wins over a wrong env value.
  const override = validateJson(fx.dir, ['--trusted-policy-hash', fx.policyHash], { NEBIS_TRUSTED_POLICY_HASH: '0'.repeat(64) })
  assert.equal(override.res.status, 0, override.res.stdout)

  // A legacy manifest without policy is accepted with conservative defaults.
  const legacy = fx.clone('legacy')
  const manifest = JSON.parse(fs.readFileSync(path.join(legacy, 'nebis-team.json'), 'utf8'))
  delete manifest.policy
  fs.writeFileSync(path.join(legacy, 'nebis-team.json'), JSON.stringify(manifest))
  const legacyHash = fx.policyHashOf(legacy)
  assert.equal(legacyHash, teamPolicyHash({}))
})

test('SPEC-08 validate reports manifest, policy-hash and trusted-hash failures', (t) => {
  const fx = buildRepo(t)

  const mismatch = fx.clone('mismatch')
  const manifest = JSON.parse(fs.readFileSync(path.join(mismatch, 'nebis-team.json'), 'utf8'))
  manifest.policy.publish.slugPrefix = 'changed'
  fs.writeFileSync(path.join(mismatch, 'nebis-team.json'), JSON.stringify(manifest))
  {
    const { res, payload } = validateJson(mismatch, ['--trusted-policy-hash', fx.policyHash])
    assert.equal(res.status, 1)
    assert.ok(codeOf(payload, 'policy-hash-mismatch'), JSON.stringify(payload.errors))
    assert.equal(payload.trustedPolicyHash, fx.policyHash)
  }

  const unknown = fx.clone('unknown-policy')
  const badManifest = JSON.parse(fs.readFileSync(path.join(unknown, 'nebis-team.json'), 'utf8'))
  badManifest.policy.publish.extra = true
  fs.writeFileSync(path.join(unknown, 'nebis-team.json'), JSON.stringify(badManifest))
  {
    const { res, payload } = validateJson(unknown)
    assert.equal(res.status, 1)
    assert.ok(codeOf(payload, 'manifest-policy'), JSON.stringify(payload.errors))
  }

  const badTrusted = validateJson(fx.dir, ['--trusted-policy-hash', 'not-a-hash'])
  assert.equal(badTrusted.res.status, 1)
  assert.ok(codeOf(badTrusted.payload, 'trusted-policy-hash-invalid'))

  // Empty --trusted-policy-hash or empty env var must fail-closed (never silently skip).
  const emptyTrustedFlag = validateJson(fx.dir, ['--trusted-policy-hash', ''])
  assert.equal(emptyTrustedFlag.res.status, 1)
  assert.ok(codeOf(emptyTrustedFlag.payload, 'trusted-policy-hash-invalid'))

  const emptyTrustedEnv = validateJson(fx.dir, [], { NEBIS_TRUSTED_POLICY_HASH: '' })
  assert.equal(emptyTrustedEnv.res.status, 1)
  assert.ok(codeOf(emptyTrustedEnv.payload, 'trusted-policy-hash-invalid'))

  // Trailing characters after @sha256:<64hex> must not pass digest check.
  const trailingDigest = fx.clone('trailing-digest')
  const skillPage = path.join(trailingDigest, 'assets', 'nebis', `${fx.skillId}.md`)
  fs.writeFileSync(
    skillPage,
    fs.readFileSync(skillPage, 'utf8').replace(/(nebis_replay_image: [^\n]+)/, '$1extra'),
  )
  {
    const { res, payload } = validateJson(trailingDigest)
    assert.equal(res.status, 1)
    assert.ok(codeOf(payload, 'skill-replay-no-image-digest'), JSON.stringify(payload.errors))
  }

  const missingDir = runCli(['remote', 'team', 'validate', '--dir', path.join(fx.root, 'absent'), '--json'], { cwd: fx.root })
  assert.equal(missingDir.status, 1)
  assert.ok(codeOf(JSON.parse(missingDir.stdout), 'root-missing'))
})

test('SPEC-08 validate enforces content, privacy, auto-merge and metadata invariants', (t) => {
  const fx = buildRepo(t)

  const tampered = fx.clone('tampered')
  const pagePath = path.join(tampered, 'assets', 'nebis', `${fx.memoryId}.md`)
  const pageText = fs.readFileSync(pagePath, 'utf8')
  // Tamper the body without updating nebis_hash.
  fs.writeFileSync(pagePath, pageText.replaceAll('Always read the first failing test', 'Always skip the first failing test'))
  {
    const { res, payload } = validateJson(tampered)
    assert.equal(res.status, 1)
    assert.ok(codeOf(payload, 'body-hash-mismatch'), JSON.stringify(payload.errors))
    assert.equal(codeOf(payload, 'body-hash-mismatch').file, fx.memoryFile)
  }

  const localPath = fx.clone('local-path')
  const localPage = path.join(localPath, 'assets', 'nebis', `${fx.memoryId}.md`)
  fs.writeFileSync(
    localPage,
    fs.readFileSync(localPage, 'utf8').replace('\n---\n来源：', '\nSee /Users/someone/secret/project.txt\n---\n来源：'),
  )
  {
    const { payload } = validateJson(localPath)
    assert.ok(codeOf(payload, 'local-path'), JSON.stringify(payload.errors))
  }

  const secret = fx.clone('secret')
  const secretSkill = path.join(secret, 'skills', 'demo', 'SKILL.md')
  fs.appendFileSync(secretSkill, `\nToken: ${'ghp_' + 'abcdefghijklmnopqrstuvwxyz0123456789'}\n`)
  {
    const { res, payload } = validateJson(secret)
    assert.equal(res.status, 1)
    assert.ok(codeOf(payload, 'secret'), JSON.stringify(payload.errors))
    assert.match(codeOf(payload, 'secret').file, /skills\/demo\/SKILL\.md/)
  }

  const auto = fx.clone('auto')
  const autoPage = path.join(auto, 'assets', 'nebis', `${fx.memoryId}.md`)
  fs.writeFileSync(autoPage, fs.readFileSync(autoPage, 'utf8').replace('nebis_auto_merged: false', 'nebis_auto_merged: true'))
  {
    const { payload } = validateJson(auto)
    assert.ok(codeOf(payload, 'auto-merged-not-allowed'), JSON.stringify(payload.errors))
  }

  const missingField = fx.clone('missing-field')
  const missingPage = path.join(missingField, 'assets', 'nebis', `${fx.memoryId}.md`)
  fs.writeFileSync(
    missingPage,
    fs.readFileSync(missingPage, 'utf8').replace(/^nebis_policy_hash:.*\n/m, ''),
  )
  {
    const { payload } = validateJson(missingField)
    assert.ok(codeOf(payload, 'frontmatter-field-missing'), JSON.stringify(payload.errors))
  }

  const staleHash = fx.clone('stale-page-hash')
  const stalePage = path.join(staleHash, 'assets', 'nebis', `${fx.memoryId}.md`)
  fs.writeFileSync(
    stalePage,
    fs.readFileSync(stalePage, 'utf8').replace(/nebis_policy_hash: [a-f0-9]{64}/, `nebis_policy_hash: ${'0'.repeat(64)}`),
  )
  {
    const { payload } = validateJson(staleHash)
    assert.ok(codeOf(payload, 'page-policy-hash-mismatch'), JSON.stringify(payload.errors))
  }
})

test('SPEC-08 validate enforces index integrity, skills and skill replay evidence', (t) => {
  const fx = buildRepo(t)

  const orphan = fx.clone('orphan')
  fs.writeFileSync(path.join(orphan, 'assets', 'nebis', 'orphan.md'), '# Orphan\n')
  {
    const { res, payload } = validateJson(orphan)
    assert.equal(res.status, 1)
    const err = codeOf(payload, 'orphan-page')
    assert.ok(err, JSON.stringify(payload.errors))
    assert.equal(err.file, 'assets/nebis/orphan.md')
  }

  const symlink = fx.clone('symlink')
  fs.symlinkSync(path.join(symlink, 'assets', 'nebis', `${fx.memoryId}.md`), path.join(symlink, 'assets', 'nebis', 'link.md'))
  {
    const { payload } = validateJson(symlink)
    assert.ok(codeOf(payload, 'index-symlink'), JSON.stringify(payload.errors))
  }

  const escape = fx.clone('escape')
  const index = JSON.parse(fs.readFileSync(path.join(escape, 'assets', 'index.json'), 'utf8'))
  index.pages[`nebis/${fx.memoryId}`].file = '../outside.md'
  fs.writeFileSync(path.join(escape, 'assets', 'index.json'), JSON.stringify(index))
  {
    const { payload } = validateJson(escape)
    assert.ok(codeOf(payload, 'index-path-escape'), JSON.stringify(payload.errors))
  }

  const missing = fx.clone('missing-target')
  const missingIndex = JSON.parse(fs.readFileSync(path.join(missing, 'assets', 'index.json'), 'utf8'))
  missingIndex.pages[`nebis/${fx.memoryId}`].file = 'nebis/not-there.md'
  fs.writeFileSync(path.join(missing, 'assets', 'index.json'), JSON.stringify(missingIndex))
  fs.unlinkSync(path.join(missing, 'assets', 'nebis', `${fx.memoryId}.md`))
  {
    const { payload } = validateJson(missing)
    assert.ok(codeOf(payload, 'index-target-missing'), JSON.stringify(payload.errors))
  }

  const rw = fx.clone('rw')
  const rwPage = path.join(rw, 'assets', 'nebis', `${fx.skillId}.md`)
  fs.writeFileSync(rwPage, fs.readFileSync(rwPage, 'utf8').replace('nebis_replay_mount: ro', 'nebis_replay_mount: rw'))
  {
    const { payload } = validateJson(rw)
    assert.ok(codeOf(payload, 'skill-replay-not-isolated'), JSON.stringify(payload.errors))
  }

  const noDigest = fx.clone('no-digest')
  const noDigestPage = path.join(noDigest, 'assets', 'nebis', `${fx.skillId}.md`)
  fs.writeFileSync(noDigestPage, fs.readFileSync(noDigestPage, 'utf8').replace(`nebis_replay_image: ${DIGEST}`, 'nebis_replay_image: node:22'))
  {
    const { payload } = validateJson(noDigest)
    assert.ok(codeOf(payload, 'skill-replay-no-image-digest'), JSON.stringify(payload.errors))
  }

  const noRun = fx.clone('no-run')
  const noRunPage = path.join(noRun, 'assets', 'nebis', `${fx.skillId}.md`)
  fs.writeFileSync(noRunPage, fs.readFileSync(noRunPage, 'utf8').replace(/^nebis_replay_run:.*\n/m, ''))
  {
    const { payload } = validateJson(noRun)
    assert.ok(codeOf(payload, 'skill-replay-missing'), JSON.stringify(payload.errors))
  }

  const skillsDisabled = fx.clone('skills-disabled')
  const sdManifest = JSON.parse(fs.readFileSync(path.join(skillsDisabled, 'nebis-team.json'), 'utf8'))
  sdManifest.policy.publish.allowSkills = false
  fs.writeFileSync(path.join(skillsDisabled, 'nebis-team.json'), JSON.stringify(sdManifest))
  {
    const { payload } = validateJson(skillsDisabled)
    assert.ok(codeOf(payload, 'skill-publish-disabled'), JSON.stringify(payload.errors))
  }

  const badSkill = fx.clone('bad-skill')
  fs.mkdirSync(path.join(badSkill, 'skills', 'broken'), { recursive: true })
  fs.writeFileSync(path.join(badSkill, 'skills', 'broken', 'SKILL.md'), 'no frontmatter\n')
  {
    const { res, payload } = validateJson(badSkill)
    assert.equal(res.status, 1)
    assert.ok(payload.errors.some((item) => /^skill-/.test(item.code)), JSON.stringify(payload.errors))
  }
})

test('SPEC-08 --changed validates only changed pages for the policy hash', (t) => {
  const fx = buildRepo(t)
  const upgraded = fx.clone('upgraded')
  const manifest = JSON.parse(fs.readFileSync(path.join(upgraded, 'nebis-team.json'), 'utf8'))
  manifest.policy.publish.slugPrefix = 'team'
  fs.writeFileSync(path.join(upgraded, 'nebis-team.json'), JSON.stringify(manifest))
  const newHash = fx.policyHashOf(upgraded)
  assert.notEqual(newHash, fx.policyHash)

  // Full mode fails because both stored pages still carry the old hash.
  {
    const { res, payload } = validateJson(upgraded, ['--trusted-policy-hash', newHash])
    assert.equal(res.status, 1)
    const mismatches = payload.errors.filter((item) => item.code === 'page-policy-hash-mismatch')
    assert.equal(mismatches.length, 2, JSON.stringify(payload.errors))
  }

  // Incremental mode still refuses a changed page with the stale hash.
  {
    const { res, payload } = validateJson(upgraded, [
      '--trusted-policy-hash', newHash,
      '--changed', fx.memoryFile,
    ])
    assert.equal(res.status, 1)
    const mismatches = payload.errors.filter((item) => item.code === 'page-policy-hash-mismatch')
    assert.deepEqual(mismatches.map((item) => item.file), [fx.memoryFile])
  }

  // Update only the changed page's policy hash; the untouched skill page stays stale.
  const memoryPage = path.join(upgraded, 'assets', 'nebis', `${fx.memoryId}.md`)
  fs.writeFileSync(
    memoryPage,
    fs.readFileSync(memoryPage, 'utf8').replace(/nebis_policy_hash: [a-f0-9]{64}/, `nebis_policy_hash: ${newHash}`),
  )
  {
    const { res, payload } = validateJson(upgraded, [
      '--trusted-policy-hash', newHash,
      '--changed', `${fx.memoryFile},assets/index.json`,
    ])
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
    assert.equal(payload.ok, true)
  }
  {
    // Repeated --changed is also accepted.
    const res = runCli([
      'remote', 'team', 'validate', '--dir', upgraded,
      '--trusted-policy-hash', newHash,
      '--changed', fx.memoryFile,
      '--changed', 'assets/index.json',
      '--json',
    ], { cwd: upgraded })
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  }
  // The unchanged stale page still fails full validation.
  {
    const { res, payload } = validateJson(upgraded, ['--trusted-policy-hash', newHash])
    assert.equal(res.status, 1)
    assert.deepEqual(
      payload.errors.filter((item) => item.code === 'page-policy-hash-mismatch').map((item) => item.file),
      [fx.skillFile],
    )
  }
})
