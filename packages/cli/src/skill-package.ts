/**
 * Whole-skill package integrity.
 *
 * A team skill that reaches a host is the whole `skills/<name>/` directory, not
 * just `SKILL.md`: scripts, references and assets travel with it. The release
 * manifest historically pinned only the main file, so changing a sibling file
 * left the pinned digest intact.
 *
 * The package digest is deterministic over every regular file in the skill
 * directory:
 *
 *   sha256("nebis-skill-package/v1\n" + join(sorted(
 *     sha256(fileBytes).hex + "  " + relativePosixPath + "\n"
 *   )))
 *
 * Directories, symlinks and special files never contribute content: a symlink
 * anywhere in the tree is reported as an integrity problem rather than followed.
 * The encoding is documented in docs/spec-17-skill-package-and-audit-integrity.
 */
import fs from 'node:fs'
import path from 'node:path'

import { sha256Bytes } from './util.js'

export const PACKAGE_DIGEST_PREFIX = 'nebis-skill-package/v1\n'
export const MAX_PACKAGE_FILES = 512
export const MAX_PACKAGE_BYTES = 8 * 1024 * 1024

export interface PackageFileInput {
  path: string
  data: Buffer | string | Uint8Array
}

export interface PackageFileMeta {
  path: string
  bytes: number
  sha256: string
}

interface PackageFileEntry extends PackageFileMeta {
  data: Buffer
}

export interface PackageIssue {
  code: string
  file: string
  detail: string
}

export interface SkillPackageResult {
  ok: boolean
  digest: string | null
  files: PackageFileMeta[]
  totalBytes: number
  issues: PackageIssue[]
}

export interface SkillPackageOptions {
  maxFiles?: number
  maxBytes?: number
}

function errDetail(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code
  }
  return err instanceof Error ? err.message : String(err)
}

export function packageDigestFromFiles(files: readonly PackageFileInput[] = []): string {
  const entries = [...files]
    .map((file) => ({
      path: String(file.path).replace(/\\/g, '/'),
      sha256: sha256Bytes(Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data)),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const text = entries.map((entry) => `${entry.sha256}  ${entry.path}\n`).join('')
  return `sha256:${sha256Bytes(Buffer.from(PACKAGE_DIGEST_PREFIX + text, 'utf8'))}`
}

function issue(code: string, file: string, detail: string): PackageIssue {
  return { code, file, detail }
}

/**
 * Read and hash a skill directory without following symlinks.
 *
 * Returns `{ ok, digest, files, totalBytes, issues }`. On any issue `digest` is
 * null: there is no partial package digest to compare against a manifest.
 */
export function computeSkillPackage(
  root: string,
  { maxFiles = MAX_PACKAGE_FILES, maxBytes = MAX_PACKAGE_BYTES }: SkillPackageOptions = {},
): SkillPackageResult {
  const files: PackageFileEntry[] = []
  const issues: PackageIssue[] = []
  let totalBytes = 0
  let rootStat: fs.Stats
  try {
    rootStat = fs.lstatSync(root)
  } catch (err: unknown) {
    return { ok: false, digest: null, files: [], totalBytes: 0, issues: [issue('package-missing', root, `skill directory cannot be read (${errDetail(err)})`)] }
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, digest: null, files: [], totalBytes: 0, issues: [issue('package-invalid', root, 'skill root must be a real directory, not a symlink or file')] }
  }
  const rootReal = fs.realpathSync(root)
  const walk = (dir: string, rel: string) => {
    let names: string[]
    try {
      names = fs.readdirSync(dir).sort()
    } catch (err: unknown) {
      issues.push(issue('package-unreadable', rel || '.', `directory cannot be read (${errDetail(err)})`))
      return
    }
    for (const name of names) {
      if (name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
        issues.push(issue('package-path-invalid', name, 'unsafe file name in skill package'))
        continue
      }
      const full = path.join(dir, name)
      const relPath = rel ? `${rel}/${name}` : name
      let stat: fs.Stats
      try {
        stat = fs.lstatSync(full)
      } catch (err: unknown) {
        issues.push(issue('package-unreadable', relPath, `entry cannot be read (${errDetail(err)})`))
        continue
      }
      if (stat.isSymbolicLink()) {
        issues.push(issue('package-symlink', relPath, 'symbolic links are not allowed in a skill package'))
        continue
      }
      if (stat.isDirectory()) {
        const real = fs.realpathSync(full)
        if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) {
          issues.push(issue('package-path-escape', relPath, 'directory resolves outside the skill root'))
          continue
        }
        walk(full, relPath)
        continue
      }
      if (!stat.isFile()) {
        issues.push(issue('package-unsupported-type', relPath, 'only regular files and directories are allowed in a skill package'))
        continue
      }
      if (files.length >= maxFiles) {
        issues.push(issue('package-too-many-files', relPath, `skill package exceeds ${maxFiles} files`))
        return
      }
      totalBytes += stat.size
      if (totalBytes > maxBytes) {
        issues.push(issue('package-too-large', relPath, `skill package exceeds ${maxBytes} bytes`))
        return
      }
      let data: Buffer
      try {
        data = fs.readFileSync(full)
      } catch (err: unknown) {
        issues.push(issue('package-unreadable', relPath, `file cannot be read (${errDetail(err)})`))
        continue
      }
      files.push({ path: relPath, data, bytes: data.length, sha256: sha256Bytes(data) })
    }
  }
  walk(root, '')
  if (!files.some((file) => file.path === 'SKILL.md')) {
    issues.push(issue('package-missing-skill-md', 'SKILL.md', 'skill package has no SKILL.md'))
  }
  if (issues.length > 0) {
    return { ok: false, digest: null, files: files.map(({ data: _data, ...meta }) => meta), totalBytes, issues }
  }
  const digest = packageDigestFromFiles(files)
  return {
    ok: true,
    digest,
    files: files.map(({ data: _data, ...meta }) => meta),
    totalBytes,
    issues: [],
  }
}

/** Verify a computed package digest against a manifest pin. */
export function verifySkillPackage(
  root: string,
  expectedDigest: string | null | undefined,
  opts: SkillPackageOptions = {},
) {
  const pkg = computeSkillPackage(root, opts)
  if (!pkg.ok) return { ...pkg, expected: expectedDigest ?? null, matched: false }
  if (typeof expectedDigest === 'string' && expectedDigest !== '') {
    if (pkg.digest !== expectedDigest) {
      return {
        ...pkg,
        expected: expectedDigest,
        matched: false,
        issues: [issue('package-digest-mismatch', 'skills', `package digest ${pkg.digest} does not match manifest ${expectedDigest}`)],
      }
    }
  }
  return { ...pkg, expected: expectedDigest ?? null, matched: true }
}
