import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { release, verifyProvenanceAttestations, WORKSPACE_PACKAGES } from './release.mjs'
import { loadProductionTrustMaterial } from './sigstore-verify.mjs'
import {
  createSignedAttestation,
  getTestFulcioCa,
  getTestFulcioIntermediate,
  getTestRekorLog,
  getTestTrustedRootJson,
  getTestTrustMaterial,
} from '../../packages/cli/test/support/slsa-attestation.mjs'

const registry = 'https://registry.npmjs.org'
const version = '1.2.3'
const sha = 'a'.repeat(40)
const names = ['cli', 'nebis', 'skill', 'dsh', 'opencode', 'registry', 'provider-gbrain']

function makePackages(overrides = {}) {
  return names.map((dir) => {
    const name = `@nebis/${dir}`
    const ver = overrides[dir] ?? version
    const integrity = `sha512-${createHash('sha512').update(`${name}@${ver}`).digest('base64')}`
    return { dir, name, version: ver, integrity }
  })
}

function makeLockpackages(packages, cliVersion) {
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

const error = (code) => Object.assign(new Error(code), { stderr: `npm error code ${code}` })
const absent = () => new Response(null, { status: 404 })

function makeProvenanceResponse(pkg, { commit = sha, repository = 'https://github.com/CurtisTong/nebis', workflow = '.github/workflows/release.yml', ref = 'refs/tags/v1.2.3' } = {}) {
  const sha512Hex = Buffer.from(pkg.integrity.slice('sha512-'.length), 'base64').toString('hex')
  return Response.json({
    attestations: [createSignedAttestation(pkg, { commit, repository, workflow, ref, sha512Hex })],
  })
}

// 所有外部调用均由替身提供。时钟只在显式等待时向前推进。
function fixture({ versions = {}, filter = null, trustMaterial = getTestTrustMaterial() } = {}) {
  const packages = makePackages(versions)
  const cliVersion = packages.find((p) => p.dir === 'cli').version
  let time = 0
  const calls = [], logs = [], installs = [], writes = [], attestations = []
  const syntheticManifest = (dir) => ({
    name: `@nebis/${dir}`,
    version: packages.find((pkg) => pkg.dir === dir).version,
    files: [],
    ...(dir === 'nebis' ? { dependencies: { '@nebis/cli': cliVersion } } : {}),
  })
  const readJson = (file) => {
    const normalized = String(file).replaceAll('\\', '/')
    if (normalized.endsWith('package-lock.json')) return makeLockpackages(packages, cliVersion)
    const nested = /packages\/([a-z-]+)\/package\.json$/.exec(normalized)
    if (nested) return syntheticManifest(nested[1])
    if (normalized.endsWith('package.json')) return { name: 'nebis', version: cliVersion, files: [] }
    throw new Error(`unexpected readJson ${file}`)
  }
  const io = {
    filter,
    ...(trustMaterial !== undefined ? { trustMaterial } : {}),
    readJson,
    readManifest: () => ({ dependencies: { '@nebis/cli': cliVersion } }),
    tag: 'v1.2.3',
    ref: 'refs/tags/v1.2.3',
    generatedAt: '2026-01-01T00:00:00.000Z',
    now: () => time,
    wait: async (ms) => { time += ms },
    log: (message) => logs.push(message),
    async get(url, opts) {
      if (url.startsWith(`${registry}/-/npm/v1/attestations/`)) {
        const raw = decodeURIComponent(url.slice(`${registry}/-/npm/v1/attestations/`.length))
        const at = raw.lastIndexOf('@')
        const name = raw.slice(0, at)
        const ver = raw.slice(at + 1)
        const pkg = packages.find((item) => item.name === name && item.version === ver)
        if (!pkg) throw new Error(`意料外的 provenance 查询 ${url}`)
        attestations.push({ name, version: ver, signal: opts.signal })
        return io.provenance?.(pkg, url) ?? makeProvenanceResponse(pkg)
      }
      const pkg = packages.find(({ name, version: v }) =>
        url === `${registry}/${encodeURIComponent(name)}` ||
        url === `${registry}/${encodeURIComponent(name)}/${v}` ||
        url === `${registry}/${name}.tgz`)
      if (!pkg) throw new Error(`意料外的查询 ${url}`)
      const tar = url.endsWith('.tgz')
      const stage = tar ? 'tarball' : url === `${registry}/${encodeURIComponent(pkg.name)}` ? 'package' : 'doc'
      calls.push({ stage, name: pkg.name, time, signal: opts.signal })
      const doc = { name: pkg.name, version: pkg.version, gitHead: sha, dist: { integrity: pkg.integrity, tarball: `${registry}/${pkg.name}.tgz` } }
      return io.reply?.(pkg.name, stage, doc) ?? (tar
        ? new Response(`${pkg.name}@${pkg.version}`)
        : stage === 'package' ? absent() : Response.json(doc))
    },
    async run(file, args, opts = {}) {
      if (file === 'git') return sha
      if (file === 'npm' && args[0] === 'pack') {
        assert.ok(args.includes('--offline') && args.includes('--dry-run') && args.includes('--ignore-scripts'))
        return JSON.stringify([...packages].reverse())
      }
      if (file === 'npm' && args[0] === 'publish') {
        assert.ok(args.includes('--provenance') && args.includes('--ignore-scripts'))
        writes.push(opts.cwd)
        io.onPublishArgs?.(opts.cwd, args)
        return io.onPublish?.(opts.cwd, opts)
      }
      const { env, cwd, timeout } = opts
      assert.notEqual(env.HOME, cwd, 'nebis init 拒绝在主目录创建项目存储')
      assert.equal(env.USERPROFILE, env.HOME)
      assert.ok(existsSync(env.HOME))
      assert.equal(env.DSH_PROFILE_DIR, undefined)
      assert.equal(env.NEBIS_TEAM_DIR, undefined)
      assert.ok(timeout > 0 && timeout <= 720_000 - time)
      if (file === 'npm' && args[0] === 'install') {
        assert.deepEqual(args.filter((arg) => arg.startsWith('@')), [`@nebis/nebis@${cliVersion}`])
        assert.equal(args[args.indexOf('--registry') + 1], registry)
        assert.equal(args[args.indexOf('--cache') + 1], join(cwd, 'cache'))
        assert.ok(!existsSync(join(cwd, 'cache')) && !existsSync(join(cwd, 'node_modules')))
        installs.push(cwd)
        io.onInstall?.()
        const lock = { packages: {} }
        for (const pkg of packages.slice(0, 2)) {
          const key = `node_modules/${pkg.name}`
          mkdirSync(join(cwd, key), { recursive: true })
          lock.packages[key] = { integrity: pkg.integrity }
          writeFileSync(join(cwd, key, 'package.json'), JSON.stringify({ ...pkg, ...io.manifest?.(pkg.name) }))
        }
        writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify(lock))
        return ''
      }
      if (file === join(cwd, 'node_modules/.bin/nebis')) {
        assert.deepEqual(args, ['--version'])
        return io.version ?? cliVersion
      }
      assert.equal(file, process.execPath)
      assert.deepEqual(args, [join(cwd, 'node_modules/@nebis/nebis/bin/nebis.mjs'), 'init', '--json'])
      if (io.init !== false) mkdirSync(join(cwd, '.nebis'))
      return '{"created":true}'
    },
  }
  return { io, calls, logs, writes, installs, attestations }
}

