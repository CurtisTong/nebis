import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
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
} from '../dist/replay.js'
import { checkConfigValues, classify, passesGate } from '../dist/risk.js'

delete process.env.NEBIS_REMOTE_DIR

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
  // SPEC-23: synthetic legacy run records the opt-in it was created with.
  legacyEvaluatorAllowed: true,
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

test('SPEC-04: REPLAY_REQUIRE_ISOLATION refuses local execution before any spawn', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec04-local-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const marker = path.join(root, 'spawned.txt')
  const taskCard = (executor) => validateReplayTask({
    id: 'rt-spec04', target: 'probe', runs: 3, score: { type: 'exit' },
    baseline: { cmd: `touch ${JSON.stringify(marker)}` },
    candidate: { cmd: 'true' },
    ...(executor ? { executor } : {}),
  }, 'rt-spec04')

  assert.throws(
    () => resolveExecutor(taskCard({ type: 'local' }), { REPLAY_REQUIRE_ISOLATION: true }),
    /isolated execution is required/,
  )
  assert.throws(
    () => resolveExecutor(taskCard(), { REPLAY_REQUIRE_ISOLATION: true }),
    /isolated execution is required/,
  )
  assert.throws(
    () => runReplay(taskCard({ type: 'local' }), { cwd: root, config: { REPLAY_REQUIRE_ISOLATION: true } }),
    /isolated execution is required/,
  )
  assert.equal(fs.existsSync(marker), false, 'the local command must not run when isolation is required')
  // Without the policy the same card still runs locally.
  assert.equal(resolveExecutor(taskCard({ type: 'local' }), {}).type, 'local')
})

test('SPEC-04: docker resource flags are bounded', () => {
  for (const args of [
    ['--cpus', '999'],
    ['--cpus=0'],
    ['--cpus', '2.5', '--cpus', '900'],
    ['--memory', '999g'],
    ['--memory=0'],
    ['--memory-swap=-1'],
    ['--memory', '2g', '--memory-swap', '1g'],
    ['--pids-limit', '99999'],
    ['--shm-size', '8g'],
    ['--ulimit', 'file=1024:2048'],
    ['--ulimit', 'nofile=999999:999999'],
    ['--ulimit', 'nproc=500:400'],
    ['--ulimit', 'core=0'],
  ]) {
    assert.throws(
      () => validateReplayTask({
        id: 'rt-spec04', target: 'probe', baseline: { cmd: 'true' },
        executor: { type: 'docker', image: 'node:22', args },
      }, 'rt-spec04'),
      /executor\.args/,
      JSON.stringify(args),
    )
  }
  for (const args of [
    ['--cpus', '2'],
    ['--cpus=1.5'],
    ['--memory', '2g', '--memory-swap=4g'],
    ['--pids-limit', '128'],
    ['--shm-size', '512m'],
    ['--ulimit', 'nofile=1024:2048'],
    ['--ulimit', 'nofile=1024'],
    ['--ulimit=nproc=256'],
  ]) {
    assert.doesNotThrow(
      () => validateReplayTask({
        id: 'rt-spec04', target: 'probe', baseline: { cmd: 'true' },
        executor: { type: 'docker', image: 'node:22', args },
      }, 'rt-spec04'),
      JSON.stringify(args),
    )
  }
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
  assert.equal(overridden.includes('NET_RAW'), false, 'cap-drop cannot be relaxed through extraArgs')
  assert.equal(overridden.filter((arg) => arg === '--cap-drop').length, 1)
  assert.equal(overridden[overridden.indexOf('--cap-drop') + 1], 'ALL')
  assert.deepEqual(dockerSecurityBaseline(['--memory', '2g', '--pids-limit=128', '--cap-drop', 'NET_RAW']), {
    capDrop: 'ALL', noNewPrivileges: true, pidsLimit: '128', memory: '2g',
  })
  for (const args of [['--cap-drop', 'NET_RAW'], ['--cap-drop=NET_RAW'], ['--cap-drop', 'ALL']]) {
    assert.throws(
      () => validateReplayTask({
        id: 'rt-spec04', target: 'probe', baseline: { cmd: 'true' },
        executor: { type: 'docker', image: 'node:22', args },
      }, 'rt-spec04'),
      /executor\.args/,
    )
  }
  for (const snapshot of [{ include: ['/etc/passwd'] }, { exclude: ['../secret'] }, { include: '*.txt' }, { unknown: [] }]) {
    assert.throws(
      () => validateReplayTask({
        id: 'rt-spec04', target: 'probe', baseline: { cmd: 'true' },
        executor: { type: 'docker', image: 'node:22', mount: 'snapshot', snapshot },
      }, 'rt-spec04'),
      /snapshot/,
    )
  }
})

