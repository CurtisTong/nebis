#!/usr/bin/env node
/**
 * Monorepo version lockstep checker & synchronizer.
 *
 * Enforces that root package.json, all workspace packages under packages/*,
 * @nebis/nebis -> @nebis/cli exact dependency pin, and package-lock.json stay
 * on a single unified SemVer version.
 *
 * Usage:
 *   node scripts/sync-versions.mjs --check [--json]
 *   node scripts/sync-versions.mjs --set <X.Y.Z[-prerelease]> [--json]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

export function inspectMonorepoVersions(rootDir) {
  const rootPkgPath = path.join(rootDir, 'package.json')
  const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
  const expected = String(rootPkg.version || '')
  const issues = []

  if (!SEMVER_RE.test(expected)) {
    issues.push(`package.json: invalid semver "${expected}"`)
  }

  const packagesDir = path.join(rootDir, 'packages')
  const dirs = fs.readdirSync(packagesDir)
    .filter((d) => fs.existsSync(path.join(packagesDir, d, 'package.json')))
    .sort()

  const packages = {}
  for (const dir of dirs) {
    const file = path.join(packagesDir, dir, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
    packages[pkg.name] = pkg.version
    if (!SEMVER_RE.test(String(pkg.version || ''))) {
      issues.push(`packages/${dir}/package.json: invalid semver "${pkg.version}"`)
    } else if (pkg.version !== expected) {
      issues.push(`packages/${dir}/package.json (${pkg.name}): version ${pkg.version} !== root ${expected}`)
    }
    if (dir === 'nebis') {
      const pin = pkg.dependencies?.['@nebis/cli']
      if (pin !== expected) {
        issues.push(`packages/nebis/package.json: dependencies["@nebis/cli"] is ${JSON.stringify(pin)}, expected ${JSON.stringify(expected)}`)
      }
    }
  }

  const lockPath = path.join(rootDir, 'package-lock.json')
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    if (lock.version !== expected) {
      issues.push(`package-lock.json: top-level version ${lock.version} !== ${expected}`)
    }
    if (lock.packages?.['']?.version !== expected) {
      issues.push(`package-lock.json: packages[""].version ${lock.packages?.['']?.version} !== ${expected}`)
    }
    for (const dir of dirs) {
      const key = `packages/${dir}`
      const entry = lock.packages?.[key]
      if (!entry) {
        issues.push(`package-lock.json: missing workspace entry "${key}"`)
        continue
      }
      if (entry.version !== expected) {
        issues.push(`package-lock.json: packages["${key}"].version ${entry.version} !== ${expected}`)
      }
      if (dir === 'nebis' && entry.dependencies?.['@nebis/cli'] !== expected) {
        issues.push(`package-lock.json: packages["packages/nebis"].dependencies["@nebis/cli"] ${JSON.stringify(entry.dependencies?.['@nebis/cli'])} !== ${JSON.stringify(expected)}`)
      }
    }
  }

  return { ok: issues.length === 0, version: expected, packages, issues }
}

export function syncMonorepoVersions(rootDir, targetVersion) {
  if (!SEMVER_RE.test(String(targetVersion || ''))) {
    throw new Error(`Invalid SemVer version: ${targetVersion}`)
  }
  const updated = []
  const writeJson = (filePath, obj) => {
    fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8')
    updated.push(path.relative(rootDir, filePath).replaceAll('\\', '/'))
  }

  const rootPkgPath = path.join(rootDir, 'package.json')
  const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
  if (rootPkg.version !== targetVersion) {
    rootPkg.version = targetVersion
    writeJson(rootPkgPath, rootPkg)
  }

  const packagesDir = path.join(rootDir, 'packages')
  const dirs = fs.readdirSync(packagesDir)
    .filter((d) => fs.existsSync(path.join(packagesDir, d, 'package.json')))
    .sort()

  for (const dir of dirs) {
    const file = path.join(packagesDir, dir, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
    let dirty = false
    if (pkg.version !== targetVersion) {
      pkg.version = targetVersion
      dirty = true
    }
    if (dir === 'nebis' && pkg.dependencies?.['@nebis/cli'] !== targetVersion) {
      pkg.dependencies = { ...(pkg.dependencies ?? {}), '@nebis/cli': targetVersion }
      dirty = true
    }
    if (dirty) writeJson(file, pkg)
  }

  const lockPath = path.join(rootDir, 'package-lock.json')
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    let dirty = false
    if (lock.version !== targetVersion) {
      lock.version = targetVersion
      dirty = true
    }
    if (lock.packages?.[''] && lock.packages[''].version !== targetVersion) {
      lock.packages[''].version = targetVersion
      dirty = true
    }
    for (const dir of dirs) {
      const entry = lock.packages?.[`packages/${dir}`]
      if (!entry) continue
      if (entry.version !== targetVersion) {
        entry.version = targetVersion
        dirty = true
      }
      if (dir === 'nebis' && entry.dependencies?.['@nebis/cli'] !== targetVersion) {
        entry.dependencies = { ...(entry.dependencies ?? {}), '@nebis/cli': targetVersion }
        dirty = true
      }
    }
    if (dirty) writeJson(lockPath, lock)
  }

  return { version: targetVersion, updated, check: inspectMonorepoVersions(rootDir) }
}

if (process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}` || (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2)
  const asJson = args.includes('--json')
  const setIdx = args.indexOf('--set')
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

  try {
    if (setIdx >= 0) {
      const nextVer = args[setIdx + 1]
      const res = syncMonorepoVersions(rootDir, nextVer)
      if (asJson) console.log(JSON.stringify(res, null, 2))
      else console.log(`Synced monorepo to ${res.version} (${res.updated.length} file(s) updated)`)
      if (!res.check.ok) {
        if (!asJson) console.error(res.check.issues.join('\n'))
        process.exitCode = 1
      }
    } else {
      const res = inspectMonorepoVersions(rootDir)
      if (asJson) console.log(JSON.stringify(res, null, 2))
      else if (res.ok) console.log(`Monorepo version lockstep OK: ${res.version} (${Object.keys(res.packages).length} packages)`)
      else console.error(`Monorepo version drift detected:\n- ${res.issues.join('\n- ')}`)
      if (!res.ok) process.exitCode = 1
    }
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
  }
}
