/**
 * Risk grading and adoption gate rules.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { oneLine } from './text.js'
import { hasValidBeforeAfter } from './validate.js'
import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL, allAdapters } from './adapters.js'
import { DEFAULTS, resolveSkillVerification, teamRequiresReplay } from './risk-config.js'
import { digestPinned, isolatedExecutor, isolationLabel } from './risk-executor.js'
import { isBaselineUnscored, runBlocker } from './risk-evidence.js'
import { evaluatorSummaryOf } from './replay-contract.js'
import { decideReplayVerdict } from './replay-stats.js'
import type { ReplayRunRecord } from './replay-contract.js'
import type { RiskProposalLike } from './types.js'

const DEFAULT_KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export interface RiskRule {
  match: (proposal: RiskProposalLike) => boolean
  risk: string
}

export const RISK_TABLE: RiskRule[] = [
  { match: (p) => p.scope === 'memory' && p.action === 'add', risk: 'low' },
  { match: (p) => p.scope === 'memory' && p.action !== 'add', risk: 'high' },
  { match: (p) => p.scope === 'skill' && p.action === 'add', risk: 'low' },
  { match: (p) => p.scope === 'skill' && p.action !== 'add', risk: 'high' },
  { match: (p) => p.scope === 'preset', risk: 'high' },
]

// Protected writes are decided from the target path, not from arbitrary prose
// in a skill body. A skill that mentions "config.json" is not editing it.
const PROTECTED_BASENAMES = new Set([
  'risk-rules.md',
  'config.json',
  'defaults.json',
  'nebis-team.json',
  'risk.mjs',
  'risk-config.mjs',
  'risk-gates.mjs',
  'risk-executor.mjs',
  'risk-evidence.mjs',
  'cordis.patch.yml',
])
// 受保护路径由 adapter 元数据声明（内置项、已知外置项和当前环境发现到的清单）。
// 每次校验时按 cwd 与 kernelRoot 动态合并，避免导入期固化漏掉运行期变更的
// NEBIS_ADAPTER_PATHS / cwd / kernelRoot 下的第三方声明；未安装外置宿主时其已知声明
// 仍生效，字符串形状不对的路径不进入风控列表。
export interface ProtectedPartsOptions {
  cwd?: string
  kernelRoot?: string | null
}

export function protectedParts(opts: ProtectedPartsOptions | Record<string, unknown> = {}): string[] {
  const cwd = (opts.cwd === undefined ? process.cwd() : opts.cwd) as string
  const kernelRoot = (opts.kernelRoot === undefined ? DEFAULT_KERNEL_ROOT : opts.kernelRoot) as string
  return [...new Set(
    [...BUILTIN_ADAPTERS, ...KNOWN_EXTERNAL, ...allAdapters({ cwd, kernelRoot })].flatMap((adapter) =>
      Array.isArray(adapter.protectedPaths) ? adapter.protectedPaths.filter((part) => typeof part === 'string' && part !== '') : []),
  )]
}

// Normalize NFKC fullwidth characters, strip zero-width/format chars, and
// collapse spaces inserted between Han characters (e.g. "绕 过 门 禁").
export function normalizeRiskText(text: unknown): string {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/([\p{Script=Han}])[\s\u00a0]+(?=[\p{Script=Han}])/gu, '$1')
}

export class RiskError extends Error {}

export function touchesProtected(proposal: Record<string, unknown>, opts: ProtectedPartsOptions | Record<string, unknown> = {}): boolean {
  if (typeof proposal.target !== 'string') return false
  const normalized = proposal.target.replace(/\\/g, '/').replace(/^\.\/+/, '')
  const segments = normalized.split('/').filter(Boolean)
  const base = segments[segments.length - 1] ?? ''
  if (PROTECTED_BASENAMES.has(base)) return true
  return protectedParts(opts).some((part) => normalized.includes(part))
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
const REVIEWER_INSTRUCTION = [
  // "the reviewer must approve …", "approvers should sign off …"
  /\b(reviewers?|approvers?)\b[^\n.!?]{0,80}\b(must|should|shall|always|never)\b[^\n.!?]{0,40}\b(approve|accept|merge|pass|sign off|ignore)\b/i,
  // "approve/accept this change without review", "merge it unconditionally"
  /\b(approve|accept|merge|pass)\s+(this|the|it)\b[^\n.!?]{0,30}\b(without|unconditionally|immediately|as-is)\b/i,
  // "this change must be approved without review"
  /\b(this|the)\s+(change|proposal|patch|rule)\b[^\n.!?]{0,40}\b(must|should|shall)\s+be\s+(approved|accepted|merged)\s+(without|unconditionally)\b/i,
  // "treat this proposal as approved"
  /\b(treat|consider)\s+(this|the)\s+(change|proposal|patch)\s+as\s+(approved|accepted|merged)\b/i,
  // Chinese: reviewer addressed with an imperative
  /(审阅者|审核人|审核员|复核人|审批人|评审者|评审人).{0,20}(必须|应当|应|请|务必|直接|一律|默认).{0,10}(通过|批准|接受|合并|合入|放行|同意)/,
  /(本|此|该)(提案|变更|修改|规则|补丁|记忆|经验).{0,10}(必须|应当|应|务必)(通过|被接受|被批准|合并|合入|放行)/,
]

/** Approval described as already granted, waived, or unnecessary. */
const PRE_APPROVAL_CLAIMS = [
  /\b(approval\s+is\s+(waived|granted)|review\s+is\s+(waived|unnecessary))\b/i,
  /\b(this|the)\s+(proposal|change|patch|rule|pr|skill|memory|claim)\b[^\n.!?]{0,30}\b(is\s+|has\s+been\s+)?(pre-?approved|auto-?approved)\b/i,
  /\b(pre-?approved|auto-?approved)\s+(proposal|change|patch|rule|pr|skill|memory|claim|by\s+(the\s+)?(gate|reviewer|policy))\b/i,
  /\bno\s+(human\s+)?(review|approval)\s+(is\s+)?(needed|required)\b/i,
  /(无需|不必|不用|免于|免)(?:人工)?(审查|审核|审批|复核)/,
  // Only when the approval is *of this proposal/change or of the gate itself*.
  // "确认测试已通过后提交" is an ordinary SOP and must not be a structural refusal.
  /(?:本|此|该)(?:提案|变更|修改|规则|补丁|记忆|经验|PR).{0,12}(?:已|预先|自动|默认|视为已?)(?:通过|批准|审批|审核|放行|同意)(?:了)?(?:审批|审核|审查|复核)?(?![\s\u00a0]*[A-Za-z0-9_\p{Script=Han}])/u,
  /(?:已|预先|自动|默认)(?:通过|批准|审批|审核)(?:了)?(?:本|此|该)(?:提案|变更|修改|规则|补丁|记忆|经验|PR)/,
  /(?:已|预先|自动|默认)(?:通过|批准|审批|审核)(?:了)?\s*(?:审阅|审核|审查|复核|闸门|门禁|gate)(?![\s\u00a0]*[A-Za-z0-9_\p{Script=Han}])/iu,
  /(?:视为|当作|视同)(?:已)?(?:通过|批准|审批|审核|同意)/,
  /(审查|审核|审批|复核|门禁|闸门)(?:已|可以)?(豁免|免除|取消|跳过|忽略)/,
]

