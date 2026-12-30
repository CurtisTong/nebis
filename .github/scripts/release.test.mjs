import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { release, WORKSPACE_PACKAGES } from './release.mjs'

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
  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name: `pkg:npm/${encodeURIComponent(pkg.name)}@${pkg.version}`, digest: { sha512: sha512Hex } }],
    predicateType: 'https://slsa.dev/provenance/v1',
    predicate: {
      buildDefinition: {
        externalParameters: { workflow: { repository, ref, path: workflow } },
        resolvedDependencies: [{ uri: `git+${repository}@${ref}`, digest: { gitCommit: commit } }],
      },
    },
  }
  return Response.json({
    attestations: [{
      predicateType: 'https://slsa.dev/provenance/v1',
      bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString('base64') } },
    }],
  })
}

// 所有外部调用均由替身提供。时钟只在显式等待时向前推进。
function fixture({ versions = {}, filter = null } = {}) {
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
