/**
 * SPEC-24 EVIDENCE-007: the local trust boundary is stated, not silently
 * "solved": queue/run files are plaintext, `record --source plugin` is a caller
 * declaration, old queue rows stay compatible, and run/ledger disagreement is
 * refused. Queue HMAC / adapter token enforcement remains a product decision.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  REPO,
  evidenceFor,
  initProject,
  ledgerRows,
  memoryProposal,
  propose,
  record,
  runReplay,
  sandbox,
  setupArtifactReplay,
  skillProposal,
  storeRoot,
} from './spec24-helpers.mjs'

test('EVIDENCE-007: record --source plugin is a caller declaration; human/native-hook are refused', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'auth-s1', source: 'plugin' })
  assert.equal(row.source, 'plugin')
  // No adapter token is required today: the store is a local plaintext boundary.
  // This is documented in known-limitations, not claimed as authenticated.
  sb.run(['record', '--source', 'human', '--json'], {
    input: JSON.stringify({ tool: 'claude-code', session: 'auth-h', outcome: 'failed', signals: [] }),
    status: 2,
  })
  sb.run(['record', '--source', 'native-hook', '--json'], {
    input: JSON.stringify({ tool: 'claude-code', session: 'auth-n', outcome: 'failed', signals: [] }),
    status: 2,
  })
  const docs = fs.readFileSync(path.join(REPO, 'docs', 'product', 'known-limitations.zh-CN.md'), 'utf8')
  assert.match(docs, /本地明文/)
  assert.match(docs, /record --source plugin/)
  assert.match(docs, /queue HMAC/)
})

test('EVIDENCE-007: old queue rows without observationId/project remain compatible', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const queueDir = path.join(storeRoot(sb), 'queue')
  fs.mkdirSync(queueDir, { recursive: true })
  const ts = '2026-12-20T00:00:00.000Z'
  fs.writeFileSync(
    path.join(queueDir, '2026-12-20.jsonl'),
    JSON.stringify({ ts, session: 'legacy-s', source: 'plugin', signals: [{ type: 'S1', name: 'build', count: 1 }] }) + '\n',
  )
  const proposed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-801',
    claim: 'Legacy queue rows still resolve by session and signal.',
    evidence: [{ session: 'legacy-s', step: 1, signal: 'S1' }],
  }))
  assert.equal(proposed.risk, 'low', JSON.stringify(proposed.escalate))
  assert.equal(proposed.evidenceStatus, 'complete')
  assert.equal(proposed.evidenceSnapshot[0].resolved, true)
  const shown = sb.json(['proposal', 'show', 'p-20261230-801'])
  assert.equal(shown.evidenceProvenance[0].observed, 1)
  assert.equal(shown.evidenceProvenance[0].tier, 'host-hook')
  assert.equal(shown.verificationStatus.level, 'structural')

  // A pre-snapshot proposal (hand-written / older kernel) is recomputed against
  // the retained queue and flagged as legacy rather than pretending it has a
  // frozen snapshot it never wrote.
  const legacyFile = path.join(storeRoot(sb), 'proposals', 'pending', 'p-20261230-803.json')
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true })
  fs.writeFileSync(legacyFile, JSON.stringify({
    id: 'p-20261230-803',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'Legacy proposal without a snapshot.',
    evidence: [{ session: 'legacy-s', step: 1, signal: 'S1' }],
    status: 'proposed',
  }))
  const legacyShown = sb.json(['proposal', 'show', 'p-20261230-803'])
  assert.equal(legacyShown.evidenceLegacy, true)
  assert.equal(legacyShown.evidenceStatus, 'complete')
  assert.equal(legacyShown.knowledgeState.evidenceLegacy, true)
  const legacyListed = sb.json(['proposal', 'list'])
  assert.equal(legacyListed.pending.find((entry) => entry.id === 'p-20261230-803').evidenceLegacy, true)
})

test('EVIDENCE-007: a run file that disagrees with the ledger is refused', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'auth-run-s1' })
  const fixture = setupArtifactReplay(sb, { target: 'auth-skill', taskId: 'rt-auth' })
  const run = runReplay(sb, fixture.taskId)
  propose(sb, skillProposal(sb, {
    id: 'p-20261230-802',
    target: fixture.target,
    body: fixture.body,
    runId: run.id,
    evidence: [evidenceFor(row)],
  }))
  assert.equal(sb.json(['proposal', 'show', 'p-20261230-802']).verificationStatus.status, 'verified-replay')

  // Edit the ledger's replay:run verdict; the run file still says improved. The
  // ledger is hash-chained, and hydrateReplay compares the two records.
  const ledgerFile = path.join(storeRoot(sb), 'ledger.jsonl')
  const rows = ledgerRows(sb)
  let changed = false
  for (const entry of rows) {
    if (entry.event === 'replay:run' && entry.id === run.id) {
      entry.verdict = 'tie'
      changed = true
    }
  }
  assert.equal(changed, true)
  fs.writeFileSync(ledgerFile, rows.map((entry) => JSON.stringify(entry)).join('\n') + '\n')

  const shown = sb.json(['proposal', 'show', 'p-20261230-802'])
  assert.equal(shown.verificationStatus.verified, false)
  assert.notEqual(shown.verificationStatus.status, 'verified-replay')
  assert.equal(shown.proposal.replay.integrity, 'bad')
  assert.equal(shown.proposal.replay.integrityReason, 'ledger-verdict-mismatch')
  assert.equal(shown.riskNow, 'high')
  assert.equal(shown.wouldMerge, false)
  assert.ok(shown.vetoes.some((veto) => /replay-run-integrity-failed/.test(veto.code)), JSON.stringify(shown.vetoes))
  const listed = sb.json(['proposal', 'list'])
  assert.equal(listed.pending.find((entry) => entry.id === 'p-20261230-802').wouldMerge, false)
  sb.run(['proposal', 'accept', 'p-20261230-802'], { status: 3 })
})
