/**
 * SPEC-27 release consistency gate (RELEASE-001..012).
 *
 * Offline tests: pure helpers, workflow static assertions and an in-memory
 * release fixture. No npm publish, tag push, network request or GitHub write
 * is performed.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  assertRefConsistency,
  checkReleaseRef,
  classifyExisting,
  parseFilter,
  release,
  resolveReleaseTarget,
  validatePackageLock,
  WORKSPACE_PACKAGES,
} from '../../../.github/scripts/release.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const registry = 'https://registry.npmjs.org'
const names = WORKSPACE_PACKAGES

function readText(rel) {
  return readFileSync(path.join(repoRoot, rel), 'utf8')
}

function makePackages(overrides = {}) {
  return names.map((dir) => {
    const name = `@nebis/${dir}`
    const version = overrides[dir] ?? '1.2.3'
    return {
      dir,
      name,
      version,
      integrity: `sha512-${createHash('sha512').update(`${name}@${version}`).digest('base64')}`,
    }
  })
}

function makeLock(packages, cliVersion) {
  const lockPackages = { '': { version: cliVersion } }
  for (const pkg of packages) {
    lockPackages[`packages/${pkg.dir}`] = {
      version: pkg.version,
      ...(pkg.dir === 'nebis' ? { dependencies: { '@nebis/cli': cliVersion } } : {}),
    }
    lockPackages[`node_modules/${pkg.name}`] = { resolved: `packages/${pkg.dir}` }
  }
  return { name: 'nebis', version: cliVersion, lockfileVersion: 3, packages: lockPackages }
}

const npmError = (code) => Object.assign(new Error(code), { stderr: `npm error code ${code}` })
const absent = () => new Response(null, { status: 404 })

function fixture({ versions = {}, filter = null, lockDrift = null } = {}) {
  const packages = makePackages(versions)
  const cliVersion = packages.find((pkg) => pkg.dir === 'cli').version
  const sha = 'a'.repeat(40)
  let time = 0
  const calls = []
  const logs = []
  const writes = []
  const publishArgs = []
  const packCalls = []
  const attestations = []
  const manifests = new Map()
  const io = {
    filter,
    tag: 'v1.2.3',
    ref: 'refs/tags/v1.2.3',
    generatedAt: '2026-01-01T00:00:00.000Z',
    now: () => time,
    wait: async (ms) => { time += ms },
    log: (line) => logs.push(line),
    readJson(file) {
      const normalized = String(file).replaceAll('\\', '/')
      if (normalized.endsWith('package-lock.json')) {
        const lock = makeLock(packages, cliVersion)
        if (lockDrift === 'root') lock.packages[''].version = '9.9.9'
        if (lockDrift === 'workspace') lock.packages['packages/cli'].version = '0.0.1'
        if (lockDrift === 'dep') lock.packages['packages/nebis'].dependencies['@nebis/cli'] = `^${cliVersion}`
        if (lockDrift === 'link') delete lock.packages['node_modules/@nebis/dsh']
        return lock
      }
      const nested = /packages\/([a-z-]+)\/package\.json$/.exec(normalized)
      if (nested) {
        return {
          name: `@nebis/${nested[1]}`,
          version: packages.find((pkg) => pkg.dir === nested[1]).version,
          files: [],
          ...(nested[1] === 'nebis' ? { dependencies: { '@nebis/cli': cliVersion } } : {}),
        }
      }
      if (normalized.endsWith('package.json')) return { name: 'nebis', version: cliVersion, files: [] }
      throw new Error(`unexpected readJson ${file}`)
    },
    readManifest: (file) => {
      const key = String(file)
      if (!manifests.has(key)) manifests.set(key, io.readJson(file))
      const manifest = { ...manifests.get(key) }
      if (manifest.name === '@nebis/nebis') manifest.dependencies = { '@nebis/cli': cliVersion }
      return manifest
    },
    async get(url, opts) {
      if (url.startsWith(`${registry}/-/npm/v1/attestations/`)) {
        const raw = decodeURIComponent(url.slice(`${registry}/-/npm/v1/attestations/`.length))
        const at = raw.lastIndexOf('@')
        const name = raw.slice(0, at)
        const version = raw.slice(at + 1)
        const pkg = packages.find((item) => item.name === name && item.version === version)
        if (!pkg) throw new Error(`意料外的 provenance 查询 ${url}`)
        attestations.push({ name, version, signal: opts.signal })
        return io.provenance?.(pkg, url) ?? Response.json({ attestations: [{ predicateType: 'https://slsa.dev/provenance/v1' }] })
      }
      const pkg = packages.find(({ name, version: v }) =>
        url === `${registry}/${encodeURIComponent(name)}` ||
        url === `${registry}/${encodeURIComponent(name)}/${v}` ||
        url === `${registry}/${name}.tgz`)
      if (!pkg) throw new Error(`意料外的查询 ${url}`)
      const tar = url.endsWith('.tgz')
      const stage = tar ? 'tarball' : url === `${registry}/${encodeURIComponent(pkg.name)}` ? 'package' : 'doc'
      calls.push({ stage, name: pkg.name, time, signal: opts.signal })
      const doc = {
        name: pkg.name,
        version: pkg.version,
        gitHead: sha,
        dist: { integrity: pkg.integrity, tarball: `${registry}/${pkg.name}.tgz` },
      }
      return io.reply?.(pkg.name, stage, doc) ?? (tar
        ? new Response(`${pkg.name}@${pkg.version}`)
        : stage === 'package' ? absent() : Response.json(doc))
    },
    async run(file, args, opts = {}) {
      if (file === 'git') return sha
      if (file === 'npm' && args[0] === 'pack') {
        packCalls.push([...args])
        assert.ok(args.includes('--offline') && args.includes('--dry-run') && args.includes('--ignore-scripts'))
        return JSON.stringify([...packages].reverse())
      }
      if (file === 'npm' && args[0] === 'publish') {
        publishArgs.push([opts.cwd, [...args]])
        writes.push(opts.cwd)
        io.onPublish?.(opts.cwd, opts)
        return ''
      }
      const { env, cwd, timeout } = opts
      assert.notEqual(env.HOME, cwd)
      assert.equal(env.USERPROFILE, env.HOME)
      assert.ok(existsSync(env.HOME))
      assert.ok(timeout > 0 && timeout <= 720_000 - time)
      if (file === 'npm' && args[0] === 'install') {
        const lock = { packages: {} }
        for (const pkg of packages.slice(0, 2)) {
          const key = `node_modules/${pkg.name}`
          mkdirSync(path.join(cwd, key), { recursive: true })
          lock.packages[key] = { integrity: pkg.integrity }
          writeFileSync(path.join(cwd, key, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version }))
        }
        writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify(lock))
        return ''
      }
      if (file === path.join(cwd, 'node_modules/.bin/nebis')) return cliVersion
      mkdirSync(path.join(cwd, '.nebis'), { recursive: true })
      return '{"created":true}'
    },
  }
  io.writeManifest = null
  return { io, packages, calls, logs, writes, publishArgs, packCalls, attestations, sha, cliVersion }
}

const versionMap = (versions) => (rel) => {
  const match = /packages\/([a-z-]+)\/package\.json$/.exec(rel)
  return { version: versions[match?.[1]] ?? '1.2.3' }
}

function runBlocks(yaml) {
  const blocks = []
  const lines = yaml.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(\s*)(?:-\s+)?run:\s*(\||$)/.exec(lines[i])
    if (!match) continue
    const indent = match[1].length
    const block = [lines[i]]
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j]
      if (line.trim() && line.match(/^\s*/)[0].length <= indent) break
      block.push(line)
    }
    blocks.push(block.join('\n'))
  }
  return blocks
}

