/**
 * SPEC-30: offline, deterministic skill dependency graph and heuristic reference scan.
 *
 * The deterministic half is derived from explicit manifests/frontmatter and
 * bundled lock/dependency files. The heuristic half only reports what looks
 * like an execution/network reference and is always tagged `source: heuristic`.
 * No network, no symlink following.
 */
import fs from 'node:fs'
import path from 'node:path'

import { DEFAULT_SECURITY_PRESET, normalizeSecurityPreset } from './policy-presets.js'
import { sha256Bytes } from './util.js'

export const DEP_GRAPH_SCHEMA = 'nebis-dep-graph/v1'
export const DEP_GRAPH_DIGEST_PREFIX = 'nebis-dep-graph/v1\n'

export type DependencyPackageEcosystem = 'npm' | 'pypi'

export interface DependencyPackage {
  ecosystem: DependencyPackageEcosystem
  name: string
  spec: string
  locked: boolean
  integrity?: string
}

export interface ExternalLockEntry {
  name: string
  computedHash: string | null
  version: string | null
}

export interface DeterministicDependencies {
  skills: string[]
  packages: DependencyPackage[]
  mcpServers: string[]
  externalLock: ExternalLockEntry[]
}

export type HeuristicDependencyKind = 'remote-pipe-exec' | 'dynamic-pkg-exec' | 'external-url'

export interface HeuristicDependency {
  kind: HeuristicDependencyKind
  type: HeuristicDependencyKind
  source: 'heuristic'
  file: string
  line: number
  value: string
  detail: string
}

export interface SkillDependencyAnalysis {
  schema: typeof DEP_GRAPH_SCHEMA
  skill?: string
  deterministic: DeterministicDependencies
  heuristic: HeuristicDependency[]
  deterministicCount: number
  heuristicCount: number
  dependencyGraphDigest: string
  /** Alias kept for callers that only need the digest. */
  digest: string
}

export interface AnalyzeSkillDependenciesOptions {
  skillName?: string
}

export interface DependencyClosureNode {
  skill: string
  scope: string
  admission: string
  status?: string
  quarantined?: boolean
  lockStatus?: string
  dependencies?: { deterministic?: { skills?: string[] } }
  [key: string]: unknown
}

export interface DependencyClosureProblem {
  code: string
  file: string
  detail: string
  [key: string]: unknown
}

export interface DependencyClosureResult {
  ok: boolean
  blocking: DependencyClosureProblem[]
  warnings: DependencyClosureProblem[]
  transitiveSkills: string[]
}

export interface VerifyDependencyClosureOptions {
  preset?: string
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function lstatSafe(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file)
  } catch {
    return null
  }
}

function isRegularFile(file: string): boolean {
  const stat = lstatSafe(file)
  return Boolean(stat && stat.isFile() && !stat.isSymbolicLink())
}

function readTextFile(file: string, maxBytes = 1024 * 1024): string | null {
  if (!isRegularFile(file)) return null
  try {
    const bytes = fs.readFileSync(file)
    if (bytes.length > maxBytes) return null
    return bytes.toString('utf8')
  } catch {
    return null
  }
}

function readJsonFile(file: string): unknown | null {
  const text = readTextFile(file)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function parseFrontmatter(text: string): Map<string, string[]> {
  const fields = new Map<string, string[]>()
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) return fields
  const lines = match[1].split(/\r?\n/)
  let currentKey: string | null = null
  for (const line of lines) {
    const top = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(line)
    if (top) {
      currentKey = top[1]
      const raw = (top[2] ?? '').trim()
      if (raw === '') {
        if (!fields.has(currentKey)) fields.set(currentKey, [])
      } else {
        fields.set(currentKey, parseScalarList(raw))
      }
      continue
    }
    if (currentKey) {
      const item = /^\s*-\s*(.*)$/.exec(line)
      if (item) {
        const list = fields.get(currentKey) ?? []
        list.push(...parseScalarList(item[1]))
        fields.set(currentKey, list)
      }
    }
  }
  return fields
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseScalarList(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return splitList(trimmed.slice(1, -1))
  }
  return splitList(trimmed)
}

function splitList(raw: string): string[] {
  const items: string[] = []
  let current = ''
  let quote: string | null = null
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === ',' || ch === '，') {
      if (current.trim()) items.push(stripQuotes(current))
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) items.push(stripQuotes(current))
  return items.map((item) => item.trim()).filter(Boolean)
}

