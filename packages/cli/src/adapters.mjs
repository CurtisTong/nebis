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
 * A `false` level carries a `gaps` sentence saying what is missing, so "not
 * verified" is never mistaken for "verified and fine".
 */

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

// 任务前注入和轮次结束记录分开报告。这里描述可用契约，不推断本机已启用或授信。
const recallCapabilities = {
  'claude-code': { event: 'UserPromptSubmit', optIn: 'nebis setup --tool claude-code --write' },
  zcode: { event: 'UserPromptSubmit', optIn: 'nebis setup --tool zcode --write' },
  codex: {
    event: 'UserPromptSubmit', optIn: 'nebis setup --tool codex --write, then trust both hooks in /hooks',
    gap: 'Codex command schema checked. Prompt injection needs separate /hooks trust and a live session check.',
  },
  cursor: { gap: 'No confirmed beforeSubmitPrompt output for model context. Use nebis recall manually.' },
  opencode: {
    event: 'experimental.chat.messages.transform (1.x)', optIn: 'NEBIS_OPENCODE_AUTO_RECALL=1',
    gap: 'OpenCode 1.x only. No confirmed pre-request context injection contract for the 2.x event subscriber.',
  },
  'deepseek-harness': {
    event: 'agent/pre-step', optIn: 'autoRecall: true in @nebis/dsh config',
    gap: 'Requires the DSH enter decision with user messages. Tested with local middleware fixtures.',
  },
  workbuddy: {
    gap: 'MCP-only desktop host: no pre-request context injection or hooks; the model must call recall/capture through the nebis-workbuddy skill or project instruction.',
  },
}

