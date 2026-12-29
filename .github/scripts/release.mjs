import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const registry = 'https://registry.npmjs.org'
const interval = 15_000
const budget = 12 * 60_000
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

// RFC-0002 V1: 7 workspace packages. Core pair (cli + nebis) stays lockstep;
// peripheral packages version independently via SemVer.
export const WORKSPACE_PACKAGES = ['cli', 'nebis', 'skill', 'dsh', 'opencode', 'registry', 'provider-gbrain']
export const CORE_LOCKSTEP = ['cli', 'nebis']

/**
 * N-014: Build a deterministic release compatibility manifest across all 7
 * workspace packages and the three stable integration contracts.
 */
export function buildReleaseManifest({ rootDir = process.cwd(), gitSha = null, readManifest = readJson } = {}) {
  const packages = {}
  let kernel = null
  let entryDep = null
  for (const dir of WORKSPACE_PACKAGES) {
    const manifest = readManifest(join(rootDir, 'packages', dir, 'package.json'))
    packages[manifest.name] = manifest.version
    if (dir === 'cli') kernel = manifest.version
    if (dir === 'nebis') entryDep = manifest.dependencies?.['@nebis/cli'] ?? null
  }
  if (!kernel || packages['@nebis/nebis'] !== kernel || entryDep !== kernel) {
    throw new Error(`核心绑定组版本不一致: @nebis/cli=${kernel}, @nebis/nebis=${packages['@nebis/nebis']}, dep=${entryDep}`)
  }
  return {
    schema: 1,
    release: kernel,
    kernel,
    ...(gitSha ? { gitSha } : {}),
    node: '>=20',
    contracts: {
      team: 'nebis-team/v1',
      mcp: 'nebis-mcp/v1',
      data: 'nebis-data/v1',
    },
    packages,
  }
}

function parseFilter(filter) {
  if (!filter) return null
  const raw = Array.isArray(filter)
    ? filter
    : String(filter).split(',').map((item) => item.trim()).filter(Boolean)
  if (!raw.length) return null
  const dirs = new Set()
  for (const item of raw) {
    const dir = item.startsWith('@nebis/') ? item.slice(7) : item
    if (!WORKSPACE_PACKAGES.includes(dir)) throw new Error(`未知发布包: ${item}`)
    dirs.add(dir)
  }
  // 核心绑定组：cli 与 nebis 必须联动发布。
  if (dirs.has('cli') || dirs.has('nebis')) {
    dirs.add('cli')
    dirs.add('nebis')
  }
  return dirs
}

async function localPackages({ run, readManifest = readJson, filter = null }) {
  const sha = (await run('git', ['rev-parse', 'HEAD'])).trim()
  // RFC-0004 §4.2: verify dist/ artifacts exist and are non-empty BEFORE npm pack.
  const manifests = new Map()
  for (const dir of WORKSPACE_PACKAGES) {
    const name = `@nebis/${dir}`
    const manifest = readManifest(join('packages', dir, 'package.json'))
    manifests.set(dir, manifest)
    const files = Array.isArray(manifest.files) ? manifest.files : []
    if (files.some((entry) => entry === 'dist' || entry === 'dist/')) {
      const distDir = join('packages', dir, 'dist')
      if (!existsSync(distDir) || !readdirSync(distDir).some((entry) => entry.endsWith('.js'))) {
        throw new Error(`${name} 的 files 包含 dist/，但 packages/${dir}/dist 缺失或为空；请先运行 npm run build`)
      }
    }
  }
  const packed = JSON.parse(await run('npm', ['pack', '--workspaces', '--offline', '--dry-run', '--ignore-scripts', '--json']))
  // npm pack 的顺序不保证依赖在前，cli 必须先于入口包发布。
  const all = WORKSPACE_PACKAGES.map((dir) => {
    const name = `@nebis/${dir}`
    const pkg = packed.find((item) => item.name === name)
    if (!pkg?.integrity?.startsWith('sha512-') || !pkg.version) throw new Error(`无法打包 ${name}`)
    return {
      dir, name, version: pkg.version, integrity: pkg.integrity, sha,
      cwd: `packages/${dir}`, id: `${name}@${pkg.version}`,
      url: `${registry}/${encodeURIComponent(name)}/${pkg.version}`,
    }
  })
  if (packed.length !== all.length) {
    throw new Error('发布包集合不一致')
  }
  // 核心绑定组校验：@nebis/nebis 必须与 @nebis/cli 同版本且精确锁定依赖。
  const cli = all.find((p) => p.dir === 'cli')
  const entry = all.find((p) => p.dir === 'nebis')
  if (entry.version !== cli.version) {
    throw new Error(`核心绑定组版本不一致: ${cli.id} 与 ${entry.id}`)
  }
  const entryManifest = readManifest(join(entry.cwd, 'package.json'))
  if (entryManifest.dependencies?.[cli.name] !== cli.version) {
    throw new Error(`${entry.name} 必须精确依赖 ${cli.id}`)
  }
  const cliVersion = cli.version
  const selected = parseFilter(filter)
  const list = selected ? all.filter((pkg) => selected.has(pkg.dir)) : all
  return list.map((pkg) => ({ ...pkg, cliVersion, explicit: Boolean(selected) }))
}

