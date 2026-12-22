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
import { conflictsSummary } from './conflicts.mjs'
import { healthSummary } from './health.mjs'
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
    health = healthSummary(scope, cwd, { days, now })
  } catch (err) {
    warnings.push(oneLine(`health: ${err.message}`))
  }
  try {
    conflicts = conflictsSummary(scope, cwd)
  } catch (err) {
    warnings.push(oneLine(`conflicts: ${err.message}`))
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

const CSS = `
:root {
  --bg: #f6f6f3;
  --surface: #ffffff;
  --surface-2: #faf9f6;
  --border: #e6e4de;
  --border-strong: #d4d1c8;
  --text: #1c1b18;
  --muted: #66635b;
  --subtle: #8a867c;
  --accent: #2563eb;
  --accent-bg: #eff6ff;
  --t3: #0f7b6c;
  --t3-bg: #ecfdf5;
  --t2: #3b5bdb;
  --t2-bg: #eef2ff;
  --t1: #b4690e;
  --t1-bg: #fffbeb;
  --t0: #5c5952;
  --t0-bg: #f2f1ed;
  --danger: #c92a2a;
  --danger-bg: #fff5f5;
  --radius: 12px;
  --radius-sm: 8px;
  --shadow: 0 1px 2px rgba(28, 27, 24, 0.04);
  --shadow-lg: 0 12px 32px rgba(28, 27, 24, 0.14);
}
* { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0;
  background: var(--bg); color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", Roboto, sans-serif;
  font-size: 14px; line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}
button, input, textarea, select {
  font: inherit; color: inherit;
}
button {
  cursor: pointer; border: 1px solid var(--border); background: var(--surface);
  border-radius: var(--radius-sm); padding: 6px 12px; font-size: 13px; font-weight: 500;
  transition: background 0.12s ease, border-color 0.12s ease, transform 0.06s ease;
  display: inline-flex; align-items: center; gap: 6px;
}
button:hover { background: var(--surface-2); border-color: var(--border-strong); }
button:active { transform: translateY(1px); }
button.primary {
  background: var(--text); color: #fff; border-color: var(--text);
}
button.primary:hover { background: #33312c; border-color: #33312c; }
button.ghost { border-color: transparent; background: transparent; color: var(--muted); }
button.ghost:hover { background: var(--t0-bg); color: var(--text); }
button.soft { background: var(--accent-bg); color: var(--accent); border-color: transparent; }
button.soft:hover { background: #dbeafe; }
button.sm { padding: 4px 10px; font-size: 12px; }

.banner {
  background: var(--t1-bg); border-bottom: 1px solid #fde68a; color: #7c4a03;
  padding: 8px 16px; font-size: 12.5px; text-align: center;
  display: flex; justify-content: center; align-items: center; gap: 10px; flex-wrap: wrap;
}
.banner.hidden { display: none; }

.wrap { max-width: 1040px; margin: 0 auto; padding: 24px 20px 64px; }

header.top {
  display: flex; align-items: center; justify-content: space-between;
  gap: 12px; flex-wrap: wrap; margin-bottom: 20px;
}
.brand { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.brand-mark {
  width: 30px; height: 30px; border-radius: 7px; display: block; flex: none;
}
.brand h1 { margin: 0; font-size: 18px; font-weight: 650; letter-spacing: -0.01em; }
.scope-pill {
  font-size: 11.5px; padding: 2px 8px; border-radius: 999px;
  background: var(--t3-bg); color: var(--t3); font-weight: 500;
}
.scope-pill.example { background: var(--t1-bg); color: var(--t1); }
.top-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.stats {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px;
  margin-bottom: 20px;
}
@media (max-width: 720px) {
  .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.stat-card {
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 14px 16px; box-shadow: var(--shadow);
}
.stat-label { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
.stat-val { font-size: 24px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.2; }
.stat-sub { font-size: 11.5px; color: var(--subtle); margin-top: 4px; }

.tabs-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  border-bottom: 1px solid var(--border); margin-bottom: 18px; flex-wrap: wrap;
}
.tabs { display: flex; gap: 4px; }
.tab {
  border: none; border-bottom: 2px solid transparent; border-radius: 6px 6px 0 0;
  background: transparent; padding: 10px 14px; font-size: 13.5px; color: var(--muted);
  margin-bottom: -1px;
}
.tab:hover { background: rgba(28,27,24,0.03); color: var(--text); }
.tab.active { color: var(--text); font-weight: 600; border-bottom-color: var(--text); }
.count-dot {
  font-size: 11px; padding: 1px 7px; border-radius: 999px;
  background: var(--t0-bg); color: var(--muted); font-weight: 600;
}
.tab.active .count-dot { background: var(--text); color: #fff; }
.count-dot.alert { background: var(--t1-bg); color: var(--t1); }
.tab.active .count-dot.alert { background: var(--t1); color: #fff; }

.toolbar {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; margin-bottom: 16px; flex-wrap: wrap;
}
.pills { display: flex; gap: 6px; flex-wrap: wrap; }
.pill {
  padding: 4px 11px; border-radius: 999px; font-size: 12.5px;
  border: 1px solid var(--border); background: var(--surface); color: var(--muted);
}
.pill.active { background: var(--text); color: #fff; border-color: var(--text); }
.search-wrap { display: flex; gap: 8px; align-items: center; flex: 1; justify-content: flex-end; min-width: 220px; }
.search-input {
  width: 100%; max-width: 260px; padding: 6px 11px; border-radius: var(--radius-sm);
  border: 1px solid var(--border); background: var(--surface); font-size: 13px;
}
.search-input:focus { outline: none; border-color: var(--text); }
.select-sm {
  padding: 6px 10px; border-radius: var(--radius-sm);
  border: 1px solid var(--border); background: var(--surface); font-size: 12.5px;
}

.list { display: flex; flex-direction: column; gap: 12px; }
.card {
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 16px 18px; box-shadow: var(--shadow);
  transition: border-color 0.12s ease;
}
.card:hover { border-color: var(--border-strong); }
.card-head {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap;
}
.card-main { flex: 1; min-width: 220px; }
.card-title { margin: 0 0 6px; font-size: 15px; font-weight: 600; line-height: 1.4; }
.card-summary { margin: 0 0 10px; font-size: 13px; color: var(--muted); }
.meta-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--subtle); }
.badge {
  display: inline-flex; align-items: center; gap: 4px;
  font-size: 11.5px; font-weight: 550; padding: 2px 8px; border-radius: 999px;
}
.badge.kind-rule { background: #f3f0ff; color: #5f3dc4; }
.badge.kind-playbook { background: #e7f5ff; color: #1971c2; }
.badge.T3 { background: var(--t3-bg); color: var(--t3); }
.badge.T2 { background: var(--t2-bg); color: var(--t2); }
.badge.T1 { background: var(--t1-bg); color: var(--t1); }
.badge.T0 { background: var(--t0-bg); color: var(--t0); }
.badge.draft { background: #fff0f6; color: #a61e4d; }
.bounds-row {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  margin-top: 8px; font-size: 11.5px;
}
.bound-chip {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 8px; border-radius: 6px; line-height: 1.45;
  border: 1px solid var(--border); background: var(--surface-2); color: var(--muted);
  max-width: 100%; word-break: break-word;
}
.bound-chip.when { background: var(--t3-bg); border-color: #c3fae8; color: var(--t3); }
.bound-chip.not-when { background: var(--t1-bg); border-color: #fde68a; color: #8a5306; }
.bound-chip.valid-until { background: var(--t0-bg); border-color: var(--border); color: var(--muted); }
.bound-chip.expired { background: var(--danger-bg); border-color: #ffc9c9; color: var(--danger); }
.bound-chip.tag { background: var(--surface-2); border-color: var(--border); color: var(--subtle); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
details.optional-drawer {
  margin-bottom: 10px; border: 1px dashed var(--border-strong); border-radius: var(--radius-sm);
  background: var(--surface-2); padding: 8px 12px;
}
details.optional-drawer summary {
  cursor: pointer; font-size: 12.5px; font-weight: 550; color: var(--muted);
}
details.optional-drawer[open] summary { margin-bottom: 10px; }
.readonly-note { font-size: 12px; color: var(--subtle); margin: -4px 0 10px; }
button:disabled { opacity: 0.55; cursor: not-allowed; }
.card-actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }

.card-detail {
  margin-top: 14px; padding-top: 14px; border-top: 1px dashed var(--border);
  display: none;
}
.card.open .card-detail { display: block; }
.body-box {
  background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--radius-sm);
  padding: 12px 14px; white-space: pre-wrap; font-size: 13px; line-height: 1.65;
  margin-bottom: 12px; word-break: break-word;
}
.ba-grid {
  display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 12px;
}
@media (max-width: 640px) { .ba-grid { grid-template-columns: 1fr; } }
.ba-box {
  border-radius: var(--radius-sm); padding: 10px 12px; font-size: 12.5px;
  white-space: pre-wrap; line-height: 1.55; border: 1px solid var(--border);
}
.ba-box.before { background: var(--danger-bg); border-color: #ffc9c9; }
.ba-box.after { background: var(--t3-bg); border-color: #a7f3d0; }
.ba-label { font-size: 11px; font-weight: 650; text-transform: uppercase; margin-bottom: 4px; opacity: 0.8; }

details.audit-drawer {
  margin-top: 8px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--surface-2); padding: 8px 12px; font-size: 12px; color: var(--muted);
}
details.audit-drawer summary { cursor: pointer; font-weight: 550; color: var(--subtle); }
.audit-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 8px; margin-top: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px;
}

.field { margin-bottom: 10px; }
.field label { display: block; font-size: 12px; font-weight: 550; color: var(--muted); margin-bottom: 4px; }
.field input, .field textarea, .field select {
  width: 100%; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--surface); font-size: 13px;
}
.field textarea { min-height: 84px; resize: vertical; line-height: 1.55; }
.field input:focus, .field textarea:focus, .field select:focus { outline: none; border-color: var(--text); }
.field-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
@media (max-width: 560px) { .field-row { grid-template-columns: 1fr; } }

.reason-bar {
  font-size: 12.5px; color: var(--t1); background: var(--t1-bg);
  padding: 6px 10px; border-radius: var(--radius-sm); margin-bottom: 10px;
}
.pending-footer {
  display: flex; align-items: center; justify-content: space-between;
  gap: 8px; flex-wrap: wrap; margin-top: 10px;
}

.empty {
  text-align: center; padding: 48px 20px; background: var(--surface);
  border: 1px dashed var(--border-strong); border-radius: var(--radius); color: var(--muted);
}
.empty h3 { margin: 0 0 6px; font-size: 15px; color: var(--text); }
.empty p { margin: 0 0 14px; font-size: 13px; }

.section-title { font-size: 14px; font-weight: 650; margin: 20px 0 10px; display: flex; align-items: center; gap: 8px; }
.section-title:first-child { margin-top: 0; }

.modal-backdrop {
  position: fixed; inset: 0; background: rgba(28, 27, 24, 0.45);
  display: none; align-items: center; justify-content: center; padding: 16px; z-index: 50;
}
.modal-backdrop.open { display: flex; }
.modal {
  background: var(--surface); border-radius: 14px; width: 100%; max-width: 560px;
  max-height: 90vh; overflow-y: auto; box-shadow: var(--shadow-lg); padding: 20px 22px;
}
.modal-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
.modal-head h2 { margin: 0; font-size: 16px; font-weight: 650; }
.modal-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; flex-wrap: wrap; }
.export-plan-list { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; font-size: 12.5px; }
.export-plan-row { border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; word-break: break-word; }
.export-plan-row.conflict, .export-plan-row.error { border-color: #ffc9c9; background: var(--danger-bg); color: var(--danger); }
.export-plan-action { font-weight: 600; }
.export-plan-reason { color: var(--muted); margin-top: 2px; }

.digest-box {
  background: linear-gradient(135deg, #1c1b18 0%, #34322c 100%); color: #fff;
  border-radius: 12px; padding: 20px; margin-bottom: 12px;
}
.digest-box h3 { margin: 0 0 4px; font-size: 17px; }
.digest-box .sub { font-size: 12px; opacity: 0.78; margin-bottom: 16px; }
.digest-metrics { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 16px; }
.digest-metrics div { background: rgba(255,255,255,0.1); border-radius: 8px; padding: 10px; }
.digest-metrics strong { display: block; font-size: 20px; }
.digest-metrics span { font-size: 11px; opacity: 0.82; }
.digest-top { font-size: 12.5px; line-height: 1.7; }

.toast {
  position: fixed; bottom: 22px; left: 50%; transform: translateX(-50%);
  background: var(--text); color: #fff; padding: 10px 16px; border-radius: 10px;
  box-shadow: var(--shadow-lg); font-size: 13px; display: none; align-items: center; gap: 12px;
  z-index: 60; max-width: calc(100vw - 32px);
}
.toast.open { display: flex; }
.toast button { background: rgba(255,255,255,0.16); color: #fff; border: none; padding: 3px 10px; }
.toast button:hover { background: rgba(255,255,255,0.28); }

footer.foot {
  margin-top: 32px; padding-top: 16px; border-top: 1px solid var(--border);
  font-size: 12px; color: var(--subtle); display: flex; justify-content: space-between;
  gap: 12px; flex-wrap: wrap;
}
.warn-note {
  background: var(--t1-bg); border: 1px solid #fde68a; border-radius: var(--radius-sm);
  padding: 8px 12px; font-size: 12px; color: #7c4a03; margin-bottom: 14px;
}

@media print {
  body { background: #fff; }
  .banner, .top-actions, .tabs-bar, .toolbar, .card-actions, footer.foot, .toast { display: none !important; }
  .card { break-inside: avoid; box-shadow: none; }
}
`

const CLIENT_JS = `
(function () {
  var raw = document.getElementById('nebis-data').textContent;
  var bundle = JSON.parse(raw);
  var realData = bundle.real;
  var exampleData = bundle.example;
  var mode = bundle.initialMode === 'example' ? 'example' : 'real';
  var locale = (mode === 'example' ? exampleData.locale : realData.locale) === 'zh' ? 'zh' : 'en';

  var T = locale === 'zh' ? {
    title: 'AI 资产库',
    realBadge: '真实本地库',
    exampleBadge: '示例预览',
    exampleBanner: '当前正在查看内置示例数据（非真实存储），用于演示研发与职能部门的资产库体验。',
    switchToExample: '体验完整示例',
    switchToReal: '切回真实库',
    addManual: '+ 手动记一条',
    importBtn: '导入对话',
    monthlyCard: '月度资产卡',
    statTotal: '已沉淀资产',
    statTotalSub: function (r, p) { return r + ' 条经验 · ' + p + ' 个模板'; },
    statReuse: function (d) { return '近 ' + d + ' 天复用'; },
    statReuseSub: function (t, memReads) { return '累计 ' + t + ' 次' + (memReads > 0 ? ' · 汇总记忆读取 ' + memReads + ' 次（不计入复用）' : ''); },
    statPending: '待沉淀线索',
    statPendingSub: '来自对话纠偏与提案',
    statVerified: '已有核验依据',
    statVerifiedSub: function (t) { return '共 ' + t + ' 条资产'; },
    tabAssets: '我的资产',
    tabPending: '待沉淀',
    tabTeam: '团队与流转',
    tabHealth: '健康与冲突',
    healthTitle: '技能健康',
    conflictsTitle: '规则冲突',
    healthEmpty: '当前无已知冲突或失效技能',
    healthReads: function (s, f, c) { return '读取 ' + s + ' 次 · S1 ' + f + ' · 显式纠正 ' + c; },
    copyGovernance: '复制治理命令',
    conflictsSummaryLabel: function (reason) { return reason === 'different-values' ? '不同取值' : '互相矛盾'; },
    cats: { all: '全部', dev: '开发', doc: '文档', review: '审核', comms: '沟通', general: '通用' },
    kinds: { all: '全部类型', rule: '经验 / 口径', playbook: '模板 / 流程' },
    searchPh: '搜索标题或正文…',
    kindRule: '经验',
    kindPlaybook: '模板',
    tiers: { T3: '实测通过', T2: '案例已验', T1: '有据可查', T0: '人工直录' },
    previewDraft: '预览待落盘',
    reuseFmt: function (n, last) { return '复用 ' + n + ' 次' + (last ? ' · 最近 ' + last : ''); },
    copyAi: '复制给 AI',
    copied: '已复制，可直接粘贴给任意 AI 对话',
    details: '详情',
    collapse: '收起',
    beforeLabel: '之前（AI 原回答）',
    afterLabel: '之后（期望回答）',
    auditSummary: '信任与审计信息',
    undo: '撤销',
    removeDraft: '移除预览项',
    downloadDraft: '下载草案 JSON',
    copyCmd: '复制命令',
    acceptBtn: '收进资产库',
    deferBtn: '稍后再说',
    dismissBtn: '不需要',
    askAiRefine: '复制给 AI 提炼',
    titleLabel: '一句话标题',
    bodyLabel: '可复用正文 / 约束',
    catLabel: '适用场景',
    kindLabel: '资产类型',
    beforeOpt: '之前示例（可选，原回答哪里不好）',
    afterOpt: '之后示例（可选，期望的回答）',
    saveDraft: '保存到预览资产库',
    cancel: '取消',
    manualTitle: '手动记一条资产',
    manualHint: '适用于任何封闭或网页端 AI。当前为离线预览页，保存后可下载 JSON 并用 nebis import --file <文件> --draft --write 落盘。',
    importTitle: '粘贴对话快速提炼',
    importHint: '把来自 WorkBuddy、网页端或其他 AI 的对话片段粘在下面，作为待沉淀线索加入列表。',
    importLabel: '对话片段',
    importPh: '粘贴你纠正 AI 的那段话，或整段对话…',
    importHost: '来源工具（可选）',
    importSubmit: '加入待沉淀',
    emptyAssetsTitle: '还没有匹配的资产',
    emptyAssetsDesc: '可以先切到「待沉淀」看看对话线索，或点右上角「+ 手动记一条」 / 「体验完整示例」。',
    emptyPendingTitle: '当前没有待沉淀线索',
    emptyPendingDesc: '当你在使用 AI 过程中反复纠正同一件事，这里会自动收集并提示沉淀。',
    teamShareable: '可推荐给团队的资产',
    teamCatalog: '团队资产库',
    teamImport: '引入到我的库',
    teamCopyCard: '复制分享卡',
    teamNotConfiguredTitle: '尚未配置团队资产目录',
    teamNotConfiguredDesc: '设置 NEBIS_TEAM_DIR 或在 .nebis/config.json 配置 TEAM_DIR 后，这里会显示团队共享的模板与经验。',
    teamEmptyTitle: '团队目录暂无已发布资产',
    mgrSummary: '效能与审计概览（管理者视图）',
    digestTitle: '我的 AI 资产月报',
    digestCopyMd: '复制 Markdown 汇报',
    digestPrint: '打印 / 存为 PDF',
    digestTopTitle: '高频复用 TOP 3',
    close: '关闭',
    toastAdded: '已收进资产库（仅当前页面预览）',
    toastRemoved: '已移出当前列表',
    toastUndone: '已撤销操作',
    toastImported: '已加入「待沉淀」列表',
    toastTeamImported: '已引入到「我的资产」（预览）',
    today: '今天',
    yesterday: '昨天',
    daysAgo: function (d) { return d + ' 天前'; },
    previewNote: '离线预览页 · 不联网 · 不直接改动 .nebis/',
    liveNote: '本机写回模式（仅限本机）· 操作将直接写入 .nebis/（不自动合入待审草稿）',
    needTitleBody: '请填写标题和正文',
    needPaste: '请先粘贴一段对话内容',
    evidenceTitle: '依据来源',
    noEvidence: '暂无关联会话记录',
    whenLabel: '适用',
    notWhenLabel: '不适用',
    validUntilLabel: '有效至',
    expiredLabel: '已过期',
    tagsLabel: '标签',
    exportPreview: '预览导出',
    exportPreparing: '生成预览中…',
    exportNow: '确认导出',
    exporting: '导出中…',
    exportPreviewFailed: '生成导出预览失败：',
    exportBlocked: '计划中有冲突或错误，无法确认导出。请先解决下列路径。',
    exportNoPlan: '没有需要写入的变更。',
    exportMemoryWrite: function (n) { return '将刷新 nebis-memory（' + n + ' 条有效记忆）'; },
    exportMemoryRemove: '将移除 nebis-memory（没有有效记忆）',
    exportMemoryCurrent: 'nebis-memory 已是最新',
    exportIndexWrite: function (n) { return '将刷新 nebis-index（' + n + ' 个按需技能）'; },
    exportIndexRemove: '将移除 nebis-index（没有按需技能）',
    exportIndexCurrent: 'nebis-index 已是最新',
    exportActions: { create: '新增链接', remove: '移除链接', conflict: '冲突（不覆盖）', error: '错误（未写入）', skip: '跳过', missing: '未链接', unchanged: '无变化' },
    saving: '写入中…',
    saveProposal: '写入待审提案',
    liveManualHint: '本机写回模式：保存后将写入本地 .nebis/ 待审队列（不会自动合入），可在「待沉淀」核验采纳。',
    proposalLockedNote: '待审提案原文在页面内只读，确认无误后点击「收进资产库」经闸门核验采纳。',
    acceptRefreshed: '已采纳并刷新 nebis-memory',
    acceptNoExport: '已采纳写入存储（可点右上角「预览导出」同步宿主）',
    exportDone: function (summary) { return '导出完成：' + summary; },
    exportNoChange: '导出无变更（已是最新）',
    invalidTag: function (tag) { return '标签格式无效（仅支持英文小写、数字和连字符，1-24 位）：' + tag; },
    tooManyTags: '标签最多 8 个',
  } : {
    title: 'AI Asset Library',
    realBadge: 'Local store',
    exampleBadge: 'Sample preview',
    exampleBanner: 'Showing built-in sample data (not your real store) to preview engineering and non-engineering workflows.',
    switchToExample: 'Try sample data',
    switchToReal: 'Back to real store',
    addManual: '+ Add manually',
    importBtn: 'Import chat',
    monthlyCard: 'Monthly card',
    statTotal: 'Saved assets',
    statTotalSub: function (r, p) { return r + ' rules · ' + p + ' playbooks'; },
    statReuse: function (d) { return 'Reuses (' + d + 'd)'; },
    statReuseSub: function (t, memReads) { return t + ' total' + (memReads > 0 ? ' · ' + memReads + ' aggregate memory reads, not counted as reuse' : ''); },
    statPending: 'To capture',
    statPendingSub: 'From corrections & proposals',
    statVerified: 'Verified',
    statVerifiedSub: function (t) { return 'of ' + t + ' total'; },
    tabAssets: 'My assets',
    tabPending: 'To capture',
    tabTeam: 'Team & share',
    tabHealth: 'Health & conflicts',
    healthTitle: 'Skill health',
    conflictsTitle: 'Rule conflicts',
    healthEmpty: 'No known conflicts or unhealthy skills',
    healthReads: function (s, f, c) { return s + ' reads · S1 ' + f + ' · explicit corrections ' + c; },
    copyGovernance: 'Copy command',
    conflictsSummaryLabel: function (reason) { return reason === 'different-values' ? 'different values' : 'opposite requirements'; },
    cats: { all: 'All', dev: 'Dev', doc: 'Docs', review: 'Review', comms: 'Comms', general: 'General' },
    kinds: { all: 'All types', rule: 'Rules', playbook: 'Playbooks' },
    searchPh: 'Search title or body…',
    kindRule: 'Rule',
    kindPlaybook: 'Playbook',
    tiers: { T3: 'Replay tested', T2: 'Case reviewed', T1: 'Observed', T0: 'Self-authored' },
    previewDraft: 'Preview draft',
    reuseFmt: function (n, last) { return 'Reused ' + n + 'x' + (last ? ' · ' + last : ''); },
    copyAi: 'Copy for AI',
    copied: 'Copied — paste into any AI chat',
    details: 'Details',
    collapse: 'Hide',
    beforeLabel: 'Before (original)',
    afterLabel: 'After (expected)',
    auditSummary: 'Trust & audit details',
    undo: 'Undo',
    removeDraft: 'Remove preview item',
    downloadDraft: 'Download draft JSON',
    copyCmd: 'Copy command',
    acceptBtn: 'Save to library',
    deferBtn: 'Later',
    dismissBtn: 'Dismiss',
    askAiRefine: 'Copy refine prompt',
    titleLabel: 'Short title',
    bodyLabel: 'Reusable rule or playbook',
    catLabel: 'Category',
    kindLabel: 'Type',
    beforeOpt: 'Before example (optional)',
    afterOpt: 'After example (optional)',
    saveDraft: 'Save to preview library',
    cancel: 'Cancel',
    manualTitle: 'Add an asset manually',
    manualHint: 'Works for any closed or web-based AI tool. Offline preview — download the JSON draft to persist.',
    importTitle: 'Paste a chat snippet',
    importHint: 'Paste a correction or excerpt from any AI chat to queue it under "To capture".',
    importLabel: 'Chat excerpt',
    importPh: 'Paste the correction or conversation snippet…',
    importHost: 'Source tool (optional)',
    importSubmit: 'Add to capture queue',
    emptyAssetsTitle: 'No matching assets',
    emptyAssetsDesc: 'Check "To capture", click "+ Add manually", or try the sample dataset.',
    emptyPendingTitle: 'Nothing waiting to capture',
    emptyPendingDesc: 'Repeated corrections from your AI sessions will show up here.',
    teamShareable: 'Ready to share with your team',
    teamCatalog: 'Team asset catalog',
    teamImport: 'Add to my library',
    teamCopyCard: 'Copy share card',
    teamNotConfiguredTitle: 'No team directory configured',
    teamNotConfiguredDesc: 'Set NEBIS_TEAM_DIR or TEAM_DIR in .nebis/config.json to browse shared team assets.',
    teamEmptyTitle: 'No published team assets yet',
    mgrSummary: 'Metrics & audit overview (manager view)',
    digestTitle: 'My AI Asset Summary',
    digestCopyMd: 'Copy Markdown summary',
    digestPrint: 'Print / Save PDF',
    digestTopTitle: 'Most reused (Top 3)',
    close: 'Close',
    toastAdded: 'Saved to library (preview only)',
    toastRemoved: 'Removed from list',
    toastUndone: 'Undone',
    toastImported: 'Added to "To capture"',
    toastTeamImported: 'Added to "My assets" (preview)',
    today: 'today',
    yesterday: 'yesterday',
    daysAgo: function (d) { return d + 'd ago'; },
    previewNote: 'Offline preview · No network · Does not modify .nebis/',
    liveNote: 'Local write-back mode (loopback only) · writes directly to .nebis/',
    needTitleBody: 'Please enter both title and body',
    needPaste: 'Please paste some text first',
    evidenceTitle: 'Evidence',
    noEvidence: 'No linked session evidence',
    whenLabel: 'When',
    notWhenLabel: 'Not when',
    validUntilLabel: 'Valid until',
    expiredLabel: 'Expired',
    tagsLabel: 'Tags',
    exportPreview: 'Preview export',
    exportPreparing: 'Preparing preview…',
    exportNow: 'Export now',
    exporting: 'Exporting…',
    exportPreviewFailed: 'Export preview failed: ',
    exportBlocked: 'The plan has conflicts or errors, so export is disabled. Resolve the paths below first.',
    exportNoPlan: 'No changes to apply.',
    exportMemoryWrite: function (n) { return 'Update nebis-memory (' + n + ' active entries)'; },
    exportMemoryRemove: 'Remove nebis-memory (no active memory)',
    exportMemoryCurrent: 'nebis-memory is up to date',
    exportIndexWrite: function (n) { return 'Update nebis-index (' + n + ' on-demand skills)'; },
    exportIndexRemove: 'Remove nebis-index (no on-demand skills)',
    exportIndexCurrent: 'nebis-index is up to date',
    exportActions: { create: 'create link', remove: 'remove link', conflict: 'conflict (no overwrite)', error: 'error (not written)', skip: 'skip', missing: 'not linked', unchanged: 'unchanged' },
    saving: 'Saving…',
    saveProposal: 'Save pending proposal',
    liveManualHint: 'Local write-back mode: saves a pending proposal in .nebis/ (never auto-merges). Review and accept under "To capture".',
    proposalLockedNote: 'Pending proposals are read-only here; click "Save to library" to verify and accept through the gate.',
    acceptRefreshed: 'Accepted and refreshed nebis-memory',
    acceptNoExport: 'Accepted into store (use "Preview export" to sync hosts)',
    exportDone: function (summary) { return 'Exported: ' + summary; },
    exportNoChange: 'Export unchanged (already up to date)',
    invalidTag: function (tag) { return 'Invalid tag (lowercase letters, digits, hyphens, 1-24 chars): ' + tag; },
    tooManyTags: 'At most 8 tags are allowed',
  };

  function clone(x) { return JSON.parse(JSON.stringify(x)); }

  var state = {
    tab: 'assets',
    cat: 'all',
    kind: 'all',
    query: '',
    openIds: {},
    deferredIds: {},
    stores: {
      real: clone(realData),
      example: clone(exampleData),
    },
    undoFn: null,
    toastTimer: null,
    savingManual: false,
    exportPlan: null,
    exportPreparing: false,
    exporting: false,
  };

  function todayIso() {
    return new Date().toISOString().slice(0, 10);
  }
  var TAG_RE = /^[a-z][a-z0-9:-]{0,23}$/;
  var parseTagsInput = ${parseTagInputValue.toString()};
  var isPastDay = ${isExpiredOn.toString()};
  function validateTags(tags) {
    if (tags.length > 8) return T.tooManyTags;
    for (var i = 0; i < tags.length; i += 1) {
      if (!TAG_RE.test(tags[i])) return T.invalidTag(tags[i]);
    }
    return null;
  }
  function renderBounds(item) {
    var hasTags = Boolean(item && Array.isArray(item.tags) && item.tags.length);
    if (!item || (!item.when && !item.notWhen && !item.validUntil && !hasTags)) return null;
    var sep = locale === 'zh' ? '：' : ': ';
    var chips = [];
    if (item.when) chips.push(el('span', { class: 'bound-chip when', text: T.whenLabel + sep + item.when }));
    if (item.notWhen) chips.push(el('span', { class: 'bound-chip not-when', text: T.notWhenLabel + sep + item.notWhen }));
    if (item.validUntil) {
      var expired = isPastDay(item.validUntil, todayIso());
      chips.push(el('span', {
        class: 'bound-chip ' + (expired ? 'expired' : 'valid-until'),
        text: (expired ? T.expiredLabel + ' · ' : '') + T.validUntilLabel + ' ' + item.validUntil,
      }));
    }
    if (hasTags) {
      item.tags.forEach(function (tag) {
        chips.push(el('span', { class: 'bound-chip tag', text: '#' + tag }));
      });
    }
    return el('div', { class: 'bounds-row' }, chips);
  }
  function syncManualModeUi() {
    var hint = document.getElementById('m-hint');
    var saveBtn = document.getElementById('m-save');
    if (hint) hint.textContent = bridge() ? T.liveManualHint : T.manualHint;
    if (saveBtn && !state.savingManual) saveBtn.textContent = bridge() ? T.saveProposal : T.saveDraft;
  }
  function syncManualKindUi() {
    var mKind = document.getElementById('m-kind');
    var wrap = document.getElementById('m-bounds-wrap');
    if (wrap && mKind) wrap.style.display = mKind.value === 'playbook' ? 'none' : '';
  }

  function exportResultSummary(res) {
    var parts = [];
    if (res && res.memory && res.memory.written) parts.push('nebis-memory');
    if (res && res.memory && res.memory.removed) parts.push(locale === 'zh' ? '移除 nebis-memory' : 'removed nebis-memory');
    if (res && res.index && res.index.written) parts.push('nebis-index');
    if (res && res.index && res.index.removed) parts.push(locale === 'zh' ? '移除 nebis-index' : 'removed nebis-index');
    var plans = res && Array.isArray(res.plans) ? res.plans : [];
    var created = plans.filter(function (p) { return p.action === 'create'; }).length;
    var removed = plans.filter(function (p) { return p.action === 'remove'; }).length;
    if (created > 0) parts.push(locale === 'zh' ? '新增 ' + created + ' 个链接' : created + ' link(s) created');
    if (removed > 0) parts.push(locale === 'zh' ? '移除 ' + removed + ' 个链接' : removed + ' link(s) removed');
    return parts;
  }

  function exportPlanApplyable(res) {
    if (!res) return false;
    var plans = Array.isArray(res.plans) ? res.plans : [];
    if (plans.some(function (p) { return p.action === 'conflict' || p.action === 'error'; })) return false;
    var mem = res.memory || {};
    var idx = res.index || {};
    if (mem.wouldWrite || mem.wouldRemove || idx.wouldWrite || idx.wouldRemove) return true;
    return plans.some(function (p) { return p.action === 'create' || p.action === 'remove'; });
  }

  function renderExportPreview(res) {
    var box = document.getElementById('x-preview');
    var confirm = document.getElementById('x-confirm');
    if (!box) return;
    box.textContent = '';
    if (!res) return;

    var mem = res.memory || {};
    var idx = res.index || {};
    var plans = Array.isArray(res.plans) ? res.plans : [];
    var lines = [];
    if (mem.wouldWrite) lines.push(T.exportMemoryWrite(mem.entries || 0));
    else if (mem.wouldRemove) lines.push(T.exportMemoryRemove);
    else if (mem.unchanged) lines.push(T.exportMemoryCurrent);
    if (idx.wouldWrite) lines.push(T.exportIndexWrite(idx.entries || 0));
    else if (idx.wouldRemove) lines.push(T.exportIndexRemove);
    else if (idx.unchanged) lines.push(T.exportIndexCurrent);
    if (lines.length) {
      box.appendChild(el('div', { class: 'card-summary' }, lines.map(function (line) { return el('div', { text: line }); })));
    }

    var blocked = plans.filter(function (p) { return p.action === 'conflict' || p.action === 'error'; });
    if (blocked.length) {
      box.appendChild(el('p', { class: 'warn-note', text: T.exportBlocked }));
    }
    var visible = plans.filter(function (p) { return p.action !== 'unchanged'; });
    if (visible.length) {
      box.appendChild(el('div', { class: 'export-plan-list' }, visible.map(function (p) {
        var label = T.exportActions[p.action] || p.action;
        var target = (p.target || '') + (p.skill ? ' · ' + p.skill : '');
        var rows = [el('div', {}, [el('span', { class: 'export-plan-action', text: label }), ' · ' + target])];
        if (p.dest) rows.push(el('div', { class: 'export-plan-reason', text: p.dest }));
        if (p.reason) rows.push(el('div', { class: 'export-plan-reason', text: p.reason }));
        return el('div', { class: 'export-plan-row ' + p.action }, rows);
      })));
    } else if (!lines.length) {
      box.appendChild(el('p', { class: 'card-summary', text: T.exportNoPlan }));
    }
    if (confirm) {
      confirm.disabled = !exportPlanApplyable(res);
      confirm.textContent = T.exportNow;
    }
  }

  function confirmExport() {
    var b = bridge();
    if (!b || !b.exportNow || state.exporting || !exportPlanApplyable(state.exportPlan)) return;
    var confirm = document.getElementById('x-confirm');
    state.exporting = true;
    if (confirm) {
      confirm.disabled = true;
      confirm.textContent = T.exporting;
    }
    render();
    b.exportNow().then(function (res) {
      if (res && res.dryRun) throw new Error(locale === 'zh' ? '导出未写入' : 'export did not write');
      state.exporting = false;
      state.exportPlan = null;
      closeModal('modal-export');
      var parts = exportResultSummary(res);
      showToast(parts.length ? T.exportDone(parts.join(' · ')) : T.exportNoChange);
      render();
      syncFromBridge();
    }).catch(function (err) {
      state.exporting = false;
      showToast((locale === 'zh' ? '导出失败：' : 'Export failed: ') + err.message);
      render();
      if (confirm && state.exportPlan) {
        confirm.disabled = !exportPlanApplyable(state.exportPlan);
        confirm.textContent = T.exportNow;
      }
    });
  }

  function cur() { return state.stores[mode]; }
  function bridge() { return mode === 'real' && window.__nebisBridge ? window.__nebisBridge : null; }
  function syncFromBridge() {
    var b = bridge();
    if (!b || !b.reload) return Promise.resolve(false);
    return b.reload().then(function (fresh) {
      if (fresh && fresh.assets) {
        state.stores.real = fresh;
        render();
        return true;
      }
      render();
      return false;
    }).catch(function (err) {
      render();
      showToast((locale === 'zh' ? '刷新视图失败：' : 'Refresh failed: ') + (err && err.message ? err.message : 'unknown'));
      return false;
    });
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = String(v);
        else if (k === 'open' && tag === 'details') node.open = Boolean(v);
        else if (k.indexOf('on') === 0 && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, String(v));
      });
    }
    if (children !== undefined && children !== null) {
      var list = Array.isArray(children) ? children : [children];
      list.forEach(function (c) {
        if (c === null || c === undefined || c === false) return;
        node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
      });
    }
    return node;
  }

  function relDate(iso) {
    if (!iso) return '';
    var ms = Date.parse(iso);
    if (!isFinite(ms)) return '';
    var diff = Math.floor((Date.now() - ms) / 86400000);
    if (diff <= 0) return T.today;
    if (diff === 1) return T.yesterday;
    if (diff < 30) return T.daysAgo(diff);
    return iso.slice(0, 10);
  }

  function showToast(msg, undoFn) {
    var toast = document.getElementById('toast');
    var label = document.getElementById('toast-msg');
    var btn = document.getElementById('toast-undo');
    label.textContent = msg;
    state.undoFn = undoFn || null;
    btn.style.display = undoFn ? 'inline-flex' : 'none';
    toast.classList.add('open');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      toast.classList.remove('open');
      state.undoFn = null;
    }, undoFn ? 7000 : 3000);
  }

  function copyText(text, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () { showToast(okMsg || T.copied); },
        function () { fallbackCopy(text, okMsg); }
      );
    } else {
      fallbackCopy(text, okMsg);
    }
  }

  function fallbackCopy(text, okMsg) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); showToast(okMsg || T.copied); } catch (e) { /* ignore */ }
    document.body.removeChild(ta);
  }

  function downloadJson(filename, obj) {
    var blob = new Blob([JSON.stringify(obj, null, 2) + '\\n'], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function makeCopyPrompt(title, body, kind, opts) {
    var when = opts && opts.when ? String(opts.when).trim() : '';
    var notWhen = opts && opts.notWhen ? String(opts.notWhen).trim() : '';
    var bounds = [];
    if (when) bounds.push(locale === 'zh' ? '适用场景：' + when : 'Applies when: ' + when);
    if (notWhen) bounds.push(locale === 'zh' ? '不适用：' + notWhen : 'Does not apply when: ' + notWhen);
    var suffix = bounds.length ? '\\n' + bounds.map(function (line) { return '- ' + line; }).join('\\n') : '';
    if (locale === 'zh') {
      return kind === 'playbook'
        ? '请按以下模板/流程执行本次任务（' + title + '）：\\n\\n' + body
        : '请在本轮任务中遵守以下经验约束：\\n- ' + body + suffix;
    }
    return kind === 'playbook'
      ? 'Follow this playbook (' + title + '):\\n\\n' + body
      : 'Apply this rule:\\n- ' + body + suffix;
  }

  function makeShareMarkdown(asset) {
    var lines = ['## ' + asset.title, '', '- 类型：' + (asset.kind === 'playbook' ? T.kindPlaybook : T.kindRule), '- 核验：' + (T.tiers[asset.tier] || asset.tier) + '（' + asset.tierDetail + '）', '- 复用：' + asset.reusesTotal + ' 次'];
    if (asset.when) lines.push('- ' + T.whenLabel + '：' + asset.when);
    if (asset.notWhen) lines.push('- ' + T.notWhenLabel + '：' + asset.notWhen);
    if (asset.validUntil) lines.push('- ' + T.validUntilLabel + '：' + asset.validUntil);
    if (asset.tags && asset.tags.length) lines.push('- ' + T.tagsLabel + '：' + asset.tags.join(', '));
    lines.push('', asset.body);
    if (asset.beforeAfter) {
      lines.push('', '### 对比示例', '', '**之前**：' + asset.beforeAfter.before, '', '**之后**：' + asset.beforeAfter.after);
    }
    return lines.join('\\n');
  }

  function makeRefinePrompt(item) {
    if (locale === 'zh') {
      return '下面是我和 AI 对话中的一条纠偏/信号，请帮我提炼成 1 条可复用的经验（包含：一句话标题、不超过 200 字的具体约束、适用场景标签）：\\n\\n来源：' + (item.tool || '对话') + '\\n内容：' + item.body;
    }
    return 'Distill the following AI session excerpt into one reusable rule (short title, concise constraint under 200 chars, category):\\n\\nSource: ' + (item.tool || 'chat') + '\\nContent: ' + item.body;
  }

  function renderBeforeAfter(ba) {
    if (!ba || (!ba.before && !ba.after)) return null;
    return el('div', { class: 'ba-grid' }, [
      el('div', { class: 'ba-box before' }, [
        el('div', { class: 'ba-label', text: T.beforeLabel }),
        el('div', { text: ba.before || '—' }),
      ]),
      el('div', { class: 'ba-box after' }, [
        el('div', { class: 'ba-label', text: T.afterLabel }),
        el('div', { text: ba.after || '—' }),
      ]),
    ]);
  }

  function renderAssetCard(asset) {
    var isOpen = Boolean(state.openIds[asset.id]);
    var card = el('article', { class: 'card' + (isOpen ? ' open' : '') });

    var badges = [
      el('span', { class: 'badge kind-' + asset.kind, text: asset.kind === 'playbook' ? T.kindPlaybook : T.kindRule }),
      el('span', { class: 'badge ' + asset.tier, text: (T.tiers[asset.tier] || asset.tier) + (asset.tierDetail && asset.tierDetail !== T.tiers[asset.tier] ? ' · ' + asset.tierDetail : '') }),
      asset.isPreviewDraft ? el('span', { class: 'badge draft', text: T.previewDraft }) : null,
      el('span', { text: T.cats[asset.category] || asset.category }),
      el('span', { text: T.reuseFmt(asset.reusesTotal, relDate(asset.lastUsedAt)) }),
    ];

    var head = el('div', { class: 'card-head' }, [
      el('div', { class: 'card-main' }, [
        el('h3', { class: 'card-title', text: asset.title }),
        asset.summary && asset.summary !== asset.title ? el('p', { class: 'card-summary', text: asset.summary }) : null,
        el('div', { class: 'meta-row' }, badges),
        renderBounds(asset),
      ]),
      el('div', { class: 'card-actions' }, [
        el('button', { class: 'soft sm', text: T.copyAi, onClick: function () { copyText(asset.copyPrompt || makeCopyPrompt(asset.title, asset.body, asset.kind, asset)); } }),
        el('button', { class: 'sm', text: isOpen ? T.collapse + ' ▴' : T.details + ' ▾', onClick: function () { state.openIds[asset.id] = !isOpen; render(); } }),
      ]),
    ]);

    var evText = asset.evidence && asset.evidence.length
      ? asset.evidence.map(function (e) { return (e.signal || 'S?') + ' · ' + (e.session || 'unknown'); }).join(', ')
      : T.noEvidence;

    var auditItems = [
      'id: ' + asset.id,
      'tier: ' + asset.tier,
      'kind: ' + (asset.audit ? asset.audit.storageKind : asset.kind),
      'hash: ' + (asset.audit && asset.audit.hash ? asset.audit.hash : '—'),
      'proposal: ' + (asset.audit && asset.audit.proposalId ? asset.audit.proposalId : '—'),
      'updated: ' + (asset.updatedAt ? asset.updatedAt.slice(0, 10) : '—'),
    ];

    var detailActions = [
      el('button', { class: 'sm', text: T.teamCopyCard, onClick: function () { copyText(makeShareMarkdown(asset)); } }),
      el('button', { class: 'sm', text: T.downloadDraft, onClick: function () {
        var fname = (asset.id || 'asset').replace(/[^a-zA-Z0-9_-]/g, '_') + '.json';
        var payload = {
          scope: asset.kind === 'playbook' ? 'skill' : 'memory',
          kind: asset.kind === 'playbook' ? 'playbook' : (asset.subkind || 'rule'),
          title: asset.title,
          claim: asset.body,
          body: asset.body,
          tool: 'ui-manual',
        };
        if (asset.kind !== 'playbook') {
          if (asset.when) payload.when = asset.when;
          if (asset.notWhen) payload.notWhen = asset.notWhen;
          if (asset.tags && asset.tags.length) payload.tags = asset.tags;
          if (asset.validUntil) payload.validUntil = asset.validUntil;
        }
        if (asset.beforeAfter) {
          payload.beforeAfter = asset.beforeAfter;
          if (asset.kind === 'playbook') payload.verification = 'before-after';
        }
        downloadJson(fname, payload);
        showToast(locale === 'zh' ? '已下载 ' + fname + '，可用 nebis import --file ' + fname + ' --draft --write 落盘' : 'Downloaded ' + fname + ' — run: nebis import --file ' + fname + ' --draft --write');
      } }),
    ];
    if (asset.isPreviewDraft) {
      detailActions.push(el('button', { class: 'sm ghost', text: T.removeDraft, onClick: function () {
        var d = cur();
        var idx = d.assets.indexOf(asset);
        if (idx >= 0) {
          d.assets.splice(idx, 1);
          render();
          showToast(T.toastRemoved, function () { d.assets.splice(idx, 0, asset); render(); });
        }
      } }));
    }

    var detail = el('div', { class: 'card-detail' }, [
      el('div', { class: 'body-box', text: asset.body }),
      renderBeforeAfter(asset.beforeAfter),
      el('div', { class: 'meta-row', style: 'margin-bottom: 10px;' }, [
        el('strong', { text: T.evidenceTitle + '：', style: 'color: var(--muted);' }),
        el('span', { text: evText }),
      ]),
      el('div', { class: 'card-actions', style: 'margin-bottom: 8px;' }, detailActions),
      el('details', { class: 'audit-drawer' }, [
        el('summary', { text: T.auditSummary }),
        el('div', { class: 'audit-grid' }, auditItems.map(function (s) { return el('div', { text: s }); })),
      ]),
    ]);

    card.appendChild(head);
    card.appendChild(detail);
    return card;
  }

  function renderAssetsTab(d) {
    var container = el('div');
    var catKeys = ['all', 'dev', 'doc', 'review', 'comms', 'general'];
    var pills = el('div', { class: 'pills' }, catKeys.map(function (c) {
      return el('button', {
        class: 'pill' + (state.cat === c ? ' active' : ''),
        text: T.cats[c],
        onClick: function () { state.cat = c; render(); },
      });
    }));

    var kindSel = el('select', { class: 'select-sm', onChange: function (e) { state.kind = e.target.value; render(); } },
      ['all', 'rule', 'playbook'].map(function (k) {
        var opt = el('option', { value: k, text: T.kinds[k] });
        if (state.kind === k) opt.selected = true;
        return opt;
      })
    );

    var search = el('input', {
      id: 'asset-search',
      class: 'search-input',
      type: 'search',
      placeholder: T.searchPh,
      value: state.query,
      onInput: function (e) { state.query = e.target.value; render(); },
    });

    container.appendChild(el('div', { class: 'toolbar' }, [
      pills,
      el('div', { class: 'search-wrap' }, [kindSel, search]),
    ]));

    var q = state.query.trim().toLowerCase();
    var filtered = d.assets.filter(function (a) {
      if (state.cat !== 'all' && a.category !== state.cat) return false;
      if (state.kind !== 'all' && a.kind !== state.kind) return false;
      if (q && (a.title + ' ' + a.body + ' ' + (a.summary || '') + ' ' + (a.when || '') + ' ' + (a.notWhen || '') + ' ' + (a.validUntil || '') + ' ' + (a.tags ? a.tags.join(' ') : '')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });

    if (!filtered.length) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.emptyAssetsTitle }),
        el('p', { text: T.emptyAssetsDesc }),
        mode === 'real' ? el('button', { class: 'soft', text: T.switchToExample, onClick: function () { mode = 'example'; render(); } }) : null,
      ]));
      return container;
    }

    var list = el('div', { class: 'list' }, filtered.map(renderAssetCard));
    container.appendChild(list);
    return container;
  }

  function renderPendingTab(d) {
    var container = el('div');
    var topBar = el('div', { class: 'toolbar' }, [
      el('div', { class: 'meta-row', text: T.statPendingSub }),
      el('div', { class: 'card-actions' }, [
        el('button', { class: 'sm', text: T.importBtn, onClick: function () { openModal('modal-import'); } }),
        el('button', { class: 'primary sm', text: T.addManual, onClick: function () { openModal('modal-manual'); } }),
      ]),
    ]);
    container.appendChild(topBar);

    var items = d.pending.filter(function (p) { return !state.deferredIds[p.id]; });
    var deferred = d.pending.filter(function (p) { return state.deferredIds[p.id]; });
    var ordered = items.concat(deferred);

    if (!ordered.length) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.emptyPendingTitle }),
        el('p', { text: T.emptyPendingDesc }),
      ]));
      return container;
    }

    var list = el('div', { class: 'list' }, ordered.map(function (item) {
      var isLockedProposal = Boolean(bridge() && item.sourceType === 'proposal');
      var titleInput = el('input', { value: item.title, readonly: isLockedProposal ? 'readonly' : null });
      var bodyInput = el('textarea', { readonly: isLockedProposal ? 'readonly' : null });
      bodyInput.value = item.body;
      if (!isLockedProposal) {
        titleInput.addEventListener('input', function () { item.title = titleInput.value; });
        bodyInput.addEventListener('input', function () { item.body = bodyInput.value; });
      }

      var isDeferred = Boolean(state.deferredIds[item.id]);
      var meta = [
        el('span', { class: 'badge kind-' + item.kind, text: item.kind === 'playbook' ? T.kindPlaybook : T.kindRule }),
        el('span', { class: 'badge ' + item.tier, text: T.tiers[item.tier] || item.tier }),
        item.tool ? el('span', { text: item.tool }) : null,
        item.signalType ? el('span', { text: item.signalType }) : null,
        item.createdAt ? el('span', { text: relDate(item.createdAt) }) : null,
      ];

      var acceptBtn = null;
      var dismissBtn = null;
      var accept = function () {
        var b = bridge();
        if (b && item.sourceType === 'proposal') {
          if (acceptBtn) acceptBtn.disabled = true;
          b.accept(item.id).then(function (res) {
            var refreshed = Boolean(res && res.memoryRefreshed && res.memoryRefreshed.written);
            showToast(refreshed ? T.acceptRefreshed : T.acceptNoExport);
            syncFromBridge();
          }).catch(function (err) {
            if (acceptBtn) acceptBtn.disabled = false;
            showToast((locale === 'zh' ? '采纳失败：' : 'Accept failed: ') + err.message);
          });
          return;
        }
        if (b && item.sourceType === 'signal') {
          if (acceptBtn) acceptBtn.disabled = true;
          var sigPayload = {
            scope: item.kind === 'playbook' ? 'skill' : 'memory',
            kind: item.kind === 'playbook' ? 'playbook' : 'rule',
            title: item.title,
            claim: item.body,
            body: item.body,
            tool: item.tool || 'ui-bridge',
            beforeAfter: item.beforeAfter || undefined,
          };
          if (item.kind !== 'playbook') {
            if (item.when) sigPayload.when = item.when;
            if (item.notWhen) sigPayload.notWhen = item.notWhen;
            if (item.tags && item.tags.length) sigPayload.tags = item.tags;
            if (item.validUntil) sigPayload.validUntil = item.validUntil;
          }
          b.capture(sigPayload).then(function () {
            showToast(locale === 'zh' ? '已生成待审提案并写入 .nebis/' : 'Saved as pending proposal in .nebis/');
            syncFromBridge();
          }).catch(function (err) {
            if (acceptBtn) acceptBtn.disabled = false;
            showToast((locale === 'zh' ? '写入失败：' : 'Write failed: ') + err.message);
          });
          return;
        }
        var idx = d.pending.indexOf(item);
        if (idx < 0) return;
        d.pending.splice(idx, 1);
        var newAsset = {
          id: 'preview-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
          kind: item.kind,
          subkind: 'rule',
          title: item.title.trim() || item.body.slice(0, 48),
          summary: item.body.trim().slice(0, 140),
          body: item.body.trim(),
          category: item.category || 'general',
          tier: item.beforeAfter ? 'T2' : item.tier,
          tierDetail: item.beforeAfter ? T.tiers.T2 : (T.tiers[item.tier] || item.tier),
          reuses: 0,
          reusesTotal: 0,
          lastUsedAt: null,
          updatedAt: new Date().toISOString(),
          evidenceCount: (item.evidence || []).length,
          evidence: item.evidence || [],
          beforeAfter: item.beforeAfter || null,
          shareReady: false,
          shareReason: '',
          copyPrompt: makeCopyPrompt(item.title, item.body, item.kind, item),
          isPreviewDraft: true,
          audit: { storageKind: item.kind === 'playbook' ? 'skill' : 'memory', scope: d.scope, proposalId: item.id, hash: 'preview' },
        };
        if (item.when) newAsset.when = item.when;
        if (item.notWhen) newAsset.notWhen = item.notWhen;
        if (item.tags && item.tags.length) newAsset.tags = item.tags;
        if (item.validUntil) newAsset.validUntil = item.validUntil;
        d.assets.unshift(newAsset);
        render();
        showToast(T.toastAdded, function () {
          var aIdx = d.assets.indexOf(newAsset);
          if (aIdx >= 0) d.assets.splice(aIdx, 1);
          d.pending.splice(idx, 0, item);
          render();
          showToast(T.toastUndone);
        });
      };

      var dismiss = function () {
        var b = bridge();
        if (b && item.sourceType === 'proposal') {
          if (dismissBtn) dismissBtn.disabled = true;
          b.reject(item.id, 'dismissed in UI').then(function () {
            showToast(T.toastRemoved);
            syncFromBridge();
          }).catch(function (err) {
            if (dismissBtn) dismissBtn.disabled = false;
            showToast((locale === 'zh' ? '拒绝失败：' : 'Reject failed: ') + err.message);
          });
          return;
        }
        var idx = d.pending.indexOf(item);
        if (idx < 0) return;
        d.pending.splice(idx, 1);
        render();
        showToast(T.toastRemoved, function () {
          d.pending.splice(idx, 0, item);
          render();
          showToast(T.toastUndone);
        });
      };

      var leftBtns = [
        item.sourceType === 'signal' ? el('button', { class: 'sm', text: T.askAiRefine, onClick: function () { copyText(makeRefinePrompt(item)); } }) : null,
        item.commandHint ? el('button', { class: 'sm ghost', text: T.copyCmd, onClick: function () { copyText(item.commandHint); } }) : null,
        el('button', { class: 'sm ghost', text: T.downloadDraft, onClick: function () {
          var draft = clone(item.draftProposal || { id: item.id, scope: 'memory', action: 'add', target: 'memory.jsonl' });
          draft.claim = item.body;
          if (item.kind !== 'playbook') {
            if (item.when) draft.when = item.when;
            if (item.notWhen) draft.notWhen = item.notWhen;
            if (item.tags && item.tags.length) draft.tags = item.tags;
            if (item.validUntil) draft.validUntil = item.validUntil;
          }
          downloadJson((item.id || 'proposal').replace(/[^a-zA-Z0-9_-]/g, '_') + '.json', draft);
        } }),
      ];

      dismissBtn = el('button', { class: 'sm ghost', text: T.dismissBtn, onClick: dismiss });
      acceptBtn = el('button', { class: 'primary sm', text: T.acceptBtn, onClick: accept });
      var rightBtns = [
        dismissBtn,
        !isDeferred ? el('button', { class: 'sm', text: T.deferBtn, onClick: function () { state.deferredIds[item.id] = true; render(); } }) : null,
        acceptBtn,
      ];

      var boundsEl = renderBounds(item);
      return el('article', { class: 'card', style: isDeferred ? 'opacity: 0.7;' : '' }, [
        el('div', { class: 'reason-bar', text: item.reason }),
        el('div', { class: 'meta-row', style: 'margin-bottom: 10px;' }, meta),
        boundsEl,
        isLockedProposal ? el('div', { class: 'readonly-note', style: 'margin-top: 8px;', text: T.proposalLockedNote }) : null,
        el('div', { class: 'field', style: boundsEl && !isLockedProposal ? 'margin-top: 10px;' : '' }, [el('label', { text: T.titleLabel }), titleInput]),
        el('div', { class: 'field' }, [el('label', { text: T.bodyLabel }), bodyInput]),
        renderBeforeAfter(item.beforeAfter),
        el('div', { class: 'pending-footer' }, [
          el('div', { class: 'card-actions' }, leftBtns),
          el('div', { class: 'card-actions' }, rightBtns),
        ]),
      ]);
    }));

    container.appendChild(list);
    return container;
  }

  function renderHealthTab(d) {
    var health = d.health || { issues: [], issueCount: 0 };
    var conflicts = d.conflicts || { items: [], total: 0 };
    var issues = health.issues || [];
    var items = conflicts.items || [];
    var container = el('div');

    if (!issues.length && !items.length) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.healthEmpty }),
      ]));
      return container;
    }

    container.appendChild(el('h2', { class: 'section-title' }, [
      T.healthTitle,
      el('span', { class: 'count-dot' + (issues.length ? ' alert' : ''), text: issues.length }),
    ]));
    if (issues.length) {
      container.appendChild(el('div', { class: 'list' }, issues.map(function (issue) {
        return el('article', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('div', { class: 'card-main' }, [
              el('h3', { class: 'card-title', text: issue.name }),
              el('p', { class: 'card-summary', text: (issue.reasons || []).join(' ') }),
              el('div', { class: 'meta-row' }, [
                el('span', { class: 'badge T0', text: issue.priority + ' / ' + issue.status }),
                el('span', { text: T.healthReads(issue.sessions || 0, issue.failedSessions || 0, issue.correctedSessions || 0) }),
              ]),
            ]),
            el('div', { class: 'card-actions' }, [
              el('button', { class: 'sm', text: T.copyGovernance, onClick: function () { copyText(issue.command || ('nebis asset improve ' + issue.name)); } }),
            ]),
          ]),
        ]);
      })));
    } else {
      container.appendChild(el('p', { class: 'card-summary', text: T.healthEmpty }));
    }

    container.appendChild(el('h2', { class: 'section-title', style: 'margin-top: 24px;' }, [
      T.conflictsTitle,
      el('span', { class: 'count-dot' + (items.length ? ' alert' : ''), text: items.length }),
    ]));
    if (items.length) {
      container.appendChild(el('div', { class: 'list' }, items.map(function (item) {
        var sources = (item.sources || []).map(function (source) {
          return '[' + source.scope + '/' + source.kind + '] ' + source.id + (source.line ? ':' + source.line : '');
        }).join(' · ');
        return el('article', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('div', { class: 'card-main' }, [
              el('h3', { class: 'card-title', text: item.key + ' · ' + T.conflictsSummaryLabel(item.reason) }),
              el('p', { class: 'card-summary', text: sources }),
            ]),
            el('div', { class: 'card-actions' }, [
              el('button', { class: 'sm', text: T.copyGovernance, onClick: function () { copyText(item.command || 'nebis conflicts'); } }),
            ]),
          ]),
        ]);
      })));
    } else {
      container.appendChild(el('p', { class: 'card-summary', text: locale === 'zh' ? '当前无已知规则冲突。' : 'No known rule conflicts.' }));
    }
    return container;
  }

  function renderTeamTab(d) {
    var container = el('div');
    var shareable = d.assets.filter(function (a) { return a.shareReady; });
    container.appendChild(el('h2', { class: 'section-title' }, [
      T.teamShareable,
      el('span', { class: 'count-dot', text: shareable.length }),
    ]));

    if (shareable.length) {
      container.appendChild(el('div', { class: 'list' }, shareable.map(function (a) {
        return el('article', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('div', { class: 'card-main' }, [
              el('h3', { class: 'card-title', text: a.title }),
              el('p', { class: 'card-summary', text: a.shareReason }),
              el('div', { class: 'meta-row' }, [
                el('span', { class: 'badge ' + a.tier, text: (T.tiers[a.tier] || a.tier) + ' · ' + a.tierDetail }),
                el('span', { text: T.reuseFmt(a.reusesTotal) }),
              ]),
            ]),
            el('div', { class: 'card-actions' }, [
              el('button', { class: 'soft sm', text: T.teamCopyCard, onClick: function () { copyText(makeShareMarkdown(a)); } }),
            ]),
          ]),
        ]);
      })));
    } else {
      container.appendChild(el('div', { class: 'empty', style: 'padding: 24px;' }, [
        el('p', { style: 'margin:0;', text: locale === 'zh' ? '暂无满足共享门槛的资产（建议先补充来源依据或前后对比案例）。' : 'No assets meet the sharing checklist yet.' }),
      ]));
    }

    container.appendChild(el('h2', { class: 'section-title' }, [
      T.teamCatalog,
      el('span', { class: 'count-dot', text: d.team.assets.length }),
    ]));

    if (!d.team.configured) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.teamNotConfiguredTitle }),
        el('p', { style: 'margin:0;', text: T.teamNotConfiguredDesc }),
      ]));
    } else if (!d.team.assets.length) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.teamEmptyTitle }),
      ]));
    } else {
      container.appendChild(el('div', { class: 'list' }, d.team.assets.map(function (ta) {
        return el('article', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('div', { class: 'card-main' }, [
              el('h3', { class: 'card-title', text: ta.title }),
              el('p', { class: 'card-summary', text: ta.summary }),
              el('div', { class: 'meta-row' }, [
                el('span', { class: 'badge kind-' + ta.kind, text: T.kindPlaybook }),
                el('span', { class: 'badge ' + ta.tier, text: ta.tierDetail }),
              ]),
            ]),
            el('div', { class: 'card-actions' }, [
              el('button', { class: 'sm', text: T.copyAi, onClick: function () { copyText(ta.copyPrompt || makeCopyPrompt(ta.title, ta.body, ta.kind)); } }),
              el('button', { class: 'soft sm', text: T.teamImport, onClick: function () {
                var added = clone(ta);
                added.id = 'imported-' + Date.now();
                added.reuses = 0;
                added.reusesTotal = 0;
                added.isPreviewDraft = true;
                added.updatedAt = new Date().toISOString();
                d.assets.unshift(added);
                render();
                showToast(T.toastTeamImported, function () {
                  var i = d.assets.indexOf(added);
                  if (i >= 0) d.assets.splice(i, 1);
                  render();
                });
              } }),
            ]),
          ]),
        ]);
      })));
    }

    var a = d.audit || {};
    var mgrRows = [
      'kernel: ' + (a.version || '—'),
      'scope: ' + d.scope,
      'queue records (' + d.days + 'd): ' + (a.queueRecords || 0),
      'tokens in: ' + (a.queueTokensIn || 0).toLocaleString(),
      'tokens out: ' + (a.queueTokensOut || 0).toLocaleString(),
      'usage rows: ' + (a.usageRows || 0),
      'nebis-memory reads (' + d.days + 'd): ' + (a.memorySkillReads || 0),
      'merged proposals: ' + (a.mergedProposals || 0),
      'open batch: ' + (a.batch ? (a.batch.id + ' (' + a.batch.records + ' records, ' + a.batch.learnable + ' learnable)') : 'none'),
      'store: ' + (a.storePath || '—'),
    ];
    container.appendChild(el('details', { class: 'audit-drawer', style: 'margin-top: 24px;' }, [
      el('summary', { text: T.mgrSummary }),
      el('div', { class: 'audit-grid' }, mgrRows.map(function (s) { return el('div', { text: s }); })),
    ]));

    return container;
  }

  function openModal(id) {
    if (id === 'modal-digest') renderDigestModal();
    if (id === 'modal-manual') { syncManualModeUi(); syncManualKindUi(); }
    if (id === 'modal-export') renderExportPreview(state.exportPlan);
    document.getElementById(id).classList.add('open');
  }
  function closeModal(id) { document.getElementById(id).classList.remove('open'); }

  function renderDigestModal() {
    var d = cur();
    var body = document.getElementById('digest-content');
    body.textContent = '';
    var rules = d.assets.filter(function (a) { return a.kind === 'rule'; }).length;
    var playbooks = d.assets.filter(function (a) { return a.kind === 'playbook'; }).length;
    var top3 = d.assets.slice().sort(function (a, b) { return b.reusesTotal - a.reusesTotal; }).slice(0, 3);

    var box = el('div', { class: 'digest-box' }, [
      el('h3', { text: T.digestTitle + ' · ' + d.projectName }),
      el('div', { class: 'sub', text: (mode === 'example' ? T.exampleBadge : T.realBadge) + ' · ' + d.generatedAt.slice(0, 10) }),
      el('div', { class: 'digest-metrics' }, [
        el('div', null, [el('strong', { text: d.assets.length }), el('span', { text: T.statTotalSub(rules, playbooks) })]),
        el('div', null, [el('strong', { text: d.summary.reusesInWindow }), el('span', { text: T.statReuse(d.days) })]),
        el('div', null, [el('strong', { text: d.assets.filter(function (a) { return a.tier !== 'T0'; }).length }), el('span', { text: T.statVerified })]),
      ]),
      el('div', { class: 'digest-top' }, [
        el('strong', { text: T.digestTopTitle }),
        el('ol', { style: 'margin: 6px 0 0; padding-left: 18px;' },
          top3.length
            ? top3.map(function (a) { return el('li', { text: a.title + '（' + a.reusesTotal + ' 次）' }); })
            : [el('li', { text: '—' })]
        ),
      ]),
    ]);
    body.appendChild(box);
  }

  function render() {
    var activeEl = document.activeElement;
    var keepSearchFocus = activeEl && activeEl.id === 'asset-search';
    var selStart = keepSearchFocus ? activeEl.selectionStart : null;
    var selEnd = keepSearchFocus ? activeEl.selectionEnd : null;
    var d = cur();
    var rules = d.assets.filter(function (a) { return a.kind === 'rule'; }).length;
    var playbooks = d.assets.filter(function (a) { return a.kind === 'playbook'; }).length;
    var verified = d.assets.filter(function (a) { return a.tier !== 'T0'; }).length;

    var banner = document.getElementById('example-banner');
    banner.textContent = '';
    if (mode === 'example') {
      banner.classList.remove('hidden');
      banner.appendChild(document.createTextNode(T.exampleBanner));
      banner.appendChild(el('button', { class: 'sm', text: T.switchToReal, onClick: function () { mode = 'real'; render(); } }));
    } else {
      banner.classList.add('hidden');
    }

    var app = document.getElementById('app');
    app.textContent = '';

    app.appendChild(el('header', { class: 'top' }, [
      el('div', { class: 'brand' }, [
        el('img', { class: 'brand-mark', src: '${ICON_DATA_URI}', alt: 'nebis', width: '30', height: '30' }),
        el('h1', { text: 'nebis · ' + T.title }),
        el('span', { class: 'scope-pill' + (mode === 'example' ? ' example' : ''), text: (mode === 'example' ? T.exampleBadge : T.realBadge) + ' · ' + d.projectName }),
      ]),
      el('div', { class: 'top-actions' }, [
        el('button', { class: 'sm', text: mode === 'example' ? T.switchToReal : T.switchToExample, onClick: function () { mode = mode === 'example' ? 'real' : 'example'; render(); } }),
        bridge() ? el('button', {
          class: 'sm',
          text: state.exportPreparing ? T.exportPreparing : T.exportPreview,
          disabled: (state.exportPreparing || state.exporting) ? 'disabled' : null,
          onClick: function () {
            var b = bridge();
            if (!b || !b.exportPlan || state.exportPreparing || state.exporting) return;
            state.exportPreparing = true;
            render();
            b.exportPlan().then(function (plan) {
              state.exportPreparing = false;
              state.exportPlan = plan;
              render();
              openModal('modal-export');
            }).catch(function (err) {
              state.exportPreparing = false;
              render();
              showToast(T.exportPreviewFailed + err.message);
            });
          },
        }) : null,
        el('button', { class: 'sm', text: T.monthlyCard, onClick: function () { openModal('modal-digest'); } }),
        el('button', { class: 'primary sm', text: T.addManual, onClick: function () { openModal('modal-manual'); } }),
      ]),
    ]));

    if (d.warnings && d.warnings.length) {
      app.appendChild(el('div', { class: 'warn-note', text: d.warnings.join(' · ') }));
    }

    app.appendChild(el('section', { class: 'stats' }, [
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label', text: T.statTotal }),
        el('div', { class: 'stat-val', text: d.assets.length }),
        el('div', { class: 'stat-sub', text: T.statTotalSub(rules, playbooks) }),
      ]),
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label', text: T.statReuse(d.days) }),
        el('div', { class: 'stat-val', text: d.summary.reusesInWindow }),
        el('div', { class: 'stat-sub', text: T.statReuseSub(d.summary.reusesTotal, d.audit && d.audit.memorySkillReads ? d.audit.memorySkillReads : 0) }),
      ]),
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label', text: T.statPending }),
        el('div', { class: 'stat-val', text: d.pending.length }),
        el('div', { class: 'stat-sub', text: T.statPendingSub }),
      ]),
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label', text: T.statVerified }),
        el('div', { class: 'stat-val', text: verified }),
        el('div', { class: 'stat-sub', text: T.statVerifiedSub(d.assets.length) }),
      ]),
    ]));

    app.appendChild(el('nav', { class: 'tabs-bar' }, [
      el('div', { class: 'tabs' }, [
        el('button', { class: 'tab' + (state.tab === 'assets' ? ' active' : ''), onClick: function () { state.tab = 'assets'; render(); } }, [
          T.tabAssets, el('span', { class: 'count-dot', text: d.assets.length }),
        ]),
        el('button', { class: 'tab' + (state.tab === 'pending' ? ' active' : ''), onClick: function () { state.tab = 'pending'; render(); } }, [
          T.tabPending, el('span', { class: 'count-dot' + (d.pending.length ? ' alert' : ''), text: d.pending.length }),
        ]),
        el('button', { class: 'tab' + (state.tab === 'team' ? ' active' : ''), onClick: function () { state.tab = 'team'; render(); } }, [
          T.tabTeam,
        ]),
        el('button', { class: 'tab' + (state.tab === 'health' ? ' active' : ''), onClick: function () { state.tab = 'health'; render(); } }, [
          T.tabHealth,
          el('span', { class: 'count-dot' + (((d.health && d.health.issueCount) || 0) + ((d.conflicts && d.conflicts.total) || 0) ? ' alert' : ''), text: ((d.health && d.health.issueCount) || 0) + ((d.conflicts && d.conflicts.total) || 0) }),
        ]),
      ]),
    ]));

    if (state.tab === 'assets') app.appendChild(renderAssetsTab(d));
    else if (state.tab === 'pending') app.appendChild(renderPendingTab(d));
    else if (state.tab === 'health') app.appendChild(renderHealthTab(d));
    else app.appendChild(renderTeamTab(d));

    app.appendChild(el('footer', { class: 'foot' }, [
      el('span', { text: bridge() ? T.liveNote : T.previewNote, style: bridge() ? 'color: var(--t3); font-weight: 500;' : '' }),
      el('span', { text: 'nebis ' + (d.audit && d.audit.version ? d.audit.version : '') + ' · ' + d.generatedAt.slice(0, 16).replace('T', ' ') + ' UTC' }),
    ]));

    syncManualModeUi();
    if (keepSearchFocus) {
      var nextSearch = document.getElementById('asset-search');
      if (nextSearch) {
        nextSearch.focus();
        if (selStart !== null && selEnd !== null) {
          try { nextSearch.setSelectionRange(selStart, selEnd); } catch (e) { /* ignore */ }
        }
      }
    }
  }

  function setupModals() {
    document.getElementById('toast-undo').addEventListener('click', function () {
      if (state.undoFn) state.undoFn();
      document.getElementById('toast').classList.remove('open');
      state.undoFn = null;
    });

    ['modal-manual', 'modal-import', 'modal-digest', 'modal-export'].forEach(function (id) {
      var bg = document.getElementById(id);
      bg.addEventListener('click', function (e) { if (e.target === bg) closeModal(id); });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        ['modal-manual', 'modal-import', 'modal-digest', 'modal-export'].forEach(closeModal);
      }
    });

    document.getElementById('x-close').addEventListener('click', function () { closeModal('modal-export'); });
    document.getElementById('x-cancel').addEventListener('click', function () { closeModal('modal-export'); });
    document.getElementById('x-confirm').addEventListener('click', confirmExport);

    // Manual add modal
    var mTitle = document.getElementById('m-title');
    var mBody = document.getElementById('m-body');
    var mKind = document.getElementById('m-kind');
    var mCat = document.getElementById('m-cat');
    var mBoundsWrap = document.getElementById('m-bounds-wrap');
    var mWhen = document.getElementById('m-when');
    var mNotWhen = document.getElementById('m-not-when');
    var mTags = document.getElementById('m-tags');
    var mValidUntil = document.getElementById('m-valid-until');
    var mBefore = document.getElementById('m-before');
    var mAfter = document.getElementById('m-after');
    var mSave = document.getElementById('m-save');
    mKind.addEventListener('change', syncManualKindUi);
    syncManualKindUi();
    syncManualModeUi();
    function resetManualForm() {
      mTitle.value = ''; mBody.value = ''; mBefore.value = ''; mAfter.value = '';
      if (mWhen) mWhen.value = '';
      if (mNotWhen) mNotWhen.value = '';
      if (mTags) mTags.value = '';
      if (mValidUntil) mValidUntil.value = '';
      if (mBoundsWrap) mBoundsWrap.open = false;
    }
    document.getElementById('m-cancel').addEventListener('click', function () { closeModal('modal-manual'); });
    document.getElementById('m-close').addEventListener('click', function () { closeModal('modal-manual'); });
    mSave.addEventListener('click', function () {
      if (state.savingManual) return;
      var title = mTitle.value.trim();
      var body = mBody.value.trim();
      if (!title || !body) { showToast(T.needTitleBody); return; }
      var isRule = mKind.value !== 'playbook';
      var when = isRule && mWhen ? mWhen.value.trim() : '';
      var notWhen = isRule && mNotWhen ? mNotWhen.value.trim() : '';
      var tags = isRule && mTags ? parseTagsInput(mTags.value) : [];
      if (isRule && tags.length) {
        var tagErr = validateTags(tags);
        if (tagErr) { showToast(tagErr); return; }
      }
      var validUntil = isRule && mValidUntil ? mValidUntil.value.trim() : '';
      var before = mBefore.value.trim();
      var after = mAfter.value.trim();
      var hasBa = Boolean(before && after);
      var b = bridge();
      if (b) {
        var payload = {
          scope: isRule ? 'memory' : 'skill',
          kind: isRule ? 'rule' : 'playbook',
          title: title,
          claim: body,
          body: body,
          tool: 'ui-manual',
          beforeAfter: hasBa ? { before: before, after: after } : undefined,
        };
        if (when) payload.when = when;
        if (notWhen) payload.notWhen = notWhen;
        if (tags.length) payload.tags = tags;
        if (validUntil) payload.validUntil = validUntil;
        state.savingManual = true;
        mSave.disabled = true;
        mSave.textContent = T.saving;
        b.capture(payload).then(function () {
          resetManualForm();
          closeModal('modal-manual');
          state.tab = 'pending';
          showToast(locale === 'zh' ? '已写入待审提案（可在「待沉淀」核验采纳）' : 'Saved as pending proposal');
          syncFromBridge();
        }).catch(function (err) {
          showToast((locale === 'zh' ? '写入失败：' : 'Write failed: ') + err.message);
        }).finally(function () {
          state.savingManual = false;
          mSave.disabled = false;
          syncManualModeUi();
        });
        return;
      }
      var asset = {
        id: 'manual-' + Date.now(),
        kind: mKind.value,
        subkind: mKind.value === 'playbook' ? 'template' : 'rule',
        title: title,
        summary: body.slice(0, 140),
        body: body,
        category: mCat.value,
        tier: hasBa ? 'T2' : 'T0',
        tierDetail: hasBa ? T.tiers.T2 : T.tiers.T0,
        reuses: 0,
        reusesTotal: 0,
        lastUsedAt: null,
        updatedAt: new Date().toISOString(),
        evidenceCount: 0,
        evidence: [],
        beforeAfter: hasBa ? { before: before, after: after } : null,
        shareReady: hasBa,
        shareReason: hasBa ? (locale === 'zh' ? '含前后对比示例，可推荐给团队' : 'Includes before/after example') : '',
        copyPrompt: makeCopyPrompt(title, body, mKind.value, { when: when, notWhen: notWhen }),
        isPreviewDraft: true,
        audit: { storageKind: mKind.value === 'playbook' ? 'skill' : 'memory', scope: cur().scope, proposalId: null, hash: 'preview' },
      };
      if (when) asset.when = when;
      if (notWhen) asset.notWhen = notWhen;
      if (tags.length) asset.tags = tags;
      if (validUntil) asset.validUntil = validUntil;
      cur().assets.unshift(asset);
      resetManualForm();
      closeModal('modal-manual');
      state.tab = 'assets';
      render();
      showToast(T.toastAdded, function () {
        var i = cur().assets.indexOf(asset);
        if (i >= 0) cur().assets.splice(i, 1);
        render();
        showToast(T.toastUndone);
      });
    });

    // Import modal
    var iText = document.getElementById('i-text');
    var iHost = document.getElementById('i-host');
    document.getElementById('i-cancel').addEventListener('click', function () { closeModal('modal-import'); });
    document.getElementById('i-close').addEventListener('click', function () { closeModal('modal-import'); });
    document.getElementById('i-save').addEventListener('click', function () {
      var text = iText.value.trim();
      if (!text) { showToast(T.needPaste); return; }
      var host = iHost.value.trim() || (locale === 'zh' ? '手动导入' : 'imported');
      cur().pending.unshift({
        id: 'import-' + Date.now(),
        sourceType: 'signal',
        kind: 'rule',
        title: text.split(/[。！？\\n]/)[0].slice(0, 48),
        body: text,
        category: 'general',
        reason: (locale === 'zh' ? '从 ' : 'Imported from ') + host + (locale === 'zh' ? ' 粘贴导入，可编辑后收进资产库' : '; edit and save'),
        tier: 'T0',
        tool: host,
        signalType: 'S2',
        createdAt: new Date().toISOString(),
        evidence: [],
        beforeAfter: null,
        commandHint: 'nebis import --file draft.json --draft --write',
      });
      iText.value = ''; iHost.value = '';
      closeModal('modal-import');
      state.tab = 'pending';
      render();
      showToast(T.toastImported);
    });

    // Digest modal
    document.getElementById('d-close').addEventListener('click', function () { closeModal('modal-digest'); });
    document.getElementById('d-done').addEventListener('click', function () { closeModal('modal-digest'); });
    document.getElementById('d-print').addEventListener('click', function () { window.print(); });
    document.getElementById('d-copy').addEventListener('click', function () {
      var d = cur();
      var top3 = d.assets.slice().sort(function (a, b) { return b.reusesTotal - a.reusesTotal; }).slice(0, 3);
      var md = [
        '# ' + T.digestTitle + ' · ' + d.projectName,
        '',
        '- ' + T.statTotal + '：' + d.assets.length + '（' + T.statTotalSub(d.assets.filter(function (a) { return a.kind === 'rule'; }).length, d.assets.filter(function (a) { return a.kind === 'playbook'; }).length) + '）',
        '- ' + T.statReuse(d.days) + '：' + d.summary.reusesInWindow,
        '- ' + T.statVerified + '：' + d.assets.filter(function (a) { return a.tier !== 'T0'; }).length,
        '',
        '## ' + T.digestTopTitle,
      ].concat(top3.map(function (a, i) { return (i + 1) + '. ' + a.title + '（' + a.reusesTotal + ' 次）'; })).join('\\n');
      copyText(md);
    });
  }

  window.addEventListener('nebis-bridge-ready', function () { render(); });
  setupModals();
  render();
})();
`

/** Render a standalone, zero-network HTML asset library page. */
export function renderAssetsHtml(view, { exampleView = null, realView = null } = {}) {
  const locale = view.locale === 'zh' ? 'zh' : 'en'
  const zh = locale === 'zh'
  const isExample = view.source === 'example'
  const emptyReal = { ...view, source: 'store', assets: [], pending: [], team: { configured: false, usable: false, assets: [] }, health: { scope: view.scope, window: view.health?.window ?? null, days: view.days, totalSkills: 0, issueCount: 0, issues: [], warnings: [], note: '' }, conflicts: { scope: view.scope, total: 0, count: 0, items: [], warnings: [], note: '' }, summary: { totalAssets: 0, rules: 0, playbooks: 0, reusesInWindow: 0, reusesTotal: 0, pendingCount: 0, teamCount: 0, verifiedCount: 0, generatedSkipped: 0 } }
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
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">
<link rel="icon" type="image/svg+xml" href="${ICON_DATA_URI}">
<title>nebis · ${t('AI 资产库', 'AI Asset Library')}</title>
<style>${CSS}</style>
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
<script>${CLIENT_JS}</script>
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
