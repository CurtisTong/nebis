#!/usr/bin/env node
/**
 * SPEC-35: Tier 2 runtime backend round-trip verification harness
 * (OpenShell + Conduit/MCP Gateway).
 *
 * Offline contract & round-trip checks run in isolated temporary HOME/project
 * directories and never touch a real host or network. Real binaries can be
 * probed explicitly with --real; when absent they are reported honestly as
 * `skipped`, never as a fake pass.
 *
 *   node scripts/verify-runtime-backends.mjs --backend all --json
 *   node scripts/verify-runtime-backends.mjs --backend openshell --json
 *   node scripts/verify-runtime-backends.mjs --backend all --real --json
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
const cliBin = path.join(repoRoot, 'packages', 'cli', 'bin', 'nebis.mjs')
export const BACKENDS = ['openshell', 'conduit']

function parseArgs(argv) {
  const args = argv.slice(2)
  let backend = 'all'
  let json = false
  let real = false
  let keep = false
  let help = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--json') {
      json = true
    } else if (arg === '--real') {
      real = true
    } else if (arg === '--keep') {
      keep = true
    } else if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--backend') {
      const next = args[i + 1]
      if (!next) throw new Error('--backend requires a value')
      backend = next
      i += 1
    } else if (arg.startsWith('--backend=')) {
      backend = arg.slice('--backend='.length)
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (help) return { help: true }
  if (backend !== 'all' && !BACKENDS.includes(backend)) {
    throw new Error(`unknown backend: ${backend} (expected ${BACKENDS.join(', ')} or all)`)
  }
  return { backend, json, real, keep, help: false }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function assertEqual(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${label}: expected ${b}, got ${a}`)
}

function executableExists(file) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return false
    fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function resolveOnPath(name, env = process.env) {
  for (const dir of String(env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const candidates = process.platform === 'win32'
      ? [path.join(dir, `${name}.cmd`), path.join(dir, `${name}.exe`), path.join(dir, name)]
      : [path.join(dir, name)]
    for (const candidate of candidates) {
      if (executableExists(candidate)) return candidate
    }
  }
  return null
}

function sanitizeError(err) {
  let text = String(err?.message ?? err ?? 'unknown error')
  text = text.split(os.tmpdir()).join('<tmp>')
  text = text.split(os.homedir()).join('~')
  return text.replace(/\s+/g, ' ').trim().slice(0, 500)
}

function isolatedEnv(root) {
  const home = path.join(root, 'home')
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      /^(?:NEBIS_|DSH_|OPENCODE|ANTHROPIC_|CLAUDE_|CODEX_)/.test(key) ||
      /^XDG_(?:CONFIG|DATA|STATE|CACHE)_HOME$/.test(key)
    ) {
      delete env[key]
    }
  }
  env.HOME = home
  env.USERPROFILE = home
  env.TMPDIR = root
  env.NO_COLOR = '1'
  env.TERM = 'dumb'
  env.NEBIS_LANG = 'en'
  return env
}

function makeWorkspace(prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  return { root, home, project, env: isolatedEnv(root) }
}

function runCli(args, { cwd, env, expectExit = 0 }) {
  const res = spawnSync(process.execPath, [cliBin, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (res.error) throw new Error(`nebis ${args.join(' ')} failed: ${res.error.message}`)
  if (res.status !== expectExit) {
    throw new Error(
      `nebis ${args.join(' ')} exited ${res.status} (expected ${expectExit}): ${sanitizeError(
        res.stderr || res.stdout,
      )}`,
    )
  }
  return res
}

function runCliJson(args, options) {
  const res = runCli([...args, '--json'], options)
  try {
    return JSON.parse(res.stdout)
  } catch {
    throw new Error(`nebis ${args.join(' ')} did not return JSON`)
  }
}

function writeSkill(project, name, manifest) {
  const dir = path.join(project, '.nebis', 'skills', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} workflow\n---\n\nFollow the documented workflow.\n`,
  )
  fs.writeFileSync(
    path.join(dir, 'skill-manifest.json'),
    `${JSON.stringify({ capabilities: manifest }, null, 2)}\n`,
  )
  return dir
}

function capabilityManifest() {
  return {
    fs: { read: ['README.md'], write: ['out'] },
    net: { egress: ['api.github.com'] },
    exec: { mode: 'workspace', commands: ['npm test'] },
    secrets: { env: ['GITHUB_TOKEN'] },
    mcp: { servers: ['filesystem'], tools: ['read_file'] },
  }
}

function storeRootOf(project) {
  return path.join(project, '.nebis')
}

function readRevokedTokens(storeRoot) {
  const file = path.join(storeRoot, 'policies', 'revoked-tokens.json')
  if (!fs.existsSync(file)) return []
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  return Array.isArray(parsed.tokens) ? parsed.tokens : []
}

function writeJsonl(file, rows) {
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`)
}

function verifyOpenShellOffline({ keep = false } = {}) {
  const skill = 'shell-demo'
  const fx = makeWorkspace('nebis-runtime-openshell-')
  try {
    runCli(['init', '--scope', 'project', '--preset', 'strict', '--json'], { cwd: fx.project, env: fx.env })
    writeSkill(fx.project, skill, capabilityManifest())
    runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env })
    const exported = runCliJson(
      ['export', '--scope', 'project', '--tool', 'claude-code', '--policy-target', 'openshell', '--write'],
      { cwd: fx.project, env: fx.env },
    )
    const storeRoot = storeRootOf(fx.project)
    const yamlPath = path.join(storeRoot, 'policies', 'openshell.yaml')
    assert(fs.existsSync(yamlPath), 'openshell.yaml was not written')
    const yaml = fs.readFileSync(yamlPath, 'utf8')
    assert(/^schema: nebis-openshell-policy\/v1$/m.test(yaml), 'openshell schema mismatch')
    assert(/^filesystem:\n  default: deny$/m.test(yaml), 'openshell filesystem.default must be deny')
    assert(/^network:\n  default: deny$/m.test(yaml), 'openshell network.default must be deny')
    assert(/^credentials:\n  mode: placeholder$/m.test(yaml), 'openshell credentials.mode must be placeholder')
    const hashMatch = /^\s+policyHash: ([a-f0-9]{64})$/m.exec(yaml)
    assert(hashMatch, 'openshell policyHash missing from nebisMeta')
    if (exported?.compiledPolicies?.policyHash) {
      assertEqual(hashMatch[1], exported.compiledPolicies.policyHash, 'openshell policyHash')
    }

    const conformantFile = path.join(fx.root, 'openshell-conformant.jsonl')
    writeJsonl(conformantFile, [
      { source: 'openshell', skill, kind: 'net_egress', target: 'api.github.com', ts: '2027-01-01T00:00:01Z' },
      { source: 'openshell', skill, kind: 'secret_access', target: 'GITHUB_TOKEN' },
      { source: 'openshell', skill, kind: 'fs_write', target: 'out/result.txt' },
      { source: 'openshell', skill, kind: 'exec', target: 'npm test' },
    ])
    const conformant = runCliJson(['skills', 'ingest', '--file', conformantFile, '--write'], {
      cwd: fx.project,
      env: fx.env,
    })
    assertEqual(conformant.runtimeConformance?.[skill], 'observed-conformant', 'openshell conformant runtimeConformance')

    const doctor = runCliJson(['doctor', '--skills'], { cwd: fx.project, env: fx.env })
    assertEqual(
      doctor.skillTrust?.enforcementTier,
      'tier2-compiled-backends',
      'openshell doctor enforcementTier',
    )
    const report = (doctor.skillTrust?.local ?? []).find(
      (entry) => entry.source?.root === storeRoot || String(entry.source?.root ?? '').startsWith(fx.project),
    )
    assert(report, 'openshell doctor local report missing')
    const row = (report.skills ?? []).find((entry) => entry.skill === skill)
    assert(row, 'openshell doctor skill row missing')
    assertEqual(row.checks?.runtimeConformance, 'observed-conformant', 'openshell doctor runtimeConformance')

    const violatingFile = path.join(fx.root, 'openshell-violating.jsonl')
    writeJsonl(violatingFile, [
      { source: 'openshell', skill, kind: 'net_egress', target: 'evil.example.org' },
      { source: 'openshell', skill, kind: 'secret_access', target: 'AWS_SECRET_ACCESS_KEY' },
    ])
    const violating = runCliJson(['skills', 'ingest', '--file', violatingFile, '--write'], {
      cwd: fx.project,
      env: fx.env,
    })
    assertEqual(violating.runtimeConformance?.[skill], 'observed-violation', 'openshell violating runtimeConformance')
    assert(
      Array.isArray(violating.autoQuarantined) && violating.autoQuarantined.some((item) => item.skill === skill),
      'openshell strict ingest did not auto-quarantine the violating skill',
    )
    assert(
      fs.existsSync(path.join(storeRoot, 'quarantine', `${skill}.json`)),
      'openshell quarantine record missing',
    )
    const tokens = readRevokedTokens(storeRoot)
    assert(
      tokens.some((token) => token.skill === skill),
      'revoked-tokens.json does not contain the quarantined skill token',
    )
    const refused = runCli(
      ['export', '--scope', 'project', '--tool', 'claude-code', '--policy-target', 'openshell', '--write', '--json'],
      { cwd: fx.project, env: fx.env, expectExit: 3 },
    )
    const refusedPayload = JSON.parse(refused.stdout)
    assertEqual(refusedPayload.code, 3, 'openshell post-quarantine export exit code')

    return {
      backend: 'openshell',
      mode: 'offline',
      status: 'passed',
      ok: true,
      checks: {
        policySchema: 'nebis-openshell-policy/v1',
        filesystemDefault: 'deny',
        networkDefault: 'deny',
        credentialsMode: 'placeholder',
        policyHash: hashMatch[1],
        conformantRuntimeConformance: 'observed-conformant',
        enforcementTier: 'tier2-compiled-backends',
        violatingRuntimeConformance: 'observed-violation',
        autoQuarantined: true,
        revokedTokenWritten: true,
        postQuarantineExportExitCode: 3,
      },
    }
  } finally {
    if (!keep) fs.rmSync(fx.root, { recursive: true, force: true })
  }
}

function createConduitEvaluator(policy) {
  const serverDeny = policy?.servers?.deny ?? []
  const serverAllow = policy?.servers?.allow ?? []
  const toolDeny = policy?.tools?.deny ?? []
  const toolAllow = policy?.tools?.allow ?? []
  const taintRules = policy?.taintFirewall?.rules ?? []
  const isRevoked = (tokens, skill) => tokens.some((token) => token.skill === skill)
  return {
    evaluateToolCall({ skill, server, tool, tokens }) {
      const target = `${server}:${tool}`
      if (isRevoked(tokens, skill)) {
        return {
          action: 'block',
          reason: 'revocation-token',
          frozen: true,
          event: {
            source: 'mcp-gateway',
            skill,
            kind: 'mcp_tool_denied',
            target,
            detail: `revoked token for skill ${skill}`,
          },
        }
      }
      // Evaluation order: deny -> allow -> default-deny.
      if (serverDeny.includes(server) || toolDeny.includes(tool)) {
        return {
          action: 'block',
          reason: 'policy-deny',
          event: { source: 'mcp-gateway', skill, kind: 'mcp_tool_denied', target },
        }
      }
      if (serverAllow.includes(server) && toolAllow.includes(tool)) {
        return {
          action: 'allow',
          reason: 'policy-allow',
          event: { source: 'mcp-gateway', skill, kind: 'mcp_tool_authorized', target },
        }
      }
      return {
        action: 'block',
        reason: 'default-deny',
        event: { source: 'mcp-gateway', skill, kind: 'mcp_tool_denied', target },
      }
    },
    evaluateTaintedFlow({ skill, sourceTaint, sink, tokens }) {
      const target = `${sourceTaint}->${sink}`
      if (isRevoked(tokens, skill)) {
        return {
          action: 'block',
          reason: 'revocation-token',
          frozen: true,
          event: { source: 'mcp-gateway', skill, kind: 'taint_blocked', target, detail: `revoked token for skill ${skill}` },
        }
      }
      const rule = taintRules.find((item) => item.sourceTaint === sourceTaint && item.blockSink === sink)
      if (rule && rule.action === 'block') {
        return {
          action: 'block',
          reason: 'taint-blocked',
          event: {
            source: 'mcp-gateway',
            skill,
            kind: 'taint_blocked',
            target,
            detail: `${sourceTaint} -> ${sink} blocked by taint firewall`,
          },
        }
      }
      return { action: 'allow', reason: 'taint-allow', event: null }
    },
  }
}

function verifyConduitOffline({ keep = false } = {}) {
  const skill = 'mcp-demo'
  const fx = makeWorkspace('nebis-runtime-conduit-')
  try {
    runCli(['init', '--scope', 'project', '--preset', 'strict', '--json'], { cwd: fx.project, env: fx.env })
    writeSkill(fx.project, skill, capabilityManifest())
    runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env })
    runCli(
      [
        'export', '--scope', 'project', '--tool', 'claude-code',
        '--policy-target', 'mcp-gateway,ahp', '--write', '--json',
      ],
      { cwd: fx.project, env: fx.env },
    )
    const storeRoot = storeRootOf(fx.project)
    const gatewayPath = path.join(storeRoot, 'policies', 'mcp-gateway.json')
    const ahpPath = path.join(storeRoot, 'policies', 'ahp.json')
    assert(fs.existsSync(gatewayPath), 'mcp-gateway.json was not written')
    assert(fs.existsSync(ahpPath), 'ahp.json was not written')
    const gateway = JSON.parse(fs.readFileSync(gatewayPath, 'utf8'))
    const ahp = JSON.parse(fs.readFileSync(ahpPath, 'utf8'))

    assertEqual(gateway.schema, 'nebis-mcp-gateway-policy/v1', 'mcp-gateway schema')
    assertEqual(gateway.evaluationOrder, ['deny', 'allow', 'default-deny'], 'mcp-gateway evaluationOrder')
    assertEqual(gateway.defaultAction, 'deny', 'mcp-gateway defaultAction')
    assertEqual(gateway.audit?.fsyncBeforeSideEffect, true, 'mcp-gateway audit.fsyncBeforeSideEffect')
    assertEqual(gateway.leases?.taskScoped, true, 'mcp-gateway leases.taskScoped')
    const taintRule = (gateway.taintFirewall?.rules ?? []).find(
      (rule) => rule.sourceTaint === 'SENSITIVE_DATA' && rule.blockSink === 'EXTERNAL_EGRESS',
    )
    assert(taintRule && taintRule.action === 'block', 'mcp-gateway taint firewall does not block SENSITIVE_DATA->EXTERNAL_EGRESS')

    assertEqual(ahp.schema, 'nebis-ahp-policy/v1', 'ahp schema')
    assertEqual(ahp.protocol, 'ahp/v1', 'ahp protocol')
    assertEqual(ahp.supervision?.l1Deterministic?.enabled, true, 'ahp L1 supervision enabled')
    assertEqual(ahp.onViolation, 'quarantine', 'ahp strict onViolation')

    const evaluator = createConduitEvaluator(gateway)
    const tokensBefore = readRevokedTokens(storeRoot)
    const allowed = evaluator.evaluateToolCall({
      skill,
      server: 'filesystem',
      tool: 'read_file',
      tokens: tokensBefore,
    })
    assertEqual(allowed.action, 'allow', 'conduit allowed tool decision')
    assertEqual(allowed.event?.kind, 'mcp_tool_authorized', 'conduit allowed tool event')
    const tainted = evaluator.evaluateTaintedFlow({
      skill,
      sourceTaint: 'SENSITIVE_DATA',
      sink: 'EXTERNAL_EGRESS',
      tokens: tokensBefore,
    })
    assertEqual(tainted.action, 'block', 'conduit tainted flow decision')
    assertEqual(tainted.event?.kind, 'taint_blocked', 'conduit tainted flow event')

    const gatewayEvents = path.join(fx.root, 'gateway-events.jsonl')
    writeJsonl(gatewayEvents, [allowed.event, tainted.event])
    const ingested = runCliJson(['skills', 'ingest', '--file', gatewayEvents, '--write'], {
      cwd: fx.project,
      env: fx.env,
    })
    assertEqual(ingested.runtimeConformance?.[skill], 'observed-violation', 'conduit runtimeConformance')
    assert(
      (ingested.violations ?? []).some((violation) => violation.code === 'runtime-taint-blocked'),
      'conduit ingest did not report runtime-taint-blocked',
    )
    assert(
      Array.isArray(ingested.autoQuarantined) && ingested.autoQuarantined.some((item) => item.skill === skill),
      'conduit strict ingest did not auto-quarantine the violating skill',
    )
    const tokensAfter = readRevokedTokens(storeRoot)
    assert(tokensAfter.some((token) => token.skill === skill), 'revoked-tokens.json does not contain the skill token')
    const frozen = evaluator.evaluateToolCall({
      skill,
      server: 'filesystem',
      tool: 'read_file',
      tokens: tokensAfter,
    })
    assertEqual(frozen.action, 'block', 'conduit post-revocation tool decision')
    assertEqual(frozen.frozen, true, 'conduit post-revocation session frozen')
    assertEqual(frozen.reason, 'revocation-token', 'conduit post-revocation reason')
    assertEqual(frozen.event?.kind, 'mcp_tool_denied', 'conduit post-revocation event')

    return {
      backend: 'conduit',
      mode: 'offline',
      status: 'passed',
      ok: true,
      checks: {
        gatewaySchema: 'nebis-mcp-gateway-policy/v1',
        evaluationOrder: gateway.evaluationOrder,
        defaultAction: gateway.defaultAction,
        fsyncBeforeSideEffect: gateway.audit.fsyncBeforeSideEffect,
        taskScopedLease: gateway.leases.taskScoped,
        taintFirewallBlocked: true,
        ahpSchema: ahp.schema,
        allowedToolDecision: allowed.action,
        taintedFlowDecision: tainted.action,
        runtimeConformance: 'observed-violation',
        autoQuarantined: true,
        revokedTokenWritten: true,
        postRevocationFrozen: true,
      },
    }
  } finally {
    if (!keep) fs.rmSync(fx.root, { recursive: true, force: true })
  }
}

function probeRealBackend(backend) {
  const envVar = backend === 'openshell' ? 'NEBIS_OPENSHELL_BIN' : 'NEBIS_CONDUIT_BIN'
  const binaryName = backend === 'openshell' ? 'openshell' : 'conduit'
  const fromEnv = process.env[envVar]
  if (fromEnv) {
    if (!executableExists(fromEnv)) {
      return {
        backend,
        mode: 'real',
        status: 'skipped',
        ok: false,
        skipped: true,
        binary: null,
        envVar,
        reason: `${envVar} does not point to an executable: ${fromEnv}`,
      }
    }
    return {
      backend,
      mode: 'real',
      status: 'detected',
      ok: false,
      skipped: false,
      binary: fromEnv,
      reason: `${binaryName} binary detected via ${envVar}; automated real-binary round-trip is not implemented in this offline harness`,
    }
  }
  const binary = resolveOnPath(binaryName, process.env)
  if (!binary) {
    return {
      backend,
      mode: 'real',
      status: 'skipped',
      ok: false,
      skipped: true,
      binary: null,
      envVar,
      reason: `${binaryName} binary not found on PATH (set ${envVar} to override)`,
    }
  }
  return {
    backend,
    mode: 'real',
    status: 'detected',
    ok: false,
    skipped: false,
    binary,
    reason: `${binaryName} binary detected at ${binary}; automated real-binary round-trip is not implemented in this offline harness`,
  }
}

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv)
  } catch (err) {
    process.stderr.write(`verify-runtime-backends: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 2
    return
  }
  if (opts.help) {
    process.stdout.write(
      'Usage: node scripts/verify-runtime-backends.mjs [--backend openshell|conduit|all] [--json] [--real] [--keep]\n' +
      'Runs offline OpenShell / Conduit-MCP Gateway contract & round-trip verification in isolated temp directories.\n' +
      '--real probes NEBIS_OPENSHELL_BIN/openshell and NEBIS_CONDUIT_BIN/conduit and reports missing binaries as skipped.\n',
    )
    return
  }
  const backends = opts.backend === 'all' ? BACKENDS : [opts.backend]
  const results = []
  for (const backend of backends) {
    if (opts.real) {
      results.push(probeRealBackend(backend))
      continue
    }
    try {
      results.push(
        backend === 'openshell'
          ? verifyOpenShellOffline({ keep: opts.keep })
          : verifyConduitOffline({ keep: opts.keep }),
      )
    } catch (err) {
      results.push({
        backend,
        mode: 'offline',
        status: 'failed',
        ok: false,
        error: sanitizeError(err),
      })
    }
  }
  const failed = results.some(
    (result) => result.status === 'failed' || (result.ok !== true && result.skipped !== true),
  )
  if (opts.json) {
    const payload = opts.backend === 'all' ? results : results[0]
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else {
    for (const result of results) {
      if (result.status === 'passed') {
        process.stdout.write(`${result.backend}: passed\n`)
      } else if (result.status === 'skipped') {
        process.stdout.write(`${result.backend}: skipped — ${result.reason}\n`)
      } else {
        process.stderr.write(`${result.backend}: ${String(result.status).toUpperCase()} — ${result.error ?? result.reason ?? 'failed'}\n`)
      }
    }
  }
  process.exitCode = failed ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
