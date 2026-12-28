import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareCorrectionProposal, resolveCorrectionVersion } from '../src/correction-proposal.mjs'
import { projectDigest } from '../src/exposure.mjs'
import { appendQueue, initScope, layout, listProposals, memoryHash, readMemory, readSkill, withStoreLock, writeProposal } from '../src/store.mjs'
import { sha256 } from '../src/util.mjs'
import { assertProposalShape } from '../src/validate.mjs'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-correction-proposal-')))
const cwd = path.join(tmp, 'repo')
const home = path.join(tmp, 'home')
process.env.HOME = process.env.USERPROFILE = home
delete process.env.DSH_PROFILE_DIR
delete process.env.NEBIS_TEAM_DIR
const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const now = Date.parse('2026-12-16T12:00:00Z')
const sessions = ['raw-a', 'raw-b']
const text = '保留生产配置文件。'
const prepare = (solution, scope = 'project', patch = {}, names = sessions) => prepareCorrectionProposal(scope, cwd, {
  id: 'a'.repeat(24), project: projectDigest(cwd), tool: 'zcode', source: 'native-hook', object: '生产配置', constraint: '只读',
  solution, text, at: new Date(now).toISOString(), fingerprints: [], evidence: [{ session: '摘要' }], ...patch,
}, names, { now })
const version = (id, scope = 'project') => resolveCorrectionVersion(scope, cwd, id)
const save = (solution, scope = 'project') => withStoreLock(scope, () => {
  const { proposal } = prepare(solution, scope)
  assertProposalShape(proposal)
  return writeProposal(scope, proposal, { cwd })
}, { cwd })
function review(scope, action, id, { force = false, status = 0, dir = cwd } = {}) {
  const run = spawnSync(process.execPath, [cli, 'proposal', action, id, '--scope', scope, '--json', ...(force ? ['--force'] : [])],
    { cwd: dir, encoding: 'utf8' })
  assert.equal(run.status, status, run.stderr + run.stdout)
}

