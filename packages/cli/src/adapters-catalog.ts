import path from 'node:path'

export type SupportLevelName = 'committed' | 'verified-auxiliary' | 'preview' | 'unverified'

export interface SupportLevelInfo {
  label: string
  labelZh: string
  definition: string
}

export interface AdapterCapabilities {
  taskIds?: boolean
  skillRead?: boolean
  promptSubmit?: boolean
  promptIngest?: boolean
  autoRecall?: boolean
}

export interface AdapterEnableSwitch {
  path: string[]
  off?: boolean | string
  on?: boolean | string
  reason?: string
  planReason?: string
}

export interface AdapterTrust {
  user?: boolean
  project?: boolean
  plan?: string
  hint?: { en: string; zh: string }
  [key: string]: unknown
}

export interface AdapterWire {
  project?: (root: string) => string
  user?: (root: string) => string
  events?: string[]
  hooksPath?: string[]
  recallNote?: string
  strictTaskHooks?: boolean
  enableSwitch?: AdapterEnableSwitch
  trust?: AdapterTrust
  legacyCommandAccept?: boolean
  unwireArgs?: boolean
  pruneOwnHooksOnly?: boolean
  originReceipt?: boolean
}

export interface AdapterMcpConfig {
  project?: (root: string) => string
  user?: (root: string) => string
  serversPath?: string[]
  server?: string
  host?: string
  defaultScope?: string
  reloadNote?: string
  setup?: { en: { title: string; lines: string[] }; zh: { title: string; lines: string[] } }
}

export interface AdapterPack {
  id: string
  builtinSkill?: { name: string; dir: string[] }
  instruction?: { source: string[]; name: string }
  frontmatter?: Array<[string, string]>
}

export interface AdapterExportTargets {
  project: string[]
  user: string[]
}

export interface VerificationLevels {
  schema: boolean
  runtime: boolean
  events: boolean
  e2e: boolean
  [key: string]: boolean
}

export interface VerificationEvidenceEntry {
  version: string
  date: string
  command: string
  result: string
  model: string
  sanitized: boolean
  [key: string]: unknown
}

export interface VerificationEntry {
  tier: string | null
  supportLevel: string
  levels: VerificationLevels
  testedVersion: string | null
  testedAt: string | null
  verifiedOn: string | null
  evidence: VerificationEvidenceEntry[]
  gaps: string[]
}

export interface Adapter {
  id: string
  label: string
  supportLevel?: string
  tier?: string | null
  mechanism?: string
  translator?: string
  binary?: string
  capabilities?: AdapterCapabilities
  resume?: string
  projectFiles?: (root: string) => string[]
  homeFiles?: (root: string) => string[]
  projectDirs?: (root: string) => string[]
  homeDirs?: (root: string) => string[]
  wire?: AdapterWire
  exportTargets?: AdapterExportTargets
  mcpConfig?: AdapterMcpConfig
  pack?: AdapterPack
  notes?: string[]
  packageName?: string
  packageVersion?: string | null
  protectedPaths?: string[]
  source?: string
  installed?: boolean
  verification?: Partial<VerificationLevels>
  verifiedOn?: string | null
  testedVersion?: string | null
  testedAt?: string | null
  gaps?: string[]
  evidence?: VerificationEvidenceEntry[]
  packageDir?: string
  [key: string]: unknown
}

export interface RecallCapability {
  event?: string
  optIn?: string
  gap?: string
}

export type HostCapabilityLevel = 'H0' | 'H0*' | 'H1'

/**
 * Map a host adapter capability tier (or legacy T0/T0*\/T1 alias) to the
 * non-colliding host capability level (`H0`/`H0*`/`H1`), keeping proposal
 * verification gate tiers (`T0–T3`) strictly separate.
 */
export function hostCapabilityLevelOf(tier: unknown): HostCapabilityLevel | null {
  if (tier === 'H0' || tier === 'T0') return 'H0'
  if (tier === 'H0*' || tier === 'T0*') return 'H0*'
  if (tier === 'H1' || tier === 'T1') return 'H1'
  return null
}

