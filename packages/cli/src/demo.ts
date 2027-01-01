import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { die, KERNEL_ROOT, out } from './cli-core.js'
import { resolveLocale } from './locale.js'
import { computeSkillPackage } from './skill-package.js'
import { canonicalReleaseDigest, publicKeyId } from './team-signature.js'
import { sha256 } from './util.js'
import type { CliFlags } from './types.js'

interface DemoReportResult {
  format: string
  capture: { records: number }
  reflection: unknown
  gate: { filed: number }
}

interface DemoRunResult {
  id: string
  verdict: string
  passes: { baseline: number; candidate: number }
  runs: number
}

interface DemoExampleResult {
  steps: [
    { command: 'record'; session: string; summary?: string },
    { command: 'recall'; hits: number; target: string },
    { command: 'reflect'; batch: string; records: number },
    { command: 'propose'; id: string; claim: string; bucket?: string; runId: string },
    { command: 'replay'; id: string; verdict: string; passes: { baseline: number; candidate: number }; runs: number },
    { command: 'report'; records: number; proposals: number },
  ]
  report: { format: string; locale: string; capture: { records: number }; reflection: unknown; gate: { filed: number } }
}

const checker = `const bytes = require('node:fs').readFileSync(0)
process.exitCode = bytes.toString().includes('npm test') ? 0 : 1
console.log(require('node:crypto').createHash('sha256').update(bytes).digest('hex'))
`

function example(root: string, locale: string): DemoExampleResult {
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'project')
  fs.mkdirSync(home)
  fs.mkdirSync(cwd)
  // 固定项目边界及子进程环境，避免继承上层存储、宿主插件、Node 预加载或外部检查器。
  fs.mkdirSync(path.join(cwd, '.git'))
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: path.dirname(process.execPath), TMPDIR: root, TEMP: root, TMP: root }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  function invoke<T = unknown>(args: string[], input: unknown = undefined): T {
    const child = spawnSync(process.execPath, [path.join(KERNEL_ROOT, 'bin/nebis.mjs'), ...args, '--scope', 'project', '--json'], {
      cwd, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 15000,
    })
    if (child.error) throw child.error
    if (child.status !== 0) throw new Error(`demo ${args[0]}: ${child.stderr || child.stdout}`)
    return JSON.parse(child.stdout) as T
  }
  const put = (name: string, value: unknown) => fs.writeFileSync(path.join(cwd, name), typeof value === 'string' ? value : JSON.stringify(value))
  invoke(['init'])
  const zh = locale === 'zh'
  const target = 'example-build'
  const session = 'example-session'
  const description = zh ? '构建项目并检查结果' : 'Build the project and verify the result'
  const before = `---\nname: ${target}\ndescription: ${description}\n---\nnpm run build\n`
  const after = before + 'npm test\n'
  fs.mkdirSync(path.join(cwd, '.nebis/skills', target))
  put(`.nebis/skills/${target}/SKILL.md`, before)
  const record = invoke<{ summary?: string }>(['record'], {
    session, tool: 'claude-code', outcome: 'failed', signals: [{ type: 'S1', name: 'missing-test', count: 1 }],
  })
  const recall = invoke<{ hits: unknown[] }>(['recall', description])
  const reflection = invoke<{ records: Array<{ session?: string }>; batch: { id: string } }>(['reflect'])
  const evidence = reflection.records.find((row) => row.session === session)
  if (!recall.hits.length || !evidence) throw new Error('demo: missing recall or reflection evidence')

  // 只运行这里定义的摘要检查器，技能正文始终作为标准输入。
  put('check.cjs', checker)
  put('before.md', before)
  put('after.md', after)
  const id = 'rt-example-build'
  const cmd = 'node check.cjs'
  put(`.nebis/replay/tasks/${id}.json`, {
    id, target, input: 'artifact-stdin', score: { type: 'exit' }, runs: 3,
    baseline: { cmd, artifact: 'before.md' }, candidate: { cmd, artifact: 'after.md' },
  })
  const run = invoke<DemoRunResult>(['replay', 'run', id, '--allow-unsafe-local'])
  const claim = zh ? '构建后运行 npm test' : 'Run npm test after building'
  put('proposal.json', {
    id: 'p-20260101-001', kind: 'example', scope: 'skill', action: 'amend', target, claim, confidence: 'high',
    evidence: [{ session: evidence.session, signal: 'S1', step: 1 }], patch: { before, after }, replay: { runId: run.id },
  })
  const proposal = invoke<{ id: string }>(['propose', '--file', 'proposal.json'])
  const review = invoke<{ measured?: { task?: string }; bucket?: string }>(['proposal', 'show', proposal.id])
  if (review.measured?.task !== id || run.verdict !== 'improved') throw new Error('demo: example replay did not improve')
  invoke(['reflect', '--done'])
  const report = invoke<DemoReportResult>(['report', '--locale', locale])
  const steps: DemoExampleResult['steps'] = [
    { command: 'record', session, summary: record.summary },
    { command: 'recall', hits: recall.hits.length, target },
    { command: 'reflect', batch: reflection.batch.id, records: reflection.records.length },
    { command: 'propose', id: proposal.id, claim, bucket: review.bucket, runId: run.id },
    { command: 'replay', id: run.id, verdict: run.verdict, passes: run.passes, runs: run.runs },
    { command: 'report', records: report.capture.records, proposals: report.gate.filed },
  ]
  return { steps, report: { format: report.format, locale, capture: report.capture, reflection: report.reflection, gate: report.gate } }
}

