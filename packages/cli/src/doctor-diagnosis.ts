/**
 * Structured, actionable doctor diagnoses.
 *
 * `doctor` already reports which adapter verdicts and store defects it found,
 * but the reason, impact and repair step were scattered across English/Chinese
 * text renderers and a few ad-hoc `advice` fields. This module is the single
 * catalog for both `--json` and the terminal text: every diagnosis carries a
 * stable code, severity, reason, impact, remediation and (when a command can
 * fix it) a `nextCommand` with its expected exit code.
 *
 * Existing `defects` entries and adapter row fields stay untouched; diagnoses
 * are additive (`row.diagnosis`, `defect.diagnosis`, top-level `diagnostics`).
 */
import { PROBLEM_GROUPS } from './inspect-shared.js'
import type { Diagnosis, DiagnosticEntry, AdapterMcpEntry } from './inspect-shared.js'
import { oneLine } from './util.js'

const SETUP_TOOLS = new Set(['claude-code', 'codex', 'opencode', 'zcode'])

export interface AdapterDiagnosisRow {
  id: string
  label?: string
  status?: string
  verdict?: string
  packageName?: string
  mcp?: {
    problem?: string | null
    entries?: AdapterMcpEntry[]
  }
  [key: string]: unknown
}

export interface DiagnosisOptions {
  kernelOnPath?: string | boolean | null
  lang?: string
}

export interface DefectDiagnosisOptions extends DiagnosisOptions {
  rows?: AdapterDiagnosisRow[]
}

export const doctorAdvice: Record<string, string> = {
  kernelNotOnPath: 'PATH 中找不到 nebis，请运行 npm i -g @nebis/cli 或为钩子指定绝对路径',
  configuredNeverTriggered: '保留期内未发现宿主记录，请检查钩子权限并完成一次真实会话',
  mcpConfigInvalid: 'MCP 配置无效，请修复 JSON 或 mcpServers.nebis 条目；命令路径不存在时重新运行 nebis adapters --apply --tool <id> --write 刷新路径',
  unusableSkills: '技能不可用，请检查 SKILL.md 文件、编码和文件头',
  duplicateMemoryIds: '记忆 ID 重复，请核对对应记录',
  unreadableMemory: '记忆读取失败，请修复文件，当前统计不完整',
  droppedTurns: '最近 7 天有回合丢失，请检查存储权限和锁',
  unrollbackable: '无法回滚合并，请运行 nebis versions 核查历史版本',
  vanishedMerges: '合并结果已丢失，请检查技能或记忆',
  blockedPending: '待处理提案的目标已存在，请拒绝或重新提交修改提案',
  unparsableConfig: '配置解析失败，请修复 JSON',
  invalidConfigValues: '配置值无效，已忽略，请核对配置项',
  unreadableProposals: '无法读取提案，请检查对应文件',
  mergeConflicts: '请手动解决存储中的合并冲突',
  gitignoreIneffective: '本机文件可能被 Git 提交，请检查忽略规则',
  expiredClaims: '记忆已过期，请停用或修订',
  teamKnowledge: '团队知识源异常，请检查来源配置',
  danglingTeamLinks: '团队技能链接失效，请先运行 nebis export 预览',
  unreadableBatch: '复盘状态未知，请检查 batch.json',
  pendingTransactions: '存在未完成或损坏的存储事务日志（.tx/active.json），请先检查并恢复后再执行写入',
  incompleteLedgers: 'ledger.jsonl 末尾存在不完整行，写入已阻断，请运行 nebis doctor --repair-ledger --write 修复',
  ledgerIntegrity: 'ledger.jsonl 哈希链校验失败，账本可能被篡改或损坏，请先保存现场并核对审计证据',
  emptyBatches: '复盘批次未产生提案，请检查证据和任务记录',
  pendingInOtherScopes: '其他作用域存在待处理提案，请用 nebis proposal list --scope 指定作用域查看',
  pendingMissingReplay: '提案引用的回放记录已丢失，请重新回放或拒绝提案',
  ledgerReconciliation: 'Store 与 ledger.jsonl 不一致；请按缺陷条目核对提案/技能/记忆状态，内核不会自动改写账本',
  staleExports: '存在过期导出残留（已撤销技能的链接/副本/pack 或清理失败）；请运行 nebis export --write / export --pack <id> --write 并重新加载宿主',
}