test('RELEASE-001: same-version peripheral skip requires identical tarball integrity', () => {
  const pkg = { dir: 'dsh', name: '@nebis/dsh', version: '0.7.0', cliVersion: '1.2.3', explicit: false, sha: 'a'.repeat(40), integrity: 'sha512-local', id: '@nebis/dsh@0.7.0' }
  const base = {
    name: pkg.name,
    version: pkg.version,
    gitHead: 'b'.repeat(40),
    dist: { integrity: 'sha512-local', tarball: `${registry}/@nebis/dsh/-/dsh-0.7.0.tgz` },
  }
  assert.deepEqual(classifyExisting(pkg, base), { action: 'skip', legacyNoGitHead: false, gitHead: 'b'.repeat(40) })
  assert.throws(
    () => classifyExisting(pkg, { ...base, dist: { ...base.dist, integrity: 'sha512-old' } }),
    /version-reused-with-changed-content.*请升版/,
  )
})

test('RELEASE-001: publish skips same-content history, rejects changed content and publishes after bump', async () => {
  const dshLocal = `sha512-${createHash('sha512').update('@nebis/dsh@0.7.0').digest('base64')}`
  const oldSha = 'b'.repeat(40)
  const skipped = fixture({ versions: { dsh: '0.7.0', skill: '1.3.0' } })
  skipped.io.reply = (name, stage, doc) => {
    if (name === '@nebis/dsh') {
      doc.gitHead = oldSha
      doc.dist.integrity = dshLocal
      return Response.json(doc)
    }
    return absent()
  }
  await release('publish', skipped.io)
  assert.ok(!skipped.writes.includes('packages/dsh'))
  assert.equal(skipped.writes.length, 6)
  assert.ok(skipped.logs.some((line) => line.includes('@nebis/dsh@0.7.0 为历史已发布独立版本')))

  const changed = fixture({ versions: { dsh: '0.7.0', skill: '1.3.0' } })
  changed.io.reply = (name, stage, doc) => {
    if (name === '@nebis/dsh') {
      doc.gitHead = oldSha
      doc.dist.integrity = 'sha512-changed'
      return Response.json(doc)
    }
    return absent()
  }
  await assert.rejects(release('publish', changed.io), /version-reused-with-changed-content|请升版/)
  assert.deepEqual(changed.writes, [])

  const bumped = fixture({ versions: { dsh: '0.7.1', skill: '1.3.0' } })
  bumped.io.reply = () => absent()
  await release('publish', bumped.io)
  assert.ok(bumped.writes.includes('packages/dsh'))
  assert.equal(bumped.writes.length, 7)
})

