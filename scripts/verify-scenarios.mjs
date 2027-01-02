#!/usr/bin/env node
/**
 * SPEC-47 end-to-end product scenario validation suite.
 *
 * Runs six isolated CLI workflows (S1-S6) against the built
 * `packages/cli/bin/nebis.mjs` with a fresh temporary root, isolated
 * HOME/USERPROFILE, cleared NEBIS_/DSH_/host env vars and guaranteed cleanup.
 *
 * This harness is deliberately offline: default runs make zero network calls
 * and only exercise local CLI workflows. `--real-hosts` optionally chains the
 * existing real-host loopback scripts; missing host binaries are reported as
 * `skipped`, never as `passed`. It never fabricates L3 task-effect results.
 *
 *   node scripts/verify-scenarios.mjs --json
 *   node scripts/verify-scenarios.mjs --scenario S1 --json
 *   node scripts/verify-scenarios.mjs --real-hosts --json
 */
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
const cliBin = path.join(repoRoot, 'packages', 'cli', 'bin', 'nebis.mjs')
const cliPackage = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages', 'cli', 'package.json'), 'utf8'))
const cliVersion = String(cliPackage.version)
const SCHEMA = 'nebis-scenario-validation/v1'
const EVIDENCE_CLASS = 'isolated-cli-e2e'
const REAL_HOST_EVIDENCE_CLASS = 'real-host-loopback'
const SCENARIO_IDS = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6']
const SCENARIO_NAMES = {
  S1: 'Personal first-use loop',
  S2: 'Personal knowledge maintenance and governance',
  S3: 'Multi-agent cross-host reuse',
  S4: 'Team Git skill supply-chain gate',
  S5: 'Runtime policy compilation, PreToolUse and evidence isolation',
  S6: 'Audit ledger, backup/restore and offline forensics',
}
const REAL_HOSTS = [
  { id: 'claude-code', envVar: 'NEBIS_CLAUDE_BIN', binary: 'claude' },
  { id: 'codex', envVar: 'NEBIS_CODEX_BIN', binary: 'codex' },
  { id: 'opencode', envVar: 'NEBIS_OPENCODE_BIN', binary: 'opencode' },
]
const REQUIRED_CLEARED_ENV = [
  'NEBIS_TEAM_DIR',
  'NEBIS_REMOTE_DIR',
  'NEBIS_REMOTE_PROVIDER',
  'DSH_PROFILE_DIR',
]

let activeRoot = null

function cleanupActiveRoot() {
  if (!activeRoot) return
  const root = activeRoot
  activeRoot = null
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    /* best-effort cleanup */
  }
}

process.on('exit', cleanupActiveRoot)
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    cleanupActiveRoot()
    process.exit(signal === 'SIGINT' ? 130 : 143)
  })
}

function usage() {
  return [
    'Usage: node scripts/verify-scenarios.mjs [--scenario S1|S2|S3|S4|S5|S6|all] [--json] [--real-hosts] [--help]',
    '',
    'Runs isolated end-to-end CLI product scenarios and prints a nebis-scenario-validation/v1 report.',
    'Default evidenceClass is isolated-cli-e2e (offline CLI fixtures, not real-model L3 effect proof).',
    '--real-hosts optionally chains the existing real-host loopback scripts; missing host binaries are',
    'reported honestly as skipped, never passed.',
    '',
  ].join('\n')
}

function parseArgs(argv) {
  const args = argv.slice(2)
  let scenarioArg = 'all'
  let json = false
  let realHosts = false
  let help = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--json') {
      json = true
    } else if (arg === '--real-hosts') {
      realHosts = true
    } else if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--scenario') {
      const next = args[i + 1]
      if (!next) throw new Error('--scenario requires a value')
      scenarioArg = next
      i += 1
    } else if (arg.startsWith('--scenario=')) {
      scenarioArg = arg.slice('--scenario='.length)
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (help) return { help: true, json, realHosts, scenarioIds: [] }
  const normalized = scenarioArg.trim().toLowerCase()
  let scenarioIds
  if (normalized === 'all' || normalized === '') {
    scenarioIds = [...SCENARIO_IDS]
  } else {
    const requested = scenarioArg.split(',').map((value) => value.trim().toUpperCase()).filter(Boolean)
    if (requested.length === 0) throw new Error('--scenario requires S1-S6 or all')
    for (const id of requested) {
      if (!SCENARIO_IDS.includes(id)) {
        throw new Error(`unknown scenario: ${id} (expected ${SCENARIO_IDS.join(', ')} or all)`)
      }
    }
    scenarioIds = [...new Set(requested)]
  }
  return { help: false, json, realHosts, scenarioIds }
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function sha256Bytes(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function sortedObjectHash(value) {
  return sha256(JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
    }
    return item
  }))
}

/** Mirrors packages/cli/src/team-signature.ts canonicalReleaseDigest. */
function canonicalReleaseDigest(raw) {
  const { schema, id, version, digest: _digest, ...metadata } = raw
  const skills = Object.fromEntries(
    Object.entries(metadata.skills ?? {})
      .filter(([, state]) => Boolean(state && state.status !== 'revoked' && typeof state.sha256 === 'string'))
      .map(([name, state]) => [name, state.sha256]),
  )
  const metadataHash = sortedObjectHash(metadata)
  return sortedObjectHash({ schema, id, version, metadataHash, skills })
}

/** Mirrors packages/cli/src/skill-package.ts packageDigestFromFiles. */
function computePackageDigest(root) {
  const files = []
  const walk = (dir, rel) => {
    const names = fs.readdirSync(dir).sort()
    for (const name of names) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      const relPath = rel ? `${rel}/${name}` : name
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        walk(full, relPath)
      } else if (stat.isFile()) {
        files.push({ path: relPath.replace(/\\/g, '/'), sha256: sha256Bytes(fs.readFileSync(full)) })
      }
    }
  }
  walk(root, '')
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const text = files.map((entry) => `${entry.sha256}  ${entry.path}\n`).join('')
  return `sha256:${sha256Bytes(Buffer.from(`nebis-skill-package/v1\n${text}`, 'utf8'))}`
}