function listValue(value: unknown): string[] {
  if (typeof value === 'string') return parseScalarList(value)
  if (Array.isArray(value)) {
    return value
      .flatMap((item) => {
        if (typeof item === 'string') return parseScalarList(item)
        if (plainObject(item)) {
          if (typeof item.name === 'string') return [item.name]
          if (typeof item.skill === 'string') return [item.skill]
        }
        return []
      })
      .map((item) => item.trim())
      .filter(Boolean)
  }
  if (plainObject(value)) {
    return Object.keys(value).map((key) => key.trim()).filter(Boolean)
  }
  return []
}

function sortedUniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort()
}

function pushPackage(
  packages: Map<string, DependencyPackage>,
  entry: DependencyPackage,
  { overwriteLocked = false }: { overwriteLocked?: boolean } = {},
): void {
  const key = `${entry.ecosystem}:${entry.name}`
  const existing = packages.get(key)
  if (!existing) {
    packages.set(key, entry)
    return
  }
  if (existing.spec === '*' && entry.spec !== '*') existing.spec = entry.spec
  if (entry.locked) {
    if (overwriteLocked || !existing.locked) {
      existing.locked = true
      existing.spec = entry.spec !== '*' ? entry.spec : existing.spec
    }
  }
  if (!existing.integrity && entry.integrity) existing.integrity = entry.integrity
}

function parsePackageJson(file: string, packages: Map<string, DependencyPackage>): void {
  const parsed = readJsonFile(file)
  if (!plainObject(parsed)) return
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = parsed[section]
    if (!plainObject(deps)) continue
    for (const [name, spec] of Object.entries(deps)) {
      if (!name) continue
      pushPackage(packages, {
        ecosystem: 'npm',
        name,
        spec: typeof spec === 'string' && spec.trim() ? spec.trim() : '*',
        locked: false,
      })
    }
  }
}

function parsePackageLock(file: string, packages: Map<string, DependencyPackage>): void {
  const parsed = readJsonFile(file)
  if (!plainObject(parsed)) return
  if (plainObject(parsed.packages)) {
    for (const [key, value] of Object.entries(parsed.packages)) {
      if (!plainObject(value) || !key) continue
      const marker = key.lastIndexOf('node_modules/')
      const name = marker >= 0 ? key.slice(marker + 'node_modules/'.length) : ''
      if (!name) continue
      const version = typeof value.version === 'string' ? value.version : ''
      const integrity = typeof value.integrity === 'string' ? value.integrity : undefined
      pushPackage(
        packages,
        {
          ecosystem: 'npm',
          name,
          spec: version || '*',
          locked: true,
          ...(integrity ? { integrity } : {}),
        },
        { overwriteLocked: true },
      )
    }
  }
  if (plainObject(parsed.dependencies)) {
    for (const [name, value] of Object.entries(parsed.dependencies)) {
      if (!name || !plainObject(value)) continue
      const version = typeof value.version === 'string' ? value.version : ''
      const integrity = typeof value.integrity === 'string' ? value.integrity : undefined
      pushPackage(
        packages,
        {
          ecosystem: 'npm',
          name,
          spec: version || '*',
          locked: true,
          ...(integrity ? { integrity } : {}),
        },
        { overwriteLocked: true },
      )
    }
  }
}

function parsePnpmPackageKey(rawKey: string): { name: string; version: string } | null {
  let key = rawKey.trim()
  if (!key) return null
  const peerStart = key.indexOf('(')
  if (peerStart >= 0) key = key.slice(0, peerStart)
  if (key.startsWith('/')) key = key.slice(1)
  let name = ''
  let version = ''
  const at = key.lastIndexOf('@')
  if (at > 0) {
    name = key.slice(0, at)
    version = key.slice(at + 1)
  } else {
    const slash = key.lastIndexOf('/')
    if (slash > 0) {
      name = key.slice(0, slash)
      version = key.slice(slash + 1)
    }
  }
  if (!name || !version) return null
  if (name.includes('@') && !name.startsWith('@')) return null
  if (name.startsWith('@') && !name.includes('/')) return null
  return { name, version }
}

