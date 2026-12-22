import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  dockerArgs,
  dockerSecurityBaseline,
  resolveExecutor,
  runReplay,
  validateReplayTask,
} from '../src/replay.mjs'
import { checkConfigValues, classify, passesGate } from '../src/risk.mjs'

const DIGEST = `node:22@sha256:${'a'.repeat(64)}`
const task = (extra = {}) => validateReplayTask({
  id: 'rt-spec04',
  target: 'probe',
  runs: 3,
  score: { type: 'exit' },
  baseline: { cmd: 'false' },
  candidate: { cmd: 'true' },
  executor: { type: 'docker', image: 'node:22' },
  ...extra,
}, 'rt-spec04')

const passingRun = (executor) => ({
  verdict: 'improved',
  runs: 3,
  runsRequested: 3,
  runsOverridden: false,
  score: 'number',
  target: 'probe',
  candidateVerified: true,
  taskChanged: false,
  delta: 2,
  se: 0.5,
  sigma: 1,
  baseline: { results: [] },
  candidate: { results: [] },
  warnings: [],
  executor,
})
const proposal = { scope: 'skill', action: 'add', target: 'probe', replay: { candidateVerified: true } }

test('SPEC-04: mount policy and image digest requirement are enforced before spawning', () => {
  assert.throws(() => validateReplayTask({
    id: 'rt-spec04', target: 'probe', baseline: { cmd: 'true' },
    executor: { type: 'docker', image: 'node:22', mount: 'bogus' },
  }, 'rt-spec04'), /mount/)

  // Legacy default stays rw when isolation is off.
  assert.equal(resolveExecutor(task(), {}).mount, 'rw')
  assert.equal(resolveExecutor(task({ executor: { type: 'docker', image: 'node:22', mount: 'ro' } }), {}).mount, 'ro')

  // Isolation defaults to ro and refuses an explicit rw mount.
  assert.equal(resolveExecutor(task(), { REPLAY_REQUIRE_ISOLATION: true }).mount, 'ro')
  assert.throws(
    () => resolveExecutor(task({ executor: { type: 'docker', image: 'node:22', mount: 'rw' } }), { REPLAY_REQUIRE_ISOLATION: true }),
    /mount/,
  )
  assert.equal(
    resolveExecutor(task({ executor: { type: 'docker', image: 'node:22', mount: 'snapshot' } }), { REPLAY_REQUIRE_ISOLATION: true }).mount,
    'snapshot',
  )

  // Optional digest pinning under isolation.
  assert.throws(
    () => resolveExecutor(task(), { REPLAY_REQUIRE_ISOLATION: true, REPLAY_REQUIRE_IMAGE_DIGEST: true }),
    /digest/,
  )
  assert.equal(
    resolveExecutor(task({ executor: { type: 'docker', image: DIGEST } }), {
      REPLAY_REQUIRE_ISOLATION: true,
      REPLAY_REQUIRE_IMAGE_DIGEST: true,
    }).image,
    DIGEST,
  )
  assert.equal(checkConfigValues({ REPLAY_REQUIRE_IMAGE_DIGEST: true }).length, 0)
  assert.equal(checkConfigValues({ REPLAY_REQUIRE_IMAGE_DIGEST: 'yes' }).length, 1)
})

test('SPEC-04: dockerArgs applies the fixed security baseline and mount modes', () => {
  const cwd = '/work/project'
  const base = dockerArgs({ cwd, image: 'node:22', cmd: 'true' })
  for (const pair of [['--cap-drop', 'ALL'], ['--security-opt', 'no-new-privileges'], ['--pids-limit', '256'], ['--memory', '1g']]) {
    const index = base.indexOf(pair[0])
    assert.ok(index >= 0, `missing ${pair[0]}`)
    assert.equal(base[index + 1], pair[1], `${pair[0]} value`)
  }
  assert.ok(base.includes(`${cwd}:${cwd}`), 'legacy rw mount has no :ro suffix')

  const ro = dockerArgs({ cwd, image: 'node:22', cmd: 'true', mount: 'ro' })
  assert.ok(ro.includes(`${cwd}:${cwd}:ro`))

  const snapshot = dockerArgs({ cwd, image: 'node:22', cmd: 'true', mount: 'snapshot', mountSource: '/tmp/snap' })
  assert.ok(snapshot.includes(`/tmp/snap:${cwd}`))

  const overridden = dockerArgs({
    cwd, image: 'node:22', cmd: 'true', extraArgs: ['--memory', '2g', '--pids-limit', '128', '--cap-drop', 'NET_RAW'],
  })
  assert.equal(overridden.includes('1g'), false)
  assert.equal(overridden.includes('256'), false)
  assert.ok(overridden.includes('2g'))
  assert.ok(overridden.includes('128'))
  assert.deepEqual(dockerSecurityBaseline(['--memory', '2g', '--pids-limit=128', '--cap-drop', 'NET_RAW']), {
    capDrop: 'NET_RAW', noNewPrivileges: true, pidsLimit: '128', memory: '2g',
  })
})