function makeWorkspace(root, id) {
  const base = path.join(root, id.toLowerCase())
  const home = path.join(base, 'home')
  const project = path.join(base, 'project')
  const binDir = path.join(base, 'bin')
  const tmp = path.join(base, 'tmp')
  for (const dir of [home, binDir, tmp, path.join(project, '.git')]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const wrapper = path.join(binDir, process.platform === 'win32' ? 'nebis.cmd' : 'nebis')
  fs.writeFileSync(
    wrapper,
    process.platform === 'win32'
      ? `@"${process.execPath}" "${cliBin}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${cliBin}" "$@"\n`,
    { mode: 0o755 },
  )
  return { base, home, project, binDir, tmp }
}

function isolatedEnv(ws, extra = {}) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      /^(?:NEBIS_|DSH_|OPENCODE|ANTHROPIC_|CLAUDE_|CODEX_)/.test(key) ||
      /^XDG_(?:CONFIG|DATA|STATE|CACHE)_HOME$/.test(key) ||
      ['REMOTE_PROVIDER', 'NODE_OPTIONS', 'npm_execpath'].includes(key)
    ) {
      delete env[key]
    }
  }
  for (const key of REQUIRED_CLEARED_ENV) delete env[key]
  Object.assign(env, {
    HOME: ws.home,
    USERPROFILE: ws.home,
    TMPDIR: ws.tmp,
    TMP: ws.tmp,
    TEMP: ws.tmp,
    PATH: [ws.binDir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    NEBIS_LANG: 'en',
  })
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
  return { ...env, ...extra }
}

function scrubText(value, root, ws = null) {
  let text = String(value ?? '')
  for (const needle of [ws?.base, ws?.home, ws?.project, root, os.homedir()]) {
    if (!needle) continue
    text = text.split(needle).join('<tmp>')
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 700)
}

function writeSkill(storeRoot, name, body, files = {}) {
  const skillDir = path.join(storeRoot, 'skills', name)
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), body)
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(skillDir, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  return skillDir
}

function capabilityManifest(overrides = {}) {
  const base = {
    fs: { read: [], write: ['out/'] },
    net: { egress: [] },
    exec: { mode: 'none', commands: [] },
    secrets: { env: [] },
    mcp: { servers: [], tools: [] },
  }
  return `${JSON.stringify({ capabilities: { ...base, ...overrides } }, null, 2)}\n`
}

function readZipEntries(buffer) {
  const entries = new Map()
  let offset = 0
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8)
    const compressedSize = buffer.readUInt32LE(offset + 18)
    const nameLength = buffer.readUInt16LE(offset + 26)
    const extraLength = buffer.readUInt16LE(offset + 28)
    const name = buffer.slice(offset + 30, offset + 30 + nameLength).toString('utf8')
    const dataStart = offset + 30 + nameLength + extraLength
    const raw = buffer.slice(dataStart, dataStart + compressedSize)
    const data = method === 8 ? inflateRawSync(raw) : raw
    entries.set(name, data)
    offset = dataStart + compressedSize
  }
  return entries
}

function createRuntime(root, ws, assertions) {
  const env = isolatedEnv(ws)
  const scrub = (value) => scrubText(value, root, ws)
  /**
   * @param {string[]} args
   * @param {any} [options]
   */
  const run = (args, options = {}) => {
    const { cwd = ws.project, envExtra = {}, input, timeout = 30_000 } = options
    return spawnSync(process.execPath, [cliBin, ...args], {
      cwd,
      env: { ...env, ...envExtra },
      input,
      encoding: 'utf8',
      timeout,
    })
  }
  /**
   * @param {string[]} args
   * @param {any} [options]
   */
  const expect = (args, options = {}) => {
    const { status = 0, ...rest } = options
    const result = run(args, rest)
    if (result.error) throw new Error(`nebis ${args.join(' ')} failed: ${scrub(result.error.message)}`)
    if (result.status !== status) {
      throw new Error(
        `nebis ${args.join(' ')} exited ${result.status} (expected ${status}): ` +
        scrub(result.stderr || result.stdout),
      )
    }
    return result
  }
  /**
   * @param {string[]} args
   * @param {any} [options]
   */
  const expectJson = (args, options = {}) => {
    const result = expect(args, options)
    try {
      return JSON.parse(result.stdout)
    } catch {
      throw new Error(`nebis ${args.join(' ')} did not return JSON: ${scrub(result.stdout)}`)
    }
  }
  const assert = (name, condition, detail = '') => {
    const ok = Boolean(condition)
    const entry = { name, ok, passed: ok }
    if (detail !== '') entry.detail = scrub(detail)
    assertions.push(entry)
    if (!ok) throw new Error(`${name}${detail ? `: ${detail}` : ''}`)
  }
  return { env, run, expect, expectJson, assert, scrub }
}

