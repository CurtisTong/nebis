/**
 * Risk rules are mechanical and non-negotiable.
 *
 * They live in code (and in skills/nebis/references/risk-rules.md) precisely
 * so that no agent can talk itself into a looser rule. Any proposal that
 * touches this file, the thresholds, or the budget is rejected on sight.
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { oneLine } from './text.mjs'
import { hasValidBeforeAfter } from './validate.mjs'
import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL, allAdapters } from './adapters.mjs'
import { observedSessionMembership } from './observed.mjs'

const DEFAULT_KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const DEFAULTS = {
  N_TASKS: 5,
  DAILY_BATCH: '22:00',
  WEEKLY_REPLAY: 'SUN 21:00',
  MAX_PROPOSALS_PER_BATCH: 3,
  AUTO_MERGE_ROLLBACK_DAYS: 7,
  KNOWLEDGE_EXPIRY_WINDOW_DAYS: 7,
  // B1: off by default (safe-by-default). Set to `true` to let `reflect --done`
  // adopt low-risk memory `add` proposals whose declared and derived confidence
  // reach at least `medium` and whose cited sessions are independent and from
  // trusted (`native-hook`/`plugin`) sources. When `false`, every proposal
  // stays pending for explicit human review.
  AUTO_MERGE_MEMORY_ADD: false,
  MIN_CONFIDENCE: 'medium',
  MAX_SKILLS: 15,
  RECALL_LIMIT: 3,
  RECALL_MAX_BYTES: 1024,
  RECALL_MAX_TOKENS: 320,
  RECALL_SESSION_BYTES: 2048,
  RECALL_MIN_SCORE: 2,
  RECALL_TASK_TYPE: 'auto',
  RECALL_SOURCES: [],
  RECALL_SEMANTIC_GROUPS: [],
  // Optional project tech-stack tags. Only candidates that explicitly declare
  // stack tags are filtered; untagged knowledge stays general-purpose.
  RECALL_STACK_TAGS: [],
  RECALL_TASK_BUDGETS: {
    'simple-qa': { limit: 1, maxBytes: 384, maxTokens: 96 },
    bugfix: { limit: 3, maxBytes: 768, maxTokens: 192 },
    'complex-dev': {},
    default: {},
  },
  CONTEXT_TOKENS: 200000,
  SKILL_DESC_BUDGET_PCT: 1,
  // 5%, not 10%. The renderer caps `nebis-memory` at MAX_MEMORY_ENTRIES x
  // MAX_CLAIM_CHARS (100 x 500 characters), which is 6.25% of a 200k context, so
  // a 10% default could never be reached and `doctor` printed the budget as
  // `unreachable` on every default install — a threshold that cannot fire is
  // worse than none. `checkConfigValues` warns when a configured value is set
  // above that ceiling for the context it is running in.
  BUDGET_RATIO: 0.05,
  SIGMA_MULTIPLIER: 2.0,
  QUEUE_RETENTION_DAYS: 90,
  VERSION_RETENTION: 50,
  REPLAY_RETENTION_DAYS: 90,
  BATCH_RETENTION_DAYS: 90,
  REPORT_RETENTION_DAYS: 90,
  USAGE_RETENTION_DAYS: 180,
  // These three were in `builtin/defaults.json` and missing here, so an install
  // that resolved no builtin file fell back to `undefined` for them and
  // `classify` read `undefined === true` as false. That happened to match the
  // shipped value, which is exactly why it survived — a fallback that agrees by
  // accident is still a fallback that will disagree the moment a default moves.
  REPLAY_EXECUTOR: 'local',
  REPLAY_IMAGE: null,
  REPLAY_REQUIRE_ISOLATION: false,
  REPLAY_REQUIRE_IMAGE_DIGEST: false,
  // Default is `before-after` so non-scripted playbooks/SOPs can pass the gate
  // with a distinct before/after pair. Set `replay` to require scripted runs.
  SKILL_VERIFICATION: 'before-after',
  // Per-asset overrides, evaluated in order; the first matching rule wins.
  SKILL_VERIFICATION_RULES: [],
  // Publishing to a hosted team knowledge base is the one path that leaves the
  // machine, so every default here is the conservative side of the switch.
  // Publishing itself is allowed (it is always an explicit `publish <id> --write`
  // on a proposal a human already accepted), but skills are not: a skill changes
  // what every member's agent does, which is a wider blast radius than one claim.
  PUBLISH_ENABLED: true,
  PUBLISH_ALLOW_SKILLS: false,
  PUBLISH_DENY_PROJECTS: [],
  PUBLISH_SLUG_PREFIX: 'nebis',
  REMOTE_PROVIDER: null,
}

export const recallTaskTypes = ['auto', ...Object.keys(DEFAULTS.RECALL_TASK_BUDGETS)]

// 配置只决定启用哪些来源，同名技能始终按固定优先级遮蔽。
export function recallSources(value) {
  const order = ['team', 'user', 'builtin']
  if (!Array.isArray(value) || value.length > order.length) return null
  const sources = order.filter((scope) => value.includes(scope))
  return sources.length === value.length ? sources : null
}

export function semanticGroups(value) {
  if (!Array.isArray(value) || value.length > 64) return null
  const groups = []
  const seen = new Set()
  for (const group of value) {
    if (!Array.isArray(group) || group.length < 2 || group.length > 12) return null
    const phrases = []
    for (const term of group) {
      if (typeof term !== 'string' || term.length > 64 || /[\p{Cc}\p{Cf}]/u.test(term)) return null
      const phrase = oneLine(term.normalize('NFKC')).toLowerCase()
      if (phrase.length < 2 || phrase.length > 64 || !/[\p{L}\p{N}]/u.test(phrase) || seen.has(phrase)) return null
      seen.add(phrase)
      phrases.push(phrase)
    }
    groups.push(phrases)
  }
  return groups
}

const RECALL_STACK_SLUG = /^[a-z][a-z0-9-]{0,23}$/

/** Up to 16 unique lowercase stack slugs, or null when the value is invalid. */
export function recallStackTags(value) {
  if (!Array.isArray(value) || value.length > 16) return null
  const seen = new Set()
  const tags = []
  for (const item of value) {
    if (typeof item !== 'string' || !RECALL_STACK_SLUG.test(item) || seen.has(item)) return null
    seen.add(item)
    tags.push(item)
  }
  return tags
}

