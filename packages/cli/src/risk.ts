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
import { matchingSnapshotEntry, resolveEvidenceEntry } from './evidence-chain.js'
import type { EvidenceEntryLike, EvidenceUsageLike } from './evidence-chain.js'
import { DEFAULTS, resolveSkillVerification, teamRequiresReplay, validateBudget } from './risk-config.js'
import { digestPinned, isolatedExecutor } from './risk-executor.js'
import { RISK_TABLE, RiskError, ambiguousApprovalClaim, normalizeRiskText, secondControlLayer, touchesProtected } from './risk-gates.js'
import { evaluatorSummaryOf } from './replay-contract.js'
import { formatSecretFindings, scanProposalSecrets } from './secrets.js'
import type {
  ObservedQueueRecord,
  RiskEvidenceEntry,
  RiskProposalLike,
  RiskReplayMeta,
  RiskReplaySelection,
  RiskUsageContext,
} from './types.js'

export type {
  ObservedQueueRecord,
  RiskEvidenceEntry,
  RiskProposalLike,
  RiskReplayMeta,
  RiskReplaySelection,
  RiskUsageContext,
} from './types.js'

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

export interface RiskClassification {
  risk: string
  escalate: string[]
  confidenceAssessment: {
    declared: string | null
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
  if (proposal.scope === 'memory' && proposal.action === 'add' &&
      Array.isArray(proposal.nearDuplicates) && proposal.nearDuplicates.length > 0) {
    escalate.push('near-duplicate-claim')
  }
  // A reflection that copies raw signal refs into the claim ("shell(exit 1) ·
  // shell(exit 1)") records an observation, not a reusable lesson. Keep the
  // feedback loop from minting those as low-risk memory entries.
  if (proposal.scope === 'memory' && proposal.action !== 'retire' && signalDumpClaim(proposal.claim)) {
    escalate.push('signal-dump-claim')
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
    if (proposal.replay?.runMissing === true) {
      // The proposal cites a run that is no longer readable. That is not the
      // same as "no run was cited": a before-after fallback would silently
      // downgrade the proof and let the change through without `--force`.
      escalate.push('replay-run-missing')
    } else if (allowBeforeAfter) {
      if (!hasValidBeforeAfter(proposal)) escalate.push('before-after-missing')
    } else if (!proposal.replay && resolved.required === 'replay' && (resolved.ruleIndex !== null || teamRequiresReplay(cfg))) {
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
      if (proposal.replay.runMissing === true) {
        // Already named above; none of the run-derived checks have data to read.
      } else {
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
      if (proposal.replay.taskStatus === 'missing') escalate.push('replay-task-missing')
      if (proposal.replay.taskStatus === 'unreadable') escalate.push('replay-task-unreadable')
      if (proposal.replay.taskStatus === 'invalid') escalate.push('replay-task-invalid')
      if (proposal.replay.contractChanged === true) {
        escalate.push(proposal.replay.contractReason ?? 'replay-contract-changed')
      }
      // A baseline that never scored is not a measurement of the change; keep
      // that refusal visible even when the run file also fails integrity (the
      // old run may have been edited while migrating it).
      if (
        (proposal.replay.integrity === 'bad' || proposal.replay.legacy === true) &&
        proposal.replay.input !== 'artifact-stdin' &&
        (proposal.replay.baselineUnscored === true ||
          (proposal.replay.score === 'exit' && proposal.replay.passes?.baseline === 0))
      ) {
        escalate.push(
          proposal.replay.score === 'exit'
            ? `replay-baseline-unmeasured(${Number(proposal.replay.passes?.baseline ?? 0)}/${Number(proposal.replay.runs ?? 0)} passes)`
            : 'replay-baseline-unmeasured(no non-zero score)',
        )
      }
      if (proposal.replay.integrity === 'bad') {
        escalate.push(`replay-run-integrity-failed(${String(proposal.replay.integrityReason ?? 'unknown')})`)
      }
      if (proposal.replay.verdictInconsistent === true) escalate.push('replay-verdict-inconsistent')
      if (proposal.replay.legacy === true) escalate.push('replay-run-legacy')
      if (proposal.replay.runStale === true) escalate.push(`replay-run-stale(${String(proposal.replay.runAgeDays ?? '?')}d)`)
      if (proposal.replay.foreign === true) escalate.push('replay-run-foreign')
      if (proposal.replay.inputChanged === true) escalate.push('replay-input-changed-during-run')
      if (Array.isArray(proposal.replay.cardMismatch) && proposal.replay.cardMismatch.length > 0) {
        escalate.push(`replay-card-mismatch(${proposal.replay.cardMismatch.join(', ')})`)
      }
      // SPEC-23 / F-01: an independent kernel-executed Evaluator Contract +
      // receipt is what separates a measurement from self-reported receipts or
      // two commands whose exit codes differ. Legacy cards stay visible (high
      // risk) unless the run recorded an explicit legacy opt-in.
      const evaluator = evaluatorSummaryOf(proposal.replay)
      // Only the run's recorded opt-in counts; a later config change cannot
      // relax an already-recorded decision (`--force` records `overrode`).
      const legacyAllowed = evaluator.legacyAllowed === true
      const legacyMode = evaluator.evidenceLevel === 'legacy' && evaluator.legacy && legacyAllowed
      const independentOk =
        evaluator.ok === true &&
        evaluator.evidenceLevel === 'independent' &&
        evaluator.kernelExecuted === true
      if (!independentOk && !legacyMode) {
        escalate.push(evaluator.reason ?? 'replay-evaluator-contract-missing')
      }
      if (proposal.replay.stateContaminated === true) {
        escalate.push('replay-state-contaminated')
      }
      if (!legacyMode && proposal.replay.test && typeof proposal.replay.test === 'object' && proposal.replay.test.significant === false) {
        const pValue = proposal.replay.test.pValue
        const alpha = typeof proposal.replay.test.alpha === 'number' ? proposal.replay.test.alpha : 0.05
        escalate.push(
          `replay-not-significant(${typeof pValue === 'number' ? `p=${pValue.toFixed(4)}, alpha=${alpha}` : 'not-significant'})`,
        )
      }
      if (typeof proposal.replay.minEffect === 'number' && proposal.replay.minEffect > 0) {
        const delta = Number(proposal.replay.delta ?? 0)
        if (!(delta >= proposal.replay.minEffect)) {
          escalate.push(`below-min-effect(delta=${delta.toFixed(4)}, min=${proposal.replay.minEffect})`)
        }
      }
      // Legacy mode keeps the old 2-SE rule; classify must name that refusal
      // too, using the multiplier the run recorded (older runs fall back to cfg).
      if (legacyMode && typeof proposal.replay.score === 'string') {
        const score = proposal.replay.score
        const binary =
          score === 'exit' ||
          (score === 'semantic' && (proposal.replay.scoreSpec?.mode ?? 'binary') === 'binary')
        if (!binary) {
          const se = Number(proposal.replay.se)
          const spread = Number.isFinite(se) && se > 0 ? se : Number(proposal.replay.sigma ?? 0)
          const delta = Number(proposal.replay.delta ?? 0)
          const multiplier =
            Number.isFinite(Number(proposal.replay.sigmaMultiplier)) && Number(proposal.replay.sigmaMultiplier) > 0
              ? Number(proposal.replay.sigmaMultiplier)
              : Number(cfg.SIGMA_MULTIPLIER ?? 2)
          if (!(spread > 0)) escalate.push('replay-noise-floor-not-measured(sigma=0)')
          else if (!(delta > multiplier * spread)) {
            escalate.push(`below-noise-floor(delta=${delta.toFixed(4)}, ${multiplier}se=${(multiplier * spread).toFixed(4)})`)
          }
        }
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
        if (Number(selection.unplaced) > 0) {
          escalate.push(`run-history-unplaced(${Number(selection.unplaced)})`)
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
  const evidenceUsage = usage as EvidenceUsageLike
  const retainedEvidence =
    (Array.isArray(usage.observedSessions) && usage.observedSessions.length > 0) ||
    (evidenceUsage.observedRecordIndex !== undefined && Object.keys(evidenceUsage.observedRecordIndex).length > 0) ||
    (evidenceUsage.observedRecords !== undefined && Object.keys(evidenceUsage.observedRecords).length > 0)
  if (retainedEvidence) {
    const evidence = (Array.isArray(proposal.evidence) ? proposal.evidence : []) as EvidenceEntryLike[]
    const cwd = typeof opts.cwd === 'string' ? opts.cwd : undefined
    // `storeScope` is the store the proposal lives in (`project`/`user`); the
    // proposal's own `scope` is the kind of change (`skill`/`memory`). Passing
    // the latter here made every project-store row look foreign.
    // The caller's actual store scope wins over the proposal's own field (which
    // a hand-written `propose --file` payload can set); both gate and preview
    // use this same precedence.
    const storeScope =
      typeof opts.storeScope === 'string'
        ? opts.storeScope
        : typeof proposal.storeScope === 'string'
          ? proposal.storeScope
          : null
    const list = (items: readonly string[]): string => [...new Set(items)].slice(0, 3).map((item) => oneLine(item)).join(', ')
    const missing: string[] = []
    const ambiguous: string[] = []
    const projectMismatch: string[] = []
    const sessionMismatch: string[] = []
    const signalMismatch: string[] = []
    const sourceMismatch: string[] = []
    const digestMismatch: string[] = []
    const authInvalid: string[] = []
    const authUnsigned: string[] = []
    const authUnverifiable: string[] = []
    const legacyUnseen: string[] = []
    const legacySignalUnobserved: string[] = []
    const legacyProjectMismatch: string[] = []
    const legacySourceMismatch: string[] = []
    const recordAsserted: string[] = []
    const recordWeak: string[] = []
    const legacyAsserted: string[] = []
    const legacyWeak: string[] = []
    for (let index = 0; index < evidence.length; index += 1) {
      const entry = evidence[index]
      const hasId = typeof entry?.observationId === 'string' && entry.observationId !== ''
      const frozen = matchingSnapshotEntry(proposal as unknown as Record<string, unknown>, entry, index)
      const expectedRecordDigest =
        frozen?.resolved === true && typeof frozen.recordDigest === 'string' ? frozen.recordDigest : null
      // One resolver for the gate, the preview and the auto-merge path. It
      // namespaces ids by store, rejects duplicate ids as ambiguous, binds
      // user-store rows to the project they were recorded in, and re-verifies
      // live recordDigest against the frozen snapshot (EVD-01).
      const resolution = resolveEvidenceEntry(entry, evidenceUsage, {
        proposalScope: storeScope,
        cwd,
        expectedRecordDigest,
      })
      if (!resolution.resolved) {
        if (resolution.ambiguous) ambiguous.push(resolution.observationId ?? 'unknown')
        else if (resolution.reason === 'auth-invalid') {
          authInvalid.push(resolution.observationId ?? 'unknown')
        } else if (resolution.reason === 'auth-unsigned') {
          authUnsigned.push(resolution.observationId ?? 'unknown')
        } else if (resolution.reason === 'auth-unverifiable') {
          authUnverifiable.push(resolution.observationId ?? 'unknown')
        } else if (resolution.reason === 'record-digest-mismatch') {
          digestMismatch.push(resolution.observationId ?? 'unknown')
        } else if (resolution.reason === 'project-mismatch') {
          if (hasId) projectMismatch.push(resolution.observationId ?? 'unknown')
          else legacyProjectMismatch.push(resolution.session ?? 'unknown')
        } else if (resolution.reason === 'session-mismatch') sessionMismatch.push(resolution.observationId ?? 'unknown')
        else if (resolution.reason === 'signal-mismatch') signalMismatch.push(`${resolution.observationId}:${resolution.signal}`)
        else if (resolution.reason === 'source-mismatch') {
          if (hasId) sourceMismatch.push(resolution.observationId ?? 'unknown')
          else legacySourceMismatch.push(`${resolution.session}:${resolution.signal}`)
        } else if (resolution.reason === 'not-observed') legacyUnseen.push(resolution.session ?? 'unknown')
        else if (resolution.reason === 'signal-unobserved') legacySignalUnobserved.push(`${resolution.session}:${resolution.signal}`)
        else if (hasId) missing.push(resolution.observationId ?? 'unknown')
        else legacyUnseen.push(resolution.session ?? 'unknown')
        continue
      }
      const layers = Object.keys(resolution.layers)
      if (hasId) {
        const record = resolution.record
        if (record?.source === 'agent') recordAsserted.push(`${entry.session}:${entry.signal}`)
        if (entry.signal === 'S2' && record?.source !== 'human') {
          const categories = record?.correctionCategories
          if (categories && typeof categories === 'object') {
            const total = Object.values(categories).reduce((sum: number, value: unknown) => sum + (Number(value) || 0), 0)
            if (total > 0 && (Number(categories.explicit) || 0) === 0) recordWeak.push(`${entry.session}:S2`)
          }
        }
      } else {
        // The session produced the signal, but only because something asserted
        // it. Records written before `source` existed are `unknown` and pass.
        if (layers.length > 0 && layers.every((layer) => layer === 'agent')) {
          legacyAsserted.push(`${entry.session}:${entry.signal}`)
        }
        if (entry.signal === 'S2' && !layers.includes('human')) {
          const categories = usage.observedCategories?.[entry.session as string]?.S2
          if (categories && typeof categories === 'object') {
            const total = Object.values(categories).reduce((sum: number, value: unknown) => sum + (Number(value) || 0), 0)
            if (total > 0 && (Number(categories.explicit) || 0) === 0) legacyWeak.push(`${entry.session}:S2`)
          }
        }
      }
    }
    if (ambiguous.length > 0) escalate.push(`evidence-observation-ambiguous(${list(ambiguous)})`)
    if (authInvalid.length > 0) escalate.push(`evidence-auth-invalid(${list(authInvalid)})`)
    if (authUnsigned.length > 0) escalate.push(`evidence-auth-unsigned(${list(authUnsigned)})`)
    if (authUnverifiable.length > 0) escalate.push(`evidence-auth-unverifiable(${list(authUnverifiable)})`)
    if (digestMismatch.length > 0) escalate.push(`evidence-record-digest-mismatch(${list(digestMismatch)})`)
    if (projectMismatch.length > 0) escalate.push(`evidence-project-mismatch(${list(projectMismatch)})`)
    if (legacyProjectMismatch.length > 0) escalate.push(`evidence-project-mismatch(${list(legacyProjectMismatch)})`)
    if (missing.length > 0) escalate.push(`evidence-observation-missing(${list(missing)})`)
    if (sessionMismatch.length > 0) escalate.push(`evidence-observation-session-mismatch(${list(sessionMismatch)})`)
    if (signalMismatch.length > 0) escalate.push(`evidence-observation-signal-mismatch(${list(signalMismatch)})`)
    if (sourceMismatch.length > 0 || legacySourceMismatch.length > 0) {
      escalate.push(`evidence-observation-source-mismatch(${list([...sourceMismatch, ...legacySourceMismatch])})`)
    }
    if (legacyUnseen.length > 0) escalate.push(`evidence-not-observed(${list(legacyUnseen)})`)
    if (legacySignalUnobserved.length > 0) escalate.push(`evidence-signal-unobserved(${list(legacySignalUnobserved)})`)
    if (recordAsserted.length > 0 || legacyAsserted.length > 0) {
      escalate.push(`evidence-agent-asserted(${list([...recordAsserted, ...legacyAsserted])})`)
    }
    if (recordWeak.length > 0 || legacyWeak.length > 0) {
      escalate.push(`evidence-correction-weak(${list([...recordWeak, ...legacyWeak])})`)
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

/** True when a memory claim is only raw signal refs joined together. */
export function signalDumpClaim(claim: unknown): boolean {
  if (typeof claim !== 'string') return false
  const parts = claim.trim().split(/\s*[·•|;,，；、]\s*/).filter(Boolean)
  if (!parts.length || !parts.some((part) => /\([^()]+\)/.test(part))) return false
  if (parts.length === 1) return /^[A-Za-z0-9_.:-]+\([^()]+\)$/.test(parts[0])
  return parts.every((part) => /^[A-Za-z0-9_.:-]+(?:\([^()]+\))?$/.test(part))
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
