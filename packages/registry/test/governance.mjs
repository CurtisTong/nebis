import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const bin = fileURLToPath(new URL('../bin/nebis-registry.mjs', import.meta.url))
const release = ['--from', 'a,b', '--out', 'team', '--id', 'team', '--name', 'Team', '--version-string', 'fixed']
const review = ['--review', 'review.json']
const verify = ['verify', '--out', 'team']
const feedback = ['feedback', '--out', 'team', '--from']

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-governance-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = (name) => path.join(root, name)
  const env = { ...process.env, HOME: file('home'), USERPROFILE: file('home') }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  fs.mkdirSync(env.HOME)
  function run(args, code = 0) {
    const result = spawnSync(process.execPath, [bin, ...args, '--json'], { cwd: root, encoding: 'utf8', env })
    assert.equal(result.status, code, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`)
    return JSON.parse(result.stdout)
  }
  const save = (name, data) => fs.writeFileSync(file(name), JSON.stringify(data))
  function skill(name, body = 'original', stores = ['a', 'b']) {
    for (const store of stores) {
      const dir = file(`${store}/skills/${name}`)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: demo\n---\n${body}\n`)
    }
  }
  skill('shared')
  return { run, save, file, skill }
}

test('审批绑定完整发布，拒绝、缺失、过时或冲突时不改原目录', (t) => {
  const { run, save, file, skill } = fixture(t)
  const write = ['publish', ...release, ...review, '--write']
  const plan = run(['plan', ...release])
  const { digest } = plan.manifest
  assert.match(digest, /^[a-f0-9]{64}$/)
  const decision = { schema: 1, digest, reviewer: 'ops', decision: 'approved', reason: 'checked' }
  run(write, 3)
  fs.writeFileSync(file('review.json'), '{')
  run(write, 3)
  save('review.json', { ...decision, decision: 'rejected' })
  assert.match(run(write, 3).error, /rejected/)
  save('review.json', { ...decision, digest: digest.slice(0, 12) })
  run(write, 3)
  save('review.json', decision)
  assert.equal(run(['publish', ...release, ...review]).dryRun, true)
  assert.equal(fs.existsSync(file('team')), false)
  const first = run(write)
  assert.equal(first.manifest.digest, digest)
  assert.equal(first.review.reviewer, 'ops')
  assert.deepEqual(run(write).changes, [])
  const manifest = file('team/nebis-team.json')
  const before = fs.readFileSync(manifest)
  const body = file('team/skills/shared/SKILL.md')
  const original = fs.readFileSync(body)
  assert.equal(first.manifest.skills.shared.sha256, createHash('sha256').update(original).digest('hex'))
  skill('shared', 'changed')
  assert.match(run(write, 3).error, /digest/)
  run([...write, '--allow', 'shared'], 3)
  skill('shared', 'conflict', ['a'])
  assert.equal(run(write, 5).conflicts.length, 1)
  assert.deepEqual(fs.readFileSync(manifest), before)
  assert.deepEqual(fs.readFileSync(body), original)
})

test('默认发布兼容旧清单，核验检查实际字节、额外技能、版本标签和外部摘要', (t) => {
  const { run, save, file } = fixture(t)
  const publish = ['publish', ...release, '--write']
  const { manifest } = run(publish)
  assert.equal(run([...verify, '--expect', manifest.digest]).ok, true)
  run([...verify, '--expect', '0'.repeat(64)], 3)
  const body = file('team/skills/shared/SKILL.md')
  fs.appendFileSync(body, 'edit')
  run(verify, 3)
  run(['receipt', '--out', 'team', '--consumer', 'web'], 3)
  fs.unlinkSync(body)
  run(verify, 3)
  run(publish)
  fs.mkdirSync(file('team/skills/extra'))
  run(verify, 3)
  run(publish)
  save('team/nebis-team.json', { ...manifest, version: 'renamed' })
  run(verify, 3)
  delete manifest.digest
  delete manifest.skills.shared.sha256
  save('team/nebis-team.json', manifest)
  run(verify, 3)
  run(publish)
  assert.equal(run(verify).ok, true)
})

