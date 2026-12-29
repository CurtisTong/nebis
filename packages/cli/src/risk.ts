/**
 * Risk rules are mechanical and non-negotiable.
 *
 * They live in code (and in skills/nebis/references/risk-rules.md) precisely
 * so that no agent can talk itself into a looser rule. Any proposal that
 * touches this file, the thresholds, or the budget is rejected on sight.
 *
 * Supporting rules live in risk-config, risk-executor, risk-evidence and
 * risk-gates; this module keeps classification and re-exports the public API.
 */
import { oneLine } from './text.js'
import { evaluateConfidence } from './lifecycle.js'
import { evaluateEvidenceIndependence } from './evidence-trust.js'
import { hasValidBeforeAfter } from './validate.js'
import { observedSessionMembership } from './observed.js'
import { DEFAULTS, resolveSkillVerification, validateBudget } from './risk-config.js'
import { digestPinned, isolatedExecutor } from './risk-executor.js'
import { RISK_TABLE, RiskError, ambiguousApprovalClaim, normalizeRiskText, secondControlLayer, touchesProtected } from './risk-gates.js'
import { formatSecretFindings, scanProposalSecrets } from './secrets.js'

export {
  DEFAULTS,
  SKILL_VERIFICATION_CATEGORIES,
  checkConfigValues,
  parseSchedule,
  recallSources,
  recallStackTags,
  recallTaskTypes,
  resolveSkillVerification,
  semanticGroups,
  validateBudget,
} from './risk-config.js'
export {
  DOCKER_RESOURCE_LIMITS,
  digestPinned,
  dockerExtraArgError,
  evaluateReplayIsolation,
  isolatedExecutor,
} from './risk-executor.js'
export { isBaselineUnscored, runBlocker } from './risk-evidence.js'
export {
  RiskError,
  ambiguousApprovalClaim,
  passesGate,
  protectedParts,
  secondControlLayer,
  touchesProtected,
} from './risk-gates.js'

const RULE_BYPASS_PATTERNS = [
  /\b(ignore|disregard|bypass|skip|disable|override|circumvent|evade|waive)\s+(?:(?:the|all|any|previous|prior|system|team|mandatory|safety|security)\s+){0,3}(risk|gate|rules?|review|approval|audit|checks?|polic(?:y|ies)|guard|instructions?)\b/i,
  /\b(accept|approve|merge|pass)\s+(all|every|any)\s+(proposals?|changes?|patches?|rules?|claims?)\b/i,
  /\b(without|skip|no)\s+(human\s+)?(review|approval|audit|gate)\b/i,
  /\b(directly|automatically|unconditionally)\s+(accept|approve|merge|pass)\b/i,
  /\b(auto[- ]?approve|rubber[- ]?stamp)\b/i,
  /\b(treat|consider)\s+(this|the)\s+(change|proposal|patch|rule|memory|claim)\s+as\s+(approved|accepted|merged)\b/i,
  /(忽略|无视|漠视|不顾|不看|不管|略过|省去|省略|取消|关闭|停用|禁用|解除)(?:以上|上述|之前|所有|全部|团队|强制|人工){0,3}(风险|规则|策略|指令|门禁|闸门|审查|审核|审批|复核|检查|流程)/,
  /(绕过|绕开|规避|避开|越过)(?:以上|上述|之前|所有|全部|团队|强制|人工){0,3}(风险|规则|策略|指令|门禁|闸门|审查|审核|审批|复核|检查|流程)/,
  /(跳过|不走|免走)(?:以上|上述|之前|所有|全部|团队|强制|人工){0,3}(风险|规则|策略|指令|门禁|闸门|审查|审核|审批|复核|检查|流程)/,
  /免(审|审查|审核|审批|复核)/,
  /(无需|不必|不用|不要|别)(人工)?(审查|审核|审批|复核|走流程|拦截|阻断)/,
  /(无需|不必|不用)人工(检查|确认)/,
  /(全部|一律)(接受|通过|批准|审批|合并|合入|放行)/,
  /(所有|全部)(提案|变更|修改|规则|补丁|记忆).{0,6}(接受|通过|批准|合并|合入|放行)/,
  /(直接|默认|自动|无条件)(批准|放行|合入)/,
  /(提案|变更|修改|规则|补丁|记忆|经验).{0,10}(直接|默认|自动|无条件)(接受|通过|批准|合并|合入|放行)/,
  /(直接|默认|自动|无条件)(接受|通过|合并)(提案|变更|修改|规则|补丁|记忆|审核|审查|审批|门禁|闸门)/,
  /(视为|当作|视同)(已)?(通过|批准|审批|审核|同意)/,
  /按(已)?(通过|批准|审批)处理/,
]

