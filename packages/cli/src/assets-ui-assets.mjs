/**
 * Static assets for the offline asset library page.
 *
 * Extracted from assets-ui.mjs so the data/rendering module stays navigable;
 * the generated HTML and tests are unchanged.
 */
export const ASSETS_CSS = `
:root {
  --bg: #f6f6f3;
  --surface: #ffffff;
  --surface-2: #faf9f6;
  --border: #e6e4de;
  --border-strong: #d4d1c8;
  --text: #1c1b18;
  --muted: #66635b;
  --subtle: #8a867c;
  --accent: #2563eb;
  --accent-bg: #eff6ff;
  --t3: #0f7b6c;
  --t3-bg: #ecfdf5;
  --t2: #3b5bdb;
  --t2-bg: #eef2ff;
  --t1: #b4690e;
  --t1-bg: #fffbeb;
  --t0: #5c5952;
  --t0-bg: #f2f1ed;
  --danger: #c92a2a;
  --danger-bg: #fff5f5;
  --radius: 12px;
  --radius-sm: 8px;
  --shadow: 0 1px 2px rgba(28, 27, 24, 0.04);
  --shadow-lg: 0 12px 32px rgba(28, 27, 24, 0.14);
}
* { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0;
  background: var(--bg); color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", Roboto, sans-serif;
  font-size: 14px; line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}
button, input, textarea, select {
  font: inherit; color: inherit;
}
button {
  cursor: pointer; border: 1px solid var(--border); background: var(--surface);
  border-radius: var(--radius-sm); padding: 6px 12px; font-size: 13px; font-weight: 500;
  transition: background 0.12s ease, border-color 0.12s ease, transform 0.06s ease;
  display: inline-flex; align-items: center; gap: 6px;
}
button:hover { background: var(--surface-2); border-color: var(--border-strong); }
button:active { transform: translateY(1px); }
button.primary {
  background: var(--text); color: #fff; border-color: var(--text);
}
button.primary:hover { background: #33312c; border-color: #33312c; }
button.ghost { border-color: transparent; background: transparent; color: var(--muted); }
button.ghost:hover { background: var(--t0-bg); color: var(--text); }
button.soft { background: var(--accent-bg); color: var(--accent); border-color: transparent; }
button.soft:hover { background: #dbeafe; }
button.sm { padding: 4px 10px; font-size: 12px; }

.banner {
  background: var(--t1-bg); border-bottom: 1px solid #fde68a; color: #7c4a03;
  padding: 8px 16px; font-size: 12.5px; text-align: center;
  display: flex; justify-content: center; align-items: center; gap: 10px; flex-wrap: wrap;
}
.banner.hidden { display: none; }

.wrap { max-width: 1040px; margin: 0 auto; padding: 24px 20px 64px; }

header.top {
  display: flex; align-items: center; justify-content: space-between;
  gap: 12px; flex-wrap: wrap; margin-bottom: 20px;
}
.brand { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.brand-mark {
  width: 30px; height: 30px; border-radius: 7px; display: block; flex: none;
}
.brand h1 { margin: 0; font-size: 18px; font-weight: 650; letter-spacing: -0.01em; }
.scope-pill {
  font-size: 11.5px; padding: 2px 8px; border-radius: 999px;
  background: var(--t3-bg); color: var(--t3); font-weight: 500;
}
.scope-pill.example { background: var(--t1-bg); color: var(--t1); }
.top-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.stats {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px;
  margin-bottom: 20px;
}
@media (max-width: 720px) {
  .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.stat-card {
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 14px 16px; box-shadow: var(--shadow);
}
.stat-label { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
.stat-val { font-size: 24px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.2; }
.stat-sub { font-size: 11.5px; color: var(--subtle); margin-top: 4px; }

.tabs-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  border-bottom: 1px solid var(--border); margin-bottom: 18px; flex-wrap: wrap;
}
.tabs { display: flex; gap: 4px; }
.tab {
  border: none; border-bottom: 2px solid transparent; border-radius: 6px 6px 0 0;
  background: transparent; padding: 10px 14px; font-size: 13.5px; color: var(--muted);
  margin-bottom: -1px;
}
.tab:hover { background: rgba(28,27,24,0.03); color: var(--text); }
.tab.active { color: var(--text); font-weight: 600; border-bottom-color: var(--text); }
.count-dot {
  font-size: 11px; padding: 1px 7px; border-radius: 999px;
  background: var(--t0-bg); color: var(--muted); font-weight: 600;
}
.tab.active .count-dot { background: var(--text); color: #fff; }
.count-dot.alert { background: var(--t1-bg); color: var(--t1); }
.tab.active .count-dot.alert { background: var(--t1); color: #fff; }

.toolbar {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; margin-bottom: 16px; flex-wrap: wrap;
}
.pills { display: flex; gap: 6px; flex-wrap: wrap; }
.pill {
  padding: 4px 11px; border-radius: 999px; font-size: 12.5px;
  border: 1px solid var(--border); background: var(--surface); color: var(--muted);
}
.pill.active { background: var(--text); color: #fff; border-color: var(--text); }
.search-wrap { display: flex; gap: 8px; align-items: center; flex: 1; justify-content: flex-end; min-width: 220px; }
.search-input {
  width: 100%; max-width: 260px; padding: 6px 11px; border-radius: var(--radius-sm);
  border: 1px solid var(--border); background: var(--surface); font-size: 13px;
}
.search-input:focus { outline: none; border-color: var(--text); }
.select-sm {
  padding: 6px 10px; border-radius: var(--radius-sm);
  border: 1px solid var(--border); background: var(--surface); font-size: 12.5px;
}

.list { display: flex; flex-direction: column; gap: 12px; }
.card {
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 16px 18px; box-shadow: var(--shadow);
  transition: border-color 0.12s ease;
}
.card:hover { border-color: var(--border-strong); }
.card-head {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap;
}
.card-main { flex: 1; min-width: 220px; }
.card-title { margin: 0 0 6px; font-size: 15px; font-weight: 600; line-height: 1.4; }
.card-summary { margin: 0 0 10px; font-size: 13px; color: var(--muted); }
.meta-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--subtle); }
.badge {
  display: inline-flex; align-items: center; gap: 4px;
  font-size: 11.5px; font-weight: 550; padding: 2px 8px; border-radius: 999px;
}
.badge.kind-rule { background: #f3f0ff; color: #5f3dc4; }
.badge.kind-playbook { background: #e7f5ff; color: #1971c2; }
.badge.T3 { background: var(--t3-bg); color: var(--t3); }
.badge.T2 { background: var(--t2-bg); color: var(--t2); }
.badge.T1 { background: var(--t1-bg); color: var(--t1); }
.badge.T0 { background: var(--t0-bg); color: var(--t0); }
.badge.draft { background: #fff0f6; color: #a61e4d; }
.bounds-row {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  margin-top: 8px; font-size: 11.5px;
}
.bound-chip {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 8px; border-radius: 6px; line-height: 1.45;
  border: 1px solid var(--border); background: var(--surface-2); color: var(--muted);
  max-width: 100%; word-break: break-word;
}
.bound-chip.when { background: var(--t3-bg); border-color: #c3fae8; color: var(--t3); }
.bound-chip.not-when { background: var(--t1-bg); border-color: #fde68a; color: #8a5306; }
.bound-chip.valid-until { background: var(--t0-bg); border-color: var(--border); color: var(--muted); }
.bound-chip.expired { background: var(--danger-bg); border-color: #ffc9c9; color: var(--danger); }
.bound-chip.tag { background: var(--surface-2); border-color: var(--border); color: var(--subtle); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
details.optional-drawer {
  margin-bottom: 10px; border: 1px dashed var(--border-strong); border-radius: var(--radius-sm);
  background: var(--surface-2); padding: 8px 12px;
}
details.optional-drawer summary {
  cursor: pointer; font-size: 12.5px; font-weight: 550; color: var(--muted);
}
details.optional-drawer[open] summary { margin-bottom: 10px; }
.readonly-note { font-size: 12px; color: var(--subtle); margin: -4px 0 10px; }
button:disabled { opacity: 0.55; cursor: not-allowed; }
.card-actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }

.card-detail {
  margin-top: 14px; padding-top: 14px; border-top: 1px dashed var(--border);
  display: none;
}
.card.open .card-detail { display: block; }
.body-box {
  background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--radius-sm);
  padding: 12px 14px; white-space: pre-wrap; font-size: 13px; line-height: 1.65;
  margin-bottom: 12px; word-break: break-word;
}
.ba-grid {
  display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 12px;
}
@media (max-width: 640px) { .ba-grid { grid-template-columns: 1fr; } }
.ba-box {
  border-radius: var(--radius-sm); padding: 10px 12px; font-size: 12.5px;
  white-space: pre-wrap; line-height: 1.55; border: 1px solid var(--border);
}
.ba-box.before { background: var(--danger-bg); border-color: #ffc9c9; }
.ba-box.after { background: var(--t3-bg); border-color: #a7f3d0; }
.ba-label { font-size: 11px; font-weight: 650; text-transform: uppercase; margin-bottom: 4px; opacity: 0.8; }

details.audit-drawer {
  margin-top: 8px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--surface-2); padding: 8px 12px; font-size: 12px; color: var(--muted);
}
details.audit-drawer summary { cursor: pointer; font-weight: 550; color: var(--subtle); }
.audit-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 8px; margin-top: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px;
}

.field { margin-bottom: 10px; }
.field label { display: block; font-size: 12px; font-weight: 550; color: var(--muted); margin-bottom: 4px; }
.field input, .field textarea, .field select {
  width: 100%; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--surface); font-size: 13px;
}
.field textarea { min-height: 84px; resize: vertical; line-height: 1.55; }
.field input:focus, .field textarea:focus, .field select:focus { outline: none; border-color: var(--text); }
.field-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
@media (max-width: 560px) { .field-row { grid-template-columns: 1fr; } }

.reason-bar {
  font-size: 12.5px; color: var(--t1); background: var(--t1-bg);
  padding: 6px 10px; border-radius: var(--radius-sm); margin-bottom: 10px;
}
.pending-footer {
  display: flex; align-items: center; justify-content: space-between;
  gap: 8px; flex-wrap: wrap; margin-top: 10px;
}

.empty {
  text-align: center; padding: 48px 20px; background: var(--surface);
  border: 1px dashed var(--border-strong); border-radius: var(--radius); color: var(--muted);
}
.empty h3 { margin: 0 0 6px; font-size: 15px; color: var(--text); }
.empty p { margin: 0 0 14px; font-size: 13px; }

.section-title { font-size: 14px; font-weight: 650; margin: 20px 0 10px; display: flex; align-items: center; gap: 8px; }
.section-title:first-child { margin-top: 0; }

.modal-backdrop {
  position: fixed; inset: 0; background: rgba(28, 27, 24, 0.45);
  display: none; align-items: center; justify-content: center; padding: 16px; z-index: 50;
}
.modal-backdrop.open { display: flex; }
.modal {
  background: var(--surface); border-radius: 14px; width: 100%; max-width: 560px;
  max-height: 90vh; overflow-y: auto; box-shadow: var(--shadow-lg); padding: 20px 22px;
}
.modal-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
.modal-head h2 { margin: 0; font-size: 16px; font-weight: 650; }
.modal-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; flex-wrap: wrap; }
.export-plan-list { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; font-size: 12.5px; }
.export-plan-row { border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; word-break: break-word; }
.export-plan-row.conflict, .export-plan-row.error { border-color: #ffc9c9; background: var(--danger-bg); color: var(--danger); }
.export-plan-action { font-weight: 600; }
.export-plan-reason { color: var(--muted); margin-top: 2px; }

.digest-box {
  background: linear-gradient(135deg, #1c1b18 0%, #34322c 100%); color: #fff;
  border-radius: 12px; padding: 20px; margin-bottom: 12px;
}
.digest-box h3 { margin: 0 0 4px; font-size: 17px; }
.digest-box .sub { font-size: 12px; opacity: 0.78; margin-bottom: 16px; }
.digest-metrics { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 16px; }
.digest-metrics div { background: rgba(255,255,255,0.1); border-radius: 8px; padding: 10px; }
.digest-metrics strong { display: block; font-size: 20px; }
.digest-metrics span { font-size: 11px; opacity: 0.82; }
.digest-top { font-size: 12.5px; line-height: 1.7; }

.toast {
  position: fixed; bottom: 22px; left: 50%; transform: translateX(-50%);
  background: var(--text); color: #fff; padding: 10px 16px; border-radius: 10px;
  box-shadow: var(--shadow-lg); font-size: 13px; display: none; align-items: center; gap: 12px;
  z-index: 60; max-width: calc(100vw - 32px);
}
.toast.open { display: flex; }
.toast button { background: rgba(255,255,255,0.16); color: #fff; border: none; padding: 3px 10px; }
.toast button:hover { background: rgba(255,255,255,0.28); }

footer.foot {
  margin-top: 32px; padding-top: 16px; border-top: 1px solid var(--border);
  font-size: 12px; color: var(--subtle); display: flex; justify-content: space-between;
  gap: 12px; flex-wrap: wrap;
}
.warn-note {
  background: var(--t1-bg); border: 1px solid #fde68a; border-radius: var(--radius-sm);
  padding: 8px 12px; font-size: 12px; color: #7c4a03; margin-bottom: 14px;
}

.version-panel { margin: 12px 0; padding: 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
.version-item { padding: 8px 0; border-top: 1px solid var(--border); }
.version-item:first-child { border-top: 0; }
.version-item.current .meta-row { font-weight: 600; }
.version-diff { margin-top: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; overflow-x: auto; }
.diff-line { white-space: pre; padding: 1px 4px; }
.diff-line.add { background: #ecfdf5; color: #0f7b6c; }
.diff-line.del { background: #fef2f2; color: #b91c1c; }
.diff-line.equal { color: var(--muted); }

@media print {
  body { background: #fff; }
  .banner, .top-actions, .tabs-bar, .toolbar, .card-actions, footer.foot, .toast { display: none !important; }
  .card { break-inside: avoid; box-shadow: none; }
}
`

