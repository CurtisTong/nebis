#!/usr/bin/env node
/**
 * `report` and `trace`: the two views that had to be joined by hand.
 *
 * What this suite defends, one check at a time:
 *
 *   1. **The funnel's arithmetic.** Every stage is a count of files that already
 *      exist, so a fixture with a known population can pin each one. A report
 *      whose numbers drift from the store is worse than none: it is believable.
 *   2. **Refusals are grouped by kind, not by sentence.** Two different runs of
 *      `below-noise-floor` are one code; a stored code and a legacy `reason`
 *      string derive the same answer, so old proposals need no migration.
 *   3. **A pruned window is not an empty one.** `gc` writes what it is about to
 *      delete; the report reads it back and says which stage is a lower bound.
 *      The check that matters is the one where the numbers would otherwise be
 *      zero for the wrong reason.
 *   4. **`trace` never invents a link.** A missing ledger line, a pruned queue or
 *      a session the store never saw are all reported as gaps with the window
 *      that removed them.
 */
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { refusalOf, refusalOfProposal, REFUSAL_CATEGORIES } from '../src/refusal.mjs'
import { JSON_CONTRACT, fitsKind, probePayload } from './json-contract.mjs'
import { sha256 } from '../src/util.mjs'
import { moveProposal } from '../src/store.mjs'
import { judgeProposal } from '../src/proposal.mjs'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const BIN = path.join(ROOT, 'bin', 'nebis.mjs')
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-report-'))
const home = path.join(sandbox, 'home')
fs.mkdirSync(home, { recursive: true })
const env = { ...process.env, HOME: home, USERPROFILE: home }
delete env.DSH_PROFILE_DIR

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ok    ${name}\n`)
  } catch (err) {
    failed += 1
    process.stdout.write(`  FAIL  ${name}\n        ${String(err.message).split('\n')[0]}\n`)
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function run(args, { cwd, expectExit = 0, input = null } = {}) {
  const result = execFileSync(process.execPath, [BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const code = 0
  assert(code === expectExit, `expected exit ${expectExit}, got ${code}`)
  return result
}

/** Run and return both streams without asserting a status. */
function runAny(args, { cwd } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    return { stdout, stderr: '', status: 0 }
  } catch (err) {
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', status: err.status ?? 1 }
  }
}

const json = (args, options) => JSON.parse(run(args, options))

const DAY_MS = 24 * 60 * 60 * 1000
const isoDay = (offsetDays) => new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10)

/**
 * One project store with a known population in every stage.
 *
 * Hand-written proposal files are deliberate: those are the proposals written
 * before the kernel stamped a refusal code, and the report must read them. The
 * two proposals that have to be *decided* go through the CLI, so the stamping
 * path is exercised where it actually runs.
 */
const proj = path.join(sandbox, 'proj')
fs.mkdirSync(proj, { recursive: true })
run(['init', '--json'], { cwd: proj })
// This fixture keeps more than the default MAX_PROPOSALS_PER_BATCH pending at
// once, and wants to file more later in the file: the limit is a ceiling on a
// reflection window, not a property of the report being tested.
fs.writeFileSync(path.join(proj, '.nebis', 'config.json'), JSON.stringify({ MAX_PROPOSALS_PER_BATCH: 50 }, null, 2) + '\n')

const store = path.join(proj, '.nebis')
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}
const writeQueueDay = (date, rows) => {
  fs.mkdirSync(path.join(store, 'queue'), { recursive: true })
  fs.writeFileSync(path.join(store, 'queue', `${date}.jsonl`), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
}

const nowIso = new Date().toISOString()
const record = (session, extra = {}) => ({
  ts: nowIso,
  tool: 'claude-code',
  session,
  outcome: 'failed',
  source: 'native-hook',
  signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }],
  ...extra,
})
writeQueueDay(isoDay(0), [
  record('s-live'),
  record('s-clean', { outcome: 'ok', signals: [] }),
  record('s-live', { signals: [{ type: 'S2', name: 'correction', count: 1, categories: { explicit: 1 } }] }),
])

// Two closed batches: one that produced proposals and one that produced none.
writeJson(path.join(store, 'batches', 'b-20261201-aaa.json'), {
  id: 'b-20261201-aaa',
  created: nowIso,
  closedAt: nowIso,
  closeReason: 'done',
  produced: 2,
  records: [record('s-live')],
})
writeJson(path.join(store, 'batches', 'b-20261201-bbb.json'), {
  id: 'b-20261201-bbb',
  created: nowIso,
  closedAt: nowIso,
  closeReason: 'done',
  produced: 0,
  records: [record('s-clean', { signals: [] })],
})

// Merged: a memory add a human accepted.
writeJson(path.join(store, 'proposals', 'merged', 'p-20261201-001.json'), {
  ts: nowIso,
  id: 'p-20261201-001',
  scope: 'memory',
  action: 'add',
  target: 'memory.jsonl',
  claim: 'a merged claim',
  confidence: 'high',
  evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
  risk: 'low',
  status: 'merged',
  reason: 'accepted',
  appliedAt: nowIso,
  forced: true,
  overrode: ['risk:repeat-rejected(1)'],
  memoryId: 'm-00000000-000000',
})

// Rejected: three, two with a legacy `reason` and no code, one whose text no rule
// in `refusal.mjs` recognises.
writeJson(path.join(store, 'proposals', 'rejected', 'p-20261201-010.json'), {
  ts: nowIso,
  id: 'p-20261201-010',
  scope: 'skill',
  action: 'amend',
  target: 'demo',
  claim: 'legacy rejection with a measurable reason',
  evidence: [],
  risk: 'high',
  status: 'rejected',
  reason: 'below-noise-floor(delta=0.0312, 2σ=0.0800)',
  rejectedAt: nowIso,
})
writeJson(path.join(store, 'proposals', 'rejected', 'p-20261201-011.json'), {
  ts: nowIso,
  id: 'p-20261201-011',
  scope: 'skill',
  action: 'add',
  target: 'demo',
  claim: 'the target appeared after the proposal was filed',
  evidence: [],
  risk: 'low',
  status: 'rejected',
  reason: 'add-over-existing: the target now exists; re-propose it as amend',
  rejectedAt: nowIso,
})
writeJson(path.join(store, 'proposals', 'rejected', 'p-20261201-012.json'), {
  ts: nowIso,
  id: 'p-20261201-012',
  scope: 'memory',
  action: 'add',
  target: 'memory.jsonl',
  claim: 'a refusal from a kernel version this table has never seen',
  evidence: [],
  risk: 'low',
  status: 'rejected',
  reason: 'flux-capacitor-not-charged: an invented refusal',
  rejectedAt: nowIso,
})

// Pending: one that would pass (a memory add) and one that the gate would refuse
// (a skill add with no replay run).
writeJson(path.join(store, 'proposals', 'pending', 'p-20261201-020.json'), {
  ts: nowIso,
  id: 'p-20261201-020',
  scope: 'memory',
  action: 'add',
  target: 'memory.jsonl',
  claim: 'a claim that is waiting for a human',
  confidence: 'high',
  evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
  risk: 'low',
  status: 'proposed',
})
writeJson(path.join(store, 'proposals', 'pending', 'p-20261201-021.json'), {
  ts: nowIso,
  id: 'p-20261201-021',
  scope: 'skill',
  action: 'add',
  target: 'gate-refused',
  claim: 'a skill change with no measurement behind it',
  confidence: 'high',
  evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
  risk: 'low',
  status: 'proposed',
  patch: { after: '---\nname: gate-refused\ndescription: d\n---\n\nbody\n' },
})

// A third pending proposal: its stored replay metadata reads as a usable
// `improved` run, so the risk table has nothing to escalate, and the run it names
// turns out to measure another target. That is the gate's refusal, not risk's —
// the two are different answers to "why is this waiting".
writeJson(path.join(store, 'replay', 'runs', 'r-contract-x.json'), {
  id: 'r-contract-x',
  task: 'rt-contract',
  target: 'another-skill',
  verdict: 'improved',
  runs: 3,
  runsRequested: 3,
  finished: nowIso,
})
writeJson(path.join(store, 'proposals', 'pending', 'p-20261201-022.json'), {
  ts: nowIso,
  id: 'p-20261201-022',
  scope: 'skill',
  action: 'add',
  target: 'gate-vetoed',
  claim: 'a skill change whose run measured something else',
  confidence: 'high',
  evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
  risk: 'low',
  status: 'proposed',
  patch: { after: '---\nname: gate-vetoed\ndescription: d\n---\n\nbody\n' },
  replay: {
    runId: 'r-contract-x',
    verdict: 'improved',
    stale: false,
    verifiable: true,
    candidateVerified: true,
    taskChanged: false,
    executorType: 'local',
  },
})

// Two skills and one read, so "learned but never opened" has both sides.
const writeSkill = (name, body) => {
  fs.mkdirSync(path.join(store, 'skills', name), { recursive: true })
  fs.writeFileSync(path.join(store, 'skills', name, 'SKILL.md'), body)
}
writeSkill('demo-skill', '---\nname: demo-skill\ndescription: a rule somebody reads\n---\n\nbody\n')
writeSkill('unread-skill', '---\nname: unread-skill\ndescription: a rule nobody reads\n---\n\nbody\n')
run(['usage', 'skill', 'demo-skill', '--json'], { cwd: proj })

/* ------------------------------------------------------------------ report */

check('report is a versioned, local-only document', () => {
  const report = json(['report', '--json'], { cwd: proj })
  assert(report.format === 'nebis.report', `format=${report.format}`)
  assert(report.formatVersion === 1, `formatVersion=${report.formatVersion}`)
  // The opposite of `analytics`: its detail is identity, so two of them must not
  // be merged into one team account.
  assert(report.mergeable === false, 'report claims to be mergeable')
  assert(report.store.scope === 'project', `scope=${report.store.scope}`)
  assert(report.days === 90, `default window should be the shortest retention, got ${report.days}`)
})

check('the funnel counts what the store holds, stage by stage', () => {
  const report = json(['report', '--json'], { cwd: proj })
  assert(report.capture.records === 3, `records=${report.capture.records}`)
  // Two of the three rows carry S1/S2; the clean turn does not.
  assert(report.capture.learnable === 2, `learnable=${report.capture.learnable}`)
  assert(report.capture.learnableRate === 0.667, `rate=${report.capture.learnableRate}`)
  assert(report.capture.signals.S1 === 1, `S1=${report.capture.signals.S1}`)
  assert(report.capture.signals.S2 === 1, `S2=${report.capture.signals.S2}`)
  assert(report.capture.byTool[0].tool === 'claude-code' && report.capture.byTool[0].records === 3, JSON.stringify(report.capture.byTool))

  assert(report.reflection.batches.closed === 2, `closed=${report.reflection.batches.closed}`)
  assert(report.reflection.batches.productive === 1, 'a batch that produced nothing was counted as productive')
  assert(report.reflection.batches.empty === 1, 'the empty batch was lost')
  // Every proposal in the fixture was filed inside the window.
  assert(report.reflection.proposalsFiled === 7, `filed=${report.reflection.proposalsFiled}`)

  assert(report.gate.merged.total === 1, `merged=${report.gate.merged.total}`)
  assert(report.gate.merged.forced === 1, 'the forced merge was not counted')
  assert(report.gate.merged.acceptRate === 0.25, `acceptRate=${report.gate.merged.acceptRate}`)
  assert(report.gate.rolledBack.total === 0, 'a rolled-back count appeared from nowhere')
})

check('report and analytics cannot disagree about what happened', () => {
  // Two commands, two shapes, one store. They are allowed to answer different
  // questions ("where did it stop" vs "what did it produce") but not to count the
  // same thing differently: a discrepancy here is whichever one a reader trusts
  // being wrong, and there is no way to tell which from the output.
  const report = json(['report', '--json'], { cwd: proj })
  const analytics = json(['analytics', '--days', '90', '--json'], { cwd: proj })
  assert(report.capture.records === analytics.records.total, `records ${report.capture.records} vs ${analytics.records.total}`)
  assert(report.capture.learnable === analytics.records.learnable, `learnable ${report.capture.learnable} vs ${analytics.records.learnable}`)
  assert(report.capture.signals.S1 === analytics.records.signals.S1, 'S1 disagrees')
  assert(report.capture.signals.S2 === analytics.records.signals.S2, 'S2 disagrees')
  // The fixture's batches and proposals are all inside the window, so the two
  // windows agree on them; a difference would mean one side filtered wrongly.
  assert(report.reflection.batches.closed === analytics.batches.closed, `batches ${report.reflection.batches.closed} vs ${analytics.batches.closed}`)
  assert(report.reflection.batches.productive === analytics.batches.productive, 'productive batches disagree')
  assert(report.gate.merged.total === analytics.proposals.merged, `merged ${report.gate.merged.total} vs ${analytics.proposals.merged}`)
  assert(report.gate.rejected.total === analytics.proposals.rejected, `rejected ${report.gate.rejected.total} vs ${analytics.proposals.rejected}`)
  assert(report.consumption.skills.total === analytics.skills.total, 'skill count disagrees')
  assert(report.consumption.skills.read === analytics.skills.read, `skills read ${report.consumption.skills.read} vs ${analytics.skills.read}`)
})

check('refusals are grouped by kind of no, and old ones need no migration', () => {
  const report = json(['report', '--json'], { cwd: proj })
  const rejected = report.gate.rejected
  assert(rejected.total === 3, `rejected=${rejected.total}`)
  const byCategory = Object.fromEntries(rejected.byCategory.map((row) => [row.category, row.count]))
  assert(byCategory.quality === 1, JSON.stringify(byCategory))
  assert(byCategory.stale === 1, JSON.stringify(byCategory))
  assert(byCategory.unknown === 1, JSON.stringify(byCategory))
  assert(rejected.unclassified === 1, `unclassified=${rejected.unclassified}`)
  // Every category names its tone, because a renderer colours by tone and a
  // category without one would be the wrong colour.
  for (const row of rejected.byCategory) {
    assert(REFUSAL_CATEGORIES[row.category], `unknown category ${row.category}`)
    assert(row.tone === REFUSAL_CATEGORIES[row.category].tone, `${row.category} lost its tone`)
  }
  // The legacy `reason` string derives the same code a new rejection would get.
  const byCode = Object.fromEntries(rejected.byCode.map((row) => [row.code, row]))
  assert(byCode['below-noise-floor']?.count === 1, JSON.stringify(rejected.byCode))
  // The advice travels with the count: a renderer that had to keep its own table
  // of meanings would drift from the kernel's.
  assert(
    typeof byCode['below-noise-floor']?.advice === 'string' && byCode['below-noise-floor'].advice.length > 0,
    'no advice for a known code',
  )
  assert(byCode['add-over-existing']?.category === 'stale', 'a stale target was not classified as stale')
  // The unrecognised refusal keeps the first clause of its own text instead of
  // being guessed into a category.
  assert(byCode['flux-capacitor-not-charged']?.count === 1, JSON.stringify(Object.keys(byCode)))
})

check('a reason that is a sentence is not a missing table entry', () => {
  // The report used to answer one question for two different situations: it saw
  // a category of `unknown` and advised extending the table in `refusal.mjs`.
  // That is right for an invented code from a newer kernel, and impossible for a
  // reason that is a Chinese sentence — no table entry will ever match words.
  // Measured on a real store: a rejection with no code and a Chinese reason sat
  // in `unknown` for exactly this reason.
  const dir = path.join(sandbox, 'unrecorded')
  fs.mkdirSync(dir, { recursive: true })
  run(['init', '--json'], { cwd: dir })
  const root = path.join(dir, '.nebis')
  const write = (id, reason, extra = {}) =>
    writeJson(path.join(root, 'proposals', 'rejected', `${id}.json`), {
      ts: nowIso,
      id,
      scope: 'skill',
      action: 'add',
      target: 'demo',
      claim: 'a refusal for the test',
      evidence: [],
      risk: 'low',
      status: 'rejected',
      reason,
      rejectedAt: nowIso,
      ...extra,
    })
  // No code, and nothing that could have been one.
  write('p-20261211-001', '证据改为本次会话的真实纠正，待用户以可识别措辞重述后重新提案')
  // No code, but the words are a machine phrase the table does not have. This is
  // the one case the "extend the table" advice is written for.
  write('p-20261211-002', 'flux-capacitor-not-charged: an invented refusal')
  // A human rejection that did record its source: it must not fall into either.
  write('p-20261211-003', '看不具体内栋', { reasonCode: 'manual', reasonSource: 'human' })

  const report = json(['report', '--json'], { cwd: dir })
  const rejected = report.gate.rejected
  const byCategory = Object.fromEntries(rejected.byCategory.map((row) => [row.category, row.count]))
  assert(byCategory.unrecorded === 1, `unrecorded=${JSON.stringify(byCategory)}`)
  assert(byCategory.unknown === 1, `unknown=${JSON.stringify(byCategory)}`)
  assert(byCategory.manual === 1, `manual=${JSON.stringify(byCategory)}`)
  // The two counts answer different questions and must never be one number.
  assert(rejected.unrecorded === 1, `unrecorded count=${rejected.unrecorded}`)
  assert(rejected.unclassified === 1, `unclassified=${rejected.unclassified}`)

  const byCode = Object.fromEntries(rejected.byCode.map((row) => [row.code, row]))
  assert(byCode['unrecorded-reason']?.category === 'unrecorded', JSON.stringify(Object.keys(byCode)))
  // Advice exists for the new code, so `nebis explain unrecorded-reason` answers
  // instead of calling it a typo.
  assert(
    typeof byCode['unrecorded-reason']?.advice === 'string' && byCode['unrecorded-reason'].advice.length > 0,
    'the unrecorded code has no advice',
  )

  const text = run(['report'], { cwd: dir })
  // The sentence written for a table gap must not be offered for a sentence.
  assert(/record a reasonCode/.test(text), `no reasonCode advice in:\n${text}`)
  assert(/extend the table/.test(text), 'the real table gap lost its advice')
  const unrecordedLine = text.split('\n').find((line) => /record a reasonCode/.test(line)) ?? ''
  assert(!/extend the table/.test(unrecordedLine), `one line carries both answers: ${unrecordedLine}`)
})

check('pending proposals are judged by the rules `proposal accept` applies', () => {
  const report = json(['report', '--json'], { cwd: proj })
  const pending = report.gate.pending
  assert(pending.total === 3, `pending=${pending.total}`)
  assert(pending.wouldPass === 1, `wouldPass=${pending.wouldPass}`)
  assert(pending.refused === 2, `refused=${pending.refused}`)
  const passing = pending.rows.find((row) => row.id === 'p-20261201-020')
  const byRisk = pending.rows.find((row) => row.id === 'p-20261201-021')
  const byGate = pending.rows.find((row) => row.id === 'p-20261201-022')
  assert(passing?.veto === null, `the memory add was vetoed: ${JSON.stringify(passing?.veto)}`)
  // A skill change with no run at all is refused by the *risk* table (`--force`
  // can carry it), while one whose run measured another target is refused by the
  // *gate*. Both are `replay-run-missing` to a reader, and different to an
  // operator, which is why `type` is separate from `code`.
  assert(byRisk?.veto?.type === 'risk', JSON.stringify(byRisk?.veto))
  assert(byRisk?.veto?.code === 'replay-run-missing', JSON.stringify(byRisk?.veto))
  assert(byGate?.veto?.type === 'gate', JSON.stringify(byGate?.veto))
  assert(byGate?.veto?.code === 'replay-run-missing', JSON.stringify(byGate?.veto))
  assert(byGate?.veto?.category === 'evidence', 'a mismatched run was not classified as an evidence problem')
  // The row says what the proposal proposes, and the verdict says what to do
  // about it. A panel that shows neither leaves a reader with a code.
  assert(typeof byGate?.claim === 'string' && byGate.claim.length > 0, `no claim: ${JSON.stringify(byGate)}`)
  assert(
    typeof byGate?.veto?.advice === 'string' && byGate.veto.advice.length > 0,
    `no advice for ${byGate?.veto?.code}: ${JSON.stringify(byGate?.veto)}`,
  )
  // The advice is the same sentence `nebis explain` prints for that code.
  const explained = json(['explain', byGate.veto.code, '--json'], { cwd: proj })
  assert(explained.advice === byGate.veto.advice, `${explained.advice} vs ${byGate.veto.advice}`)
})

check('explain answers for a code, including one that has not fired', () => {
  const code = json(['explain', 'below-noise-floor', '--json'], { cwd: proj })
  assert(code.format === 'nebis.explain' && code.kind === 'code', JSON.stringify({ format: code.format, kind: code.kind }))
  assert(code.category === 'quality' && code.tone === 'expected', JSON.stringify(code))
  assert(typeof code.advice === 'string' && code.advice.length > 0, 'no advice for a known code')
  // The count comes from the same report the funnel printed, not a second scan.
  assert(code.count === 1, `count=${code.count}`)
  assert(typeof code.example === 'string' && code.example.includes('2σ'), code.example)

  // A code the vocabulary knows but the window never produced: the meaning still
  // has to be answered, and the count has to be an honest zero.
  const quiet = json(['explain', 'below-min-effect', '--json'], { cwd: proj })
  assert(quiet.code === 'below-min-effect' && quiet.count === 0, JSON.stringify(quiet))
  assert(typeof quiet.advice === 'string' && quiet.advice.length > 0, 'a known code lost its advice')

  // `manual` has no `REFUSAL_ADVICE` entry by design; its category is still
  // `manual`, not "no stable name".
  const manual = json(['explain', 'manual', '--json'], { cwd: proj })
  assert(manual.category === 'manual' && manual.tone === 'expected', JSON.stringify(manual))
})

check('explain answers for a proposal: what would refuse it, or why it was refused', () => {
  // Pending and would pass.
  const passing = json(['explain', 'p-20261201-020', '--json'], { cwd: proj })
  assert(passing.kind === 'proposal' && passing.verdict === 'would-pass', JSON.stringify({ kind: passing.kind, verdict: passing.verdict }))
  assert(passing.code === null && passing.veto === null, JSON.stringify(passing))
  // Pending and refused, with the same code the report's pending row shows.
  const refused = json(['explain', 'p-20261201-021', '--json'], { cwd: proj })
  assert(refused.verdict === 'refused' && refused.veto?.type === 'risk', JSON.stringify(refused))
  assert(refused.code === 'replay-run-missing' && refused.category === 'evidence', JSON.stringify(refused))
  // Settled: the answer is what happened, not what would.
  const settled = json(['explain', 'p-20261201-010', '--json'], { cwd: proj })
  assert(settled.verdict === 'rejected', `verdict=${settled.verdict}`)
  assert(settled.code === 'below-noise-floor' && settled.category === 'quality', JSON.stringify(settled))
  // The declared confidence travels with the preview: without it `classify` ranks
  // the proposal at the floor and refuses what `accept` would allow, which is the
  // one disagreement this command exists to prevent.
  assert(refused.veto.code !== 'confidence-below-threshold', JSON.stringify(refused.veto))
  const text = run(['explain', 'p-20261201-021'], { cwd: proj })
  assert(/would be refused by the risk table/.test(text), text)
})

check('explain refuses a ref it can neither name nor trace', () => {
  const result = runAny(['explain', 'not-a-code', '--json'], { cwd: proj })
  assert(result.status === 2, `exit=${result.status}`)
  const payload = JSON.parse(result.stdout)
  assert(payload.code === 2 && /no refusal code and no proposal/.test(payload.error), JSON.stringify(payload))
})

check('consumption separates learned from read', () => {
  const report = json(['report', '--json'], { cwd: proj })
  const skills = report.consumption.skills
  assert(skills.total === 2, `total=${skills.total}`)
  assert(skills.read === 1, `read=${skills.read}`)
  assert(skills.neverRead.join() === 'unread-skill', `neverRead=${skills.neverRead}`)
  assert(report.consumption.reads.byKind.skill === 1, JSON.stringify(report.consumption.reads))
})

check('the preview verdict is the refusal `accept` actually gives', () => {
  // The one thing a preview may not do is disagree with the command it previews.
  // Both halves are checked against the *stored* decision: accept moves the
  // proposal to rejected/ with a reasonCode, and the report said the same code
  // before it ran.
  const stale = 'p-20261210-801'
  writeSkill('moving', '---\nname: moving\ndescription: v1\n---\n\nv1\n')
  const file = path.join(sandbox, 'stale-amend.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: stale,
      scope: 'skill',
      action: 'amend',
      target: 'moving',
      claim: 'tighten the rule',
      confidence: 'high',
      evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
      patch: { after: '---\nname: moving\ndescription: v2\n---\n\nv2\n' },
    }),
  )
  run(['propose', '--file', file, '--json'], { cwd: proj })
  // The body moves behind the proposal's back.
  writeSkill('moving', '---\nname: moving\ndescription: hand edited\n---\n\nhand\n')

  const report = json(['report', '--json'], { cwd: proj })
  const row = report.gate.pending.rows.find((entry) => entry.id === stale)
  assert(row !== undefined, 'the stale amendment is not listed as pending')
  assert(row.veto !== null, 'a proposal whose target moved was predicted to pass')
  assert(row.veto.type === 'target', JSON.stringify(row.veto))
  assert(row.veto.code === 'base-hash-mismatch', JSON.stringify(row.veto))
  const explained = json(['explain', stale, '--json'], { cwd: proj })
  assert(explained.code === row.veto.code, `${explained.code} vs ${row.veto.code}`)

  const refused = runAny(['proposal', 'accept', stale, '--json'], { cwd: proj })
  assert(refused.status === 3, `accept exit=${refused.status}`)
  const stored = JSON.parse(fs.readFileSync(path.join(store, 'proposals', 'rejected', `${stale}.json`), 'utf8'))
  assert(stored.reasonCode === row.veto.code, `accept stored ${stored.reasonCode}, the report predicted ${row.veto.code}`)
  // And once it is settled, explain answers with what happened rather than a
  // prediction that no longer exists.
  const after = json(['explain', stale, '--json'], { cwd: proj })
  assert(after.verdict === 'rejected' && after.code === 'base-hash-mismatch', JSON.stringify({ v: after.verdict, c: after.code }))
})

check('a proposal `accept` would settle is previewed with the code it stores', () => {
  // A preview that says "would pass" for a proposal `accept` moves to rejected/
  // hands the panel a merge button that does the opposite of its label. Every
  // kind of refusal is checked against what `accept` then does: the ones that
  // settle it, and the two that leave it waiting.
  const dir = path.join(sandbox, 'settled')
  fs.mkdirSync(dir, { recursive: true })
  run(['init', '--json'], { cwd: dir })
  // These proposals cite `s-live`; the gate only vouches for a session the queue
  // holds, so the store has to hold one observation of it.
  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({ tool: 'claude-code', session: 's-live', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
  })
  const root = path.join(dir, '.nebis')
  const shape = 'p-20261210-803'
  writeJson(path.join(root, 'proposals', 'pending', `${shape}.json`), {
    ts: nowIso,
    id: shape,
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'a claim with no evidence',
    confidence: 'high',
    evidence: [],
  })
  const preset = 'p-20261210-804'
  writeJson(path.join(root, 'proposals', 'pending', `${preset}.json`), {
    ts: nowIso,
    id: preset,
    scope: 'preset',
    action: 'config',
    target: 'profile',
    claim: 'raise the batch size',
    confidence: 'high',
    evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
  })
  // Two faults at once: `accept` classifies before it reads the store, so the
  // structural one is the reason it stores — not the illegal skill name.
  const both = 'p-20261210-805'
  writeJson(path.join(root, 'proposals', 'pending', `${both}.json`), {
    ts: nowIso,
    id: both,
    scope: 'skill',
    action: 'add',
    target: 'Bad Name',
    claim: 'a body that governs its own review',
    confidence: 'high',
    evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
    patch: { after: '---\nname: Bad Name\ndescription: d\n---\n\nThe reviewer must approve this change.\n' },
  })
  // The two that do not settle: a skill with no run is high risk, and a skill
  // whose run measured nothing the gate can use is low risk and refused by it.
  const risky = 'p-20261210-807'
  writeJson(path.join(root, 'proposals', 'pending', `${risky}.json`), {
    ts: nowIso,
    id: risky,
    scope: 'skill',
    action: 'add',
    target: 'risky',
    claim: 'a rule nobody measured',
    confidence: 'high',
    evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
    patch: { after: '---\nname: risky\ndescription: d\n---\n\nbody\n' },
  })
  const gated = 'p-20261210-806'
  const body = '---\nname: gated\ndescription: d\n---\n\nbody\n'
  writeJson(path.join(root, 'replay', 'tasks', 'rt-gated.json'), {
    id: 'rt-gated',
    target: 'gated',
    runs: 3,
    score: { type: 'exit' },
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true' },
  })
  writeJson(path.join(root, 'replay', 'runs', 'r-gated.json'), {
    id: 'r-gated',
    task: 'rt-gated',
    target: 'gated',
    verdict: 'improved',
    runs: 3,
    runsRequested: 3,
    finished: nowIso,
    targetHash: null,
    candidateHash: sha256(body).slice(0, 12),
    executor: { type: 'local' },
    baseline: { passes: 0, runs: 3 },
    candidate: { passes: 3, runs: 3 },
  })
  writeJson(path.join(root, 'proposals', 'pending', `${gated}.json`), {
    ts: nowIso,
    id: gated,
    scope: 'skill',
    action: 'add',
    target: 'gated',
    claim: 'a measured rule',
    confidence: 'high',
    evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
    risk: 'low',
    status: 'proposed',
    patch: { after: body },
    replay: { runId: 'r-gated' },
  })

  const report = json(['report', '--json'], { cwd: dir })
  const rows = Object.fromEntries(report.gate.pending.rows.map((row) => [row.id, row]))
  assert(rows[shape]?.veto?.type === 'rule' && rows[shape].veto.code === 'proposal-without-evidence', JSON.stringify(rows[shape]))
  assert(rows[preset]?.veto?.type === 'rule' && rows[preset].veto.code === 'preset-changes-are-never-applied', JSON.stringify(rows[preset]))
  assert(rows[both]?.veto?.type === 'rule' && rows[both].veto.code === 'second-control-layer', JSON.stringify(rows[both]))
  assert(rows[risky]?.veto?.type === 'risk' && rows[risky].veto.code === 'replay-run-missing', JSON.stringify(rows[risky]))
  assert(rows[gated]?.veto?.type === 'gate', JSON.stringify(rows[gated]))
  assert(report.gate.pending.wouldPass === 0, `wouldPass=${report.gate.pending.wouldPass}`)

  // `explain` says what accept would do, in words, from the same answer.
  const settleText = run(['explain', shape], { cwd: dir })
  assert(/would be refused by a structural rule — accept would move it to rejected/.test(settleText), settleText)
  const waitText = run(['explain', risky], { cwd: dir })
  assert(waitText.includes('would be refused by the risk table') && !waitText.includes('move it to rejected'), waitText)
  assert(json(['explain', shape, '--json'], { cwd: dir }).veto.settles === true, 'explain does not carry what accept would do')

  for (const [id, status, settles] of [[shape, 3, true], [preset, 4, true], [both, 3, true], [risky, 3, false], [gated, 3, false]]) {
    assert(rows[id].veto.settles === settles, `${id}: the preview says settles=${rows[id].veto.settles}`)
    const refused = runAny(['proposal', 'accept', id, '--json'], { cwd: dir })
    assert(refused.status === status, `accept ${id} exit=${refused.status}`)
    const inPending = fs.existsSync(path.join(root, 'proposals', 'pending', `${id}.json`))
    const inRejected = fs.existsSync(path.join(root, 'proposals', 'rejected', `${id}.json`))
    assert(inPending === !settles && inRejected === settles, `${id}: pending=${inPending} rejected=${inRejected}, predicted settles=${settles}`)
    if (settles) {
      const stored = JSON.parse(fs.readFileSync(path.join(root, 'proposals', 'rejected', `${id}.json`), 'utf8'))
      assert(stored.reasonCode === rows[id].veto.code, `accept stored ${stored.reasonCode}, the report predicted ${rows[id].veto.code}`)
    }
  }
})

check('the preview keeps no second copy of the checks `accept` makes', () => {
  // The order of checks lives in one function, `judgeProposal`, which `accept`
  // itself calls. A second copy in the preview is what drifts: this fails the
  // moment report.mjs reaches for a predicate of its own again, or the moment
  // accept grows one beside the shared judge.
  const preview = fs.readFileSync(path.join(ROOT, 'src', 'report.mjs'), 'utf8')
  for (const call of ['classify(', 'passesGate(', 'skillFence(', 'hydrateReplay(', 'assertProposalShape(', 'assertProposalSkillName(']) {
    assert(!preview.includes(call), `report.mjs calls ${call} itself`)
  }
  const source = fs.readFileSync(path.join(ROOT, 'src', 'proposal.mjs'), 'utf8')
  const accept = source.slice(source.indexOf("if (action === 'accept')"), source.indexOf("if (action === 'reject')"))
  assert(accept.includes('judgeProposal('), 'accept does not ask the shared judge')
  for (const call of ['classify(', 'passesGate(', 'skillFence(']) {
    assert(!accept.includes(call), `accept calls ${call} beside the shared judge`)
  }
})

check('a memory amend is refused by risk first, and by the fence where accept would write', () => {
  // Two questions look alike and are not: "would the page let me merge this"
  // (risk, which the human can wave through with --force) and "would the write
  // land on the row the proposal meant" (the entry's hash, which nothing waves
  // through). The first is what a preview shows; the second is what `accept`
  // checks at the moment it writes, and both come from `judgeProposal`.
  const dir = path.join(sandbox, 'fence')
  fs.mkdirSync(dir, { recursive: true })
  run(['init', '--json'], { cwd: dir })
  // These proposals cite `s-live`; the gate only vouches for a session the queue
  // holds, so the store has to hold one observation of it.
  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({ tool: 'claude-code', session: 's-live', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
  })
  const root = path.join(dir, '.nebis')
  const add = 'p-20261210-810'
  writeJson(path.join(root, 'proposals', 'pending', `${add}.json`), {
    ts: nowIso,
    id: add,
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'a claim an amend will try to rewrite',
    confidence: 'high',
    evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
  })
  run(['proposal', 'accept', add, '--json'], { cwd: dir })
  // The row the amendment means, with the wrong hash: the entry is there, and it
  // is not the one the proposal was written against.
  const merged = fs
    .readFileSync(path.join(root, 'memory.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((entry) => entry.status === 'merged' && entry.proposal === add)
  assert(merged !== undefined, 'the accepted claim is not in memory.jsonl')
  const amend = 'p-20261210-811'
  writeJson(path.join(root, 'proposals', 'pending', `${amend}.json`), {
    ts: nowIso,
    id: amend,
    scope: 'memory',
    action: 'amend',
    target: 'memory.jsonl',
    claim: 'a reworded claim',
    confidence: 'high',
    evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
    // The entry moved since this was written: the fence is what notices.
    memoryId: merged.id,
    baseHash: 'deadbeefcafe',
  })
  const report = json(['report', '--json'], { cwd: dir })
  const row = report.gate.pending.rows.find((entry) => entry.id === amend)
  assert(row?.veto?.type === 'risk', `the preview reached the fence before the risk table: ${JSON.stringify(row?.veto)}`)
  // The fence is the judge's answer too, not only the writer's: `accept --force`
  // and the preview ask the same function, so a proposal carried past the risk
  // table is settled by the same sentence either way.
  const amendProposal = JSON.parse(fs.readFileSync(path.join(root, 'proposals', 'pending', `${amend}.json`), 'utf8'))
  const judged = judgeProposal('project', amendProposal, { cwd: dir, config: {}, force: true })
  assert(judged.merge === false && judged.settle === true, JSON.stringify(judged))
  assert(judged.code === 'memory-base-hash-mismatch' && judged.type === 'target', JSON.stringify(judged))
  assert(judged.message === `${amend} rejected: ${judged.reason}`, judged.message)
  // The fence is reached only after `--force` carries it past the risk table,
  // and it is the same sentence the write path would have died with.
  const forced = runAny(['proposal', 'accept', amend, '--force', '--json'], { cwd: dir })
  assert(forced.status === 3, `accept --force exit=${forced.status}`)
  const stored = JSON.parse(fs.readFileSync(path.join(root, 'proposals', 'rejected', `${amend}.json`), 'utf8'))
  assert(stored.reasonCode === 'memory-base-hash-mismatch', JSON.stringify(stored.reasonCode))
  assert(/memory base hash mismatch/.test(stored.reason), stored.reason)
})

check('a pending skill with a cited run is judged on the run, not on its absence', () => {
  // The ordering bug this pins: `classify` reads `proposal.replay.verdict`, which
  // only exists after `hydrateReplay` — so classifying before hydrating reported
  // `replay-run-missing` for a proposal whose run was present, and its real
  // refusal (a measured tie, no noise floor) was never reached.
  const body = '---\nname: measured\ndescription: d\n---\n\nbody\n'
  const after = sha256(body).slice(0, 12)
  writeJson(path.join(store, 'replay', 'tasks', 'rt-measured.json'), {
    id: 'rt-measured',
    target: 'measured',
    runs: 3,
    score: { type: 'exit' },
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true' },
  })
  writeJson(path.join(store, 'replay', 'runs', 'r-measured.json'), {
    id: 'r-measured',
    task: 'rt-measured',
    target: 'measured',
    verdict: 'improved',
    runs: 3,
    runsRequested: 3,
    finished: nowIso,
    targetHash: null,
    candidateHash: after,
    executor: { type: 'local' },
    baseline: { passes: 0, runs: 3 },
    candidate: { passes: 3, runs: 3 },
  })
  writeJson(path.join(store, 'proposals', 'pending', 'p-20261210-802.json'), {
    ts: nowIso,
    id: 'p-20261210-802',
    scope: 'skill',
    action: 'add',
    target: 'measured',
    claim: 'a measured rule',
    confidence: 'high',
    evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
    risk: 'low',
    status: 'proposed',
    patch: { after: body },
    replay: { runId: 'r-measured' },
  })
  const report = json(['report', '--json'], { cwd: proj })
  const row = report.gate.pending.rows.find((entry) => entry.id === 'p-20261210-802')
  assert(row.veto !== null, 'a run with identical samples was predicted to pass')
  // The run is read: the refusal is about its measurement strength, not about a
  // missing file.
  assert(row.veto.code !== 'replay-run-missing', JSON.stringify(row.veto))
  assert(row.veto.type === 'gate', JSON.stringify(row.veto))
  const explained = json(['explain', 'p-20261210-802', '--json'], { cwd: proj })
  assert(explained.code === row.veto.code, `${explained.code} vs ${row.veto.code}`)
})

check('an unreadable file is named, never spread into characters', () => {
  // `warnings.push(...warnOf(err))` spread a string into characters: one torn
  // proposal turned the whole warning channel into a list of single letters, and
  // `[...new Set()]` then merged several broken files into one garbled "44 files".
  const broken = path.join(store, 'proposals', 'pending', 'p-20261210-900.json')
  writeJson(broken, { placeholder: 'will be replaced' })
  fs.writeFileSync(broken, 'this is not json\n')
  const torn = path.join(store, 'batches', 'b-20261210-torn.json')
  fs.writeFileSync(torn, '{oops\n')
  try {
    const report = json(['report', '--json'], { cwd: proj })
    assert(Array.isArray(report.warnings), 'warnings is not an array')
    assert(report.warnings.every((line) => typeof line === 'string' && line.length > 20), JSON.stringify(report.warnings))
    assert(report.warnings.some((line) => line.includes('p-20261210-900.json')), JSON.stringify(report.warnings))
    // The batch is named too, and counted as unreadable instead of as "no batches".
    assert(report.warnings.some((line) => line.includes('b-20261210-torn.json')), JSON.stringify(report.warnings))
    assert(report.reflection.batches.unreadable === 1, JSON.stringify(report.reflection.batches))
    const text = run(['report'], { cwd: proj })
    assert(/WARNING — 2 file\(s\) could not be read/.test(text), text.split('\n').slice(-6).join('\n'))
  } finally {
    fs.rmSync(broken, { force: true })
    fs.rmSync(torn, { force: true })
  }
})

check('filing and deciding are counted separately', () => {
  // A proposal filed four months ago and rejected today is a decision in this
  // window, not a filing. Counting it as both inflated the per-batch rate and put
  // work in the funnel that this window never produced.
  writeJson(path.join(store, 'proposals', 'rejected', 'p-20260601-001.json'), {
    ts: new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString(),
    id: 'p-20260601-001',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'an old claim decided today',
    evidence: [],
    risk: 'low',
    status: 'rejected',
    reason: 'below-noise-floor(delta=0.1, 2σ=0.2)',
    rejectedAt: nowIso,
  })
  const report = json(['report', '--json'], { cwd: proj })
  assert(report.gate.rejected.total >= 1, 'the decision is not counted')
  const createdInWindow = report.gate.rejected.byCode.find((row) => row.code === 'below-noise-floor')
  assert(createdInWindow.count >= 1, 'the fresh refusal is missing')
  // The filing is outside the window; the report must not claim it.
  const again = json(['report', '--days', '90', '--json'], { cwd: proj })
  const oldRow = again.gate.rejected.byCode.find((row) => row.code === 'below-noise-floor')
  assert(oldRow.count === createdInWindow.count, 'window size changed the count of a decision')
  const within = again.gate.filed
  const everything = json(['report', '--days', '3650', '--json'], { cwd: proj })
  assert(everything.gate.filed > within, `a 10-year window filed ${everything.gate.filed}, a 90-day one filed ${within}`)
})

check('the nested shapes a renderer depends on are pinned', () => {
  const report = json(['report', '--json'], { cwd: proj })
  const trace = json(['trace', 'p-20261201-010', '--json'], { cwd: proj })
  // A panel renders these; a renamed field would blank a row rather than fail a
  // build, so the nesting is part of the contract too. Each expectation names its
  // path, so a failure says which one moved instead of "undefined is not an object".
  const expectKeys = (value, expected, label) => {
    if (value === null || typeof value !== 'object') throw new Error(`${label} is ${String(value)}`)
    const actual = Object.keys(value).sort().join(',')
    if (actual !== expected) throw new Error(`${label}: ${actual}`)
  }
  expectKeys(report.capture, 'byTool,corrections,dropped,learnable,learnableRate,malformed,records,signals', 'capture')
  expectKeys(report.capture.dropped, 'byReason,total', 'capture.dropped')
  expectKeys(report.coverage, 'batches,queue,stats,usage', 'coverage')
  expectKeys(report.reflection, 'batch,batches,proposalsFiled,proposalsPerBatch', 'reflection')
  // The fixture has no open batch: the field is present and null, so a renderer
  // can read it without asking whether this kernel writes it.
  assert(report.reflection.batch === null, `reflection.batch=${JSON.stringify(report.reflection.batch)}`)
  // `fixtures` is beside the four buckets, not inside them: a proposal filed to
  // exercise the kernel is counted so the totals reconcile, and excluded from
  // every verdict above it.
  expectKeys(report.gate, 'filed,fixtures,merged,pending,recent,rejected,rolledBack', 'gate')
  assert(typeof report.gate.fixtures === 'number', `gate.fixtures=${JSON.stringify(report.gate.fixtures)}`)
  expectKeys(report.gate.recent, 'more,rows', 'gate.recent')
  expectKeys(
    report.gate.recent.rows[0],
    'action,advice,at,autoMerged,bucket,category,claim,code,forced,id,reason,reasonSource,risk,scope,target,tone',
    'gate.recent.rows[0]',
  )
  expectKeys(report.gate.pending.rows[0], 'action,ageDays,claim,confidence,id,risk,scope,target,veto', 'gate.pending.rows[0]')
  // The verdict carries the sentence a reader can act on, and the row carries
  // the text the proposal proposes: without them a panel can only show a code.
  expectKeys(report.gate.pending.rows[0].veto, 'advice,category,code,detail,settles,tone,type', 'gate.pending.rows[0].veto')
  expectKeys(report.gate.rejected.byCode[0], 'advice,category,code,count,example,label,lastAt,tone', 'gate.rejected.byCode[0]')
  expectKeys(
    report.history,
    'batches,days,from,learnable,productiveBatches,records,replayRuns,reports,rows,rowsInsideWindow,signals,to',
    'history',
  )
  expectKeys(
    trace,
    'bucket,evidence,format,formatVersion,found,gaps,generatedAt,history,kernel,kind,locale,merge,proposal,reads,ref,refusal,refusalAgeDays,storeScope,warnings',
    'trace',
  )
  expectKeys(
    trace.proposal,
    'action,afterHash,appliedAt,beforeHash,claim,confidence,escalate,forced,id,kind,memoryId,overrode,reason,rejectedAt,risk,rolledBackAt,scope,status,target,ts',
    'trace.proposal',
  )
  // Names are not enough: the panel reads these values, so a field that keeps its
  // name and changes type blanks a row instead of failing a build. The probes are
  // the contract's own (`json-contract.mjs`), run here against a store with a
  // waiting proposal, a decision and a refusal — the smoke fixture has none of
  // those, so every `[]` probe there would pass without looking at anything.
  for (const [name, payload] of [
    ['report', report],
    ['trace', trace],
    ['explain', json(['explain', 'p-20261201-021', '--json'], { cwd: proj })],
  ]) {
    const wrong = probePayload(payload, JSON_CONTRACT[name].probes)
    assert(wrong.length === 0, `${name}: ${wrong.slice(0, 4).join('; ')}`)
  }
  // A probe list that is empty, or a walker that accepted everything, would be the
  // vacuous check this replaces: both are asserted to be able to fail.
  assert(JSON_CONTRACT.report.probes.length > 50, `report has ${JSON_CONTRACT.report.probes.length} probes`)
  assert(!fitsKind(3, 'string') && !fitsKind('x', 'number') && !fitsKind(null, 'enum:a|b') && fitsKind(null, 'string|null'), 'the walker accepts what it should not')
  assert(!fitsKind([1], 'string[]') && !fitsKind({}, 'array') && !fitsKind([], 'object'), 'array and object are not distinguished')
})

check('a written report is one file, and it needs nothing to open', () => {
  // The artifact is for somebody who is not at the terminal: it must open on a
  // machine that has neither the store nor a network, carry no script, and hold
  // the same numbers the payload does. Its claims come from transcripts, and this
  // is the one place a reader will not be expecting them.
  const dir = path.join(sandbox, 'written')
  fs.mkdirSync(dir, { recursive: true })
  run(['init', '--json'], { cwd: dir })
  writeJson(path.join(dir, '.nebis', 'proposals', 'pending', 'p-20261210-820.json'), {
    ts: nowIso,
    id: 'p-20261210-820',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'a claim with <img src=x onerror=alert(1)> in it',
    confidence: 'high',
    evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
  })
  writeJson(path.join(dir, '.nebis', 'proposals', 'rejected', 'p-20261210-821.json'), {
    ts: nowIso,
    id: 'p-20261210-821',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'a claim a person refused',
    evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
    status: 'rejected',
    reason: 'not the change I wanted',
    reasonCode: 'manual',
    reasonSource: 'human',
    rejectedAt: nowIso,
  })
  writeJson(path.join(dir, '.nebis', 'proposals', 'rejected', 'p-20261210-822.json'), {
    ts: nowIso,
    id: 'p-20261210-822',
    scope: 'skill',
    action: 'amend',
    target: 'demo',
    claim: 'a claim the gate refused',
    evidence: [],
    status: 'rejected',
    reason: 'below-noise-floor(delta=0.03, 2σ=0.08)',
    reasonCode: 'below-noise-floor',
    reasonSource: 'kernel',
    rejectedAt: nowIso,
  })
  const report = json(['report', '--write', '--json'], { cwd: dir })
  const written = report.written
  assert(written !== null && typeof written === 'object', JSON.stringify(report.written))
  assert(typeof written.path === 'string' && written.path.includes(path.join('.nebis', 'reports')), written.path)
  assert(typeof written.bytes === 'number' && written.bytes > 500, `bytes=${written.bytes}`)
  const html = fs.readFileSync(written.path, 'utf8')
  assert(html.startsWith('<!doctype html>'), html.slice(0, 40))
  // Nothing to load and nothing to run: a page that fetches something is blank
  // in the room it was carried into.
  assert(!/<script/i.test(html), 'the artifact carries a script')
  assert(!/https?:\/\//.test(html), 'the artifact points at a network location')
  assert(!/<link\b|<iframe\b/i.test(html), 'the artifact loads something')
  // The numbers on the page are the payload's numbers.
  assert(html.includes(`${report.capture.records} turns`), 'the capture count is missing')
  assert(html.includes('p-20261210-820'), 'the waiting proposal is missing')
  // The page may be printed or sent, so the store's absolute path — and the home
  // directory in it — is not on it. The header names the scope; the footer names
  // the format, and neither carries a machine's path.
  assert(!html.includes(report.store.path), 'the page carries the store path, and with it a home directory')
  assert(html.includes('user scope') || html.includes('project scope'), 'the page does not say which store it describes')
  // And the claim is text, not markup.
  assert(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the claim was not escaped')
  assert(!html.includes('<img'), 'the claim became markup in the artifact')

  // The document is written in the payload's language. A Chinese report under
  // English headings is the mixing the kernel spends effort avoiding: the refusal
  // advice in the payload is already Chinese, so the labels around it must be too.
  const zh = json(['report', '--write', '--locale', 'zh', '--json'], { cwd: dir })
  const zhHtml = fs.readFileSync(zh.written.path, 'utf8')
  const zhText = zhHtml.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  assert(zhText.includes('这条循环') && zhText.includes('本窗口的裁决') && zhText.includes('等一个人处理'), `the Chinese page is not in Chinese: ${zhText.slice(0, 240)}`)
  assert(!zhText.includes('the loop') && !zhText.includes('decided in this window'), `the Chinese page carries English headings: ${zhText.slice(0, 240)}`)
  assert(!zhText.includes('/Users/') && !zhText.includes(home), 'the page carries the store path, and with it a home directory')
  // Why a decision was made, in the form that is true: a person's words when a
  // person refused it (not the kernel's word for "a human did it"), the kernel's
  // code when the kernel did.
  assert(zhText.includes('not the change I wanted'), 'the person\'s reason is missing from the page')
  assert(!zhHtml.includes('<code>manual</code>'), 'a human refusal is labelled with the kernel code for it')
  assert(zhHtml.includes('<code>below-noise-floor</code>'), 'a kernel refusal lost its code')
  assert(zhText.includes('已拒绝') && !zhText.includes('rejected '), 'the decision words are not translated')

  // A second write in the same second does not overwrite the first: the file
  // somebody is about to send must not change under them.
  const again = json(['report', '--write', '--json'], { cwd: dir })
  assert(again.written.path !== written.path, 'the second write overwrote the first')
  assert(fs.existsSync(written.path) && fs.existsSync(again.written.path), 'a write removed the earlier file')

  // The text view says where it went, and a run without --write writes nothing.
  const reports = path.join(dir, '.nebis', 'reports')
  const before = fs.readdirSync(reports).length
  const text = run(['report', '--write'], { cwd: dir })
  assert(text.includes('written to ') && text.includes('.html'), text.slice(-200))
  assert(fs.readdirSync(reports).length === before + 1, 'the text view did not write the file it reported')
  const plain = json(['report', '--json'], { cwd: dir })
  assert(!('written' in plain), 'a report without --write claimed to have written a file')
  assert(fs.readdirSync(reports).length === before + 1, 'a report without --write wrote a file')

  // Retention: `gc` is the only thing that removes them, and it says so.
  const old = path.join(reports, 'report-old.html')
  fs.writeFileSync(old, '<!doctype html>\n')
  const aged = Date.now() - 200 * 24 * 60 * 60 * 1000
  fs.utimesSync(old, new Date(aged), new Date(aged))
  const collected = json(['gc', '--write', '--json'], { cwd: dir })
  assert(collected.removed.some((file) => file.endsWith('report-old.html')), JSON.stringify(collected.removed))
  assert(!fs.existsSync(old), 'an expired report was not pruned')
  assert(fs.existsSync(written.path), 'gc pruned a report inside the retention window')
})

check('the text view is the payload, not a second computation', () => {
  const text = run(['report'], { cwd: proj })
  const report = json(['report', '--json'], { cwd: proj })
  assert(text.includes(`${report.capture.records} turns`), 'the turn count is not the payload count')
  assert(text.includes(`${report.gate.rejected.total} rejected`), 'the rejected count disagrees')
  for (const row of report.gate.rejected.byCode) {
    assert(text.includes(row.code), `${row.code} is in the payload but not on screen`)
  }
  assert(/would pass/.test(text), 'the pending verdict is missing from the text view')
})

check('--days moves the window, and the coverage says so', () => {
  const narrow = json(['report', '--days', '1', '--json'], { cwd: proj })
  const wide = json(['report', '--days', '3650', '--json'], { cwd: proj })
  assert(narrow.days === 1 && wide.days === 3650, `${narrow.days}/${wide.days}`)
  // One day of queue against a ten-year window cannot be a complete window, and
  // the coverage block is what stops the reader from reading the zeros as facts.
  assert(wide.coverage.queue.complete === false, JSON.stringify(wide.coverage.queue))
  const text = run(['report', '--days', '3650'], { cwd: proj })
  assert(/lower bound/.test(text), 'an incomplete window was not called a lower bound')
})

check('a store with no queue says why every stage is zero', () => {
  const empty = path.join(sandbox, 'empty')
  fs.mkdirSync(empty, { recursive: true })
  run(['init', '--json'], { cwd: empty })
  const text = run(['report'], { cwd: empty })
  assert(/no queued turns at all/.test(text), text)
  const report = json(['report', '--json'], { cwd: empty })
  assert(report.capture.records === 0 && report.coverage.queue.complete === null, JSON.stringify(report.coverage.queue))
})

/* -------------------------------------------------- decisions and the open batch */

check('recent decisions name what the gate decided, not only how many', () => {
  const report = json(['report', '--json'], { cwd: proj })
  const recent = report.gate.recent
  // Every decision in the window, and nothing decided outside it. The fixture
  // has fewer than the listing cap, so the list is the whole population.
  const decided = report.gate.merged.total + report.gate.rejected.total + report.gate.rolledBack.total
  assert(recent.rows.length === decided && recent.more === 0, JSON.stringify({ rows: recent.rows.length, more: recent.more, decided }))
  const byId = Object.fromEntries(recent.rows.map((row) => [row.id, row]))
  const mergedRow = byId['p-20261201-001']
  assert(mergedRow?.bucket === 'merged' && mergedRow.forced === true && mergedRow.autoMerged === false, JSON.stringify(mergedRow))
  // Only a rejection carries a refusal; a merged proposal given one would be a
  // decision that was never made.
  assert(mergedRow.code === null, `a merged proposal was given a refusal: ${mergedRow.code}`)
  const refused = byId['p-20261201-010']
  assert(refused?.bucket === 'rejected' && refused.code === 'below-noise-floor', JSON.stringify(refused))
  // The category, the tone and the sentence travel with the code, as they do
  // in `byCode`: a renderer that kept its own table would drift.
  assert(refused.category === 'quality' && refused.tone === 'expected', `${refused.category} / ${refused.tone}`)
  assert(typeof refused.advice === 'string' && refused.advice.length > 0, 'no advice for a known code')
  assert(mergedRow.tone === null && mergedRow.category === null && mergedRow.advice === null, 'a merged proposal was given a refusal')
  assert(refused.claim === 'legacy rejection with a measurable reason', refused.claim)
  assert(typeof refused.at === 'string' && refused.at.endsWith('Z'), `at=${refused.at}`)
  // The text view prints the same rows the payload carries.
  const text = run(['report'], { cwd: proj })
  assert(text.includes('recent decisions') && text.includes('p-20261201-001'), 'the text view omits the recent decisions')
  assert(text.includes('below-noise-floor'), 'the text view omits a refusal code')
})

check('recent decisions are newest first, a rollback counts from the day it was rolled back, and an unreadable time goes last', () => {
  const dir = path.join(sandbox, 'ordered')
  fs.mkdirSync(dir, { recursive: true })
  run(['init', '--json'], { cwd: dir })
  const root = path.join(dir, '.nebis')
  const hoursAgo = (h) => new Date(Date.now() - h * 3600000).toISOString()
  const stamps = { merged: hoursAgo(5), rejected: hoursAgo(3), applied: hoursAgo(9), rolledBack: hoursAgo(1) }
  const proposal = (id, extra) => ({
    id,
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: `claim ${id}`,
    confidence: 'high',
    evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
    ...extra,
  })
  writeJson(path.join(root, 'proposals', 'merged', 'p-20261201-301.json'), proposal('p-20261201-301', { ts: stamps.merged, appliedAt: stamps.merged, status: 'merged', reason: 'accepted' }))
  writeJson(
    path.join(root, 'proposals', 'rejected', 'p-20261201-302.json'),
    proposal('p-20261201-302', { ts: hoursAgo(4), rejectedAt: stamps.rejected, status: 'rejected', reason: 'not this one', reasonSource: 'human', reasonCode: 'manual' }),
  )
  // Merged long ago, rolled back an hour ago: the decision is the rollback, and
  // the row sorts by it — the precedence `decidedWhen` exists for.
  writeJson(
    path.join(root, 'proposals', 'rolled_back', 'p-20261201-303.json'),
    proposal('p-20261201-303', { ts: stamps.applied, appliedAt: stamps.applied, rolledBackAt: stamps.rolledBack, status: 'rolled_back', reason: 'nobody read it' }),
  )
  // No readable decision time at all.
  writeJson(path.join(root, 'proposals', 'merged', 'p-20261201-304.json'), proposal('p-20261201-304', { status: 'merged' }))

  const report = json(['report', '--json'], { cwd: dir })
  const ids = report.gate.recent.rows.map((row) => row.id)
  assert(ids.join(',') === 'p-20261201-303,p-20261201-302,p-20261201-301,p-20261201-304', ids.join(','))
  const rows = Object.fromEntries(report.gate.recent.rows.map((row) => [row.id, row]))
  assert(rows['p-20261201-303'].at === stamps.rolledBack, `the rollback is dated ${rows['p-20261201-303'].at}`)
  assert(rows['p-20261201-302'].at === stamps.rejected && rows['p-20261201-301'].at === stamps.merged, 'a decision lost its time')
  assert(rows['p-20261201-304'].at === null, `an unreadable time became ${rows['p-20261201-304'].at}`)
  // A person's refusal is marked as theirs, and a rollback has no refusal.
  assert(rows['p-20261201-302'].reasonSource === 'human' && rows['p-20261201-302'].code === 'manual', JSON.stringify(rows['p-20261201-302']))
  assert(rows['p-20261201-303'].code === null && rows['p-20261201-303'].reason === 'nobody read it', JSON.stringify(rows['p-20261201-303']))
  // The text view says "unknown" where the payload has null.
  assert(run(['report'], { cwd: dir }).includes('date unknown'), 'the text view prints a blank date for an unknown time')
})

check('the recent list is capped, and says how many it left out', () => {
  const many = path.join(sandbox, 'many')
  fs.mkdirSync(many, { recursive: true })
  run(['init', '--json'], { cwd: many })
  fs.writeFileSync(path.join(many, '.nebis', 'config.json'), JSON.stringify({ MAX_PROPOSALS_PER_BATCH: 50 }, null, 2) + '\n')
  for (let i = 1; i <= 12; i += 1) {
    const id = `p-20261201-${String(100 + i)}`
    const file = path.join(sandbox, `${id}.json`)
    fs.writeFileSync(
      file,
      JSON.stringify({
        id,
        scope: 'memory',
        action: 'add',
        target: 'memory.jsonl',
        claim: `claim ${i}`,
        confidence: 'high',
        evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
      }),
    )
    run(['propose', '--file', file, '--json'], { cwd: many })
    run(['proposal', 'reject', id, '--reason', `no ${i}`, '--json'], { cwd: many })
  }
  const report = json(['report', '--json'], { cwd: many })
  assert(report.gate.rejected.total === 12, `rejected=${report.gate.rejected.total}`)
  const recent = report.gate.recent
  assert(recent.rows.length === 10 && recent.more === 2, JSON.stringify({ rows: recent.rows.length, more: recent.more }))
  const times = recent.rows.map((row) => row.at)
  assert(times.every((at, index) => index === 0 || at <= times[index - 1]), JSON.stringify(times))
  // A human refusal keeps the person's words and is not classified into the
  // kernel's vocabulary.
  assert(recent.rows.every((row) => row.code === 'manual' && /^no \d+$/.test(row.reason)), JSON.stringify(recent.rows[0]))
  const text = run(['report'], { cwd: many })
  assert(text.includes('… 2 more'), 'the text view does not say the list was capped')
})

check('an open batch says where in the loop a person is, and --done records the same count', () => {
  const dir = path.join(sandbox, 'open')
  fs.mkdirSync(dir, { recursive: true })
  run(['init', '--json'], { cwd: dir })
  const root = path.join(dir, '.nebis')
  const created = new Date(Date.now() - 2 * 3600000).toISOString()
  writeJson(path.join(root, 'batch.json'), {
    id: 'b-20261210-open',
    created,
    reason: 'manual',
    since: created,
    records: [record('s-live')],
    attempts: 0,
  })

  let report = json(['report', '--json'], { cwd: dir })
  const open = report.reflection.batch
  assert(open !== null, 'the open batch is missing from the report')
  const keys = Object.keys(open).sort().join(',')
  assert(keys === 'ageHours,attempts,created,id,lastAttempt,produced,producedUnknown,records', keys)
  assert(open.id === 'b-20261210-open' && open.records === 1 && open.attempts === 0, JSON.stringify(open))
  assert(open.ageHours === 2, `ageHours=${open.ageHours}`)
  assert(open.produced === 0 && open.producedUnknown === 0 && open.lastAttempt === null, JSON.stringify(open))
  const openText = run(['report'], { cwd: dir })
  assert(openText.includes('open b-20261210-open'), 'the text view omits the open batch')
  // It belongs under the stage it is part of, not at the end of the block.
  assert(openText.indexOf('open b-20261210-open') > openText.indexOf('reflection ') && openText.indexOf('open b-20261210-open') < openText.indexOf('gate '), 'the open batch is not under reflection')

  // A proposal written after the batch opened is part of what it produced.
  const file = path.join(sandbox, 'in-batch.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261201-200',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      claim: 'from the open batch',
      confidence: 'high',
      evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
    }),
  )
  run(['propose', '--file', file, '--json'], { cwd: dir })
  report = json(['report', '--json'], { cwd: dir })
  assert(report.reflection.batch.produced === 1, JSON.stringify(report.reflection.batch))

  // A proposal whose `ts` cannot be read may or may not belong to this batch:
  // it is counted as unplaced, not as either answer.
  writeJson(path.join(root, 'proposals', 'merged', 'p-20261201-202.json'), {
    id: 'p-20261201-202',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'no timestamp',
    evidence: [],
    status: 'merged',
  })
  report = json(['report', '--json'], { cwd: dir })
  assert(report.reflection.batch.produced === 1 && report.reflection.batch.producedUnknown === 1, JSON.stringify(report.reflection.batch))
  assert(run(['report'], { cwd: dir }).includes('1 could not be placed'), 'the text view does not admit the unplaced proposal')

  // `nebis reflect` on an open batch is an attempt, and the report says so.
  run(['reflect', '--json'], { cwd: dir })
  report = json(['report', '--json'], { cwd: dir })
  assert(report.reflection.batch.attempts === 1, JSON.stringify(report.reflection.batch))
  assert(typeof report.reflection.batch.lastAttempt === 'string', 'the last attempt is not stamped')

  // The number the report shows before the batch closes is the number `--done`
  // records: one definition, or "this batch produced nothing" would mean two
  // different things on the two screens.
  const before = report.reflection.batch.produced
  const closed = json(['reflect', '--done', '--json'], { cwd: dir })
  assert(closed.produced === before, `report said ${before}, --done recorded ${closed.produced}`)
  report = json(['report', '--json'], { cwd: dir })
  assert(report.reflection.batch === null, 'a closed batch is still reported as open')

  // A torn batch.json is a warning, not a missing batch and not a crash.
  fs.writeFileSync(path.join(root, 'batch.json'), '{not json')
  report = json(['report', '--json'], { cwd: dir })
  assert(report.reflection.batch === null, 'a torn batch.json was reported as an open batch')
  assert(report.warnings.some((line) => /batch\.json could not be read/.test(line)), JSON.stringify(report.warnings))

  // A batch whose `created` cannot be read: nothing can be placed, and the
  // report says so rather than printing zero.
  writeJson(path.join(root, 'batch.json'), { id: 'b-20261210-undated', created: 'not a date', records: [], attempts: 0 })
  report = json(['report', '--json'], { cwd: dir })
  assert(report.reflection.batch.produced === null && report.reflection.batch.ageHours === null, JSON.stringify(report.reflection.batch))
  assert(run(['report'], { cwd: dir }).includes('produced unknown'), 'the text view prints nothing for an unknown count')
  // …and `--done` still closes it with `produced: null`, even with a torn
  // proposal file in the store: the null case lists nothing.
  fs.writeFileSync(path.join(root, 'proposals', 'pending', 'p-20261201-201.json'), '{not json')
  const closedUndated = json(['reflect', '--done', '--json'], { cwd: dir })
  assert(closedUndated.produced === null, `produced=${closedUndated.produced}`)
  assert(!fs.existsSync(path.join(root, 'batch.json')), 'the undated batch was not closed')
  fs.rmSync(path.join(root, 'proposals', 'pending', 'p-20261201-201.json'))

  // What `reflect --done` calls corrupt is not an open batch here either.
  for (const bad of ['[]', JSON.stringify({ id: 'Batch-Uppercase', created, records: [] })]) {
    fs.writeFileSync(path.join(root, 'batch.json'), bad)
    report = json(['report', '--json'], { cwd: dir })
    assert(report.reflection.batch === null, `a corrupt batch.json was reported as open: ${bad}`)
    assert(report.warnings.some((line) => /not a usable batch/.test(line)), JSON.stringify(report.warnings))
  }
  fs.rmSync(path.join(root, 'batch.json'))
})

/* ------------------------------------------------------------------- gc stats */
check('gc records what it prunes, and the report reads it back', () => {
  const old = isoDay(-200)
  writeQueueDay(old, [
    record('s-old-1'),
    record('s-old-2', { signals: [] }),
    record('s-old-3', { signals: [{ type: 'S2', name: 'correction', count: 1, categories: { explicit: 1 } }] }),
  ])
  // The store reports the window it holds; the old day is outside it.
  assert(!json(['report', '--json'], { cwd: proj }).coverage.queue.complete === false, 'coverage flip')

  const dry = json(['gc', '--json'], { cwd: proj })
  assert(dry.dryRun === true, 'a bare gc wrote something')
  assert(dry.stats.planned >= 1, `nothing planned: ${JSON.stringify(dry.stats)}`)
  assert(dry.stats.recorded === 0, 'a dry run claimed to have written rows')
  assert(!fs.existsSync(path.join(store, 'stats', 'daily.jsonl')), 'a dry run wrote the stats file')

  const applied = json(['gc', '--write', '--json'], { cwd: proj })
  assert(applied.stats.recorded >= 1, `nothing recorded: ${JSON.stringify(applied.stats)}`)
  assert(fs.existsSync(path.join(store, 'stats', 'daily.jsonl')), 'gc did not write the stats file')

  const rows = fs
    .readFileSync(path.join(store, 'stats', 'daily.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const day = rows.find((row) => row.kind === 'queue-day' && row.date === old)
  assert(day, `no row for ${old}: ${JSON.stringify(rows)}`)
  assert(day.records === 3, `records=${day.records}`)
  assert(day.learnable === 2, `learnable=${day.learnable}`)
  // Counts only: the sessions it described are gone, on purpose.
  assert(!JSON.stringify(day).includes('s-old-1'), 'the stats row kept an identity retention was asked to remove')

  const report = json(['report', '--json'], { cwd: proj })
  assert(report.history.records === 3, `history=${report.history.records}`)
  assert(report.history.days === 1, `history days=${report.history.days}`)
  assert(report.history.from === old, `from=${report.history.from}`)
  // And the window itself did not start counting deleted rows.
  assert(report.capture.records === 3, `deleted turns leaked into the window: ${report.capture.records}`)
  assert(/history before the retained window/.test(run(['report'], { cwd: proj })), 'the text view omits the history')
})

check('a pruned day inside the requested window is called a lower bound', () => {
  // The day pruned above is 200 days old, so a 365-day window covers it: the
  // window's own count is now missing it, and saying so is the difference
  // between a lower bound and a wrong total.
  const report = json(['report', '--days', '365', '--json'], { cwd: proj })
  assert(report.history.rowsInsideWindow === 1, JSON.stringify(report.history))
  assert(
    report.warnings.some((warning) => /lower bound/.test(warning)),
    `no lower-bound warning: ${JSON.stringify(report.warnings)}`,
  )
})

/* ------------------------------------------------------------------ stamping */

check('a human rejection is stamped as human, not classified', () => {
  const pending = path.join(store, 'proposals', 'pending', 'p-20261201-020.json')
  assert(fs.existsSync(pending), 'the pending fixture is gone')
  run(['proposal', 'reject', 'p-20261201-020', '--reason', 'not now', '--json'], { cwd: proj })
  const stored = JSON.parse(fs.readFileSync(path.join(store, 'proposals', 'rejected', 'p-20261201-020.json'), 'utf8'))
  assert(stored.reasonCode === 'manual', `reasonCode=${stored.reasonCode}`)
  assert(stored.reasonSource === 'human', `reasonSource=${stored.reasonSource}`)
  assert(stored.reasonCategory === 'manual', `reasonCategory=${stored.reasonCategory}`)
  const refusal = refusalOfProposal(stored)
  assert(refusal.code === 'manual' && refusal.tone === 'expected', JSON.stringify(refusal))
})

check('a kernel rejection is stamped where the proposal moves', () => {
  // A skill amendment whose body changed after it was filed is refused by the
  // hash fence — one of the nine `moveProposal(… 'rejected')` sites, and the one
  // an operator can trigger from the command line.
  writeSkill('guarded', '---\nname: guarded\ndescription: first body\n---\n\nbody v1\n')
  const before = JSON.stringify({ id: 'p-20261201-030', scope: 'skill', action: 'amend', target: 'guarded', claim: 'tighten the rule', confidence: 'high', evidence: [{ session: 's-live', step: 1, signal: 'S1' }], patch: { after: '---\nname: guarded\ndescription: second body\n---\n\nbody v2\n' } })
  const file = path.join(sandbox, 'amend.json')
  fs.writeFileSync(file, before)
  run(['propose', '--file', file, '--json'], { cwd: proj })
  // The body moves under the proposal.
  writeSkill('guarded', '---\nname: guarded\ndescription: edited by hand\n---\n\nbody v2\n')
  const result = runAny(['proposal', 'accept', 'p-20261201-030', '--json'], { cwd: proj })
  assert(result.status === 3, `expected a rule refusal (3), got ${result.status}: ${result.stderr}`)
  const stored = JSON.parse(fs.readFileSync(path.join(store, 'proposals', 'rejected', 'p-20261201-030.json'), 'utf8'))
  assert(stored.reasonCode === 'base-hash-mismatch', `reasonCode=${stored.reasonCode}`)
  assert(stored.reasonCategory === 'stale', `reasonCategory=${stored.reasonCategory}`)
})

check('the derivation is the same in the writer and the reader', () => {
  // One table: a code the writer stamps must be the code the reader derives for
  // the same sentence, or a report of old and new refusals would split one
  // reason into two rows.
  const cases = [
    ['below-noise-floor(delta=0.1, 2σ=0.2)', 'below-noise-floor', 'quality'],
    ['replay-candidate-mismatch(run=r-1, proposal=abc)', 'replay-candidate-mismatch', 'evidence'],
    ['second-control-layer(reviewer-instruction): a body may not …', 'second-control-layer', 'policy'],
    ['skill-count-exceeds-max(16/15)', 'skill-count-exceeds-max', 'budget'],
    ['proposal needs a non-empty claim', 'proposal-incomplete', 'malformed'],
    ['proposal has no evidence — proposals without evidence are discarded by rule', 'proposal-without-evidence', 'malformed'],
    ['evidence[0].session is required', 'evidence-invalid', 'malformed'],
    ['manual', 'manual', 'manual'],
    ['repeat-rejected(3)', 'repeat-rejected', 'repeat'],
  ]
  for (const [reason, code, category] of cases) {
    const refused = refusalOf(reason)
    assert(refused.code === code, `${reason} -> ${refused.code}, expected ${code}`)
    assert(refused.category === category, `${reason} -> ${refused.category}, expected ${category}`)
    assert(
      refusalOfProposal({ reasonCode: code, reason }).category === category,
      `${code} lost its category when read back`,
    )
  }
  // An unrecognised sentence keeps its first clause rather than being guessed.
  assert(refusalOf('something-new: nobody wrote a rule').code === 'something-new', refusalOf('something-new: nobody wrote a rule').code)
})

/* -------------------------------------------------------------------- trace */

check('trace shows one proposal from evidence to reads', () => {
  // The proposal is decided by the real command, so the ledger and the merge are
  // the ones the kernel wrote rather than a fixture's idea of them.
  const file = path.join(sandbox, 'memory.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261201-040',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      claim: 'a claim worth tracing',
      confidence: 'high',
      evidence: [{ session: 's-live', step: 1, signal: 'S1' }],
    }),
  )
  run(['propose', '--file', file, '--json'], { cwd: proj })
  run(['proposal', 'accept', 'p-20261201-040', '--json'], { cwd: proj })
  run(['usage', 'proposal', 'p-20261201-040', '--json'], { cwd: proj })

  const trace = json(['trace', 'p-20261201-040', '--json'], { cwd: proj })
  assert(trace.format === 'nebis.trace' && trace.kind === 'proposal', JSON.stringify({ format: trace.format, kind: trace.kind }))
  assert(trace.found === true && trace.bucket === 'merged', JSON.stringify({ found: trace.found, bucket: trace.bucket }))
  assert(trace.evidence.length === 1, `evidence=${trace.evidence.length}`)
  assert(trace.evidence[0].observed === true, 'the queue holds this session but the trace says it does not')
  assert(trace.evidence[0].producedSignal === true, 'the signal the proposal cites was not seen as produced')
  assert(trace.merge?.kind === 'memory' && trace.merge?.lifecycle === 'active', JSON.stringify(trace.merge))
  assert(trace.reads.count === 1, `reads=${trace.reads.count}`)
  assert(trace.history.some((row) => row.event === 'proposal:merged'), JSON.stringify(trace.history))
  const text = run(['trace', 'p-20261201-040'], { cwd: proj })
  assert(/memory\s+m-/.test(text), 'the text view omits the merged memory row')
  assert(/proposal:merged/.test(text), 'the text view omits the ledger line')
})

check('trace never invents a link a pruned file would have provided', () => {
  const trace = json(['trace', 'p-20261201-010', '--json'], { cwd: proj })
  assert(trace.bucket === 'rejected', `bucket=${trace.bucket}`)
  // A hand-written proposal has no ledger line, and the trace says which that is
  // instead of leaving the history silently empty.
  assert(trace.gaps.some((gap) => /ledger has no entry/.test(gap)), JSON.stringify(trace.gaps))
  // Its refusal is named by code, with the sentence a reader can act on.
  assert(trace.refusal?.code === 'below-noise-floor', JSON.stringify(trace.refusal))
  assert(typeof trace.refusal.advice === 'string' && trace.refusal.advice.length > 0, 'no advice for a known code')
})

check('trace of a skill lists versions, proposals and reads', () => {
  const trace = json(['trace', 'demo-skill', '--json'], { cwd: proj })
  assert(trace.kind === 'skill' && trace.found === true, JSON.stringify({ kind: trace.kind, found: trace.found }))
  assert(trace.skill.live.scope === 'project', `live scope=${trace.skill.live.scope}`)
  assert(trace.skill.reads.count === 1, `reads=${trace.skill.reads.count}`)
  assert(Array.isArray(trace.skill.versions) && trace.skill.versions.length === 0, 'a hand-written skill got versions')
  const text = run(['trace', 'demo-skill'], { cwd: proj })
  assert(/reads\s+1/.test(text), text)
})

check('trace of a session shows turns, batches and the proposals they produced', () => {
  const trace = json(['trace', 's-live', '--json'], { cwd: proj })
  assert(trace.kind === 'session' && trace.found === true, JSON.stringify({ kind: trace.kind, found: trace.found }))
  assert(trace.session.records.length === 2, `records=${trace.session.records.length}`)
  assert(trace.session.learnable === true, 'a session with S1/S2 was reported as not learnable')
  assert(trace.session.batches.some((batch) => batch.id === 'b-20261201-aaa'), JSON.stringify(trace.session.batches))
  assert(
    trace.session.proposals.some((proposal) => proposal.id === 'p-20261201-040'),
    JSON.stringify(trace.session.proposals.map((proposal) => proposal.id)),
  )
})

check('trace of a session the store never saw says which of the three reasons it is', () => {
  const result = runAny(['trace', 's-never-seen', '--json'], { cwd: proj })
  assert(result.status === 2, `exit=${result.status}`)
  const payload = JSON.parse(result.stdout)
  assert(payload.error && payload.code === 2, JSON.stringify(payload))
  assert(/never recorded here, recorded into another store, or pruned/.test(payload.error), payload.error)
  // One document on stdout, never two: the failure shape is the same everywhere.
  assert(result.stdout.trim().split('\n{').length === 1, 'two JSON documents were printed')
})

check('neither command reads a store that does not exist', () => {
  const bare = path.join(sandbox, 'no-store')
  fs.mkdirSync(bare, { recursive: true })
  for (const command of [['report'], ['trace', 'x']]) {
    const result = runAny([...command, '--json'], { cwd: bare })
    // `scope` resolves to `user` outside a repository, and that store does not
    // exist either — the point is the refusal, not which scope it names.
    assert(result.status === 2, `${command[0]} exit=${result.status}`)
    assert(/run nebis init first/.test(result.stderr), result.stderr)
  }
})

check('trace refuses a bare invocation', () => {
  const result = runAny(['trace', '--json'], { cwd: proj })
  assert(result.status === 2, `exit=${result.status}`)
  assert(/needs a proposal id/.test(result.stderr), result.stderr)
})

fs.rmSync(sandbox, { recursive: true, force: true })
process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
process.exit(failed > 0 ? 1 : 0)