function isHistoricalIndependent(pkg, doc, { cliVersion, explicit }) {
  if (explicit || CORE_LOCKSTEP.includes(pkg.dir) || pkg.version === cliVersion) return false
  if (doc.name !== pkg.name || doc.version !== pkg.version) return false
  if (!doc.dist?.tarball?.startsWith(`${registry}/`)) return false
  if (!doc.dist?.integrity?.startsWith('sha512-')) return false
  return typeof doc.gitHead === 'string' && /^[0-9a-f]{40}$/i.test(doc.gitHead) && doc.gitHead !== pkg.sha
}

function checkDocument(pkg, doc) {
  if (doc.name !== pkg.name || doc.version !== pkg.version) throw new Error(`${pkg.id} 版本文档不匹配`)
  if (doc.gitHead !== pkg.sha) throw new Error(`${pkg.id} gitHead 不匹配，期望 ${pkg.sha}，实际 ${doc.gitHead}`)
  if (doc.dist?.integrity !== pkg.integrity) throw new Error(`${pkg.id} dist.integrity 与本地打包摘要不一致`)
  if (!doc.dist.tarball?.startsWith(`${registry}/`)) throw new Error(`${pkg.id} dist.tarball 地址无效`)
  return doc.dist.tarball
}

function npmError(error) {
  return error.stderr?.split('\n').filter((line) => /^npm (error|ERR!)/.test(line)).slice(0, 3).join(' ') || error.message
}