// Host support levels are intentionally separate from capability levels
// (`H0`/`H0*`/`H1`, legacy JSON alias `tier`: `T0`/`T0*`/`T1`):
// a capability level says what a host can do; a support level says what nebis
// has actually exercised and promises to keep working. `committed` requires
// real-host E2E evidence (trigger -> capture -> process -> return) recorded in VERIFICATION.
export const SUPPORT_LEVELS: Record<SupportLevelName, SupportLevelInfo> = {
  committed: {
    label: 'Official commitment',
    labelZh: '正式承诺',
    definition: 'First-batch stable pilot host; real-host trigger, capture, process and return evidence recorded.',
  },
  'verified-auxiliary': {
    label: 'Verified auxiliary',
    labelZh: '已验证辅助',
    definition: 'Has recorded verification evidence but is not one of the first-batch stable pilot commitments.',
  },
  preview: {
    label: 'Preview (config only)',
    labelZh: '预览（仅配置生成）',
    definition: 'Configuration generation is available from documented host schema; no real host run has been observed.',
  },
  unverified: {
    label: 'Unverified',
    labelZh: '未验证',
    definition: 'Listed for discovery only; neither runtime behaviour nor the configuration schema has been verified locally.',
  },
}

/** The first-batch stable pilot hosts from P0-06. */
export const PILOT_HOSTS = ['claude-code', 'codex', 'opencode']

// 任务前注入和轮次结束记录分开报告。这里描述可用契约，不推断本机已启用或授信。
export const recallCapabilities: Record<string, RecallCapability> = {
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
    gap: 'Opt-in via autoRecall: true; verified on DSH 0.4.0-rc.1 desktop session with @nebis/dsh@0.6.6 + @nebis/cli@0.6.9 (3 memories injected into stats/recalls) and local middleware fixtures.',
  },
  workbuddy: {
    gap: 'MCP-only desktop host: no pre-request context injection or hooks; the model must call recall/capture through the nebis-workbuddy skill or project instruction.',
  },
}

