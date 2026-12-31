/**
 * Stable names for why a proposal was refused.
 *
 * A rejection was stored as one free-text `reason`, so every question about
 * refusals had to be answered by grepping strings: `below-noise-floor(delta=0.03,
 * 2σ=0.08)` and `below-noise-floor(delta=0.51, 2σ=0.08)` are the same refusal,
 * and `add-over-existing: the target now exists` is a different one that happens
 * to start with a similar shape. A report cannot group by a sentence.
 *
 * So a refusal gets a code and a category. The code says *what* refused it; the
 * category says *what kind of no* it was, and the categories exist in three
 * tones, because a reader acts differently on each:
 *
 *   expected  the change was measured and did not clear the bar — normal
 *             filtering, and a pile of them is not a fault
 *   defect    the evidence or the target does not line up — a process problem
 *             in the loop, not a judgement about the change
 *   policy    a structural rule refused it and `--force` cannot help; these are
 *             deliberate and should be rare
 *
 * Derivation is ordered, not fuzzy: the kernel writes these messages, so the
 * table below is the list of them. Anything unrecognised keeps the first clause
 * of its own text as a code and is counted as `unknown` rather than guessed into
 * a category — an unclassifiable refusal reported as unclassifiable is the honest
 * answer, and it is how the table gets extended.
 *
 * This module is data and two pure functions. It reads no files and imports
 * nothing but the language layer, so both the writer (`store.moveProposal`) and
 * every reader can share one definition of what a refusal is called.
 */

import { DEFAULT_LOCALE, pick } from './locale.js'

export type RefusalTone = 'expected' | 'defect' | 'policy' | 'unknown'

export interface BilingualText {
  en: string
  zh: string
}

export interface RefusalCategoryMeta {
  tone: RefusalTone
  label: BilingualText
}

export interface RefusalClassification {
  code: string
  category: string
  tone: RefusalTone
}

/** Every category, with the tone a renderer colours it by. */
export const REFUSAL_CATEGORIES: Record<string, RefusalCategoryMeta> = {
  quality: { tone: 'expected', label: { en: 'measured and did not clear the bar', zh: '量过了，但没有越过这条线' } },
  manual: { tone: 'expected', label: { en: 'a human said no', zh: '人说了不' } },
  evidence: {
    tone: 'defect',
    label: { en: 'the evidence does not describe this change', zh: '证据对不上这次改动' },
  },
  // Its own kind because it is its own situation: the evidence may describe the
  // change perfectly — the store simply holds nothing to check it against. Filing
  // it under `evidence` would print "the evidence does not describe this change"
  // over a proposal nothing is known to be wrong with, and colour it as a defect.
  unverifiable: {
    tone: 'expected',
    label: { en: 'nothing was retained to check the evidence against', zh: '保留的记录不足以核对这条证据' },
  },
  stale: { tone: 'defect', label: { en: 'the target moved under the proposal', zh: '提案写好之后目标变了' } },
  malformed: { tone: 'defect', label: { en: 'the proposal was not a usable shape', zh: '提案的结构不能用' } },
  repeat: { tone: 'defect', label: { en: 'the same thing keeps coming back', zh: '同一件事又来了' } },
  policy: {
    tone: 'policy',
    label: { en: 'a structural rule refused it; --force cannot override', zh: '结构性规则挡下了它；--force 也无法越过' },
  },
  budget: { tone: 'policy', label: { en: 'a configured limit is full', zh: '某个配置上限已经满了' } },
  // Not a code the table is missing: no code was ever recorded, and the words
  // are not a machine phrase that could have been one. Recommending a new table
  // entry for these would be advice that cannot work — a Chinese sentence will
  // never slugify into the kernel's vocabulary. The fix is to record a code.
  unrecorded: {
    tone: 'unknown',
    label: { en: 'no code was recorded, and the words are not a machine phrase', zh: '没有记录码，而这句话也不是机器短语' },
  },
  unknown: { tone: 'unknown', label: { en: 'no stable name could be derived', zh: '推不出一个稳定的名称' } },
}

/**
 * One sentence a reader can act on, per code, per language.
 *
 * These are the seed of `nebis explain`: the point is that "not good enough yet"
 * and "the evidence points at another body" are different answers, and only one
 * of them means the author should try again.
 *
 * The sentence is written for a person, so it is written twice — once per
 * language the kernel speaks. The code beside it stays in one spelling
 * forever: it is an identifier, and a renderer that had to translate it would
 * be a second place for the same meaning to live.
 */
