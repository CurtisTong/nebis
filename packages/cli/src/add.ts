/**
 * Fast-path human capture (`nebis add`).
 *
 * Writes a single `source: "human"` observation + proposal via `nebis import`,
 * accepts it immediately (unless `--draft`), and refreshes exported skills/links
 * (unless `--no-export`). Every write still flows through proposals, ledger,
 * and locks so it stays auditable and rollbackable.
 */

import { spawnSync } from 'node:child_process'
import type { SpawnSyncReturns } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { KERNEL_ROOT, die, loadConfig, out, resolvedScope } from './cli-core.js'
import { generateMemorySkill, selectTargets } from './export.js'
import type { ExportTarget } from './export-links.js'
import { resolveLocale } from './locale.js'
import { discoverProjectRoot } from './scope.js'
import { preflightTeamHostExport } from './skill-admission.js'
import { appendLedger } from './store.js'
import { oneLine } from './text.js'
import type { CliFlags } from './types.js'

const CLI_BIN = path.join(KERNEL_ROOT, 'bin', 'nebis.mjs')
const MAX_BODY_BYTES = 256 * 1024

type ReadStdin = (opts?: { idleMs?: number; maxMs?: number; maxBytes?: number | null }) => Promise<string>

interface AddCliJson {
  written?: { proposals?: string[] }
  items?: Array<{ target?: string; claim?: string }>
  error?: string
  risk?: unknown
}

interface AddEntry {
  scope: string
  kind: string
  tool: string
  claim: string
  confidence: string
  title?: string
  when?: string
  notWhen?: string
  tags?: string[]
  aliases?: string[]
  validUntil?: string
  target?: string | null
  body?: string
  beforeAfter?: { before: string; after: string }
  verification?: string
}

function runCli(args: string[], { cwd, input }: { cwd?: string; input?: string } = {}): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    input: input ?? undefined,
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
  })
}

function parseJson(res: { stdout?: string | null }): AddCliJson | null {
  const stdout = String(res.stdout ?? '').trim()
  if (!stdout) return null
  try {
    return JSON.parse(stdout) as AddCliJson
  } catch {
    return null
  }
}

