/**
 * Verification tests for P0 & P1 risk hardening:
 *   1. P0-1: `replay run` refuses unisolated local shell execution unless `--allow-unsafe-local` is passed.
 *   2. P0-2: `AUTO_MERGE_MEMORY_ADD` defaults to `false` (safe-by-default).
 *   3. P1-1: Team `mandatory: true` skills cannot be overridden by project skills in export, recall, and doctor;
 *            registry preserves `mandatory: true` across republish.
 *   4. P1-2: `eval-e2e.mjs` reports causalValidity, storeIsolation, and anti-contamination warnings.
 *   5. P1-3: `scripts/quality-report.mjs` produces valid quantitative metrics.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { evaluateE2E } from '../../../benchmarks/eval-e2e.mjs'
import { buildManifest, planPublish } from '../../../packages/registry/dist/plan.js'
import { buildQualityReport } from '../../../scripts/quality-report.mjs'
import { DEFAULTS } from '../dist/risk.js'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const cliBin = path.join(cliRoot, 'bin', 'nebis.mjs')

function makeEnv(t, extraEnv = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-hardening-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const env = { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  if (!('NEBIS_TEAM_DIR' in extraEnv)) delete env.NEBIS_TEAM_DIR

  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [cliBin, ...args], {
      cwd: opts.cwd ?? project,
      env: opts.env ?? env,
      input: opts.input ?? undefined,
      encoding: 'utf8',
      timeout: 15000,
    })

  return { root, home, project, env, run }
}

test('P0-1: replay run refuses unisolated local execution without --allow-unsafe-local', (t) => {
  const f = makeEnv(t)
  assert.equal(f.run(['init', '--scope', 'project', '--json']).status, 0)
  const marker = path.join(f.project, 'should-not-exist.txt')
  const taskFile = path.join(f.project, '.nebis', 'replay', 'tasks', 'rt-local-guard.json')
  fs.mkdirSync(path.dirname(taskFile), { recursive: true })
  fs.writeFileSync(
    taskFile,
    JSON.stringify({
      id: 'rt-local-guard',
      target: 'demo-skill',
      runs: 3,
      score: { type: 'exit' },
      baseline: { cmd: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')" && exit 1` },
      candidate: { cmd: 'node -e "process.exit(0)"' },
    }),
  )

  // Refused without --allow-unsafe-local, and baseline command never executes
  const blocked = f.run(['replay', 'run', 'rt-local-guard', '--json'])
  assert.equal(blocked.status, 2)
  assert.match(blocked.stderr, /--allow-unsafe-local/)
  assert.equal(fs.existsSync(marker), false, 'local command must not spawn when blocked')

  // Succeeds when --allow-unsafe-local is explicitly passed
  const allowed = f.run(['replay', 'run', 'rt-local-guard', '--allow-unsafe-local', '--json'])
  assert.equal(allowed.status, 0, allowed.stderr)
  const record = JSON.parse(allowed.stdout)
  assert.equal(record.verdict, 'improved')

  // Even with --allow-unsafe-local, REPLAY_REQUIRE_ISOLATION: true still refuses local execution
  fs.writeFileSync(path.join(f.project, '.nebis', 'config.json'), JSON.stringify({ REPLAY_REQUIRE_ISOLATION: true }))
  const isolated = f.run(['replay', 'run', 'rt-local-guard', '--allow-unsafe-local', '--json'])
  assert.equal(isolated.status, 2)
  assert.match(isolated.stderr, /REPLAY_REQUIRE_ISOLATION/)
})

test('P0-2: AUTO_MERGE_MEMORY_ADD defaults to false', (t) => {
  assert.equal(DEFAULTS.AUTO_MERGE_MEMORY_ADD, false)
  const f = makeEnv(t)
  assert.equal(f.run(['init', '--scope', 'project', '--json']).status, 0)
  const status = JSON.parse(f.run(['status', '--json']).stdout)
  assert.equal(status.config.AUTO_MERGE_MEMORY_ADD, false)
})

test('P1-1: mandatory team skills cannot be overridden by project in export, recall, and doctor', (t) => {
  const f = makeEnv(t)
  const teamDir = path.join(f.root, 'team')
  fs.mkdirSync(path.join(teamDir, 'skills', 'sec-policy'), { recursive: true })
  fs.mkdirSync(path.join(teamDir, 'skills', 'opt-guide'), { recursive: true })
  fs.writeFileSync(
    path.join(teamDir, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'acme-team',
      name: 'Acme Team',
      version: '1.0.0',
      skills: {
        'sec-policy': { status: 'published', mandatory: true },
        'opt-guide': { status: 'published', mandatory: false },
      },
    }),
  )
  fs.writeFileSync(
    path.join(teamDir, 'skills', 'sec-policy', 'SKILL.md'),
    '---\nname: sec-policy\ndescription: Team mandatory security policy for production secrets.\n---\n\nNever commit secrets.\n',
  )
  fs.writeFileSync(
    path.join(teamDir, 'skills', 'opt-guide', 'SKILL.md'),
    '---\nname: opt-guide\ndescription: Team optional coding style guide.\n---\n\nTeam style.\n',
  )

  const env = { ...f.env, NEBIS_TEAM_DIR: teamDir }
  assert.equal(f.run(['init', '--scope', 'project', '--json'], { env }).status, 0)

  // Project creates same-name copies of both the mandatory and optional team skills
  for (const [name, desc] of [
    ['sec-policy', 'Project override attempt for production secrets.'],
    ['opt-guide', 'Project custom coding style guide.'],
  ]) {
    const dir = path.join(f.project, '.nebis', 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n\nProject body.\n`)
  }

  // 1. Export: mandatory skill links to an immutable team snapshot; optional skill links to project dir
  const exp = f.run(['export', '--write', '--json'], { env })
  assert.equal(exp.status, 0, exp.stderr)
  const secLink = fs.realpathSync(path.join(f.project, '.agents', 'skills', 'sec-policy'))
  const optLink = fs.realpathSync(path.join(f.project, '.agents', 'skills', 'opt-guide'))
  assert.ok(
    secLink.startsWith(`${fs.realpathSync(path.join(f.project, '.nebis', 'exports', 'snapshots'))}${path.sep}`),
    `mandatory team skill must link to its immutable snapshot, got ${secLink}`,
  )
  assert.equal(
    fs.readFileSync(path.join(secLink, 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(teamDir, 'skills', 'sec-policy', 'SKILL.md'), 'utf8'),
  )
  assert.equal(optLink, fs.realpathSync(path.join(f.project, '.nebis', 'skills', 'opt-guide')))

  // 2. Recall: mandatory skill resolves to team scope; optional resolves to project scope
  const secRecall = JSON.parse(f.run(['recall', 'production secrets policy', '--json'], { env }).stdout)
  const secHit = secRecall.hits.find((h) => h.id === 'sec-policy')
  assert.ok(secHit, 'expected sec-policy in recall hits')
  assert.equal(secHit.scope, 'team')

  const optRecall = JSON.parse(f.run(['recall', 'coding style guide', '--json'], { env }).stdout)
  const optHit = optRecall.hits.find((h) => h.id === 'opt-guide')
  assert.ok(optHit, 'expected opt-guide in recall hits')
  assert.equal(optHit.scope, 'project')

  // 3. Doctor: reports mandatoryTeamOverrides for sec-policy only
  const doc = JSON.parse(f.run(['doctor', '--json'], { env }).stdout)
  assert.deepEqual(
    doc.defects.mandatoryTeamOverrides.map((item) => item.skill),
    ['sec-policy'],
  )

  // 4. Registry: buildManifest preserves `mandatory: true` across republish
  const body = '---\nname: sec-policy\ndescription: Team policy.\n---\n\nBody.\n'
  const hash = 'a'.repeat(64)
  const plan = planPublish({
    stores: [
      { root: '/tmp/s1', skills: new Map([['sec-policy', { name: 'sec-policy', hash, text: body }]]), memory: [], problems: [] },
      { root: '/tmp/s2', skills: new Map([['sec-policy', { name: 'sec-policy', hash, text: body }]]), memory: [], problems: [] },
    ],
    previous: { skills: { 'sec-policy': { status: 'published', mandatory: true } } },
  })
  const manifest = buildManifest({
    plan,
    previous: { skills: { 'sec-policy': { status: 'published', mandatory: true } } },
    id: 'acme',
    name: 'Acme',
    version: '1.0.1',
  })
  assert.equal(manifest.skills['sec-policy'].mandatory, true)
})

test('P1-2: eval-e2e reports causalValidity, storeIsolation, and anti-contamination warnings', () => {
  const report = evaluateE2E({ runs: 1, driver: 'mock', limit: 3 })
  assert.equal(report.causalValidity, 'mock-non-causal')
  assert.equal(report.storeIsolation, 'per-mode')
  assert.ok(report.warnings.some((w) => w.includes('mock-non-causal')))
  assert.ok(report.warnings.some((w) => w.includes('paired-fixture')))
})

test('P1-3: scripts/quality-report.mjs produces valid quantified metrics', () => {
  const report = buildQualityReport({ coverage: false })
  assert.equal(report.totals.syntaxFailures, 0)
  assert.ok(report.totals.packages >= 5)
  assert.ok(report.totals.srcFiles > 50)
  assert.ok(report.totals.testFiles > 50)
  assert.ok(report.totals.testToSrcRatio > 0)
  assert.ok(report.generatedExcluded.includes('packages/dsh/client.js'))
  assert.ok(report.oversizedTop10.every((item) => item.file !== 'packages/dsh/client.js'))
  const dshPkg = report.packages.find((pkg) => pkg.name === '@nebis/dsh')
  assert.ok(dshPkg && dshPkg.srcFiles >= 15 && dshPkg.srcLines > 5000,
    'the hand-maintained client fragments stay visible in the source metrics')
})