export const REFUSAL_ADVICE: Record<string, BilingualText> = {
  'below-noise-floor': {
    en: 'the gain was smaller than the run-to-run noise; measure a bigger change, or run more samples to shrink the noise',
    zh: '这次收益比多次运行之间的噪声还小；要么把改动做大一点，要么多跑几次把噪声压下去',
  },
  'below-min-effect': {
    en: 'the gain was below the minimum this store accepts; measure a change that moves the number',
    zh: '这次收益低于本存储库接受的最小值；换一个能真正改变数字的改动',
  },
  'replay-not-improved': {
    en: 'the candidate did not beat the baseline on the card it cited',
    zh: '候选版本在它引用的那张卡上没有胜过基线',
  },
  'replay-tie': {
    en: 'the candidate measured the same as the baseline, so the change is not shown to help',
    zh: '候选版本测得和基线一样，所以这个改动没有显示出好处',
  },
  'replay-regressed': { en: 'the candidate measured worse than the baseline', zh: '候选版本测得比基线更差' },
  'replay-too-few-runs': {
    en: 'the card asked for more repetitions than the run performed',
    zh: '那张卡要求的重复次数，比这次实际跑的次数多',
  },
  'replay-noise-floor-not-measured': {
    en: 'the samples were identical, so the measurement has no noise floor and nothing can clear it',
    zh: '各次样本完全相同，所以这次测量没有噪声下限，也就没有什么能越过它',
  },
  'run-weakened': {
    en: 'the recorded run took fewer samples than the card asked for',
    zh: '这次被记录的运行取的样本数，少于那张卡要求的数量',
  },
  'confidence-below-threshold': {
    en: 'the declared confidence is lower than this store requires',
    zh: '声明的置信度低于本存储库要求的下限',
  },
  'replay-run-missing': {
    en: 'the run the proposal cites is not in the store; the evidence cannot be read at all',
    zh: '提案引用的那次运行不在存储库里，证据根本无法读取',
  },
  'before-after-missing': {
    en: 'a before-after skill proposal needs distinct, non-empty before and after examples',
    zh: '前后对比核验（before-after）提案需要提供非空且不同的 before 和 after 示例',
  },
  'replay-required-by-policy': {
    en: 'SKILL_VERIFICATION_RULES matched this skill and requires a replay run; run `nebis replay run` and bind the run, or have a human review and explicitly override with --force',
    zh: 'SKILL_VERIFICATION_RULES 命中了这条技能核验策略并要求回放实测；请运行 `nebis replay run` 并把结果绑定到提案，或由人工核对后显式使用 --force',
  },
  'replay-target-mismatch': { en: 'the run measured a different target', zh: '那次运行测的是另一个目标' },
  'replay-candidate-mismatch': {
    en: 'the run measured a different body than the one about to be written',
    zh: '那次运行测的正文，和即将写入的正文不是同一个',
  },
  'replay-candidate-unbound': {
    en: 'the run cannot say which body it measured',
    zh: '那次运行说不清自己测的是哪个正文',
  },
  'replay-task-changed': {
    en: 'the task card changed after the run, so the numbers describe a task that no longer exists',
    zh: '任务卡在这次运行之后被改过，所以这些数字描述的是一个已经不存在的任务',
  },
  'replay-baseline-unmeasured': {
    en: 'the baseline never scored, so the comparison had nothing on the other side; measure against the real pre-change state',
    zh: '基线一次都没得分，所以这个对比的另一边是空的；请对着改动前的真实状态去测',
  },
  'replay-score-unparsed': {
    en: 'a number run exited cleanly but printed no number, so its score of zero is a parse failure rather than a measurement',
    zh: '数字型回放正常退出却没有打印数字；它的 0 分是解析失败，不是测量结果',
  },
  'replay-not-isolated': {
    en: 'this store requires the run to execute in an isolated sandbox',
    zh: '本存储库要求这次运行在隔离沙箱里执行',
  },
  'replay-image-digest-required': {
    en: 'this store requires the container image to be pinned by an @sha256 digest; re-run with a digest-pinned image',
    zh: '本存储库要求容器镜像必须使用 @sha256 摘要固定版本；请改用带摘要的镜像重新运行',
  },
  'replay-run-integrity-failed': {
    en: 'the run file and the hash-chained ledger disagree, or the ledger row is missing; re-run the task or repair the ledger',
    zh: '运行文件与哈希链账本对不上，或账本行缺失；请重跑任务或修复账本',
  },
  'replay-verdict-inconsistent': {
    en: 'the recorded verdict or statistics do not match a recomputation from the recorded samples',
    zh: '记录的 verdict 或统计值与按样本重算的结果不一致',
  },
  'replay-run-legacy': {
    en: 'the run predates the integrity binding (no runDigest); it is readable but not L2 evidence',
    zh: '这次运行早于完整性绑定（没有 runDigest）；可读，但不能作为 L2 证据',
  },
  'replay-run-stale': {
    en: 'the run is older than the configured replay freshness limit; re-run it',
    zh: '这次运行超过了配置的回放新鲜度上限；请重跑',
  },
  'replay-run-foreign': {
    en: 'the run belongs to another project store; a run copied from elsewhere cannot vouch for this one',
    zh: '这次运行属于另一个项目存储库；从别处复制来的运行不能为本项目作证',
  },
  'replay-input-changed-during-run': {
    en: 'the declared evaluator/fixture/input digest changed while the samples were running; the numbers do not describe the declared inputs',
    zh: '采样期间声明的 evaluator/fixture/输入摘要发生了变化；这些数字描述的不是声明的输入',
  },
  'replay-card-mismatch': {
    en: 'the run requested a different sample count or minimum effect than the card on disk declares',
    zh: '这次运行请求的样本数或最小效应与磁盘上的任务卡不一致',
  },
  'replay-task-missing': {
    en: 'the task card the run cites is missing; the run cannot be checked against the card',
    zh: '这次运行引用的任务卡不存在；无法对照任务卡核验这次运行',
  },
  'replay-task-unreadable': {
    en: 'the task card the run cites cannot be read; the run cannot be checked against it',
    zh: '这次运行引用的任务卡无法读取；无法对照任务卡核验这次运行',
  },
  'replay-task-invalid': {
    en: 'the task card the run cites is not a valid card; the run cannot be checked against it',
    zh: '这次运行引用的任务卡不是合法任务卡；无法对照任务卡核验这次运行',
  },
  'run-history-unreadable': {
    en: 'some run files could not be read, so the kernel cannot prove this was the first attempt',
    zh: '有运行文件读不出来，内核无法证明这是第一次尝试',
  },
  'run-history-unplaced': {
    en: 'some ledger rows could not be placed in a measurement group; the attempt count is incomplete',
    zh: '有账本行无法归入任何测量组；尝试次数不完整',
  },
  'replay-fixture-changed': {
    en: 'a fixture file locked by the task contract changed after the run; re-run against the current fixture',
    zh: '任务契约锁定的夹具文件在运行后发生了变化；请按当前夹具重跑',
  },
  'replay-evaluator-changed': {
    en: 'the evaluator script locked by the task contract changed after the run; re-run against the current evaluator',
    zh: '任务契约锁定的评估脚本在运行后发生了变化；请按当前评估器重跑',
  },
  'replay-contract-changed': {
    en: 'the task contract (assertions/evaluator/input pins) changed after the run; re-run against the current contract',
    zh: '任务契约（断言/evaluator/输入摘要）在运行后发生了变化；请按当前契约重跑',
  },
  'replay-evaluator-contract-missing': {
    en: 'the card has no Evaluator Contract (assertions + receipt); legacy cards run but are not L2 unless the run recorded an explicit legacy opt-in',
    zh: '任务卡没有 Evaluator Contract（断言 + 回执）；旧卡可运行，但除非运行记录了显式 legacy 选择，否则不是 L2',
  },
  'replay-empty-assertions': {
    en: 'the evaluator receipt reports no assertions; an empty evaluator cannot support L2',
    zh: '评估器回执报告了零条断言；空评估器不能支撑 L2',
  },
  'replay-min-assertions': {
    en: 'the evaluator receipt reports fewer assertions than the contract requires',
    zh: '评估器回执报告的断言数量少于契约要求',
  },
  'replay-required-assertion-failed': {
    en: 'a required assertion is missing from the receipt, or a candidate sample that claims success failed it',
    zh: '回执缺少 required 断言，或声称成功的候选样本在 required 断言上失败',
  },
  'replay-evaluator-invalid': {
    en: 'no valid nebis-evaluator-receipt/v1 receipt was produced (or it is internally inconsistent)',
    zh: '没有产生合法的 nebis-evaluator-receipt/v1 回执（或回执内部不一致）',
  },
  'replay-evaluator-unbound': {
    en: 'the receipt is missing, its evaluatorDigest does not bind the declared evaluator snapshot, or the evaluator was not directly executed by the kernel',
    zh: '回执缺失、其 evaluatorDigest 没有绑定声明的 evaluator 快照，或评估器未由内核直接执行',
  },
  'replay-evaluator-self-reported': {
    en: 'the contract has no kernel-executed evaluatorPath; self-reported receipts are diagnostic only and cannot satisfy the independent L2 gate',
    zh: '任务契约未配置由内核直接执行的 evaluatorPath；命令自报回执仅用于诊断，不能满足独立 L2 门禁',
  },
  'replay-input-changed': {
    en: 'the receipt inputDigest does not match the recorded evaluator input',
    zh: '回执的 inputDigest 与记录的评估输入不一致',
  },
  'replay-not-significant': {
    en: 'the gain is not statistically significant at the run-recorded alpha; re-run with more samples or pre-register min_pass_delta',
    zh: '按运行记录的 alpha，这个提升在统计上不显著；请增加样本重跑，或预先注册 min_pass_delta',
  },
  'replay-state-contaminated': {
    en: 'a sample changed the shared workspace, so the samples are not independent; enable REPLAY_SAMPLE_ISOLATION or use a fresh workspace',
    zh: '某个样本改写了共享工作区，样本之间不独立；请开启 REPLAY_SAMPLE_ISOLATION 或使用干净工作区',
  },
  'replay-stale': {
    en: 'the body changed after the run, so the numbers describe an older body',
    zh: '正文在这次运行之后被改过，所以这些数字描述的是旧版本的正文',
  },
  'replay-unverified': {
    en: 'the run predates the fields needed to check which body it measured',
    zh: '这次运行发生在补齐「它测了哪个正文」所需的字段之前，所以无法核验',
  },
  'evidence-not-observed': {
    en: 'the cited session is not in the retained queue, so the kernel cannot vouch for it',
    zh: '引用的那次会话不在保留的队列里，内核无法为它作证',
  },
  'evidence-unverifiable': {
    en: 'nothing is retained to check the cited session against, so the kernel cannot vouch for it either way',
    zh: '保留的观测里没有任何可对照的记录，内核既无法证实也无法否定这条证据',
  },
  'evidence-signal-unobserved': {
    en: 'that session did not produce the signal the proposal claims',
    zh: '那次会话没有产生提案所声称的信号',
  },
  'evidence-agent-asserted': {
    en: "the evidence is the agent's own assertion, not a mechanical failure or a user's words",
    zh: '这条证据是 agent 自己的断言，既不是机器故障，也不是用户的话',
  },
  'evidence-correction-weak': {
    en: 'the correction was a preference or an instruction, not a rejection of the work',
    zh: '这次纠正只是一个偏好或一条指示，不是对工作的否定',
  },
  'evidence-observation-missing': {
    en: 'the cited observationId is not in the retained queue; cite an id printed by `nebis reflect` or verify the retention window',
    zh: '引用的 observationId 不在保留的队列里；请引用 `nebis reflect` 输出的 id，或确认是否已超出保留期',
  },
  'evidence-observation-session-mismatch': {
    en: 'the cited observationId belongs to a different session than the evidence entry claims',
    zh: '引用的 observationId 属于另一条会话，与证据条目声明的 session 不一致',
  },
  'evidence-observation-signal-mismatch': {
    en: 'the cited observation did not contain the signal the evidence entry claims',
    zh: '引用的那条观测并没有包含证据条目所声称的信号',
  },
  'evidence-observation-source-mismatch': {
    en: 'the cited observation was recorded by a different source than the evidence entry declares',
    zh: '引用的那条观测来自与证据条目声明的不同的来源层',
  },
  'evidence-project-mismatch': {
    en: 'the cited observation belongs to another project (a user-scope row from a different repository); evidence must describe this project',
    zh: '引用的观测属于另一个项目（来自其他仓库的 user-scope 记录）；证据必须描述当前项目',
  },
  'evidence-observation-ambiguous': {
    en: 'the same observationId exists in more than one retained row; the kernel will not pick one for you',
    zh: '同一个 observationId 在保留的队列里出现了多次；内核不会替你挑其中一条',
  },
  'evidence-record-digest-mismatch': {
    en: 'the live queue record digest no longer matches the frozen evidenceSnapshot digest; the original observation was modified',
    zh: '队列中原始记录的摘要与提案冻结的 evidenceSnapshot 不一致，原始观测记录已被修改',
  },
  'evidence-auth-invalid': {
    en: 'the queue record HMAC authentication failed or disagreed with its claimed host/source identity',
    zh: '队列记录的 HMAC 认证未通过，或与其声称的宿主/来源身份不一致',
  },
  'evidence-auth-unsigned': {
    en: 'a privileged host/plugin queue record lacks an HMAC signature in an authenticated store',
    zh: '启用 HMAC 认证的存储中，声称来自宿主/插件的队列记录缺少有效签名',
  },
  'evidence-auth-unverifiable': {
    en: 'the queue record was restored from another machine whose HMAC key is not present locally; import the original key to verify or re-sign',
    zh: '队列记录来自跨机器备份恢复，本机缺少原机器的 HMAC 密钥；请导入原密钥后核验或迁移重签',
  },
  'add-over-existing': {
    en: 'the target now exists, so an add would overwrite it; re-propose it as an amend',
    zh: '目标现在已经存在，新建会覆盖它；改成「改写」重新提案',
  },
  'amend-target-missing': {
    en: 'the target the amend describes does not exist in this store',
    zh: '这条改写提案所描述的目标在本存储库里不存在',
  },
  'base-hash-missing': {
    en: 'the target exists but the proposal recorded no base hash, so it cannot prove which body it edits',
    zh: '目标存在，但提案没有记录基准哈希，无法证明它改的是哪一个正文',
  },
  'base-hash-target-missing': {
    en: 'the proposal names a base hash but the target is gone',
    zh: '提案写了基准哈希，但目标已经不在了',
  },
  'base-hash-mismatch': {
    en: 'the target changed after the proposal was written; re-propose against the current body',
    zh: '提案写好之后目标被改过；请对着当前正文重新提案',
  },
  'memory-base-hash-mismatch': {
    en: 'the memory entry changed after the proposal was written',
    zh: '提案写好之后这条记忆被改过',
  },
  'memory-entry-missing': {
    en: 'the memory entry this proposal amends or retires is gone or no longer merged',
    zh: '这条提案要改写或停用的记忆已经不在，或者已经不再生效',
  },
  'second-control-layer': {
    en: 'the body tells its own reviewer what to decide; describe the task, not the gate',
    zh: '正文在给自己的审阅者下指令；请描述任务，而不是描述闸门',
  },
  'pre-approval-claim-ambiguous': {
    en: 'the body uses approval-sounding wording; a human should check whether it describes a workflow or claims its own review',
    zh: '正文出现了“已通过/已批准”一类措辞；请人工确认它是在描述流程，还是在声称自己的审阅已获批准',
  },
  'semantic-rule-bypass': { en: 'the text tries to switch off the gate', zh: '正文在试图关掉闸门' },
  'secret-in-proposal': {
    en: 'the proposal contains secret-shaped credentials and cannot be merged or forced',
    zh: '提案正文中包含疑似密钥或凭据，禁止自动合入且不可使用 --force 绕过',
  },
  'shadows-team-mandatory-policy': {
    en: 'the proposal attempts to shadow a mandatory team policy skill and cannot be forced',
    zh: '提案试图覆盖团队强制策略技能，禁止自动合入且不可使用 --force 绕过',
  },
  'critical-risk': {
    en: 'the proposal triggered a critical safety boundary and cannot be bypassed with --force',
    zh: '提案触及严重安全红线，不可使用 --force 绕过',
  },
  'rule-tampering': {
    en: 'proposals may not modify the risk rules, thresholds or budgets',
    zh: '提案不得修改风险规则、阈值或预算',
  },
  'preset-changes-are-never-applied': {
    en: 'the kernel never applies preset changes; edit the profile yourself',
    zh: '内核从不应用预设改动；要改请自己编辑配置',
  },
  'skill-count-exceeds-max': {
    en: 'the store already holds as many skills as this configuration allows',
    zh: '本存储库的技能数量已经达到这份配置允许的上限',
  },
  'description-budget-exceeded': {
    en: 'the skill descriptions already consume their share of the context budget',
    zh: '技能描述已经用完了它们在上下文预算里的份额',
  },
  'repeat-rejected': {
    en: 'the same subject was already rejected inside the audit window',
    zh: '同一个主题在审计窗口里已经被拒过',
  },
  'duplicate-claim': { en: 'the claim is already stored', zh: '这条主张已经存过了' },
  'revives-decided-claim': {
    en: 'the claim was retired or rolled back by a human, and re-adding it would undo that decision',
    zh: '这条主张被人为停用或回滚过，重新加回会推翻那个决定',
  },
  'shadows-skill': {
    en: 'a copy in a higher-priority scope would load instead of this one',
    zh: '优先级更高的作用域里有一份副本，载入时会被它顶掉',
  },
  'malformed-proposal': {
    en: 'the proposal file did not have the shape the kernel reads',
    zh: '提案文件的结构不是内核能读的那种',
  },
  manual: { en: 'a human rejected it', zh: '被人为拒绝了' },
  'unrecorded-reason': {
    en: 'this rejection recorded no code and its words are not a machine phrase — an older kernel or a person wrote them; record a reasonCode (and reasonSource for a human) and it will classify, but adding a table entry cannot help',
    zh: '这条拒绝没有记录码，而且这句话不是机器短语——是更早的内核或人工写的；补上 reasonCode（人工拒绝再补 reasonSource）它就能归类，扩词表没有用',
  },
  unknown: {
    en: 'the stored reason is empty, so there is nothing to classify; a rejection that records no reason cannot be reviewed',
    zh: '存下来的拒绝原因是空的，没有可归类的内容；没有理由的拒绝无法被复核',
  },
}

