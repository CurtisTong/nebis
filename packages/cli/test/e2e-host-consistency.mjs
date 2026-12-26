/**
 * Multi-host consistency E2E: the same task fixture is driven through three
 * native host adapters (Claude Code, Cursor, Codex) and compared on data
 * (queued record semantics), behaviour (recall result and status) and audit
 * (admission ledger + offline audit report).
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { initScope, layout, readQueueSince, writeSkill } from '../src/store.mjs'
import { verifyLedgerIntegrity } from '../src/ledger.mjs'
import { canonicalReleaseDigest } from '../src/team-signature.mjs'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const cliBin = path.join(cliRoot, 'bin', 'nebis.mjs')

function cleanEnv(extra = {}) {
  const env = { ...process.env, HOME: extra.HOME, USERPROFILE: extra.USERPROFILE }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'NEBIS_TRUSTED_POLICY_HASH']) {
    delete env[key]
  }
  return { ...env, ...extra }
}

function runCli(args, { cwd, env, input, expectExit = 0 } = {}) {
  const res = spawnSync(process.execPath, [cliBin, ...args], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 30000,
  })
  assert.equal(res.status, expectExit, `${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  return res
}

function jsonOf(res) {
  return JSON.parse(res.stdout)
}

function claudeTranscript(file) {
  const lines = [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Deploy the service.' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'bash', input: {} }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'exit 2' }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'No, that is wrong. Redo it with the staging flag instead.' }] } },
  ]
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
}

function genericTranscript(file) {
  const lines = [
    { role: 'user', content: 'Deploy the service.' },
    { role: 'assistant', tool_name: 'terminal', exit_code: 2, is_error: true, content: 'exit 2' },
    { role: 'user', content: 'No, that is wrong. Redo it with the staging flag instead.' },
  ]
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
}

test('SPEC-17 three hosts produce consistent data, recall behaviour and audit evidence', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-e2e-consistency-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const hosts = [
    { id: 'claude-code', transcript: claudeTranscript },
    { id: 'cursor', transcript: genericTranscript },
    { id: 'codex', transcript: genericTranscript },
  ]
  const outcomes = {}
  for (const host of hosts) {
    const base = path.join(root, host.id)
    const home = path.join(base, 'home')
    const project = path.join(base, 'project')
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(path.join(project, '.git'), { recursive: true })
    const env = cleanEnv({ HOME: home, USERPROFILE: home })
    runCli(['init', '--json'], { cwd: project, env })
    initScope('project', { cwd: project, home })
    const skillBody = '---\nname: staging-deploy\ndescription: Deploy to staging with a dry-run first.\n---\nRun the dry-run before deploying.\n'
    writeSkill('project', 'staging-deploy', skillBody, { reason: 'consistency-fixture' }, { cwd: project, home })

    const transcript = path.join(base, 'session.jsonl')
    host.transcript(transcript)
    runCli(['hook', '--tool', host.id, '--source', 'hook', '--scope', 'project'], {
      cwd: project,
      env,
      input: JSON.stringify({
        hook_event_name: 'SessionEnd',
        session_id: 'consistency-session',
        transcript_path: transcript,
        reason: 'completed',
      }),
    })

    const records = readQueueSince('project', 0, { cwd: project })
    assert.equal(records.length, 1, `${host.id} expected one record`)
    const record = records[0]
    const s1 = record.signals.find((signal) => signal.type === 'S1')
    const s2 = record.signals.find((signal) => signal.type === 'S2')
    assert.equal(record.outcome, 'partial', host.id)
    assert.equal(s1?.count, 1, host.id)
    assert.equal(s2?.count, 1, host.id)
    assert.equal(record.source, 'native-hook', host.id)
    assert.equal(record.session, 'consistency-session', host.id)

    const recall = jsonOf(runCli(['recall', 'staging deploy dry run', '--json'], { cwd: project, env }))
    const status = jsonOf(runCli(['status', '--json'], { cwd: project, env }))

    // Admission audit: same team skill admitted and recorded for every host.
    const team = path.join(root, 'team')
    if (!fs.existsSync(team)) {
      fs.mkdirSync(path.join(team, 'assets'), { recursive: true })
      fs.mkdirSync(path.join(team, 'skills', 'team-rule'), { recursive: true })
      fs.writeFileSync(path.join(team, 'assets', 'index.json'), JSON.stringify({ pages: {} }))
      const text = '---\nname: team-rule\ndescription: Team rule for staging.\n---\nAlways dry-run first.\n'
      fs.writeFileSync(path.join(team, 'skills', 'team-rule', 'SKILL.md'), text)
      const hash = crypto.createHash('sha256').update(text).digest('hex')
      fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify({
        schema: 1, id: 'team-consistency', name: 'Consistency Team', version: '1.0.0',
        skills: { 'team-rule': { status: 'published', sha256: hash } },
      }, null, 2) + '\n')
    }
    const teamEnv = { ...env, NEBIS_TEAM_DIR: team }
    const exported = jsonOf(runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
      cwd: project,
      env: teamEnv,
    }))
    assert.equal(exported.skillTrust.ok, true, host.id)
    const ledger = layout('project', { cwd: project, home }).ledger
    assert.equal(verifyLedgerIntegrity(ledger).ok, true, host.id)
    const audit = jsonOf(runCli(['report', '--skill-admissions', '--json'], { cwd: project, env: teamEnv }))
    outcomes[host.id] = {
      outcome: record.outcome,
      signalTypes: record.signals.map((signal) => signal.type).sort(),
      signalCounts: record.signals.map((signal) => signal.count).sort(),
      recallHits: (recall.hits ?? []).map((hit) => hit.id).sort(),
      counter: status.counter?.n,
      admissionDecisions: audit.skillAdmissions.events.at(-1)?.decisions,
      summary: {
        admitted: audit.skillAdmissions.summary.admitted,
        denied: audit.skillAdmissions.summary.denied,
        decisions: audit.skillAdmissions.summary.decisions,
      },
    }
  }
  const [claude, cursor, codex] = hosts.map((host) => outcomes[host.id])
  assert.deepEqual(cursor, claude)
  assert.deepEqual(codex, claude)
  assert.deepEqual(claude.signalTypes, ['S1', 'S2'])
  assert.ok(claude.recallHits.includes('staging-deploy'))
  assert.equal(claude.counter, 1)
  assert.equal(claude.summary.decisions, 1)
  assert.equal(claude.summary.admitted, 1)
  assert.equal(claude.summary.denied, 0)
})
