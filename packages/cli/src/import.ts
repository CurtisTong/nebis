/**
 * L0/L1 capture for hosts without native hooks (`nebis import`).
 *
 * Accepts a JSON object/array (including drafts downloaded from `nebis ui`),
 * JSONL, or plain text / Markdown chat excerpts from `--file` or stdin.
 *
 * Stays dry-run by default. With `--write`, appends normalized `source: "agent"`
 * observations (honestly marked as unmeasured by the kernel) to `queue/`. With
 * `--draft`, also builds schema-valid `p-YYYYMMDD-NNN` proposal drafts and
 * writes them into `proposals/pending/` when `--write` is passed. Never merges
 * directly into `memory.jsonl` or `skills/`.
 */

import fs from 'node:fs'
import path from 'node:path'

import { die, out, resolveContext } from './cli-core.js'
import {
  MAX_CLAIM_CHARS,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ITEMS,
  MAX_REF_CHARS,
  MAX_SESSION_ID_LENGTH,
  TOOL_ID_PATTERN,
} from './limits.js'
import { resolveLocale } from './locale.js'
import { checkProposalLimit } from './proposal.js'
import { normalize } from './record.js'
import { RiskError, classify, touchesProtected } from './risk.js'
import {
  StoreRecoveryError,
  acquireStoreLock,
  appendQueue,
  assertNoPendingStoreTx,
  initScope,
  layout,
  listProposals,
  writeProposal,
} from './store.js'
import { oneLine } from './text.js'
import { exists, nowIso, sha256, today } from './util.js'
import { formatSecretFindings, scanFields } from './secrets.js'
import { SKILL_NAME, ValidationError, assertProposalShape, hasValidBeforeAfter } from './validate.js'
import type { NormalizedRecord } from './record.js'
import type { RiskClassification } from './risk.js'
import { observedSessions } from './views.js'
import type { CliFlags } from './types.js'

type ReadStdin = (opts?: { idleMs?: number; maxMs?: number; maxBytes?: number | null }) => Promise<string>

interface ImportDefaults {
  tool: string
  kind: string
}

interface ImportBeforeAfter {
  before: string
  after: string
}

interface RawImportEntry {
  scope?: unknown
  kind?: unknown
  type?: unknown
  body?: unknown
  patch?: { after?: unknown } | null
  claim?: unknown
  text?: unknown
  content?: unknown
  title?: unknown
  tool?: unknown
  target?: unknown
  session?: unknown
  confidence?: unknown
  verification?: unknown
  when?: unknown
  notWhen?: unknown
  tags?: unknown
  aliases?: unknown
  validFrom?: unknown
  validUntil?: unknown
  beforeAfter?: unknown
  [key: string]: unknown
}

interface NormalizedImportItem {
  scope: string
  kind: string
  title: string
  claim: string
  body: string
  target: string
  tool: string
  session: string | null
  confidence: string
  beforeAfter: ImportBeforeAfter | null
  verification?: string
  patchAfter: string | null
  when?: string
  notWhen?: string
  tags?: string[]
  aliases?: string[]
  validFrom?: string
  validUntil?: string
}

interface DraftProposal {
  ts: string
  id: string
  scope: string
  action: string
  target: string
  confidence: string
  kind: string
  claim: string
  evidence: Array<{ session: string; step: number; signal: string; observationId?: string }>
  beforeAfter?: ImportBeforeAfter
  patch?: { before: null; after: string }
  verification?: string
  when?: string
  notWhen?: string
  tags?: string[]
  aliases?: string[]
  validFrom?: string
  validUntil?: string
  [key: string]: unknown
}

const SAFE_KIND = /^[a-z][a-z0-9-]{0,31}$/

function slugifySkillName(text: unknown, fallback: string = 'imported-playbook'): string {
  const ascii = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (ascii && SKILL_NAME.test(ascii)) return ascii
  return `${fallback}-${sha256(String(text ?? '')).slice(0, 6)}`
}