function parsePnpmLock(file: string, packages: Map<string, DependencyPackage>): void {
  const text = readTextFile(file)
  if (text === null) return
  const lines = text.split(/\r?\n/)
  let inSection = false
  let entryIndent: number | null = null
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    if (/^\S/.test(line)) {
      const top = /^([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line)
      const section = top?.[1]
      inSection = section === 'packages' || section === 'snapshots'
      entryIndent = null
      continue
    }
    if (!inSection) continue
    const indent = /^ */.exec(line)?.[0].length ?? 0
    if (entryIndent === null) entryIndent = indent
    if (indent !== entryIndent) continue
    const match = /^(?:\s+)('([^']+)'|"([^"]+)"|([^:]+?)):\s*(?:#.*)?$/.exec(line)
    if (!match) continue
    const rawKey = match[2] ?? match[3] ?? match[4] ?? ''
    const parsed = parsePnpmPackageKey(rawKey)
    if (!parsed) continue
    pushPackage(
      packages,
      {
        ecosystem: 'npm',
        name: parsed.name,
        spec: parsed.version,
        locked: true,
      },
      { overwriteLocked: true },
    )
  }
}

function nameFromYarnSpec(rawSpec: string): string | null {
  let spec = stripQuotes(rawSpec.trim())
  if (!spec || spec.startsWith('__')) return null
  const colon = spec.indexOf(':')
  // Yarn Berry may prefix the key with a protocol descriptor; keep the full
  // descriptor when it is an `npm:` spec (the name still precedes '@').
  if (colon > 0 && !spec.startsWith('@') && !spec.includes('@')) {
    // Not a package spec (for example `__metadata:`) — ignore.
    return null
  }
  const at = spec.indexOf('@', 1)
  if (at > 0) spec = spec.slice(0, at)
  spec = spec.replace(/^["']|["']$/g, '').trim()
  if (!spec || spec.startsWith('_')) return null
  return spec
}

function parseYarnLock(file: string, packages: Map<string, DependencyPackage>): void {
  const text = readTextFile(file)
  if (text === null) return
  const lines = text.split(/\r?\n/)
  let names: string[] = []
  let version: string | null = null
  let integrity: string | null = null
  const flush = () => {
    if (version && names.length > 0) {
      for (const name of names) {
        pushPackage(
          packages,
          {
            ecosystem: 'npm',
            name,
            spec: version,
            locked: true,
            ...(integrity ? { integrity } : {}),
          },
          { overwriteLocked: true },
        )
      }
    }
    names = []
    version = null
    integrity = null
  }
  for (const line of lines) {
    if (line.trim() === '') {
      flush()
      continue
    }
    if (/^\S/.test(line)) {
      flush()
      const header = line.trim().replace(/:\s*(?:#.*)?$/, '')
      if (!header || header.startsWith('#') || header.startsWith('__metadata')) continue
      // Yarn v1 may list several comma-separated descriptor keys per block.
      const parts: string[] = []
      let current = ''
      let quote: string | null = null
      for (const ch of header) {
        if (quote) {
          current += ch
          if (ch === quote) quote = null
          continue
        }
        if (ch === '"' || ch === "'") {
          quote = ch
          current += ch
          continue
        }
        if (ch === ',') {
          parts.push(current)
          current = ''
          continue
        }
        current += ch
      }
      if (current.trim()) parts.push(current)
      const found = new Set<string>()
      for (const part of parts) {
        const name = nameFromYarnSpec(part)
        if (name) found.add(name)
      }
      names = [...found]
      continue
    }
    if (names.length === 0 && version === null) continue
    const versionMatch = /^\s+version:?\s+["']?([^"'\s]+)["']?\s*(?:#.*)?$/.exec(line)
    if (versionMatch) {
      version = versionMatch[1]
      continue
    }
    const integrityMatch = /^\s+(?:integrity|checksum)\s+["']?([^"'\s]+)["']?/.exec(line)
    if (integrityMatch) integrity = integrityMatch[1]
  }
  flush()
}

function parseTomlPackageLock(file: string, packages: Map<string, DependencyPackage>): void {
  const text = readTextFile(file)
  if (text === null) return
  let inPackage = false
  let name: string | null = null
  let version: string | null = null
  const flush = () => {
    if (name && version) {
      pushPackage(
        packages,
        {
          ecosystem: 'pypi',
          name: name.toLowerCase(),
          spec: version,
          locked: true,
        },
        { overwriteLocked: true },
      )
    }
    name = null
    version = null
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '[[package]]') {
      flush()
      inPackage = true
      continue
    }
    if (line.startsWith('[[') || line.startsWith('[')) {
      if (inPackage) flush()
      inPackage = false
      continue
    }
    if (!inPackage) continue
    const nameMatch = /^name\s*=\s*["']([^"']+)["']/.exec(line)
    if (nameMatch) {
      name = nameMatch[1]
      continue
    }
    const versionMatch = /^version\s*=\s*["']([^"']+)["']/.exec(line)
    if (versionMatch) version = versionMatch[1]
  }
  if (inPackage) flush()
}

function parseRequirementLine(rawLine: string): { name: string; spec: string } | null {
  const line = rawLine.replace(/\s+#.*$/, '').replace(/\s+/g, ' ').trim()
  if (!line || line.startsWith('#') || line.startsWith('-')) return null
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(.*)$/.exec(line)
  if (!match) return null
  return { name: match[1], spec: match[2].trim() || '*' }
}

function parseRequirementsTxt(file: string, packages: Map<string, DependencyPackage>): void {
  const text = readTextFile(file)
  if (text === null) return
  for (const rawLine of text.split(/\r?\n/)) {
    const parsed = parseRequirementLine(rawLine)
    if (!parsed) continue
    pushPackage(packages, {
      ecosystem: 'pypi',
      name: parsed.name.toLowerCase(),
      spec: parsed.spec,
      locked: /^===?/.test(parsed.spec),
    })
  }
}

function parsePyproject(file: string, packages: Map<string, DependencyPackage>): void {
  const text = readTextFile(file)
  if (text === null) return
  const arrayPattern = /\bdependencies\s*=\s*\[([\s\S]*?)\]/g
  for (let match = arrayPattern.exec(text); match; match = arrayPattern.exec(text)) {
    for (const item of parseScalarList(match[1])) {
      const parsed = parseRequirementLine(item)
      if (!parsed) continue
      pushPackage(packages, {
        ecosystem: 'pypi',
        name: parsed.name.toLowerCase(),
        spec: parsed.spec,
        locked: /^===?/.test(parsed.spec),
      })
    }
  }
  const poetryMatch = /\[(?:tool\.poetry\.dependencies|tool\.poetry\.dev-dependencies)\]([\s\S]*?)(?:\n\[|$)/.exec(text)
  if (poetryMatch) {
    for (const line of poetryMatch[1].split(/\r?\n/)) {
      const pair = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=\s*(.+?)\s*$/.exec(line)
      if (!pair) continue
      const name = pair[1].toLowerCase()
      if (name === 'python') continue
      const rawSpec = pair[2]
      const stringSpec = /^["']([^"']*)["']/.exec(rawSpec)?.[1]
      const versionSpec = /\bversion\s*=\s*["']([^"']+)["']/.exec(rawSpec)?.[1]
      pushPackage(packages, {
        ecosystem: 'pypi',
        name,
        spec: versionSpec ?? stringSpec ?? '*',
        locked: false,
      })
    }
  }
}

function parseExternalLockFile(file: string): ExternalLockEntry[] {
  const parsed = readJsonFile(file)
  if (!parsed) return []
  const out: ExternalLockEntry[] = []
  const add = (name: unknown, value: unknown) => {
    if (typeof name !== 'string' || !name) return
    if (plainObject(value)) {
      const hash =
        typeof value.computedHash === 'string'
          ? value.computedHash
          : typeof value.hash === 'string'
            ? value.hash
            : typeof value.sha256 === 'string'
              ? value.sha256
              : null
      const version = typeof value.version === 'string' ? value.version : null
      if (hash === null && version === null) return
      out.push({ name, computedHash: hash, version })
    } else if (typeof value === 'string') {
      out.push({ name, computedHash: value, version: null })
    }
  }
  if (plainObject(parsed)) {
    if (plainObject(parsed.skills)) {
      for (const [name, value] of Object.entries(parsed.skills)) add(name, value)
    } else if (Array.isArray(parsed.skills)) {
      for (const item of parsed.skills) {
        if (plainObject(item)) add(item.name, item)
      }
    } else {
      for (const [name, value] of Object.entries(parsed)) {
        if (name === 'version' || name === 'schema' || name === 'format') continue
        add(name, value)
      }
    }
  } else if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (plainObject(item)) add(item.name, item)
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

function collectSkillFiles(root: string): { rel: string; full: string }[] {
  const files: { rel: string; full: string }[] = []
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > 10 || files.length > 400) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name === '.' || entry.name === '..') continue
      const full = path.join(dir, entry.name)
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      let stat: fs.Stats
      try {
        stat = fs.lstatSync(full)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        walk(full, relPath, depth + 1)
      } else if (stat.isFile()) {
        files.push({ rel: relPath, full })
      }
    }
  }
  walk(root, '', 0)
  return files.sort((a, b) => a.rel.localeCompare(b.rel))
}

const SCRIPT_EXTENSIONS = new Set(['.sh', '.mjs', '.js', '.ts', '.py'])

function isExcludedUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true
    if (host === 'example.com' || host.endsWith('.example.com')) return true
    if (host === 'example.invalid' || host.endsWith('.example.invalid')) return true
    return false
  } catch {
    return true
  }
}

function scanHeuristics(skillDir: string): HeuristicDependency[] {
  const files = collectSkillFiles(skillDir)
  const heuristic: HeuristicDependency[] = []
  const seenUrls = new Set<string>()
  const remotePipe = /\b(?:curl|wget)\b[^\n|;]*\|\s*(?:sudo\s+)?(?:sh|bash)\b/
  const dynamicPatterns: Array<{ kind: string; pattern: RegExp }> = [
    { kind: 'npx', pattern: /\bnpx\s+/ },
    { kind: 'pip-install', pattern: /\bpip3?\s+install\s+/ },
    { kind: 'uvx', pattern: /\buvx\s+/ },
    { kind: 'npm-install', pattern: /\bnpm\s+(?:install|i|add)\s+/ },
  ]
  const urlPattern = /https?:\/\/[^\s"'`<>()[\]{}]+/g
  for (const file of files) {
    const base = path.posix.basename(file.rel)
    const ext = path.posix.extname(base)
    if (file.rel !== 'SKILL.md' && !SCRIPT_EXTENSIONS.has(ext)) continue
    const text = readTextFile(file.full, 512 * 1024)
    if (text === null) continue
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (remotePipe.test(line)) {
        heuristic.push({
          kind: 'remote-pipe-exec',
          type: 'remote-pipe-exec',
          source: 'heuristic',
          file: file.rel,
          line: i + 1,
          value: line.trim(),
          detail: 'remote content piped directly to a shell',
        })
      }
      for (const { kind, pattern } of dynamicPatterns) {
        if (pattern.test(line)) {
          heuristic.push({
            kind: 'dynamic-pkg-exec',
            type: 'dynamic-pkg-exec',
            source: 'heuristic',
            file: file.rel,
            line: i + 1,
            value: line.trim(),
            detail: `dynamic package execution (${kind})`,
          })
          break
        }
      }
      for (const match of line.matchAll(urlPattern)) {
        const url = match[0].replace(/[.,;:!?)]+$/g, '')
        if (seenUrls.has(url) || isExcludedUrl(url)) continue
        seenUrls.add(url)
        heuristic.push({
          kind: 'external-url',
          type: 'external-url',
          source: 'heuristic',
          file: file.rel,
          line: i + 1,
          value: url,
          detail: 'external HTTP(S) reference',
        })
      }
    }
  }
  return heuristic
}