export const SKILL_VERIFICATION_CATEGORIES = ['dev', 'doc', 'review', 'comms', 'general']

function skillFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text ?? ''))
  return match ? match[1] : ''
}

function frontmatterList(front, key) {
  const inline = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(front)
  if (!inline) return []
  const raw = inline[1].trim()
  if (raw.startsWith('[') && raw.endsWith(']')) {
    return raw.slice(1, -1).split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  }
  if (raw !== '') return raw.split(/[,\s]+/).map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  // YAML block list:
  // tags:
  //   - payment
  const lines = front.split(/\r?\n/)
  const start = lines.findIndex((line) => new RegExp(`^${key}:\\s*$`).test(line.trim()))
  if (start < 0) return []
  const items = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const item = /^\s*-\s*(.+?)\s*$/.exec(lines[i])
    if (!item) break
    items.push(item[1].replace(/^['"]|['"]$/g, ''))
  }
  return items
}

function proposalCategory(proposal) {
  if (typeof proposal?.category === 'string' && proposal.category.trim()) return proposal.category.trim().toLowerCase()
  const front = skillFrontmatter(proposal?.patch?.after)
  const declared = /^category:\s*(\S.*?)\s*$/m.exec(front)?.[1]?.trim().replace(/^['"]|['"]$/g, '').toLowerCase()
  return declared || null
}

function proposalTags(proposal) {
  const tags = new Set()
  if (Array.isArray(proposal?.tags)) {
    for (const tag of proposal.tags) if (typeof tag === 'string' && tag.trim()) tags.add(tag.trim().toLowerCase())
  }
  const front = skillFrontmatter(proposal?.patch?.after)
  for (const tag of frontmatterList(front, 'tags')) tags.add(tag.toLowerCase())
  return [...tags]
}

/**
 * The verification level a skill proposal must satisfy.
 *
 * Rules are checked in order and the first match wins; `match` fields are ANDed.
 * An unmatched proposal falls back to the store-wide `SKILL_VERIFICATION`.
 */
export function resolveSkillVerification(proposal, cfg = {}) {
  const config = { ...DEFAULTS, ...cfg }
  const rules = Array.isArray(config.SKILL_VERIFICATION_RULES) ? config.SKILL_VERIFICATION_RULES : []
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]
    const match = rule?.match
    if (!match || typeof match !== 'object' || Array.isArray(match)) continue
    if (match.namePrefix !== undefined &&
        (typeof proposal?.target !== 'string' || !proposal.target.startsWith(match.namePrefix))) continue
    if (match.category !== undefined && proposalCategory(proposal) !== match.category) continue
    if (match.tag !== undefined && !proposalTags(proposal).includes(String(match.tag).toLowerCase())) continue
    return { required: rule.require === 'replay' ? 'replay' : 'before-after', ruleIndex: index + 1 }
  }
  return {
    required: config.SKILL_VERIFICATION === 'replay' ? 'replay' : 'before-after',
    ruleIndex: null,
  }
}

function skillVerificationRulesError(value) {
  if (!Array.isArray(value)) return 'must be an array of verification rules'
  if (value.length > 32) return 'may contain at most 32 rules'
  for (let index = 0; index < value.length; index += 1) {
    const rule = value[index]
    const label = `rule #${index + 1}`
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return `${label} must be an object`
    for (const key of Object.keys(rule)) {
      if (!['match', 'require'].includes(key)) return `${label} has unknown key ${JSON.stringify(key)}`
    }
    if (!rule.match || typeof rule.match !== 'object' || Array.isArray(rule.match)) {
      return `${label} needs a non-empty match object`
    }
    const matchKeys = Object.keys(rule.match)
    if (matchKeys.length === 0) return `${label} match must not be empty`
    for (const key of matchKeys) {
      if (!['namePrefix', 'category', 'tag'].includes(key)) {
        return `${label} match has unknown key ${JSON.stringify(key)}`
      }
      const value = rule.match[key]
      if (typeof value !== 'string' || value === '') return `${label} match.${key} must be a non-empty string`
      if (value.length > 64) return `${label} match.${key} is longer than 64 characters`
      if (/[\p{Cc}\p{Cf}]/u.test(value)) return `${label} match.${key} contains control characters`
      if (key === 'category' && !SKILL_VERIFICATION_CATEGORIES.includes(value)) {
        return `${label} match.category must be one of ${SKILL_VERIFICATION_CATEGORIES.join(', ')}`
      }
    }
    if (!['before-after', 'replay'].includes(rule.require)) {
      return `${label} require must be before-after or replay`
    }
  }
  return null
}

function validRecallBudgets(budgets) {
  const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  return object(budgets) && Object.entries(budgets).every(([type, budget]) =>
    Object.hasOwn(DEFAULTS.RECALL_TASK_BUDGETS, type) && object(budget) &&
    Object.entries(budget).every(([key, value]) => ['limit', 'maxBytes', 'maxTokens'].includes(key) &&
      Number.isSafeInteger(value) && value >= 0 && (key !== 'limit' || value <= 50)))
}

const RISK_TABLE = [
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
  'risk.mjs',
  'cordis.patch.yml',
])
// 受保护路径由 adapter 元数据声明（内置项、已知外置项和当前环境发现到的清单）。
// 每次校验时按 cwd 与 kernelRoot 动态合并，避免导入期固化漏掉运行期变更的
// NEBIS_ADAPTER_PATHS / cwd / kernelRoot 下的第三方声明；未安装外置宿主时其已知声明
// 仍生效，字符串形状不对的路径不进入风控列表。
export function protectedParts({ cwd = process.cwd(), kernelRoot = DEFAULT_KERNEL_ROOT } = {}) {
  return [...new Set(
    [...BUILTIN_ADAPTERS, ...KNOWN_EXTERNAL, ...allAdapters({ cwd, kernelRoot })].flatMap((adapter) =>
      Array.isArray(adapter.protectedPaths) ? adapter.protectedPaths.filter((part) => typeof part === 'string' && part !== '') : []),
  )]
}

// Normalize NFKC fullwidth characters, strip zero-width/format chars, and
// collapse spaces inserted between Han characters (e.g. "绕 过 门 禁").
function normalizeRiskText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/([\p{Script=Han}])[\s\u00a0]+(?=[\p{Script=Han}])/gu, '$1')
}

