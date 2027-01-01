/**
 * P0-07: centralized version compatibility matrix consistency.
 *
 * The human-readable matrix lives in `docs/testing/version-compatibility.zh-CN.md`.
 * Package.json / package-lock.json own package versions and Node engines, and
 * `packages/cli/src/adapters-catalog.mjs` owns host support levels and evidence.
 * These tests keep the three from drifting and make sure preview/unverified
 * hosts are never written as verified.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  BUILTIN_ADAPTERS,
  KNOWN_EXTERNAL,
  PILOT_HOSTS,
  SUPPORT_LEVELS,
  VERIFICATION,
  allAdapters,
  hostCapabilityLevelOf,
} from '../dist/adapters.js'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const cliBin = path.join(repoRoot, 'packages', 'cli', 'bin', 'nebis.mjs')
const MATRIX_DOC = 'docs/testing/version-compatibility.zh-CN.md'
const WORKSPACE_DIRS = ['cli', 'nebis', 'skill', 'dsh', 'opencode', 'registry', 'provider-gbrain']
const HOST_IDS = ['claude-code', 'codex', 'cursor', 'zcode', 'deepseek-harness', 'opencode', 'workbuddy']
const PERIPHERAL_DIRS = ['skill', 'dsh', 'opencode', 'registry', 'provider-gbrain']

const readText = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')
const readJson = (rel) => JSON.parse(readText(rel))
const codeToken = (cell) => {
  const match = /`([^`]+)`/.exec(cell)
  return match ? match[1] : null
}

function workspacePackages() {
  return Object.fromEntries(WORKSPACE_DIRS.map((dir) => {
    const manifest = readJson(`packages/${dir}/package.json`)
    return [manifest.name, { dir, manifest }]
  }))
}

function tableRows(doc, heading) {
  const lines = doc.split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === heading)
  assert.notEqual(start, -1, `matrix doc has heading "${heading}"`)
  let header = null
  const rows = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const raw = lines[i]
    if (/^#{1,6}\s/.test(raw)) break
    const line = raw.trim()
    if (header && rows.length > 0 && !line.startsWith('|')) break
    if (!line.startsWith('|')) continue
    const cells = line.slice(1, -1).split('|').map((cell) => cell.trim())
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue
    if (!header) {
      header = cells
      continue
    }
    assert.equal(cells.length, header.length, `${heading}: row width matches header`)
    rows.push(cells)
  }
  assert.ok(header, `${heading}: table header exists`)
  assert.ok(rows.length > 0, `${heading}: table has rows`)
  return { header, rows }
}

function packageMatrixRows(doc) {
  return tableRows(doc, '## 2. 工作区包版本矩阵').rows.map((row) => ({
    cells: row,
    name: codeToken(row[0]),
    version: codeToken(row[1]),
    relation: row[2],
    node: codeToken(row[3]),
    date: codeToken(row[4]),
    evidence: row[5],
  }))
}

function matrixPackages() {
  const doc = readText(MATRIX_DOC)
  return { doc, rows: packageMatrixRows(doc) }
}

test('P0-07: core lockstep and peripheral independent package versions match manifests, lockfile and matrix', () => {
  const root = readJson('package.json')
  const lock = readJson('package-lock.json')
  const packages = workspacePackages()
  const { doc, rows } = matrixPackages()

  assert.deepEqual(
    rows.map((row) => row.name).sort(),
    Object.keys(packages).sort(),
    'matrix lists every workspace package exactly once',
  )
  assert.equal(rows.length, WORKSPACE_DIRS.length, 'matrix has one row per workspace package')

  for (const row of rows) {
    const entry = packages[row.name]
    assert.ok(entry, `matrix names a real workspace package: ${row.name}`)
    assert.equal(row.version, entry.manifest.version, `${row.name} matrix version matches package.json`)
    assert.equal(row.node, entry.manifest.engines?.node, `${row.name} matrix engines match package.json`)
    assert.match(row.date, /^\d{4}-\d{2}-\d{2}$/, `${row.name} matrix carries a verification date`)
    assert.ok(row.evidence.trim().length > 0, `${row.name} matrix carries an evidence note`)
    assert.equal(lock.packages[`packages/${entry.dir}`]?.version, entry.manifest.version, `${row.name} lockfile version matches`)
  }

  const cli = packages['@nebis/cli'].manifest
  const nebis = packages['@nebis/nebis'].manifest
  assert.equal(cli.version, root.version, 'root version tracks the kernel')
  assert.equal(nebis.version, cli.version, 'core lockstep pair shares one exact version')
  assert.equal(nebis.dependencies?.['@nebis/cli'], cli.version, '@nebis/nebis pins the exact @nebis/cli version')
  assert.equal(lock.packages['']?.version, root.version, 'lockfile root version matches root package')
  assert.equal(lock.packages['packages/cli']?.version, cli.version, 'lockfile cli version matches')
  assert.equal(lock.packages['packages/nebis']?.version, nebis.version, 'lockfile nebis version matches')
  assert.equal(lock.packages['packages/nebis']?.dependencies?.['@nebis/cli'], cli.version, 'lockfile keeps exact kernel pin')
  for (const row of rows.filter((item) => ['@nebis/cli', '@nebis/nebis'].includes(item.name))) {
    assert.match(row.relation, /lockstep/i, `${row.name} relation is marked lockstep`)
  }

  for (const dir of PERIPHERAL_DIRS) {
    const manifest = readJson(`packages/${dir}/package.json`)
    assert.notEqual(manifest.name, '@nebis/cli')
    assert.equal(manifest.dependencies?.['@nebis/cli'], undefined, `${manifest.name} does not depend on the kernel`)
    assert.equal(manifest.peerDependencies?.['@nebis/cli'], undefined, `${manifest.name} does not peer on the kernel`)
    const row = rows.find((item) => item.name === manifest.name)
    assert.match(row.relation, /独立\s*SemVer/, `${manifest.name} relation is marked independent SemVer`)
    assert.ok(doc.includes(manifest.name), `matrix names ${manifest.name}`)
  }
  for (const dir of WORKSPACE_DIRS) {
    assert.equal(lock.packages[`node_modules/@nebis/${dir}`]?.resolved, `packages/${dir}`, `lockfile links @nebis/${dir}`)
  }

  for (const [file, heading] of [['README.md', '## Packages'], ['README.zh-CN.md', '## 包列表']]) {
    const { rows: readmeRows } = tableRows(readText(file), heading)
    const listed = new Map(readmeRows.map((row) => [codeToken(row[0]), codeToken(row[1])]))
    for (const [name, entry] of Object.entries(packages)) {
      assert.equal(listed.get(name), entry.manifest.version, `${file} lists ${name} at its package.json version`)
    }
  }
})

test('P0-07: host matrix matches adapter metadata, dates, evidence and P0-06 support levels', () => {
  const doc = readText(MATRIX_DOC)
  const { rows } = tableRows(doc, '## 3. 宿主兼容矩阵')
  const documentedHostIds = HOST_IDS.filter((id) => id !== 'cursor')
  assert.deepEqual(
    rows.map((row) => codeToken(row[0])).sort(),
    [...documentedHostIds].sort(),
    'host matrix lists all documented hosts',
  )

  for (const level of Object.keys(SUPPORT_LEVELS)) {
    assert.ok(doc.includes(level), `matrix documents support level ${level}`)
    assert.ok(doc.includes(SUPPORT_LEVELS[level].label), `matrix includes English label for ${level}`)
    assert.ok(doc.includes(SUPPORT_LEVELS[level].labelZh), `matrix includes Chinese label for ${level}`)
  }
  assert.match(doc, /当前没有宿主标记为 `unverified`/, 'matrix states that no host is currently unverified')
  assert.match(doc, /未验证项都不得展示为已验证或正式承诺/, 'matrix refuses to treat unverified entries as verified')

  const adapters = allAdapters({ cwd: repoRoot, kernelRoot: path.join(repoRoot, 'packages', 'cli') })
  for (const row of rows) {
    const id = codeToken(row[0])
    const verification = VERIFICATION[id]
    assert.ok(verification, `${id} has VERIFICATION metadata`)
    const supportLevel = codeToken(row[1])
    assert.equal(supportLevel, verification.supportLevel, `${id} support level matches VERIFICATION`)
    assert.ok(row[1].includes(SUPPORT_LEVELS[supportLevel].labelZh), `${id} row uses the matching Chinese level label`)
    assert.equal(codeToken(row[2]) ?? '—', hostCapabilityLevelOf(verification.tier) ?? '—', `${id} capability level matches VERIFICATION`)
    assert.equal(codeToken(row[3]) ?? row[3], verification.testedVersion ?? '未验证', `${id} testedVersion matches VERIFICATION`)
    assert.equal(codeToken(row[4]) ?? row[4], verification.testedAt ?? '—', `${id} testedAt matches VERIFICATION`)

    const status = row[5]
    if (supportLevel === 'committed') {
      assert.equal(verification.supportLevel, 'committed')
      assert.ok(Array.isArray(verification.evidence) && verification.evidence.length > 0, `${id} committed host has real-host evidence`)
      const evidence = verification.evidence[0]
      assert.equal(codeToken(row[3]), evidence.version, `${id} committed row version matches first evidence record`)
      assert.equal(codeToken(row[4]), evidence.date, `${id} committed row date matches first evidence record`)
      assert.match(status, /已实测/, `${id} committed row says it was actually exercised`)
      assert.ok(status.includes(evidence.command), `${id} committed row names its evidence command`)
      assert.match(status, /product-validation\.zh-CN\.md/, `${id} committed row links the validation record`)
      assert.doesNotMatch(status, /未复跑/, `${id} committed row is fresh evidence`)
    } else if (supportLevel === 'verified-auxiliary') {
      if (Array.isArray(verification.evidence) && verification.evidence.length > 0) {
        const evidence = verification.evidence[0]
        assert.equal(codeToken(row[3]), evidence.version, `${id} auxiliary row version matches first evidence record`)
        assert.equal(codeToken(row[4]), evidence.date, `${id} auxiliary row date matches first evidence record`)
        assert.match(status, /实测/, `${id} refreshed auxiliary row states it was exercised`)
      } else {
        assert.match(status, /历史/, `${id} auxiliary row is marked historical`)
        assert.match(status, /未复跑/, `${id} auxiliary row says P0-06 did not re-run it`)
      }
      assert.doesNotMatch(status, /正式承诺/, `${id} auxiliary row is not written as an official commitment`)
    } else {
      assert.ok(['preview', 'unverified'].includes(supportLevel), `${id} uses preview/unverified`)
      assert.equal(verification.tier, null, `${id} preview/unverified host hides a capability tier`)
      assert.equal(verification.levels.e2e, false, `${id} preview/unverified host has no e2e claim`)
      assert.equal(codeToken(row[3]) ?? row[3], '未验证', `${id} preview/unverified version is explicitly 未验证`)
      assert.equal(codeToken(row[4]) ?? row[4], '—', `${id} preview/unverified date is empty`)
      assert.match(status, /未验证|未实测/, `${id} preview/unverified row says 未验证/未实测`)
      assert.doesNotMatch(status, /已实测|已通过|正式承诺|已验证/, `${id} preview/unverified row must not be written as verified`)
    }

    const adapter = adapters.find((entry) => entry.id === id)
    assert.ok(adapter, `${id} adapter metadata is registered`)
    assert.equal(adapter.supportLevel, supportLevel, `${id} adapter supportLevel matches matrix`)
    assert.equal(adapter.tier, verification.tier, `${id} adapter tier matches matrix`)
    if (supportLevel === 'committed') {
      assert.equal(verification.levels.e2e, true, `${id} committed host is 4/4`)
    }
  }
  assert.deepEqual(
    rows.filter((row) => codeToken(row[1]) === 'committed').map((row) => codeToken(row[0])).sort(),
    [...PILOT_HOSTS].sort(),
    'only the first-batch pilot hosts are committed',
  )

  for (const [dir, id] of [['dsh', 'deepseek-harness'], ['opencode', 'opencode']]) {
    const manifest = readJson(`packages/${dir}/package.json`)
    const adapterManifest = readJson(`packages/${dir}/nebis-adapter.json`)
    const stub = KNOWN_EXTERNAL.find((entry) => entry.id === id)
    assert.equal(adapterManifest.id, id, `${dir} adapter manifest id`)
    assert.equal(adapterManifest.supportLevel, VERIFICATION[id].supportLevel, `${dir} adapter manifest supportLevel`)
    assert.equal(stub?.packageName, manifest.name, `${id} catalog packageName matches package.json`)
    assert.equal(stub?.supportLevel, VERIFICATION[id].supportLevel, `${id} catalog supportLevel matches VERIFICATION`)
    const matrixRow = matrixPackages().rows.find((row) => row.name === manifest.name)
    assert.equal(matrixRow?.version, manifest.version, `${manifest.name} plugin version is in the matrix`)
  }
  for (const builtin of BUILTIN_ADAPTERS) {
    assert.equal(builtin.supportLevel, VERIFICATION[builtin.id].supportLevel, `${builtin.id} builtin supportLevel`)
  }
})

test('P0-07: Node.js baseline matches every package manifest, lockfile, CI matrix, release job and matrix doc', async () => {
  const doc = readText(MATRIX_DOC)
  const root = readJson('package.json')
  const packages = workspacePackages()
  const lock = readJson('package-lock.json')

  assert.match(doc, />=20/, 'matrix states Node >=20')
  assert.match(doc, /Node `<20` 明确不支持/, 'matrix states Node <20 is unsupported')
  const nodeRows = tableRows(doc, '## 4. Node.js 兼容矩阵').rows
  assert.ok(nodeRows.some((row) => row[0].includes('运行时') && row[1].includes('`>=20`')), 'matrix has a runtime Node >=20 row')
  assert.ok(nodeRows.some((row) => row[1].includes('`20`') && row[1].includes('`22`')), 'matrix documents CI Node 20/22')
  assert.match(doc, /`24`/, 'matrix documents release Node 24')

  assert.equal(root.engines?.node, '>=20', 'root package declares Node >=20')
  assert.equal(lock.packages['']?.engines?.node, '>=20', 'lockfile root declares Node >=20')
  for (const [name, { dir, manifest }] of Object.entries(packages)) {
    assert.equal(manifest.engines?.node, '>=20', `${name} declares Node >=20`)
    assert.equal(lock.packages[`packages/${dir}`]?.engines?.node, '>=20', `${name} lockfile entry declares Node >=20`)
    const row = matrixPackages().rows.find((item) => item.name === name)
    assert.equal(row?.node, '>=20', `${name} matrix row states Node >=20`)
  }

  const testWorkflow = readText('.github/workflows/test.yml')
  const releaseWorkflow = readText('.github/workflows/release.yml')
  assert.match(testWorkflow, /node:\s*\[20,\s*22\]/, 'test workflow runs Node 20 and 22')
  assert.match(releaseWorkflow, /node-version:\s*24/, 'release workflow runs Node 24')
  assert.match(doc, /\.github\/workflows\/test\.yml/, 'matrix cites the test workflow')
  assert.match(doc, /\.github\/workflows\/release\.yml/, 'matrix cites the release workflow')

  const { buildReleaseManifest, CORE_LOCKSTEP, WORKSPACE_PACKAGES } = await import(
    pathToFileURL(path.join(repoRoot, '.github', 'scripts', 'release.mjs')).href
  )
  assert.deepEqual([...WORKSPACE_PACKAGES], WORKSPACE_DIRS, 'release script workspace list matches matrix scope')
  assert.deepEqual([...CORE_LOCKSTEP].sort(), ['cli', 'nebis'], 'release script core lockstep matches matrix')
  const manifest = buildReleaseManifest({ rootDir: repoRoot })
  assert.equal(manifest.node, root.engines.node, 'release manifest Node requirement matches package.json')
  assert.equal(manifest.kernel, packages['@nebis/cli'].manifest.version)
  assert.equal(manifest.packages['@nebis/nebis'].version, packages['@nebis/cli'].manifest.version)
  assert.equal(manifest.coreLockstep.cli, packages['@nebis/cli'].manifest.version)
  assert.equal(manifest.coreLockstep.nebis, packages['@nebis/nebis'].manifest.version)
  assert.equal(manifest.coreLockstep.dep, packages['@nebis/cli'].manifest.version)
  assert.ok(Number(process.versions.node.split('.')[0]) >= 20, 'tests run on a supported Node version')
})

test('P0-07: README, docs index, validation record, SPEC-01 and plan stay in sync with the matrix', () => {
  const readmeEn = readText('README.md')
  const readmeZh = readText('README.zh-CN.md')
  for (const [name, text] of [['README.md', readmeEn], ['README.zh-CN.md', readmeZh]]) {
    assert.ok(text.includes(MATRIX_DOC), `${name} links the version compatibility matrix`)
    assert.ok(text.includes('>=20'), `${name} states Node >=20`)
    assert.ok(text.includes(readJson('packages/cli/package.json').version), `${name} lists the current core version`)
    for (const version of [VERIFICATION['claude-code'].testedVersion, VERIFICATION.codex.testedVersion, VERIFICATION.opencode.testedVersion]) {
      assert.ok(text.includes(version), `${name} names committed host version ${version}`)
    }
  }
  assert.match(readmeEn, /lockstep/i)
  assert.match(readmeEn, /independent SemVer/i)
  assert.match(readmeZh, /lockstep/)
  assert.match(readmeZh, /独立 SemVer/)

  assert.ok(readText('docs/README.md').includes('testing/version-compatibility.zh-CN.md'), 'docs index links the matrix')
  assert.ok(readText('docs/testing/product-validation.zh-CN.md').includes('./version-compatibility.zh-CN.md'), 'validation doc links the matrix')
  const spec01 = readText('docs/spec-01-adapter-matrix-sync.zh-CN.md')
  assert.match(spec01, /P0-07/, 'SPEC-01 records the P0-07 amendment')
  assert.ok(spec01.includes('version-compatibility.zh-CN.md'), 'SPEC-01 links the matrix')
  const plan = readText('docs/plan-2026-12-26-product-capability-remediation.zh-CN.md')
  assert.match(plan, /P0-07 版本兼容矩阵 \| 已完成（2026-12-27）/, 'plan marks P0-07 completed')
  assert.match(plan, /P0-07 完成/, 'plan revision log records P0-07')
})

test('P0-07: CLI reports the same versions and host metadata in an isolated HOME', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-version-compat-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of [
    'DSH_PROFILE_DIR',
    'NEBIS_TEAM_DIR',
    'NEBIS_REMOTE_DIR',
    'NEBIS_REMOTE_PROVIDER',
    'NEBIS_ADAPTERS',
    'NEBIS_ADAPTER_PATHS',
  ]) delete env[key]
  const run = (args) => spawnSync(process.execPath, [cliBin, ...args], {
    cwd: project,
    env,
    encoding: 'utf8',
    timeout: 20_000,
  })

  const cli = readJson('packages/cli/package.json')
  const version = run(['--version'])
  assert.equal(version.status, 0, version.stderr)
  assert.equal(version.stdout.trim(), cli.version, 'CLI --version matches packages/cli/package.json')

  const listed = run(['adapters', '--json'])
  assert.equal(listed.status, 0, listed.stderr)
  const rows = JSON.parse(listed.stdout)
  assert.equal(rows.length, HOST_IDS.length, 'adapters lists all hosts')
  for (const id of HOST_IDS) {
    const row = rows.find((entry) => entry.id === id)
    assert.ok(row, `${id} appears in adapters --json`)
    assert.equal(row.supportLevel, VERIFICATION[id].supportLevel, `${id} CLI supportLevel matches metadata`)
    assert.equal(row.tier, VERIFICATION[id].tier, `${id} CLI tier matches metadata`)
    assert.equal(row.testedVersion, VERIFICATION[id].testedVersion, `${id} CLI testedVersion matches metadata`)
    assert.equal(row.testedAt, VERIFICATION[id].testedAt, `${id} CLI testedAt matches metadata`)
    assert.equal(row.supportEvidence.length, VERIFICATION[id].evidence.length, `${id} CLI evidence length matches metadata`)
  }
  const claude = rows.find((row) => row.id === 'claude-code')
  assert.equal(claude.package, '@nebis/cli')
  assert.equal(claude.version, cli.version)
  assert.equal(rows.find((row) => row.id === 'opencode').package, '@nebis/opencode')
  assert.equal(rows.find((row) => row.id === 'deepseek-harness').package, '@nebis/dsh')
})