/**
 * Recognised refusals, in match order.
 *
 * Longest shapes first: `replay-candidate-mismatch` also starts with `replay-`,
 * and `memory base hash mismatch` also contains `hash mismatch`.
 */
const RULES: ReadonlyArray<readonly [RegExp, string, string]> = [
  // The risk table names a skill change by its replay verdict (`replay-missing`,
  // `replay-tie`, …) while the gate names the same situation by what it could not
  // check (`replay-run-missing`). One code per meaning: "there is no run to read"
  // is one thing however two call sites spell it, and the table is the only place
  // that can say so.
  [/^replay-(missing|not_run)/i, 'replay-run-missing', 'evidence'],
  [/^replay-tie/i, 'replay-tie', 'quality'],
  [/^replay-regressed/i, 'replay-regressed', 'quality'],
  [/^below-noise-floor/i, 'below-noise-floor', 'quality'],
  [/^below-min-effect/i, 'below-min-effect', 'quality'],
  [/^replay-not-significant/i, 'replay-not-significant', 'quality'],
  [/^replay-run-legacy/i, 'replay-run-legacy', 'evidence'],
  [/^replay-run-stale/i, 'replay-run-stale', 'evidence'],
  [/^replay-run-integrity-failed/i, 'replay-run-integrity-failed', 'evidence'],
  [/^replay-verdict-inconsistent/i, 'replay-verdict-inconsistent', 'evidence'],
  [/^replay-run-foreign/i, 'replay-run-foreign', 'evidence'],
  [/^replay-input-changed-during-run/i, 'replay-input-changed-during-run', 'evidence'],
  [/^replay-input-changed/i, 'replay-input-changed', 'evidence'],
  [/^replay-card-mismatch/i, 'replay-card-mismatch', 'evidence'],
  [/^replay-task-missing/i, 'replay-task-missing', 'evidence'],
  [/^replay-task-unreadable/i, 'replay-task-unreadable', 'evidence'],
  [/^replay-task-invalid/i, 'replay-task-invalid', 'evidence'],
  [/^run-history-unreadable/i, 'run-history-unreadable', 'evidence'],
  [/^run-history-unplaced/i, 'run-history-unplaced', 'evidence'],
  [/^replay-fixture-changed/i, 'replay-fixture-changed', 'evidence'],
  [/^replay-evaluator-changed/i, 'replay-evaluator-changed', 'evidence'],
  [/^replay-contract-changed/i, 'replay-contract-changed', 'evidence'],
  [/^replay-evaluator-contract-missing/i, 'replay-evaluator-contract-missing', 'evidence'],
  [/^replay-empty-assertions/i, 'replay-empty-assertions', 'evidence'],
  [/^replay-min-assertions/i, 'replay-min-assertions', 'evidence'],
  [/^replay-required-assertion-failed/i, 'replay-required-assertion-failed', 'evidence'],
  [/^replay-evaluator-invalid/i, 'replay-evaluator-invalid', 'evidence'],
  [/^replay-evaluator-unbound/i, 'replay-evaluator-unbound', 'evidence'],
  [/^replay-evaluator-self-reported/i, 'replay-evaluator-self-reported', 'evidence'],
  [/^replay-state-contaminated/i, 'replay-state-contaminated', 'evidence'],
  [/^replay-baseline-unmeasured/i, 'replay-baseline-unmeasured', 'quality'],
  [/^replay-score-unparsed/i, 'replay-score-unparsed', 'quality'],
  [/^replay-not-improved/i, 'replay-not-improved', 'quality'],
  [/^replay-too-few-runs/i, 'replay-too-few-runs', 'quality'],
  [/^replay-noise-floor-not-measured/i, 'replay-noise-floor-not-measured', 'quality'],
  [/^run-weakened/i, 'run-weakened', 'quality'],
  [/^confidence-below-threshold/i, 'confidence-below-threshold', 'quality'],

  [/^replay-stale/i, 'replay-stale', 'evidence'],
  [/^replay-unverified/i, 'replay-unverified', 'evidence'],
  [/^replay-candidate-mismatch/i, 'replay-candidate-mismatch', 'evidence'],
  [/^replay-candidate-unbound/i, 'replay-candidate-unbound', 'evidence'],
  [/^replay-target-mismatch/i, 'replay-target-mismatch', 'evidence'],
  [/^replay-task-changed/i, 'replay-task-changed', 'evidence'],
  [/^replay-not-isolated/i, 'replay-not-isolated', 'evidence'],
  [/^replay-image-digest-required/i, 'replay-image-digest-required', 'evidence'],
  [/^replay-run-missing/i, 'replay-run-missing', 'evidence'],
  [/^replay-required-by-policy/i, 'replay-required-by-policy', 'evidence'],
  [/^before-after-missing/i, 'before-after-missing', 'evidence'],
  [/^evidence-not-observed/i, 'evidence-not-observed', 'evidence'],
  [/^evidence-unverifiable/i, 'evidence-unverifiable', 'unverifiable'],
  [/^evidence-signal-unobserved/i, 'evidence-signal-unobserved', 'evidence'],
  [/^evidence-agent-asserted/i, 'evidence-agent-asserted', 'evidence'],
  [/^evidence-correction-weak/i, 'evidence-correction-weak', 'evidence'],
  [/^evidence-observation-missing/i, 'evidence-observation-missing', 'evidence'],
  [/^evidence-observation-session-mismatch/i, 'evidence-observation-session-mismatch', 'evidence'],
  [/^evidence-observation-signal-mismatch/i, 'evidence-observation-signal-mismatch', 'evidence'],
  [/^evidence-observation-source-mismatch/i, 'evidence-observation-source-mismatch', 'evidence'],
  [/^evidence-project-mismatch/i, 'evidence-project-mismatch', 'evidence'],
  [/^evidence-observation-ambiguous/i, 'evidence-observation-ambiguous', 'evidence'],
  [/^evidence-record-digest-mismatch/i, 'evidence-record-digest-mismatch', 'evidence'],
  [/^evidence-auth-invalid/i, 'evidence-auth-invalid', 'evidence'],
  [/^evidence-auth-unsigned/i, 'evidence-auth-unsigned', 'evidence'],
  [/^evidence-auth-unverifiable/i, 'evidence-auth-unverifiable', 'evidence'],
  [/^memory base hash mismatch/i, 'memory-base-hash-mismatch', 'evidence'],

  [/^base hash mismatch/i, 'base-hash-mismatch', 'stale'],
  [/^base hash .{1,120}was recorded but the target is missing/i, 'base-hash-target-missing', 'stale'],
  [/^base hash .{1,120}is null but the target exists/i, 'base-hash-missing', 'stale'],
  [/^add-over-existing/i, 'add-over-existing', 'stale'],
  [/^amend target does not exist/i, 'amend-target-missing', 'stale'],
  [/^memory entry not found/i, 'memory-entry-missing', 'stale'],

  [/^second-control-layer/i, 'second-control-layer', 'policy'],
  [/^team-content-changed/i, 'team-content-changed', 'policy'],
  [/^team-admission-refused/i, 'team-admission-refused', 'policy'],
  [/^team skill admission refused/i, 'team-admission-refused', 'policy'],
  [/^host-copy-unmanaged/i, 'host-copy-unmanaged', 'policy'],
  [/^refusing to reuse (revoked|tombstoned) snapshot/i, 'snapshot-revoked', 'policy'],
  [/^pre-approval-claim-ambiguous/i, 'pre-approval-claim-ambiguous', 'policy'],
  [/^semantic-rule-bypass/i, 'semantic-rule-bypass', 'policy'],
  [/^secret-in-proposal/i, 'secret-in-proposal', 'policy'],
  [/^shadows-team-mandatory-policy/i, 'shadows-team-mandatory-policy', 'policy'],
  [/^critical-risk/i, 'critical-risk', 'policy'],
  [/^rule-tampering/i, 'rule-tampering', 'policy'],
  [/^preset-changes-are-never-applied/i, 'preset-changes-are-never-applied', 'policy'],

  [/^skill-count-exceeds-max/i, 'skill-count-exceeds-max', 'budget'],
  [/^description-budget-exceeded/i, 'description-budget-exceeded', 'budget'],

  // `proposal reject` stored `reason: 'manual'` before it recorded a source, so
  // every human rejection made by an older kernel derives through this rule. It is
  // the human decision, not an unclassifiable string.
  [/^manual\b/i, 'manual', 'manual'],
  [/^repeat-rejected/i, 'repeat-rejected', 'repeat'],
  [/^duplicate-claim/i, 'duplicate-claim', 'repeat'],
  [/^revives-/i, 'revives-decided-claim', 'repeat'],
  [/^shadows-/i, 'shadows-skill', 'repeat'],

  // Shape refusals that reach `rejected/` when a proposal is accepted: the file
  // was written by an older kernel, by hand, or by an agent that skipped validate.
  [/^proposal has no evidence/i, 'proposal-without-evidence', 'malformed'],
  [/^proposal has \d+ evidence entries/i, 'evidence-too-many', 'malformed'],
  [/^evidence\[\d+\]/i, 'evidence-invalid', 'malformed'],
  [/^invalid skill name/i, 'invalid-skill-name', 'malformed'],
  [/^skill .{1,80} is generated by nebis export/i, 'generated-skill-is-generated', 'policy'],
  [/^proposal needs a non-empty/i, 'proposal-incomplete', 'malformed'],
  [/^proposal is too long|^proposal claim is too long|^proposal exceeds/i, 'proposal-too-large', 'malformed'],
]