test('SPEC-04: snapshot mount uses a filtered temp copy and cleans it up', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec04-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const bin = path.join(root, 'bin')
  const argvFile = path.join(root, 'argv.txt')
  const listFile = path.join(root, 'list.txt')
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(cwd, 'kept.txt'), 'kept\n')
  fs.writeFileSync(path.join(cwd, '.env'), 'SECRET=1\n')
  fs.writeFileSync(path.join(cwd, '.git', 'HEAD'), 'ref\n')
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
printf '%s\\n' "$@" > ${JSON.stringify(argvFile)}
prev=""
for a in "$@"; do
  if [ "$prev" = "-v" ]; then
    src=\${a%%:*}
    if [ -d "$src" ]; then ls -A "$src" > ${JSON.stringify(listFile)}; fi
  fi
  prev="$a"
done
exit 0
`, { mode: 0o755 })
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` }
  const run = runReplay(task({
    executor: { type: 'docker', image: 'node:22', mount: 'snapshot' },
    baseline: { cmd: 'true' },
    candidate: { cmd: 'true' },
  }), { cwd, parentEnv: env })
  const argv = fs.readFileSync(argvFile, 'utf8').split('\n')
  const volume = argv[argv.indexOf('-v') + 1]
  const source = volume.slice(0, volume.lastIndexOf(':'))
  assert.notEqual(source, cwd, 'snapshot mount must not be the host directory')
  assert.ok(!source.startsWith(cwd), 'snapshot lives in a temp directory')
  const listed = fs.readFileSync(listFile, 'utf8')
  assert.match(listed, /kept\.txt/)
  assert.doesNotMatch(listed, /\.env/)
  assert.doesNotMatch(listed, /\.git/)
  assert.equal(fs.readFileSync(path.join(cwd, '.env'), 'utf8'), 'SECRET=1\n')
  assert.equal(fs.existsSync(source), false, 'snapshot temp copy is removed after the run')
  assert.equal(run.executor.mount, 'snapshot')
  assert.equal(run.executor.securityBaseline.noNewPrivileges, true)
})

test('SPEC-04: Docker failures are recorded with explicit codes and fail the gate', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec04-fail-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const bin = path.join(root, 'bin')
  fs.mkdirSync(cwd, { recursive: true })
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 137\n', { mode: 0o755 })
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` }
  const oom = runReplay(task(), { cwd, parentEnv: env })
  assert.ok(oom.candidate.results.every((entry) => entry.runError === 'docker-oom(137)'), JSON.stringify(oom.candidate.results))
  assert.ok(oom.warnings.some((warning) => warning.startsWith('command-did-not-run(')), JSON.stringify(oom.warnings))
  assert.ok(oom.environmentHash)
  assert.equal(oom.executor.mount, 'rw')
  assert.equal(passesGate(proposal, {}, oom).pass, false)

  const missing = runReplay(task(), { cwd, parentEnv: { ...env, PATH: path.join(root, 'empty-bin') } })
  assert.ok(missing.baseline.results.every((entry) => entry.runError === 'docker-missing(ENOENT)'), JSON.stringify(missing.baseline.results))
  assert.equal(passesGate(proposal, {}, missing).pass, false)
})

test('SPEC-04: gate and classify re-check mount and image digest under REPLAY_REQUIRE_ISOLATION', () => {
  const isolated = {
    type: 'docker', image: DIGEST, network: 'none', args: [], mount: 'ro',
  }
  const cfg = { REPLAY_REQUIRE_ISOLATION: true, REPLAY_REQUIRE_IMAGE_DIGEST: true }
  assert.equal(passesGate(proposal, cfg, passingRun(isolated)).pass, true)
  assert.match(
    passesGate(proposal, cfg, passingRun({ ...isolated, mount: 'rw' })).reason,
    /replay-not-isolated\(executor=docker, mount=rw\)/,
  )
  assert.match(
    passesGate(proposal, cfg, passingRun({ ...isolated, image: 'node:22' })).reason,
    /replay-image-digest-required\(node:22\)/,
  )

  const digestOnly = { REPLAY_REQUIRE_ISOLATION: false, REPLAY_REQUIRE_IMAGE_DIGEST: true }
  const unpinned = { ...isolated, image: 'node:22' }
  assert.equal(passesGate(proposal, digestOnly, passingRun(unpinned)).pass, true)

  const classifiedProposal = {
    scope: 'skill',
    action: 'add',
    target: 'probe',
    patch: { after: 'new skill body\n' },
    evidence: [{ session: 's1', step: 1, signal: 'S1' }],
    replay: {
      runId: 'r-spec04',
      verdict: 'improved',
      candidateVerified: true,
      executor: unpinned,
    },
  }
  const withoutIsolation = classify(classifiedProposal, {
    ...digestOnly,
    SKILL_VERIFICATION: 'replay',
  })
  assert.equal(withoutIsolation.escalate.includes('replay-image-digest-required'), false)
  const withIsolation = classify(classifiedProposal, {
    ...cfg,
    SKILL_VERIFICATION: 'replay',
  })
  assert.equal(withIsolation.escalate.includes('replay-image-digest-required'), true)
})
