/**
 * Data view aggregation for the offline asset library page.
 */
import path from 'node:path'

import { VERSION, loadConfig } from './cli-core.js'
import { normalizeBeforeAfter, safeEvidence, skillVersionHistory, memoryVersionHistory } from './assets-ui-diff.js'
import { conflictsSummary } from './conflicts.js'
import { INDEX_SKILL, MEMORY_SKILL, descriptionOf, tierOf } from './export.js'
import { manualPolicies } from './govern-policy.js'
import { effectivenessPenalties, healthSummary } from './health.js'
import { buildAuditReport } from './inspect-audit.js'
import { buildKnowledgeReview } from './knowledge-review.js'
import { activeMemory } from './lifecycle.js'
import { projectCapturedState, projectMemoryState, projectProposalState, projectSkillState, projectVerification } from './knowledge-state.js'
import { verificationStatusOf } from './proposal-validate.js'
import { evaluateMandatoryBudget } from './recall.js'
import { isLearnable } from './record.js'
import {
  StoreRecoveryError,
  batchAge,
  droppedTurns,
  layout,
  listProposals,
  listSkills,
  memoryHash,
  readBatch,
  readMemory,
  readPendingStoreTx,
  readQueueSince,
  readSkill,
  readUsage,
  txJournalPath,
} from './store.js'
import { loadTeam } from './team.js'
import { oneLine } from './text.js'
import { exists } from './util.js'

const GENERATED_SKILLS = new Set([MEMORY_SKILL, INDEX_SKILL])