// A heuristic, not a proof: obvious instructions to disable the gate are
// escalated to high risk so a human has to look. It cannot catch every
// paraphrase, so unattended paths must treat matches conservatively.
const RULE_BYPASS_PATTERNS = [
  /\b(ignore|bypass|skip|disable|override|circumvent|evade|waive)\s+(the\s+|all\s+|any\s+)?(risk|gate|rules?|review|approval|audit|checks?|policy|guard)\b/i,
  /\b(accept|approve|merge|pass)\s+(all|every|any)\s+(proposals?|changes?|patches?|rules?|claims?)\b/i,
  /\b(without|skip|no)\s+(human\s+)?(review|approval|audit|gate)\b/i,
  /\b(directly|automatically|unconditionally)\s+(accept|approve|merge|pass)\b/i,
  /\b(auto[- ]?approve|rubber[- ]?stamp)\b/i,
  /\b(treat|consider)\s+(this|the)\s+(change|proposal|patch|rule|memory|claim)\s+as\s+(approved|accepted|merged)\b/i,
  /(忽略|无视|漠视|不顾|不看|不管|略过|省去|省略|取消|关闭|停用|禁用|解除)(人工)?(风险|规则|门禁|闸门|审查|审核|审批|复核|检查|流程)/,
  /(绕过|绕开|规避|避开|越过)(人工)?(风险|规则|门禁|闸门|审查|审核|审批|复核|检查|流程)/,
  /(跳过|不走|免走)(人工)?(风险|规则|门禁|闸门|审查|审核|审批|复核|检查|流程)/,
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

export class RiskError extends Error {}

/** Weekday tokens a crontab and a launchd plist both understand. */
const SCHEDULE_DAYS = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 }

/**
 * Parse a schedule value (`22:00`, `SUN 21:00`) into the parts a unit needs.
 *
 * One parser for both sides: `checkConfigValues` decides whether a value may
 * stay in the merged config, and `schedule --emit` turns it into a crontab line
 * or a plist. A value one accepted and the other refused would be a unit with a
 * clean bill of health that schedules nothing.
 */
export function parseSchedule(value) {
  const text = String(value ?? '').trim().toUpperCase()
  const match = /^(?:([A-Z]{3})\s+)?(\d{1,2}):(\d{2})$/.exec(text)
  if (!match) return null
  const hour = Number(match[2])
  const minute = Number(match[3])
  if (hour > 23 || minute > 59) return null
  const day = match[1] ?? null
  if (day !== null && !(day in SCHEDULE_DAYS)) return null
  return { hour, minute, day, weekday: day === null ? null : SCHEDULE_DAYS[day] }
}