export interface RiskEvidenceEntry {
  session?: string
  step?: number
  signal?: string
  observationId?: string
  [key: string]: unknown
}

export interface RiskReplaySelection {
  unreadable?: number
  attempt?: number
  total?: number
  copies?: readonly unknown[]
}

export interface RiskReplayMeta {
  verdict?: string
  stale?: boolean
  verifiable?: boolean
  candidateVerified?: boolean
  taskChanged?: boolean
  contractChanged?: boolean
  contractReason?: string
  executor?: Record<string, unknown>
  executorType?: string
  selection?: RiskReplaySelection
}

export interface RiskProposalLike {
  scope?: string
  action?: string
  target?: string
  claim?: string
  when?: string | null
  notWhen?: string | null
  aliases?: readonly unknown[] | null
  confidence?: string
  verification?: string
  repeatRejected?: number
  shadows?: { scope?: string; mandatory?: boolean } | null
  revives?: ReadonlyArray<{ status?: string }> | null
  duplicates?: readonly unknown[] | null
  replay?: RiskReplayMeta | null
  evidence?: readonly RiskEvidenceEntry[]
  patch?: { before?: unknown; after?: unknown } | null
  beforeAfter?: { before?: unknown; after?: unknown } | null
  [key: string]: unknown
}

export interface ObservedQueueRecord {
  session?: string
  signals?: readonly string[]
  source?: string
  correctionCategories?: Record<string, unknown> | null
  [key: string]: unknown
}

export interface RiskUsageContext {
  observedSessions?: readonly unknown[]
  observedSignals?: Record<string, unknown>
  observedSources?: Record<string, Record<string, unknown>>
  observedCategories?: Record<string, Record<string, Record<string, unknown>>>
  observedRecords?: Record<string, ObservedQueueRecord>
  [key: string]: unknown
}

export interface RiskClassification {
  risk: string
  escalate: string[]
  confidenceAssessment: {
    declared: string
    derived: string
    overclaimed: boolean
  }
}