export async function cmdAdd(flags: CliFlags, args: string[], cwd: string, readStdin: ReadStdin) {
  if (flags.apply || flags.uninstall || flags.rollback || flags.html || flags.all || flags.done || flags.cancel) {
    die('add accepts <claim…> [--kind <slug>] [--when <text>] [--not-when <text>] [--tags a,b] [--valid-until YYYY-MM-DD] [--ttl <days>] [--skill <name> [--file <path>] [--before <text> --after <text>]] [--title <text>] [--draft] [--no-export] [--scope project|user] [--json]', 2)
  }

  const zh = resolveLocale(flags.locale) === 'zh'
  const hasTtl = flags.ttl !== undefined
  const hasValidUntil = flags['valid-until'] !== undefined
  if (hasTtl && hasValidUntil) {
    die('--ttl and --valid-until are mutually exclusive; pass only one', 2)
  }
  let ttlValidUntil: string | undefined
  if (hasTtl) {
    const raw = typeof flags.ttl === 'string' ? flags.ttl.trim() : ''
    if (!/^\d+$/.test(raw)) die('--ttl must be a positive integer from 1 to 3650 days', 2)
    const ttl = Number(raw)
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 3650) {
      die('--ttl must be a positive integer from 1 to 3650 days', 2)
    }
    ttlValidUntil = new Date(Date.now() + ttl * 86400000).toISOString().slice(0, 10)
  }
  const scope = resolvedScope(flags, cwd)
  const isSkill = typeof flags.skill === 'string' && flags.skill.trim() !== ''
  const targetSkill = isSkill ? flags.skill!.trim() : null
  const claimText = args.join(' ').trim()

  let bodyText = ''
  if (flags.file) {
    let stat: fs.Stats
    try {
      stat = fs.statSync(flags.file)
    } catch (err) {
      die(`cannot read --file ${flags.file}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`, 2)
    }
    if (stat.size > MAX_BODY_BYTES) die(`--file exceeds ${MAX_BODY_BYTES} bytes`, 2)
    bodyText = fs.readFileSync(flags.file, 'utf8').trim()
  } else if (isSkill && !process.stdin.isTTY) {
    bodyText = (await readStdin({ idleMs: 500, maxMs: 3000, maxBytes: MAX_BODY_BYTES })).trim()
  }

  const effectiveClaim = claimText || (isSkill ? (flags.title?.trim() || targetSkill) : bodyText)
  if (!effectiveClaim) {
    die(zh ? '请提供要记录的内容，例如：nebis add "对外报价必须注明含税与有效期"' : 'provide text to record, e.g. nebis add "Always state tax on quotes"', 2)
  }

  const before = typeof flags.before === 'string' ? flags.before.trim() : ''
  const after = typeof flags.after === 'string' ? flags.after.trim() : ''
  if ((before && !after) || (!before && after)) {
    die('--before and --after must be provided together', 2)
  }
  const hasBeforeAfter = Boolean(before && after && before !== after)

  const entry: AddEntry = {
    scope: isSkill ? 'skill' : 'memory',
    kind: flags.kind ? String(flags.kind).trim() : (isSkill ? 'playbook' : 'rule'),
    tool: flags.tool ? String(flags.tool).trim() : 'cli',
    claim: oneLine(effectiveClaim).slice(0, 300),
    confidence: 'high',
  }
  if (flags.title && String(flags.title).trim()) entry.title = String(flags.title).trim()
  const memoryMetaEntries: Array<[string, unknown]> = [
    ['when', flags.when],
    ['notWhen', flags['not-when']],
    ['tags', flags.tags],
    ['aliases', flags.aliases],
    ['validUntil', flags['valid-until']],
    ['ttl', flags.ttl],
  ]
  const memoryMeta = memoryMetaEntries.filter(([, val]) => val !== undefined)
  if (isSkill && memoryMeta.length > 0) {
    die('--when, --not-when, --tags, --aliases, --valid-until, and --ttl apply to memory rules, not --skill playbooks', 2)
  }
  if (!isSkill) {
    if (typeof flags.when === 'string' && flags.when.trim()) entry.when = oneLine(flags.when).trim()
    if (typeof flags['not-when'] === 'string' && flags['not-when'].trim()) entry.notWhen = oneLine(flags['not-when']).trim()
    if (typeof flags.tags === 'string' && flags.tags.trim()) {
      entry.tags = flags.tags.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean)
    }
    if (typeof flags.aliases === 'string' && flags.aliases.trim()) {
      entry.aliases = flags.aliases.split(/[,，]/).map((a) => oneLine(a).trim()).filter(Boolean)
    }
    if (typeof flags['valid-until'] === 'string' && flags['valid-until'].trim()) entry.validUntil = flags['valid-until'].trim()
    if (ttlValidUntil) entry.validUntil = ttlValidUntil
  }
  if (isSkill) {
    entry.target = targetSkill
    entry.body = bodyText || effectiveClaim
    if (hasBeforeAfter) {
      entry.beforeAfter = { before, after }
      entry.verification = 'before-after'
    }
  }

  // 1. Write queue observation + pending proposal via `import --draft --write --source human`
  const importRes = runCli(
    ['import', '--draft', '--write', '--source', 'human', '--scope', scope, '--tool', entry.tool, '--json'],
    { cwd, input: JSON.stringify(entry) },
  )
  if (importRes.status !== 0) {
    die(String(importRes.stderr || importRes.stdout || 'failed to create proposal').trim(), importRes.status ?? 1)
  }
  const imported = parseJson(importRes)
  const id = imported?.written?.proposals?.[0]
  const item = imported?.items?.[0]
  if (!id) die('import did not produce a proposal id', 1)

  if (flags.draft) {
    const payload = {
      scope,
      id,
      kind: isSkill ? 'skill' : 'memory',
      target: item?.target ?? (isSkill ? targetSkill : 'memory.jsonl'),
      claim: item?.claim ?? entry.claim,
      validUntil: entry.validUntil ?? null,
      draft: true,
      applied: false,
      exported: false,
    }
    return out(
      payload,
      flags.json,
      zh
        ? `已保存待审草稿 ${id}（${payload.target}）。确认后执行：nebis proposal accept ${id}`
        : `Saved pending draft ${id} (${payload.target}). Run: nebis proposal accept ${id}`,
    )
  }

  // 2. Accept immediately. Human memory adds and T2 before-after skills pass without --force.
  const needsForce = isSkill && !hasBeforeAfter
  const acceptArgs = ['proposal', 'accept', id, '--scope', scope, '--no-export', '--json']
  if (needsForce) acceptArgs.push('--force')
  const acceptRes = runCli(acceptArgs, { cwd })
  if (acceptRes.status !== 0) {
    const errText = String(acceptRes.stderr || acceptRes.stdout || `failed to accept ${id}`).trim()
    die(
      zh ? `提案 ${id} 已写入待审，但采纳失败：${errText}` : `Proposal ${id} saved as pending, but accept failed: ${errText}`,
      acceptRes.status ?? 1,
    )
  }
  const accepted = parseJson(acceptRes)

  // 3. Export so hosts can read it immediately (unless --no-export)
  let exported = false
  let exportNote: string | null = null
  if (!flags['no-export']) {
    const home = os.homedir()
    const base = scope === 'project' ? discoverProjectRoot(cwd, { home }) : cwd
    let targets: ExportTarget[] = []
    try {
      targets = selectTargets({}, { cwd: base, home }) ?? []
    } catch {
      targets = []
    }
    if (targets.length > 0) {
      const expRes = runCli(['export', '--scope', scope, '--write', '--json'], { cwd: base })
      if (expRes.status === 0) exported = true
      else {
        const expJson = parseJson(expRes)
        exportNote = String(expRes.stderr || expJson?.error || expRes.stdout || 'export failed').trim()
      }
    } else {
      if (!isSkill) {
        try {
          const config = loadConfig(base, home)
          const preflight = preflightTeamHostExport({
            config,
            scope,
            cwd: base,
            home,
            source: 'auto-export',
          })
          if (preflight.applicable && !preflight.blocking.ok) {
            appendLedger(scope, preflight.ledgerRecord, { cwd: base, home })
            exportNote =
              `team skill admission refused: ` +
              `${[...new Set([
                ...preflight.blocking.deniedSkills,
                ...preflight.blocking.unknownSkills,
                ...(preflight.blocking.revokedSkills ?? []),
              ])].join(', ') || 'team source'} ` +
              `(${preflight.blocking.blockingReasons.join(', ') || 'unknown'})`
          } else {
            const mem = generateMemorySkill(scope, { cwd: base, home })
            if (mem?.written) exported = true
            if (preflight.applicable) appendLedger(scope, preflight.ledgerRecord, { cwd: base, home })
          }
        } catch (err) {
          exportNote = (err as Error).message
        }
      }
      if (!exportNote) exportNote = 'no-targets'
    }
  }

  const payload = {
    scope,
    id,
    kind: isSkill ? 'skill' : 'memory',
    target: item?.target ?? (isSkill ? targetSkill : 'memory.jsonl'),
    claim: item?.claim ?? entry.claim,
    validUntil: entry.validUntil ?? null,
    risk: accepted?.risk ?? null,
    forced: needsForce,
    applied: true,
    exported,
    ...(exportNote ? { exportNote } : {}),
  }

  const zhLine = `已记录并生效 ${id}（${payload.target}，${exported ? '已导出' : '未导出'}）` +
    (exportNote === 'no-targets' ? '\n提示：未检测到宿主技能目录，后续可运行 `nebis export --tool <id> --write` 建立链接。' : '') +
    (exportNote && exportNote !== 'no-targets' ? `\n注意：导出未完成（${exportNote}），可运行 \`nebis export --write\`。` : '')
  const enLine = `Added and applied ${id} (${payload.target}, ${exported ? 'exported' : 'not exported'})` +
    (exportNote === 'no-targets' ? '\nNote: no host skill directory detected; run `nebis export --tool <id> --write` when ready.' : '') +
    (exportNote && exportNote !== 'no-targets' ? `\nWarning: export did not finish (${exportNote}); run \`nebis export --write\`.` : '')

  return out(payload, flags.json, zh ? zhLine : enLine)
}