function truncateClaim(text: unknown): string {
  const clean = oneLine(String(text ?? '')).trim()
  if (clean.length <= MAX_CLAIM_CHARS) return clean
  return `${clean.slice(0, MAX_CLAIM_CHARS - 1)}…`
}

function cleanBeforeAfter(raw: unknown): ImportBeforeAfter | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const before = typeof record.before === 'string' ? record.before.trim() : ''
  const after = typeof record.after === 'string' ? record.after.trim() : ''
  if (!before || !after || before === after) return null
  return { before, after }
}

function normalizeEntry(raw: unknown, defaults: ImportDefaults): NormalizedImportItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entry = raw as RawImportEntry
  const isSkill = entry.scope === 'skill' || entry.kind === 'playbook' || entry.type === 'playbook'
  const rawBody =
    (typeof entry.body === 'string' && entry.body.trim()) ||
    (typeof entry.patch?.after === 'string' && entry.patch.after.trim()) ||
    (typeof entry.claim === 'string' && entry.claim.trim()) ||
    (typeof entry.text === 'string' && entry.text.trim()) ||
    (typeof entry.content === 'string' && entry.content.trim()) ||
    ''
  const rawTitle = (typeof entry.title === 'string' && entry.title.trim()) || ''
  const claimSource =
    (typeof entry.claim === 'string' && entry.claim.trim()) ||
    rawTitle ||
    rawBody
  if (!claimSource) return null

  const rawTool = typeof entry.tool === 'string' && TOOL_ID_PATTERN.test(entry.tool.trim())
    ? entry.tool.trim().toLowerCase()
    : defaults.tool
  const rawKind = typeof entry.kind === 'string' && SAFE_KIND.test(entry.kind.trim())
    ? entry.kind.trim()
    : defaults.kind
  const beforeAfter = cleanBeforeAfter(entry.beforeAfter)
  const target = isSkill
    ? (typeof entry.target === 'string' && SKILL_NAME.test(entry.target.trim())
        ? entry.target.trim()
        : slugifySkillName(rawTitle || claimSource))
    : 'memory.jsonl'
  const session = typeof entry.session === 'string' && entry.session.trim()
    ? oneLine(entry.session.trim()).slice(0, MAX_SESSION_ID_LENGTH)
    : null
  const confidence = typeof entry.confidence === 'string' && ['low', 'medium', 'high'].includes(entry.confidence) ? entry.confidence : 'medium'
  const cleanBoundary = (value: unknown) => {
    if (typeof value !== 'string') return undefined
    const cleaned = oneLine(value).trim()
    return cleaned ? cleaned.slice(0, 200) : undefined
  }
  const cleanTags = (value: unknown) => {
    const list = Array.isArray(value)
      ? value
      : typeof value === 'string'
        ? value.split(',')
        : []
    const cleaned = [...new Set(list.map((tag: unknown) => String(tag ?? '').trim().toLowerCase()).filter(Boolean))]
    return cleaned.length > 0 ? cleaned : undefined
  }
  const cleanAliases = (value: unknown) => {
    const list = Array.isArray(value)
      ? value
      : typeof value === 'string'
        ? value.split(/[,，]/)
        : []
    const seen = new Set<string>()
    const cleaned: string[] = []
    for (const rawAlias of list) {
      const alias = oneLine(String(rawAlias ?? '')).trim()
      const key = alias.normalize('NFKC').toLowerCase()
      if (!alias || seen.has(key)) continue
      seen.add(key)
      cleaned.push(alias)
    }
    return cleaned.length > 0 ? cleaned : undefined
  }
  const cleanDate = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

  return {
    scope: isSkill ? 'skill' : 'memory',
    kind: rawKind === 'playbook' ? 'template' : rawKind,
    title: rawTitle || truncateClaim(claimSource).slice(0, 64),
    claim: truncateClaim(claimSource),
    body: rawBody || claimSource,
    target,
    tool: rawTool,
    session,
    confidence,
    beforeAfter,
    verification: entry.verification === 'before-after' || (isSkill && beforeAfter) ? 'before-after' : undefined,
    patchAfter: typeof entry.patch?.after === 'string' ? entry.patch.after : null,
    ...(!isSkill ? {
      ...(cleanBoundary(entry.when) ? { when: cleanBoundary(entry.when) } : {}),
      ...(cleanBoundary(entry.notWhen) ? { notWhen: cleanBoundary(entry.notWhen) } : {}),
      ...(cleanTags(entry.tags) ? { tags: cleanTags(entry.tags) } : {}),
      ...(cleanAliases(entry.aliases) ? { aliases: cleanAliases(entry.aliases) } : {}),
      ...(cleanDate(entry.validFrom) ? { validFrom: cleanDate(entry.validFrom) } : {}),
      ...(cleanDate(entry.validUntil) ? { validUntil: cleanDate(entry.validUntil) } : {}),
    } : {}),
  }
}

