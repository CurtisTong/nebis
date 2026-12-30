/**
 * SPEC-22: replay policy drift is checked on the hydrate/gate path, not only in a direct helper call.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { runReplay, validateReplayTask } from '../dist/replay.js'
import { hydrateReplay } from '../dist/proposal-validate.js'
import { passesGate } from '../dist/risk.js'
import { initScope, layout, writeReplayRun } from '../dist/store.js'

test('REPLAY-010: a changed replay policy invalidates an old run at hydrate/gate time', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec22-policy-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const project = path.join(root, 'project')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  initScope('project', { cwd: project })
  const body = '---\nname: policy-skill\ndescription: policy drift target\n---\n\npass\n'
  fs.writeFileSync(path.join(project, 'candidate.md'), body)
  const task = validateReplayTask(
    {
      id: 'rt-policy',
      target: 'policy-skill',
      runs: 3,
      score: { type: 'exit' },
      baseline: { cmd: "sh -c 'if [ -f warm ]; then exit 1; else touch warm; exit 0; fi'" },
      candidate: { cmd: 'true', artifact: 'candidate.md' },
    },
    'rt-policy',
  )
  fs.writeFileSync(path.join(layout('project', { cwd: project }).replayTasks, 'rt-policy.json'), JSON.stringify(task))
  const run = runReplay(task, { cwd: project, config: {} })
  assert.equal(run.verdict, 'improved')
  run.id = 'r-policy-drift-01'
  run.task = 'rt-policy'
  run.finished = new Date().toISOString()
  run.evidence = { ...(run.evidence ?? {}), replayPolicyHash: 'policy-v1' }
  writeReplayRun('project', run, { cwd: project })

  const proposal = {
    id: 'p-20261230-941',
    scope: 'skill',
    action: 'add',
    target: 'policy-skill',
    confidence: 'high',
    claim: 'Policy drift probe.',
    evidence: [{ session: 's1', step: 1, signal: 'S1' }],
    replay: { runId: run.id },
    patch: { after: body },
  }
  const hydrated = hydrateReplay('project', proposal, {
    cwd: project,
    config: { __teamState: { replayPolicyHash: 'policy-v2' } },
  })
  assert.ok(hydrated, 'run should hydrate')
  assert.equal(proposal.replay.contractChanged, true)
  assert.equal(proposal.replay.contractReason, 'replay-policy-changed')
  assert.equal(passesGate(proposal, {}, hydrated).pass, false)
  assert.match(passesGate(proposal, {}, hydrated).reason ?? '', /replay-policy-changed/)
})