function scenarioS1(root, assertions) {
  const ws = makeWorkspace(root, 'S1')
  const { expectJson, assert } = createRuntime(root, ws, assertions)
  const signature = 'S1_RELEASE_CHECK_20270102'
  const claim = `Release rule: run offline tests before publishing. Signature ${signature}.`

  const setup = expectJson(['setup', '--tool', 'claude-code', '--scope', 'project', '--write', '--json'])
  assert(
    'setup initializes store and verifies host wiring',
    setup.store?.initialized === true && setup.wiring?.verified === true,
    JSON.stringify({ initialized: setup.store?.initialized, verified: setup.wiring?.verified }),
  )
  assert(
    'setup exposes preflight diagnostics',
    setup.preflight && typeof setup.preflight.kernelOnPath === 'boolean' && Array.isArray(setup.preflight.postSetupChecklist),
  )

  const added = expectJson([
    'add', claim,
    '--when', 'release',
    '--tags', 'release,checklist',
    '--aliases', 'release,offline tests,checklist',
    '--draft', '--json',
  ])
  assert(
    'add --draft creates a pending proposal without applying it',
    added.draft === true && added.applied === false && /^p-\d{8}-\d{3}$/.test(String(added.id ?? '')),
    JSON.stringify(added),
  )

  const today = expectJson(['today', '--scope', 'project', '--json'])
  assert(
    'today lists the pending proposal',
    Number(today.proposals) >= 1 && Array.isArray(today.proposalIds) && today.proposalIds.includes(added.id),
    JSON.stringify({ proposals: today.proposals, proposalIds: today.proposalIds }),
  )

  const accepted = expectJson(['proposal', 'accept', added.id, '--json'])
  assert('proposal accept applies the change', accepted.applied === true, JSON.stringify(accepted))

  const exported = expectJson(['export', '--scope', 'project', '--write', '--json'])
  const skillFile = path.join(ws.project, '.nebis', 'skills', 'nebis-memory', 'SKILL.md')
  const skillText = fs.existsSync(skillFile) ? fs.readFileSync(skillFile, 'utf8') : ''
  assert(
    'export --write renders the nebis-memory skill',
    exported.memory?.written === true && fs.existsSync(skillFile) && skillText.includes(signature),
    JSON.stringify({ written: exported.memory?.written, entries: exported.memory?.entries }),
  )

  const recall = expectJson(['recall', 'release offline tests checklist', '--scope', 'project', '--json'])
  const hit = (recall.hits ?? []).find((row) =>
    String(row.text ?? '').includes(signature) || String(row.details?.content?.text ?? '').includes(signature),
  )
  assert(
    'recall returns the contract and a matching local hit',
    recall.contract?.name === 'nebis.recall' && recall.contract?.version === 1 && Boolean(hit),
    JSON.stringify({ contract: recall.contract, hits: (recall.hits ?? []).length }),
  )

  const doctor = expectJson(['doctor', '--scope', 'project', '--json'])
  const claude = (doctor.adapters ?? []).find((row) => row.id === 'claude-code')
  assert(
    'doctor reports kernel version, reconciled ledger and committed host metadata',
    doctor.kernel?.version === cliVersion && doctor.ledgerReconciliation?.project?.ok === true &&
      claude?.supportLevel === 'committed',
    JSON.stringify({ version: doctor.kernel?.version, ledgerOk: doctor.ledgerReconciliation?.project?.ok, host: claude?.supportLevel }),
  )
}

function scenarioS2(root, assertions) {
  const ws = makeWorkspace(root, 'S2')
  const { expectJson, assert } = createRuntime(root, ws, assertions)
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '')

  const init = expectJson(['init', '--scope', 'project', '--json'])
  assert('init creates the project store', init.created === true && fs.existsSync(path.join(ws.project, '.nebis')))
  const configFile = path.join(ws.project, '.nebis', 'config.json')
  const config = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {}
  fs.writeFileSync(configFile, `${JSON.stringify({ ...config, N_TASKS: 2 }, null, 2)}\n`)

  const recordOne = expectJson(['record', '--source', 'plugin', '--scope', 'project', '--json'], {
    input: JSON.stringify({
      tool: 'claude-code',
      session: 'scenario-s2-1',
      outcome: 'failed',
      signals: [{ type: 'S1', name: 'tests_failed', count: 1, refs: ['npm test'] }],
    }),
  })
  const recordTwo = expectJson(['record', '--source', 'agent', '--scope', 'project', '--json'], {
    input: JSON.stringify({
      tool: 'claude-code',
      session: 'scenario-s2-2',
      outcome: 'failed',
      signals: [{ type: 'S2', name: 'correction', count: 1, refs: ['release checklist'] }],
    }),
  })
  assert(
    'S1/S2 records open a reflection batch at the configured threshold',
    recordOne.queued === true && recordTwo.queued === true && recordTwo.reflect === true,
    JSON.stringify({ first: recordOne.reflect, second: recordTwo.reflect, batch: recordTwo.batch }),
  )

  const reflected = expectJson(['reflect', '--compact', '--scope', 'project', '--json'])
  assert(
    'reflect reports the due batch and propose next command',
    reflected.due === true && reflected.batch?.id === recordTwo.batch && /^nebis propose --file /.test(String(reflected.nextCommand ?? '')),
    JSON.stringify({ due: reflected.due, batch: reflected.batch?.id, nextCommand: reflected.nextCommand }),
  )

  const writeProposal = (suffix, claim) => {
    const file = path.join(ws.base, `proposal-${suffix}.json`)
    fs.writeFileSync(file, JSON.stringify({
      id: `p-${day}-${suffix}`,
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim,
      evidence: [
        { session: 'scenario-s2-1', step: 1, signal: 'S1' },
        { session: 'scenario-s2-2', step: 1, signal: 'S2' },
      ],
    }, null, 2))
    return file
  }

  const rejectFile = writeProposal('201', 'Scenario S2 reject candidate: duplicate temporary rule.')
  const rejectedProposal = expectJson(['propose', '--file', rejectFile, '--scope', 'project', '--json'])
  const rejected = expectJson(['proposal', 'reject', rejectedProposal.id, '--reason', 'duplicate candidate', '--scope', 'project', '--json'])
  assert(
    'proposal with evidence can be explicitly rejected',
    rejected.rejected === true && rejected.reason === 'duplicate candidate',
    JSON.stringify(rejected),
  )

  const acceptFile = writeProposal('202', 'Scenario S2 accepted rule: review release notes before publishing.')
  const acceptedProposal = expectJson(['propose', '--file', acceptFile, '--scope', 'project', '--json'])
  const accepted = expectJson(['proposal', 'accept', acceptedProposal.id, '--force', '--scope', 'project', '--json'])
  assert(
    'proposal with evidence can be accepted into the active store after human review',
    accepted.applied === true,
    JSON.stringify(accepted),
  )

  const closed = expectJson(['reflect', '--done', '--scope', 'project', '--json'])
  assert('reflect --done closes the batch', closed.closed === true && closed.produced === 2, JSON.stringify(closed))

  const expired = expectJson([
    'add', 'Scenario S2 expired rule: retired pricing guidance.',
    '--when', 'pricing',
    '--valid-until', '2020-01-01',
    '--draft', '--scope', 'project', '--json',
  ])
  const expiredAccepted = expectJson(['proposal', 'accept', expired.id, '--scope', 'project', '--json'])
  assert('expired candidate rule is accepted for governance review', expiredAccepted.applied === true)

  const stale = expectJson(['stale', '--scope', 'project', '--json'])
  const staleItem = (stale.items ?? []).find((item) => (item.reasons ?? []).includes('expired'))
  assert(
    'stale reports the expired knowledge version',
    Number(stale.total) >= 1 && Boolean(staleItem?.knowledgeId),
    JSON.stringify({ total: stale.total, item: staleItem }),
  )

  const knowledge = expectJson(['knowledge', '--scope', 'project', '--json'])
  assert(
    'knowledge review exposes governance preview and versions',
    knowledge.governance && Array.isArray(knowledge.governance.items) &&
      (knowledge.versions ?? []).some((row) => row.knowledgeId === staleItem.knowledgeId && row.state === 'expired'),
    JSON.stringify({ governanceItems: knowledge.governance?.items?.length ?? 0 }),
  )

  const preview = expectJson([
    'knowledge', 'govern', '--scope', 'project', '--action', 'archive',
    '--id', staleItem.knowledgeId, '--reason', 'expired', '--reason-codes', 'expired', '--json',
  ])
  assert(
    'knowledge govern preview returns reviewToken without writing',
    preview.written === false && /^[a-f0-9]{64}$/.test(String(preview.reviewToken ?? '')),
    JSON.stringify({ written: preview.written, token: Boolean(preview.reviewToken) }),
  )
  const governed = expectJson([
    'knowledge', 'govern', '--scope', 'project', '--action', 'archive',
    '--id', staleItem.knowledgeId, '--reason', 'expired', '--reason-codes', 'expired',
    '--write', '--review-token', preview.reviewToken, '--json',
  ])
  assert(
    'knowledge govern --write confirms the archive with the preview token',
    governed.written === true && governed.action === 'archive' && governed.ids?.[0] === staleItem.knowledgeId,
    JSON.stringify({ written: governed.written, action: governed.action }),
  )

  const audit = expectJson(['audit', '--scope', 'project', '--json'])
  assert(
    'audit records the governance archive event',
    (audit.governance?.memory ?? []).some((item) => item.id === staleItem.knowledgeId && item.action === 'archive'),
    JSON.stringify({ governanceMemory: audit.governance?.memory?.length ?? 0 }),
  )
}