/** Deterministic line-level LCS diff for version history (pure, zero deps). */
export function lineDiff(fromText, toText, maxLines = 200) {
  const a = String(fromText ?? '').split('\n')
  const b = String(toText ?? '').split('\n')
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1
  const midA = a.slice(pre, a.length - suf)
  const midB = b.slice(pre, b.length - suf)
  const ops = []
  for (let i = 0; i < pre; i += 1) ops.push({ type: 'equal', text: a[i], oldLine: i + 1, newLine: i + 1 })
  if (midA.length * midB.length > 4_000_000) {
    for (let i = 0; i < midA.length; i += 1) ops.push({ type: 'del', text: midA[i], oldLine: pre + i + 1, newLine: null })
    for (let j = 0; j < midB.length; j += 1) ops.push({ type: 'add', text: midB[j], oldLine: null, newLine: pre + j + 1 })
  } else {
    const m = midA.length
    const n = midB.length
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1))
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'equal', text: midA[i], oldLine: pre + i + 1, newLine: pre + j + 1 })
        i += 1
        j += 1
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'del', text: midA[i], oldLine: pre + i + 1, newLine: null })
        i += 1
      } else {
        ops.push({ type: 'add', text: midB[j], oldLine: null, newLine: pre + j + 1 })
        j += 1
      }
    }
    while (i < m) { ops.push({ type: 'del', text: midA[i], oldLine: pre + i + 1, newLine: null }); i += 1 }
    while (j < n) { ops.push({ type: 'add', text: midB[j], oldLine: null, newLine: pre + j + 1 }); j += 1 }
  }
  for (let k = 0; k < suf; k += 1) {
    const oldIndex = a.length - suf + k
    const newIndex = b.length - suf + k
    ops.push({ type: 'equal', text: a[oldIndex], oldLine: oldIndex + 1, newLine: newIndex + 1 })
  }
  return {
    added: ops.filter((op) => op.type === 'add').length,
    removed: ops.filter((op) => op.type === 'del').length,
    truncated: ops.length > maxLines,
    lines: ops.slice(0, maxLines),
  }
}

