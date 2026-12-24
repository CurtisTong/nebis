/**
 * Self-contained offline AI asset library view (`nebis ui`).
 *
 * Presents the store from the asset owner's perspective (both engineering and
 * non-engineering roles): accumulated rules & playbooks first, pending items
 * to capture second, team sharing third, and audit trails tucked into a
 * collapsible drawer.
 *
 * Stays 100% offline: no network APIs, no external stylesheets, no daemon.
 * In-page edits, manual capture and "add to library" actions operate strictly
 * on the browser preview and offer downloadable JSON drafts or copyable
 * prompts/commands so nothing mutates `.nebis/` behind the user's back.
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { VERSION, die, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { ASSETS_CSS, buildAssetsClientJs, lineDiff } from './assets-ui-assets.mjs'
import { conflictsSummary } from './conflicts.mjs'
import { healthSummary } from './health.mjs'
import { buildAuditReport } from './inspect-audit.mjs'
import { buildKnowledgeReview } from './knowledge-review.mjs'
import { INDEX_SKILL, MEMORY_SKILL } from './export.mjs'
import { activeMemory } from './lifecycle.mjs'
import { resolveLocale } from './locale.mjs'
import { isLearnable } from './record.mjs'
import { assertDays } from './days.mjs'
import {
  batchAge,
  layout,
  listProposals,
  listSkills,
  memoryHash,
  readBatch,
  readMemory,
  readQueueSince,
  readSkill,
  readUsage,
  showVersion,
  skillVersions,
} from './store.mjs'
import { loadTeam } from './team.mjs'
import { oneLine } from './text.mjs'
import { exists } from './util.mjs'

const GENERATED_SKILLS = new Set([MEMORY_SKILL, INDEX_SKILL])

const ICON_DATA_URI =
  'data:image/svg+xml,%3Csvg%20xmlns=%27http://www.w3.org/2000/svg%27%20viewBox=%270%200%20512%20512%27%3E%3Crect%20width=%27512%27%20height=%27512%27%20rx=%27112%27%20fill=%27%230F172A%27/%3E%3Ccircle%20cx=%27246%27%20cy=%27256%27%20r=%27146%27%20fill=%27none%27%20stroke=%27%23F8FAFC%27%20stroke-width=%2728%27/%3E%3Ccircle%20cx=%27246%27%20cy=%27256%27%20r=%2794%27%20fill=%27none%27%20stroke=%27%2338BDF8%27%20stroke-width=%2726%27/%3E%3Cpath%20d=%27M274%20282%20L332%20340%20L432%20240%27%20fill=%27none%27%20stroke=%27%230F172A%27%20stroke-width=%2758%27%20stroke-linecap=%27square%27%20stroke-linejoin=%27miter%27%20stroke-miterlimit=%276%27/%3E%3Cpath%20d=%27M282%20290%20L332%20340%20L424%20248%27%20fill=%27none%27%20stroke=%27%23FBBF24%27%20stroke-width=%2730%27%20stroke-linecap=%27butt%27%20stroke-linejoin=%27miter%27%20stroke-miterlimit=%276%27/%3E%3C/svg%3E'

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text ?? ''))
  if (!match) return { meta: {}, body: String(text ?? '').trim() }
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim())
    if (!kv) continue
    let val = kv[2].trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    meta[kv[1].toLowerCase()] = val
  }
  return { meta, body: match[2].trim() }
}

/**
 * Cut a one-line label without breaking the Latin word / identifier it ends in.
 * A token that only slightly overflows is kept whole; a longer one is dropped
 * from its start, so a title never reads `WEB_PROVIDER_ERR…` or `descripti…`.
 */
function clipLabel(text, max = 56) {
  const clean = oneLine(String(text ?? ''))
  if (clean.length <= max) return clean
  const isWord = (ch) => /[A-Za-z0-9_\-./]/.test(ch ?? '')
  let end = max
  if (isWord(clean[end - 1]) && isWord(clean[end])) {
    let right = end
    while (right < clean.length && isWord(clean[right])) right += 1
    if (right - max <= 12) end = right
    else {
      let left = end
      while (left > 0 && isWord(clean[left - 1])) left -= 1
      if (left > 0) end = left
    }
  }
  const cut = clean.slice(0, end).replace(/[\s,.;:!?，。；：、/\\-]+$/u, '').trimEnd()
  return `${cut || clean.slice(0, max - 1)}…`
}

function firstSentence(text, max = 56) {
  const clean = oneLine(String(text ?? ''))
  if (!clean) return ''
  const colon = clean.split('：')[0].trim()
  if (colon.length >= 8 && colon.length <= max && clean.includes('：')) return colon
  const split = clean.split(/[。！？；.!?;\n]/)[0].trim()
  const base = split.length >= 6 ? split : clean
  return clipLabel(base, max)
}

/**
 * A summary that only repeats the title (bar trailing punctuation) adds a line
 * of noise to every card: callers render it only when it says something more.
 */
function distinctSummary(title, summary) {
  const clean = String(summary ?? '').trim()
  if (!clean) return ''
  const strip = (value) => String(value ?? '').replace(/[\s。．.!！?？…]+$/u, '').trim()
  return strip(clean) === strip(title) ? '' : clean
}

function inferCategory(text, meta = {}) {
  const explicit = String(meta.category ?? '').toLowerCase()
  if (['dev', 'doc', 'review', 'comms', 'general'].includes(explicit)) return explicit
  const hay = String(text ?? '').toLowerCase()
  if (/(npm|git|commit|test|cli|api|sql|docker|bash|json|code|bug|build|deploy|exit|脚本|代码|接口|测试|提交|部署|退出码|版本号|仓库|回读|回放)/.test(hay)) return 'dev'
  if (/(合同|法务|审批|合规|核对|报销|审核|简历|免责|风险|条款|财务|隐私|disclosure|检查)/.test(hay)) return 'review'
  if (/(周报|prd|纪要|文档|模板|sop|制度|方案|报告|复盘|大纲|招标|手册|checklist|清单)/.test(hay)) return 'doc'
  if (/(邮件|语气|文案|公关|回复|口径|客服|沟通|标题|汇报|致谢|公告)/.test(hay)) return 'comms'
  return 'general'
}

function buildCopyPrompt(title, body, kind, locale, { when = '', notWhen = '' } = {}) {
  const zh = locale === 'zh'
  const cleanTitle = oneLine(title)
  const cleanBody = String(body ?? '').trim()
  const bounds = [
    when ? (zh ? `适用场景：${oneLine(when)}` : `Applies when: ${oneLine(when)}`) : '',
    notWhen ? (zh ? `不适用：${oneLine(notWhen)}` : `Does not apply when: ${oneLine(notWhen)}`) : '',
  ].filter(Boolean)
  const suffix = bounds.length > 0 ? `\n${bounds.map((line) => `- ${line}`).join('\n')}` : ''
  if (zh) {
    return kind === 'playbook'
      ? `请按以下模板/流程执行本次任务（${cleanTitle}）：\n\n${cleanBody}`
      : `请在本轮任务中遵守以下经验约束：\n- ${cleanBody}${suffix}`
  }
  return kind === 'playbook'
    ? `Follow this playbook (${cleanTitle}) for the current task:\n\n${cleanBody}`
    : `Apply this rule during the current task:\n- ${cleanBody}${suffix}`
}

function countUsage(rows, sinceMs) {
  const skills = new Map()
  const memories = new Map()
  let reusesInWindow = 0
  let reusesTotal = 0
  let memorySkillReads = 0
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const tsMs = Date.parse(row.ts ?? '')
    const inWindow = Number.isFinite(tsMs) && tsMs >= sinceMs
    if (row.kind === 'skill' && typeof row.name === 'string') {
      // Generated bundles (nebis-memory / nebis-index) are read as a whole: one
      // read covers every entry and cannot be attributed to a single asset.
      // They are reported as bundle reads, never as asset reuse, so the headline
      // reuse total is the sum of the per-asset counts.
      if (GENERATED_SKILLS.has(row.name)) {
        if (inWindow && row.name === MEMORY_SKILL) memorySkillReads += 1
        continue
      }
      const cur = skills.get(row.name) ?? { total: 0, recent: 0, lastUsedAt: null }
      cur.total += 1
      if (inWindow) cur.recent += 1
      if (row.ts && (!cur.lastUsedAt || row.ts > cur.lastUsedAt)) cur.lastUsedAt = row.ts
      skills.set(row.name, cur)
      reusesTotal += 1
      if (inWindow) reusesInWindow += 1
    } else if (row.kind === 'memory' && typeof row.name === 'string') {
      const cur = memories.get(row.name) ?? { total: 0, recent: 0, lastUsedAt: null }
      cur.total += 1
      if (inWindow) cur.recent += 1
      if (row.ts && (!cur.lastUsedAt || row.ts > cur.lastUsedAt)) cur.lastUsedAt = row.ts
      memories.set(row.name, cur)
      reusesTotal += 1
      if (inWindow) reusesInWindow += 1
    }
  }
  return { skills, memories, reusesInWindow, reusesTotal, memorySkillReads }
}

