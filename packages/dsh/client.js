window.__ModuleLoader__.load({
  id: '@nebis/dsh',
  factory(require) {
    /**
     * The nebis panel.
     *
     * Four decisions shape this file, and each one came out of a review rather
     * than out of taste:
     *
     * 1. 首屏先显示待审阅提案，运行统计与历史记录放在操作之后。
     * 2. **The loop is a chain of stages, not a tapering funnel.** The stages
     *    do not share a unit (turns, batches, proposals, skills), so a funnel
     *    that narrows would draw a comparison the data does not support. Each
     *    stage shows its own split instead, and every bar says what it measures.
     * 3. 人工合并前展示提案摘要。自动化须明确授权，不提供强制合并。
     *    仅操作历史中的新增记忆可以申请撤销，宿主在执行前再次核验。
     * 4. **What the loop loses is on the page.** A dropped turn, a batch that
     *    could not be read, a merge that needed `--force`, a memory claim that
     *    expired and nobody retired: each is a sentence the kernel already
     *    computed, and without them an idle loop and a loop quietly losing work
     *    look exactly alike.
     *
     * 轮询同时读取修订号与复盘进度。所有操作走宿主接口，页面不执行命令或原始 HTML。
     */
    const React = require('react')
    const h = React.createElement
    const NS = 'nebis'
    const REVISION_ROUTE = 'api/nebis/revision'
    const REPORT_ROUTE = 'api/nebis/report'
    const TRACE_ROUTE = 'api/nebis/trace'
    const PROPOSAL_ROUTE = 'api/nebis/proposal'
    const EXPLAIN_ROUTE = 'api/nebis/explain'
    const TEAM_ROUTE = 'api/nebis/team'
    const ACTION_ROUTE = 'api/nebis/action'
    const SHORTCUT_ROUTE = 'api/nebis/shortcut'
    const ASSETS_ROUTE = 'api/nebis/assets'
    const CAPTURE_ROUTE = 'api/nebis/capture'
    const POLL_MS = 1500
    const POLL_ERROR_MS = 5000
    // A percentage over a handful of rows is noise dressed as a fact: "100% of
    // one skill" reads better as "1 read", which the legend beside it already
    // says. Below this many, the page prints no ratio at all.
    const SMALL_SAMPLE = 5
    // The Host half truncates a reason at this length; the form says so rather
    // than letting the reader find out afterwards.
    const MAX_REASON = 500
    // What a person did stays on the page until it is dismissed, so a merge
    // that cannot be rolled back is still there after the row is gone. Only the
    // most recent few are kept.
    const MAX_OUTCOMES = 5
    // A session can hold hundreds of turns; the latest are the ones a reader
    // came for, and the count of the rest is said rather than printed.
    const TURNS_SHOWN = 20


    const DICTIONARIES = {
      en: {
        'tab.label': 'nebis',
        title: 'nebis',
        subtitle: 'Proposal inbox',
        'nav.label': 'Workspace',
        'nav.inbox': 'Inbox',
        'nav.knowledge': 'Knowledge',
        'nav.activity': 'Activity',
        'nav.browse': 'Explore knowledge',
        'home.title': 'Memory & skills',
        'home.reset': 'Show all proposals',
        'home.noMatch': 'No proposals match your filter.',
        'home.unknown': 'Some task details are unavailable',
        'home.limit': 'Reflection limit reached',
        'home.tasks': 'Tasks awaiting review · {n}',
        'home.export': 'Changes ready for DSH',
        'home.reflect': 'Ready for reflection',
        'home.clear': 'You’re all caught up',
        'home.empty': 'Waiting for the first conversation',
        'home.emptyNote': 'Check the DSH connection to start collecting records.',
        'home.problem': 'Reflection needs attention',
        'home.pause': 'Automation paused',
        'home.pauseNote': 'Records are still collected. Resume when you are ready.',
        'home.exportNote': 'Preview the changes before applying them to DSH.',
        'home.count': '{n} ready to merge',
        'home.blockCount': '{n} blocked',
        'home.waiting': 'Proposals · {n}',
        'home.noAction': 'New proposals and tasks will appear here.',
        'home.reviewTasks': 'Review task results before recording your decision.',
        'home.refresh': 'Refresh results',
        'home.openActivity': 'View activity',
        'home.loading': 'Checking your inbox…',
        'home.unavailable': 'Connect a DSH model or use a new session to reflect.',
        'home.activityNote': 'Reflection history, token usage and DSH updates',
        'home.findNote': 'Search local memories and skills by keyword.',
        'home.originNote': 'Trace a proposal, skill or session to its source.',

        'mode.manual': 'Manual review',
        'mode.auto': 'Fully automatic',
        'mode.paused': 'Automation paused',
        'mode.title': 'Review mode',
        'mode.pause': 'Pause automation',
        'mode.handoff': 'Automation paused for manual review. Check the activity and pending changes.',
        'mode.environment': 'The model or project dependencies changed or cannot be verified. Re-evaluate new tasks before reauthorizing.',
        'mode.resume': 'Resume automation',
        'mode.switch': 'Switch to manual',
        'mode.enable': 'Confirm and enable',
        'mode.restart': 'Confirm and resume',
        'mode.save': 'Save limits',
        'mode.daily': 'Daily review limit (1–20)',
        'mode.failure': 'Pause after consecutive failures (1–5)',
        'mode.cost': 'The daily cap covers both automatic and on-demand reviews. Cost depends on the model and record length.',
        'mode.rules': 'Only low-risk new memories with sufficient evidence can merge automatically. Export is limited to DSH. Other proposals and exceptions go to manual review.',
        'mode.usage': '{used}/{limit} reviews today · {failures}/{max} consecutive failures',
        'mode.limit': 'Daily limit reached. The count resets tomorrow.',
        'mode.unavailable': 'No independent DSH model is available. Start a new DSH session and ask it to run the following review in this scope.',
        'mode.issue': 'Resolve issue',
        'mode.recover': 'Check the status and resolve any problems before resuming, or switch to manual review.',
        'quick.today': 'Today',
        'quick.pending': 'Review tasks',
        'quick.feedbackPreview': 'Check your decision',
        'quick.feedbackConfirm': 'Decision saved',
        'quick.corrections': 'Repeated corrections',
        'quick.correctionPreview': 'Review decision',
        'quick.correctionConfirm': 'Decision saved',
        'corr.back': 'Back to corrections',
        'corr.saved': 'Saved',
        'corr.accept': 'Review improvement',
        'corr.ignore': 'Ignore this candidate',
        'corr.confirm': 'Confirm decision',
        'corr.check': 'Review follow-up',
        'corr.applicable': 'Applies',
        'corr.repeated': 'Repeated',
        'corr.adopted': 'Adopted',
        'corr.matched': 'Matched',
        'corr.provided': 'Provided',
        'corr.accepted': 'Accepted',
        'corr.true': 'Yes',
        'corr.false': 'No',
        'corr.null': 'Unknown',
        'corr.memory': 'Preference',
        'corr.rule': 'Project rule',
        'corr.skill': 'Skill',
        'corr.test': 'Regression test',
        'corr.lint': 'Check tool',
        'corr.exact': 'Repeated fingerprint',
        'corr.verify': 'Different fingerprints to check',
        'corr.caution': 'Check the original sessions. Fingerprints cannot establish meaning. Proposals and code changes need separate review.',
        'corr.suggest': 'Ask the host for a draft',
        'corr.context': 'Enter two approved summaries, one per line. Omit secrets.',
        'corr.authorize': 'Send these two summaries to the host model once',
        'corr.object': 'Object',
        'corr.constraint': 'Constraint',
        'corr.text': 'Suggested change',
        'corr.tooLong': 'Shorten the suggested change to {n} characters or fewer.',
        'corr.same': 'I verified the same project, object and lasting constraint in these sessions.',
        'corr.more': 'Other candidates',
        'corr.hit': ' · Fingerprint seen again',
        'corr.merge': ' · Check possible false match',
        'corr.miss': ' · Check possible missed match',
        'corr.empty': 'No new candidates in the last 30 days.',
        'corr.summary': '{independent} independent tasks · {repeated} repeats among {known} confirmed applicable outcomes · {unverified} unresolved',
        'quick.governInspect': 'Review sources',
        'quick.governPreview': 'Review change',
        'quick.governConfirm': 'Change recorded',
        'gov.staleReview': 'Check the version, scope and requested change. Refresh before retrying.',
        'gov.back': 'Back to knowledge',
        'gov.saved': 'Change recorded',
        'gov.refresh': 'Check the active version. Review any export changes separately.',
        'gov.confirmNote': 'Confirm only after checking the versions and scope. Export remains a separate step.',
        'gov.high': 'High risk. Verify the source text and the versions you can restore.',
        'gov.confirm': 'Confirm change',
        'gov.body': 'Edited text',
        'gov.reason': 'Reason for this change',
        'gov.preview': 'Preview change',
        'gov.source': 'Local content for review. Check applicability before merging. The first item is the merge target.',
        'gov.merge': 'Review merge',
        'gov.revise': 'Revise',
        'gov.demote': 'Lower priority',
        'gov.pause': 'Pause automatic recall',
        'gov.archive': 'Archive',
        'gov.resume': 'Remove override',
        'gov.restore': 'Restore version',
        'gov.negative': 'Repeated negative evidence',
        'gov.conflict': 'Possible conflict',
        'gov.expired': 'Expired',
        'gov.duplicate': 'Possible duplicate',
        'gov.stale': 'Check freshness',
        'gov.uncertain': 'Effect unknown',
        'gov.inspect': 'Review sources',
        'gov.sessions': '{n} independent sessions',
        'gov.more': 'Other suggestions',
        'gov.history': 'Changes and recovery',
        'quick.knowledge': 'Knowledge impact',
        'quick.unavailable': 'Unable to load. Check the store and your nebis version.',
        'quick.incomplete': 'Some records are incomplete. Counts may be low.',
        'task.location': 'Task directory · {project}',
        'task.home': 'Home directory only. Set panel.cwd in DSH to review a project.',
        'task.empty': 'No tasks await review in this project.',
        'task.legacy': 'Update nebis to review tasks here. This list is read-only.',
        'task.skip': 'Skip',
        'task.defer': 'Skip this delivery and leave acceptance unknown. New activity can bring it back.',
        'task.other': 'Other tasks',
        'task.sample': 'Random sample',
        'task.diagnostic': 'Diagnostic only',
        'task.recheck': 'New correction after review',
        'task.accepted': 'Pass',
        'task.rejected': 'Fail',
        'task.corrected': 'Needs correction',
        'task.again': 'Still awaiting review after correction',
        'task.pending': 'Awaiting review',
        'task.passed': 'Technical tests passed',
        'task.failed': 'Technical tests failed',
        'task.review': 'Review',
        'task.test': 'Testing',
        'task.default': 'General task',
        'task.bugfix': 'Bug fix',
        'task.simple-qa': 'Question',
        'task.complex-dev': 'Development',
        'task.notice': 'Confirm to record this decision for this task only. A correction keeps the task open.',
        'task.confirm': 'Confirm decision',
        'task.back': 'Back to tasks',
        'task.stale': 'Could not verify the review. Refresh the task list and check its status.',
        'impact.note': 'Last 30 days · Read-only. Associations do not establish cause. Task totals exclude tasks linked to multiple versions.',
        'impact.search': 'Find a name, version or task ID',
        'impact.all': 'All',
        'impact.attention': 'Needs review',
        'impact.empty': 'No matching knowledge versions.',
        'impact.active': 'Active',
        'impact.expired': 'Expired',
        'impact.unverified': 'Unverified',
        'impact.metrics': 'Sessions shown {exposed} · Read {read} · Verified adoptions {adopted}',
        'impact.tasks': 'Tasks {count} · Passed {acceptanceRatio} reviewed · Mixed versions {mixed}',
        'impact.attribution': 'Tasks shown {exposedTasks} · With read evidence {assignedReads} · Unassigned exposures {unattributed}',
        'impact.detail': 'Evidence and related tasks',
        'impact.signals': 'Tasks with failures {failed} · Corrected {corrected} · Recurrence in later sessions {recurrenceRatio}',
        'impact.cost': 'Tokens {tokens} · Review {humanMinutes} min · Maintenance {maintenanceMinutes} min',
        'impact.estimate': 'Estimated cost',
        'impact.scenario': 'Scenario cost',
        'impact.related': 'Latest single-version tasks ({n})',
        'impact.missing': 'Task details unavailable.',
        'impact.review-expiry': 'Check whether this guidance still applies',
        'impact.review-quality': 'Investigate the drop in quality',
        'impact.check-recurrence': 'Check why the issue returned after adoption',
        'impact.review-cost': 'Check rising costs',
        'impact.review-draft': 'Review the improvement draft',
        'impact.check-coverage': 'Check observation coverage',
        'impact.review-description': 'Review the skill description and read tracking',
        'impact.keep-monitoring': 'Continue monitoring',
        'impact.verify-version': 'Verify the historical version',
        'impact.collect-more-data': 'Collect more independent samples',
        'event.reflection': 'Reflection',
        'reflection.background': 'Automatic trigger · review due',
        'reflection.manual': 'Started manually',
        'reflection.success': 'Completed',
        'reflection.failed': 'Failed',
        'reflection.cancelled': 'Cancelled',
        'reflection.detail': '{tokens} tokens · {duration} ms · {count} drafts',
        'reflection.today': 'Last 24 hours · {attempts} reflections · {tokens} tokens · {basis} {cost}',
        'reflection.unknown': 'Missing usage for {unknown} · Unpriced attempts {unpriced}',
        'quick.tasks': 'Tasks in the last 24 hours · {n}',
        'quick.batch': 'Records awaiting review · {n}',
        'quick.progress': 'Next review · {n}/{limit} sessions',
        'quick.learnable': '{n} learnable',
        'quick.feedback': '{n} awaiting feedback',
        'quick.due': 'Review due',
        'quick.degraded': 'Some figures are unavailable',
        'quick.versionMismatch': 'The nebis plugin is {plugin} but the CLI is {cli}. Upgrade both to the same version.',
        'quick.review': 'Review next proposal',
        'quick.search': 'Search experience',
        'quick.query': 'Search memories and skills',
        'quick.searchExpired': 'Knowledge has changed. Search again for current results.',
        'quick.submit': 'Search',
        'quick.none': 'No matching experience found.',
        'quick.doctor': 'Check status',
        'quick.receiptReview': 'Review this delivery',
        'receipt.label': 'DSH · User store',
        'receipt.waiting': 'No record received for this turn yet',
        'receipt.recording': 'Recording',
        'receipt.recorded': 'Recorded',
        'receipt.skipped': 'Skipped',
        'receipt.failed': 'Recording failed',
        'receipt.unknown': 'Recording status unknown',
        'receipt.clean': 'This turn had no errors, corrections, or measurements. Recording every turn is off.',
        'receipt.start': 'Could not start nebis. Check the command path and execution permissions.',
        'receipt.exit': 'The command stopped with an error. Check the user store permissions.',
        'receipt.timeout': 'Write timed out. Check the queue before retrying.',
        'receipt.unconfirmed': 'No valid queue confirmation. Check the CLI version and command arguments.',
        'receipt.session': 'DSH did not provide a session ID.',
        'receipt.check': 'Check recording',
        'receipt.first': 'First eligible turn observed in this profile',
        'receipt.none': 'No eligible turn observed yet',
        'receipt.counts': 'Since this plugin started · Skipped {skipped} · Missing turn ends {missing}',
        'receipt.noCount': 'unknown',
        'diagnosis.live': 'Received DSH records',
        'diagnosis.configured': 'Configured',
        'diagnosis.configured-never-triggered': 'Configured, no recent records',
        'diagnosis.present-but-unconfigured': 'Not configured',
        'diagnosis.plugin-not-installed': 'Plugin not detected in this environment',
        'diagnosis.plugin-installed-unconfigured': 'Installed, not configured',
        'diagnosis.absent': 'Not detected',
        'diagnosis.installation': 'Installation check',
        'diagnosis.details': 'Diagnostic details',
        'quick.health': '{recorded} records · Last seen {last} · Version {version}',
        'quick.more': 'More',
        'quick.reflect': 'Reflect now',
        'quick.model': 'Reflection sends condensed records to the model selected in DSH and uses model credits.',
        'quick.history': 'Activity history',
        'quick.empty': 'No activity yet.',
        'quick.undo': 'Undo memory',
        'quick.reason': 'Why should this new memory be removed?',
        'quick.confirm': 'Confirm undo',
        'quick.undone': 'Memory undone. Check the DSH export before your next session.',
        'quick.stale': 'This memory is no longer eligible for undo.',
        'quick.failed': 'The operation failed. Check status and try again.',
        'quick.preview': 'Preview DSH export',
        'quick.effect': 'Confirmation writes the changes below to DSH only. Future DSH sessions will read the updated skills and memories.',
        'quick.apply': 'Confirm DSH export',
        'quick.applied': 'Applied {n} changes to DSH.',
        'quick.conflict': 'Resolve these conflicts and preview again before exporting.',
        'quick.unchanged': 'No changes to export.',
        'quick.memory': 'Memories included {rendered}/{entries} · Omitted {dropped} · Truncated {truncated}',
        'quick.create': 'Create',
        'quick.update': 'Update',
        'quick.remove': 'Remove',
        'phase.reading': 'Reading records…',
        'phase.analyzing': 'Analyzing records…',
        'phase.filing': 'Filing proposals…',
        'phase.closing': 'Closing batch…',
        'phase.exporting': 'Exporting to DSH…',
        'event.review': 'Review',
        'event.merged': 'Proposal merged',
        'event.skipped': 'Skipped',
        'event.exported': 'Exported to DSH',
        'event.rollback': 'Memory undone',
        'event.error': 'Error',
        'event.paused': 'Paused',
        'event.auto': 'Automation enabled',
        'event.manual': 'Manual review enabled',
        'state.live': 'Live',
        'state.failed': 'Update failed',
        'state.polling': 'polling',
        'state.updated': 'updated {t}',
        window: 'Last {n} days',
        'unit.day': 'day',
        'unit.days': 'days',

        'summary.single': '1 proposal to review',
        'pending.underDay': 'Under 1 day',
        'act.reasonReview': 'View issue',
        'summary.pending': '{n} proposals to review',
        'summary.none': 'No pending proposals',
        'summary.oldest': 'Oldest · {d} {unit}',

        'section.flow': 'Activity',
        'stage.capture': 'Conversations',
        'stage.reflection': 'Reviews',
        'stage.gate': 'Proposals',
        'stage.consumption': 'Skill usage',
        'unit.turns': 'turns',
        'unit.batches': 'batches',
        'unit.proposals': 'proposals',
        'unit.skills': 'skills',
        'rate.learnable': '{rate} learnable',
        'rate.merged': '{rate} merged',
        'rate.read': '{rate} read',
        'rate.perBatch': '{n} proposals per productive batch',
        'line.learnable': '{n} learnable',
        'line.notLearnable': '{n} not learnable',
        'line.unreadable': '{n} unreadable',
        'line.productive': '{n} productive',
        'line.empty': '{n} empty',
        'line.merged': '{n} merged',
        'line.rolled': '{n} rolled back',
        'line.rejected': '{n} rejected',
        'line.read': '{n} read',
        'line.never': '{n} never read',
        'flow.more': '+{n} more',
        'flow.nothing': 'no turn has been recorded yet — run `nebis doctor` to see what is wired',
        'warn.dropped': '{n} dropped, not recorded ({reasons})',
        'warn.undecided': 'batches with no recorded outcome: {n}',
        'warn.unreadable': 'batch files that could not be read: {n}',
        'warn.forced': '{n} merged with --force',
        'warn.autoMerged': 'of those, {n} automatically (AUTO_MERGE_MEMORY_ADD)',
        'legend.note': 'bar width is a share, not an amount',
        'legend.decided': 'the rate counts every proposal that was decided',
        'flow.outside': '{n} submitted before this reporting period',

        'memory.title': 'memory',
        'memory.active': '{n} active',
        'memory.scheduled': '{n} scheduled',
        'memory.expired': '{n} expired',
        'memory.retired': '{n} retired',
        'memory.rolled_back': '{n} rolled back',
        'memory.superseded': '{n} superseded',
        'memory.proposed': '{n} waiting',
        'memory.note': 'expired: its date passed and nobody retired it · retired: a person stopped it',

        'section.pending': 'Pending proposals',
        'th.verdict': 'Merge check',
        'th.object': 'what it proposes',
        'th.id': 'id',
        'pending.wouldPass': 'Ready to merge',
        'pending.noClaim': 'no text',
        'scope.skill': 'skill',
        'scope.memory': 'memory',
        'scope.preset': 'preset',
        'action.add': 'new',
        'action.amend': 'amend',
        'action.retire': 'retire',
        'action.config': 'config',
        'risk.high': 'high risk',
        'risk.medium': 'medium risk',
        'risk.low': 'low risk',
        'status.proposed': 'waiting',
        'status.pending': 'waiting',
        'act.applies': 'applies',
        'confidence.high': 'confidence: high',
        'confidence.medium': 'confidence: medium',
        'confidence.low': 'confidence: low',
        'confidenceWord.high': 'high',
        'confidenceWord.medium': 'medium',
        'confidenceWord.low': 'low',
        'status.merged': 'merged',
        'status.rejected': 'refused',
        'status.rolled_back': 'rolled back',
        'veto.unreadable': 'could not be judged',
        'veto.risk': 'blocked by the risk table',
        'veto.gate': 'blocked by the replay gate',
        'veto.target': 'the target moved',
        'veto.rule': 'blocked by a structural rule',
        'trace.close': 'hide',
        'trace.claim': 'claim',
        'trace.risk': 'risk',
        'trace.status': 'status',
        'trace.evidence': 'evidence',
        'trace.merge': 'became',
        'trace.reads': 'reads',
        'trace.readsLast': 'last {t}',
        'trace.history': 'ledger',
        'trace.warnings': 'warnings',
        'trace.gaps': 'gaps',
        'trace.observed': 'observed',
        'trace.unobserved': 'not in the retained queue',
        'trace.loading': 'reading the chain…',
        'trace.memory': 'memory',
        'merge.live': 'this body is live',
        'merge.replaced': 'replaced or unknown',
        'act.review': 'Review',
        'act.reject': 'Refuse',
        'act.trace': 'Source',
        'act.reading': 'reading the proposal…',
        'act.title.approve': 'Review proposal · {id}',
        'act.title.reject': 'refuse {id}',
        'act.claim': 'claim',
        'act.change': 'what it changes',
        'act.evidence': 'evidence',
        'act.measured': 'measured by replay',
        'act.measuredMeta': '{card} · scored by {score} · {runs} runs',
        'act.baseline': 'baseline',
        'act.candidate': 'candidate',
        'act.body': 'the body that would be written',
        'act.bodyIsClaim': 'the claim above — it is written as the memory entry',
        'act.bodyRetire': 'no body — the entry it names is marked retired',
        'act.none': 'no body — this change writes no new text',
        'act.command': 'the command this runs',
        'act.warnings': 'warnings',
        'act.notPending': 'this proposal is no longer waiting for a decision — it is {bucket}',
        'act.gone': 'this proposal is no longer waiting for a decision',
        'act.blocked': 'the gate would refuse this now, and this page has no way to force it — if it should not stay, refuse it here',
        'act.blockedSettle': 'merging would not merge it: the kernel refuses this and moves the proposal to rejected, with its own sentence as the reason. This page has no --force; what is left to decide here is whether to refuse it in your own words.',
        'act.blockedUnknown': 'the kernel could not judge this proposal, so this page does not offer to merge it. You can still refuse it in your own words.',

        'act.confirm': 'confirm and merge',
        'act.cancel': 'cancel',
        'act.reason': 'your reason — it is stored as your own words, and shown to whoever reads this proposal next',
        'act.reasonNeed': 'write a reason first',
        'act.confirmReject': 'confirm the refusal',
        'act.busy': 'working…',
        'act.refused': 'the kernel refused it',
        'act.retry': 'try again',
        'act.noEvidence': 'no evidence recorded',
        'act.seen': 'seen {n}× ({split})',
        'act.never': 'never observed',

        'outcome.merged': '{id} was merged ({risk})',
        'outcome.rejected': '{id} was refused',
        'outcome.reason': 'your reason: {reason}',
        'outcome.dismiss': 'dismiss',
        'outcome.notMerged': '{id} was not merged',
        'outcome.notRefused': '{id} was not refused',


        'section.more': 'more',
        'more.refused': '{n} refused',
        'section.refusals': 'why things were refused',
        'refusals.none': 'nothing has been refused in this window',
        'refusals.unknown': 'unclassified',
        'refusals.times': '{n} refusal(s)',
        'tone.expected': 'normal filtering',
        'tone.defect': 'the evidence does not line up',
        'tone.policy': 'a structural rule',
        'tone.unknown': 'unclassified',
        'section.tools': 'turns by tool',
        'tools.tool': 'tool',
        'tools.turns': 'turns',
        'tools.failed': 'failed',
        'tools.corrections': 'corrections',
        'section.history': 'before the retained window',
        'history.none': 'nothing has been pruned yet, so no window has been lost to retention',
        'line.history': '{from} … {to} · {records} turns · {learnable} learnable · {batches} batches ({productive} productive)',
        'coverage.lower': 'these counts are a lower bound',
        'coverage.queue': 'queue data from {d}',
        'coverage.usage': 'usage records from {d}',
        'coverage.batches': 'batch data from {d}',
        'coverage.pruned': 'the queue holds nothing inside this window; earlier days were pruned',
        'coverage.noQueue': 'the store holds no queued turns at all',
        'section.warnings': 'files that could not be read',
        'kernel.english': 'written by the kernel in its own words, in English — the kernel has one vocabulary for its diagnostics',

        'section.details': 'technical details',
        'details.kernel': 'kernel',
        'details.revision': 'revision',
        'details.store': 'store',
        'details.scope': 'scope',
        'details.generated': 'generated',
        'details.watcher': 'watcher',
        'details.retention': 'retained',
        'details.retentionValue': 'queue {q}d · replay {r}d · batches {b}d · usage {u}d',
        'details.command': 'the same numbers in a terminal',
        'details.boundary': 'this is one machine’s data',
        'scope.user': 'user store',
        'scope.project': 'project store',

        'next.title': 'next',
        'next.reflect': 'run {cmd} in a new session — {n} records are waiting in the open batch',
        'next.export': 'run {cmd} so what was just merged is read by the next session',
        'next.close': 'run {cmd} to close the batch — it produced {n} proposals',
        'next.closeUnknown': 'run {cmd} to close the batch',
        'next.closeEmpty': 'this batch has produced no proposal yet: run nebis reflect again, or close it with {cmd}',
        'next.unplaced': '{n} proposals have no readable time, so whether they belong to this batch is unknown',
        'next.inProject': 'run it inside {label} — a project command run elsewhere acts on another store',
        'next.projectDir': 'the project directory',


        'filter.label': 'show proposals by the verdict they would get now',
        'filter.all': 'All',
        'filter.pass': 'Ready',
        'filter.refused': 'Blocked',
        'filter.none': 'no proposal matches this filter',

        'chain.title': 'Source lookup',
        'chain.label': 'Find by',

        'chain.hint': 'proposal id, skill name or session id',
        'chain.open': 'look up',
        'chain.close': 'close',
        'chain.back': 'back',
        'chain.kind.proposal': 'proposal',
        'chain.kind.skill': 'skill',
        'chain.kind.session': 'session',
        'skill.live': 'live',
        'skill.description': 'description',
        'skill.readsWindow': '{n} in the usage window',
        'skill.shadowed': 'shadowed here, never loaded',
        'skill.versions': 'versions',
        'skill.noVersions': 'none stored: written before version files, or by hand',
        'skill.proposals': 'proposals that touched it',
        'skill.bytes': '{n} bytes',
        'skill.never': 'never read',
        'session.earlier': '{n} earlier turns are not shown',
        'lifecycle.active': 'active',
        'lifecycle.scheduled': 'scheduled',
        'lifecycle.expired': 'expired',
        'lifecycle.retired': 'retired',
        'lifecycle.rolled_back': 'rolled back',
        'lifecycle.superseded': 'superseded',
        'lifecycle.proposed': 'proposed',
        'lifecycle.unreadable': 'unreadable',
        'close.done': 'closed',
        'close.cancelled': 'cancelled',

        'session.learnable': 'carried a learnable signal',
        'session.turns': 'turns',
        'session.batches': 'batches',
        'session.proposals': 'proposals citing it',
        'session.open': 'open',
        'session.produced': 'produced {n}',
        'trace.reason': 'reason',
        'trace.refusal': 'refusal',
        'trace.forced': 'forced',
        'trace.autoMerged': 'auto-merged',

        'recent.title': 'Recent decisions',
        'recent.more': '{n} more in this window',
        'recent.when': 'decided',
        'recent.decision': 'decision',

        'act.kind': 'kind',
        'act.tags': 'tags',
        'act.appliesFrom': 'applies from {d}',
        'act.appliesThrough': 'applies through {d}',
        'act.confidence': 'confidence',
        'act.declared': 'declared {w}',
        'act.derived': 'the kernel computes {w}',
        'act.refuseHere': 'refuse this one',
        'act.why': 'why this verdict',
        'why.title': 'what the kernel says about this one',
        'why.pass': 'nothing in the risk table or the replay gate refuses it: proposal accept would apply it',
        'why.refused': 'refused — the sentence below is the kernel’s own reason',
        'why.unjudged': 'the kernel could not judge it, so accept refuses it before any gate',
        'why.category': 'kind of no',
        'why.advice': 'what to do',
        'why.settled': 'already decided: this is what happened, not a prediction',
        'team.title': 'Team ledger',
        'team.load': 'read the team ledger',
        'team.reload': 'read it again',
        'team.note': 'a separate document, written by nebis-ledger merge — never added to the numbers above',
        'team.none': 'no team ledger is configured: point panel.ledger at the file nebis-ledger merge --out wrote',
        'team.file': 'read from',
        'team.window': 'window {d}d from {since} · {n} report(s)',
        'team.records': 'records',
        'team.learnable': '{n} learnable',
        'team.skills': 'skills',
        'team.read': '{n} read · {m} never read',
        'team.proposals': 'proposals',
        'team.merges': 'merged {n} · rejected {m}',
        'team.accept': 'accept rate',
        'team.trend': 'per ISO week',
        'team.evidence': 'evidence',
        'team.week': 'week',
        'team.mergesColumn': 'merges',
        'team.rollbacks': 'rollbacks',
        'team.lower': '{n} report(s) refused — this account is a lower bound',


        loading: 'reading the store…',
        'error.title': 'the store could not be read',
        'error.stale': 'the store could not be read again — this is the last report that was read',
        'error.hint': 'Run `nebis doctor` to see what is wired.',
        'error.notJson': 'the host answered with something that is not JSON',
        'error.noRevision': 'the host did not answer the revision route',
        'error.reportFailed': 'the report could not be read',
        'error.proposalFailed': 'the proposal could not be read',
        'error.traceFailed': 'the chain could not be read',
        'error.language': 'the report keeps coming back in another language',
        'nav.assets': 'Assets',
        'assets.title': 'AI Asset Library',
        'assets.loading': 'Reading the asset library…',
        'assets.failed': 'The asset library could not be read',
        'assets.retry': 'Retry',
        'assets.realBadge': 'Local store',
        'assets.addManual': '+ Add manually',
        'assets.importBtn': 'Import chat',
        'assets.monthlyCard': 'Monthly card',
        'assets.statTotal': 'Saved assets',
        'assets.statTotalSub': '{rules} rules · {playbooks} playbooks',
        'assets.statReuse': 'Reused in {days}d',
        'assets.statReuseSub': '{total} total{mem}',
        'assets.statReuseMem': ' (incl. {n} bundle reads)',
        'assets.statPending': 'To capture',
        'assets.statPendingSub': 'From corrections and proposals',
        'assets.statVerified': 'With verification',
        'assets.statVerifiedSub': 'of {total} assets',
        'assets.tab.assets': 'My assets',
        'assets.tab.pending': 'To capture',
        'assets.tab.team': 'Team & sharing',
        'assets.cat.all': 'All',
        'assets.cat.dev': 'Dev',
        'assets.cat.doc': 'Docs',
        'assets.cat.review': 'Review',
        'assets.cat.comms': 'Comms',
        'assets.cat.general': 'General',
        'assets.kind.all': 'All types',
        'assets.kind.rule': 'Rule / guidance',
        'assets.kind.playbook': 'Playbook / SOP',
        'assets.searchPh': 'Search title or body…',
        'assets.kindRule': 'Rule',
        'assets.kindPlaybook': 'Playbook',
        'assets.tier.T3': 'Verified',
        'assets.tier.T2': 'Examples verified',
        'assets.tier.T1': 'Evidence-backed',
        'assets.tier.T0': 'Manually added',
        'assets.reuse': 'Reused {n} times{last}',
        'assets.reuseLast': ' · last {when}',
        'assets.today': 'today',
        'assets.yesterday': 'yesterday',
        'assets.daysAgo': '{n}d ago',
        'assets.copyAi': 'Copy for AI',
        'assets.copied': 'Copied',
        'assets.copyFailed': 'Copy failed',
        'assets.invalidCapture': 'The capture is too long or has an invalid field',
        'assets.dismissedLocal': 'Hidden in this view only — nothing was written',
        'assets.undefer': 'Show again',
        'assets.details': 'Details',
        'assets.collapse': 'Collapse',
        'assets.before': 'Before (AI answer)',
        'assets.after': 'After (expected answer)',
        'assets.audit': 'Trust & audit',
        'assets.copyShare': 'Copy share card',
        'assets.copyCmd': 'Copy command',
        'assets.downloadDraft': 'Download draft JSON',
        'assets.downloaded': 'Downloaded {name}',
        'assets.accept': 'Accept into library',
        'assets.defer': 'Later',
        'assets.dismiss': 'Not needed',
        'assets.askAi': 'Copy for AI to refine',
        'assets.titleLabel': 'One-line title',
        'assets.bodyLabel': 'Reusable rule or playbook',
        'assets.beforeOpt': 'Before example (optional)',
        'assets.afterOpt': 'After example (optional)',
        'assets.saveDraft': 'Save as pending proposal',
        'assets.cancel': 'Cancel',
        'assets.close': 'Close',
        'assets.manualTitle': 'Add an asset manually',
        'assets.manualHint': 'Works for any closed or web AI tool. Saving creates a pending proposal; it is not merged into memory or skills automatically.',
        'assets.importTitle': 'Paste a chat snippet',
        'assets.importHint': 'Paste a correction or excerpt from any AI chat to queue it under “To capture”.',
        'assets.importLabel': 'Chat excerpt',
        'assets.importHost': 'Source tool (optional)',
        'assets.importSubmit': 'Add to capture queue',
        'assets.emptyAssetsTitle': 'No matching assets yet',
        'assets.emptyAssetsDesc': 'Try “To capture” for conversation leads, or use “+ Add manually”.',
        'assets.emptyPendingTitle': 'Nothing to capture right now',
        'assets.emptyPendingDesc': 'When you repeatedly correct an AI in the same way, the lead appears here.',
        'assets.teamShareable': 'Ready to recommend',
        'assets.teamCatalog': 'Team library',
        'assets.teamImport': 'Queue for review',
        'assets.teamCopyCard': 'Copy share card',
        'assets.teamNotConfiguredTitle': 'No team library configured',
        'assets.teamNotConfiguredDesc': 'Set NEBIS_TEAM_DIR or TEAM_DIR in .nebis/config.json to show team-shared playbooks and rules.',
        'assets.teamEmptyTitle': 'The team library has no published assets yet',
        'assets.mgrSummary': 'Efficiency & audit overview (manager view)',
        'assets.digestTitle': 'My AI asset monthly report',
        'assets.digestCopyMd': 'Copy Markdown report',
        'assets.digestTopTitle': 'Top 3 by reuse',
        'assets.evidenceTitle': 'Evidence',
        'assets.noEvidence': 'No session evidence linked',
        'assets.toastCaptured': 'Saved as a pending proposal — it still needs review',
        'assets.toastCopied': 'Copied',
        'assets.toastTeamAdded': 'Added to “To capture” as a pending proposal',
        'assets.captureFailed': 'Could not save the capture',
        'assets.saving': 'Saving…',
        'assets.needTitleBody': 'Please enter both a title and a body',
        'assets.needPaste': 'Please paste some text first',
        'assets.reason': 'Why this was captured',
        'assets.reviewBeforeAccept': 'Read the full proposal before accepting it.',
        'assets.deferred': 'Deferred',
        'assets.noShareReady': 'No assets meet the sharing checklist yet.',
        'assets.refinePrompt': 'Distill this AI conversation correction into one reusable rule (short title, concise constraint under 200 chars, category):\n\nSource: {tool}\nContent: {body}',
        'assets.shareType': 'Type',
        'assets.shareVerification': 'Verification',
        'assets.shareReuse': 'Reused',
        'assets.shareExample': 'Before / after',
        'assets.evidenceMore': '+{n} more',
        'assets.digestLine': '{total} saved assets · {reuses} reuses in {days}d · {pending} to capture',
        'assets.digestEmpty': 'No assets yet',
        'assets.teamAuditKernel': 'Kernel',
        'assets.teamAuditScope': 'Scope',
        'assets.teamAuditQueue': 'Queue records ({days}d)',
        'assets.teamAuditTokensIn': 'Tokens in',
        'assets.teamAuditTokensOut': 'Tokens out',
        'assets.teamAuditUsage': 'Usage rows',
        'assets.teamAuditReads': 'nebis-memory reads ({days}d)',
        'assets.teamAuditMerged': 'Merged proposals',
        'assets.teamAuditBatch': 'Open batch',
        'assets.teamAuditStore': 'Store',
        'assets.teamAuditNone': 'none',
        'assets.notAvailable': 'The installed nebis CLI does not offer `ui` yet. Upgrade @nebis/cli and @nebis/dsh to the same version.',
      },
      zh: {
        'tab.label': 'nebis',
        title: 'nebis',
        subtitle: '提案收件箱',
        'nav.label': '工作区',
        'nav.inbox': '待办',
        'nav.knowledge': '知识',
        'nav.activity': '活动',
        'nav.browse': '浏览知识',
        'home.title': '记忆与技能',
        'home.reset': '查看全部提案',
        'home.noMatch': '当前筛选没有匹配的提案。',
        'home.unknown': '有待办信息暂时无法读取',
        'home.limit': '今日复盘已达上限',
        'home.tasks': '{n} 项任务待验收',
        'home.export': '有更新待应用到 DSH',
        'home.reflect': '有记录可以复盘',
        'home.clear': '待办已处理完',
        'home.empty': '等待第一条对话记录',
        'home.emptyNote': '检查 DSH 接入状态，确认能否收到对话记录。',
        'home.problem': '复盘需要处理',
        'home.pause': '自动复盘已暂停',
        'home.pauseNote': '仍在记录对话。恢复后会继续处理符合条件的批次。',
        'home.exportNote': '先预览变更，确认后再写入 DSH。',
        'home.count': '{n} 条可合并',
        'home.blockCount': '{n} 条暂不可合并',
        'home.waiting': '提案 · {n}',
        'home.noAction': '新提案和待验收任务会出现在这里。',
        'home.reviewTasks': '先核对任务与测试结果，再确认验收结论。',
        'home.refresh': '刷新结果',
        'home.openActivity': '查看活动',
        'home.loading': '正在检查待办…',
        'home.unavailable': '请配置 DSH 模型，或在新会话中复盘。',
        'home.activityNote': '查看复盘记录、用量和应用结果。',
        'home.findNote': '按关键词查找本地记忆和技能。',
        'home.originNote': '按提案编号、技能名或会话编号追溯来源。',

        'mode.manual': '人工审阅',
        'mode.auto': '全自动',
        'mode.paused': '自动化已暂停',
        'mode.title': '审阅模式',
        'mode.pause': '暂停自动化',
        'mode.handoff': '自动化已暂停，请人工核对活动记录与待审变更。',
        'mode.environment': '模型或项目依赖已变化或无法核实。请用新任务重新评估，再决定是否授权恢复。',
        'mode.resume': '恢复自动化',
        'mode.switch': '切回人工审阅',
        'mode.enable': '确认开启全自动',
        'mode.restart': '确认恢复自动化',
        'mode.save': '保存上限',
        'mode.daily': '每日复盘上限（1–20 次）',
        'mode.failure': '连续失败后暂停（1–5 次）',
        'mode.cost': '自动和手动复盘共用每日上限，实际费用取决于模型和记录长度。',
        'mode.rules': '仅自动合并风险低、证据充分的新增记忆，仅导出到 DSH。其他提案和异常交由人工审阅。',
        'mode.usage': '今日复盘 {used}/{limit} 次 · 连续失败 {failures}/{max} 次',
        'mode.limit': '今日已达上限，明天重新计数。',
        'mode.unavailable': '当前没有可独立运行的 DSH 模型。请新开 DSH 会话，让它在当前作用域执行以下复盘指令。',
        'mode.issue': '处理问题',
        'mode.recover': '请检查状态并解决问题后再恢复，也可以切回人工审阅。',
        'quick.today': '今日概况',
        'quick.pending': '任务验收',
        'quick.feedbackPreview': '核对验收结果',
        'quick.feedbackConfirm': '验收已记录',
        'quick.corrections': '重复纠正',
        'quick.correctionPreview': '核对改进建议',
        'quick.correctionConfirm': '已记录决定',
        'corr.back': '返回纠正列表',
        'corr.saved': '已保存',
        'corr.accept': '审阅改进',
        'corr.ignore': '忽略本条',
        'corr.confirm': '确认决定',
        'corr.check': '核对复发',
        'corr.applicable': '规则适用',
        'corr.repeated': '同类复发',
        'corr.adopted': '已采用',
        'corr.matched': '匹配',
        'corr.provided': '已提供',
        'corr.accepted': '验收通过',
        'corr.true': '是',
        'corr.false': '否',
        'corr.null': '未知',
        'corr.memory': '偏好记忆',
        'corr.rule': '项目规则',
        'corr.skill': '固定操作技能',
        'corr.test': '补回归测试',
        'corr.lint': '检查工具',
        'corr.exact': '多次出现相同指纹',
        'corr.verify': '不同指纹待核对',
        'corr.caution': '请核对原会话，指纹无法证明含义相同。提案、代码和配置变更需另行审阅。',
        'corr.suggest': '请宿主辅助归类',
        'corr.context': '填写两条允许发送的摘要，每行一条，请勿包含敏感信息。',
        'corr.authorize': '仅本次授权发送两条摘要给宿主模型',
        'corr.object': '适用对象',
        'corr.constraint': '约束条件',
        'corr.text': '拟修改内容',
        'corr.tooLong': '请将拟修改内容缩短至 {n} 个字符以内。',
        'corr.same': '已核实这些会话针对同一项目、对象和长期约束。',
        'corr.more': '其他候选',
        'corr.hit': ' · 指纹再现',
        'corr.merge': ' · 疑似误合并',
        'corr.miss': ' · 疑似漏匹配',
        'corr.empty': '近 30 天暂无新候选。',
        'corr.summary': '独立任务 {independent} 项 · 适用且有反馈 {known} 项，其中复发 {repeated} 项 · 待核实 {unverified} 项',
        'quick.governInspect': '核对知识来源',
        'quick.governPreview': '核对知识变更',
        'quick.governConfirm': '已记录知识变更',
        'gov.staleReview': '请检查版本、范围和改动内容，刷新后再试。',
        'gov.back': '返回知识效果',
        'gov.saved': '已记录知识变更',
        'gov.refresh': '请核对生效版本，导出变更需另行预览。',
        'gov.confirmNote': '核对版本和适用范围后再确认。导出需要另行审阅。',
        'gov.high': '高风险操作。请核实来源正文和可恢复版本。',
        'gov.confirm': '确认知识变更',
        'gov.body': '修订后完整内容',
        'gov.reason': '改动原因',
        'gov.preview': '预览知识变更',
        'gov.source': '以下是本地存储的内容。合并前核实适用条件，第一项为合并目标。',
        'gov.merge': '审阅合并',
        'gov.revise': '修订',
        'gov.demote': '降权',
        'gov.pause': '暂停自动召回',
        'gov.archive': '归档',
        'gov.resume': '恢复原策略',
        'gov.restore': '恢复旧版',
        'gov.negative': '多次出现负面证据',
        'gov.conflict': '疑似冲突',
        'gov.expired': '已过期',
        'gov.duplicate': '疑似重复',
        'gov.stale': '核对时效',
        'gov.uncertain': '效果不明',
        'gov.inspect': '查看来源',
        'gov.sessions': '{n} 个独立会话',
        'gov.more': '其他治理建议',
        'gov.history': '变更与恢复',
        'quick.knowledge': '知识效果',
        'quick.unavailable': '无法读取，请检查存储库和 nebis 版本。',
        'quick.incomplete': '部分记录不完整，统计可能偏低。',
        'task.location': '任务目录 · {project}',
        'task.home': '仅查询主目录。可在 DSH 的 panel.cwd 中设置要验收的项目目录。',
        'task.empty': '当前项目没有待验收任务。',
        'task.legacy': '升级 nebis 后可在此验收，当前列表仅供查看。',
        'task.skip': '跳过',
        'task.defer': '本次跳过，验收保持未知。任务有新活动时可再次核对。',
        'task.other': '其他任务',
        'task.sample': '随机抽样',
        'task.diagnostic': '仅作诊断',
        'task.recheck': '验收后有新纠正，请复核',
        'task.accepted': '通过',
        'task.rejected': '未通过',
        'task.corrected': '需纠正',
        'task.again': '纠正后待验收',
        'task.pending': '待验收',
        'task.passed': '技术测试通过',
        'task.failed': '技术测试未通过',
        'task.review': '审阅任务',
        'task.test': '测试任务',
        'task.default': '常规任务',
        'task.bugfix': '修复问题',
        'task.simple-qa': '问答',
        'task.complex-dev': '开发任务',
        'task.notice': '确认后仅为这项任务记录验收结果。选择需纠正后，任务仍待验收。',
        'task.confirm': '确认记录',
        'task.back': '返回任务列表',
        'task.stale': '无法核实验收结果，请刷新列表核对任务状态。',
        'impact.note': '近 30 天 · 只读。关联不能证明因果。任务统计不含同时关联多个版本的任务。',
        'impact.search': '搜索名称、版本或任务编号',
        'impact.all': '全部',
        'impact.attention': '需维护',
        'impact.empty': '暂无匹配的知识版本。',
        'impact.active': '生效中',
        'impact.expired': '已过期',
        'impact.unverified': '版本待核实',
        'impact.metrics': '注入 {exposed} 个会话 · 读取 {read} 个会话 · 凭证采用 {adopted} 次',
        'impact.tasks': '单版本任务 {count} 项 · 验收通过 {acceptanceRatio} · 混合版本 {mixed} 项',
        'impact.attribution': '曝光任务 {exposedTasks} 项 · 有读取凭证 {assignedReads} 项 · 归属不明的曝光 {unattributed} 次',
        'impact.detail': '证据与关联任务',
        'impact.signals': '出现失败 {failed} 项 · 纠正 {corrected} 项 · 后续会话复发 {recurrenceRatio}',
        'impact.cost': 'Token {tokens} · 人工审阅 {humanMinutes} 分钟 · 维护 {maintenanceMinutes} 分钟',
        'impact.estimate': '估算费用',
        'impact.scenario': '情景费用',
        'impact.related': '最近关联的单版本任务（{n}）',
        'impact.missing': '暂无关联任务明细。',
        'impact.review-expiry': '核实有效期和适用条件',
        'impact.review-quality': '检查质量下降的原因',
        'impact.check-recurrence': '复查采用后问题再次出现的原因',
        'impact.review-cost': '核查成本上升的原因',
        'impact.review-draft': '复核改进草稿',
        'impact.check-coverage': '补充观测证据',
        'impact.review-description': '检查技能描述和读取记录',
        'impact.keep-monitoring': '继续观察',
        'impact.verify-version': '核实历史版本',
        'impact.collect-more-data': '补充独立样本',
        'event.reflection': '复盘详情',
        'reflection.background': '达到复盘条件，后台触发',
        'reflection.manual': '手动发起',
        'reflection.success': '已完成',
        'reflection.failed': '失败',
        'reflection.cancelled': '已取消',
        'reflection.detail': 'Token {tokens} · 耗时 {duration} 毫秒 · 草稿 {count} 条',
        'reflection.today': '近 24 小时复盘 {attempts} 次 · Token {tokens} · {basis} {cost}',
        'reflection.unknown': '用量未知 {unknown} 次 · 未计价 {unpriced} 次',
        'quick.tasks': '近 24 小时 {n} 项任务',
        'quick.batch': '{n} 条记录待复盘',
        'quick.progress': '下次复盘进度 {n}/{limit} 个会话',
        'quick.learnable': '可学习 {n} 条',
        'quick.feedback': '待反馈 {n} 项',
        'quick.due': '已到复盘时间',
        'quick.degraded': '部分数据暂不可用',
        'quick.versionMismatch': 'nebis 插件为 {plugin}，CLI 为 {cli}，请将两者升级到同一版本。',
        'quick.review': '审阅下一条',
        'quick.search': '搜索经验',
        'quick.query': '搜索记忆和技能',
        'quick.searchExpired': '记忆或技能已有变化，请重新搜索。',
        'quick.submit': '搜索',
        'quick.none': '未找到相关经验。',
        'quick.doctor': '检查状态',
        'quick.receiptReview': '验收本次交付',
        'receipt.label': 'DSH · 用户库',
        'receipt.waiting': '尚未收到本轮记录',
        'receipt.recording': '正在记录',
        'receipt.recorded': '已记录',
        'receipt.skipped': '已跳过',
        'receipt.failed': '记录失败',
        'receipt.unknown': '记录状态未知',
        'receipt.clean': '本轮没有错误、纠正或测量数据，配置未开启逐轮记录。',
        'receipt.start': '无法启动 nebis，请检查命令路径和执行权限。',
        'receipt.exit': '命令异常退出，请检查用户库写入权限。',
        'receipt.timeout': '写入超时，请先核对队列，避免重复记录。',
        'receipt.unconfirmed': '未取得有效入队确认，请检查 CLI 版本和命令参数。',
        'receipt.session': 'DSH 未提供会话标识。',
        'receipt.check': '检查记录',
        'receipt.first': '当前配置首次观测到的应写轮次',
        'receipt.none': '尚未观测到应写轮次',
        'receipt.counts': '插件本次启动后 · 跳过 {skipped} 轮 · 未收到结束事件 {missing} 轮',
        'receipt.noCount': '未知',
        'diagnosis.live': '已收到 DSH 记录',
        'diagnosis.configured': '已配置',
        'diagnosis.configured-never-triggered': '已配置，近期未收到记录',
        'diagnosis.present-but-unconfigured': '尚未配置',
        'diagnosis.plugin-not-installed': '当前环境未检测到插件',
        'diagnosis.plugin-installed-unconfigured': '已安装，尚未配置',
        'diagnosis.absent': '未检测到',
        'diagnosis.installation': '安装检查',
        'diagnosis.details': '诊断详情',
        'quick.health': '已记录 {recorded} 条 · 最近记录 {last} · 版本 {version}',
        'quick.more': '更多',
        'quick.reflect': '立即复盘',
        'quick.model': '复盘会将精简后的记录发送给 DSH 所选模型，消耗模型额度。',
        'quick.history': '操作历史',
        'quick.empty': '暂无操作。',
        'quick.undo': '撤销新增记忆',
        'quick.reason': '请填写撤销这条新增记忆的理由',
        'quick.confirm': '确认撤销',
        'quick.undone': '已撤销记忆。请在下次会话前检查 DSH 导出。',
        'quick.stale': '这条记忆已不可撤销。',
        'quick.failed': '操作失败，请检查状态后重试。',
        'quick.preview': '预览导出到 DSH',
        'quick.effect': '确认后仅向 DSH 写入以下变更。后续 DSH 会话会读取更新后的技能和记忆。',
        'quick.apply': '确认导出到 DSH',
        'quick.applied': '已向 DSH 写入 {n} 项变更。',
        'quick.conflict': '请先处理以下冲突，再重新预览导出。',
        'quick.unchanged': '没有需要导出的变更。',
        'quick.memory': '记忆已纳入 {rendered}/{entries} 条 · 忽略 {dropped} 条 · 截断 {truncated} 条',
        'quick.create': '新增',
        'quick.update': '更新',
        'quick.remove': '删除',
        'phase.reading': '正在读取记录…',
        'phase.analyzing': '正在分析记录…',
        'phase.filing': '正在保存提案…',
        'phase.closing': '正在关闭批次…',
        'phase.exporting': '正在导出到 DSH…',
        'event.review': '复盘',
        'event.merged': '已合并提案',
        'event.skipped': '已跳过',
        'event.exported': '已导出到 DSH',
        'event.rollback': '已撤销记忆',
        'event.error': '执行出错',
        'event.paused': '已暂停',
        'event.auto': '已开启全自动',
        'event.manual': '已切回人工审阅',
        'state.live': '实时更新',
        'state.failed': '更新失败',
        'state.polling': '定时更新',
        'state.updated': '更新于 {t}',
        window: '近 {n} 天',
        'unit.day': '天',
        'unit.days': '天',

        'summary.single': '1 条待审阅',
        'pending.underDay': '不足 1 天',
        'act.reasonReview': '查看原因',
        'summary.pending': '{n} 条待审阅',
        'summary.none': '暂无待审阅提案',
        'summary.oldest': '最长已等 {d} {unit}',

        'section.flow': '运行概况',
        'stage.capture': '对话记录',
        'stage.reflection': '复盘批次',
        'stage.gate': '提案处理',
        'stage.consumption': '技能使用',
        'unit.turns': '轮对话',
        'unit.batches': '批',
        'unit.proposals': '条提案',
        'unit.skills': '项技能',
        'rate.learnable': '{rate} 可学',
        'rate.merged': '{rate} 已合并',
        'rate.read': '{rate} 被读过',
        'rate.perBatch': '每个有产出的批次 {n} 条提案',
        'line.learnable': '{n} 条可学',
        'line.notLearnable': '{n} 条不可学',
        'line.unreadable': '{n} 条读不了',
        'line.productive': '{n} 批有产出',
        'line.empty': '{n} 批是空的',
        'line.merged': '{n} 条已合并',
        'line.rolled': '{n} 条被回滚',
        'line.rejected': '{n} 条被拒绝',
        'line.read': '{n} 条被读过',
        'line.never': '{n} 条没人读过',
        'flow.more': '另外 {n} 条',
        'flow.nothing': '尚无对话记录。运行 nebis doctor 检查是否已接入。',
        'warn.dropped': '{n} 轮被丢弃、没有记入（{reasons}）',
        'warn.undecided': '没有记录结果的批次：{n} 批',
        'warn.unreadable': '读不了的批次文件：{n} 个',
        'warn.forced': '{n} 条是 --force 合并的',
        'warn.autoMerged': '其中 {n} 条是自动合并的（AUTO_MERGE_MEMORY_ADD）',
        'legend.note': '色带表示各项内部占比',
        'legend.decided': '合并率按已处理提案计算',
        'flow.outside': '其中 {n} 条早于统计周期',

        'memory.title': '记忆',
        'memory.active': '{n} 条生效',
        'memory.scheduled': '{n} 条未到生效日',
        'memory.expired': '{n} 条已过期',
        'memory.retired': '{n} 条已停用',
        'memory.rolled_back': '{n} 条被回滚',
        'memory.superseded': '{n} 条被取代',
        'memory.proposed': '{n} 条等待中',
        'memory.note': '已过期：到期了但没人停用它 · 已停用：人决定停用',

        'section.pending': '待审阅提案',
        'th.verdict': '合并检查',
        'th.object': '提案内容',
        'th.id': '编号',
        'pending.wouldPass': '可合并',
        'pending.noClaim': '暂无正文',
        'scope.skill': '技能',
        'scope.memory': '记忆',
        'scope.preset': '预设',
        'action.add': '新建',
        'action.amend': '改写',
        'action.retire': '停用',
        'action.config': '配置',
        'risk.high': '高风险',
        'risk.medium': '中风险',
        'risk.low': '低风险',
        'status.proposed': '等待中',
        'status.pending': '等待中',
        'act.applies': '生效期',
        'confidence.high': '置信度：高',
        'confidence.medium': '置信度：中',
        'confidence.low': '置信度：低',
        'confidenceWord.high': '高',
        'confidenceWord.medium': '中',
        'confidenceWord.low': '低',
        'status.merged': '已合并',
        'status.rejected': '已拒绝',
        'status.rolled_back': '已回滚',
        'veto.unreadable': '无法判定',
        'veto.risk': '未通过风险检查',
        'veto.gate': '未通过回放验证',
        'veto.target': '目标已变更',
        'veto.rule': '不符合合并规则',
        'trace.close': '收起',
        'trace.claim': '提案内容',
        'trace.risk': '风险',
        'trace.status': '状态',
        'trace.evidence': '证据',
        'trace.merge': '变成了',
        'trace.reads': '读取',
        'trace.readsLast': '最近一次 {t}',
        'trace.history': '账本',
        'trace.warnings': '警告',
        'trace.gaps': '缺口',
        'trace.observed': '已被观测',
        'trace.unobserved': '不在保留的队列里',
        'trace.loading': '正在查询来源…',
        'trace.memory': '记忆',
        'merge.live': '这个正文仍是当前生效的',
        'merge.replaced': '已被替换或未知',
        'act.review': '审阅',
        'act.reject': '拒绝',
        'act.trace': '来源',
        'act.reading': '正在读取提案…',
        'act.title.approve': '审阅提案 · {id}',
        'act.title.reject': '拒绝 {id}',
        'act.claim': '提案内容',
        'act.change': '变更范围',
        'act.evidence': '证据',
        'act.measured': '回放测过',
        'act.measuredMeta': '{card} · 按 {score} 计分 · 跑了 {runs} 次',
        'act.baseline': '基线',
        'act.candidate': '候选',
        'act.body': '将写入的正文',
        'act.bodyIsClaim': '将上方内容写入记忆。',
        'act.bodyRetire': '暂无正文——它点名的那条会被标记为停用',
        'act.none': '本次改动不写入新内容。',
        'act.command': '将运行的命令',
        'act.warnings': '警告',
        'act.notPending': '这条提案已经不在等待裁决——它现在是{bucket}',
        'act.gone': '这条提案已经不在等待裁决',
        'act.blocked': '当前未通过检查。尝试合并时会重新检查，未通过的提案将继续待审。',
        'act.blockedSettle': '尝试合并会自动拒绝这条提案，因此此处已关闭合并。你也可以填写理由并拒绝。',
        'act.blockedUnknown': '内核无法判定这条提案，所以页面不提供合并。你仍然可以用自己的话拒绝它。',

        'act.confirm': '确认并合并',
        'act.cancel': '取消',
        'act.reason': '拒绝理由会保存在提案中，其他审阅人可见。',
        'act.reasonNeed': '请填写拒绝理由',
        'act.confirmReject': '确认拒绝',
        'act.busy': '处理中…',
        'act.refused': '内核拒绝了这次操作',
        'act.retry': '重试',
        'act.noEvidence': '没有记录证据',
        'act.seen': '已观测 {n} 次（{split}）',
        'act.never': '从未观测到',

        'outcome.merged': '{id} 已合并（{risk}）',
        'outcome.rejected': '{id} 已拒绝',
        'outcome.reason': '你的理由：{reason}',
        'outcome.dismiss': '知道了',
        'outcome.notMerged': '{id} 没有合并',
        'outcome.notRefused': '{id} 没有被拒绝',


        'section.more': '更多',
        'more.refused': '{n} 条被拒',
        'section.refusals': '被拒的原因',
        'refusals.none': '这个窗口内没有拒绝',
        'refusals.unknown': '未能归类',
        'refusals.times': '{n} 条',
        'tone.expected': '正常筛选',
        'tone.defect': '证据对不上',
        'tone.policy': '结构性规则',
        'tone.unknown': '未归类',
        'section.tools': '各工具的轮次',
        'tools.tool': '工具',
        'tools.turns': '轮次',
        'tools.failed': '失败',
        'tools.corrections': '纠正',
        'section.history': '保留窗口之前',
        'history.none': '还没有清理过，所以没有窗口因保留策略丢失',
        'line.history': '{from} … {to} · {records} 轮对话 · {learnable} 条可学 · {batches} 批（{productive} 批有产出）',
        'coverage.lower': '这些数字是下限',
        'coverage.queue': '队列数据从 {d} 起',
        'coverage.usage': '使用记录从 {d} 起',
        'coverage.batches': '批次数据从 {d} 起',
        'coverage.pruned': '队列在这个窗口里没有任何记录；更早的日子已被清理',
        'coverage.noQueue': '存储库里没有任何排队中的轮次',
        'section.warnings': '读不了的文件',
        'kernel.english': '这些句子由内核用英文写出——内核的诊断只有一套词汇，面板不替它改写',

        'section.details': '技术信息',
        'details.kernel': '内核',
        'details.revision': '修订号',
        'details.store': '存储库',
        'details.scope': '范围',
        'details.generated': '生成于',
        'details.watcher': '监视',
        'details.retention': '保留期',
        'details.retentionValue': '队列 {q} 天 · 回放 {r} 天 · 批次 {b} 天 · 使用 {u} 天',
        'details.command': '终端里的同一份数字',
        'details.boundary': '这是一台机器的数据',
        'scope.user': '用户存储库',
        'scope.project': '项目存储库',

        'next.title': '下一步',
        'next.reflect': '在新会话里运行 {cmd}——本批次有 {n} 条记录待复盘',
        'next.export': '运行 {cmd}，让已合并的内容在下次会话中生效。',
        'next.close': '运行 {cmd} 关闭这个批次——它产出了 {n} 条提案',
        'next.closeUnknown': '运行 {cmd} 关闭这个批次',
        'next.closeEmpty': '本批次暂无提案。可再次运行 nebis reflect，或用 {cmd} 结束复盘',
        'next.unplaced': '有 {n} 条提案的时间读不出来，无法判断是否属于这个批次',
        'next.inProject': '在 {label} 目录里运行——项目命令在别处运行会作用到另一个存储库上',
        'next.projectDir': '项目目录',


        'filter.label': '按合并状态筛选',
        'filter.all': '全部',
        'filter.pass': '可合并',
        'filter.refused': '暂不可合并',
        'filter.none': '没有符合条件的提案',

        'chain.title': '来源查询',
        'chain.label': '查询对象',

        'chain.hint': '提案编号、技能名或会话编号',
        'chain.open': '查看',
        'chain.close': '关闭',
        'chain.back': '返回',
        'chain.kind.proposal': '提案',
        'chain.kind.skill': '技能',
        'chain.kind.session': '会话',
        'skill.live': '当前生效',
        'skill.description': '描述',
        'skill.readsWindow': '使用记录窗口内 {n} 次',
        'skill.shadowed': '在本机被遮蔽、不会被加载',
        'skill.versions': '版本',
        'skill.noVersions': '没有存版本：写在版本文件之前，或是手写的',
        'skill.proposals': '动过它的提案',
        'skill.bytes': '{n} 字节',
        'skill.never': '没人读过',
        'session.earlier': '更早的 {n} 轮没有显示',
        'lifecycle.active': '生效',
        'lifecycle.scheduled': '未到生效日',
        'lifecycle.expired': '已过期',
        'lifecycle.retired': '已停用',
        'lifecycle.rolled_back': '被回滚',
        'lifecycle.superseded': '被取代',
        'lifecycle.proposed': '待定',
        'lifecycle.unreadable': '读不了',
        'close.done': '已关闭',
        'close.cancelled': '已取消',

        'session.learnable': '带可学信号',
        'session.turns': '轮次',
        'session.batches': '批次',
        'session.proposals': '引用它的提案',
        'session.open': '打开',
        'session.produced': '产出 {n} 条',
        'trace.reason': '理由',
        'trace.refusal': '拒绝',
        'trace.forced': '强制合并',
        'trace.autoMerged': '自动合并',

        'recent.title': '最近处理',
        'recent.more': '本窗口内另外 {n} 条',
        'recent.when': '处理时间',
        'recent.decision': '结果',

        'act.kind': '类型',
        'act.tags': '标签',
        'act.appliesFrom': '从 {d} 起生效',
        'act.appliesThrough': '到 {d} 为止有效',
        'act.confidence': '置信度',
        'act.declared': '提案声明 {w}',
        'act.derived': '根据证据评估为{w}',
        'act.refuseHere': '拒绝这条',
        'act.why': '查看判定依据',
        'why.title': '判定依据',
        'why.pass': '风险表和回放闸门都不挡它：proposal accept 会把它写进去',
        'why.refused': '被挡下——下面这句就是内核自己的理由',
        'why.unjudged': '内核判定不了它，所以在任何闸门之前就会拒绝',
        'why.category': '问题类型',
        'why.advice': '建议操作',
        'why.settled': '已经裁决过了：这里是发生过的事，不是预测',
        'team.title': '团队账本',
        'team.load': '查看团队账本',
        'team.reload': '重新读一遍',
        'team.note': '查看由 nebis-ledger merge 汇总的团队数据。上方概况只统计本机记录。',
        'team.none': '还没有配置团队账本：把 panel.ledger 指向 nebis-ledger merge --out 写出的文件',
        'team.file': '读自',
        'team.window': '窗口 {d} 天，从 {since} 起 · {n} 份报告',
        'team.records': '轮次',
        'team.learnable': '{n} 条可学',
        'team.skills': '技能',
        'team.read': '{n} 个读过 · {m} 个没人读',
        'team.proposals': '提案',
        'team.merges': '合并 {n} · 被拒 {m}',
        'team.accept': '通过率',
        'team.trend': '按 ISO 周',
        'team.evidence': '证据',
        'team.week': '周',
        'team.mergesColumn': '合并',
        'team.rollbacks': '回滚',
        'team.lower': '有 {n} 份报告被拒——这份账本只是下限',


        loading: '正在读取存储库…',
        'error.title': '读不到存储库',
        'error.stale': '刷新失败，当前显示上次的报告',
        'error.hint': '运行 `nebis doctor` 看接线状态。',
        'error.notJson': '宿主返回的不是 JSON',
        'error.noRevision': '宿主没有回答修订号路由',
        'error.reportFailed': '报告读不出来',
        'error.proposalFailed': '提案读不出来',
        'error.traceFailed': '这条链读不出来',
        'error.language': '报告总是用另一种语言返回',
        'nav.assets': '资产库',
        'assets.title': 'AI 资产库',
        'assets.loading': '正在读取资产库…',
        'assets.failed': '资产库读不出来',
        'assets.retry': '重试',
        'assets.realBadge': '真实本地库',
        'assets.addManual': '+ 手动记一条',
        'assets.importBtn': '导入对话',
        'assets.monthlyCard': '月度资产卡',
        'assets.statTotal': '已沉淀资产',
        'assets.statTotalSub': '{rules} 条经验 · {playbooks} 个模板',
        'assets.statReuse': '近 {days} 天复用',
        'assets.statReuseSub': '累计 {total} 次{mem}',
        'assets.statReuseMem': '（含汇总记忆读取 {n} 次）',
        'assets.statPending': '待沉淀线索',
        'assets.statPendingSub': '来自对话纠偏与提案',
        'assets.statVerified': '已有核验依据',
        'assets.statVerifiedSub': '共 {total} 条资产',
        'assets.tab.assets': '我的资产',
        'assets.tab.pending': '待沉淀',
        'assets.tab.team': '团队与流转',
        'assets.cat.all': '全部',
        'assets.cat.dev': '开发',
        'assets.cat.doc': '文档',
        'assets.cat.review': '审核',
        'assets.cat.comms': '沟通',
        'assets.cat.general': '通用',
        'assets.kind.all': '全部类型',
        'assets.kind.rule': '经验 / 口径',
        'assets.kind.playbook': '模板 / 流程',
        'assets.searchPh': '搜索标题或正文…',
        'assets.kindRule': '经验',
        'assets.kindPlaybook': '模板',
        'assets.tier.T3': '实测通过',
        'assets.tier.T2': '案例已验',
        'assets.tier.T1': '有据可查',
        'assets.tier.T0': '人工直录',
        'assets.reuse': '复用 {n} 次{last}',
        'assets.reuseLast': ' · 最近 {when}',
        'assets.today': '今天',
        'assets.yesterday': '昨天',
        'assets.daysAgo': '{n} 天前',
        'assets.copyAi': '复制给 AI',
        'assets.copied': '已复制',
        'assets.copyFailed': '复制失败',
        'assets.invalidCapture': '内容过长或字段无效',
        'assets.dismissedLocal': '已从当前视图隐藏（不会写入存储）',
        'assets.undefer': '取消稍后',
        'assets.details': '详情',
        'assets.collapse': '收起',
        'assets.before': '之前（AI 原回答）',
        'assets.after': '之后（期望回答）',
        'assets.audit': '信任与审计信息',
        'assets.copyShare': '复制分享卡',
        'assets.copyCmd': '复制命令',
        'assets.downloadDraft': '下载草案 JSON',
        'assets.downloaded': '已下载 {name}',
        'assets.accept': '收进资产库',
        'assets.defer': '稍后再说',
        'assets.dismiss': '不需要',
        'assets.askAi': '复制给 AI 提炼',
        'assets.titleLabel': '一句话标题',
        'assets.bodyLabel': '可复用正文 / 约束',
        'assets.beforeOpt': '之前示例（可选）',
        'assets.afterOpt': '之后示例（可选）',
        'assets.saveDraft': '保存为待审提案',
        'assets.cancel': '取消',
        'assets.close': '关闭',
        'assets.manualTitle': '手动记一条资产',
        'assets.manualHint': '适用于任何封闭或网页端 AI。保存后先生成待审提案，不会自动合入记忆或技能。',
        'assets.importTitle': '粘贴对话快速提炼',
        'assets.importHint': '把来自 WorkBuddy、网页端或其他 AI 的对话片段粘在下面，作为待沉淀线索加入列表。',
        'assets.importLabel': '对话片段',
        'assets.importHost': '来源工具（可选）',
        'assets.importSubmit': '加入待沉淀',
        'assets.emptyAssetsTitle': '还没有匹配的资产',
        'assets.emptyAssetsDesc': '可以先切到「待沉淀」看看对话线索，或点「+ 手动记一条」。',
        'assets.emptyPendingTitle': '当前没有待沉淀线索',
        'assets.emptyPendingDesc': '当你在使用 AI 过程中反复纠正同一件事，这里会自动收集并提示沉淀。',
        'assets.teamShareable': '可推荐给团队的资产',
        'assets.teamCatalog': '团队资产库',
        'assets.teamImport': '收进待审',
        'assets.teamCopyCard': '复制分享卡',
        'assets.teamNotConfiguredTitle': '尚未配置团队资产目录',
        'assets.teamNotConfiguredDesc': '设置 NEBIS_TEAM_DIR 或在 .nebis/config.json 配置 TEAM_DIR 后，这里会显示团队共享的模板与经验。',
        'assets.teamEmptyTitle': '团队目录暂无已发布资产',
        'assets.mgrSummary': '效能与审计概览（管理者视图）',
        'assets.digestTitle': '我的 AI 资产月报',
        'assets.digestCopyMd': '复制 Markdown 汇报',
        'assets.digestTopTitle': '高频复用 TOP 3',
        'assets.evidenceTitle': '依据来源',
        'assets.noEvidence': '暂无关联会话记录',
        'assets.toastCaptured': '已生成待审提案——仍需人工审阅',
        'assets.toastCopied': '已复制',
        'assets.toastTeamAdded': '已加入「待沉淀」的待审提案',
        'assets.captureFailed': '写入失败',
        'assets.saving': '保存中…',
        'assets.needTitleBody': '请填写标题和正文',
        'assets.needPaste': '请先粘贴一段对话内容',
        'assets.reason': '为什么收进待沉淀',
        'assets.reviewBeforeAccept': '收进前先读完这份提案。',
        'assets.deferred': '稍后处理',
        'assets.noShareReady': '暂无满足共享门槛的资产（建议先补充来源依据或前后对比案例）。',
        'assets.refinePrompt': '下面是我和 AI 对话中的一条纠偏/信号，请帮我提炼成 1 条可复用的经验（包含：一句话标题、不超过 200 字的具体约束、适用场景标签）：\n\n来源：{tool}\n内容：{body}',
        'assets.shareType': '类型',
        'assets.shareVerification': '核验',
        'assets.shareReuse': '复用',
        'assets.shareExample': '对比示例',
        'assets.evidenceMore': '还有 {n} 条',
        'assets.digestLine': '已沉淀 {total} 条资产 · 近 {days} 天复用 {reuses} 次 · 待沉淀 {pending} 条',
        'assets.digestEmpty': '暂无资产',
        'assets.teamAuditKernel': '内核',
        'assets.teamAuditScope': '范围',
        'assets.teamAuditQueue': '队列记录（{days} 天）',
        'assets.teamAuditTokensIn': 'Token 入',
        'assets.teamAuditTokensOut': 'Token 出',
        'assets.teamAuditUsage': '用量记录',
        'assets.teamAuditReads': 'nebis-memory 读取（{days} 天）',
        'assets.teamAuditMerged': '已合并提案',
        'assets.teamAuditBatch': '进行中的批次',
        'assets.teamAuditStore': '存储库',
        'assets.teamAuditNone': '无',
        'assets.notAvailable': '当前安装的 nebis CLI 还不支持 `ui`。请把 @nebis/cli 与 @nebis/dsh 升级到同一版本。',
      },
    }

    /**
     * The page's stylesheet.
     *
     * It is a string rather than a style object because a page that can be read
     * at a glance needs `:focus-visible`, a hover state, a media query and a
     * dashed border for the one card that must not look like the others — none
     * of which an inline style object can express. It is rendered inside the
     * panel's own element, so it disappears with the panel.
     *
     * Sizes follow the host's own ladder: body text is the content size, the
     * second tier is `--dsh-content-font-size-secondary` (13px at the default
     * setting, and it moves when the reader moves the setting), and code follows
     * the host's code size with a 12px floor — a skill body in Chinese is prose
     * that happens to be monospaced, and 11px is too small to review it in.
     */
    const CSS = [
      '.nb-page{box-sizing:border-box;min-height:100%;overflow-y:auto;padding:calc(var(--dsh-frame-top-clearance,0px) + 14px) clamp(16px,3vw,32px) 40px;background:var(--dsw-alias-bg-base,#ffffff);color:var(--dsw-alias-label-primary,#1f2328);font-size:var(--dsh-content-font-size,14px);line-height:1.55;font-family:var(--dsw-font-family,system-ui,-apple-system,"Segoe UI",sans-serif);}',
      '.nb-page{--nb-ink:var(--dsw-alias-label-primary,#19212e);--nb-muted:var(--dsw-alias-label-secondary,#596477);--nb-line:var(--dsw-alias-border-l1,#e2e6ec);--nb-accent:var(--dsw-alias-brand-primary,#245ec4);--nb-wash:color-mix(in srgb,var(--nb-accent) 8%,transparent);--nb-soft:var(--dsw-alias-bg-layer-2,#f6f8fa);overflow-wrap:anywhere;container-type:inline-size;}',
      '.nb-page *{box-sizing:border-box;}',
      '.nb-inner{max-width:960px;margin:0 auto;}',
      '.nb-head,.nb-summary__line{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 16px;}',
      '.nb-head{padding:6px 0 16px;border-bottom:1px solid var(--nb-line);}',
      '.nb-title{display:flex;align-items:center;gap:8px;font-size:19px;letter-spacing:-.035em;font-weight:650;margin:0;}',
      '.nb-title svg{color:var(--nb-accent);}',
      '.nb-sub{margin-left:5px;padding-left:13px;border-left:1px solid var(--nb-line);font-size:14px;letter-spacing:normal;font-weight:500;color:var(--nb-muted);}',
      '.nb-meta,.nb-summary__meta,.nb-period{display:flex;align-items:center;gap:8px;color:var(--nb-muted);font-size:12px;font-variant-numeric:tabular-nums;}',
      '.nb-meta span:last-child{margin-left:5px;}',
      '.nb-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#168461);}',
      '.nb-dot--off{background:var(--dsw-alias-state-warn-primary,#d97706);}',
      '.nb-summary{margin:28px 0 16px;}',
      '.nb-head .nb-mode{gap:9px;background:var(--nb-soft);color:var(--nb-ink);font-weight:500;}',
      '.nb-mode::after{content:"";width:6px;height:6px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:translateY(-2px) rotate(45deg);}',
      '.nb-mode[aria-expanded="true"]::after{transform:translateY(2px) rotate(225deg);}',
      '.nb-quick{margin:8px 0 0;display:grid;grid-template-columns:minmax(0,1fr);gap:5px;font-size:var(--dsh-content-font-size-secondary,13px);}',
      '.nb-quick__row{display:flex;align-items:center;flex-wrap:wrap;gap:4px 6px;}',
      '.nb-quick__line{display:flex;align-items:center;flex-wrap:wrap;gap:3px 14px;font-variant-numeric:tabular-nums;color:var(--nb-muted);}',
      '.nb-quick__line strong{color:var(--nb-ink);font-weight:600;}',
      '.nb-quick__row .nb-btn--primary{background:var(--nb-wash);}',
      '.nb-quick__panel{margin:5px 0;grid-template-columns:minmax(0,1fr);gap:9px;padding:14px;}',
      '.nb-quick__panel .nb-summary__line{align-items:baseline;}',
      '.nb-quick__panel label{display:flex;align-items:center;flex-wrap:wrap;gap:6px;}',
      '.nb-quick__panel input[type="number"]{flex:0 0 5em;}',
      '.nb-quick__list{display:grid;grid-template-columns:minmax(0,1fr);gap:6px;margin:0;padding:0;list-style:none;max-height:min(36vh,340px);overflow:auto;}',
      '.nb-quick__panel{overflow-wrap:anywhere;}.nb-quick__panel summary{cursor:pointer;padding:6px 0;}',
      '.nb-quick__panel .nb-btn[aria-pressed=true]{color:var(--nb-ink);background:var(--nb-wash);font-weight:600;}',
      '.nb-quick__panel input[type="search"]{max-width:100%;min-width:0;box-sizing:border-box;}',
      '.nb-quick__list li{padding:6px 0;border-top:1px solid var(--nb-line);}',
      '.nb-quick__list li:first-child{border:0;}',
      '@container (max-width:420px){.nb-quick__row{gap:4px;}.nb-quick__row .nb-btn{padding-inline:6px;min-height:36px;}.nb-head .nb-mode{margin-right:0;}}',
      '.nb-summary__title{font-size:clamp(21px,3.2cqi,27px);line-height:1.35;font-weight:650;letter-spacing:-.025em;margin:0;}',
      '.nb-next{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 16px;margin-top:16px;padding:12px 16px;border-radius:8px;background:var(--nb-soft);font-size:13px;color:var(--nb-muted);}',
      '.nb-next__label{font-weight:600;color:var(--nb-ink);}',
      '.nb-next__cmd{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:max(12px,var(--dsh-code-font-size,11px));color:var(--dsw-alias-label-primary,#1f2328);}',
      '.nb-next__list{display:grid;gap:6px;margin:0;padding:0;list-style:none;}',
      '.nb-next__note{display:block;margin-top:4px;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-stage__skills{display:flex;flex-wrap:wrap;gap:4px;margin-top:8px;}',
      '.nb-filter{display:flex;flex-wrap:wrap;gap:4px 22px;}',
      '.nb-filter .nb-btn{padding:6px 1px 10px;border:0;border-radius:0;border-bottom:2px solid transparent;font-variant-numeric:tabular-nums;text-decoration:none;}',
      '.nb-filter .nb-btn[aria-pressed="true"]{color:var(--nb-accent);border-color:currentColor;font-weight:600;}',
      '.nb-lookup{display:flex;flex-wrap:wrap;align-items:center;gap:8px;}',
      '.nb-lookup__label{font-size:var(--dsh-content-font-size-secondary,13px);font-weight:600;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-lookup__input{font:inherit;font-size:var(--dsh-content-font-size,14px);flex:1 1 220px;min-width:0;max-width:380px;padding:5px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-1,#ffffff);color:var(--dsw-alias-label-primary,#1f2328);}',
      '.nb-lookup__input::placeholder{color:var(--nb-muted);opacity:1;}',
      '.nb-lookup__input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:1px;}',
      '.nb-chain{margin-top:10px;}',
      '.nb-chain__head{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px;margin-bottom:6px;}',
      '.nb-chain__kind{font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-chain__spacer{flex:1 1 auto;}',
      '.nb-recent__more{margin:8px 0 0;}',

      '.nb-outcomes{display:grid;gap:8px;margin:12px 0;}',
      '.nb-outcome{display:flex;align-items:flex-start;gap:10px;padding:9px 12px;border-radius:10px;font-size:var(--dsh-content-font-size-secondary,13px);border:1px solid color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 8%,transparent);}',
      '.nb-outcome--failed{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 8%,transparent);}',
      '.nb-outcome:focus{outline:none;}',

      '.nb-outcome:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px;}',
      '.nb-outcome__body{flex:1 1 auto;min-width:0;display:grid;gap:3px;}',
      '.nb-outcome__title{font-weight:600;color:var(--dsw-alias-label-primary,#1f2328);overflow-wrap:anywhere;}',
      '.nb-outcome__reason{color:var(--dsw-alias-label-secondary,#4b5563);overflow-wrap:anywhere;}',
      '.nb-outcome__warn{color:var(--dsw-alias-state-warn-label,#b45309);overflow-wrap:anywhere;}',
      '.nb-section{margin-top:32px;}',
      '.nb-section__head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:14px;}',
      '.nb-section__title{font-size:17px;letter-spacing:-.015em;font-weight:600;margin:0;}',
      '.nb-flow{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:22px 0;padding:20px 0;background:var(--nb-soft);border-radius:12px;}',
      '.nb-stage{min-width:0;padding:0 18px;}',
      '.nb-stage + .nb-stage{border-left:1px solid var(--nb-line);}',
      '.nb-stage__label{font-size:13px;font-weight:500;color:var(--nb-muted);margin:0 0 8px;}',
      '.nb-stage__value{flex-wrap:wrap;font-size:23px;font-weight:600;line-height:1.15;font-variant-numeric:tabular-nums;display:flex;align-items:baseline;gap:5px;}',
      '.nb-stage__unit{font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-stage__sub{font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary,#4b5563);margin-top:3px;}',
      '.nb-bar{display:flex;height:5px;border-radius:3px;overflow:hidden;background:var(--nb-line);margin-top:10px;}',
      '.nb-bar__seg{height:100%;}',
      '.nb-bar__seg--keep{background:var(--dsw-alias-state-success-primary,#16a34a);}',
      '.nb-bar__seg--loss{background:var(--dsw-alias-border-l2,#d1d5db);}',
      '.nb-bar__seg--warn{background:var(--dsw-alias-state-warn-primary,#d97706);}',
      '.nb-bar__seg--danger{background:var(--dsw-alias-state-error-primary,#dc2626);}',
      '.nb-legend{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:6px;font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-legend__key{display:inline-flex;align-items:center;gap:5px;}',
      '.nb-legend__swatch{width:8px;height:8px;border-radius:2px;display:inline-block;}',
      '.nb-legend__note{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:12px;margin:6px 0 0;}',
      '.nb-stage__warn{display:flex;gap:6px;align-items:baseline;margin-top:6px;font-size:12px;color:var(--dsw-alias-state-warn-label,#b45309);}',
      '.nb-stage__warn::before{content:"";flex:0 0 auto;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-warn-primary,#d97706);transform:translateY(-1px);}',
      '.nb-memory{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 10px;margin-top:14px;}',
      '.nb-memory__label{font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-memory__value{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums;}',
      '.nb-memory__state{display:inline-flex;align-items:center;gap:5px;padding:1px 9px;border-radius:999px;font-size:12px;line-height:19px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);color:var(--dsw-alias-label-secondary,#4b5563);background:var(--dsw-alias-bg-layer-2,#f6f7f9);}',
      '.nb-memory__state--expired{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 45%,transparent);color:var(--dsw-alias-state-warn-label,#b45309);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 10%,transparent);}',
      '.nb-memory__note{flex:1 1 100%;font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-table{width:100%;border-collapse:collapse;font-size:13px;}',
      '.nb-table--compact{min-width:0;font-size:var(--dsh-content-font-size-secondary,13px);}',
      '.nb-th{text-align:left;font-weight:600;font-size:12px;letter-spacing:0.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);padding:9px 12px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb);white-space:nowrap;}',
      '.nb-th--num,.nb-td--num{text-align:right;font-variant-numeric:tabular-nums;}',
      '.nb-td{padding:11px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb);vertical-align:top;}',
      '.nb-table tbody tr:last-child .nb-td{border-bottom:none;}',
      '.nb-td--id{white-space:nowrap;}',
      '.nb-inbox{margin:0;padding:0;border-top:1px solid var(--nb-line);list-style:none;}',
      '.nb-entry{padding:20px 0;border-bottom:1px solid var(--nb-line);}',
      '.nb-proposal{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:12px 14px;align-items:start;}',
      '.nb-symbol{display:grid;place-items:center;width:34px;height:34px;color:var(--nb-accent);background:var(--nb-wash);border-radius:10px;}',
      '.nb-symbol--skill{color:color-mix(in srgb,var(--nb-ink) 40%,#ac82f6);background:color-mix(in srgb,#9767ed 12%,transparent);}',
      '.nb-claim{font-weight:600;overflow-wrap:anywhere;margin:0;}',
      '.nb-description .nb-claim{font-size:1.08em;line-height:1.5;}',
      '.nb-obj{font-size:var(--dsh-content-font-size-secondary,13px);color:var(--nb-muted);margin-top:5px;overflow-wrap:anywhere;}',
      '.nb-state,.nb-issue{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 12px;}',
      '.nb-state{margin-top:6px;}',
      '.nb-id{font:12px var(--ds-font-family-code,ui-monospace,monospace);color:var(--dsw-alias-label-tertiary,#687385);}',
      '.nb-issue .nb-advice,.nb-issue .nb-code{margin:0;}',
      '.nb-entry .nb-drawer{margin-top:14px;}',
      // `nowrap` is not decoration: a table cell shrinks to min-content, and for
      // CJK that is one character — a badge reading 已拒 / 绝 in a narrow column is
      // the first thing a reader sees and the last thing they can parse.
      '.nb-verdict{display:inline-flex;align-items:center;gap:6px;padding:1px 9px;border-radius:999px;font-size:12px;font-weight:600;line-height:20px;border:1px solid transparent;white-space:nowrap;}',
      '.nb-verdict--expected{color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#00895c) 78%,var(--nb-ink));border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 12%,transparent);}',
      '.nb-verdict--defect{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 12%,transparent);}',
      '.nb-verdict--policy{color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#ac6000) 80%,var(--nb-ink));border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 12%,transparent);}',
      '.nb-verdict--unknown{color:var(--dsw-alias-label-secondary,#4b5563);border-color:var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-2,#f6f7f9);}',
      '.nb-state .nb-verdict{background:transparent;border:0;padding:0;}',
      '.nb-state .nb-verdict::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;}',
      '.nb-code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:max(12px,var(--dsh-code-font-size,11px));color:var(--dsw-alias-label-tertiary,#6b7280);display:block;margin-top:3px;}',
      '.nb-code--inline{display:inline;margin-top:0;}',
      '.nb-advice{font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary,#4b5563);margin-top:4px;}',
      '.nb-age{font-variant-numeric:tabular-nums;white-space:nowrap;}',
      '.nb-actions{display:flex;flex-wrap:wrap;align-items:center;gap:4px;}',
      '.nb-btn{font:inherit;font-size:var(--dsh-content-font-size-secondary,13px);line-height:20px;color:var(--nb-muted);background:transparent;border:1px solid transparent;border-radius:7px;padding:5px 9px;min-height:32px;max-width:100%;cursor:pointer;text-align:left;display:inline-flex;align-items:center;justify-content:center;}',
      '.nb-actions .nb-review{min-width:7.7em;padding-inline:12px;background:var(--nb-wash);border-color:color-mix(in srgb,var(--nb-accent) 38%,transparent);color:var(--nb-accent);font-weight:600;}',
      '.nb-actions .nb-review:hover,.nb-actions .nb-review[aria-expanded="true"]{background:color-mix(in srgb,var(--nb-accent) 16%,transparent);color:var(--nb-accent);}',
      '.nb-actions .nb-btn:last-child:hover{color:var(--dsw-alias-state-error-primary,#b52a2a);}',
      '.nb-btn:hover{color:var(--dsw-alias-label-primary,#1f2328);background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,0.05));}',
      '.nb-btn[aria-expanded="true"]{color:var(--dsw-alias-label-primary,#1f2328);font-weight:600;}',
      '.nb-btn:focus-visible,.nb-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px;}',
      '.nb-btn--solid{text-decoration:none;font-weight:600;padding:5px 14px;}',
      '.nb-btn--primary{color:var(--dsw-alias-brand-primary,#2563eb);}',
      '.nb-btn--solid.nb-btn--primary{border-color:var(--dsw-alias-brand-primary,#2563eb);}',
      '.nb-btn--danger{color:var(--dsw-alias-state-error-primary,#dc2626);}',
      '.nb-btn--solid.nb-btn--danger{border-color:var(--dsw-alias-state-error-primary,#dc2626);}',
      '.nb-btn[disabled]{opacity:.55;cursor:default;text-decoration:none;}',
      '.nb-btn[disabled]:hover{background:transparent;}',
      // Modifiers come after the base rule: same specificity, later wins.
      '.nb-btn--chip{text-decoration:none;font-size:12px;line-height:18px;min-height:22px;padding:1px 9px;border-radius:999px;border-color:var(--dsw-alias-border-l1,#e5e7eb);color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-skill--never{border-style:dashed;color:var(--dsw-alias-state-warn-label,#b45309);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 45%,transparent);}',
      '.nb-btn--ref{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:max(12px,var(--dsh-code-font-size,11px));min-height:22px;padding:1px 4px;}',

      '.nb-toggle{display:flex;align-items:center;gap:9px;width:100%;font:inherit;font-weight:500;color:var(--nb-muted);background:transparent;border:none;padding:10px 0;cursor:pointer;text-align:left;}',
      '.nb-toggle:hover{color:var(--nb-accent);}',
      '.nb-toggle__mark{order:1;margin-left:auto;font-size:0;border:solid currentColor;border-width:0 1.5px 1.5px 0;width:7px;height:7px;transform:translateX(-4px) rotate(-45deg);}',
      '.nb-toggle[aria-expanded="true"] .nb-toggle__mark{transform:translateX(-4px) rotate(45deg);}',
      '.nb-toggle__badge{font-weight:400;font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-footer{margin-top:24px;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l1,#e5e7eb);}',
      '.nb-panel{margin-top:10px;}',
      '.nb-footer > .nb-panel:first-child{margin-top:0;}',
      '.nb-panel > .nb-section:first-child{margin-top:12px;}',
      '.nb-drawer:focus{outline:none;}',
      '.nb-drawer:focus-visible .nb-approve,.nb-drawer:focus-visible .nb-trace{border-color:var(--dsw-alias-brand-primary,#2563eb);}',
      '.nb-trace{background:var(--dsw-alias-bg-layer-2,#f6f7f9);border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;padding:11px 13px;display:grid;gap:5px;font-size:var(--dsh-content-font-size-secondary,13px);}',
      '.nb-trace__row{display:grid;grid-template-columns:96px 1fr;gap:10px;}',
      '.nb-trace__key{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:12px;}',
      '.nb-trace__value{overflow-wrap:anywhere;}',
      '.nb-trace__list{display:grid;gap:2px;}',
      '.nb-note{font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-note--quiet{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:12px;}',
      '.nb-empty{display:flex;align-items:center;gap:8px;font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary,#4b5563);padding:9px 0;}',
      '.nb-check{width:16px;height:16px;border-radius:50%;border:1px solid var(--dsw-alias-state-success-primary,#16a34a);color:var(--dsw-alias-state-success-primary,#16a34a);display:inline-flex;align-items:center;justify-content:center;font-size:10px;flex:0 0 auto;}',
      '.nb-kv{display:grid;grid-template-columns:168px 1fr;gap:3px 14px;font-size:var(--dsh-content-font-size-secondary,13px);}',
      '.nb-kv__k{color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-kv__v{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);overflow-wrap:anywhere;}',
      '.nb-error{margin-top:14px;padding:11px 13px;border-radius:10px;border:1px solid var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 8%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626);font-size:var(--dsh-content-font-size-secondary,13px);}',
      '.nb-skeleton{display:grid;gap:10px;margin-top:8px;}',
      '.nb-skeleton__row{height:52px;border-radius:12px;background:var(--dsw-alias-bg-skeleton,var(--dsw-alias-bg-layer-2,#f6f7f9));}',
      '.nb-refusals__group{margin-bottom:10px;}',
      '.nb-refusals__head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:3px;}',
      '.nb-refusals__row{padding:3px 0;}',
      '.nb-approve{margin:0;padding:18px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#f6f7f9);display:grid;gap:8px;}',
      '.nb-approve__title{font-size:12px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-approve__claim{font-size:15px;font-weight:600;overflow-wrap:anywhere;}',
      '.nb-approve__row{display:grid;grid-template-columns:132px minmax(0,1fr);gap:3px 14px;font-size:var(--dsh-content-font-size-secondary,13px);}',
      '.nb-approve__key{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:12px;}',
      '.nb-approve__value{overflow-wrap:anywhere;}',
      '.nb-approve__list{display:grid;gap:3px;}',
      '.nb-approve__verdict{display:grid;gap:4px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-1,#ffffff);}',
      '.nb-approve__verdict--blocked{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 6%,transparent);}',
      '.nb-approve__hint{font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-approve__body{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:max(12px,var(--dsh-code-font-size,11px));white-space:pre-wrap;margin:0;max-height:220px;overflow:auto;padding:7px 9px;border-radius:7px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#e5e7eb);}',
      '.nb-approve__warnings{display:grid;gap:2px;padding:7px 9px;border-radius:7px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 9%,transparent);}',
      '.nb-approve__error{font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-state-error-primary,#dc2626);}',
      '.nb-approve__notice{font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-why{margin-top:8px;display:grid;gap:4px;padding:9px 11px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-1,#ffffff);font-size:var(--dsh-content-font-size-secondary,13px);}',
      '.nb-why__head{font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-why__row{display:grid;grid-template-columns:132px minmax(0,1fr);gap:3px 14px;}',
      '.nb-team{margin-top:10px;}',
      '.nb-team__cards{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;}',
      '.nb-team__card{flex:1 1 140px;min-width:130px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:9px;padding:7px 10px;background:var(--dsw-alias-bg-layer-1,#ffffff);}',
      '.nb-team__card b{display:block;font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-team__card .n{font-size:18px;font-weight:600;}',
      '.nb-team__card .d{font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563);}',

      '.nb-approve__actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding-top:2px;}',
      '.nb-textarea{font:inherit;font-size:var(--dsh-content-font-size,14px);width:100%;box-sizing:border-box;padding:7px 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2328);resize:vertical;}',
      '.nb-textarea:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:1px;}',
      '.nb-refuse__meta{display:flex;justify-content:space-between;gap:10px;font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;}',
      '@container (max-width:800px){',
        '.nb-flow{grid-template-columns:repeat(2,minmax(0,1fr));}',
        '.nb-stage:nth-child(odd){border-left:none;}',
      '}',
      '@container (max-width:640px){',
        '.nb-inner{padding:0 2px;}',
        '.nb-proposal{grid-template-columns:auto minmax(0,1fr);gap:12px;}',
        '.nb-actions{grid-column:2;}',
        '.nb-actions .nb-btn{min-height:36px;}',
        '.nb-summary{margin-top:20px;}',
        '.nb-entry{padding:17px 0;}',
        '.nb-approve__row,.nb-why__row,.nb-kv,.nb-trace__row{grid-template-columns:minmax(0,1fr);}',
        '.nb-approve{padding:13px;}',
        '.nb-stage{padding:0 12px;}',
        '.nb-table--recent,.nb-table--recent tbody,.nb-table--recent td{display:block;}',
        '.nb-table--recent tr{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 10px;padding:12px 0;border-top:1px solid var(--nb-line);}',
        '.nb-table--recent .nb-td{border:0;padding:0;}',
        '.nb-table--recent .nb-td:nth-child(2){flex-basis:100%;order:-1;}',
        '.nb-table--recent thead{position:absolute;clip-path:inset(50%);width:1px;overflow:hidden;}',
        '.nb-td--id{white-space:normal;}',
        '.nb-meta{flex-wrap:wrap;}',
        '.nb-section{margin-top:24px;}',
      '}',
      '@container (max-width:420px){',
        '.nb-symbol{display:none;}',
        '.nb-proposal{grid-template-columns:minmax(0,1fr);}',
        '.nb-actions{grid-column:auto;}',
        '.nb-filter{gap:4px 16px;}',
        '.nb-stage__skills{gap:5px;}',
        '.nb-th,.nb-td{padding:6px 3px;}',
      '}',
      '@container (max-width:310px){',
        '.nb-flow{grid-template-columns:minmax(0,1fr);}',
        '.nb-stage + .nb-stage{border:0;}',
      '}',
      '.nb-hub .nb-head{justify-content:flex-start;gap:8px;padding-bottom:12px;border:0;}',
      '.nb-hub .nb-title{margin-right:auto;}',
      '.nb-hub .nb-meta{order:1;margin-left:8px;padding:0 0 0 16px;border-left:1px solid var(--nb-line);}',
      '.nb-hub .nb-diagnose{border-color:var(--nb-line);}',
      '.nb-hub .nb-diagnose[aria-expanded=true],.nb-hub .nb-mode[aria-expanded=true]{color:var(--nb-accent);background:var(--nb-wash);}',
      '.nb-nav{display:flex;align-items:stretch;gap:24px;box-shadow:inset 0 -1px var(--nb-line);}',
      '.nb-nav .nb-btn{gap:9px;min-height:44px;padding:8px 5px 12px;font-size:14px;border-width:0 0 2px;border-radius:0;}',
      '.nb-nav .nb-btn[aria-current=page]{border-color:var(--nb-accent);color:var(--nb-accent);font-weight:600;}',
      '.nb-nav .nb-btn:hover{color:var(--nb-accent);background:transparent;}',
      '.nb-nav svg{order:-1;}',
      '.nb-hub .nb-summary,.nb-workspace{margin:22px 0 14px;}',
      '.nb-context--compact{display:none;}',
      '.nb-hub .nb-quick{margin:0;gap:10px;}',
      '.nb-spot{display:flex;align-items:center;gap:16px;padding:22px 24px;background:color-mix(in srgb,var(--nb-accent) 5%,var(--dsw-alias-bg-layer-1,#fff));border:1px solid color-mix(in srgb,var(--nb-accent) 13%,transparent);border-radius:var(--dsw-radius-md,12px);}',
      '.nb-spot__body{min-width:0;flex:1 1 0;}',
      '.nb-spot__note{font-size:13px;line-height:1.6;color:var(--nb-muted);margin-top:6px;}',
      '.nb-spot__icon{display:grid;place-items:center;flex:none;width:44px;height:44px;color:var(--nb-accent);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid color-mix(in srgb,currentColor 18%,transparent);}',
      '.nb-spot--issue,.nb-spot--resume{background:var(--nb-soft);border-color:var(--nb-line);}',
      '.nb-spot--resume .nb-spot__icon,.nb-spot--issue .nb-spot__icon{color:var(--dsw-alias-state-warn-primary,#a2590b);}',
      '.nb-spot--idle .nb-spot__icon{color:var(--dsw-alias-state-success-primary,#14835f);}',
      '.nb-spot--progress .nb-spot__icon svg{animation:nb-spin 1.8s linear infinite;}',
      '@keyframes nb-spin{to{transform:rotate(360deg);}}',
      '@media(prefers-reduced-motion:reduce){.nb-spot--progress .nb-spot__icon svg{animation:none;}}',
      '.nb-spot .nb-summary__title{font-size:clamp(20px,2.8cqi,24px);letter-spacing:-.015em;}',
      '.nb-spot .nb-main-action{background:var(--nb-accent);color:var(--dsw-alias-bg-base,#fff);font-weight:600;border-radius:8px;padding:8px 16px;min-height:38px;max-width:44%;flex:none;}',
      '.nb-spot .nb-main-action:hover{background:color-mix(in srgb,var(--nb-accent) 86%,var(--nb-ink));color:var(--dsw-alias-bg-base,#fff);}',
      '.nb-spot .nb-main-action::after{content:"";display:inline-block;width:6px;height:6px;border:solid currentColor;border-width:1.5px 1.5px 0 0;transform:rotate(45deg);margin-left:9px;}',
      '.nb-tools{display:flex;align-items:center;flex-wrap:wrap;gap:6px;}',
      '.nb-tools .nb-btn{border-color:var(--nb-line);font-weight:500;}',
      '.nb-tools .nb-btn[aria-expanded=true]{background:var(--nb-wash);color:var(--nb-accent);border-color:currentColor;}',
      '.nb-context{margin-left:auto;color:var(--nb-muted);font-size:12px;font-variant-numeric:tabular-nums;text-wrap:balance;}',
      '.nb-workspace{display:grid;gap:14px;grid-template-columns:minmax(0,1fr);}',
      '.nb-segments{display:flex;align-items:center;flex-wrap:wrap;gap:5px;}',
      '.nb-segments .nb-btn[aria-pressed=true],.nb-tool .nb-btn[aria-pressed=true]{color:var(--nb-ink);background:var(--nb-soft);font-weight:600;}',
      '.nb-segments .nb-refresh{margin-left:auto;color:var(--nb-accent);}',
      '.nb-tool{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;}',
      '.nb-tool input[type=search]{max-width:none;min-height:40px;width:100%;padding-inline:14px;border-radius:10px;}',
      '.nb-tool .nb-lookup{align-items:stretch;}',
      '.nb-tool .nb-lookup .nb-btn{min-width:80px;}',
      '.nb-tool .nb-quick__list{max-height:none;overflow:visible;gap:0;}',
      '.nb-tool .nb-quick__list li{padding:14px 0;}',
      '.nb-tool .nb-quick__list details{margin-top:8px;}',
      '.nb-tool summary{cursor:pointer;color:var(--nb-accent);}',
      '.nb-tool--history .nb-quick__list{max-height:26rem;overflow:auto;padding:0 16px;border:1px solid var(--nb-line);border-radius:12px;}',
      '.nb-tool--history li .nb-quick__line:first-child{color:var(--nb-ink);font-weight:500;}',
      '.nb-tool--history li .nb-btn--danger{margin-left:auto;}',
      '.nb-hub .nb-quick__panel{margin:0;}',
      '.nb-hub .nb-quick__panel .nb-quick__list{max-height:none;overflow:visible;}',
      '.nb-hub .nb-mode,.nb-hub .nb-diagnose,.nb-hub .nb-tools .nb-btn{min-height:34px;}',
      '.nb-hub .nb-quick__row .nb-btn:hover{background:var(--nb-wash);}',
      '.nb-hub .nb-quick__row .nb-btn--solid{border-width:1px;}',
      '.nb-hub .nb-quick__row .nb-btn--primary{color:var(--nb-accent);}',
      '.nb-hub .nb-quick__line code{font-weight:400;overflow-wrap:anywhere;}',
      '.nb-hub .nb-entry{padding:17px 0;}',
      '.nb-hub .nb-actions .nb-review{background:transparent;color:var(--nb-accent);border-color:var(--nb-line);}',
      '.nb-hub .nb-actions .nb-review:hover,.nb-hub .nb-actions .nb-review[aria-expanded=true]{background:var(--nb-wash);border-color:currentColor;}',
      '.nb-hub .nb-btn:focus-visible{outline-offset:2px;}',
      '@container (max-width:740px){',
      '.nb-hub .nb-meta{margin-left:0;padding:0;border:0;flex-basis:100%;}',
      '.nb-hub .nb-head{gap:6px 8px;}',
      '.nb-spot{padding:18px;gap:12px;}',
      '.nb-context{flex-basis:100%;margin:2px 0;}',
      '.nb-hub .nb-mode,.nb-hub .nb-diagnose,.nb-hub .nb-tools .nb-btn{min-height:36px;}',
      '}',
      '@container (max-width:520px){',
      '.nb-hub .nb-sub{display:none;}',
      '.nb-nav{gap:4px;}',
      '.nb-nav .nb-btn{flex:1;gap:6px;padding:8px 3px;}',
      '.nb-spot{display:grid;grid-template-columns:auto minmax(0,1fr);gap:9px 12px;padding:13px;}',
      '.nb-spot__note{margin-top:3px;text-wrap:balance;}',
      '.nb-hub .nb-quick{gap:7px;}',
      '.nb-tools .nb-context{display:none;}',
      '.nb-context--compact{display:block;}',
      '.nb-spot__icon{height:36px;width:36px;border-radius:9px;}',
      '.nb-spot .nb-main-action,.nb-spot>.nb-btn{grid-column:1/-1;max-width:none;width:100%;}',
      '.nb-hub .nb-summary,.nb-workspace{margin-top:16px;}',
      '.nb-segments{gap:3px;}',
      '.nb-segments .nb-btn{padding:6px;}',
      '.nb-tool .nb-lookup .nb-btn{flex-grow:1;min-height:38px;}',
      '.nb-tool--history .nb-quick__list{max-height:none;overflow:visible;padding:0 12px;}',
      '.nb-tool--history li .nb-btn--danger{margin-left:0;}',
      '}',
      '@container (max-width:340px){.nb-nav svg{display:none;}.nb-hub .nb-title{font-size:16px;}.nb-hub .nb-title svg{display:none;}}',
      // The asset library view. Layout and hierarchy follow the standalone
      // `nebis ui` page; every colour still comes from a host theme token.
      '.nb-assets{margin-top:16px;display:grid;gap:16px;}',
      '.nb-assets__bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 14px;}',
      '.nb-assets__scope{font-size:12px;font-weight:600;color:var(--dsw-alias-state-success-primary,#0f7b6c);}',
      '.nb-atoast{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-radius:10px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 8%,transparent);font-size:var(--dsh-content-font-size-secondary,13px);}',
      '.nb-astats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;}',
      '.nb-astat{padding:12px 14px;border:1px solid var(--nb-line);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);min-width:0;}',
      '.nb-astat__label{font-size:12px;color:var(--nb-muted);}',
      '.nb-astat__value{font-size:26px;font-weight:650;line-height:1.25;font-variant-numeric:tabular-nums;}',
      '.nb-astat__sub{font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);overflow-wrap:anywhere;}',
      '.nb-atabs{display:flex;flex-wrap:wrap;gap:2px;border-bottom:1px solid var(--nb-line);}',
      '.nb-atab{font:inherit;font-size:var(--dsh-content-font-size,14px);color:var(--nb-muted);background:transparent;border:0;border-bottom:2px solid transparent;padding:8px 12px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;}',
      '.nb-atab:hover{color:var(--nb-ink);}',
      '.nb-atab--on{color:var(--nb-ink);border-color:var(--nb-ink);font-weight:600;}',
      '.nb-atab:focus-visible,.nb-apill:focus-visible,.nb-acard .nb-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px;}',
      '.nb-atab__count{font-size:11px;font-weight:600;line-height:18px;padding:0 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,#f6f8fa);color:var(--nb-muted);font-variant-numeric:tabular-nums;}',
      '.nb-atoolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;}',
      '.nb-apills{display:flex;flex-wrap:wrap;gap:6px;}',
      '.nb-apill{font:inherit;font-size:12px;color:var(--nb-muted);background:transparent;border:1px solid transparent;border-radius:999px;padding:3px 12px;min-height:28px;cursor:pointer;}',
      '.nb-apill:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,0.05));}',
      '.nb-apill--on{background:var(--dsw-alias-label-primary,#19212e);color:var(--dsw-alias-bg-base,#fff);}',
      '.nb-asearch{display:flex;flex-wrap:wrap;align-items:center;gap:6px;flex:1 1 260px;justify-content:flex-end;}',
      '.nb-asearch .nb-lookup__input{flex:1 1 160px;max-width:320px;min-width:0;}',
      '.nb-select{font:inherit;font-size:12px;color:var(--nb-ink);background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--nb-line);border-radius:8px;padding:5px 8px;min-height:32px;max-width:100%;}',
      '.nb-alist{display:grid;gap:10px;}',
      '.nb-acard{border:1px solid var(--nb-line);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);padding:14px 16px;min-width:0;}',
      '.nb-acard--deferred{opacity:.7;}',
      '.nb-acard__head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px 14px;flex-wrap:wrap;}',
      '.nb-acard__main{min-width:0;flex:1 1 240px;}',
      '.nb-acard__title{font-size:15px;font-weight:650;margin:0 0 4px;overflow-wrap:anywhere;}',
      '.nb-acard__summary{font-size:var(--dsh-content-font-size-secondary,13px);color:var(--nb-muted);margin:0 0 8px;overflow-wrap:anywhere;}',
      '.nb-ameta{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;font-size:12px;color:var(--nb-muted);}',
      '.nb-ameta__plain{font-size:12px;color:var(--nb-muted);}',
      '.nb-abadge{display:inline-flex;align-items:center;padding:0 8px;border-radius:999px;font-size:11px;font-weight:600;line-height:20px;border:1px solid transparent;white-space:nowrap;}',
      '.nb-abadge--rule{color:var(--nb-accent);background:var(--nb-wash);}',
      '.nb-abadge--playbook{color:var(--dsw-alias-brand-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 12%,transparent);}',
      '.nb-abadge--t3{color:var(--dsw-alias-state-success-primary,#0f7b6c);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 12%,transparent);}',
      '.nb-abadge--t2{color:var(--nb-accent);background:var(--nb-wash);}',
      '.nb-abadge--t1{color:var(--dsw-alias-state-warn-label,#b45309);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 12%,transparent);}',
      '.nb-abadge--t0{color:var(--nb-muted);background:var(--dsw-alias-bg-layer-2,#f6f8fa);}',
      '.nb-acard__actions{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;}',
      '.nb-acard__actions--split{justify-content:space-between;gap:8px 14px;margin-top:10px;}',
      '.nb-acard__detail{margin-top:12px;display:grid;gap:10px;}',
      '.nb-abody{white-space:pre-wrap;overflow-wrap:anywhere;font-size:var(--dsh-content-font-size-secondary,13px);background:var(--dsw-alias-bg-layer-2,#f6f8fa);border-radius:8px;padding:10px 12px;}',
      '.nb-aba{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;}',
      '.nb-aba__box{border:1px solid var(--nb-line);border-radius:8px;padding:8px 10px;font-size:12px;overflow-wrap:anywhere;white-space:pre-wrap;}',
      '.nb-aba__box--after{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 7%,transparent);}',
      '.nb-aba__label{font-weight:600;color:var(--nb-muted);margin-bottom:3px;}',
      '.nb-aevid{font-size:12px;color:var(--nb-muted);overflow-wrap:anywhere;}',
      '.nb-aaudit{font-size:12px;color:var(--nb-muted);}',
      '.nb-aaudit summary{cursor:pointer;padding:2px 0;}',
      '.nb-aaudit__grid{display:grid;gap:2px;margin-top:4px;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;overflow-wrap:anywhere;}',
      '.nb-aempty{border:1px dashed var(--nb-line);border-radius:12px;padding:24px 16px;text-align:center;}',
      '.nb-aempty h3{font-size:14px;margin:0 0 4px;}',
      '.nb-asub{font-size:14px;font-weight:600;margin:6px 0 0;display:flex;align-items:center;gap:8px;}',
      '.nb-areason{font-size:12px;color:var(--dsw-alias-state-warn-label,#b45309);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 9%,transparent);border-radius:8px;padding:6px 10px;margin-bottom:8px;overflow-wrap:anywhere;}',
      '.nb-afield{display:grid;gap:4px;margin-top:8px;}',
      '.nb-afield label{font-size:12px;font-weight:600;color:var(--nb-muted);}',
      '.nb-afield .nb-lookup__input,.nb-afield .nb-select{width:100%;max-width:none;font-size:var(--dsh-content-font-size-secondary,13px);}',
      '.nb-textarea{font:inherit;font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-primary,#1f2328);background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:8px;padding:7px 9px;width:100%;resize:vertical;line-height:1.5;}',
      '.nb-textarea:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:1px;}',
      '.nb-amback{position:fixed;inset:0;z-index:50;background:color-mix(in srgb,var(--dsw-alias-label-primary,#000) 35%,transparent);display:flex;align-items:flex-start;justify-content:center;padding:8vh 16px 24px;overflow:auto;}',
      '.nb-amodal{width:min(640px,100%);max-height:84vh;overflow:auto;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1f2328);border:1px solid var(--nb-line);border-radius:14px;padding:16px 18px;box-shadow:0 18px 48px color-mix(in srgb,var(--dsw-alias-label-primary,#000) 22%,transparent);}',
      '.nb-amodal__head{display:flex;align-items:center;justify-content:space-between;gap:10px;}',
      '.nb-amodal__head h2{font-size:16px;margin:0;}',
      '.nb-amodal__foot{display:flex;justify-content:flex-end;flex-wrap:wrap;gap:6px;margin-top:14px;}',
      '.nb-adigest{display:grid;gap:6px;margin-top:10px;}',
      '.nb-adigest__list{margin:0;padding-left:18px;}',
      '@container (max-width:640px){.nb-astats{grid-template-columns:repeat(2,minmax(0,1fr));}.nb-aba{grid-template-columns:1fr;}.nb-asearch{justify-content:flex-start;}}',
    ].join('')

    /**
     * One POST, one JSON document. The envelope is the Host half's contract.
     *
     * A body that is not JSON is answered with a key rather than a sentence:
     * the page's own words come from the dictionary, and this function has none.
     */
    function request(route, body) {
      return fetch(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body === undefined ? {} : body),
        credentials: 'same-origin',
      }).then((response) =>
        response.json().catch(() =>
          response.ok
            ? { ok: false, errorKey: 'error.notJson' }
            : { ok: false, error: `HTTP ${response.status}` },
        ),
      )
    }

    /**
     * The page's whole state, in one subscribable object.
     *
     * `useSyncExternalStore` wants a stable snapshot, so the object is replaced on
     * every change rather than mutated. The poll loop lives in an effect so that
     * unmounting the panel (the user switches to the Conversation) stops it: a
     * panel nobody is looking at must not keep spawning kernels.
     */
    function createStore() {
      let state = {
        phase: 'loading',
        report: null,
        meta: null,
        today: null,
        shortcut: null,
        page: 'assets',
        knowledgeView: 'search',
        savedPanels: {},
        // A failure is either the kernel's own sentence (`error`) or a key for
        // one of this page's (`errorKey`); nothing outside the render has the
        // dictionary, so the key is stored and the render resolves it.
        error: null,
        errorKey: null,
        trace: null,
        traceFor: null,
        traceError: null,
        traceErrorKey: null,
        tracing: false,
        // The action a human is in the middle of: which proposal, which verb,
        // the summary it is reading, and what came of it.
        action: null,
        // The reason being written for each proposal, kept by id: a reader who
        // checks where a proposal came from before refusing it must not lose
        // the sentence they already wrote.
        reasons: {},
        // What was done, newest first, until it is dismissed.
        outcomes: [],
        // The chain that was asked for by name, and what was typed to ask.
        chain: null,
        chainQuery: '',
        // Which waiting proposals the table shows: all, pass, refused.
        filter: 'all',
        // The one proposal whose kernel explanation is open, and what came back.
        why: null,
        // The team account: absent until the reader asks, because reading it is a
        // file read and most visits are about this machine.
        team: null,
        // The asset library document (`nebis ui --json`) and the page state the
        // asset view owns. `assetsAttemptKey` is the one-attempt latch: a failed
        // read is retried when the revision or language changes, not per poll.
        assets: null,
        assetsAttemptKey: null,
        assetsLoadingKey: null,
        assetsError: null,
        assetsErrorKey: null,
        assetTab: 'assets',
        assetCat: 'all',
        assetKind: 'all',
        assetQuery: '',
        assetOpen: {},
        assetDeferred: {},
        assetEdits: {},
        assetCapture: null,
        assetDigest: false,
        assetToast: null,
        assetBusy: false,
      }
      // One opener per kind of panel: a chain opened from inside a summary must
      // not take the summary's own way back.
      const openers = { action: null, trace: null, chain: null, shortcut: null, asset: null }
      const listeners = new Set()
      return {
        get: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        set(patch, { knowledgeChanged = false } = {}) {
          const changed = knowledgeChanged || (patch.meta && patch.meta.revision !== state.meta?.revision)
          state = { ...state, ...patch }
          if (changed) {
            // 替换在途请求持有的对象，迟到的响应就无法再写回当前页或缓存。
            const current = state.shortcut?.view === 'search'
            const search = current ? state.shortcut : state.savedPanels.search
            if (search?.busy || search?.value) {
              const expired = { view: 'search', query: search.query, expired: true }
              if (current) state.shortcut = expired
              else state.savedPanels = { ...state.savedPanels, search: expired }
            }
          }
          for (const listener of listeners) listener()
        },
        /** The control that opened a panel of this kind, so closing it can hand focus back. */
        rememberOpener(kind, node) {
          if (kind in openers) openers[kind] = node ?? null
        },
        opener: (kind) => openers[kind] ?? null,
      }
    }

    /** `{name}` substitution for a localized template. */
    function fill(template, params) {
      return String(template).replace(/\{(\w+)\}/g, (whole, key) => (params[key] === undefined ? '' : String(params[key])))
    }

    /**
     * A word from the dictionary, or the fallback when it has no such key.
     *
     * The locale service answers a missing key with the key itself, so a value
     * built from data (`risk.high`, `status.merged`) would otherwise print
     * `risk.high` on the page the first time the kernel grew a value.
     */
    function word(t, key, fallback) {
      const value = t(key)
      return typeof value === 'string' && value !== '' && value !== key ? value : fallback
    }

    const pad2 = (value) => String(value).padStart(2, '0')

    const formatters = {
      percent: (value) => (typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—'),
      count: (value) => (typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString() : '—'),
      day: (value) => (typeof value === 'string' && value.length >= 10 ? value.slice(0, 10) : '—'),
      time: (value) => {
        if (typeof value !== 'string' || value.length < 16) return '—'
        const when = new Date(value)
        if (Number.isNaN(when.getTime())) return '—'
        const clock = `${pad2(when.getHours())}:${pad2(when.getMinutes())}`
        // A clock alone makes a report from yesterday look current.
        const now = new Date()
        const today = when.getFullYear() === now.getFullYear() && when.getMonth() === now.getMonth() && when.getDate() === now.getDate()
        return today ? clock : `${pad2(when.getMonth() + 1)}-${pad2(when.getDate())} ${clock}`
      },
      text: (value, max) => {
        const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
        const trimmed = text.replace(/\s+/g, ' ').trim()
        return max !== undefined && trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
      },
    }

    /** A finite number or 0 — the shape every count in this page takes. */
    function num(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : 0
    }

    /**
     * A share worth printing, or nothing.
     *
     * The denominator decides: below SMALL_SAMPLE the two numbers are printed
     * beside the bar instead, and the card says no ratio at all.
     */
    function ratioText(ratio, total) {
      if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return ''
      if (total < SMALL_SAMPLE) return ''
      return formatters.percent(ratio)
    }

    /** Whether a poll's meta says anything the page is not already showing. */
    function sameMeta(a, b) {
      if (a === null || a === undefined || b === null || b === undefined) return false
      return (
        a.revision === b.revision &&
        a.watching === b.watching &&
        a.due === b.due &&
        a.scope === b.scope &&
        a.root === b.root &&
        a.error === b.error &&
        JSON.stringify(a.receipt) === JSON.stringify(b.receipt) &&
        JSON.stringify(a.assistant) === JSON.stringify(b.assistant)
      )
    }

    async function shortcutRequest(op, locale, params = {}) {
      try {
        return await request(SHORTCUT_ROUTE, { op, locale, ...params })
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    }

    // 由报告刷新触发。无监听器时忽略生成时间，避免每次读到相同报告都再启动一次内核。
    async function readToday(store, localeOf, revision, force = false) {
      const { meta, report, today } = store.get()
      if (!meta?.assistant) return
      const locale = localeOf()
      const date = new Date().toDateString()
      const key = JSON.stringify([date, locale, meta.root, meta.assistant.scope, revision, meta.due,
        meta.watching === false ? [report?.capture, report?.reflection, report?.gate?.pending?.total] : null])
      if (!force && today?.key === key) return
      const loading = { key, date, loading: true }
      store.set({ today: loading })
      const answer = await shortcutRequest('today', locale)
      if (store.get().today !== loading) return
      if (localeOf() !== locale) return store.set({ today: null })
      store.set({ today: { key, date, loading: false, ...(answer.ok ? { value: answer.value } : failure(answer, 'quick.failed')) } })
    }

    /**
     * Read the asset library for this revision and language.
     *
     * This is `nebis ui --json`, the same document the standalone asset page is
     * built from. The attempt key makes a failed read one attempt per revision
     * and language rather than one kernel spawn per poll; a forced read is how
     * a capture asks again immediately after its write.
     */
    async function readAssets(store, localeOf, revision, force = false) {
      const current = store.get()
      const locale = localeOf()
      const key = JSON.stringify([
        revision,
        locale,
        current.meta?.root ?? null,
        current.meta?.assistant?.scope ?? null,
      ])
      if (!force && current.assetsAttemptKey === key) return
      if (current.assetsLoadingKey === key) return
      store.set({ assetsAttemptKey: key, assetsLoadingKey: key })
      try {
        const answer = await request(ASSETS_ROUTE, { locale })
        if (store.get().assetsLoadingKey !== key) return
        if (localeOf() !== locale) {
          store.set({ assetsLoadingKey: null, assetsAttemptKey: null })
          return
        }
        if (answer.ok) {
          store.set({ assets: answer.value, assetsLoadingKey: null, assetsError: null, assetsErrorKey: null })
        } else {
          store.set({
            assetsLoadingKey: null,
            assetsError: typeof answer.error === 'string' ? answer.error : null,
            assetsErrorKey: typeof answer.error === 'string' ? null : (typeof answer.errorKey === 'string' ? answer.errorKey : 'assets.failed'),
          })
        }
      } catch (err) {
        if (store.get().assetsLoadingKey === key) {
          store.set({ assetsLoadingKey: null, assetsError: String((err && err.message) || err), assetsErrorKey: null })
        }
      }
    }

    /** A document written for a reader in another language is not an answer. */
    function wrongLanguage(value, locale) {
      return locale !== null && typeof value?.locale === 'string' && value.locale !== locale
    }

    /**
     * Whether a waiting row is one the filter shows.
     *
     * The verdict is the kernel's own field, so the filter counts and narrows
     * by it without a second opinion on what "would pass" means.
     */
    function rowShown(row, filter) {
      const passes = row?.veto === null || row?.veto === undefined
      return filter === 'pass' ? passes : filter === 'refused' ? !passes : true
    }

    /** A failed answer as state: the kernel's own sentence, or a key for ours. */
    function failure(answer, fallbackKey) {
      return typeof answer.error === 'string'
        ? { error: answer.error, errorKey: null }
        : { error: null, errorKey: typeof answer.errorKey === 'string' ? answer.errorKey : fallbackKey }
    }

    /** The id of the element a proposal's row is addressed by. */
    function slugOf(id) {
      return String(id ?? '').replace(/[^A-Za-z0-9_-]/g, '')
    }

    /** One of this page's own elements, by id — never another plugin's. */
    function ownElement(id) {
      if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return null
      return document.getElementById(id)
    }

    /**
     * Read the document a human approves.
     *
     * Approving is a decision about a document: the page fetches the same
     * `proposal show` the terminal would print, and the button that applies it
     * only appears once that document is on screen. The same read answers a
     * second question — what became of a proposal whose row has left the table
     * while its panel was open — so it lives here, where the poll loop can
     * reach it without a dictionary.
     */
    async function readSummary(store, localeOf, id, { recheck = false } = {}) {
      try {
        const answer = await request(PROPOSAL_ROUTE, localeOf() === null ? { id } : { id, locale: localeOf() })
        const action = store.get().action
        // The reader may have closed or switched the panel while this was read.
        if (action === null || action.id !== id || action.kind !== 'approve') return
        // `checked` marks a panel whose proposal has left the table: the read
        // that follows is asked once, not on every report that arrives after.
        const checked = recheck || action.checked === true
        if (answer.ok) {
          store.set({ action: { ...action, summary: answer.value, loading: false, checked, error: null, errorKey: null } })
        } else {
          store.set({ action: { ...action, loading: false, checked, ...failure(answer, 'error.proposalFailed') } })
        }
      } catch (err) {
        const action = store.get().action
        if (action === null || action.id !== id || action.kind !== 'approve') return
        const checked = recheck || action.checked === true
        store.set({ action: { ...action, loading: false, checked, error: String((err && err.message) || err), errorKey: null } })
      }
    }

    /**
     * Bring something that just opened into view and put keyboard focus in it.
     *
     * A stable function, so React calls it once per mount: an inline arrow
     * would be a new ref on every render and would take focus on every poll.
     */
    function reveal(node) {
      if (node === null || node === undefined) return
      if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
      if (typeof node.focus === 'function') node.focus({ preventScroll: true })
    }

    function Section(props) {
      const { title, action, children } = props
      return h(
        'section',
        { className: 'nb-section' },
        h(
          'div',
          { className: 'nb-section__head' },
          h('h2', { className: 'nb-section__title' }, title),
          action ?? null,
        ),
        children,
      )
    }

    /** A section that folds away, so the page above it stays the point. */
    function Collapsible(props) {
      const { label, badge, children, defaultOpen = false } = props
      const [open, setOpen] = React.useState(defaultOpen)
      return h(
        'div',
        { className: 'nb-panel' },
        h(
          'button',
          {
            type: 'button',
            className: 'nb-toggle',
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => setOpen(!open),
          },
          h('span', { className: 'nb-toggle__mark', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
          label,
          badge ? h('span', { className: 'nb-toggle__badge' }, badge) : null,
        ),
        open ? children : null,
      )
    }

    function Bar(props) {
      const { segs } = props
      const visible = segs.filter((seg) => seg.frac > 0)
      // The legend beside it carries the same numbers as words, so the bar is
      // decoration for anyone who reads rather than looks.
      return h(
        'div',
        { className: 'nb-bar', 'aria-hidden': 'true' },
        visible.map((seg, index) =>
          h('div', {
            key: index,
            className: `nb-bar__seg nb-bar__seg--${seg.tone}`,
            style: { width: `${(seg.frac * 100).toFixed(2)}%` },
            title: seg.label ?? null,
          }),
        ),
      )
    }

    /** The colour a segment's swatch is painted with, by its tone. */
    function swatchOf(tone) {
      if (tone === 'keep') return 'var(--dsw-alias-state-success-primary,#16a34a)'
      if (tone === 'warn') return 'var(--dsw-alias-state-warn-primary,#d97706)'
      if (tone === 'danger') return 'var(--dsw-alias-state-error-primary,#dc2626)'
      return 'var(--dsw-alias-border-l2,#d1d5db)'
    }

    function Legend(props) {
      const { segs, note } = props
      const labelled = segs.filter((seg) => seg.label)
      if (labelled.length === 0) return null
      return h(
        'div',
        null,
        h(
          'div',
          { className: 'nb-legend' },
          labelled.map((seg, index) =>
            h(
              'span',
              { key: index, className: 'nb-legend__key' },
              // A count of zero stays — "0 rejected" is a fact a reader looks
              // for — but it gets no swatch, because the bar has no such part.
              seg.frac > 0 ? h('span', { className: 'nb-legend__swatch', style: { background: swatchOf(seg.tone) } }) : null,
              seg.label,
            ),
          ),
        ),
        note ? h('div', { className: 'nb-legend__note' }, note) : null,
      )
    }

    /**
     * The first card on the page: the answer, and what the loop needs next.
     *
     * Every number here is one the kernel already computed for `nebis report` —
     * the page does not count anything itself, so the card cannot disagree with
     * the terminal. The steps are the loop's own order — reflect, decide,
     * export, close the batch — and each is shown only while the kernel's state
     * says it is still open: a batch nobody has reflected on (`attempts: 0`),
     * proposals nobody has decided, a batch whose proposals are all decided. A
     * step that names a command names the one the loop actually runs.
     */
    function Summary(props) {
      const { report, t, mergedHere, scope, note, shortcuts, running } = props
      if (!report) return shortcuts
      const pending = report.gate?.pending ?? {}
      const total = num(pending.total)
      const oldest = num(pending.oldestDays)
      const batch = report.reflection?.batch ?? null
      const steps = []
      // Every command names the store it acts on. A bare `nebis reflect` run
      // somewhere else acts on whichever store that directory resolves to.
      const withScope = (cmd) => `${cmd} --scope ${scope}`
      const step = (key, cmd, params = {}) => {
        const [before, after] = fill(t(key), { ...params, cmd: '{cmd}' }).split('{cmd}')
        return h('li', { key, className: 'nb-next__step' }, before, h('code', { className: 'nb-next__cmd' }, withScope(cmd)), after)
      }
      if (!shortcuts && batch !== null && num(batch.attempts) === 0) {
        steps.push(step('next.reflect', 'nebis reflect', { n: formatters.count(num(batch.records)) }))
      }
      // Export is the step after a merge, and the page knows about a merge only
      // when it made one itself: nothing in the report says whether the store
      // has been exported since.
      if (!shortcuts && mergedHere === true) steps.push(step('next.export', 'nebis export --write'))
      // 结束复盘会释放批次，已经保存的提案仍可继续审阅。
      if (!running && batch !== null && num(batch.attempts) > 0) {

        const produced = batch.produced
        steps.push(
          typeof produced === 'number' && produced > 0
            ? step('next.close', 'nebis reflect --done', { n: formatters.count(produced) })
            : typeof produced === 'number' && !shortcuts
              ? step('next.closeEmpty', 'nebis reflect --done')
              : step('next.closeUnknown', 'nebis reflect --done'),
        )
      }
      // Proposals whose time cannot be read may or may not belong to the open
      // batch. That is not a step; it is a caveat on the count, and it is said
      // rather than left for the reader to infer from a number that looks exact.
      const unplaced = batch !== null ? num(batch.producedUnknown) : 0
      const next =
        steps.length > 0
          ? h(
              'div',
              { className: 'nb-next' },
              h('span', { className: 'nb-next__label' }, t('next.title')),
              h('ol', { className: 'nb-next__list' }, steps),
              unplaced > 0 ? h('span', { className: 'nb-next__note' }, fill(t('next.unplaced'), { n: formatters.count(unplaced) })) : null,
              note ? h('span', { className: 'nb-next__note' }, note) : null,

            )
          : null
      if (shortcuts) return h('div', { className: 'nb-summary' }, shortcuts, next)
      const title = total === 0 ? t('summary.none') : total === 1 ? t('summary.single') : fill(t('summary.pending'), { n: formatters.count(total) })
      return h(
        'div',
        { className: 'nb-summary' },
        h(
          'div',
          { className: 'nb-summary__line' },
          h('h2', { className: 'nb-summary__title' }, title),
          total > 0 && oldest > 0
            ? h('span', { className: 'nb-summary__meta' }, fill(t('summary.oldest'), { d: oldest, unit: oldest === 1 ? t('unit.day') : t('unit.days') }))
            : null,
        ),
        pending.outsideWindow > 0 ? h('div', { className: 'nb-note' }, fill(t('flow.outside'), { n: formatters.count(pending.outsideWindow) })) : null,
        next,
      )
    }

    /**
     * What the reader just did, kept where it cannot vanish with the row.
     *
     * A merge is not always the end of the story: the kernel can answer with a
     * warning ("this merge cannot be rolled back") that has to outlive the
     * second and a half until the next report removes the proposal from the
     * table. So the outcome is not drawn under the row at all — it is drawn
     * here, and it stays until it is dismissed.
     */
    function Outcomes(props) {
      const { outcomes, t, onDismiss } = props
      if (!Array.isArray(outcomes) || outcomes.length === 0) return null
      return h(
        'div',
        { className: 'nb-outcomes' },
        outcomes.map((outcome) => {
          const value = outcome.value ?? {}
          const warnings = [value.rollbackWarning, value.shadowWarning].filter(
            (warning) => typeof warning === 'string' && warning !== '',
          )
          const accepted = outcome.kind === 'approve'
          // A write the kernel answered with a refusal did not happen, and is
          // kept as its own kind of outcome: the reader asked for it.
          const failed = outcome.failed === true
          const title = failed
            ? fill(t(accepted ? 'outcome.notMerged' : 'outcome.notRefused'), { id: outcome.id })
            : accepted
              ? fill(t('outcome.merged'), { id: outcome.id, risk: word(t, `risk.${value.risk}`, value.risk ?? '—') })
              : fill(t('outcome.rejected'), { id: outcome.id })
          return h(
            'div',
            {
              key: `${outcome.id}:${outcome.kind}:${failed ? 'failed' : 'done'}`,
              className: failed ? 'nb-outcome nb-outcome--failed' : 'nb-outcome',
              role: 'status',
              tabIndex: -1,
              ref: outcome.focus === true ? reveal : null,
            },
            h('span', { className: 'nb-check', 'aria-hidden': 'true' }, failed ? '!' : '✓'),
            h(
              'div',
              { className: 'nb-outcome__body' },
              h('div', { className: 'nb-outcome__title' }, title),
              failed
                ? h('div', { className: 'nb-outcome__warn' }, formatters.text(outcome.error, 300))
                : !accepted && outcome.reason
                  ? h('div', { className: 'nb-outcome__reason' }, fill(t('outcome.reason'), { reason: outcome.reason }))
                  : null,
              warnings.map((warning, index) => h('div', { key: index, className: 'nb-outcome__warn' }, warning)),
            ),
            h('button', { type: 'button', className: 'nb-btn', onClick: () => onDismiss(outcome.id) }, t('outcome.dismiss')),
          )
        }),
      )
    }

    /**
     * What the loop is holding: memory claims by where they are in their life.
     *
     * `expired` and `retired` are two different things and the page keeps them
     * apart. An expired claim passed its own date and nobody retired it — it is
     * still merged, and no longer read. A retired one is a person having
     * stopped it. The kernel counts them separately; a page that added them
     * back together would hide the first, which is the one that needs a
     * decision.
     */
    function Memory(props) {
      const { memory, t } = props
      const active = num(memory.active)
      const states = [
        ['scheduled', num(memory.scheduled)],
        ['expired', num(memory.expired)],
        ['retired', num(memory.retired)],
        ['rolled_back', num(memory.rolled_back)],
        ['superseded', num(memory.superseded)],
        ['proposed', num(memory.proposed)],
      ].filter(([, count]) => count > 0)
      if (active === 0 && states.length === 0) return null
      const expired = num(memory.expired)
      const retired = num(memory.retired)
      return h(
        'div',
        { className: 'nb-memory' },
        h('span', { className: 'nb-memory__label' }, t('memory.title')),
        h('span', { className: 'nb-memory__value' }, fill(t('memory.active'), { n: formatters.count(active) })),
        states.map(([state, count]) =>
          h(
            'span',
            { key: state, className: `nb-memory__state nb-memory__state--${state}` },
            fill(t(`memory.${state}`), { n: formatters.count(count) }),
          ),
        ),
        expired > 0 || retired > 0 ? h('div', { className: 'nb-memory__note' }, t('memory.note')) : null,
      )
    }

    /**
     * The loop, as four stages that each show their own split.
     *
     * The stages do not share a unit — turns, batches, proposals, skills — so
     * this is a chain and not a funnel: nothing narrows, and no bar compares two
     * stages to each other. A bar only ever splits one stage's own total, and
     * the legend under it names every part with the kernel's own count, so a
     * reader can add them up. What a stage lost — turns the hook dropped, a
     * batch file that would not parse, a merge that needed `--force` — is
     * printed on the stage it happened to, because that is where the question
     * "is this stage healthy?" is asked.
     */
    function Flow(props) {
      const { report, t, onChain } = props
      const capture = report.capture ?? {}
      const reflection = report.reflection ?? {}
      const gate = report.gate ?? {}
      const consumption = report.consumption ?? {}
      const coverage = report.coverage ?? {}
      const merged = gate.merged ?? {}
      const rejected = gate.rejected ?? {}
      const rolled = gate.rolledBack ?? {}
      const pending = gate.pending ?? {}
      const skills = consumption.skills ?? {}
      const batches = reflection.batches ?? {}
      const dropped = capture.dropped ?? {}

      const records = num(capture.records)
      const learnable = num(capture.learnable)
      const malformed = num(capture.malformed)
      const droppedTotal = num(dropped.total)
      const closed = num(batches.closed)
      const productive = num(batches.productive)
      const empty = num(batches.empty)
      const undecided = num(batches.undecided)
      const unreadable = num(batches.unreadable)
      const filed = num(gate.filed)
      const mergedTotal = num(merged.total)
      const forced = num(merged.forced)
      const autoMerged = num(merged.autoMerged)
      const rejectedTotal = num(rejected.total)
      const rolledTotal = num(rolled.total)
      const pendingTotal = num(pending.total)
      const skillTotal = num(skills.total)
      const read = num(skills.read)
      const neverRead = Array.isArray(skills.neverRead)
        ? skills.neverRead.filter((name) => typeof name === 'string' && name !== '')
        : []

      const decided = mergedTotal + rejectedTotal + rolledTotal
      const share = (part, whole) => (whole > 0 ? part / whole : 0)
      const count = formatters.count
      const rate = (key, ratio, total) => {
        const text = ratioText(ratio, total)
        return text === '' ? null : fill(t(key), { rate: text })
      }
      const droppedReasons = Object.entries(dropped.byReason ?? {})
        .sort((a, b) => num(b[1]) - num(a[1]) || String(a[0]).localeCompare(String(b[0])))
        .map(([reason, n]) => `${reason} ×${count(num(n))}`)
        .join(', ')
      // Every skill the store holds, in the kernel's order. A count of skills
      // nobody opened is a budget question, and a budget question needs names —
      // and a name is a chain: which body is live, what wrote it, who read it.
      const skillNames = (Array.isArray(skills.names) ? skills.names : []).filter((name) => typeof name === 'string' && name !== '')
      const neverSet = new Set(neverRead)
      const mergedRate = rate('rate.merged', merged.acceptRate, decided)

      const stages = [
        {
          key: 'capture',
          label: t('stage.capture'),
          value: records,
          unit: t('unit.turns'),
          sub: rate('rate.learnable', capture.learnableRate, records),
          segs: [
            { frac: share(learnable, records), tone: 'keep', label: fill(t('line.learnable'), { n: count(learnable) }) },
            {
              frac: share(records - learnable - malformed, records),
              tone: 'loss',
              label: fill(t('line.notLearnable'), { n: count(records - learnable - malformed) }),
            },
            // A record the kernel could not read is a loss, and a loss of zero
            // is not a fact anybody came to look for.
            {
              frac: share(malformed, records),
              tone: 'warn',
              label: malformed > 0 ? fill(t('line.unreadable'), { n: count(malformed) }) : null,
            },
          ],
          warns: [droppedTotal > 0 ? fill(t('warn.dropped'), { n: count(droppedTotal), reasons: droppedReasons || '—' }) : null],
        },
        {
          key: 'reflection',
          label: t('stage.reflection'),
          value: closed,
          unit: t('unit.batches'),
          sub:
            productive >= SMALL_SAMPLE && typeof reflection.proposalsPerBatch === 'number'
              ? fill(t('rate.perBatch'), { n: reflection.proposalsPerBatch.toFixed(1) })
              : null,
          segs: [
            { frac: share(productive, closed), tone: 'keep', label: fill(t('line.productive'), { n: count(productive) }) },
            { frac: share(empty, closed), tone: 'loss', label: fill(t('line.empty'), { n: count(empty) }) },
          ],
          warns: [
            undecided > 0 ? fill(t('warn.undecided'), { n: count(undecided) }) : null,
            unreadable > 0 ? fill(t('warn.unreadable'), { n: count(unreadable) }) : null,
          ],
        },
        {
          key: 'gate',
          label: t('stage.gate'),
          value: filed,
          unit: t('unit.proposals'),
          sub: mergedRate,
          segs: [
            { frac: share(mergedTotal, decided), tone: 'keep', label: fill(t('line.merged'), { n: count(mergedTotal) }) },
            { frac: share(rolledTotal, decided), tone: 'warn', label: fill(t('line.rolled'), { n: count(rolledTotal) }) },
            { frac: share(rejectedTotal, decided), tone: 'danger', label: fill(t('line.rejected'), { n: count(rejectedTotal) }) },
          ],
          // What the rate is a rate of — but only where there is a rate to explain.
          note: mergedRate === null ? null : t('legend.decided'),
          // A merge recorded as forced is either a person overriding a rule
          // or the store's own auto-merge, which the kernel records in the same
          // shape. Both are counted by the kernel; neither is the other.
          warns: [
            forced > 0 ? fill(t('warn.forced'), { n: count(forced) }) : null,
            autoMerged > 0 ? fill(t('warn.autoMerged'), { n: count(autoMerged) }) : null,
          ],
        },
        {
          key: 'consumption',
          label: t('stage.consumption'),
          value: skillTotal,
          unit: t('unit.skills'),
          sub: rate('rate.read', skills.readRate, skillTotal),
          segs: [
            { frac: share(read, skillTotal), tone: 'keep', label: fill(t('line.read'), { n: count(read) }) },
            { frac: share(neverRead.length, skillTotal), tone: 'loss', label: fill(t('line.never'), { n: count(neverRead.length) }) },
          ],
          names: skillNames,
          never: neverSet,
          warns: [],
        },
      ]

      // A window that retention has already pruned is not an empty window. The
      // caveat belongs beside the numbers it qualifies, not behind a fold.
      const pruned = num(report.history?.days) > 0
      const caveats = []
      if (coverage.queue?.complete === false) caveats.push(fill(t('coverage.queue'), { d: formatters.day(coverage.queue.firstDay) }))
      if (coverage.batches?.complete === false) caveats.push(fill(t('coverage.batches'), { d: formatters.day(coverage.batches.first) }))
      if (coverage.usage?.complete === false) caveats.push(fill(t('coverage.usage'), { d: formatters.day(coverage.usage.first) }))
      // No queue day file at all is a third state, and the kernel keeps it
      // apart from a truncated window: either earlier days were pruned, or
      // nothing was ever recorded. The sentence must not claim the second for
      // a store that is the first.
      if (coverage.queue?.complete === null) caveats.push(pruned ? t('coverage.pruned') : t('coverage.noQueue'))

      // A store that holds nothing at all has no chain to draw: four cards of
      // zeros would be a shape with nothing in it. One sentence says what state
      // the loop is in and what to check — and only when every stage is empty
      // and the kernel says there is no queue, so a store whose queue is gone
      // but whose proposals remain still shows them.
      const memory = consumption.memory ?? {}
      const holdsNothing =
        coverage.queue?.complete === null &&
        !pruned &&
        records === 0 &&
        closed === 0 &&
        filed === 0 &&
        skillTotal === 0 &&
        pendingTotal === 0 &&
        num(memory.active) === 0 &&
        num(memory.scheduled) === 0 &&
        num(memory.expired) === 0 &&
        num(memory.retired) === 0 &&
        num(memory.rolled_back) === 0 &&
        num(memory.superseded) === 0 &&
        num(memory.proposed) === 0
      if (holdsNothing) {
        return h(
          'div',
          { className: 'nb-empty' },
          h('span', { className: 'nb-check', 'aria-hidden': 'true' }, '·'),
          h('span', null, t('flow.nothing')),
        )
      }

      return h(
        'div',
        null,
        h(
          'div',
          { className: 'nb-flow' },
          stages.map((stage) =>
            h(
              'div',
              { key: stage.key, className: 'nb-stage' },
              h('p', { className: 'nb-stage__label' }, stage.label),
              h(
                'div',
                { className: 'nb-stage__value' },
                count(stage.value),
                h('span', { className: 'nb-stage__unit' }, stage.unit),
              ),
              stage.sub ? h('div', { className: 'nb-stage__sub' }, stage.sub) : null,
              h(Bar, { segs: stage.segs }),
              h(Legend, { segs: stage.segs, note: stage.note ?? null }),
              stage.warns.filter(Boolean).map((line, warnIndex) => h('div', { key: warnIndex, className: 'nb-stage__warn' }, line)),
              stage.names && stage.names.length > 0 && typeof onChain === 'function'
                ? h(
                    'div',
                    { className: 'nb-stage__skills' },
                    stage.names.slice(0, 8).map((name) =>
                      h(
                        'button',
                        {
                          key: name,
                          type: 'button',
                          className: `nb-btn nb-btn--chip${stage.never.has(name) ? ' nb-skill--never' : ''}`,
                          title: stage.never.has(name) ? t('skill.never') : undefined,
                          onClick: (event) => onChain(name, event?.currentTarget ?? null),
                        },
                        name,
                      ),
                    ),
                    stage.names.length > 8
                      ? h('span', { className: 'nb-note nb-note--quiet' }, fill(t('flow.more'), { n: stage.names.length - 8 }))
                      : null,
                  )
                : null,
            ),
          ),
        ),
        h(Memory, { memory: consumption.memory ?? {}, t }),
        h('p', { className: 'nb-legend__note' }, t('legend.note')),
        caveats.length > 0
          ? h(
              'p',
              { className: 'nb-legend__note' },
              coverage.queue?.complete === null ? caveats.join(' · ') : `${t('coverage.lower')} · ${caveats.join(' · ')}`,
            )
          : null,
      )
    }

    /**
     * The colour a *decision* gets, which is not the colour a "would pass" gets.
     *
     * Green on this page means "this one can go through" (the pending table's
     * verdict). In the recent list, a green pill reading 已拒绝 is the opposite of
     * what the reader takes from green: a rejection is not a pass. So a merge is
     * green, a refusal keeps the kernel's tone only where the tone is a fault or a
     * rule (red / amber), and everything else — a human's no, a rollback — is
     * neutral, because a person deciding is not a fault.
     */
    function decisionTone(bucket, tone) {
      if (bucket === 'merged') return 'expected'
      if (bucket === 'rejected' && (tone === 'defect' || tone === 'policy')) return tone
      return 'unknown'
    }

    /** The verdict, in the reader's words, with the code beneath it. */
    function Verdict(props) {
      const { row, t } = props
      const veto = row?.veto
      if (veto === null || veto === undefined) {
        return h('span', { className: 'nb-verdict nb-verdict--expected' }, t('pending.wouldPass'))
      }
      const tone = typeof veto.tone === 'string' ? veto.tone : 'unknown'
      const label = word(t, `veto.${veto.type}`, word(t, `veto.${tone}`, String(veto.type ?? '—')))
      // `detail` is printed for the one veto whose code says nothing — the
      // kernel could not judge it, and the sentence is the reason. For every
      // other type the detail only repeats the code, and a code printed twice
      // reads like two problems.
      const detail = veto.type === 'unreadable' ? formatters.text(veto.detail, 220) : ''
      return h(
        'div',
        { className: 'nb-issue' },
        h('span', { className: `nb-verdict nb-verdict--${tone}` }, label),
        veto.advice ? h('div', { className: 'nb-advice' }, formatters.text(veto.advice, 220)) : null,
        veto.code ? h('code', { className: 'nb-code' }, String(veto.code)) : null,
        detail !== '' && detail !== String(veto.code) ? h('div', { className: 'nb-advice' }, detail) : null,
      )
    }

    /**
     * One proposal, explained by the kernel: `nebis explain <id>`.
     *
     * The row already carries a verdict and a code. What it cannot carry is the
     * answer to "so what would it take" — the kind of no it was, the sentence to
     * act on, and what `accept` would do with it, which is exactly what the
     * kernel writes for one id. Nothing here is computed; an answer the kernel
     * could not give is a sentence, not a guess.
     */
    function Why(props) {
      const { why, t } = props
      if (why === null || why === undefined) return null
      if (why.loading === true) return h('div', { className: 'nb-why' }, h('div', { className: 'nb-note' }, t('trace.loading')))
      if (typeof why.error === 'string' && why.error !== '') {
        return h('div', { className: 'nb-why' }, h('div', { className: 'nb-note' }, formatters.text(why.error, 300)))
      }
      const value = why.value ?? {}
      const verdict = String(value.verdict ?? '')
      const line =
        value.kind === 'code'
          ? t('why.settled')
          : verdict === 'would-pass'
            ? t('why.pass')
            : verdict === 'not-evaluated'
              ? t('why.unjudged')
              : t('why.refused')
      const rows = []
      if (typeof value.label === 'string' && value.label !== '') rows.push([t('why.category'), value.label])
      if (typeof value.advice === 'string' && value.advice !== '') rows.push([t('why.advice'), value.advice])
      if (typeof value.error === 'string' && value.error !== '') rows.push([t('why.unjudged'), value.error])
      return h(
        'div',
        { className: 'nb-why' },
        h('div', { className: 'nb-why__head' }, t('why.title')),
        h('div', { className: 'nb-note' }, line),
        rows.map(([key, body]) =>
          h(
            'div',
            { key, className: 'nb-why__row' },
            h('div', { className: 'nb-approve__key' }, key),
            h('div', { className: 'nb-approve__value' }, formatters.text(body, 400)),
          ),
        ),
      )
    }

// The team section, as source text, spliced into client.js.
    /**
     * The team account, as the ledger document has it.
     *
     * A separate section on purpose: these numbers are a different measurement
     * from the loop above — many machines, one window, merged by
     * `nebis-ledger merge` — and adding them to the local ones would be the
     * mixing the ledger exists to do carefully. Nothing here is computed; the
     * page prints the document's fields, and a document it cannot use is a
     * sentence, not a zero.
     */
    function Team(props) {
      const { team, t, onLoad } = props
      const control = (label) =>
        h('button', { type: 'button', className: 'nb-btn nb-btn--chip', onClick: onLoad }, label)
      if (team === null || team === undefined) {
        // Not asked for yet: one line and one control, not an empty panel.
        return h(
          'div',
          { className: 'nb-team' },
          h('div', { className: 'nb-note' }, t('team.note')),
          control(t('team.load')),
        )
      }
      if (team.loading === true) {
        return h('div', { className: 'nb-team' }, h('div', { className: 'nb-note' }, t('trace.loading')))
      }
      if (typeof team.error === 'string' && team.error !== '') {
        return h(
          'div',
          { className: 'nb-team' },
          h('div', { className: 'nb-note' }, formatters.text(team.error, 300)),
          control(t('team.load')),
        )
      }
      const value = team.value ?? {}
      if (value.configured === false) {
        return h('div', { className: 'nb-team' }, h('div', { className: 'nb-note' }, t('team.none')))
      }
      const ledger = value.ledger ?? {}
      const window = ledger.window ?? {}
      const sources = Array.isArray(ledger.sources) ? ledger.sources : []
      const refusals = Array.isArray(ledger.refusals) ? ledger.refusals : []
      const account = ledger.team ?? null
      if (account === null) {
        // A ledger whose reports were not one measurement: the collector said so,
        // and the page repeats it rather than printing a total.
        return h(
          'div',
          { className: 'nb-team' },
          h('div', { className: 'nb-note' }, fill(t('team.window'), { d: formatters.count(window.days), since: formatters.day(window.since), n: formatters.count(sources.length) })),
          h('div', { className: 'nb-note' }, formatters.text(ledger.error ?? 'no team account: the reports cover more than one scope or window', 300)),
          control(t('team.reload')),
        )
      }
      const records = account.records ?? {}
      const skills = account.skills ?? {}
      const proposals = account.proposals ?? {}
      const neverRead = Array.isArray(skills.neverRead) ? skills.neverRead : []
      const cards = [
        [t('team.records'), formatters.count(records.total), fill(t('team.learnable'), { n: formatters.count(records.learnable) })],
        [t('team.skills'), formatters.count(skills.total), fill(t('team.read'), { n: formatters.count(skills.read), m: formatters.count(neverRead.length) })],
        [
          t('team.proposals'),
          formatters.count(num(proposals.merged) + num(proposals.rejected) + num(proposals.rolled_back)),
          fill(t('team.merges'), { n: formatters.count(proposals.merged), m: formatters.count(proposals.rejected) }),
        ],
        [t('team.accept'), formatters.percent(proposals.acceptRate), ''],
      ]
      const trend = Array.isArray(account.trend) ? account.trend : []
      const evidence = Array.isArray(ledger.evidence) ? ledger.evidence : []
      return h(
        'div',
        { className: 'nb-team' },
        h('div', { className: 'nb-note' }, t('team.note')),
        h('div', { className: 'nb-note' }, `${t('team.file')} ${formatters.text(value.file, 120)}`),
        h(
          'div',
          { className: 'nb-note' },
          fill(t('team.window'), { d: formatters.count(window.days), since: formatters.day(window.since), n: formatters.count(sources.length) }),
        ),
        h(
          'div',
          { className: 'nb-team__cards' },
          cards.map(([label, value, detail]) =>
            h(
              'div',
              { key: label, className: 'nb-team__card' },
              h('b', null, label),
              h('span', { className: 'n' }, value),
              detail === '' ? null : h('div', { className: 'd' }, detail),
            ),
          ),
        ),
        refusals.length > 0
          ? h('div', { className: 'nb-advice' }, fill(t('team.lower'), { n: formatters.count(refusals.length) }))
          : null,
        trend.length > 0
          ? h(
              'div',
              null,
              h('div', { className: 'nb-note nb-note--quiet' }, t('team.trend')),
              h(
                'table',
                { className: 'nb-table nb-table--compact' },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    h('th', { className: 'nb-th', scope: 'col' }, t('team.week')),
                    h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('team.records')),
                    h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('team.learnable')),
                    h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('team.mergesColumn')),
                    h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('team.rollbacks')),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  trend.slice(-8).map((row) =>
                    h(
                      'tr',
                      { key: String(row.week) },
                      h('td', { className: 'nb-td' }, formatters.text(row.week, 12)),
                      h('td', { className: 'nb-td nb-td--num' }, formatters.count(row.records)),
                      h('td', { className: 'nb-td nb-td--num' }, formatters.count(row.learnable)),
                      h('td', { className: 'nb-td nb-td--num' }, formatters.count(row.merges)),
                      h('td', { className: 'nb-td nb-td--num' }, formatters.count(row.rollbacks)),
                    ),
                  ),
                ),
              ),
            )
          : null,
        evidence.length > 0
          ? h(
              'div',
              null,
              h('div', { className: 'nb-note nb-note--quiet' }, t('team.evidence')),
              h(
                'div',
                { className: 'nb-approve__list' },
                evidence.map((item, index) =>
                  h(
                    'div',
                    { key: index },
                    `[${formatters.text(item.status, 20)}] ${formatters.text(item.label, 80)} ` +
                      `${formatters.text(typeof item.value === 'object' ? JSON.stringify(item.value) : item.value, 120)} ` +
                      `· ${formatters.text(item.source, 80)}`,
                  ),
                ),
              ),
            )
          : null,
        control(t('team.reload')),
      )
    }

    /**
     * The box an opened thing puts under itself.
     *
     * It takes keyboard focus when it opens, so the next Tab is inside it
     * rather than on the next row's buttons; closing it hands focus back to
     * the control that opened it; and Escape closes it. Those three are what
     * makes a panel that opens below a row usable without a mouse.
     */
    function Drawer(props) {
      const { id, onClose, className, children } = props
      return h(
        'div',
        {
          id,
          className: className ? `nb-drawer ${className}` : 'nb-drawer',
          ref: reveal,
          tabIndex: -1,
          onKeyDown: (event) => {
            if (event.key !== 'Escape') return
            event.stopPropagation()
            onClose()
          },
        },
        children,
      )
    }

    /** A key/value sheet: the shape every chain is printed in. */
    function facts(t) {
      const rows = []
      const add = (key, value) => {
        if (value === null || value === undefined || value === '') return
        rows.push(
          h(
            'div',
            { key, className: 'nb-trace__row' },
            h('div', { className: 'nb-trace__key' }, key),
            h('div', { className: 'nb-trace__value' }, value),
          ),
        )
      }
      const list = (items) => h('div', { className: 'nb-trace__list' }, items)
      return {
        add,
        list,
        /** Gaps and warnings, which every kind of chain can carry. */
        addAll(key, items) {
          const lines = (Array.isArray(items) ? items : []).filter((line) => typeof line === 'string' && line !== '')
          if (lines.length === 0) return
          // The sentences are the kernel's (English); the label says so once,
          // rather than leaving a Chinese reader to wonder which half is missing.
          add(key, list([h('div', { key: 'why', className: 'nb-note nb-note--quiet' }, t('kernel.english')), ...lines.map((line, index) => h('div', { key: index }, `· ${formatters.text(line, 260)}`))]))
        },
        node: () => h('div', { className: 'nb-trace' }, rows),
      }
    }

    /** A ref that opens its own chain, when the page has somewhere to open it. */
    function RefButton(props) {
      // Not `ref`: React keeps that name for itself and would not pass it here.
      const { refId, onChain, fallback } = props
      const text = formatters.text(refId, 48)
      if (typeof onChain !== 'function' || typeof refId !== 'string' || refId === '') return text === '' ? (fallback ?? '—') : text
      return h('button', { type: 'button', className: 'nb-btn nb-btn--ref', onClick: (event) => onChain(refId, event?.currentTarget ?? null) }, text)
    }

    /** A timestamp short enough to read in a list: `2026-12-09 05:51`. */
    function stamp(value) {
      return formatters.text(value, 16).replace('T', ' ')
    }

    /**
     * One proposal's chain: what it claims, what it cited, what it became.
     *
     * The evidence rows name sessions, and a session is a chain of its own — so
     * each one is a control when the page has somewhere to open it.
     */
    function TracePanel(props) {
      const { trace, error, loading, t, onChain } = props
      if (loading) return h('div', { className: 'nb-trace' }, h('div', { className: 'nb-note' }, t('trace.loading')))
      if (error !== null) {
        return h('div', { className: 'nb-trace' }, h('div', { className: 'nb-note' }, error))
      }
      if (trace === null) return null
      if (trace.kind !== 'proposal') return h(ChainView, { trace, t, onChain })
      const sheet = facts(t)
      const proposal = trace.proposal ?? {}
      const overrode = (Array.isArray(proposal.overrode) ? proposal.overrode : []).filter((item) => typeof item === 'string' && item !== '')
      const automatic = overrode.includes('auto-merge')
      sheet.add(t('trace.claim'), formatters.text(proposal.claim, 400))
      sheet.add(
        t('trace.risk'),
        [
          word(t, `risk.${proposal.risk}`, formatters.text(proposal.risk, 20)),
          proposal.forced === true
            ? `${t(automatic ? 'trace.autoMerged' : 'trace.forced')}${!automatic && overrode.length > 0 ? ` (${overrode.map((item) => formatters.text(item, 60)).join(', ')})` : ''}`
            : null,
        ]
          .filter(Boolean)
          .join(' · '),
      )
      sheet.add(
        t('trace.status'),
        [
          word(t, `status.${proposal.status}`, formatters.text(proposal.status, 20)),
          stamp(proposal.appliedAt ?? proposal.rejectedAt ?? proposal.rolledBackAt ?? null),
        ]
          .filter((part) => part !== null && part !== '' && part !== '—')
          .join(' · '),
      )
      // A rejection has a refusal; the sentence beside the code is what a
      // reader acts on.
      if (trace.refusal) {
        sheet.add(
          t('trace.refusal'),
          [formatters.text(trace.refusal.code, 80), formatters.text(trace.refusal.advice, 220)].filter(Boolean).join(' · '),
        )
      }
      sheet.add(t('trace.reason'), formatters.text(proposal.reason, 300))
      const evidence = Array.isArray(trace.evidence) ? trace.evidence : []
      if (evidence.length > 0) {
        sheet.add(
          t('trace.evidence'),
          sheet.list(
            evidence.map((entry, index) =>
              h(
                'div',
                { key: index },
                h(RefButton, { refId: entry?.session, onChain, fallback: '—' }),
                `:${entry?.step ?? 0}:${entry?.signal ?? '?'} · ` +
                  (entry?.observed === true ? t('trace.observed') : entry?.observed === false ? t('trace.unobserved') : '—'),
              ),
            ),
          ),
        )
      }
      if (trace.merge) {
        sheet.add(
          t('trace.merge'),
          trace.merge.kind === 'memory'
            ? `${t('trace.memory')} ${trace.merge.id} · ${word(t, `lifecycle.${trace.merge.lifecycle}`, trace.merge.lifecycle ?? '—')}`
            : h(
                'span',
                null,
                h(RefButton, { refId: trace.merge.target, onChain, fallback: '—' }),
                ` · ${trace.merge.live === true ? t('merge.live') : t('merge.replaced')}`,
              ),
        )
      }
      const reads = trace.reads ?? {}
      sheet.add(
        t('trace.reads'),
        reads.last ? `${formatters.count(reads.count)} · ${fill(t('trace.readsLast'), { t: formatters.day(reads.last) })}` : formatters.count(reads.count),
      )
      const history = Array.isArray(trace.history) ? trace.history : []
      if (history.length > 0) {
        sheet.add(
          t('trace.history'),
          sheet.list(
            history.map((entry, index) =>
              h(
                'div',
                { key: index },
                [stamp(entry?.ts), formatters.text(entry?.event, 60), formatters.text(entry?.reason, 60)].filter(Boolean).join(' · '),
              ),
            ),
          ),
        )
      }
      sheet.addAll(t('trace.gaps'), trace.gaps)
      sheet.addAll(t('trace.warnings'), trace.warnings)
      return sheet.node()
    }

    /** Whichever chain the kernel resolved the ref to. */
    function ChainView(props) {
      const { trace, t, onChain } = props
      if (trace === null || trace === undefined) return null
      if (trace.kind === 'proposal') return h(TracePanel, { trace, error: null, loading: false, t, onChain })
      if (trace.kind === 'skill') return h(SkillChain, { trace, t, onChain })
      if (trace.kind === 'session') return h(SessionChain, { trace, t, onChain })
      // A kind this page has no view for is printed rather than hidden: a newer
      // kernel must not make a chain disappear.
      return h('pre', { className: 'nb-code', style: { whiteSpace: 'pre-wrap' } }, JSON.stringify(trace, null, 2))
    }

    /**
     * One skill's chain: which body is live, what shadowed it, every stored
     * version with the proposal that wrote it, and whether anyone opened it.
     *
     * Shadowing is the fact that decides whether the rule is loaded at all, so
     * it is a row of its own rather than a footnote to the live body.
     */
    function SkillChain(props) {
      const { trace, t, onChain } = props
      const sheet = facts(t)
      const skill = trace.skill
      if (trace.found === true && skill !== null && skill !== undefined) {
        const live = skill.live ?? {}
        const shadowed = Array.isArray(skill.shadowed) ? skill.shadowed : []
        const versions = Array.isArray(skill.versions) ? skill.versions : []
        const proposals = Array.isArray(skill.proposals) ? skill.proposals : []
        const reads = skill.reads ?? {}
        sheet.add(
          t('skill.live'),
          [`${live.scope ?? '—'}:${live.hash ?? '—'}`, typeof live.bytes === 'number' ? fill(t('skill.bytes'), { n: formatters.count(live.bytes) }) : null]
            .filter(Boolean)
            .join(' · '),
        )
        sheet.add(t('skill.description'), formatters.text(live.description, 300))
        sheet.add(
          t('trace.reads'),
          [
            formatters.count(reads.count),
            reads.last ? fill(t('trace.readsLast'), { t: formatters.day(reads.last) }) : null,
            fill(t('skill.readsWindow'), { n: formatters.count(reads.inWindow) }),
          ]
            .filter(Boolean)
            .join(' · '),
        )
        if (shadowed.length > 0) {
          sheet.add(
            t('skill.shadowed'),
            sheet.list(shadowed.map((item, index) => h('div', { key: index }, `${item?.scope ?? '—'}:${item?.hash ?? '—'}`))),
          )
        }
        if (versions.length > 0) {
          sheet.add(
            t('skill.versions'),
            sheet.list(
              versions.map((version, index) =>
                h(
                  'div',
                  { key: index },
                  [formatters.text(version?.hash, 16), formatters.day(version?.at), formatters.text(version?.reason, 60)].filter(Boolean).join(' · '),
                ),
              ),
            ),
          )
        } else {
          sheet.add(t('skill.versions'), t('skill.noVersions'))
        }
        if (proposals.length > 0) {
          sheet.add(
            t('skill.proposals'),
            sheet.list(
              proposals.map((proposal, index) =>
                h(
                  'div',
                  { key: index },
                  h(RefButton, { refId: proposal?.id, onChain, fallback: '—' }),
                  ` · ${word(t, `status.${proposal?.bucket}`, String(proposal?.bucket ?? '—'))} · ${formatters.day(proposal?.at)} · ` +
                    `${word(t, `action.${proposal?.action}`, String(proposal?.action ?? ''))}` +
                    `${proposal?.forced === true ? ` · ${t('trace.forced')}` : ''}` +
                    `${proposal?.refusal ? ` · ${formatters.text(proposal.refusal, 60)}` : ''}`,
                ),
              ),
            ),
          )
        }
      }
      sheet.addAll(t('trace.gaps'), trace.gaps)
      sheet.addAll(t('trace.warnings'), trace.warnings)
      return sheet.node()
    }

    /**
     * One session's chain: the turns it produced, the windows they opened, and
     * the proposals that cite it. This is the only chain that starts at the
     * beginning, and the one to open when the loop looks idle.
     */
    function SessionChain(props) {
      const { trace, t, onChain } = props
      const sheet = facts(t)
      const session = trace.session
      if (trace.found === true && session !== null && session !== undefined) {
        const records = Array.isArray(session.records) ? session.records : []
        const batches = Array.isArray(session.batches) ? session.batches : []
        const proposals = Array.isArray(session.proposals) ? session.proposals : []
        if (session.learnable === true) sheet.add(t('session.learnable'), '✓')
        if (records.length > 0) {
          const shown = records.slice(-TURNS_SHOWN)
          sheet.add(
            t('session.turns'),
            sheet.list([
              records.length > shown.length
                ? h('div', { key: 'earlier' }, fill(t('session.earlier'), { n: formatters.count(records.length - shown.length) }))
                : null,
              ...shown.map((row, index) => {
                const signals = (Array.isArray(row?.signals) ? row.signals : []).map((signal) => {
                  const refs = (Array.isArray(signal?.refs) ? signal.refs : []).map((ref) => formatters.text(ref, 160)).filter(Boolean)
                  return `${signal?.type ?? '?'}:${signal?.name ?? '?'}${signal?.count ? ` ×${signal.count}` : ''}${refs.length > 0 ? ` — ${refs.join(' / ')}` : ''}`
                })
                return h(
                  'div',
                  { key: index },
                  [stamp(row?.ts), formatters.text(row?.tool, 40), formatters.text(row?.outcome, 20), row?.source ? `[${formatters.text(row.source, 30)}]` : null, signals.length > 0 ? signals.join(' · ') : null]
                    .filter(Boolean)
                    .join('  '),
                )
              }),
            ]),
          )
        }
        if (batches.length > 0) {
          sheet.add(
            t('session.batches'),
            sheet.list(
              batches.map((batch, index) =>
                h(
                  'div',
                  { key: index },
                  [
                    formatters.text(batch?.id, 40),
                    batch?.closeReason ? word(t, `close.${batch.closeReason}`, batch.closeReason) : t('session.open'),
                    typeof batch?.produced === 'number' ? fill(t('session.produced'), { n: batch.produced }) : null,
                    formatters.day(batch?.closedAt ?? batch?.created),
                  ]
                    .filter(Boolean)
                    .join(' · '),
                ),
              ),
            ),
          )
        }
        if (proposals.length > 0) {
          sheet.add(
            t('session.proposals'),
            sheet.list(
              proposals.map((proposal, index) =>
                h(
                  'div',
                  { key: index },
                  h(RefButton, { refId: proposal?.id, onChain, fallback: '—' }),
                  ` · ${word(t, `status.${proposal?.bucket}`, String(proposal?.bucket ?? '—'))} · ${word(t, `scope.${proposal?.scope}`, String(proposal?.scope ?? ''))}/${word(t, `action.${proposal?.action}`, String(proposal?.action ?? ''))} · ${formatters.text(proposal?.target, 60)}`,
                ),
              ),
            ),
          )
        }
      }
      sheet.addAll(t('trace.gaps'), trace.gaps)
      sheet.addAll(t('trace.warnings'), trace.warnings)
      return sheet.node()
    }

    /** The one place a chain can be asked for by name. */
    function ChainLookup(props) {
      const { t, value, onChange, onSubmit } = props
      return h(
        'form',
        {
          className: 'nb-lookup',
          onSubmit: (event) => {
            event.preventDefault()
            onSubmit()
          },
        },
        h('label', { className: 'nb-lookup__label', htmlFor: 'nb-chain-ref' }, t('chain.label')),
        h('input', {
          id: 'nb-chain-ref',
          className: 'nb-lookup__input',
          type: 'text',
          value,
          placeholder: t('chain.hint'),
          autoComplete: 'off',
          spellCheck: false,
          onChange: (event) => onChange(event.target.value),
        }),
        h('button', { type: 'submit', className: 'nb-btn nb-btn--solid nb-btn--primary' }, t('chain.open')),
      )
    }

    /** The chain that was asked for, with the way back and the way out. */
    function ChainPanel(props) {
      const { chain, t, onClose, onBack, onChain, onRetry } = props
      const kind = chain.trace?.kind
      const error = chain.errorKey !== null ? t(chain.errorKey) : chain.error
      return h(
        Drawer,
        { id: 'nb-chain-panel', className: 'nb-chain', onClose },
        h(
          'div',
          { className: 'nb-chain__head' },
          h('span', { className: 'nb-chain__kind' }, typeof kind === 'string' ? word(t, `chain.kind.${kind}`, kind) : ''),
          h('code', { className: 'nb-code nb-code--inline' }, chain.ref),
          h('span', { className: 'nb-chain__spacer' }),
          chain.back.length > 0 ? h('button', { type: 'button', className: 'nb-btn', onClick: onBack }, t('chain.back')) : null,
          h('button', { type: 'button', className: 'nb-btn', onClick: onClose }, t('chain.close')),
        ),
        chain.loading
          ? h('div', { className: 'nb-trace' }, h('div', { className: 'nb-note' }, t('trace.loading')))
          : error !== null
            ? h(
                'div',
                { className: 'nb-trace' },
                h('div', { className: 'nb-note' }, error),
                h('button', { type: 'button', className: 'nb-btn', onClick: onRetry }, t('act.retry')),
              )

            : h(ChainView, { trace: chain.trace, t, onChain }),
      )
    }

    /**
     * What the gate decided, newest first: the rows behind the counts.
     *
     * A page that lists only what is still waiting cannot answer "what happened
     * to the proposal I filed"; this is the list that can, and every row opens
     * the chain of the proposal it names.
     */
    function Recent(props) {
      const { recent, t, onChain } = props
      const rows = Array.isArray(recent?.rows) ? recent.rows : []
      if (rows.length === 0) return null
      const more = num(recent?.more)
      return h(
        'div',
        null,
        h(
          'table',
          { className: 'nb-table nb-table--compact nb-table--recent' },
          h('caption', { className: 'nb-sr-only' }, t('recent.title')),
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              h('th', { className: 'nb-th', scope: 'col' }, t('recent.decision')),
              h('th', { className: 'nb-th', scope: 'col' }, t('th.object')),
              h('th', { className: 'nb-th', scope: 'col' }, t('recent.when')),
              h('th', { className: 'nb-th', scope: 'col' }, t('th.id')),
            ),
          ),
          h(
            'tbody',
            null,
            rows.map((row, index) => {
              const bucket = String(row?.bucket ?? '')
              // The tone of a *fault* is the kernel's; a person deciding is not one.
              const tone = decisionTone(bucket, typeof row?.tone === 'string' ? row.tone : null)
              const object = [word(t, `scope.${row?.scope}`, row?.scope), word(t, `action.${row?.action}`, row?.action)].filter(Boolean).join(' · ')
              // Why it was refused, in the form that is true: the kernel's own
              // sentence when the kernel refused it, the person's words when a
              // person did (a proposal written before the kernel recorded which
              // is read by its code). A rollback shows its reason unless nobody
              // wrote one; a merge has nothing to say.
              const human = row?.reasonSource === 'human' || (typeof row?.reasonSource !== 'string' && row?.code === 'manual')
              // A kernel this page has no sentence for falls back to the kernel's
              // own message, rather than to nothing.
              const advice = bucket === 'rejected' && !human ? formatters.text(row?.advice, 220) || formatters.text(row?.reason, 200) : ''

              const reason =
                bucket === 'rejected' ? (human ? row?.reason : null) : bucket === 'rolled_back' && row?.reason !== 'manual' ? row?.reason : null
              // The badge already says a human refused it; printing `manual` under
              // the person's own sentence adds a kernel label to a human decision.
              const code = bucket === 'rejected' && human ? null : row?.code
              return h(
                'tr',
                { key: String(row?.id ?? index) },
                h(
                  'td',
                  { className: 'nb-td' },
                  h('span', { className: `nb-verdict nb-verdict--${tone}` }, word(t, `status.${bucket}`, bucket === '' ? '—' : bucket)),
                  row?.forced === true ? h('div', { className: 'nb-advice' }, t(row?.autoMerged === true ? 'trace.autoMerged' : 'trace.forced')) : null,
                  code ? h('code', { className: 'nb-code' }, String(code)) : null,
                  advice !== '' ? h('div', { className: 'nb-advice' }, advice) : null,
                ),
                h(
                  'td',
                  { className: 'nb-td' },
                  h('div', { className: 'nb-claim' }, formatters.text(row?.claim, 200) || t('pending.noClaim')),
                  h(
                    'div',
                    { className: 'nb-obj' },
                    object,
                    row?.target ? ` · ${row.target}` : '',
                    row?.risk ? ` · ${word(t, `risk.${row.risk}`, row.risk)}` : '',
                  ),
                  reason ? h('div', { className: 'nb-advice' }, formatters.text(reason, 200)) : null,
                ),
                h('td', { className: 'nb-td nb-age' }, formatters.day(row?.at)),
                h('td', { className: 'nb-td nb-td--id' }, h(RefButton, { refId: row?.id, onChain, fallback: '—' })),
              )
            }),
          ),
        ),
        more > 0 ? h('p', { className: 'nb-note nb-note--quiet nb-recent__more' }, fill(t('recent.more'), { n: formatters.count(more) })) : null,
      )
    }

    /** Which of the waiting proposals the table shows. */
    function VerdictFilter(props) {
      const { t, value, counts, onChange } = props
      return h(
        'div',
        { className: 'nb-filter', role: 'group', 'aria-label': t('filter.label') },
        ['all', 'pass', 'refused'].map((key) =>
          h(
            'button',
            {
              key,
              type: 'button',
              className: 'nb-btn',
              'aria-pressed': value === key ? 'true' : 'false',
              onClick: () => onChange(key),
            },
            `${t(`filter.${key}`)} ${formatters.count(counts[key])}`,
          ),
        ),
      )
    }

    /**
     * The summary a human approves.
     *
     * It is the kernel's own `proposal show`, so the page cannot show a summary
     * the command would not show: what the proposal claims, what it would
     * change, what evidence stands behind it, what would be written, and the
     * command that will run. For a skill that includes the replay run the gate
     * will read — the card, how it scores, and the two commands it measured —
     * because that measurement is what the gate decides on. For a memory entry
     * there is no body to show: what gets written is the claim above, and the
     * page says so rather than leaving the row out.
     *
     * The verdict the row already carries is repeated here, right above the
     * button. A reader who opened this panel to merge should not have to
     * remember what the row said, and the page never refuses on its own: the
     * button stays, and the kernel is the one that refuses.
     *
     * The merge button is deliberately not on the row: a row is a list, and a
     * list that merges on a glance turns the gate into a reflex. The cost of
     * the gate is paid here, in reading, rather than in the absence of a
     * button.
     */
    function ApprovalSummary(props) {
      const { id, summary, row, t, busy, error, onConfirm, onCancel, onRetry, onRefuse, onChain, why, onWhy } = props
      // The row can leave the table while this panel is open — another window,
      // or a terminal, decided the proposal. The panel is not taken away from
      // the reader; it stays, and says what became of the proposal.
      const gone = row === null || row === undefined
      if (summary === null || summary === undefined) {
        // A read that failed is not a panel that is still reading: it says what
        // went wrong and offers the read again.
        return h(
          'div',
          { className: 'nb-approve' },
          h('div', { className: 'nb-approve__title' }, fill(t('act.title.approve'), { id })),
          error !== null ? h('div', { className: 'nb-approve__error' }, error) : h('div', { className: 'nb-note' }, t('act.reading')),
          gone ? h('div', { className: 'nb-approve__notice' }, t('act.gone')) : null,
          h(
            'div',
            { className: 'nb-approve__actions' },
            error !== null ? h('button', { type: 'button', className: 'nb-btn', onClick: onRetry }, t('act.retry')) : null,
            h('button', { type: 'button', className: 'nb-btn', onClick: onCancel }, t('act.cancel')),
          ),
        )
      }
      const proposal = summary.proposal ?? {}
      // What `accept` does with this proposal is not the same for every veto. A
      // risk or replay-gate veto makes it refuse and leave the proposal waiting:
      // the page may offer the merge and let the kernel say no. A target fence
      // or a structural rule makes it *move the proposal to `rejected/`* with the
      // kernel's own sentence as the reason — a button labelled "merge" would do
      // the opposite of what it says, so it is not offered. A veto the kernel
      // could not evaluate is not a prediction at all.
      const veto = gone ? null : row.veto ?? null
      const vetoType = typeof veto?.type === 'string' ? veto.type : null
      // Whether `accept` settles a proposal it refuses is the kernel's answer, and a
      // kernel that states it is believed; an older one does not, and then the types
      // say which is which.
      const settles = typeof veto?.settles === 'boolean' ? veto.settles : vetoType === 'target' || vetoType === 'rule'
      const unjudged = vetoType === 'unreadable'
      const mergeable = !settles && !unjudged
      const bucket = typeof summary.bucket === 'string' ? summary.bucket : null
      const decided = bucket !== null && bucket !== 'pending'
      const waiting = !gone && !decided
      const canMerge = waiting && mergeable
      const body = typeof proposal.patch?.after === 'string' ? proposal.patch.after : null
      const warnings = []
      if (typeof summary.rollbackWarning === 'string') warnings.push(summary.rollbackWarning)
      if (typeof summary.shadowWarning === 'string') warnings.push(summary.shadowWarning)
      for (const note of Array.isArray(summary.notes) ? summary.notes : []) warnings.push(String(note))
      const evidence = Array.isArray(proposal.evidence) ? proposal.evidence : []
      const provenance = Array.isArray(summary.evidenceProvenance) ? summary.evidenceProvenance : []
      const rows = []
      const add = (key, value) => {
        if (value === null || value === undefined || value === '') return
        rows.push(
          h(
            'div',
            { key, className: 'nb-approve__row' },
            h('div', { className: 'nb-approve__key' }, key),
            h('div', { className: 'nb-approve__value' }, value),
          ),
        )
      }
      add(
        t('act.change'),
        [
          word(t, `scope.${proposal.scope}`, proposal.scope),
          word(t, `action.${proposal.action}`, proposal.action),
          proposal.target,
          word(t, `risk.${proposal.risk}`, proposal.risk),
        ]
          .filter(Boolean)
          .join(' · '),
      )
      // A memory entry is more than its claim: what kind of claim it is, the
      // tags it will be filtered by, and the dates it applies between are all
      // written with it, so they are part of what is being approved.
      if (proposal.scope === 'memory') {
        // The kernel writes `fact` when a new entry names no kind; an amend that
        // names none keeps the kind of the entry it replaces, which this document
        // does not carry.
        const kind = typeof proposal.kind === 'string' && proposal.kind !== '' ? proposal.kind : proposal.action === 'add' ? 'fact' : null
        if (kind !== null) add(t('act.kind'), formatters.text(kind, 40))

        if (Array.isArray(proposal.tags) && proposal.tags.length > 0) {
          add(t('act.tags'), proposal.tags.map((tag) => formatters.text(tag, 40)).join(', '))
        }
        const applies = [
          typeof proposal.validFrom === 'string' ? fill(t('act.appliesFrom'), { d: formatters.day(proposal.validFrom) }) : null,
          typeof proposal.validUntil === 'string' ? fill(t('act.appliesThrough'), { d: formatters.day(proposal.validUntil) }) : null,
        ].filter(Boolean)
        if (applies.length > 0) add(t('act.applies'), applies.join(' · '))
      }
      // The word the agent wrote for itself beside the word the kernel computed
      // from the evidence. The gate compares the declared word with the store's
      // minimum; an unattended merge additionally requires the computed word to
      // be `high`, because no person is reading.
      const declared = typeof proposal.confidence === 'string' ? proposal.confidence : null
      const derived = typeof row?.confidence === 'string' ? row.confidence : null
      if (declared !== null || derived !== null) {
        add(
          t('act.confidence'),
          [
            declared !== null ? fill(t('act.declared'), { w: word(t, `confidenceWord.${declared}`, declared) }) : null,
            derived !== null ? fill(t('act.derived'), { w: word(t, `confidenceWord.${derived}`, derived) }) : null,
          ]
            .filter(Boolean)
            .join(' · '),
        )
      }
      if (evidence.length === 0) {
        add(t('act.evidence'), t('act.noEvidence'))
      } else {
        add(
          t('act.evidence'),
          h(
            'div',
            { className: 'nb-approve__list' },
            evidence.map((entry, index) => {
              const seen = provenance.find((candidate) => candidate?.session === entry?.session && candidate?.signal === entry?.signal)
              const split = Object.entries(seen?.layers ?? {})
                .map(([layer, n]) => `${layer} ${n}`)
                .join(', ')
              const detail =
                seen === undefined
                  ? ''
                  : Number(seen.observed) > 0
                    ? ` · ${fill(t('act.seen'), { n: seen.observed, split: split || '—' })}`
                    : ` · ${t('act.never')}`
              return h(
                'div',
                { key: index },
                h(RefButton, { refId: entry?.session, onChain, fallback: '—' }),
                `:${entry?.step ?? 0}:${entry?.signal ?? '?'}${detail}`,
              )
            }),
          ),
        )
      }
      const measured = summary.measured
      if (measured !== null && typeof measured === 'object') {
        const command = (label, text) =>
          h('div', null, h('span', { className: 'nb-approve__key' }, `${label} `), h('code', { className: 'nb-code nb-code--inline' }, text))
        add(
          t('act.measured'),
          h(
            'div',
            { className: 'nb-approve__list' },
            h(
              'div',
              null,
              fill(t('act.measuredMeta'), {
                card: formatters.text(measured.task, 60) || '—',
                score: formatters.text(measured.score, 20) || '—',
                runs: formatters.count(measured.runs),
              }),
            ),
            typeof measured.baseline === 'string' ? command(t('act.baseline'), formatters.text(measured.baseline, 200)) : null,
            typeof measured.candidate === 'string' ? command(t('act.candidate'), formatters.text(measured.candidate, 200)) : null,
          ),
        )
      }
      if (body !== null) {
        add(t('act.body'), h('pre', { className: 'nb-approve__body' }, body))
      } else if (proposal.scope === 'memory' && (proposal.action === 'add' || proposal.action === 'amend')) {
        add(t('act.body'), t('act.bodyIsClaim'))
      } else if (proposal.scope === 'memory' && proposal.action === 'retire') {
        add(t('act.body'), t('act.bodyRetire'))
      } else {
        add(t('act.body'), t('act.none'))
      }
      if (canMerge) add(t('act.command'), h('code', { className: 'nb-code nb-code--inline' }, `nebis proposal accept ${proposal.id ?? id}`))
      const settled = decided
        ? fill(t('act.notPending'), { bucket: word(t, `status.${bucket}`, bucket) })
        : gone
          ? t('act.gone')
          : null
      return h(
        'div',
        { className: 'nb-approve' },
        h('div', { className: 'nb-approve__title' }, fill(t('act.title.approve'), { id: proposal.id ?? id })),
        h('div', { className: 'nb-approve__key' }, t('act.claim')),
        h('div', { className: 'nb-approve__claim' }, formatters.text(proposal.claim, 400) || t('pending.noClaim')),
        rows,
        warnings.length > 0
          ? h(
              'div',
              { className: 'nb-approve__warnings' },
              h('div', { className: 'nb-approve__key' }, t('act.warnings')),
              ...warnings.map((warning, index) => h('div', { key: index, className: 'nb-note' }, `· ${warning}`)),
            )
          : null,
        gone
          ? null
          : h(
              'div',
              { className: `nb-approve__verdict${veto ? ' nb-approve__verdict--blocked' : ''}` },
              h('div', { className: 'nb-approve__key' }, t('th.verdict')),
              h(Verdict, { row, t }),
              veto ? h('div', { className: 'nb-approve__hint' }, settles ? t('act.blockedSettle') : unjudged ? t('act.blockedUnknown') : t('act.blocked')) : null,
              // The kernel can answer the question this row raises, for this one
              // proposal, in its own words: `nebis explain <id>`. Asking costs a
              // spawn, so the reader asks.
              typeof onWhy === 'function'
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'nb-btn nb-btn--chip',
                      'aria-expanded': why !== null && why !== undefined ? 'true' : 'false',
                      onClick: onWhy,
                    },
                    t('act.why'),
                  )
                : null,
            ),
        settled !== null ? h('div', { className: 'nb-approve__notice' }, settled) : null,
        h(Why, { why, t }),
        error !== null ? h('div', { className: 'nb-approve__error' }, error) : null,
        h(
          'div',
          { className: 'nb-approve__actions' },
          canMerge
            ? h(
                'button',
                { type: 'button', className: 'nb-btn nb-btn--solid nb-btn--primary', disabled: busy, onClick: onConfirm },
                busy ? t('act.busy') : t('act.confirm'),
              )
            : null,
          // A proposal the gate would refuse is not a dead end: the decision
          // left to make is usually to stop it waiting, and that decision is
          // made here rather than by closing this and finding the row again.
          veto && waiting && typeof onRefuse === 'function'
            ? h(
                'button',
                { type: 'button', className: 'nb-btn nb-btn--solid nb-btn--danger', disabled: busy, onClick: onRefuse },
                t('act.refuseHere'),
              )
            : null,
          h('button', { type: 'button', className: 'nb-btn', disabled: busy, onClick: onCancel }, t('act.cancel')),
        ),
      )
    }

    /**
     * The refusal form.
     *
     * The reason is the human's own sentence and the kernel stores it as
     * theirs — it is never classified into the kernel's refusal vocabulary —
     * so it is asked for rather than assumed, and the button that refuses is
     * disabled until there is one. (The kernel would accept an empty reason and
     * record `manual`, which tells the next reader nothing.) The next person to
     * read the proposal is the one who benefits from a reason.
     */
    function RefuseForm(props) {
      const { id, reason, t, busy, gone, onReason, onConfirm, onCancel, error } = props
      const field = `nb-reason-${slugOf(id)}`
      const written = reason.trim().length > 0
      return h(
        'div',
        { className: 'nb-approve' },
        h('div', { className: 'nb-approve__title' }, fill(t('act.title.reject'), { id: id ?? '' })),
        h('label', { className: 'nb-approve__key', htmlFor: field }, t('act.reason')),
        h('textarea', {
          id: field,
          className: 'nb-textarea',
          ref: reveal,
          value: reason,
          rows: 3,
          maxLength: MAX_REASON,
          onChange: (event) => onReason(event.target.value),
        }),
        h(
          'div',
          { className: 'nb-refuse__meta' },
          h('span', null, written ? '' : t('act.reasonNeed')),
          h('span', null, `${reason.length} / ${MAX_REASON}`),
        ),
        gone ? h('div', { className: 'nb-approve__notice' }, t('act.gone')) : null,
        error !== null ? h('div', { className: 'nb-approve__error' }, error) : null,
        h(
          'div',
          { className: 'nb-approve__actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'nb-btn nb-btn--solid nb-btn--danger',
              disabled: busy || !written || gone === true,
              onClick: onConfirm,
            },
            busy ? t('act.busy') : t('act.confirmReject'),
          ),
          h('button', { type: 'button', className: 'nb-btn', disabled: busy, onClick: onCancel }, t('act.cancel')),
        ),
      )
    }

    /**
     * The panel an action opens, wherever its proposal is.
     *
     * Under its row while the proposal is still waiting; on its own once the row
     * has left the table, because a document somebody is reading must not vanish
     * because the store changed underneath them.
     */
    function ActionDrawer(props) {
      const { action, row, error, t, onReason, onConfirm, onCancel, onRetry, onRefuse, onChain, why, onWhy } = props
      return h(
        Drawer,
        { id: `nb-drawer-${slugOf(action.id)}`, onClose: onCancel },
        action.kind === 'approve'
          ? h(ApprovalSummary, {
              id: action.id,
              row,
              summary: action.summary,
              t,
              busy: action.busy,
              error,
              onConfirm,
              onCancel,
              onRetry,
              onRefuse: typeof onRefuse === 'function' ? () => onRefuse(action.id) : null,
              onChain,
              why,
              onWhy,
            })
          : h(RefuseForm, {
              id: action.id,
              reason: action.reason,
              t,
              busy: action.busy,
              gone: row === null,
              error,
              onReason,
              onConfirm,
              onCancel,
            }),
      )
    }

    function ProposalIcon({ scope }) {
      const path = scope === 'skill'
        ? 'M8 6 3 12l5 6m8-12 5 6-5 6m-3-14-2 16'
        : 'M6 3.5h12a1 1 0 0 1 1 1V21l-7-4-7 4V4.5a1 1 0 0 1 1-1ZM9 8h6m-6 4h4'
      return h('span', { className: `nb-symbol${scope === 'skill' ? ' nb-symbol--skill' : ''}`, 'aria-hidden': 'true' },
        h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('path', { d: path }),
        ),
      )
    }

    function Pending(props) {
      const {
        rows,
        t,
        onTrace,
        onAction,
        active,
        trace,
        tracing,
        traceError,
        action,
        error,
        onReason,
        onConfirm,
        onCancel,
        onRetry,
        onRefuse,
        onChain,
        filter,
        why,
        onWhy,
      } = props
      if (!Array.isArray(rows) || rows.length === 0) return null
      // The filter narrows by the kernel's own verdict field; it counts nothing.
      // A row with a panel open stays whatever the filter says: narrowing the
      // list must not take away the document being read.
      const visible = rows.filter((row) => rowShown(row, filter) || row?.id === action?.id || row?.id === active)
      if (visible.length === 0) return h('div', { className: 'nb-empty' }, h('span', null, t('filter.none')))
      return h(
        'ul',
        { className: 'nb-inbox', 'aria-label': t('section.pending') },
        visible.map((row) => {
          const open = active === row.id
          const acting = action?.id === row.id
          const reviewing = acting && action.kind === 'approve'
          const refusing = acting && action.kind === 'reject'
          const drawerId = `nb-drawer-${slugOf(row.id)}`
          const claim = typeof row.claim === 'string' ? row.claim.trim() : ''
          const age = Number.isFinite(row.ageDays) && row.ageDays >= 0
            ? row.ageDays === 0
              ? t('pending.underDay')
              : `${row.ageDays} ${row.ageDays === 1 ? t('unit.day') : t('unit.days')}`
            : null
          const meta = [
            word(t, `scope.${row.scope}`, row.scope),
            word(t, `action.${row.action}`, row.action),
            claim && row.target,
            row.risk && word(t, `risk.${row.risk}`, row.risk),
            row.confidence && word(t, `confidence.${row.confidence}`, row.confidence),
            age,
          ].filter(Boolean)
          const control = (label, expanded, click, primary = false) => h(
            'button',
            {
              type: 'button',
              id: primary ? `nb-review-${slugOf(row.id)}` : undefined,
              className: primary ? 'nb-btn nb-review' : 'nb-btn',
              'aria-expanded': expanded ? 'true' : 'false',
              'aria-controls': expanded ? drawerId : undefined,
              onClick: (event) => click(event?.currentTarget ?? null),
            },
            t(label),
          )
          return h(
            'li',
            { key: String(row.id), className: 'nb-entry' },
            h(
              'div',
              { className: 'nb-proposal' },
              h(ProposalIcon, { scope: row.scope }),
              h(
                'div',
                { className: 'nb-description' },
                h('h3', { className: 'nb-claim' }, claim || row.target || t('pending.noClaim')),
                h('div', { className: 'nb-obj' }, meta.join(' · ')),
                h('div', { className: 'nb-state' }, h(Verdict, { row, t }), h('code', { className: 'nb-id' }, formatters.text(row.id, 40))),
              ),
              h(
                'div',
                { className: 'nb-actions' },
                control(row.veto ? 'act.reasonReview' : 'act.review', reviewing, (el) => onAction('approve', row.id, el), true),
                control(open ? 'trace.close' : 'act.trace', open, (el) => onTrace(row.id, el)),
                control('act.reject', refusing, (el) => onAction('reject', row.id, el)),
              ),
            ),
            open ? h(
              Drawer,
              { id: drawerId, onClose: () => onTrace(row.id, null) },
              h(TracePanel, { trace, error: traceError, loading: tracing, t, onChain }),
            ) : null,
            acting ? h(ActionDrawer, { action, row, error, t, onReason, onConfirm, onCancel, onRetry, onRefuse, onChain, why, onWhy }) : null,
          )
        }),
      )
    }

    function Refusals(props) {
      const { rejected, t } = props
      const rows = Array.isArray(rejected.byCode) ? rejected.byCode : []
      const unclassified = typeof rejected.unclassified === 'number' ? rejected.unclassified : 0
      if (rows.length === 0) {
        return h(
          'div',
          { className: 'nb-empty' },
          h('span', { className: 'nb-check', 'aria-hidden': 'true' }, '✓'),
          h('span', null, t('refusals.none')),
        )
      }
      const groups = new Map()
      for (const row of rows) {
        const key = String(row.category)
        // The kernel writes the category's sentence; the page keeps no table of
        // its own for what a category means.
        const group = groups.get(key) ?? { category: key, tone: row.tone, label: row.label ?? null, rows: [] }
        if (group.label === null && typeof row.label === 'string') group.label = row.label
        group.rows.push(row)
        groups.set(key, group)
      }
      return h(
        'div',
        null,
        Array.from(groups.values()).map((group) =>
          h(
            'div',
            { key: group.category, className: 'nb-refusals__group' },
            h(
              'div',
              { className: 'nb-refusals__head' },
              h('span', { className: `nb-verdict nb-verdict--${group.tone}` }, word(t, `tone.${group.tone}`, group.tone)),
              // The category's sentence, from the kernel. An identifier is not a
              // meaning, and the same identifier printed again under every row
              // said nothing twice.
              h('span', { className: 'nb-note' }, formatters.text(group.label ?? group.category, 120)),
            ),
            ...group.rows.map((row) => {
              // A person's refusal has the code `manual`, whose "advice" is the
              // statement "a human said no" — printed under a heading that already
              // says that, it reads as a step to take. The person's own words are
              // the useful part, and they are in `example`.
              const manual = group.category === 'manual'
              return h(
                'div',
                { key: row.code, className: 'nb-refusals__row' },
                // A human's refusal has no code worth printing and no advice to
                // give; what the row owes the reader is how many, and in whose
                // words. `×` in front of nothing read as a stray character.
                manual
                  ? h('span', { className: 'nb-note' }, fill(t('refusals.times'), { n: formatters.count(row.count) }))
                  : h('code', { className: 'nb-code nb-code--inline' }, String(row.code)),
                manual ? null : h('span', { className: 'nb-note' }, ` ×${formatters.count(row.count)}`),
                !manual && row.advice ? h('div', { className: 'nb-note' }, formatters.text(row.advice, 220)) : null,
                // What the person who refused it wrote, when the kernel kept it.
                row.example ? h('div', { className: 'nb-note nb-note--quiet' }, `“${formatters.text(row.example, 160)}”`) : null,
              )
            }),
          ),
        ),
        unclassified > 0 ? h('div', { className: 'nb-note' }, `${t('refusals.unknown')} ×${unclassified}`) : null,
      )
    }

    /** Where the turns came from: one row per tool, in the kernel's own order. */
    function ByTool(props) {
      const { rows, t } = props
      if (!Array.isArray(rows) || rows.length === 0) return null
      return h(
        'table',
        { className: 'nb-table nb-table--compact' },
        h('caption', { className: 'nb-sr-only' }, t('section.tools')),
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { className: 'nb-th', scope: 'col' }, t('tools.tool')),
            h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('tools.turns')),
            h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('tools.failed')),
            h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('tools.corrections')),
          ),
        ),
        h(
          'tbody',
          null,
          rows.map((row) =>
            h(
              'tr',
              { key: String(row?.tool) },
              h('td', { className: 'nb-td' }, String(row?.tool ?? '—')),
              h('td', { className: 'nb-td nb-td--num' }, formatters.count(row?.records)),
              h('td', { className: 'nb-td nb-td--num' }, formatters.count(row?.failed)),
              h('td', { className: 'nb-td nb-td--num' }, formatters.count(row?.corrections)),
            ),
          ),
        ),
      )
    }

    // 同时只展开一项快捷操作。读取可以随时关闭，提交期间防止再次确认。
    function shortcutControls(store, localeOf, restoreFocus) {
      // 搜索和效果各自保留筛选。恢复任务预览时仍需人工确认，由宿主复核令牌。
      const slot = (state) => state.page === 'knowledge' ? state.knowledgeView : state.page
      const initial = (key) => key === 'activity' ? { view: 'history' } : key === 'inbox' ? null : { view: key }
      const saved = (state) => {
        const panel = state.shortcut
        if (!panel || !['search', 'knowledge', 'pending', 'feedbackPreview', 'undo'].includes(panel.view)) return state.savedPanels
        return { ...state.savedPanels, [slot(state)]: panel }
      }
      const navigate = (page, knowledgeView) => {
        const state = store.get()
        if (state.shortcut?.writing || state.action?.busy) return
        const next = { page, knowledgeView: knowledgeView ?? state.knowledgeView }
        const key = slot(next)
        if (key === slot(state)) return
        const savedPanels = { ...saved(state) }
        const shortcut = savedPanels[key] ?? initial(key)
        delete savedPanels[key]
        if (page !== state.page) ownElement(`nb-nav-${page}`)?.focus?.()
        store.set({ ...next, savedPanels, shortcut })
        if (key === 'inbox' && shortcut?.view === 'pending' && !shortcut.busy && shortcut.revision !== state.meta.revision) return run('pending')
        if (key === 'corrections') return run('corrections')
        if (key === 'knowledge' && !shortcut.busy && (!shortcut.value || shortcut.revision !== state.meta.revision)) {
          return run('knowledge')
        }
      }
      const close = () => {
        const state = store.get()
        if (state.shortcut?.writing) return
        const key = slot(state)
        const savedPanels = { ...state.savedPanels }
        const previous = savedPanels[key]
        delete savedPanels[key]
        if (state.shortcut?.view === 'undo' || state.shortcut?.view === 'rollback') {
          // 撤销表单会卸载历史列表，因此返回时按提案编号聚焦新挂载的按钮。
          const id = state.shortcut.id
          const canReturn = state.shortcut.view === 'undo' && reviewHistory(state.meta.assistant).some(
            (item) => item.kind === 'merged' && item.id === id && item.canRollback === true,
          )
          if (!canReturn) ownElement('nb-nav-activity')?.focus?.()
          store.set({ shortcut: { view: 'history', focusId: canReturn ? id : null }, savedPanels })
          return
        }
        const overlay = ['mode', 'confirm', 'doctor'].includes(state.shortcut?.view)
        store.set({ shortcut: overlay && previous ? previous : initial(key), savedPanels })
        restoreFocus('shortcut')
      }
      const edit = (patch) => {
        const current = store.get().shortcut
        if (current && !current.busy) store.set({ shortcut: { ...current, error: null, errorKey: null, ...patch } })
      }
      const run = async (op, params) => {
        const { shortcut: active, meta, today } = store.get()
        const shortcut = active ?? (op === 'feedbackPreview' && today?.value?.reminder?.taskId === params?.taskId
          ? { view: 'feedbackPreview' } : null)
        if (!meta?.assistant || !shortcut || shortcut.busy) return
        const writing = ['settings', 'reflect', 'apply', 'rollback', 'feedbackConfirm', 'correctionConfirm', 'correctionSuggest', 'governConfirm'].includes(op)
        const waiting = { ...shortcut, expired: false, busy: true, writing, error: null, errorKey: null, value: null }
        store.set({ shortcut: waiting })
        const answer = await shortcutRequest(op, localeOf(), params)
        const current = store.get()
        const result = answer.ok
          ? { ...shortcut, expired: false, view: op, value: answer.value, revision: meta.revision, error: null, errorKey: null }
          : { ...shortcut, value: op === 'correctionPreview' ? shortcut.value : null, ...failure(answer, 'quick.failed') }
        if (current.shortcut !== waiting) {
          // 切页前发出的查询只更新原页，不能抢走当前页的焦点。
          const key = Object.keys(current.savedPanels).find((name) => current.savedPanels[name] === waiting)
          if (key) store.set({ savedPanels: { ...current.savedPanels, [key]: result } })
          return
        }
        if (op === 'correctionSuggest') {
          return store.set({ shortcut: answer.ok ? { ...shortcut, draft: answer.value, context: '', sameScope: false, errorKey: null }
            : { ...shortcut, errorKey: 'quick.unavailable' } })
        }
        if (!answer.ok) return store.set({ shortcut: result })
        const value = answer.value
        if (op === 'settings' || op === 'reflect') {
          const assistant = current.meta.assistant.version > value.version ? current.meta.assistant : value
          const key = slot(current)
          const savedPanels = { ...current.savedPanels }
          const previous = savedPanels[key]
          delete savedPanels[key]
          store.set({ meta: { ...current.meta, assistant }, savedPanels, shortcut: op === 'settings' && previous ? previous : initial(key) })
          restoreFocus('shortcut')
          return
        }
        store.set({ shortcut: result }, { knowledgeChanged: ['rollback', 'governConfirm'].includes(op) })
      }
      const show = (view, patch = {}) => {
        const { meta, shortcut } = store.get()
        if (!meta?.assistant || shortcut?.writing) return
        if (view === 'history' && store.get().page !== 'activity') return navigate('activity')
        if (view === 'preview' && store.get().page !== 'inbox') navigate('inbox')
        const state = store.get()
        const overlay = ['mode', 'doctor', 'confirm'].includes(view)
        const savedPanels = { ...(overlay ? saved(state) : state.savedPanels) }
        if (!overlay) delete savedPanels[slot(state)]
        store.set({ savedPanels, shortcut: { view, ...patch } })
        if (view === 'receiptReview') return run(view, { receiptId: patch.receiptId })
        if (['doctor', 'preview', 'pending', 'knowledge', 'corrections'].includes(view)) return run(view)
        if (view === 'reflect' && meta.assistant.available && meta.assistant.phase === 'idle') return run('reflect')
      }
      const toggle = (view) => (event) => {
        if (store.get().shortcut?.view === view) return close()
        store.rememberOpener('shortcut', event?.currentTarget)
        return show(view)
      }
      const pause = (event) => {
        if (store.get().shortcut?.writing) return
        store.rememberOpener('shortcut', event?.currentTarget)
        show('mode')
        return run('settings', { mode: 'paused' })
      }
      return { show, toggle, edit, close, run, navigate, pause }
    }

    function shortcutButton(label, onClick, props = {}) {
      return h('button', { type: 'button', className: 'nb-btn', onClick, ...props }, label)
    }

    /* ------------------------------------------------------------------ assets */

    const ASSET_CATS = ['all', 'dev', 'doc', 'review', 'comms', 'general']
    const ASSET_TABS = ['assets', 'pending', 'team']

    function copyValue(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          return navigator.clipboard.writeText(String(text)).then(() => true, () => false)
        }
      } catch {
        /* the clipboard is a convenience; the page keeps working without it */
      }
      return Promise.resolve(false)
    }

    function downloadJsonFile(name, payload) {
      try {
        if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined' ||
            typeof URL.createObjectURL !== 'function' || typeof document.createElement !== 'function') return false
        const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }))
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = name
        anchor.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        return true
      } catch {
        return false
      }
    }

    function assetWhen(iso, t) {
      if (typeof iso !== 'string' || iso.length < 10) return ''
      const when = Date.parse(iso)
      if (!Number.isFinite(when)) return ''
      const days = Math.floor((Date.now() - when) / 86400000)
      if (days <= 0) return t('assets.today')
      if (days === 1) return t('assets.yesterday')
      return fill(t('assets.daysAgo'), { n: days })
    }

    function assetKindLabel(kind, t) {
      return kind === 'playbook' ? t('assets.kindPlaybook') : t('assets.kindRule')
    }

    function assetCatLabel(cat, t) {
      return ASSET_CATS.includes(cat) && cat !== 'all' ? t('assets.cat.' + cat) : String(cat ?? '')
    }

    function assetTierText(asset, t) {
      const base = word(t, `assets.tier.${asset.tier}`, asset.tier ?? '')
      return asset.tierDetail && asset.tierDetail !== base ? `${base} · ${asset.tierDetail}` : base
    }

    function assetReuseText(asset, t) {
      const last = asset.lastUsedAt ? fill(t('assets.reuseLast'), { when: assetWhen(asset.lastUsedAt, t) }) : ''
      return fill(t('assets.reuse'), { n: num(asset.reusesTotal), last })
    }

    function assetShareMarkdown(asset, t) {
      const lines = [
        `## ${asset.title}`,
        '',
        `- ${t('assets.shareType')}: ${assetKindLabel(asset.kind, t)}`,
        `- ${t('assets.shareVerification')}: ${assetTierText(asset, t)}`,
        `- ${t('assets.shareReuse')}: ${num(asset.reusesTotal)}`,
        '',
        asset.body || '',
      ]
      if (asset.beforeAfter && (asset.beforeAfter.before || asset.beforeAfter.after)) {
        lines.push('', `### ${t('assets.shareExample')}`, '', `**${t('assets.before')}**: ${asset.beforeAfter.before || ''}`, '', `**${t('assets.after')}**: ${asset.beforeAfter.after || ''}`)
      }
      return lines.join('\n')
    }

    function assetRefinePrompt(item, t) {
      return fill(t('assets.refinePrompt'), {
        tool: item.tool || (t('assets.kindRule')),
        body: item.body || item.title || '',
      })
    }

    function AssetBeforeAfter(props) {
      const { value, t } = props
      if (!value || (!value.before && !value.after)) return null
      return h('div', { className: 'nb-aba' },
        h('div', { className: 'nb-aba__box nb-aba__box--before' },
          h('div', { className: 'nb-aba__label' }, t('assets.before')),
          h('div', null, value.before || '—')),
        h('div', { className: 'nb-aba__box nb-aba__box--after' },
          h('div', { className: 'nb-aba__label' }, t('assets.after')),
          h('div', null, value.after || '—')),
      )
    }

    function AssetCard(props) {
      const { asset, t, open, onToggle, onCopy, onShare, onDownload } = props
      const evidence = Array.isArray(asset.evidence) ? asset.evidence : []
      const shown = evidence.slice(0, 6)
      const evidenceText = evidence.length
        ? shown.map((entry) => `${entry.signal || 'S?'} · ${entry.session || '—'}`).join(', ') +
          (evidence.length > shown.length ? ` · ${fill(t('assets.evidenceMore'), { n: evidence.length - shown.length })}` : '')
        : t('assets.noEvidence')
      const audit = asset.audit || {}
      const auditRows = [
        `id: ${asset.id || '—'}`,
        `tier: ${asset.tier || '—'}`,
        `kind: ${audit.storageKind || asset.kind || '—'}`,
        `hash: ${audit.hash || '—'}`,
        `proposal: ${audit.proposalId || '—'}`,
        `updated: ${asset.updatedAt ? String(asset.updatedAt).slice(0, 10) : '—'}`,
      ]
      return h('article', { className: 'nb-acard' + (open ? ' nb-acard--open' : '') },
        h('div', { className: 'nb-acard__head' },
          h('div', { className: 'nb-acard__main' },
            h('h3', { className: 'nb-acard__title' }, asset.title),
            asset.summary && asset.summary !== asset.title ? h('p', { className: 'nb-acard__summary' }, asset.summary) : null,
            h('div', { className: 'nb-ameta' },
              h('span', { className: `nb-abadge nb-abadge--${asset.kind}` }, assetKindLabel(asset.kind, t)),
              h('span', { className: `nb-abadge nb-abadge--${String(asset.tier || '').toLowerCase()}` }, assetTierText(asset, t)),
              asset.category ? h('span', { className: 'nb-ameta__plain' }, assetCatLabel(asset.category, t)) : null,
              h('span', { className: 'nb-ameta__plain' }, assetReuseText(asset, t)),
            ),
          ),
          h('div', { className: 'nb-acard__actions' },
            h('button', {
              type: 'button', className: 'nb-btn nb-btn--primary',
              'aria-label': `${t('assets.copyAi')}: ${asset.title}`,
              onClick: () => onCopy(asset.copyPrompt || asset.body || ''),
            }, t('assets.copyAi')),
            h('button', {
              type: 'button', className: 'nb-btn', 'aria-expanded': open ? 'true' : 'false',
              'aria-label': `${open ? t('assets.collapse') : t('assets.details')}: ${asset.title}`,
              onClick: onToggle,
            }, open ? t('assets.collapse') : t('assets.details')),
          ),
        ),
        open ? h('div', { className: 'nb-acard__detail' },
          h('div', { className: 'nb-abody' }, asset.body || ''),
          h(AssetBeforeAfter, { value: asset.beforeAfter, t }),
          h('div', { className: 'nb-aevid' }, h('strong', null, `${t('assets.evidenceTitle')}: `), h('span', null, evidenceText)),
          h('div', { className: 'nb-acard__actions' },
            h('button', {
              type: 'button', className: 'nb-btn',
              'aria-label': `${t('assets.copyShare')}: ${asset.title}`,
              onClick: () => onShare(asset),
            }, t('assets.copyShare')),
            h('button', {
              type: 'button', className: 'nb-btn',
              'aria-label': `${t('assets.downloadDraft')}: ${asset.title}`,
              onClick: () => onDownload(asset),
            }, t('assets.downloadDraft')),
          ),
          h('details', { className: 'nb-aaudit' },
            h('summary', null, t('assets.audit')),
            h('div', { className: 'nb-aaudit__grid' }, auditRows.map((line, index) => h('div', { key: index }, line))),
          ),
        ) : null,
      )
    }

    /**
     * The asset library page, from the same `nebis ui --json` document the
     * standalone page renders. It is a React view in the host slot, not a
     * framed document: the host's theme, language and focus rules still apply.
     */
    function AssetsPage(props) {
      const {
        store, state, t, openAction, runAction, closeAction, retryAction, setReason,
        why, openWhy, refuseFromSummary, pendingRows, outcomes, dismissOutcome, actionError, reload,
      } = props
      const d = state.assets
      const action = state.action
      const modal = state.assetCapture

      React.useEffect(() => {
        if (!modal && !state.assetDigest) return undefined
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') store.set({ assetCapture: null, assetDigest: false })
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [Boolean(modal), Boolean(state.assetDigest)])

      const modalRef = React.useRef(null)
      const set = (patch) => store.set(patch)
      const toast = (message) => store.set({ assetToast: message })
      const copy = (text, message) => {
        copyValue(text).then((ok) => {
          if (ok) toast(message || t('assets.toastCopied'))
          else toast(t('assets.copyFailed'))
        })
      }

      const closeModal = () => {
        store.set({ assetCapture: null, assetDigest: false })
        const opener = store.opener('asset')
        if (opener !== null && opener !== undefined && opener.isConnected !== false && typeof opener.focus === 'function') opener.focus()
      }

      const captureEntry = async (entry) => {
        if (store.get().assetBusy) return false
        store.set({ assetBusy: true })
        try {
          const answer = await request(CAPTURE_ROUTE, entry)
          if (!answer.ok) {
            toast(answer.error === 'invalid capture'
              ? t('assets.invalidCapture')
              : (typeof answer.error === 'string' ? answer.error : t('assets.captureFailed')))
            return false
          }
          toast(t('assets.toastCaptured'))
          await reload()
          return true
        } catch (err) {
          toast(String((err && err.message) || err))
          return false
        } finally {
          store.set({ assetBusy: false })
        }
      }

      const openCapture = (mode, opener = null) => {
        store.rememberOpener('asset', opener)
        set({ assetCapture: { mode, kind: 'rule', title: '', body: '', before: '', after: '', host: '', text: '', busy: false, error: null } })
      }

      const openDigest = (opener = null) => {
        store.rememberOpener('asset', opener)
        set({ assetDigest: true })
      }

      const sendCapture = async (m, entry) => {
        set({ assetCapture: { ...m, busy: true, error: null } })
        try {
          const answer = await request(CAPTURE_ROUTE, entry)
          if (!answer.ok) {
            const current = store.get().assetCapture
            if (current !== null) {
              set({
                assetCapture: {
                  ...current,
                  busy: false,
                  error: answer.error === 'invalid capture'
                    ? t('assets.invalidCapture')
                    : (typeof answer.error === 'string' ? answer.error : t('assets.captureFailed')),
                },
              })
            }
            return
          }
          closeModal()
          toast(t('assets.toastCaptured'))
          await reload()
        } catch (err) {
          const current = store.get().assetCapture
          if (current !== null) set({ assetCapture: { ...current, busy: false, error: String((err && err.message) || err) } })
        }
      }

      const saveCapture = () => {
        const m = store.get().assetCapture
        if (!m || m.busy) return undefined
        if (m.mode === 'manual') {
          const title = m.title.trim()
          const body = m.body.trim()
          if (title === '' || body === '') {
            set({ assetCapture: { ...m, error: t('assets.needTitleBody') } })
            return undefined
          }
          const before = m.before.trim()
          const after = m.after.trim()
          const entry = {
            scope: m.kind === 'playbook' ? 'skill' : 'memory',
            kind: m.kind,
            title,
            claim: body.slice(0, 2000),
            body,
            tool: 'ui-manual',
          }
          if (before !== '' && after !== '' && before !== after) entry.beforeAfter = { before, after }
          return sendCapture(m, entry)
        }
        const text = m.text.trim()
        if (text === '') {
          set({ assetCapture: { ...m, error: t('assets.needPaste') } })
          return undefined
        }
        const host = m.host.trim()
        const tool = /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(host) ? host.toLowerCase() : 'ui-import'
        const first = text.split(/\r?\n/).find((line) => line.trim() !== '') || text
        return sendCapture(m, {
          scope: 'memory',
          kind: 'rule',
          title: first.trim().slice(0, 80),
          claim: text.slice(0, 2000),
          body: text,
          tool,
        })
      }

      React.useEffect(() => {
        if (!modal && !state.assetDigest) return undefined
        const node = modalRef.current
        if (node && typeof node.querySelectorAll === 'function') {
          const list = Array.from(node.querySelectorAll('button, input, select, textarea, [href], [tabindex]:not([tabindex="-1"])'))
            .filter((element) => !element.disabled)
          if (list.length > 0 && typeof document !== 'undefined' && !node.contains(document.activeElement)) list[0].focus()
        }
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') {
            closeModal()
            return
          }
          if (event.key !== 'Tab' || !node || typeof node.querySelectorAll !== 'function') return
          const list = Array.from(node.querySelectorAll('button, input, select, textarea, [href], [tabindex]:not([tabindex="-1"])'))
            .filter((element) => !element.disabled)
          if (list.length === 0) return
          const first = list[0]
          const last = list[list.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault?.()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault?.()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [Boolean(modal), Boolean(state.assetDigest)])

      React.useEffect(() => {
        if (!state.assetToast) return undefined
        const timer = setTimeout(() => store.set({ assetToast: null }), 4000)
        return () => clearTimeout(timer)
      }, [state.assetToast])

      if (!d) {
        const failed = state.assetsError !== null || state.assetsErrorKey !== null
        const errorText = state.assetsErrorKey !== null ? t(state.assetsErrorKey) : state.assetsError
        return h('div', { className: 'nb-assets' },
          failed
            ? h('div', { className: 'nb-error', role: 'alert' },
                h('div', { style: { fontWeight: 600 } }, t('assets.failed')),
                h('div', null, formatters.text(errorText, 400)),
                /unknown command/i.test(String(errorText)) ? h('div', { className: 'nb-note' }, t('assets.notAvailable')) : null,
                h('button', { type: 'button', className: 'nb-btn nb-btn--primary', onClick: reload }, t('assets.retry')))
            : h('div', { className: 'nb-skeleton', 'aria-busy': 'true', 'aria-label': t('assets.loading') },
                h('div', { className: 'nb-skeleton__row' }),
                h('div', { className: 'nb-skeleton__row' }),
                h('div', { className: 'nb-skeleton__row' })),
        )
      }

      const summary = d.summary ?? {}
      const days = Number.isFinite(d.days) ? d.days : 30
      const assets = Array.isArray(d.assets) ? d.assets : []
      const pending = Array.isArray(d.pending) ? d.pending : []
      const team = d.team ?? { configured: false, assets: [] }
      const teamAssets = Array.isArray(team.assets) ? team.assets : []
      const memReads = num(d.audit?.memorySkillReads)
      const tab = ASSET_TABS.includes(state.assetTab) ? state.assetTab : 'assets'
      const pendingRowsSafe = Array.isArray(pendingRows) ? pendingRows : []

      const stats = [
        { label: t('assets.statTotal'), value: num(summary.totalAssets), sub: fill(t('assets.statTotalSub'), { rules: num(summary.rules), playbooks: num(summary.playbooks) }) },
        {
          label: fill(t('assets.statReuse'), { days }),
          value: num(summary.reusesInWindow),
          sub: fill(t('assets.statReuseSub'), {
            total: formatters.count(num(summary.reusesTotal)),
            mem: memReads > 0 ? fill(t('assets.statReuseMem'), { n: formatters.count(memReads) }) : '',
          }),
        },
        { label: t('assets.statPending'), value: num(summary.pendingCount), valueCount: pending.length, sub: t('assets.statPendingSub') },
        { label: t('assets.statVerified'), value: num(summary.verifiedCount), sub: fill(t('assets.statVerifiedSub'), { total: num(summary.totalAssets) }) },
      ]

      const renderAssetsTab = () => {
        const cat = ASSET_CATS.includes(state.assetCat) ? state.assetCat : 'all'
        const kind = ['all', 'rule', 'playbook'].includes(state.assetKind) ? state.assetKind : 'all'
        const query = String(state.assetQuery ?? '').trim().toLowerCase()
        const filtered = assets.filter((asset) => {
          if (cat !== 'all' && asset.category !== cat) return false
          if (kind !== 'all' && asset.kind !== kind) return false
          if (query && !(`${asset.title ?? ''} ${asset.body ?? ''} ${asset.summary ?? ''}`.toLowerCase().includes(query))) return false
          return true
        })
        const downloadAsset = (asset) => {
          const name = `${String(asset.id || 'asset').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`
          const payload = {
            scope: asset.kind === 'playbook' ? 'skill' : 'memory',
            kind: asset.kind === 'playbook' ? 'playbook' : (asset.subkind || 'rule'),
            title: asset.title,
            claim: asset.body,
            body: asset.body,
            tool: 'ui-manual',
          }
          if (asset.beforeAfter) {
            payload.beforeAfter = asset.beforeAfter
            if (asset.kind === 'playbook') payload.verification = 'before-after'
          }
          if (downloadJsonFile(name, payload)) toast(fill(t('assets.downloaded'), { name }))
        }
        return h(React.Fragment, null,
          h('div', { className: 'nb-atoolbar' },
            h('div', { className: 'nb-apills', role: 'group', 'aria-label': t('assets.tab.assets') },
              ASSET_CATS.map((key) => h('button', {
                key, type: 'button',
                className: 'nb-apill' + (cat === key ? ' nb-apill--on' : ''),
                'aria-pressed': cat === key ? 'true' : 'false',
                onClick: () => set({ assetCat: key }),
              }, t('assets.cat.' + key)))),
            h('div', { className: 'nb-asearch' },
              h('select', {
                className: 'nb-select', value: kind, 'aria-label': t('assets.kind.all'),
                onChange: (event) => set({ assetKind: event.target.value }),
              }, ['all', 'rule', 'playbook'].map((key) => h('option', { key, value: key }, t('assets.kind.' + key)))),
              h('input', {
                type: 'search', className: 'nb-lookup__input', placeholder: t('assets.searchPh'),
                value: state.assetQuery ?? '', 'aria-label': t('assets.searchPh'),
                onChange: (event) => set({ assetQuery: event.target.value }),
              }),
            ),
          ),
          filtered.length === 0
            ? h('div', { className: 'nb-aempty' },
                h('h3', null, t('assets.emptyAssetsTitle')),
                h('p', { className: 'nb-note' }, t('assets.emptyAssetsDesc')))
            : h('div', { className: 'nb-alist' }, filtered.map((asset) => h(AssetCard, {
                key: asset.id,
                asset,
                t,
                open: Boolean(state.assetOpen?.[asset.id]),
                onToggle: () => set({ assetOpen: { ...(state.assetOpen ?? {}), [asset.id]: !state.assetOpen?.[asset.id] } }),
                onCopy: (text) => copy(text),
                onShare: (item) => copy(assetShareMarkdown(item, t)),
                onDownload: downloadAsset,
              }))),
        )
      }

      const renderPendingTab = () => {
        const deferred = state.assetDeferred ?? {}
        const edits = state.assetEdits ?? {}
        const ordered = pending.filter((item) => deferred[item.id] === undefined)
          .concat(pending.filter((item) => deferred[item.id] === true))
        const titleOf = (item) => edits[item.id]?.title ?? item.title
        const bodyOf = (item) => edits[item.id]?.body ?? item.body
        const change = (item, patch) => set({
          assetEdits: { ...edits, [item.id]: { title: titleOf(item), body: bodyOf(item), ...patch } },
        })
        return h(React.Fragment, null,
          h('div', { className: 'nb-atoolbar' },
            h('div', { className: 'nb-note' }, t('assets.statPendingSub')),
            h('div', { className: 'nb-acard__actions' },
              h('button', { type: 'button', className: 'nb-btn', onClick: (event) => openCapture('import', event?.currentTarget ?? null) }, t('assets.importBtn')),
              h('button', { type: 'button', className: 'nb-btn nb-btn--primary', onClick: (event) => openCapture('manual', event?.currentTarget ?? null) }, t('assets.addManual'))),
          ),
          ordered.length === 0
            ? h('div', { className: 'nb-aempty' },
                h('h3', null, t('assets.emptyPendingTitle')),
                h('p', { className: 'nb-note' }, t('assets.emptyPendingDesc')))
            : h('div', { className: 'nb-alist' }, ordered.map((item) => {
                const title = titleOf(item)
                const body = bodyOf(item)
                const isDeferred = deferred[item.id] === true
                const acting = action?.id === item.id
                const row = pendingRowsSafe.find((candidate) => candidate?.id === item.id) ?? null
                const downloadDraft = () => {
                  const draft = JSON.parse(JSON.stringify(item.draftProposal || {
                    id: item.id, scope: 'memory', action: 'add', target: 'memory.jsonl',
                  }))
                  if (item.sourceType === 'signal') draft.claim = body
                  const name = `${String(item.id || 'proposal').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`
                  if (downloadJsonFile(name, draft)) toast(fill(t('assets.downloaded'), { name }))
                }
                const accept = (event) => {
                  if (item.sourceType === 'proposal') {
                    openAction('approve', item.id, event?.currentTarget ?? null)
                    return
                  }
                  const entry = {
                    scope: item.kind === 'playbook' ? 'skill' : 'memory',
                    kind: item.kind === 'playbook' ? 'playbook' : 'rule',
                    title: title.trim() || body.trim().slice(0, 80),
                    claim: body.trim().slice(0, 2000),
                    body: body.trim(),
                    tool: item.tool || 'ui-bridge',
                  }
                  if (item.beforeAfter) entry.beforeAfter = item.beforeAfter
                  void captureEntry(entry).then((ok) => {
                    if (ok) set({ assetDeferred: { ...(store.get().assetDeferred ?? {}), [item.id]: 'dismissed' } })
                  })
                }
                const dismiss = (event) => {
                  if (item.sourceType === 'proposal') {
                    openAction('reject', item.id, event?.currentTarget ?? null)
                    return
                  }
                  set({ assetDeferred: { ...deferred, [item.id]: 'dismissed' } })
                  toast(t('assets.dismissedLocal'))
                }
                const defer = () => {
                  const next = { ...deferred }
                  if (isDeferred) delete next[item.id]
                  else next[item.id] = true
                  set({ assetDeferred: next })
                }
                return h('article', { key: item.id, className: 'nb-acard' + (isDeferred ? ' nb-acard--deferred' : '') },
                  item.reason ? h('div', { className: 'nb-areason' }, item.reason) : null,
                  h('div', { className: 'nb-ameta' },
                    h('span', { className: `nb-abadge nb-abadge--${item.kind}` }, assetKindLabel(item.kind, t)),
                    h('span', { className: `nb-abadge nb-abadge--${String(item.tier || '').toLowerCase()}` }, word(t, `assets.tier.${item.tier}`, item.tier ?? '')),
                    item.tool ? h('span', { className: 'nb-ameta__plain' }, item.tool) : null,
                    item.signalType ? h('span', { className: 'nb-ameta__plain' }, item.signalType) : null,
                    item.createdAt ? h('span', { className: 'nb-ameta__plain' }, assetWhen(item.createdAt, t)) : null,
                    isDeferred ? h('span', { className: 'nb-ameta__plain' }, t('assets.deferred')) : null,
                  ),
                  item.sourceType === 'proposal'
                    ? h(React.Fragment, null,
                        h('h3', { className: 'nb-acard__title' }, item.title),
                        h('div', { className: 'nb-abody' }, item.body || ''))
                    : h(React.Fragment, null,
                        h('div', { className: 'nb-afield' },
                          h('label', { htmlFor: `nb-asset-title-${slugOf(item.id)}` }, t('assets.titleLabel')),
                          h('input', {
                            id: `nb-asset-title-${slugOf(item.id)}`, className: 'nb-lookup__input', value: title,
                            maxLength: 200,
                            onChange: (event) => change(item, { title: event.target.value }),
                          })),
                        h('div', { className: 'nb-afield' },
                          h('label', { htmlFor: `nb-asset-body-${slugOf(item.id)}` }, t('assets.bodyLabel')),
                          h('textarea', {
                            id: `nb-asset-body-${slugOf(item.id)}`, className: 'nb-textarea', rows: 3, value: body,
                            maxLength: 64000,
                            onChange: (event) => change(item, { body: event.target.value }),
                          }))),
                  h(AssetBeforeAfter, { value: item.beforeAfter, t }),
                  h('div', { className: 'nb-acard__actions nb-acard__actions--split' },
                    h('div', { className: 'nb-acard__actions' },
                      item.sourceType === 'signal'
                        ? h('button', { type: 'button', className: 'nb-btn', onClick: () => copy(assetRefinePrompt(item, t)) }, t('assets.askAi'))
                        : null,
                      item.commandHint
                        ? h('button', { type: 'button', className: 'nb-btn', onClick: () => copy(item.commandHint) }, t('assets.copyCmd'))
                        : null,
                      h('button', { type: 'button', className: 'nb-btn', onClick: downloadDraft }, t('assets.downloadDraft')),
                    ),
                    h('div', { className: 'nb-acard__actions' },
                      h('button', { type: 'button', className: 'nb-btn', onClick: dismiss, 'aria-label': `${t('assets.dismiss')}: ${item.title}` }, t('assets.dismiss')),
                      h('button', {
                        type: 'button', className: 'nb-btn', onClick: defer,
                        'aria-pressed': isDeferred ? 'true' : 'false',
                        'aria-label': `${isDeferred ? t('assets.undefer') : t('assets.defer')}: ${item.title}`,
                      }, isDeferred ? t('assets.undefer') : t('assets.defer')),
                      h('button', {
                        type: 'button', className: 'nb-btn nb-btn--primary',
                        disabled: action?.busy === true || state.assetBusy === true,
                        'aria-label': `${t('assets.accept')}: ${item.title}`,
                        onClick: accept,
                      }, t('assets.accept')),
                    ),
                  ),
                  acting ? h(ActionDrawer, {
                    action, row, error: actionError, t,
                    onReason: setReason, onConfirm: runAction, onCancel: closeAction, onRetry: retryAction,
                    onRefuse: refuseFromSummary, onChain: undefined, why, onWhy: openWhy,
                  }) : null,
                )
              })),
        )
      }

      const renderTeamTab = () => {
        const shareable = assets.filter((asset) => asset.shareReady)
        const audit = d.audit ?? {}
        const auditRows = [
          [t('assets.teamAuditKernel'), audit.version || '—'],
          [t('assets.teamAuditScope'), d.scope || '—'],
          [fill(t('assets.teamAuditQueue'), { days }), formatters.count(num(audit.queueRecords))],
          [t('assets.teamAuditTokensIn'), formatters.count(num(audit.queueTokensIn))],
          [t('assets.teamAuditTokensOut'), formatters.count(num(audit.queueTokensOut))],
          [t('assets.teamAuditUsage'), formatters.count(num(audit.usageRows))],
          [fill(t('assets.teamAuditReads'), { days }), formatters.count(memReads)],
          [t('assets.teamAuditMerged'), formatters.count(num(audit.mergedProposals))],
          [t('assets.teamAuditBatch'), audit.batch ? `${audit.batch.id} · ${audit.batch.records} / ${audit.batch.learnable}` : t('assets.teamAuditNone')],
          [t('assets.teamAuditStore'), audit.storePath || '—'],
        ]
        return h(React.Fragment, null,
          h('h3', { className: 'nb-asub' }, t('assets.teamShareable'), h('span', { className: 'nb-atab__count' }, formatters.count(shareable.length))),
          shareable.length === 0
            ? h('div', { className: 'nb-aempty' }, h('p', { className: 'nb-note' }, t('assets.noShareReady')))
            : h('div', { className: 'nb-alist' }, shareable.map((asset) => h('article', { key: asset.id, className: 'nb-acard' },
                h('div', { className: 'nb-acard__head' },
                  h('div', { className: 'nb-acard__main' },
                    h('h3', { className: 'nb-acard__title' }, asset.title),
                    h('p', { className: 'nb-acard__summary' }, asset.shareReason || ''),
                    h('div', { className: 'nb-ameta' },
                      h('span', { className: 'nb-abadge nb-abadge--' + asset.kind }, assetKindLabel(asset.kind, t)),
                      h('span', { className: `nb-abadge nb-abadge--${String(asset.tier || '').toLowerCase()}` }, assetTierText(asset, t)),
                      h('span', { className: 'nb-ameta__plain' }, assetReuseText(asset, t))),
                  ),
                  h('div', { className: 'nb-acard__actions' },
                    h('button', {
                      type: 'button', className: 'nb-btn',
                      'aria-label': `${t('assets.teamCopyCard')}: ${asset.title}`,
                      onClick: () => copy(assetShareMarkdown(asset, t)),
                    }, t('assets.teamCopyCard'))),
                ),
              ))),
          h('h3', { className: 'nb-asub' }, t('assets.teamCatalog'), h('span', { className: 'nb-atab__count' }, formatters.count(teamAssets.length))),
          !team.configured
            ? h('div', { className: 'nb-aempty' },
                h('h3', null, t('assets.teamNotConfiguredTitle')),
                h('p', { className: 'nb-note' }, t('assets.teamNotConfiguredDesc')))
            : teamAssets.length === 0
              ? h('div', { className: 'nb-aempty' }, h('h3', null, t('assets.teamEmptyTitle')))
              : h('div', { className: 'nb-alist' }, teamAssets.map((asset) => h('article', { key: asset.id, className: 'nb-acard' },
                  h('div', { className: 'nb-acard__head' },
                    h('div', { className: 'nb-acard__main' },
                      h('h3', { className: 'nb-acard__title' }, asset.title),
                      h('p', { className: 'nb-acard__summary' }, asset.summary || ''),
                      h('div', { className: 'nb-ameta' },
                        h('span', { className: 'nb-abadge nb-abadge--playbook' }, t('assets.kindPlaybook')),
                        h('span', { className: 'nb-abadge nb-abadge--t2' }, asset.tierDetail || t('assets.tier.T2'))),
                    ),
                    h('div', { className: 'nb-acard__actions' },
                      h('button', {
                        type: 'button', className: 'nb-btn',
                        'aria-label': `${t('assets.copyAi')}: ${asset.title}`,
                        onClick: () => copy(asset.copyPrompt || asset.body || ''),
                      }, t('assets.copyAi')),
                      h('button', {
                        type: 'button', className: 'nb-btn nb-btn--primary',
                        disabled: state.assetBusy === true,
                        'aria-label': `${t('assets.teamImport')}: ${asset.title}`,
                        onClick: () => {
                          void captureEntry({
                            scope: 'skill', kind: 'playbook', title: asset.title,
                            claim: String(asset.body || '').slice(0, 2000),
                            body: asset.body, tool: 'ui-team',
                          }).then((ok) => { if (ok) toast(t('assets.toastTeamAdded')) })
                        },
                      }, t('assets.teamImport'))),
                  ),
                ))),
          h('details', { className: 'nb-aaudit' },
            h('summary', null, t('assets.mgrSummary')),
            h('div', { className: 'nb-aaudit__grid' }, auditRows.map(([key, value], index) => h('div', { key: index }, `${key}: ${value}`)))),
        )
      }

      const digestMarkdown = () => {
        const top = [...assets].sort((a, b) => num(b.reusesTotal) - num(a.reusesTotal)).slice(0, 3)
        return [
          `# ${t('assets.digestTitle')} · ${d.projectName || ''}`,
          '',
          String(d.generatedAt || '').slice(0, 10),
          '',
          fill(t('assets.digestLine'), {
            total: num(summary.totalAssets), reuses: num(summary.reusesInWindow), days, pending: num(summary.pendingCount),
          }),
          '',
          `## ${t('assets.digestTopTitle')}`,
          ...(top.length > 0
            ? top.map((asset, index) => `${index + 1}. ${asset.title} · ${formatters.count(num(asset.reusesTotal))}`)
            : [`- ${t('assets.digestEmpty')}`]),
        ].join('\n')
      }

      const renderDigest = () => {
        const top = [...assets].sort((a, b) => num(b.reusesTotal) - num(a.reusesTotal)).slice(0, 3)
        return h('div', {
          className: 'nb-amback', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('assets.digestTitle'),
          onClick: (event) => { if (event.target === event.currentTarget) closeModal() },
        },
          h('div', { className: 'nb-amodal', ref: modalRef },
            h('div', { className: 'nb-amodal__head' },
              h('h2', null, t('assets.digestTitle')),
              h('button', { type: 'button', className: 'nb-btn', onClick: closeModal }, t('assets.close'))),
            h('div', { className: 'nb-adigest' },
              h('div', { className: 'nb-astat__label' }, `${d.projectName || ''} · ${String(d.generatedAt || '').slice(0, 10)}`),
              h('p', { className: 'nb-note' }, fill(t('assets.digestLine'), {
                total: num(summary.totalAssets), reuses: num(summary.reusesInWindow), days, pending: num(summary.pendingCount),
              })),
              h('h3', { className: 'nb-asub' }, t('assets.digestTopTitle')),
              top.length > 0
                ? h('ol', { className: 'nb-adigest__list' }, top.map((asset) => h('li', { key: asset.id }, `${asset.title} · ${formatters.count(num(asset.reusesTotal))}`)))
                : h('p', { className: 'nb-note' }, t('assets.digestEmpty'))),
            h('div', { className: 'nb-amodal__foot' },
              h('button', { type: 'button', className: 'nb-btn', onClick: closeModal }, t('assets.close')),
              h('button', { type: 'button', className: 'nb-btn nb-btn--primary', onClick: () => copy(digestMarkdown()) }, t('assets.digestCopyMd'))),
          ),
        )
      }

      const renderCapture = () => {
        const m = modal
        const manual = m.mode === 'manual'
        const setM = (patch) => set({ assetCapture: { ...store.get().assetCapture, ...patch } })
        return h('div', {
          className: 'nb-amback', role: 'dialog', 'aria-modal': 'true',
          'aria-label': manual ? t('assets.manualTitle') : t('assets.importTitle'),
          onClick: (event) => { if (event.target === event.currentTarget) closeModal() },
        },
          h('div', { className: 'nb-amodal', ref: modalRef },
            h('div', { className: 'nb-amodal__head' },
              h('h2', null, manual ? t('assets.manualTitle') : t('assets.importTitle')),
              h('button', { type: 'button', className: 'nb-btn', onClick: closeModal }, t('assets.close'))),
            h('p', { className: 'nb-note' }, manual ? t('assets.manualHint') : t('assets.importHint')),
            manual
              ? h(React.Fragment, null,
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-kind' }, t('assets.kind.rule') + ' / ' + t('assets.kind.playbook')),
                    h('select', { id: 'nb-asset-kind', className: 'nb-select', value: m.kind, onChange: (event) => setM({ kind: event.target.value }) },
                      h('option', { value: 'rule' }, t('assets.kind.rule')),
                      h('option', { value: 'playbook' }, t('assets.kind.playbook')))),
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-title' }, t('assets.titleLabel')),
                    h('input', {
                      id: 'nb-asset-title', className: 'nb-lookup__input', value: m.title, maxLength: 200,
                      autoFocus: true,
                      onChange: (event) => setM({ title: event.target.value }),
                    })),
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-body' }, t('assets.bodyLabel')),
                    h('textarea', {
                      id: 'nb-asset-body', className: 'nb-textarea', rows: 5, value: m.body, maxLength: 64000,
                      onChange: (event) => setM({ body: event.target.value }),
                    })),
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-before' }, t('assets.beforeOpt')),
                    h('textarea', {
                      id: 'nb-asset-before', className: 'nb-textarea', rows: 2, value: m.before, maxLength: 4000,
                      onChange: (event) => setM({ before: event.target.value }),
                    })),
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-after' }, t('assets.afterOpt')),
                    h('textarea', {
                      id: 'nb-asset-after', className: 'nb-textarea', rows: 2, value: m.after, maxLength: 4000,
                      onChange: (event) => setM({ after: event.target.value }),
                    })),
                )
              : h(React.Fragment, null,
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-host' }, t('assets.importHost')),
                    h('input', {
                      id: 'nb-asset-host', className: 'nb-lookup__input', value: m.host,
                      onChange: (event) => setM({ host: event.target.value }),
                    })),
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-text' }, t('assets.importLabel')),
                    h('textarea', {
                      id: 'nb-asset-text', className: 'nb-textarea', rows: 6, value: m.text, maxLength: 64000,
                      autoFocus: true,
                      onChange: (event) => setM({ text: event.target.value }),
                    })),
                ),
            m.error ? h('div', { className: 'nb-error', role: 'alert' }, m.error) : null,
            h('div', { className: 'nb-amodal__foot' },
              h('button', { type: 'button', className: 'nb-btn', onClick: closeModal }, t('assets.cancel')),
              h('button', {
                type: 'button', className: 'nb-btn nb-btn--primary', disabled: m.busy === true, onClick: saveCapture,
              }, m.busy ? t('assets.saving') : (manual ? t('assets.saveDraft') : t('assets.importSubmit')))),
          ),
        )
      }

      return h('div', { className: 'nb-assets' },
        state.assetToast
          ? h('div', { className: 'nb-atoast', role: 'status', 'aria-live': 'polite' },
              h('span', null, state.assetToast),
              h('button', { type: 'button', className: 'nb-btn', 'aria-label': t('assets.close'), onClick: () => set({ assetToast: null }) }, '×'))
          : null,
        h('div', { className: 'nb-assets__bar' },
          h('span', { className: 'nb-assets__scope' }, `${t('assets.realBadge')} · ${d.projectName || ''}`),
          h('div', { className: 'nb-acard__actions' },
            h('button', { type: 'button', className: 'nb-btn', onClick: (event) => openDigest(event?.currentTarget ?? null) }, t('assets.monthlyCard')),
            h('button', { type: 'button', className: 'nb-btn nb-btn--primary', onClick: (event) => openCapture('manual', event?.currentTarget ?? null) }, t('assets.addManual')))),
        Array.isArray(d.warnings) && d.warnings.length > 0
          ? h('div', { className: 'nb-note nb-note--quiet' }, d.warnings.join(' · '))
          : null,
        h('div', { className: 'nb-astats' }, stats.map((stat, index) => h('div', { key: index, className: 'nb-astat' },
          h('div', { className: 'nb-astat__label' }, stat.label),
          h('div', { className: 'nb-astat__value' }, formatters.count(stat.valueCount ?? stat.value)),
          h('div', { className: 'nb-astat__sub' }, stat.sub)))),
        h('div', {
          className: 'nb-atabs', role: 'tablist',
          onKeyDown: (event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
            event.preventDefault?.()
            const at = ASSET_TABS.indexOf(tab)
            const next = event.key === 'Home' ? 0
              : event.key === 'End' ? ASSET_TABS.length - 1
                : (at + (event.key === 'ArrowRight' ? 1 : -1) + ASSET_TABS.length) % ASSET_TABS.length
            set({ assetTab: ASSET_TABS[next] })
            const node = ownElement(`nb-asset-tab-${ASSET_TABS[next]}`)
            if (node && typeof node.focus === 'function') node.focus()
          },
        }, ASSET_TABS.map((key) => {
          const count = key === 'assets' ? assets.length : key === 'pending' ? pending.length : null
          return h('button', {
            key, id: `nb-asset-tab-${key}`, type: 'button', role: 'tab',
            'aria-selected': tab === key ? 'true' : 'false',
            'aria-controls': 'nb-asset-panel',
            tabIndex: tab === key ? 0 : -1,
            className: 'nb-atab' + (tab === key ? ' nb-atab--on' : ''), onClick: () => set({ assetTab: key }),
          }, t('assets.tab.' + key), count === null ? null : h('span', { className: 'nb-atab__count' }, formatters.count(count)))
        })),
        outcomes && outcomes.length > 0 ? h(Outcomes, { outcomes, t, onDismiss: dismissOutcome }) : null,
        h('div', { id: 'nb-asset-panel', role: 'tabpanel', 'aria-labelledby': `nb-asset-tab-${tab}` },
          tab === 'assets' ? renderAssetsTab() : tab === 'pending' ? renderPendingTab() : renderTeamTab()),
        state.assetDigest ? renderDigest() : null,
        modal ? renderCapture() : null,
      )
    }

    function TurnReceipt({ receipt, t, controls, writing, version }) {
      const status = receipt?.status ?? 'unknown'
      const check = status === 'failed' || status === 'unknown'
      // 混装的插件与 CLI 只按旧能力工作，提示必须出现在收件箱本身而不是藏进检查页。
      const mismatch = version?.versionMismatch
        ? h('div', { className: 'nb-note' },
          fill(t('quick.versionMismatch'), { plugin: version.pluginVersion, cli: version.kernelVersion }))
        : null
      return h(React.Fragment, null,
        h('div', { className: 'nb-quick__row nb-receipt' },
          h('div', { className: 'nb-quick__line', role: 'status', 'aria-live': 'polite' },
            t('receipt.label'),
            h('strong', null, word(t, `receipt.${status}`, t('receipt.unknown'))),
            receipt?.at ? h('time', { dateTime: receipt.at, title: receipt.at }, formatters.time(receipt.at)) : null,
            receipt?.reason ? word(t, `receipt.${receipt.reason}`, '') : null),
          status === 'recorded' ? receipt.canReview === true
            ? shortcutButton(t('quick.receiptReview'), () => controls.show('receiptReview', { receiptId: receipt.id }), { disabled: !!writing })
            : shortcutButton(t('task.review'), controls.toggle('pending'), { disabled: !!writing }) : null,
          check ? shortcutButton(t('receipt.check'), controls.toggle('doctor'), { disabled: !!writing }) : null),
        mismatch)
    }

    function ReceiptHistory({ receipt, t }) {
      if (!receipt) return null
      const { first, skipped, missing } = receipt
      return h('div', { className: 'nb-note' },
        h('div', null, t('receipt.first'), ' · ', first ? word(t, `receipt.${first.status}`, t('receipt.unknown')) : t('receipt.none'),
          first?.receivedAt ? h('time', { dateTime: first.receivedAt }, ' · ', first.receivedAt) : null,
          first?.status === 'failed' ? ` · ${word(t, `receipt.${first.reason}`, '')}` : null),
        fill(t('receipt.counts'), { skipped: formatters.count(skipped), missing: missing == null ? t('receipt.noCount') : formatters.count(missing) }))
    }

    function ModeSettings({ assistant, panel, controls, t, scopeLabel, handoff }) {
      const { show, run, edit } = controls
      const { mode, available } = assistant
      const dailyLimit = Number(panel.dailyLimit ?? assistant.dailyLimit ?? 3)
      const failureLimit = Number(panel.failureLimit ?? assistant.failureLimit ?? 2)
      const valid = Number.isInteger(dailyLimit) && dailyLimit >= 1 && dailyLimit <= 20 &&
        Number.isInteger(failureLimit) && failureLimit >= 1 && failureLimit <= 5
      const setMode = (next) => {
        if (next !== 'auto') return run('settings', { mode: next })
        if (!available || !valid) return
        const limits = { dailyLimit, failureLimit, settingsRevision: assistant.settingsRevision }
        if (mode === 'auto') return run('settings', { ...limits, limitsOnly: true })
        if (panel.view === 'confirm') return run('settings', { ...limits, mode: 'auto', confirmed: true })
      }
      const field = (key, label, value, max) => h('label', null, t(label), h('input', {
        type: 'number', min: 1, max, step: 1, name: key, className: 'nb-lookup__input',
        value: panel[key] ?? value, disabled: panel.busy, onChange: (event) => edit({ [key]: event.target.value }),
      }))
      const confirm = panel.view === 'confirm'
      return h(React.Fragment, null,
        h('strong', null, scopeLabel),
        assistant.error ? h('div', { className: 'nb-approve__warnings' }, assistant.error,
          mode !== 'manual' ? t('mode.recover') : null,
          h('div', { className: 'nb-quick__row' }, shortcutButton(t('quick.doctor'), () => show('doctor')),
            shortcutButton(t('quick.history'), () => show('history')))) : null,
        h('div', null, h('span', { id: 'nb-model-note' }, t('quick.model')), ' ', t('mode.rules')),
        h('div', { className: 'nb-note' }, t('mode.cost')),
        !available ? handoff : null,
        available && (confirm || mode === 'auto') ? h('div', { className: 'nb-quick__line' },
          field('dailyLimit', 'mode.daily', dailyLimit, 20), field('failureLimit', 'mode.failure', failureLimit, 5)) : null,
        h('div', { className: 'nb-quick__row' },
          mode === 'auto' ? shortcutButton(t('mode.pause'), () => setMode('paused'), { disabled: panel.busy }) : null,
          mode !== 'manual' ? shortcutButton(t('mode.switch'), () => setMode('manual'), { disabled: panel.busy }) : null,
          mode !== 'auto' && !confirm
            ? shortcutButton(t(mode === 'paused' ? 'mode.resume' : 'mode.auto'), () => show('confirm'), { className: 'nb-btn nb-btn--solid nb-btn--primary', disabled: !!panel.busy || !available })
            : available ? shortcutButton(t(mode === 'auto' ? 'mode.save' : mode === 'paused' ? 'mode.restart' : 'mode.enable'),
                () => setMode('auto'), { className: 'nb-btn nb-btn--solid nb-btn--primary', disabled: panel.busy || !valid }) : null,
          confirm ? shortcutButton(t('act.cancel'), () => show('mode'), { disabled: panel.busy }) : null,
        ),
      )
    }

    function ExportPreview({ t, value, controls, scopeLabel }) {
      const { changes = [], conflicts = [], memory, token } = value
      const ready = value.tool === 'deepseek-harness' && changes.length > 0 && !conflicts.length && typeof token === 'string' && token !== ''
      const list = (items) => h('ul', { className: 'nb-quick__list' }, items.map((item, index) =>
        h('li', { key: index }, h('strong', null, word(t, `quick.${item.action}`, item.action)), ' ', item.skill,
          h('div', { className: 'nb-code' }, item.dest), item.reason ? h('div', { className: 'nb-note' }, item.reason) : null)))
      return h(React.Fragment, null,
        h('strong', null, scopeLabel),
        memory ? h('div', { className: 'nb-note' }, fill(t('quick.memory'), memory)) : null,
        conflicts.length ? h('div', { className: 'nb-approve__warnings', role: 'alert' }, t('quick.conflict'), list(conflicts)) : null,
        changes.length ? list(changes) : !conflicts.length ? h('div', null, t('quick.unchanged')) : null,
        ready ? h(React.Fragment, null,
          h('div', null, t('quick.effect')),
          h('div', null, shortcutButton(t('quick.apply'), () => controls.run('apply', { token }), { className: 'nb-btn nb-btn--solid nb-btn--primary' })),
        ) : null,
      )
    }

    function TaskInfo({ t, task }) {
      const { type, tool, taskId, startedAt, endedAt, corrected, test } = task
      const start = formatters.time(startedAt)
      const end = formatters.time(endedAt)
      const time = endedAt && end !== start ? `${start} – ${end}` : start
      return h('div', null,
        h('strong', null, [type && t(`task.${type}`), tool, time].filter(Boolean).join(' · ')),
        h('div', { className: 'nb-quick__line' }, h('code', null, taskId), test && t(`task.${test}`),
          task.recheck ? t('task.recheck') : corrected && task.accepted == null ? t('task.again') : null,
          task.reviewKind === 'diagnostic' && t('task.diagnostic'),
          task.reviewKind === 'sample' && [t('task.sample'), task.sampleProbability != null && `${task.sampleProbability * 100}%`].filter(Boolean).join(' ')))
    }

    // 仅在前台可见的卡片进入视口后上报。折叠列表、后台请求和未知环境均不推断展示。
    const displayedReviews = new WeakSet()
    function observeReview(task) {
      if (task.reviewKind !== 'sample' || !task.reviewToken || displayedReviews.has(task) || typeof IntersectionObserver !== 'function') return null
      let stop
      return (node) => {
        stop?.()
        if (!node) return
        const doc = node.ownerDocument
        const observer = new IntersectionObserver((entries) => {
          const entry = entries.at(-1)
          if (!node.isConnected || doc.visibilityState !== 'visible' || !entry?.isIntersecting || entry.intersectionRatio < 0.5 ||
              entry.isVisible === false || node.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return
          stop()
          displayedReviews.add(task)
          void shortcutRequest('reviewDisplayed', null, { taskId: task.taskId, reviewToken: task.reviewToken })
        }, { threshold: 0.5, trackVisibility: true, delay: 100 })
        const watch = () => {
          observer.disconnect()
          if (doc.visibilityState === 'visible') observer.observe(node)
        }
        stop = () => {
          doc.removeEventListener('visibilitychange', watch)
          observer.disconnect()
        }
        doc.addEventListener('visibilitychange', watch)
        watch()
      }
    }

    function TaskReview({ t, panel, controls, scopeLabel }) {
      const { view, value } = panel
      const { show, run } = controls
      const back = shortcutButton(t('task.back'), () => show('pending'))
      const project = value.taskProject ? fill(t('task.location'), { project: value.taskProject }) : t('task.home')
      const heading = h('div', { className: 'nb-quick__line' }, h('span', null, scopeLabel), h('span', null, project))
      if (view === 'feedbackConfirm') return h(React.Fragment, null, heading,
        h('div', { role: 'status' }, t(`task.${value.status}`), ' · ', value.taskId), h('div', null, back))
      if (view === 'feedbackPreview') return h(React.Fragment, null, heading,
        h(TaskInfo, { t, task: value.task }), h('strong', null, t(`task.${value.status}`)),
        h('div', { className: 'nb-note' }, t(value.status === 'skip' ? 'task.defer' : 'task.notice')),
        h('div', { className: 'nb-quick__row' }, shortcutButton(t('task.confirm'),
          () => run('feedbackConfirm', { token: value.token }), { className: 'nb-btn nb-btn--solid nb-btn--primary' }), back))
      const first = value.tasks.find((task) => task.featured) ?? (value.tasks[0]?.reviewKind == null ? value.tasks[0] : null)
      const list = (tasks) => h('ul', { className: 'nb-quick__list' }, tasks.map((task) =>
        h('li', { key: task.taskId, ref: observeReview(task) }, h(TaskInfo, { t, task }), task.reviewToken ?
          h('div', { className: 'nb-quick__row' }, ['accepted', 'corrected', 'rejected', 'skip'].map((status) =>
            shortcutButton(t(`task.${status}`), () => run('feedbackPreview', { taskId: task.taskId, reviewToken: task.reviewToken, status, receiptId: value.receiptId }),
              { key: status, 'aria-label': `${t(`task.${status}`)} · ${task.taskId}` }))) : null)))
      const group = (key, tasks) => tasks.length ? h('details', null,
        h('summary', null, t(key), ` (${tasks.length})`), list(tasks)) : null
      const rest = value.tasks.filter((task) => task !== first)
      return h(React.Fragment, null, heading,
        value.incomplete ? h('div', { className: 'nb-approve__warnings' }, t('quick.incomplete')) : null,
        value.tasks.some((task) => !task.reviewToken) ? h('div', { className: 'nb-note' }, t('task.legacy')) : null,
        first ? list([first]) : !value.tasks.length ? t('task.empty') : null,
        group('task.diagnostic', rest.filter((task) => task.reviewKind === 'diagnostic')),
        group('task.other', rest.filter((task) => task.reviewKind !== 'diagnostic')))
    }

    function CorrectionReview({ t, panel, controls, assistant }) {
      const { value, view, selected, draft = {}, context = '', checks = {} } = panel
      const { edit, run, show } = controls
      const back = shortcutButton(t('corr.back'), () => show('corrections'))
      const preview = (decision) => run('correctionPreview', { decision })
      const button = (key, fn, disabled = false) => shortcutButton(t(`corr.${key}`), fn, { disabled })
      if (view === 'correctionConfirm') return h(React.Fragment, null,
        h('div', { role: 'status' }, value.proposalId, ' ', value.next || t('corr.saved')), back)
      if (view === 'correctionPreview') {
        const row = value.decision
        return h(React.Fragment, null, h('strong', null, t(`corr.${row.action}`)),
          h('code', null, row.taskId || row.id), row.solution && t(`corr.${row.solution}`),
          row.action === 'check' ? h('div', null, ['applicable', 'repeated', 'adopted'].map((key) =>
            h('div', { key }, t(`corr.${key}`), ' · ', t(`corr.${row[key]}`)))) : null,
          h('div', null, row.object), h('div', null, row.constraint), h('div', null, row.text),
          value.claim && h('div', { className: 'nb-note' }, value.claim), value.next && h('div', null, value.next),
          h('div', { className: 'nb-quick__row' }, button('confirm', () => run('correctionConfirm', { token: value.token })), back))
      }
      const input = (key, maxLength) => h('label', { key }, t(`corr.${key}`), h('input', {
        className: 'nb-lookup__input', value: draft[key] ?? '', maxLength,
        onChange: (e) => edit({ draft: { ...draft, [key]: e.target.value }, sameScope: false }),
      }))
      const textLimit = ['memory', 'rule'].includes(draft.solution) ? 300 : 500
      const tooLong = draft.text?.length > textLimit
      const candidate = value.candidates.find((item) => item.id === selected) ?? value.candidates[0]
      const form = candidate && h(React.Fragment, null,
        h('strong', null, t(`corr.${candidate.kind}`)),
        h('div', null, value.taskProject || value.project, ' · ', candidate.tool, ' · ', candidate.source),
        h('ul', { className: 'nb-quick__list' }, candidate.evidence.map((item) => h('li', { key: item.session },
          formatters.time(item.at), ' · ', item.taskId || item.session, ' · ', h('code', null, item.fingerprint)))),
        h('p', { className: 'nb-note' }, t('corr.caution')),
        assistant.available ? h('details', null, h('summary', null, t('corr.suggest')),
          h('label', null, t('corr.context'), h('textarea', { value: context, maxLength: 1000, className: 'nb-lookup__input',
            onChange: (e) => edit({ context: e.target.value }) })),
          button('authorize', () => run('correctionSuggest', { context, confirmed: true }), context.trim().split('\n').length !== 2)) : null,
        input('object', 120), input('constraint', 240), input('text', textLimit),
        tooLong && h('div', { role: 'alert' }, fill(t('corr.tooLong'), { n: textLimit })),
        h('div', { className: 'nb-quick__row' }, ['memory', 'rule', 'skill', 'test', 'lint'].map((solution) =>
          shortcutButton(t(`corr.${solution}`), () => edit({ draft: { ...draft, solution }, sameScope: false }),
            { key: solution, 'aria-pressed': draft.solution === solution }))),
        h('label', null, h('input', { type: 'checkbox', checked: !!panel.sameScope,
          onChange: (e) => edit({ sameScope: e.target.checked }) }), t('corr.same')),
        h('div', { className: 'nb-quick__row' }, button('accept', () => preview({ action: 'accept', id: candidate.id,
          object: draft.object, constraint: draft.constraint, text: draft.text, solution: draft.solution, sameScope: true }),
          !panel.sameScope || !draft.solution || tooLong || ![draft.object, draft.constraint, draft.text].every((v) => v?.trim())),
        button('ignore', () => preview({ action: 'ignore', id: candidate.id }))),
        value.candidates.length > 1 ? h('details', null, h('summary', null, t('corr.more')),
          value.candidates.filter((item) => item !== candidate).map((item) => shortcutButton(`${item.tool} · ${item.fingerprints.join(' / ')}`,
            () => edit({ selected: item.id, draft: {}, sameScope: false, context: '' }), { key: item.id }))) : null)
      function taskReview(rule, task) {
        const key = `${rule.id}-${task.taskId}`
        const check = checks[key] ?? { applicable: task.applicable, repeated: task.repeated, adopted: task.adopted }
        const choose = (field) => h('label', { key: field }, t(`corr.${field}`), h('select', {
          value: String(check[field]), onChange: (e) => edit({ checks: { ...checks,
            [key]: { ...check, [field]: e.target.value === 'null' ? null : e.target.value === 'true' } } }),
        }, [null, true, false].map((v) => h('option', { key: String(v), value: String(v) }, t(`corr.${v}`)))))
        return h('details', { key }, h('summary', null, formatters.time(task.startedAt), ' · ', task.taskId),
          h('div', null, ['matched', 'provided', 'adopted', 'accepted'].map((k) => h('div', { key: k },
            t(`corr.${k}`), ' · ', t(`corr.${task[k] ?? null}`)))),
          h('div', { className: 'nb-note' }, task.reason, task.fingerprintHit ? t('corr.hit') : '',
            task.suspectedMerge ? t('corr.merge') : '', task.suspectedMiss ? t('corr.miss') : ''),
          h('div', { className: 'nb-quick__row' }, ['applicable', 'repeated', 'adopted'].map(choose),
            button('check', () => preview({ action: 'check', id: rule.id, taskId: task.taskId, applicable: check.applicable,
              repeated: check.applicable ? check.repeated : null, adopted: check.applicable ? check.adopted : null }), check.applicable == null)))
      }
      return h(React.Fragment, null, value.warnings?.length ? t('quick.incomplete') : null,
        form || t('corr.empty'), value.rules.map((rule) => {
          const { tasks, summary } = rule.followup
          return h('details', { key: rule.id }, h('summary', null, rule.object, ' · ', t(`corr.${rule.solution}`)),
            h('p', null, rule.constraint, ' · ', rule.text), h('div', null, rule.knowledgeId ?? rule.next),
            h('div', null, fill(t('corr.summary'), summary)), tasks.map((task) => taskReview(rule, task)))
        }))
    }

    function Governance({ t, panel, controls }) {
      const { view, value, change, reason = '', revisionText } = panel
      const { run, show, edit } = controls
      const back = shortcutButton(t('gov.back'), () => show('knowledge'))
      const actions = (row) => h('div', null, t(`gov.${row.action}`), ' · ', row.ids.join(' + '))
      if (view === 'governConfirm') return h(React.Fragment, null, h('strong', { role: 'status' },
        value.proposalId || t('gov.saved')), actions(value), h('p', null, value.next ?? t('gov.refresh')), back)
      if (view === 'governPreview') return h(React.Fragment, null, actions(value.decision),
        h('p', null, value.decision.reason), value.decision.text && h('pre', { className: 'nb-code' }, value.decision.text),
        value.risk === 'high' && h('div', { role: 'alert' }, t('gov.high')),
        value.restored?.map((row) => h('div', { key: row.id }, row.id, h('pre', { className: 'nb-code' }, row.text))),
        h('div', { className: 'nb-note' }, value.next ?? t('gov.confirmNote')),
        h('div', { className: 'nb-quick__row' }, value.token && shortcutButton(t('gov.confirm'), () => run('governConfirm', { token: value.token })), back))
      const inspect = (ids) => run('governInspect', { ids })
      const prepare = (action, ids, text) => edit({ change: { action, ids }, revisionText: text, reason: '' })
      if (change) {
        const writing = ['revise', 'merge'].includes(change.action)
        const text = revisionText ?? ''
        return h(React.Fragment, null, actions(change),
          writing && h('label', null, t('gov.body'), h('textarea', { className: 'nb-lookup__input', rows: 6, value: text,
            onChange: (e) => edit({ revisionText: e.target.value }) })),
          h('label', null, t('gov.reason'), h('input', { className: 'nb-lookup__input', value: reason, maxLength: 300,
            onChange: (e) => edit({ reason: e.target.value }) })),
          h('div', { className: 'nb-quick__row' }, shortcutButton(t('gov.preview'), () => run('governPreview', {
            decision: { ...change, reason: reason.trim(), ...(writing ? { text } : {}) },
          }), { disabled: !reason.trim() || (writing && !text.trim()) }),
          shortcutButton(t('act.cancel'), () => edit({ change: null, reason: '', revisionText: null }))))
      }
      if (view === 'governInspect') {
        const { sources } = value
        const merge = sources.length === 2 && sources[0].id.split(':')[0] === sources[1].id.split(':')[0]
        return h(React.Fragment, null, h('div', { className: 'nb-note' }, t('gov.source')),
          sources.map(({ id, text }) => h('div', { key: id }, h('strong', null, id), h('pre', { className: 'nb-code' }, text),
            h('div', { className: 'nb-quick__row' }, ['revise', 'demote', 'pause', ...(id.startsWith('memory:') ? ['archive'] : [])].map((action) =>
              shortcutButton(t(`gov.${action}`), () => prepare(action, [id], text), { key: action }))))),
          h('div', { className: 'nb-quick__row' }, merge && shortcutButton(t('gov.merge'), () => prepare('merge', sources.map((s) => s.id), sources[0].text)), back))
      }
      const { items, policies, history } = value.governance
      const row = (item, index) => h('div', { key: index, className: 'nb-quick__line' },
        h('strong', null, t(`gov.${item.kind}`)), h('span', null, item.ids.join(' · ')),
        item.tool, item.sessions && fill(t('gov.sessions'), { n: item.sessions }),
        shortcutButton(t(`gov.${item.action}`), () => inspect(item.ids.slice(0, 2))))
      return h(React.Fragment, null,
        items.length ? row(items[0], 0) : null,
        items.length > 1 && h('details', null, h('summary', null, `${t('gov.more')} (${items.length - 1})`), items.slice(1).map(row)),
        policies.length + history.length > 0 && h('details', null, h('summary', null, t('gov.history')),
          [...policies, ...history].map(({ id, at, action, canRestore }, i) => h('div', { key: i, className: 'nb-quick__line' },
            formatters.time(at), ' · ', t(`gov.${action}`), ' · ', id,
            canRestore ? shortcutButton(t('gov.restore'), () => prepare('restore', [id])) :
              i < policies.length ? shortcutButton(t('gov.resume'), () => prepare('resume', [id])) : null))))
    }

    function KnowledgeImpact({ t, panel, controls }) {
      const { value, query = '', filter = 'all' } = panel
      const search = query.trim().toLowerCase()
      const items = value.versions.filter((v) => {
        if (filter === 'attention' && ['collect-more-data', 'keep-monitoring'].includes(v.action)) return false
        if (['skill', 'memory'].includes(filter) && !v.knowledgeId.startsWith(`${filter}:`)) return false
        return v.knowledgeId.toLowerCase().includes(search) || v.rows?.some((task) => task.taskId.includes(search))
      })
      return h(React.Fragment, null,
        h('div', { className: 'nb-note' }, t('impact.note')),
        value.governance && !query && filter === 'all' ? h(Governance, { t, panel, controls }) : null,
        value.incomplete ? h('div', { className: 'nb-approve__warnings' }, t('quick.incomplete')) : null,
        h('input', { type: 'search', className: 'nb-lookup__input', placeholder: t('impact.search'), 'aria-label': t('impact.search'),
          value: query, maxLength: 100, onChange: (event) => controls.edit({ query: event.target.value }) }),
        h('div', { className: 'nb-quick__row' }, ['all', 'skill', 'memory', 'attention'].map((key) =>
          shortcutButton(t(`${key === 'all' || key === 'attention' ? 'impact' : 'scope'}.${key}`),
            () => controls.edit({ filter: key }), { key, 'aria-pressed': filter === key }))),
        items.length ? h('ul', { className: 'nb-quick__list' }, items.map((item) => {
          const values = Object.fromEntries(Object.entries(item).map(([key, value]) => [key, formatters.count(value)]))
          values.acceptanceRatio = item.known > 0 ? `${values.accepted}/${values.known}` : '—'
          values.recurrenceRatio = item.followed > 0 ? `${values.recurring}/${values.followed}` : '—'
          const line = (name) => h('div', null, fill(t(`impact.${name}`), values))
          return h('li', { key: item.knowledgeId }, h('strong', null, item.knowledgeId), ' · ', t(`impact.${item.state}`),
            h('div', null, word(t, `impact.${item.action}`, '—')), line('metrics'), line('tasks'),
            h('details', null, h('summary', null, t('impact.detail')),
              value.governance && item.state !== 'unverified' ? shortcutButton(t('gov.inspect'), () => controls.run('governInspect', { ids: [item.knowledgeId] })) : null,
              line('attribution'), line('signals'), line('cost'),
              item.basis && item.currency && item.amount != null ? h('div', null, t(`impact.${item.basis}`), ' · ', item.currency, ' ', item.amount) : null,
              item.rows?.length ? h(React.Fragment, null, h('strong', null, fill(t('impact.related'), { n: item.rows.length })),
                item.rows.map((task) => h('div', { key: task.taskId }, h(TaskInfo, { t, task }),
                  t(`task.${task.accepted == null ? 'pending' : task.accepted ? 'accepted' : 'rejected'}`)))) : t('impact.missing')))
        })) : t('impact.empty'))
    }

    function eventText(t, entry) {
      const result = entry.kind === 'reflection' ? word(t, `reflection.${entry.outcome}`, '—') : entry.count
      return [formatters.time(entry.at), word(t, `event.${entry.kind}`, entry.kind), result].filter((v) => v != null).join(' · ')
    }

    function ReflectionUsage({ t, usage }) {
      if (!usage) return null
      const cost = usage.costs.map(({ currency, amount }) => `${currency} ${amount}`).join(' · ') || '—'
      return h('div', { className: 'nb-note' }, fill(t('reflection.today'), {
        basis: usage.basis ? t(`impact.${usage.basis}`) : '—',
        attempts: formatters.count(usage.attempts), tokens: formatters.count(usage.tokens), cost,
      }), usage.unknownTokens || usage.unpriced ? h('div', null, fill(t('reflection.unknown'), {
        unknown: formatters.count(usage.unknownTokens), unpriced: formatters.count(usage.unpriced),
      })) : null, usage.incomplete ? h('div', null, t('quick.incomplete')) : null)
    }

    function ShortcutPanel({ state, controls, t, scopeLabel, history }) {
      const { shortcut: panel, meta, today, report } = state
      if (!panel) return null
      const { assistant } = meta
      const { view, value, busy } = panel
      const { show, run, edit, close } = controls
      const modePanel = ['mode', 'confirm'].includes(view)
      const handoff = h('div', { className: 'nb-note' }, t('mode.unavailable'),
        h('code', { className: 'nb-code' }, `nebis reflect --scope ${assistant.scope}`),
        assistant.scope === 'project' ? fill(t('next.inProject'), { label: report?.project?.label || t('next.projectDir') }) : null)
      const warnings = (lines) => lines?.length ? h('div', { className: 'nb-approve__warnings' },
        lines.map((line, i) => h('div', { key: i }, line))) : null
      // 插件和 CLI 混装时按旧能力静默降级，容易被误读成“没有数据”，因此直接点名两版。
      const versionNote = (value) => value?.versionMismatch
        ? h('div', { className: 'nb-approve__warnings' },
          fill(t('quick.versionMismatch'), { plugin: value.pluginVersion, cli: value.kernelVersion }))
        : null
      const link = (key) => shortcutButton(t(`quick.${key}`), () => show(key), { disabled: !!busy })
      const title = modePanel ? t('mode.title') : t(`quick.${view === 'rollback' ? 'undo' : view === 'apply' ? 'preview' : view}`)
      let content = null
      if (modePanel) {
        content = h(React.Fragment, null, h(ModeSettings, { assistant, panel, controls, t, scopeLabel, handoff }),
          h(ReflectionUsage, { t, usage: today?.value?.reflectionUsage }),
          !assistant.error ? h('div', null, link('history')) : null)
      } else if (['pending', 'receiptReview', 'feedbackPreview', 'feedbackConfirm'].includes(view) && value) {
        content = h(TaskReview, { t, panel, controls, scopeLabel })
      } else if (view === 'knowledge' && value) {
        content = h(KnowledgeImpact, { t, panel, controls })
      } else if (view === 'more') {
        content = h(React.Fragment, null,
          h('div', { className: 'nb-quick__row' },
            shortcutButton(t('quick.reflect'), () => show('reflect'), {
              disabled: assistant.phase !== 'idle' || (assistant.available && assistant.used >= assistant.dailyLimit),
              'aria-describedby': 'nb-model-note',
            }),
            link('preview')),
          h('div', { className: 'nb-note', id: 'nb-model-note' }, t('quick.model')),
          warnings(today?.value?.warnings))
      } else if (view === 'search') {
        const query = panel.query ?? ''
        const search = () => query.trim() && run('search', { query: query.trim() })
        content = h(React.Fragment, null,
          h('div', { className: 'nb-lookup', role: 'search' },
            h('input', { className: 'nb-lookup__input', type: 'search', placeholder: t('quick.query'), 'aria-label': t('quick.query'),
              maxLength: 1000, value: query, disabled: busy, onChange: (event) => edit({ query: event.target.value, value: null, expired: false }),
              onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent?.isComposing) search() } }),
            shortcutButton(t('quick.submit'), search, { className: 'nb-btn nb-btn--solid nb-btn--primary', disabled: !!busy || !query.trim() })),
          panel.expired ? h('div', { className: 'nb-note', role: 'status' }, t('quick.searchExpired')) : null,
          value ? h('div', { 'aria-live': 'polite' }, warnings(value.warnings),
            value.hits?.length ? h('ul', { className: 'nb-quick__list' }, value.hits.map((hit, index) =>
              h('li', { key: index }, h('strong', null, hit.text || hit.name),
                h('div', { className: 'nb-note' }, word(t, `scope.${hit.kind}`, hit.kind), ' · ', word(t, `scope.${hit.scope}`, hit.scope), hit.text ? ` · ${hit.name}` : '')))) : t('quick.none')) : null)
      } else if (view === 'doctor') {
        content = h(React.Fragment, null,
          h(ReceiptHistory, { receipt: meta.receipt, t }),
          value ? h('div', { role: 'status' },
            h('strong', null, word(t, `diagnosis.${value.verdict}`, value.verdict)),
            value.status !== value.verdict ? h('div', { className: 'nb-note' }, t('diagnosis.installation'), ' · ',
              word(t, `diagnosis.${value.status}`, value.status)) : null,
            h('div', { className: 'nb-note' }, fill(t('quick.health'), {
              recorded: formatters.count(value.recorded), last: formatters.time(value.lastSeen), version: value.version ?? '—',
            })),
            value.warnings?.length ? h('details', null, h('summary', null, t('diagnosis.details')), warnings(value.warnings)) : null,
            versionNote(value)) : null,
          assistant.mode === 'paused' || assistant.error ? h(React.Fragment, null,
            h('div', null, t('mode.recover')),
            h('div', { className: 'nb-quick__row' }, shortcutButton(t('mode.title'), () => show('mode')), link('history'),
              assistant.needsExport ? link('preview') : null)) : null)
      } else if (view === 'history') {
        content = h(React.Fragment, null, h(ReflectionUsage, { t, usage: today?.value?.reflectionUsage }),
          history.length ? h('ol', { className: 'nb-quick__list' }, history.map((entry, index) =>
          h('li', { key: index },
            h('div', { className: 'nb-quick__line' }, eventText(t, entry), entry.id ? h('code', null, entry.id) : null,
              entry.kind === 'merged' && entry.id && entry.canRollback === true
                ? shortcutButton(t('quick.undo'), () => show('undo', { id: entry.id }),
                    { className: 'nb-btn nb-btn--danger', autoFocus: entry.id === panel.focusId }) : null),
            entry.kind === 'reflection' ? h('div', null, word(t, `mode.${entry.mode}`, '—'), ' · ',
              word(t, `reflection.${entry.trigger}`, '—'), h('div', { className: 'nb-note' }, fill(t('reflection.detail'), {
                tokens: formatters.count(entry.tokens), duration: formatters.count(entry.durationMs), count: formatters.count(entry.count),
              }))) : null,
            entry.claim ? h('div', null, entry.claim) : null, entry.reason ? h('div', { className: 'nb-note' }, entry.reason) : null))) : t('quick.empty'))
      } else if (view === 'undo') {
        const match = history.find((entry) => entry.id === panel.id && entry.kind === 'merged' && entry.canRollback === true)
        const reason = (panel.reason ?? '').trim()
        content = !match ? t('quick.stale') : h(React.Fragment, null,
          h('strong', null, match.claim, ' · ', match.id),
          h('label', { htmlFor: 'nb-undo-reason' }, t('quick.reason')),
          h('input', { id: 'nb-undo-reason', className: 'nb-lookup__input', value: panel.reason ?? '', maxLength: MAX_REASON,
            disabled: busy, onChange: (event) => edit({ reason: event.target.value }) }),
          h('div', { className: 'nb-quick__row' },
            shortcutButton(t('quick.confirm'), () => reason && run('rollback', { id: panel.id, reason }),
              { className: 'nb-btn nb-btn--solid nb-btn--danger', disabled: !!busy || !reason }),
            shortcutButton(t('act.cancel'), close, { disabled: busy })))
      } else if (view === 'rollback') {
        content = h('div', { className: 'nb-quick__row' },
          h('div', { className: 'nb-quick__line', role: 'status' }, h('span', null, t('quick.undone')), h('code', null, value.id)),
          link('preview'))
      } else if (view === 'reflect' && !assistant.available) {
        content = handoff
      } else if (['governInspect', 'governPreview', 'governConfirm'].includes(view) && value) {
        content = h(Governance, { t, panel, controls })
      } else if (['corrections', 'correctionPreview', 'correctionConfirm'].includes(view) && value) {
        content = h(CorrectionReview, { t, panel, controls, assistant })
      } else if (view === 'preview' && value) {
        content = h(ExportPreview, { t, value, controls, scopeLabel })
      } else if (view === 'apply') {
        content = h('div', { role: 'status' }, fill(t('quick.applied'), { n: value.applied }))
      }
      const error = panel.errorKey ? t(panel.errorKey) : panel.error
      const inline = ['search', 'knowledge', 'history', 'governInspect', 'governPreview', 'governConfirm', 'corrections', 'correctionPreview', 'correctionConfirm'].includes(view)
      if (view === 'source') return null
      return h(inline ? 'div' : Drawer, inline
        ? { key: view, className: `nb-tool nb-tool--${view}`, id: 'nb-shortcut' }
        : { key: view, id: 'nb-shortcut', className: 'nb-quick__panel nb-approve', onClose: close },
        !inline ? h('div', { className: 'nb-summary__line' }, h('strong', null, title), shortcutButton(t('chain.close'), close, { disabled: panel.writing })) : null,
        content,
        busy ? h('div', { role: 'status' }, t('act.busy')) : null,
        error ? h('div', { className: 'nb-approve__error', role: 'alert' }, error,
          ['doctor', 'preview', 'knowledge', 'pending'].includes(view) ? shortcutButton(t('act.retry'), () => show(view)) : null,
          view.startsWith('govern') ? shortcutButton(t('gov.back'), () => show('knowledge')) : null,
          ['correctionPreview', 'correctionConfirm'].includes(view) ? shortcutButton(t('corr.back'), () => show('corrections')) : null,
          ['receiptReview', 'feedbackPreview', 'feedbackConfirm'].includes(view) ? shortcutButton(t('task.back'), () => show('pending')) : null,
          view === 'reflect' ? link('doctor') : null) : null,
      )
    }

    const glyphs = {
      inbox: 'M3 13l3-8h12l3 8v6H3zM3 13h5l2 3h4l2-3h5',
      knowledge: 'M12 6c-3-2-6-2-10-1v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1v14',
      activity: 'M2 12h5l3-8 4 16 3-8h5',
      assets: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
      review: 'M6 3h12v18H6zM9 8h6m-6 4h3m-3 4 2 2 4-4',
      pending: 'M9 6h12M9 12h12M9 18h12M3 6l1 1 2-3M3 12l1 1 2-3M3 18l1 1 2-3',
      preview: 'M12 16V3M7 8l5-5 5 5M4 14v6h16v-6',
      reflect: 'M12 3c-8 0-9 9-5 12l2 2h6l2-2c4-3 3-12-5-12zM10 21h4M12 17v-6',
      progress: 'M21 12a9 9 0 1 1-9-9',
      issue: 'M12 3 2 20h20zM12 9v4m0 3v.2',
      resume: 'M8 6v12m8-12v12',
      idle: 'M4 12l5 5L20 6',
    }

    function Glyph({ name, size = 17 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: glyphs[name] }))
    }

    function Navigation({ state, t, controls }) {
      const { page, action, shortcut } = state
      return h('nav', { className: 'nb-nav', 'aria-label': t('nav.label') },
        ['assets', 'inbox', 'knowledge', 'activity'].map((key) => h('button', {
          type: 'button', className: 'nb-btn', key, id: `nb-nav-${key}`, 'aria-current': page === key ? 'page' : undefined,
          disabled: !!(shortcut?.writing || action?.busy), onClick: () => controls.navigate(key),
        }, t(`nav.${key}`), h(Glyph, { name: key }))),
      )
    }

    function reviewHistory(assistant) {
      const history = assistant.history ?? []
      const visible = new Set(history.filter((row) => row.kind === 'merged').map((row) => row.id))
      return [...history, ...(assistant.reversible ?? []).filter((row) => !visible.has(row.id))]
    }

    function Workspace({ state, t, controls, scopeLabel }) {
      const { page, knowledgeView, shortcut } = state
      const history = reviewHistory(state.meta.assistant)
      const info = page === 'activity' ? 'home.activityNote'
        : knowledgeView === 'source' ? 'home.originNote' : knowledgeView === 'search' ? 'home.findNote' : null
      return h('div', { className: 'nb-workspace' },
        h('div', { className: 'nb-summary__line' },
          h('h2', { className: 'nb-summary__title' }, t(page === 'activity' ? 'quick.history' : 'nav.knowledge')),
          h('span', { className: 'nb-note' }, scopeLabel)),
        page === 'knowledge' ? h('div', { className: 'nb-segments', role: 'group', 'aria-label': t('nav.browse') },
          ['search', 'knowledge', 'corrections', 'source'].map((key) => shortcutButton(t(key === 'source' ? 'chain.title' : `quick.${key}`),
            () => controls.navigate('knowledge', key), { key, 'aria-pressed': knowledgeView === key })),
          knowledgeView === 'knowledge' && shortcut?.view === 'knowledge' && shortcut.value ? shortcutButton(t('home.refresh'), () => controls.run('knowledge'),
            { className: 'nb-btn nb-refresh', disabled: !!shortcut.busy }) : null,
        ) : null,
        info ? h('div', { className: 'nb-note' }, t(info)) : null,
        h(ShortcutPanel, { state, controls, t, scopeLabel, history }),
      )
    }

    function Shortcuts({ state, t, controls, scopeLabel, onReview, onReset, onRetry }) {
      const { assistant } = state.meta
      const { mode, phase, used, dailyLimit, failures, failureLimit } = assistant
      const history = reviewHistory(assistant)
      const { today, report, shortcut } = state
      const day = today?.value
      const batch = report?.reflection?.batch
      const hasBatch = !!(batch || day?.batch || day?.due)
      const capped = used >= dailyLimit
      const pending = report?.gate?.pending ?? {}
      const total = num(pending.total)
      const rows = Array.isArray(pending.rows) ? pending.rows.filter((row) => rowShown(row, state.filter)) : []
      const first = rows.find((row) => !row.veto) ?? rows[0]
      const taskCount = Number.isInteger(day?.pending) && day.pending >= 0 ? day.pending : null
      const prompt = day?.reminder !== null && !(day?.scope === 'user' && state.meta.receipt?.id)
      const busy = Boolean(shortcut?.writing || state.action?.busy)
      const running = phase && phase !== 'idle'
      const issue = assistant.handoff || assistant.error || (mode !== 'manual' && !assistant.available)
      const empty = report?.coverage?.queue?.complete === null && !report?.history?.days && !report?.capture?.records && !report?.gate?.filed
      const next = running ? 'progress' : issue ? 'issue' : mode === 'paused' ? 'resume'
        : assistant.needsExport ? 'preview' : total > 0 && pending.rows?.length ? 'review' : taskCount && prompt ? 'pending'
          : !capped && (hasBatch || day?.learnable > 0) ? 'reflect' : 'idle'
      const trigger = (view, label, main = false) => shortcutButton(label, controls.toggle(view), {
        className: main ? 'nb-btn nb-main-action' : 'nb-btn', disabled: busy,
        'aria-expanded': shortcut?.view === view, 'aria-controls': shortcut?.view === view ? 'nb-shortcut' : undefined,
        'aria-describedby': view === 'reflect' ? 'nb-reflect-note' : undefined,
      })
      const count = formatters.count
      const taskLabel = fill(t('home.tasks'), { n: count(taskCount) })
      const proposalLabel = total === 1 ? t('summary.single') : fill(t('summary.pending'), { n: count(total) })
      const batchLabel = batch?.records != null ? fill(t('quick.batch'), { n: count(batch.records) }) : t('home.reflect')
      const facts = [
        pending.wouldPass > 0 && fill(t('home.count'), { n: pending.wouldPass }),
        pending.refused > 0 && fill(t('home.blockCount'), { n: pending.refused }),
        pending.oldestDays > 0 && fill(t('summary.oldest'), { d: pending.oldestDays, unit: t(pending.oldestDays === 1 ? 'unit.day' : 'unit.days') }),
      ].filter(Boolean)
      let title, description, button
      switch (next) {
        case 'progress':
          title = word(t, `phase.${phase}`, t('act.busy'))
          description = batch?.records ? batchLabel : scopeLabel
          button = mode === 'auto' && shortcut?.view !== 'mode' ? shortcutButton(t('mode.pause'), controls.pause, { className: 'nb-btn nb-main-action', disabled: busy }) : null
          break
        case 'issue':
          title = t('home.problem')
          description = assistant.handoff ? t(assistant.handoff === 'environment' ? 'mode.environment' : 'mode.handoff') : assistant.error || t('home.unavailable')
          button = trigger('mode', t('mode.issue'), true)
          break
        case 'resume':
          title = t('home.pause')
          description = t('home.pauseNote')
          button = trigger('confirm', t('mode.resume'), true)
          break
        case 'preview':
          title = t('home.export')
          description = t('home.exportNote')
          button = trigger('preview', t('quick.preview'), true)
          break
        case 'review':
          title = proposalLabel
          description = first ? facts.join(' · ') || scopeLabel : t('home.noMatch')
          button = first ? shortcutButton(t(first.veto ? 'act.reasonReview' : 'quick.review'), (event) => onReview(first, event?.currentTarget),
            { className: 'nb-btn nb-main-action', disabled: busy })
            : shortcutButton(t('home.reset'), onReset, { className: 'nb-btn nb-main-action', disabled: busy })
          break
        case 'pending':
          title = taskLabel
          description = t('home.reviewTasks')
          button = trigger('pending', t('quick.pending'), true)
          break
        case 'reflect':
          title = batchLabel
          description = assistant.available ? t('quick.model') : t('home.unavailable')
          button = trigger('reflect', t('quick.reflect'), true)
          break
        default:
          if (today?.error || today?.errorKey || total > 0 || day?.degraded) title = t('home.unknown')
          else if (!today || today.loading) title = t('home.loading')
          else if (taskCount === null) title = t('home.unknown')
          else if (capped && (hasBatch || day?.learnable > 0)) title = t('home.limit')
          else title = taskCount ? t('quick.today') : t(empty ? 'home.empty' : 'home.clear')
          description = empty ? t('home.emptyNote') : history.length ? eventText(t, history[0]) : t('home.noAction')
          button = empty ? trigger('doctor', t('quick.doctor'), true)
            : shortcutButton(t('home.openActivity'), () => controls.navigate('activity'), { className: 'nb-btn nb-main-action', disabled: busy })
      }
      if (!report) return h('div', { className: 'nb-quick' },
        h('div', { className: 'nb-tools' }, trigger('pending', t('quick.pending')), trigger('more', t('quick.more'))),
        h(ShortcutPanel, { state, controls, t, scopeLabel, history }))
      const details = [
        day?.tasks != null && fill(t('quick.tasks'), { n: day.tasks }),
        hasBatch && next !== 'reflect' && next !== 'progress' && batchLabel,
        !hasBatch && day?.counter != null && day.threshold != null && fill(t('quick.progress'), { n: day.counter, limit: day.threshold }),
        !hasBatch && day?.learnable > 0 && fill(t('quick.learnable'), { n: day.learnable }),
        day?.degraded && t('quick.degraded'),
      ].filter(Boolean)
      return h('div', { className: 'nb-quick' },
        h('div', { className: `nb-spot nb-spot--${next}` },
          h('span', { className: 'nb-spot__icon', 'aria-hidden': 'true' }, h(Glyph, { name: next, size: 23 })),
          h('div', { className: 'nb-spot__body' },
            h('h2', { className: 'nb-summary__title', role: running ? 'status' : undefined }, title),
            h('div', { className: 'nb-spot__note', id: next === 'reflect' ? 'nb-reflect-note' : undefined, role: issue ? 'alert' : undefined }, description)),
          button),
        !shortcut && prompt && day?.reminder && !busy ? h(TaskReview, { t, controls, scopeLabel,
          panel: { view: 'pending', value: { taskProject: day.taskProject, tasks: [day.reminder] } } }) : null,
        h('div', { className: 'nb-tools' },
          day?.corrections > 0 ? shortcutButton(`${t('quick.corrections')} · ${day.corrections}`,
            () => controls.navigate('knowledge', 'corrections'), { disabled: busy }) : null,
          next !== 'pending' ? trigger('pending', taskCount ? taskLabel : t('quick.pending')) : null,
          trigger('more', t('quick.more')),
          details.length ? h('span', { className: 'nb-context' }, details.join(' · ')) : null),
        mode !== 'manual' || capped ? h('div', { className: 'nb-quick__line' },
          fill(t('mode.usage'), { used, limit: dailyLimit, failures, max: failureLimit }), capped ? t('mode.limit') : null) : null,
        today?.error || today?.errorKey ? h('div', { role: 'alert' }, today.error || t(today.errorKey), shortcutButton(t('act.retry'), onRetry)) : null,
        shortcut?.view === 'more' && details.length ? h('div', { className: 'nb-context nb-context--compact' }, details.join(' · ')) : null,
        h(ShortcutPanel, { state, controls, t, scopeLabel, history }),
        total > 0 && next !== 'review' ? h('h2', { className: 'nb-section__title' }, fill(t('home.waiting'), { n: count(total) })) : null,
        pending.outsideWindow > 0 ? h('div', { className: 'nb-note' }, fill(t('flow.outside'), { n: count(pending.outsideWindow) })) : null,
      )
    }

    function Panel(props) {
      const { t, store, localeOf } = props
      const state = React.useSyncExternalStore(store.subscribe, store.get, store.get)

      React.useEffect(() => {
        let stopped = false
        let timer = null
        let lastRevision = null
        let lastLocale = null
        // Backoff on a bad answer: a broken install must not become a page that
        // retries five times a second forever.
        let failures = 0
        let ticks = 0
        // Answers in a language nobody asked for. One is a race (a document for
        // the previous language was still being read); three in a row is a
        // kernel that is not doing what it was asked.
        let mismatches = 0
        // Whether the last report read failed. A banner that a healthy *revision*
        // poll clears would leave a page showing old numbers with nothing to
        // say so, so the banner stays until a report is actually read.
        let reportFailed = false
        let poll = 0
        const clearReceipt = () => {
          const { meta } = store.get()
          if (meta?.receipt) store.set({ meta: { ...meta, receipt: null } })
        }

        const schedule = (ms) => {
          if (stopped) return
          if (timer !== null) clearTimeout(timer)
          timer = setTimeout(tick, ms)
        }

        const tick = async () => {
          if (stopped) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            schedule(POLL_ERROR_MS)
            return
          }
          const current = store.get()
          const requestId = ++poll
          try {
            const revision = await request(REVISION_ROUTE)
            if (stopped || poll !== requestId) return
            if (!revision.ok) {
              clearReceipt()
              failures += 1
              store.set({ phase: current.report === null ? 'error' : 'ready', ...failure(revision, 'error.noRevision') })
              schedule(POLL_ERROR_MS)
              return
            }
            const meta = revision.value ?? {}
            // A poll that says nothing new must not re-render the page: the
            // whole tree would be rebuilt every 1.5 s for an integer that did
            // not move.
            const previous = store.get().meta
            // 操作回包可能比已发出的轮询更新，不能用旧快照覆盖刚确认的模式。
            if (meta.assistant && previous?.assistant && current.meta?.assistant !== previous.assistant &&
                meta.root === previous.root && meta.assistant.scope === previous.assistant.scope &&
                meta.assistant.version <= previous.assistant.version) meta.assistant = previous.assistant
            if (!sameMeta(meta, previous)) {
              // The first metadata answer is not a scope change: the reader may
              // already have navigated while it was loading. Reset only when a
              // store this page was showing has actually been replaced.
              const changed = previous != null && (meta.root !== previous.root || meta.assistant?.scope !== previous?.assistant?.scope)
              store.set({ meta, ...(changed ? {
                today: null, shortcut: null, page: 'assets', knowledgeView: 'search', savedPanels: {},
                assets: null, assetsAttemptKey: null, assetsLoadingKey: null, assetsError: null, assetsErrorKey: null,
                assetTab: 'assets', assetCat: 'all', assetKind: 'all', assetQuery: '', assetOpen: {}, assetDeferred: {},
                assetEdits: {}, assetCapture: null, assetDigest: false, assetToast: null, assetBusy: false,
              } : {}) })
            }
            const now = store.get()
            // Three reasons to refetch: the store moved, the page is cold, or
            // there is no watcher to move the revision at all — the third is
            // what stops a store that cannot be watched from freezing the page
            // forever. A report that failed needs no clause of its own: it is
            // deliberately not recorded as the revision it describes, so the
            // next tick still sees a gap.
            const periodic = meta.watching === false && ticks % 4 === 0
            ticks += 1
            // The language is part of the answer: the sentences in the document
            // are written in the reader's language, so a report fetched for one
            // language cannot answer a question asked in another.
            const locale = localeOf()
            const due =
              meta.revision !== lastRevision || now.report === null || periodic || locale !== lastLocale
            if (due) {
              const report = await request(REPORT_ROUTE, locale === null ? {} : { locale })
              if (stopped || poll !== requestId) return
              if (report.ok && wrongLanguage(report.value, locale)) {
                // Not shown, and not recorded as the current answer, so the
                // next tick asks again rather than settling for a document
                // written for somebody else.
                mismatches += 1
                if (mismatches >= 3) {
                  failures += 1
                  store.set({ phase: now.report === null ? 'error' : 'ready', error: null, errorKey: 'error.language' })
                }
              } else if (report.ok) {
                mismatches = 0
                reportFailed = false
                // The revision the answer *describes*, not the one asked at: a
                // throttled answer describes an older revision, and recording the
                // request's revision would stop the next poll noticing the gap.
                lastRevision = typeof report.revision === 'number' ? report.revision : meta.revision
                lastLocale = locale
                // A filter whose proposals are gone is turned off rather than left
                // to greet the next ones with "nothing matches": the reader set it
                // for a list that no longer exists.
                const before = store.get()
                const fresh = report.value?.gate?.pending?.rows ?? []
                const stale =
                  before.filter !== 'all' &&
                  !fresh.some((row) => rowShown(row, before.filter) || row?.id === before.action?.id || row?.id === before.traceFor)
                store.set({ phase: 'ready', report: report.value, error: null, errorKey: null, ...(stale ? { filter: 'all' } : {}) })
                failures = 0
                // A panel whose proposal has left the table is not taken away
                // from the reader: its document is read again, because what
                // became of the proposal is the answer they now need.
                const open = store.get().action
                if (open !== null && open.kind === 'approve' && !open.busy && !open.loading && open.checked !== true) {
                  const stillWaiting = (report.value?.gate?.pending?.rows ?? []).some((row) => row?.id === open.id)
                  if (!stillWaiting) {
                    store.set({ action: { ...open, loading: true } })
                    void readSummary(store, localeOf, open.id, { recheck: true })
                  }
                }
              } else {
                // A kernel refusal ("no store yet") is a state to render, not a
                // blank page: keep any report already on screen and show why. The
                // revision is deliberately *not* recorded, so the next tick retries
                // — one bad minute used to freeze the page until the store changed.
                failures += 1
                reportFailed = true
                store.set({ phase: now.report === null ? 'error' : 'ready', ...failure(report, 'error.reportFailed') })
              }
            } else if (!reportFailed && (now.error !== null || now.errorKey !== null || now.phase !== 'ready')) {
              // A healthy poll clears a banner left by an earlier failure — a
              // revision route that answered again, or a store that appeared.
              // It does not clear the banner of a report that is still the old
              // one: that would be a page showing stale numbers as current.
              store.set({ phase: now.report === null ? 'loading' : 'ready', error: null, errorKey: null })
            }
            // The asset library follows the same revision the report does. The
            // helper's attempt key keeps a failed read to one spawn per revision.
            if (!stopped) void readAssets(store, localeOf, lastRevision ?? meta.revision)
            if (!stopped && meta.assistant && (due || now.today?.date !== new Date().toDateString() || meta.due !== previous?.due)) {
              void readToday(store, localeOf, lastRevision ?? meta.revision)
            }
            schedule(failures > 0 ? POLL_ERROR_MS : POLL_MS)
          } catch (err) {
            if (stopped || poll !== requestId) return
            clearReceipt()
            failures += 1
            store.set({ phase: current.report === null ? 'error' : 'ready', error: String((err && err.message) || err), errorKey: null })
            schedule(POLL_ERROR_MS)
          }
        }

        // Coming back to the tab is a reason to ask now, not to wait out the timer:
        // the page may have been hidden for hours.
        const onVisibility = () => {
          if (stopped) return
          if (typeof document === 'undefined' || document.visibilityState !== 'visible') return
          if (timer !== null) clearTimeout(timer)
          clearReceipt()
          tick()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)

        tick()
        return () => {
          stopped = true
          if (timer !== null) clearTimeout(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [store])

      /** Hand keyboard focus back to the control that opened a panel of this kind. */
      const restoreFocus = (kind) => {
        const usable = (node) => node !== null && node !== undefined && node.isConnected !== false && typeof node.focus === 'function'
        const node = store.opener(kind)
        if (usable(node)) {
          node.focus()
          return
        }
        // A chain opened from inside a summary, whose own control is gone with
        // the document it was in, returns to the control that opened the summary.
        if (kind === 'chain') {
          const under = store.opener('action')
          if (usable(under)) under.focus()
        }
      }

      /** Read the document a human approves, or what became of its proposal. */
      const read = (id, options) => readSummary(store, localeOf, id, options)

      /** Start an action on one proposal, or close the one already open. */
      const openAction = (kind, id, opener) => {
        const current = store.get()
        // The same control again closes what it opened. A *different* control
        // on the same row switches the panel, because closing it would throw
        // away a document the reader is in the middle of.
        if (current.action !== null && current.action.id === id && current.action.kind === kind) {
          closeAction()
          return
        }
        store.rememberOpener('action', opener)
        store.set({
          action: {
            kind,
            id,
            summary: null,
            loading: kind === 'approve',
            // A write already in flight for this proposal is still in flight: the
            // kernel has not answered yet, and switching panels must not make a
            // second write look possible.
            busy: current.action !== null && current.action.id === id && current.action.busy === true,
            error: null,
            errorKey: null,
            // A reason already written for this proposal comes back with it.
            reason: (current.reasons ?? {})[id] ?? '',
          },
          trace: null,
          traceError: null,
          traceErrorKey: null,
          tracing: false,
          traceFor: null,
        })
        if (kind === 'approve') void read(id)
      }

      const retryAction = () => {
        const action = store.get().action
        if (action === null || action.kind !== 'approve') return
        store.set({ action: { ...action, loading: true, error: null, errorKey: null } })
        void read(action.id)
      }

      const closeAction = () => {
        if (store.get().action === null) return
        store.set({ action: null })
        restoreFocus('action')
      }

      /** Apply or refuse, with whatever the human confirmed. */
      const runAction = async () => {
        const action = store.get().action
        if (action === null || action.busy) return
        // A refusal without a reason would be stored as the word `manual`.
        if (action.kind === 'reject' && action.reason.trim() === '') return
        store.set({ action: { ...action, busy: true, error: null, errorKey: null } })
        // What goes on the wire is a verb, an id and a language; a refusal adds
        // the human's sentence and nothing else. In particular there is no way
        // to ask the kernel to skip its own gate.
        const body = { action: action.kind === 'approve' ? 'accept' : 'reject', id: action.id }
        if (action.kind === 'reject') body.reason = action.reason
        if (localeOf() !== null) body.locale = localeOf()
        try {
          const answer = await request(ACTION_ROUTE, body)
          const current = store.get().action
          const stillOpen = current !== null && current.id === action.id
          if (answer.ok) {
            // The kernel did it. The panel closes, and the outcome moves to a
            // place that outlives the row: the proposal leaves the table on the
            // next report, and whatever the kernel warned about has to stay
            // readable after it does. That is true even if the panel was closed
            // while the kernel was working — a merge that happened is not
            // undone by the reader looking away, and its warning is not dropped.
            const value = answer.value ?? {}
            const warned = [value.rollbackWarning, value.shadowWarning].some(
              (warning) => typeof warning === 'string' && warning !== '',
            )
            // The next stop is the next row the reader can actually see: under a
            // filter, a neighbour that is hidden is no neighbour.
            const state = store.get()
            const rows = (state.report?.gate?.pending?.rows ?? []).filter((row) => rowShown(row, state.filter) || row?.id === action.id)
            const at = rows.findIndex((row) => row?.id === action.id)
            const next = at < 0 ? null : rows[at + 1] ?? rows[at - 1] ?? null
            // A result that has to be read — a warning, or nothing left to
            // act on — takes focus. A plain one leaves the reader where
            // they were, on the next row.
            const outcome = { kind: action.kind, id: action.id, value, reason: action.reason, focus: warned || next === null }
            store.set({
              action: stillOpen ? null : current,
              outcomes: [outcome, ...(store.get().outcomes ?? [])].slice(0, MAX_OUTCOMES),
            }, { knowledgeChanged: action.kind === 'approve' })
            if (!outcome.focus) {
              const node = ownElement(`nb-review-${slugOf(next.id)}`)
              if (node !== null && typeof node.focus === 'function') node.focus()
            }
            return
          }
          // The reader closed the panel, or switched it to the other verb on the
          // same proposal, while the kernel was deciding. A write that did not
          // happen is still something they asked for, so its refusal is kept with
          // the outcomes rather than dropped because nobody was looking.
          if (!stillOpen || current.kind !== action.kind) {
            const sentence = typeof answer.error === 'string' ? answer.error : t(typeof answer.errorKey === 'string' ? answer.errorKey : 'act.refused')
            const failed = { kind: action.kind, id: action.id, value: {}, reason: action.reason, failed: true, error: sentence, focus: true }
            store.set({
              action: stillOpen ? { ...current, busy: false } : current,
              outcomes: [failed, ...(store.get().outcomes ?? [])].slice(0, MAX_OUTCOMES),
            })
            return
          }
          // A refusal from the kernel is an answer, not a failure of the page:
          // the sentence it refused with is what the reader needs.
          store.set({ action: { ...current, busy: false, ...failure(answer, 'act.refused') } })
        } catch (err) {
          const current = store.get().action
          const message = String((err && err.message) || err)
          if (current === null || current.id !== action.id || current.kind !== action.kind) {
            const failed = { kind: action.kind, id: action.id, value: {}, reason: action.reason, failed: true, error: message, focus: true }
            store.set({
              action: current === null ? null : { ...current, busy: false },
              outcomes: [failed, ...(store.get().outcomes ?? [])].slice(0, MAX_OUTCOMES),
            })
            return
          }
          store.set({ action: { ...current, busy: false, error: message, errorKey: null } })
        }
      }

      /**
       * Ask the kernel why one proposal is not moving, or stop asking.
       *
       * One at a time: the answer belongs to one proposal, and a second question
       * while the first is still being read would replace it without the reader
       * asking for that.
       */
      const openWhy = () => {
        const action = store.get().action
        if (action === null) return
        const current = store.get().why
        if (current !== null && current.id === action.id) {
          store.set({ why: null })
          return
        }
        store.set({ why: { id: action.id, loading: true, value: null, error: null } })
        void (async () => {
          try {
            const body = localeOf() === null ? { id: action.id } : { id: action.id, locale: localeOf() }
            const answer = await request(EXPLAIN_ROUTE, body)
            const open = store.get().why
            if (open === null || open.id !== action.id) return
            if (answer.ok) {
              store.set({ why: { id: action.id, loading: false, value: answer.value, error: null } })
            } else {
              const sentence =
                typeof answer.error === 'string'
                  ? answer.error
                  : t(typeof answer.errorKey === 'string' ? answer.errorKey : 'act.refused')
              store.set({ why: { id: action.id, loading: false, value: null, error: sentence } })
            }
          } catch (err) {
            const open = store.get().why
            if (open === null || open.id !== action.id) return
            store.set({ why: { id: action.id, loading: false, value: null, error: String((err && err.message) || err) } })
          }
        })()
      }

      /** Read the team account, or read it again. */
      const loadTeam = () => {
        store.set({ team: { loading: true, value: null, error: null } })
        void (async () => {
          try {
            const answer = await request(TEAM_ROUTE)
            if (answer.ok) {
              store.set({ team: { loading: false, value: answer.value, error: null } })
            } else {
              const sentence =
                typeof answer.error === 'string'
                  ? answer.error
                  : t(typeof answer.errorKey === 'string' ? answer.errorKey : 'error.reportFailed')
              store.set({ team: { loading: false, value: null, error: sentence } })
            }
          } catch (err) {
            store.set({ team: { loading: false, value: null, error: String((err && err.message) || err) } })
          }
        })()
      }

      const setReason = (reason) => {
        const action = store.get().action
        if (action === null) return
        // Kept by id as well, so looking at where a proposal came from does
        // not throw away the sentence already written for it.
        store.set({ action: { ...action, reason }, reasons: { ...(store.get().reasons ?? {}), [action.id]: reason } })
      }

      const openTrace = (ref, opener) => {
        // The same row twice closes it: the trace opens in place, under the row
        // that asked for it, so it keeps the context it belongs to.
        if (store.get().traceFor === ref) {
          closeTrace()
          return
        }
        store.rememberOpener('trace', opener)
        store.set({ tracing: true, trace: null, traceFor: ref, traceError: null, traceErrorKey: null, action: null })
        void (async () => {
          try {
            const answer = await request(TRACE_ROUTE, localeOf() === null ? { ref } : { ref, locale: localeOf() })
            // The reader may have moved to another row while this was read; an
            // answer for a row that is no longer open is not shown under it.
            if (store.get().traceFor !== ref) return
            if (answer.ok) store.set({ tracing: false, trace: answer.value, traceError: null, traceErrorKey: null })
            else store.set({ tracing: false, trace: null, ...failure(answer, 'error.traceFailed') })
          } catch (err) {
            if (store.get().traceFor !== ref) return
            store.set({ tracing: false, trace: null, traceError: String((err && err.message) || err), traceErrorKey: null })
          }
        })()
      }

      const closeTrace = () => {
        store.set({ trace: null, traceError: null, traceErrorKey: null, tracing: false, traceFor: null })
        restoreFocus('trace')
      }

      const dismissOutcome = (id) => {
        store.set({ outcomes: (store.get().outcomes ?? []).filter((outcome) => outcome.id !== id) })
      }

      /**
       * Open a chain by name: a proposal id, a skill name or a session id.
       *
       * Which kind it is, is the kernel's to decide — the page only asks, and
       * the same route answers all three. `push` keeps the chain that was open,
       * so a reader who went from a session to the proposal that cites it can
       * go back.
       */
      const openChain = (ref, { push = false, back = null } = {}) => {
        const current = store.get().chain
        // The way back is a list of refs, newest last, and a chain that is gone
        // back to is read again rather than restored from a snapshot: what it
        // says may have changed while the reader was somewhere else.
        const trail =
          back !== null
            ? back
            : push && current !== null && current.trace !== null
              ? [...current.back, current.ref].slice(-10)
              : []
        store.set({ chain: { ref, page: store.get().page, trace: null, loading: true, error: null, errorKey: null, back: trail } })
        void (async () => {
          try {
            const answer = await request(TRACE_ROUTE, localeOf() === null ? { ref } : { ref, locale: localeOf() })
            const chain = store.get().chain
            if (chain === null || chain.ref !== ref) return
            if (answer.ok) store.set({ chain: { ...chain, trace: answer.value, loading: false, error: null, errorKey: null } })
            else store.set({ chain: { ...chain, trace: null, loading: false, ...failure(answer, 'error.traceFailed') } })
          } catch (err) {
            const chain = store.get().chain
            if (chain === null || chain.ref !== ref) return
            store.set({ chain: { ...chain, trace: null, loading: false, error: String((err && err.message) || err), errorKey: null } })
          }
        })()
      }

      /** Open a chain from a control on the page, remembering which one. */
      const chainFrom = (ref, opener, options) => {
        store.rememberOpener('chain', opener)
        openChain(ref, options)
      }

      const closeChain = () => {
        if (store.get().chain === null) return
        store.set({ chain: null })
        restoreFocus('chain')
      }

      const backChain = () => {
        const chain = store.get().chain
        if (chain === null || chain.back.length === 0) return
        const previous = chain.back[chain.back.length - 1]
        openChain(previous, { back: chain.back.slice(0, -1) })
      }

      const retryChain = () => {
        const chain = store.get().chain
        if (chain === null) return
        openChain(chain.ref, { back: chain.back })
      }

      const submitChain = () => {
        const ref = String(store.get().chainQuery ?? '').trim()
        if (ref === '') return
        store.rememberOpener('chain', ownElement('nb-chain-ref'))
        openChain(ref)
      }

      const setFilter = (filter) => store.set({ filter })

      /** The refusal a blocked summary offers, for the proposal it is showing. */
      const refuseFromSummary = (id) => openAction('reject', id, store.opener('action'))

      const report = state.report
      const meta = state.meta ?? {}
      const live = Boolean(meta.watching)
      const pendingRows = Array.isArray(report?.gate?.pending?.rows) ? report.gate.pending.rows : []
      const retention = report?.retention ?? {}
      const rejectedTotal = num(report?.gate?.rejected?.total)
      const errorText = state.errorKey !== null ? t(state.errorKey) : state.error
      const outcomes = Array.isArray(state.outcomes) ? state.outcomes : []
      // Failures were stored as a sentence or as a key; this is where a key
      // becomes the reader's language.
      const traceError = state.traceErrorKey !== null ? t(state.traceErrorKey) : state.traceError
      const actionError =
        state.action === null ? null : state.action.errorKey !== null ? t(state.action.errorKey) : state.action.error
      // An action whose proposal is no longer waiting has no row to hang
      // under; it is drawn on its own rather than dropped.
      const actingRow = state.action === null ? null : pendingRows.find((row) => row?.id === state.action.id) ?? null
      const orphaned = state.action !== null && actingRow === null
      const pending = report?.gate?.pending ?? {}
      const scope = (report?.store?.scope ?? meta.assistant?.scope) === 'project' ? 'project' : 'user'
      // A project command run somewhere else acts on another store; the page says
      // where, because the reader is not necessarily in that directory.
      const projectNote = scope === 'project' ? fill(t('next.inProject'), { label: report?.project?.label || t('next.projectDir') }) : null
      const passable = num(pending.wouldPass)
      const refusedNow = num(pending.refused)
      const filter = state.filter === 'pass' || state.filter === 'refused' ? state.filter : 'all'
      // A filter nobody needs is noise: it appears when the two verdicts are
      // mixed, or when the list is long enough to need narrowing.
      const showFilter = filter !== 'all' || pendingRows.length > 4 || (passable > 0 && refusedNow > 0)
      const chain = state.chain?.page === state.page && (state.page !== 'knowledge' || state.knowledgeView === 'source') ? state.chain : null
      const recentRows = Array.isArray(report?.gate?.recent?.rows) ? report.gate.recent.rows : []
      const controls = shortcutControls(store, localeOf, restoreFocus)
      const modern = !!meta.assistant
      const assetPage = modern && state.page === 'assets'
      const reloadAssets = () => readAssets(store, localeOf, store.get().meta?.revision ?? 1, true)
      const inbox = !modern || state.page === 'inbox'
      const activity = !modern || state.page === 'activity'
      const sources = !modern || (state.page === 'knowledge' && state.knowledgeView === 'source')
      const scopeLabel = [t(`scope.${meta.assistant?.scope ?? scope}`), scope === 'project' && report?.project?.label].filter(Boolean).join(' · ')
      const shortcuts = meta.assistant ? h(Shortcuts, {
        t, state, controls, scopeLabel,
        onReset: () => setFilter('all'),
        onRetry: () => readToday(store, localeOf, meta.revision, true),
        onReview: (row, opener) => {
          store.set({ shortcut: null })
          if (state.action?.id === row.id && state.action.kind === 'approve') reveal(ownElement(`nb-drawer-${slugOf(row.id)}`))
          else openAction('approve', row.id, opener)
        },
      }) : null
      const modeOpen = ['mode', 'confirm'].includes(state.shortcut?.view)

      return h(
        'div',
        { className: 'nb-page' },
        h('style', null, CSS),
        h(
          'div',
          { className: modern ? 'nb-inner nb-hub' : 'nb-inner' },
          h(
            'header',
            { className: 'nb-head' },
            h('h1', { className: 'nb-title' }, h(Icon, { size: 21 }), t('title'), h('span', { className: 'nb-sub' }, t(assetPage ? 'assets.title' : modern ? 'home.title' : 'subtitle'))),
            meta.assistant ? shortcutButton(t(`mode.${meta.assistant.mode ?? 'manual'}`), modeOpen ? controls.close : controls.toggle('mode'), {
              className: 'nb-btn nb-mode', 'aria-expanded': modeOpen ? 'true' : 'false', 'aria-controls': modeOpen ? 'nb-shortcut' : undefined,
              disabled: !!state.shortcut?.writing, title: t('mode.title'),
            }) : null,
            modern ? shortcutButton(t('quick.doctor'), controls.toggle('doctor'), {
              className: 'nb-btn nb-diagnose', disabled: !!state.shortcut?.writing,
              'aria-expanded': state.shortcut?.view === 'doctor',
            }) : null,
            h(
              'div',
              { className: 'nb-meta', title: meta.error ?? undefined, role: 'status', 'aria-live': 'polite' },
              h('span', { className: live && !errorText ? 'nb-dot' : 'nb-dot nb-dot--off' }),
              errorText ? t('state.failed') : live ? t('state.live') : t('state.polling'),
              report ? h('span', null, fill(t('state.updated'), { t: formatters.time(report.generatedAt) })) : null,
            ),
          ),
          modern ? h(Navigation, { state, t, controls }) : null,
          modern && inbox ? h(TurnReceipt, { t, receipt: meta.receipt, controls, writing: state.shortcut?.writing, version: state.today?.value }) : null,
          // Why the page is not live, when the Host could not watch the store:
          // "polling" is the fallback, not the whole story.
          meta.error ? h('p', { className: 'nb-note nb-note--quiet' }, formatters.text(meta.error, 300)) : null,
          errorText !== null
            ? h(
                'div',
                { className: 'nb-error', role: 'alert' },
                h('div', { style: { fontWeight: 600 } }, report === null ? t('error.title') : t('error.stale')),
                h('div', null, formatters.text(errorText, 400)),
                report === null ? h('div', { className: 'nb-note' }, t('error.hint')) : null,
              )
            : null,
          state.phase === 'loading' && report === null && inbox
            ? h(
                'div',
                { className: 'nb-skeleton', 'aria-busy': 'true', 'aria-label': t('loading') },
                h('div', { className: 'nb-skeleton__row' }),
                h('div', { className: 'nb-skeleton__row' }),
                h('div', { className: 'nb-skeleton__row' }),
              )
            : null,
          assetPage
            ? h(AssetsPage, {
                store, state, t,
                openAction, runAction, closeAction, retryAction, setReason,
                why: state.why, openWhy, refuseFromSummary, pendingRows,
                outcomes, dismissOutcome, actionError, reload: reloadAssets,
              })
            : report || modern
            ? h(
                React.Fragment,
                null,
                inbox ? h(Summary, {
                  report,
                  t,
                  shortcuts,
                  running: meta.assistant && meta.assistant.phase !== 'idle',
                  mergedHere: outcomes.some((outcome) => outcome.kind === 'approve' && outcome.failed !== true),
                  scope,
                  note: projectNote,
                }) : h(Workspace, { state, controls, scopeLabel, t }),
                h('div', { hidden: !inbox },
                  h(Outcomes, { outcomes, t, onDismiss: dismissOutcome }),
                  pendingRows.length > 0
                    ? h(
                        'div',
                        { className: 'nb-work' },
                        showFilter ? h(VerdictFilter, {
                          t,
                          value: filter,
                          counts: { all: num(pending.total), pass: passable, refused: refusedNow },
                          onChange: setFilter,
                        }) : null,
                        h(Pending, {
                          rows: pendingRows,
                          t,
                          onTrace: openTrace,
                          onAction: openAction,
                          active: state.traceFor,
                          trace: state.trace,
                          tracing: state.tracing,
                          traceError,
                          error: actionError,
                          action: state.action,
                          filter,
                          onReason: setReason,
                          onConfirm: runAction,
                          onCancel: closeAction,
                          onRetry: retryAction,
                          onRefuse: refuseFromSummary,
                          onChain: (ref, opener) => chainFrom(ref, opener),
                          why: state.why,
                          onWhy: openWhy,
                        }),
                      )
                    : null,
                  orphaned
                    ? h(
                        'section',
                        { className: 'nb-section' },
                        h(ActionDrawer, {
                          action: state.action,
                          row: null,
                          error: actionError,
                          t,
                          onReason: setReason,
                          onConfirm: runAction,
                          onCancel: closeAction,
                          onRetry: retryAction,
                          onRefuse: refuseFromSummary,
                          onChain: (ref, opener) => chainFrom(ref, opener),
                          why: state.why,
                          onWhy: openWhy,
                        }),
                      )
                    : null,
                ),
                modern && inbox && !pendingRows.length && recentRows.length > 0 && !state.shortcut
                  ? h(Section, { title: t('recent.title') },
                      h(Recent, { recent: { rows: recentRows.slice(0, 3) }, t, onChain: chainFrom }))
                  : null,
                activity && recentRows.length > 0
                  ? h(
                      Collapsible,
                      { label: t('recent.title'), badge: String(recentRows.length), defaultOpen: pendingRows.length === 0 },
                      h(Recent, { recent: report.gate.recent, t, onChain: (ref, opener) => chainFrom(ref, opener) }),
                    )
                  : null,
                activity && report ? h(
                  Section,
                  { title: t('section.flow'), action: h('span', { className: 'nb-period' }, fill(t('window'), { n: formatters.count(report.days) })) },
                  h(Flow, { report, t, onChain: (ref, opener) => chainFrom(ref, opener) }),
                ) : null,
                // Anything the store holds can be traced, not only what is
                // waiting: this is where a chain is asked for by name.
                sources || chain ? h(
                  Section,
                  { title: t('chain.title') },
                  sources ? h(ChainLookup, {
                    t,
                    value: state.chainQuery ?? '',
                    onChange: (value) => store.set({ chainQuery: value }),
                    onSubmit: submitChain,
                  }) : null,
                  chain !== null
                    ? h(ChainPanel, {
                        chain,
                        t,
                        onClose: closeChain,
                        onBack: backChain,
                        onRetry: retryChain,
                        onChain: (ref, opener) => chainFrom(ref, opener, { push: true }),
                      })
                    : null,
                ) : null,
                // The team account, when one is configured. It is its own
                // section and its own document: the loop above is one machine,
                // and this is the thing many machines were merged into.
                activity ? h(
                  Section,
                  { title: t('team.title') },
                  h(Team, { team: state.team, t, onLoad: loadTeam }),
                ) : null,
                activity && report ? h(
                  'footer',
                  { className: 'nb-footer' },
                  h(
                    Collapsible,
                    {
                      label: t('section.more'),
                      // Refusals are the one thing in here a reader looks for on
                      // purpose, so the fold says whether there are any.
                      badge: rejectedTotal > 0 ? fill(t('more.refused'), { n: formatters.count(rejectedTotal) }) : null,
                    },
                    h(Section, { key: 'refusals', title: t('section.refusals') }, h(Refusals, { rejected: report.gate?.rejected ?? {}, t })),
                    Array.isArray(report.capture?.byTool) && report.capture.byTool.length > 0
                      ? h(Section, { key: 'tools', title: t('section.tools') }, h(ByTool, { rows: report.capture.byTool, t }))
                      : null,
                    report.history && report.history.days > 0
                      ? h(
                          Section,
                          { key: 'history', title: t('section.history') },
                          h(
                            'div',
                            { className: 'nb-note' },
                            fill(t('line.history'), {
                              from: formatters.day(report.history.from),
                              to: formatters.day(report.history.to),
                              records: formatters.count(report.history.records),
                              learnable: formatters.count(report.history.learnable),
                              batches: formatters.count(report.history.batches),
                              productive: formatters.count(report.history.productiveBatches),
                            }),
                          ),
                        )
                      : h(
                          Section,
                          { key: 'history', title: t('section.history') },
                          h(
                            'div',
                            { className: 'nb-empty' },
                            h('span', { className: 'nb-check', 'aria-hidden': 'true' }, '✓'),
                            h('span', null, t('history.none')),
                          ),
                        ),
                    (report.warnings ?? []).length > 0
                      ? h(
                          Section,
                          { key: 'warnings', title: t('section.warnings') },
                          h('div', { className: 'nb-note nb-note--quiet' }, t('kernel.english')),
                          ...report.warnings.map((line, index) => h('div', { key: index, className: 'nb-note' }, `· ${formatters.text(line, 260)}`)),
                        )
                      : null,
                  ),
                  h(
                    Collapsible,
                    { label: t('section.details') },
                    h(
                      'div',
                      { className: 'nb-kv' },
                      h('div', { className: 'nb-kv__k' }, t('details.kernel')),
                      h('div', { className: 'nb-kv__v' }, report.kernel?.version ?? '—'),
                      h('div', { className: 'nb-kv__k' }, t('details.revision')),
                      h('div', { className: 'nb-kv__v' }, formatters.count(meta.revision)),
                      h('div', { className: 'nb-kv__k' }, t('details.store')),
                      h('div', { className: 'nb-kv__v' }, formatters.text(report.store?.path, 120)),
                      h('div', { className: 'nb-kv__k' }, t('details.scope')),
                      h('div', { className: 'nb-kv__v' }, word(t, `scope.${report.store?.scope}`, report.store?.scope ?? '—')),
                      h('div', { className: 'nb-kv__k' }, t('details.generated')),
                      h('div', { className: 'nb-kv__v' }, formatters.text(report.generatedAt, 40)),
                      h('div', { className: 'nb-kv__k' }, t('details.watcher')),
                      h('div', { className: 'nb-kv__v' }, live ? t('state.live') : t('state.polling')),
                      h('div', { className: 'nb-kv__k' }, t('details.retention')),
                      h(
                        'div',
                        { className: 'nb-kv__v' },
                        fill(t('details.retentionValue'), {
                          q: formatters.count(retention.queue),
                          r: formatters.count(retention.replay),
                          b: formatters.count(retention.batches),
                          u: formatters.count(retention.usage),
                        }),
                      ),
                      h('div', { className: 'nb-kv__k' }, t('details.command')),
                      h('div', { className: 'nb-kv__v' }, `nebis report --json --scope ${report.store?.scope ?? 'user'}`),
                    ),
                    h('p', { className: 'nb-note nb-note--quiet' }, t('details.boundary')),
                    projectNote ? h('p', { className: 'nb-note nb-note--quiet' }, projectNote) : null,

                  ),
                ) : null,
              )
            : null,
        ),
      )
    }

    /** The sidebar seat: a glyph, sized and coloured by the host. */
    function Icon(props) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', { d: 'M2 2.5h12L9.4 7.3v5.6L6.6 11.4V7.3L2 2.5z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }),
        h('path', { d: 'M2 13.8h6', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
      )
    }

    return {
      name: 'nebis',
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'nebis: dictionaries')
        const t = ctx.locale.bind(NS)
        // One store for the page: the panel is mounted once, and keeping the last
        // report across a remount means switching back to the Conversation and
        // returning does not blank the screen and refetch from nothing.
        const store = createStore()
        /**
         * The language this panel's own words are in.
         *
         * The host can be in a language this panel has no dictionary for, and
         * then it falls back to English for every label — so the sentences the
         * kernel writes must be English too. The two have to agree, or the page
         * would show Chinese advice under English headings.
         */
        const localeOf = () => {
          const active = ctx.locale?.getSnapshot?.()?.active
          if (typeof active !== 'string') return 'en'
          return Object.prototype.hasOwnProperty.call(DICTIONARIES, active) ? active : 'en'
        }
        ctx.effect(
          () =>
            ctx.slots.inject('main', () =>
              ctx.slots.register({ name: 'main', key: 'nebis', locale: NS }, () =>
                h(Panel, { t: ctx.locale.bind(NS), store, localeOf }),
              ),
            ),
          'nebis: main panel',
        )
        ctx.effect(
          () =>
            ctx.slots.inject('sidebar.panellist', () =>
              ctx.slots.register(
                {
                  name: 'sidebar.panellist',
                  id: 'nebis',
                  order: 26,
                  label: () => t('tab.label'),
                  locale: NS,
                },
                (slotProps) => h(Icon, { size: slotProps && typeof slotProps.size === 'number' ? slotProps.size : 16 }),
              ),
            ),
          'nebis: sidebar entry',
        )
      },
    }
  },
})