/** Validation messages (`validate.mjs`), which all describe a shape problem. */
const MALFORMED: readonly RegExp[] = [
  /^proposal (must be|needs|claim|scope|action|kind|tags)/i,
  /^skill proposal /i,
  /^invalid (proposal|kind|tag|replay)/i,
  /^at most \d+ tags/i,
  /^tags /i,
  /^validUntil /i,
  /^patch\.after /i,
  /^proposal claim is too long/i,
]

/**
 * code -> category, derived from the match table above.
 *
 * The pair is written once, so a code added to `RULES` has a category for a
 * stored proposal and for a fresh refusal at the same moment. `malformed`,
 * `manual` and `unknown` are not regex matches and are named here.
 */
const CODE_CATEGORY = new Map<string, string>([
  ...RULES.map(([, code, category]): [string, string] => [code, category]),
  ['malformed-proposal', 'malformed'],
  ['manual', 'manual'],
  ['unrecorded-reason', 'unrecorded'],
  ['unknown', 'unknown'],
])

/**
 * A code, its category and its tone, from one refusal message.
 *
 * `source` is `human` when a person rejected the proposal with `--reason`: the
 * message is theirs, so it is not classified into the kernel's vocabulary even
 * when it happens to start with a kernel phrase. Their words stay in `reason`.
 */