/**
 * Analyze one skill directory. Missing/unreadable files are ignored rather than
 * throwing; symlinks are never followed. The digest covers only the deterministic
 * graph, so heuristic observations cannot make the pinned graph drift.
 */
export function analyzeSkillDependencies(
  skillDir: string,
  { skillName }: AnalyzeSkillDependenciesOptions = {},
): SkillDependencyAnalysis {
  const dir = path.resolve(skillDir)
  const manifestRaw = readJsonFile(path.join(dir, 'skill-manifest.json'))
  const manifest = plainObject(manifestRaw) ? manifestRaw : null
  const skillMd = readTextFile(path.join(dir, 'SKILL.md')) ?? ''
  const frontmatter = parseFrontmatter(skillMd)

  const declaredSkills: string[] = []
  if (manifest) {
    const deps = plainObject(manifest.dependencies) ? manifest.dependencies : null
    declaredSkills.push(...listValue(deps?.skills))
    declaredSkills.push(...listValue(deps?.dependsOn))
    declaredSkills.push(...listValue(manifest.dependsOn))
    declaredSkills.push(...listValue(manifest.depends_on))
    if (!deps && plainObject(manifest.skills)) declaredSkills.push(...listValue(manifest.skills))
  }
  for (const key of ['depends-on', 'dependsOn', 'depends_on', 'skills']) {
    declaredSkills.push(...(frontmatter.get(key) ?? []))
  }
  const skills = sortedUniqueStrings(declaredSkills).filter((name) => name !== skillName)

  const mcpServers: string[] = []
  if (manifest) {
    const deps = plainObject(manifest.dependencies) ? manifest.dependencies : null
    mcpServers.push(...listValue(manifest.mcpServers))
    mcpServers.push(...listValue(deps?.mcpServers))
    const caps = plainObject(manifest.capabilities) ? manifest.capabilities : null
    const mcp = caps && plainObject(caps.mcp) ? caps.mcp : null
    mcpServers.push(...listValue(mcp?.servers))
  }
  for (const key of ['mcp-servers', 'mcpServers']) {
    mcpServers.push(...(frontmatter.get(key) ?? []))
  }

  const packagesMap = new Map<string, DependencyPackage>()
  parsePackageJson(path.join(dir, 'package.json'), packagesMap)
  parsePackageLock(path.join(dir, 'package-lock.json'), packagesMap)
  parsePnpmLock(path.join(dir, 'pnpm-lock.yaml'), packagesMap)
  parseYarnLock(path.join(dir, 'yarn.lock'), packagesMap)
  parseRequirementsTxt(path.join(dir, 'requirements.txt'), packagesMap)
  parsePyproject(path.join(dir, 'pyproject.toml'), packagesMap)
  parseTomlPackageLock(path.join(dir, 'uv.lock'), packagesMap)
  parseTomlPackageLock(path.join(dir, 'poetry.lock'), packagesMap)
  const packages = [...packagesMap.values()].sort((a, b) => {
    if (a.ecosystem !== b.ecosystem) return a.ecosystem.localeCompare(b.ecosystem)
    if (a.name !== b.name) return a.name.localeCompare(b.name)
    return a.spec.localeCompare(b.spec)
  })

  let externalLock: ExternalLockEntry[] = []
  const lockCandidates = [
    { file: path.join(dir, 'skills-lock.json'), insideSkill: true },
    { file: path.join(path.dirname(dir), 'skills-lock.json'), insideSkill: false },
    { file: path.join(path.dirname(path.dirname(dir)), 'skills-lock.json'), insideSkill: false },
  ]
  const lockScopeNames = skillName ? new Set([skillName, ...skills]) : null
  for (const candidate of lockCandidates) {
    const rawEntries = parseExternalLockFile(candidate.file)
    if (rawEntries.length === 0) continue
    // A repo-level lockfile can describe many sibling skills. When a skill is
    // loaded from a parent directory, only its own entry (or entries for skills
    // it declares) may influence its dependency graph digest; unrelated sibling
    // skill churn must not drift this skill.
    externalLock =
      !candidate.insideSkill && lockScopeNames
        ? rawEntries.filter((entry) => lockScopeNames.has(entry.name))
        : rawEntries
    break
  }

  const deterministic: DeterministicDependencies = {
    skills,
    packages,
    mcpServers: sortedUniqueStrings(mcpServers),
    externalLock,
  }
  const deterministicCount =
    deterministic.skills.length +
    deterministic.packages.length +
    deterministic.mcpServers.length +
    deterministic.externalLock.length
  const heuristic = scanHeuristics(dir)
  const dependencyGraphDigest = `sha256:${sha256Bytes(
    Buffer.from(DEP_GRAPH_DIGEST_PREFIX + canonicalJson(deterministic), 'utf8'),
  )}`
  return {
    schema: DEP_GRAPH_SCHEMA,
    ...(skillName ? { skill: skillName } : {}),
    deterministic,
    heuristic,
    deterministicCount,
    heuristicCount: heuristic.length,
    dependencyGraphDigest,
    digest: dependencyGraphDigest,
  }
}

