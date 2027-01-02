import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Adapters come in two kinds.
 *
 * BUILTIN: plain configuration files, no code to maintain. They ship inside
 * @nebis/cli and cost nothing to keep in sync.
 *
 * EXTERNAL: a real plugin for a tool with no hooks surface (DSH, opencode).
 * These live in their own npm packages and are discovered at runtime, so a
 * broken or lagging plugin can never hold back a kernel release. Each one
 * ships a `nebis-adapter.json` manifest next to its package.json.
 *
 * KNOWN_EXTERNAL is the roster of adapters we ship but do not require. Its only
 * job is to let `doctor` say "this tool could be wired up, install this
 * package" instead of silently omitting the tool altogether.
 *
 * Tiers record a measured capability difference:
 *   T0 : an end-of-turn/session hook exists and can block or continue
 *   T0*: only a per-turn hook exists (no session end)
 *   T1 : no usable shell hook; needs a plugin or an external scheduler
 *
 * `verification` records how far each adapter has actually been checked, because
 * a tier says what a tool *can* do and says nothing about whether this kernel has
 * seen it do it. Four independent levels, each one implying the previous:
 *
 *   schema   the configuration shape was parsed by the real tool
 *   runtime  the tool ran the wired hook (or loaded the plugin) for real
 *   events   the payload/transcript carried the fields the kernel reads, with
 *            the right values
 *   e2e      a real host session produced a record that reached the store's
 *            reflection window
 *
 * Support levels (`committed` / `verified-auxiliary` / `preview` / `unverified`)
 * are separate from both capability tiers and the four verification levels:
 * only hosts with real-host trigger -> capture -> process -> return evidence
 * may be marked `committed`, and preview/unverified hosts must not present a
 * capability tier as a commitment.
 *
 * A `false` level carries a `gaps` sentence saying what is missing, so "not
 * verified" is never mistaken for "verified and fine".
 */

import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL, PILOT_HOSTS, SUPPORT_LEVELS, VERIFICATION, hostCapabilityLevelOf, hostCapabilityMatrixOf, hostDegradationOf, recallCapabilities } from './adapters-catalog.js'
export { BUILTIN_ADAPTERS, KNOWN_EXTERNAL, PILOT_HOSTS, SUPPORT_LEVELS, VERIFICATION, hostCapabilityLevelOf, hostCapabilityMatrixOf, hostDegradationOf } from './adapters-catalog.js'
import type {
  Adapter,
  AdapterCapabilities,
  AdapterMcpConfig,
  AdapterPack,
  HostCapabilityLevel,
  HostCapabilityMatrix,
  HostDegradationRule,
  RecallCapability,
  SupportLevelName,
  VerificationEvidenceEntry,
  VerificationLevels,
} from './adapters-catalog.js'
export type { Adapter, AdapterCapabilities, AdapterMcpConfig, AdapterPack, HostCapabilityLevel, HostCapabilityMatrix, HostDegradationRule, VerificationLevels } from './adapters-catalog.js'

const HOOK_MARKER = 'nebis'
const MANIFEST = 'nebis-adapter.json'

// 宿主钩子的能力声明。内核按这些字段决定走哪条路径，不再按 adapter id 判断；
// 未声明的字段按 false 处理。
//   taskIds       Stop / SessionEnd / PostToolUseFailure 带任务、轮次标识和事件名
//   skillRead     PostToolUse 报告受管技能的读取
//   promptSubmit  UserPromptSubmit 可注入提示上下文
//   promptIngest  UserPromptSubmit 载荷本身可成为一条记录（zcode 的纠正）
//   autoRecall    `adapters --apply --auto-recall` 可添加任务钩子
// KNOWN_EXTERNAL 的声明是内核的兜底：已安装的清单可以补齐字段，但旧版本清单
// 缺少的字段不会因此丢失。