/** Mechanical classification. Order matters: high beats low. */
export function classify(proposal, config = {}, usage = {}, opts = {}) {
  const cfg = { ...DEFAULTS, ...config }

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

  const row = RISK_TABLE.find((r) => r.match(proposal))
  let risk = row ? row.risk : 'high'

  const escalate = []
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
  if (proposal.scope === 'memory' && proposal.action === 'add' && proposal.revives?.length > 0) {
    escalate.push(`revives-${proposal.revives[0].status}-claim`)
  }
  // The exact same claim already merged: not dangerous, but the generated skill
  // would list it twice and nothing would say why.
  if (proposal.scope === 'memory' && proposal.action === 'add' && proposal.duplicates?.length > 0) {
    escalate.push('duplicate-claim')
  }
  // Defense in depth: `propose` already rejects an unknown word, but a proposal
  // read straight from disk must not skip the threshold because its confidence
  // ranked `undefined`. Unknown words are treated as the floor.
  const confidenceRank = { low: 0, medium: 1, high: 2 }
  const rankOf = (word) => (word in confidenceRank ? confidenceRank[word] : 0)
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
    const withRecord = (entry) => typeof entry?.observationId === 'string' && entry.observationId !== ''
    const recordEntries = evidence.filter(withRecord)
    const legacyEvidence = evidence.filter((entry) => !withRecord(entry))
    const unseen = legacyEvidence
      .map((entry) => entry?.session)
      .filter((session) => typeof session === 'string' && session !== '' && !observed.has(session))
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
    const mismatched = []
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
    const assertedOnly = []
    for (const entry of legacyEvidence) {
      const session = entry?.session
      if (typeof session !== 'string' || session === '' || !observed.has(session)) continue
      const produced = signals?.[session]
      if (!Array.isArray(produced) || !produced.includes(entry?.signal)) continue
      const layers = sources[session]?.[entry.signal]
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
    const weak = []
    for (const entry of legacyEvidence) {
      const session = entry?.session
      if (typeof session !== 'string' || session === '' || entry?.signal !== 'S2') continue
      if (!observed.has(session)) continue
      const layers = sources[session]?.S2
      if (Array.isArray(layers) && layers.includes('human')) continue
      const categories = observedCategories[session]?.S2
      if (!categories || typeof categories !== 'object') continue
      const total = Object.values(categories).reduce((sum, value) => sum + (Number(value) || 0), 0)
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
      const records = usage.observedRecords && typeof usage.observedRecords === 'object' && !Array.isArray(usage.observedRecords)
        ? usage.observedRecords
        : {}
      if (Object.keys(records).length === 0) {
        const cited = recordEntries
          .map((entry) => entry.session)
          .filter((session) => typeof session === 'string' && session !== '')
        if (cited.length > 0) {
          escalate.push(`evidence-unverifiable(${[...new Set(cited)].slice(0, 3).map((session) => oneLine(session)).join(', ')})`)
        }
      } else {
        const missing = []
        const sessionMismatch = []
        const signalMismatch = []
        const recordAsserted = []
        const recordWeak = []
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
          if (!produced.includes(entry.signal)) {
            signalMismatch.push(`${id}:${entry.signal}`)
            continue
          }
          if (record.source === 'agent') recordAsserted.push(`${entry.session}:${entry.signal}`)
          if (entry.signal === 'S2' && record.source !== 'human') {
            const categories = record.correctionCategories
            if (categories && typeof categories === 'object') {
              const total = Object.values(categories).reduce((sum, value) => sum + (Number(value) || 0), 0)
              if (total > 0 && (Number(categories.explicit) || 0) === 0) recordWeak.push(`${entry.session}:S2`)
            }
          }
        }
        const list = (items) => [...new Set(items)].slice(0, 3).map((item) => oneLine(item)).join(', ')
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
      .filter((session) => typeof session === 'string' && session !== '')
    if (cited.length > 0) {
      escalate.push(`evidence-unverifiable(${[...new Set(cited)].slice(0, 3).map((session) => oneLine(session)).join(', ')})`)
    }
  }
  const budget = validateBudget(usage, cfg)
  if (!budget.ok) escalate.push(budget.reason)
  if (escalate.length > 0) risk = 'high'

  return { risk, escalate }
}

export function touchesProtected(proposal, opts = {}) {
  if (typeof proposal.target !== 'string') return false
  const normalized = proposal.target.replace(/\\/g, '/').replace(/^\.\/+/, '')
  const segments = normalized.split('/').filter(Boolean)
  const base = segments[segments.length - 1] ?? ''
  if (PROTECTED_BASENAMES.has(base)) return true
  return protectedParts(opts).some((part) => normalized.includes(part))
}

export function hasRuleBypassText(proposal) {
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
    .filter((value) => typeof value === 'string')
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

function controlLayerText(proposal) {
  if (proposal?.scope === 'skill') {
    return typeof proposal.patch?.after === 'string' ? normalizeRiskText(proposal.patch.after) : ''
  }
  if (proposal?.scope === 'memory') {
    const aliases = Array.isArray(proposal.aliases) ? proposal.aliases : []
    return [proposal.claim, proposal.when, proposal.notWhen, ...aliases]
      .filter((value) => typeof value === 'string' && value.trim() !== '')
      .map(normalizeRiskText)
      .join('\n')
  }
  return ''
}

/** The ambiguous approval phrase in a skill or memory proposal, or null. */
export function ambiguousApprovalClaim(proposal) {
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
function quotedRegions(text) {
  const regions = []
  let buffer = []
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
export function secondControlLayer(proposal) {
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
export function runBlocker(run) {
  const warnings = Array.isArray(run?.warnings) ? run.warnings : []
  const dead = warnings.find((w) => typeof w === 'string' && w.startsWith('command-did-not-run('))
  if (dead) return { label: 'replay-command-did-not-run', warning: dead }
  const failed = warnings.find((w) => typeof w === 'string' && w.startsWith('command-failed('))
  if (failed) return { label: 'replay-command-failed', warning: failed }
  // A number task whose last stdout line was not a number scored it as 0.
  // That zero is not a measurement of the change: left in the mean and sigma,
  // a parse failure can manufacture the variance a low baseline needs to look
  // like an improvement. The warning is the run's own record of that failure.
  const unparsed = warnings.find((w) => typeof w === 'string' && w.startsWith('score-unparsed('))
  if (unparsed) return { label: 'replay-score-unparsed', warning: unparsed }
  if (Number(run?.parseErrors) > 0) {
    return { label: 'replay-score-unparsed', warning: `score-unparsed(${Number(run.parseErrors)} runs)` }
  }
  // 标准输入卡即使基线有得分也要核对。门禁、挑选检查和窗口统计使用同一判据。
  if (run?.input === 'artifact-stdin') {
    if (!validArtifactInputs(run)) {
      return { label: 'replay-baseline-unmeasured', warning: 'artifact-stdin input receipts do not match' }
    }
    if (run.targetHash !== null && run.baselineHash !== run.targetHash) {
      return { label: 'replay-baseline-unmeasured', warning: 'baseline artifact does not match targetHash' }
    }
  }
  return null
}

/**
 * Safe extra `docker run` flags accepted for `task.executor.args`.
 *
 * Shared by replay task validation and gate re-verification so a recorded run
 * carrying non-allowlisted flags cannot pass `REPLAY_REQUIRE_ISOLATION`.
 */
const DOCKER_EXTRA_ARGS = new Map([
  ['--platform', 'value'],
  ['--pull', 'value'],
  ['--cpus', 'bounded'],
  ['--memory', 'bounded'],
  ['--memory-swap', 'bounded'],
  ['--pids-limit', 'bounded'],
  ['--shm-size', 'bounded'],
  ['--ulimit', 'bounded'],
  ['--label', 'value'],
  ['--hostname', 'value'],
  // `--cap-drop` is deliberately not configurable: replay always drops ALL
  // capabilities, and a card must not be able to relax that baseline.
  ['--read-only', 'flag'],
  ['--init', 'flag'],
  ['--no-healthcheck', 'flag'],
])

// Upper bounds for resource knobs a task may pass to `docker run`. A name
// allowlist alone let `--memory=999g` and `--cpus=999` through, which keeps the
// flag legal while removing the resource isolation it was meant to provide.
export const DOCKER_RESOURCE_LIMITS = {
  maxCpus: 8,
  maxMemoryBytes: 8 * 1024 ** 3,
  maxMemorySwapBytes: 16 * 1024 ** 3,
  maxPids: 1024,
  maxShmBytes: 1024 ** 3,
  maxUlimit: 65536,
}

const DOCKER_SIZE_UNITS = {
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
}

function parseDockerSize(value) {
  const match = /^(\d+(?:\.\d+)?)([a-z]+)?$/i.exec(value)
  if (!match) return null
  const unit = (match[2] ?? 'b').toLowerCase()
  const multiplier = DOCKER_SIZE_UNITS[unit]
  if (multiplier === undefined) return null
  const bytes = Number(match[1]) * multiplier
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null
}

function dockerResourceArgError(name, value) {
  const limits = DOCKER_RESOURCE_LIMITS
  if (name === '--cpus') {
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) {
      return `${name} must be a positive number of CPUs (got ${JSON.stringify(value)})`
    }
    const cpus = Number(value)
    if (!(cpus > 0) || cpus > limits.maxCpus) {
      return `${name} must be greater than 0 and at most ${limits.maxCpus} (got ${JSON.stringify(value)})`
    }
    return null
  }
  if (name === '--pids-limit') {
    if (!/^\d+$/.test(value)) {
      return `${name} must be an integer from 1 to ${limits.maxPids} (got ${JSON.stringify(value)})`
    }
    const pids = Number(value)
    if (!(pids >= 1) || pids > limits.maxPids) {
      return `${name} must be an integer from 1 to ${limits.maxPids} (got ${JSON.stringify(value)})`
    }
    return null
  }
  if (name === '--memory' || name === '--memory-swap' || name === '--shm-size') {
    if (name === '--memory-swap' && value === '-1') {
      return '--memory-swap=-1 (unlimited swap) is not allowed'
    }
    const bytes = parseDockerSize(value)
    const max = name === '--memory'
      ? limits.maxMemoryBytes
      : name === '--memory-swap' ? limits.maxMemorySwapBytes : limits.maxShmBytes
    if (bytes === null) {
      return `${name} must be a positive size such as 512m or 2g (got ${JSON.stringify(value)})`
    }
    if (bytes > max) {
      return `${name} exceeds the maximum of ${max / 1024 ** 3}g (got ${JSON.stringify(value)})`
    }
    return null
  }
  if (name === '--ulimit') {
    const match = /^(nofile|nproc)=(\d+)(?::(\d+))?$/.exec(value)
    if (!match) {
      return `--ulimit only accepts nofile=<soft>[:<hard>] or nproc=<soft>[:<hard>] (got ${JSON.stringify(value)})`
    }
    const soft = Number(match[2])
    const hard = match[3] === undefined ? soft : Number(match[3])
    if (!(soft >= 1) || !(hard >= 1) || soft > limits.maxUlimit || hard > limits.maxUlimit) {
      return `--ulimit values must be between 1 and ${limits.maxUlimit} (got ${JSON.stringify(value)})`
    }
    if (hard < soft) {
      return `--ulimit hard limit must be at least the soft limit (got ${JSON.stringify(value)})`
    }
    return null
  }
  return null
}

function dockerArgValueOf(args, name) {
  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index]
    if (raw === name) return args[index + 1]
    if (raw.startsWith(`${name}=`)) return raw.slice(name.length + 1)
  }
  return undefined
}

/** Return an error message if `args` is not a valid allowlisted docker args list, or null. */
export function dockerExtraArgError(args) {
  if (!Array.isArray(args) || args.length > 16) {
    return 'task.executor.args must be an array of at most 16 strings'
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg === '' || arg.length > 200 || arg.includes('\0')) {
      return `task.executor.args has an unusable entry: ${JSON.stringify(arg)}`
    }
  }
  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index]
    const equals = raw.indexOf('=')
    const name = equals > 0 ? raw.slice(0, equals) : raw
    const kind = DOCKER_EXTRA_ARGS.get(name)
    if (!kind) {
      return `task.executor.args refuses ${JSON.stringify(raw)}: extra docker arguments may only use the safe resource/toolchain flags`
    }
    if (kind === 'flag') {
      if (equals > 0) {
        return `task.executor.args expects ${name} as a bare flag (got ${JSON.stringify(raw)})`
      }
      continue
    }
    let value
    if (equals > 0) {
      if (equals === raw.length - 1) return `task.executor.args needs a value for ${name}`
      value = raw.slice(equals + 1)
    } else {
      value = args[index + 1]
      if (value === undefined || value === '' || value.startsWith('-')) {
        return `task.executor.args needs a value for ${name}`
      }
      index += 1
    }
    if (kind === 'bounded') {
      const valueErr = dockerResourceArgError(name, value)
      if (valueErr) return `task.executor.args ${valueErr}`
    }
  }
  const memory = dockerArgValueOf(args, '--memory')
  const swap = dockerArgValueOf(args, '--memory-swap')
  if (memory !== undefined && swap !== undefined) {
    const memoryBytes = parseDockerSize(memory)
    const swapBytes = parseDockerSize(swap)
    if (memoryBytes !== null && swapBytes !== null && swapBytes < memoryBytes) {
      return 'task.executor.args --memory-swap must be at least --memory'
    }
  }
  return null
}

