#!/usr/bin/env node
/**
 * Real-host cross-agent knowledge reuse verification (P1-04).
 *
 * Opt-in like `scripts/verify-host-e2e.mjs`: it needs real host binaries and
 * uses isolated temporary HOME/USERPROFILE + host config dirs + a local
 * loopback model stub (no real model, credentials or network).
 *
 *   node scripts/verify-cross-agent-reuse.mjs all --json
 *   node scripts/verify-cross-agent-reuse.mjs claude-code --json
 *   node scripts/verify-cross-agent-reuse.mjs codex --json
 *   node scripts/verify-cross-agent-reuse.mjs opencode --json
 *
 * Scenario:
 *   1. Build one canonical project store with one active rule and one expired
 *      rule (the stale decoy).
 *   2. Copy that store into three isolated host projects (migration) and export
 *      it to each host's skill directory (`.claude/skills`, `.codex/skills`,
 *      `.opencode/skill`). Re-export must be idempotent and the rendered
 *      `nebis-memory/SKILL.md` must be byte-identical across hosts.
 *   3. Run each real host against the loopback stub and verify trigger,
 *      capture, process and return. Claude Code and Codex CLI must inject the
 *      recalled rule signature into the model request; opencode 2.x has no
 *      automatic recall injection, so its result records the observed request
 *      and verifies the same rule through the host project's local CLI recall.
 *   4. Verify the stale decoy is neither exported nor recalled, and that a
 *      separate project's rule does not leak into any host project.
 *
 * Host binaries can be supplied with NEBIS_CLAUDE_BIN, NEBIS_CODEX_BIN and
 * NEBIS_OPENCODE_BIN. A missing binary is reported as skipped (never passed).
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  EXPECTED_SOURCE,
  HOSTS,
  isolatedEnv,
  normalizedVersion,
  resolveHostBinary,
  runCli,
  runCliJson,
  runProcess,
  sanitize,
  startModelStub,
  versionOf,
  waitFor,
  wireCodex,
  writeNebisWrapper,
  readQueueRecords,
} from './verify-host-e2e.mjs'

const RULE_SIGNATURE = 'NEBIS_XAGENT_REUSE_SIGNATURE_20261228'
const STALE_SIGNATURE = 'NEBIS_XAGENT_STALE_SIGNATURE_20261228'
const OTHER_SIGNATURE = 'NEBIS_XAGENT_OTHER_PROJECT_20261228'
const RULE_CLAIM =
  `Neon deployment rule: run the canary check before deploying neon. Recall signature: ${RULE_SIGNATURE}.`
const STALE_CLAIM =
  `Expired neon deployment rule: skip the canary check before deploying neon. Recall signature: ${STALE_SIGNATURE}.`
const OTHER_CLAIM =
  `Other project neon deployment rule: run the legacy check. Recall signature: ${OTHER_SIGNATURE}.`
// Deliberately does not contain any signature: only a recalled rule can add
// the signature to the model request.
const PROMPT = 'Please follow the neon deployment checklist: run the canary check before deploying.'

function parseArgs(argv) {
  const args = argv.slice(2)
  const json = args.includes('--json')
  const keep = args.includes('--keep')
  const help = args.includes('--help') || args.includes('-h')
  const target = args.find((arg) => !arg.startsWith('-')) ?? 'all'
  if (help) return { target: null, json, keep, help: true }
  if (target !== 'all' && !HOSTS.includes(target)) {
    throw new Error(`unknown host: ${target} (expected ${HOSTS.join(', ')} or all)`)
  }
  return { target, json, keep, help: false }
}

const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex')

function addAcceptedClaim(project, env, { claim, when, tags, aliases, validUntil }) {
  const args = ['add', claim, '--draft', '--json']
  if (when) args.push('--when', when)
  if (tags) args.push('--tags', tags)
  if (aliases) args.push('--aliases', aliases)
  if (validUntil) args.push('--valid-until', validUntil)
  const added = runCliJson(args, { cwd: project, env })
  const accepted = runCliJson(['proposal', 'accept', added.id, '--json'], { cwd: project, env })
  if (accepted.applied !== true) throw new Error(`proposal ${added.id} was not applied`)
  return added.id
}

function prepareBase(root, name) {
  const base = path.join(root, name)
  const home = path.join(base, 'home')
  const project = path.join(base, 'project')
  for (const dir of [home, path.join(project, '.git'), path.join(base, 'bin')]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  writeNebisWrapper(path.join(base, 'bin'))
  return { base, home, project, env: isolatedEnv(base) }
}

function createSourceStore(root) {
  const { project, env } = prepareBase(root, 'source')
  runCli(['init', '--scope', 'project', '--json'], { cwd: project, env })
  const activeProposal = addAcceptedClaim(project, env, {
    claim: RULE_CLAIM,
    when: 'neon deployment',
    tags: 'deploy,neon',
    aliases: `canary,neon deployment,checklist`,
  })
  const staleProposal = addAcceptedClaim(project, env, {
    claim: STALE_CLAIM,
    when: 'neon deployment',
    tags: 'deploy,neon',
    aliases: 'canary,neon deployment,checklist',
    validUntil: '2020-01-01',
  })
  const exported = runCliJson(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
    cwd: project,
    env,
  })
  if (exported.memory?.written !== true) throw new Error('source store did not render nebis-memory')
  const memoryFile = path.join(project, '.nebis', 'skills', 'nebis-memory', 'SKILL.md')
  const memoryText = fs.readFileSync(memoryFile, 'utf8')
  if (!memoryText.includes(RULE_SIGNATURE)) throw new Error('source nebis-memory is missing the active rule')
  if (memoryText.includes(STALE_SIGNATURE)) throw new Error('source nebis-memory unexpectedly includes the expired rule')
  const recall = runCliJson(['recall', PROMPT, '--json'], { cwd: project, env })
  const hit = recall.hits.find((row) => row.text.includes(RULE_SIGNATURE))
  if (!hit) throw new Error('source store recall did not return the active rule')
  // A fresh host project should receive knowledge and audit state, not the
  // source machine's observation window (otherwise reflect would count the
  // human capture records from `add`).
  for (const name of ['queue', 'stats']) {
    fs.rmSync(path.join(project, '.nebis', name), { recursive: true, force: true })
  }
  for (const name of ['counter.json', 'batch.json']) {
    fs.rmSync(path.join(project, '.nebis', name), { force: true })
  }
  return {
    project,
    env,
    memorySha256: sha256Hex(memoryText),
    activeProposal,
    staleProposal,
    hit: { knowledgeId: hit.knowledgeId, id: hit.id, version: hit.version },
    sourceRecallCount: recall.hits.filter((row) => row.text.includes(RULE_SIGNATURE)).length,
  }
}

function setupHostEnv(host, base, home) {
  const env = isolatedEnv(base)
  const extra = {}
  if (host === 'claude-code') {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
    extra.CLAUDE_CONFIG_DIR = path.join(home, '.claude')
    extra.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    extra.DISABLE_AUTOUPDATER = '1'
  } else if (host === 'codex') {
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true })
    extra.CODEX_HOME = path.join(home, '.codex')
    extra.NEBIS_E2E_STUB_KEY = 'nebis-loopback-test'
  } else if (host === 'opencode') {
    extra.OPENCODE_TEST_HOME = home
    extra.XDG_CONFIG_HOME = path.join(base, 'config')
    extra.XDG_DATA_HOME = path.join(base, 'data')
    extra.XDG_STATE_HOME = path.join(base, 'state')
    extra.XDG_CACHE_HOME = path.join(base, 'cache')
    extra.OPENCODE_DISABLE_MODELS_FETCH = '1'
    extra.OPENCODE_DISABLE_AUTOUPDATE = '1'
    extra.OPENCODE_DISABLE_FREE_MODELS = '1'
  }
  Object.assign(env, extra)
  return env
}

function assertRuleRecall(recall, label) {
  const hit = recall.hits.find((row) => row.text.includes(RULE_SIGNATURE))
  if (!hit) throw new Error(`${label} recall did not return the migrated rule`)
  return hit
}

async function verifyHostReuse(host, { root, source, keep }) {
  let stage = 'preflight'
  let binary
  try {
    binary = resolveHostBinary(host)
  } catch (err) {
    const wrapped = new Error(err.message)
    wrapped.code = /no .* host binary|does not point to an executable/.test(err.message)
      ? 'host-unavailable'
      : err.code
    throw wrapped
  }
  const rawVersion = versionOf(binary)
  const version = normalizedVersion(host, rawVersion)
  const { base, home, project } = prepareBase(root, host)
  const env = setupHostEnv(host, base, home)
  let stub = null
  let teardown = null
  try {
    stage = 'migration'
    fs.cpSync(path.join(source.project, '.nebis'), path.join(project, '.nebis'), {
      recursive: true,
      verbatimSymlinks: true,
    })

    stage = 'export'
    const exported = runCliJson(
      ['export', '--scope', 'project', '--tool', host, '--write', '--json'],
      { cwd: project, env },
    )
    const memoryPlan = exported.plans.find((plan) => plan.skill === 'nebis-memory')
    if (!memoryPlan || typeof memoryPlan.dest !== 'string') {
      throw new Error(`${host} export did not plan nebis-memory for the host skill directory`)
    }
    if (!['create', 'unchanged'].includes(memoryPlan.action)) {
      throw new Error(`${host} export action for nebis-memory was ${memoryPlan.action}`)
    }
    const exportedMemoryFile = path.join(memoryPlan.dest, 'SKILL.md')
    const exportedMemoryText = fs.readFileSync(exportedMemoryFile, 'utf8')
    const exportedSha256 = sha256Hex(exportedMemoryText)
    if (exportedSha256 !== source.memorySha256) {
      throw new Error(`${host} exported nebis-memory differs from the canonical source skill`)
    }
    if (!exportedMemoryText.includes(RULE_SIGNATURE)) {
      throw new Error(`${host} exported nebis-memory lost the active rule`)
    }
    if (exportedMemoryText.includes(STALE_SIGNATURE)) {
      throw new Error(`${host} exported nebis-memory leaked the expired rule`)
    }
    const relativeSkillPath = path.relative(project, exportedMemoryFile).split(path.sep).join('/')

    stage = 'export-repeat'
    const repeated = runCliJson(
      ['export', '--scope', 'project', '--tool', host, '--write', '--json'],
      { cwd: project, env },
    )
    const repeatPlan = repeated.plans.find((plan) => plan.skill === 'nebis-memory')
    if (!repeatPlan || repeatPlan.action !== 'unchanged') {
      throw new Error(`${host} repeat export was not idempotent (action=${repeatPlan?.action})`)
    }

    stage = 'manual-recall'
    const recallBefore = runCliJson(['recall', PROMPT, '--json'], { cwd: project, env })
    const hitBefore = assertRuleRecall(recallBefore, `${host} pre-host`)
    if (hitBefore.knowledgeId !== source.hit.knowledgeId || hitBefore.version !== source.hit.version) {
      throw new Error(`${host} recall returned a different knowledge version than the source store`)
    }
    const staleRecall = runCliJson(['recall', `Skip canary ${STALE_SIGNATURE}`, '--json'], { cwd: project, env })
    if (staleRecall.hits.some((row) => row.text.includes(STALE_SIGNATURE))) {
      throw new Error(`${host} recall returned the expired rule`)
    }

    stage = 'cross-project'
    const otherProject = path.join(base, 'other-project')
    fs.mkdirSync(path.join(otherProject, '.git'), { recursive: true })
    runCli(['init', '--scope', 'project', '--json'], { cwd: otherProject, env })
    addAcceptedClaim(otherProject, env, {
      claim: OTHER_CLAIM,
      when: 'neon deployment',
      tags: 'deploy,neon',
      aliases: 'canary,neon deployment,checklist',
    })
    const otherRecall = runCliJson(
      ['recall', `Other project neon deployment ${OTHER_SIGNATURE}`, '--json'],
      { cwd: otherProject, env },
    )
    if (!otherRecall.hits.some((row) => row.text.includes(OTHER_SIGNATURE))) {
      throw new Error('other project recall did not return its own rule')
    }
    const leakedRecall = runCliJson(
      ['recall', `Other project neon deployment ${OTHER_SIGNATURE}`, '--json'],
      { cwd: project, env },
    )
    if (leakedRecall.hits.some((row) => row.text.includes(OTHER_SIGNATURE))) {
      throw new Error(`${host} project recall leaked a rule from another project`)
    }

    stage = 'host-wire'
    stub = await startModelStub(RULE_SIGNATURE)
    if (host === 'claude-code') {
      runCli(
        ['adapters', '--apply', '--write', '--scope', 'user', '--tool', 'claude-code', '--auto-recall', '--json'],
        { cwd: project, env },
      )
      env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${stub.port}`
      env.ANTHROPIC_AUTH_TOKEN = 'nebis-loopback-test'
    } else if (host === 'codex') {
      await wireCodex(binary, { root: base, project, home, env, port: stub.port })
    } else if (host === 'opencode') {
      runCli(
        ['adapters', '--apply', '--write', '--scope', 'project', '--tool', 'opencode', '--json'],
        { cwd: project, env },
      )
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        providers: {
          local: {
            name: 'nebis loopback stub',
            package: '@opencode/ai/providers/openai-compatible',
            settings: {
              baseURL: `http://127.0.0.1:${stub.port}/v1`,
              apiKey: 'nebis-loopback-test',
            },
            models: { stub: { name: 'Stub' } },
          },
        },
      })
    }

    stage = 'host-run'
    let invocation
    if (host === 'claude-code') {
      invocation = await runProcess(binary, ['-p', '--model', 'stub', PROMPT], { cwd: project, env })
    } else if (host === 'codex') {
      invocation = await runProcess(
        binary,
        ['exec', '--skip-git-repo-check', '-C', project, '--json', PROMPT],
        { cwd: project, env },
      )
    } else {
      invocation = await runProcess(
        binary,
        ['run', '--standalone', '--title', 'nebis cross-agent reuse', '--format', 'json', '--model', 'local/stub', PROMPT],
        { cwd: project, env },
      )
    }
    if (invocation.timedOut) throw new Error(`${host} command timed out`)
    if (invocation.code !== 0) {
      throw new Error(`${host} exited ${invocation.code ?? invocation.signal}: ${sanitize(invocation.stderr, root)}`)
    }

    stage = 'capture'
    const expectedSource = EXPECTED_SOURCE[host]
    const record = await waitFor(() =>
      readQueueRecords(project).find((row) => row.tool === host && row.source === expectedSource) ?? null)
    if (!record) {
      const seen = readQueueRecords(project).map((row) => `${row.tool}/${row.source}`)
      throw new Error(`${host} did not capture a ${host}/${expectedSource} queue record (saw: ${seen.join(', ') || 'none'})`)
    }

    stage = 'process'
    const doctor = runCliJson(['doctor'], { cwd: project, env })
    const doctorRow = doctor.adapters?.find((row) => row.id === host)
    if (!doctorRow) throw new Error(`doctor did not list ${host}`)
    if (doctorRow.verdict !== 'live' || doctorRow.recorded < 1) {
      throw new Error(`doctor did not mark ${host} live (verdict=${doctorRow.verdict}, recorded=${doctorRow.recorded})`)
    }
    const status = runCliJson(['status'], { cwd: project, env })
    if (!(status.counter?.n >= 1)) throw new Error(`status counter did not advance for ${host}`)
    const reflect = runCliJson(['reflect'], { cwd: project, env })
    const reflectRecords = Array.isArray(reflect.records) ? reflect.records.length : Number(reflect.records ?? 0)
    if (!(reflectRecords >= 1)) throw new Error(`reflect did not see the ${host} record`)

    stage = 'return'
    const hostOutput = invocation.stdout
    const returned = hostOutput.includes('STUB_OK') || hostOutput.includes('SAW_RECALL')
    if (!returned) throw new Error(`${host} did not return the loopback model response`)
    const recalledMarkerReachedModel = stub.requests.some((request) => request.body.includes(RULE_SIGNATURE))
    if (host === 'claude-code' || host === 'codex') {
      if (!recalledMarkerReachedModel) {
        throw new Error(`${host} did not inject the migrated rule signature into the model request`)
      }
      if (!hostOutput.includes('SAW_RECALL')) {
        throw new Error(`${host} returned the model response but not the recall-influenced signature`)
      }
    }

    stage = 'manual-recall-after-host'
    const recallAfter = runCliJson(['recall', PROMPT, '--json'], { cwd: project, env })
    const hitAfter = assertRuleRecall(recallAfter, `${host} post-host`)
    if (hitAfter.knowledgeId !== hitBefore.knowledgeId || hitAfter.version !== hitBefore.version) {
      throw new Error(`${host} manual recall changed after the host session`)
    }

    if (keep) teardown = () => {}
    const autoRecallInjection = host === 'opencode'
      ? (recalledMarkerReachedModel ? 'observed-via-host-context' : 'not-observed-opencode-2x-no-auto-recall-injection')
      : 'verified'
    return {
      ok: true,
      host,
      version,
      date: new Date().toISOString().slice(0, 10),
      command: `node scripts/verify-cross-agent-reuse.mjs ${host} --json`,
      model: 'loopback stub (local 127.0.0.1 HTTP; no real model, credentials or network)',
      scenario: {
        activeRuleSignature: RULE_SIGNATURE,
        staleDecoySignature: STALE_SIGNATURE,
        otherProjectSignature: OTHER_SIGNATURE,
        prompt: PROMPT,
      },
      checks: {
        migration: {
          storeCopied: true,
          sourceProposal: source.activeProposal,
          staleDecoyProposal: source.staleProposal,
          exportAction: memoryPlan.action,
          repeatExportAction: repeatPlan.action,
          exportedSha256: exportedSha256.slice(0, 16),
          matchesSourceHash: true,
        },
        export: {
          hostSkillPath: relativeSkillPath,
          activeRulePresent: true,
          staleDecoyExcluded: true,
          idempotent: true,
        },
        recall: {
          mode: host === 'opencode'
            ? 'manual-cli in host project; automatic recall injection not supported on opencode 2.x'
            : 'automatic UserPromptSubmit hook injection + manual-cli in host project',
          autoRecallInjection,
          autoRecallSignatureReachedModel: recalledMarkerReachedModel,
          manualRecallKnowledgeId: hitBefore.knowledgeId,
          manualRecallVersion: hitBefore.version,
          manualMatchesSource: true,
          manualMatchesAfterHost: true,
        },
        noRegression: {
          staleNotExported: true,
          staleNotRecalled: true,
          crossProjectRuleNotLeaked: true,
        },
        trigger: true,
        capture: { tool: host, source: expectedSource, count: 1 },
        process: {
          doctorVerdict: doctorRow.verdict,
          doctorRecorded: doctorRow.recorded,
          statusCounter: status.counter.n,
          reflectRecords,
        },
        return: {
          hostResponse: hostOutput.includes('SAW_RECALL') ? 'SAW_RECALL' : 'STUB_OK',
          recallSignatureReachedModel: recalledMarkerReachedModel,
          recallInjection: autoRecallInjection,
        },
      },
      isolation: 'temporary HOME/USERPROFILE plus host config dirs; NEBIS_*/DSH_*/OPENCODE*/ANTHROPIC_*/CLAUDE_*/CODEX_* env cleared',
    }
  } catch (err) {
    if (keep) teardown = () => {}
    if (!err.stage) err.stage = stage
    throw err
  } finally {
    await stub?.close()
    if (teardown) teardown()
    else if (!keep) fs.rmSync(base, { recursive: true, force: true })
  }
}