// `translator` 是 hook.mjs 里 translator 注册表的键（claude / zcode / generic）。
// 原生 Hook 载荷由哪个 translator 解释，是 adapter descriptor 的属性，内核不按宿主 id 分支；
// 未声明或声明了未知值的 descriptor 落到 generic。
export const BUILTIN_ADAPTERS = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    tier: 'T0',
    mechanism: 'config',
    translator: 'claude',
    binary: 'claude',
    capabilities: { taskIds: true, skillRead: true, promptSubmit: true, autoRecall: true },
    resume: 'Stop hook exit code 2 continues the conversation',
    projectFiles: (cwd) => [path.join(cwd, '.claude', 'settings.json')],
    homeFiles: (home) => [path.join(home, '.claude', 'settings.json')],
    wire: {
      project: (cwd) => path.join(cwd, '.claude', 'settings.json'),
      user: (home) => path.join(home, '.claude', 'settings.json'),
      events: ['SessionEnd', 'UserPromptSubmit', 'PostToolUse'],
      hooksPath: ['hooks'],
      recallNote: 'Record managed SKILL.md reads and return up to 3 local matches on UserPromptSubmit.',
      // `disableAllHooks: true` is the user's explicit global opt-out.
      enableSwitch: { path: ['disableAllHooks'], off: true, reason: 'Claude Code disableAllHooks is true.' },
    },
    exportTargets: { project: ['.claude', 'skills'], user: ['.claude', 'skills'] },
    notes: ['no native memory — notes live in the nebis store'],
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    tier: 'T0',
    mechanism: 'config',
    translator: 'generic',
    capabilities: { taskIds: true, promptSubmit: true, autoRecall: true },
    resume: 'Stop hook returning decision:"block" continues',
    projectFiles: (cwd) => [path.join(cwd, '.codex', 'config.toml'), path.join(cwd, '.codex', 'hooks.json')],
    homeFiles: (home) => [path.join(home, '.codex', 'config.toml'), path.join(home, '.codex', 'hooks.json')],
    // Wiring goes to hooks.json, not config.toml: the merge stays pure JSON
    // and a TOML round-trip (which would need a parser) is avoided entirely.
    wire: {
      project: (cwd) => path.join(cwd, '.codex', 'hooks.json'),
      user: (home) => path.join(home, '.codex', 'hooks.json'),
      events: ['SessionEnd', 'UserPromptSubmit'],
      hooksPath: ['hooks'],
      strictTaskHooks: true,
      recallNote: 'Return local matches on UserPromptSubmit. Review both prompt and session hooks in /hooks.',
      // Codex runs an untrusted hook as a silent no-op until /hooks is reviewed.
      trust: {
        user: true,
        project: true,
        plan: 'run /hooks in Codex to trust it; trust follows the command, so re-trust after a --command change',
        hint: {
          en: 'Use /hooks in Codex to trust UserPromptSubmit and SessionEnd. Review trust after command changes.',
          zh: '请在 Codex 的 /hooks 中审查并信任 UserPromptSubmit 和 SessionEnd。命令变更后需重新审查。',
        },
      },
    },
    exportTargets: { project: ['.codex', 'skills'], user: ['.codex', 'skills'] },
    notes: [
      'parsed by Codex 0.172.0 hooks/list: eventName sessionEnd, handlerType command, no warnings',
      'SessionEnd is clamped to 3s, so wiring uses timeout: 3',
      'does not run until trusted in /hooks: a marker hook wrote nothing before trust, under a real codex exec',
      'trust is bound to the command hash, so a new --command needs re-trusting',
      'rollout transcripts verified: payload.content/input_text, tool-output exit_code, token_count totals',
      'builds older than the hooks default need [features] hooks = true in config.toml',
    ],
  },
  {
    id: 'cursor',
    label: 'Cursor',
    tier: 'T0',
    mechanism: 'config',
    translator: 'generic',
    capabilities: {},
    resume: 'stop hook followup_message (loop_limit defaults to 5)',
    projectFiles: (cwd) => [path.join(cwd, '.cursor', 'hooks.json')],
    homeFiles: (home) => [path.join(home, '.cursor', 'hooks.json')],
    wire: {
      project: (cwd) => path.join(cwd, '.cursor', 'hooks.json'),
      user: (home) => path.join(home, '.cursor', 'hooks.json'),
      hooksPath: ['hooks'],
    },
    exportTargets: { project: ['.cursor', 'skills'], user: ['.cursor', 'skills'] },
    notes: [
      'schema per vendor docs: version 1 + flat hooks.sessionEnd[{command}]; not run on an install',
      'hooks fail open by default — absence of output is not evidence of a run',
    ],
  },
  {
    id: 'zcode',
    label: 'ZCode',
    tier: 'T0*',
    mechanism: 'config',
    translator: 'zcode',
    capabilities: { taskIds: true, skillRead: true, promptSubmit: true, promptIngest: true, autoRecall: true },
    resume: 'Stop hook block, at most 3 consecutive times',
    projectFiles: (cwd) => [path.join(cwd, '.zcode', 'config.json')],
    homeFiles: (home) => [path.join(home, '.zcode', 'cli', 'config.json')],
    wire: {
      project: (cwd) => path.join(cwd, '.zcode', 'config.json'),
      user: (home) => path.join(home, '.zcode', 'cli', 'config.json'),
      events: ['Stop', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure'],
      hooksPath: ['hooks', 'events'],
      recallNote: 'Record managed SKILL.md reads and return up to 3 local matches on UserPromptSubmit and collect correction and failure fingerprints.',
      // ZCode nests hook groups under hooks.events and defaults hooks to disabled.
      enableSwitch: {
        path: ['hooks', 'enabled'], off: false, on: true, reason: 'ZCode hooks.enabled is false.',
        planReason: 'ZCode hooks.enabled is false; enable hooks in ZCode Settings before wiring (nebis will not override a global opt-out)',
      },
      trust: {
        user: false,
        project: true,
        plan: 'review workspace hook trust in ZCode Settings before use',
        hint: {
          en: 'Review workspace hook trust in ZCode Settings. Setup never grants trust.',
          zh: '请在 ZCode 设置中审查工作区钩子信任，setup 不会自动授信。',
        },
      },
      // The host-specific strategy internals in wire.mjs read these flags
      // instead of branching on the adapter id.
      legacyCommandAccept: true,
      unwireArgs: true,
      pruneOwnHooksOnly: true,
      originReceipt: true,
    },
    exportTargets: { project: ['.zcode', 'skills'], user: ['.zcode', 'skills'] },
    notes: [
      'no SessionEnd hook — session-level reflection is unavailable, only per-turn',
      'Stop alone only sees the final reply. Use --apply --tool zcode --auto-recall for prompt context, explicit corrections and tool failures.',
      'ZCode 4.2.0 desktop surface verified with a local model stub. Review project hooks in Settings before use.',
    ],
  },
  {
    id: 'workbuddy',
    label: 'WorkBuddy',
    tier: 'T1',
    mechanism: 'mcp',
    capabilities: {},
    resume: 'MCP tools only — recall/capture are model-called; no automatic hook capture',
    projectFiles: (cwd) => [path.join(cwd, '.workbuddy', 'mcp.json')],
    homeFiles: (home) => [path.join(home, '.workbuddy', 'mcp.json')],
    mcpConfig: {
      project: (cwd) => path.join(cwd, '.workbuddy', 'mcp.json'),
      user: (home) => path.join(home, '.workbuddy', 'mcp.json'),
      serversPath: ['mcpServers'],
      server: 'nebis',
      host: 'workbuddy',
      defaultScope: 'user',
      reloadNote:
        'Reload or restart WorkBuddy; on first connect click 信任 in MCP 服务管理 and confirm the connection turns green (project-level first use may require workspace trust/approval).',
      setup: {
        en: {
          title: 'WorkBuddy desktop setup:',
          lines: [
            '- User-level config: ~/.workbuddy/mcp.json (default; one personal store across tasks)',
            '- Project-level config: <workspace>/.workbuddy/mcp.json (this workspace only; the first connection may need confirmation/approval in WorkBuddy)',
            '- In WorkBuddy open Sidebar → Plugins → MCP Servers → Configure MCP, paste the JSON above, save, then click Trust on the first connection in My MCP and confirm the status turns green; reload or restart WorkBuddy if needed.',
            '- Custom MCP can be disabled in Security Center; if the tools do not appear, check Security Center / tool controls.',
          ],
        },
        zh: {
          title: 'WorkBuddy 桌面端接入：',
          lines: [
            '- 用户级配置：~/.workbuddy/mcp.json（默认；所有任务复用同一份个人资产）',
            '- 项目级配置：<工作区>/.workbuddy/mcp.json（仅当前工作区；首次连接可能需要在 WorkBuddy 中确认/审批）',
            '- 在 WorkBuddy 侧边栏「插件 → MCP 服务器 → 配置 MCP」粘贴上面的 JSON，保存后在「我的 MCP」首次连接需点击「信任」，确认状态变绿；必要时重新加载或重启 WorkBuddy。',
            '- 自定义 MCP 可能被安全中心的开关禁用；如果工具未出现，先检查安全中心/工具管控。',
          ],
        },
      },
    },
    pack: {
      id: 'workbuddy',
      builtinSkill: { name: 'nebis-workbuddy', dir: ['hosts', 'workbuddy', 'nebis-workbuddy'] },
      instruction: {
        source: ['hosts', 'workbuddy', 'workbuddy-project-instruction.md'],
        name: 'workbuddy-project-instruction.md',
      },
      frontmatter: [
        ['display_name', 'name'],
        ['display_name_en', 'name'],
        ['description_zh', 'description'],
        ['description_en', 'description'],
        ['version', 'packageVersion'],
        ['author', 'nebis'],
      ],
    },
    // 暂不声明 exportTargets：实机确认 WorkBuddy 办公任务是否读取本地 Skill 目录后再加。
    notes: [
      'MCP-only host: no automatic hooks; recall/capture require a call by the model',
      'User-level config: ~/.workbuddy/mcp.json; project-level: <workspace>/.workbuddy/mcp.json',
      'Verified on WorkBuddy 5.13.2 desktop: first connect needs clicking 信任 in MCP 服务管理, then 3/3 tools show green',
      'Each task runs in ~/WorkBuddy/<timestamp> without a repo marker; user-scope memory stays recallable there',
      'Skill upload accepts a zip whose root is SKILL.md (+ references/); installed under ~/.workbuddy/skills/<name> after security scan',
    ],
  },
]