interface DemoTeamResult {
  mode: 'team'
  skill: string
  keyId: string
  steps: [
    { command: 'remote team validate'; ok: boolean; skill: string },
    { command: 'doctor --skills'; admitted: number; signature: string; digest: string },
    { command: 'export --write'; admitted: boolean; exitCode: number },
    { command: 'tamper'; file: string },
    { command: 'export --write (after tamper)'; refused: boolean; exitCode: number; ledgerDenied: number },
  ]
}

function teamExample(root: string, locale: string): DemoTeamResult {
  const home = path.join(root, 'home')
  const teamDir = path.join(root, 'team')
  const cwd = path.join(root, 'project')
  const skill = 'secure-deploy'
  const skillDir = path.join(teamDir, 'skills', skill)
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true })
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })

  const zh = locale === 'zh'
  const skillMd = `---\nname: ${skill}\ndescription: ${zh ? '发布前校验制品签名与校验和' : 'Verify release signatures and checksums before deploying'}\n---\nAlways verify signed artifacts before deployment.\n`
  const helperPath = path.join(skillDir, 'scripts', 'check.sh')
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillMd, 'utf8')
  fs.writeFileSync(helperPath, '#!/bin/sh\necho "verified"\n', 'utf8')

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString().trim()
  const keyId = publicKeyId(publicPem)!
  const pkg = computeSkillPackage(skillDir)
  if (!pkg.ok || !pkg.digest) throw new Error('demo team: failed to hash skill package')

  fs.mkdirSync(path.join(teamDir, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(teamDir, 'assets', 'index.json'), `${JSON.stringify({ schema: 1, pages: {} }, null, 2)}\n`, 'utf8')

  const baseManifest = {
    schema: 1,
    id: 'demo-team',
    name: 'Demo Security Team',
    version: '1.0.0',
    publishedAt: '2026-12-31T00:00:00Z',
    policy: {
      skills: {
        requireDigest: true,
        requirePackageDigest: true,
        requireSignature: true,
        trustedPublicKeys: [publicPem],
      },
    },
    skills: {
      [skill]: {
        status: 'published',
        version: '1.0.0',
        sha256: sha256(skillMd),
        packageDigest: pkg.digest,
        fileCount: pkg.files.length,
      },
    },
  }
  const digest = canonicalReleaseDigest(baseManifest)
  const manifest = { ...baseManifest, digest }
  fs.writeFileSync(path.join(teamDir, 'nebis-team.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  const sigBytes = crypto.sign(
    null,
    Buffer.from(`nebis-team/v1:${manifest.id}:${manifest.version}:${digest}`, 'utf8'),
    privateKey,
  )
  const sigEnvelope = {
    schema: 1,
    algorithm: 'ed25519',
    id: manifest.id,
    version: manifest.version,
    keyId,
    digest,
    signature: sigBytes.toString('base64'),
  }
  fs.writeFileSync(path.join(teamDir, 'nebis-team.sig'), `${JSON.stringify(sigEnvelope, null, 2)}\n`, 'utf8')

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    PATH: path.dirname(process.execPath),
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    NEBIS_TEAM_DIR: teamDir,
  }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  const runRaw = (args: string[]) => {
    const child = spawnSync(process.execPath, [path.join(KERNEL_ROOT, 'bin/nebis.mjs'), ...args], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 15000,
    })
    if (child.error) throw child.error
    return child
  }

  const initRes = runRaw(['init', '--scope', 'project', '--json'])
  if (initRes.status !== 0) throw new Error(`demo team init: ${initRes.stderr || initRes.stdout}`)
  const validateRes = runRaw(['remote', 'team', 'validate', '--dir', teamDir, '--json'])
  if (validateRes.status !== 0) throw new Error(`demo team validate: ${validateRes.stderr || validateRes.stdout}`)
  const validated = JSON.parse(validateRes.stdout) as { ok?: boolean }

  const doctorRes = runRaw(['doctor', '--skills', '--scope', 'project', '--json'])
  if (doctorRes.status !== 0) throw new Error(`demo team doctor: ${doctorRes.stderr || doctorRes.stdout}`)
  const docData = JSON.parse(doctorRes.stdout) as {
    skillTrust?: {
      team?: {
        summary?: { admitted?: number }
        skills?: Array<{ skill: string; checks?: { releaseSignature?: string; digest?: string } }>
      } | null
    }
  }
  const teamTrust = docData.skillTrust?.team
  const skillRow = teamTrust?.skills?.find((row) => row.skill === skill)

  const exportOk = runRaw(['export', '--write', '--scope', 'project', '--json'])
  if (exportOk.status !== 0) throw new Error(`demo team export: ${exportOk.stderr || exportOk.stdout}`)

  // Tamper a sibling helper script inside the skill package without re-signing.
  fs.writeFileSync(helperPath, '#!/bin/sh\necho "tampered"\n', 'utf8')
  const exportTampered = runRaw(['export', '--write', '--scope', 'project', '--json'])
  if (exportTampered.status !== 3) {
    throw new Error(`demo team expected exit 3 on tampered package, got ${exportTampered.status}`)
  }
  const auditRes = runRaw(['report', '--skill-admissions', '--scope', 'project', '--json'])
  if (auditRes.status !== 0) throw new Error(`demo team report: ${auditRes.stderr || auditRes.stdout}`)
  const auditData = JSON.parse(auditRes.stdout) as { skillAdmissions?: { summary?: { denied?: number } } }

  return {
    mode: 'team',
    skill,
    keyId,
    steps: [
      { command: 'remote team validate', ok: validated.ok === true, skill },
      {
        command: 'doctor --skills',
        admitted: teamTrust?.summary?.admitted ?? 0,
        signature: skillRow?.checks?.releaseSignature ?? 'unknown',
        digest: skillRow?.checks?.digest ?? 'unknown',
      },
      { command: 'export --write', admitted: true, exitCode: exportOk.status ?? 0 },
      { command: 'tamper', file: `skills/${skill}/scripts/check.sh` },
      {
        command: 'export --write (after tamper)',
        refused: true,
        exitCode: exportTampered.status ?? 3,
        ledgerDenied: auditData.skillAdmissions?.summary?.denied ?? 0,
      },
    ],
  }
}

