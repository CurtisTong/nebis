# @nebis/skill

[English](README.md) | **简体中文**

面向 Agent Skills 生态（[agentskills.io](https://agentskills.io/specification)）的 `nebis` 技能，需配合 `@nebis/cli`（Agent Skills / Rules 的离线安全供应链与复核闸门）使用。

## 安装

```bash
npx skills add CurtisTong/nebis
npm i -g @nebis/cli && nebis init
```

## 技能覆盖的核心场景

- **接入、捕获与检索**：`setup`（宿主接线预览）、`add`（一步记录/采纳/导出规则或技能）、`ui` / `nebis-ui`（离线资产页与本机写回桥接）、`import` / `mcp`（跨宿主导入与接入）、`recall`（任务前本地检索）。
- **日常待办与资产检查**：`today`（待审提案、重复纠正与知识复核优先动作）、`gaps`、`health`、`conflicts`、`stale`、`improve`、`patterns`、`recurrence`。
- **复盘与闸门审阅**：`reflect --compact --json`（生成最多 3 份带真实会话证据的提案）、`proposal` 审阅（接受 / 拒绝 / 回滚）及 `doctor` / `audit` / `report` 诊断。

MIT。见 [主 README](../../README.zh-CN.md)。
