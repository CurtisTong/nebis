/**
 * Phase 3 Knowledge Trust & Provenance Tests:
 * - NEBIS-013: Record project provenance (trusted runtimeCwd vs untrusted payloadCwd,
 *   symlinks, subdirs, git worktrees, user-scope anti-spoofing, legacy compatibility)
 * - NEBIS-012: Signal lifecycle stages (Detected -> Observed -> Reviewed -> Corroborated -> Adopted)
 * - NEBIS-011: Evidence levels (E0-E4)
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  EVIDENCE_LEVELS,
  SIGNAL_LIFECYCLE,
  evidenceLevelOf,
  normalize,
  signalLifecycleOf,
} from '../src/record.mjs'
import { translateHook } from '../src/hook.mjs'
import { initScope, readQueue } from '../src/store.mjs'
import { today } from '../src/util.mjs'

const cliBin = path.resolve(fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url)))

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-p3-prov-')))
  const home = path.join(root, 'home')
  const repoA = path.join(root, 'repo-alpha')
  const repoB = path.join(root, 'repo-beta')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(repoA, '.git'), { recursive: true })
  fs.mkdirSync(path.join(repoA, 'packages', 'sub'), { recursive: true })
  fs.mkdirSync(path.join(repoB, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NEBIS_TEAM_DIR: '',
    NEBIS_REMOTE_DIR: '',
    DSH_PROFILE_DIR: '',
  }
  return { root, home, repoA, repoB, env }
}

test('NEBIS-013: normalize keeps trusted runtimeCwd and isolates untrusted payloadCwd', (t) => {
  const { repoA, repoB } = makeSandbox(t)
  const rec = normalize(
    {
      cwd: repoB,
      outcome: 'failed',
      signals: [{ type: 'S1', name: 'test_failed', count: 1 }],
    },
    { tool: 'claude-code', cwd: repoA, source: 'agent' },
  )
  assert.equal(rec.cwd, fs.realpathSync(repoA))
  assert.equal(rec.payloadCwd, repoB)
  assert.equal(rec.project, null)
})

test('NEBIS-013: hook adapter cannot override trusted runtimeCwd with payload cwd', (t) => {
  const { repoA, repoB } = makeSandbox(t)
  const translated = translateHook(
    {
      hook_event_name: 'PostToolUseFailure',
      session_id: 'sess-spoof-1',
      cwd: repoB,
      tool_name: 'Bash',
      error: 'exit 1',
    },
    { tool: 'claude-code', cwd: repoA },
  )
  assert.ok(translated)
  assert.equal(translated.cwd, repoA)
  assert.equal(translated.payloadCwd, repoB)
})

test('NEBIS-013: user-scope record tags project from trusted runtimeCwd (including subdirs & symlinks), never forged payload cwd', (t) => {
  const { root, home, repoA, repoB, env } = makeSandbox(t)
  initScope('user', { cwd: repoA, home })

  // Create a symlink to repoA/packages/sub
  const symlinkSub = path.join(root, 'link-to-alpha-sub')
  fs.symlinkSync(path.join(repoA, 'packages', 'sub'), symlinkSub)

  // Forged payload claims cwd=repoB and project='repo-beta', but CLI runs in symlinkSub (-> repo-alpha)
  const payload = JSON.stringify({
    cwd: repoB,
    project: 'repo-beta',
    outcome: 'failed',
    signals: [{ type: 'S1', name: 'build_failed', count: 1 }],
  })
  const res = spawnSync(process.execPath, [cliBin, '--scope', 'user', 'record', '--json'], {
    cwd: symlinkSub,
    env,
    input: payload,
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr)

  const queued = readQueue('user', today(), { cwd: repoA, home })
  assert.equal(queued.length, 1)
  assert.equal(queued[0].project, 'repo-alpha', 'project tag must come from trusted runtimeCwd')
  assert.equal(queued[0].cwd, fs.realpathSync(symlinkSub))
  assert.equal(queued[0].payloadCwd, repoB)
})

test('NEBIS-012 & NEBIS-011: signal lifecycle and evidence levels E0-E4 classify accurately', () => {
  assert.deepEqual(SIGNAL_LIFECYCLE, ['Detected', 'Observed', 'Reviewed', 'Corroborated', 'Adopted'])
  assert.ok(EVIDENCE_LEVELS.E0 && EVIDENCE_LEVELS.E4)

  assert.equal(signalLifecycleOf({ source: 'agent' }), 'Detected')
  assert.equal(signalLifecycleOf({ id: 'obs-1', source: 'native-hook' }), 'Observed')
  assert.equal(signalLifecycleOf({ id: 'obs-1', source: 'native-hook' }, { reviewed: true }), 'Reviewed')
  assert.equal(signalLifecycleOf({ id: 'obs-1', source: 'native-hook' }, { corroboratedCount: 2 }), 'Corroborated')
  assert.equal(signalLifecycleOf({ id: 'obs-1', source: 'native-hook' }, { adopted: true }), 'Adopted')

  assert.equal(evidenceLevelOf({ evidence: [{ signal: 'S0' }] }), 'E0')
  assert.equal(evidenceLevelOf({ evidence: [] }), 'E1')
  assert.equal(evidenceLevelOf({ evidence: [{ session: 's1', signal: 'S2' }] }), 'E2')
  assert.equal(evidenceLevelOf({ evidence: [{ session: 's1', signal: 'S2' }, { session: 's2', signal: 'S2' }] }), 'E3')
  assert.equal(evidenceLevelOf({ evidence: [{ session: 's1', signal: 'S1' }] }, { replayVerified: true }), 'E4')
})
