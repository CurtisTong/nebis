/**
 * SPEC-42: offline, deterministic CycloneDX 1.6 SBOM/AIBOM export.
 *
 * Pure data transformation: no filesystem, no network, no clock read unless a
 * caller omits `generatedAt`. Components cover admitted/known skills, their
 * deterministic package dependencies and declared MCP servers.
 */
import { sha256 } from './util.js'

export const CYCLONEDX_SPEC_VERSION = '1.6'

export interface CycloneDxProperty {
  name: string
  value: string
}

export interface CycloneDxHash {
  alg: string
  content: string
}

export interface CycloneDxComponent {
  type: 'application' | 'library' | 'service'
  'bom-ref': string
  name: string
  version?: string
  purl?: string
  hashes?: CycloneDxHash[]
  properties?: CycloneDxProperty[]
}

export interface CycloneDxDependency {
  ref: string
  dependsOn: string[]
}

export interface CycloneDxSbom {
  bomFormat: 'CycloneDX'
  specVersion: typeof CYCLONEDX_SPEC_VERSION
  version: 1
  metadata: {
    timestamp: string
    tools: {
      components: Array<{ type: 'application'; name: string; version: string }>
    }
    properties: CycloneDxProperty[]
  }
  components: CycloneDxComponent[]
  dependencies: CycloneDxDependency[]
}

interface PackageLike {
  ecosystem?: unknown
  name?: unknown
  spec?: unknown
  integrity?: unknown
}

interface SkillLike {
  skill?: unknown
  scope?: unknown
  admission?: unknown
  skillSha256?: unknown
  packageDigest?: unknown
  dependencyGraphDigest?: unknown
  capabilities?: { digest?: unknown } | null
  dependencies?: {
    digest?: unknown
    transitiveSkills?: unknown
    deterministic?: {
      skills?: unknown
      packages?: unknown
      mcpServers?: unknown
    } | null
  } | null
}

interface ReportLike {
  scope?: unknown
  skills?: unknown
}

interface McpToolLike {
  server?: unknown
  tool?: unknown
  schemaDigest?: unknown
}

export interface BuildCycloneDxSbomOptions {
  scope: string
  localReports?: readonly unknown[] | null
  teamReport?: unknown
  mcpTools?: Record<string, McpToolLike> | readonly McpToolLike[] | null
  generatedAt?: string
  toolVersion?: string
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hexDigestOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  let normalized = value.trim().toLowerCase()
  if (normalized.startsWith('sha256:')) normalized = normalized.slice('sha256:'.length)
  if (/^[a-f0-9]{64}$/.test(normalized)) return normalized
  return null
}

function sha256Content(value: unknown): string | null {
  const hex = hexDigestOf(value)
  if (hex) return hex
  if (typeof value !== 'string' || value.trim() === '') return null
  return sha256(value)
}

function hashesFromIntegrity(integrity: unknown): CycloneDxHash[] {
  if (typeof integrity !== 'string' || integrity.trim() === '') return []
  const hashes: CycloneDxHash[] = []
  for (const raw of integrity.trim().split(/\s+/)) {
    const match = /^(sha256|sha384|sha512|sha1)(?:-|:)(.+)$/i.exec(raw)
    if (match) {
      const alg = match[1].toUpperCase()
      const payload = match[2]
      if (/^[a-f0-9]+$/i.test(payload) && payload.length >= 32) {
        hashes.push({ alg, content: payload.toLowerCase() })
      } else {
        try {
          const data = Buffer.from(payload, 'base64')
          if (data.length > 0) hashes.push({ alg, content: data.toString('hex') })
        } catch {
          /* ignore malformed SRI payload */
        }
      }
      continue
    }
    const hex = hexDigestOf(raw)
    if (hex) hashes.push({ alg: 'SHA-256', content: hex })
  }
  return hashes
}

function normalizedVersion(spec: string): string {
  let version = spec.trim()
  if (version.startsWith('===')) version = version.slice(3)
  else if (version.startsWith('==')) version = version.slice(2)
  return version || spec
}

function purlFor(ecosystem: 'npm' | 'pypi', name: string, version: string): string {
  if (ecosystem === 'npm') {
    if (name.startsWith('@') && name.includes('/')) {
      const [scope, ...rest] = name.split('/')
      return `pkg:npm/${encodeURIComponent(scope)}/${rest.join('/')}@${encodeURIComponent(version)}`
    }
    return `pkg:npm/${encodeURIComponent(name)}@${encodeURIComponent(version)}`
  }
  return `pkg:pypi/${encodeURIComponent(name)}@${encodeURIComponent(version)}`
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
}

/**
 * Build a deterministic CycloneDX 1.6 document from already-computed offline
 * skill trust reports. Nothing is fetched or invented: absent data is omitted.
 */
