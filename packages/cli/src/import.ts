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

const SAFE_KIND = /^[a-z][a-z0-9-]{0,31}$/

function slugifySkillName(text: any, fallback: any = 'imported-playbook') {
  const ascii = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (ascii && SKILL_NAME.test(ascii)) return ascii
  return `${fallback}-${sha256(String(text ?? '')).slice(0, 6)}`
}

function truncateClaim(text: any) {
  const clean = oneLine(String(text ?? '')).trim()
  if (clean.length <= MAX_CLAIM_CHARS) return clean
  return `${clean.slice(0, MAX_CLAIM_CHARS - 1)}…`
}

function cleanBeforeAfter(raw: any) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const before = typeof raw.before === 'string' ? raw.before.trim() : ''
  const after = typeof raw.after === 'string' ? raw.after.trim() : ''
  if (!before || !after || before === after) return null
  return { before, after }
}

function normalizeEntry(raw: any, defaults: any) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const isSkill = raw.scope === 'skill' || raw.kind === 'playbook' || raw.type === 'playbook'
  const rawBody =
    (typeof raw.body === 'string' && raw.body.trim()) ||
    (typeof raw.patch?.after === 'string' && raw.patch.after.trim()) ||
    (typeof raw.claim === 'string' && raw.claim.trim()) ||
    (typeof raw.text === 'string' && raw.text.trim()) ||
    (typeof raw.content === 'string' && raw.content.trim()) ||
    ''
  const rawTitle = (typeof raw.title === 'string' && raw.title.trim()) || ''
  const claimSource =
    (typeof raw.claim === 'string' && raw.claim.trim()) ||
    rawTitle ||
    rawBody
  if (!claimSource) return null

  const rawTool = typeof raw.tool === 'string' && TOOL_ID_PATTERN.test(raw.tool.trim())
    ? raw.tool.trim().toLowerCase()
    : defaults.tool
  const rawKind = typeof raw.kind === 'string' && SAFE_KIND.test(raw.kind.trim())
    ? raw.kind.trim()
    : defaults.kind
  const beforeAfter = cleanBeforeAfter(raw.beforeAfter)
  const target = isSkill
    ? (typeof raw.target === 'string' && SKILL_NAME.test(raw.target.trim())
        ? raw.target.trim()
        : slugifySkillName(rawTitle || claimSource))
    : 'memory.jsonl'
  const session = typeof raw.session === 'string' && raw.session.trim()
    ? oneLine(raw.session.trim()).slice(0, MAX_SESSION_ID_LENGTH)
    : null
  const confidence = ['low', 'medium', 'high'].includes(raw.confidence) ? raw.confidence : 'medium'
  const cleanBoundary = (value: any) => {
    if (typeof value !== 'string') return undefined
    const cleaned = oneLine(value).trim()
    return cleaned ? cleaned.slice(0, 200) : undefined
  }
  const cleanTags = (value: any) => {
    const list = Array.isArray(value)
      ? value
      : typeof value === 'string'
        ? value.split(',')
        : []
    const cleaned = [...new Set(list.map((tag: any) => String(tag ?? '').trim().toLowerCase()).filter(Boolean))]
    return cleaned.length > 0 ? cleaned : undefined
  }
  const cleanAliases = (value: any) => {
    const list = Array.isArray(value)
      ? value
      : typeof value === 'string'
        ? value.split(/[,，]/)
        : []
    const seen = new Set()
    const cleaned: any[] = []
    for (const rawAlias of list) {
      const alias = oneLine(String(rawAlias ?? '')).trim()
      const key = alias.normalize('NFKC').toLowerCase()
      if (!alias || seen.has(key)) continue
      seen.add(key)
      cleaned.push(alias)
    }
    return cleaned.length > 0 ? cleaned : undefined
  }
  const cleanDate = (value: any) => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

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
    verification: raw.verification === 'before-after' || (isSkill && beforeAfter) ? 'before-after' : undefined,
    patchAfter: typeof raw.patch?.after === 'string' ? raw.patch.after : null,
    ...(!isSkill ? {
      ...(cleanBoundary(raw.when) ? { when: cleanBoundary(raw.when) } : {}),
      ...(cleanBoundary(raw.notWhen) ? { notWhen: cleanBoundary(raw.notWhen) } : {}),
      ...(cleanTags(raw.tags) ? { tags: cleanTags(raw.tags) } : {}),
      ...(cleanAliases(raw.aliases) ? { aliases: cleanAliases(raw.aliases) } : {}),
      ...(cleanDate(raw.validFrom) ? { validFrom: cleanDate(raw.validFrom) } : {}),
      ...(cleanDate(raw.validUntil) ? { validUntil: cleanDate(raw.validUntil) } : {}),
    } : {}),
  }
}