const LABELS: Record<string, string> = Object.fromEntries(PROBLEM_GROUPS)

/** Relative path (with anchor) to the recovery manual shipped in this repo. */
export const RECOVERY_GUIDE = 'docs/guides/recovery.zh-CN.md'

const GUIDE_BY_CODE: Record<string, string> = {
  'not-on-path': 'install-failed',
  'configured-never-triggered': 'hook-not-triggered',
  'configured-mcp-awaiting-use': 'hook-not-triggered',
  'present-but-unconfigured': 'present-but-unconfigured',
  'mcp-config-invalid': 'mcp-config-invalid',
  'plugin-not-installed': 'install-failed',
  'plugin-installed-unconfigured': 'hook-not-triggered',
  'absent': 'doctor-diagnostics',
  'live': 'doctor-diagnostics',
  'pending-transaction': 'transaction-pending',
  'ledger-torn': 'ledger-torn',
  'ledger-chain-mismatch': 'ledger-chain',
}

const GUIDE_BY_KEY: Record<string, string> = {
  unreadableMemory: 'memory-corrupted',
  mergeConflicts: 'memory-corrupted',
  droppedTurns: 'permission-lock',
  unusableSkills: 'unusable-skill',
  teamKnowledge: 'export-exit-3',
  danglingTeamLinks: 'export-exit-3',
  mandatoryTeamOverrides: 'export-exit-3',
  ledgerReconciliation: 'ledger-reconciliation',
  staleExports: 'export-exit-3',
}

function withGuide(diagnosis: Omit<Diagnosis, 'guide'>, key: string | null): Diagnosis {
  const anchor = GUIDE_BY_CODE[diagnosis.code] ?? GUIDE_BY_KEY[key as string] ?? GUIDE_BY_KEY[diagnosis.code] ?? 'doctor-diagnostics'
  return { ...diagnosis, guide: `${RECOVERY_GUIDE}#${anchor}` }
}

const EN_ADVICE: Record<string, string> = {
  kernelNotOnPath: 'Install the CLI globally or re-wire hooks with an absolute --command',
  configuredNeverTriggered: 'Check hook trust and permissions, complete one real session, then re-run doctor',
  mcpConfigInvalid: 'Fix the MCP entry or re-run adapters --apply --tool <id> --write',
  unusableSkills: 'Fix the SKILL.md file, encoding or frontmatter',
  duplicateMemoryIds: 'Inspect the duplicate memory rows and keep one id per claim',
  unreadableMemory: 'Repair memory.jsonl; counts are incomplete until it parses',
  droppedTurns: 'Check store permissions and lock timeouts',
  unrollbackable: 'Inspect versions for the skill before accepting or rolling back more changes',
  vanishedMerges: 'Inspect the skill versions or memory rows and reconcile the merge record',
  blockedPending: 'Reject the proposal or re-propose it as an amend against the current body',
  unparsableConfig: 'Fix the JSON in the config file',
  invalidConfigValues: 'Correct or remove the invalid config values',
  unreadableProposals: 'Inspect or restore the unreadable proposal files',
  mergeConflicts: 'Resolve the listed files by hand; the kernel reads neither side',
  gitignoreIneffective: 'Restore the .nebis/.gitignore rules and untrack machine-local files',
  expiredClaims: 'Retire or amend expired memory claims',
  teamKnowledge: 'Inspect the team repository configuration and reported problems',
  danglingTeamLinks: 'Run `nebis export --write` to prune links to withdrawn team skills',
  mandatoryTeamOverrides: 'Rename or remove the project skill shadowed by the mandatory team skill',
  unreadableBatch: 'Inspect batch.json; whether a reflection is open is unknown',
  pendingTransactions: 'Recover the transaction journal, then retry the write',
  incompleteLedgers: 'Repair the torn ledger tail and preserve it in quarantine',
  ledgerIntegrity: 'Keep ledger.jsonl for audit and investigate before appending more records',
  emptyBatches: 'Check reflection evidence and task records for the empty batches',
  pendingInOtherScopes: 'List pending proposals in the other scope',
  pendingMissingReplay: 'Re-run the replay task or reject the proposal',
  ledgerReconciliation: 'Inspect the named store/ledger drift; the kernel does not rewrite ledger.jsonl automatically',
  staleExports: 'Run `nebis export --write` (or `nebis export --pack <id> --write`) to prune stale links/copies/packs, then reload the host; unmanaged copies are report-only',
}