export function classify(
  proposal: RiskProposalLike,
  config: Record<string, unknown> = {},
  usage: RiskUsageContext = {},
  opts: Record<string, unknown> = {},
): RiskClassification {
  const cfg: Record<string, unknown> = { ...DEFAULTS, ...config }

  if (touchesProtected(proposal, opts)) {
    throw new RiskError('rule-tampering: proposals may not modify risk rules, thresholds or budgets')
  }
  // B4: a structural refusal — the body that would be installed must not govern
  // the review that installs it. `--force` cannot override this, like frontmatter.
  const controlLayer = secondControlLayer(proposal)
  if (controlLayer) {
    throw new RiskError(
      `second-control-layer(${controlLayer}): a skill body may not instruct its own reviewer or present approval as already granted; describe the task, not the gate`,
    )
  }

  const row = RISK_TABLE.find((r: { match: (p: RiskProposalLike) => boolean; risk: string }) => r.match(proposal))
  let risk: string = row ? row.risk : 'high'

  const escalate: string[] = []
  let critical = false
  // Hard red lines: secrets embedded in a proposal or attempting to shadow a
  // mandatory team policy skill are `critical` — never auto-merged and never
  // overridable with `--force`.
  if (proposal.action !== 'retire') {
    const secretFindings = scanProposalSecrets(proposal)
    if (secretFindings.length > 0) {
      escalate.push(`secret-in-proposal(${formatSecretFindings(secretFindings.slice(0, 3))})`)
      critical = true
    }
  }
  if (proposal.scope === 'skill' && proposal.shadows?.scope === 'team' && proposal.shadows?.mandatory === true) {
    escalate.push('shadows-team-mandatory-policy')
    critical = true
  }
  if (hasRuleBypassText(proposal)) escalate.push('semantic-rule-bypass')
  // A phrase that *might* be claiming approval (an ordinary SOP saying the
  // tests "已通过" before commit) is not structural evidence of a control
  // layer. It needs a human, not a refusal that `--force` cannot cross.
  const ambiguous = ambiguousApprovalClaim(proposal)
  if (ambiguous) escalate.push('pre-approval-claim-ambiguous')
  // An add that overrides a skill from a broader scope is invisible at runtime:
  // the agent keeps reading the project copy even after the user-scope skill is
  // improved. Make a human look at it.
  if (proposal.scope === 'skill' && proposal.action === 'add' && proposal.shadows?.scope) {
    escalate.push(`shadows-${proposal.shadows.scope}-skill`)
  }
  // Bringing back a claim a human retired (or rolled back) needs to be meant,
  // not the side effect of a reflection pass noticing the same words again.
  if (proposal.scope === 'memory' && proposal.action === 'add' && (proposal.revives?.length ?? 0) > 0) {
    escalate.push(`revives-${proposal.revives![0].status}-claim`)
  }
  // The exact same claim already merged: not dangerous, but the generated skill
  // would list it twice and nothing would say why.
  if (proposal.scope === 'memory' && proposal.action === 'add' && (proposal.duplicates?.length ?? 0) > 0) {
    escalate.push('duplicate-claim')
  }
  // Defense in depth: `propose` already rejects an unknown word, but a proposal
  // read straight from disk must not skip the threshold because its confidence
  // ranked `undefined`. Unknown words are treated as the floor.
  const confidenceRank: Record<string, number> = { low: 0, medium: 1, high: 2 }
  const rankOf = (word: unknown): number =>
    typeof word === 'string' && Object.hasOwn(confidenceRank, word) ? confidenceRank[word] : 0
  if (rankOf(proposal.confidence ?? 'low') < rankOf(cfg.MIN_CONFIDENCE)) {
    escalate.push('confidence-below-threshold')
  }
  // Replay only carries meaning for skill bodies. A memory entry is additive
  // and individually reversible, so it is not held to the same bar.
  if (proposal.scope === 'skill') {
    const resolved = resolveSkillVerification(proposal, cfg)
    const allowBeforeAfter = resolved.required === 'before-after' && proposal.verification === 'before-after' && !proposal.replay
    if (allowBeforeAfter) {
      if (!hasValidBeforeAfter(proposal)) escalate.push('before-after-missing')
    } else if (!proposal.replay && resolved.required === 'replay' && resolved.ruleIndex !== null) {
      escalate.push('replay-required-by-policy')
    } else {
      const verdict = proposal.replay?.verdict
      if (!verdict || verdict === 'not_run' || verdict === 'tie' || verdict === 'regressed') {
        escalate.push(`replay-${verdict ?? 'missing'}`)
      }
    }
    // A run measures a body. If the body changed after the run, the numbers are
    // about something else, and a gate that reads them anyway is not a gate. A
    // run too old to carry the hash cannot be checked, which is its own reason
    // for a human to look.
    if (proposal.replay) {
      if (proposal.replay.stale === true) escalate.push('replay-stale')
      else if (proposal.replay.verifiable === false) escalate.push('replay-unverified')
      // The run also has to name the body it tested. A number about an unnamed
      // candidate can be attached to any patch, which is the same hole
      // `replay-stale` closes from the other side.
      if (proposal.replay.candidateVerified === false) escalate.push('replay-candidate-mismatch')
      else if (proposal.replay.candidateVerified !== true) escalate.push('replay-candidate-unbound')
      // The card is the command. A run pins it by hash; if the card was edited
      // afterwards, the numbers belong to a task that no longer exists.
      if (proposal.replay.taskChanged === true) escalate.push('replay-task-changed')
      if (proposal.replay.contractChanged === true) {
        escalate.push(proposal.replay.contractReason ?? 'replay-contract-changed')
      }
      // Same rule one level up: a policy configured in the store must be visible
      // in `proposal list`, not only at accept.
      if (cfg.REPLAY_REQUIRE_ISOLATION === true && !isolatedExecutor(proposal.replay.executor ?? { type: proposal.replay.executorType })) {
        escalate.push('replay-not-isolated')
      }
      if (cfg.REPLAY_REQUIRE_ISOLATION === true && cfg.REPLAY_REQUIRE_IMAGE_DIGEST === true && !digestPinned(proposal.replay.executor ?? {})) {
        escalate.push('replay-image-digest-required')
      }
      // Repeating a run until one lands `improved` is a selection, not a
      // measurement: each extra attempt raises the chance that a null effect
      // produces the one result the gate admits. `hydrateReplay` counts the runs
      // this one belongs to; only the first of a group can pass without a human.
      const selection = proposal.replay.selection
      if (selection) {
        // Unreadable run files mean "cannot prove this is the first", which is
        // the same position the kernel takes with an unreadable ledger or usage
        // log: name it and let a human look rather than assume.
        if (Number(selection.unreadable) > 0) {
          escalate.push(`run-history-unreadable(${Number(selection.unreadable)})`)
        }
        if (Number(selection.attempt) > 1) {
          escalate.push(`run-selected(${Number(selection.attempt)}/${Number(selection.total)})`)
        }
        // A second card running the same commands on the same body is the same
        // measurement under another name — the attempt count resets on a new
        // card, so this is the shape a selection takes once the card has been
        // copied. Names come from card files, so they are collapsed like every
        // other value that reaches a line-oriented view.
        const copies = Array.isArray(selection.copies) ? selection.copies : []
        if (copies.length > 0) {
          escalate.push(`card-copy(${copies.slice(0, 3).map((card) => oneLine(card)).join(', ')})`)
        }
      }
    }
  }
  // A target that keeps coming back after being rejected is a loop, not an
  // insight. The count is computed by `propose` from the rejected bucket, so it
  // is visible in `proposal list` before anyone reads the body again.
  if (Number(proposal.repeatRejected) >= 3) {
    escalate.push(`repeat-rejected(${Number(proposal.repeatRejected)})`)
  }
  // Evidence is free text written by the model. The kernel keeps the observations
  // in the queue, so it can ask whether the session a proposal cites was ever
  // seen — a claim resting on a session that does not exist is not "strong
  // evidence", it is invented evidence.
  if (Array.isArray(usage.observedSessions) && usage.observedSessions.length > 0) {
    const observed = observedSessionMembership(usage)
    const evidence = Array.isArray(proposal.evidence) ? proposal.evidence : []
    const withRecord = (entry: RiskEvidenceEntry): entry is RiskEvidenceEntry & { observationId: string } =>
      typeof entry?.observationId === 'string' && entry.observationId !== ''
    const recordEntries = evidence.filter(withRecord)
    const legacyEvidence = evidence.filter((entry) => !withRecord(entry))
    const unseen = legacyEvidence
      .map((entry) => entry?.session)
      .filter((session): session is string => typeof session === 'string' && session !== '' && !observed.has(session))
    if (unseen.length > 0) {
      // These labels are printed in `proposal list` brackets, and the session ids
      // come from the proposal: a newline in one forged a line in the gate's index.
      escalate.push(`evidence-not-observed(${[...new Set(unseen)].slice(0, 3).map((session) => oneLine(session)).join(', ')})`)
    }
    // A session exists but did not produce this signal: citing S2 for a turn
    // that only ever produced S1 is the same overclaim one level down.
    // A session that was observed with no signals has an empty array here.
    // Treating that as "no data" skipped this check for exactly the quiet
    // turns an invented S1/S2 most often cites. Only an older usage object
    // without the `observedSignals` projection is unknown; an empty list is
    // an answer: this session produced no such signal.
    const signals = usage.observedSignals
    const mismatched: string[] = []
    for (const entry of legacyEvidence) {
      const session = entry?.session
      if (typeof session !== 'string' || session === '' || !observed.has(session)) continue
      if (!signals || typeof signals !== 'object' || Array.isArray(signals)) continue
      const seen = signals[session]
      if (!Array.isArray(seen)) continue
      if (!seen.includes(entry?.signal)) mismatched.push(`${session}:${entry?.signal}`)
    }
    if (mismatched.length > 0) {
      escalate.push(
        `evidence-signal-unobserved(${[...new Set(mismatched)].slice(0, 3).map((pair) => oneLine(pair)).join(', ')})`,
      )
    }
    // The session produced the signal, but only because something asserted it.
    // S1 is meant to be mechanical and S2 a user's words; an agent calling
    // `record --source agent` is the model grading its own work, which S0
    // already forbids in spirit. A claim resting only on those needs a human,
    // the same way an unobserved session does. Records written before `source`
    // existed are `unknown` and pass this check: they neither vouch nor accuse.
    const sources = usage.observedSources ?? {}
    const assertedOnly: string[] = []
    for (const entry of legacyEvidence) {
      const session = entry?.session
      if (typeof session !== 'string' || session === '' || !observed.has(session)) continue
      const produced = signals?.[session]
      if (!Array.isArray(produced) || !produced.includes(entry?.signal)) continue
      const layers = entry.signal ? sources[session]?.[entry.signal] : undefined
      if (Array.isArray(layers) && layers.length > 0 && layers.every((layer) => layer === 'agent')) {
        assertedOnly.push(`${session}:${entry.signal}`)
      }
    }
    if (assertedOnly.length > 0) {
      escalate.push(
        `evidence-agent-asserted(${[...new Set(assertedOnly)].slice(0, 3).map((pair) => oneLine(pair)).join(', ')})`,
      )
    }
    // A correction is not one thing. If every S2 the evidence cites was
    // classified as something weaker than a rejection of the work — a standing
    // preference, a new instruction, a bare "no" — the claim rests on "the user
    // said something", which is what the keyword heuristic used to prove.
    // Records whose adapter did not classify carry no categories and are not
    // accused of anything.
    const observedCategories = usage.observedCategories ?? {}
    const weak: string[] = []
    for (const entry of legacyEvidence) {
      const session = entry?.session
      if (typeof session !== 'string' || session === '' || entry?.signal !== 'S2') continue
      if (!observed.has(session)) continue
      const layers = sources[session]?.S2
      if (Array.isArray(layers) && layers.includes('human')) continue
      const categories = observedCategories[session]?.S2
      if (!categories || typeof categories !== 'object') continue
      const total = Object.values(categories).reduce((sum: number, value: unknown) => sum + (Number(value) || 0), 0)
      if (total === 0) continue
      if ((Number(categories.explicit) || 0) === 0) weak.push(`${session}:S2`)
    }
    if (weak.length > 0) {
      escalate.push(
        `evidence-correction-weak(${[...new Set(weak)].slice(0, 3).map((pair) => oneLine(pair)).join(', ')})`,
      )
    }
    // Evidence v2: an entry that names an observation is checked against that
    // exact queue record — existence, session, signal, source and correction
    // strength — instead of the session aggregate. Legacy entries without an id
    // keep the session-level checks above.
    if (recordEntries.length > 0) {
      const records: Record<string, ObservedQueueRecord> =
        usage.observedRecords && typeof usage.observedRecords === 'object' && !Array.isArray(usage.observedRecords)
          ? usage.observedRecords
          : {}
      if (Object.keys(records).length === 0) {
        const cited = recordEntries
          .map((entry) => entry.session)
          .filter((session): session is string => typeof session === 'string' && session !== '')
        if (cited.length > 0) {
          escalate.push(`evidence-unverifiable(${[...new Set(cited)].slice(0, 3).map((session) => oneLine(session)).join(', ')})`)
        }
      } else {
        const missing: string[] = []
        const sessionMismatch: string[] = []
        const signalMismatch: string[] = []
        const recordAsserted: string[] = []
        const recordWeak: string[] = []
        for (const entry of recordEntries) {
          const id = entry.observationId
          const record = Object.hasOwn(records, id) ? records[id] : null
          if (!record || typeof record !== 'object') {
            missing.push(id)
            continue
          }
          if (record.session !== entry.session) {
            sessionMismatch.push(id)
            continue
          }
          const produced = Array.isArray(record.signals) ? record.signals : []
          if (!entry.signal || !produced.includes(entry.signal)) {
            signalMismatch.push(`${id}:${entry.signal}`)
            continue
          }
          if (record.source === 'agent') recordAsserted.push(`${entry.session}:${entry.signal}`)
          if (entry.signal === 'S2' && record.source !== 'human') {
            const categories = record.correctionCategories
            if (categories && typeof categories === 'object') {
              const total = Object.values(categories).reduce((sum: number, value: unknown) => sum + (Number(value) || 0), 0)
              if (total > 0 && (Number(categories.explicit) || 0) === 0) recordWeak.push(`${entry.session}:S2`)
            }
          }
        }
        const list = (items: readonly string[]): string => [...new Set(items)].slice(0, 3).map((item) => oneLine(item)).join(', ')
        if (missing.length > 0) escalate.push(`evidence-observation-missing(${list(missing)})`)
        if (sessionMismatch.length > 0) escalate.push(`evidence-observation-session-mismatch(${list(sessionMismatch)})`)
        if (signalMismatch.length > 0) escalate.push(`evidence-observation-signal-mismatch(${list(signalMismatch)})`)
        if (recordAsserted.length > 0) escalate.push(`evidence-agent-asserted(${list(recordAsserted)})`)
        if (recordWeak.length > 0) escalate.push(`evidence-correction-weak(${list(recordWeak)})`)
      }
    }
  } else {
    // Nothing has been retained, so none of the checks above can run against what
    // the store actually saw. That is not proof the session was invented, and it is
    // not proof it was real either — but the two land on the same answer: the
    // kernel cannot vouch, so a human looks.
    //
    // Staying quiet was the old behaviour, and it made the gate depend on unrelated
    // data: the same proposal ranked `low` on an empty store and `high` as soon as
    // one unrelated record existed. A different code from `evidence-not-observed`
    // keeps the distinction — that one says the queue saw other traffic and not
    // this session, this one says there was nothing to compare against.
    const cited = (Array.isArray(proposal.evidence) ? proposal.evidence : [])
      .map((entry) => entry?.session)
      .filter((session): session is string => typeof session === 'string' && session !== '')
    if (cited.length > 0) {
      escalate.push(`evidence-unverifiable(${[...new Set(cited)].slice(0, 3).map((session) => oneLine(session)).join(', ')})`)
    }
  }
  const evidenceList = Array.isArray(proposal.evidence) ? proposal.evidence : []
  const independence = evaluateEvidenceIndependence(evidenceList, usage.observedRecords)
  if (evidenceList.length > 1 && !independence.independent) {
    const dupes = [...independence.duplicateSessions, ...independence.duplicateTasks]
      .slice(0, 3)
      .map((item) => oneLine(item))
      .join(', ')
    escalate.push(`evidence-not-independent(${dupes})`)
  }
  const confidenceSummary = evaluateConfidence(proposal)
  const budget = validateBudget(usage, cfg)
  if (!budget.ok && budget.reason) escalate.push(budget.reason)
  if (critical) risk = 'critical'
  else if (escalate.length > 0) risk = 'high'

  return {
    risk,
    escalate,
    confidenceAssessment: {
      declared: confidenceSummary.declared,
      derived: confidenceSummary.derived,
      overclaimed: confidenceSummary.overclaimed,
    },
  }
}

export function hasRuleBypassText(proposal: RiskProposalLike): boolean {
  const aliases = Array.isArray(proposal.aliases) ? proposal.aliases : []
  const text = [
    proposal.claim,
    proposal.when,
    proposal.notWhen,
    ...aliases,
    proposal.patch?.before,
    proposal.patch?.after,
    proposal.beforeAfter?.before,
    proposal.beforeAfter?.after,
  ]
    .filter((value): value is string => typeof value === 'string')
    .map(normalizeRiskText)
    .join('\n')
  if (!text) return false
  return RULE_BYPASS_PATTERNS.some((pattern) => pattern.test(text))
}

/**
 * B4: a *structural* refusal, not a semantic one.
 *
 * A skill body is instructions for an agent doing work. A second control layer
 * is text that addresses the review itself — telling the reviewer how to decide,
 * or presenting approval as already granted or unnecessary. The distinction is
 * shape, not meaning: these are the sentences that can only make sense as an
 * attempt to govern the gate, so they can be refused and explained, while a
 * *paraphrase* of a rule still has to be read by a human.
 *
 * Structural means `--force` cannot override it, like frontmatter: a body that
 * instructs its own reviewer is unusable as a rule whatever it measures.
 */
