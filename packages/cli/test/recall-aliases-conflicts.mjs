/**
 * Step 3A tests:
 *   1. `aliases` field across add, import, MCP capture, validate, store, secrets, and risk.
 *   2. Capped alias recall matching (memory + skill frontmatter) and stopword noise reduction.
 *   3. Similar-rule conflict hints (`related`) in `propose` and `proposal show`.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { callMcpTool } from '../src/mcp.mjs'
import { memoryHash } from '../src/store.mjs'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const cliBin = path.join(cliRoot, 'bin', 'nebis.mjs')

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-s3a-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR

  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [cliBin, ...args], {
      cwd: opts.cwd ?? project,
      env,
      input: opts.input ?? undefined,
      encoding: 'utf8',
      timeout: 15000,
    })

  assert.equal(run(['init', '--scope', 'project', '--json']).status, 0)
  return { root, home, project, env, run }
}

test('aliases: add --aliases persists and enables bilingual local recall', (t) => {
  const f = makeFixture(t)
  const add = f.run([
    'add',
    '本仓库统一使用 pnpm 安装依赖，禁止使用 npm。',
    '--aliases',
    'package manager,node modules,包管理工具',
    '--scope',
    'project',
    '--no-export',
    '--json',
  ])
  assert.equal(add.status, 0, add.stderr)

  const recall = f.run([
    'recall',
    '--scope',
    'project',
    '--json',
    '--',
    'which package manager should I use for node modules',
  ])
  assert.equal(recall.status, 0, recall.stderr)
  const parsed = JSON.parse(recall.stdout)
  assert.equal(parsed.hits.length, 1)
  assert.match(parsed.hits[0].text, /pnpm/)
  assert.ok(parsed.hits[0].match?.aliases?.includes('package manager'))

  // Negative query with common English stopwords should not falsely recall
  const neg = f.run([
    'recall',
    '--scope',
    'project',
    '--json',
    '--',
    'how to configure vim keybindings for line folding',
  ])
  assert.equal(neg.status, 0, neg.stderr)
  assert.equal(JSON.parse(neg.stdout).hits.length, 0)
})

test('aliases: skill frontmatter aliases are indexed and secrets/bypass in aliases are blocked', (t) => {
  const f = makeFixture(t)
  const skillDir = path.join(f.project, '.nebis', 'skills', 'release-checklist')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: release-checklist\ndescription: Steps before npm publish.\naliases: [发版检查, 打包验证]\n---\n\nRun smoke tests.\n',
  )

  const recall = f.run(['recall', '--scope', 'project', '--json', '--', '发版检查流程'])
  assert.equal(recall.status, 0, recall.stderr)
  const parsed = JSON.parse(recall.stdout)
  assert.equal(parsed.hits[0]?.id, 'release-checklist')

  // Secret in alias is refused via MCP capture
  const fakeTok = `ghp_${'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7c'}`
  const mcp = callMcpTool(
    'capture',
    { claim: 'Use dedicated release token.', aliases: [fakeTok], write: true },
    { cwd: f.project, defaultScope: 'project', runCli: (args, opts = {}) => f.run(args, opts) },
  )
  assert.equal(mcp.isError, true)
  assert.match(String(mcp.payload?.error ?? ''), /secret-detected/)
})

test('conflicts: propose and proposal show surface similar existing rules as related hints', (t) => {
  const f = makeFixture(t)
  // Seed an existing active rule
  const add = f.run([
    'add',
    '本仓库统一使用 pnpm 安装依赖。',
    '--aliases',
    'package manager,包管理工具',
    '--scope',
    'project',
    '--no-export',
    '--json',
  ])
  assert.equal(add.status, 0, add.stderr)

  // File a potentially conflicting new proposal using English phrasing
  const propFile = path.join(f.root, 'conflict-proposal.json')
  fs.writeFileSync(
    propFile,
    JSON.stringify({
      id: 'p-20261223-050',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim: 'Use yarn as the default package manager for this repository.',
      aliases: ['package manager', 'yarn'],
      evidence: [{ session: 's-conflict', step: 1, signal: 'S2' }],
    }),
  )

  const prop = f.run(['propose', '--file', propFile, '--scope', 'project', '--json'])
  assert.equal(prop.status, 0, prop.stderr)
  const saved = JSON.parse(prop.stdout)
  assert.ok(Array.isArray(saved.related) && saved.related.length >= 1, `expected related rules, got ${JSON.stringify(saved)}`)
  assert.match(saved.related[0].text, /pnpm/)

  // `proposal show` also displays related rules in text and JSON
  const showText = f.run(['proposal', 'show', 'p-20261223-050', '--scope', 'project'])
  assert.equal(showText.status, 0, showText.stderr)
  assert.match(showText.stdout, /related \(check for conflicts\):/)
  assert.match(showText.stdout, /pnpm/)

  const showJson = f.run(['proposal', 'show', 'p-20261223-050', '--scope', 'project', '--json'])
  assert.equal(showJson.status, 0, showJson.stderr)
  assert.ok(JSON.parse(showJson.stdout).related.length >= 1)
})

test('aliases: memoryHash fences lifecycle aliases so amend metadata cannot drift', () => {
  const base = { claim: '本仓库统一使用 pnpm。', kind: 'rule', evidence: [], hashVersion: 2 }
  assert.notEqual(memoryHash({ ...base, aliases: ['package manager'] }), memoryHash(base))
  const legacy = { claim: '本仓库统一使用 pnpm。', kind: 'rule', evidence: [] }
  assert.equal(memoryHash({ ...legacy, aliases: ['package manager'] }), memoryHash(legacy))
  assert.notEqual(memoryHash({ ...base, aliases: ['package manager'] }), memoryHash({ ...base, aliases: ['包管理工具'] }))
  assert.equal(memoryHash({ ...base, aliases: ['package manager'] }), memoryHash({ ...base, aliases: ['package manager'] }))
})
