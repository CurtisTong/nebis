/**
 * Static CSS for the offline asset library page.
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

.cp-summary {
  display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px;
  margin-bottom: 16px;
}
@media (max-width: 860px) { .cp-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.cp-summary-item {
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-sm);
  padding: 10px 12px; min-width: 0;
}
.cp-summary-label { font-size: 11.5px; color: var(--muted); margin-bottom: 3px; }
.cp-summary-val {
  font-size: 14px; font-weight: 650; word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.cp-table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.cp-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.cp-table th, .cp-table td {
  text-align: left; vertical-align: top; padding: 9px 10px;
  border-bottom: 1px solid var(--border); word-break: break-word;
}
.cp-table th { font-size: 11.5px; color: var(--muted); font-weight: 600; background: var(--surface-2); white-space: nowrap; }
.cp-table tbody tr:last-child td { border-bottom: none; }
.cp-reason { margin-top: 5px; font-size: 11.5px; color: var(--t1); }
.cp-command {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px;
  background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px;
  padding: 5px 7px; word-break: break-all;
}
.cp-reason-input {
  width: 100%; min-width: 170px; padding: 5px 8px; font-size: 12px;
  border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface);
}

@media print {
  body { background: #fff; }
  .banner, .top-actions, .tabs-bar, .toolbar, .card-actions, footer.foot, .toast { display: none !important; }
  .card { break-inside: avoid; box-shadow: none; }
}
`