function extractChatMarkdown(text: any, defaults: any) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const roleRe = /^\s*(?:\*\*)?(user|me|human|用户|我)(?:\*\*)?\s*[:：]\s*(.*)$/i
  const otherRoleRe = /^\s*(?:\*\*)?(assistant|ai|bot|system|助手|模型)(?:\*\*)?\s*[:：]/i
  const hasRoles = lines.some((l: any) => roleRe.test(l))

  const chunks: any[] = []
  if (hasRoles) {
    let cur = null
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

  return chunks.map((chunk: any) => normalizeEntry({ text: chunk }, defaults)).filter(Boolean)
}

/** Parse JSON, JSONL, or plain text/Markdown into normalized import items. */
export function parseImportInput(rawText: any, { tool = 'import', kind = 'rule' }: any = {}) {
  const text = String(rawText ?? '').trim()
  if (!text) return { format: 'empty', items: [], total: 0, truncated: false, warnings: [] }
  const defaults = { tool, kind }
  const warnings: any[] = []
  const capped = (items: any) => {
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
      const items = list.map((row: any) => normalizeEntry(row, defaults)).filter(Boolean)
      const { items: kept, total, truncated } = capped(items)
      return { format: 'json', items: kept, total, truncated, warnings }
    } catch {
      // Fall through to JSONL if it looks like multiple JSON lines.
    }
  }

  // 2. JSONL
  const lines = text.split(/\r?\n/).map((l: any) => l.trim()).filter(Boolean)
  if (lines.length > 0 && lines.every((l: any) => l.startsWith('{') && l.endsWith('}'))) {
    const parsed: any[] = []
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
      const items = parsed.map((row: any) => normalizeEntry(row, defaults)).filter(Boolean)
      const { items: kept, total, truncated } = capped(items)
      return { format: 'jsonl', items: kept, total, truncated, warnings }
    }
  }

  // 3. Plain text / Markdown
  const items = extractChatMarkdown(text, defaults)
  const { items: kept, total, truncated } = capped(items)
  return { format: 'text', items: kept, total, truncated, warnings }
}