test('RELEASE-001: v0.6.9 skill@0.6.7/opencode@0.6.3 changed content blocks until bumped', async () => {
  const versions = {
    cli: '0.6.9', nebis: '0.6.9', skill: '0.6.7', dsh: '0.6.6',
    opencode: '0.6.3', registry: '0.6.6', 'provider-gbrain': '0.6.6',
  }
  const reply = (versionsForDocs) => (name, stage, doc) => {
    if (name === '@nebis/skill' && versionsForDocs.skill === '0.6.7') {
      doc.gitHead = 'c'.repeat(40)
      doc.dist.integrity = 'sha512-published-skill-0.6.7'
      return Response.json(doc)
    }
    if (name === '@nebis/opencode' && versionsForDocs.opencode === '0.6.3') {
      doc.gitHead = 'd'.repeat(40)
      doc.dist.integrity = 'sha512-published-opencode-0.6.3'
      return Response.json(doc)
    }
    return absent()
  }
  const blocked = fixture({ versions })
  blocked.io.reply = reply({ skill: '0.6.7', opencode: '0.6.3' })
  await assert.rejects(release('publish', blocked.io), /version-reused-with-changed-content/)
  assert.deepEqual(blocked.writes, [])

  const bumpedVersions = { ...versions, skill: '0.6.8', opencode: '0.6.4' }
  const bumped = fixture({ versions: bumpedVersions })
  bumped.io.reply = reply({ skill: '0.6.8', opencode: '0.6.4' })
  await release('publish', bumped.io)
  assert.equal(bumped.writes.length, 7)
  assert.ok(bumped.writes.includes('packages/skill'))
  assert.ok(bumped.writes.includes('packages/opencode'))
})