function extractChatMarkdown(text: string, defaults: ImportDefaults): NormalizedImportItem[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const roleRe = /^\s*(?:\*\*)?(user|me|human|用户|我)(?:\*\*)?\s*[:：]\s*(.*)$/i
  const otherRoleRe = /^\s*(?:\*\*)?(assistant|ai|bot|system|助手|模型)(?:\*\*)?\s*[:：]/i
  const hasRoles = lines.some((l) => roleRe.test(l))

  const chunks: string[] = []
  if (hasRoles) {
    let cur: string | null = null
    for (const line of lines) {
      const m = roleRe.exec(line)
      if (m) {
        if (cur && cur.trim()) chunks.push(cur.trim())
        cur = m[2]
      } else if (otherRoleRe.test(line)) {
        if (cur && cur.trim()) chunks.push(cur.trim())
        cur = null
      } else if (cur !== null) {
        cur += (cur ? '\n' : '') + line
      }
    }
    if (cur && cur.trim()) chunks.push(cur.trim())
  } else if (/^\s*---\s*$/m.test(text)) {
    for (const part of text.split(/^\s*---\s*$/m)) {
      if (part.trim()) chunks.push(part.trim())
    }
  } else {
    for (const part of text.split(/\n{2,}/)) {
      const trimmed = part.trim()
      if (trimmed) chunks.push(trimmed)
    }
  }

  return chunks.map((chunk) => normalizeEntry({ text: chunk }, defaults)).filter((item): item is NormalizedImportItem => item !== null)
}

/** Parse JSON, JSONL, or plain text/Markdown into normalized import items. */
export function parseImportInput(rawText: unknown, { tool = 'import', kind = 'rule' }: { tool?: string; kind?: string } = {}): { format: string; items: NormalizedImportItem[]; total: number; truncated: boolean; warnings: string[] } {
  const text = String(rawText ?? '').trim()
  if (!text) return { format: 'empty', items: [], total: 0, truncated: false, warnings: [] }
  const defaults = { tool, kind }
  const warnings: string[] = []
  const capped = (items: NormalizedImportItem[]) => {
    const total = items.length
    const truncated = total > MAX_IMPORT_ITEMS
    if (truncated) warnings.push(`truncated to ${MAX_IMPORT_ITEMS} items`)
    return { items: items.slice(0, MAX_IMPORT_ITEMS), total, truncated }
  }

  // 1. Single JSON object or array
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text)
      const list = Array.isArray(parsed) ? parsed : [parsed]
      const items = list.map((row: unknown) => normalizeEntry(row, defaults)).filter((item): item is NormalizedImportItem => item !== null)
      const { items: kept, total, truncated } = capped(items)
      return { format: 'json', items: kept, total, truncated, warnings }
    } catch {
      // Fall through to JSONL if it looks like multiple JSON lines.
    }
  }

  // 2. JSONL
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (lines.length > 0 && lines.every((l) => l.startsWith('{') && l.endsWith('}'))) {
    const parsed: unknown[] = []
    let allOk = true
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line))
      } catch {
        allOk = false
        break
      }
    }
    if (allOk) {
      const items = parsed.map((row) => normalizeEntry(row, defaults)).filter((item): item is NormalizedImportItem => item !== null)
      const { items: kept, total, truncated } = capped(items)
      return { format: 'jsonl', items: kept, total, truncated, warnings }
    }
  }

  // 3. Plain text / Markdown
  const items = extractChatMarkdown(text, defaults)
  const { items: kept, total, truncated } = capped(items)
  return { format: 'text', items: kept, total, truncated, warnings }
}