function nextProposalIds(scope: any, cwd: any, count: any, dateStamp: any) {
  const used = new Set()
  const storeExists = exists(layout(scope, { cwd }).root)
  if (storeExists) {
    for (const bucket of ['pending', 'merged', 'rejected', 'rolled_back']) {
      for (const p of listProposals(scope, bucket, { cwd })) {
        if (typeof p?.id === 'string') used.add(p.id)
      }
    }
  }
  const ids: any[] = []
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

function ensureFrontmatter(target: any, title: any, body: any) {
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(body)) return body
  const desc = oneLine(title || target).replace(/"/g, '\\"').slice(0, 200)
  return `---\nname: ${target}\ndescription: "${desc}"\n---\n\n${body.trim()}\n`
}

function buildRecord(item: any, session: any, cwd: any, ts: any, source: any = 'human') {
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

function buildDraftProposal(item: any, id: any, session: any, ts: any, observationId: any = null) {
  const evidenceEntry: any = { session, step: 1, signal: 'S2' }
  if (typeof observationId === 'string' && observationId !== '') evidenceEntry.observationId = observationId
  const base: any = {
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
    for (const field of ['when', 'notWhen', 'tags', 'aliases', 'validFrom', 'validUntil']) {
      if (item[field] !== undefined) base[field] = item[field]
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

export async function cmdImport(flags: any, args: any, cwd: any, readStdin: any) {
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
    let stat: any
    try {
      stat = fs.statSync(flags.file)
    } catch (err: any) {
      die(`cannot read --file ${flags.file}: ${err.code ?? err.message}`, 2)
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

  const plan = items.map((item: any, idx: any) => {
    const hash = sha256(`${ts}:${idx}:${item.tool}:${item.claim}:${item.body}`).slice(0, 8)
    const session = item.session ?? `import-${dayStamp}-${hash}`
    return { item, session }
  })

  let previewIds: any[] = []
  if (draft) {
    try {
      previewIds = nextProposalIds(scope, cwd, plan.length, dayStamp)
    } catch (err: any) {
      die(err.message, 3)
    }
  }

  const prepared = plan.map(({ item, session }: any, idx: any) => {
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
      } catch (err: any) {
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

  let written: any = null
  if (write) {
    if (!exists(layout(scope, { cwd }).root)) initScope(scope, { cwd })
    const release = acquireStoreLock(scope, { cwd })
    try {
      try {
        assertNoPendingStoreTx(scope, { cwd })
      } catch (err: any) {
        if (err instanceof StoreRecoveryError) die(err.message, 3)
        throw err
      }
      const pendingNow = listProposals(scope, 'pending', { cwd })
      if (draft) {
        checkProposalLimit(config, pendingNow.length, prepared.length)
      }
      const finalIds = draft ? nextProposalIds(scope, cwd, prepared.length, dayStamp) : []
      const writtenQueue: any[] = []
      const writtenProposals: any[] = []
      for (let i = 0; i < prepared.length; i += 1) {
        const entry = prepared[i]
        appendQueue(scope, entry.record, { cwd })
        writtenQueue.push(entry.session)
        if (draft && entry.proposal) {
          entry.proposal.id = finalIds[i]
          let risk: any
          try {
            risk = classify(entry.proposal, config, {}, { cwd })
          } catch (err: any) {
            if (err instanceof RiskError) die(err.message, 3)
            throw err
          }
          const saved = writeProposal(scope, { ...entry.proposal, risk: risk.risk, escalate: risk.escalate }, { cwd })
          entry.proposal = saved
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
    items: prepared.map((e: any) => ({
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
        ...prepared.map((e: any) => `  ${e.index}. [${e.scope === 'skill' ? '模板' : '经验'}] ${oneLine(e.title)}${e.proposal ? ` → 提案 ${e.proposal.id}` : ''}`),
        write
          ? (draft ? `已写入 ${written.queue} 条队列记录与 ${written.proposals.length} 份待审提案（用 nebis proposal list 查看）。` : `已写入 ${written.queue} 条队列记录。`)
          : '确认无误后加 `--write` 落盘（可同时加 `--draft` 直接生成待审提案）。',
      ]
    : [
        write
          ? `Imported ${prepared.length} item(s) into ${scope} (${format}, tool=${tool})`
          : `Preview: ${prepared.length} item(s) (${format}, tool=${tool}, dry-run)`,
        ...prepared.map((e: any) => `  ${e.index}. [${e.scope}] ${oneLine(e.title)}${e.proposal ? ` -> ${e.proposal.id}` : ''}`),
        write
          ? (draft ? `Wrote ${written.queue} queue record(s) and ${written.proposals.length} pending proposal(s).` : `Wrote ${written.queue} queue record(s).`)
          : 'Re-run with --write to persist (add --draft to also create pending proposals).',
      ]
  return out(payload, false, lines.join('\n'))
}
