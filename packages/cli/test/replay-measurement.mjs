import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { dockerArgs, runReplay, validateReplayTask } from '../dist/replay.js'
import { passesGate, runBlocker } from '../dist/risk.js'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-replay-measurement-'))
const home = path.join(root, 'home')
const cwd = path.join(root, 'project')
const env = { ...process.env, HOME: home, USERPROFILE: home }
delete env.DSH_PROFILE_DIR
delete env.NEBIS_REMOTE_DIR
delete env.NEBIS_TEAM_DIR
const file = (name) => path.join(cwd, name)
const put = (name, value) => fs.writeFileSync(file(name), typeof value === 'string' ? value : JSON.stringify(value))
const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12)
function invoke(args, { status = 0, input } = {}) {
  const result = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, env, encoding: 'utf8', input })
  assert.equal(result.status, status, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`)
  return status ? result.stderr : JSON.parse(result.stdout)
}

const before = '---\nname: probe\ndescription: 检查步骤\n---\n读取输入。\n'
const after = before + '核对结果。\n'
const cmd = 'node check.mjs'
const task = {
  id: 'rt-probe', target: 'probe', input: 'artifact-stdin', score: { type: 'exit' },
  baseline: { cmd, artifact: 'before file.md' }, candidate: { cmd, artifact: 'after.md' },
  contract: {
    evaluatorPath: 'check.mjs',
    assertions: [{ id: 'candidate-behavior', description: 'candidate passes the check', required: true }],
    minAssertions: 1,
    receipt: { format: 'nebis-evaluator-receipt/v1', required: true },
  },
}
const validate = (changes = {}) => validateReplayTask({ ...task, ...changes }, task.id)
const run = (changes = {}) => runReplay(validate(changes), { cwd, parentEnv: env })
const proposal = { scope: 'skill', action: 'add', target: task.target, replay: { candidateVerified: true } }
const check = `import fs from 'node:fs'
import { createHash } from 'node:crypto'
const bytes = fs.readFileSync(0)
process.exitCode = bytes.toString().includes('核对结果。') ? 0 : 1
console.log(createHash('sha256').update(bytes).digest('hex'))
fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify({
  schema: 'nebis-evaluator-receipt/v1',
  evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,
  inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
  total: 1,
  failed: process.exitCode ? 1 : 0,
  assertions: [{ id: 'candidate-behavior', passed: process.exitCode === 0 }],
}))
`
const legacyCfg = { REPLAY_ALLOW_LEGACY_EVALUATOR: true }
try {
  fs.mkdirSync(home)
  fs.mkdirSync(cwd)
  invoke(['init'])
  // SPEC-23: most checks here exercise the pre-contract gate rules with
  // contract-less cards; the measured card below carries a real contract.
  put('.nebis/config.json', { REPLAY_ALLOW_LEGACY_EVALUATOR: true })
  put(task.baseline.artifact, before)
  put(task.candidate.artifact, after)
  put('check.mjs', check)

  // 旧卡的缺失文件、额外布尔值以及仅声明基线路径都不能解释零分。
  const writeTask = (card) => put(`.nebis/replay/tasks/${card.id}.json`, card)
  writeTask({
    ...task, id: 'rt-legacy', input: undefined, contract: undefined, baselineMeasured: true,
    baseline: { artifact: task.baseline.artifact, cmd: `node -e "require('fs').readFileSync('missing.md')"` },
    candidate: { ...task.candidate, cmd: 'node -e "process.exit(0)"' },
  })
  const legacy = invoke(['replay', 'run', 'rt-legacy', '--allow-unsafe-local'])
  assert.equal(legacy.verdict, 'improved')
  assert.equal(legacy.baselineUnscored, true)
  assert.match(passesGate(proposal, legacyCfg, { ...legacy, baselineMeasured: true }).reason, /replay-baseline-unmeasured/)
  assert.throws(() => validate({ input: undefined }), /same command/)

  // ee43df6 的回放保存了逐次结果和通过数，但没有未评分标记。
  const historical = { ...legacy }
  delete historical.baselineUnscored
  delete historical.verification
  put(`.nebis/replay/runs/${historical.id}.json`, historical)
  for (const old of [historical, { ...historical, passes: undefined }, { ...historical, baseline: undefined }]) {
    assert.equal(passesGate(proposal, legacyCfg, old).reason, 'replay-baseline-unmeasured(0/3 passes)')
  }
  const numeric = { ...historical, score: 'number', passes: undefined, sigma: 0.1 }
  assert.equal(passesGate(proposal, legacyCfg, numeric).reason, 'replay-baseline-unmeasured(no non-zero score)')
  const balanced = { mean: 0, results: [{ score: -1 }, { score: 0 }, { score: 1 }] }
  assert.equal(passesGate(proposal, legacyCfg, { ...numeric, baseline: balanced }).pass, true)

  // 真实 0/3 → 3/3 可以通过。运行文件和正式合并都应绑定同一份候选正文。
  writeTask(task)
  put('check.mjs', check.replace('console.log', "if (process.exitCode) throw new Error('检查器异常')\nconsole.log"))
  const broken = invoke(['replay', 'run', task.id, '--allow-unsafe-local'])
  assert.equal(broken.baseline.results[0].exit, 1)
  assert.equal(runBlocker(broken)?.label, 'replay-command-failed')
  put('check.mjs', check)
  const measured = invoke(['replay', 'run', task.id, '--allow-unsafe-local'])
  assert.deepEqual(measured.passes, { baseline: 0, candidate: 3 })
  assert.equal(measured.input, task.input)
  assert.ok(!measured.baselineUnscored)
  assert.equal(runBlocker(measured), null)
  assert.equal(measured.baselineHash, hash(before))
  assert.equal(measured.candidateHash, hash(after))
  assert.equal(measured.targetHash, null)
  const shownMeasured = invoke(['replay', 'show', measured.id])
  const {
    integrity: _integrity, integrityReason: _integrityReason, legacy: _legacy,
    verdictInconsistent: _verdictInconsistent, foreign: _foreign, taskChanged: _taskChanged,
    runMissing: _runMissing, ledgerFound: _ledgerFound, verification: _shownVerification,
    ...shownBase
  } = shownMeasured
  const { verification: _measuredVerification, ...measuredBase } = measured
  assert.deepEqual(shownBase, measuredBase)
  assert.equal(shownMeasured.integrity, 'verified')
  assert.equal(shownMeasured.legacy, false)
  assert.equal(shownMeasured.verdictInconsistent, false)
  assert.equal(shownMeasured.runMissing, false)
  assert.equal(passesGate(proposal, {}, measured).pass, true)
  assert.equal([historical, broken, measured].filter((item) => passesGate(proposal, {}, item).pass).length, 1)
  const amend = { ...proposal, action: 'amend' }
  assert.equal(passesGate(amend, {}, measured).pass, false)
  assert.equal(passesGate(amend, {}, { ...measured, targetHash: hash(before) }).pass, true)
  for (const changes of [
    { targetHash: hash('unrelated') }, { targetHash: undefined }, { baselineHash: hash(after) }, { baselineHash: null },
    { candidate: { ...measured.candidate, cmd: 'other' } },
    { baseline: { ...measured.baseline, results: [] } },
  ]) {
    const invalid = { ...measured, ...changes }
    assert.equal(runBlocker(invalid)?.label, 'replay-baseline-unmeasured')
    assert.equal(passesGate(proposal, {}, invalid).pass, false)
  }

  assert.throws(() => validate({ score: { type: 'number' } }), /exit/)
  assert.throws(() => validate({ score: { type: 'exit', expect: 1 } }), /expect/)
  assert.throws(() => validate({ baseline: { cmd } }), /baseline.artifact/)
  assert.throws(() => validate({ candidate: { cmd } }), /candidate.artifact/)
  assert.throws(() => validate({ candidate: { ...task.candidate, cmd: 'other' } }), /cmd/)
  assert.throws(() => run({ candidate: { ...task.candidate, cwd: '..' } }), /cwd/)
  for (const side of ['baseline', 'candidate']) {
    assert.throws(() => run({ [side]: { cmd, artifact: 'missing.md' } }), new RegExp(`${side} artifact`))
  }
  put('copy.md', before)
  assert.throws(() => run({ candidate: { cmd, artifact: 'copy.md' } }), /same|differ/)
  put('empty.md', '  \n')
  assert.throws(() => run({ baseline: { cmd, artifact: 'empty.md' } }), /empty/)

  // 读错、漏读或检查器报错的结果不能拿来通过门禁，也不计入重复挑选。
  for (const script of [
    check.replace('console.log', 'console.error'),
    check.replace('update(bytes)', "update('wrong')"),
    check.replace('0 : 1', '0 : 2'),
  ]) {
    put('check.mjs', script)
    const invalid = { ...run(), targetHash: null }
    assert.equal(runBlocker(invalid)?.label, 'replay-command-failed')
    assert.equal(passesGate(proposal, {}, invalid).pass, false)
  }
  // 两份快照均在第一次执行前读取，不能让基线命令改写后续候选输入。
  put('check.mjs', check + `fs.writeFileSync('after.md', 'changed')\n`)
  const snapshot = run()
  assert.equal(snapshot.candidateHash, hash(after))
  assert.equal(snapshot.passes.candidate, 3)
  put(task.candidate.artifact, after)
  put('check.mjs', check)
  const docker = { cwd, image: 'node:22', cmd }
  assert.ok(dockerArgs({ ...docker, stdin: true }).includes('-i'))
  assert.ok(!dockerArgs(docker).includes('-i'))

  invoke(['record', '--source', 'plugin'], { input: JSON.stringify({ tool: 'claude-code', session: 'probe-s', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }) })
  const propose = (id, runId) => {
    put('proposal.json', {
      id, scope: 'skill', action: 'add', target: task.target, confidence: 'high', claim: '核对结果',
      evidence: [{ session: 'probe-s', step: 1, signal: 'S1' }], patch: { after }, replay: { runId },
    })
    return invoke(['propose', '--file', 'proposal.json'])
  }
  const oldId = 'p-20261201-003'
  propose(oldId, historical.id)
  assert.match(invoke(['proposal', 'accept', oldId], { status: 3 }), /replay-baseline-unmeasured\(0\/3 passes\)/)
  assert.ok(!fs.existsSync(file('.nebis/skills/probe/SKILL.md')))
  const shownHistorical = invoke(['replay', 'show', historical.id])
  assert.equal(shownHistorical.id, historical.id)
  assert.equal(shownHistorical.verdict, historical.verdict)
  assert.equal(shownHistorical.verification.level, 'unverified')
  const second = invoke(['replay', 'run', task.id, '--allow-unsafe-local'])
  const repeated = propose('p-20261201-001', second.id)
  assert.ok(repeated.escalate.includes('run-selected(2/2)'))
  const id = 'p-20261201-002'
  propose(id, measured.id)
  const shown = invoke(['proposal', 'show', id])
  assert.equal(shown.measured.input, task.input)
  assert.ok(!shown.notes?.some((note) => note.includes('same command')))
  writeTask({ ...task, baseline: { cmd, artifact: 'copy.md' } })
  assert.match(invoke(['proposal', 'accept', id], { status: 3 }), /replay-task-changed/)
  assert.ok(!fs.existsSync(file('.nebis/skills/probe/SKILL.md')))
  writeTask(task)
  invoke(['proposal', 'accept', id])
  assert.equal(fs.readFileSync(file('.nebis/skills/probe/SKILL.md'), 'utf8'), after)
  const stale = invoke(['replay', 'run', task.id, '--allow-unsafe-local'])
  assert.equal(stale.targetHash, hash(after))
  assert.match(runBlocker(stale).warning, /targetHash/)

  // A numeric run whose last line is not a number scored 0 by parse failure,
  // not by measurement. Its verdict may look improved, but the gate must
  // refuse it by the same blocker it uses for any unexecuted sample.
  fs.rmSync(path.join(cwd, '.parse-index'), { force: true })
  const unparsed = run({
    input: undefined,
    contract: undefined,
    score: { type: 'number' },
    baseline: { cmd: "n=0; if [ -f .parse-index ]; then read n < .parse-index; fi; echo $((n+1)) > .parse-index; if [ $((n % 3)) -eq 1 ]; then echo oops; else echo 10; fi" },
    candidate: { cmd: 'echo 20' },
  })
  assert.ok(unparsed.warnings.some((warning) => warning.startsWith('score-unparsed(')))
  assert.equal(unparsed.verdict, 'improved')
  assert.equal(runBlocker(unparsed).label, 'replay-score-unparsed')
  assert.equal(passesGate(proposal, {}, unparsed).pass, false)

  // Extra docker arguments are a second command line. Host mounts, root user,
  // privileges and network selection must be refused before any spawn; only
  // resource/toolchain knobs are admitted, and isolation refuses a non-none
  // network even when the policy is the only thing asking for it.
  for (const args of [
    ['--privileged'],
    ['-v', '/:/host'],
    ['--mount', 'type=bind,src=/,dst=/host'],
    ['--user', '0:0'],
    ['--entrypoint', '/bin/sh'],
    ['--network', 'host'],
    ['--cap-add', 'ALL'],
    ['--cap-drop', 'NET_RAW'],
    ['--cap-drop=NET_RAW'],
    ['--tmpfs', '/tmp'],
    ['--add-host', 'evil:127.0.0.1'],
    ['--device', '/dev/sda'],
    ['--fail-start'],
  ]) {
    assert.throws(
      () => validate({ executor: { type: 'docker', image: 'node:22', args } }),
      /executor\.args/,
      JSON.stringify(args),
    )
  }
  assert.doesNotThrow(() => validate({ executor: { type: 'docker', image: 'node:22', args: ['--cpus', '2', '--platform=linux/amd64'] } }))
  assert.throws(
    () => runReplay(
      validate({ executor: { type: 'docker', image: 'node:22', network: 'host' } }),
      { cwd, parentEnv: env, config: { REPLAY_REQUIRE_ISOLATION: true } },
    ),
    /network/,
  )
  const dockerHost = { ...measured, executor: { type: 'docker', image: 'node:22', network: 'host' } }
  assert.match(passesGate(proposal, { REPLAY_REQUIRE_ISOLATION: true }, dockerHost).reason, /replay-not-isolated\(executor=docker, network=host\)/)
  const dockerUnsafeArgs = { ...measured, executor: { type: 'docker', image: 'node:22', network: 'none', args: ['--privileged'] } }
  assert.match(passesGate(proposal, { REPLAY_REQUIRE_ISOLATION: true }, dockerUnsafeArgs).reason, /replay-not-isolated\(executor=docker, args=unsafe\)/)
  const dockerNone = { ...measured, executor: { type: 'docker', image: 'node:22', network: 'none', mount: 'ro', args: ['--cpus', '2'] } }
  assert.equal(passesGate(proposal, { REPLAY_REQUIRE_ISOLATION: true }, dockerNone).pass, true)
  const legacyNoMount = { ...measured, executor: { type: 'docker', image: 'node:22', network: 'none', args: ['--cpus', '2'] } }
  assert.match(passesGate(proposal, { REPLAY_REQUIRE_ISOLATION: true }, legacyNoMount).reason, /replay-not-isolated\(executor=docker, mount=unrecorded\)/)
  // Runs written before `network`/`args` were recorded cannot prove isolation:
  // the old card could request `network: host` and the run would not show it.
  const legacyDocker = { ...measured, executor: { type: 'docker', image: 'node:22' } }
  assert.match(passesGate(proposal, { REPLAY_REQUIRE_ISOLATION: true }, legacyDocker).reason, /replay-not-isolated\(executor=docker, network=unrecorded\)/)
  const legacyNoArgs = { ...measured, executor: { type: 'docker', image: 'node:22', network: 'none' } }
  assert.match(passesGate(proposal, { REPLAY_REQUIRE_ISOLATION: true }, legacyNoArgs).reason, /replay-not-isolated\(executor=docker, args=unrecorded\)/)
  console.log('replay measurement ok')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