export function buildCycloneDxSbom({
  scope,
  localReports = [],
  teamReport = null,
  mcpTools = null,
  generatedAt,
  toolVersion = '0.0.0',
}: BuildCycloneDxSbomOptions): CycloneDxSbom {
  const timestamp = generatedAt ?? new Date(0).toISOString()
  const reports: ReportLike[] = []
  if (Array.isArray(localReports)) {
    for (const report of localReports) if (plainObject(report)) reports.push(report as ReportLike)
  } else if (plainObject(localReports)) {
    reports.push(localReports as ReportLike)
  }
  if (Array.isArray(teamReport)) {
    for (const report of teamReport) if (plainObject(report)) reports.push(report as ReportLike)
  } else if (plainObject(teamReport)) {
    reports.push(teamReport as ReportLike)
  }

  const skillComponents = new Map<string, CycloneDxComponent>()
  const skillOwnPackages = new Map<string, Set<string>>()
  const skillOwnMcp = new Map<string, Set<string>>()
  const skillDirectRefs = new Map<string, Set<string>>()
  const skillTransitiveNames = new Map<string, Set<string>>()
  const skillByName = new Map<string, string[]>()
  const packageComponents = new Map<string, CycloneDxComponent>()
  const mcpServers = new Set<string>()
  const mcpToolsByServer = new Map<string, Set<string>>()

  for (const report of reports) {
    const skills = Array.isArray(report.skills) ? report.skills : []
    const reportScope = typeof report.scope === 'string' && report.scope ? report.scope : scope
    for (const rawSkill of skills) {
      if (!plainObject(rawSkill)) continue
      const skill = rawSkill as SkillLike
      const name = typeof skill.skill === 'string' ? skill.skill.trim() : ''
      if (!name) continue
      const skillScope = typeof skill.scope === 'string' && skill.scope ? skill.scope : reportScope
      const ref = `skill:${skillScope}:${name}`
      if (skillComponents.has(ref)) continue
      const hash = sha256Content(skill.packageDigest) ?? sha256Content(skill.skillSha256) ?? sha256(name)
      const dependencyGraphDigest =
        typeof skill.dependencyGraphDigest === 'string'
          ? skill.dependencyGraphDigest
          : typeof skill.dependencies?.digest === 'string'
            ? skill.dependencies.digest
            : ''
      const capabilityDigest =
        typeof skill.capabilities?.digest === 'string' ? skill.capabilities.digest : ''
      skillComponents.set(ref, {
        type: 'application',
        'bom-ref': ref,
        name,
        hashes: [{ alg: 'SHA-256', content: hash }],
        properties: [
          { name: 'nebis:admission', value: String(skill.admission ?? 'unknown') },
          { name: 'nebis:dependencyGraphDigest', value: dependencyGraphDigest },
          { name: 'nebis:capabilityDigest', value: capabilityDigest },
        ],
      })
      const list = skillByName.get(name) ?? []
      list.push(ref)
      skillByName.set(name, list)

      const ownPackages = new Set<string>()
      const ownMcp = new Set<string>()
      const directRefs = new Set<string>()
      const transitiveNames = new Set<string>()
      const deterministic = skill.dependencies?.deterministic
      for (const depName of stringList(deterministic?.skills)) {
        directRefs.add(depName)
        transitiveNames.add(depName)
      }
      for (const depName of stringList(skill.dependencies?.transitiveSkills)) {
        transitiveNames.add(depName)
      }
      const packages = Array.isArray(deterministic?.packages)
        ? (deterministic?.packages as unknown[])
        : []
      for (const rawPkg of packages) {
        if (!plainObject(rawPkg)) continue
        const pkg = rawPkg as PackageLike
        const ecosystemRaw = typeof pkg.ecosystem === 'string' ? pkg.ecosystem : ''
        const ecosystem = ecosystemRaw === 'pypi' ? 'pypi' : ecosystemRaw === 'npm' ? 'npm' : null
        const pkgName = typeof pkg.name === 'string' ? pkg.name.trim() : ''
        const spec = typeof pkg.spec === 'string' && pkg.spec.trim() ? pkg.spec.trim() : '*'
        if (!ecosystem || !pkgName) continue
        const pkgRef = `pkg:${ecosystem}/${pkgName}@${spec}`
        ownPackages.add(pkgRef)
        if (!packageComponents.has(pkgRef)) {
          const version = normalizedVersion(spec)
          const hashes = hashesFromIntegrity(pkg.integrity)
          packageComponents.set(pkgRef, {
            type: 'library',
            'bom-ref': pkgRef,
            name: pkgName,
            version,
            purl: purlFor(ecosystem, pkgName, version),
            ...(hashes.length > 0 ? { hashes } : {}),
          })
        }
      }
      for (const server of stringList(deterministic?.mcpServers)) {
        const serverRef = `mcp:${server}`
        ownMcp.add(serverRef)
        mcpServers.add(server)
      }
      skillOwnPackages.set(ref, ownPackages)
      skillOwnMcp.set(ref, ownMcp)
      skillDirectRefs.set(ref, directRefs)
      skillTransitiveNames.set(ref, transitiveNames)
    }
  }

  // Pinned MCP tools (if any) also declare their servers and tool names.
  if (Array.isArray(mcpTools)) {
    for (const rawTool of mcpTools) {
      if (!plainObject(rawTool)) continue
      const server = typeof rawTool.server === 'string' ? rawTool.server.trim() : ''
      const tool = typeof rawTool.tool === 'string' ? rawTool.tool.trim() : ''
      if (!server) continue
      mcpServers.add(server)
      if (tool) {
        const set = mcpToolsByServer.get(server) ?? new Set<string>()
        set.add(tool)
        mcpToolsByServer.set(server, set)
      }
    }
  } else if (plainObject(mcpTools)) {
    for (const [key, rawTool] of Object.entries(mcpTools)) {
      if (!plainObject(rawTool)) continue
      const fallback = key.includes('::') ? key.split('::') : ['', '']
      const server = typeof rawTool.server === 'string' && rawTool.server ? rawTool.server : fallback[0]
      const tool = typeof rawTool.tool === 'string' && rawTool.tool ? rawTool.tool : fallback.slice(1).join('::')
      if (!server) continue
      mcpServers.add(server)
      if (tool) {
        const set = mcpToolsByServer.get(server) ?? new Set<string>()
        set.add(tool)
        mcpToolsByServer.set(server, set)
      }
    }
  }

  const serviceComponents = new Map<string, CycloneDxComponent>()
  for (const server of [...mcpServers].sort()) {
    const ref = `mcp:${server}`
    const tools = [...(mcpToolsByServer.get(server) ?? new Set<string>())].sort()
    serviceComponents.set(ref, {
      type: 'service',
      'bom-ref': ref,
      name: server,
      ...(tools.length > 0
        ? {
            properties: tools.map((tool) => ({
              name: 'nebis:mcpTool',
              value: tool,
            })),
          }
        : {}),
    })
  }

  // Resolve transitive skill refs and package/MCP closures per skill.
  const resolveRefsByNames = (names: Iterable<string>, preferredScope: string): string[] => {
    const out: string[] = []
    for (const name of names) {
      const candidates = skillByName.get(name) ?? []
      if (candidates.length === 0) continue
      const sameScope = candidates.find((ref) => ref.startsWith(`skill:${preferredScope}:`))
      out.push(sameScope ?? candidates[0])
    }
    return out
  }

  const dependencies: CycloneDxDependency[] = []
  for (const ref of [...skillComponents.keys()].sort()) {
    const preferredScope = ref.split(':')[1] ?? scope
    const dependsOn = new Set<string>()
    const directNames = skillDirectRefs.get(ref) ?? new Set<string>()
    const transitiveNames = skillTransitiveNames.get(ref) ?? new Set<string>()
    for (const depRef of resolveRefsByNames([...directNames, ...transitiveNames], preferredScope)) {
      if (depRef !== ref && skillComponents.has(depRef)) dependsOn.add(depRef)
    }
    const ownPackages = skillOwnPackages.get(ref) ?? new Set<string>()
    const ownMcp = skillOwnMcp.get(ref) ?? new Set<string>()
    for (const pkgRef of ownPackages) if (packageComponents.has(pkgRef)) dependsOn.add(pkgRef)
    for (const mcpRef of ownMcp) if (serviceComponents.has(mcpRef)) dependsOn.add(mcpRef)
    // Include transitive skills' direct dependencies as well.
    const visited = new Set<string>([ref])
    const queue = [...resolveRefsByNames(transitiveNames, preferredScope)]
    while (queue.length > 0) {
      const next = queue.shift() as string
      if (visited.has(next)) continue
      visited.add(next)
      if (!skillComponents.has(next)) continue
      if (next !== ref) dependsOn.add(next)
      for (const pkgRef of skillOwnPackages.get(next) ?? []) {
        if (packageComponents.has(pkgRef)) dependsOn.add(pkgRef)
      }
      for (const mcpRef of skillOwnMcp.get(next) ?? []) {
        if (serviceComponents.has(mcpRef)) dependsOn.add(mcpRef)
      }
      const nextScope = next.split(':')[1] ?? scope
      for (const dep of resolveRefsByNames(skillDirectRefs.get(next) ?? [], nextScope)) {
        if (!visited.has(dep)) queue.push(dep)
      }
      for (const dep of resolveRefsByNames(skillTransitiveNames.get(next) ?? [], nextScope)) {
        if (!visited.has(dep)) queue.push(dep)
      }
    }
    dependencies.push({ ref, dependsOn: [...dependsOn].sort() })
  }

  dependencies.sort((a, b) => a.ref.localeCompare(b.ref))
  const components: CycloneDxComponent[] = [
    ...[...skillComponents.values()].sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref'])),
    ...[...packageComponents.values()].sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref'])),
    ...[...serviceComponents.values()].sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref'])),
  ]

  return {
    bomFormat: 'CycloneDX',
    specVersion: CYCLONEDX_SPEC_VERSION,
    version: 1,
    metadata: {
      timestamp,
      tools: {
        components: [{ type: 'application', name: 'nebis', version: toolVersion }],
      },
      properties: [{ name: 'nebis:scope', value: scope }],
    },
    components,
    dependencies,
  }
}