test('RELEASE-010: legacy peripheral without gitHead skips on same content and fails on changed content', async () => {
  const local = `sha512-${createHash('sha512').update('@nebis/dsh@0.7.0').digest('base64')}`
  const same = fixture({ versions: { dsh: '0.7.0', skill: '1.3.0' } })
  same.io.reply = (name, stage, doc) => {
    if (name === '@nebis/dsh') {
      delete doc.gitHead
      doc.dist.integrity = local
      return Response.json(doc)
    }
    return absent()
  }
  await release('publish', same.io)
  assert.ok(!same.writes.includes('packages/dsh'))
  assert.ok(same.logs.some((line) => line.includes('缺少 gitHead') && line.includes('内容摘要一致')))

  const changed = fixture({ versions: { dsh: '0.7.0', skill: '1.3.0' } })
  changed.io.reply = (name, stage, doc) => {
    if (name === '@nebis/dsh') {
      delete doc.gitHead
      doc.dist.integrity = 'sha512-legacy-different'
      return Response.json(doc)
    }
    return absent()
  }
  await assert.rejects(release('publish', changed.io), /version-reused-with-changed-content|请升版/)
  assert.deepEqual(changed.writes, [])
})

test('RELEASE-007/011: default token fallback is disabled; publish/pack use --ignore-scripts', async () => {
  const previousToken = process.env.NPM_PUBLISH_TOKEN
  const previousAllow = process.env.ALLOW_BOOTSTRAP_TOKEN
  process.env.NPM_PUBLISH_TOKEN = 'npm_fixture_token'
  delete process.env.ALLOW_BOOTSTRAP_TOKEN
  try {
    const { io, writes } = fixture()
    io.reply = absent
    io.onPublish = () => { throw npmError('ENEEDAUTH') }
    await assert.rejects(release('publish', io), /ENEEDAUTH/)
    assert.deepEqual(writes, ['packages/cli'], 'without explicit allow_bootstrap_token no token retry')
  } finally {
    if (previousToken === undefined) delete process.env.NPM_PUBLISH_TOKEN
    else process.env.NPM_PUBLISH_TOKEN = previousToken
    if (previousAllow === undefined) delete process.env.ALLOW_BOOTSTRAP_TOKEN
    else process.env.ALLOW_BOOTSTRAP_TOKEN = previousAllow
  }
  const { io, publishArgs, packCalls } = fixture()
  io.reply = absent
  await release('publish', io)
  assert.ok(packCalls.length > 0 && packCalls.every((args) => args.includes('--ignore-scripts')))
  assert.equal(publishArgs.length, 7)
  assert.ok(publishArgs.every(([, args]) => args.includes('--ignore-scripts') && args.includes('--provenance')))
})

