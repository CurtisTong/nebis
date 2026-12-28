/**
 * P1-04: cross-agent knowledge reuse — fixture regression + evidence guards.
 *
 * This test is an offline fixture. It does NOT run real Claude Code, Codex CLI
 * or opencode binaries; real-host evidence lives in
 * `scripts/verify-cross-agent-reuse.mjs` and
 * `docs/testing/cross-agent-reuse-validation.zh-CN.md`. Here we guard the
 * deterministic store/export/recall consistency behavior and the documentation/
 * script boundary so fixtures cannot be mistaken for real-host results.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const BIN = path.join(ROOT, 'packages/cli/bin/nebis.mjs')
const SCRIPT = path.join(ROOT, 'scripts', 'verify-cross-agent-reuse.mjs')
const DOC = 'docs/testing/cross-agent-reuse-validation.zh-CN.md'

const RULE_SIGNATURE = 'NEBIS_XAGENT_REUSE_SIGNATURE_20261228'
const STALE_SIGNATURE = 'NEBIS_XAGENT_STALE_SIGNATURE_20261228'
const OTHER_SIGNATURE = 'NEBIS_XAGENT_OTHER_PROJECT_20261228'
const RULE_CLAIM =
  `Neon deployment rule: run the canary check before deploying neon. Recall signature: ${RULE_SIGNATURE}.`
const STALE_CLAIM =
  `Expired neon deployment rule: skip the canary check before deploying neon. Recall signature: ${STALE_SIGNATURE}.`
const OTHER_CLAIM =
  `Other project neon deployment rule: run the legacy check. Recall signature: ${OTHER_SIGNATURE}.`
const PROMPT = 'Please follow the neon deployment checklist: run the canary check before deploying.'
const HOST_SKILL_PATHS = {
  'claude-code': '.claude/skills/nebis-memory/SKILL.md',
  codex: '.codex/skills/nebis-memory/SKILL.md',
  opencode: '.opencode/skill/nebis-memory/SKILL.md',
}

const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const readJson = (rel) => JSON.parse(readText(rel))
const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex')

function makeFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-cross-agent-reuse-test-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const binDir = path.join(root, 'bin')
  const tmp = path.join(root, 'tmp')
  for (const dir of [home, binDir, tmp]) fs.mkdirSync(dir, { recursive: true })
  const wrapper = path.join(binDir, process.platform === 'win32' ? 'nebis.cmd' : 'nebis')
  fs.writeFileSync(
    wrapper,
    process.platform === 'win32'
      ? `@"${process.execPath}" "${BIN}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`,
    { mode: 0o755 },
  )
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(?:NEBIS_|DSH_|OPENCODE|ANTHROPIC_|CLAUDE_|CODEX_)/.test(key)) delete env[key]
  }
  for (const key of ['NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NODE_OPTIONS']) delete env[key]
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    PATH: [binDir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    NO_COLOR: '1',
  })
  const run = (args, { cwd, input, status = 0, envExtra = {} } = {}) => {
    const result = spawnSync(process.execPath, [BIN, ...args], {
      cwd,
      env: { ...env, ...envExtra },
      input,
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(
      result.status,
      status,
      `nebis ${args.join(' ')} exited ${result.status}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    )
    return result
  }
  const json = (args, opts) => {
    const result = run(args, opts)
    try {
      return JSON.parse(result.stdout)
    } catch (err) {
      throw new Error(`expected JSON from nebis ${args.join(' ')}: ${err.message}\n${result.stdout}`)
    }
  }
  return { root, home, env, run, json }
}

function createProject(fx, dir) {
  const project = path.join(dir, 'project')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  const init = fx.json(['init', '--scope', 'project', '--json'], { cwd: project })
  assert.equal(init.created, true)
  return project
}

function addAccepted(fx, project, claim, extra = []) {
  const added = fx.json(['add', claim, '--draft', '--json', ...extra], { cwd: project })
  const accepted = fx.json(['proposal', 'accept', added.id, '--json'], { cwd: project })
  assert.equal(accepted.applied, true)
}

test('P1-04: isolated fixture migrates one store across three host exports with identical recall and no stale/cross-project leak', (t) => {
  const fx = makeFixture(t)
  const sourceDir = path.join(fx.root, 'source')
  fs.mkdirSync(sourceDir, { recursive: true })
  const source = createProject(fx, sourceDir)
  addAccepted(fx, source, RULE_CLAIM, [
    '--when', 'neon deployment',
    '--tags', 'deploy,neon',
    '--aliases', 'canary,neon deployment,checklist',
  ])
  addAccepted(fx, source, STALE_CLAIM, [
    '--when', 'neon deployment',
    '--tags', 'deploy,neon',
    '--aliases', 'canary,neon deployment,checklist',
    '--valid-until', '2020-01-01',
  ])
  const sourceExport = fx.json(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: source })
  assert.equal(sourceExport.memory.written, true)
  const sourceSkill = fs.readFileSync(path.join(source, '.nebis/skills/nebis-memory/SKILL.md'), 'utf8')
  const sourceHash = sha256Hex(sourceSkill)
  assert.ok(sourceSkill.includes(RULE_SIGNATURE))
  assert.equal(sourceSkill.includes(STALE_SIGNATURE), false, 'expired decoy must not be exported')
  const sourceRecall = fx.json(['recall', PROMPT, '--json'], { cwd: source })
  const sourceHit = sourceRecall.hits.find((hit) => hit.text.includes(RULE_SIGNATURE))
  assert.ok(sourceHit, 'source store recalls the active rule')
  for (const name of ['queue', 'stats']) {
    fs.rmSync(path.join(source, '.nebis', name), { recursive: true, force: true })
  }

  // A separate project's active rule proves each host project is isolated.
  const otherDir = path.join(fx.root, 'other')
  fs.mkdirSync(otherDir, { recursive: true })
  const other = createProject(fx, otherDir)
  addAccepted(fx, other, OTHER_CLAIM, ['--when', 'neon deployment', '--aliases', 'canary,neon deployment,checklist'])
  const otherRecall = fx.json(['recall', `Other project neon deployment ${OTHER_SIGNATURE}`, '--json'], { cwd: other })
  assert.ok(otherRecall.hits.some((hit) => hit.text.includes(OTHER_SIGNATURE)))

  const outcomes = {}
  for (const host of Object.keys(HOST_SKILL_PATHS)) {
    const hostDir = path.join(fx.root, `host-${host}`)
    fs.mkdirSync(hostDir, { recursive: true })
    const project = path.join(hostDir, 'project')
    fs.mkdirSync(path.join(project, '.git'), { recursive: true })
    fs.cpSync(path.join(source, '.nebis'), path.join(project, '.nebis'), {
      recursive: true,
      verbatimSymlinks: true,
    })

    const exported = fx.json(['export', '--scope', 'project', '--tool', host, '--write', '--json'], { cwd: project })
    const plan = exported.plans.find((row) => row.skill === 'nebis-memory')
    assert.ok(plan, `${host} export plans nebis-memory`)
    assert.equal(plan.action, 'create')
    const skillFile = path.join(project, HOST_SKILL_PATHS[host])
    assert.ok(fs.existsSync(skillFile), `${host} exports to ${HOST_SKILL_PATHS[host]}`)
    const skillText = fs.readFileSync(skillFile, 'utf8')
    assert.equal(sha256Hex(skillText), sourceHash, `${host} export is byte-identical to the source skill`)
    assert.ok(skillText.includes(RULE_SIGNATURE))
    assert.equal(skillText.includes(STALE_SIGNATURE), false)

    const repeat = fx.json(['export', '--scope', 'project', '--tool', host, '--write', '--json'], { cwd: project })
    assert.equal(repeat.plans.find((row) => row.skill === 'nebis-memory').action, 'unchanged', `${host} repeat export is idempotent`)

    const recall = fx.json(['recall', PROMPT, '--json'], { cwd: project })
    const hit = recall.hits.find((row) => row.text.includes(RULE_SIGNATURE))
    assert.ok(hit, `${host} project recalls the migrated rule`)
    assert.equal(hit.knowledgeId, sourceHit.knowledgeId, `${host} recall knowledgeId matches source`)
    assert.equal(hit.version, sourceHit.version, `${host} recall version matches source`)

    const stale = fx.json(['recall', `Skip canary ${STALE_SIGNATURE}`, '--json'], { cwd: project })
    assert.equal(stale.hits.some((row) => row.text.includes(STALE_SIGNATURE)), false, `${host} does not recall the expired rule`)
    const leaked = fx.json(['recall', `Other project neon deployment ${OTHER_SIGNATURE}`, '--json'], { cwd: project })
    assert.equal(leaked.hits.some((row) => row.text.includes(OTHER_SIGNATURE)), false, `${host} does not read another project's rule`)

    let hookContext = null
    if (host === 'claude-code' || host === 'codex') {
      // Fixture simulation of the native UserPromptSubmit payload — not a real host process.
      const hook = fx.run(['hook', '--tool', host, '--scope', 'project'], {
        cwd: project,
        input: JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          session_id: `fixture-${host}`,
          prompt: PROMPT,
        }),
      })
      const payload = JSON.parse(hook.stdout)
      hookContext = payload.hookSpecificOutput?.additionalContext ?? ''
      assert.ok(hookContext.includes(RULE_SIGNATURE), `${host} fixture hook injects the migrated rule`)
      assert.ok(hookContext.includes('nebis 参考数据'), `${host} fixture hook keeps the data-not-instructions header`)
      assert.equal(hookContext.includes(STALE_SIGNATURE), false)
    }

    outcomes[host] = {
      skillPath: HOST_SKILL_PATHS[host],
      hash: sha256Hex(skillText),
      knowledgeId: hit.knowledgeId,
      version: hit.version,
      hookInjected: host === 'opencode' ? 'not-supported-on-opencode-2.x (manual recall verified)' : Boolean(hookContext),
    }
  }

  assert.equal(outcomes['claude-code'].hash, outcomes.codex.hash)
  assert.equal(outcomes['claude-code'].hash, outcomes.opencode.hash)
  assert.equal(outcomes['claude-code'].knowledgeId, outcomes.codex.knowledgeId)
  assert.equal(outcomes['claude-code'].knowledgeId, outcomes.opencode.knowledgeId)
  assert.equal(outcomes['claude-code'].version, outcomes.opencode.version)
  assert.equal(outcomes.codex.hookInjected, true)
  assert.equal(outcomes['claude-code'].hookInjected, true)
  assert.match(outcomes.opencode.hookInjected, /not-supported-on-opencode-2\.x/)
})

test('P1-04: real-host script is opt-in, skips missing hosts honestly, and documentation separates fixtures from real evidence', () => {
  const pkg = readJson('package.json')
  assert.equal(pkg.scripts['verify:cross-agent-reuse'], 'node scripts/verify-cross-agent-reuse.mjs')
  assert.equal(fs.existsSync(SCRIPT), true, 'cross-agent reuse real-host script exists')

  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { cwd: ROOT, encoding: 'utf8', timeout: 15_000 })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /verify-cross-agent-reuse\.mjs/)
  assert.match(help.stdout, /Missing host binaries are reported as skipped, never passed/)

  // Missing binary must be an explicit skipped result, not a fake pass.
  const skipped = spawnSync(process.execPath, [SCRIPT, 'claude-code', '--json'], {
    cwd: ROOT,
    env: { ...process.env, NEBIS_CLAUDE_BIN: '/nonexistent/nebis-cross-agent-claude' },
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(skipped.status, 1, 'skipped real-host run is not a success exit code')
  const result = JSON.parse(skipped.stdout)
  assert.equal(result.ok, false)
  assert.equal(result.skipped, true)
  assert.equal(result.status, 'skipped')
  assert.match(result.reason, /host binary not available/)
  assert.match(result.error, /NEBIS_CLAUDE_BIN does not point to an executable/)

  const existingHostE2e = spawnSync(process.execPath, [path.join(ROOT, 'scripts/verify-host-e2e.mjs'), '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 15_000,
  })
  assert.equal(existingHostE2e.status, 0, existingHostE2e.stderr)
  assert.match(existingHostE2e.stdout, /trigger\/capture\/process\/return/)

  const doc = readText(DOC)
  for (const version of ['2.1.358', '0.179.0', '2.6.4']) assert.ok(doc.includes(version), `doc records real host version ${version}`)
  assert.ok(doc.includes('2026-12-28'), 'doc records the verification date')
  assert.ok(doc.includes('node scripts/verify-cross-agent-reuse.mjs all --json'), 'doc names the reproducible command')
  assert.ok(doc.includes('scripts/verify-cross-agent-reuse.mjs'))
  assert.match(doc, /夹具/, 'doc distinguishes fixture tests')
  assert.match(doc, /不是真实宿主|不作为真实宿主|不冒充真实宿主/, 'doc does not present fixtures as real host E2E')
  assert.match(doc, /opencode 2\.x|opencode 2\.6\.4/, 'doc records the opencode recall limitation')
  assert.match(doc, /not-supported|不支持自动召回|仅记录轮次|手动/, 'doc describes opencode recall mode difference')
  assert.match(doc, /skip|跳过|SKIPPED/i, 'doc explains missing-host skip behavior')
  assert.match(doc, /过期|陈旧|stale/, 'doc records stale/no-regression checks')
  assert.match(doc, /跨项目|cross-project/, 'doc records cross-project isolation checks')

  const docsIndex = readText('docs/README.md')
  assert.ok(docsIndex.includes('testing/cross-agent-reuse-validation.zh-CN.md'), 'docs index links the cross-agent evidence doc')
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const text = readText(file)
    assert.ok(text.includes('docs/testing/cross-agent-reuse-validation.zh-CN.md') || text.includes('cross-agent-reuse-validation'), `${file} links the cross-agent evidence doc`)
    assert.ok(text.includes('verify-cross-agent-reuse.mjs'), `${file} names the cross-agent reuse script`)
  }
  const validation = readText('docs/testing/product-validation.zh-CN.md')
  assert.ok(validation.includes('cross-agent-reuse-validation.zh-CN.md'), 'product validation links the cross-agent record')
  assert.ok(validation.includes('packages/cli/test/cross-agent-reuse.mjs'), 'fixture table registers the cross-agent fixture test')
  const limitations = readText('docs/product/known-limitations.zh-CN.md')
  assert.match(limitations, /P1-04|跨 Agent|跨宿主/, 'known limitations records the P1-04 boundary')
  const versionMatrix = readText('docs/testing/version-compatibility.zh-CN.md')
  assert.ok(versionMatrix.includes('cross-agent-reuse-validation.zh-CN.md'), 'version matrix links the cross-agent record')
  const plan = readText('docs/plan-2026-12-26-product-capability-remediation.zh-CN.md')
  assert.match(plan, /P1-04 跨 Agent 知识复用验证 \| 已完成（2026-12-28/, 'plan marks P1-04 completed with date')
  assert.match(plan, /P1-04 完成/, 'plan revision log records P1-04')
  for (const needle of ['claude-code', 'codex', 'opencode']) assert.ok(doc.includes(needle), `doc covers host ${needle}`)
})