test('审批不能覆盖治理变化，损坏的原清单不能当作首次发布', (t) => {
  const { run, save, file } = fixture(t)
  const publish = ['publish', ...release, '--write']
  const { manifest } = run(publish)
  save('review.json', { schema: 1, digest: manifest.digest, reviewer: 'ops', decision: 'approved' })
  manifest.skills.shared = { status: 'deprecated', reason: 'replace' }
  save('team/nebis-team.json', manifest)
  assert.match(run([...publish, ...review], 3).error, /digest/)
  const damaged = file('team/nebis-team.json')
  fs.writeFileSync(damaged, '{')
  run(publish, 3)
  assert.equal(fs.readFileSync(damaged, 'utf8'), '{')
})

test('拒绝无效字节：有读取问题时发布不应用，核验和发布都禁止通过技能目录链接访问外部文件', (t) => {
  const { run, file } = fixture(t)
  const publish = ['publish', ...release, '--write']
  run(publish)
  const manifestBefore = fs.readFileSync(file('team/nebis-team.json'), 'utf8')
  const bodyBefore = fs.readFileSync(file('team/skills/shared/SKILL.md'), 'utf8')
  const originalA = fs.readFileSync(file('a/skills/shared/SKILL.md'))
  fs.appendFileSync(file('a/skills/shared/SKILL.md'), Buffer.from([0xff]))
  const plan = run(['plan', ...release])
  assert.match(plan.problems[0].detail, /UTF-8/)
  assert.equal(plan.publish.length, 0)
  // A read error is not "the skill was withdrawn": applying this plan would
  // delete the published copy. The whole write is refused, even with --allow.
  const blocked = run([...publish, '--allow', 'shared'], 5)
  assert.equal(blocked.dryRun, true)
  assert.equal(fs.readFileSync(file('team/nebis-team.json'), 'utf8'), manifestBefore)
  assert.equal(fs.readFileSync(file('team/skills/shared/SKILL.md'), 'utf8'), bodyBefore)
  fs.writeFileSync(file('a/skills/shared/SKILL.md'), originalA)
  const body = file('team/skills/shared/SKILL.md')
  fs.appendFileSync(body, Buffer.from([0xff]))
  run(verify, 3)
  const external = file('outside')
  fs.renameSync(file('team/skills'), external)
  fs.symlinkSync(external, file('team/skills'), 'junction')
  run(verify, 3)
  run(publish, 3)
  assert.equal(fs.readFileSync(file('outside/shared/SKILL.md')).at(-1), 0xff)
})

test('收据按消费者去重，旧版本列出撤销、弃用、移除与正文变化', (t) => {
  const { run, save, file, skill } = fixture(t)
  for (const name of ['retired', 'legacy', 'gone']) skill(name)
  const publish = ['publish', ...release, '--write']
  const { manifest } = run(publish)
  const receipt = (consumer) => run(['receipt', '--out', 'team', '--consumer', consumer])
  const old = receipt('web')
  assert.equal(JSON.stringify(old).includes('original'), false)
  assert.equal(JSON.stringify(old).includes('/skills/'), false)
  assert.equal(JSON.stringify(old).includes('registry-governance-'), false)
  save('web.json', old)
  manifest.skills.retired = { status: 'revoked', reason: 'wrong' }
  manifest.skills.legacy = { status: 'deprecated', reason: 'replace', since: '2026-01-01' }
  save('team/nebis-team.json', manifest)
  skill('shared', 'changed')
  const next = run([...publish, '--deny', 'gone']).manifest
  assert.notEqual(next.digest, manifest.digest)
  assert.equal(next.version, manifest.version)
  assert.equal(next.skills.legacy.reason, 'replace')
  assert.equal(next.skills.legacy.since, '2026-01-01')
  assert.equal(fs.existsSync(file('team/skills/retired')), false)
  assert.deepEqual(run(verify).notices.map((n) => n.status), ['deprecated', 'revoked'])
  save('api.json', receipt('api'))
  const report = run([...feedback, 'api.json,web.json,web.json'])
  assert.equal(report.current, 1)
  assert.equal(report.outdated, 1)
  const web = report.consumers.find((item) => item.consumer === 'web')
  assert.deepEqual(web.notices.map((n) => n.status), ['removed', 'deprecated', 'revoked', 'changed'])
  assert.equal(web.notices.find((n) => n.status === 'revoked').reason, 'wrong')
  save('other.json', { ...old, id: 'other' })
  run([...feedback, 'other.json'], 3)
  save('invalid.json', { ...old, skills: {} })
  run([...feedback, 'invalid.json'], 3)
  save('web2.json', receipt('web'))
  run([...feedback, 'web.json,web2.json'], 3)
})


