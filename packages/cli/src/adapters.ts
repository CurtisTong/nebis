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

import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL, PILOT_HOSTS, SUPPORT_LEVELS, VERIFICATION, recallCapabilities } from './adapters-catalog.js'
export { BUILTIN_ADAPTERS, KNOWN_EXTERNAL, PILOT_HOSTS, SUPPORT_LEVELS, VERIFICATION } from './adapters-catalog.js'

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

function readIf(p: any) {
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

function isDirectory(p: any) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function readJsonIf(p: any) {
  const text = readIf(p)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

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
function envRoots(value: any) {
  const roots: any[] = []
  for (const dir of String(value ?? '').split(path.delimiter)) {
    if (dir.trim()) roots.push(path.resolve(dir))
  }
  return roots
}

function nodeModulesRoots(cwd: any, kernelRoot: any) {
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
export function discoverExternal({ cwd = process.cwd(), kernelRoot = null }: any = {}) {
  const found: any[] = []
  const seen = new Set()

  for (const nm of nodeModulesRoots(cwd, kernelRoot)) {
    if (!fs.existsSync(nm)) continue
    const candidates: any[] = []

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
      const manifest = readJsonIf(manifestPath)
      if (!manifest?.id || seen.has(manifest.id)) continue
      seen.add(manifest.id)
      found.push({
        ...manifest,
        mechanism: manifest.mechanism ?? 'plugin',
        source: 'external',
        packageDir: dir,
        // manifests carry paths as arrays of strings; the kernel wants resolvers
        projectFiles: Array.isArray(manifest.projectFiles)
          ? (cwd: any) => manifest.projectFiles.map((p: any) => path.join(cwd, p))
          : undefined,
        homeFiles: Array.isArray(manifest.homeFiles)
          ? (home: any) => manifest.homeFiles.map((p: any) => path.join(home, p))
          : undefined,
        projectDirs: Array.isArray(manifest.projectDirs)
          ? (cwd: any) => manifest.projectDirs.map((p: any) => path.join(cwd, p))
          : undefined,
        homeDirs: Array.isArray(manifest.homeDirs)
          ? (home: any) => manifest.homeDirs.map((p: any) => path.join(home, p))
          : undefined,
        packageName: readJsonIf(path.join(dir, 'package.json'))?.name ?? path.basename(dir),
        packageVersion: readJsonIf(path.join(dir, 'package.json'))?.version ?? null,
      })
    }
  }
  return found
}

/** All adapters this installation can see: builtin, then known-external, then third-party. */
export function allAdapters({ cwd = process.cwd(), kernelRoot = null }: any = {}) {
  const discovered = discoverExternal({ cwd, kernelRoot })
  const byId = new Map(discovered.map((a: any) => [a.id, a]))

  const builtin = BUILTIN_ADAPTERS.filter((a: any) => !byId.has(a.id)).map((a: any) => ({
    ...a,
    source: 'builtin',
    packageName: '@nebis/cli',
    packageVersion: readJsonIf(path.join(kernelRoot ?? '', 'package.json'))?.version ?? null,
  }))

  const known = KNOWN_EXTERNAL.map((stub: any) => {
    const installed = byId.get(stub.id)
    if (installed) {
      const declared = installed.capabilities && typeof installed.capabilities === 'object' ? installed.capabilities : {}
      return {
        ...installed,
        // 已安装清单可能早于新字段：内核随包声明的支持等级、能力与保护路径仍然成立。
        supportLevel: installed.supportLevel ?? stub.supportLevel,
        capabilities: { ...stub.capabilities, ...declared },
        protectedPaths: [...new Set([
          ...(Array.isArray(stub.protectedPaths) ? stub.protectedPaths : []),
          ...(Array.isArray(installed.protectedPaths) ? installed.protectedPaths : []),
        ])],
        // 内核注册表保留导出目录：旧版已安装清单未声明该字段时也不丢。
        exportTargets: installed.exportTargets ?? stub.exportTargets,
        // 同上：旧清单没有 `translator` 时沿用随包声明，未声明则落到 generic。
        translator: installed.translator ?? stub.translator,
      }
    }
    return { ...stub, source: 'external-missing', packageVersion: null, installed: false }
  })

  const knownIds = new Set(KNOWN_EXTERNAL.map((a: any) => a.id))
  const builtinIds = new Set(BUILTIN_ADAPTERS.map((a: any) => a.id))
  const thirdParty = discovered
    .filter((a: any) => !knownIds.has(a.id) && !builtinIds.has(a.id))
    .map((a: any) => ({ ...a, source: 'third-party' }))

  return [...builtin, ...known, ...thirdParty]
}

export function getAdapter(id: any, opts: any = {}) {
  return allAdapters(opts).find((a: any) => a.id === id || a.label === id) ?? null
}

/**
 * 一条观测是插件进程内写的（plugin），还是宿主执行的钩子写的（native-hook）。
 * 记录自带的 source 优先；老记录没有该字段时回退到 adapter 声明的 mechanism。
 * 未知 id 保持历史上的 native-hook 默认值。
 */
export function observationSource(row: any, mechanisms: any) {
  if (row?.source === 'plugin' || row?.source === 'native-hook' || row?.source === 'agent' || row?.source === 'human') {
    return row.source
  }
  return mechanisms?.get?.(row?.tool) === 'plugin' ? 'plugin' : 'native-hook'
}

/* ------------------------------------------------------------- inspect */

function plainObject(value: any) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function inspectMcpConfig(adapter: any, { cwd, home }: any) {
  const config = adapter.mcpConfig ?? {}
  const serversPath = Array.isArray(config.serversPath) && config.serversPath.length > 0
    ? config.serversPath
    : ['mcpServers']
  const serverName = typeof config.server === 'string' && config.server ? config.server : HOOK_MARKER
  const locations = [
    { scope: 'project', path: config.project?.(cwd) ?? null },
    { scope: 'user', path: config.user?.(home) ?? null },
  ].filter((location: any) => typeof location.path === 'string' && location.path)
  const entries: any[] = []
  for (const { scope, path: file } of locations) {
    if (!fs.existsSync(file)) continue
    const entry: any = {
      scope,
      path: file,
      configured: false,
      command: null,
      args: null,
      commandExists: null,
      problem: null,
    }
    let text: any
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (err: any) {
      entry.problem = `cannot read config: ${err.message}`
      entries.push(entry)
      continue
    }
    let parsed: any = {}
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text)
      } catch (err: any) {
        entry.problem = `invalid JSON: ${err.message}`
        entries.push(entry)
        continue
      }
    }
    if (!plainObject(parsed)) {
      entry.problem = 'config root is not a JSON object'
      entries.push(entry)
      continue
    }
    let container = parsed
    let badContainer = null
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
    if (missingContainer || !container || !(serverName in container)) {
      entries.push(entry)
      continue
    }
    const raw = container[serverName]
    if (!plainObject(raw)) {
      entry.problem = `${serversPath.join('.')}.${serverName} must be an object`
      entries.push(entry)
      continue
    }
    if (typeof raw.command !== 'string' || raw.command.trim() === '') {
      entry.problem = `${serversPath.join('.')}.${serverName}.command must be a non-empty string`
      entries.push(entry)
      continue
    }
    if (raw.args !== undefined && (!Array.isArray(raw.args) || !raw.args.every((arg: any) => typeof arg === 'string'))) {
      entry.problem = `${serversPath.join('.')}.${serverName}.args must be an array of strings`
      entries.push(entry)
      continue
    }
    entry.command = raw.command
    entry.args = Array.isArray(raw.args) ? raw.args : []
    if (path.isAbsolute(raw.command)) {
      entry.commandExists = fs.existsSync(raw.command)
      if (!entry.commandExists) {
        entry.problem = `command does not exist: ${raw.command}`
        entries.push(entry)
        continue
      }
    } else {
      entry.commandExists = null
    }
    entry.configured = true
    entries.push(entry)
  }
  const primary = entries.find((entry: any) => entry.configured && entry.problem === null) ?? null
  const firstProblem = entries.find((entry: any) => entry.problem !== null)?.problem ?? null
  return {
    summary: {
      configured: primary !== null,
      server: serverName,
      path: primary?.path ?? null,
      command: primary?.command ?? null,
      args: primary?.args ? primary.args.slice() : null,
      commandExists: primary ? primary.commandExists : null,
      problem: primary ? null : firstProblem,
      entries: entries.map(({ scope, path: file, configured, commandExists, problem }: any) => ({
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

export function inspect(adapter: any, { cwd = process.cwd(), home = os.homedir() }: any = {}) {
  const mcpConfig = adapter.mechanism === 'mcp' || adapter.mcpConfig
    ? inspectMcpConfig(adapter, { cwd, home })
    : null
  const mcpEntries = new Map((mcpConfig?.entries ?? []).map((entry: any) => [entry.path, entry]))
  const files = [
    ...(adapter.projectFiles?.(cwd) ?? []),
    ...(adapter.homeFiles?.(home) ?? []),
  ]
  const dirs = [
    ...(adapter.projectDirs?.(cwd) ?? []),
    ...(adapter.homeDirs?.(home) ?? []),
  ]
  const seen = [
    ...files.map((p: any) => {
      const text = readIf(p)
      if (mcpConfig) {
        const entry = mcpEntries.get(p)
        return { path: p, kind: 'file', exists: text !== null, configured: entry?.configured === true }
      }
      return { path: p, kind: 'file', exists: text !== null, configured: text !== null && text.includes(HOOK_MARKER) }
    }),
    ...dirs.map((p: any) => {
      const exists = isDirectory(p)
      return { path: p, kind: 'dir', exists, configured: exists }
    }),
  ]

  let status: any
  if (mcpConfig) {
    if (mcpConfig.summary.configured) status = 'configured'
    else if (mcpConfig.summary.entries.length > 0) {
      status = mcpConfig.summary.entries.some((entry: any) => entry.problem !== null)
        ? 'mcp-config-invalid'
        : 'present-but-unconfigured'
    } else if (adapter.source === 'external-missing') status = 'plugin-not-installed'
    else status = 'absent'
  } else if (seen.some((s: any) => s.configured)) status = 'configured'
  else if (seen.some((s: any) => s.exists)) status = 'present-but-unconfigured'
  else if (adapter.source === 'external-missing') status = 'plugin-not-installed'
  else if (adapter.mechanism === 'plugin') status = 'plugin-installed-unconfigured'
  else status = 'absent'

  // What the kernel measured wins; a third-party manifest may declare its own.
  // Absent both, the honest answer is "nothing verified" — a tier alone reads as
  // a promise the kernel has not checked.
  // 完整事件组合已在桌面运行时验证。只有 Stop 的旧安装仍按原有能力报告。
  const desktop = adapter.id === 'zcode' && files.some((file: any) => {
    const hooks = readJsonIf(file)?.hooks
    return hooks?.enabled === true && ['UserPromptSubmit', 'PostToolUseFailure', 'Stop'].every((name: any) => {
      const groups = hooks.events?.[name]
      return Array.isArray(groups) && groups.some((group: any) => group?.enabled !== false && !group?.matcher &&
        Array.isArray(group?.hooks) && group.hooks.some((h: any) => h?.type === 'command' && h.enabled !== false &&
          /nebis(?:\.mjs|\.cmd|\.exe)?['"]?\s+hook\s+--tool\s+zcode\b/.test(h.command)))
    })
  })
  const measured = desktop ? {
    tier: 'T0*',
    supportLevel: 'verified-auxiliary',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '4.2.0',
    testedAt: '2026-12-21',
    verifiedOn: 'ZCode 4.2.0 (0.18.4 desktop surface, isolated user hooks and loopback model stub)',
    gaps: ['Project hooks require a separate trust review. Verification describes this event combination, not local activation.'],
  } : (VERIFICATION as any)[adapter.id] ?? null
  const declared = measured ? measured.levels : adapter.verification
  const verification: any = {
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
    for (const level of ['schema', 'runtime', 'events', 'e2e']) {
      if (!verification[level] && !gaps.some((gap: any) => gap.toLowerCase().includes(level))) {
        gaps.push(`${level}: not verified`)
      }
    }
  }

  const recall = Object.hasOwn(recallCapabilities, adapter.id) ? (recallCapabilities as any)[adapter.id] : { gap: 'No confirmed task hook.' }
  const supportLevel = measured?.supportLevel ?? adapter.supportLevel ?? 'unverified'
  const support = (SUPPORT_LEVELS as any)[supportLevel] ?? SUPPORT_LEVELS.unverified
  const supportEvidence = Array.isArray(measured?.evidence)
    ? measured.evidence.map((entry: any) => ({ ...entry }))
    : []
  return {
    id: adapter.id,
    label: adapter.label,
    supportLevel,
    supportLabel: support.label,
    supportLabelZh: support.labelZh,
    tier: adapter.tier,
    mechanism: adapter.mechanism,
    autoRecall: { supported: Boolean(recall.event), event: recall.event ?? null, optIn: recall.optIn ?? null, gap: recall.gap ?? null },
    source: adapter.source,
    packageName: adapter.packageName,
    packageVersion: adapter.packageVersion,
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
    verified: ['schema', 'runtime', 'events', 'e2e'].filter((level: any) => verification[level]).length,
    ...(mcpConfig ? { mcp: mcpConfig.summary } : {}),
  }
}

/** `✓✓✓·` — the four levels in the order they imply each other. */
export function verificationBadge(verification: any) {
  return ['schema', 'runtime', 'events', 'e2e']
    .map((level: any) => (verification?.[level] === true ? '\u2713' : '\u00b7'))
    .join('')
}

export function inspectAll(opts: any = {}) {
  return allAdapters(opts).map((a: any) => inspect(a, opts))
}