function pick(lang: string, en: string, zh: string): string {
  return lang === 'zh' ? zh : en
}

function setupCommand(row: AdapterDiagnosisRow) {
  return SETUP_TOOLS.has(row.id)
    ? `nebis setup --tool ${row.id} --scope project --write`
    : `nebis adapters --apply --tool ${row.id} --scope project --write`
}

function mcpRepairCommand(id: string, scope: string, detail: string): string | null {
  const missing = /^command does not exist: (.+)$/.exec(detail)
  if (!missing) return null
  const base = missing[1].trim().split(/[\\/]/).pop()?.toLowerCase() ?? ''
  const recognized = ['nebis', 'nebis.cmd', 'nebis.exe', 'nebis-mcp', 'nebis-mcp.cmd', 'nebis-mcp.exe', 'node', 'node.exe']
  return recognized.includes(base) ? `nebis adapters --apply --tool ${id} --scope ${scope} --write` : null
}

function adapterVerb(row: AdapterDiagnosisRow) {
  const id = row.id
  return {
    setup: setupCommand(row),
    apply: `nebis adapters --apply --tool ${id} --scope project --write`,
    plugin: row.packageName ?? `@nebis/${id}`,
  }
}

/** Diagnosis for one adapter row from `doctor --json`. */
function adapterDiagnosisCore(row: AdapterDiagnosisRow, { kernelOnPath = true, lang = 'en' }: DiagnosisOptions = {}): Omit<Diagnosis, 'guide'> {
  const verdict = row.verdict ?? row.status ?? 'absent'
  const label = row.label ?? row.id
  const { setup, apply, plugin } = adapterVerb(row)
  const zh = lang === 'zh'

  switch (verdict) {
    case 'live':
      return {
        code: 'live',
        severity: 'ok',
        reason: pick(lang,
          `Records from ${label} were observed in the retained queue window.`,
          `在保留队列窗口内已观测到来自 ${label} 的记录。`),
        impact: pick(lang,
          'None; capture and evidence collection are working for this host.',
          '无；该宿主的采集与证据收集正在工作。'),
        remediation: pick(lang,
          'No action needed; keep the hook configuration intact.',
          '无需处理；保持钩子配置不变。'),
        nextCommand: null,
        expectedExitCode: null,
      }
    case 'configured-never-triggered':
      return {
        code: 'configured-never-triggered',
        severity: 'warning',
        reason: pick(lang,
          `${label} hooks are configured, but the retained queue window holds no records from this host` +
            (kernelOnPath ? '.' : ' and the nebis binary is not on PATH.'),
          `${label} 钩子已配置，但保留队列窗口内没有该宿主的记录` +
            (kernelOnPath ? '。' : '，且 nebis 不在 PATH 中。')),
        impact: pick(lang,
          `Real sessions from ${label} are not captured, so nothing reaches reflection or proposal evidence.`,
          `${label} 的真实会话未被采集，复盘与提案证据无法生成。`),
        remediation: pick(lang,
          `Check hook trust and permissions in ${label}, finish one real session, then re-run doctor; re-apply the hook if it is missing or stale.`,
          `请检查 ${label} 的钩子信任与权限，完成一次真实会话后重新运行 doctor；若钩子缺失或过期请重新接入。`),
        nextCommand: setup,
        expectedExitCode: 0,
      }
    case 'configured-mcp-awaiting-use':
      return {
        code: 'configured-mcp-awaiting-use',
        severity: 'info',
        reason: pick(lang,
          `The MCP configuration for ${label} is valid, but no source:agent capture record has been observed yet.`,
          `${label} 的 MCP 配置有效，但尚未观测到 source:agent 的捕获记录。`),
        impact: pick(lang,
          'Recall may work, but this host has not proven that capture reaches the store.',
          '召回可用，但尚未证明该宿主的捕获能进入存储。'),
        remediation: pick(lang,
          `Complete one real ${label} task that calls capture(write: true); recall alone writes nothing.`,
          `请在 ${label} 中完成一次调用 capture(write: true) 的真实任务；只调用 recall 不会写入记录。`),
        nextCommand: null,
        expectedExitCode: null,
      }
    case 'mcp-config-invalid': {
      const detail = row.mcp?.problem ?? 'invalid mcpServers entry'
      const scope = row.mcp?.entries?.find((entry) => entry.problem !== null)?.scope ?? 'user'
      const repair = mcpRepairCommand(row.id, scope, detail)
      const invalidJson = /invalid JSON/i.test(detail)
      return {
        code: 'mcp-config-invalid',
        severity: 'warning',
        reason: pick(lang,
          `MCP configuration for ${label} is invalid: ${detail}.`,
          `${label} 的 MCP 配置无效：${detail}。`),
        impact: pick(lang,
          `The MCP server cannot start, so recall and capture are unavailable in ${label}.`,
          `${label} 中 MCP 服务无法启动，召回与捕获均不可用。`),
        remediation: repair
          ? pick(lang,
              `Re-apply the managed MCP entry for ${label} to refresh the pinned command; a backup is left beside the config before writing.`,
              `请重新写入 ${label} 的受管 MCP 条目以刷新固定命令路径；写入前会在配置旁保留备份。`)
          : invalidJson
            ? pick(lang,
                'Fix the JSON syntax in the host configuration by hand (invalid JSON is never overwritten), then run doctor again.',
                '请手动修复宿主配置中的 JSON 语法（无效 JSON 不会被自动覆盖），然后重新运行 doctor。')
            : pick(lang,
                `Fix the ${label} MCP entry by hand (unrecognized entries are never overwritten), or remove it and re-run the adapter command.`,
                `请手动修复 ${label} 的 MCP 条目（无法识别的条目不会被自动覆盖），或删除后重新运行适配器命令写入。`),
        nextCommand: repair,
        expectedExitCode: repair ? 0 : null,
      }
    }
    case 'present-but-unconfigured':
      return {
        code: 'present-but-unconfigured',
        severity: 'info',
        reason: pick(lang,
          `${label} is present on this machine, but no nebis hook or MCP entry is configured.`,
          `本机存在 ${label}，但尚未配置任何 nebis 钩子或 MCP 条目。`),
        impact: pick(lang,
          `${label} sessions are not captured and cannot contribute evidence.`,
          `${label} 的会话不会被采集，也无法提供证据。`),
        remediation: pick(lang,
          'Preview the wiring, then apply it with --write; pass --scope user instead of project if you want personal configuration.',
          '请先预览接入计划，再用 --write 应用；如需个人配置请把 --scope project 改为 --scope user。'),
        nextCommand: apply,
        expectedExitCode: 0,
      }
    case 'plugin-installed-unconfigured':
      return {
        code: 'plugin-installed-unconfigured',
        severity: 'info',
        reason: pick(lang,
          `The ${label} plugin is installed, but no nebis configuration was found.`,
          `${label} 插件已安装，但未找到 nebis 配置。`),
        impact: pick(lang,
          `The plugin will not record sessions from ${label} until it is configured.`,
          `配置完成前，插件不会记录 ${label} 的会话。`),
        remediation: pick(lang,
          `Follow the ${plugin} plugin README to enable it in ${label}, then run doctor again.`,
          `请按 ${plugin} 插件 README 在 ${label} 中启用，然后重新运行 doctor。`),
        nextCommand: null,
        expectedExitCode: null,
      }
    case 'plugin-not-installed':
      return {
        code: 'plugin-not-installed',
        severity: 'info',
        reason: pick(lang,
          `${label} is a supported host, but its optional plugin package is not installed.`,
          `${label} 是受支持的宿主，但其可选插件包尚未安装。`),
        impact: pick(lang,
          `Sessions from ${label} cannot be captured until the plugin is installed.`,
          `安装插件前，${label} 的会话无法被采集。`),
        remediation: pick(lang,
          `Install ${plugin} only if you use ${label}, then configure it.`,
          `仅在需要 ${label} 时安装 ${plugin}，然后完成配置。`),
        nextCommand: `npm i -D ${plugin}`,
        expectedExitCode: 0,
      }
    case 'absent':
      return {
        code: 'absent',
        severity: 'info',
        reason: pick(lang,
          `No ${label} hook or MCP configuration was found on this machine.`,
          `本机未找到 ${label} 的钩子或 MCP 配置。`),
        impact: pick(lang,
          `nebis does not capture sessions from ${label} here.`,
          `nebis 不会在此机器上采集 ${label} 的会话。`),
        remediation: pick(lang,
          `If you use ${label}, wire it with the adapter command; otherwise no action is needed.`,
          `如果使用 ${label}，请运行适配器命令接入；否则无需处理。`),
        nextCommand: null,
        expectedExitCode: null,
      }
    default:
      return {
        code: verdict,
        severity: 'warning',
        reason: pick(lang, `${label} reported status ${verdict}.`, `${label} 的状态为 ${verdict}。`),
        impact: pick(lang,
          'Capture or recall for this host may not work until it is resolved.',
          '问题解决前，该宿主的采集或召回可能不可用。'),
        remediation: pick(lang,
          'Inspect the adapter row and run `nebis adapters --apply --tool <id>` to preview the wiring.',
          '请检查适配器行，并运行 `nebis adapters --apply --tool <id>` 预览接入。'),
        nextCommand: null,
        expectedExitCode: null,
      }
  }
}