function safeEvidence(list) {
  if (!Array.isArray(list)) return []
  return list
    .filter((item) => item && typeof item === 'object')
    .slice(0, 10)
    .map((item) => ({
      session: typeof item.session === 'string' ? item.session : '',
      signal: typeof item.signal === 'string' ? item.signal : '',
      step: typeof item.step === 'number' ? item.step : null,
    }))
}

function tierForMemory(entry, mergedProposal, locale) {
  const zh = locale === 'zh'
  const ev = safeEvidence(entry.evidence)
  const sessions = new Set(ev.map((e) => e.session).filter(Boolean)).size
  if (sessions > 0) {
    return {
      tier: 'T1',
      tierDetail: zh ? `${sessions} 次对话提及` : `seen in ${sessions} session(s)`,
    }
  }
  if (mergedProposal?.evidence?.length) {
    const n = new Set(mergedProposal.evidence.map((e) => e.session).filter(Boolean)).size || 1
    return {
      tier: 'T1',
      tierDetail: zh ? `${n} 次对话提及` : `seen in ${n} session(s)`,
    }
  }
  return {
    tier: 'T0',
    tierDetail: zh ? '人工直录' : 'self-authored',
  }
}

function tierForSkill(mergedProposal, locale) {
  const zh = locale === 'zh'
  const replay = mergedProposal?.replay
  if (replay && (replay.passed === true || replay.runId || replay.id)) {
    const runs = typeof replay.runs === 'number' ? replay.runs : null
    return {
      tier: 'T3',
      tierDetail: zh ? (runs ? `实测通过 · ${runs} 轮` : '实测通过') : (runs ? `replay passed · ${runs} runs` : 'replay passed'),
    }
  }
  if (mergedProposal?.beforeAfter?.before && mergedProposal?.beforeAfter?.after) {
    return {
      tier: 'T2',
      tierDetail: zh ? '案例已验' : 'before/after reviewed',
    }
  }
  const ev = safeEvidence(mergedProposal?.evidence)
  if (ev.length > 0) {
    const n = new Set(ev.map((e) => e.session).filter(Boolean)).size || ev.length
    return {
      tier: 'T1',
      tierDetail: zh ? `${n} 次对话来源` : `${n} session(s) cited`,
    }
  }
  return {
    tier: 'T0',
    tierDetail: zh ? '人工编写' : 'manual',
  }
}

function normalizeBeforeAfter(raw) {
  if (!raw || typeof raw !== 'object') return null
  const before = typeof raw.before === 'string' ? raw.before.trim() : ''
  const after = typeof raw.after === 'string' ? raw.after.trim() : ''
  if (!before && !after) return null
  return { before, after }
}

function memoryBounds(entry) {
  const when = typeof entry?.when === 'string' && entry.when.trim() ? oneLine(entry.when).trim() : null
  const notWhen = typeof entry?.notWhen === 'string' && entry.notWhen.trim() ? oneLine(entry.notWhen).trim() : null
  const tags = Array.isArray(entry?.tags) ? entry.tags.filter((tag) => typeof tag === 'string' && tag.trim()) : []
  const validUntil = typeof entry?.validUntil === 'string' && entry.validUntil.trim() ? entry.validUntil.trim() : null
  return {
    ...(when ? { when } : {}),
    ...(notWhen ? { notWhen } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(validUntil ? { validUntil } : {}),
  }
}

/** Parse the manual-add tag field. Also inlined into the standalone page. */
export function parseTagInputValue(raw) {
  const seen = new Set()
  return String(raw || '')
    .split(/[,，]/)
    .map((tag) => tag.trim().toLowerCase())
    .filter((tag) => {
      if (!tag || seen.has(tag)) return false
      seen.add(tag)
      return true
    })
}

/** A `validUntil` day is inclusive, and the kernel compares days in UTC. */
export function isExpiredOn(validUntil, today = new Date().toISOString().slice(0, 10)) {
  const match = typeof validUntil === 'string' ? /^(\d{4}-\d{2}-\d{2})/.exec(validUntil) : null
  return Boolean(match && match[1] < today)
}

/** Attach adjacent-version line diffs (oldest → newest order). */
export function versionsWithDiffs(items) {
  return items.map((item, index) => ({
    ...item,
    diffFromPrevious: index === 0 ? null : {
      fromVersionId: items[index - 1].versionId,
      toVersionId: item.versionId,
      ...lineDiff(items[index - 1].text, item.text),
    },
  }))
}

function skillVersionHistory(scope, name, currentSkill, mergedProposals, currentProposal, opts) {
  const currentHash = currentSkill.hash.slice(0, 12)
  const entries = []
  const seen = new Set()
  for (const { hash } of skillVersions(scope, name, opts)) {
    if (seen.has(hash)) continue
    seen.add(hash)
    const stored = showVersion(scope, name, hash, opts)
    if (!stored || !stored.restorable) continue
    entries.push({ hash, text: stored.text, file: stored.file })
  }
  if (!seen.has(currentHash)) entries.push({ hash: currentHash, text: currentSkill.text, file: currentSkill.file })
  const proposals = mergedProposals.filter((proposal) => proposal?.scope === 'skill' && proposal.target === name)
  const versions = entries.map((entry) => {
    const matching = proposals.filter((proposal) => proposal.afterHash === entry.hash)
      .sort((a, b) => String(b.appliedAt ?? b.ts ?? '').localeCompare(String(a.appliedAt ?? a.ts ?? '')))
    const proposal = matching[0] ?? (entry.hash === currentHash ? currentProposal : null)
    const evidence = safeEvidence(proposal?.evidence)
    const tier = proposal?.replay
      ? 'T3'
      : proposal?.beforeAfter?.before && proposal?.beforeAfter?.after
        ? 'T2' : evidence.length > 0 ? 'T1' : 'T0'
    const mtime = entry.file && fs.existsSync(entry.file) ? fs.statSync(entry.file).mtime.toISOString() : null
    return {
      versionId: `skill:${name}@${entry.hash}`,
      hash: entry.hash,
      at: proposal?.appliedAt ?? proposal?.ts ?? mtime,
      current: entry.hash === currentHash,
      text: entry.text,
      source: 'skill',
      proposalId: proposal?.id ?? null,
      tier,
      evidenceCount: evidence.length,
      beforeAfter: normalizeBeforeAfter(proposal?.beforeAfter),
      replay: proposal?.replay
        ? {
            runId: proposal.replay.runId ?? null,
            verdict: proposal.replay.verdict ?? null,
            passed: typeof proposal.replay.passed === 'boolean'
              ? proposal.replay.passed
              : proposal.replay.verdict === 'improved',
          }
        : null,
    }
  }).sort((a, b) =>
    Number(a.current) - Number(b.current) || String(a.at ?? '').localeCompare(String(b.at ?? '')) || a.hash.localeCompare(b.hash))
  return versionsWithDiffs(versions)
}

function memoryVersionHistory(entry, rawMemory) {
  const chain = []
  const seen = new Set()
  const byId = new Map(rawMemory.filter((row) => row && typeof row.id === 'string').map((row) => [row.id, row]))
  let current = entry
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    chain.unshift(current)
    let previous = null
    if (Array.isArray(current.sourceIds)) {
      for (const row of rawMemory) {
        if (!row || typeof row.id !== 'string') continue
        if (current.sourceIds.includes(`memory:${row.id}@${memoryHash(row)}`)) {
          previous = row
          break
        }
      }
    }
    if (!previous && typeof current.supersedes === 'string') {
      previous = byId.get(current.supersedes) ?? rawMemory.find((row) => row?.id === current.supersedes) ?? null
    }
    current = previous
  }
  const versions = chain.map((row) => {
    const hash = memoryHash(row)
    const evidence = safeEvidence(row.evidence)
    return {
      versionId: `memory:${row.id}@${hash}`,
      hash: hash.slice(0, 12),
      at: typeof row.ts === 'string' ? row.ts : null,
      current: row === entry,
      text: typeof row.claim === 'string' ? row.claim : '',
      source: 'memory',
      proposalId: row.proposal ?? null,
      tier: evidence.length > 0 ? 'T1' : 'T0',
      evidenceCount: evidence.length,
      beforeAfter: normalizeBeforeAfter(row.beforeAfter),
      replay: null,
    }
  })
  return versionsWithDiffs(versions)
}