function readIf(p) {
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function readJsonIf(p) {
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
function envRoots(value) {
  const roots = []
  for (const dir of String(value ?? '').split(path.delimiter)) {
    if (dir.trim()) roots.push(path.resolve(dir))
  }
  return roots
}

function nodeModulesRoots(cwd, kernelRoot) {
  const roots = new Set()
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
export function discoverExternal({ cwd = process.cwd(), kernelRoot = null } = {}) {
  const found = []
  const seen = new Set()

  for (const nm of nodeModulesRoots(cwd, kernelRoot)) {
    if (!fs.existsSync(nm)) continue
    const candidates = []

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
          ? (cwd) => manifest.projectFiles.map((p) => path.join(cwd, p))
          : undefined,
        homeFiles: Array.isArray(manifest.homeFiles)
          ? (home) => manifest.homeFiles.map((p) => path.join(home, p))
          : undefined,
        projectDirs: Array.isArray(manifest.projectDirs)
          ? (cwd) => manifest.projectDirs.map((p) => path.join(cwd, p))
          : undefined,
        homeDirs: Array.isArray(manifest.homeDirs)
          ? (home) => manifest.homeDirs.map((p) => path.join(home, p))
          : undefined,
        packageName: readJsonIf(path.join(dir, 'package.json'))?.name ?? path.basename(dir),
        packageVersion: readJsonIf(path.join(dir, 'package.json'))?.version ?? null,
      })
    }
  }
  return found
}