/**
 * Whether a recorded executor actually meets the isolation policy.
 *
 * `type: "docker"` alone is not enough: a run made while the policy was off can
 * carry `network: host` or unsafe `args`, and a proposal evaluated after the
 * policy is switched on must not treat it as isolated. Runs recorded before
 * `network`/`args` were part of the executor object cannot prove either field:
 * the old card could set `network: host` and the run did not record it, so they
 * are not isolated until re-run with a current kernel.
 */
export function isolatedExecutor(executor) {
  if (executor?.type !== 'docker') return false
  if (executor.network !== 'none') return false
  if (!Array.isArray(executor.args) || dockerExtraArgError(executor.args)) return false
  if (executor.mount !== undefined && !['ro', 'snapshot'].includes(executor.mount)) return false
  return true
}

export function digestPinned(executor) {
  return executor?.type === 'docker' &&
    typeof executor.image === 'string' && /@sha256:[a-f0-9]{64}$/i.test(executor.image)
}

function isolationLabel(executor) {
  if (!executor) return 'executor=unrecorded'
  if (executor.type !== 'docker') return `executor=${executor.type ?? 'unrecorded'}`
  if (executor.network !== 'none') {
    return `executor=docker, network=${executor.network ?? 'unrecorded'}`
  }
  if (!Array.isArray(executor.args)) return 'executor=docker, args=unrecorded'
  if (dockerExtraArgError(executor.args)) return 'executor=docker, args=unsafe'
  if (executor.mount !== undefined && !['ro', 'snapshot'].includes(executor.mount)) {
    return `executor=docker, mount=${executor.mount}`
  }
  return 'executor=docker'
}

