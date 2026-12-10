window.__ModuleLoader__.load({
  id: '@nebis/dsh',
  factory(require) {
    /**
     * The nebis panel, redrawn.
     *
     * Three decisions shape this file, and each one came out of a review rather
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
     *    no bulk approve: approving opens the summary first — the claim, what
     *    it changes, the evidence, the body that would be written, the command
     *    that will run — and only that panel has the button that merges. The
     *    merge itself is the kernel's `proposal accept`, so the risk table, the
     *    replay gate and the hash fences are the ones that decide, and the page
     *    has no `--force` and no rollback.
     *
     * The other two properties of the first version are still true: the page
     * polls one integer and refetches the report only when that integer moved,
     * and every number it prints came from a JSON document the kernel produced.
     * The page also stays inside its slot: no second application, no second
     * network path, no raw HTML.
     */
    const React = require('react')
    const h = React.createElement
    const NS = 'nebis'
    const REVISION_ROUTE = 'api/nebis/revision'
    const REPORT_ROUTE = 'api/nebis/report'
    const TRACE_ROUTE = 'api/nebis/trace'
    const PROPOSAL_ROUTE = 'api/nebis/proposal'
    const ACTION_ROUTE = 'api/nebis/action'
    const POLL_MS = 1500
    const POLL_ERROR_MS = 5000
    // A percentage over a handful of rows is noise dressed as a fact: "100% of
    // one skill" reads better than "1 of 1". Below this many, the page prints
    // the two numbers instead of the ratio.
    const SMALL_SAMPLE = 5

    const DICTIONARIES = {
      en: {
        'tab.label': 'nebis',
        title: 'nebis',
        subtitle: 'the memory loop, and what is waiting on you',
        'state.live': 'live',
        'state.polling': 'polling',
        'state.due': 'a reflection batch is open',
        'state.updated': 'updated {t}',
        window: 'window',
        'unit.day': 'day',
        'unit.days': 'days',

        'summary.pending': '{n} proposals are waiting for you',
        'summary.none': 'nothing is waiting for you',
        'summary.oldest': 'the oldest has waited {d} {unit}',
        'summary.refused': '{n} would be refused right now',
        'summary.passable': '{n} would pass as they are',
        'summary.clear': 'the gate has no backlog · {merged} merged · {memory} memories active',
        'summary.cmd': 'inspect one: {cmd}',

        'section.flow': 'how the loop is doing',
        'stage.capture': 'capture',
        'stage.reflection': 'reflection',
        'stage.gate': 'gate',
        'stage.consumption': 'consumption',
        'unit.turns': 'turns',
        'unit.batches': 'batches',
        'unit.proposals': 'proposals',
        'unit.skills': 'skills',
        'unit.memories': 'memories',
        'line.learnable': '{n} learnable',
        'line.productive': '{n} productive',
        'line.filed': '{n} filed',
        'line.merged': '{n} merged',
        'line.mergedRate': '{n} merged ({rate})',
        'line.empty': '{n} empty',
        'line.rolled': '{n} rolled back',
        'line.rejected': '{n} rejected',
        'line.read': '{n} read',
        'line.never': '{n} never read',
        'line.memory': '{n} memories active',
        'legend.keep': 'kept',
        'legend.rest': 'the rest',
        'legend.note': 'bar width is a share, not an amount',
        'legend.decided': 'the rate counts every proposal that was decided',
        'flow.stock': 'a backlog: it is not cleared by the window, it waits for a human',
        'flow.stockTitle': '{n} still waiting at the gate',
        'flow.outside': '{n} of them were filed before this window',
        'flow.ratio': '{a} / {b}',

        'section.pending': 'waiting for you',
        'th.verdict': 'if accepted now',
        'th.object': 'what it proposes',
        'th.age': 'waiting',
        'th.id': 'id',
        'pending.wouldPass': 'would pass',
        'pending.none': 'nothing is waiting for you',
        'pending.noClaim': 'no text',
        'scope.skill': 'skill',
        'scope.memory': 'memory',
        'action.add': 'new',
        'action.amend': 'amend',
        'action.retire': 'retire',
        'risk.high': 'high risk',
        'risk.medium': 'medium risk',
        'risk.low': 'low risk',
        'veto.unreadable': 'could not be judged',
        'veto.risk': 'blocked by the risk table',
        'veto.gate': 'blocked by the replay gate',
        'veto.target': 'the target moved',
        'veto.rule': 'blocked by a structural rule',
        'trace.open': 'see where it came from',
        'trace.close': 'hide',
        'trace.claim': 'claim',
        'trace.risk': 'risk',
        'trace.status': 'status',
        'trace.evidence': 'evidence',
        'trace.merge': 'became',
        'trace.reads': 'reads',
        'trace.gaps': 'gaps',
        'trace.observed': 'observed',
        'trace.unobserved': 'not in the retained queue',
        'trace.loading': 'reading the chain…',
        'trace.memory': 'memory',
        'merge.live': 'this body is live',
        'merge.replaced': 'replaced or unknown',
        'hint.cmd': 'run {cmd} in a terminal',
        'th.action': 'action',
        'act.approve': 'approve',
        'act.reject': 'refuse',
        'act.trace': 'see where it came from',
        'act.reading': 'reading the proposal…',
        'act.title.approve': 'approve {id}',
        'act.title.reject': 'refuse {id}',
        'act.claim': 'claim',
        'act.change': 'what it changes',
        'act.evidence': 'evidence',
        'act.body': 'the body that would be written',
        'act.command': 'the command this runs',
        'act.warnings': 'warnings',
        'act.confirm': 'confirm and merge',
        'act.cancel': 'cancel',
        'act.reason': 'your reason — it is stored as your own words, and shown to whoever reads this proposal next',
        'act.confirmReject': 'confirm the refusal',
        'act.busy': 'working…',
        'act.applied': 'merged',
        'act.rejected': 'refused',
        'act.refused': 'the kernel refused it',
        'act.noEvidence': 'no evidence recorded',
        'act.seen': 'seen {n}× ({split})',
        'act.never': 'never observed',
        'act.none': 'nothing to merge',
        'act.summary': '{total} waiting · {passable} would pass now · {refused} would be refused now',

        'section.more': 'more',
        'more.show': 'show',
        'more.hide': 'hide',
        'section.refusals': 'why things were refused',
        'refusals.none': 'nothing has been refused in this window',
        'refusals.unknown': 'unclassified',
        'tone.expected': 'normal filtering',
        'tone.defect': 'the evidence does not line up',
        'tone.policy': 'a structural rule',
        'tone.unknown': 'unclassified',
        'section.history': 'before the retained window',
        'history.none': 'nothing has been pruned yet, so no window has been lost to retention',
        'line.history': '{from} … {to} · {records} turns · {learnable} learnable',
        'section.coverage': 'data coverage',
        'coverage.lower': 'these counts are a lower bound',
        'coverage.queue': 'queue data from {d}',
        'coverage.usage': 'usage records from {d}',
        'section.warnings': 'files that could not be read',

        'section.details': 'technical details',
        'details.kernel': 'kernel',
        'details.revision': 'revision',
        'details.store': 'store',
        'details.scope': 'scope',
        'details.generated': 'generated',
        'details.watcher': 'watcher',
        'details.retention': 'retained',
        'details.retentionValue': 'queue {q}d · replay {r}d · batches {b}d · usage {u}d',
        'details.boundary': 'this is one machine’s data',
        'scope.user': 'user store',
        'scope.project': 'project store',

        loading: 'reading the store…',
        'error.title': 'the store could not be read',
        'error.hint': 'Run `nebis doctor` to see what is wired.',
      },
      zh: {
        'tab.label': 'nebis',
        title: 'nebis',
        subtitle: '记忆闭环 · 等你处理的东西',
        'state.live': '实时更新',
        'state.polling': '轮询中',
        'state.due': '有一个反思批次待处理',
        'state.updated': '更新于 {t}',
        window: '窗口',
        'unit.day': '天',
        'unit.days': '天',

        'summary.pending': '{n} 条提案在等你处理',
        'summary.none': '没有提案在等你处理',
        'summary.oldest': '最老的一条等了 {d} {unit}',
        'summary.refused': '{n} 条现在会被挡下',
        'summary.passable': '{n} 条现在就能通过',
        'summary.clear': '闸门没有积压 · 已合并 {merged} 条 · {memory} 条记忆生效',
        'summary.cmd': '查看一条：{cmd}',

        'section.flow': '循环跑到哪儿了',
        'stage.capture': '采集',
        'stage.reflection': '反思',
        'stage.gate': '闸门',
        'stage.consumption': '消费',
        'unit.turns': '轮对话',
        'unit.batches': '批反思',
        'unit.proposals': '条提案',
        'unit.skills': '条技能',
        'unit.memories': '条记忆',
        'line.learnable': '{n} 条可学',
        'line.productive': '{n} 批有产出',
        'line.filed': '{n} 条已提交',
        'line.merged': '{n} 条已合并',
        'line.mergedRate': '{n} 条已合并（{rate}）',
        'line.empty': '{n} 条空批次',
        'line.rolled': '{n} 条被回滚',
        'line.rejected': '{n} 条被拒绝',
        'line.read': '{n} 条被用过',
        'line.never': '{n} 条没人用',
        'line.memory': '{n} 条记忆生效',
        'legend.keep': '留下',
        'legend.rest': '其余',
        'legend.note': '条宽表示占比，不是绝对数量',
        'legend.decided': '这个比例的分母是已裁决的提案',
        'flow.stock': '这是积压：不随窗口清零，等一次人工裁决',
        'flow.stockTitle': '闸门里还压着 {n} 条',
        'flow.outside': '其中 {n} 条提交于本窗口之前',
        'flow.ratio': '{a} / {b}',

        'section.pending': '等你处理',
        'th.verdict': '现在会怎样',
        'th.object': '它要做什么',
        'th.age': '等了',
        'th.id': '编号',
        'pending.wouldPass': '可以通过',
        'pending.none': '没有东西在等你',
        'pending.noClaim': '没有正文',
        'scope.skill': '技能',
        'scope.memory': '记忆',
        'action.add': '新建',
        'action.amend': '改写',
        'action.retire': '停用',
        'risk.high': '高风险',
        'risk.medium': '中风险',
        'risk.low': '低风险',
        'veto.unreadable': '无法判定',
        'veto.risk': '风险表挡下',
        'veto.gate': '回放闸门挡下',
        'veto.target': '目标已变',
        'veto.rule': '结构性规则挡下',
        'trace.open': '查看来路',
        'trace.close': '收起',
        'trace.claim': '主张',
        'trace.risk': '风险',
        'trace.status': '状态',
        'trace.evidence': '证据',
        'trace.merge': '变成了',
        'trace.reads': '读取',
        'trace.gaps': '缺口',
        'trace.observed': '已被观测',
        'trace.unobserved': '不在保留的队列里',
        'trace.loading': '正在读取这条链…',
        'trace.memory': '记忆',
        'merge.live': '这个正文仍是当前生效的',
        'merge.replaced': '已被替换或未知',
        'hint.cmd': '在终端里运行 {cmd}',
        'th.action': '操作',
        'act.approve': '批准',
        'act.reject': '拒绝',
        'act.trace': '查看来路',
        'act.reading': '正在读取提案…',
        'act.title.approve': '批准 {id}',
        'act.title.reject': '拒绝 {id}',
        'act.claim': '主张',
        'act.change': '会改什么',
        'act.evidence': '证据',
        'act.body': '将写入的正文',
        'act.command': '将运行的命令',
        'act.warnings': '警告',
        'act.confirm': '确认并合并',
        'act.cancel': '取消',
        'act.reason': '你的理由——会以你的话记在提案上，并给下一个读它的人看',
        'act.confirmReject': '确认拒绝',
        'act.busy': '处理中…',
        'act.applied': '已合并',
        'act.rejected': '已拒绝',
        'act.refused': '内核拒绝了这次操作',
        'act.noEvidence': '没有记录证据',
        'act.seen': '已观测 {n} 次（{split}）',
        'act.never': '从未观测到',
        'act.none': '没有可合并的内容',
        'act.summary': '{total} 条待处理 · {passable} 条现在就能通过 · {refused} 条现在会被挡下',

        'section.more': '更多',
        'more.show': '展开',
        'more.hide': '收起',
        'section.refusals': '被拒的原因',
        'refusals.none': '这个窗口内没有拒绝',
        'refusals.unknown': '未能归类',
        'tone.expected': '正常筛选',
        'tone.defect': '证据对不上',
        'tone.policy': '结构性规则',
        'tone.unknown': '未归类',
        'section.history': '保留窗口之前',
        'history.none': '还没有清理过，所以没有窗口因保留策略丢失',
        'line.history': '{from} … {to} · {records} 轮对话 · {learnable} 条可学',
        'section.coverage': '数据覆盖',
        'coverage.lower': '这些数字是下限',
        'coverage.queue': '队列数据从 {d} 起',
        'coverage.usage': '使用记录从 {d} 起',
        'section.warnings': '读不了的文件',

        'section.details': '技术信息',
        'details.kernel': '内核',
        'details.revision': '修订号',
        'details.store': '存储库',
        'details.scope': '范围',
        'details.generated': '生成于',
        'details.watcher': '监视',
        'details.retention': '保留期',
        'details.retentionValue': '队列 {q} 天 · 回放 {r} 天 · 批次 {b} 天 · 使用 {u} 天',
        'details.boundary': '这是一台机器的数据',
        'scope.user': '用户存储库',
        'scope.project': '项目存储库',

        loading: '正在读取存储库…',
        'error.title': '读不到存储库',
        'error.hint': '运行 `nebis doctor` 看接线状态。',
      },
    }

    /**
     * The page's stylesheet.
     *
     * It is a string rather than a style object because a page that can be read
     * at a glance needs `:focus-visible`, a hover state and a dashed border for
     * the one card that must not look like the others — none of which an inline
     * style object can express. It is rendered inside the panel's own element,
     * so it disappears with the panel.
     */
    const CSS = [
      '.nb-page{box-sizing:border-box;min-height:100%;overflow-y:auto;padding:calc(var(--dsh-frame-top-clearance,48px) + 14px) 24px 40px;background:var(--dsw-alias-bg-base,#ffffff);color:var(--dsw-alias-label-primary,#1f2328);font:var(--dsh-content-font-size,14px)/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;}',
      '.nb-inner{max-width:1040px;margin:0 auto;}',
      '.nb-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px;padding-bottom:12px;}',
      '.nb-title{font-size:19px;font-weight:600;margin:0;letter-spacing:-0.01em;}',
      '.nb-sub{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:12.5px;}',
      '.nb-meta{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:16px;}',
      '.nb-chip{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;font-size:11.5px;line-height:19px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);color:var(--dsw-alias-label-secondary,#4b5563);background:var(--dsw-alias-bg-layer-1,#ffffff);}',
      '.nb-chip--warn{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 45%,transparent);color:var(--dsw-alias-state-warn-primary,#d97706);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 10%,transparent);}',
      '.nb-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#16a34a);display:inline-block;}',
      '.nb-dot--off{background:var(--dsw-alias-state-warn-primary,#d97706);}',
      '.nb-card{border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#ffffff);padding:14px 16px;}',
      '.nb-summary{border-left:3px solid var(--dsw-alias-brand-primary,#2563eb);}',
      '.nb-summary--idle{border-left-color:var(--dsw-alias-state-success-primary,#16a34a);}',
      '.nb-summary__title{font-size:16px;font-weight:600;margin:0 0 4px;}',
      '.nb-summary__meta{font-size:12.5px;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-summary__cmd{font-family:var(--dsh-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;color:var(--dsw-alias-label-tertiary,#6b7280);margin-top:6px;}',
      '.nb-section{margin-top:22px;}',
      '.nb-section__head{display:flex;align-items:baseline;gap:8px;margin-bottom:8px;}',
      '.nb-section__title{font-size:13px;font-weight:600;margin:0;}',
      '.nb-section__count{font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-flow{display:flex;flex-wrap:wrap;gap:10px;align-items:stretch;}',
      '.nb-stage{flex:1 1 210px;min-width:196px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#ffffff);padding:11px 13px 12px;}',
      '.nb-stage__label{font-size:11px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);margin:0 0 4px;}',
      '.nb-stage__value{font-size:23px;font-weight:600;line-height:1.15;font-variant-numeric:tabular-nums;display:flex;align-items:baseline;gap:5px;}',
      '.nb-stage__unit{font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-stage__sub{font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563);margin-top:3px;}',
      '.nb-arrow{align-self:center;color:var(--dsw-alias-label-tertiary,#6b7280);font-size:15px;user-select:none;}',
      '.nb-bar{display:flex;height:7px;border-radius:999px;overflow:hidden;background:var(--dsw-alias-bg-layer-2,#f6f7f9);margin-top:9px;}',
      '.nb-bar__seg{height:100%;}',
      '.nb-bar__seg--keep{background:var(--dsw-alias-state-success-primary,#16a34a);}',
      '.nb-bar__seg--loss{background:var(--dsw-alias-border-l2,#d1d5db);}',
      '.nb-bar__seg--warn{background:var(--dsw-alias-state-warn-primary,#d97706);}',
      '.nb-bar__seg--danger{background:var(--dsw-alias-state-error-primary,#dc2626);}',
      '.nb-legend{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-legend__key{display:inline-flex;align-items:center;gap:5px;}',
      '.nb-legend__swatch{width:8px;height:8px;border-radius:2px;display:inline-block;}',
      '.nb-legend__note{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:11px;margin-top:4px;}',
      '.nb-stock{margin-top:10px;border:1px dashed var(--dsw-alias-border-l2,#d1d5db);border-radius:12px;padding:10px 13px;background:var(--dsw-alias-bg-layer-1,#ffffff);display:flex;flex-wrap:wrap;align-items:baseline;gap:8px;}',
      '.nb-stock__value{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums;}',
      '.nb-stock__note{font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-table{width:100%;border-collapse:collapse;font-size:13px;}',
      '.nb-th{text-align:left;font-weight:600;font-size:11.5px;letter-spacing:0.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);padding:0 10px 7px 0;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb);white-space:nowrap;}',
      '.nb-td{padding:11px 10px 11px 0;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb);vertical-align:top;}',
      '.nb-td--id{white-space:nowrap;}',
      '.nb-claim{font-weight:600;overflow-wrap:anywhere;}',
      '.nb-obj{font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563);margin-top:2px;overflow-wrap:anywhere;}',
      '.nb-verdict{display:inline-flex;align-items:center;gap:6px;padding:1px 9px;border-radius:999px;font-size:11.5px;font-weight:600;line-height:19px;border:1px solid transparent;}',
      '.nb-verdict--expected{color:var(--dsw-alias-state-success-primary,#16a34a);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 12%,transparent);}',
      '.nb-verdict--defect{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 12%,transparent);}',
      '.nb-verdict--policy{color:var(--dsw-alias-state-warn-primary,#d97706);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 12%,transparent);}',
      '.nb-verdict--unknown{color:var(--dsw-alias-label-secondary,#4b5563);border-color:var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-2,#f6f7f9);}',
      '.nb-code{font-family:var(--dsh-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;color:var(--dsw-alias-label-tertiary,#6b7280);display:block;margin-top:3px;}',
      '.nb-advice{font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563);margin-top:4px;}',
      '.nb-age{font-variant-numeric:tabular-nums;white-space:nowrap;}',
      '.nb-btn{font:inherit;font-size:12px;color:var(--dsw-alias-brand-primary,#2563eb);background:transparent;border:none;padding:0;cursor:pointer;text-decoration:underline;text-underline-offset:2px;text-align:left;}',
      '.nb-btn:focus-visible,.nb-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px;border-radius:4px;}',
      '.nb-toggle{display:flex;align-items:center;gap:7px;font:inherit;font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-secondary,#4b5563);background:transparent;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:8px;padding:4px 11px;cursor:pointer;}',
      '.nb-toggle:hover{color:var(--dsw-alias-label-primary,#1f2328);border-color:var(--dsw-alias-border-l2,#d1d5db);}',
      '.nb-toggle__mark{font-size:10px;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-panel{margin-top:12px;}',
      '.nb-trace{background:var(--dsw-alias-bg-layer-2,#f6f7f9);border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;padding:11px 13px;display:grid;gap:5px;font-size:12.5px;}',
      '.nb-trace__row{display:grid;grid-template-columns:96px 1fr;gap:10px;}',
      '.nb-trace__key{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:11.5px;}',
      '.nb-trace__value{overflow-wrap:anywhere;}',
      '.nb-note{font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.nb-note--quiet{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:11.5px;}',
      '.nb-empty{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--dsw-alias-label-secondary,#4b5563);padding:9px 0;}',
      '.nb-check{width:16px;height:16px;border-radius:50%;border:1px solid var(--dsw-alias-state-success-primary,#16a34a);color:var(--dsw-alias-state-success-primary,#16a34a);display:inline-flex;align-items:center;justify-content:center;font-size:10px;}',
      '.nb-kv{display:grid;grid-template-columns:132px 1fr;gap:3px 14px;font-size:12px;}',
      '.nb-kv__k{color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-kv__v{font-family:var(--dsh-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);overflow-wrap:anywhere;}',
      '.nb-error{margin-top:14px;padding:11px 13px;border-radius:10px;border:1px solid var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 8%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626);font-size:12.5px;}',
      '.nb-skeleton{display:grid;gap:10px;margin-top:8px;}',
      '.nb-skeleton__row{height:52px;border-radius:12px;background:var(--dsw-alias-bg-layer-2,#f6f7f9);}',
      '.nb-td--actions{white-space:nowrap;}',
      '.nb-actions{display:flex;gap:10px;align-items:center;}',
      '.nb-btn--primary{color:var(--dsw-alias-brand-primary,#2563eb);font-weight:600;}',
      '.nb-btn--danger{color:var(--dsw-alias-state-error-primary,#dc2626);font-weight:600;}',
      '.nb-btn[disabled]{opacity:.55;cursor:default;}',
      '.nb-approve{margin:0;padding:12px 13px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#f6f7f9);display:grid;gap:8px;}',
      '.nb-approve__title{font-size:11px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.nb-approve__claim{font-size:13.5px;font-weight:600;overflow-wrap:anywhere;}',
      '.nb-approve__row{display:grid;grid-template-columns:132px 1fr;gap:3px 14px;font-size:12px;}',
      '.nb-approve__key{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:11.5px;}',
      '.nb-approve__value{overflow-wrap:anywhere;}',
      '.nb-approve__body{font-family:var(--dsh-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;white-space:pre-wrap;margin:0;max-height:220px;overflow:auto;padding:7px 9px;border-radius:7px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#e5e7eb);}',
      '.nb-approve__warnings{display:grid;gap:2px;padding:7px 9px;border-radius:7px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 9%,transparent);}',
      '.nb-approve__error{font-size:12.5px;color:var(--dsw-alias-state-error-primary,#dc2626);}',
      '.nb-approve__actions{display:flex;gap:14px;align-items:center;padding-top:2px;}',
      '.nb-textarea{font:inherit;font-size:12.5px;width:100%;box-sizing:border-box;padding:7px 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2328);resize:vertical;}',
      '.nb-textarea:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:1px;}',
      '.nb-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;}',
    ].join('')

    /** One POST, one JSON document. The envelope is the Host half's contract. */
    function request(route, body) {
      return fetch(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body === undefined ? {} : body),
        credentials: 'same-origin',
      }).then((response) => {
        if (!response.ok && response.status !== 200) {
          return response
            .json()
            .catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
        }
        return response.json().catch(() => ({ ok: false, error: 'the host answered with something that is not JSON' }))
      })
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
        error: null,
        trace: null,
        traceFor: null,
        traceError: null,
        tracing: false,
        // The action a human is in the middle of: which proposal, which verb,
        // the summary it is reading, and what came of it.
        action: null,
      }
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
        patch(patch) {
          state = { ...state, ...patch }
        },
      }
    }

    /** `{name}` substitution for a localized template. */
    function fill(template, params) {
      return String(template).replace(/\{(\w+)\}/g, (whole, key) => (params[key] === undefined ? '' : String(params[key])))
    }

    const formatters = {
      percent: (value) => (typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—'),
      count: (value) => (typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString() : '—'),
      day: (value) => (typeof value === 'string' && value.length >= 10 ? value.slice(0, 10) : '—'),
      time: (value) => {
        if (typeof value !== 'string' || value.length < 16) return '—'
        const when = new Date(value)
        if (Number.isNaN(when.getTime())) return '—'
        return `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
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
     * A ratio, or the two numbers behind it.
     *
     * `100%` of one skill is a rounding trick, not a fact, so a small sample is
     * printed as `1 / 1` instead. The denominator decides which one a reader
     * sees; nothing else changes.
     */
    function ratioText(t, ratio, kept, total) {
      if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return ''
      if (total > 0 && total < SMALL_SAMPLE) {
        return fill(t('flow.ratio'), { a: formatters.count(kept), b: formatters.count(total) })
      }
      return formatters.percent(ratio)
    }

    function Section(props) {
      const { title, count, action, children } = props
      return h(
        'section',
        { className: 'nb-section' },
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
      const { label, t, children, defaultOpen = false } = props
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
          h('span', { className: 'nb-toggle__mark' }, open ? '▾' : '▸'),
          label,
        ),
        open ? children : null,
      )
    }

    function Bar(props) {
      const { segs } = props
      const visible = segs.filter((seg) => seg.frac > 0)
      return h(
        'div',
        { className: 'nb-bar' },
        visible.map((seg, index) =>
          h('div', {
            key: index,
            className: `nb-bar__seg nb-bar__seg--${seg.tone}`,
            style: { width: `${(seg.frac * 100).toFixed(2)}%` },
            title: seg.title ?? null,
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
              h('span', { className: 'nb-legend__swatch', style: { background: swatchOf(seg.tone) } }),
              seg.label,
            ),
          ),
        ),
        note ? h('div', { className: 'nb-legend__note' }, note) : null,
      )
    }

    /**
     * The first card on the page: the answer.
     *
     * Every number here is one the kernel already computed for `nebis report` —
     * the page does not count anything itself, so the card cannot disagree with
     * the terminal.
     */
    function Summary(props) {
      const { report, t } = props
      const pending = report.gate?.pending ?? {}
      const total = num(pending.total)
      const oldest = num(pending.oldestDays)
      const refused = num(pending.refused)
      const passable = num(pending.wouldPass)
      const merged = num(report.gate?.merged?.total)
      const memory = num(report.consumption?.memory?.active)
      const rows = (report.gate?.pending?.rows ?? []).filter((row) => row && row.id)
      const first = rows[0]
      if (total === 0) {
        return h(
          'div',
          { className: 'nb-card nb-summary nb-summary--idle' },
          h('h2', { className: 'nb-summary__title' }, t('summary.none')),
          h('div', { className: 'nb-summary__meta' }, fill(t('summary.clear'), { merged, memory })),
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
        first
          ? h('div', { className: 'nb-summary__cmd' }, fill(t('summary.cmd'), { cmd: `nebis proposal show ${first.id}` }))
          : null,
      )
    }

    /**
     * The loop, as four stages that each show their own split.
     *
     * The stages do not share a unit — turns, batches, proposals, skills — so
     * this is a chain and not a funnel: nothing narrows, and no bar compares two
     * stages to each other. A bar only ever splits one stage's own total.
     */
    function Flow(props) {
      const { report, t } = props
      const capture = report.capture ?? {}
      const reflection = report.reflection ?? {}
      const gate = report.gate ?? {}
      const consumption = report.consumption ?? {}
      const merged = gate.merged ?? {}
      const rejected = gate.rejected ?? {}
      const rolled = gate.rolledBack ?? {}
      const pending = gate.pending ?? {}
      const skills = consumption.skills ?? {}
      const memory = consumption.memory ?? {}
      const batches = reflection.batches ?? {}

      const records = num(capture.records)
      const learnable = num(capture.learnable)
      const closed = num(batches.closed)
      const productive = num(batches.productive)
      const empty = num(batches.empty)
      const filed = num(gate.filed)
      const mergedTotal = num(merged.total)
      const rejectedTotal = num(rejected.total)
      const rolledTotal = num(rolled.total)
      const pendingTotal = num(pending.total)
      const outside = num(pending.outsideWindow)
      const skillTotal = num(skills.total)
      const read = num(skills.read)
      const never = Array.isArray(skills.neverRead) ? skills.neverRead.length : 0

      const decided = mergedTotal + rejectedTotal + rolledTotal
      const share = (part, whole) => (whole > 0 ? part / whole : 0)

      const stages = [
        {
          key: 'capture',
          label: t('stage.capture'),
          value: records,
          unit: t('unit.turns'),
          sub: `${fill(t('line.learnable'), { n: formatters.count(learnable) })} · ${ratioText(t, capture.learnableRate, learnable, records)}`,
          segs: [
            { frac: share(learnable, records), tone: 'keep', label: `${formatters.count(learnable)} ${t('legend.keep')}` },
            { frac: share(records - learnable, records), tone: 'loss', label: t('legend.rest') },
          ],
        },
        {
          key: 'reflection',
          label: t('stage.reflection'),
          value: closed,
          unit: t('unit.batches'),
          sub: fill(t('line.productive'), { n: formatters.count(productive) }),
          segs: [
            {
              frac: share(productive, closed),
              tone: 'keep',
              label: fill(t('line.productive'), { n: formatters.count(productive) }),
            },
            { frac: share(empty, closed), tone: 'loss', label: fill(t('line.empty'), { n: formatters.count(empty) } ) },
          ],
        },
        {
          key: 'gate',
          label: t('stage.gate'),
          value: filed,
          unit: t('unit.proposals'),
          sub: fill(t('line.mergedRate'), {
            n: formatters.count(mergedTotal),
            rate: formatters.percent(merged.acceptRate),
          }),
          segs: [
            { frac: share(mergedTotal, decided), tone: 'keep', label: fill(t('line.merged'), { n: formatters.count(mergedTotal) }) },
            { frac: share(rolledTotal, decided), tone: 'warn', label: fill(t('line.rolled'), { n: formatters.count(rolledTotal) }) },
            { frac: share(rejectedTotal, decided), tone: 'danger', label: fill(t('line.rejected'), { n: formatters.count(rejectedTotal) }) },
          ],
          note: t('legend.decided'),
        },
        {
          key: 'consumption',
          label: t('stage.consumption'),
          value: skillTotal,
          unit: t('unit.skills'),
          sub: `${fill(t('line.read'), { n: formatters.count(read) })} · ${ratioText(t, skills.readRate, read, skillTotal)}`,
          segs: [
            { frac: share(read, skillTotal), tone: 'keep', label: fill(t('line.read'), { n: formatters.count(read) }) },
            { frac: share(never, skillTotal), tone: 'loss', label: fill(t('line.never'), { n: formatters.count(never) }) },
          ],
        },
      ]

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
                  formatters.count(stage.value),
                  h('span', { className: 'nb-stage__unit' }, stage.unit),
                ),
                h('div', { className: 'nb-stage__sub' }, stage.sub),
                h(Bar, { segs: stage.segs }),
                h(Legend, { segs: stage.segs, note: stage.note ?? null }),
              ),
            ),
          ),
        ),
        h(
          'div',
          { className: 'nb-stock' },
          h('span', { className: 'nb-stock__value' }, fill(t('flow.stockTitle'), { n: formatters.count(pendingTotal) })),
          h('span', { className: 'nb-stock__note' }, t('flow.stock')),
          outside > 0 ? h('span', { className: 'nb-stock__note' }, fill(t('flow.outside'), { n: outside })) : null,
        ),
        h('p', { className: 'nb-legend__note' }, t('legend.note')),
      )
    }

    /** The verdict, in the reader's words, with the code beneath it. */
    function Verdict(props) {
      const { row, t } = props
      const veto = row.veto
      if (veto === null || veto === undefined) {
        return h('span', { className: 'nb-verdict nb-verdict--expected' }, t('pending.wouldPass'))
      }
      const tone = typeof veto.tone === 'string' ? veto.tone : 'unknown'
      const label = t(`veto.${veto.type}`) || t(`veto.${tone}`) || String(veto.type ?? '—')
      return h(
        'div',
        null,
        h('span', { className: `nb-verdict nb-verdict--${tone}` }, label),
        h('code', { className: 'nb-code' }, String(veto.code ?? '—')),
        veto.advice ? h('div', { className: 'nb-advice' }, formatters.text(veto.advice, 220)) : null,
      )
    }

    function TracePanel(props) {
      const { trace, error, loading, t } = props
      if (loading) return h('div', { className: 'nb-trace' }, h('div', { className: 'nb-note' }, t('trace.loading')))
      if (error !== null) {
        return h('div', { className: 'nb-trace' }, h('div', { className: 'nb-note' }, error))
      }
      if (trace === null) return null
      if (trace.kind !== 'proposal') {
        return h('pre', { className: 'nb-code', style: { whiteSpace: 'pre-wrap' } }, JSON.stringify(trace.session ?? trace.skill ?? trace, null, 2))
      }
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
      add(t('trace.claim'), formatters.text(trace.proposal?.claim, 400))
      add(
        t('trace.risk'),
        `${formatters.text(trace.proposal?.risk, 20)}${trace.refusal ? ` · ${trace.refusal.category} · ${trace.refusal.code}` : ''}`,
      )
      add(
        t('trace.status'),
        `${formatters.text(trace.proposal?.status, 20)}${trace.proposal?.appliedAt ? ` · ${formatters.text(trace.proposal.appliedAt, 24)}` : ''}`,
      )
      add(
        t('trace.evidence'),
        (trace.evidence ?? []).length === 0
          ? '—'
          : trace.evidence
              .map(
                (entry) =>
                  `${formatters.text(entry.session, 40)} ${entry.signal ?? '?'} ` +
                  `${entry.observed === true ? `(${t('trace.observed')})` : `(${t('trace.unobserved')})`}`,
              )
              .join(' · '),
      )
      if (trace.merge) {
        add(
          t('trace.merge'),
          trace.merge.kind === 'memory'
            ? `${t('trace.memory')} ${trace.merge.id} · ${trace.merge.lifecycle}`
            : `${formatters.text(trace.merge.target, 40)} · ${trace.merge.live === true ? t('merge.live') : t('merge.replaced')}`,
        )
      }
      add(t('trace.reads'), formatters.count(trace.reads?.count))
      return h(
        'div',
        { className: 'nb-trace' },
        rows,
        (trace.gaps ?? []).length > 0
          ? h(
              'div',
              { className: 'nb-trace__row' },
              h('div', { className: 'nb-trace__key' }, t('trace.gaps')),
              h('div', { className: 'nb-trace__value' }, trace.gaps.map((gap, index) => h('div', { key: index }, `· ${formatters.text(gap, 260)}`))),
            )
          : null,
      )
    }

    /**
     * The gate, as a table of things a person can recognise.
     *
     * The verdict comes first because it is the only column that answers "what
     * happens if I say yes". The claim comes next, because a row that shows
     * only `memory` and `w` cannot be told apart from another one. The id is
     * last and small: it is an address, not a title.
     */

    /**
     * The summary a human approves.
     *
     * It is the kernel's own `proposal show`, so the page cannot show a summary
     * the command would not show: what the proposal claims, what it would
     * change, what evidence stands behind it, and the body that would be
     * written. That body is the thing being approved, so it is here in full
     * rather than behind a link.
     *
     * The merge button is deliberately not on the row: a row is a list, and a
     * list that merges on a glance turns the gate into a reflex. The cost of
     * the gate is paid here, in reading, rather than in the absence of a
     * button.
     */
    function ApprovalSummary(props) {
      const { summary, t, busy, onConfirm, onCancel, error } = props
      if (summary === null || summary === undefined) {
        return h(
          'div',
          { className: 'nb-approve' },
          h('div', { className: 'nb-note' }, t('act.reading')),
        )
      }
      const proposal = summary.proposal ?? {}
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
        `${t(`scope.${proposal.scope}`) || proposal.scope || ''} · ${t(`action.${proposal.action}`) || proposal.action || ''}` +
          (proposal.target ? ` · ${proposal.target}` : '') +
          (proposal.risk ? ` · ${t(`risk.${proposal.risk}`) || proposal.risk}` : ''),
      )
      add(
        t('act.evidence'),
        evidence.length === 0
          ? t('act.noEvidence')
          : evidence
              .map((entry, index) => {
                const seen = provenance.find((row) => row?.session === entry?.session && row?.signal === entry?.signal)
                const split = Object.entries(seen?.layers ?? {})
                  .map(([layer, n]) => `${layer} ${n}`)
                  .join(', ')
                const detail = seen === undefined
                  ? ''
                  : Number(seen.observed) > 0
                    ? ` · ${fill(t('act.seen'), { n: seen.observed, split: split || '—' })}`
                    : ` · ${t('act.never')}`
                return `${formatters.text(entry?.session, 40)}:${entry?.step ?? 0}:${entry?.signal ?? '?'}${detail}`
              })
              .join(' · '),
      )
      if (body !== null) {
        add(t('act.body'), h('pre', { className: 'nb-approve__body' }, body))
      }
      add(t('act.command'), h('code', { className: 'nb-code', style: { marginTop: 0 } }, `nebis proposal accept ${proposal.id ?? ''}`))
      return h(
        'div',
        { className: 'nb-approve' },
        h(
          'div',
          { className: 'nb-approve__title' },
          fill(t('act.title.approve'), { id: proposal.id ?? '' }),
        ),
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
        error !== null ? h('div', { className: 'nb-approve__error' }, error) : null,
        h(
          'div',
          { className: 'nb-approve__actions' },
          h(
            'button',
            { type: 'button', className: 'nb-btn nb-btn--primary', disabled: busy ? 'true' : undefined, onClick: onConfirm },
            busy ? t('act.busy') : t('act.confirm'),
          ),
          h('button', { type: 'button', className: 'nb-btn', onClick: onCancel }, t('act.cancel')),
        ),
      )
    }

    /**
     * The refusal form.
     *
     * The reason is the human's own sentence and the kernel stores it as
     * theirs — it is never classified into the kernel's refusal vocabulary —
     * so it is asked for rather than assumed. The next person to read the
     * proposal is the one who benefits from a reason.
     */
    function RefuseForm(props) {
      const { id, reason, t, busy, onReason, onConfirm, onCancel, error } = props
      return h(
        'div',
        { className: 'nb-approve' },
        h('div', { className: 'nb-approve__title' }, fill(t('act.title.reject'), { id: props.id ?? '' })),
        h('div', { className: 'nb-approve__key' }, t('act.reason')),
        h('textarea', {
          className: 'nb-textarea',
          value: reason,
          rows: 3,
          placeholder: t('act.reason'),
          onChange: (event) => onReason(event.target.value),
        }),
        error !== null ? h('div', { className: 'nb-approve__error' }, error) : null,
        h(
          'div',
          { className: 'nb-approve__actions' },
          h(
            'button',
            { type: 'button', className: 'nb-btn nb-btn--danger', disabled: busy ? 'true' : undefined, onClick: onConfirm },
            busy ? t('act.busy') : t('act.confirmReject'),
          ),
          h('button', { type: 'button', className: 'nb-btn', onClick: onCancel }, t('act.cancel')),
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
        onReason,
        onConfirm,
        onCancel,
      } = props
      if (!Array.isArray(rows) || rows.length === 0) {
        return h(
          'div',
          { className: 'nb-empty' },
          h('span', { className: 'nb-check', 'aria-hidden': 'true' }, '✓'),
          h('span', null, t('pending.none')),
        )
      }
      return h(
        'table',
        { className: 'nb-table' },
        h('caption', { className: 'nb-sr-only' }, t('section.pending')),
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
          rows.map((row) => {
            const open = active === row.id
            const acting = action?.id === row.id
            const claim = typeof row.claim === 'string' && row.claim !== '' ? row.claim : null
            const object = [t(`scope.${row.scope}`) || row.scope, t(`action.${row.action}`) || row.action]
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
                    row.risk ? ` · ${t(`risk.${row.risk}`) || row.risk}` : '',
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
                  h('code', { className: 'nb-code', style: { marginTop: 0 } }, formatters.text(row.id, 40)),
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
                        className: 'nb-btn nb-btn--primary',
                        'aria-expanded': acting ? 'true' : 'false',
                        onClick: () => onAction('approve', row.id),
                      },
                      t('act.approve'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'nb-btn nb-btn--danger',
                        'aria-expanded': acting && action?.kind === 'reject' ? 'true' : 'false',
                        onClick: () => onAction('reject', row.id),
                      },
                      t('act.reject'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'nb-btn',
                        'aria-expanded': open ? 'true' : 'false',
                        onClick: () => onTrace(row.id),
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
                      { className: 'nb-td', colSpan: 5 },
                      h(TracePanel, { trace, error: traceError, loading: tracing, t }),
                    ),
                  )
                : null,
              acting
                ? h(
                    'tr',
                    null,
                    h(
                      'td',
                      { className: 'nb-td', colSpan: 5 },
                      action.kind === 'approve'
                        ? h(ApprovalSummary, {
                            summary: action.summary,
                            t,
                            busy: action.busy,
                            error: action.error,
                            onConfirm,
                            onCancel,
                          })
                        : h(RefuseForm, {
                            id: action.id,
                            reason: action.reason,
                            t,
                            busy: action.busy,
                            error: action.error,
                            onReason,
                            onConfirm,
                            onCancel,
                          }),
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
        const group = groups.get(key) ?? { category: key, tone: row.tone, rows: [] }
        group.rows.push(row)
        groups.set(key, group)
      }
      return h(
        'div',
        null,
        Array.from(groups.values()).map((group) =>
          h(
            'div',
            { key: group.category, style: { marginBottom: '10px' } },
            h(
              'div',
              { style: { fontSize: '12.5px', marginBottom: '3px' } },
              h('span', { className: `nb-verdict nb-verdict--${group.tone}` }, t(`tone.${group.tone}`) || group.tone),
              ' ',
              h('span', { style: { color: 'var(--dsw-alias-label-secondary,#4b5563)' } }, group.category),
            ),
            ...group.rows.map((row) =>
              h(
                'div',
                { key: row.code, style: { padding: '3px 0' } },
                h('code', { className: 'nb-code', style: { display: 'inline', marginTop: 0 } }, String(row.code)),
                h('span', { className: 'nb-note' }, ` ×${row.count}`),
                row.advice ? h('div', { className: 'nb-note' }, formatters.text(row.advice, 220)) : null,
              ),
            ),
          ),
        ),
        unclassified > 0 ? h('div', { className: 'nb-note' }, `${t('refusals.unknown')} ×${unclassified}`) : null,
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
            if (!revision.ok) throw new Error(revision.error || 'the host did not answer the revision route')
            const meta = revision.value ?? {}
            store.set({ meta })
            const now = store.get()
            // Three reasons to refetch: the store moved, the page is cold, or there
            // is no watcher to move the revision at all — the third is what stops a
            // store that cannot be watched from freezing the page forever.
            const unwatched = meta.watching === false && ticks % 4 === 0
            ticks += 1
            // The language is part of the answer: the sentences in the document
            // are written in the reader's language, so a report fetched for one
            // language cannot answer a question asked in another.
            const locale = localeOf()
            const due =
              meta.revision !== lastRevision || now.report === null || unwatched || locale !== lastLocale
            if (due) {
              const report = await request(REPORT_ROUTE, locale === null ? {} : { locale })
              if (report.ok) {
                // The revision the answer *describes*, not the one asked at: a
                // throttled answer describes an older revision, and recording the
                // request's revision would stop the next poll noticing the gap.
                lastRevision = typeof report.revision === 'number' ? report.revision : meta.revision
                lastLocale = locale
                store.set({ phase: 'ready', report: report.value, error: null })
                failures = 0
              } else {
                // A kernel refusal ("no store yet") is a state to render, not a
                // blank page: keep any report already on screen and show why. The
                // revision is deliberately *not* recorded, so the next tick retries
                // — one bad minute used to freeze the page until the store changed.
                failures += 1
                store.set({ phase: now.report === null ? 'error' : 'ready', error: report.error ?? 'report failed' })
              }
            } else if (now.error !== null || now.phase !== 'ready') {
              // A healthy revision poll clears a banner left by an earlier failure.
              store.set({ phase: now.report === null ? 'loading' : 'ready', error: null })
            }
            schedule(failures > 0 ? POLL_ERROR_MS : POLL_MS)
          } catch (err) {
            failures += 1
            store.set({ phase: current.report === null ? 'error' : 'ready', error: String((err && err.message) || err) })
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

      /**
       * Start an action on one proposal.
       *
       * The summary is read first, because approving is a decision about a
       * document: the page fetches the same `proposal show` the terminal would
       * print, and the button that applies it only appears once that document
       * is on screen.
       */
      const openAction = async (kind, id) => {
        const current = store.get()
        if (current.action?.id === id) {
          store.set({ action: null })
          return
        }
        store.set({
          action: { kind, id, summary: null, loading: kind === 'approve', busy: false, error: null, reason: '', result: null },
          trace: null,
          traceError: null,
          tracing: false,
          traceFor: null,
        })
        if (kind !== 'approve') return
        try {
          const answer = await request(PROPOSAL_ROUTE, localeOf() === null ? { id } : { id, locale: localeOf() })
          const action = store.get().action
          if (action === null || action.id !== id) return
          if (answer.ok) store.set({ action: { ...action, summary: answer.value, loading: false } })
          else store.set({ action: { ...action, loading: false, error: answer.error ?? 'the proposal could not be read' } })
        } catch (err) {
          const action = store.get().action
          if (action === null || action.id !== id) return
          store.set({ action: { ...action, loading: false, error: String((err && err.message) || err) } })
        }
      }

      /** Apply or refuse, with whatever the human confirmed. */
      const runAction = async () => {
        const action = store.get().action
        if (action === null || action.busy) return
        store.set({ action: { ...action, busy: true, error: null } })
        const body = { action: action.kind === 'approve' ? 'accept' : 'reject', id: action.id, reason: action.reason }
        if (localeOf() !== null) body.locale = localeOf()
        try {
          const answer = await request(ACTION_ROUTE, body)
          const current = store.get().action
          if (current === null || current.id !== action.id) return
          if (answer.ok) {
            store.set({ action: { ...current, busy: false, result: answer.value ?? {}, error: null } })
          } else {
            // The kernel's refusal is the answer, and it is a sentence worth
            // showing: "this one is already merged" is not a page failure.
            store.set({ action: { ...current, busy: false, error: answer.error ?? t('act.refused') } })
          }
        } catch (err) {
          const current = store.get().action
          if (current === null || current.id !== action.id) return
          store.set({ action: { ...current, busy: false, error: String((err && err.message) || err) } })
        }
      }

      const closeAction = () => store.set({ action: null })

      const setReason = (reason) => {
        const action = store.get().action
        if (action === null) return
        store.set({ action: { ...action, reason } })
      }

      const openTrace = async (ref) => {
        // The same row twice closes it: the trace opens in place, under the row
        // that asked for it, so it keeps the context it belongs to.
        if (store.get().traceFor === ref) {
          store.set({ trace: null, traceError: null, tracing: false, traceFor: null })
          return
        }
        store.set({ tracing: true, trace: null, traceFor: ref, traceError: null, action: null })
        try {
          const answer = await request(TRACE_ROUTE, localeOf() === null ? { ref } : { ref, locale: localeOf() })
          if (answer.ok) store.set({ tracing: false, trace: answer.value, traceError: null })
          else store.set({ tracing: false, trace: null, traceError: answer.error ?? 'trace failed' })
        } catch (err) {
          store.set({ tracing: false, trace: null, traceError: String((err && err.message) || err) })
        }
      }

      const report = state.report
      const meta = state.meta ?? {}
      const live = Boolean(meta.watching)
      const pendingRows = report?.gate?.pending?.rows ?? []
      const retention = report?.retention ?? {}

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
            { className: 'nb-meta', role: 'status', 'aria-live': 'polite' },
            h(
              'span',
              { className: 'nb-chip' },
              h('span', { className: live ? 'nb-dot' : 'nb-dot nb-dot--off' }),
              live ? t('state.live') : t('state.polling'),
            ),
            report
              ? h('span', { className: 'nb-chip' }, `${t('window')} ${formatters.count(report.days)} ${t('unit.days')}`)
              : null,
            report
              ? h('span', { className: 'nb-chip' }, fill(t('state.updated'), { t: formatters.time(report.generatedAt) }))
              : null,
            meta.due ? h('span', { className: 'nb-chip nb-chip--warn' }, t('state.due')) : null,
          ),
          state.error !== null
            ? h(
                'div',
                { className: 'nb-error' },
                h('div', { style: { fontWeight: 600 } }, t('error.title')),
                h('div', null, formatters.text(state.error, 400)),
                state.report === null ? h('div', { className: 'nb-note' }, t('error.hint')) : null,
              )
            : null,
          state.phase === 'loading' && report === null
            ? h(
                'div',
                { className: 'nb-skeleton', 'aria-busy': 'true' },
                h('div', { className: 'nb-skeleton__row' }),
                h('div', { className: 'nb-skeleton__row' }),
                h('div', { className: 'nb-skeleton__row' }),
              )
            : null,
          report
            ? h(
                React.Fragment,
                null,
                h(Summary, { report, t }),
                h(Section, { title: t('section.flow') }, h(Flow, { report, t })),
                h(
                  Section,
                  { title: t('section.pending'), count: pendingRows.length },
                  h(Pending, {
                    rows: pendingRows,
                    t,
                    onTrace: openTrace,
                    onAction: openAction,
                    active: state.traceFor,
                    trace: state.trace,
                    tracing: state.tracing,
                    traceError: state.traceError,
                    action: state.action,
                    onReason: setReason,
                    onConfirm: runAction,
                    onCancel: closeAction,
                  }),
                ),
                h(
                  Collapsible,
                  { label: t('section.more'), t },
                  h(
                    Section,
                    { key: 'refusals', title: t('section.refusals') },
                    h(Refusals, { rejected: report.gate?.rejected ?? {}, t }),
                  ),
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
                  report.coverage && (report.coverage.queue?.complete === false || report.coverage.usage?.complete === false)
                    ? h(
                        Section,
                        { key: 'coverage', title: t('section.coverage') },
                        h(
                          'div',
                          { className: 'nb-note' },
                          h('div', null, t('coverage.lower')),
                          h(
                            'div',
                            null,
                            report.coverage.queue?.complete === false
                              ? fill(t('coverage.queue'), { d: formatters.day(report.coverage.queue?.firstDay) })
                              : null,
                          ),
                          h(
                            'div',
                            null,
                            report.coverage.usage?.complete === false
                              ? fill(t('coverage.usage'), { d: formatters.day(report.coverage.usage?.first) })
                              : null,
                          ),
                        ),
                      )
                    : null,
                  (report.warnings ?? []).length > 0
                    ? h(
                        Section,
                        { key: 'warnings', title: t('section.warnings') },
                        ...report.warnings.map((line, index) => h('div', { key: index, className: 'nb-note' }, `· ${formatters.text(line, 260)}`)),
                      )
                    : null,
                ),
                h(
                  Collapsible,
                  { label: t('section.details'), t },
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
                    h('div', { className: 'nb-kv__v' }, t(`scope.${report.store?.scope}`) || report.store?.scope || '—'),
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
                  ),
                  h('p', { className: 'nb-note nb-note--quiet' }, t('details.boundary')),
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
