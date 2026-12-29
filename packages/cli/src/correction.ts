/**
 * Pure correction-detection primitives.
 *
 * Shared by the hook translator and offline evaluation benchmarks. This is a
 * leaf module: only the dependency-free limits leaf is imported; no
 * filesystem, store, model, or network dependencies.
 */

import { MAX_CORRECTION_CHARS } from './limits.js'

// 识别和分类共用规则，避免命中后被归为普通否定。
const EXPLICIT_CORRECTION = /不对(?!称)|不是这样|不是这个|(?<!不)错了|又错|重做|重新来|重新做|还是不行|\bwrong\b|\bredo\b|\bthat'?s not\b|\bnot what\b/i
const CHINESE_PREFERENCE = /^以后(?!\s*再(?:说|讲|看|聊|讨论))|(?:以后|往后)[^。\n]{0,12}都|以后(?:不要|别)|不要再|从现在开始|记住[，,]|下次.{0,12}记得|请一直保持/
const STANDING_PREFERENCE = /以后就|不再|\balways (?:do|use|check|sort)\b|\bfrom now on\b|\bgoing forward\b|\bnever\b|\bdon'?t ever\b|\bprefer\b.+\bover\b|\bremember to\b|\bmake sure\b/i
const NEW_INSTRUCTION = /改一下|改成|换成|用.+代替|\binstead\b|\buse .+ instead\b/i
const BARE_NEGATION = /^(?:no|nope|nah)\b|^不[，,。！!]|^(?:别|不要)(?:这样|这么|改|动|加|自动)/i

// 宽松捕获层：覆盖口语化/间接纠正，仅标记为 `candidate` 以进入复盘批次，
// 交由宿主模型结合上下文判断，绝不作为 `explicit` 走无人自动合并。
const CANDIDATE_CORRECTION = /逻辑反了|顺序反了|理解偏了|漏掉了|吞掉了|跑不通|没生效|不生效|不行[，,。！!]|还是报错|改坏了|覆盖掉了|不符合.{0,8}规范|不对劲|有\s*bug|别瞎改|\byou (?:broke|missed|forgot|overwrote|changed)\b|\bthat(?:'s| is)? (?:backwards|incorrect|not right|off by one|broke)\b|\bstill (?:failing|broken)\b|\bdoesn'?t work\b|\breturns NaN\b|\bwe cannot\b|\bkeep\b.{1,24}\bpure\b/i

export const CORRECTION_PATTERNS = [
  EXPLICIT_CORRECTION,
  CHINESE_PREFERENCE,
  STANDING_PREFERENCE,
  NEW_INSTRUCTION,
  BARE_NEGATION,
  /\bno[,.]\s/i,
  /\bnope\b/i,
  /\bdon'?t\b/i,
]

export const CANDIDATE_CORRECTION_PATTERNS = [CANDIDATE_CORRECTION]

/** Common false positives from the first version of the heuristic. */
export const NON_CORRECTION_PATTERNS = [
  /\bno problem\b/i,
  /\bno worries\b/i,
  /\bnot sure\b/i,
  /\bno idea\b/i,
  /\bnot now\b/i,
  /\bdon'?t know\b/i,
  /\bnever mind\b/i,
]

const STRONG_CORRECTION = /重做|重新|不对(?!称)|(?<!不)错了|wrong|redo|instead/i

// 问句（“What is wrong with this build?”）与否定（“That is not wrong”、
// “不用重做”）命中了上面的关键词，却不是“代理做错了”的证据。先过这道守卫，
// 问句和否定句既不算纠正，也不归为 explicit。
const QUESTION_OR_NEGATED = {
  question: /[?？]\s*$|^(?:what|why|how|where|when|who|which|is|are|was|were|do|does|did|can|could|should|would|will|have|has)\b|^(?:为什么|为何|怎么|怎样|如何|哪|是否|是不是|能不能|可不可以|有没有)/i,
  negated: /(?:不|别|不要|不用|不需要|不必|无需|没必要|没有必要)(?:用|要|必)?(?:重做|重新来|重新做|改|错|动)|没(?:有)?错|不是错|(?:n'?t|\bnot|\bnever)\s+(?:wrong|redo|redo it|change|be wrong)\b|\bnothing\s+(?:is|was|seems)\s+wrong\b|\b(?:no|don'?t)\s+(?:need|have)\s+to\s+(?:redo|change)\b/i,
}
export type CorrectionCategory = 'explicit' | 'preference' | 'instruction' | 'negation' | 'candidate'

function isQuestionOrNegated(text: string): boolean {
  return QUESTION_OR_NEGATED.question.test(text) || QUESTION_OR_NEGATED.negated.test(text)
}
// 否定和疑问只作用于所在子句：「这里不用重做，但另一处重做」仍包含真实纠正。
const CLAUSE_SPLIT = /(?<=[，；;。！!？?\n])|\b(?:but|however)\b|(?=但(?:是)?)/i
function correctionClauses(text: string): string[] {
  return text.split(CLAUSE_SPLIT).map((clause) => clause.trim()).filter((clause) =>
    clause !== '' && !isQuestionOrNegated(clause))
}

export function isStrictCorrection(text: unknown): boolean {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_CORRECTION_CHARS) return false
  if (NON_CORRECTION_PATTERNS.some((re) => re.test(trimmed)) && !STRONG_CORRECTION.test(trimmed)) {
    return false
  }
  return correctionClauses(trimmed).some((clause) => CORRECTION_PATTERNS.some((re) => re.test(clause)))
}

