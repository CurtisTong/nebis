/**
 * P0-08: first-value guide and isolated end-to-end rehearsal.
 *
 * Runs the documented Capture -> Proposal -> Review -> Recall path in a
 * temporary project with an isolated HOME/USERPROFILE and cleared NEBIS_* / DSH
 * environment. The manual add/import path is explicitly NOT real host-hook
 * evidence; the test asserts every captured record stays source="human".
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { discoverTestPlan } from '../../../scripts/run-tests.mjs'

const ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const BIN = path.join(ROOT, 'packages/cli/bin/nebis.mjs')
const GUIDE_REL = 'docs/guides/first-value.zh-CN.md'
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const readJson = (rel) => JSON.parse(readText(rel))

test('P0-08: first-value guide, README quick start, docs index and plan stay linked', () => {
  const guide = readText(GUIDE_REL)
  for (const needle of [
    'nebis --version',
    'nebis init',
    'nebis add',
    'nebis import --file notes.md --draft --write --json',
    'nebis today --json',
    'nebis proposal list --json',
    'nebis proposal show',
    'nebis proposal accept',
    'nebis export --write --json',
    'nebis recall "对外报价 含税 有效期" --json',
    'nebis recall --preview --task-type simple-qa --json',
    'nebis doctor --json',
    'nebis ops backup',
    'recovery.zh-CN.md',
    'backup-restore.zh-CN.md',
    'spec-18-recall-result-contract.zh-CN.md',
    'product-validation.zh-CN.md',
  ]) {
    assert.ok(guide.includes(needle), `first-value guide is missing ${needle}`)
  }
  for (const term of ['Capture', 'Proposal', 'Review', 'Recall']) {
    assert.ok(guide.includes(term), `first-value guide does not name stage ${term}`)
  }
  // Evidence boundary: manual capture must never be described as real host hooks.
  assert.match(guide, /source: "human"/)
  assert.match(guide, /不是真实宿主 Hook 采集/)
  assert.match(guide, /不是真实新用户人工试用/)
  assert.match(guide, /维护者脚本化隔离演练/)
  assert.match(guide, /未执行/)
  assert.match(guide, /AUTO_MERGE_MEMORY_ADD/)

  const readmeEn = readText('README.md')
  const readmeZh = readText('README.zh-CN.md')
  for (const [name, text] of [['README.md', readmeEn], ['README.zh-CN.md', readmeZh]]) {
    assert.ok(text.includes('docs/guides/first-value.zh-CN.md'), `${name} quick start links first-value guide`)
  }
  assert.match(readmeEn, /15-minute/i)
  assert.match(readmeZh, /15 分钟/)
  assert.ok(readText('docs/README.md').includes('guides/first-value.zh-CN.md'), 'docs index links first-value guide')
  assert.match(readText('docs/guides/recovery.zh-CN.md'), /first-value\.zh-CN\.md/, 'recovery guide links first-value guide')
  assert.match(readText('docs/guides/backup-restore.zh-CN.md'), /first-value\.zh-CN\.md/, 'backup guide links first-value guide')

  const plan = readText('docs/plan-2026-12-26-product-capability-remediation.zh-CN.md')
  assert.match(plan, /P0-08 首次闭环与 15 分钟验收 \| 已完成（2026-12-27/, 'plan marks P0-08 completed with evidence boundary')
  assert.match(plan, /P0-08 完成/, 'plan revision log records P0-08')
  assert.match(plan, /真实新用户.*未执行|未执行.*真实新用户|维护者隔离自动演练/, 'plan records the real-user trial boundary')
  assert.ok(
    readJson('package.json').scripts.test.includes('scripts/run-tests.mjs') &&
      discoverTestPlan().files.includes('packages/cli/test/first-value.mjs'),
    'first-value test is wired into npm test',
  )
})

test('P0-08: isolated first-value rehearsal reaches export, host-visible file, recall and doctor checks', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-first-value-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const binDir = path.join(root, 'bin')
  const tmp = path.join(root, 'tmp')
  for (const dir of [home, binDir, tmp, path.join(project, '.git')]) fs.mkdirSync(dir, { recursive: true })

  const wrapper = path.join(binDir, process.platform === 'win32' ? 'nebis.cmd' : 'nebis')
  fs.writeFileSync(
    wrapper,
    process.platform === 'win32'
      ? `@"${process.execPath}" "${BIN}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`,
    { mode: 0o755 },
  )
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^NEBIS_/.test(key)) delete env[key]
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'REMOTE_PROVIDER', 'NODE_OPTIONS']) delete env[key]
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    PATH: [binDir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  })
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot

  const run = (args, opts = {}) => {
    const result = spawnSync('nebis', args, {
      cwd: opts.cwd ?? project,
      env: { ...env, ...(opts.env ?? {}) },
      input: opts.input,
      encoding: 'utf8',
      timeout: 30_000,
      shell: process.platform === 'win32',
    })
    assert.equal(result.status, opts.status ?? 0, `nebis ${args.join(' ')} failed (${result.status})\n${result.stdout ?? ''}\n${result.stderr ?? ''}`)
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

  const started = Date.now()
  const expectedVersion = readJson('packages/cli/package.json').version
  assert.equal(run(['--version']).stdout.trim(), expectedVersion)

  // Install/init in the isolated project.
  const init = json(['init', '--scope', 'project', '--json'])
  assert.equal(init.scope, 'project')
  assert.equal(init.created, true)
  assert.ok(fs.existsSync(path.join(project, '.nebis')))

  // Capture: human add --draft and import --draft (preview then --write).
  const added = json([
    'add', '对外报价必须注明含税与有效期',
    '--when', '对外报价或合同',
    '--tags', 'pricing',
    '--aliases', '含税,报价',
    '--draft', '--json',
  ])
  assert.equal(added.draft, true)
  assert.equal(added.applied, false)
  assert.equal(added.exported, false)
  assert.equal(added.kind, 'memory')
  assert.match(added.id, /^p-\d{8}-001$/)

  fs.writeFileSync(
    path.join(project, 'notes.md'),
    '用户：内部包发布前必须运行离线测试，并记录结果。\n\n助手：好的，已在发布清单中加入离线测试步骤。\n',
  )
  const importedPreview = json(['import', '--file', 'notes.md', '--draft', '--json'])
  assert.equal(importedPreview.write, false)
  assert.equal(importedPreview.draft, true)
  assert.equal(importedPreview.written, null)
  assert.match(importedPreview.items[0].proposalId, /^p-\d{8}-002$/)
  const imported = json(['import', '--file', 'notes.md', '--draft', '--write', '--json'])
  assert.equal(imported.write, true)
  assert.equal(imported.draft, true)
  assert.equal(imported.source, 'human')
  assert.equal(imported.count, 1)
  assert.equal(imported.written.queue, 1)
  assert.deepEqual(imported.written.proposals, [importedPreview.items[0].proposalId])
  const importId = imported.written.proposals[0]

  // Proposal: both entries are pending, never merged directly by capture.
  const listed = json(['proposal', 'list', '--json'])
  assert.equal(listed.storeScope, 'project')
  assert.deepEqual(listed.pending.map((p) => p.id).sort(), [added.id, importId].sort())
  assert.equal(listed.merged.length, 0)
  assert.equal(listed.pending.every((p) => p.scope === 'memory' && p.action === 'add'), true)

  // Review: today, show, explicit accept.
  const today = json(['today', '--json'])
  assert.equal(today.proposals, 2)
  assert.deepEqual([...today.proposalIds].sort(), [added.id, importId].sort())
  assert.ok(today.actions.some((a) => a.action === 'review-proposals' && a.count === 2))

  const shown = json(['proposal', 'show', added.id, '--json'])
  assert.equal(shown.bucket, 'pending')
  assert.equal(shown.storeScope, 'project')
  assert.equal(shown.proposal.claim, '对外报价必须注明含税与有效期')
  assert.equal(shown.verificationStatus.status, 'unverified')
  assert.equal(shown.evidenceProvenance[0].tier, 'user-confirmed')
  assert.equal(shown.evidenceTrust.counts['host-hook'], 0)

  const acceptedAdd = json(['proposal', 'accept', added.id, '--json'])
  assert.equal(acceptedAdd.id, added.id)
  assert.equal(acceptedAdd.applied, true)
  assert.equal(acceptedAdd.risk, 'low')
  const acceptedImport = json(['proposal', 'accept', importId, '--json'])
  assert.equal(acceptedImport.id, importId)
  assert.equal(acceptedImport.applied, true)
  assert.equal(acceptedImport.risk, 'low')
  const afterAccept = json(['proposal', 'list', '--json'])
  assert.equal(afterAccept.pending.length, 0)
  assert.deepEqual(afterAccept.merged.map((p) => p.id).sort(), [added.id, importId].sort())

  // Export: preview, write, then inspect host-visible content.
  const exportPreview = json(['export', '--json'])
  assert.equal(exportPreview.dryRun, true)
  assert.ok(exportPreview.targets.some((target) => target.id === 'agents'))
  const exported = json(['export', '--write', '--json'])
  assert.equal(exported.dryRun, false)
  assert.equal(exported.memory.written, true)
  assert.equal(exported.memory.entries, 2)
  const agentPlan = exported.plans.find((plan) => plan.target === 'agents' && plan.skill === 'nebis-memory')
  assert.ok(agentPlan, 'export plans nebis-memory for the universal agents target')
  assert.ok(['create', 'unchanged'].includes(agentPlan.action))
  if (agentPlan.action === 'create') assert.equal(agentPlan.applied, true)

  const memoryLink = path.join(project, '.agents/skills/nebis-memory')
  assert.ok(fs.lstatSync(memoryLink).isSymbolicLink(), 'nebis-memory is linked into .agents/skills')
  const memorySkill = fs.readFileSync(path.join(memoryLink, 'SKILL.md'), 'utf8')
  assert.match(memorySkill, /^---\nname: nebis-memory/m)
  assert.ok(memorySkill.includes('对外报价必须注明含税与有效期'))
  assert.ok(memorySkill.includes('内部包发布前必须运行离线测试'))
  assert.match(memorySkill, /2 merged entries/)

  // Optional host target remains a file-level check, not host E2E evidence.
  const hostExport = json(['export', '--tool', 'claude-code', '--write', '--json'])
  assert.equal(hostExport.dryRun, false)
  assert.ok(hostExport.plans.some((plan) => plan.target === 'claude-code' && plan.skill === 'nebis-memory'))
  assert.ok(fs.lstatSync(path.join(project, '.claude/skills/nebis-memory')).isSymbolicLink())

  // Recall: JSON contract, details, preview without host claims.
  const recalled = json(['recall', '对外报价 含税 有效期', '--json'])
  assert.equal(recalled.contract.name, 'nebis.recall')
  assert.equal(recalled.contract.version, 1)
  assert.equal(recalled.contract.mode, 'search')
  const hit = recalled.hits.find((row) => row.text === '对外报价必须注明含税与有效期')
  assert.ok(hit, 'recall finds the accepted quote rule')
  assert.equal(hit.details.content.text, '对外报价必须注明含税与有效期')
  assert.ok(Array.isArray(hit.details.reason.channels) && hit.details.reason.channels.length > 0)
  assert.equal(hit.details.applicability.when, '对外报价或合同')
  assert.equal(hit.details.provenance.review.proposalId, added.id)
  assert.equal(hit.details.provenance.review.status, 'merged')
  assert.equal(hit.details.lifecycle.state, 'active')
  assert.ok(Array.isArray(hit.details.notices))
  assert.match(hit.details.feedback.readCommand, /^nebis usage memory m-/)

  const recalledImport = json(['recall', '内部包 离线测试', '--json'])
  assert.ok(recalledImport.hits.some((row) => row.text === '内部包发布前必须运行离线测试，并记录结果。'))

  const preview = json(['recall', '--preview', '--task-type', 'simple-qa', '--json', '对外报价 含税 有效期'])
  assert.equal(preview.contract.name, 'nebis.recall')
  assert.equal(preview.contract.mode, 'preview')
  assert.equal(preview.decision.action, 'inject')
  assert.equal(preview.decision.reason, 'selected')
  const selected = preview.selected.find((row) => row.text === '对外报价必须注明含税与有效期')
  assert.ok(selected, 'preview selects the accepted rule')
  assert.equal(selected.details.lifecycle.state, 'active')
  assert.equal(selected.details.provenance.review.proposalId, added.id)

  // Doctor: executable diagnoses and no store corruption; manual capture is not live host evidence.
  const doctor = json(['doctor', '--json'])
  assert.ok(doctor.kernel.onPath, 'isolated wrapper makes nebis discoverable on PATH')
  assert.equal(doctor.kernel.diagnosis.code, 'kernel-on-path')
  for (const key of ['incompleteLedgers', 'ledgerIntegrity', 'pendingTransactions', 'unusableSkills', 'unreadableMemory', 'mergeConflicts']) {
    assert.deepEqual(doctor.defects[key], [], `doctor defects.${key} should be empty`)
  }
  assert.ok(Array.isArray(doctor.diagnostics) && doctor.diagnostics.length > 0)
  for (const diagnosis of doctor.diagnostics) {
    for (const field of ['code', 'severity', 'reason', 'impact', 'remediation', 'guide']) {
      assert.equal(typeof diagnosis[field], 'string', `diagnosis.${field}`)
      assert.ok(diagnosis[field].trim().length > 0, `diagnosis.${field} is empty`)
    }
    assert.match(diagnosis.guide, /^docs\/guides\/recovery\.zh-CN\.md#/)
    assert.ok(diagnosis.nextCommand === null || typeof diagnosis.nextCommand === 'string')
    assert.ok(diagnosis.expectedExitCode === null || Number.isInteger(diagnosis.expectedExitCode))
  }
  assert.equal(doctor.adapters.filter((adapter) => adapter.verdict === 'live' || adapter.recorded > 0).length, 0)

  const queueDir = path.join(project, '.nebis/queue')
  const records = fs.readdirSync(queueDir)
    .filter((file) => file.endsWith('.jsonl'))
    .flatMap((file) => fs.readFileSync(path.join(queueDir, file), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)))
  assert.equal(records.length, 2)
  assert.equal(records.every((record) => record.source === 'human'), true, 'manual add/import records stay source=human')
  assert.equal(records.some((record) => record.source === 'native-hook' || record.source === 'plugin'), false)

  // Backup/restore handoff: preview then write a manifest-checked backup.
  const backupDir = path.join(root, 'backup-1')
  const backupPreview = json(['ops', 'backup', backupDir, '--json'])
  assert.equal(backupPreview.dryRun, true)
  assert.equal(fs.existsSync(backupDir), false)
  const backupWritten = json(['ops', 'backup', backupDir, '--write', '--json'])
  assert.equal(backupWritten.dryRun, false)
  assert.equal(backupWritten.written, true)
  assert.ok(fs.existsSync(path.join(backupDir, 'manifest.json')))
  const restorePreview = json(['ops', 'restore', backupDir, '--json'])
  assert.equal(restorePreview.dryRun, true)
  assert.equal(restorePreview.verified, true)

  const elapsedMs = Date.now() - started
  assert.ok(elapsedMs < 15 * 60 * 1000, `isolated rehearsal exceeded 15 minutes (${elapsedMs} ms)`)
  t.diagnostic(`first-value isolated rehearsal passed in ${(elapsedMs / 1000).toFixed(2)}s`)
})