/** Adapters we publish but do not bundle. Listed so doctor can report them missing. */
export const KNOWN_EXTERNAL = [
  {
    id: 'deepseek-harness',
    label: 'DeepSeek Harness',
    tier: 'T1',
    mechanism: 'plugin',
    translator: 'generic',
    capabilities: { promptSubmit: true },
    // 受保护的宿主配置树。声明在这里而不是风控模块，宿主未安装时也照样生效。
    protectedPaths: ['/.dsh/profiles/', '.dsh/profiles/'],
    packageName: '@nebis/dsh',
    // 技能导出目录（相对 cwd / home）。宿主未安装时也照样列出目标。
    exportTargets: { project: ['.dsh', 'skills'], user: ['.dsh', 'skills'] },
    resume: 'Cordis plugin on session/event (turn/end), or schedule_create for a timed batch',
    notes: [
      'no hooks.json surface — a plugin is required',
      'measured on DSH 0.2.2-rc.5: agent/turn-stopping carries { turn, signal } only; session/event carries session.header.id and the surface events',
      'a tool/result failure is data.error; a record is written once per turn/end',
    ],
  },
  {
    id: 'opencode',
    label: 'opencode',
    tier: 'T1',
    mechanism: 'plugin',
    translator: 'generic',
    capabilities: { promptSubmit: true },
    packageName: '@nebis/opencode',
    exportTargets: { project: ['.opencode', 'skill'], user: ['.config', 'opencode', 'skill'] },
    // `adapters --apply` installs this file, so `doctor` has to look at the
    // same paths or the two commands disagree about whether it is installed.
    projectFiles: (cwd) => [path.join(cwd, '.opencode', 'plugin', 'nebis.js')],
    homeFiles: (home) => [path.join(home, '.config', 'opencode', 'plugin', 'nebis.js')],
    resume: 'no blocking end-of-turn hook — records on session execution end or session.idle, or use an external scheduler',
    notes: [
      'plugin verified on opencode 2.5.0: { id, setup } + event.subscribe for session.execution.* and session.idle, session.context({sessionID}) → flat {type,text} / {type,content,tokens}',
      'a headless `opencode run` emits execution.succeeded but never session.idle, so both ends of a turn are subscribed and deduped',
      '1.x path kept for compatibility (server() + session.messages({path:{id}}) → {data:[{info,parts}]}), not re-measured against a 1.x host',
      'plugin: process-internal JS, spawns the kernel on a turn boundary',
      'a failing bash call is status "completed" with metadata.exit',
    ],
  },
]

/**
 * What has actually been exercised, by adapter id.
 *
 * One table rather than a field on each entry, because an installed package is
 * discovered from its own `nebis-adapter.json` and never passes through the
 * builtin/stub definitions — the same row would otherwise say 4/4 when the stub
 * was listed and 0/4 when the package was installed. A third-party manifest may
 * declare its own levels; this table is what the kernel itself has measured.
 */