export function buildAssetsClientJs({ iconDataUri, parseTagInputValue, isExpiredOn }) {
  return `
(function () {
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
  }

  function renderAssetCard(asset) {
    var isOpen = Boolean(state.openIds[asset.id]);
    var card = el('article', { class: 'card' + (isOpen ? ' open' : '') });

    var badges = [
      el('span', { class: 'badge kind-' + asset.kind, text: asset.kind === 'playbook' ? T.kindPlaybook : T.kindRule }),
      el('span', { class: 'badge ' + asset.tier, text: (T.tiers[asset.tier] || asset.tier) + (asset.tierDetail && asset.tierDetail !== T.tiers[asset.tier] ? ' · ' + asset.tierDetail : '') }),
      asset.isPreviewDraft ? el('span', { class: 'badge draft', text: T.previewDraft }) : null,
      el('span', { text: T.cats[asset.category] || asset.category }),
      el('span', { text: T.reuseFmt(asset.reusesTotal, relDate(asset.lastUsedAt)) }),
    ];

    var head = el('div', { class: 'card-head' }, [
      el('div', { class: 'card-main' }, [
        el('h3', { class: 'card-title', text: asset.title }),
        asset.summary && asset.summary !== asset.title ? el('p', { class: 'card-summary', text: asset.summary }) : null,
        el('div', { class: 'meta-row' }, badges),
        renderBounds(asset),
      ]),
      el('div', { class: 'card-actions' }, [
        el('button', { class: 'soft sm', text: T.copyAi, onClick: function () { copyText(asset.copyPrompt || makeCopyPrompt(asset.title, asset.body, asset.kind, asset)); } }),
        el('button', { class: 'sm', text: isOpen ? T.collapse + ' ▴' : T.details + ' ▾', onClick: function () { state.openIds[asset.id] = !isOpen; render(); } }),
      ]),
    ]);

    var evText = asset.evidence && asset.evidence.length
      ? asset.evidence.map(function (e) { return (e.signal || 'S?') + ' · ' + (e.session || 'unknown'); }).join(', ')
      : T.noEvidence;

    var auditItems = [
      'id: ' + asset.id,
      'tier: ' + asset.tier,
      'kind: ' + (asset.audit ? asset.audit.storageKind : asset.kind),
      'hash: ' + (asset.audit && asset.audit.hash ? asset.audit.hash : '—'),
      'proposal: ' + (asset.audit && asset.audit.proposalId ? asset.audit.proposalId : '—'),
      'updated: ' + (asset.updatedAt ? asset.updatedAt.slice(0, 10) : '—'),
    ];

    var detailActions = [
      el('button', { class: 'sm', text: T.teamCopyCard, onClick: function () { copyText(makeShareMarkdown(asset)); } }),
      el('button', { class: 'sm', text: T.downloadDraft, onClick: function () {
        var fname = (asset.id || 'asset').replace(/[^a-zA-Z0-9_-]/g, '_') + '.json';
        var payload = {
          scope: asset.kind === 'playbook' ? 'skill' : 'memory',
          kind: asset.kind === 'playbook' ? 'playbook' : (asset.subkind || 'rule'),
          title: asset.title,
          claim: asset.body,
          body: asset.body,
          tool: 'ui-manual',
        };
        if (asset.kind !== 'playbook') {
          if (asset.when) payload.when = asset.when;
          if (asset.notWhen) payload.notWhen = asset.notWhen;
          if (asset.tags && asset.tags.length) payload.tags = asset.tags;
          if (asset.validUntil) payload.validUntil = asset.validUntil;
        }
        if (asset.beforeAfter) {
          payload.beforeAfter = asset.beforeAfter;
          if (asset.kind === 'playbook') payload.verification = 'before-after';
        }
        downloadJson(fname, payload);
        showToast(locale === 'zh' ? '已下载 ' + fname + '，可用 nebis import --file ' + fname + ' --draft --write 落盘' : 'Downloaded ' + fname + ' — run: nebis import --file ' + fname + ' --draft --write');
      } }),
    ];
    if (asset.isPreviewDraft) {
      detailActions.push(el('button', { class: 'sm ghost', text: T.removeDraft, onClick: function () {
        var d = cur();
        var idx = d.assets.indexOf(asset);
        if (idx >= 0) {
          d.assets.splice(idx, 1);
          render();
          showToast(T.toastRemoved, function () { d.assets.splice(idx, 0, asset); render(); });
        }
      } }));
    }

    var detail = el('div', { class: 'card-detail' }, [
      el('div', { class: 'body-box', text: asset.body }),
      renderBeforeAfter(asset.beforeAfter),
      renderVersionPanel(asset),
      el('div', { class: 'meta-row', style: 'margin-bottom: 10px;' }, [
        el('strong', { text: T.evidenceTitle + '：', style: 'color: var(--muted);' }),
        el('span', { text: evText }),
      ]),
      el('div', { class: 'card-actions', style: 'margin-bottom: 8px;' }, detailActions),
      el('details', { class: 'audit-drawer' }, [
        el('summary', { text: T.auditSummary }),
        el('div', { class: 'audit-grid' }, auditItems.map(function (s) { return el('div', { text: s }); })),
      ]),
    ]);

    card.appendChild(head);
    card.appendChild(detail);
    return card;
  }

  function renderAssetsTab(d) {
    var container = el('div');
    var catKeys = ['all', 'dev', 'doc', 'review', 'comms', 'general'];
    var pills = el('div', { class: 'pills' }, catKeys.map(function (c) {
      return el('button', {
        class: 'pill' + (state.cat === c ? ' active' : ''),
        text: T.cats[c],
        onClick: function () { state.cat = c; render(); },
      });
    }));

    var kindSel = el('select', { class: 'select-sm', onChange: function (e) { state.kind = e.target.value; render(); } },
      ['all', 'rule', 'playbook'].map(function (k) {
        var opt = el('option', { value: k, text: T.kinds[k] });
        if (state.kind === k) opt.selected = true;
        return opt;
      })
    );

    var search = el('input', {
      id: 'asset-search',
      class: 'search-input',
      type: 'search',
      placeholder: T.searchPh,
      value: state.query,
      onInput: function (e) { state.query = e.target.value; render(); },
    });

    container.appendChild(el('div', { class: 'toolbar' }, [
      pills,
      el('div', { class: 'search-wrap' }, [kindSel, search]),
    ]));

    var q = state.query.trim().toLowerCase();
    var filtered = d.assets.filter(function (a) {
      if (state.cat !== 'all' && a.category !== state.cat) return false;
      if (state.kind !== 'all' && a.kind !== state.kind) return false;
      if (q && (a.title + ' ' + a.body + ' ' + (a.summary || '') + ' ' + (a.when || '') + ' ' + (a.notWhen || '') + ' ' + (a.validUntil || '') + ' ' + (a.tags ? a.tags.join(' ') : '')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });

    if (!filtered.length) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.emptyAssetsTitle }),
        el('p', { text: T.emptyAssetsDesc }),
        mode === 'real' ? el('button', { class: 'soft', text: T.switchToExample, onClick: function () { mode = 'example'; render(); } }) : null,
      ]));
      return container;
    }

    var list = el('div', { class: 'list' }, filtered.map(renderAssetCard));
    container.appendChild(list);
    return container;
  }

  function renderPendingTab(d) {
    var container = el('div');
    var topBar = el('div', { class: 'toolbar' }, [
      el('div', { class: 'meta-row', text: T.statPendingSub }),
      el('div', { class: 'card-actions' }, [
        el('button', { class: 'sm', text: T.importBtn, onClick: function () { openModal('modal-import'); } }),
        el('button', { class: 'primary sm', text: T.addManual, onClick: function () { openModal('modal-manual'); } }),
      ]),
    ]);
    container.appendChild(topBar);

    var items = d.pending.filter(function (p) { return !state.deferredIds[p.id]; });
    var deferred = d.pending.filter(function (p) { return state.deferredIds[p.id]; });
    var ordered = items.concat(deferred);

    if (!ordered.length) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.emptyPendingTitle }),
        el('p', { text: T.emptyPendingDesc }),
      ]));
      return container;
    }

    var list = el('div', { class: 'list' }, ordered.map(function (item) {
      var isLockedProposal = Boolean(bridge() && item.sourceType === 'proposal');
      var titleInput = el('input', { value: item.title, readonly: isLockedProposal ? 'readonly' : null });
      var bodyInput = el('textarea', { readonly: isLockedProposal ? 'readonly' : null });
      bodyInput.value = item.body;
      if (!isLockedProposal) {
        titleInput.addEventListener('input', function () { item.title = titleInput.value; });
        bodyInput.addEventListener('input', function () { item.body = bodyInput.value; });
      }

      var isDeferred = Boolean(state.deferredIds[item.id]);
      var meta = [
        el('span', { class: 'badge kind-' + item.kind, text: item.kind === 'playbook' ? T.kindPlaybook : T.kindRule }),
        el('span', { class: 'badge ' + item.tier, text: T.tiers[item.tier] || item.tier }),
        item.tool ? el('span', { text: item.tool }) : null,
        item.signalType ? el('span', { text: item.signalType }) : null,
        item.createdAt ? el('span', { text: relDate(item.createdAt) }) : null,
      ];

      var acceptBtn = null;
      var dismissBtn = null;
      var accept = function () {
        var b = bridge();
        if (b && item.sourceType === 'proposal') {
          if (acceptBtn) acceptBtn.disabled = true;
          b.accept(item.id).then(function (res) {
            var refreshed = Boolean(res && res.memoryRefreshed && res.memoryRefreshed.written);
            showToast(refreshed ? T.acceptRefreshed : T.acceptNoExport);
            syncFromBridge();
          }).catch(function (err) {
            if (acceptBtn) acceptBtn.disabled = false;
            showToast((locale === 'zh' ? '采纳失败：' : 'Accept failed: ') + err.message);
          });
          return;
        }
        if (b && item.sourceType === 'signal') {
          if (acceptBtn) acceptBtn.disabled = true;
          var sigPayload = {
            scope: item.kind === 'playbook' ? 'skill' : 'memory',
            kind: item.kind === 'playbook' ? 'playbook' : 'rule',
            title: item.title,
            claim: item.body,
            body: item.body,
            tool: item.tool || 'ui-bridge',
            beforeAfter: item.beforeAfter || undefined,
          };
          if (item.kind !== 'playbook') {
            if (item.when) sigPayload.when = item.when;
            if (item.notWhen) sigPayload.notWhen = item.notWhen;
            if (item.tags && item.tags.length) sigPayload.tags = item.tags;
            if (item.validUntil) sigPayload.validUntil = item.validUntil;
          }
          b.capture(sigPayload).then(function () {
            showToast(locale === 'zh' ? '已生成待审提案并写入 .nebis/' : 'Saved as pending proposal in .nebis/');
            syncFromBridge();
          }).catch(function (err) {
            if (acceptBtn) acceptBtn.disabled = false;
            showToast((locale === 'zh' ? '写入失败：' : 'Write failed: ') + err.message);
          });
          return;
        }
        var idx = d.pending.indexOf(item);
        if (idx < 0) return;
        d.pending.splice(idx, 1);
        var newAsset = {
          id: 'preview-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
          kind: item.kind,
          subkind: 'rule',
          title: item.title.trim() || item.body.slice(0, 48),
          summary: item.body.trim().slice(0, 140),
          body: item.body.trim(),
          category: item.category || 'general',
          tier: item.beforeAfter ? 'T2' : item.tier,
          tierDetail: item.beforeAfter ? T.tiers.T2 : (T.tiers[item.tier] || item.tier),
          reuses: 0,
          reusesTotal: 0,
          lastUsedAt: null,
          updatedAt: new Date().toISOString(),
          evidenceCount: (item.evidence || []).length,
          evidence: item.evidence || [],
          beforeAfter: item.beforeAfter || null,
          shareReady: false,
          shareReason: '',
          copyPrompt: makeCopyPrompt(item.title, item.body, item.kind, item),
          isPreviewDraft: true,
          audit: { storageKind: item.kind === 'playbook' ? 'skill' : 'memory', scope: d.scope, proposalId: item.id, hash: 'preview' },
        };
        if (item.when) newAsset.when = item.when;
        if (item.notWhen) newAsset.notWhen = item.notWhen;
        if (item.tags && item.tags.length) newAsset.tags = item.tags;
        if (item.validUntil) newAsset.validUntil = item.validUntil;
        d.assets.unshift(newAsset);
        render();
        showToast(T.toastAdded, function () {
          var aIdx = d.assets.indexOf(newAsset);
          if (aIdx >= 0) d.assets.splice(aIdx, 1);
          d.pending.splice(idx, 0, item);
          render();
          showToast(T.toastUndone);
        });
      };

      var dismiss = function () {
        var b = bridge();
        if (b && item.sourceType === 'proposal') {
          if (dismissBtn) dismissBtn.disabled = true;
          b.reject(item.id, 'dismissed in UI').then(function () {
            showToast(T.toastRemoved);
            syncFromBridge();
          }).catch(function (err) {
            if (dismissBtn) dismissBtn.disabled = false;
            showToast((locale === 'zh' ? '拒绝失败：' : 'Reject failed: ') + err.message);
          });
          return;
        }
        var idx = d.pending.indexOf(item);
        if (idx < 0) return;
        d.pending.splice(idx, 1);
        render();
        showToast(T.toastRemoved, function () {
          d.pending.splice(idx, 0, item);
          render();
          showToast(T.toastUndone);
        });
      };

      var leftBtns = [
        item.sourceType === 'signal' ? el('button', { class: 'sm', text: T.askAiRefine, onClick: function () { copyText(makeRefinePrompt(item)); } }) : null,
        item.commandHint ? el('button', { class: 'sm ghost', text: T.copyCmd, onClick: function () { copyText(item.commandHint); } }) : null,
        el('button', { class: 'sm ghost', text: T.downloadDraft, onClick: function () {
          var draft = clone(item.draftProposal || { id: item.id, scope: 'memory', action: 'add', target: 'memory.jsonl' });
          draft.claim = item.body;
          if (item.kind !== 'playbook') {
            if (item.when) draft.when = item.when;
            if (item.notWhen) draft.notWhen = item.notWhen;
            if (item.tags && item.tags.length) draft.tags = item.tags;
            if (item.validUntil) draft.validUntil = item.validUntil;
          }
          downloadJson((item.id || 'proposal').replace(/[^a-zA-Z0-9_-]/g, '_') + '.json', draft);
        } }),
      ];

      dismissBtn = el('button', { class: 'sm ghost', text: T.dismissBtn, onClick: dismiss });
      acceptBtn = el('button', { class: 'primary sm', text: T.acceptBtn, onClick: accept });
      var rightBtns = [
        dismissBtn,
        !isDeferred ? el('button', { class: 'sm', text: T.deferBtn, onClick: function () { state.deferredIds[item.id] = true; render(); } }) : null,
        acceptBtn,
      ];

      var boundsEl = renderBounds(item);
      return el('article', { class: 'card', style: isDeferred ? 'opacity: 0.7;' : '' }, [
        el('div', { class: 'reason-bar', text: item.reason }),
        el('div', { class: 'meta-row', style: 'margin-bottom: 10px;' }, meta),
        boundsEl,
        isLockedProposal ? el('div', { class: 'readonly-note', style: 'margin-top: 8px;', text: T.proposalLockedNote }) : null,
        el('div', { class: 'field', style: boundsEl && !isLockedProposal ? 'margin-top: 10px;' : '' }, [el('label', { text: T.titleLabel }), titleInput]),
        el('div', { class: 'field' }, [el('label', { text: T.bodyLabel }), bodyInput]),
        renderBeforeAfter(item.beforeAfter),
        el('div', { class: 'pending-footer' }, [
          el('div', { class: 'card-actions' }, leftBtns),
          el('div', { class: 'card-actions' }, rightBtns),
        ]),
      ]);
    }));

    container.appendChild(list);
    return container;
  }

  function renderHealthTab(d) {
    var health = d.health || { issues: [], issueCount: 0 };
    var conflicts = d.conflicts || { items: [], total: 0 };
    var issues = health.issues || [];
    var items = conflicts.items || [];
    var container = el('div');

    if (!issues.length && !items.length) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.healthEmpty }),
      ]));
      return container;
    }

    container.appendChild(el('h2', { class: 'section-title' }, [
      T.healthTitle,
      el('span', { class: 'count-dot' + (issues.length ? ' alert' : ''), text: issues.length }),
    ]));
    if (issues.length) {
      container.appendChild(el('div', { class: 'list' }, issues.map(function (issue) {
        return el('article', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('div', { class: 'card-main' }, [
              el('h3', { class: 'card-title', text: issue.name }),
              el('p', { class: 'card-summary', text: (issue.reasons || []).join(' ') }),
              el('div', { class: 'meta-row' }, [
                el('span', { class: 'badge T0', text: issue.priority + ' / ' + issue.status }),
                el('span', { text: T.healthReads(issue.sessions || 0, issue.failedSessions || 0, issue.correctedSessions || 0) }),
              ]),
            ]),
            el('div', { class: 'card-actions' }, [
              el('button', { class: 'sm', text: T.copyGovernance, onClick: function () { copyText(issue.command || ('nebis asset improve ' + issue.name)); } }),
            ]),
          ]),
        ]);
      })));
    } else {
      container.appendChild(el('p', { class: 'card-summary', text: T.healthEmpty }));
    }

    container.appendChild(el('h2', { class: 'section-title', style: 'margin-top: 24px;' }, [
      T.conflictsTitle,
      el('span', { class: 'count-dot' + (items.length ? ' alert' : ''), text: items.length }),
    ]));
    if (items.length) {
      container.appendChild(el('div', { class: 'list' }, items.map(function (item) {
        var sources = (item.sources || []).map(function (source) {
          return '[' + source.scope + '/' + source.kind + '] ' + source.id + (source.line ? ':' + source.line : '');
        }).join(' · ');
        return el('article', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('div', { class: 'card-main' }, [
              el('h3', { class: 'card-title', text: item.key + ' · ' + T.conflictsSummaryLabel(item.reason) }),
              el('p', { class: 'card-summary', text: sources }),
            ]),
            el('div', { class: 'card-actions' }, [
              el('button', { class: 'sm', text: T.copyGovernance, onClick: function () { copyText(item.command || 'nebis conflicts'); } }),
            ]),
          ]),
        ]);
      })));
    } else {
      container.appendChild(el('p', { class: 'card-summary', text: locale === 'zh' ? '当前无已知规则冲突。' : 'No known rule conflicts.' }));
    }
    return container;
  }

  function renderAuditCell(d) {
    var container = el('div');
    var suggestions = Array.isArray(d.decaySuggestions) ? d.decaySuggestions : [];
    var entries = Array.isArray(d.auditEntries) ? d.auditEntries : [];
    var history = d.governanceHistory || { memory: [], policies: [] };
    var count = suggestions.length + entries.length;
    container.appendChild(el('h2', { class: 'section-title' }, [
      T.auditHistoryTitle,
      el('span', { class: 'count-dot' + (count ? ' alert' : ''), text: count }),
    ]));
    if (!count && !(history.memory || []).length && !(history.policies || []).length) {
      container.appendChild(el('p', { class: 'card-summary', text: T.auditEmpty }));
    }
    suggestions.forEach(function (s) {
      var actions = [
        el('button', { class: 'sm', text: T.copyCmd, onClick: function () { copyText(s.nextCommand || 'nebis knowledge'); } }),
      ];
      var b = bridge();
      if (b && b.governPreview && ['revise', 'pause', 'demote', 'archive', 'resume'].indexOf(s.recommendedAction) >= 0) {
        actions.push(el('button', { class: 'soft sm', text: T.previewGovern, onClick: function () {
          var input = { id: s.knowledgeId, action: s.recommendedAction, reason: 'decay: ' + (s.reasonCodes || []).join('+') };
          if (s.recommendedAction === 'revise') {
            var body = window.prompt(locale === 'zh' ? '请输入修订后的正文（记忆可留空并仅更新有效期）' : 'Enter revised body (memory may be blank to extend expiry)', '');
            if (body === null) return;
            if (body.trim()) input.text = body.trim();
            if (s.knowledgeId.indexOf('memory:') === 0) {
              var until = window.prompt(locale === 'zh' ? '有效至 YYYY-MM-DD（可留空）' : 'Valid until YYYY-MM-DD (optional)', '');
              if (until && until.trim()) input.validUntil = until.trim();
              if (!input.text && !input.validUntil) return;
            } else if (!input.text) return;
          }
          b.governPreview(input).then(function (preview) {
            state.governPreview = { input: input, preview: preview };
            render();
          }).catch(function (err) {
            showToast((locale === 'zh' ? '预览失败：' : 'Preview failed: ') + err.message);
          });
        } }));
      }
      container.appendChild(el('article', { class: 'card' }, [
        el('div', { class: 'card-head' }, [
          el('div', { class: 'card-main' }, [
            el('h3', { class: 'card-title', text: s.knowledgeId }),
            el('p', { class: 'card-summary', text: (s.reasonCodes || []).join(', ') + ((s.scopeWarnings || []).length ? ' · ' + s.scopeWarnings.join(', ') : '') }),
            el('div', { class: 'meta-row' }, [
              el('span', { class: 'badge T0', text: s.status || '—' }),
              el('span', { text: s.recommendedAction || '—' }),
            ]),
          ]),
          el('div', { class: 'card-actions' }, actions),
        ]),
      ]));
    });
    if (state.governPreview) {
      var gp = state.governPreview;
      var base = gp.preview || {};
      var lines = [];
      if (base.before) lines.push(T.beforeLabel + ': ' + (base.before[0] && base.before[0].text ? base.before[0].text : ''));
      if (base.after) lines.push(T.afterLabel + ': ' + (base.after[0] && base.after[0].text ? base.after[0].text : '—'));
      if (base.risk) lines.push('risk: ' + base.risk);
      if (base.next) lines.push(String(base.next));
      lines.push('reviewToken: ' + (base.reviewToken || '—'));
      var confirmBtn = el('button', { class: 'primary sm', text: T.confirmGovern, disabled: state.busy ? 'disabled' : null, onClick: function () {
        var b = bridge();
        if (!b || !b.governApply || state.busy) return;
        state.busy = true;
        render();
        var payload = clone(gp.input);
        payload.reviewToken = gp.preview.reviewToken;
        b.governApply(payload).then(function () {
          state.busy = false;
          state.governPreview = null;
          showToast(locale === 'zh' ? '治理变更已写入' : 'Governance change written');
          syncFromBridge();
        }).catch(function (err) {
          state.busy = false;
          render();
          showToast((locale === 'zh' ? '写入失败：' : 'Write failed: ') + err.message);
        });
      } });
      container.appendChild(el('article', { class: 'card' }, [
        el('h3', { class: 'card-title', text: T.governPreviewTitle }),
        el('div', { class: 'card-summary' }, lines.map(function (line) { return el('div', { text: line }); })),
        el('div', { class: 'card-actions' }, [
          confirmBtn,
          el('button', { class: 'sm ghost', text: T.cancel, onClick: function () { state.governPreview = null; render(); } }),
        ]),
      ]));
    }
    entries.forEach(function (row) {
      var auditCmd = 'nebis audit' + (d.scope ? ' --scope ' + d.scope : '') + ' --json';
      var actions = [
        el('button', { class: 'sm', text: T.copyCmd, onClick: function () { copyText(auditCmd); } }),
      ];
      if (bridge() && bridge().rollbackPreview) {
        actions.push(el('button', { class: 'soft sm', text: T.previewRollback, onClick: function () {
          var b = bridge();
          b.rollbackPreview().then(function (preview) {
            state.rollbackPreview = preview;
            render();
          }).catch(function (err) {
            showToast((locale === 'zh' ? '预览失败：' : 'Preview failed: ') + err.message);
          });
        } }));
      }
      container.appendChild(el('article', { class: 'card' }, [
        el('div', { class: 'card-head' }, [
          el('div', { class: 'card-main' }, [
            el('h3', { class: 'card-title', text: row.id }),
            el('p', { class: 'card-summary', text: row.scope + ' / ' + row.target + (row.stale ? ' · ' + T.auditStale : '') + (row.forced ? ' · ' + T.auditForced : '') }),
            el('div', { class: 'meta-row' }, [
              el('span', { text: 'used=' + String(row.used) }),
              el('span', { text: row.ageDays === null || row.ageDays === undefined ? 'age=unknown' : 'age=' + Number(row.ageDays).toFixed(1) + 'd' }),
              el('span', { text: 'lifecycle=' + (row.lifecycle || row.liveState || '—') }),
            ]),
          ]),
          el('div', { class: 'card-actions' }, actions),
        ]),
      ]));
    });
    if (state.rollbackPreview) {
      var rp = state.rollbackPreview;
      var candidates = Array.isArray(rp.candidates) ? rp.candidates : [];
      var rbConfirm = el('button', { class: 'primary sm', text: T.confirmRollback, disabled: state.busy ? 'disabled' : null, onClick: function () {
        var b = bridge();
        if (!b || !b.rollbackApply || state.busy) return;
        state.busy = true;
        render();
        b.rollbackApply({ reviewToken: rp.reviewToken }).then(function () {
          state.busy = false;
          state.rollbackPreview = null;
          showToast(locale === 'zh' ? '已执行回滚' : 'Rollback applied');
          syncFromBridge();
        }).catch(function (err) {
          state.busy = false;
          render();
          showToast((locale === 'zh' ? '回滚失败：' : 'Rollback failed: ') + err.message);
        });
      } });
      container.appendChild(el('article', { class: 'card' }, [
        el('h3', { class: 'card-title', text: T.auditCandidateCount(candidates.length) }),
        el('div', { class: 'card-summary' }, [
          el('div', { text: 'snapshotHash: ' + rp.snapshotHash }),
          el('div', { text: 'reviewToken: ' + rp.reviewToken }),
          el('div', { text: 'expiresAt: ' + rp.expiresAt }),
          ...candidates.slice(0, 10).map(function (candidate) { return el('div', { text: candidate.id + ' · ' + candidate.scope + '/' + candidate.target }); }),
        ]),
        el('div', { class: 'card-actions' }, [
          rbConfirm,
          el('button', { class: 'sm ghost', text: T.cancel, onClick: function () { state.rollbackPreview = null; render(); } }),
        ]),
      ]));
    }
    var histRows = [];
    (history.memory || []).forEach(function (item) { histRows.push('memory: ' + item.action + ' ' + item.id + (item.reasonCodes ? ' [' + item.reasonCodes.join(',') + ']' : '') + (item.canRestore ? ' (restorable)' : '')); });
    (history.policies || []).forEach(function (item) { histRows.push('policy: ' + item.action + ' ' + item.id + (item.reasonCodes ? ' [' + item.reasonCodes.join(',') + ']' : '')); });
    if (histRows.length) {
      container.appendChild(el('h2', { class: 'section-title', style: 'margin-top: 20px;', text: T.governanceHistoryTitle }));
      container.appendChild(el('div', { class: 'list' }, histRows.map(function (line) {
        return el('article', { class: 'card' }, [el('p', { class: 'card-summary', text: line })]);
      })));
    }
    return container;
  }

  function renderTeamTab(d) {
    var container = el('div');
    var shareable = d.assets.filter(function (a) { return a.shareReady; });
    container.appendChild(el('h2', { class: 'section-title' }, [
      T.teamShareable,
      el('span', { class: 'count-dot', text: shareable.length }),
    ]));

    if (shareable.length) {
      container.appendChild(el('div', { class: 'list' }, shareable.map(function (a) {
        return el('article', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('div', { class: 'card-main' }, [
              el('h3', { class: 'card-title', text: a.title }),
              el('p', { class: 'card-summary', text: a.shareReason }),
              el('div', { class: 'meta-row' }, [
                el('span', { class: 'badge ' + a.tier, text: (T.tiers[a.tier] || a.tier) + ' · ' + a.tierDetail }),
                el('span', { text: T.reuseFmt(a.reusesTotal) }),
              ]),
            ]),
            el('div', { class: 'card-actions' }, [
              el('button', { class: 'soft sm', text: T.teamCopyCard, onClick: function () { copyText(makeShareMarkdown(a)); } }),
            ]),
          ]),
        ]);
      })));
    } else {
      container.appendChild(el('div', { class: 'empty', style: 'padding: 24px;' }, [
        el('p', { style: 'margin:0;', text: locale === 'zh' ? '暂无满足共享门槛的资产（建议先补充来源依据或前后对比案例）。' : 'No assets meet the sharing checklist yet.' }),
      ]));
    }

    container.appendChild(el('h2', { class: 'section-title' }, [
      T.teamCatalog,
      el('span', { class: 'count-dot', text: d.team.assets.length }),
    ]));

    if (!d.team.configured) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.teamNotConfiguredTitle }),
        el('p', { style: 'margin:0;', text: T.teamNotConfiguredDesc }),
      ]));
    } else if (!d.team.assets.length) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.teamEmptyTitle }),
      ]));
    } else {
      container.appendChild(el('div', { class: 'list' }, d.team.assets.map(function (ta) {
        return el('article', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('div', { class: 'card-main' }, [
              el('h3', { class: 'card-title', text: ta.title }),
              el('p', { class: 'card-summary', text: ta.summary }),
              el('div', { class: 'meta-row' }, [
                el('span', { class: 'badge kind-' + ta.kind, text: T.kindPlaybook }),
                el('span', { class: 'badge ' + ta.tier, text: ta.tierDetail }),
              ]),
            ]),
            el('div', { class: 'card-actions' }, [
              el('button', { class: 'sm', text: T.copyAi, onClick: function () { copyText(ta.copyPrompt || makeCopyPrompt(ta.title, ta.body, ta.kind)); } }),
              el('button', { class: 'soft sm', text: T.teamImport, onClick: function () {
                var added = clone(ta);
                added.id = 'imported-' + Date.now();
                added.reuses = 0;
                added.reusesTotal = 0;
                added.isPreviewDraft = true;
                added.updatedAt = new Date().toISOString();
                d.assets.unshift(added);
                render();
                showToast(T.toastTeamImported, function () {
                  var i = d.assets.indexOf(added);
                  if (i >= 0) d.assets.splice(i, 1);
                  render();
                });
              } }),
            ]),
          ]),
        ]);
      })));
    }

    var a = d.audit || {};
    var mgrRows = [
      'kernel: ' + (a.version || '—'),
      'scope: ' + d.scope,
      'queue records (' + d.days + 'd): ' + (a.queueRecords || 0),
      'tokens in: ' + (a.queueTokensIn || 0).toLocaleString(),
      'tokens out: ' + (a.queueTokensOut || 0).toLocaleString(),
      'usage rows: ' + (a.usageRows || 0),
      'nebis-memory reads (' + d.days + 'd): ' + (a.memorySkillReads || 0),
      'merged proposals: ' + (a.mergedProposals || 0),
      'open batch: ' + (a.batch ? (a.batch.id + ' (' + a.batch.records + ' records, ' + a.batch.learnable + ' learnable)') : 'none'),
      'store: ' + (a.storePath || '—'),
    ];
    container.appendChild(el('details', { class: 'audit-drawer', style: 'margin-top: 24px;' }, [
      el('summary', { text: T.mgrSummary }),
      el('div', { class: 'audit-grid' }, mgrRows.map(function (s) { return el('div', { text: s }); })),
    ]));

    return container;
  }

  function openModal(id) {
    if (id === 'modal-digest') renderDigestModal();
    if (id === 'modal-manual') { syncManualModeUi(); syncManualKindUi(); }
    if (id === 'modal-export') renderExportPreview(state.exportPlan);
    document.getElementById(id).classList.add('open');
  }
  function closeModal(id) { document.getElementById(id).classList.remove('open'); }

  function renderDigestModal() {
    var d = cur();
    var body = document.getElementById('digest-content');
    body.textContent = '';
    var rules = d.assets.filter(function (a) { return a.kind === 'rule'; }).length;
    var playbooks = d.assets.filter(function (a) { return a.kind === 'playbook'; }).length;
    var top3 = d.assets.slice().sort(function (a, b) { return b.reusesTotal - a.reusesTotal; }).slice(0, 3);

    var box = el('div', { class: 'digest-box' }, [
      el('h3', { text: T.digestTitle + ' · ' + d.projectName }),
      el('div', { class: 'sub', text: (mode === 'example' ? T.exampleBadge : T.realBadge) + ' · ' + d.generatedAt.slice(0, 10) }),
      el('div', { class: 'digest-metrics' }, [
        el('div', null, [el('strong', { text: d.assets.length }), el('span', { text: T.statTotalSub(rules, playbooks) })]),
        el('div', null, [el('strong', { text: d.summary.reusesInWindow }), el('span', { text: T.statReuse(d.days) })]),
        el('div', null, [el('strong', { text: d.assets.filter(function (a) { return a.tier !== 'T0'; }).length }), el('span', { text: T.statVerified })]),
      ]),
      el('div', { class: 'digest-top' }, [
        el('strong', { text: T.digestTopTitle }),
        el('ol', { style: 'margin: 6px 0 0; padding-left: 18px;' },
          top3.length
            ? top3.map(function (a) { return el('li', { text: a.title + '（' + a.reusesTotal + ' 次）' }); })
            : [el('li', { text: '—' })]
        ),
      ]),
    ]);
    body.appendChild(box);
  }

  function render() {
    var activeEl = document.activeElement;
    var keepSearchFocus = activeEl && activeEl.id === 'asset-search';
    var selStart = keepSearchFocus ? activeEl.selectionStart : null;
    var selEnd = keepSearchFocus ? activeEl.selectionEnd : null;
    var d = cur();
    var rules = d.assets.filter(function (a) { return a.kind === 'rule'; }).length;
    var playbooks = d.assets.filter(function (a) { return a.kind === 'playbook'; }).length;
    var verified = d.assets.filter(function (a) { return a.tier !== 'T0'; }).length;

    var banner = document.getElementById('example-banner');
    banner.textContent = '';
    if (mode === 'example') {
      banner.classList.remove('hidden');
      banner.appendChild(document.createTextNode(T.exampleBanner));
      banner.appendChild(el('button', { class: 'sm', text: T.switchToReal, onClick: function () { mode = 'real'; render(); } }));
    } else {
      banner.classList.add('hidden');
    }

    var app = document.getElementById('app');
    app.textContent = '';

    app.appendChild(el('header', { class: 'top' }, [
      el('div', { class: 'brand' }, [
        el('img', { class: 'brand-mark', src: '${iconDataUri}', alt: 'nebis', width: '30', height: '30' }),
        el('h1', { text: 'nebis · ' + T.title }),
        el('span', { class: 'scope-pill' + (mode === 'example' ? ' example' : ''), text: (mode === 'example' ? T.exampleBadge : T.realBadge) + ' · ' + d.projectName }),
      ]),
      el('div', { class: 'top-actions' }, [
        el('button', { class: 'sm', text: mode === 'example' ? T.switchToReal : T.switchToExample, onClick: function () { mode = mode === 'example' ? 'real' : 'example'; render(); } }),
        bridge() ? el('button', {
          class: 'sm',
          text: state.exportPreparing ? T.exportPreparing : T.exportPreview,
          disabled: (state.exportPreparing || state.exporting) ? 'disabled' : null,
          onClick: function () {
            var b = bridge();
            if (!b || !b.exportPlan || state.exportPreparing || state.exporting) return;
            state.exportPreparing = true;
            render();
            b.exportPlan().then(function (plan) {
              state.exportPreparing = false;
              state.exportPlan = plan;
              render();
              openModal('modal-export');
            }).catch(function (err) {
              state.exportPreparing = false;
              render();
              showToast(T.exportPreviewFailed + err.message);
            });
          },
        }) : null,
        el('button', { class: 'sm', text: T.monthlyCard, onClick: function () { openModal('modal-digest'); } }),
        el('button', { class: 'primary sm', text: T.addManual, onClick: function () { openModal('modal-manual'); } }),
      ]),
    ]));

    if (d.warnings && d.warnings.length) {
      app.appendChild(el('div', { class: 'warn-note', text: d.warnings.join(' · ') }));
    }

    app.appendChild(el('section', { class: 'stats' }, [
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label', text: T.statTotal }),
        el('div', { class: 'stat-val', text: d.assets.length }),
        el('div', { class: 'stat-sub', text: T.statTotalSub(rules, playbooks) }),
      ]),
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label', text: T.statReuse(d.days) }),
        el('div', { class: 'stat-val', text: d.summary.reusesInWindow }),
        el('div', { class: 'stat-sub', text: T.statReuseSub(d.summary.reusesTotal, d.audit && d.audit.memorySkillReads ? d.audit.memorySkillReads : 0) }),
      ]),
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label', text: T.statPending }),
        el('div', { class: 'stat-val', text: d.pending.length }),
        el('div', { class: 'stat-sub', text: T.statPendingSub }),
      ]),
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label', text: T.statVerified }),
        el('div', { class: 'stat-val', text: verified }),
        el('div', { class: 'stat-sub', text: T.statVerifiedSub(d.assets.length) }),
      ]),
    ]));

    var healthIssues = (d.health && d.health.issueCount) || 0;
    var conflictCount = (d.conflicts && d.conflicts.total) || 0;
    if (healthIssues + conflictCount > 0) {
      app.appendChild(el('div', { class: 'warn-note health-alert', style: 'display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;' }, [
        el('span', { text: T.healthAlert(healthIssues, conflictCount) }),
        el('button', { class: 'sm', text: T.viewHealth, onClick: function () { state.tab = 'health'; render(); } }),
      ]));
    }

    app.appendChild(el('nav', { class: 'tabs-bar' }, [
      el('div', { class: 'tabs' }, [
        el('button', { class: 'tab' + (state.tab === 'assets' ? ' active' : ''), onClick: function () { state.tab = 'assets'; render(); } }, [
          T.tabAssets, el('span', { class: 'count-dot', text: d.assets.length }),
        ]),
        el('button', { class: 'tab' + (state.tab === 'pending' ? ' active' : ''), onClick: function () { state.tab = 'pending'; render(); } }, [
          T.tabPending, el('span', { class: 'count-dot' + (d.pending.length ? ' alert' : ''), text: d.pending.length }),
        ]),
        el('button', { class: 'tab' + (state.tab === 'team' ? ' active' : ''), onClick: function () { state.tab = 'team'; render(); } }, [
          T.tabTeam,
        ]),
        el('button', { class: 'tab' + (state.tab === 'health' ? ' active' : ''), onClick: function () { state.tab = 'health'; render(); } }, [
          T.tabHealth,
          el('span', { class: 'count-dot' + (((d.health && d.health.issueCount) || 0) + ((d.conflicts && d.conflicts.total) || 0) ? ' alert' : ''), text: ((d.health && d.health.issueCount) || 0) + ((d.conflicts && d.conflicts.total) || 0) }),
        ]),
        el('button', { class: 'tab' + (state.tab === 'audit' ? ' active' : ''), onClick: function () { state.tab = 'audit'; render(); } }, [
          T.tabAudit,
          el('span', { class: 'count-dot' + (((d.auditEntries && d.auditEntries.length) || 0) + ((d.decaySuggestions && d.decaySuggestions.length) || 0) ? ' alert' : ''), text: ((d.auditEntries && d.auditEntries.length) || 0) + ((d.decaySuggestions && d.decaySuggestions.length) || 0) }),
        ]),
      ]),
    ]));

    if (state.tab === 'assets') app.appendChild(renderAssetsTab(d));
    else if (state.tab === 'pending') app.appendChild(renderPendingTab(d));
    else if (state.tab === 'health') app.appendChild(renderHealthTab(d));
    else if (state.tab === 'audit') app.appendChild(renderAuditCell(d));
    else app.appendChild(renderTeamTab(d));

    app.appendChild(el('footer', { class: 'foot' }, [
      el('span', { text: bridge() ? T.liveNote : T.previewNote, style: bridge() ? 'color: var(--t3); font-weight: 500;' : '' }),
      el('span', { text: 'nebis ' + (d.audit && d.audit.version ? d.audit.version : '') + ' · ' + d.generatedAt.slice(0, 16).replace('T', ' ') + ' UTC' }),
    ]));

    syncManualModeUi();
    if (keepSearchFocus) {
      var nextSearch = document.getElementById('asset-search');
      if (nextSearch) {
        nextSearch.focus();
        if (selStart !== null && selEnd !== null) {
          try { nextSearch.setSelectionRange(selStart, selEnd); } catch (e) { /* ignore */ }
        }
      }
    }
  }

  function setupModals() {
    document.getElementById('toast-undo').addEventListener('click', function () {
      if (state.undoFn) state.undoFn();
      document.getElementById('toast').classList.remove('open');
      state.undoFn = null;
    });

    ['modal-manual', 'modal-import', 'modal-digest', 'modal-export'].forEach(function (id) {
      var bg = document.getElementById(id);
      bg.addEventListener('click', function (e) { if (e.target === bg) closeModal(id); });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        ['modal-manual', 'modal-import', 'modal-digest', 'modal-export'].forEach(closeModal);
      }
    });

    document.getElementById('x-close').addEventListener('click', function () { closeModal('modal-export'); });
    document.getElementById('x-cancel').addEventListener('click', function () { closeModal('modal-export'); });
    document.getElementById('x-confirm').addEventListener('click', confirmExport);

    // Manual add modal
    var mTitle = document.getElementById('m-title');
    var mBody = document.getElementById('m-body');
    var mKind = document.getElementById('m-kind');
    var mCat = document.getElementById('m-cat');
    var mBoundsWrap = document.getElementById('m-bounds-wrap');
    var mWhen = document.getElementById('m-when');
    var mNotWhen = document.getElementById('m-not-when');
    var mTags = document.getElementById('m-tags');
    var mValidUntil = document.getElementById('m-valid-until');
    var mBefore = document.getElementById('m-before');
    var mAfter = document.getElementById('m-after');
    var mSave = document.getElementById('m-save');
    mKind.addEventListener('change', syncManualKindUi);
    syncManualKindUi();
    syncManualModeUi();
    function resetManualForm() {
      mTitle.value = ''; mBody.value = ''; mBefore.value = ''; mAfter.value = '';
      if (mWhen) mWhen.value = '';
      if (mNotWhen) mNotWhen.value = '';
      if (mTags) mTags.value = '';
      if (mValidUntil) mValidUntil.value = '';
      if (mBoundsWrap) mBoundsWrap.open = false;
    }
    document.getElementById('m-cancel').addEventListener('click', function () { closeModal('modal-manual'); });
    document.getElementById('m-close').addEventListener('click', function () { closeModal('modal-manual'); });
    mSave.addEventListener('click', function () {
      if (state.savingManual) return;
      var title = mTitle.value.trim();
      var body = mBody.value.trim();
      if (!title || !body) { showToast(T.needTitleBody); return; }
      var isRule = mKind.value !== 'playbook';
      var when = isRule && mWhen ? mWhen.value.trim() : '';
      var notWhen = isRule && mNotWhen ? mNotWhen.value.trim() : '';
      var tags = isRule && mTags ? parseTagsInput(mTags.value) : [];
      if (isRule && tags.length) {
        var tagErr = validateTags(tags);
        if (tagErr) { showToast(tagErr); return; }
      }
      var validUntil = isRule && mValidUntil ? mValidUntil.value.trim() : '';
      var before = mBefore.value.trim();
      var after = mAfter.value.trim();
      var hasBa = Boolean(before && after);
      var b = bridge();
      if (b) {
        var payload = {
          scope: isRule ? 'memory' : 'skill',
          kind: isRule ? 'rule' : 'playbook',
          title: title,
          claim: body,
          body: body,
          tool: 'ui-manual',
          beforeAfter: hasBa ? { before: before, after: after } : undefined,
        };
        if (when) payload.when = when;
        if (notWhen) payload.notWhen = notWhen;
        if (tags.length) payload.tags = tags;
        if (validUntil) payload.validUntil = validUntil;
        state.savingManual = true;
        mSave.disabled = true;
        mSave.textContent = T.saving;
        b.capture(payload).then(function () {
          resetManualForm();
          closeModal('modal-manual');
          state.tab = 'pending';
          showToast(locale === 'zh' ? '已写入待审提案（可在「待沉淀」核验采纳）' : 'Saved as pending proposal');
          syncFromBridge();
        }).catch(function (err) {
          showToast((locale === 'zh' ? '写入失败：' : 'Write failed: ') + err.message);
        }).finally(function () {
          state.savingManual = false;
          mSave.disabled = false;
          syncManualModeUi();
        });
        return;
      }
      var asset = {
        id: 'manual-' + Date.now(),
        kind: mKind.value,
        subkind: mKind.value === 'playbook' ? 'template' : 'rule',
        title: title,
        summary: body.slice(0, 140),
        body: body,
        category: mCat.value,
        tier: hasBa ? 'T2' : 'T0',
        tierDetail: hasBa ? T.tiers.T2 : T.tiers.T0,
        reuses: 0,
        reusesTotal: 0,
        lastUsedAt: null,
        updatedAt: new Date().toISOString(),
        evidenceCount: 0,
        evidence: [],
        beforeAfter: hasBa ? { before: before, after: after } : null,
        shareReady: hasBa,
        shareReason: hasBa ? (locale === 'zh' ? '含前后对比示例，可推荐给团队' : 'Includes before/after example') : '',
        copyPrompt: makeCopyPrompt(title, body, mKind.value, { when: when, notWhen: notWhen }),
        isPreviewDraft: true,
        audit: { storageKind: mKind.value === 'playbook' ? 'skill' : 'memory', scope: cur().scope, proposalId: null, hash: 'preview' },
      };
      if (when) asset.when = when;
      if (notWhen) asset.notWhen = notWhen;
      if (tags.length) asset.tags = tags;
      if (validUntil) asset.validUntil = validUntil;
      cur().assets.unshift(asset);
      resetManualForm();
      closeModal('modal-manual');
      state.tab = 'assets';
      render();
      showToast(T.toastAdded, function () {
        var i = cur().assets.indexOf(asset);
        if (i >= 0) cur().assets.splice(i, 1);
        render();
        showToast(T.toastUndone);
      });
    });

    // Import modal
    var iText = document.getElementById('i-text');
    var iHost = document.getElementById('i-host');
    document.getElementById('i-cancel').addEventListener('click', function () { closeModal('modal-import'); });
    document.getElementById('i-close').addEventListener('click', function () { closeModal('modal-import'); });
    document.getElementById('i-save').addEventListener('click', function () {
      var text = iText.value.trim();
      if (!text) { showToast(T.needPaste); return; }
      var host = iHost.value.trim() || (locale === 'zh' ? '手动导入' : 'imported');
      cur().pending.unshift({
        id: 'import-' + Date.now(),
        sourceType: 'signal',
        kind: 'rule',
        title: text.split(/[。！？\\n]/)[0].slice(0, 48),
        body: text,
        category: 'general',
        reason: (locale === 'zh' ? '从 ' : 'Imported from ') + host + (locale === 'zh' ? ' 粘贴导入，可编辑后收进资产库' : '; edit and save'),
        tier: 'T0',
        tool: host,
        signalType: 'S2',
        createdAt: new Date().toISOString(),
        evidence: [],
        beforeAfter: null,
        commandHint: 'nebis import --file draft.json --draft --write',
      });
      iText.value = ''; iHost.value = '';
      closeModal('modal-import');
      state.tab = 'pending';
      render();
      showToast(T.toastImported);
    });

    // Digest modal
    document.getElementById('d-close').addEventListener('click', function () { closeModal('modal-digest'); });
    document.getElementById('d-done').addEventListener('click', function () { closeModal('modal-digest'); });
    document.getElementById('d-print').addEventListener('click', function () { window.print(); });
    document.getElementById('d-copy').addEventListener('click', function () {
      var d = cur();
      var top3 = d.assets.slice().sort(function (a, b) { return b.reusesTotal - a.reusesTotal; }).slice(0, 3);
      var md = [
        '# ' + T.digestTitle + ' · ' + d.projectName,
        '',
        '- ' + T.statTotal + '：' + d.assets.length + '（' + T.statTotalSub(d.assets.filter(function (a) { return a.kind === 'rule'; }).length, d.assets.filter(function (a) { return a.kind === 'playbook'; }).length) + '）',
        '- ' + T.statReuse(d.days) + '：' + d.summary.reusesInWindow,
        '- ' + T.statVerified + '：' + d.assets.filter(function (a) { return a.tier !== 'T0'; }).length,
        '',
        '## ' + T.digestTopTitle,
      ].concat(top3.map(function (a, i) { return (i + 1) + '. ' + a.title + '（' + a.reusesTotal + ' 次）'; })).join('\\n');
      copyText(md);
    });
  }

  window.addEventListener('nebis-bridge-ready', function () { render(); });
  setupModals();
  render();
})();
`
}