test('工作区收敛为 7 包（移除 ledger），支持核心绑定与外围独立 SemVer', () => {
  assert.deepEqual(WORKSPACE_PACKAGES, ['cli', 'nebis', 'skill', 'dsh', 'opencode', 'registry', 'provider-gbrain'])
})

test('发布把完整测试工作流（含 Node 矩阵与 Docker）作为硬门禁', () => {
  const releaseYaml = readFileSync(new URL('../workflows/release.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const testYaml = readFileSync(new URL('../workflows/test.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(testYaml, /\n\s+workflow_call:/)
  assert.match(releaseYaml, /\n\s+verify:\s*\n(?:\s*#.*\n)*\s+uses:\s*\.\/\.github\/workflows\/test\.yml/)
  assert.match(releaseYaml, /\n\s+publish:\s*\n\s+needs:\s*verify\b/)
})

test('工作流将核验放在发布成功之后，手工试运行只打包', async () => {
  const yaml = readFileSync(new URL('../workflows/release.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(yaml, /release\.mjs dry-run\s+exit 0[\s\S]*release\.mjs publish[\s\S]*- name: verify[\s\S]*steps\.target\.outputs\.dry_run[\s\S]*run: node \.github\/scripts\/release\.mjs verify/)
  const { io, calls, writes, installs } = fixture()
  await release('dry-run', io)
  assert.deepEqual([calls, writes, installs], [[], [], []])
})

test('外围包独立版本允许与内核不同，仅发布指定外围包时跳过入口安装核验', async () => {
  const { io, writes, installs } = fixture({ versions: { dsh: '2.0.1', skill: '0.9.0' }, filter: 'dsh' })
  io.reply = absent
  await release('publish', io)
  assert.deepEqual(writes, ['packages/dsh'])
  io.reply = undefined
  await release('verify', io)
  assert.equal(installs.length, 0)
})

test('过滤 cli 或 nebis 任一时自动联动整个核心绑定组', async () => {
  for (const target of ['cli', 'nebis', '@nebis/cli']) {
    const { io, writes, installs } = fixture({ versions: { dsh: '2.1.0' }, filter: target })
    io.reply = absent
    await release('publish', io)
    assert.deepEqual(writes, ['packages/cli', 'packages/nebis'])
    io.reply = undefined
    await release('verify', io)
    assert.equal(installs.length, 1)
  }
})

test('未指定过滤时跳过历史已发布独立版本外围包，同时发布异版本未发布外围包', async () => {
  const oldSha = 'b'.repeat(40)
  const { io, writes, installs, logs } = fixture({ versions: { dsh: '0.7.0', skill: '1.3.0' } })
  const dshIntegrity = `sha512-${createHash('sha512').update('@nebis/dsh@0.7.0').digest('base64')}`
  io.reply = (name, stage, doc) => {
    if (name === '@nebis/dsh') {
      doc.gitHead = oldSha
      doc.dist.integrity = dshIntegrity
      return Response.json(doc)
    }
    return absent()
  }
  await release('publish', io)
  assert.ok(!writes.includes('packages/dsh'), '历史已发布独立版本包不覆盖')
  assert.ok(writes.includes('packages/skill'), '异版本未发布外围包正常发布')
  assert.equal(writes.length, 6)
  assert.ok(logs.some((line) => line.includes('@nebis/dsh@0.7.0 为历史已发布独立版本')))

  const verified = fixture({ versions: { dsh: '0.7.0', skill: '1.3.0' } })
  verified.io.reply = (name, stage, doc) => {
    if (name === '@nebis/dsh' && stage === 'doc') {
      doc.gitHead = oldSha
      doc.dist.integrity = dshIntegrity
      return Response.json(doc)
    }
  }
  await release('verify', verified.io)
  assert.equal(verified.installs.length, 1)
  assert.ok(verified.logs.some((line) => line.includes('@nebis/dsh@0.7.0 为历史已发布独立版本')))

  // 显式指定目标包时，不允许跳过不同 gitHead 的已有版本
  const explicit = fixture({ versions: { dsh: '0.7.0' }, filter: 'dsh' })
  explicit.io.reply = (name, stage, doc) => {
    doc.gitHead = oldSha
    return Response.json(doc)
  }
  await assert.rejects(release('publish', explicit.io), /@nebis\/dsh@0\.7\.0 gitHead 不匹配/)
})

test('核心绑定组版本不一致或入口未精确依赖当前 CLI 时，在访问注册表前失败', async () => {
  const mismatch = fixture({ versions: { nebis: '1.2.4' } })
  mismatch.io.reply = absent
  await assert.rejects(release('dry-run', mismatch.io), /核心绑定组版本不一致/)
  assert.deepEqual([mismatch.calls, mismatch.writes], [[], []])

  for (const mode of ['publish', 'dry-run']) {
    for (const pin of [undefined, '0.5.1', `^${version}`]) {
      const { io, calls, writes } = fixture()
      io.readManifest = () => ({ dependencies: { '@nebis/cli': pin } })
      io.reply = absent
      await assert.rejects(release(mode, io), /@nebis\/nebis .*@nebis\/cli/)
      assert.deepEqual([calls, writes], [[], []])
    }
  }
})

test('部分已发布时重新读取缺失项，只发布仍为 404 的包，完整重跑不写入', async () => {
  const { io, writes, calls } = fixture()
  io.reply = (name) => {
    if (name === '@nebis/nebis' && io.now() === 0) return absent()
    if (['@nebis/dsh', '@nebis/cli'].includes(name)) return absent()
  }
  await release('publish', io)
  assert.deepEqual(writes, ['packages/cli', 'packages/dsh'])
  assert.equal(calls.length, 10)
  io.reply = undefined
  await release('publish', io)
  assert.equal(writes.length, 2)
})

test('明确拒绝立即失败，不当作已发布或传播延迟', async () => {
  for (const code of ['E422', 'ENEEDAUTH', 'E403']) {
    const { io, writes } = fixture()
    io.reply = absent
    io.onPublish = () => { throw error(code) }
    await assert.rejects(release('publish', io), new RegExp(`@nebis/cli@${version} npm publish 失败.*${code}`))
    assert.equal(io.now(), 0)
    assert.deepEqual(writes, ['packages/cli'])
  }
})

test('新包 OIDC 无权限时用一次性 NPM_PUBLISH_TOKEN 兜底并清除临时配置', async () => {
  const previous = process.env.NPM_PUBLISH_TOKEN
  const previousAllow = process.env.ALLOW_BOOTSTRAP_TOKEN
  process.env.NPM_PUBLISH_TOKEN = 'npm_fixture_token'
  process.env.ALLOW_BOOTSTRAP_TOKEN = 'true'
  try {
    const { io, writes, logs } = fixture()
    io.reply = absent
    let authSeen = null
    let tokenWrites = 0
    io.onPublish = (cwd, opts) => {
      if (!opts.env?.npm_config_userconfig) throw error('ENEEDAUTH')
      authSeen = opts.env.npm_config_userconfig
      assert.match(readFileSync(authSeen, 'utf8'), /_authToken=npm_fixture_token/)
      tokenWrites += 1
    }
    await release('publish', io)
    assert.equal(tokenWrites, 7)
    assert.equal(writes.length, 14)
    assert.ok(logs.some((line) => line.includes('首次发布 token')))
    assert.equal(existsSync(authSeen), false)
  } finally {
    if (previous === undefined) delete process.env.NPM_PUBLISH_TOKEN
    else process.env.NPM_PUBLISH_TOKEN = previous
    if (previousAllow === undefined) delete process.env.ALLOW_BOOTSTRAP_TOKEN
    else process.env.ALLOW_BOOTSTRAP_TOKEN = previousAllow
  }
})

test('已有包认证失败时不用一次性 NPM_PUBLISH_TOKEN 兜底', async () => {
  const previous = process.env.NPM_PUBLISH_TOKEN
  process.env.NPM_PUBLISH_TOKEN = 'npm_fixture_token'
  try {
    for (const code of ['ENEEDAUTH', '404 Not Found - PUT']) {
      const { io, writes } = fixture()
      io.reply = (name, stage) => stage === 'package'
        ? Response.json({ name, versions: { [version]: {} } })
        : absent()
      io.onPublish = () => { throw error(code) }
      await assert.rejects(release('publish', io), new RegExp(code))
      assert.deepEqual(writes, ['packages/cli'], code)
    }
  } finally {
    if (previous === undefined) delete process.env.NPM_PUBLISH_TOKEN
    else process.env.NPM_PUBLISH_TOKEN = previous
  }
})

test('CLI 首查 404 后发布冲突，来源或摘要不符时不能发布后续包', async () => {
  for (const field of ['gitHead', 'integrity']) {
    const { io, writes } = fixture()
    io.reply = (name, stage, doc) => {
      if (!writes.length) return absent()
      if (field === 'gitHead') doc.gitHead = 'b'.repeat(40)
      else doc.dist.integrity = 'sha512-wrong'
    }
    io.onPublish = (cwd) => { if (cwd === 'packages/cli') throw error('EPUBLISHCONFLICT') }
    await assert.rejects(release('publish', io), new RegExp(`@nebis/cli.*${field}`))
    assert.deepEqual(writes, ['packages/cli'])
    assert.equal(io.now(), 0)
  }
})

test('冲突版本延迟可见时，先确认来源和摘要再发布依赖包', async () => {
  const { io, writes } = fixture()
  io.reply = () => { if (io.now() < 30_000) return absent() }
  io.onPublish = (cwd) => {
    if (cwd === 'packages/cli') throw error('You cannot publish over the previously published versions: 1.2.3.')
    assert.equal(io.now(), 30_000)
  }
  await release('publish', io)
  assert.equal(writes.length, 7)
})

test('多包发布冲突共享回读期限，永久缺失阻止后续写入', async () => {
  const { io, writes } = fixture()
  io.reply = (name) => {
    if (name !== '@nebis/cli' || io.now() < 600_000) return absent()
  }
  io.onPublish = () => { throw error('EPUBLISHCONFLICT') }
  await assert.rejects(release('publish', io), /冲突.*@nebis\/nebis.*404/)
  assert.equal(io.now(), 720_000)
  assert.deepEqual(writes, ['packages/cli', 'packages/nebis'])
})

test('七包并行，文档和下载可分别延迟，等待过程不重复发布或下载成功项', async () => {
  const { io, calls, logs, installs, writes } = fixture()
  io.reply = absent
  await release('publish', io)
  calls.length = 0
  io.reply = (name, stage) => {
    if (name === '@nebis/nebis' && io.now() < 405_000) return absent()
    if (name === '@nebis/skill' && stage === 'tarball' && io.now() < 525_000) return absent()
  }
  await release('verify', io)
  assert.deepEqual(calls.slice(0, 7).map((call) => call.stage), Array(7).fill('doc'))
  assert.ok(calls.every((call) => call.signal instanceof AbortSignal))
  assert.equal(calls.filter((call) => call.name === '@nebis/skill' && call.stage === 'doc').length, 1)
  assert.equal(calls.filter((call) => call.name === '@nebis/cli').length, 2)
  assert.equal(logs.filter((line) => line.includes('版本文档可见')).length, 7)
  assert.equal(logs.filter((line) => line.includes('下载及 SHA-512')).length, 7)
  assert.equal(io.now(), 525_000)
  assert.equal(writes.length, 7)
  assert.equal(installs.length, 1)
  assert.ok(!existsSync(installs[0]))
})

test('发布前查询失败时不写入，发布后的临时服务错误只重试读取', async () => {
  const { io, writes, installs } = fixture()
  io.reply = (name) => {
    if (name === '@nebis/skill' && io.now() === 0) return new Response(null, { status: 503 })
  }
  await assert.rejects(release('publish', io), /发布前查询失败 HTTP 503/)
  await release('verify', io)
  assert.equal(io.now(), 15_000)
  assert.equal(writes.length, 0)
  assert.equal(installs.length, 1)
})

test('永久缺失共享 12 分钟期限，错误列出各包的最后阶段', async () => {
  const { io, installs } = fixture()
  io.reply = (name, stage) => {
    if (name === '@nebis/cli' || stage === 'tarball') return absent()
  }
  await assert.rejects(release('verify', io), /12 分钟.*cli@1.2.3 版本文档 HTTP 404.*provider-gbrain@1.2.3 tarball HTTP 404/)
  assert.equal(io.now(), 720_000)
  assert.equal(installs.length, 0)
})

test('同名旧版本、不同提交和包摘要均不能复用，HTTP 200 仍核对实际下载字节', async () => {
  for (const field of ['name', 'version', 'gitHead', 'integrity', 'tarball']) {
    const { io, writes } = fixture()
    io.reply = (name, stage, doc) => {
      if (name !== '@nebis/skill') return absent()
      if (field in doc.dist) doc.dist[field] = 'wrong'
      else doc[field] = 'wrong'
    }
    await assert.rejects(release('publish', io), /@nebis\/skill@1\.2\.3/)
    assert.deepEqual(writes, [])
  }
  const { io, installs } = fixture()
  io.reply = (name, stage) => { if (stage === 'tarball') return new Response('wrong') }
  await assert.rejects(release('verify', io), /tarball 内容/)
  assert.equal(installs.length, 0)
})

test('索引迟到时重试使用全新缓存，永久安装失败也受同一截止时间约束', async () => {
  const { io, installs } = fixture()
  io.onInstall = () => { if (installs.length === 1) throw error('ETARGET') }
  await release('verify', io)
  assert.equal(new Set(installs).size, 2)
  assert.ok(installs.every((dir) => !existsSync(dir)))
  const delayed = fixture()
  delayed.io.reply = () => { if (delayed.io.now() < 690_000) return absent() }
  delayed.io.onInstall = () => { throw error('E404') }
  await assert.rejects(release('verify', delayed.io), /入口安装.*E404/)
  assert.equal(delayed.io.now(), 720_000)
  assert.equal(delayed.installs.length, 2)
})

for (const code of ['E408', 'FETCH_ERROR\nnpm error network timeout at: registry', 'FETCH_ERROR\nnpm error request timed out']) {
  test(`入口安装遇到 ${code.replace('\n', ' ')} 时重新空缓存单装`, async () => {
    const { io, installs } = fixture()
    io.onInstall = () => { if (installs.length === 1) throw error(code) }
    await release('verify', io)
    assert.equal(io.now(), 15_000)
    assert.equal(new Set(installs).size, 2)
  })
}

test('未明确超时的 FETCH_ERROR 不重试', async () => {
  const { io, installs } = fixture()
  io.onInstall = () => { throw error('FETCH_ERROR\nnpm error self-signed certificate') }
  await assert.rejects(release('verify', io), /安装失败.*FETCH_ERROR/)
  assert.equal(installs.length, 1)
  assert.equal(io.now(), 0)
})

test('入口或 CLI 版本错误、命令版本错误及初始化未落盘均失败', async () => {
  for (const name of ['@nebis/cli', '@nebis/nebis']) {
    const { io } = fixture()
    io.manifest = (pkg) => pkg === name ? { version: '0.0.1' } : {}
    await assert.rejects(release('verify', io), /安装版本或内容不匹配/)
  }
  const { io } = fixture()
  io.version = '0.0.1'
  await assert.rejects(release('verify', io), /nebis --version/)
  io.version = version
  io.init = false
  await assert.rejects(release('verify', io), /初始化失败/)
})

test('prerelease versions publish under next and do not take the latest dist-tag', async () => {
  const pre = '1.2.3-rc.1'
  const { io, writes } = fixture({ versions: { cli: pre, nebis: pre }, filter: 'cli' })
  const tags = []
  io.onPublishArgs = (cwd, args) => tags.push([cwd, args[args.indexOf('--tag') + 1]])
  io.reply = absent
  await release('publish', io)
  assert.deepEqual(writes, ['packages/cli', 'packages/nebis'])
  assert.ok(tags.every(([, tag]) => tag === 'next'), JSON.stringify(tags))
})

test('F-02: provenance verification requires non-empty trusted roots and rejects self-signed/untrusted chains', () => {
  const pkg = { ...makePackages()[0], sha }
  const sha512Hex = Buffer.from(pkg.integrity.slice('sha512-'.length), 'base64').toString('hex')
  const baseOpts = {
    expectedRepository: 'https://github.com/CurtisTong/nebis',
    expectedWorkflow: '.github/workflows/release.yml',
    expectedRef: 'refs/tags/v1.2.3',
  }
  const att = createSignedAttestation(pkg, { commit: sha, sha512Hex })

  // 1. No trustedRoots / no trustMaterial -> missing-trust-root (never bypasses)
  const noRoots = verifyProvenanceAttestations(pkg, [att], baseOpts)
  assert.equal(noRoots.verified, false)
  assert.equal(noRoots.reason, 'missing-trust-root')

  // 2. Empty trustedRoots array -> missing-trust-root
  const emptyRoots = verifyProvenanceAttestations(pkg, [att], { ...baseOpts, trustedRoots: [] })
  assert.equal(emptyRoots.verified, false)
  assert.equal(emptyRoots.reason, 'missing-trust-root')

  // 3. Attacker self-signed leaf with exact SAN, valid DSSE sig, valid package digest -> untrusted-certificate-chain
  const selfSigned = createSignedAttestation(pkg, { commit: sha, sha512Hex, selfSignedLeaf: true })
  const selfSignedRes = verifyProvenanceAttestations(pkg, [selfSigned], {
    ...baseOpts,
    trustMaterial: getTestTrustMaterial(),
  })
  assert.equal(selfSignedRes.verified, false)
  assert.equal(selfSignedRes.reason, 'untrusted-certificate-chain')

  // 4. Valid trusted chain (root -> leaf and root -> intermediate -> leaf) via Sigstore TrustedRoot JSON -> verified
  const validDirect = verifyProvenanceAttestations(pkg, [att], {
    ...baseOpts,
    trustMaterial: getTestTrustedRootJson(),
  })
  assert.equal(validDirect.verified, true, JSON.stringify(validDirect))
  assert.equal(validDirect.signatureVerified, true)
  assert.equal(validDirect.tlogVerified, true)

  const attWithInt = createSignedAttestation(pkg, { commit: sha, sha512Hex, useIntermediate: true })
  const validInt = verifyProvenanceAttestations(pkg, [attWithInt], {
    ...baseOpts,
    trustMaterial: getTestTrustedRootJson({ intermediate: getTestFulcioIntermediate() }),
  })
  assert.equal(validInt.verified, true, JSON.stringify(validInt))

  // 5. Replaced intermediate / broken chain -> rejected
  const broken = createSignedAttestation(pkg, { commit: sha, sha512Hex, brokenChain: true })
  const brokenRes = verifyProvenanceAttestations(pkg, [broken], {
    ...baseOpts,
    trustMaterial: getTestTrustMaterial(),
  })
  assert.equal(brokenRes.verified, false)
  assert.equal(brokenRes.reason, 'invalid-certificate-chain')
})

test('F-02: PKI constraints reject expired, not-yet-valid, CA-leaf, wrong EKU, and wrong KeyUsage certs', () => {
  const pkg = { ...makePackages()[0], sha }
  const sha512Hex = Buffer.from(pkg.integrity.slice('sha512-'.length), 'base64').toString('hex')
  const opts = {
    expectedRepository: 'https://github.com/CurtisTong/nebis',
    expectedWorkflow: '.github/workflows/release.yml',
    expectedRef: 'refs/tags/v1.2.3',
    trustMaterial: getTestTrustMaterial(),
  }

  const expired = createSignedAttestation(pkg, { commit: sha, sha512Hex, expired: true })
  assert.equal(verifyProvenanceAttestations(pkg, [expired], opts).reason, 'expired-or-not-yet-valid-certificate')

  const notYetValid = createSignedAttestation(pkg, { commit: sha, sha512Hex, notYetValid: true })
  assert.equal(verifyProvenanceAttestations(pkg, [notYetValid], opts).reason, 'expired-or-not-yet-valid-certificate')

  // Leaf with BasicConstraints cA=true -> rejected
  const leafCa = createSignedAttestation(pkg, { commit: sha, sha512Hex, leafIsCa: true })
  assert.equal(verifyProvenanceAttestations(pkg, [leafCa], opts).reason, 'invalid-certificate-constraints')

  // Leaf with serverAuth EKU instead of codeSigning -> rejected
  const wrongEku = createSignedAttestation(pkg, {
    commit: sha,
    sha512Hex,
    leafEkuOids: ['1.3.6.1.5.5.7.3.1'],
  })
  assert.equal(verifyProvenanceAttestations(pkg, [wrongEku], opts).reason, 'invalid-certificate-eku')

  // Leaf with no EKU -> rejected
  const missingEku = createSignedAttestation(pkg, { commit: sha, sha512Hex, leafEkuOids: [] })
  assert.equal(verifyProvenanceAttestations(pkg, [missingEku], opts).reason, 'invalid-certificate-eku')

  // Leaf with KeyUsage lacking digitalSignature (only keyEncipherment bit 2) -> rejected
  const wrongKu = createSignedAttestation(pkg, { commit: sha, sha512Hex, leafKeyUsageBits: [2] })
  assert.equal(verifyProvenanceAttestations(pkg, [wrongKu], opts).reason, 'invalid-certificate-key-usage')

  // Revoked CA/leaf fingerprint in trust material -> rejected
  const revokedRes = verifyProvenanceAttestations(pkg, [createSignedAttestation(pkg, { commit: sha, sha512Hex })], {
    ...opts,
    trustMaterial: {
      ...getTestTrustMaterial(),
      revokedFingerprints: [getTestFulcioCa().cert.fingerprint256],
    },
  })
  assert.equal(revokedRes.verified, false)
  assert.equal(revokedRes.reason, 'revoked-certificate')
})

test('F-02: Rekor transparency log verification rejects forged integratedTime, tampered inclusion proofs, checkpoints, treeSize, and rootHash', () => {
  const pkg = { ...makePackages()[0], sha }
  const sha512Hex = Buffer.from(pkg.integrity.slice('sha512-'.length), 'base64').toString('hex')
  const opts = {
    expectedRepository: 'https://github.com/CurtisTong/nebis',
    expectedWorkflow: '.github/workflows/release.yml',
    expectedRef: 'refs/tags/v1.2.3',
    trustMaterial: getTestTrustMaterial(),
  }

  // Forged integratedTime on an expired cert without inclusion proof -> MUST reject (cannot bypass expiry!)
  const expiredWithFakeTime = createSignedAttestation(pkg, {
    commit: sha,
    sha512Hex,
    expired: true,
    tlogIntegratedTimeSec: Math.floor((Date.now() - 5400_000) / 1000),
    tlogOptions: { omitInclusionProof: true },
  })
  const fakeTimeRes = verifyProvenanceAttestations(pkg, [expiredWithFakeTime], opts)
  assert.equal(fakeTimeRes.verified, false)
  assert.equal(fakeTimeRes.reason, 'invalid-inclusion-proof')

  // Valid inclusion proof + checkpoint, but attacker mutates integratedTime (breaking SET) -> rejected
  const validBase = createSignedAttestation(pkg, { commit: sha, sha512Hex })
  const mutatedTime = structuredClone(validBase)
  mutatedTime.bundle.verificationMaterial.tlogEntries[0].integratedTime = String(Math.floor(Date.now() / 1000) - 60)
  const mutatedTimeRes = verifyProvenanceAttestations(pkg, [mutatedTime], opts)
  assert.equal(mutatedTimeRes.verified, false)
  assert.equal(mutatedTimeRes.reason, 'invalid-inclusion-proof')

  // Missing SET (unauthenticated integratedTime) -> rejected
  const missingSet = createSignedAttestation(pkg, { commit: sha, sha512Hex, tlogOptions: { omitSet: true } })
  assert.equal(verifyProvenanceAttestations(pkg, [missingSet], opts).reason, 'invalid-inclusion-proof')

  // Tampered Merkle proof sibling hash -> rejected
  const badHash = createSignedAttestation(pkg, { commit: sha, sha512Hex, tlogOptions: { tamperProofHash: true } })
  assert.equal(verifyProvenanceAttestations(pkg, [badHash], opts).reason, 'invalid-inclusion-proof')

  // Tampered rootHash -> rejected
  const badRoot = createSignedAttestation(pkg, { commit: sha, sha512Hex, tlogOptions: { tamperRootHash: true } })
  assert.equal(verifyProvenanceAttestations(pkg, [badRoot], opts).reason, 'invalid-inclusion-proof')

  // Tampered treeSize -> rejected
  const badTreeSize = createSignedAttestation(pkg, { commit: sha, sha512Hex, tlogOptions: { tamperTreeSize: true } })
  assert.equal(verifyProvenanceAttestations(pkg, [badTreeSize], opts).reason, 'invalid-inclusion-proof')

  // Tampered checkpoint signature -> rejected
  const badCheckpoint = createSignedAttestation(pkg, { commit: sha, sha512Hex, tlogOptions: { tamperCheckpointSig: true } })
  assert.equal(verifyProvenanceAttestations(pkg, [badCheckpoint], opts).reason, 'invalid-inclusion-proof')

  // Tampered checkpoint body (treeSize altered in envelope without re-signing) -> rejected
  const badCheckpointBody = structuredClone(validBase)
  badCheckpointBody.bundle.verificationMaterial.tlogEntries[0].inclusionProof.treeSize = '4'
  badCheckpointBody.bundle.verificationMaterial.tlogEntries[0].inclusionProof.checkpoint.envelope =
    badCheckpointBody.bundle.verificationMaterial.tlogEntries[0].inclusionProof.checkpoint.envelope.replace('\n3\n', '\n4\n')
  assert.equal(verifyProvenanceAttestations(pkg, [badCheckpointBody], opts).reason, 'invalid-inclusion-proof')

  // Tampered SET signature -> rejected
  const badSet = createSignedAttestation(pkg, { commit: sha, sha512Hex, tlogOptions: { tamperSet: true } })
  assert.equal(verifyProvenanceAttestations(pkg, [badSet], opts).reason, 'invalid-inclusion-proof')

  // Rekor entry canonicalizedBody does not bind this attestation -> rejected
  const unbound = createSignedAttestation(pkg, { commit: sha, sha512Hex, tlogOptions: { unboundBody: true } })
  assert.equal(verifyProvenanceAttestations(pkg, [unbound], opts).reason, 'invalid-inclusion-proof')

  // Missing tlogEntries altogether -> rejected by default
  const noTlog = createSignedAttestation(pkg, { commit: sha, sha512Hex, omitTlog: true })
  assert.equal(verifyProvenanceAttestations(pkg, [noTlog], opts).reason, 'invalid-inclusion-proof')

  // Wrong Rekor log public key -> rejected
  const wrongRekor = createSignedAttestation(pkg, { commit: sha, sha512Hex })
  const wrongRekorRes = verifyProvenanceAttestations(pkg, [wrongRekor], {
    ...opts,
    trustMaterial: { trustedRoots: [getTestFulcioCa().cert], tlogKeys: [] },
  })
  assert.equal(wrongRekorRes.verified, false)
  assert.equal(wrongRekorRes.reason, 'invalid-inclusion-proof')

  // Genuine valid proof with expired leaf BUT authenticated integratedTime inside leaf window -> passes
  const historicalTimeSec = Math.floor((Date.now() - 5400_000) / 1000)
  const validHistorical = createSignedAttestation(pkg, {
    commit: sha,
    sha512Hex,
    expired: true,
    tlogIntegratedTimeSec: historicalTimeSec,
  })
  const histRes = verifyProvenanceAttestations(pkg, [validHistorical], opts)
  assert.equal(histRes.verified, true, JSON.stringify(histRes))
  assert.equal(histRes.tlogVerified, true)
  assert.ok(getTestRekorLog().logIdHex.length === 64)
})

test('F-02: production readProvenance fails closed when no trust material is configured and accepts SIGSTORE_TRUSTED_ROOT_PATH / protobuf TrustedRoot', async () => {
  const { io } = fixture({ trustMaterial: undefined })
  delete io.trustMaterial
  const prevEnv = process.env.SIGSTORE_TRUSTED_ROOT_PATH
  delete process.env.SIGSTORE_TRUSTED_ROOT_PATH
  try {
    await assert.rejects(release('verify', io), /missing-trust-root/)

    // Invalid SIGSTORE_TRUSTED_ROOT_PATH fails closed with missing-trust-root
    process.env.SIGSTORE_TRUSTED_ROOT_PATH = '/nonexistent/trusted_root.json'
    await assert.rejects(release('verify', io), /missing-trust-root/)
  } finally {
    if (prevEnv !== undefined) process.env.SIGSTORE_TRUSTED_ROOT_PATH = prevEnv
    else delete process.env.SIGSTORE_TRUSTED_ROOT_PATH
  }

  // Protobuf-decoded Sigstore TrustedRoot shape (Buffer rawBytes + Date validFor, matching @sigstore/tuf)
  const pkg = { ...makePackages()[0], sha }
  const sha512Hex = Buffer.from(pkg.integrity.slice('sha512-'.length), 'base64').toString('hex')
  const ca = getTestFulcioCa()
  const rekor = getTestRekorLog()
  const protobufTrustedRoot = {
    certificateAuthorities: [
      {
        certChain: { certificates: [{ rawBytes: ca.der }] },
        validFor: { start: new Date(Date.now() - 86400_000), end: new Date(Date.now() + 86400_000) },
      },
    ],
    tlogs: [
      {
        logId: { keyId: rekor.logId },
        publicKey: { rawBytes: rekor.spkiDer, validFor: { start: new Date(Date.now() - 86400_000) } },
      },
    ],
  }
  const verified = verifyProvenanceAttestations(
    pkg,
    [createSignedAttestation(pkg, { commit: sha, sha512Hex })],
    {
      expectedRepository: 'https://github.com/CurtisTong/nebis',
      expectedWorkflow: '.github/workflows/release.yml',
      expectedRef: 'refs/tags/v1.2.3',
      trustMaterial: protobufTrustedRoot,
    },
  )
  assert.equal(verified.verified, true, JSON.stringify(verified))
  assert.equal(verified.tlogVerified, true)
})

test('F-02: production loader resolves npm-bundled @sigstore/tuf from the Node prefix and fails closed when missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nebis-sigstore-tuf-'))
  try {
    const fakeExec = join(root, 'bin', 'node')
    const tufDir = join(root, 'lib', 'node_modules', 'npm', 'node_modules', '@sigstore', 'tuf', 'dist')
    mkdirSync(join(root, 'bin'), { recursive: true })
    mkdirSync(tufDir, { recursive: true })
    writeFileSync(fakeExec, '')
    const trustedRoot = getTestTrustedRootJson()
    writeFileSync(
      join(tufDir, 'index.js'),
      `export async function getTrustedRoot() { return ${JSON.stringify(trustedRoot)} }\n`,
    )
    const material = await loadProductionTrustMaterial({
      env: {},
      allowTufFetch: true,
      execPath: fakeExec,
    })
    assert.equal(material.__normalized, true)
    assert.ok(material.trustedRoots.length > 0)

    await assert.rejects(
      () => loadProductionTrustMaterial({ env: {}, allowTufFetch: false, execPath: fakeExec }),
      /missing-trust-root/,
    )
    await assert.rejects(
      () => loadProductionTrustMaterial({ env: {}, allowTufFetch: true, execPath: join(root, 'absent', 'prefix', 'bin', 'node') }),
      /missing-trust-root/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SECURITY-AUDIT: Sigstore DSSE rejects multi-signature splice, hashedrekord, and intoto without payloadHash', () => {
  const pkg = { ...makePackages()[0], sha }
  const sha512Hex = Buffer.from(pkg.integrity.slice('sha512-'.length), 'base64').toString('hex')
  const trustMaterial = getTestTrustMaterial()
  const opts = {
    expectedRepository: 'https://github.com/CurtisTong/nebis',
    expectedWorkflow: '.github/workflows/release.yml',
    expectedRef: 'refs/tags/v1.2.3',
    trustMaterial,
  }

  // 1. Multi-signature DSSE splice: an expired leaf signs the payload, while a
  //    second unverified signature from a legitimate older Rekor entry is
  //    appended to dsseEnvelope.signatures to smuggle an old verified timestamp.
  const oldTime = new Date(Date.now() - 48 * 3600_000)
  const oldAtt = createSignedAttestation(pkg, {
    commit: sha,
    sha512Hex,
    integratedTimeSec: Math.floor(oldTime.getTime() / 1000),
    notBefore: new Date(oldTime.getTime() - 3600_000),
    notAfter: new Date(oldTime.getTime() + 3600_000),
  })
  const forgedAtt = createSignedAttestation(pkg, {
    commit: sha,
    sha512Hex,
    integratedTimeSec: Math.floor(Date.now() / 1000),
    notBefore: new Date(oldTime.getTime() - 3600_000),
    notAfter: new Date(oldTime.getTime() + 3600_000),
  })
  // Splice: keep forgedAtt's expired leaf + signature, append oldAtt's signature + oldAtt's tlogEntry.
  const spliced = structuredClone(forgedAtt)
  spliced.bundle.dsseEnvelope.signatures.push(oldAtt.bundle.dsseEnvelope.signatures[0])
  spliced.bundle.verificationMaterial.tlogEntries = oldAtt.bundle.verificationMaterial.tlogEntries
  const spliceRes = verifyProvenanceAttestations(pkg, [spliced], opts)
  assert.equal(spliceRes.verified, false, 'multi-signature DSSE splice must be rejected')
  assert.equal(spliceRes.reason, 'invalid-inclusion-proof')

  // 2. hashedrekord entry in tlog must be rejected for DSSE bundles.
  const validAtt = createSignedAttestation(pkg, { commit: sha, sha512Hex })
  const rekor = getTestRekorLog()
  const dsseSig = validAtt.bundle.dsseEnvelope.signatures[0].sig
  const hashedRekordBody = Buffer.from(JSON.stringify({
    apiVersion: '0.0.1',
    kind: 'hashedrekord',
    spec: { signature: { content: dsseSig } },
  }), 'utf8')
  const hashedAtt = structuredClone(validAtt)
  hashedAtt.bundle.verificationMaterial.tlogEntries[0].canonicalizedBody = hashedRekordBody.toString('base64')
  const hashedRes = verifyProvenanceAttestations(pkg, [hashedAtt], opts)
  assert.equal(hashedRes.verified, false, 'hashedrekord must not satisfy DSSE attestation binding')

  // 3. intoto entry omitting payloadHash.value must be rejected.
  const intotoBody = Buffer.from(JSON.stringify({
    apiVersion: '0.0.2',
    kind: 'intoto',
    spec: { content: { envelope: { signatures: [{ sig: dsseSig }] } } },
  }), 'utf8')
  const intotoAtt = structuredClone(validAtt)
  intotoAtt.bundle.verificationMaterial.tlogEntries[0].canonicalizedBody = intotoBody.toString('base64')
  const intotoRes = verifyProvenanceAttestations(pkg, [intotoAtt], opts)
  assert.equal(intotoRes.verified, false, 'intoto entry without payloadHash must be rejected')
  assert.ok(rekor.logId.length > 0)
})

test('F-02: TrustedRoot accepts Rekor v2 C2SP Ed25519 keyId and still rejects mismatched keyId', async () => {
  const { computeRekorV2LogId, parseTrustedRootJson } = await import('./sigstore-verify.mjs')
  const { generateKeyPairSync } = await import('node:crypto')
  const trustMaterial = getTestTrustMaterial()
  const rekor = getTestRekorLog()
  const ed = generateKeyPairSync('ed25519')
  const edSpki = ed.publicKey.export({ type: 'spki', format: 'der' })
  const baseUrl = 'https://log2025-1.rekor.sigstore.dev'
  const v2LogId = computeRekorV2LogId(ed.publicKey, baseUrl)
  assert.equal(v2LogId?.length, 32)

  const doc = {
    certificateAuthorities: [{
      certChain: {
        certificates: trustMaterial.trustedRoots.map((cert) => ({ rawBytes: cert.raw.toString('base64') })),
      },
    }],
    tlogs: [
      {
        baseUrl: 'https://rekor.sigstore.dev',
        logId: { keyId: rekor.logId.toString('base64') },
        publicKey: { rawBytes: rekor.spkiDer.toString('base64') },
      },
      {
        baseUrl,
        logId: { keyId: v2LogId.toString('base64') },
        publicKey: { rawBytes: edSpki.toString('base64') },
      },
    ],
  }
  const parsed = parseTrustedRootJson(doc)
  assert.equal(parsed.tlogKeys.length, 2)
  assert.equal(parsed.tlogKeys[0].logIdHex, rekor.logId.toString('hex'))
  assert.equal(parsed.tlogKeys[1].logIdHex, v2LogId.toString('hex'))

  const forged = structuredClone(doc)
  forged.tlogs[1].logId.keyId = Buffer.alloc(32, 0xaa).toString('base64')
  assert.throws(() => parseTrustedRootJson(forged), /TrustedRoot tlog keyId does not match/)
})

test('F-02: sharded Rekor virtual entry.logIndex > inclusionProof.logIndex verifies when SET and Merkle proof are both valid', async () => {
  const { sign: cryptoSign } = await import('node:crypto')
  const pkg = { ...makePackages()[0], sha }
  const sha512Hex = Buffer.from(pkg.integrity.slice('sha512-'.length), 'base64').toString('hex')
  const trustMaterial = getTestTrustMaterial()
  const rekor = getTestRekorLog()
  const att = createSignedAttestation(pkg, { commit: sha, sha512Hex })
  const entry = att.bundle.verificationMaterial.tlogEntries[0]
  // Simulate Rekor shard rotation: virtual global logIndex is offset by prior shard sizes,
  // while inclusionProof.logIndex stays at the shard-local Merkle index.
  const virtualIndex = Number(entry.inclusionProof.logIndex) + 4_000_000_000
  entry.logIndex = String(virtualIndex)
  const setPayload = Buffer.from(JSON.stringify({
    body: entry.canonicalizedBody,
    integratedTime: Number(entry.integratedTime),
    logID: rekor.logId.toString('hex'),
    logIndex: virtualIndex,
  }), 'utf8')
  entry.inclusionPromise.signedEntryTimestamp = cryptoSign('sha256', setPayload, rekor.keys.privateKey).toString('base64')

  const ok = verifyProvenanceAttestations(pkg, [att], {
    expectedRepository: 'https://github.com/CurtisTong/nebis',
    expectedWorkflow: '.github/workflows/release.yml',
    expectedRef: 'refs/tags/v1.2.3',
    trustMaterial,
  })
  assert.equal(ok.verified, true, JSON.stringify(ok))
  assert.equal(ok.tlogVerified, true)

  // Tampering entry.logIndex without a matching SET signature still fails closed.
  const tampered = structuredClone(att)
  tampered.bundle.verificationMaterial.tlogEntries[0].logIndex = String(virtualIndex + 1)
  const bad = verifyProvenanceAttestations(pkg, [tampered], {
    expectedRepository: 'https://github.com/CurtisTong/nebis',
    expectedWorkflow: '.github/workflows/release.yml',
    expectedRef: 'refs/tags/v1.2.3',
    trustMaterial,
  })
  assert.equal(bad.verified, false)
  assert.equal(bad.reason, 'invalid-inclusion-proof')
})

test('provenance 端点传播延迟（HTTP 404）时在共享期限内轮询重试，永久 404 超时报错', async () => {
  const { io, attestations, logs } = fixture()
  io.provenance = (pkg) => {
    if (pkg.name === '@nebis/cli' && io.now() < 30_000) return absent()
    if (pkg.name === '@nebis/provider-gbrain' && io.now() < 45_000) return absent()
  }
  const manifest = await release('verify', io)
  assert.equal(io.now(), 45_000)
  assert.equal(manifest.packages['@nebis/cli'].provenance.verified, true)
  assert.equal(manifest.packages['@nebis/provider-gbrain'].provenance.verified, true)
  // 已成功的包不重复查询 provenance
  assert.equal(attestations.filter((item) => item.name === '@nebis/skill').length, 1)
  assert.equal(attestations.filter((item) => item.name === '@nebis/cli').length, 3)
  assert.equal(attestations.filter((item) => item.name === '@nebis/provider-gbrain').length, 4)
  assert.ok(logs.some((line) => line.includes('@nebis/cli@1.2.3 等待传播，provenance HTTP 404')))

  // 永久 404 仍在 12 分钟共享截止时间内失败并指明阶段
  const stuck = fixture()
  stuck.io.provenance = (pkg) => {
    if (pkg.name === '@nebis/cli') return absent()
  }
  await assert.rejects(release('verify', stuck.io), /12 分钟.*@nebis\/cli@1\.2\.3 provenance HTTP 404/)
  assert.equal(stuck.io.now(), 720_000)

  // 历史已发布独立版本包即使 provenance 404 也不阻塞重试
  const oldSha = 'b'.repeat(40)
  const dshIntegrity = `sha512-${createHash('sha512').update('@nebis/dsh@0.7.0').digest('base64')}`
  const hist = fixture({ versions: { dsh: '0.7.0' } })
  hist.io.reply = (name, stage, doc) => {
    if (name === '@nebis/dsh' && stage === 'doc') {
      doc.gitHead = oldSha
      doc.dist.integrity = dshIntegrity
      return Response.json(doc)
    }
  }
  hist.io.provenance = (pkg) => {
    if (pkg.name === '@nebis/dsh') return absent()
  }
  const histManifest = await release('verify', hist.io)
  assert.equal(hist.io.now(), 0)
  assert.equal(histManifest.packages['@nebis/dsh'].status, 'skipped-historical')
  assert.equal(histManifest.packages['@nebis/dsh'].provenance.present, false)
})
