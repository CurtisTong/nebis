/**
 * SPEC-32: runtime evidence ingestion, declared-vs-observed diff and the
 * containment/quarantine loop.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  RUNTIME_EVIDENCE_SCHEMA,
  evaluateRuntimeEvidence,
  parseEvidenceInput,
  readIngestedRuntimeEvidence,
} from '../dist/runtime-evidence.js'
import { readQuarantinedSkills, readRevokedTokens } from '../dist/skill-quarantine.js'
import { canonicalJson } from '../dist/skill-deps.js'
import { sha256 } from '../dist/util.js'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const cli = path.join(cliRoot, 'bin', 'nebis.mjs')

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'NEBIS_TRUSTED_POLICY_HASH']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

function runCli(args, { cwd, env = {}, expectExit = null } = {}) {
  const res = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: cleanEnv(env),
    encoding: 'utf8',
    timeout: 30000,
  })
  if (expectExit !== null) {
    assert.equal(res.status, expectExit, `${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  }
  return res
}

function jsonOf(res) {
  return JSON.parse(res.stdout)
}

function makeWorkspace(t, prefix = 'nebis-spec32-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  return { root, home, project, env: { HOME: home, USERPROFILE: home } }
}

function skillBody(name) {
  return `---\nname: ${name}\ndescription: ${name} workflow\n---\n\nFollow the documented workflow.\n`
}

function capabilityManifest({ egress = ['api.github.com'], write = ['out'], env = ['GITHUB_TOKEN'] } = {}) {
  return JSON.stringify({
    capabilities: {
      fs: { read: ['README.md'], write },
      net: { egress },
      exec: { mode: 'workspace', commands: ['npm test'] },
      secrets: { env },
      mcp: { servers: ['github'], tools: ['list_issues'] },
    },
  }, null, 2)
}

function writeSkill(dir, name, body = skillBody(name), files = {}) {
  const skillDir = path.join(dir, 'skills', name)
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), body)
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(skillDir, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  return skillDir
}

function eventsOf(project) {
  const file = path.join(project, '.nebis', 'ledger.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function lstatSafe(file) {
  try {
    return fs.lstatSync(file)
  } catch {
    return null
  }
}

test('SPEC-32 SARIF 2.1.0 and advisory JSON findings are always tagged advisory', () => {
  const sarif = JSON.stringify({
    version: '2.1.0',
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    runs: [{
      tool: { driver: { name: 'SnykSkill', version: '1.2.3' } },
      results: [
        {
          ruleId: 'EXT-001',
          level: 'error',
          message: { text: 'prompt override phrase detected' },
          properties: { skill: 'demo' },
        },
        {
          ruleId: 'EXT-002',
          level: 'warning',
          message: { text: 'external URL in helper script' },
          locations: [{ physicalLocation: { artifactLocation: { uri: 'skills/other/scripts/run.sh' } } }],
        },
      ],
    }],
  })
  const parsedSarif = parseEvidenceInput(sarif)
  assert.equal(parsedSarif.schema, RUNTIME_EVIDENCE_SCHEMA)
  assert.equal(parsedSarif.sourceFormat, 'sarif')
  assert.equal(parsedSarif.advisoryFindings.length, 2)
  assert.equal(parsedSarif.advisoryFindings[0].source, 'advisory')
  assert.notEqual(parsedSarif.advisoryFindings[0].source, 'verified')
  assert.equal(parsedSarif.advisoryFindings[0].tool, 'SnykSkill')
  assert.equal(parsedSarif.advisoryFindings[0].version, '1.2.3')
  assert.equal(parsedSarif.advisoryFindings[0].ruleId, 'EXT-001')
  assert.equal(parsedSarif.advisoryFindings[0].severity, 'high')
  assert.equal(parsedSarif.advisoryFindings[0].skill, 'demo')
  assert.equal(parsedSarif.advisoryFindings[0].message, 'prompt override phrase detected')
  assert.equal(parsedSarif.advisoryFindings[1].skill, 'other')
  assert.ok(parsedSarif.advisoryFindings.every((finding) => finding.source === 'advisory'))
  assert.deepEqual(parsedSarif.events, [])

  const advisory = JSON.stringify({
    format: 'advisory',
    tool: 'CiscoSkillScan',
    version: '2.0.0',
    findings: [{ ruleId: 'ADV-1', severity: 'high', skill: 'demo', message: 'suspicious instruction' }],
  })
  const parsedAdvisory = parseEvidenceInput(advisory)
  assert.equal(parsedAdvisory.sourceFormat, 'advisory')
  assert.equal(parsedAdvisory.advisoryFindings.length, 1)
  assert.equal(parsedAdvisory.advisoryFindings[0].source, 'advisory')
  assert.equal(parsedAdvisory.advisoryFindings[0].tool, 'CiscoSkillScan')
  assert.equal(parsedAdvisory.advisoryFindings[0].skill, 'demo')
})

test('SPEC-32 runtime JSONL declared-vs-observed diff separates conformant, violating and unobserved skills', () => {
  const jsonl = [
    { source: 'openshell', skill: 'demo', kind: 'net_egress', target: 'api.github.com', ts: '2027-01-01T00:00:01Z' },
    { source: 'openshell', skill: 'demo', kind: 'secret_access', target: 'GITHUB_TOKEN' },
    { source: 'openshell', skill: 'demo', kind: 'fs_write', target: 'out/result.txt' },
    { source: 'host', skill: 'demo', kind: 'exec', target: 'npm test' },
    { source: 'mcp-gateway', skill: 'demo', kind: 'mcp_tool_authorized', target: 'list_issues' },
    { source: 'openshell', skill: 'rogue', kind: 'net_egress', target: 'evil.example.org' },
    { source: 'mcp-gateway', skill: 'rogue', kind: 'tool_denied', target: 'shell_exec' },
    { source: 'mcp-gateway', skill: 'rogue', kind: 'taint_blocked', target: 'untrusted_input' },
    { source: 'ahp', skill: 'watch', kind: 'l2_escalate', target: 'rule-42', detail: 'supervision escalated' },
  ].map((entry) => JSON.stringify(entry)).join('\n')
  const parsed = parseEvidenceInput(jsonl)
  assert.equal(parsed.events.length, 9)
  assert.equal(parsed.events.find((event) => event.kind === 'mcp_tool_denied').skill, 'rogue')
  assert.equal(parsed.events.find((event) => event.source === 'ahp').kind, 'l2_escalate')

  const manifest = JSON.parse(capabilityManifest())
  const input = {
    events: parsed.events,
    advisoryFindings: parsed.advisoryFindings,
    skillEntries: [
      { skill: 'demo', manifest },
      { skill: 'rogue', manifest },
      { skill: 'watch', manifest },
      { skill: 'silent', manifest },
    ],
    preset: 'balanced',
  }
  const evaluation = evaluateRuntimeEvidence(input)
  assert.equal(evaluation.evidenceDigest, `sha256:${sha256(`${RUNTIME_EVIDENCE_SCHEMA}\n${canonicalJson({ events: parsed.events, advisoryFindings: parsed.advisoryFindings })}`)}`)
  assert.equal(evaluation.skills.demo.runtimeConformance, 'observed-conformant')
  assert.deepEqual(evaluation.skills.demo.violations, [])
  assert.deepEqual(evaluation.skills.demo.advisoryNotes, [])

  assert.equal(evaluation.skills.rogue.runtimeConformance, 'observed-violation')
  const codes = evaluation.skills.rogue.violations.map((violation) => violation.code).sort()
  assert.deepEqual(codes, ['runtime-mcp-denied', 'runtime-taint-blocked', 'runtime-undeclared-egress'])
  const egress = evaluation.skills.rogue.violations.find((violation) => violation.code === 'runtime-undeclared-egress')
  assert.equal(egress.tier, 'L1')
  assert.equal(egress.severity, 'high')
  assert.equal(egress.skill, 'rogue')
  assert.equal(egress.target, 'evil.example.org')
  const taint = evaluation.skills.rogue.violations.find((violation) => violation.code === 'runtime-taint-blocked')
  assert.equal(taint.severity, 'critical')

  // L2 supervision events are advisory notes only; they never become L1 violations.
  assert.equal(evaluation.skills.watch.runtimeConformance, 'observed-conformant')
  assert.deepEqual(evaluation.skills.watch.violations, [])
  assert.equal(evaluation.skills.watch.advisoryNotes.length, 1)
  assert.equal(evaluation.skills.watch.advisoryNotes[0].code, 'runtime-supervision-alert')
  assert.equal(evaluation.skills.watch.advisoryNotes[0].tier, 'L2')
  assert.equal(evaluation.skills.watch.advisoryNotes[0].source, 'advisory')

  // Missing telemetry is never treated as conformant.
  assert.equal(evaluation.skills.silent.runtimeConformance, 'unobserved')
  assert.deepEqual(evaluation.skills.silent.violations, [])
  assert.deepEqual(evaluation.skills.silent.advisoryNotes, [])

  assert.equal(evaluateRuntimeEvidence(input).evidenceDigest, evaluation.evidenceDigest)
})

test('SPEC-32 SARIF ingest leaves runtimeConformance unobserved and attaches advisory findings', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo')
  const sarifFile = path.join(fx.root, 'scanner.sarif')
  fs.writeFileSync(sarifFile, JSON.stringify({
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'ExternalSkillScanner', version: '9.9.9' } },
      results: [{
        ruleId: 'ADV-777',
        level: 'error',
        message: { text: 'external advisory finding' },
        properties: { skill: 'demo' },
      }],
    }],
  }))

  const res = runCli(['skills', 'ingest', '--file', sarifFile, '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const payload = jsonOf(res)
  assert.equal(payload.advisoryFindings.length, 1)
  assert.equal(payload.advisoryFindings[0].source, 'advisory')
  assert.equal(payload.advisoryFindings[0].source === 'verified', false)
  assert.deepEqual(payload.violations, [])
  assert.equal(payload.runtimeConformance.demo, 'unobserved')
  assert.equal(payload.summary.unobserved >= 1, true)

  const doctor = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  const projectReport = doctor.skillTrust.local.find((report) => report.source?.root?.startsWith(fx.project))
  const demo = projectReport.skills.find((skill) => skill.skill === 'demo')
  assert.ok(demo)
  assert.equal(demo.checks.runtimeConformance, 'unobserved')
  assert.deepEqual(demo.runtimeViolations, [])
  assert.equal(demo.advisoryFindings.length, 1)
  assert.equal(demo.advisoryFindings[0].source, 'advisory')
  assert.equal(demo.advisoryFindings[0].ruleId, 'ADV-777')
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'quarantine', 'demo.json')), false)
})

test('SPEC-32 balanced preset alerts in doctor and today without auto-quarantine', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': capabilityManifest(),
  })
  writeSkill(path.join(fx.project, '.nebis'), 'silent', skillBody('silent'), {
    'skill-manifest.json': capabilityManifest(),
  })
  const evidenceFile = path.join(fx.root, 'runtime.jsonl')
  fs.writeFileSync(evidenceFile, [
    { source: 'openshell', skill: 'demo', kind: 'net_egress', target: 'evil.example.org' },
    { source: 'ahp', skill: 'demo', kind: 'l2_escalate', target: 'rule-1', detail: 'supervision alert' },
  ].map((entry) => JSON.stringify(entry)).join('\n') + '\n')

  const preview = jsonOf(runCli(['skills', 'ingest', '--file', evidenceFile, '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  }))
  assert.equal(preview.dryRun, true)
  assert.equal(preview.written, false)
  assert.equal(preview.preset, 'balanced')
  assert.equal(preview.runtimeConformance.demo, 'observed-violation')
  assert.equal(preview.runtimeConformance.silent, 'unobserved')
  assert.deepEqual(preview.plannedAutoQuarantine, [])
  assert.ok(preview.nextCommands.some((command) => command.includes('nebis skills quarantine demo')))
  assert.equal(preview.violations.some((violation) => violation.code === 'runtime-undeclared-egress'), true)
  assert.equal(preview.advisoryNotes.some((note) => note.code === 'runtime-supervision-alert'), true)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'evidence', 'latest.json')), false)
  assert.equal(eventsOf(fx.project).some((event) => event.event === 'evidence:ingested'), false)

  const applied = jsonOf(runCli(['skills', 'ingest', '--file', evidenceFile, '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  }))
  assert.equal(applied.written, true)
  assert.match(applied.evidenceDigest, /^sha256:[a-f0-9]{64}$/)
  assert.equal(applied.evidenceDigest, preview.evidenceDigest)
  assert.deepEqual(applied.autoQuarantined, [])
  assert.equal(applied.nextCommands.some((command) => command.includes('nebis skills quarantine demo')), true)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'evidence', 'latest.json')), true)
  const evidenceDir = path.join(fx.project, '.nebis', 'evidence')
  assert.ok(fs.readdirSync(evidenceDir).some((name) => /^evidence-.*\.json$/.test(name)))
  assert.equal(readIngestedRuntimeEvidence(path.join(fx.project, '.nebis'))?.evidenceDigest, applied.evidenceDigest)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'quarantine', 'demo.json')), false)
  assert.equal(eventsOf(fx.project).some((event) => event.event === 'skill:quarantined'), false)
  assert.equal(eventsOf(fx.project).filter((event) => event.event === 'evidence:ingested').length, 1)

  const doctor = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  const projectReport = doctor.skillTrust.local.find((report) => report.source?.root?.startsWith(fx.project))
  const demo = projectReport.skills.find((skill) => skill.skill === 'demo')
  const silent = projectReport.skills.find((skill) => skill.skill === 'silent')
  assert.equal(demo.checks.runtimeConformance, 'observed-violation')
  assert.equal(demo.admission, 'admitted')
  assert.equal(demo.runtimeViolations.some((violation) => violation.code === 'runtime-undeclared-egress'), true)
  assert.equal(silent.checks.runtimeConformance, 'unobserved')

  const today = jsonOf(runCli(['today', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  const action = today.actions.find((item) => item.action === 'quarantine-skill' && item.skill === 'demo')
  assert.ok(action, JSON.stringify(today.actions))
  assert.match(action.nextCommand, /nebis skills quarantine demo --reason 'runtime violation' --write/)
})

test('SPEC-32 strict preset auto-quarantines L1 violations and export refuses with exit 3', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--preset', 'strict', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': capabilityManifest(),
  })
  runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const linkPath = path.join(fx.project, '.agents', 'skills', 'demo')
  const linkStat = lstatSafe(linkPath)
  assert.ok(linkStat && linkStat.isSymbolicLink(), 'export created a host symlink')

  const evidenceFile = path.join(fx.root, 'runtime.jsonl')
  fs.writeFileSync(evidenceFile, `${JSON.stringify({ source: 'openshell', skill: 'demo', kind: 'net_egress', target: 'evil.example.org' })}\n`)
  const ingested = jsonOf(runCli(['skills', 'ingest', '--file', evidenceFile, '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  }))
  assert.equal(ingested.preset, 'strict')
  assert.deepEqual(ingested.plannedAutoQuarantine, ['demo'])
  assert.equal(ingested.autoQuarantined.length, 1)
  assert.equal(ingested.autoQuarantined[0].skill, 'demo')
  assert.match(ingested.evidenceDigest, /^sha256:[a-f0-9]{64}$/)

  const quarantineFile = path.join(fx.project, '.nebis', 'quarantine', 'demo.json')
  assert.equal(fs.existsSync(quarantineFile), true)
  const quarantine = JSON.parse(fs.readFileSync(quarantineFile, 'utf8'))
  assert.equal(quarantine.format, 'nebis-skill-quarantine/v1')
  assert.equal(quarantine.skill, 'demo')
  assert.match(quarantine.reason, /runtime/)
  assert.equal(quarantine.evidenceDigest, ingested.evidenceDigest)
  assert.equal(quarantine.triggeredBy, 'runtime-evidence-l1')
  assert.equal(lstatSafe(linkPath), null, 'quarantine removed the exported symlink')

  const revokedFile = path.join(fx.project, '.nebis', 'policies', 'revoked-tokens.json')
  assert.equal(fs.existsSync(revokedFile), true)
  const revoked = JSON.parse(fs.readFileSync(revokedFile, 'utf8'))
  assert.equal(revoked.format, 'nebis-revoked-tokens/v1')
  assert.equal(revoked.tokens.some((token) => token.skill === 'demo' && token.evidenceDigest === ingested.evidenceDigest && token.triggeredBy === 'runtime-evidence-l1'), true)
  assert.equal(readQuarantinedSkills('project', { cwd: fx.project, home: fx.home }).demo.skill, 'demo')
  assert.equal(readRevokedTokens('project', { cwd: fx.project, home: fx.home }).tokens.some((token) => token.skill === 'demo'), true)

  const ledger = eventsOf(fx.project)
  const quarantinedEvent = ledger.find((event) => event.event === 'skill:quarantined' && event.skill === 'demo')
  assert.ok(quarantinedEvent)
  assert.equal(quarantinedEvent.evidenceDigest, ingested.evidenceDigest)
  assert.equal(quarantinedEvent.triggeredBy, 'runtime-evidence-l1')
  assert.ok(Array.isArray(quarantinedEvent.removedExports))
  assert.equal(quarantinedEvent.removedExports.some((entry) => entry.dest === linkPath), true)

  const refusedExport = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 3,
  })
  const exportPayload = jsonOf(refusedExport)
  assert.match(exportPayload.error, /skill-quarantined|local skill quarantine/)
  assert.equal(lstatSafe(linkPath), null)

  const refusedPolicy = runCli(['export', '--scope', 'project', '--policy-target', 'codex', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 3,
  })
  assert.match(jsonOf(refusedPolicy).error, /skill-quarantined|local skill quarantine/)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'policies', 'codex.json')), false)

  const admissions = eventsOf(fx.project).filter((event) => event.event === 'skill:admission' && event.ok === false)
  assert.ok(admissions.length >= 1)
  const latest = admissions.at(-1)
  assert.equal(latest.decisions.some((decision) => decision.skill === 'demo' && decision.reasons.includes('skill-quarantined')), true)
  assert.equal(latest.policyDecisionChain.advisoryDigests.includes(ingested.evidenceDigest), true)

  const doctor = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  const projectReport = doctor.skillTrust.local.find((report) => report.source?.root?.startsWith(fx.project))
  const demo = projectReport.skills.find((skill) => skill.skill === 'demo')
  assert.equal(demo.admission, 'denied')
  assert.equal(demo.quarantined, true)
  assert.equal(demo.reasons.some((reason) => reason.code === 'skill-quarantined'), true)
  assert.equal(demo.checks.runtimeConformance, 'observed-violation')

  const today = jsonOf(runCli(['today', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  assert.equal(today.actions.some((item) => item.action === 'review-quarantined-skill' && item.skill === 'demo'), true)
  assert.equal(today.actions.some((item) => item.action === 'quarantine-skill' && item.skill === 'demo'), false)
})

test('SPEC-32 manual quarantine and unquarantine lifecycle with reasons', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo')

  assert.equal(runCli(['skills', 'quarantine'], { cwd: fx.project, env: fx.env }).status, 2)
  assert.equal(runCli(['skills', 'quarantine', 'demo', '--write', '--json'], { cwd: fx.project, env: fx.env }).status, 2)
  assert.equal(runCli(['skills', 'unquarantine', 'demo', '--write', '--json'], { cwd: fx.project, env: fx.env }).status, 2)
  assert.equal(runCli(['skills', 'ingest', '--json'], { cwd: fx.project, env: fx.env }).status, 2)
  assert.equal(runCli(['skills', 'ingest', '--file', path.join(fx.root, 'missing.json'), '--json'], {
    cwd: fx.project,
    env: fx.env,
  }).status, 2)

  const quarantineFile = path.join(fx.project, '.nebis', 'quarantine', 'demo.json')
  const preview = jsonOf(runCli(['skills', 'quarantine', 'demo', '--reason', 'suspicious behaviour', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  }))
  assert.equal(preview.dryRun, true)
  assert.equal(preview.written, false)
  assert.equal(fs.existsSync(quarantineFile), false)
  assert.equal(eventsOf(fx.project).some((event) => event.event === 'skill:quarantined'), false)

  const applied = jsonOf(runCli(['skills', 'quarantine', 'demo', '--reason', 'suspicious behaviour', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  }))
  assert.equal(applied.written, true)
  assert.equal(fs.existsSync(quarantineFile), true)
  const ledgerAfterQuarantine = eventsOf(fx.project)
  const quarantineEvent = ledgerAfterQuarantine.find((event) => event.event === 'skill:quarantined')
  assert.ok(quarantineEvent)
  assert.equal(quarantineEvent.skill, 'demo')
  assert.equal(quarantineEvent.reason, 'suspicious behaviour')
  assert.equal(quarantineEvent.triggeredBy, 'manual')
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'policies', 'revoked-tokens.json')), true)

  const doctorQuarantined = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  const projectQuarantined = doctorQuarantined.skillTrust.local.find((report) => report.source?.root?.startsWith(fx.project))
  assert.equal(projectQuarantined.skills.find((skill) => skill.skill === 'demo').quarantined, true)
  assert.equal(projectQuarantined.skills.find((skill) => skill.skill === 'demo').admission, 'denied')

  const unquarantinePreview = jsonOf(runCli(['skills', 'unquarantine', 'demo', '--reason', 'reviewed and cleared', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  }))
  assert.equal(unquarantinePreview.dryRun, true)
  assert.equal(fs.existsSync(quarantineFile), true)

  const unquarantineApplied = jsonOf(runCli(['skills', 'unquarantine', 'demo', '--reason', 'reviewed and cleared', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  }))
  assert.equal(unquarantineApplied.written, true)
  assert.equal(fs.existsSync(quarantineFile), false)
  const ledgerAfterUnquarantine = eventsOf(fx.project)
  const unquarantineEvent = ledgerAfterUnquarantine.find((event) => event.event === 'skill:unquarantined')
  assert.ok(unquarantineEvent)
  assert.equal(unquarantineEvent.skill, 'demo')
  assert.equal(unquarantineEvent.reason, 'reviewed and cleared')
  const revoked = JSON.parse(fs.readFileSync(path.join(fx.project, '.nebis', 'policies', 'revoked-tokens.json'), 'utf8'))
  assert.equal(revoked.tokens.some((token) => token.skill === 'demo'), false)

  const doctorClean = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  const projectClean = doctorClean.skillTrust.local.find((report) => report.source?.root?.startsWith(fx.project))
  const demo = projectClean.skills.find((skill) => skill.skill === 'demo')
  assert.equal(demo.quarantined, false)
  assert.equal(demo.admission, 'admitted')
})

test('SPEC-32 enforcementTier progresses from tier0 to tier1 to tier2 in doctor --skills', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': capabilityManifest(),
  })

  const tier0 = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  assert.equal(tier0.skillTrust.enforcementTier, 'tier0-admission-only')
  const local0 = tier0.skillTrust.local.find((report) => report.source?.root?.startsWith(fx.project))
  assert.equal(local0.enforcementTier, 'tier0-admission-only')

  runCli(['export', '--scope', 'project', '--policy-target', 'claude-code', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const tier1 = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  assert.equal(tier1.skillTrust.enforcementTier, 'tier1-host-native')
  const local1 = tier1.skillTrust.local.find((report) => report.source?.root?.startsWith(fx.project))
  assert.equal(local1.enforcementTier, 'tier1-host-native')

  runCli(['export', '--scope', 'project', '--policy-target', 'openshell', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const tier2 = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  assert.equal(tier2.skillTrust.enforcementTier, 'tier2-compiled-backends')
  const local2 = tier2.skillTrust.local.find((report) => report.source?.root?.startsWith(fx.project))
  assert.equal(local2.enforcementTier, 'tier2-compiled-backends')
})