function closureDepsOf(node: DependencyClosureNode | undefined): string[] {
  const list = node?.dependencies?.deterministic?.skills
  if (!Array.isArray(list)) return []
  return [...new Set(list.filter((name): name is string => typeof name === 'string' && name.trim() !== '').map((name) => name.trim()))].sort()
}

/**
 * SPEC-33: transitive dependency closure verification.
 *
 * Deterministic cross-skill dependencies are walked with cycle detection.
 * Quarantined or revoked/denied transitive nodes always block regardless of
 * preset. Cycles, drifted/corrupt locks and missing nodes block under
 * `strict`/`balanced` and warn under `permissive`.
 */
export function verifyDependencyClosure(
  nodes: readonly DependencyClosureNode[],
  { preset }: VerifyDependencyClosureOptions = {},
): Record<string, DependencyClosureResult> {
  const resolvedPreset = normalizeSecurityPreset(preset) ?? DEFAULT_SECURITY_PRESET
  const warningsOnly = resolvedPreset === 'permissive'
  const byName = new Map<string, DependencyClosureNode[]>()
  for (const node of nodes) {
    if (!node || typeof node.skill !== 'string' || node.skill.trim() === '') continue
    const list = byName.get(node.skill) ?? []
    list.push(node)
    byName.set(node.skill, list)
  }
  const results: Record<string, DependencyClosureResult> = {}
  for (const root of nodes) {
    if (!root || typeof root.skill !== 'string' || root.skill.trim() === '') continue
    const rootName = root.skill
    const blocking: DependencyClosureProblem[] = []
    const warnings: DependencyClosureProblem[] = []
    const transitive = new Set<string>()
    const seenProblems = new Set<string>()
    const pushProblem = (problem: DependencyClosureProblem, alwaysBlocks: boolean) => {
      const key = `${problem.code}\u0000${problem.detail}`
      if (seenProblems.has(key)) return
      seenProblems.add(key)
      if (alwaysBlocks || !warningsOnly) blocking.push(problem)
      else warnings.push(problem)
    }
    const pathStack = [rootName]
    const pathSet = new Set<string>([rootName])
    const visited = new Set<string>()
    const walk = (scopeOfParent: string, deps: readonly string[]) => {
      for (const dep of deps) {
        if (pathSet.has(dep)) {
          const start = pathStack.indexOf(dep)
          const chain = [...pathStack.slice(start >= 0 ? start : 0), dep].join(' -> ')
          pushProblem(
            {
              code: 'dependency-cycle',
              file: 'SKILL.md',
              detail: `cyclic skill dependency: ${chain}`,
            },
            false,
          )
          continue
        }
        transitive.add(dep)
        const matches = byName.get(dep) ?? []
        if (matches.length === 0) {
          pushProblem(
            {
              code: 'dependency-node-missing',
              file: 'SKILL.md',
              detail: `dependency "${dep}" is missing from known skills`,
            },
            false,
          )
          continue
        }
        const preferred = matches.find((node) => node.scope === scopeOfParent) ?? matches[0]
        if (matches.some((node) => node.quarantined === true)) {
          pushProblem(
            {
              code: 'dependency-node-quarantined',
              file: 'SKILL.md',
              detail: `dependency "${dep}" is quarantined`,
            },
            true,
          )
        }
        if (matches.some((node) => node.admission === 'denied' || node.status === 'revoked')) {
          pushProblem(
            {
              code: 'dependency-node-denied',
              file: 'SKILL.md',
              detail: `dependency "${dep}" is revoked or denied`,
            },
            true,
          )
        }
        if (preferred.lockStatus === 'drifted' || preferred.lockStatus === 'corrupt') {
          pushProblem(
            {
              code: 'dependency-node-drifted',
              file: 'SKILL.md',
              detail: `dependency "${dep}" lock status is ${preferred.lockStatus}`,
            },
            false,
          )
        }
        if (visited.has(dep)) continue
        visited.add(dep)
        pathSet.add(dep)
        pathStack.push(dep)
        walk(preferred.scope, closureDepsOf(preferred))
        pathStack.pop()
        pathSet.delete(dep)
      }
    }
    walk(root.scope, closureDepsOf(root))
    results[rootName] = {
      ok: blocking.length === 0,
      blocking,
      warnings,
      transitiveSkills: [...transitive].sort(),
    }
  }
  return results
}