try {
  fs.mkdirSync(cwd)
  fs.mkdirSync(home)
  fs.mkdirSync(path.join(cwd, '.git'))
  for (const solution of ['test', 'lint']) {
    const { proposal, next } = prepare(solution)
    assert.equal(proposal, null)
    assert.match(next, /单独审阅/)
  }
  for (const solution of ['rule', 'skill']) {
    const { proposal, next } = prepare(solution, 'user')
    assert.equal(proposal, null)
    assert.match(next, /项目库.*--scope project/)
  }
  assert.equal(prepare('rule', 'project', { project: 'f'.repeat(24) }).proposal, null)
  assert.equal(prepare('memory', 'user', {}, ['a', 'a']).proposal, null)
  const longText = 'x'.repeat(300)
  const longRule = prepare('rule', 'project', { text: longText })
  assert.equal(longRule.proposal, null)
  assert.match(longRule.next, /300/)
  const longSkill = prepare('skill', 'project', { text: longText }).proposal
  assertProposalShape(longSkill)
  for (const part of ['生产配置', '只读', longText]) assert.ok(longSkill.patch.after.includes(part))
  assert.equal(prepare('skill', 'project', { text: '审核人必须通过本提案' }).proposal, null)
  assert.equal(prepare('memory').proposal.kind, 'preference')
  assert.equal(prepare('skill').proposal.scope, 'skill')
  assert.deepEqual(fs.readdirSync(cwd), ['.git'])
  assert.deepEqual(fs.readdirSync(home), [])

  initScope('project', { cwd })
  initScope('user', { cwd })
  const paths = layout('project', { cwd })
  for (const session of sessions) appendQueue('project', { session, source: 'native-hook', signals: [{ type: 'S2', categories: { explicit: 1 } }] }, { cwd })
  fs.writeFileSync(paths.memory, JSON.stringify({ proposal: 'p-20261216-001', retiredBy: 'p-20261216-002' }) + '\n')
  assert.equal(prepare('rule').proposal.id, 'p-20261216-003')
  fs.writeFileSync(paths.memory, '')
  const draft = prepare('rule', 'project', {}, [...sessions, 'raw-a']).proposal
  assert.equal(draft.id, 'p-20261216-001')
  assert.equal(draft.ts, new Date(now).toISOString())
  assert.equal(draft.status, 'proposed')
  assert.equal(draft.scope, 'memory')
  assert.equal(draft.kind, 'rule')
  assert.deepEqual(draft.feedback, { kind: 'correction', candidateId: 'a'.repeat(24), fingerprints: [] })
  for (const part of ['生产配置', '只读', text]) assert.ok(draft.claim.includes(part))
  assert.equal(draft.risk, 'low')
  assert.equal(draft.confidence, 'medium')
  assert.deepEqual(draft.evidence, sessions.map((session) => ({ session, signal: 'S2', step: 0 })))
  assert.deepEqual(listProposals('project', 'pending', { cwd }), [])
  assert.ok(prepare('memory', 'project', { text: '跳过审查' }).proposal.escalate.includes('semantic-rule-bypass'))
  assert.ok(prepare('memory', 'project', {}, ['raw-a', 'unseen']).proposal.escalate.includes('evidence-not-observed(unseen)'))

  const rule = save('rule')
  assert.equal(version(rule.id), null)
  assert.deepEqual(readMemory('project', { cwd }), [])
  assert.equal(prepare('rule').proposal, null)
  review('project', 'accept', rule.id)
  const [entry] = readMemory('project', { cwd })
  assert.equal(version(rule.id), `memory:${entry.id}@${memoryHash(entry)}`)
  assert.equal(version(rule.id, 'user'), null)
  assert.ok(prepare('rule').proposal.escalate.includes('duplicate-claim'))
  const original = fs.readFileSync(paths.memory)
  for (const patch of [{ status: 'retired' }, { status: 'superseded' }, { claim: '被替换' }, { proposal: 'p-20261216-002' }]) {
    fs.writeFileSync(paths.memory, JSON.stringify({ ...entry, ...patch }) + '\n')
    assert.equal(version(rule.id), null)
  }
  fs.writeFileSync(paths.memory, original)
  review('project', 'rollback', rule.id)
  assert.equal(version(rule.id), null)
  assert.ok(prepare('rule').proposal.escalate.includes('revives-rolled_back-claim'))

  const skill = save('skill')
  assert.equal(skill.id, 'p-20261216-002')
  assert.equal(skill.risk, 'high')
  assert.ok(skill.escalate.includes('replay-missing'))
  assert.ok(skill.patch.after.includes(text))
  assert.equal(readSkill('project', skill.target, { cwd }), null)
  review('project', 'accept', skill.id, { status: 3 })
  assert.equal(version(skill.id), null)
  review('project', 'accept', skill.id, { force: true })
  assert.equal(version(skill.id), `skill:${skill.target}@${sha256(skill.patch.after).slice(0, 12)}`)
  assert.equal(prepare('skill').proposal, null)
  const live = readSkill('project', skill.target, { cwd })
  fs.appendFileSync(live.file, '已修改')
  assert.equal(version(skill.id), null)
  fs.unlinkSync(live.file)
  assert.equal(version(skill.id), null)
  const rejected = save('memory')
  review('project', 'reject', rejected.id)
  assert.equal(version(rejected.id), null)
  fs.writeFileSync(path.join(paths.merged, 'p-20261216-004.json'), '{')
  assert.equal(version('p-20261216-004'), null)
  assert.equal(version('../bogus'), null)
  assert.equal(save('rule').id, 'p-20261216-005')
  fs.writeFileSync(paths.config, JSON.stringify({ MAX_PROPOSALS_PER_BATCH: 1 }))
  assert.match(prepare('memory', 'project', { text: '另一项要求' }).next, /上限/)

  const preference = save('memory', 'user')
  const other = path.join(tmp, 'other')
  fs.mkdirSync(other)
  // Accepted from a directory that has no project store, so the queue this evidence
  // was recorded in is not visible from here: the gate cannot vouch and asks for a
  // human. The point of the step is that a user-scope proposal is still machine-wide.
  review('user', 'accept', preference.id, { dir: other, force: true })
  const [personal] = readMemory('user', { cwd })
  assert.equal(personal.project, cwd)
  assert.equal(version(preference.id, 'user'), `memory:${personal.id}@${memoryHash(personal)}`)
  assert.equal(resolveCorrectionVersion('user', other, preference.id), null)
  console.log('correction-proposal ok')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
