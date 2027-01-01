/**
 * Client-side state, i18n and shared helpers for the offline asset library.
 */
export interface AssetsClientCoreDeps {
  parseTagInputValue: (raw: unknown) => string[]
  isExpiredOn: (validUntil: unknown, today?: string) => boolean
}

export function buildAssetsClientCore({ parseTagInputValue, isExpiredOn }: AssetsClientCoreDeps) {
  return `(function () {
  var raw = document.getElementById('nebis-data').textContent;
  var bundle = JSON.parse(raw);
  var realData = bundle.real;
  var exampleData = bundle.example;
  var mode = bundle.initialMode === 'example' ? 'example' : 'real';
  var locale = (mode === 'example' ? exampleData.locale : realData.locale) === 'zh' ? 'zh' : 'en';

  var T = locale === 'zh' ? {
    title: 'AI 资产库',
    realBadge: '真实本地库',
    exampleBadge: '示例预览',
    exampleBanner: '当前正在查看内置示例数据（非真实存储），用于演示研发与职能部门的资产库体验。',
    switchToExample: '体验完整示例',
    switchToReal: '切回真实库',
    addManual: '+ 手动记一条',
    importBtn: '导入对话',
    monthlyCard: '月度资产卡',
    statTotal: '已沉淀资产',
    statTotalSub: function (r, p) { return r + ' 条经验 · ' + p + ' 个模板'; },
    statReuse: function (d) { return '近 ' + d + ' 天复用'; },
    statReuseSub: function (t, memReads) { return '累计 ' + t + ' 次' + (memReads > 0 ? ' · 汇总记忆读取 ' + memReads + ' 次（不计入复用）' : ''); },
    statPending: '待沉淀线索',
    statPendingSub: '来自对话纠偏与提案',
    statVerified: '已有核验依据',
    statVerifiedSub: function (t) { return '共 ' + t + ' 条资产'; },
    tabAssets: '我的资产',
    tabPending: '待沉淀',
    tabTeam: '团队与流转',
    tabHealth: '健康与冲突',
    tabControlPlane: '安全控制面',
    cpPreset: '安全预设',
    cpEnforcementTier: '执行层级',
    cpPinnedSkills: '已锁定技能',
    cpQuarantinedSkills: '已隔离技能',
    cpObservedViolations: '观测到违规',
    cpEmpty: '当前存储中没有可展示的技能。',
    cpColSkill: '技能',
    cpColScope: '作用域',
    cpColAdmission: '准入',
    cpColLock: '锁定',
    cpColCapability: '能力',
    cpColDeps: '依赖（确定/启发）',
    cpColRuntime: '运行一致性',
    cpColAdvisories: '告警',
    cpColQuarantine: '隔离状态',
    cpColActions: '操作',
    cpQuarantineAction: '隔离',
    cpUnquarantineAction: '解除隔离',
    cpQuarantined: '已隔离',
    cpNotQuarantined: '正常',
    cpReasonPlaceholder: '填写原因（必填，最多 300 字符）',
    cpPreview: '预览变更',
    cpConfirm: '确认写入',
    cpNeedReason: '请填写原因（1-300 字符）',
    cpPreviewTitle: '隔离变更预览',
    cpOfflineHint: '离线只读模式：复制命令后在终端执行。',
    healthTitle: '技能健康',
    conflictsTitle: '规则冲突',
    healthEmpty: '当前无已知冲突或失效技能',
    healthReads: function (s, f, c) { return '读取 ' + s + ' 次 · S1 ' + f + ' · 显式纠正 ' + c; },
    healthAlert: function (h, c) { return '健康告警 ' + h + ' 条 · 规则冲突 ' + c + ' 条'; },
    viewHealth: '查看健康与冲突',
    copyGovernance: '复制治理命令',
    conflictsSummaryLabel: function (reason) { return reason === 'different-values' ? '不同取值' : '互相矛盾'; },
    cats: { all: '全部', dev: '开发', doc: '文档', review: '审核', comms: '沟通', general: '通用' },
    kinds: { all: '全部类型', rule: '经验 / 口径', playbook: '模板 / 流程' },
    searchPh: '搜索标题或正文…',
    kindRule: '经验',
    kindPlaybook: '模板',
    tiers: { T3: '实测通过', T2: '案例已验', T1: '有据可查', T0: '人工直录' },
    previewDraft: '预览待落盘',
    reuseFmt: function (n, last) { return '复用 ' + n + ' 次' + (last ? ' · 最近 ' + last : ''); },
    copyAi: '复制给 AI',
    copied: '已复制，可直接粘贴给任意 AI 对话',
    details: '详情',
    collapse: '收起',
    beforeLabel: '之前（AI 原回答）',
    afterLabel: '之后（期望回答）',
    auditSummary: '信任与审计信息',
    undo: '撤销',
    removeDraft: '移除预览项',
    downloadDraft: '下载草案 JSON',
    copyCmd: '复制命令',
    acceptBtn: '收进资产库',
    deferBtn: '稍后再说',
    dismissBtn: '不需要',
    askAiRefine: '复制给 AI 提炼',
    titleLabel: '一句话标题',
    bodyLabel: '可复用正文 / 约束',
    catLabel: '适用场景',
    kindLabel: '资产类型',
    beforeOpt: '之前示例（可选，原回答哪里不好）',
    afterOpt: '之后示例（可选，期望的回答）',
    saveDraft: '保存到预览资产库',
    cancel: '取消',
    manualTitle: '手动记一条资产',
    manualHint: '适用于任何封闭或网页端 AI。当前为离线预览页，保存后可下载 JSON 并用 nebis import --file <文件> --draft --write 落盘。',
    importTitle: '粘贴对话快速提炼',
    importHint: '把来自 WorkBuddy、网页端或其他 AI 的对话片段粘在下面，作为待沉淀线索加入列表。',
    importLabel: '对话片段',
    importPh: '粘贴你纠正 AI 的那段话，或整段对话…',
    importHost: '来源工具（可选）',
    importSubmit: '加入待沉淀',
    emptyAssetsTitle: '还没有匹配的资产',
    emptyAssetsDesc: '可以先切到「待沉淀」看看对话线索，或点右上角「+ 手动记一条」 / 「体验完整示例」。',
    emptyPendingTitle: '当前没有待沉淀线索',
    emptyPendingDesc: '当你在使用 AI 过程中反复纠正同一件事，这里会自动收集并提示沉淀。',
    teamShareable: '可推荐给团队的资产',
    teamCatalog: '团队资产库',
    teamImport: '引入到我的库',
    teamCopyCard: '复制分享卡',
    teamNotConfiguredTitle: '尚未配置团队资产目录',
    teamNotConfiguredDesc: '设置 NEBIS_TEAM_DIR 或在 .nebis/config.json 配置 TEAM_DIR 后，这里会显示团队共享的模板与经验。',
    teamEmptyTitle: '团队目录暂无已发布资产',
    mgrSummary: '效能与审计概览（管理者视图）',
    digestTitle: '我的 AI 资产月报',
    digestCopyMd: '复制 Markdown 汇报',
    digestPrint: '打印 / 存为 PDF',
    digestTopTitle: '高频复用 TOP 3',
    close: '关闭',
    toastAdded: '已收进资产库（仅当前页面预览）',
    toastRemoved: '已移出当前列表',
    toastUndone: '已撤销操作',
    toastImported: '已加入「待沉淀」列表',
    toastTeamImported: '已引入到「我的资产」（预览）',
    today: '今天',
    yesterday: '昨天',
    daysAgo: function (d) { return d + ' 天前'; },
    previewNote: '离线预览页 · 不联网 · 不直接改动 .nebis/',
    liveNote: '本机写回模式（仅限本机）· 操作将直接写入 .nebis/（不自动合入待审草稿）',
    needTitleBody: '请填写标题和正文',
    needPaste: '请先粘贴一段对话内容',
    evidenceTitle: '依据来源',
    noEvidence: '暂无关联会话记录',
    whenLabel: '适用',
    notWhenLabel: '不适用',
    validUntilLabel: '有效至',
    expiredLabel: '已过期',
    tagsLabel: '标签',
    exportPreview: '预览导出',
    exportPreparing: '生成预览中…',
    exportNow: '确认导出',
    exporting: '导出中…',
    exportPreviewFailed: '生成导出预览失败：',
    exportBlocked: '计划中有冲突或错误，无法确认导出。请先解决下列路径。',
    exportNoPlan: '没有需要写入的变更。',
    exportMemoryWrite: function (n) { return '将刷新 nebis-memory（' + n + ' 条有效记忆）'; },
    exportMemoryRemove: '将移除 nebis-memory（没有有效记忆）',
    exportMemoryCurrent: 'nebis-memory 已是最新',
    exportIndexWrite: function (n) { return '将刷新 nebis-index（' + n + ' 个按需技能）'; },
    exportIndexRemove: '将移除 nebis-index（没有按需技能）',
    exportIndexCurrent: 'nebis-index 已是最新',
    exportActions: { create: '新增链接', remove: '移除链接', conflict: '冲突（不覆盖）', error: '错误（未写入）', skip: '跳过', missing: '未链接', unchanged: '无变化' },
    saving: '写入中…',
    saveProposal: '写入待审提案',
    liveManualHint: '本机写回模式：保存后将写入本地 .nebis/ 待审队列（不会自动合入），可在「待沉淀」核验采纳。',
    proposalLockedNote: '待审提案原文在页面内只读，确认无误后点击「收进资产库」经闸门核验采纳。',
    acceptRefreshed: '已采纳并刷新 nebis-memory',
    acceptNoExport: '已采纳写入存储（可点右上角「预览导出」同步宿主）',
    exportDone: function (summary) { return '导出完成：' + summary; },
    exportNoChange: '导出无变更（已是最新）',
    invalidTag: function (tag) { return '标签格式无效（仅支持英文小写、数字和连字符，1-24 位）：' + tag; },
    tooManyTags: '标签最多 8 个',
    tabAudit: '审计与退场',
    versionsTitle: '版本历史与 Diff',
    versionCurrent: '当前版本',
    versionRecorded: function (tier, n) { return tier + ' · 证据 ' + n; },
    versionReplay: function (id, verdict) { return 'Replay ' + (id || '—') + ' · ' + (verdict || 'n/a'); },
    noVersions: '暂无历史版本',
    auditHistoryTitle: '审计与回滚候选',
    auditEmpty: '当前没有审计条目或退场建议',
    auditStale: 'STALE',
    auditForced: 'FORCED',
    auditCandidateCount: function (n) { return '可回滚候选 ' + n + ' 条'; },
    previewRollback: '预览回滚',
    confirmRollback: '确认回滚',
    previewGovern: '预览治理',
    confirmGovern: '确认写回',
    governPreviewTitle: '治理变更预览',
    governReason: '原因',
    governanceHistoryTitle: '治理历史',
  } : {
    title: 'AI Asset Library',
    realBadge: 'Local store',
    exampleBadge: 'Sample preview',
    exampleBanner: 'Showing built-in sample data (not your real store) to preview engineering and non-engineering workflows.',
    switchToExample: 'Try sample data',
    switchToReal: 'Back to real store',
    addManual: '+ Add manually',
    importBtn: 'Import chat',
    monthlyCard: 'Monthly card',
    statTotal: 'Saved assets',
    statTotalSub: function (r, p) { return r + ' rules · ' + p + ' playbooks'; },
    statReuse: function (d) { return 'Reuses (' + d + 'd)'; },
    statReuseSub: function (t, memReads) { return t + ' total' + (memReads > 0 ? ' · ' + memReads + ' aggregate memory reads, not counted as reuse' : ''); },
    statPending: 'To capture',
    statPendingSub: 'From corrections & proposals',
    statVerified: 'Verified',
    statVerifiedSub: function (t) { return 'of ' + t + ' total'; },
    tabAssets: 'My assets',
    tabPending: 'To capture',
    tabTeam: 'Team & share',
    tabHealth: 'Health & conflicts',
    tabControlPlane: 'Control Plane',
    cpPreset: 'Preset',
    cpEnforcementTier: 'Enforcement tier',
    cpPinnedSkills: 'Pinned skills',
    cpQuarantinedSkills: 'Quarantined skills',
    cpObservedViolations: 'Observed violations',
    cpEmpty: 'No skills in the store to display.',
    cpColSkill: 'Skill',
    cpColScope: 'Scope',
    cpColAdmission: 'Admission',
    cpColLock: 'Lock',
    cpColCapability: 'Capabilities',
    cpColDeps: 'Deps (det / heuristic)',
    cpColRuntime: 'Runtime conformance',
    cpColAdvisories: 'Advisories',
    cpColQuarantine: 'Quarantine',
    cpColActions: 'Actions',
    cpQuarantineAction: 'Quarantine',
    cpUnquarantineAction: 'Unquarantine',
    cpQuarantined: 'Quarantined',
    cpNotQuarantined: 'Active',
    cpReasonPlaceholder: 'Reason (required, max 300 chars)',
    cpPreview: 'Preview change',
    cpConfirm: 'Confirm write',
    cpNeedReason: 'Please enter a reason (1-300 chars)',
    cpPreviewTitle: 'Quarantine change preview',
    cpOfflineHint: 'Read-only offline mode: copy the command and run it in a terminal.',
    healthTitle: 'Skill health',
    conflictsTitle: 'Rule conflicts',
    healthEmpty: 'No known conflicts or unhealthy skills',
    healthReads: function (s, f, c) { return s + ' reads · S1 ' + f + ' · explicit corrections ' + c; },
    healthAlert: function (h, c) { return h + ' health alert(s) · ' + c + ' rule conflict(s)'; },
    viewHealth: 'View health & conflicts',
    copyGovernance: 'Copy command',
    conflictsSummaryLabel: function (reason) { return reason === 'different-values' ? 'different values' : 'opposite requirements'; },
    cats: { all: 'All', dev: 'Dev', doc: 'Docs', review: 'Review', comms: 'Comms', general: 'General' },
    kinds: { all: 'All types', rule: 'Rules', playbook: 'Playbooks' },
    searchPh: 'Search title or body…',
    kindRule: 'Rule',
    kindPlaybook: 'Playbook',
    tiers: { T3: 'Replay tested', T2: 'Case reviewed', T1: 'Observed', T0: 'Self-authored' },
    previewDraft: 'Preview draft',
    reuseFmt: function (n, last) { return 'Reused ' + n + 'x' + (last ? ' · ' + last : ''); },
    copyAi: 'Copy for AI',
    copied: 'Copied — paste into any AI chat',
    details: 'Details',
    collapse: 'Hide',
    beforeLabel: 'Before (original)',
    afterLabel: 'After (expected)',
    auditSummary: 'Trust & audit details',
    undo: 'Undo',
    removeDraft: 'Remove preview item',
    downloadDraft: 'Download draft JSON',
    copyCmd: 'Copy command',
    acceptBtn: 'Save to library',
    deferBtn: 'Later',
    dismissBtn: 'Dismiss',
    askAiRefine: 'Copy refine prompt',
    titleLabel: 'Short title',
    bodyLabel: 'Reusable rule or playbook',
    catLabel: 'Category',
    kindLabel: 'Type',
    beforeOpt: 'Before example (optional)',
    afterOpt: 'After example (optional)',
    saveDraft: 'Save to preview library',
    cancel: 'Cancel',
    manualTitle: 'Add an asset manually',
    manualHint: 'Works for any closed or web-based AI tool. Offline preview — download the JSON draft to persist.',
    importTitle: 'Paste a chat snippet',
    importHint: 'Paste a correction or excerpt from any AI chat to queue it under "To capture".',
    importLabel: 'Chat excerpt',
    importPh: 'Paste the correction or conversation snippet…',
    importHost: 'Source tool (optional)',
    importSubmit: 'Add to capture queue',
    emptyAssetsTitle: 'No matching assets',
    emptyAssetsDesc: 'Check "To capture", click "+ Add manually", or try the sample dataset.',
    emptyPendingTitle: 'Nothing waiting to capture',
    emptyPendingDesc: 'Repeated corrections from your AI sessions will show up here.',
    teamShareable: 'Ready to share with your team',
    teamCatalog: 'Team asset catalog',
    teamImport: 'Add to my library',
    teamCopyCard: 'Copy share card',
    teamNotConfiguredTitle: 'No team directory configured',
    teamNotConfiguredDesc: 'Set NEBIS_TEAM_DIR or TEAM_DIR in .nebis/config.json to browse shared team assets.',
    teamEmptyTitle: 'No published team assets yet',
    mgrSummary: 'Metrics & audit overview (manager view)',
    digestTitle: 'My AI Asset Summary',
    digestCopyMd: 'Copy Markdown summary',
    digestPrint: 'Print / Save PDF',
    digestTopTitle: 'Most reused (Top 3)',
    close: 'Close',
    toastAdded: 'Saved to library (preview only)',
    toastRemoved: 'Removed from list',
    toastUndone: 'Undone',
    toastImported: 'Added to "To capture"',
    toastTeamImported: 'Added to "My assets" (preview)',
    today: 'today',
    yesterday: 'yesterday',
    daysAgo: function (d) { return d + 'd ago'; },
    previewNote: 'Offline preview · No network · Does not modify .nebis/',
    liveNote: 'Local write-back mode (loopback only) · writes directly to .nebis/',
    needTitleBody: 'Please enter both title and body',
    needPaste: 'Please paste some text first',
    evidenceTitle: 'Evidence',
    noEvidence: 'No linked session evidence',
    whenLabel: 'When',
    notWhenLabel: 'Not when',
    validUntilLabel: 'Valid until',
    expiredLabel: 'Expired',
    tagsLabel: 'Tags',
    exportPreview: 'Preview export',
    exportPreparing: 'Preparing preview…',
    exportNow: 'Export now',
    exporting: 'Exporting…',
    exportPreviewFailed: 'Export preview failed: ',
    exportBlocked: 'The plan has conflicts or errors, so export is disabled. Resolve the paths below first.',
    exportNoPlan: 'No changes to apply.',
    exportMemoryWrite: function (n) { return 'Update nebis-memory (' + n + ' active entries)'; },
    exportMemoryRemove: 'Remove nebis-memory (no active memory)',
    exportMemoryCurrent: 'nebis-memory is up to date',
    exportIndexWrite: function (n) { return 'Update nebis-index (' + n + ' on-demand skills)'; },
    exportIndexRemove: 'Remove nebis-index (no on-demand skills)',
    exportIndexCurrent: 'nebis-index is up to date',
    exportActions: { create: 'create link', remove: 'remove link', conflict: 'conflict (no overwrite)', error: 'error (not written)', skip: 'skip', missing: 'not linked', unchanged: 'unchanged' },
    saving: 'Saving…',
    saveProposal: 'Save pending proposal',
    liveManualHint: 'Local write-back mode: saves a pending proposal in .nebis/ (never auto-merges). Review and accept under "To capture".',
    proposalLockedNote: 'Pending proposals are read-only here; click "Save to library" to verify and accept through the gate.',
    acceptRefreshed: 'Accepted and refreshed nebis-memory',
    acceptNoExport: 'Accepted into store (use "Preview export" to sync hosts)',
    exportDone: function (summary) { return 'Exported: ' + summary; },
    exportNoChange: 'Export unchanged (already up to date)',
    invalidTag: function (tag) { return 'Invalid tag (lowercase letters, digits, hyphens, 1-24 chars): ' + tag; },
    tooManyTags: 'At most 8 tags are allowed',
    tabAudit: 'Audit & retirement',
    versionsTitle: 'Version history & diff',
    versionCurrent: 'Current version',
    versionRecorded: function (tier, n) { return tier + ' · ' + n + ' evidence'; },
    versionReplay: function (id, verdict) { return 'Replay ' + (id || '—') + ' · ' + (verdict || 'n/a'); },
    noVersions: 'No version history yet',
    auditHistoryTitle: 'Audit & rollback candidates',
    auditEmpty: 'No audit entries or retirement suggestions',
    auditStale: 'STALE',
    auditForced: 'FORCED',
    auditCandidateCount: function (n) { return n + ' rollback candidate(s)'; },
    previewRollback: 'Preview rollback',
    confirmRollback: 'Confirm rollback',
    previewGovern: 'Preview governance',
    confirmGovern: 'Confirm write',
    governPreviewTitle: 'Governance change preview',
    governReason: 'Reason',
    governanceHistoryTitle: 'Governance history',
  };

  function clone(x) { return JSON.parse(JSON.stringify(x)); }

  var state = {
    tab: 'assets',
    cat: 'all',
    kind: 'all',
    query: '',
    openIds: {},
    deferredIds: {},
    stores: {
      real: clone(realData),
      example: clone(exampleData),
    },
    undoFn: null,
    toastTimer: null,
    savingManual: false,
    exportPlan: null,
    exportPreparing: false,
    exporting: false,
    governPreview: null,
    rollbackPreview: null,
    quarantineReasons: {},
    quarantinePreview: null,
    busy: false,
  };

  function todayIso() {
    return new Date().toISOString().slice(0, 10);
  }
  var TAG_RE = /^[a-z][a-z0-9:-]{0,23}$/;
  var parseTagsInput = ${parseTagInputValue.toString()};
  var isPastDay = ${isExpiredOn.toString()};
  function validateTags(tags) {
    if (tags.length > 8) return T.tooManyTags;
    for (var i = 0; i < tags.length; i += 1) {
      if (!TAG_RE.test(tags[i])) return T.invalidTag(tags[i]);
    }
    return null;
  }
  function renderBounds(item) {
    var hasTags = Boolean(item && Array.isArray(item.tags) && item.tags.length);
    if (!item || (!item.when && !item.notWhen && !item.validUntil && !hasTags)) return null;
    var sep = locale === 'zh' ? '：' : ': ';
    var chips = [];
    if (item.when) chips.push(el('span', { class: 'bound-chip when', text: T.whenLabel + sep + item.when }));
    if (item.notWhen) chips.push(el('span', { class: 'bound-chip not-when', text: T.notWhenLabel + sep + item.notWhen }));
    if (item.validUntil) {
      var expired = isPastDay(item.validUntil, todayIso());
      chips.push(el('span', {
        class: 'bound-chip ' + (expired ? 'expired' : 'valid-until'),
        text: (expired ? T.expiredLabel + ' · ' : '') + T.validUntilLabel + ' ' + item.validUntil,
      }));
    }
    if (hasTags) {
      item.tags.forEach(function (tag) {
        chips.push(el('span', { class: 'bound-chip tag', text: '#' + tag }));
      });
    }
    return el('div', { class: 'bounds-row' }, chips);
  }
  function syncManualModeUi() {
    var hint = document.getElementById('m-hint');
    var saveBtn = document.getElementById('m-save');
    if (hint) hint.textContent = bridge() ? T.liveManualHint : T.manualHint;
    if (saveBtn && !state.savingManual) saveBtn.textContent = bridge() ? T.saveProposal : T.saveDraft;
  }
  function syncManualKindUi() {
    var mKind = document.getElementById('m-kind');
    var wrap = document.getElementById('m-bounds-wrap');
    if (wrap && mKind) wrap.style.display = mKind.value === 'playbook' ? 'none' : '';
  }

  function exportResultSummary(res) {
    var parts = [];
    if (res && res.memory && res.memory.written) parts.push('nebis-memory');
    if (res && res.memory && res.memory.removed) parts.push(locale === 'zh' ? '移除 nebis-memory' : 'removed nebis-memory');
    if (res && res.index && res.index.written) parts.push('nebis-index');
    if (res && res.index && res.index.removed) parts.push(locale === 'zh' ? '移除 nebis-index' : 'removed nebis-index');
    var plans = res && Array.isArray(res.plans) ? res.plans : [];
    var created = plans.filter(function (p) { return p.action === 'create'; }).length;
    var removed = plans.filter(function (p) { return p.action === 'remove'; }).length;
    if (created > 0) parts.push(locale === 'zh' ? '新增 ' + created + ' 个链接' : created + ' link(s) created');
    if (removed > 0) parts.push(locale === 'zh' ? '移除 ' + removed + ' 个链接' : removed + ' link(s) removed');
    return parts;
  }

  function exportPlanApplyable(res) {
    if (!res) return false;
    var plans = Array.isArray(res.plans) ? res.plans : [];
    if (plans.some(function (p) { return p.action === 'conflict' || p.action === 'error'; })) return false;
    var mem = res.memory || {};
    var idx = res.index || {};
    if (mem.wouldWrite || mem.wouldRemove || idx.wouldWrite || idx.wouldRemove) return true;
    return plans.some(function (p) { return p.action === 'create' || p.action === 'remove'; });
  }

  function renderExportPreview(res) {
    var box = document.getElementById('x-preview');
    var confirm = document.getElementById('x-confirm');
    if (!box) return;
    box.textContent = '';
    if (!res) return;

    var mem = res.memory || {};
    var idx = res.index || {};
    var plans = Array.isArray(res.plans) ? res.plans : [];
    var lines = [];
    if (mem.wouldWrite) lines.push(T.exportMemoryWrite(mem.entries || 0));
    else if (mem.wouldRemove) lines.push(T.exportMemoryRemove);
    else if (mem.unchanged) lines.push(T.exportMemoryCurrent);
    if (idx.wouldWrite) lines.push(T.exportIndexWrite(idx.entries || 0));
    else if (idx.wouldRemove) lines.push(T.exportIndexRemove);
    else if (idx.unchanged) lines.push(T.exportIndexCurrent);
    if (lines.length) {
      box.appendChild(el('div', { class: 'card-summary' }, lines.map(function (line) { return el('div', { text: line }); })));
    }

    var blocked = plans.filter(function (p) { return p.action === 'conflict' || p.action === 'error'; });
    if (blocked.length) {
      box.appendChild(el('p', { class: 'warn-note', text: T.exportBlocked }));
    }
    var visible = plans.filter(function (p) { return p.action !== 'unchanged'; });
    if (visible.length) {
      box.appendChild(el('div', { class: 'export-plan-list' }, visible.map(function (p) {
        var label = T.exportActions[p.action] || p.action;
        var target = (p.target || '') + (p.skill ? ' · ' + p.skill : '');
        var rows = [el('div', {}, [el('span', { class: 'export-plan-action', text: label }), ' · ' + target])];
        if (p.dest) rows.push(el('div', { class: 'export-plan-reason', text: p.dest }));
        if (p.reason) rows.push(el('div', { class: 'export-plan-reason', text: p.reason }));
        return el('div', { class: 'export-plan-row ' + p.action }, rows);
      })));
    } else if (!lines.length) {
      box.appendChild(el('p', { class: 'card-summary', text: T.exportNoPlan }));
    }
    if (confirm) {
      confirm.disabled = !exportPlanApplyable(res);
      confirm.textContent = T.exportNow;
    }
  }

  function confirmExport() {
    var b = bridge();
    if (!b || !b.exportNow || state.exporting || !exportPlanApplyable(state.exportPlan)) return;
    var confirm = document.getElementById('x-confirm');
    state.exporting = true;
    if (confirm) {
      confirm.disabled = true;
      confirm.textContent = T.exporting;
    }
    render();
    b.exportNow().then(function (res) {
      if (res && res.dryRun) throw new Error(locale === 'zh' ? '导出未写入' : 'export did not write');
      state.exporting = false;
      state.exportPlan = null;
      closeModal('modal-export');
      var parts = exportResultSummary(res);
      showToast(parts.length ? T.exportDone(parts.join(' · ')) : T.exportNoChange);
      render();
      syncFromBridge();
    }).catch(function (err) {
      state.exporting = false;
      showToast((locale === 'zh' ? '导出失败：' : 'Export failed: ') + err.message);
      render();
      if (confirm && state.exportPlan) {
        confirm.disabled = !exportPlanApplyable(state.exportPlan);
        confirm.textContent = T.exportNow;
      }
    });
  }

  function cur() { return state.stores[mode]; }
  function bridge() { return mode === 'real' && window.__nebisBridge ? window.__nebisBridge : null; }
  function syncFromBridge() {
    var b = bridge();
    if (!b || !b.reload) return Promise.resolve(false);
    return b.reload().then(function (fresh) {
      if (fresh && fresh.assets) {
        state.stores.real = fresh;
        render();
        return true;
      }
      render();
      return false;
    }).catch(function (err) {
      render();
      showToast((locale === 'zh' ? '刷新视图失败：' : 'Refresh failed: ') + (err && err.message ? err.message : 'unknown'));
      return false;
    });
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = String(v);
        else if (k === 'open' && tag === 'details') node.open = Boolean(v);
        else if (k.indexOf('on') === 0 && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, String(v));
      });
    }
    if (children !== undefined && children !== null) {
      var list = Array.isArray(children) ? children : [children];
      list.forEach(function (c) {
        if (c === null || c === undefined || c === false) return;
        node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
      });
    }
    return node;
  }

  function relDate(iso) {
    if (!iso) return '';
    var ms = Date.parse(iso);
    if (!isFinite(ms)) return '';
    var diff = Math.floor((Date.now() - ms) / 86400000);
    if (diff <= 0) return T.today;
    if (diff === 1) return T.yesterday;
    if (diff < 30) return T.daysAgo(diff);
    return iso.slice(0, 10);
  }

  function showToast(msg, undoFn) {
    var toast = document.getElementById('toast');
    var label = document.getElementById('toast-msg');
    var btn = document.getElementById('toast-undo');
    label.textContent = msg;
    state.undoFn = undoFn || null;
    btn.style.display = undoFn ? 'inline-flex' : 'none';
    toast.classList.add('open');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      toast.classList.remove('open');
      state.undoFn = null;
    }, undoFn ? 7000 : 3000);
  }

  function copyText(text, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () { showToast(okMsg || T.copied); },
        function () { fallbackCopy(text, okMsg); }
      );
    } else {
      fallbackCopy(text, okMsg);
    }
  }

  function fallbackCopy(text, okMsg) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); showToast(okMsg || T.copied); } catch (e) { /* ignore */ }
    document.body.removeChild(ta);
  }

  function downloadJson(filename, obj) {
    var blob = new Blob([JSON.stringify(obj, null, 2) + '\\n'], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function makeCopyPrompt(title, body, kind, opts) {
    var when = opts && opts.when ? String(opts.when).trim() : '';
    var notWhen = opts && opts.notWhen ? String(opts.notWhen).trim() : '';
    var bounds = [];
    if (when) bounds.push(locale === 'zh' ? '适用场景：' + when : 'Applies when: ' + when);
    if (notWhen) bounds.push(locale === 'zh' ? '不适用：' + notWhen : 'Does not apply when: ' + notWhen);
    var suffix = bounds.length ? '\\n' + bounds.map(function (line) { return '- ' + line; }).join('\\n') : '';
    if (locale === 'zh') {
      return kind === 'playbook'
        ? '请按以下模板/流程执行本次任务（' + title + '）：\\n\\n' + body
        : '请在本轮任务中遵守以下经验约束：\\n- ' + body + suffix;
    }
    return kind === 'playbook'
      ? 'Follow this playbook (' + title + '):\\n\\n' + body
      : 'Apply this rule:\\n- ' + body + suffix;
  }

  function makeShareMarkdown(asset) {
    var lines = ['## ' + asset.title, '', '- 类型：' + (asset.kind === 'playbook' ? T.kindPlaybook : T.kindRule), '- 核验：' + (T.tiers[asset.tier] || asset.tier) + '（' + asset.tierDetail + '）', '- 复用：' + asset.reusesTotal + ' 次'];
    if (asset.when) lines.push('- ' + T.whenLabel + '：' + asset.when);
    if (asset.notWhen) lines.push('- ' + T.notWhenLabel + '：' + asset.notWhen);
    if (asset.validUntil) lines.push('- ' + T.validUntilLabel + '：' + asset.validUntil);
    if (asset.tags && asset.tags.length) lines.push('- ' + T.tagsLabel + '：' + asset.tags.join(', '));
    lines.push('', asset.body);
    if (asset.beforeAfter) {
      lines.push('', '### 对比示例', '', '**之前**：' + asset.beforeAfter.before, '', '**之后**：' + asset.beforeAfter.after);
    }
    return lines.join('\\n');
  }

  function makeRefinePrompt(item) {
    if (locale === 'zh') {
      return '下面是我和 AI 对话中的一条纠偏/信号，请帮我提炼成 1 条可复用的经验（包含：一句话标题、不超过 200 字的具体约束、适用场景标签）：\\n\\n来源：' + (item.tool || '对话') + '\\n内容：' + item.body;
    }
    return 'Distill the following AI session excerpt into one reusable rule (short title, concise constraint under 200 chars, category):\\n\\nSource: ' + (item.tool || 'chat') + '\\nContent: ' + item.body;
  }

  function renderBeforeAfter(ba) {
    if (!ba || (!ba.before && !ba.after)) return null;
    return el('div', { class: 'ba-grid' }, [
      el('div', { class: 'ba-box before' }, [
        el('div', { class: 'ba-label', text: T.beforeLabel }),
        el('div', { text: ba.before || '—' }),
      ]),
      el('div', { class: 'ba-box after' }, [
        el('div', { class: 'ba-label', text: T.afterLabel }),
        el('div', { text: ba.after || '—' }),
      ]),
    ]);
  }

  function renderVersionPanel(asset) {
    var versions = Array.isArray(asset.versions) ? asset.versions : [];
    if (!versions.length) return null;
    var container = el('div', { class: 'version-panel' });
    container.appendChild(el('div', { class: 'section-title', style: 'font-size: 13px;', text: T.versionsTitle + ' (' + versions.length + ')' }));
    versions.slice().reverse().forEach(function (v) {
      var meta = [
        v.versionId,
        v.current ? T.versionCurrent : '',
        v.at ? String(v.at).slice(0, 10) : '—',
        T.versionRecorded(v.tier || '—', v.evidenceCount || 0),
      ];
      if (v.replay) meta.push(T.versionReplay(v.replay.runId, v.replay.verdict));
      var diff = null;
      if (v.diffFromPrevious && Array.isArray(v.diffFromPrevious.lines)) {
        diff = el('div', { class: 'version-diff' }, v.diffFromPrevious.lines.map(function (line) {
          var prefix = line.type === 'add' ? '+ ' : line.type === 'del' ? '- ' : '  ';
          return el('div', { class: 'diff-line ' + line.type, text: prefix + line.text });
        }));
      }
      container.appendChild(el('div', { class: 'version-item' + (v.current ? ' current' : '') }, [
        el('div', { class: 'meta-row' }, meta.filter(Boolean).map(function (s) { return el('span', { text: s }); })),
        v.beforeAfter ? renderBeforeAfter(v.beforeAfter) : null,
        diff,
      ]));
    });
    return container;
  }`
}
