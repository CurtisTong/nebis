/**
 * Step 3B tests: layered correction capture (`candidate` S2 vs `explicit` S2).
 *
 * Verifies:
 *   1. Indirect/colloquial CN & EN rejections are captured as `S2` with
 *      `categories: { candidate: 1 }` so they enter reflection batches.
 *   2. `nebis reflect` prints `[candidate]` on candidate-only S2 records for
 *      host-model judgment.
 *   3. `classify()` escalates proposals citing candidate-only S2 as
 *      `evidence-correction-weak` (`risk = 'high'`), and `reflect --done`
 *      (`AUTO_MERGE_MEMORY_ADD`) NEVER auto-merges them.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { correctionCategory, isStrictCorrection, looksLikeCorrection, translateHook } from '../src/hook.mjs'
import { isLearnable, summarize } from '../src/record.mjs'
import { classify } from '../src/risk.mjs'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const cliBin = path.join(cliRoot, 'bin', 'nebis.mjs')

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-cand-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR

  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [cliBin, ...args], {
      cwd: opts.cwd ?? project,
      env,
      input: opts.input ?? undefined,
      encoding: 'utf8',
      timeout: 15000,
    })

  assert.equal(run(['init', '--scope', 'project', '--json']).status, 0)
  return { root, home, project, env, run }
}

test('hook: indirect CN/EN rejections classify as candidate, not explicit', () => {
  const samples = [
    '逻辑反了，过期时间小于当前时间才是失效。',
    '不行，这样会把生产环境的缓存全清掉。',
    'You broke the existing auth middleware tests.',
    'Still failing on empty stdin.',
  ]
  for (const text of samples) {
    assert.equal(looksLikeCorrection(text), true, `should capture candidate: ${text}`)
    assert.equal(isStrictCorrection(text), false, `should not be strict: ${text}`)
    assert.equal(correctionCategory(text), 'candidate', `should classify as candidate: ${text}`)
  }

  // Negated utterances remain non-corrections
  assert.equal(looksLikeCorrection('不需要重新来，继续往下做。'), false)
  assert.equal(looksLikeCorrection('Nothing is wrong with that implementation.'), false)

  // Ordinary new instructions and one-off non-correction requests are not loose-captured as candidate corrections
  for (const text of [
    'switch port to 8080',
    'change the timeout to 30s',
    'for now use the staging config',
    '这次先用测试环境配置',
  ]) {
    assert.equal(correctionCategory(text) === 'candidate', false, `should not be candidate: ${text}`)
  }
})

test('hook + reflect: candidate S2 enters reflection batch and is never auto-merged', (t) => {
  const f = makeFixture(t)
  const transcript = path.join(f.root, 'claude-session.jsonl')
  fs.writeFileSync(
    transcript,
    [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Add cache invalidation.' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Edit' }] } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: '逻辑反了，过期时间小于当前时间才是失效。' } }),
    ].join('\n') + '\n',
  )

  const translated = translateHook(
    { session_id: 'sess-cand-1', cwd: f.project, transcript_path: transcript },
    { tool: 'claude-code', cwd: f.project },
  )
  assert.ok(translated, 'expected translated record')
  const s2 = translated.signals.find((s) => s.type === 'S2')
  assert.ok(s2, `expected S2 signal, got ${JSON.stringify(translated.signals)}`)
  assert.equal(s2.categories?.candidate, 1)
  assert.equal(s2.categories?.explicit ?? 0, 0)
  assert.equal(isLearnable(translated), true)
  assert.match(summarize(translated), /\[candidate\]/)

  // Record two independent candidate-only sessions via native hook
  for (const sid of ['sess-cand-1', 'sess-cand-2']) {
    const hookRes = f.run(['hook', '--tool', 'claude-code', '--scope', 'project'], {
      input: JSON.stringify({ session_id: sid, cwd: f.project, transcript_path: transcript }),
    })
    assert.equal(hookRes.status, 0, hookRes.stderr)
  }

  // Opening reflection batch succeeds and tags [candidate] for the host model
  const reflectOpen = f.run(['reflect', '--scope', 'project'])
  assert.equal(reflectOpen.status, 0, reflectOpen.stderr)
  assert.match(reflectOpen.stdout, /reflection batch/)
  assert.match(reflectOpen.stdout, /\[candidate\]/)

  // Proposing a memory add citing only candidate sessions escalates to high risk
  const propFile = path.join(f.root, 'cand-proposal.json')
  fs.writeFileSync(
    propFile,
    JSON.stringify({
      id: 'p-20261223-090',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim: '缓存过期判断必须为 expiresAt < now 才视为失效。',
      evidence: [
        { session: 'sess-cand-1', step: 1, signal: 'S2' },
        { session: 'sess-cand-2', step: 1, signal: 'S2' },
      ],
    }),
  )
  const propRes = f.run(['propose', '--file', propFile, '--scope', 'project', '--json'])
  assert.equal(propRes.status, 0, propRes.stderr)
  const saved = JSON.parse(propRes.stdout)
  assert.equal(saved.risk, 'high')
  assert.ok(saved.escalate.some((r) => r.startsWith('evidence-correction-weak')), JSON.stringify(saved.escalate))

  // Closing the batch with AUTO_MERGE_MEMORY_ADD=true still skips auto-merge for weak candidate S2
  fs.writeFileSync(path.join(f.project, '.nebis', 'config.json'), JSON.stringify({ AUTO_MERGE_MEMORY_ADD: true }))
  const doneRes = f.run(['reflect', '--done', '--scope', 'project', '--json'])
  assert.equal(doneRes.status, 0, doneRes.stderr)
  const done = JSON.parse(doneRes.stdout)
  assert.equal(done.autoMerge.merged.length, 0)
  assert.equal(done.autoMerge.skipped.length, 1)
  assert.equal(done.autoMerge.skipped[0].reason, 'evidence-correction-weak')
})

test('risk: classify escalates candidate-only S2 directly', () => {
  const usage = {
    observedSessions: ['s1'],
    observedSignals: { s1: ['S2'] },
    observedSources: { s1: { S2: ['native-hook'] } },
    observedCategories: { s1: { S2: { candidate: 1 } } },
  }
  const res = classify(
    {
      id: 'p-20261223-091',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'medium',
      claim: 'Validate empty arrays before indexing.',
      evidence: [{ session: 's1', step: 1, signal: 'S2' }],
    },
    {},
    usage,
  )
  assert.equal(res.risk, 'high')
  assert.ok(res.escalate.some((r) => r.startsWith('evidence-correction-weak')))
})