export const VERIFICATION = {
  'claude-code': {
    tier: 'T0',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '2.1.332',
    testedAt: '2026-12-21',
    verifiedOn: 'Claude Code 2.1.332 (real `claude -p` SessionEnd; native transcript)',
    gaps: [],
  },
  codex: {
    tier: 'T0',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '0.172.0',
    testedAt: '2026-12-21',
    verifiedOn:
      'codex-cli 0.172.0 (a `/hooks`-trusted run recorded a native-hook record end to end, no bypass flag)',
    // First use on a machine still needs `/hooks` trust — Codex runs an untrusted
    // hook as a no-op and says nothing. That is a setup step, not a gap in what
    // the adapter can do, so it belongs in the notes and not here.
    gaps: [],
  },
  cursor: {
    tier: 'T0',
    levels: { schema: false, runtime: false, events: false, e2e: false },
    testedVersion: null,
    testedAt: null,
    verifiedOn: null,
    gaps: [
      'schema: no Cursor install was available: the schema follows the vendor docs and nothing has been run',
      'runtime: no Cursor install was available to run the wired hook',
      'events: no Cursor install was available to inspect the payload fields the kernel reads',
      'e2e: no Cursor install was available to run an end-to-end session',
    ],
  },
  zcode: {
    tier: 'T0*',
    levels: { schema: true, runtime: true, events: false, e2e: false },
    testedVersion: '0.18.0',
    testedAt: '2026-12-21',
    verifiedOn: 'ZCode 0.18.0 (real `zcode -p` Stop payload recorded)',
    gaps: [
      'events: Stop alone lacks tool results and corrections. Opt into UserPromptSubmit and PostToolUseFailure with --auto-recall.',
      'e2e: the legacy Stop-only configuration cannot capture learnable failures by itself',
    ],
  },
  'deepseek-harness': {
    tier: 'T1',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '0.2.2-rc.5',
    testedAt: '2026-12-21',
    verifiedOn: 'DeepSeek Harness 0.2.2-rc.5 (plugin on session/event, a real turn recorded)',
    gaps: [],
  },
  opencode: {
    tier: 'T1',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '2.5.0',
    testedAt: '2026-12-21',
    verifiedOn: 'opencode 2.5.0 ({ id, setup } + event.subscribe + session.context); the 1.x server() path is kept but not re-measured',
    gaps: [],
  },
  workbuddy: {
    tier: 'T1',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '5.13.2',
    testedAt: '2026-12-21',
    verifiedOn:
      'WorkBuddy 5.13.2 desktop (real mcp.json accepted and nebis shown green with 3/3 tools; real capture recorded; accepted proposal exported and skills uploaded, then recalled in the next task)',
    gaps: [],
  },
}

