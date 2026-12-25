/**
 * Mandatory recall budget governance tests.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { exposureKey } from '../src/exposure-key.mjs'
import { callMcpTool } from '../src/mcp.mjs'
import { evaluateMandatoryBudget, promptContext } from '../src/recall.mjs'
import { checkConfigValues } from '../src/risk.mjs'
import { appendMemory, initScope } from '../src/store.mjs'
import { sha256 } from '../src/util.mjs'

const cliBin = path.resolve(fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url)))

function makeTeamWithMandatory(t, count, { descLength = 40 } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-recall-budget-')))
  const project = path.join(root, 'project')
  const team = path.join(root, 'team')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(path.join(team, 'skills'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  initScope('project', { cwd: project })

  const manifestSkills = {}
  for (let i = 1; i <= count; i += 1) {
    const name = `sec-policy-${String(i).padStart(2, '0')}`
    const dir = path.join(team, 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    const desc = `Mandatory policy ${i} `.padEnd(descLength, 'x')
    const body = `---\nname: ${name}\ndescription: ${desc}\n---\n\nAlways enforce policy ${i}.\n`
    fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf8')
    manifestSkills[name] = { status: 'published', mandatory: true, kind: 'policy', sha256: sha256(body) }
  }
  fs.writeFileSync(
    path.join(team, 'nebis-team.json'),
    JSON.stringify({ schema: 1, id: 'sec-team', name: 'Sec Team', skills: manifestSkills }, null, 2),
    'utf8',
  )
  return { root, project, team }
}

test('evaluateMandatoryBudget reports exceeded dimensions accurately', () => {
  const items = [{ bytes: 400 }, { bytes: 400 }, { bytes: 400 }]
  const ok = evaluateMandatoryBudget(items, { mandatoryMaxItems: 3, mandatoryMaxBytes: 1200, mandatoryMaxTokens: 300 })
  assert.deepEqual(ok.exceeded, [])

  const over = evaluateMandatoryBudget(items, { mandatoryMaxItems: 2, mandatoryMaxBytes: 1000, mandatoryMaxTokens: 200 })
  assert.deepEqual(over.exceeded, ['maxItems', 'maxBytes', 'maxTokens'])
})

test('mandatory skills within cap are all injected; exceeding maxItems enforces hard cap', (t) => {
  const { project, team } = makeTeamWithMandatory(t, 4)

  // At cap (4 items): all 4 injected
  const atCap = promptContext(
    'deploy service to production',
    'project',
    project,
    {
      TEAM_DIR: team,
      RECALL_SOURCES: ['team'],
      RECALL_MANDATORY_MAX_ITEMS: 4,
      RECALL_MANDATORY_MAX_BYTES: 4096,
      RECALL_MANDATORY_MAX_TOKENS: 1024,
    },
  )
  assert.ok(atCap)
  assert.equal(atCap.selected.filter((item) => item.mandatory).length, 4)
  assert.deepEqual(atCap.mandatoryBudget.exceeded, [])

  // Over cap (limit 2): strictly caps at 2 and reports exceeded + skipped
  const overCap = promptContext(
    'deploy service to production',
    'project',
    project,
    {
      TEAM_DIR: team,
      RECALL_SOURCES: ['team'],
      RECALL_MANDATORY_MAX_ITEMS: 2,
      RECALL_MANDATORY_MAX_BYTES: 4096,
      RECALL_MANDATORY_MAX_TOKENS: 1024,
    },
  )
  assert.ok(overCap)
  assert.equal(overCap.selected.filter((item) => item.mandatory).length, 2)
  assert.equal(overCap.decision.skipped['mandatory-budget'], 2)
  assert.ok(overCap.mandatoryBudget.exceeded.includes('maxItems'))
})

test('mandatory skills exceeding byte/token cap never breach configured limits and still allow normal knowledge', (t) => {
  const { project, team } = makeTeamWithMandatory(t, 3, { descLength: 180 })
  appendMemory(
    'project',
    {
      claim: 'Use pnpm workspaces for monorepo package installs',
      status: 'merged',
      project,
      tags: ['pnpm', 'monorepo'],
    },
    { cwd: project },
  )

  const res = promptContext(
    'fix pnpm monorepo install issue',
    'project',
    project,
    {
      TEAM_DIR: team,
      RECALL_SOURCES: ['team'],
      RECALL_MANDATORY_MAX_ITEMS: 10,
      RECALL_MANDATORY_MAX_BYTES: 400,
      RECALL_MANDATORY_MAX_TOKENS: 100,
    },
  )
  assert.ok(res)
  assert.ok(res.mandatoryBudget.bytes <= 400)
  assert.ok(res.mandatoryBudget.estimatedTokens <= 100)
  assert.ok(res.mandatoryBudget.exceeded.includes('maxBytes') || res.mandatoryBudget.exceeded.includes('maxTokens'))
  // Normal knowledge still injected using its own budget
  assert.ok(res.selected.some((item) => item.scope === 'project' && !item.mandatory))
})

test('when mandatory budget is 0 and no normal knowledge matches, decision reports mandatory-budget-exceeded', (t) => {
  const { project, team } = makeTeamWithMandatory(t, 2)
  let captured = null
  const res = promptContext(
    'unrelated query without local memory',
    'project',
    project,
    {
      TEAM_DIR: team,
      RECALL_SOURCES: ['team'],
      RECALL_MANDATORY_MAX_ITEMS: 0,
    },
    null,
    Date.now(),
    (decision) => {
      captured = decision
    },
  )
  assert.equal(res, null)
  assert.ok(captured)
  assert.equal(captured.decision.reason, 'mandatory-budget-exceeded')
  assert.equal(captured.decision.skipped['mandatory-budget'], 2)
})

test('mandatory skills follow session deduplication across turns', (t) => {
  const { project, team } = makeTeamWithMandatory(t, 2)
  const cfg = {
    TEAM_DIR: team,
    RECALL_SOURCES: ['team'],
    RECALL_MANDATORY_MAX_ITEMS: 5,
    RECALL_MANDATORY_MAX_BYTES: 2048,
    RECALL_MANDATORY_MAX_TOKENS: 512,
  }
  const now = Date.now()
  const key = exposureKey('claude-code', 'session-1', project)
  const first = promptContext('check deployment config', 'project', project, cfg, key, now)
  assert.ok(first)
  assert.equal(first.selected.length, 2)

  // Second turn in the same session skips already-seen mandatory items
  let secondDecision = null
  const second = promptContext('check another deployment config', 'project', project, cfg, key, now + 1000, (d) => {
    secondDecision = d
  })
  assert.equal(second, null)
  assert.equal(secondDecision.decision.skipped.seen, 2)
})

test('checkConfigValues validates RECALL_MANDATORY_MAX_* settings', () => {
  assert.deepEqual(
    checkConfigValues({
      RECALL_MANDATORY_MAX_ITEMS: 5,
      RECALL_MANDATORY_MAX_BYTES: 2048,
      RECALL_MANDATORY_MAX_TOKENS: 512,
    }),
    [],
  )
  const bad = checkConfigValues({
    RECALL_MANDATORY_MAX_ITEMS: 99,
    RECALL_MANDATORY_MAX_BYTES: -1,
    RECALL_MANDATORY_MAX_TOKENS: '512',
  })
  assert.equal(bad.length, 3)
})

test('nebis doctor flags mandatory team skill sets exceeding configured recall mandatory budget', (t) => {
  const { root, project, team } = makeTeamWithMandatory(t, 6)
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const res = spawnSync(process.execPath, [cliBin, 'doctor', '--json'], {
    cwd: project,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      NEBIS_TEAM_DIR: team,
      NEBIS_REMOTE_DIR: '',
      DSH_PROFILE_DIR: '',
    },
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr)
  const doc = JSON.parse(res.stdout)
  assert.ok(doc.defects.teamKnowledge.some((p) => p.kind === 'mandatory-budget-exceeded'))
})

test('MCP recall with preview=true uses budget governance and surfaces mandatoryBudget and policyHash', (t) => {
  const { root, project, team } = makeTeamWithMandatory(t, 6)
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(
    path.join(project, '.nebis', 'config.json'),
    JSON.stringify({ RECALL_SOURCES: ['team'], RECALL_MANDATORY_MAX_ITEMS: 3 }),
    'utf8',
  )
  const runCli = (args, { cwd }) =>
    spawnSync(process.execPath, [cliBin, ...args], {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        NEBIS_TEAM_DIR: team,
        NEBIS_REMOTE_DIR: '',
        DSH_PROFILE_DIR: '',
      },
      encoding: 'utf8',
    })
  const res = callMcpTool('recall', { query: 'deploy service', preview: true }, { cwd: project, runCli })
  assert.equal(res.isError, false)
  assert.equal(res.payload.mandatoryBudget.count, 3)
  assert.ok(res.payload.mandatoryBudget.exceeded.includes('maxItems'))
  assert.match(res.payload.policy.policyHash, /^[a-f0-9]{64}$/)
})