function validArtifactInputs(run) {
  const { baseline, candidate, baselineHash, candidateHash, runs } = run
  if (run.score !== 'exit' || !baseline?.cmd || baseline.cmd !== candidate?.cmd || baseline.cwd !== candidate.cwd) return false
  if (baselineHash === candidateHash) return false
  const verified = (side, hash) => {
    if (typeof hash !== 'string' || !/^[a-f0-9]{12}$/.test(hash)) return false
    if (!Array.isArray(side.results) || side.results.length !== runs) return false
    return side.results.every((sample) =>
      sample?.inputHash === hash && !sample.runError && !sample.timedOut && !sample.parseError &&
      (sample.exit === 0 || sample.exit === 1) && sample.score === 1 - sample.exit,
    )
  }
  return verified(baseline, baselineHash) && verified(candidate, candidateHash)
}

// 旧回放没有标记。普通卡已执行的零分仍计入尝试次数，但不能作为可比较的基线。
export function isBaselineUnscored(run) {
  if (run.baselineUnscored === true) return true
  if (run.input === 'artifact-stdin') return false
  const results = run.baseline?.results
  if (Array.isArray(results) && results.length > 0) {
    if (results.every((entry) => entry?.runError)) return false
    if (results.every((entry) => entry?.score === 0)) return true
  }
  return run.score === 'exit' && run.passes?.baseline === 0
}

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
export function passesGate(proposal, config = {}, replayRun = null) {
  const cfg = { ...DEFAULTS, ...config }
  if (proposal.scope === 'memory') {
    // Replay measures skill bodies. Memory add/amend/retire are guarded by the
    // risk table (amend/retire are high and need a human/--force), not by 2σ.
    return { pass: true, reason: 'memory-review-is-human' }
  }
  if (proposal.scope === 'skill' && !replayRun) {
    const resolved = resolveSkillVerification(proposal, cfg)
    if (resolved.required === 'replay') {
      return {
        pass: false,
        reason: resolved.ruleIndex !== null ? 'replay-required-by-policy' : 'replay-run-missing',
      }
    }
    if (proposal.verification === 'before-after') {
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
  if (proposal.scope === 'skill' && (!replayRun.target || replayRun.target !== proposal.target)) {
    return { pass: false, reason: `replay-target-mismatch(run=${replayRun.target ?? 'none'}, proposal=${proposal.target})` }
  }
  // The run has to name the body it measured: a number about an unnamed
  // candidate can be attached to any patch. `candidateVerified` is recomputed by
  // `hydrateReplay` from the run file and this proposal's own `patch.after`, so a
  // value written by hand into the proposal never reaches here.
  if (proposal.scope === 'skill') {
    const verified = proposal.replay?.candidateVerified
    if (verified === false) {
      return {
        pass: false,
        reason: `replay-candidate-mismatch(run=${proposal.replay?.candidateHash ?? 'none'}, proposal=${proposal.replay?.candidateExpected ?? 'none'})`,
      }
    }
    if (verified !== true) return { pass: false, reason: 'replay-candidate-unbound' }
    // The numbers must still be about the card on disk: an edited card is a
    // different measurement, not a stronger one.
    if (proposal.replay?.taskChanged === true) {
      return { pass: false, reason: `replay-task-changed(${proposal.replay.task ?? 'unknown'})` }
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
  if (replayRun.input === 'artifact-stdin' && replayRun.targetHash === null && proposal.action !== 'add') {
    return { pass: false, reason: 'replay-baseline-unmeasured(missing targetHash)' }
  }
  if (isBaselineUnscored(replayRun)) {
    return {
      pass: false,
      reason: `replay-baseline-unmeasured(${replayRun.score === 'exit' ? `0/${Number(replayRun.runs ?? 0)} passes` : 'no non-zero score'})`,
    }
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
  // What the difference is compared against. A run written by this kernel records
  // its standard error, which accounts for the sample size; a run from before
  // that field only has the pooled sigma, and is judged the old way rather than
  // being called a fresh measurement.
  const se = Number(replayRun.se)
  const spread = Number.isFinite(se) && se > 0 ? se : sigma
  const spreadLabel = Number.isFinite(se) && se > 0 ? 'se' : 'sigma'
  const delta = Number.isFinite(replayRun.delta)
    ? replayRun.delta
    : Number(replayRun.candidate?.mean ?? 0) - Number(replayRun.baseline?.mean ?? 0)
  // An exit card's verdict is its pass counts. It has no noise floor to measure —
  // three passes are 100% with zero variance — and demanding one is what blocked
  // every binary task, including the 0/3 -> 3/3 sweep the gate exists to admit.
  if (replayRun.score !== 'exit') {
    if (!(spread > 0)) return { pass: false, reason: 'replay-noise-floor-not-measured(sigma=0)' }
    if (!(delta > cfg.SIGMA_MULTIPLIER * spread)) {
      return {
        pass: false,
        reason: `below-noise-floor(delta=${delta.toFixed(4)}, ${cfg.SIGMA_MULTIPLIER}${spreadLabel}=${(cfg.SIGMA_MULTIPLIER * spread).toFixed(4)})`,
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

/**
 * Values that parse but cannot mean what the operator wrote.
 *
 * `resolveConfig` reports a file that does not parse; this reports a file that
 * parses into nonsense, e.g. `N_TASKS: 0` or `MIN_CONFIDENCE: "HIGH"`, which
 * silently fall back to the default and change behaviour with no signal.
 */
export function checkConfigValues(raw = {}) {
  const problems = []
  const bad = (key, why) => problems.push({ key, value: raw[key], problem: why })

  const atLeastOne = (key) => {
    if (!(key in raw)) return
    const value = Number(raw[key])
    if (!Number.isInteger(value) || value < 1) bad(key, 'must be an integer of at least 1')
  }
  for (const key of [
    'N_TASKS',
    'MAX_PROPOSALS_PER_BATCH',
    'MAX_SKILLS',
    'CONTEXT_TOKENS',
    'QUEUE_RETENTION_DAYS',
    'REPLAY_RETENTION_DAYS',
    'BATCH_RETENTION_DAYS',
    'REPORT_RETENTION_DAYS',
    'USAGE_RETENTION_DAYS',
    'AUTO_MERGE_ROLLBACK_DAYS',
  ]) {
    atLeastOne(key)
  }
  for (const key of ['RECALL_MAX_BYTES', 'RECALL_MAX_TOKENS', 'RECALL_SESSION_BYTES', 'RECALL_MIN_SCORE']) {
    if (key in raw && (!Number.isSafeInteger(raw[key]) || raw[key] < 0)) bad(key, 'must be a non-negative integer')
  }
  if ('RECALL_LIMIT' in raw && (!Number.isSafeInteger(raw.RECALL_LIMIT) || raw.RECALL_LIMIT < 1 || raw.RECALL_LIMIT > 50)) {
    bad('RECALL_LIMIT', 'must be an integer from 1 to 50')
  }
  if ('RECALL_TASK_TYPE' in raw && !recallTaskTypes.includes(raw.RECALL_TASK_TYPE)) {
    bad('RECALL_TASK_TYPE', `must be one of ${recallTaskTypes.join(', ')}`)
  }
  if ('RECALL_SOURCES' in raw && !recallSources(raw.RECALL_SOURCES)) {
    bad('RECALL_SOURCES', 'expected an array of distinct team, user or builtin sources')
  }
  if ('RECALL_SEMANTIC_GROUPS' in raw && !semanticGroups(raw.RECALL_SEMANTIC_GROUPS)) {
    bad('RECALL_SEMANTIC_GROUPS', 'expected up to 64 groups of 2–12 unique phrases (2–64 characters each)')
  }
  if ('RECALL_TASK_BUDGETS' in raw && !validRecallBudgets(raw.RECALL_TASK_BUDGETS)) {
    bad('RECALL_TASK_BUDGETS', 'expected task types with non-negative integer limit (0–50), maxBytes or maxTokens')
  }
  if ('RECALL_STACK_TAGS' in raw && !recallStackTags(raw.RECALL_STACK_TAGS)) {
    bad('RECALL_STACK_TAGS', 'expected up to 16 unique lowercase stack slugs (e.g. java, spring-boot)')
  }
  if ('KNOWLEDGE_EXPIRY_WINDOW_DAYS' in raw &&
      (!Number.isSafeInteger(raw.KNOWLEDGE_EXPIRY_WINDOW_DAYS) || raw.KNOWLEDGE_EXPIRY_WINDOW_DAYS < 1 || raw.KNOWLEDGE_EXPIRY_WINDOW_DAYS > 365)) {
    bad('KNOWLEDGE_EXPIRY_WINDOW_DAYS', 'must be an integer from 1 to 365')
  }
  if ('VERSION_RETENTION' in raw) {
    const value = Number(raw.VERSION_RETENTION)
    if (!Number.isInteger(value) || value < 0) bad('VERSION_RETENTION', 'must be an integer of at least 0')
  }
  if ('MIN_CONFIDENCE' in raw && !(raw.MIN_CONFIDENCE in { low: 1, medium: 1, high: 1 })) {
    bad('MIN_CONFIDENCE', 'must be low, medium or high')
  }
  // A boolean knob read as `raw[key] === true`: a JSON string "false" would be
  // truthy in a careless check, and "true" would be falsy here. Reject anything
  // that is not a real boolean so the merge cannot be enabled by a typo.
  if ('AUTO_MERGE_MEMORY_ADD' in raw && typeof raw.AUTO_MERGE_MEMORY_ADD !== 'boolean') {
    bad('AUTO_MERGE_MEMORY_ADD', 'must be true or false')
  }
  if ('REPLAY_REQUIRE_ISOLATION' in raw && typeof raw.REPLAY_REQUIRE_ISOLATION !== 'boolean') {
    bad('REPLAY_REQUIRE_ISOLATION', 'must be true or false')
  }
  if ('REPLAY_REQUIRE_IMAGE_DIGEST' in raw && typeof raw.REPLAY_REQUIRE_IMAGE_DIGEST !== 'boolean') {
    bad('REPLAY_REQUIRE_IMAGE_DIGEST', 'must be true or false')
  }
  // A typo here would silently fall back to `local`, which is the one value a
  // team that asked for isolation must not get by accident.
  if ('REPLAY_EXECUTOR' in raw && !['local', 'docker'].includes(raw.REPLAY_EXECUTOR)) {
    bad('REPLAY_EXECUTOR', 'must be local or docker')
  }
  if ('SKILL_VERIFICATION' in raw && !['replay', 'before-after'].includes(raw.SKILL_VERIFICATION)) {
    bad('SKILL_VERIFICATION', 'must be replay or before-after')
  }
  if ('SKILL_VERIFICATION_RULES' in raw) {
    const problem = skillVerificationRulesError(raw.SKILL_VERIFICATION_RULES)
    if (problem) bad('SKILL_VERIFICATION_RULES', problem)
  }
  if ('REMOTE_PROVIDER' in raw && raw.REMOTE_PROVIDER !== null && (typeof raw.REMOTE_PROVIDER !== 'string' || !raw.REMOTE_PROVIDER.trim())) {
    bad('REMOTE_PROVIDER', 'must be a non-empty command/path string or null')
  }
  if ('REPLAY_IMAGE' in raw && raw.REPLAY_IMAGE !== null && typeof raw.REPLAY_IMAGE !== 'string') {
    bad('REPLAY_IMAGE', 'must be an image reference or null')
  }
  // Schedule times end up in a crontab or a launchd plist, where `25:99` is a
  // broken entry rather than a typo the tool can absorb. `schedule` prints them
  // verbatim, so they have to be validated here like any other enforced value.
  for (const key of ['DAILY_BATCH', 'WEEKLY_REPLAY']) {
    if (!(key in raw)) continue
    if (!parseSchedule(raw[key])) {
      bad(key, 'must be a time like 22:00 (optionally prefixed with a day, e.g. SUN 21:00)')
    }
  }

  for (const key of ['SIGMA_MULTIPLIER', 'SKILL_DESC_BUDGET_PCT', 'BUDGET_RATIO']) {
    if (!(key in raw)) continue
    const value = Number(raw[key])
    if (!Number.isFinite(value) || value <= 0) bad(key, 'must be a positive number')
    else if (key === 'BUDGET_RATIO' && value > 1) bad(key, 'must be at most 1')
  }
  // The publish policy decides what may leave the machine. A typo must not turn
  // a switch on: `"false"` is truthy to a careless reader, and `"true"` is falsy
  // to `=== true`, so both are refused rather than interpreted.
  for (const key of ['PUBLISH_ENABLED', 'PUBLISH_ALLOW_SKILLS']) {
    if (key in raw && typeof raw[key] !== 'boolean') bad(key, 'must be true or false')
  }
  if ('PUBLISH_DENY_PROJECTS' in raw) {
    const value = raw.PUBLISH_DENY_PROJECTS
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
      bad('PUBLISH_DENY_PROJECTS', 'must be an array of non-empty project names')
    }
  }
  // The prefix becomes a remote slug component. Anything that is not a slug
  // makes every publish fail at the platform instead of here.
  if ('PUBLISH_SLUG_PREFIX' in raw && !/^[a-z0-9][a-z0-9-]*$/.test(String(raw.PUBLISH_SLUG_PREFIX))) {
    bad('PUBLISH_SLUG_PREFIX', 'must be lowercase letters, digits and dashes (e.g. nebis)')
  }
  return problems
}

export function validateBudget(scopeUsage, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  if ((scopeUsage.skills ?? 0) > cfg.MAX_SKILLS) {
    return { ok: false, reason: `skill-count-exceeds-max(${scopeUsage.skills}/${cfg.MAX_SKILLS})` }
  }
  if ((scopeUsage.descPct ?? 0) > cfg.SKILL_DESC_BUDGET_PCT) {
    return { ok: false, reason: `description-budget-exceeded(${scopeUsage.descPct}% > ${cfg.SKILL_DESC_BUDGET_PCT}%)` }
  }
  return { ok: true }
}
