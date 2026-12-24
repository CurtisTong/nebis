# SPEC-07：发布与技能门禁接入团队策略

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-07（对应方案 Spec B） |
| **状态** | 待实施 |
| **优先级** | P0 |
| **所属计划** | [SPEC-PLAN-2026-12-24](./spec-plan-2026-12-24.zh-CN.md) |
| **依赖** | [SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md) |
| **预估规模** | M（1–2 人日） |

---

## 1. 背景与问题

在 SPEC-06 建立团队策略契约后，当前发布与风险门禁（[publish.mjs](../packages/cli/src/publish.mjs)、[risk.mjs](../packages/cli/src/risk.mjs)、[replay.mjs](../packages/cli/src/replay.mjs)）仍存在四处缺口：

1. **发布闸门未校验 Replay 隔离与镜像 Digest**：[publish.mjs](../packages/cli/src/publish.mjs#L283-L307) 仅检查技能提案是否有未过期的 replay 运行记录，不复核该次运行是否满足团队策略要求的 `docker` 隔离与 `@sha256` 镜像 Digest；
2. **未拦截历史自动合入条目**：在个人模式下曾通过 `AUTO_MERGE_MEMORY_ADD: true` 自动合入的条目（`overrode: ['auto-merge']`），进入团队模式后仍可被 `publish` 发往团队库；
3. **页面元数据缺少策略与 Replay 审计字段**：`renderBody` 未写入 `nebis_policy_hash`、`nebis_auto_merged` 及技能的 Replay 证据摘要，导致下游 CI（SPEC-08）无法独立复核；
4. **`publish job` 未记录团队仓库基线 HEAD 与完整策略摘要**：发生争议或需回溯时，本地 job 无法对应到发布时的团队仓库状态。

---

## 2. 目标与非目标

### 目标

- `publish`、`risk`、`replay` 统一消费 SPEC-06 的团队生效策略（fail-closed）。
- 技能发布前置强制复核 Replay 运行记录的隔离性与镜像 Digest，并将 Replay 证据摘要写入发布页面 frontmatter。
- 团队模式下发布闸门对带 `auto-merge` 标记的条目一律硬拒绝（无 `--force` 豁免）。
- 页面元数据与本地 `publish job` 补齐策略摘要、仓库基线 HEAD、正文 hash、是否自动合入等审计字段。

### 非目标

- 不在发布流程中自动执行 `git commit` / `git push`（Git 提交继续由人工完成）。
- 不引入网络请求或外部 `git` 进程强依赖（读取 `.git/HEAD` 采用纯文件系统解析，兼容常规仓库、detached HEAD 与 worktree）。

---

## 3. 核心契约设计

### 3.1 `readPolicy` 接入团队策略

更新 [packages/cli/src/publish.mjs](../packages/cli/src/publish.mjs) 中的 `readPolicy(config, teamState)`：

- **团队模式（`teamMode === true`）**：
  - 若 `teamState.valid !== true`：返回 `enabled: false, teamInvalid: true, teamProblems: [...]`，所有 `publish plan` / `--write` 一律拒绝并明确打印 `team-manifest-invalid(...)`。
  - 若 `teamState.valid === true`：`enabled`、`allowSkills`、`denyProjects`、`prefix`、`requireIsolation`、`requireImageDigest`、`autoMergeMemoryAdd` 全部取自团队策略；`policy.hash` 使用 SPEC-06 的 64 位 `teamPolicyHash`；`policy.source = 'team'`。
- **个人模式（`teamMode === false`）**：
  - 沿用现有本机 `config.json` 行为，`policy.source = 'local'`。

### 3.2 技能发布前置门禁（隔离 + Digest）

在 `eligibilityOf`（[publish.mjs](../packages/cli/src/publish.mjs#L271)）中，当 `proposal.scope === 'skill'` 且 `policy.allowSkills === true` 时：

1. `replayEvidenceOf` 除返回 `found`、`ageDays`、`retentionDays` 外，额外从 `readReplayRun` 提取并校验 `executor` 证据：
   - `executorType`（需为 `'docker'`）
   - `image`（需含 `@sha256:[a-f0-9]{64}`）
   - `network`（需为 `'none'`）
   - `mount`（需为 `'ro'` 或 `'snapshot'`，禁止 `'rw'`）
   - `runId`、`verdict`（需为 `'improved'`）
2. 复用 [risk.mjs](../packages/cli/src/risk.mjs) 中的 `isolatedExecutor` / `digestPinned` 判定规则（避免双份逻辑漂移）：
   - 当 `policy.requireIsolation === true` 且运行记录不满足隔离要求：追加拒绝原因 `skill-replay-not-isolated(...)`；
   - 当 `policy.requireIsolation === true && policy.requireImageDigest === true` 且未钉住镜像 Digest：追加拒绝原因 `skill-replay-no-image-digest(...)`；
   - 以上拒绝原因**均不可被 `--force` 豁免**。
3. 同时，在 `replay` 执行阶段与 `proposal accept`（[risk.mjs](../packages/cli/src/risk.mjs)）阶段，均通过 SPEC-06 的 `applyTeamPolicy` 生效，成员无法在团队模式下用本地 `config.json` 降级为 `local` 执行或跳过 Digest 校验。

### 3.3 硬拒绝自动合入条目（无 `--force` 豁免）

- 判定函数 `isAutoMergedProposal(proposal)`：
  `Array.isArray(proposal?.overrode) && proposal.overrode.includes('auto-merge')`
- 在 `eligibilityOf` 中：
  - 当 `policy.source === 'team'`（或 `policy.autoMergeMemoryAdd === false` 且处于团队模式）且 `isAutoMergedProposal(proposal)` 时，追加拒绝原因：
    `auto-merged-not-human-approved(re-record or accept manually before publishing to team)`
  - 该原因属于硬闸门，**`publish --force` 与 `publish all` 均不可覆盖或豁免**。

### 3.4 页面元数据补齐（`renderBody`）

更新 `renderBody` 生成的 YAML frontmatter（保持现有字段完全兼容，新增以下字段）：

```yaml
---
title: "..."
type: convention
project: "..."
nebis_proposal: p-20261224-001
nebis_hash: <12位正文sha256>
nebis_kind: memory # 或 skill
nebis_project: <12位项目id>
nebis_policy_hash: <64位规范化策略sha256>
nebis_auto_merged: false
# 以下 5 项仅在 nebis_kind == skill 时写入
nebis_replay_run: r-20261224-001
nebis_replay_executor: docker
nebis_replay_image: alpine@sha256:<64hex>
nebis_replay_network: none
nebis_replay_mount: ro
source: nebis
---
```

说明：
- `nebis_hash` 保持与现有 `bodyHashOf({ kind, text, projectId })` 一致，保证已发布页面幂等校验不破坏；
- 页面底部来源行同步补充策略摘要前 12 位便于人工阅读。

### 3.5 `publish job` 记录团队仓库基线 HEAD 与策略摘要

1. 纯文件系统实现 `readGitHead(repoRoot)`：
   - 处理常规 `.git/HEAD`（支持 `ref: refs/heads/...`、读取松散 ref 与 `.git/packed-refs`、支持 detached HEAD 40 位 hex）；
   - 处理 `.git` 为文件的情况（worktree / submodule 中的 `gitdir: ...`）；
   - 非 Git 目录或读取失败时返回 `null`（不抛异常）。
2. 本地 `publish job`（`.nebis/publish/jobs/<id>.json`）的 `policy` 与根字段补充：
   - `policy.source`: `'team' | 'local'`
   - `policy.hash`: 团队模式下为 64 位 `teamPolicyHash`
   - `teamRepoBaseHead`: 发布写入前团队仓库的 `HEAD` SHA（40 位 hex 或 `null`）
   - `approval.autoMerged`: `boolean`（团队模式下恒为 `false`）

---

## 4. 涉及文件

- [packages/cli/src/publish.mjs](../packages/cli/src/publish.mjs)
- [packages/cli/src/risk.mjs](../packages/cli/src/risk.mjs)（导出供 `publish.mjs` 复用的隔离与 Digest 校验原语）
- [packages/cli/src/replay.mjs](../packages/cli/src/replay.mjs)（确认消费团队覆盖后的配置）
- `packages/cli/test/spec-07-team-publish-gates.mjs`（新增单测）

---

## 5. 验收标准

1. 团队模式下，未经过隔离容器或未钉住 `@sha256` Digest 的技能提案在 `publish plan` 与 `publish <id> --write`（含 `--force`）均被拒绝。
2. 个人模式下曾自动合入（`overrode: ['auto-merge']`）的记忆提案，切入团队模式后无论是否传 `--force` 均被 `publish` 拒绝；人工 `accept` 的同内容提案可正常发布。
3. 发布的记忆页与技能页 frontmatter 完整包含 `nebis_proposal`、`nebis_hash`、`nebis_policy_hash`、`nebis_auto_merged`，技能页额外包含 5 项 `nebis_replay_*` 字段。
4. 本地 `publish job` 记录了 `policy.hash`、`policy.source` 与 `teamRepoBaseHead`，且在团队仓库为 detached HEAD / 常规分支 / 非 Git 目录下均工作正常。
5. 现有 `packages/cli/test/publish*.mjs` 与 `npm test` 全部通过。
