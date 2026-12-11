window.__ModuleLoader__.load({
  id: '@nebis/dsh',
  factory(require) {
    /**
     * The nebis panel.
     *
     * Four decisions shape this file, and each one came out of a review rather
     * than out of taste:
     *
     * 1. **The answer comes first.** A reader who opens this page has one
     *    question in mind — "is anything waiting for me?" — so the first card
     *    answers it with numbers the kernel already computed, and the loop is
     *    the second thing on the page rather than the first.
     * 2. **The loop is a chain of stages, not a tapering funnel.** The stages
     *    do not share a unit (turns, batches, proposals, skills), so a funnel
     *    that narrows would draw a comparison the data does not support. Each
     *    stage shows its own split instead, and every bar says what it measures.
     * 3. **The gate keeps its cost.** There is no approve button on a row and
     *    no bulk approve: reviewing opens the summary first — the claim, what
     *    it changes, the evidence, what would be written, the command that will
     *    run — and only that panel has the button that merges. The merge itself
     *    is the kernel's `proposal accept`, so the risk table, the replay gate
     *    and the hash fences are the ones that decide, and the page has no
     *    `--force` and no rollback.
     * 4. **What the loop loses is on the page.** A dropped turn, a batch that
     *    could not be read, a merge that needed `--force`, a memory claim that
     *    expired and nobody retired: each is a sentence the kernel already
     *    computed, and without them an idle loop and a loop quietly losing work
     *    look exactly alike.
     *
     * The other properties of the first version are still true: the page polls
     * one integer and refetches the report only when that integer moved, and
     * every number it prints came from a JSON document the kernel produced. The
     * page also stays inside its slot: no second application, no second network
     * path, no raw HTML.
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
        subtitle: 'the memory loop, and what is waiting on you',
        'state.live': 'live',
        'state.polling': 'polling',
        'state.updated': 'updated {t}',
        window: 'window',
        'unit.day': 'day',
        'unit.days': 'days',

        'summary.pending': '{n} proposals are waiting for you',
        'summary.none': 'nothing is waiting for you',
        'summary.oldest': 'the oldest has waited {d} {unit}',
        'summary.refused': '{n} would be refused right now',
        'summary.passable': '{n} would pass as they are',
        'summary.clear': 'the gate has no backlog · {merged} merged',
        'summary.jump': 'go to them',

        'section.flow': 'how the loop is doing',
        'stage.capture': 'capture',
        'stage.reflection': 'reflection',
        'stage.gate': 'gate',
        'stage.consumption': 'consumption',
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
        'flow.stock': 'a backlog — the window does not clear it; it waits for a person',
        'flow.stockTitle': '{n} still waiting at the gate',
        'flow.outside': '{n} of them were filed before this window',

        'memory.title': 'memory',
        'memory.active': '{n} active',
        'memory.scheduled': '{n} scheduled',
        'memory.expired': '{n} expired',
        'memory.retired': '{n} retired',
        'memory.rolled_back': '{n} rolled back',
        'memory.superseded': '{n} superseded',
        'memory.proposed': '{n} waiting',
        'memory.note': 'expired: its date passed and nobody retired it · retired: a person stopped it',

        'section.pending': 'waiting for you',
        'table.caption': 'proposals waiting for a decision, each with the verdict it would get now',
        'th.verdict': 'if accepted now',
        'th.object': 'what it proposes',
        'th.age': 'waiting',
        'th.id': 'id',
        'th.action': 'action',
        'pending.wouldPass': 'would pass',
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
        'act.review': 'review',
        'act.reject': 'refuse',
        'act.trace': 'see where it came from',
        'act.reading': 'reading the proposal…',
        'act.title.approve': 'approve {id}',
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

        'outcome.export': 'run {cmd} so it is read by the next session',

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
        'next.decide': 'decide the {n} proposals below',
        'next.export': 'run {cmd} so what was just merged is read by the next session',
        'next.close': 'run {cmd} to close the batch — it produced {n} proposals',
        'next.closeUnknown': 'run {cmd} to close the batch',
        'next.closeEmpty': 'this batch has produced no proposal yet: run nebis reflect again, or close it with {cmd}',
        'next.unplaced': '{n} proposals have no readable time, so whether they belong to this batch is unknown',
        'next.inProject': 'run it inside {label} — a project command run elsewhere acts on another store',
        'next.projectDir': 'the project directory',


        'filter.label': 'show proposals by the verdict they would get now',
        'filter.all': 'all',
        'filter.pass': 'would pass',
        'filter.refused': 'would be refused',
        'filter.none': 'no proposal matches this filter',

        'chain.title': 'chains',
        'chain.label': 'find a chain',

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

        'recent.title': 'recent decisions',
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
        'team.title': 'the team account',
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
      },
      zh: {
        'tab.label': 'nebis',
        title: 'nebis',
        subtitle: '记忆闭环 · 等你处理的东西',
        'state.live': '实时更新',
        'state.polling': '轮询中',
        'state.updated': '更新于 {t}',
        window: '窗口',
        'unit.day': '天',
        'unit.days': '天',

        'summary.pending': '{n} 条提案在等你处理',
        'summary.none': '没有提案在等你处理',
        'summary.oldest': '最老的一条等了 {d} {unit}',
        'summary.refused': '{n} 条现在会被挡下',
        'summary.passable': '{n} 条现在就能通过',
        'summary.clear': '闸门没有积压 · 已合并 {merged} 条',
        'summary.jump': '去看',

        'section.flow': '循环跑到哪儿了',
        'stage.capture': '采集',
        'stage.reflection': '反思',
        'stage.gate': '闸门',
        'stage.consumption': '消费',
        'unit.turns': '轮对话',
        'unit.batches': '批反思',
        'unit.proposals': '条提案',
        'unit.skills': '条技能',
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
        'flow.nothing': '还没有记录到任何一轮对话——运行 `nebis doctor` 看接线状态',
        'warn.dropped': '{n} 轮被丢弃、没有记入（{reasons}）',
        'warn.undecided': '没有记录结果的批次：{n} 批',
        'warn.unreadable': '读不了的批次文件：{n} 个',
        'warn.forced': '{n} 条是 --force 合并的',
        'warn.autoMerged': '其中 {n} 条是自动合并的（AUTO_MERGE_MEMORY_ADD）',
        'legend.note': '条宽表示占比，不是绝对数量',
        'legend.decided': '这个比例的分母是已裁决的提案',
        'flow.stock': '这是积压——不随窗口清零，要等一次人工裁决',
        'flow.stockTitle': '闸门里还压着 {n} 条',
        'flow.outside': '其中 {n} 条提交于本窗口之前',

        'memory.title': '记忆',
        'memory.active': '{n} 条生效',
        'memory.scheduled': '{n} 条未到生效日',
        'memory.expired': '{n} 条已过期',
        'memory.retired': '{n} 条已停用',
        'memory.rolled_back': '{n} 条被回滚',
        'memory.superseded': '{n} 条被取代',
        'memory.proposed': '{n} 条等待中',
        'memory.note': '已过期：到期了但没人停用它 · 已停用：人决定停用',

        'section.pending': '等你处理',
        'table.caption': '等待裁决的提案，以及每一条现在会得到的判定',
        'th.verdict': '现在会怎样',
        'th.object': '它要做什么',
        'th.age': '等了',
        'th.id': '编号',
        'th.action': '操作',
        'pending.wouldPass': '可以通过',
        'pending.noClaim': '没有正文',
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
        'veto.risk': '风险表挡下',
        'veto.gate': '回放闸门挡下',
        'veto.target': '目标已变',
        'veto.rule': '结构性规则挡下',
        'trace.close': '收起',
        'trace.claim': '主张',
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
        'trace.loading': '正在读取这条链…',
        'trace.memory': '记忆',
        'merge.live': '这个正文仍是当前生效的',
        'merge.replaced': '已被替换或未知',
        'act.review': '审阅',
        'act.reject': '拒绝',
        'act.trace': '查看来路',
        'act.reading': '正在读取提案…',
        'act.title.approve': '批准 {id}',
        'act.title.reject': '拒绝 {id}',
        'act.claim': '主张',
        'act.change': '会改什么',
        'act.evidence': '证据',
        'act.measured': '回放测过',
        'act.measuredMeta': '{card} · 按 {score} 计分 · 跑了 {runs} 次',
        'act.baseline': '基线',
        'act.candidate': '候选',
        'act.body': '将写入的正文',
        'act.bodyIsClaim': '就是上面这条主张——它会作为记忆条目写入',
        'act.bodyRetire': '没有正文——它点名的那条会被标记为停用',
        'act.none': '没有正文——这次改动不写入新的文字',
        'act.command': '将运行的命令',
        'act.warnings': '警告',
        'act.notPending': '这条提案已经不在等待裁决——它现在是{bucket}',
        'act.gone': '这条提案已经不在等待裁决',
        'act.blocked': '现在合并会被闸门挡下，而这个页面没有 --force——如果它不该留着，就在这里拒绝它',
        'act.blockedSettle': '合并不会成功：内核会拒绝它，并把它移入 rejected，理由是内核自己的那句话。这个页面没有 --force；在这里还能做的决定，是用你自己的话拒绝它。',
        'act.blockedUnknown': '内核无法判定这条提案，所以页面不提供合并。你仍然可以用自己的话拒绝它。',

        'act.confirm': '确认并合并',
        'act.cancel': '取消',
        'act.reason': '你的理由——会以你的话记在提案上，并给下一个读它的人看',
        'act.reasonNeed': '先写一句理由',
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

        'outcome.export': '运行 {cmd}，让它对下一次会话生效',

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
        'line.history': '{from} … {to} · {records} 轮对话 · {learnable} 条可学 · {batches} 批反思（{productive} 批有产出）',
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
        'next.reflect': '在新会话里运行 {cmd}——这个批次里有 {n} 条记录在等',
        'next.decide': '裁决下面的 {n} 条提案',
        'next.export': '运行 {cmd}，让刚合并的内容对下一次会话生效',
        'next.close': '运行 {cmd} 关闭这个批次——它产出了 {n} 条提案',
        'next.closeUnknown': '运行 {cmd} 关闭这个批次',
        'next.closeEmpty': '这个批次还没有产出提案：再运行一次 nebis reflect，或用 {cmd} 关掉它',
        'next.unplaced': '有 {n} 条提案的时间读不出来，无法判断是否属于这个批次',
        'next.inProject': '在 {label} 目录里运行——项目命令在别处运行会作用到另一个存储库上',
        'next.projectDir': '项目目录',


        'filter.label': '按现在会得到的判定筛选提案',
        'filter.all': '全部',
        'filter.pass': '可以通过',
        'filter.refused': '会被挡下',
        'filter.none': '没有符合这个筛选的提案',

        'chain.title': '来路',
        'chain.label': '查一条来路',

        'chain.hint': '提案 id、技能名或会话 id',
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

        'recent.title': '最近裁决',
        'recent.more': '本窗口内另外 {n} 条',
        'recent.when': '裁决于',
        'recent.decision': '裁决',

        'act.kind': '类型',
        'act.tags': '标签',
        'act.appliesFrom': '从 {d} 起生效',
        'act.appliesThrough': '到 {d} 为止有效',
        'act.confidence': '置信度',
        'act.declared': '提案声明 {w}',
        'act.derived': '内核算出 {w}',
        'act.refuseHere': '拒绝这条',
        'act.why': '为什么这样判',
        'why.title': '内核会对这一条说什么',
        'why.pass': '风险表和回放闸门都不挡它：proposal accept 会把它写进去',
        'why.refused': '被挡下——下面这句就是内核自己的理由',
        'why.unjudged': '内核判定不了它，所以在任何闸门之前就会拒绝',
        'why.category': '哪一类不',
        'why.advice': '可以做什么',
        'why.settled': '已经裁决过了：这里是发生过的事，不是预测',
        'team.title': '团队账本',
        'team.load': '读团队账本',
        'team.reload': '重新读一遍',
        'team.note': '这是另一份文档，由 nebis-ledger merge 写出——它从不加进上面的数字里',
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
        'error.stale': '存储库又读不到了——这是上一次读到的报告',
        'error.hint': '运行 `nebis doctor` 看接线状态。',
        'error.notJson': '宿主返回的不是 JSON',
        'error.noRevision': '宿主没有回答修订号路由',
        'error.reportFailed': '报告读不出来',
        'error.proposalFailed': '提案读不出来',
        'error.traceFailed': '这条链读不出来',
        'error.language': '报告总是用另一种语言返回',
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
      '.nb-page{box-sizing:border-box;min-height:100%;overflow-y:auto;padding:calc(var(--dsh-frame-top-clearance,0px) + 14px) 24px 40px;background:var(--dsw-alias-bg-base,#ffffff);color:var(--dsw-alias-label-primary,#1f2328);font-size:var(--dsh-content-font-size,14px);line-height:1.55;font-family:var(--dsw-font-family,system-ui,-apple-system,"Segoe UI",sans-serif);}',
      '.nb-inner{max-width:1040px;margin:0 auto;}',
      '.nb-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px;padding-bottom:12px;}',
      '.nb-title{font-size:19px;font-weight:600;margin:0;letter-spacing:-0.01em;}',
      '.nb-sub{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:var(--dsh-content-font-size-secondary,13px);}',
      '.nb-meta{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:16px;}',
      '.nb-chip{display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:999px;font-size:12px;line-height:20px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);color:var(--dsw-alias-label-secondary,#4b5563);background:var(--dsw-alias-bg-layer-1,#ffffff);}',
      '.nb-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#16a34a);display:inline-block;}',
      '.nb-dot--off{background:var(--dsw-alias-state-warn-primary,#d97706);}',
      '.nb-card{border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#ffffff);padding:14px 16px;}',
      '.nb-summary{border-left:3px solid var(--dsw-alias-brand-primary,#2563eb);}',
      '.nb-summary--idle{border-left-color:var(--dsw-alias-state-success-primary,#16a34a);}',
      '.nb-summary__title{font-size:18px;font-weight:600;margin:0 0 4px;letter-spacing:-0.01em;}',
      '.nb-summary__meta{font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-summary__jump{margin-top:8px;}',
      '.nb-next{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px;margin-top:10px;padding:7px 10px;border-radius:8px;font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-state-warn-label,#b45309);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 9%,transparent);}',
      '.nb-next__cmd{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:max(12px,var(--dsh-code-font-size,11px));color:var(--dsw-alias-label-primary,#1f2328);}',
      '.nb-next__label{font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:var(--dsw-alias-state-warn-label,#b45309);margin-right:8px;}',
      '.nb-next__list{display:inline;margin:0;padding:0;list-style:none;}',
      '.nb-next__step{display:inline;}',
      '.nb-next__step + .nb-next__step::before{content:" · ";color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-next__note{display:block;margin-top:4px;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-outcome__next{color:var(--dsw-alias-label-secondary,#4b5563);overflow-wrap:anywhere;}',
      '.nb-outcome__next code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:max(12px,var(--dsh-code-font-size,11px));color:var(--dsw-alias-label-primary,#1f2328);}',
      '.nb-stage__skills{display:flex;flex-wrap:wrap;gap:4px;margin-top:8px;}',
      '.nb-filter{display:flex;flex-wrap:wrap;gap:6px;margin-left:auto;}',
      '.nb-lookup{display:flex;flex-wrap:wrap;align-items:center;gap:8px;}',
      '.nb-lookup__label{font-size:var(--dsh-content-font-size-secondary,13px);font-weight:600;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-lookup__input{font:inherit;font-size:var(--dsh-content-font-size,14px);flex:1 1 220px;min-width:0;max-width:380px;padding:5px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-1,#ffffff);color:var(--dsw-alias-label-primary,#1f2328);}',
      '.nb-lookup__input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:1px;}',
      '.nb-chain{margin-top:10px;}',
      '.nb-chain__head{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px;margin-bottom:6px;}',
      '.nb-chain__kind{font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-chain__spacer{flex:1 1 auto;}',
      '.nb-recent__more{margin:8px 0 0;}',

      '.nb-outcomes{display:grid;gap:8px;margin-top:10px;}',
      '.nb-outcome{display:flex;align-items:flex-start;gap:10px;padding:9px 12px;border-radius:10px;font-size:var(--dsh-content-font-size-secondary,13px);border:1px solid color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 8%,transparent);}',
      '.nb-outcome--failed{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 8%,transparent);}',
      '.nb-outcome:focus{outline:none;}',

      '.nb-outcome:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px;}',
      '.nb-outcome__body{flex:1 1 auto;min-width:0;display:grid;gap:3px;}',
      '.nb-outcome__title{font-weight:600;color:var(--dsw-alias-label-primary,#1f2328);overflow-wrap:anywhere;}',
      '.nb-outcome__reason{color:var(--dsw-alias-label-secondary,#4b5563);overflow-wrap:anywhere;}',
      '.nb-outcome__warn{color:var(--dsw-alias-state-warn-label,#b45309);overflow-wrap:anywhere;}',
      '.nb-section{margin-top:22px;}',
      // A section can be a jump target, so it can hold focus without a mouse;
      // the ring is for a reader who got there from the keyboard.
      '.nb-section:focus{outline:none;}',
      '.nb-section:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:4px;border-radius:8px;}',
      '.nb-section__head{display:flex;align-items:baseline;gap:8px;margin-bottom:8px;}',
      '.nb-section__title{font-size:13px;font-weight:600;margin:0;}',
      '.nb-section__count{font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-flow{display:flex;flex-wrap:wrap;gap:10px;align-items:stretch;}',
      '.nb-stage{flex:1 1 210px;min-width:196px;box-sizing:border-box;display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#ffffff);padding:11px 13px 12px;}',
      '.nb-stage__label{font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);margin:0 0 4px;}',
      '.nb-stage__value{font-size:23px;font-weight:600;line-height:1.15;font-variant-numeric:tabular-nums;display:flex;align-items:baseline;gap:5px;}',
      '.nb-stage__unit{font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-stage__sub{font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary,#4b5563);margin-top:3px;}',
      '.nb-arrow{align-self:center;color:var(--dsw-alias-label-tertiary,#6b7280);font-size:15px;user-select:none;}',
      '.nb-bar{display:flex;height:7px;border-radius:999px;overflow:hidden;background:var(--dsw-alias-bg-layer-2,#f6f7f9);margin-top:9px;}',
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
      '.nb-memory{margin-top:10px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:12px;padding:10px 13px;background:var(--dsw-alias-bg-layer-1,#ffffff);display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 10px;}',
      '.nb-memory__label{font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-memory__value{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums;}',
      '.nb-memory__state{display:inline-flex;align-items:center;gap:5px;padding:1px 9px;border-radius:999px;font-size:12px;line-height:19px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);color:var(--dsw-alias-label-secondary,#4b5563);background:var(--dsw-alias-bg-layer-2,#f6f7f9);}',
      '.nb-memory__state--expired{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 45%,transparent);color:var(--dsw-alias-state-warn-label,#b45309);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 10%,transparent);}',
      '.nb-memory__note{flex:1 1 100%;font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-stock{margin-top:10px;border:1px dashed var(--dsw-alias-border-l2,#d1d5db);border-radius:12px;padding:10px 13px;background:var(--dsw-alias-bg-layer-1,#ffffff);display:flex;flex-wrap:wrap;align-items:baseline;gap:8px;}',
      '.nb-stock__value{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums;}',
      '.nb-stock__note{font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-table-wrap{overflow-x:auto;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#ffffff);}',
      '.nb-table{width:100%;min-width:760px;border-collapse:collapse;font-size:13px;}',
      '.nb-table--compact{min-width:0;font-size:var(--dsh-content-font-size-secondary,13px);}',
      '.nb-th{text-align:left;font-weight:600;font-size:12px;letter-spacing:0.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);padding:9px 12px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb);white-space:nowrap;}',
      '.nb-th--num,.nb-td--num{text-align:right;font-variant-numeric:tabular-nums;}',
      '.nb-td{padding:11px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb);vertical-align:top;}',
      '.nb-table tbody tr:last-child .nb-td{border-bottom:none;}',
      '.nb-td--id{white-space:nowrap;}',
      '.nb-td--actions{white-space:nowrap;}',
      '.nb-td--drawer{padding:0 12px 12px;}',
      '.nb-claim{font-weight:600;overflow-wrap:anywhere;}',
      '.nb-obj{font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary,#4b5563);margin-top:2px;overflow-wrap:anywhere;}',
      // `nowrap` is not decoration: a table cell shrinks to min-content, and for
      // CJK that is one character — a badge reading 已拒 / 绝 in a narrow column is
      // the first thing a reader sees and the last thing they can parse.
      '.nb-verdict{display:inline-flex;align-items:center;gap:6px;padding:1px 9px;border-radius:999px;font-size:12px;font-weight:600;line-height:20px;border:1px solid transparent;white-space:nowrap;}',
      '.nb-verdict--expected{color:var(--dsw-alias-state-success-primary,#16a34a);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 12%,transparent);}',
      '.nb-verdict--defect{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 12%,transparent);}',
      '.nb-verdict--policy{color:var(--dsw-alias-state-warn-primary,#d97706);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 12%,transparent);}',
      '.nb-verdict--unknown{color:var(--dsw-alias-label-secondary,#4b5563);border-color:var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-2,#f6f7f9);}',
      '.nb-code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:max(12px,var(--dsh-code-font-size,11px));color:var(--dsw-alias-label-tertiary,#6b7280);display:block;margin-top:3px;}',
      '.nb-code--inline{display:inline;margin-top:0;}',
      '.nb-advice{font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary,#4b5563);margin-top:4px;}',
      '.nb-age{font-variant-numeric:tabular-nums;white-space:nowrap;}',
      '.nb-actions{display:flex;gap:8px;align-items:center;margin-left:-8px;}',
      '.nb-btn{font:inherit;font-size:var(--dsh-content-font-size-secondary,13px);line-height:20px;color:var(--dsw-alias-label-secondary,#4b5563);background:transparent;border:1px solid transparent;border-radius:8px;padding:3px 8px;min-height:26px;cursor:pointer;text-decoration:underline;text-underline-offset:2px;text-align:left;display:inline-flex;align-items:center;}',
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
      '.nb-btn--chip[aria-pressed="true"]{border-color:var(--dsw-alias-brand-primary,#2563eb);color:var(--dsw-alias-brand-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 10%,transparent);}',
      '.nb-skill--never{border-style:dashed;color:var(--dsw-alias-state-warn-label,#b45309);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 45%,transparent);}',
      '.nb-btn--ref{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:max(12px,var(--dsh-code-font-size,11px));min-height:22px;padding:1px 4px;}',

      '.nb-toggle{display:flex;align-items:center;gap:7px;font:inherit;font-size:var(--dsh-content-font-size-secondary,13px);font-weight:600;color:var(--dsw-alias-label-secondary,#4b5563);background:transparent;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:8px;padding:5px 11px;cursor:pointer;}',
      '.nb-toggle:hover{color:var(--dsw-alias-label-primary,#1f2328);border-color:var(--dsw-alias-border-l2,#d1d5db);}',
      '.nb-toggle__mark{font-size:10px;color:var(--dsw-alias-label-tertiary,#6b7280);}',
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
      '.nb-approve{margin:0;padding:12px 13px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#f6f7f9);display:grid;gap:8px;}',
      '.nb-approve__title{font-size:12px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-approve__claim{font-size:13.5px;font-weight:600;overflow-wrap:anywhere;}',
      '.nb-approve__row{display:grid;grid-template-columns:132px 1fr;gap:3px 14px;font-size:var(--dsh-content-font-size-secondary,13px);}',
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
      '.nb-why__row{display:grid;grid-template-columns:132px 1fr;gap:3px 14px;}',
      '.nb-team{margin-top:10px;}',
      '.nb-team__cards{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;}',
      '.nb-team__card{flex:1 1 140px;min-width:130px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:9px;padding:7px 10px;background:var(--dsw-alias-bg-layer-1,#ffffff);}',
      '.nb-team__card b{display:block;font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-team__card .n{font-size:18px;font-weight:600;}',
      '.nb-team__card .d{font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563);}',

      '.nb-approve__actions{display:flex;gap:10px;align-items:center;padding-top:2px;}',
      '.nb-textarea{font:inherit;font-size:var(--dsh-content-font-size,14px);width:100%;box-sizing:border-box;padding:7px 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2328);resize:vertical;}',
      '.nb-textarea:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:1px;}',
      '.nb-refuse__meta{display:flex;justify-content:space-between;gap:10px;font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;}',
      // Below this width the four stage cards no longer fit on one line, and an
      // arrow that dangles at the start of a wrapped row points at nothing.
      '@media (max-width:940px){.nb-arrow{display:none;}}',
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
      }
      // One opener per kind of panel: a chain opened from inside a summary must
      // not take the summary's own way back.
      const openers = { action: null, trace: null, chain: null }
      const listeners = new Set()
      return {
        get: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        set(patch) {
          state = { ...state, ...patch }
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
        a.error === b.error
      )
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
      const { id, title, count, action, children } = props
      return h(
        'section',
        { className: 'nb-section', id: id ?? undefined, tabIndex: id ? -1 : undefined },
        h(
          'div',
          { className: 'nb-section__head' },
          h('h2', { className: 'nb-section__title' }, title),
          count === null || count === undefined ? null : h('span', { className: 'nb-section__count' }, String(count)),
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
      const { report, t, onJump, mergedHere, scope, note } = props
      const pending = report.gate?.pending ?? {}
      const total = num(pending.total)
      const oldest = num(pending.oldestDays)
      const refused = num(pending.refused)
      const passable = num(pending.wouldPass)
      const merged = num(report.gate?.merged?.total)
      const batch = report.reflection?.batch ?? null
      const steps = []
      // Every command names the store it acts on. A bare `nebis reflect` run
      // somewhere else acts on whichever store that directory resolves to.
      const withScope = (cmd) => `${cmd} --scope ${scope}`
      const step = (key, cmd, params = {}) => {
        const [before, after] = fill(t(key), { ...params, cmd: '{cmd}' }).split('{cmd}')
        return h('li', { key, className: 'nb-next__step' }, before, h('code', { className: 'nb-next__cmd' }, withScope(cmd)), after)
      }
      if (batch !== null && num(batch.attempts) === 0) {
        steps.push(step('next.reflect', 'nebis reflect', { n: formatters.count(num(batch.records)) }))
      }
      if (total > 0) steps.push(h('li', { key: 'decide', className: 'nb-next__step' }, fill(t('next.decide'), { n: total })))
      // Export is the step after a merge, and the page knows about a merge only
      // when it made one itself: nothing in the report says whether the store
      // has been exported since.
      if (mergedHere === true) steps.push(step('next.export', 'nebis export --write'))
      // Closing is the last step of the loop, and a batch left open blocks the
      // next window. It is listed after the decisions even while proposals
      // wait: closing does not lose a proposal, which is already a file.
      if (batch !== null && num(batch.attempts) > 0) {

        const produced = batch.produced
        steps.push(
          typeof produced === 'number' && produced > 0
            ? step('next.close', 'nebis reflect --done', { n: formatters.count(produced) })
            : typeof produced === 'number'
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
      if (total === 0) {
        return h(
          'div',
          { className: 'nb-card nb-summary nb-summary--idle' },
          h('h2', { className: 'nb-summary__title' }, t('summary.none')),
          h('div', { className: 'nb-summary__meta' }, fill(t('summary.clear'), { merged: formatters.count(merged) })),
          next,
        )
      }
      const facts = []
      if (oldest > 0) facts.push(fill(t('summary.oldest'), { d: oldest, unit: oldest === 1 ? t('unit.day') : t('unit.days') }))
      if (refused > 0) facts.push(fill(t('summary.refused'), { n: refused }))
      if (passable > 0) facts.push(fill(t('summary.passable'), { n: passable }))
      return h(
        'div',
        { className: 'nb-card nb-summary' },
        h('h2', { className: 'nb-summary__title' }, fill(t('summary.pending'), { n: total })),
        facts.length > 0 ? h('div', { className: 'nb-summary__meta' }, facts.join(' · ')) : null,
        next,
        // The answer is the first thing on the page and the work is below the
        // chain; this is the one step between them.
        typeof onJump === 'function'
          ? h(
              'button',
              { type: 'button', className: 'nb-btn nb-summary__jump', onClick: onJump },
              t('summary.jump'),
              h('span', { 'aria-hidden': 'true' }, ' ↓'),
            )
          : null,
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
      const { outcomes, t, onDismiss, scope } = props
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
          // A merge is not read by anybody until the store is exported, and the
          // page does not export: it says which command does.
          const [exportBefore, exportAfter] = fill(t('outcome.export'), { cmd: '{cmd}' }).split('{cmd}')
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
              accepted && !failed
                ? h('div', { className: 'nb-outcome__next' }, exportBefore, h('code', null, `nebis export --write --scope ${scope}`), exportAfter)
                : null,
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
      const outside = num(pending.outsideWindow)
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
          stages.map((stage, index) =>
            h(
              React.Fragment,
              { key: stage.key },
              index > 0 ? h('span', { className: 'nb-arrow', 'aria-hidden': 'true' }, '→') : null,
              h(
                'div',
                { className: 'nb-stage' },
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
        ),
        h(Memory, { memory: consumption.memory ?? {}, t }),
        pendingTotal > 0
          ? h(
              'div',
              { className: 'nb-stock' },
              h('span', { className: 'nb-stock__value' }, fill(t('flow.stockTitle'), { n: count(pendingTotal) })),
              h('span', { className: 'nb-stock__note' }, t('flow.stock')),
              outside > 0 ? h('span', { className: 'nb-stock__note' }, fill(t('flow.outside'), { n: outside })) : null,
            )
          : null,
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
        null,
        h('span', { className: `nb-verdict nb-verdict--${tone}` }, label),
        h('code', { className: 'nb-code' }, String(veto.code ?? '—')),
        veto.advice ? h('div', { className: 'nb-advice' }, formatters.text(veto.advice, 220)) : null,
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
          { className: 'nb-table nb-table--compact' },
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
              className: 'nb-btn nb-btn--chip',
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

    /**
     * The gate, as a table of things a person can recognise.
     *
     * The verdict comes first because it is the only column that answers "what
     * happens if I say yes". The claim comes next, because a row that shows
     * only `memory` and `w` cannot be told apart from another one. The id is
     * last and small: it is an address, not a title. The three controls open
     * something; none of them acts, which is why none of them is coloured as
     * the row's primary action.
     */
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
        'table',
        { className: 'nb-table' },
        h('caption', { className: 'nb-sr-only' }, t('table.caption')),
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { className: 'nb-th', scope: 'col' }, t('th.verdict')),
            h('th', { className: 'nb-th', scope: 'col' }, t('th.object')),
            h('th', { className: 'nb-th', scope: 'col' }, t('th.age')),
            h('th', { className: 'nb-th', scope: 'col' }, t('th.id')),
            h('th', { className: 'nb-th', scope: 'col' }, t('th.action')),
          ),
        ),
        h(
          'tbody',
          null,
          visible.map((row) => {
            const open = active === row.id
            const acting = action?.id === row.id
            const reviewing = acting && action.kind === 'approve'
            const refusing = acting && action.kind === 'reject'
            const drawerId = `nb-drawer-${slugOf(row.id)}`
            const claim = typeof row.claim === 'string' && row.claim !== '' ? row.claim : null
            const object = [word(t, `scope.${row.scope}`, row.scope), word(t, `action.${row.action}`, row.action)]
              .filter(Boolean)
              .join(' · ')
            return h(
              React.Fragment,
              { key: String(row.id) },
              h(
                'tr',
                null,
                h('td', { className: 'nb-td' }, h(Verdict, { row, t })),
                h(
                  'td',
                  { className: 'nb-td' },
                  h('div', { className: 'nb-claim', title: claim ?? undefined }, claim ?? t('pending.noClaim')),
                  h(
                    'div',
                    { className: 'nb-obj' },
                    object,
                    row.target ? ` · ${row.target}` : '',
                    row.risk ? ` · ${word(t, `risk.${row.risk}`, row.risk)}` : '',
                    // What the kernel made of the evidence: a number it
                    // computed from the observations, not a word the agent typed.
                    row.confidence ? ` · ${word(t, `confidence.${row.confidence}`, row.confidence)}` : '',
                  ),
                ),
                h(
                  'td',
                  { className: 'nb-td nb-age' },
                  typeof row.ageDays === 'number'
                    ? `${row.ageDays} ${row.ageDays === 1 ? t('unit.day') : t('unit.days')}`
                    : '—',
                ),
                h(
                  'td',
                  { className: 'nb-td nb-td--id' },
                  h('code', { className: 'nb-code nb-code--inline' }, formatters.text(row.id, 40)),
                ),
                h(
                  'td',
                  { className: 'nb-td nb-td--actions' },
                  h(
                    'div',
                    { className: 'nb-actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        id: `nb-review-${slugOf(row.id)}`,
                        className: 'nb-btn',
                        'aria-expanded': reviewing ? 'true' : 'false',
                        'aria-controls': reviewing ? drawerId : undefined,
                        onClick: (event) => onAction('approve', row.id, event?.currentTarget ?? null),
                      },
                      t('act.review'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'nb-btn',
                        'aria-expanded': refusing ? 'true' : 'false',
                        'aria-controls': refusing ? drawerId : undefined,
                        onClick: (event) => onAction('reject', row.id, event?.currentTarget ?? null),
                      },
                      t('act.reject'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'nb-btn',
                        'aria-expanded': open ? 'true' : 'false',
                        'aria-controls': open ? drawerId : undefined,
                        onClick: (event) => onTrace(row.id, event?.currentTarget ?? null),
                      },
                      open ? t('trace.close') : t('act.trace'),
                    ),
                  ),
                ),
              ),
              open
                ? h(
                    'tr',
                    null,
                    h(
                      'td',
                      { className: 'nb-td nb-td--drawer', colSpan: 5 },
                      h(
                        Drawer,
                        { id: drawerId, onClose: () => onTrace(row.id, null) },
                        h(TracePanel, { trace, error: traceError, loading: tracing, t, onChain }),
                      ),
                    ),
                  )
                : null,
              acting
                ? h(
                    'tr',
                    null,
                    h(
                      'td',
                      { className: 'nb-td nb-td--drawer', colSpan: 5 },
                      h(ActionDrawer, { action, row, error, t, onReason, onConfirm, onCancel, onRetry, onRefuse, onChain, why, onWhy }),
                    ),
                  )
                : null,
            )
          }),
        ),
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
          try {
            const revision = await request(REVISION_ROUTE)
            if (!revision.ok) {
              failures += 1
              store.set({ phase: current.report === null ? 'error' : 'ready', ...failure(revision, 'error.noRevision') })
              schedule(POLL_ERROR_MS)
              return
            }
            const meta = revision.value ?? {}
            // A poll that says nothing new must not re-render the page: the
            // whole tree would be rebuilt every 1.5 s for an integer that did
            // not move.
            if (!sameMeta(meta, store.get().meta)) store.set({ meta })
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
            schedule(failures > 0 ? POLL_ERROR_MS : POLL_MS)
          } catch (err) {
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
            })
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
        store.set({ chain: { ref, trace: null, loading: true, error: null, errorKey: null, back: trail } })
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
      const scope = report?.store?.scope === 'project' ? 'project' : 'user'
      // A project command run somewhere else acts on another store; the page says
      // where, because the reader is not necessarily in that directory.
      const projectNote = scope === 'project' ? fill(t('next.inProject'), { label: report?.project?.label || t('next.projectDir') }) : null
      const passable = num(pending.wouldPass)
      const refusedNow = num(pending.refused)
      const filter = state.filter === 'pass' || state.filter === 'refused' ? state.filter : 'all'
      // A filter nobody needs is noise: it appears when the two verdicts are
      // mixed, or when the list is long enough to need narrowing.
      const showFilter = filter !== 'all' || pendingRows.length > 4 || (passable > 0 && refusedNow > 0)
      const chain = state.chain
      const recentRows = Array.isArray(report?.gate?.recent?.rows) ? report.gate.recent.rows : []
      const jump = () => {
        const node = ownElement('nb-pending')
        if (node === null) return
        if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ behavior: 'smooth', block: 'start' })
        if (typeof node.focus === 'function') node.focus({ preventScroll: true })
      }

      return h(
        'div',
        { className: 'nb-page' },
        h('style', null, CSS),
        h(
          'div',
          { className: 'nb-inner' },
          h(
            'header',
            { className: 'nb-head' },
            h('h1', { className: 'nb-title' }, t('title')),
            h('span', { className: 'nb-sub' }, t('subtitle')),
          ),
          h(
            'div',
            { className: 'nb-meta' },
            h(
              'span',
              { className: 'nb-chip', title: meta.error ?? undefined, role: 'status', 'aria-live': 'polite' },
              h('span', { className: live ? 'nb-dot' : 'nb-dot nb-dot--off' }),
              live ? t('state.live') : t('state.polling'),
            ),
            report
              ? h('span', { className: 'nb-chip' }, `${t('window')} ${formatters.count(report.days)} ${t('unit.days')}`)
              : null,
            report
              ? h('span', { className: 'nb-chip' }, fill(t('state.updated'), { t: formatters.time(report.generatedAt) }))
              : null,
          ),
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
          state.phase === 'loading' && report === null
            ? h(
                'div',
                { className: 'nb-skeleton', 'aria-busy': 'true', 'aria-label': t('loading') },
                h('div', { className: 'nb-skeleton__row' }),
                h('div', { className: 'nb-skeleton__row' }),
                h('div', { className: 'nb-skeleton__row' }),
              )
            : null,
          report
            ? h(
                React.Fragment,
                null,
                h(Summary, {
                  report,
                  t,
                  onJump: pendingRows.length > 0 ? jump : null,
                  mergedHere: outcomes.some((outcome) => outcome.kind === 'approve' && outcome.failed !== true),
                  scope,
                  note: projectNote,
                }),
                h(Outcomes, { outcomes, t, onDismiss: dismissOutcome, scope }),
                h(Section, { title: t('section.flow') }, h(Flow, { report, t, onChain: (ref, opener) => chainFrom(ref, opener) })),
                // Nothing waiting is answered by the first card; an empty table
                // under it would say the same thing a second time.
                pendingRows.length > 0
                  ? h(
                      Section,
                      {
                        id: 'nb-pending',
                        title: t('section.pending'),
                        count: pendingRows.length,
                        action: showFilter
                          ? h(VerdictFilter, {
                              t,
                              value: filter,
                              counts: { all: num(pending.total), pass: passable, refused: refusedNow },
                              onChange: setFilter,
                            })
                          : null,
                      },
                      h(
                        'div',
                        { className: 'nb-table-wrap' },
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
                      ),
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
                // What the gate decided, for a reader who came back to see what
                // happened. It sits above the lookup because it is the loop's own
                // history; 来路 is a tool for asking about one thing, and a fold
                // under it read as part of it in the rendered page.
                // What the gate decided, for a reader who came back to see what
                // happened. It starts open only when nothing is waiting.
                recentRows.length > 0
                  ? h(
                      Collapsible,
                      { label: t('recent.title'), badge: String(recentRows.length), defaultOpen: pendingRows.length === 0 },
                      h(Recent, { recent: report.gate.recent, t, onChain: (ref, opener) => chainFrom(ref, opener) }),
                    )
                  : null,
                // Anything the store holds can be traced, not only what is
                // waiting: this is where a chain is asked for by name.
                h(
                  Section,
                  { title: t('chain.title') },
                  h(ChainLookup, {
                    t,
                    value: state.chainQuery ?? '',
                    onChange: (value) => store.set({ chainQuery: value }),
                    onSubmit: submitChain,
                  }),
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
                ),
                // The team account, when one is configured. It is its own
                // section and its own document: the loop above is one machine,
                // and this is the thing many machines were merged into.
                h(
                  Section,
                  { title: t('team.title') },
                  h(Team, { team: state.team, t, onLoad: loadTeam }),
                ),
                h(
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
                ),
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