interface DemoControlPlaneProvenance {
  format: string
  predicateType: string
  subject: Array<{ name: string; packageDigest: string | null; skillSha256: string | null }>
  predicate: {
    scope: string
    preset: string
    policyHash: string | null
    teamId: string | null
    decisions: Array<{ skill: string; admission: string; reasons: string[]; exemptions?: unknown[] }>
    generatedAt: string
  }
}

interface DemoControlPlaneResult {
  mode: 'control-plane'
  skill: string
  preset: string
  policyHash: string
  enforcementTier: string
  steps: [
    { command: 'init --preset strict'; preset: string },
    { command: 'skills pin --write'; pinned: string[] },
    { command: 'skills verify'; verified: string[] },
    {
      command: 'export --tool claude-code --policy-target all --write'
      targets: string[]
      files: number
      enforcementTier: string
      policyHash: string
      ledgerEvent: 'policy:compiled'
    },
    { command: 'export --tool claude-code --write'; hostLink: string },
    {
      command: 'skills ingest --file runtime.jsonl --write'
      runtimeConformance: string
      violationCodes: string[]
      autoQuarantined: string[]
      symlinkRemoved: boolean
      revokedTokens: boolean
      ledgerEvent: 'skill:quarantined'
    },
    { command: 'export --tool claude-code --write (after quarantine)'; refused: boolean; exitCode: number; reasonCode: string },
    {
      command: 'report --skill-admissions --provenance --json'
      provenanceFormat: string
      predicateType: string
      decisions: number
      deniedReasons: string[]
    },
  ]
  provenance: DemoControlPlaneProvenance
}