/** All adapters this installation can see: builtin, then known-external, then third-party. */
export function allAdapters({ cwd = process.cwd(), kernelRoot = null } = {}) {
  const discovered = discoverExternal({ cwd, kernelRoot })
  const byId = new Map(discovered.map((a) => [a.id, a]))

  const builtin = BUILTIN_ADAPTERS.filter((a) => !byId.has(a.id)).map((a) => ({
    ...a,
    source: 'builtin',
    packageName: '@nebis/cli',
    packageVersion: readJsonIf(path.join(kernelRoot ?? '', 'package.json'))?.version ?? null,
  }))

  const known = KNOWN_EXTERNAL.map((stub) => {
    const installed = byId.get(stub.id)
    if (installed) {
      const declared = installed.capabilities && typeof installed.capabilities === 'object' ? installed.capabilities : {}
      return {
        ...installed,
        // 已安装清单可能早于新字段：内核随包声明的能力与保护路径仍然成立。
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

  const knownIds = new Set(KNOWN_EXTERNAL.map((a) => a.id))
  const builtinIds = new Set(BUILTIN_ADAPTERS.map((a) => a.id))
  const thirdParty = discovered
    .filter((a) => !knownIds.has(a.id) && !builtinIds.has(a.id))
    .map((a) => ({ ...a, source: 'third-party' }))

  return [...builtin, ...known, ...thirdParty]
}

export function getAdapter(id, opts = {}) {
  return allAdapters(opts).find((a) => a.id === id || a.label === id) ?? null
}

/**
 * 一条观测是插件进程内写的（plugin），还是宿主执行的钩子写的（native-hook）。
 * 记录自带的 source 优先；老记录没有该字段时回退到 adapter 声明的 mechanism。
 * 未知 id 保持历史上的 native-hook 默认值。
 */
export function observationSource(row, mechanisms) {
  if (row?.source === 'plugin' || row?.source === 'native-hook' || row?.source === 'agent' || row?.source === 'human') {
    return row.source
  }
  return mechanisms?.get?.(row?.tool) === 'plugin' ? 'plugin' : 'native-hook'
}

/* ------------------------------------------------------------- inspect */

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function inspectMcpConfig(adapter, { cwd, home }) {
  const config = adapter.mcpConfig ?? {}
  const serversPath = Array.isArray(config.serversPath) && config.serversPath.length > 0
    ? config.serversPath
    : ['mcpServers']
  const serverName = typeof config.server === 'string' && config.server ? config.server : HOOK_MARKER
  const locations = [
    { scope: 'project', path: config.project?.(cwd) ?? null },
    { scope: 'user', path: config.user?.(home) ?? null },
  ].filter((location) => typeof location.path === 'string' && location.path)
  const entries = []
  for (const { scope, path: file } of locations) {
    if (!fs.existsSync(file)) continue
    const entry = {
      scope,
      path: file,
      configured: false,
      command: null,
      args: null,
      commandExists: null,
      problem: null,
    }
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (err) {
      entry.problem = `cannot read config: ${err.message}`
      entries.push(entry)
      continue
    }
    let parsed = {}
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text)
      } catch (err) {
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
    if (raw.args !== undefined && (!Array.isArray(raw.args) || !raw.args.every((arg) => typeof arg === 'string'))) {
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

export function inspect(adapter, { cwd = process.cwd(), home = os.homedir() } = {}) {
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

  let status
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
    const hooks = readJsonIf(file)?.hooks
    return hooks?.enabled === true && ['UserPromptSubmit', 'PostToolUseFailure', 'Stop'].every((name) => {
      const groups = hooks.events?.[name]
      return Array.isArray(groups) && groups.some((group) => group?.enabled !== false && !group?.matcher &&
        Array.isArray(group?.hooks) && group.hooks.some((h) => h?.type === 'command' && h.enabled !== false &&
          /nebis(?:\.mjs|\.cmd|\.exe)?['"]?\s+hook\s+--tool\s+zcode\b/.test(h.command)))
    })
  })
  const measured = desktop ? {
    tier: 'T0*',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '4.2.0',
    testedAt: '2026-12-21',
    verifiedOn: 'ZCode 4.2.0 (0.18.4 desktop surface, isolated user hooks and loopback model stub)',
    gaps: ['Project hooks require a separate trust review. Verification describes this event combination, not local activation.'],
  } : VERIFICATION[adapter.id] ?? null
  const declared = measured ? measured.levels : adapter.verification
  const verification = {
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
      if (!verification[level] && !gaps.some((gap) => gap.toLowerCase().includes(level))) {
        gaps.push(`${level}: not verified`)
      }
    }
  }

  const recall = Object.hasOwn(recallCapabilities, adapter.id) ? recallCapabilities[adapter.id] : { gap: 'No confirmed task hook.' }
  return {
    id: adapter.id,
    label: adapter.label,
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
    gaps,
    // How many of the four levels hold. `4/4` and `1/4` are the numbers a reader
    // compares; the booleans are what a script branches on.
    verified: ['schema', 'runtime', 'events', 'e2e'].filter((level) => verification[level]).length,
    ...(mcpConfig ? { mcp: mcpConfig.summary } : {}),
  }
}

/** `✓✓✓·` — the four levels in the order they imply each other. */
export function verificationBadge(verification) {
  return ['schema', 'runtime', 'events', 'e2e']
    .map((level) => (verification?.[level] === true ? '\u2713' : '\u00b7'))
    .join('')
}

export function inspectAll(opts = {}) {
  return allAdapters(opts).map((a) => inspect(a, opts))
}
