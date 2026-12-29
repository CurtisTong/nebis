import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createShortcuts } from '../../dsh/dist/shortcuts.js'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-corrections-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'repo')
  const home = path.join(root, 'home')
  fs.mkdirSync(cwd)
  fs.mkdirSync(home)
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  function run(args, value) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args, '--scope', 'project', ...(args[0] === 'hook' ? [] : ['--json'])],
      { cwd, env, encoding: 'utf8', input: JSON.stringify(value ?? {}) })
    return { ok: status === 0, code: status, value: JSON.parse(stdout || '{}'), error: stderr || stdout }
  }
  assert(run(['init']).ok)
  function record(session, ref = 'explicit#0123456789abcdef') {
    const result = run(['record', '--tool', 'deepseek-harness', '--source', 'plugin'], { session, turn_id: 1,
      signals: ref ? [{ type: 'S2', name: 'user_correction', count: 1, categories: { explicit: 1 }, refs: [ref] }] : [] })
    assert(result.ok, result.error)
  }
  const panel = createShortcuts({ scope: 'project', run })
  record('private-a')
  record('private-b')
  assert.equal(run(['today']).value.actions.find((r) => r.action === 'review-corrections').count, 1)
  const data = run(['corrections'])
  assert(data.ok, data.error)
  assert.doesNotMatch(JSON.stringify(data.value), /private-[ab]|0123456789abcdef/)
  const candidate = data.value.candidates[0]
  assert.equal(candidate.itemId, `correction:project:${candidate.id}`)
  assert.equal(candidate.feedbackKind, 'correction')
  assert.deepEqual(candidate.review, {
    action: 'review-correction',
    command: 'nebis corrections review --scope project --json',
    trace: 'nebis corrections --scope project',
  })
  assert.deepEqual(data.value.ignoredItems, [])
  const choice = { id: data.value.candidates[0].id, action: 'accept', sameScope: true,
    object: '生产配置', constraint: '禁止覆盖', text: '保留已有配置文件', solution: 'rule' }
  return { panel, choice, candidate, record, run, store: path.join(cwd, '.nebis') }
}

test('仅在核对对象和约束后生成待审提案，预览不可重放，后续适用性需确认', async (t) => {
  const { panel, choice, candidate, run, store, record } = fixture(t)
  const pending = () => fs.readdirSync(path.join(store, 'proposals', 'pending'))
  assert(!(await panel.correctionPreview({ ...choice, sameScope: false })).ok)
  const preview = await panel.correctionPreview(choice)
  assert(preview.ok, preview.error)
  assert.deepEqual(pending(), [])
  const saved = await panel.correctionConfirm(preview.value.token)
  assert(saved.ok, saved.error)
  assert.match(saved.value.proposalId, /^p-/)
  assert.deepEqual(pending(), [`${saved.value.proposalId}.json`])
  const proposal = JSON.parse(fs.readFileSync(path.join(store, 'proposals', 'pending', `${saved.value.proposalId}.json`), 'utf8'))
  assert.deepEqual(proposal.feedback, { kind: 'correction', candidateId: choice.id, fingerprints: candidate.fingerprints })
  assert(!(await panel.correctionConfirm(preview.value.token)).ok)
  assert(!(await panel.correctionPreview(choice)).ok)
  assert(!run(['today']).value.actions.some((r) => r.action === 'review-corrections'))
  const before = run(['corrections']).value.rules[0]
  assert.equal(before.knowledgeId, null)
  assert.equal(before.followup.summary.known, 0)
  assert.equal(before.itemId, `correction:project:${choice.id}`)
  assert.equal(before.feedbackKind, 'correction')
  assert.equal(before.review.command, `nebis proposal show ${saved.value.proposalId} --scope project`)
  assert.equal(before.review.trace, `nebis trace ${saved.value.proposalId} --scope project`)
  assert.equal(before.review.recurrence, `nebis recurrence ${saved.value.proposalId} --scope project`)
  record('private-c')
  const after = run(['corrections']).value.rules[0].followup
  assert.equal(after.tasks.length, 1)
  assert.equal(after.tasks[0].repeated, null)
  const check = { id: choice.id, action: 'check', taskId: after.tasks[0].taskId, applicable: true, repeated: true, adopted: null }
  const next = await panel.correctionPreview(check)
  assert(next.ok, next.error)
  assert((await panel.correctionConfirm(next.value.token)).ok)
  assert.equal(run(['corrections']).value.rules[0].followup.summary.rate, 1)
  record('private-c')
  const refreshed = run(['corrections']).value.rules[0].followup
  assert.equal(refreshed.tasks[0].needsReview, true)
  assert.equal(refreshed.summary.rate, null)
})