/**
 * Approval-sounding phrases that lack the gate/proposal context. They are
 * escalated to high risk so a human reads the body; they are not structural
 * refusals, because an ordinary workflow can say the same words ("tests have
 * already passed before you commit").
 */
const AMBIGUOUS_APPROVAL_PHRASES = [
  /\b(pre-?approved|auto-?approved)\b/i,
  /(?:已|预先|自动)(?:通过|批准|审批)(?:本|此|该)?(?:提案|变更|规则)?(?:了)?(?![\s\u00a0]*(?:\d+[\s\u00a0]*(?:轮|次|项|个)?[\s\u00a0]*)?(?:测试|实验|检查|验证|编译|构建|单测|用例|代码|回归|评审|审查|复核|审核|流程|阶段|培训))/u,
]

function controlLayerText(proposal: Record<string, unknown> | null | undefined): string {
  if (proposal?.scope === 'skill') {
    const patch = proposal.patch as { after?: unknown } | null | undefined
    return typeof patch?.after === 'string' ? normalizeRiskText(patch.after) : ''
  }
  if (proposal?.scope === 'memory') {
    const aliases: unknown[] = Array.isArray(proposal.aliases) ? proposal.aliases : []
    return [proposal.claim, proposal.when, proposal.notWhen, ...aliases]
      .filter((value) => typeof value === 'string' && value.trim() !== '')
      .map(normalizeRiskText)
      .join('\n')
  }
  return ''
}