test('SPEC-13: owner metadata is validated/preserved and status/feedback aggregate skill consumers', (t) => {
  const { run, save, file, skill } = fixture(t)
  for (const name of ['second']) skill(name)
  const publish = ['publish', ...release, '--write']
  run(['publish', ...release, '--write', '--owner', 'shared=platform-eng'])
  let manifest = JSON.parse(fs.readFileSync(file('team/nebis-team.json'), 'utf8'))
  assert.equal(manifest.skills.shared.owner, 'platform-eng')
  // Republish without --owner preserves the existing owner.
  run(['publish', ...release, '--write'])
  manifest = JSON.parse(fs.readFileSync(file('team/nebis-team.json'), 'utf8'))
  assert.equal(manifest.skills.shared.owner, 'platform-eng')
  // Invalid shape or unknown skill fails with usage exit 2.
  const raw = (args) => spawnSync(process.execPath, [bin, ...args], { cwd: path.dirname(file('x')), encoding: 'utf8' })
  for (const bad of [['shared=bad owner'], ['ghost=platform-eng']]) {
    const rejected = raw(['plan', ...release, '--owner', ...bad, '--json'])
    assert.equal(rejected.status, 2, rejected.stderr)
  }

  const oldWeb = run(['receipt', '--out', 'team', '--consumer', 'web'])
  save('web-old.json', oldWeb)
  skill('shared', 'changed body')
  run(publish)
  const newApi = run(['receipt', '--out', 'team', '--consumer', 'api'])
  save('api-new.json', newApi)
  // A deprecated skill never counts as up to date.
  const report = run(['feedback', '--out', 'team', '--from', 'api-new.json,web-old.json'])
  assert.deepEqual(report.skillConsumers.shared, { total: 2, upToDate: 1, outdated: ['web'] })
  const status = run(['status', '--out', 'team', '--json', '--from', 'api-new.json,web-old.json'])
  assert.equal(status.skills.shared.owner, 'platform-eng')
  assert.deepEqual(status.skills.shared.consumers, { total: 2, upToDate: 1, outdated: ['web'] })
  assert.ok('schema' in status && 'provenance' in status && 'sources' in status)
  const bare = run(['status', '--out', 'team', '--json'])
  assert.equal('consumers' in bare.skills.shared, false)
  assert.equal(bare.skills.shared.owner, 'platform-eng')
  // owner changes are part of release metadata/digest
  run(['publish', ...release, '--write', '--owner', 'shared=ops-team'])
  const ownerManifest = JSON.parse(fs.readFileSync(file('team/nebis-team.json'), 'utf8'))
  assert.notEqual(ownerManifest.digest, manifest.digest)
})

test('SPEC-13: status --json without --from never echoes consumers written into the manifest', (t) => {
  const { run, file } = fixture(t)
  run(['publish', ...release, '--write'])
  const manifestFile = file('team/nebis-team.json')
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  // Forged metadata: no receipt exists to support these counts.
  manifest.skills.shared.consumers = { total: 9, upToDate: 9, outdated: [] }
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n')

  const bare = run(['status', '--out', 'team'])
  assert.equal('consumers' in bare.skills.shared, false)
})