// `translator` 是 hook.mjs 里 translator 注册表的键（claude / zcode / generic）。
// 原生 Hook 载荷由哪个 translator 解释，是 adapter descriptor 的属性，内核不按宿主 id 分支；
// 未声明或声明了未知值的 descriptor 落到 generic。
export const BUILTIN_ADAPTERS: Adapter[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    supportLevel: 'committed',
    tier: 'T0',
    mechanism: 'config',
    translator: 'claude',
    binary: 'claude',
    capabilities: { taskIds: true, skillRead: true, promptSubmit: true, autoRecall: true },
    resume: 'Stop hook exit code 2 continues the conversation',
    projectFiles: (cwd: string) => [path.join(cwd, '.claude', 'settings.json')],
    homeFiles: (home: string) => [path.join(home, '.claude', 'settings.json')],
    wire: {
      project: (cwd: string) => path.join(cwd, '.claude', 'settings.json'),
      user: (home: string) => path.join(home, '.claude', 'settings.json'),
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
    supportLevel: 'committed',
    tier: 'T0',
    mechanism: 'config',
    translator: 'generic',
    capabilities: { taskIds: true, promptSubmit: true, autoRecall: true },
    resume: 'Stop hook returning decision:"block" continues',
    projectFiles: (cwd: string) => [path.join(cwd, '.codex', 'config.toml'), path.join(cwd, '.codex', 'hooks.json')],
    homeFiles: (home: string) => [path.join(home, '.codex', 'config.toml'), path.join(home, '.codex', 'hooks.json')],
    // Wiring goes to hooks.json, not config.toml: the merge stays pure JSON
    // and a TOML round-trip (which would need a parser) is avoided entirely.
    wire: {
      project: (cwd: string) => path.join(cwd, '.codex', 'hooks.json'),
      user: (home: string) => path.join(home, '.codex', 'hooks.json'),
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
      'parsed by Codex 0.179.0 hooks/list: eventName sessionEnd/userPromptSubmit, handlerType command, no warnings',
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
    supportLevel: 'preview',
    // Preview only: no capability tier is shown as a commitment until a real
    // Cursor session has been exercised.
    tier: null,
    mechanism: 'config',
    translator: 'generic',
    capabilities: {},
    resume: 'stop hook followup_message (loop_limit defaults to 5)',
    projectFiles: (cwd: string) => [path.join(cwd, '.cursor', 'hooks.json')],
    homeFiles: (home: string) => [path.join(home, '.cursor', 'hooks.json')],
    wire: {
      project: (cwd: string) => path.join(cwd, '.cursor', 'hooks.json'),
      user: (home: string) => path.join(home, '.cursor', 'hooks.json'),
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
    supportLevel: 'verified-auxiliary',
    tier: 'T0*',
    mechanism: 'config',
    translator: 'zcode',
    capabilities: { taskIds: true, skillRead: true, promptSubmit: true, promptIngest: true, autoRecall: true },
    resume: 'Stop hook block, at most 3 consecutive times',
    projectFiles: (cwd: string) => [path.join(cwd, '.zcode', 'config.json')],
    homeFiles: (home: string) => [path.join(home, '.zcode', 'cli', 'config.json')],
    wire: {
      project: (cwd: string) => path.join(cwd, '.zcode', 'config.json'),
      user: (home: string) => path.join(home, '.zcode', 'cli', 'config.json'),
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
    supportLevel: 'verified-auxiliary',
    tier: 'T1',
    mechanism: 'mcp',
    capabilities: {},
    resume: 'MCP tools only — recall/capture are model-called; no automatic hook capture',
    projectFiles: (cwd: string) => [path.join(cwd, '.workbuddy', 'mcp.json')],
    homeFiles: (home: string) => [path.join(home, '.workbuddy', 'mcp.json')],
    mcpConfig: {
      project: (cwd: string) => path.join(cwd, '.workbuddy', 'mcp.json'),
      user: (home: string) => path.join(home, '.workbuddy', 'mcp.json'),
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

/** Adapters we publish but do not bundle. Listed so doctor can report them missing. */
export const KNOWN_EXTERNAL: Adapter[] = [
  {
    id: 'deepseek-harness',
    label: 'DeepSeek Harness',
    supportLevel: 'verified-auxiliary',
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
    supportLevel: 'committed',
    tier: 'T1',
    mechanism: 'plugin',
    translator: 'generic',
    capabilities: { promptSubmit: true },
    packageName: '@nebis/opencode',
    exportTargets: { project: ['.opencode', 'skill'], user: ['.config', 'opencode', 'skill'] },
    // `adapters --apply` installs this file, so `doctor` has to look at the
    // same paths or the two commands disagree about whether it is installed.
    projectFiles: (cwd: string) => [path.join(cwd, '.opencode', 'plugin', 'nebis.js')],
    homeFiles: (home: string) => [path.join(home, '.config', 'opencode', 'plugin', 'nebis.js')],
    resume: 'no blocking end-of-turn hook — records on session execution end or session.idle, or use an external scheduler',
    notes: [
      'plugin verified on opencode 2.6.4: { id, setup } + event.subscribe for session.execution.* and session.idle, session.context({sessionID}) → flat {type,text} / {type,content,tokens}',
      'a headless `opencode run` emits execution.succeeded but never session.idle, and 2.6.x tears down child processes before async handlers settle; the recorder spawns detached so the one-shot record still lands',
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
export const VERIFICATION: Record<string, VerificationEntry> = {
  'claude-code': {
    tier: 'T0',
    supportLevel: 'committed',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '2.1.358',
    testedAt: '2026-12-27',
    verifiedOn: 'Claude Code 2.1.358 (isolated `claude -p` with loopback model stub; UserPromptSubmit recall + SessionEnd native-hook record)',
    evidence: [{
      version: '2.1.358',
      date: '2026-12-27',
      command: 'node scripts/verify-host-e2e.mjs claude-code --json',
      result: 'trigger=UserPromptSubmit+SessionEnd; capture=tool=claude-code source=native-hook; process=doctor live, status counter 1, reflect records 1; return=seeded recall marker reached loopback model request and reply returned SAW_RECALL',
      model: 'loopback stub (local 127.0.0.1; no real model, credentials or network)',
      sanitized: true,
    }],
    gaps: [],
  },
  codex: {
    tier: 'T0',
    supportLevel: 'committed',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '0.179.0',
    testedAt: '2026-12-27',
    verifiedOn:
      'codex-cli 0.179.0 (isolated /hooks-trusted `codex exec` with loopback model stub; recall + native-hook record end to end, no bypass flag)',
    evidence: [{
      version: '0.179.0',
      date: '2026-12-27',
      command: 'node scripts/verify-host-e2e.mjs codex --json',
      result: 'trigger=hooks/list trustStatus trusted for sessionEnd+userPromptSubmit; capture=tool=codex source=native-hook; process=doctor live, status counter 1, reflect records 1; return=seeded recall marker reached loopback model request and reply returned SAW_RECALL',
      model: 'loopback stub (local 127.0.0.1; no real model, credentials or network)',
      sanitized: true,
    }],
    // First use on a machine still needs `/hooks` trust — Codex runs an untrusted
    // hook as a no-op and says nothing. That is a setup step, not a gap in what
    // the adapter can do, so it belongs in the notes and not here.
    gaps: [],
  },
  cursor: {
    tier: null,
    supportLevel: 'preview',
    levels: { schema: false, runtime: false, events: false, e2e: false },
    testedVersion: null,
    testedAt: null,
    verifiedOn: null,
    evidence: [],
    gaps: [
      'schema: no Cursor install was available: the schema follows the vendor docs and nothing has been run',
      'runtime: no Cursor install was available to run the wired hook',
      'events: no Cursor install was available to inspect the payload fields the kernel reads',
      'e2e: no Cursor install was available to run an end-to-end session',
    ],
  },
  zcode: {
    tier: 'T0*',
    supportLevel: 'verified-auxiliary',
    levels: { schema: true, runtime: true, events: false, e2e: false },
    testedVersion: '0.18.0',
    testedAt: '2026-12-21',
    verifiedOn: 'ZCode 0.18.0 (real `zcode -p` Stop payload recorded)',
    evidence: [],
    gaps: [
      'events: Stop alone lacks tool results and corrections. Opt into UserPromptSubmit and PostToolUseFailure with --auto-recall.',
      'e2e: the legacy Stop-only configuration cannot capture learnable failures by itself',
    ],
  },
  'deepseek-harness': {
    tier: 'T1',
    supportLevel: 'verified-auxiliary',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '0.4.0-rc.1',
    testedAt: '2026-12-29',
    verifiedOn: 'DeepSeek Harness 0.4.0-rc.1 (isolated desktop profile with @nebis/dsh@0.6.6 + @nebis/cli@0.6.9; agent/pre-step autoRecall injected 3 user memories and session/event turn/end recorded a live plugin observation)',
    evidence: [{
      version: '0.4.0-rc.1',
      date: '2026-12-29',
      command: 'dsh --version && nebis doctor --json (isolated desktop profile with @nebis/dsh@0.6.6, @nebis/cli@0.6.9, autoRecall: true, local loopback model stub)',
      result: 'trigger=agent/pre-step+session/event(turn/end); recall=stats/recalls recorded 3 injected user memories (158 bytes / 40 estimated tokens each); capture=queue recorded tool=deepseek-harness source=plugin; process=doctor verdict live, ledgerReconciliation ok',
      model: 'local loopback model stub in an isolated desktop profile (sanitized metadata only; no credentials or transcript bodies committed)',
      sanitized: true,
    }],
    gaps: [],
  },
  opencode: {
    tier: 'T1',
    supportLevel: 'committed',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '2.6.4',
    testedAt: '2026-12-27',
    verifiedOn: 'opencode 2.6.4 (`opencode run --standalone` with loopback model stub; plugin recorded a plugin record end to end; 1.x server() path kept but not re-measured)',
    evidence: [{
      version: '2.6.4',
      date: '2026-12-27',
      command: 'node scripts/verify-host-e2e.mjs opencode --json',
      result: 'trigger=opencode run --standalone loaded .opencode/plugin/nebis.js; capture=tool=opencode source=plugin; process=doctor live, status counter 1, reflect records 1; return=loopback model reply returned STUB_OK (2.x has no automatic recall injection)',
      model: 'loopback stub (local 127.0.0.1; no real model, credentials or network)',
      sanitized: true,
    }],
    gaps: [],
  },
  workbuddy: {
    tier: 'T1',
    supportLevel: 'verified-auxiliary',
    levels: { schema: true, runtime: true, events: true, e2e: true },
    testedVersion: '5.13.2',
    testedAt: '2026-12-21',
    verifiedOn:
      'WorkBuddy 5.13.2 desktop (real mcp.json accepted and nebis shown green with 3/3 tools; real capture recorded; accepted proposal exported and skills uploaded, then recalled in the next task)',
    evidence: [],
    gaps: [],
  },
}