test('RELEASE-003: resolveReleaseTarget validates tags and rejects injection/unknown/empty inputs', () => {
  const read = versionMap({ cli: '0.6.9', nebis: '0.6.9', dsh: '0.6.6' })
  const coreTag = resolveReleaseTarget({ ref: 'refs/tags/v0.6.9', refName: 'v0.6.9', eventName: 'push', readManifest: read })
  assert.equal(coreTag.kind, 'core-tag')
  assert.equal(coreTag.packages, '')
  assert.equal(coreTag.dryRun, false)
  assert.throws(
    () => resolveReleaseTarget({ ref: 'refs/tags/v0.6.8', refName: 'v0.6.8', eventName: 'push', readManifest: read }),
    /packages\/cli is 0\.6\.9 but the tag is 0\.6\.8/,
  )
  const pkgTag = resolveReleaseTarget({ ref: 'refs/tags/@nebis/dsh@0.6.6', refName: '@nebis/dsh@0.6.6', eventName: 'push', readManifest: read })
  assert.equal(pkgTag.packages, 'dsh')
  assert.throws(
    () => resolveReleaseTarget({ ref: 'refs/tags/@nebis/dsh@0.6.5', refName: '@nebis/dsh@0.6.5', eventName: 'push', readManifest: read }),
    /packages\/dsh is 0\.6\.6 but the tag is 0\.6\.5/,
  )
  for (const badTag of ['@nebis/cli@0.6.9@extra', '@nebis/@0.6.9', '@nebis/ledger@0.6.9', '@nebis/cli$(id)@0.6.9']) {
    assert.throws(() => resolveReleaseTarget({ ref: `refs/tags/${badTag}`, refName: badTag, eventName: 'push', readManifest: read }))
  }
  assert.throws(() => resolveReleaseTarget({ ref: 'refs/tags/v0.6.9$(id)', refName: 'v0.6.9$(id)', eventName: 'push', readManifest: read }))

  const branch = (requestedPackages, extra = {}) => resolveReleaseTarget({
    ref: 'refs/heads/main', refName: 'main', requestedPackages, eventName: 'workflow_dispatch',
    readManifest: read, ...extra,
  })
  assert.deepEqual(branch('cli,nebis').packages, 'cli,nebis')
  assert.equal(branch('cli,nebis').dryRun, true)
  assert.equal(branch('cli,nebis').kind, 'branch-dry-run')
  for (const payload of ['$(id)', '`id`', '";id;echo "', 'cli;id', 'cli && id', 'cli,ledger', 'ledger', '', '   ', 'CLI', 'cli,,nebis', 'cli,skill,unknown']) {
    assert.throws(() => branch(payload), `payload must be rejected: ${JSON.stringify(payload)}`)
  }
  assert.throws(() => branch('dsh', { dryRun: false }), /allow_untagged_publish=true/)
  const untagged = branch('dsh', { dryRun: false, allowUntaggedPublish: true })
  assert.equal(untagged.kind, 'branch-untagged-publish')
  assert.equal(untagged.dryRun, false)
  assert.equal(untagged.packages, 'dsh')
})

test('RELEASE-003: workflow target CLI passes env data safely and writes only validated outputs', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nebis-release-target-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const script = path.join(repoRoot, '.github', 'scripts', 'release.mjs')
  const output = path.join(root, 'output')
  const baseEnv = {
    ...process.env,
    RELEASE_REF: 'refs/heads/main',
    RELEASE_REF_NAME: 'main',
    EVENT_NAME: 'workflow_dispatch',
    INPUT_DRY_RUN: 'true',
    INPUT_ALLOW_UNTAGGED_PUBLISH: 'false',
    GITHUB_OUTPUT: output,
  }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR']) {
    delete baseEnv[key]
  }
  const inject = spawnSync(process.execPath, [script, 'target'], {
    cwd: repoRoot,
    env: { ...baseEnv, REQUESTED_PACKAGES: '$(id)' },
    encoding: 'utf8',
  })
  assert.notEqual(inject.status, 0, 'injection payload fails closed')
  assert.equal(existsSync(output), false, 'invalid input writes no GITHUB_OUTPUT')
  assert.doesNotMatch(inject.stdout + inject.stderr, /uid=\d+/)

  const ok = spawnSync(process.execPath, [script, 'target'], {
    cwd: repoRoot,
    env: { ...baseEnv, REQUESTED_PACKAGES: 'cli,nebis' },
    encoding: 'utf8',
  })
  assert.equal(ok.status, 0, ok.stderr)
  const written = readFileSync(output, 'utf8')
  assert.match(written, /^packages=cli,nebis$/m)
  assert.match(written, /^dry_run=true$/m)
})