/** Build a read-only asset-centric payload from a local nebis store. */
export function buildAssetView(scope, cwd, { days = 30, now = Date.now(), locale = 'zh', home, env } = {}) {
  const zh = locale === 'zh'
  const opts = { cwd, ...(home !== undefined ? { home } : {}), ...(env !== undefined ? { env } : {}) }
  const paths = layout(scope, opts)
  const storeExists = exists(paths.root)
  const warnings = []
  const onError = (err) => warnings.push(oneLine(`${err.file ? path.basename(err.file) : 'store'}: ${err.message}`))

  const rawMemory = storeExists ? readMemory(scope, { ...opts, onError }) : []
  const memories = activeMemory(rawMemory)
  const skillNames = storeExists ? listSkills(scope, opts) : []
  const usageRows = storeExists ? readUsage(scope, { ...opts, onError }) : []
  const pendingProposals = storeExists ? listProposals(scope, 'pending', { ...opts, onError }) : []
  const mergedProposals = storeExists ? listProposals(scope, 'merged', { ...opts, onError }) : []

  let openBatch = null
  if (storeExists && exists(paths.batch)) {
    try {
      openBatch = readBatch(scope, opts)
    } catch (err) {
      warnings.push(oneLine(`batch.json: ${err.message}`))
    }
  }

  const sinceMs = now - days * 86_400_000
  const queueRows = storeExists
    ? readQueueSince(scope, sinceMs, { ...opts, onError })
    : []

  let queueTokensIn = 0
  let queueTokensOut = 0
  for (const row of queueRows) {
    if (row?.tokens) {
      if (typeof row.tokens.in === 'number') queueTokensIn += row.tokens.in
      if (typeof row.tokens.out === 'number') queueTokensOut += row.tokens.out
    }
  }

  const usage = countUsage(usageRows, sinceMs)
  const mergedById = new Map(mergedProposals.map((p) => [p.id, p]))
  const latestMergedBySkill = new Map()
  for (const p of mergedProposals) {
    if (p.scope !== 'skill' || !p.target) continue
    const prev = latestMergedBySkill.get(p.target)
    if (!prev || String(p.appliedAt ?? p.ts ?? '') > String(prev.appliedAt ?? prev.ts ?? '')) {
      latestMergedBySkill.set(p.target, p)
    }
  }

  const assets = []

  for (const entry of memories) {
    const proposal = entry.proposal ? mergedById.get(entry.proposal) : null
    const { tier, tierDetail } = tierForMemory(entry, proposal, locale)
    const stat = usage.memories.get(entry.id) ?? { total: 0, recent: 0, lastUsedAt: null }
    const claim = String(entry.claim ?? '').trim()
    const title = firstSentence(claim, 52) || entry.id
    const summary = claim.length > 140 ? clipLabel(claim, 140) : claim
    const category = inferCategory(`${entry.kind ?? ''} ${claim}`)
    const ev = safeEvidence(entry.evidence)
    const shareReady = ev.length >= 1 && !/[/\\](Users|home)[/\\]|[A-Z]:\\/i.test(claim)
    const bounds = memoryBounds(entry)
    assets.push({
      id: entry.id,
      kind: 'rule',
      subkind: entry.kind ?? 'memory',
      title,
      summary: distinctSummary(title, summary),
      body: claim,
      ...bounds,
      category,
      tier,
      tierDetail,
      reuses: stat.recent,
      reusesTotal: stat.total,
      lastUsedAt: stat.lastUsedAt,
      updatedAt: entry.updatedAt ?? entry.ts ?? null,
      evidenceCount: ev.length,
      evidence: ev,
      beforeAfter: normalizeBeforeAfter(entry.beforeAfter ?? proposal?.beforeAfter),
      shareReady,
      shareReason: shareReady
        ? (zh ? '已有来源记录且不含本机路径，可推荐给团队' : 'Backed by evidence with no local path; ready to share')
        : (zh ? '建议先补充来源或移除本机路径后再分享' : 'Add evidence and strip local paths before sharing'),
      copyPrompt: buildCopyPrompt(title, claim, 'rule', locale, { when: bounds.when ?? '', notWhen: bounds.notWhen ?? '' }),
      versions: memoryVersionHistory(entry, rawMemory),
      audit: {
        storageKind: 'memory',
        rawKind: entry.kind ?? 'memory',
        scope,
        proposalId: entry.proposal ?? null,
        hash: memoryHash(entry).slice(0, 12),
        forced: Boolean(proposal?.forced),
        status: entry.status ?? 'merged',
      },
    })
  }

  let generatedSkipped = 0
  for (const name of skillNames) {
    if (GENERATED_SKILLS.has(name)) {
      generatedSkipped += 1
      continue
    }
    const skill = readSkill(scope, name, opts)
    if (!skill) continue
    const { meta, body } = parseFrontmatter(skill.text)
    const proposal = latestMergedBySkill.get(name) ?? null
    const { tier, tierDetail } = tierForSkill(proposal, locale)
    const stat = usage.skills.get(name) ?? { total: 0, recent: 0, lastUsedAt: null }
    const title = meta.title || (meta.description ? `${name} · ${firstSentence(meta.description, 40)}` : name)
    const summary = distinctSummary(title, meta.description || firstSentence(body, 140) || name)
    const category = inferCategory(`${name} ${summary} ${body}`, meta)
    const ev = safeEvidence(proposal?.evidence)
    const shareReady = tier === 'T2' || tier === 'T3' || stat.total >= 2
    assets.push({
      id: `skill:${name}`,
      kind: 'playbook',
      subkind: meta.tier ?? 'skill',
      title,
      summary,
      body: body || skill.text,
      category,
      tier,
      tierDetail,
      reuses: stat.recent,
      reusesTotal: stat.total,
      lastUsedAt: stat.lastUsedAt,
      updatedAt: proposal?.appliedAt ?? proposal?.ts ?? null,
      evidenceCount: ev.length,
      evidence: ev,
      beforeAfter: normalizeBeforeAfter(proposal?.beforeAfter),
      shareReady,
      shareReason: shareReady
        ? (zh ? (tier === 'T3' ? '已通过实测核验，适合共享' : '已有复核或多次复用记录，可推荐给团队') : 'Verified or reused multiple times; ready to share')
        : (zh ? '建议先补充前后对比案例或通过实测后再分享' : 'Add a before/after example or replay check before sharing'),
      copyPrompt: buildCopyPrompt(name, body || skill.text, 'playbook', locale),
      versions: skillVersionHistory(scope, name, skill, mergedProposals, latestMergedBySkill.get(name) ?? null, opts),
      audit: {
        storageKind: 'skill',
        rawKind: meta.tier ?? 'skill',
        scope,
        proposalId: proposal?.id ?? null,
        hash: skill.hash.slice(0, 12),
        forced: Boolean(proposal?.forced),
        status: 'active',
      },
    })
  }

  assets.sort((a, b) => {
    if (b.reusesTotal !== a.reusesTotal) return b.reusesTotal - a.reusesTotal
    return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))
  })

  const pending = []
  for (const p of pendingProposals) {
    const isSkill = p.scope === 'skill'
    const rawBody = isSkill ? (p.patch?.after ?? '') : (p.claim ?? '')
    const parsed = isSkill ? parseFrontmatter(rawBody) : { meta: {}, body: String(rawBody) }
    const title = isSkill
      ? (p.target ? `${p.target} · ${firstSentence(parsed.meta.description || parsed.body, 36)}` : firstSentence(parsed.body, 48))
      : firstSentence(rawBody, 52)
    const ev = safeEvidence(p.evidence)
    const sessions = new Set(ev.map((e) => e.session).filter(Boolean)).size
    const tier = isSkill ? (p.replay ? 'T3' : p.beforeAfter ? 'T2' : 'T0') : (sessions > 0 ? 'T1' : 'T0')
    const bounds = isSkill ? {} : memoryBounds(p)
    pending.push({
      id: p.id,
      sourceType: 'proposal',
      kind: isSkill ? 'playbook' : 'rule',
      title: title || p.id,
      body: parsed.body || String(rawBody),
      ...bounds,
      category: inferCategory(`${p.target ?? ''} ${rawBody}`, parsed.meta),
      reason: sessions > 0
        ? (zh ? `来自待审提案，关联 ${sessions} 次真实对话证据` : `Pending proposal backed by ${sessions} session(s)`)
        : (zh ? '来自待审提案（暂无会话证据）' : 'Pending proposal (no session evidence cited)'),
      tier,
      tool: p.tool ?? null,
      signalType: ev[0]?.signal ?? null,
      createdAt: p.ts ?? null,
      evidence: ev,
      beforeAfter: normalizeBeforeAfter(p.beforeAfter ?? (p.patch?.before && p.patch?.after ? { before: p.patch.before, after: p.patch.after } : null)),
      batchId: p.batch ?? null,
      commandHint: `nebis proposal show ${p.id} && nebis proposal accept ${p.id}`,
      draftProposal: p,
    })
  }

  let batchMeta = null
  if (openBatch && Array.isArray(openBatch.records)) {
    const learnable = openBatch.records.filter((r) => isLearnable(r))
    const age = batchAge(openBatch, now)
    batchMeta = {
      id: openBatch.id ?? 'open-batch',
      records: openBatch.records.length,
      learnable: learnable.length,
      attempts: openBatch.attempts ?? 0,
      ageHours: typeof age?.hours === 'number' ? age.hours : null,
    }
    learnable.forEach((rec, idx) => {
      const sigs = (rec.signals ?? []).filter((s) => s.type === 'S1' || s.type === 'S2')
      for (let sIdx = 0; sIdx < sigs.length; sIdx += 1) {
        const sig = sigs[sIdx]
        const refs = Array.isArray(sig.refs) ? sig.refs.filter(Boolean) : []
        const excerpt = refs.join(' · ')
        const isCorrection = sig.type === 'S2'
        const toolLabel = rec.tool || (zh ? '未知宿主' : 'unknown host')
        const isPointerOnly = /^(line|step|turn|msg):\d+$/i.test(excerpt.trim())
        const title = excerpt && !isPointerOnly
          ? firstSentence(excerpt, 52)
          : (isCorrection
              ? (zh ? `${toolLabel} 中的一次人工纠偏${excerpt ? `（${excerpt}）` : ''}` : `Correction in ${toolLabel}${excerpt ? ` (${excerpt})` : ''}`)
              : (zh ? `${toolLabel} 中的一次 ${sig.name || 'S1'} 失败${excerpt ? `（${excerpt}）` : ''}` : `${sig.name || 'S1'} failure in ${toolLabel}${excerpt ? ` (${excerpt})` : ''}`))
        const body = excerpt || (zh ? `来源：${toolLabel}（${sig.name || sig.type}）。请结合当时对话补充可复用的做法。` : `Source: ${toolLabel} (${sig.name || sig.type}). Summarize the reusable takeaway from this session.`)
        const draftId = `p-draft-${idx + 1}-${sIdx + 1}`
        pending.push({
          id: `${batchMeta.id}:${idx}:${sIdx}`,
          sourceType: 'signal',
          kind: 'rule',
          title,
          body,
          category: inferCategory(`${sig.name ?? ''} ${excerpt}`),
          reason: isCorrection
            ? (zh ? `你在 ${toolLabel} 中纠偏了 AI，建议提炼为一条长期经验` : `You corrected the AI in ${toolLabel}; consider saving it as a rule`)
            : (zh ? `${toolLabel} 出现 ${sig.name || 'S1'} 失败，可确认是否值得记录避坑` : `${sig.name || 'S1'} failure observed in ${toolLabel}`),
          tier: rec.source === 'agent' ? 'T0' : 'T1',
          tool: rec.tool ?? null,
          signalType: sig.type,
          createdAt: rec.ts ?? openBatch.created ?? null,
          evidence: [{ session: rec.session ?? '', signal: sig.type, step: 1 }],
          beforeAfter: null,
          batchId: batchMeta.id,
          commandHint: 'nebis reflect --compact',
          draftProposal: {
            id: draftId,
            scope: 'memory',
            action: 'add',
            target: 'memory.jsonl',
            confidence: isCorrection ? 'medium' : 'low',
            kind: isCorrection ? 'rule' : 'gotcha',
            claim: body,
            evidence: rec.session ? [{ session: rec.session, step: 1, signal: sig.type }] : [],
          },
        })
      }
    })
  }

  let team = { configured: false, usable: false, assets: [] }
  try {
    const config = loadConfig(cwd)
    const loaded = loadTeam({ cwd, ...(home !== undefined ? { home } : {}), ...(env !== undefined ? { env } : {}), config })
    team = {
      configured: Boolean(loaded.configured),
      usable: Boolean(loaded.usable),
      assets: (loaded.skills ?? []).map((skill) => {
        const { meta, body } = parseFrontmatter(skill.text ?? '')
        const title = meta.title || (meta.description ? `${skill.name} · ${firstSentence(meta.description, 40)}` : skill.name)
        return {
          id: `team:${skill.name}`,
          kind: 'playbook',
          title,
          summary: distinctSummary(title, meta.description || firstSentence(body, 140) || skill.name),
          body: body || skill.text || '',
          category: inferCategory(`${skill.name} ${body}`, meta),
          tier: 'T2',
          tierDetail: zh ? '团队已发布' : 'team published',
          status: skill.status ?? 'published',
          copyPrompt: buildCopyPrompt(skill.name, body || skill.text || '', 'playbook', locale),
        }
      }),
    }
  } catch (err) {
    warnings.push(oneLine(`team: ${err.message}`))
  }

  const rules = assets.filter((a) => a.kind === 'rule').length
  const playbooks = assets.filter((a) => a.kind === 'playbook').length
  const verifiedCount = assets.filter((a) => a.tier !== 'T0').length

  let health = {
    scope, window: { days, start: new Date(now - days * 86_400_000).toISOString(), end: new Date(now).toISOString() },
    days, totalSkills: 0, issueCount: 0, issues: [], warnings: [], note: '',
  }
  let conflicts = { scope, total: 0, count: 0, items: [], warnings: [], note: '' }
  try {
    health = healthSummary(scope, cwd, { days, now, home })
  } catch (err) {
    warnings.push(oneLine(`health: ${err.message}`))
  }
  try {
    conflicts = conflictsSummary(scope, cwd, { home, env })
  } catch (err) {
    warnings.push(oneLine(`conflicts: ${err.message}`))
  }

  let auditEntries = []
  try {
    auditEntries = buildAuditReport(scope, cwd, { now, ...(home !== undefined ? { home } : {}) }).rows
  } catch (err) {
    warnings.push(oneLine(`audit: ${err.message}`))
  }
  let decaySuggestions = []
  let governanceHistory = { memory: [], policies: [] }
  try {
    const review = buildKnowledgeReview(scope, cwd, { days, now })
    const order = ['expired', 'post-read-failing', 'conflicting', 'scope-mismatch', 'unused-stale', 'expiring-soon']
    decaySuggestions = review.versions
      .filter((item) => item.decay?.reasonCodes?.length)
      .map((item) => ({
        knowledgeId: item.knowledgeId,
        kind: item.knowledgeId.startsWith('memory:') ? 'memory' : 'skill',
        status: item.decay.status,
        reasonCodes: item.decay.reasonCodes,
        scopeWarnings: item.decay.scopeWarnings,
        recommendedAction: item.decay.recommendedAction,
        nextCommand: item.decay.nextCommand,
      }))
      .sort((a, b) => order.indexOf(a.reasonCodes[0]) - order.indexOf(b.reasonCodes[0]) || a.knowledgeId.localeCompare(b.knowledgeId))
    governanceHistory = {
      memory: review.governance?.history ?? [],
      policies: review.governance?.policies ?? [],
    }
  } catch (err) {
    warnings.push(oneLine(`decay: ${err.message}`))
  }

  return {
    scope,
    locale,
    source: 'store',
    generatedAt: new Date(now).toISOString(),
    days,
    projectName: scope === 'project' ? path.basename(cwd) : (zh ? '个人库' : 'Personal'),
    summary: {
      totalAssets: assets.length,
      rules,
      playbooks,
      reusesInWindow: usage.reusesInWindow,
      reusesTotal: usage.reusesTotal,
      pendingCount: pending.length,
      teamCount: team.assets.length,
      verifiedCount,
      generatedSkipped,
    },
    assets,
    pending,
    team,
    health,
    conflicts,
    auditEntries,
    decaySuggestions,
    governanceHistory,
    audit: {
      version: VERSION,
      storePath: paths.root,
      storeExists,
      batch: batchMeta,
      usageRows: usageRows.length,
      memorySkillReads: usage.memorySkillReads,
      queueTokensIn,
      queueTokensOut,
      queueRecords: queueRows.length,
      mergedProposals: mergedProposals.length,
    },
    warnings,
    note: zh
      ? '只读本地快照，不包含网络请求。页面内的编辑与收进操作仅用于预览，不会直接修改 .nebis/ 文件。'
      : 'Read-only local snapshot with no network calls. In-page edits and captures stay in preview and never modify .nebis/ directly.',
  }
}