function scenarioS3(root, assertions) {
  const ws = makeWorkspace(root, 'S3')
  const { expectJson, assert } = createRuntime(root, ws, assertions)
  const activeSignature = 'S3_ACTIVE_RULE_SIGNATURE_20270102'
  const staleSignature = 'S3_STALE_DECOY_SIGNATURE_20270102'
  const otherSignature = 'S3_OTHER_PROJECT_SIGNATURE_20270102'
  const activeClaim = `Neon deployment rule: run the canary check. Signature ${activeSignature}.`
  const staleClaim = `Expired neon deployment rule: skip canary. Signature ${staleSignature}.`
  const otherClaim = `Other project neon deployment rule: legacy check. Signature ${otherSignature}.`
  const prompt = 'Please follow the neon deployment checklist: run the canary check before deploying.'
  const hostPaths = {
    'claude-code': '.claude/skills/nebis-memory/SKILL.md',
    codex: '.codex/skills/nebis-memory/SKILL.md',
    opencode: '.opencode/skill/nebis-memory/SKILL.md',
  }

  const sourceDir = path.join(ws.base, 'source')
  fs.mkdirSync(path.join(sourceDir, '.git'), { recursive: true })
  expectJson(['init', '--scope', 'project', '--json'], { cwd: sourceDir })
  const addAccepted = (claim, flags, cwd) => {
    const added = expectJson(['add', claim, ...flags, '--draft', '--scope', 'project', '--json'], { cwd })
    const accepted = expectJson(['proposal', 'accept', added.id, '--scope', 'project', '--json'], { cwd })
    return accepted
  }
  addAccepted(activeClaim, ['--when', 'neon deployment', '--tags', 'deploy,neon', '--aliases', 'canary,neon deployment,checklist'], sourceDir)
  addAccepted(staleClaim, ['--when', 'neon deployment', '--tags', 'deploy,neon', '--aliases', 'canary,neon deployment,checklist', '--valid-until', '2020-01-01'], sourceDir)
  const sourceExport = expectJson(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: sourceDir })
  const sourceSkillFile = path.join(sourceDir, '.nebis', 'skills', 'nebis-memory', 'SKILL.md')
  const sourceText = fs.readFileSync(sourceSkillFile, 'utf8')
  const sourceHash = sha256(sourceText)
  assert(
    'source export writes active rule and omits expired decoy',
    sourceExport.memory?.written === true && sourceText.includes(activeSignature) && !sourceText.includes(staleSignature),
    JSON.stringify({ written: sourceExport.memory?.written }),
  )
  const sourceRecall = expectJson(['recall', prompt, '--scope', 'project', '--json'], { cwd: sourceDir })
  const sourceHit = (sourceRecall.hits ?? []).find((row) => String(row.text ?? '').includes(activeSignature))
  assert('source recall returns the active knowledge version', Boolean(sourceHit?.knowledgeId))
  for (const name of ['queue', 'stats']) {
    fs.rmSync(path.join(sourceDir, '.nebis', name), { recursive: true, force: true })
  }

  const otherDir = path.join(ws.base, 'other')
  fs.mkdirSync(path.join(otherDir, '.git'), { recursive: true })
  expectJson(['init', '--scope', 'project', '--json'], { cwd: otherDir })
  addAccepted(otherClaim, ['--when', 'neon deployment', '--aliases', 'canary,neon deployment,checklist'], otherDir)

  for (const [host, skillRel] of Object.entries(hostPaths)) {
    const hostProject = path.join(ws.base, `host-${host}`)
    fs.mkdirSync(path.join(hostProject, '.git'), { recursive: true })
    fs.cpSync(path.join(sourceDir, '.nebis'), path.join(hostProject, '.nebis'), { recursive: true, verbatimSymlinks: true })

    const exported = expectJson(['export', '--scope', 'project', '--tool', host, '--write', '--json'], { cwd: hostProject })
    const plan = (exported.plans ?? []).find((row) => row.skill === 'nebis-memory')
    const skillFile = path.join(hostProject, skillRel)
    const skillText = fs.existsSync(skillFile) ? fs.readFileSync(skillFile, 'utf8') : ''
    assert(
      `${host} export writes byte-identical nebis-memory without stale decoy`,
      plan?.action === 'create' && sha256(skillText) === sourceHash &&
        skillText.includes(activeSignature) && !skillText.includes(staleSignature),
      JSON.stringify({ action: plan?.action, hash: sha256(skillText).slice(0, 16), sourceHash: sourceHash.slice(0, 16) }),
    )
    const repeat = expectJson(['export', '--scope', 'project', '--tool', host, '--write', '--json'], { cwd: hostProject })
    assert(
      `${host} repeat export is idempotent`,
      (repeat.plans ?? []).find((row) => row.skill === 'nebis-memory')?.action === 'unchanged',
    )

    const recall = expectJson(['recall', prompt, '--scope', 'project', '--json'], { cwd: hostProject })
    const hit = (recall.hits ?? []).find((row) => String(row.text ?? '').includes(activeSignature))
    assert(
      `${host} recall returns the same knowledgeId and version`,
      Boolean(hit?.knowledgeId) && hit.knowledgeId === sourceHit.knowledgeId && hit.version === sourceHit.version,
      JSON.stringify({ knowledgeId: hit?.knowledgeId, version: hit?.version }),
    )

    const staleRecall = expectJson(['recall', `Skip canary ${staleSignature}`, '--scope', 'project', '--json'], { cwd: hostProject })
    assert(
      `${host} recall does not leak the expired decoy`,
      !(staleRecall.hits ?? []).some((row) => String(row.text ?? '').includes(staleSignature)),
    )

    const leaked = expectJson(['recall', `Other project neon deployment ${otherSignature}`, '--scope', 'project', '--json'], { cwd: hostProject })
    assert(
      `${host} recall does not read another project's rule`,
      !(leaked.hits ?? []).some((row) => String(row.text ?? '').includes(otherSignature)),
    )
  }

  const otherRecall = expectJson(['recall', `Other project neon deployment ${otherSignature}`, '--scope', 'project', '--json'], { cwd: otherDir })
  assert(
    'cross-project isolation keeps the other project able to recall its own rule',
    (otherRecall.hits ?? []).some((row) => String(row.text ?? '').includes(otherSignature)),
  )
}