test('提案合并不把待审期间的无匹配追溯为漏召回，保留人工复查', (t) => {
  const { choice, run } = fixture(t)
  function review(input) {
    const args = ['corrections', 'review']
    const { reviewToken } = run(args, input).value
    const result = run([...args, '--write'], { ...input, reviewToken })
    assert(result.ok, result.error)
    return result.value
  }
  const { proposalId } = review(choice)
  const follow = () => run(['corrections']).value.rules[0].followup
  assert(run(['hook', '--tool', 'deepseek-harness'], {
    session_id: 'during-review', hook_event_name: 'UserPromptSubmit', prompt: '检查生产配置文件',
  }).ok)
  const { taskId } = follow().tasks[0]
  review({ action: 'check', id: choice.id, taskId, applicable: true, repeated: false, adopted: false })
  assert.equal(follow().summary.suspectedMisses, 0)
  assert(run(['proposal', 'accept', proposalId]).ok)
  const { tasks: [task], summary } = follow()
  assert.deepEqual([task.applicable, task.repeated, task.adopted, task.needsReview], [true, false, false, false])
  assert.equal(summary.known, 1)
  assert.equal(summary.suspectedMisses, 0)
  assert.deepEqual([task.matched, task.provided, task.suspectedMiss], [null, null, false])
  assert(run(['hook', '--tool', 'deepseek-harness'], {
    session_id: 'after-merge', hook_event_name: 'UserPromptSubmit', prompt: 'inspect deployment manifest',
  }).ok)
  const after = follow().tasks.find((row) => row.taskId !== taskId)
  assert.deepEqual([after.matched, after.provided, after.reason], [false, false, 'no-match'])
})

test('证据变化使确认失效，忽略后不新增提案，损坏的本地历史拒绝覆盖', (t) => {
  const { choice, run, record, store } = fixture(t)
  const decision = { action: 'ignore', id: choice.id }
  const args = ['corrections', 'review']
  const preview = () => ({ ...decision, reviewToken: run(args, decision).value.reviewToken })
  const stale = preview()
  record('private-c')
  assert.equal(run([...args, '--write'], stale).code, 3)
  const latest = preview()
  assert.equal(run([...args, '--write'], { ...choice, reviewToken: latest.reviewToken }).code, 3)
  assert(run([...args, '--write'], latest).ok)
  assert.equal(run(['corrections']).value.ignored, 1)
  const ignored = run(['corrections']).value.ignoredItems
  assert.equal(ignored.length, 1)
  assert.equal(ignored[0].id, choice.id)
  assert.equal(ignored[0].itemId, `rejection:project:ignore:${choice.id}`)
  assert.equal(ignored[0].feedbackKind, 'rejection')
  assert.equal(ignored[0].review.action, 'review-rejection')
  assert.deepEqual(fs.readdirSync(path.join(store, 'proposals', 'pending')), [])
  const dir = path.join(store, 'stats')
  const file = path.join(dir, fs.readdirSync(dir).find((name) => name.startsWith('corrections-')))
  fs.writeFileSync(file, '{}')
  assert.equal(run([...args, '--write'], latest).code, 3)
  assert.equal(fs.readFileSync(file, 'utf8'), '{}')
})