/** Curated example view (engineering + non-engineering) clearly marked as non-real data. */
export function exampleAssetView(locale = 'zh', now = Date.now()) {
  const zh = locale === 'zh'
  const iso = (daysAgo) => new Date(now - daysAgo * 86_400_000).toISOString()
  const assets = zh
    ? [
        {
          id: 'ex-weekly-report',
          kind: 'playbook',
          subkind: 'template',
          title: '周报模板 · 先写阻塞项与风险，再写本周完成项',
          summary: '用于运营/产品/研发周报汇报，避免流水账，3 分钟让主管看清需要协调的事项。',
          body: '请按以下 3 段输出本周周报：\n1. **需要协助 / 风险阻塞**（最多 3 条，每条写明卡点、影响和期望解决时间；若无则写“无”）。\n2. **核心进展与结果**（只写有产出/数据变化的事项，每条一行，避免过程流水账）。\n3. **下周最重要的 3 件事**（按优先级排序，附验收标准）。\n\n约束：总字数控制在 400 字以内；不堆砌空泛形容词；首次出现的内部缩写用括号写明中文全称。',
          category: 'doc',
          tier: 'T2',
          tierDetail: '案例已验 · 已复核',
          reuses: 11,
          reusesTotal: 19,
          lastUsedAt: iso(1),
          updatedAt: iso(3),
          evidenceCount: 3,
          evidence: [{ session: 'demo-doc-01', signal: 'S2', step: 2 }, { session: 'demo-doc-02', signal: 'S2', step: 1 }],
          beforeAfter: {
            before: '本周参加了很多会议，推进了活动页面的设计和沟通，也看了一些竞品资料，整体进展顺利，下周继续推进。',
            after: '1. 阻塞：活动页法务免责文案待确认，若周三前未定稿将顺延上线 1 天。\n2. 进展：完成 3 套主视觉初稿并确定 B 方案；拉齐 5 个渠道投放排期。\n3. 下周：周二定稿文案、周四完成埋点验收、周五上线。',
          },
          shareReady: true,
          shareReason: '已通过前后对比复核且高频复用，可直接分享给部门',
          audit: { storageKind: 'skill', rawKind: 'template', scope: 'example', proposalId: 'p-demo-01', hash: 'a1b2c3d4e5f6', forced: false, status: 'example' },
        },
        {
          id: 'ex-contract-check',
          kind: 'playbook',
          subkind: 'checklist',
          title: '供应商合同初审 5 项清单',
          summary: '法务/采购在提交正式法务审批前的快速自查，重点捞出自动续约、违约金不对等与数据归属条款。',
          body: '请逐条核对以下 5 项，并以表格输出（条款位置 / 原文摘录 / 风险等级 / 修改建议）：\n1. **付款与验收**：是否绑定明确验收节点，避免无条件预付。\n2. **自动续约与解约**：是否存在静默自动续约或过长提前通知期。\n3. **违约责任对等**：我方违约金与对方违约金是否严重失衡。\n4. **知识产权与数据**：合作产出与我方业务数据归属是否明确。\n5. **保密与免责**：保密期限是否合理，是否排除了对方重大过失责任。',
          category: 'review',
          tier: 'T2',
          tierDetail: '案例已验 · 已复核',
          reuses: 6,
          reusesTotal: 9,
          lastUsedAt: iso(2),
          updatedAt: iso(6),
          evidenceCount: 2,
          evidence: [{ session: 'demo-legal-01', signal: 'S2', step: 3 }],
          beforeAfter: {
            before: '这份合同整体看起来比较规范，主要约定了服务内容和费用，建议注意一下保密条款。',
            after: '【高风险】第 8.2 条：约定到期前 60 日未书面通知即自动续约 1 年。建议改为“双方书面确认后续约”。',
          },
          shareReady: true,
          shareReason: '含真实对比案例，适合沉淀为团队审核清单',
          audit: { storageKind: 'skill', rawKind: 'checklist', scope: 'example', proposalId: 'p-demo-02', hash: 'b2c3d4e5f6a1', forced: false, status: 'example' },
        },
        {
          id: 'ex-precommit',
          kind: 'playbook',
          subkind: 'skill',
          title: 'precommit · 提交前必做的三项检查',
          summary: '研发提交代码前的标准门禁：全量测试、脱敏检查与多包版本号核对。',
          body: '提交前按顺序完成三项检查：\n1. 运行全量测试，失败先修，不用参数绕过。\n2. 跑敏感信息检查，确保不含私网地址、本机路径或密钥。\n3. 核对所有子包与根 package.json 版本号一致。',
          category: 'dev',
          tier: 'T3',
          tierDetail: '实测通过 · 3 轮',
          reuses: 8,
          reusesTotal: 14,
          lastUsedAt: iso(0),
          updatedAt: iso(5),
          evidenceCount: 2,
          evidence: [{ session: 'demo-dev-01', signal: 'S1', step: 1 }],
          beforeAfter: null,
          shareReady: true,
          shareReason: '已通过回放实测核验，可直接共享',
          audit: { storageKind: 'skill', rawKind: 'skill', scope: 'example', proposalId: 'p-demo-03', hash: 'c3d4e5f6a1b2', forced: false, status: 'example' },
        },
        {
          id: 'ex-no-jargon',
          kind: 'rule',
          subkind: 'rule',
          title: '对外公告和客户回复禁止直接抛出内部缩写',
          summary: '向客户或跨部门发消息时，所有内部代号和英文缩写必须翻译成对方能看懂的中文。',
          body: '面向客户或非技术部门撰稿时，禁止直接使用未经解释的内部系统代号或英文缩写；首次出现需改为通俗中文表达，并用温和、不推诿的语气说明下一步时间点。',
          when: '面向客户或非技术部门的对外沟通',
          notWhen: '研发内部排障日志或代码注释',
          category: 'comms',
          tier: 'T1',
          tierDetail: '4 次对话提及',
          reuses: 7,
          reusesTotal: 7,
          lastUsedAt: iso(1),
          updatedAt: iso(4),
          evidenceCount: 4,
          evidence: [{ session: 'demo-comms-01', signal: 'S2', step: 1 }, { session: 'demo-comms-02', signal: 'S2', step: 2 }, { session: 'demo-comms-03', signal: 'S2', step: 1 }, { session: 'demo-comms-04', signal: 'S2', step: 1 }],
          beforeAfter: null,
          shareReady: true,
          shareReason: '已在 4 次真实对话中被反复强调，建议共享给客服与运营',
          audit: { storageKind: 'memory', rawKind: 'rule', scope: 'example', proposalId: 'p-demo-04', hash: 'd4e5f6a1b2c3', forced: false, status: 'example' },
        },
        {
          id: 'ex-exit-code',
          kind: 'rule',
          subkind: 'gotcha',
          title: '远端写入包装脚本不能只看退出码，必须回读确认',
          summary: '部分双写策略下远端失败仍返回 0，调用方必须在写入后回查目标页或唯一标识。',
          body: '调用外部知识库双写脚本时，退出码为 0 不能保证远端已落库；必须在写入后回读目标标识或正文摘要确认结果，不能把退出码当作最终凭证。',
          validUntil: new Date(now + 180 * 86_400_000).toISOString().slice(0, 10),
          category: 'dev',
          tier: 'T1',
          tierDetail: '2 次对话提及',
          reuses: 4,
          reusesTotal: 4,
          lastUsedAt: iso(4),
          updatedAt: iso(8),
          evidenceCount: 2,
          evidence: [{ session: 'demo-dev-02', signal: 'S1', step: 1 }, { session: 'demo-dev-03', signal: 'S2', step: 2 }],
          beforeAfter: null,
          shareReady: true,
          shareReason: '已有来源记录且不含本机路径，可推荐给团队',
          audit: { storageKind: 'memory', rawKind: 'gotcha', scope: 'example', proposalId: 'p-demo-05', hash: 'e5f6a1b2c3d4', forced: false, status: 'example' },
        },
        {
          id: 'ex-meeting-notes',
          kind: 'rule',
          subkind: 'preference',
          title: '会议纪要末尾必须单列“结论与负责人”表',
          summary: '每条待办必须有唯一负责人和截止日期，不写“相关部门跟进”。',
          body: '整理会议纪要时，先写 3 句以内核心结论，末尾必须附“行动项 | 负责人（具体到人） | 截止日期”三列表；禁止出现“后续跟进”“相关同学配合”等模糊表述。',
          category: 'doc',
          tier: 'T0',
          tierDetail: '人工直录',
          reuses: 2,
          reusesTotal: 2,
          lastUsedAt: iso(5),
          updatedAt: iso(7),
          evidenceCount: 0,
          evidence: [],
          beforeAfter: null,
          shareReady: false,
          shareReason: '当前为人工直录，建议再累积 1 次对话来源或对比案例后分享',
          audit: { storageKind: 'memory', rawKind: 'preference', scope: 'example', proposalId: null, hash: 'f6a1b2c3d4e5', forced: false, status: 'example' },
        },
      ]
    : [
        {
          id: 'ex-weekly-report',
          kind: 'playbook',
          subkind: 'template',
          title: 'Weekly update · Lead with blockers and risks',
          summary: 'Keeps product, ops and engineering updates crisp so leads see what needs help in 30 seconds.',
          body: 'Format the weekly update in 3 sections:\n1. **Blockers & risks** (max 3; include owner and due date, or "None").\n2. **Key outcomes** (results only, one line each).\n3. **Top 3 priorities next week** (ordered with clear done criteria).\n\nKeep under 250 words and expand internal acronyms on first use.',
          category: 'doc',
          tier: 'T2',
          tierDetail: 'before/after reviewed',
          reuses: 11,
          reusesTotal: 19,
          lastUsedAt: iso(1),
          updatedAt: iso(3),
          evidenceCount: 3,
          evidence: [{ session: 'demo-doc-01', signal: 'S2', step: 2 }],
          beforeAfter: {
            before: 'Had several meetings this week, kept moving the launch page forward, and reviewed some competitors.',
            after: '1. Blocker: legal disclaimer copy pending; slips launch by 1 day if unresolved by Wed.\n2. Outcomes: finalized hero concept B; locked 5 channel slots.\n3. Next week: freeze copy Tue, QA tracking Thu, ship Fri.',
          },
          shareReady: true,
          shareReason: 'Reviewed with a before/after case and reused frequently',
          audit: { storageKind: 'skill', rawKind: 'template', scope: 'example', proposalId: 'p-demo-01', hash: 'a1b2c3d4e5f6', forced: false, status: 'example' },
        },
        {
          id: 'ex-contract-check',
          kind: 'playbook',
          subkind: 'checklist',
          title: 'Vendor contract 5-point pre-review',
          summary: 'Quick pre-screen for ops/legal before formal sign-off.',
          body: 'Check 5 areas in a table (Clause / Quote / Risk / Suggested edit): payment milestones, auto-renewal, liability symmetry, IP & data ownership, confidentiality.',
          category: 'review',
          tier: 'T2',
          tierDetail: 'before/after reviewed',
          reuses: 6,
          reusesTotal: 9,
          lastUsedAt: iso(2),
          updatedAt: iso(6),
          evidenceCount: 2,
          evidence: [{ session: 'demo-legal-01', signal: 'S2', step: 3 }],
          beforeAfter: {
            before: 'The contract looks standard overall; pay attention to confidentiality.',
            after: '[High] §8.2 auto-renews for 1 year unless cancelled 60 days prior. Suggest requiring written renewal.',
          },
          shareReady: true,
          shareReason: 'Includes real before/after example',
          audit: { storageKind: 'skill', rawKind: 'checklist', scope: 'example', proposalId: 'p-demo-02', hash: 'b2c3d4e5f6a1', forced: false, status: 'example' },
        },
        {
          id: 'ex-precommit',
          kind: 'playbook',
          subkind: 'skill',
          title: 'precommit · Three checks before every commit',
          summary: 'Full test run, secret/path disclosure check, and version alignment.',
          body: 'Before committing: run full tests, run the disclosure regex check, and confirm all workspace packages share the same version.',
          category: 'dev',
          tier: 'T3',
          tierDetail: 'replay passed · 3 runs',
          reuses: 8,
          reusesTotal: 14,
          lastUsedAt: iso(0),
          updatedAt: iso(5),
          evidenceCount: 2,
          evidence: [{ session: 'demo-dev-01', signal: 'S1', step: 1 }],
          beforeAfter: null,
          shareReady: true,
          shareReason: 'Passed replay verification',
          audit: { storageKind: 'skill', rawKind: 'skill', scope: 'example', proposalId: 'p-demo-03', hash: 'c3d4e5f6a1b2', forced: false, status: 'example' },
        },
        {
          id: 'ex-no-jargon',
          kind: 'rule',
          subkind: 'rule',
          title: 'Avoid unexplained internal acronyms in external replies',
          summary: 'Translate internal codenames into plain language for customers and partner teams.',
          body: 'When drafting for customers or non-technical teams, never leave internal acronyms unexplained; replace them with plain wording and state the concrete next timestamp.',
          when: 'Customer-facing replies and cross-team announcements',
          notWhen: 'Internal engineering logs or code comments',
          category: 'comms',
          tier: 'T1',
          tierDetail: 'seen in 4 sessions',
          reuses: 7,
          reusesTotal: 7,
          lastUsedAt: iso(1),
          updatedAt: iso(4),
          evidenceCount: 4,
          evidence: [{ session: 'demo-comms-01', signal: 'S2', step: 1 }],
          beforeAfter: null,
          shareReady: true,
          shareReason: 'Repeated in 4 sessions; ready to share',
          audit: { storageKind: 'memory', rawKind: 'rule', scope: 'example', proposalId: 'p-demo-04', hash: 'd4e5f6a1b2c3', forced: false, status: 'example' },
        },
      ]

  for (const a of assets) {
    a.copyPrompt = buildCopyPrompt(a.title, a.body, a.kind, locale, { when: a.when ?? '', notWhen: a.notWhen ?? '' })
  }

  const pending = zh
    ? [
        {
          id: 'ex-p-1',
          sourceType: 'signal',
          kind: 'rule',
          title: '报价单给客户前必须同时注明“含税价”与“有效期”',
          body: '起草对外报价说明或邮件时，必须在金额旁明确标注是否含税及税率，并在文末写明报价有效期（默认 15 个自然日），避免客户误解。',
          category: 'comms',
          reason: '你在 3 次不同对话里都提醒了 AI 补上含税和有效期',
          tier: 'T1',
          tool: 'workbuddy',
          signalType: 'S2',
          createdAt: iso(0),
          evidence: [{ session: 'demo-sales-01', signal: 'S2', step: 2 }, { session: 'demo-sales-02', signal: 'S2', step: 1 }],
          beforeAfter: {
            before: '本次年度服务报价为 48,000 元，期待与贵司合作。',
            after: '本次年度服务报价为 48,000 元（含 6% 增值税专票），本报价自发出之日起 15 个自然日内有效。',
          },
          batchId: 'b-demo-01',
          commandHint: 'nebis import --file draft.json --draft --write',
          draftProposal: { id: 'p-demo-quote', scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'high', kind: 'rule', claim: '起草对外报价说明或邮件时，必须明确标注是否含税及税率，并写明报价有效期。', evidence: [] },
        },
        {
          id: 'ex-p-2',
          sourceType: 'proposal',
          kind: 'rule',
          title: '生成数据分析结论时，必须先写样本量与统计口径',
          body: '输出数据汇总或汇报结论前，先在第一行注明时间窗口、样本总数和是否剔除异常值；缺少数据时写“未知”，不要用 0 替代。',
          category: 'review',
          reason: '来自待审提案，关联 2 次真实对话证据',
          tier: 'T1',
          tool: 'ai-assistant',
          signalType: 'S2',
          createdAt: iso(1),
          evidence: [{ session: 'demo-bi-01', signal: 'S2', step: 1 }],
          beforeAfter: null,
          batchId: 'b-demo-01',
          commandHint: 'nebis proposal accept p-demo-data',
          draftProposal: { id: 'p-demo-data', scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'medium', kind: 'rule', claim: '输出数据汇总结论前先注明时间窗口、样本总数与统计口径，缺失写未知不填 0。', evidence: [] },
        },
      ]
    : [
        {
          id: 'ex-p-1',
          sourceType: 'signal',
          kind: 'rule',
          title: 'Always state tax status and expiry on customer quotes',
          body: 'Every external quote or pricing email must state whether tax is included and include an explicit validity window (default 15 days).',
          category: 'comms',
          reason: 'You corrected the AI on tax & expiry in 3 separate sessions',
          tier: 'T1',
          tool: 'workbuddy',
          signalType: 'S2',
          createdAt: iso(0),
          evidence: [{ session: 'demo-sales-01', signal: 'S2', step: 2 }],
          beforeAfter: {
            before: 'Our annual service quote is $4,800.',
            after: 'Our annual service quote is $4,800 (excl. tax), valid for 15 calendar days.',
          },
          batchId: 'b-demo-01',
          commandHint: 'nebis import --file draft.json --draft --write',
          draftProposal: { id: 'p-demo-quote', scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'high', kind: 'rule', claim: 'Every external quote must state tax status and validity window.', evidence: [] },
        },
      ]

  const teamAssets = zh
    ? [
        {
          id: 'team-onboarding',
          kind: 'playbook',
          title: '新人入职首周学习计划模板',
          summary: 'HR 部门维护 · 按第 1 天 / 第 3 天 / 第 5 天列出目标与导师核对项。',
          body: '请根据岗位名称与直属导师，生成一份 5 天新人入职计划，包含每天核心目标、必读文档、需认识的关键同事及周五 15 分钟复盘问题。',
          category: 'doc',
          tier: 'T2',
          tierDetail: '团队已发布 · 复用 34 次',
          status: 'published',
        },
        {
          id: 'team-pr-review',
          kind: 'playbook',
          title: '跨团队 PR 评审回复模板',
          summary: '研发平台维护 · 区分“阻塞项 / 建议项 / 确认项”，减少无谓拉扯。',
          body: '评审 PR 时为每条评论加上前缀：[阻塞] 必须修改才能合入；[建议] 可选优化；[确认] 需要作者解释背景。优先肯定清晰的设计点。',
          category: 'dev',
          tier: 'T3',
          tierDetail: '实测通过 · 复用 27 次',
          status: 'published',
        },
      ]
    : [
        {
          id: 'team-pr-review',
          kind: 'playbook',
          title: 'Cross-team PR review template',
          summary: 'Platform team · Labels every comment as blocking, suggestion, or question.',
          body: 'Prefix every review comment with [blocking], [suggestion], or [question] to keep reviews crisp and respectful.',
          category: 'dev',
          tier: 'T3',
          tierDetail: 'replay passed · 27 reuses',
          status: 'published',
        },
      ]
  for (const t of teamAssets) {
    t.copyPrompt = buildCopyPrompt(t.title, t.body, t.kind, locale)
  }

  return {
    scope: 'project',
    locale,
    source: 'example',
    generatedAt: new Date(now).toISOString(),
    days: 30,
    projectName: zh ? '示例工作区' : 'Sample workspace',
    summary: {
      totalAssets: assets.length,
      rules: assets.filter((a) => a.kind === 'rule').length,
      playbooks: assets.filter((a) => a.kind === 'playbook').length,
      reusesInWindow: assets.reduce((s, a) => s + a.reuses, 0),
      reusesTotal: assets.reduce((s, a) => s + a.reusesTotal, 0),
      pendingCount: pending.length,
      teamCount: teamAssets.length,
      verifiedCount: assets.filter((a) => a.tier !== 'T0').length,
      generatedSkipped: 0,
    },
    assets,
    pending,
    team: { configured: true, usable: true, assets: teamAssets },
    health: {
      scope: 'project',
      window: { days: 30, start: new Date(now - 30 * 86_400_000).toISOString(), end: new Date(now).toISOString() },
      days: 30,
      totalSkills: assets.length,
      issueCount: 0,
      issues: [],
      warnings: [],
      note: zh ? '示例数据无已知健康告警。' : 'Sample data has no health alerts.',
    },
    conflicts: {
      scope: 'project',
      total: 0,
      count: 0,
      items: [],
      warnings: [],
      note: zh ? '示例数据无已知冲突。' : 'Sample data has no known conflicts.',
    },
    audit: {
      version: VERSION,
      storePath: '(example preview)',
      storeExists: false,
      batch: { id: 'b-demo-01', records: 5, learnable: pending.length, attempts: 0, ageHours: 4 },
      usageRows: 55,
      memorySkillReads: 12,
      queueTokensIn: 184200,
      queueTokensOut: 29400,
      queueRecords: 18,
      mergedProposals: 5,
    },
    auditEntries: [],
    decaySuggestions: [],
    governanceHistory: { memory: [], policies: [] },
    warnings: [],
    note: zh
      ? '当前展示的是内置示例数据（非真实存储），用于演示研发与职能部门的资产库体验。'
      : 'Built-in sample data (not your real store) demonstrating both engineering and non-engineering workflows.',
  }
}

