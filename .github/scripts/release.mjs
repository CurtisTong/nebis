import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const registry = 'https://registry.npmjs.org'
const interval = 15_000
const budget = 12 * 60_000
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

async function localPackages({ run, readManifest = readJson }) {
  const sha = (await run('git', ['rev-parse', 'HEAD'])).trim()
  const packed = JSON.parse(await run('npm', ['pack', '--workspaces', '--offline', '--dry-run', '--ignore-scripts', '--json']))
  // npm pack 的顺序不保证依赖在前，cli 必须先于入口和 ledger 发布。
  const packages = ['cli', 'nebis', 'skill', 'dsh', 'opencode', 'registry', 'ledger', 'provider-gbrain'].map((dir) => {
    const name = `@nebis/${dir}`
    const pkg = packed.find((item) => item.name === name)
    if (!pkg?.integrity?.startsWith('sha512-') || !pkg.version) throw new Error(`无法打包 ${name}`)
    return {
      name, version: pkg.version, integrity: pkg.integrity, sha,
      cwd: `packages/${dir}`, id: `${name}@${pkg.version}`,
      url: `${registry}/${encodeURIComponent(name)}/${pkg.version}`,
    }
  })
  if (packed.length !== packages.length || packages.some((p) => p.version !== packages[0].version)) {
    throw new Error('发布包集合或版本不一致')
  }
  const [cli, entry] = packages
  for (const pkg of [entry, packages.find((p) => p.name === '@nebis/ledger')]) {
    const manifest = readManifest(join(pkg.cwd, 'package.json'))
    if (manifest.dependencies?.[cli.name] !== cli.version) {
      throw new Error(`${pkg.name} 必须精确依赖 ${cli.id}`)
    }
  }
  return packages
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
      checkDocument(pkg, await response.json())
      log(`${pkg.id} 已发布，保留现有版本`)
    }))
    return results.filter(Boolean)
  }
  let pending = await missing(packages)
  if (pending.length && pending.length < packages.length) {
    await wait(interval)
    pending = await missing(pending)
  }
  for (const pkg of pending) {
    try {
      // 必须从目录发布，npm 才会把当前提交写入版本文档的 gitHead。
      await run('npm', ['publish', '--access', 'public', '--tag', 'latest', '--provenance'], { cwd: pkg.cwd })
      log(`${pkg.id} npm publish 成功`)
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

async function install(packages, run, remaining) {
  const temp = mkdtempSync(join(tmpdir(), 'nebis-release-'))
  const root = join(temp, 'project')
  const home = join(temp, 'home')
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home }
  const command = (file, args) => run(file, args, { cwd: root, env, timeout: remaining(), killSignal: 'SIGKILL' })
  const [cli, entry] = packages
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
  while (true) {
    installError = await install(packages, run, remaining)
    if (!installError) break
    log(`入口安装等待传播，${installError}`)
    await waitForRetry()
  }
  remaining()
  log(`${packages[1].id} 空缓存单装、${packages[0].id} 版本及初始化核验成功`)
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
  try {
    await release(mode, { get: fetch, run, now: Date.now, wait: sleep, log })
  } catch (error) {
    console.error(`::error::${error.message.replaceAll('%', '%25').replaceAll('\n', '%0A').replaceAll('\r', '%0D')}`)
    process.exitCode = 1
  }
}