test('RELEASE-004: tag must point at HEAD and lie on origin/main; moved tags/non-ancestors fail', async () => {
  assert.deepEqual(
    assertRefConsistency({ ref: 'refs/tags/v0.6.9', refName: 'v0.6.9', tagsPointingAtHead: ['v0.6.9'], isAncestorOfMain: true }),
    { kind: 'tag', refName: 'v0.6.9' },
  )
  assert.throws(
    () => assertRefConsistency({ ref: 'refs/tags/v0.6.4', refName: 'v0.6.4', tagsPointingAtHead: ['v0.6.4-other'], isAncestorOfMain: true }),
    /未指向当前 HEAD/,
  )
  assert.throws(
    () => assertRefConsistency({ ref: 'refs/tags/v0.6.4', refName: 'v0.6.4', tagsPointingAtHead: ['v0.6.4'], isAncestorOfMain: false }),
    /不是 origin\/main 的祖先/,
  )
  assert.throws(
    () => assertRefConsistency({ ref: 'refs/heads/feature', refName: 'feature', isAncestorOfMain: false }),
    /不是 origin\/main 的祖先/,
  )

  const success = async (file, args) => {
    if (args.includes('rev-parse')) return 'e'.repeat(40)
    if (args[0] === 'tag') return 'v0.6.9\n'
    return ''
  }
  const ok = await checkReleaseRef({ ref: 'refs/tags/v0.6.9', refName: 'v0.6.9', run: success })
  assert.equal(ok.kind, 'tag')
  assert.equal(ok.headSha, 'e'.repeat(40))

  const moved = await checkReleaseRef({
    ref: 'refs/tags/v0.6.9',
    refName: 'v0.6.9',
    run: async (file, args) => (args[0] === 'tag' ? 'v0.6.8\n' : success(file, args)),
  }).catch((error) => error)
  assert.ok(moved instanceof Error && /未指向当前 HEAD/.test(moved.message))

  const notMain = await checkReleaseRef({
    ref: 'refs/tags/v0.6.9',
    refName: 'v0.6.9',
    run: async (file, args) => {
      if (args[0] === 'merge-base') throw new Error('not ancestor')
      return success(file, args)
    },
  }).catch((error) => error)
  assert.ok(notMain instanceof Error && /不是 origin\/main 的祖先/.test(notMain.message))

  const dryRun = await checkReleaseRef({
    ref: 'refs/heads/main',
    refName: 'main',
    dryRun: true,
    run: async () => { throw new Error('dry-run branch must not run git') },
  })
  assert.equal(dryRun.kind, 'branch-dry-run')
  await assert.rejects(
    checkReleaseRef({ ref: 'refs/heads/main', refName: 'main', dryRun: false, run: success }),
    /allow_untagged_publish=true/,
  )
  const branch = await checkReleaseRef({
    ref: 'refs/heads/main',
    refName: 'main',
    dryRun: false,
    allowUntaggedPublish: true,
    run: success,
  })
  assert.equal(branch.kind, 'branch')
})