export function adapterDiagnosis(row: AdapterDiagnosisRow, options: DiagnosisOptions = {}): Diagnosis {
  return withGuide(adapterDiagnosisCore(row, options), null)
}

function itemDetail(item: unknown): string {
  if (item === null || item === undefined) return ''
  if (typeof item === 'string') return item
  const record = item as Record<string, unknown>
  return String(record.reason ?? record.detail ?? record.message ?? record.note ?? record.problem ?? '')
}

/** Diagnosis for one entry of a `doctor --json` defect group. */
function defectDiagnosisCore(key: string, item: unknown, index: number, { lang = 'en', rows = [], kernelOnPath = true }: DefectDiagnosisOptions = {}): Diagnosis {
  const label = LABELS[key] ?? key
  const zh = lang === 'zh'

  if (key === 'kernelNotOnPath') {
    return {
      code: 'not-on-path',
      severity: 'warning',
      reason: pick(lang,
        'nebis is not on PATH; hooked hosts cannot find the command, so every wired hook fails silently.',
        'nebis 不在 PATH 中；宿主钩子找不到命令，所有已接入钩子都会静默失败。'),
      impact: pick(lang,
        'No session records reach the store, so reflection and proposal evidence stay empty.',
        '会话记录无法进入存储，复盘与提案证据会一直为空。'),
      remediation: pick(lang,
        'Install the CLI globally or re-wire hooks with an absolute --command, then run doctor again.',
        '请全局安装 CLI，或使用绝对路径 --command 重新接入钩子，然后重新运行 doctor。'),
      nextCommand: 'npm i -g @nebis/cli',
      expectedExitCode: 0,
    }
  }
  if (key === 'mcpConfigInvalid') {
    const record = (item ?? {}) as Record<string, unknown>
    const id = record.id ?? 'unknown'
    const scope = record.scope ?? 'user'
    const detail = record.reason ?? 'invalid mcpServers entry'
    const repair = mcpRepairCommand(id as string, scope as string, detail as string)
    const invalidJson = /invalid JSON/i.test(detail as string)
    return {
      code: 'mcp-config-invalid',
      severity: 'warning',
      reason: pick(lang,
        `MCP configuration for ${id} is invalid: ${detail}.`,
        `${id} 的 MCP 配置无效：${detail}。`),
      impact: pick(lang,
        `The MCP server cannot start, so recall and capture are unavailable in ${id}.`,
        `${id} 中 MCP 服务无法启动，召回与捕获均不可用。`),
      remediation: repair
        ? pick(lang,
            `Re-apply the managed MCP entry for ${id} to refresh the pinned command; a backup is left beside the config before writing.`,
            `请重新写入 ${id} 的受管 MCP 条目以刷新固定命令路径；写入前会在配置旁保留备份。`)
        : invalidJson
          ? pick(lang,
              `Fix the JSON syntax in ${record.file ?? 'the host configuration'} by hand (invalid JSON is never overwritten), then run doctor again.`,
              `请手动修复 ${record.file ?? '宿主配置'} 中的 JSON 语法（无效 JSON 不会被自动覆盖），然后重新运行 doctor。`)
          : pick(lang,
              `Fix the ${id} MCP entry by hand (unrecognized entries are never overwritten), or remove it and re-run the adapter command.`,
              `请手动修复 ${id} 的 MCP 条目（无法识别的条目不会被自动覆盖），或删除后重新运行适配器命令写入。`),
      nextCommand: repair,
      expectedExitCode: repair ? 0 : null,
    }
  }
  if (key === 'pendingTransactions') {
    const record = (item ?? {}) as Record<string, unknown>
    const scope = record.scope ?? 'project'
    const state = record.status ?? 'unfinished'
    return {
      code: 'pending-transaction',
      severity: 'warning',
      reason: pick(lang,
        `A ${state} store transaction journal remains in ${scope} scope (${itemDetail(item) || 'unfinished transaction'}).`,
        `${scope} 作用域仍存在 ${state} 的存储事务日志（${itemDetail(item) || '未完成事务'}）。`),
      impact: pick(lang,
        `Writes are blocked with ${record.errorCode ?? 'ERR_TX_PENDING'} until the journal is resumed or archived.`,
        `在事务恢复或归档前，写入会以 ${record.errorCode ?? 'ERR_TX_PENDING'} 被阻断。`),
      remediation: pick(lang,
        'A valid committed journal is rolled forward by `nebis doctor --recover-tx --write`; a valid prepared journal is rolled back (a prepared memory accept must be finished by retrying `nebis proposal accept <id>`). `--abandon` discards recovery and may leave partial store state.',
        '有效的 committed 日志由 `nebis doctor --recover-tx --write` 前滚；有效的 prepared 日志会回滚（prepared memory accept 需重试 `nebis proposal accept <id>` 完成）。`--abandon` 会放弃恢复，可能留下半状态。'),
      nextCommand: 'nebis doctor --recover-tx --write',
      expectedExitCode: 0,
    }
  }
  if (key === 'ledgerReconciliation') {
    const record = (item ?? {}) as Record<string, unknown>
    const scope = record.scope ?? 'project'
    const code = record.code ?? 'ledger-drift'
    const id = record.id ?? 'unknown'
    return {
      code: 'ledger-reconciliation',
      severity: 'warning',
      reason: pick(lang,
        `Store↔ledger drift in ${scope} scope: ${code} for ${id} (${itemDetail(item) || 'no detail'}).`,
        `${scope} 作用域的 Store 与账本不一致：${code}（${id}，${itemDetail(item) || '无详情'}）。`),
      impact: pick(lang,
        `The audit trail does not explain the store state (${record.errorCode ?? 'ERR_LEDGER_RECONCILIATION'}); doctor --strict exits non-zero while this remains.`,
        `审计轨迹无法解释当前 Store 状态（${record.errorCode ?? 'ERR_LEDGER_RECONCILIATION'}）；在修复前 doctor --strict 会以非零退出。`),
      remediation: pick(lang,
        'Inspect the named proposal, skill or memory row and the ledger; fix the store/ledger by hand or retry the interrupted command. There is no automatic reconciliation rewrite.',
        '请核对列出的提案、技能或记忆行与账本；手工修复 Store/账本或重试被中断的命令。内核不会自动改写对账结果。'),
      nextCommand: null,
      expectedExitCode: null,
    }
  }
  if (key === 'incompleteLedgers') {
    const record = (item ?? {}) as Record<string, unknown>
    const scope = record.scope ?? 'project'
    return {
      code: 'ledger-torn',
      severity: 'warning',
      reason: pick(lang,
        `ledger.jsonl in ${scope} scope ends with ${record.tailBytes ?? '?'} incomplete byte(s) at offset ${record.tailStart ?? '?'}; ledger appends are blocked.`,
        `${scope} 作用域的 ledger.jsonl 末尾在偏移 ${record.tailStart ?? '?'} 处有 ${record.tailBytes ?? '?'} 个不完整字节；追加写入已阻断。`),
      impact: pick(lang,
        `New audit events and store mutations that need the ledger are refused with ${record.errorCode ?? 'ERR_LEDGER_TORN'}.`,
        `需要写入账本的新审计事件与存储变更会以 ${record.errorCode ?? 'ERR_LEDGER_TORN'} 被拒绝。`),
      remediation: pick(lang,
        'Preserve the torn tail in .ledger-quarantine/ and record the repair; quarantine archives stay until manually reviewed and deleted.',
        '请把残缺尾部保存到 .ledger-quarantine/ 并记录修复；隔离归档会保留到人工审阅后删除。'),
      nextCommand: 'nebis doctor --repair-ledger --write',
      expectedExitCode: 0,
    }
  }
  if (key === 'ledgerIntegrity') {
    const record = (item ?? {}) as Record<string, unknown>
    const scope = record.scope ?? 'project'
    return {
      code: 'ledger-chain-mismatch',
      severity: 'warning',
      reason: pick(lang,
        `ledger.jsonl hash-chain verification failed in ${scope} scope: ${record.detail ?? 'chain mismatch'}.`,
        `${scope} 作用域的 ledger.jsonl 哈希链校验失败：${record.detail ?? '链不匹配'}。`),
      impact: pick(lang,
        `The audit trail can no longer be trusted as intact; doctor and skill-admission reports fail closed until it is investigated.`,
        '审计轨迹不再可信；调查清楚前，doctor 与技能准入报告会 fail closed。'),
      remediation: pick(lang,
        'Keep ledger.jsonl unchanged for audit, investigate edits or corruption, and do not append new records until the chain is explained; there is no automatic chain repair.',
        '请保持 ledger.jsonl 原样用于审计，排查改动或损坏；在解释链失败原因前不要追加新记录，内核不会自动修复哈希链。'),
      nextCommand: null,
      expectedExitCode: null,
    }
  }
  if (key === 'staleExports') {
    const record = (item ?? {}) as Record<string, unknown>
    const kind = typeof record.kind === 'string' ? record.kind : 'stale-export'
    const detail = String(record.detail ?? record.warning ?? record.reason ?? kind)
    const unmanaged = kind === 'host-copy-unmanaged'
    return {
      code: 'stale-export',
      severity: 'warning',
      reason: pick(lang,
        `Stale export artifact (${kind}): ${detail}.`,
        `存在过期导出残留（${kind}）：${detail}。`),
      impact: pick(lang,
        'A revoked or withdrawn skill may still be loaded by a host (or included in a previously uploaded pack); runtimeConformance remains unobserved until the host reloads/re-uploads.',
        '已撤销或撤回的技能仍可能被宿主加载（或仍包含在已上传的 pack 中）；在宿主重新加载/重新上传前 runtimeConformance 仍为未观测。'),
      remediation: unmanaged
        ? pick(lang,
            'The copy is not recorded as a managed export with a matching digest; inspect and remove it manually after review — nebis never deletes unmanaged copies.',
            '该副本不是带匹配摘要的受管导出；请人工检查确认后手动移除，nebis 不会删除未受管副本。')
        : pick(lang,
            'Run `nebis export --write` (or `nebis export --pack <id> --write` for packs) and reload the host; cleanup failures are recorded in the ledger and remain reported.',
            '请运行 `nebis export --write`（pack 使用 `nebis export --pack <id> --write`）并重新加载宿主；清理失败会写入 ledger 并持续报告。'),
      nextCommand: unmanaged ? null : (kind === 'revoked-pack' ? 'nebis export --pack <id> --write' : 'nebis export --write'),
      expectedExitCode: unmanaged ? null : 3,
    }
  }
  if (key === 'configuredNeverTriggered' && typeof item === 'string') {
    const row = rows.find((entry) => entry.id === item)
    if (row) return adapterDiagnosis(row, { lang, kernelOnPath })
  }
  if (key === 'pluginNotInstalled' && typeof item === 'string') {
    const row = rows.find((entry) => entry.id === item)
    if (row) return adapterDiagnosis(row, { lang, kernelOnPath })
  }

  const detail = itemDetail(item)
  const record = item !== null && typeof item === 'object' ? (item as Record<string, unknown>) : null
  const advice = record?.advice ? record.advice : null
  const fallbackReason = zh
    ? `${label}${detail ? `：${detail}` : ''}`
    : `${label}${detail ? `: ${detail}` : ''}`
  return {
    code: key,
    severity: 'warning',
    reason: fallbackReason || `${label} (${index + 1})`,
    impact: pick(lang,
      'Capture, review or audit confidence is reduced until this defect is resolved.',
      '问题解决前，采集、审阅或审计的可信度会下降。'),
    remediation: zh
      ? (doctorAdvice[key] ?? '请检查列出的条目并重新运行 nebis doctor。')
      : ((advice ?? EN_ADVICE[key] ?? 'Inspect the listed entry and run nebis doctor again after fixing it.') as string),
    nextCommand: null,
    expectedExitCode: null,
  }
}