export function looksLikeCorrection(text: unknown): boolean {
  if (isStrictCorrection(text)) return true
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_CORRECTION_CHARS) return false
  if (NON_CORRECTION_PATTERNS.some((re) => re.test(trimmed)) && !STRONG_CORRECTION.test(trimmed)) {
    return false
  }
  return correctionClauses(trimmed).some((clause) => CANDIDATE_CORRECTION_PATTERNS.some((re) => re.test(clause)))
}

/**
 * Which kind of feedback a message is.
 *
 * "The user sent a message that matched a keyword" is one signal; the audit's
 * point was that the *kinds* differ in what they prove. A rejection of worked-on
 * code ("不对，重做", "that's not what I asked") is evidence the agent got
 * something wrong. A standing preference ("以后都用 …", "always do X") is a rule
 * for the future, not a failure. An instruction ("改成 …", "use instead") is new
 * work, not a correction. A bare negation ("no") is weaker still, and
 * `candidate` is a loose-captured turn queued for the host model to inspect
 * during reflection — never trusted for unattended auto-merge.
 *
 * The categories are recorded per signal so the gate can prefer a real
 * correction, and so `analytics` can say what the loop has actually been fed.
 * Only the first matching category counts for one message: counting a
 * preference and its wording twice would inflate the evidence.
 */
export function correctionCategory(text: unknown): CorrectionCategory | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed === '') return null
  const clauses = correctionClauses(trimmed)
  if (clauses.length === 0) return null
  if (clauses.some((clause) => EXPLICIT_CORRECTION.test(clause))) return 'explicit'
  if (clauses.some((clause) => CHINESE_PREFERENCE.test(clause) || STANDING_PREFERENCE.test(clause))) return 'preference'
  if (clauses.some((clause) => NEW_INSTRUCTION.test(clause))) return 'instruction'
  if (clauses.some((clause) => BARE_NEGATION.test(clause))) return 'negation'
  if (clauses.some((clause) => CANDIDATE_CORRECTION.test(clause))) return 'candidate'
  return 'negation'
}

// 在摘要前标记一次性要求，保留本轮纠正计数，避免把它当作长期约束的证据。
export function isTemporaryCorrection(text: string): boolean {
  return /这次|这回|这轮|这一次|本次|本轮|临时|暂时|仅限当前|只限当前|\b(?:this (?:time|once|turn|task|session)|for now|temporar(?:y|ily)|one[- ]off|just once)\b/i.test(text)
}