test('RELEASE-009: validatePackageLock catches root/workspace/dep/link drift and release refuses before pack', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nebis-release-lock-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const versions = { cli: '1.2.3', nebis: '1.2.3', skill: '1.3.0', dsh: '1.4.0', opencode: '1.5.0', registry: '1.6.0', 'provider-gbrain': '1.7.0' }
  const writeValid = () => {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'nebis', version: '1.2.3' }))
    for (const dir of names) {
      mkdirSync(path.join(root, 'packages', dir), { recursive: true })
      writeFileSync(path.join(root, 'packages', dir, 'package.json'), JSON.stringify({
        name: `@nebis/${dir}`,
        version: versions[dir],
        ...(dir === 'nebis' ? { dependencies: { '@nebis/cli': versions.cli } } : {}),
      }))
    }
    const packages = names.map((dir) => ({ dir, name: `@nebis/${dir}`, version: versions[dir] }))
    writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(makeLock(packages, versions.cli)))
  }
  writeValid()
  assert.doesNotThrow(() => validatePackageLock({ rootDir: root }))

  const lockPath = path.join(root, 'package-lock.json')
  const mutations = {
    root: (lock) => { lock.packages[''].version = '9.9.9' },
    workspace: (lock) => { lock.packages['packages/skill'].version = '0.0.1' },
    dep: (lock) => { lock.packages['packages/nebis'].dependencies['@nebis/cli'] = '^1.2.3' },
    link: (lock) => { delete lock.packages['node_modules/@nebis/opencode'] },
  }
  for (const [name, mutate] of Object.entries(mutations)) {
    writeValid()
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    mutate(lock)
    writeFileSync(lockPath, JSON.stringify(lock))
    assert.throws(() => validatePackageLock({ rootDir: root }), /package-lock\.json 校验失败/, name)
  }

  for (const drift of Object.keys(mutations)) {
    const { io, packCalls } = fixture({ lockDrift: drift })
    io.reply = absent
    await assert.rejects(release('dry-run', io), /package-lock\.json 校验失败/, drift)
    assert.equal(packCalls.length, 0, `${drift}: pack must not run after lock drift`)
  }
})

test('RELEASE-005/006: release workflow has concurrency, environment, least privilege, timeout and no secrets inherit', () => {
  const releaseYaml = readText('.github/workflows/release.yml')
  const testYaml = readText('.github/workflows/test.yml')

  assert.match(releaseYaml, /concurrency:\s*\n\s+group:\s*release-\$\{\{\s*github\.ref\s*\}\}\s*\n\s+cancel-in-progress:\s*false/)
  assert.match(releaseYaml, /publish:\s*\n\s+needs:\s*verify\s*\n\s+runs-on:\s*ubuntu-latest\s*\n\s+environment:\s*release/)
  assert.match(releaseYaml, /timeout-minutes:\s*\d+/)
  assert.doesNotMatch(releaseYaml, /secrets:\s*inherit/)
  assert.match(releaseYaml, /secrets:\s*\n\s+DISCLOSURE_DENY:\s*\$\{\{\s*secrets\.DISCLOSURE_DENY\s*\}\}/)

  const top = releaseYaml.slice(0, releaseYaml.indexOf('\njobs:'))
  assert.match(top, /permissions:\s*\n\s+contents:\s*read/)
  assert.doesNotMatch(top, /id-token:\s*write/, 'id-token must not be top-level')
  const idTokenMatches = [...releaseYaml.matchAll(/id-token:\s*write/g)]
  assert.equal(idTokenMatches.length, 1)
  assert.ok(idTokenMatches[0].index > releaseYaml.indexOf('  publish:'), 'id-token: write only on publish job')

  assert.match(testYaml, /workflow_call:\s*\n\s+secrets:\s*\n\s+DISCLOSURE_DENY:\s*\n\s+required:\s*false/)
  assert.match(testYaml, /DISCLOSURE_DENY 未配置：未检查 external names/)
  assert.match(testYaml, /timeout-minutes:\s*\d+/)
})