async function publish(packages, io) {
  const { run, get, wait, log } = io
  const conflicts = new Map()
  let conflictChecks
  // 直接查公网版本文档，避开 npm view 的工作区解析。只在确认 404 后尝试发布。
  async function missing(list) {
    const results = await Promise.all(list.map(async (pkg) => {
      const response = await get(pkg.url, { signal: AbortSignal.timeout(20_000), redirect: 'error' })
      if (response.status === 404) return pkg
      if (!response.ok) throw new Error(`${pkg.id} 发布前查询失败 HTTP ${response.status}`)
      const doc = await response.json()
      if (isHistoricalIndependent(pkg, doc, pkg)) {
        log(`${pkg.id} 为历史已发布独立版本（gitHead ${doc.gitHead}），跳过不覆盖`)
        return
      }
      checkDocument(pkg, doc)
      log(`${pkg.id} 已发布，保留现有版本`)
    }))
    return results.filter(Boolean)
  }
  let pending = await missing(packages)
  if (pending.length && pending.length < packages.length) {
    await wait(interval)
    pending = await missing(pending)
  }
  async function publishOne(pkg) {
    // A prerelease must not take the `latest` dist-tag away from the stable line.
    const distTag = /^\d+\.\d+\.\d+-/.test(String(pkg.version ?? '')) ? 'next' : 'latest'
    const args = ['publish', '--access', 'public', '--tag', distTag, '--provenance']
    try {
      // 必须从目录发布，npm 才会把当前提交写入版本文档的 gitHead。
      await run('npm', args, { cwd: pkg.cwd })
      return 'oidc'
    } catch (error) {
      const detail = npmError(error)
      const token = process.env.NPM_PUBLISH_TOKEN
      // 新包在 npm 上尚不存在，无法提前配置 Trusted Publisher，OIDC 必然
      // ENEEDAUTH；仅在确认包本身从未发布过时用工作流传入的一次性 token 兜底，
      // 不改默认 OIDC 路径，也不掩盖已有包的权限问题。
      if (!token || !/\bENEEDAUTH\b|need auth|404 Not Found - PUT/i.test(detail)) throw error
      const lookup = await get(`${registry}/${encodeURIComponent(pkg.name)}`, {
        signal: AbortSignal.timeout(20_000), redirect: 'error',
      })
      if (lookup.status !== 404) throw error
      const authDir = mkdtempSync(join(tmpdir(), 'nebis-npm-auth-'))
      const authFile = join(authDir, '.npmrc')
      try {
        writeFileSync(authFile, `//registry.npmjs.org/:_authToken=${token}\n`, { mode: 0o600 })
        await run('npm', args, { cwd: pkg.cwd, env: { ...process.env, npm_config_userconfig: authFile } })
        return 'token'
      } finally {
        rmSync(authDir, { recursive: true, force: true })
      }
    }
  }
  for (const pkg of pending) {
    try {
      const via = await publishOne(pkg)
      log(`${pkg.id} npm publish 成功${via === 'token' ? '（首次发布 token）' : ''}`)
    } catch (error) {
      const detail = npmError(error)
      if (!/\bEPUBLISHCONFLICT\b|cannot publish over the previously published versions?\b/i.test(detail)) {
        throw new Error(`${pkg.id} npm publish 失败，未进入传播等待。${detail}`)
      }
      // 首次冲突启动共享时限。确认同源同内容之前，不能继续发布依赖它的包。
      conflictChecks ??= registryChecks(io, conflicts, '发布冲突回读')
      conflicts.set(pkg, '等待版本文档')
      log(`${pkg.id} npm 报告版本冲突，回读版本文档`)
      while (true) {
        const doc = await conflictChecks.read(pkg, pkg.url, '版本文档')
        if (doc) {
          checkDocument(pkg, doc)
          conflictChecks.remaining()
          conflicts.delete(pkg)
          log(`${pkg.id} 冲突版本来源与摘要一致`)
          break
        }
        log(`${pkg.id} 冲突版本等待传播，${conflicts.get(pkg)}`)
        await conflictChecks.waitForRetry()
      }
    }
  }
}