test('SPEC-04: snapshot mount restores a clean filtered copy for every sample', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec04-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const bin = path.join(root, 'bin')
  const argvFile = path.join(root, 'argv.txt')
  const listFile = path.join(root, 'list.txt')
  const sourcesFile = path.join(root, 'sources.txt')
  fs.mkdirSync(path.join(cwd, 'config'), { recursive: true })
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(cwd, 'kept.txt'), 'kept\n')
  fs.writeFileSync(path.join(cwd, '.env'), 'SECRET=1\n')
  fs.writeFileSync(path.join(cwd, 'config', 'tracked-secret.txt'), 'TRACKED_SECRET=1\n')
  fs.writeFileSync(path.join(cwd, 'config', 'local-secret.ini'), 'LOCAL_SECRET=1\n')
  const git = (...args) => {
    const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
  }
  git('init', '-q')
  git('add', 'kept.txt', '.env', 'config/tracked-secret.txt')
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
printf '%s\\n' "$@" > ${JSON.stringify(argvFile)}
prev=""
for a in "$@"; do
  if [ "$prev" = "-v" ]; then
    src=\${a%%:*}
    if [ -d "$src" ]; then
      printf '%s\\n' "$src" >> ${JSON.stringify(sourcesFile)}
      echo "--- $src" >> ${JSON.stringify(listFile)}
      (cd "$src" && find . -type f | sort) >> ${JSON.stringify(listFile)}
      echo mutated > "$src/kept.txt"
      echo extra > "$src/from-prior-run.txt"
    fi
  fi
  prev="$a"
done
exit 0
`, { mode: 0o755 })
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` }
  const run = runReplay(task({
    executor: {
      type: 'docker', image: 'node:22', mount: 'snapshot',
      snapshot: { exclude: ['config/tracked-secret.txt'] },
    },
    baseline: { cmd: 'true' },
    candidate: { cmd: 'true' },
  }), { cwd, parentEnv: env })
  const argv = fs.readFileSync(argvFile, 'utf8').split('\n')
  const volume = argv[argv.indexOf('-v') + 1]
  const source = volume.slice(0, volume.lastIndexOf(':'))
  assert.notEqual(source, cwd, 'snapshot mount must not be the host directory')
  assert.ok(!source.startsWith(cwd), 'snapshot lives in a temp directory')
  const sources = fs.readFileSync(sourcesFile, 'utf8').trim().split('\n')
  assert.equal(sources.length, 6, 'one fresh snapshot for each baseline/candidate sample')
  assert.equal(new Set(sources).size, 6, 'samples must not share a snapshot directory')
  for (const line of fs.readFileSync(listFile, 'utf8').split('--- ').filter(Boolean)) {
    const files = line.split('\n').slice(1).filter(Boolean)
    assert.ok(files.includes('./kept.txt'), line)
    assert.ok(!files.includes('./from-prior-run.txt'), `sample saw a prior run's writes: ${line}`)
    assert.ok(!files.some((name) => /\.env|\.git|tracked-secret|local-secret/.test(name)), line)
  }
  assert.equal(fs.readFileSync(path.join(cwd, 'kept.txt'), 'utf8'), 'kept\n')
  assert.equal(fs.readFileSync(path.join(cwd, '.env'), 'utf8'), 'SECRET=1\n')
  for (const dir of sources) assert.equal(fs.existsSync(dir), false, 'snapshot temp copy is removed after the run')
  assert.equal(run.executor.mount, 'snapshot')
  assert.equal(run.executor.securityBaseline.noNewPrivileges, true)
  assert.deepEqual(run.executor.snapshot, { include: [], exclude: ['config/tracked-secret.txt'] })

  // A non-Git snapshot fails closed unless the task names the files to copy.
  const loose = path.join(root, 'loose')
  fs.mkdirSync(loose, { recursive: true })
  fs.writeFileSync(path.join(loose, 'needed.txt'), 'needed\n')
  fs.writeFileSync(path.join(loose, 'custom-credential.txt'), 'secret\n')
  const looseTask = (snapshot) => task({
    executor: { type: 'docker', image: 'node:22', mount: 'snapshot', ...(snapshot ? { snapshot } : {}) },
    baseline: { cmd: 'true' },
    candidate: { cmd: 'true' },
  })
  assert.throws(
    () => runReplay(looseTask(), { cwd: loose, parentEnv: env }),
    /non-Git.*snapshot\.include/,
  )
  const included = runReplay(looseTask({ include: ['needed.txt'] }), { cwd: loose, parentEnv: env })
  assert.equal(included.executor.mount, 'snapshot')
  assert.deepEqual(included.executor.snapshot, { include: ['needed.txt'], exclude: [] })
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
  const cfg = { REPLAY_REQUIRE_ISOLATION: true, REPLAY_REQUIRE_IMAGE_DIGEST: true, REPLAY_ALLOW_LEGACY_EVALUATOR: true }
  assert.equal(passesGate(proposal, cfg, passingRun(isolated)).pass, true)
  assert.match(
    passesGate(proposal, cfg, passingRun({ ...isolated, mount: 'rw' })).reason,
    /replay-not-isolated\(executor=docker, mount=rw\)/,
  )
  assert.match(
    passesGate(proposal, cfg, passingRun({ ...isolated, image: 'node:22' })).reason,
    /replay-image-digest-required\(node:22\)/,
  )

  const digestOnly = { REPLAY_REQUIRE_ISOLATION: false, REPLAY_REQUIRE_IMAGE_DIGEST: true, REPLAY_ALLOW_LEGACY_EVALUATOR: true }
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
