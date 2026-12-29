#!/usr/bin/env node
/**
 * Verify both documented install paths from packed tarballs.
 *
 * - Global path: pack every publishable package, install them globally into an
 *   isolated prefix with an isolated HOME, then run `nebis --version`,
 *   `nebis init`, `nebis setup --write` and `nebis demo`.
 * - npx path: install the same tarballs into an isolated project and invoke the
 *   `@nebis/nebis` entry with an explicit `adapters --apply --command ... --write`.
 * - README drift: the zh-CN and en install sections must name the same commands.
 *
 * No network is used: packing and installing run with npm offline mode.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-install-')))
const packDir = path.join(temp, 'pack')
const cacheDir = path.join(temp, 'npm-cache')
const npxHookCommand = 'npx -y @nebis/cli hook --tool claude-code'

function baseEnv(home, extra = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    npm_config_offline: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    npm_config_cache: cacheDir,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    ...extra,
  }
  for (const key of Object.keys(env)) {
    if (/^NEBIS_/.test(key) || key === 'DSH_PROFILE_DIR' || key === 'REMOTE_PROVIDER' || key === 'NODE_OPTIONS') delete env[key]
  }
  return env
}

function run(file, args, { cwd, env, allowFailure = false } = {}) {
  const result = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout: 180000 })
  if (result.error) throw result.error
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`${path.basename(file)} ${args.join(' ')} failed (${result.status})\n${result.stdout ?? ''}\n${result.stderr ?? ''}`)
  }
  return result
}

function makeProject(dir) {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'install-check', private: true }, null, 2))
}

function hookCommands(settingsFile) {
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  const commands = []
  for (const entries of Object.values(settings.hooks ?? {})) {
    for (const entry of entries ?? []) {
      for (const hook of entry.hooks ?? []) if (typeof hook.command === 'string') commands.push(hook.command)
    }
  }
  return commands
}

function verifyDocs() {
  const zh = fs.readFileSync(path.join(ROOT, 'README.zh-CN.md'), 'utf8')
  const en = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
  const shared = [
    'npm i -g @nebis/cli',
    'npx @nebis/nebis init',
    `npx @nebis/nebis adapters --apply --tool claude-code --scope project --command "${npxHookCommand}" --write`,
  ]
  for (const command of shared) {
    assert.ok(zh.includes(command), `README.zh-CN.md is missing: ${command}`)
    assert.ok(en.includes(command), `README.md is missing: ${command}`)
  }
  for (const [name, text, locale] of [['README.md', en, 'en'], ['README.zh-CN.md', zh, 'zh']]) {
    assert.ok(text.includes(`npx @nebis/nebis demo --locale ${locale}`), `${name} is missing the npx demo command`)
    assert.ok(text.includes('--version'), `${name} is missing the --version check`)
  }
  for (const name of ['README.md', 'README.zh-CN.md']) {
    const text = fs.readFileSync(path.join(ROOT, 'packages/nebis', name), 'utf8')
    assert.ok(text.includes(`--command "${npxHookCommand}" --write`), `packages/nebis/${name} is missing the explicit npx hook command`)
    assert.doesNotMatch(text, /Equivalent to|等价于/, `packages/nebis/${name} must not call npx equivalent to a global install`)
  }
  assert.ok(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8').includes('scripts/verify-install.mjs'))
}

function main() {
  fs.mkdirSync(packDir, { recursive: true })
  fs.mkdirSync(cacheDir, { recursive: true })
  const packEnv = baseEnv(path.join(temp, 'pack-home'), { npm_config_pack_destination: packDir })

  const packageDirs = fs.readdirSync(path.join(ROOT, 'packages'))
    .filter((dir) => {
      const manifest = path.join(ROOT, 'packages', dir, 'package.json')
      return fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, 'utf8')).private !== true
    })
    .map((dir) => `./${path.join('packages', dir)}`)
  assert.ok(packageDirs.length > 0, 'no publishable package found')
  const distRequiredByPkg = new Map()
  for (const rel of packageDirs) {
    const dir = path.join(ROOT, rel)
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    const files = Array.isArray(manifest.files) ? manifest.files : []
    const requiresDist = files.some((entry) => entry === 'dist' || entry === 'dist/')
    distRequiredByPkg.set(manifest.name, requiresDist)
    if (requiresDist) {
      const distDir = path.join(dir, 'dist')
      if (!fs.existsSync(distDir) || !fs.readdirSync(distDir).some((entry) => entry.endsWith('.js'))) {
        throw new Error(`${manifest.name} 的 files 包含 dist/，但 ${rel}/dist 缺失或为空；请先运行 npm run build`)
      }
    }
  }
  const packed = run(npm, ['pack', '--json', ...packageDirs], { cwd: ROOT, env: packEnv })
  if (packed.stderr && !/notice/i.test(packed.stderr)) process.stderr.write(packed.stderr)
  const packReports = JSON.parse(packed.stdout)
  assert.equal(packReports.length, packageDirs.length, 'every publishable package should produce one tarball report')
  for (const report of packReports) {
    const filePaths = (report.files ?? []).map((item) => item.path)
    assert.ok(!filePaths.some((filePath) => filePath.endsWith('.tsbuildinfo')), `${report.name} tarball must not contain .tsbuildinfo`)
    if (distRequiredByPkg.get(report.name)) {
      assert.ok(filePaths.some((filePath) => filePath.startsWith('dist/') && filePath.endsWith('.js')), `${report.name} tarball must include dist/*.js`)
    }
  }
  const tarballs = fs.readdirSync(packDir).filter((file) => file.endsWith('.tgz')).map((file) => path.join(packDir, file))
  assert.equal(tarballs.length, packageDirs.length, 'every publishable package should produce one tarball')
  const cliVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'packages/cli/package.json'), 'utf8')).version

  // 1. Global install path: `npm i -g @nebis/cli` -> `nebis ...`.
  const globalPrefix = path.join(temp, 'global')
  const globalHome = path.join(temp, 'global-home')
  const globalProject = path.join(temp, 'global-project')
  fs.mkdirSync(globalPrefix)
  fs.mkdirSync(globalHome)
  makeProject(globalProject)
  const installEnv = baseEnv(globalHome)
  run(npm, ['install', '-g', '--prefix', globalPrefix, '--no-audit', '--no-fund', ...tarballs], { cwd: globalPrefix, env: installEnv })
  const globalBin = process.platform === 'win32' ? globalPrefix : path.join(globalPrefix, 'bin')
  const nodeBin = path.dirname(process.execPath)
  const globalEnv = baseEnv(globalHome, {
    PATH: [globalBin, nodeBin, process.env.PATH ?? ''].join(path.delimiter),
  })
  const version = run('nebis', ['--version'], { cwd: globalProject, env: globalEnv }).stdout.trim()
  assert.equal(version, cliVersion, 'global nebis --version should match packages/cli')
  const init = JSON.parse(run('nebis', ['init', '--json'], { cwd: globalProject, env: globalEnv }).stdout)
  assert.equal(init.scope, 'project')
  assert.ok(fs.existsSync(path.join(globalProject, '.nebis')), 'nebis init should create the project store')
  const settingsFile = path.join(globalProject, '.claude/settings.json')
  const preview = JSON.parse(run('nebis', ['setup', '--tool', 'claude-code', '--scope', 'project', '--json'], { cwd: globalProject, env: globalEnv }).stdout)
  assert.equal(preview.write, false)
  assert.equal(preview.wiring.applied, false)
  assert.ok(!fs.existsSync(settingsFile), 'setup preview must not write host configuration')
  const applied = JSON.parse(run('nebis', ['setup', '--tool', 'claude-code', '--scope', 'project', '--write', '--json'], { cwd: globalProject, env: globalEnv }).stdout)
  assert.equal(applied.write, true)
  assert.equal(applied.wiring.applied, true)
  const installedHooks = hookCommands(settingsFile)
  assert.ok(installedHooks.some((command) => command.includes('hook --tool claude-code')), 'setup --write should install a Claude Code hook')
  assert.ok(installedHooks.every((command) => !command.startsWith('npx ')), 'global setup should pin the installed CLI path')
  const demo = JSON.parse(run('nebis', ['demo', '--locale', 'en', '--json'], { cwd: globalProject, env: globalEnv }).stdout)
  assert.equal(demo.format, 'nebis.demo')
  assert.equal(demo.cleaned, true)
  assert.ok(Array.isArray(demo.steps) && demo.steps.length > 0, 'demo should report its steps')

  // 1b. Smoke-test the other packaged bins (nebis-ui, nebis-registry, nebis-mcp, nebis-provider-gbrain).
  const uiHelp = run('nebis-ui', ['--help'], { cwd: globalProject, env: globalEnv }).stdout
  assert.match(uiHelp, /Usage:\s*nebis-ui/, 'nebis-ui --help should print usage')
  const registryVer = run('nebis-registry', ['--version'], { cwd: globalProject, env: globalEnv }).stdout.trim()
  assert.match(registryVer, /^\d+\.\d+\.\d+/, 'nebis-registry --version should return semver')
  const mcpInit = spawnSync(
    'nebis-mcp',
    ['--scope', 'project'],
    {
      cwd: globalProject,
      env: globalEnv,
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-install', version: '1.0' } } }) + '\n',
      encoding: 'utf8',
      timeout: 15_000,
    },
  )
  assert.equal(mcpInit.status, 0, `nebis-mcp smoke failed: ${mcpInit.stderr}`)
  const mcpReply = JSON.parse(mcpInit.stdout.trim().split('\n')[0])
  assert.equal(mcpReply.id, 1, 'nebis-mcp initialize should reply with matching id')
  const gbrainDetect = spawnSync(
    'nebis-provider-gbrain',
    [],
    {
      cwd: globalProject,
      env: globalEnv,
      input: JSON.stringify({ action: 'detect', cwd: globalProject }) + '\n',
      encoding: 'utf8',
      timeout: 15_000,
    },
  )
  assert.equal(gbrainDetect.status, 0, `nebis-provider-gbrain smoke failed: ${gbrainDetect.stderr}`)
  const gbrainReply = JSON.parse(gbrainDetect.stdout.trim().split('\n')[0])
  assert.equal(typeof gbrainReply.ok, 'boolean', 'nebis-provider-gbrain detect should return JSON reply')

  // 2. npx path: `npx @nebis/nebis ...` with an explicit hook command.
  const npxProject = path.join(temp, 'npx-project')
  const npxHome = path.join(temp, 'npx-home')
  fs.mkdirSync(npxProject)
  fs.mkdirSync(npxHome)
  makeProject(npxProject)
  const npxEnv = baseEnv(npxHome)
  run(npm, ['install', '--no-audit', '--no-fund', ...tarballs], { cwd: npxProject, env: npxEnv })
  const entry = path.join(npxProject, 'node_modules/@nebis/nebis/bin/nebis.mjs')
  const npxVersion = run(process.execPath, [entry, '--version'], { cwd: npxProject, env: npxEnv }).stdout.trim()
  assert.equal(npxVersion, cliVersion, 'npx entry --version should match packages/cli')
  const npxInit = JSON.parse(run(process.execPath, [entry, 'init', '--json'], { cwd: npxProject, env: npxEnv }).stdout)
  assert.equal(npxInit.scope, 'project')
  const npxPreview = JSON.parse(run(process.execPath, [entry, 'adapters', '--apply', '--tool', 'claude-code', '--scope', 'project', '--command', npxHookCommand, '--json'], { cwd: npxProject, env: npxEnv }).stdout)
  assert.equal(npxPreview.dryRun, true)
  assert.ok(!fs.existsSync(path.join(npxProject, '.claude/settings.json')), 'adapters preview must not write host configuration')
  const npxApplied = JSON.parse(run(process.execPath, [entry, 'adapters', '--apply', '--tool', 'claude-code', '--scope', 'project', '--command', npxHookCommand, '--write', '--json'], { cwd: npxProject, env: npxEnv }).stdout)
  assert.equal(npxApplied.dryRun, false)
  assert.equal(npxApplied.plans[0].applied, true)
  assert.equal(npxApplied.plans[0].command, npxHookCommand)
  assert.deepEqual(hookCommands(path.join(npxProject, '.claude/settings.json')), Array(1).fill(npxHookCommand))

  // 3. Documentation parity: the documented commands are the tested ones.
  verifyDocs()
  process.stdout.write(`install paths verified (${packageDirs.length} packages, CLI ${cliVersion})\n`)
}

let ok = false
try {
  main()
  ok = true
} finally {
  if (ok) fs.rmSync(temp, { recursive: true, force: true })
  else process.stderr.write(`install verification failed; scratch kept at ${temp}\n`)
}