function nextProposalIds(scope: string, cwd: string, count: number, dateStamp: string): string[] {
  const used = new Set<string>()
  const storeExists = exists(layout(scope, { cwd }).root)
  if (storeExists) {
    for (const bucket of ['pending', 'merged', 'rejected', 'rolled_back']) {
      for (const p of listProposals(scope, bucket, { cwd })) {
        if (typeof p?.id === 'string') used.add(p.id)
      }
    }
  }
  const ids: string[] = []
  let seq = 1
  while (ids.length < count && seq <= 999) {
    const candidate = `p-${dateStamp}-${String(seq).padStart(3, '0')}`
    if (!used.has(candidate)) {
      used.add(candidate)
      ids.push(candidate)
    }
    seq += 1
  }
  if (ids.length < count) throw new ValidationError('no free proposal ids remaining for today (001-999)')
  return ids
}

function ensureFrontmatter(target: string, title: string, body: string): string {
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(body)) return body
  const desc = oneLine(title || target).replace(/"/g, '\\"').slice(0, 200)
  return `---\nname: ${target}\ndescription: "${desc}"\n---\n\n${body.trim()}\n`
}

function buildRecord(item: NormalizedImportItem, session: string, cwd: string, ts: string, source: string = 'human'): NormalizedRecord {
  const ref = oneLine(item.claim || item.body).slice(0, MAX_REF_CHARS)
  return normalize(
    {
      ts,
      tool: item.tool,
      session,
      project: path.basename(cwd),
      cwd,
      outcome: 'partial',
      signals: [
        {
          type: 'S2',
          name: 'imported_note',
          count: 1,
          refs: ref ? [ref] : [],
          categories: source === 'human' ? { explicit: 1 } : { instruction: 1 },
        },
      ],
    },
    { source, tool: item.tool, cwd },
  )
}

function buildDraftProposal(item: NormalizedImportItem, id: string, session: string, ts: string, observationId: string | null = null): DraftProposal {
  const evidenceEntry: { session: string; step: number; signal: string; observationId?: string } = { session, step: 1, signal: 'S2' }
  if (typeof observationId === 'string' && observationId !== '') evidenceEntry.observationId = observationId
  const base: DraftProposal = {
    ts,
    id,
    scope: item.scope,
    action: 'add',
    target: item.target,
    confidence: item.confidence,
    kind: item.kind,
    claim: item.claim,
    evidence: [evidenceEntry],
  }
  if (item.beforeAfter) base.beforeAfter = item.beforeAfter
  if (item.scope === 'memory') {
    for (const field of ['when', 'notWhen', 'tags', 'aliases', 'validFrom', 'validUntil'] as const) {
      if (item[field] !== undefined) (base as Record<string, unknown>)[field] = item[field]
    }
  }
  if (item.scope === 'skill') {
    const after = item.patchAfter && item.patchAfter.trim()
      ? item.patchAfter
      : ensureFrontmatter(item.target, item.title, item.body)
    base.patch = { before: null, after }
    if (item.verification === 'before-after' && hasValidBeforeAfter(base)) {
      base.verification = 'before-after'
    }
  }
  return base
}