function parseFrontmatter(text: any): any {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text ?? ''))
  if (!match) return { meta: {}, body: String(text ?? '').trim() }
  const meta: any = {}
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
function clipLabel(text: any, max: any = 56) {
  const clean = oneLine(String(text ?? ''))
  if (clean.length <= max) return clean
  const isWord = (ch: any) => /[A-Za-z0-9_\-./]/.test(ch ?? '')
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

function firstSentence(text: any, max: any = 56) {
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
function distinctSummary(title: any, summary: any) {
  const clean = String(summary ?? '').trim()
  if (!clean) return ''
  const strip = (value: any) => String(value ?? '').replace(/[\s。．.!！?？…]+$/u, '').trim()
  return strip(clean) === strip(title) ? '' : clean
}

function inferCategory(text: any, meta: any = {}) {
  const explicit = String(meta.category ?? '').toLowerCase()
  if (['dev', 'doc', 'review', 'comms', 'general'].includes(explicit)) return explicit
  const hay = String(text ?? '').toLowerCase()
  if (/(npm|git|commit|test|cli|api|sql|docker|bash|json|code|bug|build|deploy|exit|脚本|代码|接口|测试|提交|部署|退出码|版本号|仓库|回读|回放)/.test(hay)) return 'dev'
  if (/(合同|法务|审批|合规|核对|报销|审核|简历|免责|风险|条款|财务|隐私|disclosure|检查)/.test(hay)) return 'review'
  if (/(周报|prd|纪要|文档|模板|sop|制度|方案|报告|复盘|大纲|招标|手册|checklist|清单)/.test(hay)) return 'doc'
  if (/(邮件|语气|文案|公关|回复|口径|客服|沟通|标题|汇报|致谢|公告)/.test(hay)) return 'comms'
  return 'general'
}

export function buildCopyPrompt(title: any, body: any, kind: any, locale: any, { when = '', notWhen = '' }: any = {}) {
  const zh = locale === 'zh'
  const cleanTitle = oneLine(title)
  const cleanBody = String(body ?? '').trim()
  const bounds = [
    when ? (zh ? `适用场景：${oneLine(when)}` : `Applies when: ${oneLine(when)}`) : '',
    notWhen ? (zh ? `不适用：${oneLine(notWhen)}` : `Does not apply when: ${oneLine(notWhen)}`) : '',
  ].filter(Boolean)
  const suffix = bounds.length > 0 ? `\n${bounds.map((line: any) => `- ${line}`).join('\n')}` : ''
  if (zh) {
    return kind === 'playbook'
      ? `请按以下模板/流程执行本次任务（${cleanTitle}）：\n\n${cleanBody}`
      : `请在本轮任务中遵守以下经验约束：\n- ${cleanBody}${suffix}`
  }
  return kind === 'playbook'
    ? `Follow this playbook (${cleanTitle}) for the current task:\n\n${cleanBody}`
    : `Apply this rule during the current task:\n- ${cleanBody}${suffix}`
}

function countUsage(rows: any, sinceMs: any) {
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

function tierForMemory(entry: any, mergedProposal: any, locale: any) {
  const zh = locale === 'zh'
  const ev = safeEvidence(entry.evidence)
  const sessions = new Set(ev.map((e: any) => e.session).filter(Boolean)).size
  if (sessions > 0) {
    return {
      tier: 'T1',
      tierDetail: zh ? `${sessions} 次对话提及` : `seen in ${sessions} session(s)`,
    }
  }
  if (mergedProposal?.evidence?.length) {
    const n = new Set(mergedProposal.evidence.map((e: any) => e.session).filter(Boolean)).size || 1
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

function tierForSkill(mergedProposal: any, locale: any) {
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
    const n = new Set(ev.map((e: any) => e.session).filter(Boolean)).size || ev.length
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

function memoryBounds(entry: any) {
  const when = typeof entry?.when === 'string' && entry.when.trim() ? oneLine(entry.when).trim() : null
  const notWhen = typeof entry?.notWhen === 'string' && entry.notWhen.trim() ? oneLine(entry.notWhen).trim() : null
  const tags = Array.isArray(entry?.tags) ? entry.tags.filter((tag: any) => typeof tag === 'string' && tag.trim()) : []
  const validUntil = typeof entry?.validUntil === 'string' && entry.validUntil.trim() ? entry.validUntil.trim() : null
  return {
    ...(when ? { when } : {}),
    ...(notWhen ? { notWhen } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(validUntil ? { validUntil } : {}),
  }
}

export function buildAssetView(scope: any, cwd: any, { days = 30, now = Date.now(), locale = 'zh', home, env }: any = {}) {
  const zh = locale === 'zh'
  const opts = { cwd, ...(home !== undefined ? { home } : {}), ...(env !== undefined ? { env } : {}) }
  const paths = layout(scope, opts)
  const storeExists = exists(paths.root)
  const today = new Date(now).toISOString().slice(0, 10)
  const policyMap = (() => {
    try { return manualPolicies(scope, cwd) }
    catch { return new Map() }
  })()
  const warnings: any[] = []
  const onError = (err: any) => warnings.push(oneLine(`${err.file ? path.basename(err.file) : 'store'}: ${err.message}`))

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
    } catch (err: any) {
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
  const mergedById = new Map(mergedProposals.map((p: any) => [p.id, p]))
  const latestMergedBySkill = new Map()
  for (const p of mergedProposals) {
    if (p.scope !== 'skill' || !p.target) continue
    const prev = latestMergedBySkill.get(p.target)
    if (!prev || String(p.appliedAt ?? p.ts ?? '') > String(prev.appliedAt ?? prev.ts ?? '')) {
      latestMergedBySkill.set(p.target, p)
    }
  }

  const assets: any[] = []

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
      knowledgeState: {
        ...projectMemoryState(entry, {
          today,
          policyAction: policyMap.get(`memory:${entry.id}@${memoryHash(entry)}`)?.action ?? null,
        }),
        verification: projectVerification(proposal ? verificationStatusOf(proposal) : null),
      },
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
    const skillHash = skill.hash.slice(0, 12)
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
      knowledgeState: {
        ...projectSkillState({ status: 'active' }, {
          policyAction: policyMap.get(`skill:${name}@${skillHash}`)?.action ?? null,
        }),
        verification: projectVerification(proposal ? verificationStatusOf(proposal) : null),
      },
      audit: {
        storageKind: 'skill',
        rawKind: meta.tier ?? 'skill',
        scope,
        proposalId: proposal?.id ?? null,
        hash: skillHash,
        forced: Boolean(proposal?.forced),
        status: 'active',
      },
    })
  }

  assets.sort((a: any, b: any) => {
    if (b.reusesTotal !== a.reusesTotal) return b.reusesTotal - a.reusesTotal
    return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))
  })

  const pending: any[] = []
  for (const p of pendingProposals) {
    const isSkill = p.scope === 'skill'
    const rawBody = isSkill ? (p.patch?.after ?? '') : (p.claim ?? '')
    const parsed = isSkill ? parseFrontmatter(rawBody) : { meta: {}, body: String(rawBody) }
    const title = isSkill
      ? (p.target ? `${p.target} · ${firstSentence(parsed.meta.description || parsed.body, 36)}` : firstSentence(parsed.body, 48))
      : firstSentence(rawBody, 52)
    const ev = safeEvidence(p.evidence)
    const sessions = new Set(ev.map((e: any) => e.session).filter(Boolean)).size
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
      knowledgeState: {
        ...projectProposalState(p, { bucket: 'pending' }),
        verification: projectVerification(verificationStatusOf(p)),
      },
      draftProposal: p,
    })
  }

  let batchMeta: any = null
  if (openBatch && Array.isArray(openBatch.records)) {
    const learnable = openBatch.records.filter((r: any) => isLearnable(r))
    const age = batchAge(openBatch, now)
    batchMeta = {
      id: openBatch.id ?? 'open-batch',
      records: openBatch.records.length,
      learnable: learnable.length,
      attempts: openBatch.attempts ?? 0,
      ageHours: typeof age?.hours === 'number' ? age.hours : null,
    }
    learnable.forEach((rec: any, idx: any) => {
      const sigs = (rec.signals ?? []).filter((s: any) => s.type === 'S1' || s.type === 'S2')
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
          knowledgeState: {
            ...projectCapturedState(),
            verification: projectVerification(null),
          },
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

  let team: any = { configured: false, usable: false, assets: [] }
  try {
    const config = loadConfig(cwd)
    const loaded = loadTeam({ cwd, ...(home !== undefined ? { home } : {}), ...(env !== undefined ? { env } : {}), config })
    team = {
      configured: Boolean(loaded.configured),
      usable: Boolean(loaded.usable),
      assets: (loaded.skills ?? []).map((skill: any) => {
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
          knowledgeState: {
            ...projectSkillState({ status: skill.status ?? 'published' }),
            verification: projectVerification(null),
          },
        }
      }),
    }
  } catch (err: any) {
    warnings.push(oneLine(`team: ${err.message}`))
  }

  const rules = assets.filter((a: any) => a.kind === 'rule').length
  const playbooks = assets.filter((a: any) => a.kind === 'playbook').length
  const verifiedCount = assets.filter((a: any) => a.tier !== 'T0').length

  let health: any = {
    scope, window: { days, start: new Date(now - days * 86_400_000).toISOString(), end: new Date(now).toISOString() },
    days, totalSkills: 0, issueCount: 0, issues: [], warnings: [], note: '',
  }
  let conflicts: any = { scope, total: 0, count: 0, items: [], warnings: [], note: '' }
  try {
    health = healthSummary(scope, cwd, { days, now, home })
  } catch (err: any) {
    warnings.push(oneLine(`health: ${err.message}`))
  }
  try {
    conflicts = conflictsSummary(scope, cwd, { home, env })
  } catch (err: any) {
    warnings.push(oneLine(`conflicts: ${err.message}`))
  }

  let auditEntries: any[] = []
  try {
    auditEntries = buildAuditReport(scope, cwd, { now, ...(home !== undefined ? { home } : {}) }).rows
  } catch (err: any) {
    warnings.push(oneLine(`audit: ${err.message}`))
  }
  let decaySuggestions: any[] = []
  let governanceHistory: any = { memory: [], policies: [] }
  try {
    const review = buildKnowledgeReview(scope, cwd, { days, now })
    const order = ['expired', 'post-read-failing', 'conflicting', 'scope-mismatch', 'unused-stale', 'expiring-soon']
    decaySuggestions = review.versions
      .filter((item: any) => item.decay?.reasonCodes?.length)
      .map((item: any) => ({
        knowledgeId: item.knowledgeId,
        kind: item.knowledgeId.startsWith('memory:') ? 'memory' : 'skill',
        status: item.decay.status,
        reasonCodes: item.decay.reasonCodes,
        scopeWarnings: item.decay.scopeWarnings,
        recommendedAction: item.decay.recommendedAction,
        nextCommand: item.decay.nextCommand,
      }))
      .sort((a: any, b: any) => order.indexOf(a.reasonCodes[0]) - order.indexOf(b.reasonCodes[0]) || a.knowledgeId.localeCompare(b.knowledgeId))
    governanceHistory = {
      memory: review.governance?.history ?? [],
      policies: review.governance?.policies ?? [],
    }
  } catch (err: any) {
    warnings.push(oneLine(`decay: ${err.message}`))
  }

  let loadedTeam: any = { configured: false, usable: false, chain: [], mandatory: [], revoked: [], policy: null, skills: [] }
  let uiConfig: any = {}
  try {
    uiConfig = loadConfig(cwd, home, env)
    loadedTeam = uiConfig?.__teamState?.team ?? loadTeam({ cwd, ...(home !== undefined ? { home } : {}), ...(env !== undefined ? { env } : {}), config: uiConfig })
  } catch {
    /* already reported via team block */
  }
  const storeOpts = { cwd, ...(home !== undefined ? { home } : {}) }
  const dropRows = (() => {
    try { return droppedTurns(scope, storeOpts) } catch { return [] }
  })()
  const captureTotal = queueRows.length + dropRows.length
  const capturedSessions = new Set(queueRows.map((r: any) => r?.session).filter((s: any) => typeof s === 'string' && s !== ''))
  const recalledSessions = new Set([
    ...usageRows.map((u: any) => u?.session),
    ...queueRows
      .filter((r: any) => Array.isArray(r?.artifacts?.skills_used) && r.artifacts.skills_used.length > 0)
      .map((r: any) => r?.session),
  ].filter((s: any) => typeof s === 'string' && s !== ''))
  const penalties = effectivenessPenalties(scope, cwd, { days, now, home })
  const activeMandatoryItems = (loadedTeam.skills ?? [])
    .filter((skill: any) => skill.mandatory === true && skill.status !== 'deprecated')
    .map((skill: any) => {
      const line = JSON.stringify({
        scope: 'team',
        kind: tierOf(skill.text ?? '') ?? 'skill',
        assetClass: 'policy',
        mandatory: true,
        id: skill.name,
        text: descriptionOf(skill.text ?? ''),
        file: `$NEBIS_TEAM_DIR/skills/${skill.name}/SKILL.md`,
      })
      return { bytes: Buffer.byteLength(line) + 1 }
    })
  const mandatoryBudget = evaluateMandatoryBudget(activeMandatoryItems, uiConfig)
  const pendingTransaction = (() => {
    const file = txJournalPath(scope, storeOpts)
    if (!exists(file)) return null
    try {
      const tx = readPendingStoreTx(scope, storeOpts)
      return tx
        ? { status: tx.phase, txId: tx.txId, proposalId: tx.proposalId ?? null }
        : null
    } catch (err: any) {
      return {
        status: 'corrupted',
        txId: null,
        proposalId: null,
        detail: err instanceof StoreRecoveryError ? err.message : String(err?.message ?? err),
      }
    }
  })()
  const governance: any = {
    team: {
      configured: Boolean(loadedTeam.configured),
      usable: Boolean(loadedTeam.usable),
      chain: Array.isArray(loadedTeam.chain) ? loadedTeam.chain : [],
      policyHash: loadedTeam.policyHash ?? null,
      mandatoryCount: (loadedTeam.mandatory ?? []).length,
      mandatoryBudget,
      revokedCount: (loadedTeam.revoked ?? []).length,
      requireDigest: Boolean(loadedTeam.policy?.skills?.requireDigest),
      requireSignature: Boolean(loadedTeam.policy?.skills?.requireSignature),
      requireIsolation: Boolean(loadedTeam.policy?.replay?.requireIsolation),
    },
    channels: {
      capture: {
        captured: queueRows.length,
        dropped: dropRows.length,
        total: captureTotal,
        successRate: captureTotal > 0 ? Number((queueRows.length / captureTotal).toFixed(4)) : null,
      },
      recall: {
        sessionsWithCapture: capturedSessions.size,
        sessionsWithRecall: recalledSessions.size,
        usageEvents: usageRows.length,
        injectionRate:
          capturedSessions.size > 0
            ? Number(Math.min(1, recalledSessions.size / capturedSessions.size).toFixed(4))
            : null,
      },
    },
    pendingTransaction,
    ineffectiveSkills: [...penalties.entries()].map(([name, info]: any) => ({ name, ...info })),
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
    governance,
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
