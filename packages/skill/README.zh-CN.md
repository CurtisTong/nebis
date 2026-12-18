# @nebis/skill

[English](README.md) | **简体中文**

面向 Agent Skills 生态（[agentskills.io](https://agentskills.io/specification)）的 `nebis` 技能，需配合 `@nebis/cli` 使用。

## 安装

```bash
npx skills add CurtisTong/nebis
npm i -g @nebis/cli && nebis init
```

## 技能覆盖的核心场景

- **接入与任务前检索**：`setup`（宿主接线预览）、`recall`（任务前本地检索）、`conflicts` / `improve` / `lessons` / `preflight`（冲突检查与对照评测准备）。
- **日常验收与效果评估**：`today` 与 `feedback --pending`（预览后带 `reviewToken` 确认）、`experiment report`（分实验组核对抽样与应答）、`outcomes` / `gaps` / `health` / `effects` / `insights` / `impact`。
- **复盘与闸门审阅**：`reflect --compact --json`（生成最多 3 份带真实会话证据的提案）、`proposal` 审阅（接受 / 拒绝 / 回滚）及 `doctor` / `audit` 诊断。

MIT。见 [主 README](../../README.zh-CN.md)。