export async function cmdImport(flags: CliFlags, args: string[], cwd: string, readStdin: ReadStdin) {
  if (args.length || flags.rollback || flags.apply || flags.uninstall || flags.html) {
    die('import accepts [--file <path>] [--tool <id>] [--kind <slug>] [--source human|agent] [--draft] [--write] [--scope project|user] [--json]', 2)
  }
  const source = flags.source !== undefined ? String(flags.source).trim() : 'human'
  if (source !== 'human' && source !== 'agent') die(`invalid --source for import: ${flags.source} (use human or agent)`, 2)
  const tool = flags.tool !== undefined ? String(flags.tool).trim().toLowerCase() : 'import'
  if (!TOOL_ID_PATTERN.test(tool)) die(`invalid --tool: ${flags.tool}`, 2)
  const kind = flags.kind !== undefined ? String(flags.kind).trim() : 'rule'
  if (!SAFE_KIND.test(kind)) die(`invalid --kind: ${flags.kind}`, 2)

  let raw = ''
  if (flags.file) {
    let stat: fs.Stats
    try {
      stat = fs.statSync(flags.file)
    } catch (err) {
      die(`cannot read --file ${flags.file}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`, 2)
    }
    if (stat.size > MAX_IMPORT_BYTES) die(`import file exceeds ${MAX_IMPORT_BYTES} bytes`, 2)
    raw = fs.readFileSync(flags.file, 'utf8')
  } else {
    raw = await readStdin({ idleMs: 1500, maxMs: 5000, maxBytes: MAX_IMPORT_BYTES })
  }

  const locale = resolveLocale(flags.locale)
  const zh = locale === 'zh'
  const { scope, config } = resolveContext({ flags, cwd })
  const draft = Boolean(flags.draft)
  const write = Boolean(flags.write)
  const ts = nowIso()
  const dayStamp = today().replace(/-/g, '')

  const { format, items, total, truncated, warnings } = parseImportInput(raw, { tool, kind })
  if (items.length === 0) {
    die(zh ? '未解析到可导入的内容。请通过 --file 或标准输入提供文本/JSON。' : 'no importable items found; pass text or JSON via --file or stdin', 2)
  }

  const plan = items.map((item, idx) => {
    const hash = sha256(`${ts}:${idx}:${item.tool}:${item.claim}:${item.body}`).slice(0, 8)
    const session = item.session ?? `import-${dayStamp}-${hash}`
    return { item, session }
  })

  let previewIds: string[] = []
  if (draft) {
    try {
      previewIds = nextProposalIds(scope, cwd, plan.length, dayStamp)
    } catch (err) {
      die((err as Error).message, 3)
    }
  }

  const prepared = plan.map(({ item, session }, idx) => {
    const secrets = scanFields([
      ['title', item.title],
      ['claim', item.claim],
      ['body', item.body],
      ['when', item.when],
      ['notWhen', item.notWhen],
      ['tags', item.tags],
      ['aliases', item.aliases],
      ['beforeAfter.before', item.beforeAfter?.before],
      ['beforeAfter.after', item.beforeAfter?.after],
      ['patch.after', item.patchAfter],
    ])
    if (secrets.length > 0) {
      die(
        `item ${idx + 1}: secret-detected (${formatSecretFindings(secrets)}); redact credentials before importing`,
        3,
      )
    }
    const record = buildRecord(item, session, cwd, ts, source)
    let proposal = null
    if (draft) {
      proposal = buildDraftProposal(item, previewIds[idx], session, ts, record.id)
      try {
        assertProposalShape(proposal)
      } catch (err) {
        if (err instanceof ValidationError) die(`item ${idx + 1}: ${err.message}`, 3)
        throw err
      }
      if (touchesProtected(proposal, { cwd })) {
        die(`item ${idx + 1}: rule-tampering is not allowed`, 3)
      }
    }
    return {
      index: idx + 1,
      scope: item.scope,
      kind: item.kind,
      tool: item.tool,
      title: item.title,
      claim: item.claim,
      target: item.target,
      session,
      verification: proposal?.verification ?? null,
      record,
      proposal,
    }
  })

  let written: { queue: number; proposals: string[] } | null = null
  if (write) {
    if (!exists(layout(scope, { cwd }).root)) initScope(scope, { cwd })
    const release = acquireStoreLock(scope, { cwd })
    try {
      try {
        assertNoPendingStoreTx(scope, { cwd })
      } catch (err) {
        if (err instanceof StoreRecoveryError) die(err.message, 3)
        throw err
      }
      const pendingNow = listProposals(scope, 'pending', { cwd })
      if (draft) {
        checkProposalLimit(config, pendingNow.length, prepared.length)
      }
      const finalIds = draft ? nextProposalIds(scope, cwd, prepared.length, dayStamp) : []
      const writtenQueue: string[] = []
      const writtenProposals: string[] = []
      for (let i = 0; i < prepared.length; i += 1) {
        const entry = prepared[i]
        appendQueue(scope, entry.record, { cwd })
        writtenQueue.push(entry.session)
        if (draft && entry.proposal) {
          entry.proposal.id = finalIds[i]
          let risk: RiskClassification
          try {
            risk = classify(entry.proposal, config, {}, { cwd, storeScope: scope })
          } catch (err) {
            if (err instanceof RiskError) die(err.message, 3)
            throw err
          }
          const observed = observedSessions(scope, cwd)
          const saved = writeProposal(scope, { ...entry.proposal, risk: risk.risk, escalate: risk.escalate }, { cwd, observed })
          entry.proposal = saved as unknown as DraftProposal
          writtenProposals.push(saved.id)
        }
      }
      written = { queue: writtenQueue.length, proposals: writtenProposals }
    } finally {
      release()
    }
  }

  const payload = {
    scope,
    source,
    write,
    draft,
    tool,
    format,
    count: prepared.length,
    total,
    truncated,
    items: prepared.map((e) => ({
      index: e.index,
      scope: e.scope,
      kind: e.kind,
      tool: e.tool,
      title: e.title,
      claim: e.claim,
      target: e.target,
      session: e.session,
      verification: e.verification,
      proposalId: e.proposal?.id ?? null,
    })),
    written,
    warnings,
    note: zh
      ? `导入记录标记为 source="${source}"（${source === 'human' ? '人工显式录入' : '内核未直接观测'}）。未加 --write 时仅预览，不会写入存储；加 --draft 也仅生成待审提案，不会自动合入。`
      : `Imported rows are marked source="${source}" (${source === 'human' ? 'explicitly entered by the user' : 'not directly observed by the kernel'}). Dry-run without --write; --draft only writes pending proposals and never auto-merges.`,
  }

  if (flags.json) return out(payload, true)

  const lines = zh
    ? [
        write
          ? `已导入 ${prepared.length} 条记录到 ${scope === 'project' ? '项目库' : '个人库'}（格式：${format}，来源工具：${tool}）`
          : `预览导入 ${prepared.length} 条记录（格式：${format}，来源工具：${tool}，未写入）`,
        ...prepared.map((e) => `  ${e.index}. [${e.scope === 'skill' ? '模板' : '经验'}] ${oneLine(e.title)}${e.proposal ? ` → 提案 ${e.proposal.id}` : ''}`),
        write
          ? (draft ? `已写入 ${written!.queue} 条队列记录与 ${written!.proposals.length} 份待审提案（用 nebis proposal list 查看）。` : `已写入 ${written!.queue} 条队列记录。`)
          : '确认无误后加 `--write` 落盘（可同时加 `--draft` 直接生成待审提案）。',
      ]
    : [
        write
          ? `Imported ${prepared.length} item(s) into ${scope} (${format}, tool=${tool})`
          : `Preview: ${prepared.length} item(s) (${format}, tool=${tool}, dry-run)`,
        ...prepared.map((e) => `  ${e.index}. [${e.scope}] ${oneLine(e.title)}${e.proposal ? ` -> ${e.proposal.id}` : ''}`),
        write
          ? (draft ? `Wrote ${written!.queue} queue record(s) and ${written!.proposals.length} pending proposal(s).` : `Wrote ${written!.queue} queue record(s).`)
          : 'Re-run with --write to persist (add --draft to also create pending proposals).',
      ]
  return out(payload, false, lines.join('\n'))
}