function readIf(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function readJsonIf<T = unknown>(p: string): T | null {
  const text = readIf(p)
  if (text === null) return null
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

interface AdapterManifest {
  id?: string
  label?: string
  supportLevel?: string
  tier?: string | null
  mechanism?: string
  translator?: string
  capabilities?: AdapterCapabilities
  capabilityMatrix?: Adapter['capabilityMatrix']
  degradation?: Adapter['degradation']
  resume?: string
  projectFiles?: unknown
  homeFiles?: unknown
  projectDirs?: unknown
  homeDirs?: unknown
  wire?: Adapter['wire']
  exportTargets?: Adapter['exportTargets']
  mcpConfig?: AdapterMcpConfig
  pack?: AdapterPack
  notes?: string[]
  protectedPaths?: unknown
  [key: string]: unknown
}

interface PackageJsonLike {
  name?: string
  version?: string
}

interface McpConfigEntry {
  scope: string
  path: string
  configured: boolean
  command: string | null
  args: string[] | null
  commandExists: boolean | null
  problem: string | null
}

export interface McpConfigSummary {
  configured: boolean
  server: string
  path: string | null
  command: string | null
  args: string[] | null
  commandExists: boolean | null
  problem: string | null
  entries: Array<{ scope: string; path: string; configured: boolean; commandExists: boolean | null; problem: string | null }>
}

export interface McpConfigInspection {
  summary: McpConfigSummary
  entries: McpConfigEntry[]
}

export interface AdapterInspection {
  id: string
  label: string
  supportLevel: string
  supportLabel: string
  supportLabelZh: string
  tier?: string
  capabilityLevel?: HostCapabilityLevel | null
  capabilities: AdapterCapabilities
  capabilityMatrix: HostCapabilityMatrix | null
  degradation: HostDegradationRule[]
  mechanism: string
  autoRecall: { supported: boolean; event: string | null; optIn: string | null; gap: string | null }
  source: string
  packageName: string | undefined
  packageVersion?: string
  status: string
  files: Array<{ path: string; kind: string; exists: boolean; configured: boolean }>
  notes: string[]
  resume: string | null
  verification: VerificationLevels
  verifiedOn: string | null
  testedVersion: string | null
  testedAt: string | null
  supportEvidence: VerificationEvidenceEntry[]
  gaps: string[]
  verified: number
  mcp?: McpConfigSummary
}

interface ZcodeHookHandler {
  type?: unknown
  enabled?: unknown
  command?: string
}

interface ZcodeHookGroup {
  enabled?: unknown
  matcher?: unknown
  hooks?: ZcodeHookHandler[]
}

interface ZcodeHooksConfig {
  enabled?: unknown
  events?: Record<string, ZcodeHookGroup[]>
}

interface MeasuredVerification {
  tier: string | null
  supportLevel: string
  levels: VerificationLevels
  testedVersion: string | null
  testedAt: string | null
  verifiedOn: string | null
  evidence?: VerificationEvidenceEntry[]
  gaps: string[]
}

const LEVELS = ['schema', 'runtime', 'events', 'e2e'] as const

/* ------------------------------------------------------------ discovery */

/**
 * The two environment variables that add adapter search roots, both
 * `path.delimiter`-separated (`:` on POSIX, `;` on Windows) lists of
 * node_modules directories (the same shape as a
 * `node_modules` folder: `@nebis/<adapter>` or a third-party package directly
 * beneath it). Empty entries are ignored and relative entries resolve against
 * the kernel's working directory.
 *
 *   NEBIS_ADAPTERS       deliberate override by a developer or script; scanned
 *                        first so it beats everything below.
 *   NEBIS_ADAPTER_PATHS  roots declared by the host that loads the adapter
 *                        (for DSH, the profile's node_modules). The host knows
 *                        where its own copy lives; the kernel does not.
 *
 * Order is precedence: NEBIS_ADAPTERS > NEBIS_ADAPTER_PATHS > roots walked up
 * from cwd > the kernel's own install root. First manifest for an id wins.
 */
function envRoots(value: unknown): string[] {
  const roots: string[] = []
  for (const dir of String(value ?? '').split(path.delimiter)) {
    if (dir.trim()) roots.push(path.resolve(dir))
  }
  return roots
}

function nodeModulesRoots(cwd: string, kernelRoot: string | null): string[] {
  const roots = new Set<string>()
  for (const dir of envRoots(process.env.NEBIS_ADAPTERS)) roots.add(dir)
  // Host-declared roots come before anything derived from cwd, because the
  // host-declared copy is the one actually loaded. Walking up from cwd first
  // meant that running `nebis` inside its own checkout reported the workspace
  // link (the version in the source tree) as the installed adapter — `doctor`
  // said 0.1.1 with four ticks while DSH was executing 0.1.0 from the profile,
  // which is the one question the row exists to answer. `NEBIS_ADAPTERS` stays
  // ahead of them so a developer can still point the kernel at a checkout
  // deliberately.
  for (const dir of envRoots(process.env.NEBIS_ADAPTER_PATHS)) roots.add(dir)
  let dir = path.resolve(cwd)
  for (;;) {
    roots.add(path.join(dir, 'node_modules'))
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  if (kernelRoot) roots.add(path.join(path.dirname(kernelRoot), 'node_modules'))
  roots.add(path.join(kernelRoot ?? '', 'node_modules'))
  return [...roots]
}

/** Read every manifest reachable from the given node_modules roots. */
export function discoverExternal({ cwd = process.cwd(), kernelRoot = null }: { cwd?: string; kernelRoot?: string | null } = {}): Adapter[] {
  const found: Adapter[] = []
  const seen = new Set<string>()

  for (const nm of nodeModulesRoots(cwd, kernelRoot)) {
    if (!fs.existsSync(nm)) continue
    const candidates: string[] = []

    const scopeDir = path.join(nm, '@nebis')
    if (fs.existsSync(scopeDir)) {
      for (const entry of fs.readdirSync(scopeDir)) candidates.push(path.join(scopeDir, entry))
    }
    // third-party adapters use the same manifest discovery
    for (const entry of fs.readdirSync(nm)) {
      if (entry.startsWith('.') || entry.startsWith('@')) continue
      candidates.push(path.join(nm, entry))
    }

    for (const dir of candidates) {
      const manifestPath = path.join(dir, MANIFEST)
      if (!fs.existsSync(manifestPath)) continue
      const manifest = readJsonIf<AdapterManifest>(manifestPath)
      if (!manifest?.id || seen.has(manifest.id)) continue
      seen.add(manifest.id)
      found.push({
        ...manifest,
        mechanism: manifest.mechanism ?? 'plugin',
        source: 'external',
        packageDir: dir,
        // manifests carry paths as arrays of strings; the kernel wants resolvers
        projectFiles: Array.isArray(manifest.projectFiles)
          ? (cwd: string) => (manifest.projectFiles as string[]).map((p) => path.join(cwd, p))
          : undefined,
        homeFiles: Array.isArray(manifest.homeFiles)
          ? (home: string) => (manifest.homeFiles as string[]).map((p) => path.join(home, p))
          : undefined,
        projectDirs: Array.isArray(manifest.projectDirs)
          ? (cwd: string) => (manifest.projectDirs as string[]).map((p) => path.join(cwd, p))
          : undefined,
        homeDirs: Array.isArray(manifest.homeDirs)
          ? (home: string) => (manifest.homeDirs as string[]).map((p) => path.join(home, p))
          : undefined,
        packageName: readJsonIf<PackageJsonLike>(path.join(dir, 'package.json'))?.name ?? path.basename(dir),
        packageVersion: readJsonIf<PackageJsonLike>(path.join(dir, 'package.json'))?.version ?? null,
      } as Adapter)
    }
  }
  return found
}

/** All adapters this installation can see: builtin, then known-external, then third-party. */
export function allAdapters({ cwd = process.cwd(), kernelRoot = null }: { cwd?: string; kernelRoot?: string | null } = {}): Adapter[] {
  const discovered = discoverExternal({ cwd, kernelRoot })
  const byId = new Map(discovered.map((a) => [a.id, a]))

  const builtin = BUILTIN_ADAPTERS.filter((a) => !byId.has(a.id)).map((a) => ({
    ...a,
    source: 'builtin',
    packageName: '@nebis/cli',
    packageVersion: readJsonIf<PackageJsonLike>(path.join(kernelRoot ?? '', 'package.json'))?.version ?? null,
  }))

  const known = KNOWN_EXTERNAL.map((stub) => {
    const installed = byId.get(stub.id)
    if (installed) {
      const declared = installed.capabilities && typeof installed.capabilities === 'object' ? installed.capabilities : {}
      return {
        ...installed,
        // 已安装清单可能早于新字段：内核随包声明的支持等级、能力与保护路径仍然成立。
        supportLevel: installed.supportLevel ?? stub.supportLevel,
        capabilities: { ...stub.capabilities, ...declared },
        protectedPaths: [...new Set([
          ...(Array.isArray(stub.protectedPaths) ? stub.protectedPaths as string[] : []),
          ...(Array.isArray(installed.protectedPaths) ? installed.protectedPaths as string[] : []),
        ])],
        // 内核注册表保留导出目录：旧版已安装清单未声明该字段时也不丢。
        exportTargets: installed.exportTargets ?? stub.exportTargets,
        // 同上：旧清单没有 `translator` 时沿用随包声明，未声明则落到 generic。
        translator: installed.translator ?? stub.translator,
        // SPEC-45: capability matrix and degradation rules follow the kernel
        // catalog when an older installed manifest predates them.
        capabilityMatrix: installed.capabilityMatrix ?? stub.capabilityMatrix,
        degradation: installed.degradation ?? stub.degradation,
      }
    }
    return { ...stub, source: 'external-missing', packageVersion: null, installed: false }
  })

  const knownIds = new Set(KNOWN_EXTERNAL.map((a) => a.id))
  const builtinIds = new Set(BUILTIN_ADAPTERS.map((a) => a.id))
  const thirdParty = discovered
    .filter((a) => !knownIds.has(a.id) && !builtinIds.has(a.id))
    .map((a) => ({ ...a, source: 'third-party' }))

  return [...builtin, ...known, ...thirdParty].map((adapter) => ({
    ...adapter,
    capabilityLevel: hostCapabilityLevelOf(adapter.tier),
  }))
}

export function getAdapter(id: string, opts: { cwd?: string; kernelRoot?: string | null } = {}): Adapter | null {
  return allAdapters(opts).find((a) => a.id === id || a.label === id) ?? null
}

/**
 * 一条观测是插件进程内写的（plugin），还是宿主执行的钩子写的（native-hook）。
 * 记录自带的 source 优先；老记录没有该字段时回退到 adapter 声明的 mechanism。
 * 未知 id 保持历史上的 native-hook 默认值。
 */
export function observationSource(
  row: { source?: unknown; tool?: unknown } | null | undefined,
  mechanisms: { get?(key: string): unknown } | null | undefined,
) {
  if (row?.source === 'plugin' || row?.source === 'native-hook' || row?.source === 'agent' || row?.source === 'human') {
    return row.source
  }
  return mechanisms?.get?.(row?.tool as string) === 'plugin' ? 'plugin' : 'native-hook'
}

/* ------------------------------------------------------------- inspect */

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function inspectMcpConfig(adapter: Adapter, { cwd, home }: { cwd: string; home: string }): McpConfigInspection {
  const config = adapter.mcpConfig ?? {}
  const serversPath = Array.isArray(config.serversPath) && config.serversPath.length > 0
    ? config.serversPath
    : ['mcpServers']
  const serverName = typeof config.server === 'string' && config.server ? config.server : HOOK_MARKER
  const locations = [
    { scope: 'project', path: config.project?.(cwd) ?? null },
    { scope: 'user', path: config.user?.(home) ?? null },
  ].filter((location): location is { scope: string; path: string } => typeof location.path === 'string' && Boolean(location.path))
  const entries: McpConfigEntry[] = []
  for (const { scope, path: file } of locations) {
    if (!fs.existsSync(file)) continue
    const entry: McpConfigEntry = {
      scope,
      path: file,
      configured: false,
      command: null,
      args: null,
      commandExists: null,
      problem: null,
    }
    let text: string
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (err) {
      entry.problem = `cannot read config: ${(err as Error).message}`
      entries.push(entry)
      continue
    }
    let parsed: unknown = {}
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text)
      } catch (err) {
        entry.problem = `invalid JSON: ${(err as Error).message}`
        entries.push(entry)
        continue
      }
    }
    if (!plainObject(parsed)) {
      entry.problem = 'config root is not a JSON object'
      entries.push(entry)
      continue
    }
    let container: unknown = parsed
    let badContainer: string | null = null
    let missingContainer = false
    for (const segment of serversPath) {
      if (!plainObject(container) || !(segment in container)) {
        missingContainer = true
        break
      }
      container = container[segment]
      if (!plainObject(container)) {
        badContainer = segment
        break
      }
    }
    if (badContainer !== null) {
      entry.problem = `${serversPath.join('.')} is not an object`
      entries.push(entry)
      continue
    }
    if (missingContainer || !container || !(serverName in (container as object))) {
      entries.push(entry)
      continue
    }
    const raw: unknown = (container as Record<string, unknown>)[serverName]
    if (!plainObject(raw)) {
      entry.problem = `${serversPath.join('.')}.${serverName} must be an object`
      entries.push(entry)
      continue
    }
    const rawCommand = raw.command
    if (typeof rawCommand !== 'string' || rawCommand.trim() === '') {
      entry.problem = `${serversPath.join('.')}.${serverName}.command must be a non-empty string`
      entries.push(entry)
      continue
    }
    if (raw.args !== undefined && (!Array.isArray(raw.args) || !raw.args.every((arg: unknown) => typeof arg === 'string'))) {
      entry.problem = `${serversPath.join('.')}.${serverName}.args must be an array of strings`
      entries.push(entry)
      continue
    }
    entry.command = rawCommand
    entry.args = Array.isArray(raw.args) ? raw.args : []
    if (path.isAbsolute(rawCommand)) {
      entry.commandExists = fs.existsSync(rawCommand)
      if (!entry.commandExists) {
        entry.problem = `command does not exist: ${rawCommand}`
        entries.push(entry)
        continue
      }
    } else {
      entry.commandExists = null
    }
    entry.configured = true
    entries.push(entry)
  }
  const primary = entries.find((entry) => entry.configured && entry.problem === null) ?? null
  const firstProblem = entries.find((entry) => entry.problem !== null)?.problem ?? null
  return {
    summary: {
      configured: primary !== null,
      server: serverName,
      path: primary?.path ?? null,
      command: primary?.command ?? null,
      args: primary?.args ? primary.args.slice() : null,
      commandExists: primary ? primary.commandExists : null,
      problem: primary ? null : firstProblem,
      entries: entries.map(({ scope, path: file, configured, commandExists, problem }) => ({
        scope,
        path: file,
        configured,
        commandExists,
        problem,
      })),
    },
    entries,
  }
}