function safeJsonForHtml(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/** Render a standalone, zero-network HTML asset library page. */
export function renderAssetsHtml(view, { exampleView = null, realView = null } = {}) {
  const locale = view.locale === 'zh' ? 'zh' : 'en'
  const zh = locale === 'zh'
  const isExample = view.source === 'example'
  const emptyReal = { ...view, source: 'store', assets: [], pending: [], team: { configured: false, usable: false, assets: [] }, health: { scope: view.scope, window: view.health?.window ?? null, days: view.days, totalSkills: 0, issueCount: 0, issues: [], warnings: [], note: '' }, conflicts: { scope: view.scope, total: 0, count: 0, items: [], warnings: [], note: '' }, auditEntries: [], decaySuggestions: [], governanceHistory: { memory: [], policies: [] }, summary: { totalAssets: 0, rules: 0, playbooks: 0, reusesInWindow: 0, reusesTotal: 0, pendingCount: 0, teamCount: 0, verifiedCount: 0, generatedSkipped: 0 } }
  // `--examples` renders a shareable page. Embedding the real store in it (the
  // old behaviour, via `realView`) leaked real claims, pending proposals and
  // internal paths into the HTML even though the initial tab was the example.
  // The example page starts with an empty real store; a bridge page reloads the
  // real data over the API when the user switches tabs.
  const bundle = {
    initialMode: isExample ? 'example' : 'real',
    real: isExample ? emptyReal : view,
    example: isExample ? view : (exampleView ?? exampleAssetView(locale)),
  }
  const t = (z, e) => (zh ? z : e)
  const clientJs = buildAssetsClientJs({ iconDataUri: ICON_DATA_URI, parseTagInputValue, isExpiredOn })
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">
<link rel="icon" type="image/svg+xml" href="${ICON_DATA_URI}">
<title>nebis · ${t('AI 资产库', 'AI Asset Library')}</title>
<style>${ASSETS_CSS}</style>
</head>
<body>
<div id="example-banner" class="banner hidden"></div>
<main id="app" class="wrap"></main>

<div id="modal-manual" class="modal-backdrop" role="dialog" aria-modal="true">
  <div class="modal">
    <div class="modal-head">
      <h2>${t('手动记一条资产', 'Add an asset manually')}</h2>
      <button id="m-close" class="ghost sm" aria-label="close">✕</button>
    </div>
    <p id="m-hint" class="card-summary">${t('适用于任何封闭或网页端 AI。当前为离线预览页，保存后可下载 JSON 并用 nebis import --file <文件> --draft --write 落盘。', 'Works for any closed or web AI tool. Offline preview — download the JSON and run nebis import --file <file> --draft --write to persist.')}</p>
    <div class="field-row">
      <div class="field">
        <label for="m-kind">${t('资产类型', 'Type')}</label>
        <select id="m-kind">
          <option value="rule">${t('经验 / 口径', 'Rule')}</option>
          <option value="playbook">${t('模板 / 流程', 'Playbook')}</option>
        </select>
      </div>
      <div class="field">
        <label for="m-cat">${t('适用场景', 'Category')}</label>
        <select id="m-cat">
          <option value="general">${t('通用', 'General')}</option>
          <option value="dev">${t('开发', 'Dev')}</option>
          <option value="doc">${t('文档', 'Docs')}</option>
          <option value="review">${t('审核', 'Review')}</option>
          <option value="comms">${t('沟通', 'Comms')}</option>
        </select>
      </div>
    </div>
    <div class="field"><label for="m-title">${t('一句话标题', 'Short title')}</label><input id="m-title" maxlength="120"></div>
    <div class="field"><label for="m-body">${t('可复用正文 / 约束', 'Reusable rule or playbook')}</label><textarea id="m-body"></textarea></div>
    <details id="m-bounds-wrap" class="optional-drawer">
      <summary>${t('适用场景 / 反例与有效期（可选）', 'Applicability, counter-example & expiry (optional)')}</summary>
      <div class="field"><label for="m-when">${t('适用场景（什么时候用）', 'Applies when')}</label><input id="m-when" maxlength="200" placeholder="${t('例如：Java 8 Maven 多模块构建', 'e.g. Java 8 Maven multi-module builds')}"></div>
      <div class="field"><label for="m-not-when">${t('不适用反例（什么时候别用）', 'Does not apply when')}</label><input id="m-not-when" maxlength="200" placeholder="${t('例如：Gradle 或单模块项目', 'e.g. Gradle or single-module repos')}"></div>
      <div class="field-row">
        <div class="field" style="margin-bottom:0;"><label for="m-tags">${t('标签（英文小写，逗号分隔）', 'Tags (lowercase, comma-separated)')}</label><input id="m-tags" maxlength="120" placeholder="api, maven"></div>
        <div class="field" style="margin-bottom:0;"><label for="m-valid-until">${t('有效至（可选）', 'Valid until (optional)')}</label><input id="m-valid-until" type="date"></div>
      </div>
    </details>
    <div class="field-row">
      <div class="field"><label for="m-before">${t('之前示例（可选）', 'Before example (optional)')}</label><textarea id="m-before" style="min-height:60px;"></textarea></div>
      <div class="field"><label for="m-after">${t('之后示例（可选）', 'After example (optional)')}</label><textarea id="m-after" style="min-height:60px;"></textarea></div>
    </div>
    <div class="modal-foot">
      <button id="m-cancel">${t('取消', 'Cancel')}</button>
      <button id="m-save" class="primary">${t('保存到预览资产库', 'Save to preview library')}</button>
    </div>
  </div>
</div>

<div id="modal-import" class="modal-backdrop" role="dialog" aria-modal="true">
  <div class="modal">
    <div class="modal-head">
      <h2>${t('粘贴对话快速提炼', 'Paste a chat snippet')}</h2>
      <button id="i-close" class="ghost sm" aria-label="close">✕</button>
    </div>
    <p class="card-summary">${t('把来自 WorkBuddy、网页端或其他 AI 的对话片段粘在下面，作为待沉淀线索加入列表。', 'Paste a correction or excerpt from any AI chat to queue it under "To capture".')}</p>
    <div class="field"><label for="i-host">${t('来源工具（可选）', 'Source tool (optional)')}</label><input id="i-host" placeholder="workbuddy / web / chat"></div>
    <div class="field"><label for="i-text">${t('对话片段', 'Chat excerpt')}</label><textarea id="i-text" style="min-height:120px;"></textarea></div>
    <div class="modal-foot">
      <button id="i-cancel">${t('取消', 'Cancel')}</button>
      <button id="i-save" class="primary">${t('加入待沉淀', 'Add to capture queue')}</button>
    </div>
  </div>
</div>

<div id="modal-digest" class="modal-backdrop" role="dialog" aria-modal="true">
  <div class="modal">
    <div class="modal-head">
      <h2>${t('月度资产卡', 'Monthly asset card')}</h2>
      <button id="d-close" class="ghost sm" aria-label="close">✕</button>
    </div>
    <div id="digest-content"></div>
    <div class="modal-foot">
      <button id="d-print">${t('打印 / 存为 PDF', 'Print / Save PDF')}</button>
      <button id="d-copy" class="soft">${t('复制 Markdown 汇报', 'Copy Markdown')}</button>
      <button id="d-done" class="primary">${t('关闭', 'Close')}</button>
    </div>
  </div>
</div>

<div id="modal-export" class="modal-backdrop" role="dialog" aria-modal="true">
  <div class="modal">
    <div class="modal-head">
      <h2>${t('导出预览', 'Export preview')}</h2>
      <button id="x-close" class="ghost sm" aria-label="close">✕</button>
    </div>
    <p class="card-summary">${t('尚未写入。确认后将执行 nebis export --write，刷新记忆并更新宿主链接。', 'Nothing has been written yet. Confirming runs nebis export --write to refresh generated memory and update host links.')}</p>
    <div id="x-preview"></div>
    <div class="modal-foot">
      <button id="x-cancel">${t('取消', 'Cancel')}</button>
      <button id="x-confirm" class="primary">${t('确认导出', 'Export now')}</button>
    </div>
  </div>
</div>

<div id="toast" class="toast" role="status" aria-live="polite">
  <span id="toast-msg"></span>
  <button id="toast-undo" style="display:none;">${t('撤销', 'Undo')}</button>
</div>

<script type="application/json" id="nebis-data">${safeJsonForHtml(bundle)}</script>
<script>${clientJs}</script>
</body>
</html>
`
}

export function saveAssetsHtml(view, cwd, { file: targetFile = null, exampleView = null, realView = null } = {}) {
  const html = renderAssetsHtml(view, { exampleView, realView })
  if (targetFile) {
    const resolved = path.resolve(cwd, targetFile)
    fs.mkdirSync(path.dirname(resolved), { recursive: true })
    fs.writeFileSync(resolved, html, { mode: 0o600 })
    return { path: resolved, bytes: Buffer.byteLength(html) }
  }
  const dir = layout(view.scope, { cwd }).reports
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `assets-${view.generatedAt.slice(0, 10)}-${randomUUID().slice(0, 8)}.html`)
  fs.writeFileSync(file, html, { flag: 'wx', mode: 0o600 })
  return { path: file, bytes: Buffer.byteLength(html) }
}

export function cmdUi(flags, args, cwd) {
  if (args.length || flags.rollback || flags.apply || flags.uninstall || (flags.html && flags.json && !flags.write) || (flags.file && !flags.write)) {
    die('ui accepts [--html] [--write [--file <path>]] [--examples] [--days <n>] [--locale en|zh] [--json]', 2)
  }
  const locale = resolveLocale(flags.locale)
  const zh = locale === 'zh'
  const days = Number(flags.days ?? 30)
  assertDays(days, 'ui')
  const scope = resolvedScope(flags, cwd)

  const realView = buildAssetView(scope, cwd, { days, locale })
  const view = flags.examples ? { ...exampleAssetView(locale), scope } : realView

  if (flags.write) {
    const written = saveAssetsHtml(view, cwd, { file: flags.file ?? null, realView })
    if (flags.json) return out({ ...view, written }, true)
    const msg = zh
      ? `已生成离线资产页：${oneLine(written.path)}（${written.bytes} 字节）\n用浏览器打开：open "${written.path}"`
      : `Saved offline asset page: ${oneLine(written.path)} (${written.bytes} bytes)`
    return out({ ...view, written }, false, msg)
  }

  if (flags.html) {
    process.stdout.write(renderAssetsHtml(view, { realView }))
    return
  }

  if (flags.json) return out(view, true)

  const s = view.summary
  const lines = zh
    ? [
        `nebis · AI 资产库（${view.source === 'example' ? '示例数据' : (scope === 'project' ? '项目库' : '个人库')} · ${view.projectName}）`,
        `已沉淀 ${s.totalAssets} 条资产（${s.rules} 条经验 · ${s.playbooks} 个模板）· 近 ${days} 天复用 ${s.reusesInWindow} 次 · 待沉淀 ${s.pendingCount} 条`,
        `健康告警 ${view.health?.issueCount ?? 0} 条 · 规则冲突 ${view.conflicts?.total ?? 0} 条`,
        s.teamCount > 0 ? `团队可用资产：${s.teamCount} 条` : '团队资产目录：未配置或暂无条目',
        '运行 `nebis ui --write` 生成可交互的离线 HTML 资产页（加 `--examples` 查看研发+职能完整示例）。',
      ]
    : [
        `nebis · AI Asset Library (${view.source === 'example' ? 'example' : scope} · ${view.projectName})`,
        `${s.totalAssets} saved assets (${s.rules} rules, ${s.playbooks} playbooks) · ${s.reusesInWindow} reuses in ${days}d · ${s.pendingCount} to capture`,
        `${view.health?.issueCount ?? 0} health alert(s) · ${view.conflicts?.total ?? 0} rule conflict(s)`,
        s.teamCount > 0 ? `Team assets: ${s.teamCount}` : 'Team catalog: not configured or empty',
        'Run `nebis ui --write` to save the offline interactive HTML page (add `--examples` for sample data).',
      ]
  return out(view, false, lines.join('\n'))
}