async function install(cli, entry, run, remaining) {
  const temp = mkdtempSync(join(tmpdir(), 'nebis-release-'))
  const root = join(temp, 'project')
  const home = join(temp, 'home')
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home }
  const command = (file, args) => run(file, args, { cwd: root, env, timeout: remaining(), killSignal: 'SIGKILL' })
  try {
    mkdirSync(root)
    mkdirSync(home)
    writeFileSync(join(root, 'package.json'), '{"private":true}')
    try {
      await command('npm', ['install', entry.id, '--registry', registry, '--cache', join(root, 'cache'),
        '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0'])
    } catch (error) {
      const detail = npmError(error)
      // 版本文档可见时，npm install 读取的包索引仍可能滞后。
      const retry = /\bFETCH_ERROR\b/.test(detail)
        ? /\b(timeout|timed out|ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT)\b/i.test(detail)
        : /\b(E404|E408|ETARGET|E429|E5\d\d|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/.test(detail)
      if (retry) return detail
      throw new Error(`${entry.id} 安装失败。${detail}`)
    }
    const lock = readJson(join(root, 'package-lock.json'))
    for (const pkg of [entry, cli]) {
      const key = `node_modules/${pkg.name}`
      const manifest = readJson(join(root, key, 'package.json'))
      if (manifest.name !== pkg.name || manifest.version !== pkg.version || lock.packages[key]?.integrity !== pkg.integrity) {
        throw new Error(`${pkg.id} 安装版本或内容不匹配`)
      }
    }
    const bin = join(root, 'node_modules/.bin/nebis')
    const version = (await command(bin, ['--version'])).trim()
    if (version !== cli.version) throw new Error(`nebis --version 应为 ${cli.version}，实际 ${version}`)
    // 两个包都声明了同名 bin，显式执行入口包以覆盖它的代理逻辑。
    const init = JSON.parse(await command(process.execPath, [join(root, 'node_modules/@nebis/nebis/bin/nebis.mjs'), 'init', '--json']))
    if (!init.created || !existsSync(join(root, '.nebis'))) throw new Error(`${entry.id} 初始化失败`)
    return null
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function registryChecks({ get, now, wait }, pending, phase, fallback) {
  const deadline = now() + budget
  function remaining() {
    const ms = deadline - now()
    if (ms > 0) return ms
    const details = [...pending].map(([pkg, reason]) => `${pkg.id} ${reason}`)
    throw new Error(`${phase}超过 12 分钟。${details.join(', ') || fallback?.()}`)
  }
  async function waitForRetry() {
    await wait(Math.min(interval, remaining()))
    remaining()
  }
  async function read(pkg, url, stage) {
    const signal = AbortSignal.timeout(Math.min(30_000, remaining()))
    let response
    try {
      response = await get(url, { signal, redirect: 'error' })
      if (response.ok) return await (stage === 'tarball' ? response.arrayBuffer() : response.json())
    } catch (error) {
      pending.set(pkg, `${stage} ${error.message}`)
      return
    }
    const reason = `${stage} HTTP ${response.status}`
    if (response.status < 500 && ![404, 408, 429].includes(response.status)) throw new Error(`${pkg.id} ${reason}`)
    pending.set(pkg, reason)
  }
  return { remaining, waitForRetry, read }
}

async function verify(packages, io) {
  const { run, log } = io
  const pending = new Map(packages.map((pkg) => [pkg, '等待版本文档']))
  let installError = ''
  const { remaining, waitForRetry, read } = registryChecks(io, pending, '核验', () => `入口安装 ${installError}`)
  const urls = new Map()
  while (pending.size) {
    await Promise.all([...pending.keys()].map(async (pkg) => {
      if (!urls.has(pkg)) {
        const doc = await read(pkg, pkg.url, '版本文档')
        if (!doc) return
        if (isHistoricalIndependent(pkg, doc, pkg)) {
          log(`${pkg.id} 为历史已发布独立版本（gitHead ${doc.gitHead}），跳过核验`)
          pending.delete(pkg)
          return
        }
        urls.set(pkg, checkDocument(pkg, doc))
        log(`${pkg.id} 版本文档可见，gitHead ${pkg.sha}`)
      }
      const bytes = await read(pkg, urls.get(pkg), 'tarball')
      if (!bytes) return
      const integrity = `sha512-${createHash('sha512').update(new Uint8Array(bytes)).digest('base64')}`
      if (integrity !== pkg.integrity) throw new Error(`${pkg.id} tarball 内容与本地打包不一致`)
      log(`${pkg.id} tarball 下载及 SHA-512 核验成功`)
      pending.delete(pkg)
    }))
    for (const [pkg, reason] of pending) log(`${pkg.id} 等待传播，${reason}`)
    if (pending.size) await waitForRetry()
  }
  const cli = packages.find((pkg) => pkg.dir === 'cli')
  const entry = packages.find((pkg) => pkg.dir === 'nebis')
  if (cli && entry) {
    while (true) {
      installError = await install(cli, entry, run, remaining)
      if (!installError) break
      log(`入口安装等待传播，${installError}`)
      await waitForRetry()
    }
    remaining()
    log(`${entry.id} 空缓存单装、${cli.id} 版本及初始化核验成功`)
  }
}

export async function release(mode, io) {
  const packages = await localPackages(io)
  for (const pkg of packages) io.log(`${pkg.id} ${pkg.integrity}`)
  if (mode === 'dry-run') return
  if (mode === 'publish') return publish(packages, io)
  if (mode === 'verify') return verify(packages, io)
  throw new Error('未知发布阶段')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2]
  if (mode !== 'dry-run' && process.env.GITHUB_ACTIONS !== 'true') throw new Error('本地只支持 dry-run')
  const exec = promisify(execFile)
  const run = async (file, args, opts) => (await exec(file, args, { maxBuffer: 8 * 1024 * 1024, ...opts })).stdout
  const log = (message) => console.log(new Date().toISOString(), message)
  const filter = process.env.RELEASE_PACKAGES || null
  try {
    await release(mode, { get: fetch, run, now: Date.now, wait: sleep, log, filter })
  } catch (error) {
    console.error(`::error::${error.message.replaceAll('%', '%25').replaceAll('\n', '%0A').replaceAll('\r', '%0D')}`)
    process.exitCode = 1
  }
}
