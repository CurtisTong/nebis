/**
 * SPEC-22: the gate checks the run's requested runs/min_effect against the card on disk.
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

test('REPLAY-012/REPLAY-002: run runsRequested/minEffect must match the current card', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec22-card-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const project = path.join(root, 'project')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  initScope('project', { cwd: project })
  const body = '---\nname: card-skill\ndescription: card consistency target\n---\n\npass\n'
  fs.writeFileSync(path.join(project, 'candidate.md'), body)
  const task = validateReplayTask(
    {
      id: 'rt-card',
      target: 'card-skill',
      runs: 3,
      min_effect: 1,
      score: { type: 'number' },
      baseline: { cmd: 'echo 1' },
      candidate: { cmd: 'echo 10', artifact: 'candidate.md' },
    },
    'rt-card',
  )
  fs.writeFileSync(path.join(layout('project', { cwd: project }).replayTasks, 'rt-card.json'), JSON.stringify(task))
  const run = runReplay(task, { cwd: project, config: {} })
  run.id = 'r-card-01'
  run.task = 'rt-card'
  run.finished = new Date().toISOString()
  run.runsRequested = 5
  writeReplayRun('project', run, { cwd: project })

  const proposal = {
    id: 'p-20261230-961',
    scope: 'skill',
    action: 'add',
    target: 'card-skill',
    confidence: 'high',
    claim: 'Card mismatch probe.',
    evidence: [{ session: 's1', step: 1, signal: 'S1' }],
    replay: { runId: run.id },
    patch: { after: body },
  }
  const hydrated = hydrateReplay('project', proposal, { cwd: project })
  assert.ok(hydrated)
  assert.ok(Array.isArray(proposal.replay.cardMismatch), JSON.stringify(proposal.replay))
  assert.ok(proposal.replay.cardMismatch.some((entry) => entry.startsWith('runs-requested:')), JSON.stringify(proposal.replay.cardMismatch))
  const gate = passesGate(proposal, {}, hydrated)
  assert.equal(gate.pass, false)
  assert.match(gate.reason ?? '', /replay-card-mismatch/)
})