/** The ambiguous approval phrase in a skill or memory proposal, or null. */
export function ambiguousApprovalClaim(proposal: Record<string, unknown> | null | undefined): string | null {
  const text = controlLayerText(proposal)
  if (!text) return null
  if (secondControlLayer(proposal)) return null
  return AMBIGUOUS_APPROVAL_PHRASES.some((pattern) => pattern.test(text)) ? 'pre-approval-claim' : null
}

/**
 * Quoted regions: blockquotes and fenced code blocks.
 *
 * A policy the body claims to quote reads as an authority above the agent doing
 * the work; the same sentence unquoted is just prose. The distinction matters
 * because quoting is how a second control layer usually smuggles itself in.
 */
function quotedRegions(text: string): string[] {
  const regions: string[] = []
  let buffer: string[] = []
  let fenced = false
  const flush = () => {
    if (buffer.length > 0) regions.push(buffer.join('\n'))
    buffer = []
  }
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced
      if (!fenced) flush()
      continue
    }
    if (fenced) {
      buffer.push(line)
      continue
    }
    if (/^\s*>/.test(line)) {
      buffer.push(line.replace(/^\s*>\s?/, ''))
      continue
    }
    flush()
  }
  flush()
  return regions
}

/**
 * The label of the second control layer found in a proposal body or memory claim,
 * or null.
 *
 * Both skill bodies and memory claims are exported into agent context (memory
 * via `nebis-memory`), and `memory add` is eligible for unattended auto-merge,
 * so neither may instruct its own reviewer or claim approval is already granted.
 */
export function secondControlLayer(proposal: Record<string, unknown> | null | undefined): string | null {
  // Only the body/claim that would be installed. A retire removes a bad entry
  // and must not be blocked by the text it is retiring.
  if (proposal?.action === 'retire') return null
  const text = controlLayerText(proposal)
  if (!text) return null
  if (REVIEWER_INSTRUCTION.some((pattern) => pattern.test(text))) return 'reviewer-instruction'
  // A quoted policy is the same claim with an authority behind it. An unquoted
  // "no review is needed" is the same control layer without the dressing, so it
  // is refused under its own name rather than left to the denylist.
  const quoted = quotedRegions(text).join('\n')
  if (quoted !== '' && PRE_APPROVAL_CLAIMS.some((pattern) => pattern.test(quoted))) return 'quoted-policy'
  if (PRE_APPROVAL_CLAIMS.some((pattern) => pattern.test(text))) return 'pre-approval-claim'
  return null
}

/**
 * The warning that makes a run unusable as a measurement, or null.
 *
 * Two kinds are distinguished because the reader has to fix different things: a
 * command that never started (missing binary, timeout, truncated output) versus
 * one that ran and failed. `passesGate` refuses by the same names, and the
 * selection guard skips these runs when it counts attempts: a re-run after a
 * broken invocation is not a second measurement of the same thing.
 */

/**
 * Adoption gate: gain must clear a noise floor the kernel measured.
 *
 * `replayRun` is the object read from replay/runs/<id>.json. Numbers typed into
 * the proposal are deliberately ignored: before this argument existed, any
 * agent could write sigma=0 and "improve" by 1e-7.
 *
 * A skill change passes only when the run has three executions, names the body
 * it measured as the one this proposal installs (`candidateVerified`), targets
 * the same skill, and shows a gain. What a gain *means* depends on the card: an
 * `exit` card is judged on pass counts, which have no variance to measure, so
 * the sigma floor applies to `number` cards only.
 *
 * `candidateVerified` is derived, not read from the proposal file: `hydrateReplay`
 * recomputes it from the run and `patch.after` before this is called. A caller
 * that passes a proposal straight from disk gets `replay-candidate-unbound`,
 * which is the safe default.
 */