test('RELEASE-003/006/007: workflow never interpolates inputs into run and gates token fallback', () => {
  const releaseYaml = readText('.github/workflows/release.yml')
  for (const block of runBlocks(releaseYaml)) {
    assert.doesNotMatch(block, /\$\{\{\s*inputs\./, `run block interpolates inputs: ${block}`)
  }
  assert.match(releaseYaml, /REQUESTED_PACKAGES:\s*\$\{\{\s*inputs\.packages\s*\}\}/)
  assert.match(releaseYaml, /run:\s*node \.github\/scripts\/release\.mjs target/)
  assert.match(releaseYaml, /run:\s*node \.github\/scripts\/release\.mjs check-ref/)
  assert.match(releaseYaml, /fetch-depth:\s*0/)
  assert.match(releaseYaml, /actions\/upload-artifact@[0-9a-f]{40}\s+#\s*v(?:[4-9]|[1-9]\d+)/)
  assert.match(releaseYaml, /path:\s*release-manifest\.json/)
  assert.match(releaseYaml, /name:\s*release-manifest/)

  const tokenLines = releaseYaml
    .split('\n')
    .filter((line) => /secrets\s*\.\s*NPM_TOKEN/.test(line))
  assert.ok(tokenLines.length > 0)
  for (const line of tokenLines) {
    assert.match(line, /NPM_PUBLISH_TOKEN:.*allow_bootstrap_token.*secrets\.NPM_TOKEN/)
  }
  assert.match(releaseYaml, /allow_bootstrap_token:\s*\n\s+description:[\s\S]*?type:\s*boolean\s*\n\s+default:\s*false/)
  assert.doesNotMatch(releaseYaml, /NPM_PUBLISH_TOKEN:\s*\$\{\{\s*secrets\.NPM_TOKEN\s*\}\}/)
  assert.match(releaseYaml, /ALLOW_BOOTSTRAP_TOKEN:/)
  assert.doesNotMatch(releaseYaml, /^\s*NODE_AUTH_TOKEN:\s*\$\{\{/m)
})

test('RELEASE-008/012: docs align v* scope, manifest, OIDC bootstrap and historical anomalies', () => {
  const readmeEn = readText('README.md')
  const readmeZh = readText('README.zh-CN.md')
  const matrix = readText('docs/testing/version-compatibility.zh-CN.md')
  for (const [label, text] of [['README.md', readmeEn], ['README.zh-CN.md', readmeZh]]) {
    assert.match(text, /version-reused-with-changed-content/, `${label} documents changed-content rejection`)
    assert.match(text, /release-manifest\.json/, `${label} documents the release manifest`)
    assert.match(text, /allow_bootstrap_token/, `${label} documents opt-in bootstrap token`)
    assert.match(text, /allow_untagged_publish/, `${label} documents branch dispatch guard`)
    assert.match(text, /v0\.6\.4/, `${label} records v0.6.4 history`)
    assert.match(text, /v0\.6\.5/, `${label} records v0.6.5 history`)
    assert.match(text, /v0\.6\.3/, `${label} records v0.6.3 history`)
    assert.match(text, /provider-gbrain@0\.6\.2|@nebis\/provider-gbrain@0\.6\.2/, `${label} records provider-gbrain 0.6.2`)
    assert.doesNotMatch(text, /Add an\s+`?NPM_TOKEN`?\s+secret|添加\s*`?NPM_TOKEN`?\s*密钥/)
  }
  assert.match(readmeEn, /core \+ all unpublished peripheral packages/i)
  assert.match(readmeZh, /核心 \+ 所有尚未发布的外围包/)
  assert.match(matrix, /v0\.6\.4.*v0\.6\.5/s)
  assert.match(matrix, /v0\.6\.3/)
  assert.match(matrix, /provider-gbrain@0\.6\.2/)
  assert.match(matrix, /tag ruleset|tag ruleset|GitHub tag ruleset/)
})

test('RELEASE-012: parseFilter accepts the seven dirs, links core lockstep and rejects unknown dirs', () => {
  assert.deepEqual([...parseFilter('dsh')], ['dsh'])
  assert.deepEqual([...parseFilter('cli')].sort(), ['cli', 'nebis'])
  assert.deepEqual([...parseFilter('nebis')].sort(), ['cli', 'nebis'])
  assert.equal(parseFilter(''), null)
  assert.throws(() => parseFilter('ledger'), /未知发布包/)
  assert.throws(() => parseFilter('cli,unknown'), /未知发布包/)
})