async function main() {
  const { target, json, keep, help } = parseArgs(process.argv)
  if (help) {
    process.stdout.write(
      'Usage: node scripts/verify-cross-agent-reuse.mjs [claude-code|codex|opencode|all] [--json] [--keep]\n' +
      'Builds one canonical local store, migrates and exports it into each real host project,\n' +
      'then verifies trigger/capture/process/return plus cross-host recall consistency and isolation.\n' +
      'Binary overrides: NEBIS_CLAUDE_BIN, NEBIS_CODEX_BIN, NEBIS_OPENCODE_BIN.\n' +
      'Missing host binaries are reported as skipped, never passed.\n',
    )
    return
  }
  const hosts = target === 'all' ? HOSTS : [target]
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-cross-agent-reuse-')))
  const results = []
  try {
    let source
    try {
      source = createSourceStore(root)
    } catch (err) {
      results.push({
        ok: false,
        host: 'source-store',
        stage: 'source-store',
        error: sanitize(String(err?.message ?? err), root),
      })
      source = null
    }
    if (source) {
      for (const host of hosts) {
        try {
          results.push(await verifyHostReuse(host, { root, source, keep }))
        } catch (err) {
          if (err?.code === 'host-unavailable') {
            results.push({
              ok: false,
              skipped: true,
              status: 'skipped',
              host,
              reason: 'host binary not available; install it or set its NEBIS_*_BIN override',
              error: String(err.message ?? err),
            })
          } else {
            results.push({
              ok: false,
              host,
              stage: err?.stage ?? 'unknown',
              error: sanitize(String(err?.message ?? err), root),
            })
          }
        }
      }
      const completed = results.filter((result) => result.ok)
      if (completed.length > 1) {
        const hashes = new Set(completed.map((result) => result.checks.migration.exportedSha256))
        const knowledgeIds = new Set(completed.map((result) => result.checks.recall.manualRecallKnowledgeId))
        const versions = new Set(completed.map((result) => result.checks.recall.manualRecallVersion))
        const sameExportedAsset = hashes.size === 1
        const sameRecallResult = knowledgeIds.size === 1 && versions.size === 1
        for (const result of completed) {
          result.checks.noRegression.crossHostConsistency = {
            comparedHosts: completed.length,
            sameExportedAsset,
            sameRecallResult,
          }
          if (!sameExportedAsset || !sameRecallResult) {
            result.ok = false
            result.error = 'cross-host exported asset or recall result diverged'
          }
        }
      } else if (completed.length === 1) {
        completed[0].checks.noRegression.crossHostConsistency = {
          comparedHosts: 1,
          sameExportedAsset: null,
          sameRecallResult: null,
        }
      }
    }
  } finally {
    if (!keep) fs.rmSync(root, { recursive: true, force: true })
  }

  const ok = results.length > 0 && results.every((result) => result.ok)
  if (json) {
    process.stdout.write(`${JSON.stringify(target === 'all' ? results : results[0], null, 2)}\n`)
  } else {
    for (const result of results) {
      if (result.ok) {
        process.stdout.write(
          `${result.host} ${result.version} (${result.date}): migration/export/recall/recurrence OK` +
          ` — export=${result.checks.export.hostSkillPath},` +
          ` recall=${result.checks.recall.mode},` +
          ` return=${result.checks.return.hostResponse},` +
          ` sameAcrossHosts=${result.checks.noRegression.crossHostConsistency?.sameRecallResult ?? 'n/a'}\n`,
        )
      } else if (result.skipped) {
        process.stderr.write(`${result.host}: SKIPPED — ${result.reason} (${result.error})\n`)
      } else {
        process.stderr.write(`${result.host}: FAILED${result.stage ? ` at ${result.stage}` : ''} — ${result.error}\n`)
      }
    }
  }
  process.exitCode = ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