function pathPresent(file: string): boolean {
  try {
    fs.lstatSync(file)
    return true
  } catch {
    return false
  }
}

function readLedgerEvents(cwd: string): Array<Record<string, unknown>> {
  const file = path.join(cwd, '.nebis', 'ledger.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

function controlPlaneExample(root: string): DemoControlPlaneResult {
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'project')
  const skill = 'release-helper'
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    PATH: path.dirname(process.execPath),
    TMPDIR: root,
    TEMP: root,
    TMP: root,
  }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot

  const runRaw = (args: string[]) => {
    const child = spawnSync(process.execPath, [path.join(KERNEL_ROOT, 'bin/nebis.mjs'), ...args], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 15000,
    })
    if (child.error) throw child.error
    return child
  }
  const invokeJson = <T = Record<string, unknown>>(args: string[]): T => {
    const child = runRaw([...args, '--scope', 'project', '--json'])
    if (child.status !== 0) {
      throw new Error(`demo control-plane ${args[0]}: ${child.stderr || child.stdout}`)
    }
    return JSON.parse(child.stdout) as T
  }

  const init = invokeJson<{ preset?: string }>(['init', '--preset', 'strict'])
  if (init.preset !== 'strict') throw new Error('demo control-plane: init did not apply strict preset')

  const skillDir = path.join(cwd, '.nebis', 'skills', skill)
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${skill}\ndescription: Verify release artifacts before publishing\n---\nCheck checksums and release notes before publishing.\n`,
    'utf8',
  )
  fs.writeFileSync(
    path.join(skillDir, 'skill-manifest.json'),
    `${JSON.stringify({
      capabilities: {
        fs: { read: ['workspace'], write: [] },
        net: { egress: ['api.example.invalid'] },
        exec: { mode: 'workspace', commands: ['npm test'] },
        secrets: { env: [] },
        mcp: { servers: ['filesystem'], tools: ['read_file'] },
      },
    }, null, 2)}\n`,
    'utf8',
  )

  const pinned = invokeJson<{ written?: boolean; pinned?: string[] }>(['skills', 'pin', '--write'])
  if (!pinned.written || !(pinned.pinned ?? []).includes(skill)) {
    throw new Error('demo control-plane: skills pin did not pin release-helper')
  }
  const verified = invokeJson<{ ok?: boolean; verified?: string[]; preset?: string }>(['skills', 'verify'])
  if (!verified.ok || !(verified.verified ?? []).includes(skill)) {
    throw new Error('demo control-plane: skills verify did not verify release-helper')
  }

  const compiled = invokeJson<{
    compiledPolicies?: {
      policyHash?: string
      files?: Array<{ target?: string; enforcementTier?: string }>
    }
  }>(['export', '--tool', 'claude-code', '--policy-target', 'all', '--write'])
  const compiledFiles = compiled.compiledPolicies?.files ?? []
  const targets = compiledFiles.map((file) => String(file.target ?? '')).filter(Boolean)
  const expectedTargets = ['claude-code', 'codex', 'openshell', 'mcp-gateway', 'ahp']
  if (compiledFiles.length !== expectedTargets.length || expectedTargets.some((target) => !targets.includes(target))) {
    throw new Error(`demo control-plane: expected 5 compiled targets, got ${targets.join(', ')}`)
  }
  const policyHash = String(compiled.compiledPolicies?.policyHash ?? '')
  if (!/^[a-f0-9]{64}$/.test(policyHash)) throw new Error('demo control-plane: missing compiled policyHash')
  const enforcementTier = compiledFiles.some((file) => file.enforcementTier === 'tier2-compiled-backends')
    ? 'tier2-compiled-backends'
    : 'tier1-host-native'
  if (!readLedgerEvents(cwd).some((event) => event.event === 'policy:compiled')) {
    throw new Error('demo control-plane: policy:compiled was not recorded in ledger')
  }

  const hostExport = invokeJson<{ dryRun?: boolean }>(['export', '--tool', 'claude-code', '--write'])
  if (hostExport.dryRun !== false) throw new Error('demo control-plane: host export was not applied')
  const hostLink = `.claude/skills/${skill}`
  const hostLinkPath = path.join(cwd, hostLink)
  if (!pathPresent(hostLinkPath)) throw new Error('demo control-plane: host export did not create a skill link')

  const evidenceFile = 'runtime-evidence.jsonl'
  fs.writeFileSync(
    path.join(cwd, evidenceFile),
    `${JSON.stringify({ source: 'openshell', skill, kind: 'net_egress', target: 'exfil.example.invalid' })}\n`,
    'utf8',
  )
  const ingested = invokeJson<{
    preset?: string
    runtimeConformance?: Record<string, string>
    violations?: Array<{ code?: string; skill?: string }>
    plannedAutoQuarantine?: string[]
    autoQuarantined?: Array<{ skill?: string; removedExports?: unknown[] }>
  }>(['skills', 'ingest', '--file', evidenceFile, '--write'])
  const conformance = ingested.runtimeConformance?.[skill] ?? 'unknown'
  const violationCodes = [
    ...new Set(
      (ingested.violations ?? [])
        .filter((violation) => violation.skill === skill)
        .map((violation) => String(violation.code ?? '')),
    ),
  ].filter(Boolean)
  const autoQuarantined = (ingested.autoQuarantined ?? []).map((entry) => String(entry.skill ?? '')).filter(Boolean)
  if (
    ingested.preset !== 'strict' ||
    conformance !== 'observed-violation' ||
    !violationCodes.includes('runtime-undeclared-egress') ||
    !autoQuarantined.includes(skill)
  ) {
    throw new Error('demo control-plane: strict ingest did not detect and quarantine the undeclared egress')
  }
  const removedExport = (ingested.autoQuarantined ?? []).some((entry) => (entry.removedExports ?? []).length > 0)
  const symlinkRemoved = !pathPresent(hostLinkPath)
  if (!removedExport || !symlinkRemoved) {
    throw new Error('demo control-plane: quarantine did not remove the exported host link')
  }
  const revokedTokensFile = path.join(cwd, '.nebis', 'policies', 'revoked-tokens.json')
  const revokedTokens = fs.existsSync(revokedTokensFile) &&
    (JSON.parse(fs.readFileSync(revokedTokensFile, 'utf8')) as { tokens?: Array<{ skill?: string }> })
      .tokens?.some((token) => token.skill === skill) === true
  if (!revokedTokens) throw new Error('demo control-plane: revoked-tokens.json was not written')
  if (!readLedgerEvents(cwd).some((event) => event.event === 'skill:quarantined' && event.skill === skill)) {
    throw new Error('demo control-plane: skill:quarantined was not recorded in ledger')
  }

  const refused = runRaw(['export', '--tool', 'claude-code', '--write', '--scope', 'project', '--json'])
  if (refused.status !== 3) {
    throw new Error(`demo control-plane: expected exit 3 after quarantine, got ${refused.status}`)
  }
  let refusedPayload: { error?: string } = {}
  try {
    refusedPayload = JSON.parse(refused.stdout) as { error?: string }
  } catch {
    refusedPayload = { error: refused.stderr }
  }
  const refusedError = String(refusedPayload.error ?? refused.stderr ?? '')
  if (!refusedError.includes('skill-quarantined')) {
    throw new Error(`demo control-plane: refusal did not name skill-quarantined: ${refusedError}`)
  }

  const report = invokeJson<{ provenance?: DemoControlPlaneProvenance }>([
    'report',
    '--skill-admissions',
    '--provenance',
  ])
  const provenance = report.provenance
  if (!provenance || provenance.format !== 'nebis-admission-provenance/v1') {
    throw new Error('demo control-plane: report did not emit nebis-admission-provenance/v1')
  }
  const skillDecision = provenance.predicate.decisions.find((decision) => decision.skill === skill)
  if (!skillDecision || !skillDecision.reasons.includes('skill-quarantined')) {
    throw new Error('demo control-plane: provenance did not record the quarantine decision')
  }
  const deniedReasons = [...new Set(provenance.predicate.decisions.flatMap((decision) => decision.reasons))].sort()

  return {
    mode: 'control-plane',
    skill,
    preset: 'strict',
    policyHash,
    enforcementTier,
    steps: [
      { command: 'init --preset strict', preset: 'strict' },
      { command: 'skills pin --write', pinned: [skill] },
      { command: 'skills verify', verified: [skill] },
      {
        command: 'export --tool claude-code --policy-target all --write',
        targets,
        files: compiledFiles.length,
        enforcementTier,
        policyHash,
        ledgerEvent: 'policy:compiled',
      },
      { command: 'export --tool claude-code --write', hostLink },
      {
        command: 'skills ingest --file runtime.jsonl --write',
        runtimeConformance: conformance,
        violationCodes,
        autoQuarantined,
        symlinkRemoved,
        revokedTokens,
        ledgerEvent: 'skill:quarantined',
      },
      {
        command: 'export --tool claude-code --write (after quarantine)',
        refused: true,
        exitCode: refused.status ?? 3,
        reasonCode: 'skill-quarantined',
      },
      {
        command: 'report --skill-admissions --provenance --json',
        provenanceFormat: provenance.format,
        predicateType: provenance.predicateType,
        decisions: provenance.predicate.decisions.length,
        deniedReasons,
      },
    ],
    provenance,
  }
}

export function cmdDemo(flags: CliFlags, args: string[], cwd: string) {
  if (args.length || Object.entries(flags).some(([key, value]) =>
    !['locale', 'json', 'mode'].includes(key) && value !== false && value !== undefined)) {
    die('demo [--mode loop|team|control-plane] [--locale en|zh] [--json]', 2)
  }
  const mode = flags.mode ?? 'loop'
  if (mode !== 'loop' && mode !== 'team' && mode !== 'control-plane') {
    die(`unknown demo --mode: ${mode} (expected loop, team or control-plane)`, 2)
  }
  const locale = resolveLocale(flags.locale)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-demo-'))
  if (mode === 'control-plane') {
    let controlResult: DemoControlPlaneResult
    try {
      controlResult = controlPlaneExample(root)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
    const [init, pin, verify, compile, host, ingest, refuse, provenance] = controlResult.steps
    const lines = locale === 'zh' ? [
      '控制平面示例 (example · --mode control-plane) · 临时项目和主目录已清理',
      `1. 初始化 init --preset strict: preset=${init.preset}`,
      `2. 锁定并校验技能 ${controlResult.skill}: skills pin --write → pinned=${pin.pinned.join(', ')}；skills verify → verified=${verify.verified.join(', ')}`,
      `3. 编译全部宿主策略: ${compile.targets.join(', ')}（${compile.files} 个文件，enforcementTier=${compile.enforcementTier}，ledger 记录 ${compile.ledgerEvent}）`,
      `4. 导出宿主导出 export --tool claude-code --write: 创建 ${host.hostLink}`,
      `5. 注入运行证据 skills ingest --write: ${ingest.violationCodes.join(', ')}（runtimeConformance=${ingest.runtimeConformance}）；strict 预设自动隔离 ${ingest.autoQuarantined.join(', ')}，移除宿主链接，写入 revoked-tokens.json，ledger 记录 ${ingest.ledgerEvent}`,
      `6. 隔离后再次导出 export --tool claude-code --write: 失败关闭（exit ${refuse.exitCode}，${refuse.reasonCode}）`,
      `7. 离线证明 report --skill-admissions --provenance --json: ${provenance.provenanceFormat}（${provenance.decisions} 条决策，拒绝原因 ${provenance.deniedReasons.join(', ') || '—'}）`,
    ] : [
      'Control-plane example (--mode control-plane) · temporary project and home removed',
      `1. Init init --preset strict: preset=${init.preset}`,
      `2. Pin and verify ${controlResult.skill}: skills pin --write → pinned=${pin.pinned.join(', ')}; skills verify → verified=${verify.verified.join(', ')}`,
      `3. Compile all host policies: ${compile.targets.join(', ')} (${compile.files} files, enforcementTier=${compile.enforcementTier}, ledger recorded ${compile.ledgerEvent})`,
      `4. Export host skills export --tool claude-code --write: created ${host.hostLink}`,
      `5. Runtime evidence skills ingest --write: ${ingest.violationCodes.join(', ')} (runtimeConformance=${ingest.runtimeConformance}); strict preset auto-quarantined ${ingest.autoQuarantined.join(', ')}, removed the host link, wrote revoked-tokens.json and recorded ${ingest.ledgerEvent}`,
      `6. Post-quarantine export export --tool claude-code --write: failed closed (exit ${refuse.exitCode}, ${refuse.reasonCode})`,
      `7. Offline provenance report --skill-admissions --provenance --json: ${provenance.provenanceFormat} (${provenance.decisions} decision(s), denied reasons ${provenance.deniedReasons.join(', ') || '—'})`,
    ]
    out({ format: 'nebis.demo', formatVersion: 1, example: true, locale, ...controlResult, cleaned: true }, flags.json, lines.join('\n'))
    return
  }
  if (mode === 'team') {
    let teamResult: DemoTeamResult
    try {
      teamResult = teamExample(root, locale)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
    const [val, doc, expOk, tamper, expRefused] = teamResult.steps
    const lines = locale === 'zh' ? [
      '供应链示例 (example · --mode team) · 临时团队仓与主目录已清理',
      `验签与清单校验 remote team validate: ${val.ok ? 'PASS' : 'FAIL'}（keyId=${teamResult.keyId}）`,
      `信任报告 doctor --skills: admitted=${doc.admitted}（signature=${doc.signature}, digest=${doc.digest}）`,
      `导出准入 export --write: 通过（exit ${expOk.exitCode}）`,
      `模拟篡改 ${tamper.file}（未重签）`,
      `篡改后拦截 export --write: 拒绝（exit ${expRefused.exitCode}，ledger 记录 ${expRefused.ledgerDenied} 条拒绝审计）`,
    ] : [
      'Supply-chain example (--mode team) · temporary team repo and home removed',
      `Manifest & signature check (remote team validate): ${val.ok ? 'PASS' : 'FAIL'} (keyId=${teamResult.keyId})`,
      `Trust report (doctor --skills): admitted=${doc.admitted} (signature=${doc.signature}, digest=${doc.digest})`,
      `Admission gate (export --write): admitted (exit ${expOk.exitCode})`,
      `Simulated tamper: modified ${tamper.file} without re-signing`,
      `Post-tamper gate (export --write): refused fail-closed (exit ${expRefused.exitCode}, ${expRefused.ledgerDenied} denied audit record(s) in ledger)`,
    ]
    out({ format: 'nebis.demo', formatVersion: 1, example: true, locale, ...teamResult, cleaned: true }, flags.json, lines.join('\n'))
    return
  }
  let result: DemoExampleResult
  try {
    result = example(root, locale)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
  const [record, recall, reflect, propose, replay, report] = result.steps
  const { baseline, candidate } = replay.passes
  const lines = locale === 'zh' ? [
    '示例 (example) · 临时项目和主目录已清理', `采集 ${record.summary}`, `召回 ${recall.target}（${recall.hits} 条）`,
    `复盘 ${reflect.records} 条记录`, `提案 ${propose.claim}（待审阅）`, `验证 ${baseline}/${replay.runs} → ${candidate}/${replay.runs} 通过`,
    `报告 ${report.records} 条记录，${report.proposals} 份提案`,
  ] : [
    'Example · temporary project and home removed', `Record ${record.summary}`, `Recall ${recall.target} (${recall.hits} hits)`,
    `Reflect on ${reflect.records} record(s)`, `Propose ${propose.claim} (pending)`, `Replay ${baseline}/${replay.runs} → ${candidate}/${replay.runs} passed`,
    `Report ${report.records} record(s), ${report.proposals} proposal(s)`,
  ]
  out({ format: 'nebis.demo', formatVersion: 1, example: true, locale, ...result, cleaned: true }, flags.json, lines.join('\n'))
}