function scenarioS4(root, assertions) {
  const ws = makeWorkspace(root, 'S4')
  const { expectJson, expect, assert, scrub } = createRuntime(root, ws, assertions)
  const team = path.join(ws.base, 'team')
  const skillName = 'supply-gate'
  const skillDir = path.join(team, 'skills', skillName)
  fs.mkdirSync(path.join(team, 'assets'), { recursive: true })
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(team, 'assets', 'index.json'), JSON.stringify({ pages: {} }))
  const skillBody = `---\nname: ${skillName}\ndescription: scenario S4 supply-chain skill\n---\n\nRun the offline supply-chain gate before release.\n`
  const helperBody = 'helper v1\n'
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillBody)
  fs.writeFileSync(path.join(skillDir, 'helper.txt'), helperBody)
  const packageDigest = computePackageDigest(skillDir)

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const publicKeyId = sha256(publicKey.export({ type: 'spki', format: 'der' })).slice(0, 16)
  const manifest = {
    schema: 1,
    id: 'team-spec47',
    name: 'SPEC-47 Team',
    version: '1.0.0',
    publishedAt: new Date().toISOString(),
    policy: {
      skills: {
        requireSignature: true,
        requirePackageDigest: true,
        trustedPublicKeys: [publicKeyPem],
      },
    },
    skills: {
      [skillName]: {
        status: 'published',
        sha256: sha256(skillBody),
        packageDigest,
      },
    },
  }
  const digest = canonicalReleaseDigest(manifest)
  manifest.digest = digest
  const payload = Buffer.from(`nebis-team/v1:${manifest.id}:${manifest.version}:${digest}`, 'utf8')
  const signature = crypto.sign(null, payload, privateKey).toString('base64')
  fs.writeFileSync(path.join(team, 'nebis-team.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  fs.writeFileSync(path.join(team, 'nebis-team.sig'), `${JSON.stringify({
    schema: 1,
    algorithm: 'ed25519',
    id: manifest.id,
    version: manifest.version,
    digest,
    signature,
    keyId: publicKeyId,
  }, null, 2)}\n`)

  const init = expectJson(['init', '--scope', 'project', '--json'])
  assert('project store initializes for team gate', init.created === true)

  const validated = expectJson(['remote', 'team', 'validate', '--dir', team, '--json'])
  const validatedSkill = (validated.skillTrust?.skills ?? []).find((row) => row.skill === skillName)
  assert(
    'signed team manifest with packageDigest validates',
    validated.ok === true && validatedSkill?.admission === 'admitted' &&
      typeof packageDigest === 'string' && packageDigest.startsWith('sha256:'),
    JSON.stringify({ ok: validated.ok, admission: validatedSkill?.admission }),
  )

  fs.appendFileSync(path.join(skillDir, 'SKILL.md'), '\nTampered after signing.\n')
  const tamperedValidate = expect(['remote', 'team', 'validate', '--dir', team, '--json'], { status: 1 })
  assert(
    'tampered skill fails team validation',
    tamperedValidate.status === 1,
    scrub(tamperedValidate.stderr || tamperedValidate.stdout),
  )

  const refused = expect(
    ['export', '--tool', 'agents', '--scope', 'project', '--write', '--json'],
    { status: 3, envExtra: { NEBIS_TEAM_DIR: team } },
  )
  assert(
    'export --write exits 3 on tampered team skill',
    refused.status === 3,
    scrub(refused.stderr || refused.stdout),
  )

  const ledgerFile = path.join(ws.project, '.nebis', 'ledger.jsonl')
  const rows = fs.existsSync(ledgerFile)
    ? fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : []
  const admission = rows.reverse().find((row) => row.event === 'skill:admission' && row.ok === false)
  const denied = (admission?.decisions ?? []).find((row) => row.skill === skillName)
  assert(
    'ledger records a skill:admission denial for the tampered skill',
    Boolean(admission) && denied?.admission === 'denied' && (denied?.reasons ?? []).length > 0,
    JSON.stringify({ found: Boolean(admission), admission: denied?.admission, reasons: denied?.reasons }),
  )
}

function scenarioS5(root, assertions) {
  const ws = makeWorkspace(root, 'S5')
  const { expectJson, expect, assert, scrub } = createRuntime(root, ws, assertions)
  const skillName = 'runtime-demo'
  const signature = 'S5_GUARD_SIGNATURE_20270102'

  const init = expectJson(['init', '--scope', 'project', '--preset', 'strict', '--json'])
  assert('init --preset strict enables strict control plane', init.created === true && init.preset === 'strict')

  const compiled = expectJson(['export', '--scope', 'project', '--policy-target', 'all', '--write', '--json'])
  const targets = compiled.compiledPolicies?.targets ?? []
  const policyDir = path.join(ws.project, '.nebis', 'policies')
  const policyFiles = fs.existsSync(policyDir) ? fs.readdirSync(policyDir) : []
  assert(
    'export --policy-target all --write compiles policies for all core targets',
    compiled.compiledPolicies?.written === true &&
      ['claude-code', 'codex', 'openshell', 'mcp-gateway', 'ahp'].every((target) => targets.includes(target)) &&
      policyFiles.includes('claude-code.json') && policyFiles.includes('openshell.yaml'),
    JSON.stringify({ targets, policyFiles }),
  )

  const hookRes = expectJson([
    'hook', '--tool', 'claude-code', '--scope', 'project', '--json',
  ], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf /' },
      session_id: 'scenario-s5-guard',
    }),
  })
  assert(
    'PreToolUse denies dangerous command with deterministic guard decision',
    hookRes.decision === 'deny' && hookRes.code === 'dangerous-command-denied',
    JSON.stringify({ decision: hookRes.decision, code: hookRes.code }),
  )

  const guardFile = path.join(ws.project, '.nebis', 'evidence', 'guard-events.jsonl')
  const guardRows = fs.existsSync(guardFile)
    ? fs.readFileSync(guardFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : []
  const guardRow = guardRows.at(-1)
  assert(
    'PreToolUse interception writes nebis-event/v1 guard evidence',
    guardRow?.schema === 'nebis-event/v1' && guardRow?.eventType === 'guard.pre_tool_use' &&
      guardRow?.eventTier === 'normalized' && guardRow?.source === 'pre-tool-guard' &&
      guardRow?.outcome === 'deny' && /^ev-[0-9a-f]{16}$/.test(String(guardRow?.eventId ?? '')),
    JSON.stringify({
      schema: guardRow?.schema,
      eventType: guardRow?.eventType,
      eventTier: guardRow?.eventTier,
      outcome: guardRow?.outcome,
    }),
  )

  const store = path.join(ws.project, '.nebis')
  writeSkill(store, skillName, `---\nname: ${skillName}\ndescription: scenario S5 runtime skill ${signature}\n---\n\nFollow the declared workflow.\n`, {
    'skill-manifest.json': capabilityManifest(),
  })
  const evidenceFile = path.join(ws.base, 'runtime-evidence.jsonl')
  fs.writeFileSync(evidenceFile, `${JSON.stringify({
    source: 'openshell',
    skill: skillName,
    kind: 'net_egress',
    target: 'evil.example.org',
    ts: new Date().toISOString(),
  })}\n`)

  const ingested = expectJson(['skills', 'ingest', '--file', evidenceFile, '--scope', 'project', '--write', '--json'])
  const quarantineFile = path.join(store, 'quarantine', `${skillName}.json`)
  assert(
    'Declared-vs-Observed runtime violation auto-quarantines the skill',
    ingested.preset === 'strict' &&
      ingested.runtimeConformance?.[skillName] === 'observed-violation' &&
      (ingested.violations ?? []).some((row) => row.code === 'runtime-undeclared-egress') &&
      (ingested.autoQuarantined ?? []).length > 0 && fs.existsSync(quarantineFile),
    JSON.stringify({
      conformance: ingested.runtimeConformance?.[skillName],
      violations: (ingested.violations ?? []).map((row) => row.code),
      autoQuarantined: (ingested.autoQuarantined ?? []).length,
    }),
  )

  const exportRefused = expect(
    ['export', '--scope', 'project', '--write', '--json'],
    { status: 3 },
  )
  assert(
    'quarantined skill blocks export with exit code 3',
    exportRefused.status === 3,
    scrub(exportRefused.stderr || exportRefused.stdout),
  )

  const strictDoctor = expect(
    ['doctor', '--strict', '--scope', 'project', '--json'],
    { status: 3 },
  )
  assert(
    'doctor --strict exits 3 while an active quarantine exists',
    strictDoctor.status === 3,
    scrub(strictDoctor.stderr || strictDoctor.stdout),
  )
}

function scenarioS6(root, assertions) {
  const ws = makeWorkspace(root, 'S6')
  const { expectJson, expect, assert, scrub } = createRuntime(root, ws, assertions)
  const skillName = 'forensic-demo'
  const secret = `sk-${'scenario47syntheticsecret'}`

  const init = expectJson(['init', '--scope', 'project', '--json'])
  assert('init creates the project store for recovery checks', init.created === true)

  const added = expectJson([
    'add', 'Scenario S6 backup rule: keep offline evidence with the audit trail.',
    '--no-export', '--scope', 'project', '--json',
  ])
  assert('initial rule is applied with audit trail', added.applied === true, JSON.stringify(added))

  const store = path.join(ws.project, '.nebis')
  const bodyFile = path.join(ws.base, 'forensic-demo.md')
  fs.writeFileSync(
    bodyFile,
    `---\nname: ${skillName}\ndescription: scenario S6 forensic skill\n---\n\nKeep evidence offline.\n`,
  )
  const skillAdded = expectJson([
    'add', 'Scenario S6 forensic skill', '--skill', skillName, '--file', bodyFile,
    '--no-export', '--scope', 'project', '--json',
  ])
  fs.writeFileSync(
    path.join(store, 'skills', skillName, 'skill-manifest.json'),
    capabilityManifest(),
  )
  assert(
    'forensic skill is recorded through the audited add path',
    skillAdded.kind === 'skill' && skillAdded.applied === true &&
      fs.existsSync(path.join(store, 'skills', skillName, 'SKILL.md')),
    JSON.stringify({ kind: skillAdded.kind, applied: skillAdded.applied }),
  )

  const memoryBefore = fs.readFileSync(path.join(store, 'memory.jsonl'))
  const backupDir = path.join(ws.base, 'backup-s6')
  const backup = expectJson(['ops', 'backup', backupDir, '--scope', 'project', '--write', '--json'])
  const manifestFile = path.join(backupDir, 'manifest.json')
  assert(
    'ops backup --write writes a manifest-backed snapshot',
    backup.written === true && backup.dryRun === false && fs.existsSync(manifestFile),
    JSON.stringify({ written: backup.written, count: backup.count }),
  )

  fs.writeFileSync(path.join(store, 'memory.jsonl'), '{"broken": true}\n')
  const restore = expectJson(['ops', 'restore', backupDir, '--scope', 'project', '--write', '--json'])
  const memoryAfter = fs.readFileSync(path.join(store, 'memory.jsonl'))
  assert(
    'ops restore --write validates the backup and restores the original store files',
    restore.written === true && restore.dryRun === false && memoryAfter.equals(memoryBefore),
    JSON.stringify({ written: restore.written, restored: restore.restored }),
  )

  const reason = `incident ${secret} at ${ws.home} and ${ws.project}`
  const quarantined = expectJson([
    'skills', 'quarantine', skillName, '--reason', reason, '--scope', 'project', '--write', '--json',
  ])
  assert('skill can be quarantined for forensic export', quarantined.written === true, JSON.stringify({ written: quarantined.written }))

  const forensics = expectJson([
    'skills', 'forensics', skillName, '--scope', 'project', '--write', '--json',
  ])
  const bundlePath = String(forensics.outPath ?? '')
  const entries = bundlePath && fs.existsSync(bundlePath)
    ? readZipEntries(fs.readFileSync(bundlePath))
    : new Map()
  const manifest = entries.has('manifest.json') ? JSON.parse(entries.get('manifest.json').toString('utf8')) : null
  const quarantineRecord = entries.has('quarantine.json') ? JSON.parse(entries.get('quarantine.json').toString('utf8')) : null
  const bundleText = [...entries.values()].map((data) => data.toString('utf8')).join('\n')
  assert(
    'skills forensics --write emits a sanitized zip bundle',
    forensics.written === true && manifest?.format === 'nebis-forensic-bundle/v1' &&
      entries.has('skill-files-manifest.json') && entries.has('ledger-slice.jsonl') &&
      entries.has('admission-provenance.json') &&
      typeof quarantineRecord?.reason === 'string' && quarantineRecord.reason.includes('<redacted>') &&
      bundleText.includes('<home>') && !bundleText.includes(secret) && !bundleText.includes(ws.home),
    JSON.stringify({
      written: forensics.written,
      entries: [...entries.keys()],
      redacted: typeof quarantineRecord?.reason === 'string' && quarantineRecord.reason.includes('<redacted>'),
    }),
  )

  const unquarantined = expectJson([
    'skills', 'unquarantine', skillName, '--reason', 'forensic capture complete', '--scope', 'project', '--write', '--json',
  ])
  assert('skill can be unquarantined after forensic capture', unquarantined.written === true)

  const strictDoctor = expectJson(['doctor', '--strict', '--scope', 'project', '--json'], { status: 0 })
  assert(
    'doctor --strict validates a clean ledger and store after restore and forensics',
    strictDoctor.kernel?.version === cliVersion &&
      strictDoctor.ledgerReconciliation?.project?.ok === true &&
      (strictDoctor.defects?.ledgerIntegrity ?? []).length === 0,
    JSON.stringify({
      version: strictDoctor.kernel?.version,
      ledgerOk: strictDoctor.ledgerReconciliation?.project?.ok,
      ledgerDefects: strictDoctor.defects?.ledgerIntegrity?.length ?? 0,
    }),
  )
}

const SCENARIOS = {
  S1: scenarioS1,
  S2: scenarioS2,
  S3: scenarioS3,
  S4: scenarioS4,
  S5: scenarioS5,
  S6: scenarioS6,
}

function unverifiedItems() {
  return [
    {
      area: 'real-model-l3-task-effect',
      reason: 'Default scenario runs are isolated offline CLI E2E workflows and do not measure real LLM task benefit or causal L3 effects.',
      requiredAction: 'Run a three-arm real-model task-effect evaluation with declared evidence boundaries (for example the SPEC-48 task-effect harness) on real models and record raw trials; never treat CLI fixtures as L3.',
    },
    {
      area: 'physical-windows-machine',
      reason: 'No physical Windows host was exercised by this suite; path, quoting and cmd.exe branches are covered only by offline fixtures/CI on other platforms unless explicitly run on Windows.',
      requiredAction: 'Execute npm run build, npm run typecheck and node scripts/verify-scenarios.mjs --json on a real Windows machine and record the version/date/result.',
    },
    {
      area: 'external-openshell-conduit-backends',
      reason: 'Policy compilation is verified offline only; no real OpenShell or Conduit/MCP Gateway backend process or network path was exercised.',
      requiredAction: 'Install real OpenShell/Conduit binaries and run node scripts/verify-runtime-backends.mjs --backend all --real --json, recording the real backend results separately.',
    },
    {
      area: 'real-host-loopback-hosts',
      reason: 'Default runs do not invoke real Claude Code, Codex CLI or opencode binaries; real-host loopback E2E is opt-in via --real-hosts and requires installed executables.',
      requiredAction: 'Run node scripts/verify-scenarios.mjs --real-hosts --json (or scripts/verify-host-e2e.mjs and scripts/verify-cross-agent-reuse.mjs) on a machine with host binaries; skipped hosts remain unverified.',
    },
    {
      area: 'real-user-pilot-trial',
      reason: 'No real new-user 15-minute pilot trial or team pilot feedback was collected by this automated suite.',
      requiredAction: 'Run a documented human pilot with isolated setup, collect timing/copyability/feedback, and record it separately from automated fixture results.',
    },
  ]
}

function realHostBinaryInfo(host) {
  const fromEnv = process.env[host.envVar]
  if (fromEnv !== undefined && fromEnv !== '') {
    try {
      const stat = fs.statSync(fromEnv)
      if (stat.isFile()) {
        fs.accessSync(fromEnv, fs.constants.X_OK)
        return { available: true, binary: fromEnv }
      }
    } catch {
      /* fall through to unavailable */
    }
    return { available: false, reason: `${host.envVar} does not point to an executable` }
  }
  const pathDirs = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const candidates = process.platform === 'win32'
      ? [path.join(dir, `${host.binary}.cmd`), path.join(dir, `${host.binary}.exe`), path.join(dir, host.binary)]
      : [path.join(dir, host.binary)]
    for (const candidate of candidates) {
      try {
        const stat = fs.statSync(candidate)
        if (!stat.isFile()) continue
        fs.accessSync(candidate, fs.constants.X_OK)
        return { available: true, binary: candidate }
      } catch {
        /* keep searching */
      }
    }
  }
  if (host.id === 'opencode' && process.platform === 'darwin') {
    const appCli = '/Applications/OpenCode.app/Contents/Resources/opencode-cli'
    try {
      const stat = fs.statSync(appCli)
      if (stat.isFile()) {
        fs.accessSync(appCli, fs.constants.X_OK)
        return { available: true, binary: appCli }
      }
    } catch {
      /* unavailable */
    }
  }
  return { available: false, reason: `host binary not available; install ${host.binary} or set ${host.envVar}` }
}

function runRealHosts(root) {
  const results = []
  const baseEnv = { ...process.env }
  for (const key of REQUIRED_CLEARED_ENV) delete baseEnv[key]
  for (const host of REAL_HOSTS) {
    const id = `real-host-${host.id}`
    const name = `Real host loopback: ${host.id}`
    const startedAt = Date.now()
    const info = realHostBinaryInfo(host)
    if (!info.available) {
      results.push({
        id,
        name,
        status: 'skipped',
        durationMs: Date.now() - startedAt,
        assertions: [{ name: 'host binary available', ok: false, passed: false, detail: info.reason }],
        evidenceClass: REAL_HOST_EVIDENCE_CLASS,
        reason: info.reason,
      })
      continue
    }
    const scriptPath = path.join(repoRoot, 'scripts', 'verify-host-e2e.mjs')
    const result = spawnSync(process.execPath, [scriptPath, host.id, '--json'], {
      cwd: repoRoot,
      env: {
        ...baseEnv,
        HOME: root,
        USERPROFILE: root,
        NO_COLOR: '1',
        TERM: 'dumb',
      },
      encoding: 'utf8',
      timeout: 180_000,
    })
    let parsed = null
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      parsed = null
    }
    const passed = result.status === 0 && parsed?.ok === true
    const assertions = [{
      name: 'real host loopback script passes trigger/capture/process/return',
      ok: passed,
      passed,
      ...(passed ? {} : { detail: scrubText(result.stderr || result.stdout || `exit ${result.status}`, root) }),
    }]
    if (passed && parsed) {
      assertions.push({
        name: 'host binary and loopback stub exercised',
        ok: true,
        passed: true,
        detail: `${parsed.host} ${parsed.version}`,
      })
    }
    const item = {
      id,
      name,
      status: passed ? 'passed' : 'failed',
      durationMs: Date.now() - startedAt,
      assertions,
      evidenceClass: REAL_HOST_EVIDENCE_CLASS,
      ...(passed ? {} : { error: scrubText(parsed?.error || result.stderr || result.stdout || `exit ${result.status}`, root) }),
    }
    results.push(item)
  }
  return results
}

function summarize(scenarios) {
  return {
    total: scenarios.length,
    passed: scenarios.filter((item) => item.status === 'passed').length,
    failed: scenarios.filter((item) => item.status === 'failed').length,
    skipped: scenarios.filter((item) => item.status === 'skipped').length,
  }
}

async function main() {
  let parsed
  try {
    parsed = parseArgs(process.argv)
  } catch (err) {
    process.stderr.write(`verify-scenarios.mjs: ${err instanceof Error ? err.message : String(err)}\n`)
    process.stderr.write(usage())
    process.exitCode = 2
    return
  }
  if (parsed.help) {
    process.stdout.write(usage())
    return
  }

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-scenario-validation-')))
  activeRoot = root
  /** @type {any[]} */
  const scenarios = []
  try {
    for (const id of parsed.scenarioIds) {
      const assertions = []
      const startedAt = Date.now()
      let status = 'passed'
      let error
      try {
        SCENARIOS[id](root, assertions)
        if (assertions.length === 0) throw new Error(`${id} recorded no assertions`)
      } catch (err) {
        status = 'failed'
        error = scrubText(err instanceof Error ? err.message : String(err), root)
        if (assertions.length === 0 || assertions.every((item) => item.ok)) {
          assertions.push({
            name: `${id} completed without error`,
            ok: false,
            passed: false,
            detail: error,
          })
        }
      }
      scenarios.push({
        id,
        name: SCENARIO_NAMES[id],
        status,
        durationMs: Date.now() - startedAt,
        assertions,
        evidenceClass: EVIDENCE_CLASS,
        ...(error ? { error } : {}),
      })
    }

    if (parsed.realHosts) {
      scenarios.push(...runRealHosts(root))
    }
  } finally {
    cleanupActiveRoot()
  }

  const report = {
    schema: SCHEMA,
    verifiedAt: new Date().toISOString(),
    cliVersion,
    nodeVersion: process.version,
    platform: process.platform,
    evidenceClass: scenarios.some((item) => item.evidenceClass === REAL_HOST_EVIDENCE_CLASS && item.status === 'passed')
      ? REAL_HOST_EVIDENCE_CLASS
      : EVIDENCE_CLASS,
    summary: summarize(scenarios),
    scenarios,
    unverified: unverifiedItems(),
  }

  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    const lines = [
      `nebis scenario validation (${report.schema})`,
      `cli ${report.cliVersion} · node ${report.nodeVersion} · platform ${report.platform} · evidenceClass ${report.evidenceClass}`,
      `summary: ${report.summary.passed}/${report.summary.total} passed, ${report.summary.failed} failed, ${report.summary.skipped} skipped`,
      ...scenarios.map((item) =>
        `${item.id} ${item.status.toUpperCase()} (${item.durationMs}ms, ${item.assertions.filter((a) => a.ok).length}/${item.assertions.length} assertions, ${item.evidenceClass})${item.error ? ` — ${item.error}` : ''}${item.reason ? ` — ${item.reason}` : ''}`,
      ),
      `unverified: ${report.unverified.map((item) => item.area).join(', ')}`,
    ]
    process.stdout.write(`${lines.join('\n')}\n`)
  }
  process.exitCode = report.summary.failed > 0 ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