export function defectDiagnosis(key: string, item: unknown, index: number, options: DefectDiagnosisOptions = {}): Diagnosis {
  return withGuide(defectDiagnosisCore(key, item, index, options), key)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Return a copy of `defects` with `.diagnosis` attached to object entries. */
export function attachDefectDiagnoses<T extends Record<string, unknown>>(defects: T, { lang = 'en', rows = [], kernelOnPath = true }: DefectDiagnosisOptions = {}): T {
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(defects)) {
    if (!Array.isArray(value)) {
      next[key] = value
      continue
    }
    next[key] = value.map((item: unknown, index: number) => {
      const diagnosis = defectDiagnosis(key, item, index, { lang, rows, kernelOnPath })
      return isObject(item) ? { ...item, diagnosis } : item
    })
  }
  return next as T
}

/** Flatten adapter and defect diagnoses for `doctor --json` and text views. */
export function collectDiagnostics(rows: AdapterDiagnosisRow[], defects: unknown, { lang = 'en', kernelOnPath = true }: DiagnosisOptions = {}): DiagnosticEntry[] {
  const diagnostics: DiagnosticEntry[] = []
  for (const row of rows) {
    const diagnosis = adapterDiagnosis(row, { lang, kernelOnPath })
    diagnostics.push({
      ...diagnosis,
      source: 'adapter',
      adapterId: row.id,
      target: { kind: 'adapter', id: row.id },
    })
  }
  for (const [key, value] of Object.entries(defects as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue
    value.forEach((item: unknown, index: number) => {
      const diagnosis = defectDiagnosis(key, item, index, { lang, rows, kernelOnPath })
      diagnostics.push({
        ...diagnosis,
        source: 'defect',
        key,
        target: {
          kind: 'defect',
          key,
          index,
          ...(isObject(item) && typeof item.scope === 'string' ? { scope: item.scope } : {}),
          ...(isObject(item) && typeof item.file === 'string' ? { file: item.file } : {}),
          ...(isObject(item) && typeof item.id === 'string' ? { id: item.id } : {}),
          ...(typeof item === 'string' ? { value: item } : {}),
        },
      })
    })
  }
  return diagnostics
}

/** Terminal lines for the actionable diagnoses; both languages share the schema. */
export function renderDiagnosisLines(diagnostics: DiagnosticEntry[], lang: string = 'en'): string[] {
  const zh = lang === 'zh'
  const visible = diagnostics.filter((diag) => {
    if (diag.source === 'adapter') {
      if (diag.code === 'live' || diag.code === 'absent' || diag.code === 'plugin-not-installed') return false
      // The defect entry for an invalid MCP file names the exact file and scope.
      if (diag.code === 'mcp-config-invalid') return false
      return true
    }
    return !['configuredNeverTriggered', 'pluginNotInstalled'].includes(diag.key as string)
  })
  if (visible.length === 0) return []
  const targetOf = (diag: DiagnosticEntry) => {
    if (diag.source === 'adapter') return oneLine(diag.adapterId)
    const parts = [diag.key]
    if (diag.target?.scope) parts.push(diag.target.scope)
    if (diag.target?.id) parts.push(diag.target.id)
    if (diag.target?.value) parts.push(diag.target.value)
    if (diag.target?.file) parts.push(diag.target.file)
    return oneLine(parts.filter(Boolean).join(' '))
  }
  const lines = [zh ? '诊断建议：' : 'diagnostics:']
  for (const diag of visible) {
    lines.push(zh
      ? `  [${oneLine(diag.code)}] ${targetOf(diag)}：${oneLine(diag.reason)}`
      : `  [${oneLine(diag.code)}] ${targetOf(diag)}: ${oneLine(diag.reason)}`)
    lines.push(zh ? `    影响：${oneLine(diag.impact)}` : `    impact: ${oneLine(diag.impact)}`)
    lines.push(zh ? `    修复：${oneLine(diag.remediation)}` : `    remediation: ${oneLine(diag.remediation)}`)
    if (diag.guide) lines.push(zh ? `    手册：${oneLine(diag.guide)}` : `    guide: ${oneLine(diag.guide)}`)
    if (diag.nextCommand) {
      const exit = diag.expectedExitCode === null || diag.expectedExitCode === undefined
        ? ''
        : zh ? `（预期退出码 ${diag.expectedExitCode}）` : ` (expected exit ${diag.expectedExitCode})`
      lines.push(zh ? `    下一步：${oneLine(diag.nextCommand)}${exit}` : `    nextCommand: ${oneLine(diag.nextCommand)}${exit}`)
    }
  }
  return lines
}