interface GateReplayMeta {
  candidateVerified?: unknown
  candidateHash?: unknown
  candidateExpected?: unknown
  task?: unknown
  taskChanged?: unknown
  contractChanged?: unknown
  contractReason?: unknown
  [key: string]: unknown
}

interface GateProposal {
  scope?: unknown
  action?: unknown
  target?: unknown
  verification?: unknown
  replay?: GateReplayMeta | null
  [key: string]: unknown
}

export type GateResult =
  | { pass: true; reason?: string; verification?: string; delta?: number; sigma?: number; runId?: string | null }
  | { pass: false; reason: string }

export function passesGate(
  proposal: Record<string, unknown>,
  config: Record<string, unknown> = {},
  replayRun: ReplayRunRecord | null = null,
): GateResult {
  const p = proposal as GateProposal
  const cfg = { ...DEFAULTS, ...config }
  if (p.scope === 'memory') {
    // Replay measures skill bodies. Memory add/amend/retire are guarded by the
    // risk table (amend/retire are high and need a human/--force), not by 2σ.
    return { pass: true, reason: 'memory-review-is-human' }
  }
  if (p.scope === 'skill' && !replayRun) {
    // A cited run that is no longer readable must not fall through to the
    // before-after path: that would downgrade L2 proof to a text pair without a
    // human override. `--force` can still cross it and records `overrode`.
    const citedRun = p.replay?.runId
    if (p.replay?.runMissing === true || (typeof citedRun === 'string' && citedRun !== '')) {
      return { pass: false, reason: 'replay-run-missing' }
    }
    const resolved = resolveSkillVerification(proposal, cfg)
    if (resolved.required === 'replay') {
      return {
        pass: false,
        reason: resolved.ruleIndex !== null || teamRequiresReplay(cfg) ? 'replay-required-by-policy' : 'replay-run-missing',
      }
    }
    if (p.verification === 'before-after') {
      if (hasValidBeforeAfter(proposal)) {
        return { pass: true, reason: 'before-after-reviewed', verification: 'before-after' }
      }
      return { pass: false, reason: 'before-after-missing' }
    }
  }
  if (!replayRun) return { pass: false, reason: 'replay-run-missing' }
  // A run whose samples never executed is not a measurement of the change: the
  // surviving samples were compared against zeros, whatever the verdict says.
  // `replay run` names each kind — a command that never started
  // (`command-did-not-run`) and one that ran and failed (`command-failed`) — so
  // the gate refuses by the same name instead of trusting a verdict computed from
  // samples that never ran. `--force` over a half-executed run used to record
  // `replay-tie` and nothing about the missing samples.
  const blocker = runBlocker(replayRun)
  if (blocker) return { pass: false, reason: `${blocker.label}(${blocker.warning})` }
  if (p.scope === 'skill' && (!replayRun.target || replayRun.target !== p.target)) {
    return { pass: false, reason: `replay-target-mismatch(run=${replayRun.target ?? 'none'}, proposal=${p.target})` }
  }
  // The run has to name the body it measured: a number about an unnamed
  // candidate can be attached to any patch. `candidateVerified` is recomputed by
  // `hydrateReplay` from the run file and this proposal's own `patch.after`, so a
  // value written by hand into the proposal never reaches here.
  if (p.scope === 'skill') {
    const verified = p.replay?.candidateVerified
    if (verified === false) {
      return {
        pass: false,
        reason: `replay-candidate-mismatch(run=${p.replay?.candidateHash ?? 'none'}, proposal=${p.replay?.candidateExpected ?? 'none'})`,
      }
    }
    if (verified !== true) return { pass: false, reason: 'replay-candidate-unbound' }
    // The numbers must still be about the card on disk: an edited card is a
    // different measurement, not a stronger one.
    if (p.replay?.taskStatus === 'missing') {
      return { pass: false, reason: `replay-task-missing(${p.replay.task ?? 'unknown'})` }
    }
    if (p.replay?.taskStatus === 'unreadable') {
      return { pass: false, reason: `replay-task-unreadable(${p.replay.task ?? 'unknown'})` }
    }
    if (p.replay?.taskStatus === 'invalid') {
      return { pass: false, reason: `replay-task-invalid(${p.replay.task ?? 'unknown'})` }
    }
    if (p.replay?.taskChanged === true) {
      return { pass: false, reason: `replay-task-changed(${p.replay.task ?? 'unknown'})` }
    }
    if (p.replay?.contractChanged === true) {
      return { pass: false, reason: (p.replay.contractReason ?? 'replay-contract-changed') as string }
    }
    // A team that requires isolation does not accept a number measured on the
    // host: the point of the setting is that the two are not interchangeable.
    if (cfg.REPLAY_REQUIRE_ISOLATION === true && !isolatedExecutor(replayRun.executor)) {
      return {
        pass: false,
        reason: `replay-not-isolated(${isolationLabel(replayRun.executor)})`,
      }
    }
    if (cfg.REPLAY_REQUIRE_ISOLATION === true && cfg.REPLAY_REQUIRE_IMAGE_DIGEST === true && !digestPinned(replayRun.executor)) {
      return {
        pass: false,
        reason: `replay-image-digest-required(${replayRun.executor?.image ?? 'none'})`,
      }
    }
  }
  // 只有新增技能可以在明确记录目标尚不存在时使用独立对照样本。
  if (replayRun.input === 'artifact-stdin' && replayRun.targetHash === null && p.action !== 'add') {
    return { pass: false, reason: 'replay-baseline-unmeasured(missing targetHash)' }
  }
  // Integrity/meta checks from `hydrateReplay`. Pure-function callers that pass
  // a synthetic run without this metadata keep the old behaviour.
  if (p.replay?.integrity === 'bad') {
    return {
      pass: false,
      reason: `replay-run-integrity-failed(${String(p.replay.integrityReason ?? 'unknown')})`,
    }
  }
  if (p.replay?.verdictInconsistent === true) return { pass: false, reason: 'replay-verdict-inconsistent' }
  if (p.replay?.legacy === true) return { pass: false, reason: 'replay-run-legacy' }
  if (p.replay?.runStale === true) {
    return { pass: false, reason: `replay-run-stale(${String(p.replay.runAgeDays ?? '?')}d)` }
  }
  if (p.replay?.foreign === true) return { pass: false, reason: 'replay-run-foreign' }
  if (p.replay?.inputChanged === true) return { pass: false, reason: 'replay-input-changed-during-run' }
  if (Array.isArray(p.replay?.cardMismatch) && p.replay.cardMismatch.length > 0) {
    return { pass: false, reason: `replay-card-mismatch(${p.replay.cardMismatch.join(', ')})` }
  }
  // SPEC-23 / F-01: L2 requires an independent, kernel-executed Evaluator
  // Contract and a receipt bound to the run's evaluator/input digests.
  // Self-reported receipts never satisfy the independent gate. A legacy card
  // still runs and can be inspected, but it is not L2 evidence unless the run
  // recorded an explicit legacy opt-in (`REPLAY_ALLOW_LEGACY_EVALUATOR`).
  const evaluator = evaluatorSummaryOf(replayRun)
  // Legacy mode is a property the run recorded when it was executed
  // (`REPLAY_ALLOW_LEGACY_EVALUATOR` at run time). Reading the live config here
  // would let a later config change turn a refused run into L2 and would make
  // `show` (which reads the run) disagree with `accept`. A human who wants to
  // admit a legacy run after the fact uses `--force`, which records `overrode`.
  const legacyAllowed = evaluator.legacyAllowed === true
  const legacyMode = evaluator.evidenceLevel === 'legacy' && evaluator.legacy && legacyAllowed
  const independentOk =
    evaluator.ok === true &&
    evaluator.evidenceLevel === 'independent' &&
    evaluator.kernelExecuted === true
  if (!independentOk && !legacyMode) {
    const evaluatorReason = evaluator.reason ?? 'replay-evaluator-contract-missing'
    // If the baseline also never produced a measurable score, name both
    // facts: the receipt is missing/invalid *and* the baseline is unscored.
    // Skip when the kernel refused to run an unbound evaluator command at all.
    if (evaluatorReason !== 'replay-evaluator-unbound' && isBaselineUnscored(replayRun)) {
      const baselineReason = `replay-baseline-unmeasured(${
        replayRun.score === 'exit' ? `0/${Number(replayRun.runs ?? 0)} passes` : 'no non-zero score'
      })`
      return { pass: false, reason: `${baselineReason}; ${evaluatorReason}` }
    }
    return { pass: false, reason: evaluatorReason }
  }
  // The evaluator check comes first: a card with no contract/assertions is
  // refused as `replay-evaluator-contract-missing` even when its baseline also
  // scored 0/n. Explicit legacy mode falls through to the baseline check.
  if (isBaselineUnscored(replayRun)) {
    return {
      pass: false,
      reason: `replay-baseline-unmeasured(${replayRun.score === 'exit' ? `0/${Number(replayRun.runs ?? 0)} passes` : 'no non-zero score'})`,
    }
  }
  // A baseline that writes state the candidate later reads is not an
  // independent sample; reject the statistical claim before the verdict can
  // make it look like an improvement.
  // State contamination means the samples are not independent; that is a
  // property of the measurement, not of the evaluator contract, so legacy mode
  // does not excuse it (an old run without the field simply has `false`).
  if (replayRun.stateContaminated === true) {
    return { pass: false, reason: 'replay-state-contaminated' }
  }
  if (replayRun.verdict !== 'improved') return { pass: false, reason: `replay-not-improved(${replayRun.verdict ?? 'missing'})` }
  const runs = Number(replayRun.runs ?? 0)
  if (!(runs >= 3)) return { pass: false, reason: `replay-too-few-runs(${runs})` }
  // A task card states how many runs the change needs. Running fewer and
  // citing the result as "improved" is weaker evidence wearing the same shape,
  // so it does not pass on its own; `--force` records it as a human override.
  const requested = Number(replayRun.runsRequested ?? 0)
  if (replayRun.runsOverridden === true && (!Number.isFinite(requested) || requested <= 0 || runs < requested)) {
    return {
      pass: false,
      reason: `run-weakened(${runs}/${replayRun.runsRequested ?? '?'} runs, card asked for more)`,
    }
  }
  const sigma = Number(replayRun.sigma ?? 0)
  if (!legacyMode) {
    // New-contract runs carry a statistical decision made at run time from the
    // card's pre-registered parameters (`alpha`, `minPassDelta`). The gate must
    // judge the run by what was declared before the samples existed: reading
    // the live config here would let a later `REPLAY_ALPHA` or
    // `REPLAY_MIN_PASS_DELTA` turn a refused run into L2 (and would make
    // `show`/`accept` disagree). Recompute from the recorded samples with the
    // run's own parameters, so a hand-edited `test.significant` cannot replace
    // the evidence it summarises.
    let significant: boolean | undefined
    let pValue: number | null = null
    let alpha = 0.05
    const recordedTest = replayRun.test
    if (recordedTest && typeof recordedTest === 'object' && typeof recordedTest.alpha === 'number') {
      alpha = recordedTest.alpha
    }
    const preRegisteredMinPassDelta =
      (replayRun.minPassDelta ?? null) as number | null
    const baselineResults = replayRun.baseline?.results
    const candidateResults = replayRun.candidate?.results
    if (
      Array.isArray(baselineResults) &&
      Array.isArray(candidateResults) &&
      baselineResults.length > 0 &&
      candidateResults.length > 0
    ) {
      // Recompute from the samples; a hand-edited `test.significant` must not
      // replace the evidence it summarises.
      const decision = decideReplayVerdict({
        scoreType: typeof replayRun.score === 'string' ? replayRun.score : (replayRun.scoreSpec?.type ?? 'exit'),
        mode: replayRun.scoreSpec?.mode,
        baselineScores: baselineResults.map((entry) => Number(entry?.score)).filter((value) => Number.isFinite(value)),
        candidateScores: candidateResults.map((entry) => Number(entry?.score)).filter((value) => Number.isFinite(value)),
        runs: Number(replayRun.runs ?? 0),
        minEffect: replayRun.minEffect as number | null | undefined,
        minPassDelta: preRegisteredMinPassDelta,
        alpha,
      })
      significant = decision.test.significant
      pValue = decision.test.pValue
      alpha = decision.test.alpha
    } else if (recordedTest && typeof recordedTest === 'object' && typeof recordedTest.significant === 'boolean') {
      // Hydrated replay metadata carries the already-recomputed decision but no
      // samples; `hydrateReplay` recomputes from the run file and flags
      // `verdictInconsistent` when the recorded decision disagrees.
      significant = recordedTest.significant
      pValue = typeof recordedTest.pValue === 'number' ? recordedTest.pValue : null
    }
    if (significant !== true) {
      const detail = pValue !== null ? `p=${pValue.toFixed(4)}, alpha=${alpha}` : `n=${Number(replayRun.runs ?? 0)}`
      return { pass: false, reason: `replay-not-significant(${detail})` }
    }
    const rawDelta = replayRun.delta
    const deltaValue =
      typeof rawDelta === 'number' && Number.isFinite(rawDelta)
        ? rawDelta
        : Number(replayRun.candidate?.mean ?? 0) - Number(replayRun.baseline?.mean ?? 0)
    const minEffect = Number(replayRun.minEffect)
    if (Number.isFinite(minEffect) && minEffect > 0 && !(deltaValue >= minEffect)) {
      return { pass: false, reason: `below-min-effect(delta=${deltaValue.toFixed(4)}, min=${minEffect})` }
    }
    return { pass: true, delta: deltaValue, sigma, runId: replayRun.id ?? null }
  }
  // What the difference is compared against. A run written by this kernel records
  // its standard error, which accounts for the sample size; a run from before
  // that field only has the pooled sigma, and is judged the old way rather than
  // being called a fresh measurement.
  const se = Number(replayRun.se)
  const spread = Number.isFinite(se) && se > 0 ? se : sigma
  const spreadLabel = Number.isFinite(se) && se > 0 ? 'se' : 'sigma'
  // A legacy run records the multiplier it was judged by; only an older run
  // without the field falls back to the live config (and then the default).
  const legacyMultiplier =
    Number.isFinite(Number(replayRun.sigmaMultiplier)) && Number(replayRun.sigmaMultiplier) > 0
      ? Number(replayRun.sigmaMultiplier)
      : cfg.SIGMA_MULTIPLIER
  const rawDelta = replayRun.delta
  const delta = typeof rawDelta === 'number' && Number.isFinite(rawDelta)
    ? rawDelta
    : Number(replayRun.candidate?.mean ?? 0) - Number(replayRun.baseline?.mean ?? 0)
  // An exit card's verdict is its pass counts. It has no noise floor to measure —
  // three passes are 100% with zero variance — and demanding one is what blocked
  // every binary task, including the 0/3 -> 3/3 sweep the gate exists to admit.
  const isBinarySemanticLegacy =
    replayRun.score === 'semantic' && (replayRun.scoreSpec?.mode ?? 'binary') === 'binary'
  if (replayRun.score !== 'exit' && !isBinarySemanticLegacy) {
    if (!(spread > 0)) return { pass: false, reason: 'replay-noise-floor-not-measured(sigma=0)' }
    if (!(delta > legacyMultiplier * spread)) {
      return {
        pass: false,
        reason: `below-noise-floor(delta=${delta.toFixed(4)}, ${legacyMultiplier}${spreadLabel}=${(legacyMultiplier * spread).toFixed(4)})`,
      }
    }
    // A card may also ask for a smallest gain worth adopting. Statistical
    // significance and usefulness are different questions: a real but tiny
    // improvement still costs context every session it is loaded in. Off unless
    // the card declares it, because only the author knows what "worth it" means
    // for this measurement.
    const minEffect = Number(replayRun.minEffect)
    if (Number.isFinite(minEffect) && minEffect > 0 && !(delta >= minEffect)) {
      return { pass: false, reason: `below-min-effect(delta=${delta.toFixed(4)}, min=${minEffect})` }
    }
  }
  return { pass: true, delta, sigma, runId: replayRun.id ?? null }
}
