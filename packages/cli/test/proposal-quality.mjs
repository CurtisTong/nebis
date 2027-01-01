import assert from 'node:assert/strict'
import { test } from 'node:test'

import { applyMemoryHistory } from '../dist/proposal-validate.js'
import { classify, signalDumpClaim } from '../dist/risk.js'

test('signal-dump claims escalate for review instead of becoming low-risk memory', () => {
  const proposal = {
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'shell(exit 1) · shell(exit 1) · shell(exit 1)',
    confidence: 'medium',
    evidence: [{ session: 's', step: 1, signal: 'S1' }],
  }
  assert.equal(signalDumpClaim(proposal.claim), true)
  assert.equal(signalDumpClaim('shell(exit 1)'), true)
  assert.equal(signalDumpClaim('FsError(FS_PATCH_MISMATCH)'), true)
  assert.equal(signalDumpClaim('shell(exit 1)，shell(exit 1)'), true)
  assert.equal(signalDumpClaim('shell(exit 1)；FsError(FS_PATCH_MISMATCH)'), true)
  assert.equal(signalDumpClaim('shell 命令以 exit 1 失败时，先查看错误输出再判断是否重试。'), false)
  const result = classify(proposal, {}, {})
  assert.equal(result.risk, 'high')
  assert.ok(result.escalate.includes('signal-dump-claim'))
})

test('near-duplicate memory claims are escalated for reflection proposals, human add keeps governance flow', () => {
  const memory = [
    { id: 'm-existing', status: 'merged', claim: '遇到 shell 命令以 exit 1 失败时，应先查看错误输出再决定是否重试。' },
    { id: 'm-unrelated', status: 'merged', claim: 'tebis 试点发布需要先执行 git pull --rebase。' },
  ]
  const proposal = {
    scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'medium',
    claim: '当 shell 命令以 exit 1 失败时，先查看错误输出，再决定是否重试。',
    evidence: [{ session: 's', step: 1, signal: 'S1' }],
  }
  applyMemoryHistory(proposal, memory)
  assert.deepEqual(proposal.duplicates, [])
  assert.equal(proposal.nearDuplicates, undefined)
  applyMemoryHistory(proposal, memory, { nearDuplicates: true })
  assert.deepEqual(proposal.duplicates, [])
  assert.deepEqual(proposal.nearDuplicates, ['m-existing'])
  const result = classify(proposal, {}, {})
  assert.ok(result.escalate.includes('near-duplicate-claim'))
  assert.ok(!result.escalate.includes('duplicate-claim'))
})

test('near-duplicate contrast with one-sided negation is not escalated as a copy', () => {
  const memory = [
    { id: 'm-negated', status: 'merged', claim: 'Always run the full test suite before every commit.' },
  ]
  const proposal = {
    scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'medium',
    claim: 'Never run the full test suite before every commit.',
    evidence: [{ session: 's', step: 1, signal: 'S1' }],
  }
  applyMemoryHistory(proposal, memory, { nearDuplicates: true })
  assert.deepEqual(proposal.nearDuplicates, [])
  const result = classify(proposal, {}, {})
  assert.ok(!result.escalate.includes('near-duplicate-claim'))
})