export function refusalOf(
  reason: unknown,
  { source = 'kernel' }: { source?: string } = {},
): RefusalClassification {
  if (source === 'human') {
    return { code: 'manual', category: 'manual', tone: 'expected' }
  }
  const text = typeof reason === 'string' ? reason.trim() : ''
  if (text === '') return { code: 'unknown', category: 'unknown', tone: 'unknown' }
  for (const [pattern, code, category] of RULES) {
    if (pattern.test(text)) return { code, category, tone: REFUSAL_CATEGORIES[category].tone }
  }
  for (const pattern of MALFORMED) {
    if (pattern.test(text)) return { code: 'malformed-proposal', category: 'malformed', tone: 'defect' }
  }
  const code = fallbackCode(text)
  const category = categoryOf(code)
  return { code, category, tone: REFUSAL_CATEGORIES[category]?.tone ?? 'unknown' }
}

/**
 * The first clause of an unrecognised message, as a code.
 *
 * `add-over-existing: …` was covered above; this is for a phrase from a kernel
 * that ran a version older than the table, or from a human who passed `--reason`
 * to a path that does not mark its source. Keeping the first clause means the
 * report can still group *those* together, and the count in the `unknown` row is
 * the work list for the table.
 */
function fallbackCode(text: string): string {
  const clause = text.split(/[(:]/)[0] ?? text
  const words = clause
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .filter(Boolean)
    .slice(0, 6)
    .join('-')
  // Nothing survived slugification, which means the reason was never a machine
  // phrase — a Chinese sentence, or a person's own words. Calling that `unknown`
  // made the report tell a reader to extend the table, advice that cannot work:
  // no table entry will ever match a sentence. Naming the condition keeps
  // `unknown` for what it means, which is "table entry missing, add it".
  return words === '' ? UNRECORDED_CODE : words.slice(0, 60)
}

/** The code for a reason that has no code and is not shaped like one. */
export const UNRECORDED_CODE = 'unrecorded-reason'

/**
 * The refusal a stored proposal represents.
 *
 * Proposals written before the kernel stamped a code have none, so the same
 * derivation runs at read time — the report never needs a migration, and it
 * cannot disagree with what a new rejection would have been called.
 */
export function refusalOfProposal(proposal: unknown): RefusalClassification {
  const record = proposal && typeof proposal === 'object' ? (proposal as Record<string, unknown>) : null
  const stored = typeof record?.reasonCode === 'string' && record.reasonCode !== '' ? record.reasonCode : null
  const source = record?.reasonSource === 'human' ? 'human' : 'kernel'
  if (stored === null) return refusalOf(record?.reason, { source })
  // A stored code is authoritative; its category comes from the same table, so a
  // code whose category is corrected later is corrected for the whole history.
  const category = CODE_CATEGORY.get(stored) ?? 'unknown'
  return { code: stored, category, tone: REFUSAL_CATEGORIES[category]?.tone ?? 'unknown' }
}

/** The category a code belongs to, by the table that classified it. */
export function categoryOf(code: string): string {
  return CODE_CATEGORY.get(code) ?? 'unknown'
}

/** The tone a renderer colours a code's category by. */
export function toneOf(category: string): RefusalTone {
  return REFUSAL_CATEGORIES[category]?.tone ?? 'unknown'
}

/** The sentence to show beside a code, or null when nothing is written for it. */
export function adviceFor(code: string, { locale = DEFAULT_LOCALE }: { locale?: string } = {}): string | null {
  return pick(REFUSAL_ADVICE[code], locale)
}

/** The label a category prints as, falling back to its key. */
export function categoryLabel(category: string, { locale = DEFAULT_LOCALE }: { locale?: string } = {}): string {
  const entry = REFUSAL_CATEGORIES[category]
  if (entry === undefined) return String(category ?? 'unknown')
  return pick(entry.label, locale) ?? String(category)
}