export function inspect(adapter: Adapter, { cwd = process.cwd(), home = os.homedir() }: { cwd?: string; home?: string } = {}): AdapterInspection {
  const mcpConfig = adapter.mechanism === 'mcp' || adapter.mcpConfig
    ? inspectMcpConfig(adapter, { cwd, home })
    : null
  const mcpEntries = new Map((mcpConfig?.entries ?? []).map((entry) => [entry.path, entry]))
  const files = [
    ...(adapter.projectFiles?.(cwd) ?? []),
    ...(adapter.homeFiles?.(home) ?? []),
  ]
  const dirs = [
    ...(adapter.projectDirs?.(cwd) ?? []),
    ...(adapter.homeDirs?.(home) ?? []),
  ]
  const seen = [
    ...files.map((p) => {
      const text = readIf(p)
      if (mcpConfig) {
        const entry = mcpEntries.get(p)
        return { path: p, kind: 'file', exists: text !== null, configured: entry?.configured === true }
      }
      return { path: p, kind: 'file', exists: text !== null, configured: text !== null && text.includes(HOOK_MARKER) }
    }),
    ...dirs.map((p) => {
      const exists = isDirectory(p)
      return { path: p, kind: 'dir', exists, configured: exists }
    }),
  ]

  let status: string
  if (mcpConfig) {
    if (mcpConfig.summary.configured) status = 'configured'
    else if (mcpConfig.summary.entries.length > 0) {
      status = mcpConfig.summary.entries.some((entry) => entry.problem !== null)
        ? 'mcp-config-invalid'
        : 'present-but-unconfigured'
    } else if (adapter.source === 'external-missing') status = 'plugin-not-installed'
    else status = 'absent'
  } else if (seen.some((s) => s.configured)) status = 'configured'
  else if (seen.some((s) => s.exists)) status = 'present-but-unconfigured'
  else if (adapter.source === 'external-missing') status = 'plugin-not-installed'
  else if (adapter.mechanism === 'plugin') status = 'plugin-installed-unconfigured'
  else status = 'absent'

  // What the kernel measured wins; a third-party manifest may declare its own.
  // Absent both, the honest answer is "nothing verified" — a tier alone reads as
  // a promise the kernel has not checked.
  // 完整事件组合已在桌面运行时验证。只有 Stop 的旧安装仍按原有能力报告。
  const desktop = adapter.id === 'zcode' && files.some((file) => {
    const hooks = readJsonIf<{ hooks?: ZcodeHooksConfig }>(file)?.hooks
    return hooks?.enabled === true && ['UserPromptSubmit', 'PostToolUseFailure', 'Stop'].every((name) => {
      const groups = hooks.events?.[name]
      return Array.isArray(groups) && groups.some((group) => group?.enabled !== false && !group?.matcher &&
        Array.isArray(group?.hooks) && group.hooks.some((h) => h?.type === 'command' && h.enabled !== false &&
          /nebis(?:\.mjs|\.cmd|\.exe)?['"]?\s+hook\s+--tool\s+zcode\b/.test(h.command as string)))
    })
  })
  const measured: MeasuredVerification | null = desktop ? {
    tier: 'T0*',
    supportLevel: 'verified-auxiliary',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '4.2.0',
    testedAt: '2026-12-21',
    verifiedOn: 'ZCode 4.2.0 (0.18.4 desktop surface, isolated user hooks and loopback model stub)',
    gaps: ['Project hooks require a separate trust review. Verification describes this event combination, not local activation.'],
  } : VERIFICATION[adapter.id] ?? null
  const declared = measured ? measured.levels : adapter.verification
  const verification: VerificationLevels = {
    schema: declared?.schema === true,
    runtime: declared?.runtime === true,
    events: declared?.events === true,
    e2e: declared?.e2e === true,
  }
  const gaps = Array.isArray(measured?.gaps)
    ? measured.gaps.slice()
    : Array.isArray(adapter.gaps)
      ? adapter.gaps.slice()
      : []
  if (!declared) {
    gaps.push('this adapter declares no verification; nothing here has been exercised on this machine')
  } else {
    // A level that is false needs a reason, or "not verified" reads as "fine".
    for (const level of LEVELS) {
      if (!verification[level] && !gaps.some((gap) => gap.toLowerCase().includes(level))) {
        gaps.push(`${level}: not verified`)
      }
    }
  }

  const recall: RecallCapability = Object.hasOwn(recallCapabilities, adapter.id) ? recallCapabilities[adapter.id] : { gap: 'No confirmed task hook.' }
  const supportLevel = measured?.supportLevel ?? adapter.supportLevel ?? 'unverified'
  const support = SUPPORT_LEVELS[supportLevel as SupportLevelName] ?? SUPPORT_LEVELS.unverified
  const supportEvidence = Array.isArray(measured?.evidence)
    ? measured.evidence.map((entry) => ({ ...entry }))
    : []
  const capabilities: AdapterCapabilities = adapter.capabilities ?? {}
  const capabilityMatrix = adapter.capabilityMatrix ?? hostCapabilityMatrixOf(adapter.id)
  const degradation = adapter.degradation ?? hostDegradationOf(adapter.id)
  return {
    id: adapter.id,
    label: adapter.label,
    supportLevel,
    supportLabel: support.label,
    supportLabelZh: support.labelZh,
    tier: adapter.tier as string | undefined,
    capabilityLevel: hostCapabilityLevelOf(adapter.tier),
    capabilities,
    capabilityMatrix,
    degradation,
    mechanism: adapter.mechanism as string,
    autoRecall: { supported: Boolean(recall.event), event: recall.event ?? null, optIn: recall.optIn ?? null, gap: recall.gap ?? null },
    source: adapter.source as string,
    packageName: adapter.packageName,
    packageVersion: adapter.packageVersion as string | undefined,
    status,
    files: seen,
    notes: adapter.notes ?? [],
    resume: adapter.resume ?? null,
    verification,
    verifiedOn: measured?.verifiedOn ?? adapter.verifiedOn ?? null,
    testedVersion: measured?.testedVersion ?? adapter.testedVersion ?? null,
    testedAt: measured?.testedAt ?? adapter.testedAt ?? null,
    supportEvidence,
    gaps,
    // How many of the four levels hold. `4/4` and `1/4` are the numbers a reader
    // compares; the booleans are what a script branches on.
    verified: LEVELS.filter((level) => verification[level]).length,
    ...(mcpConfig ? { mcp: mcpConfig.summary } : {}),
  }
}

/** `✓✓✓·` — the four levels in the order they imply each other. */
export function verificationBadge(verification: Partial<VerificationLevels> | null | undefined): string {
  return LEVELS
    .map((level) => (verification?.[level] === true ? '\u2713' : '\u00b7'))
    .join('')
}

export function inspectAll(opts: { cwd?: string; kernelRoot?: string | null } = {}): AdapterInspection[] {
  return allAdapters(opts).map((a) => inspect(a, opts))
}
