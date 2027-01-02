# SPEC-47：端到端产品场景验证套件与标准

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-47 |
| **状态** | Ready |
| **优先级** | P0 |
| **依赖** | SPEC-44, SPEC-45, SPEC-46 |
| **对应优化项** | P0 #1（缺乏完整的真实任务效果证明）、新增 `docs/product/scenario-validation.md`、修订 `docs/testing/product-validation.zh-CN.md` & `docs/testing/cross-agent-reuse-validation.zh-CN.md` |

## 1. 背景与现状问题

现有验证脚本分散在 `knowledge-lifecycle.mjs`、`cross-agent-reuse.mjs`、`verify-host-e2e.mjs`、`verify-cross-agent-reuse.mjs`、`verify-team-governance.mjs` 与 `verify-runtime-backends.mjs`，缺少：
1. 一份面向产品经理与评估者的统一场景验证标准文档 `docs/product/scenario-validation.md`；
2. 一个端到端一键聚合验证驱动 `scripts/verify-scenarios.mjs`（明确区分离线夹具 E2E、真机回环 E2E 与真实任务 L3 效果对照，输出结构化 JSON 证据报告）；
3. `product-validation.zh-CN.md` 与 `cross-agent-reuse-validation.zh-CN.md` 中对验证时间、版本、证据产物、未验证项目与跨 Agent 任务效果对比的规范化矩阵。

## 2. 目标与非目标

- **目标**：
  1. 新增 `docs/product/scenario-validation.md`，为 6 大产品核心场景（S1 个人首用闭环、S2 个人知识维护与治理、S3 多 Agent 跨宿主复用、S4 团队 Git 技能供应链门禁、S5 运行时策略编译与 PreToolUse/证据链隔离、S6 审计账本/备份恢复/离线取证）定义标准化验收契约、输入、断言、失败拒绝条件、证据等级与未验证清单。
  2. 新增 `scripts/verify-scenarios.mjs` 与 `package.json` 中的 `"verify:scenarios"` 脚本：在隔离临时目录 + 独立 `HOME`/`USERPROFILE` 下端到端执行 S1–S6 全套 CLI 工作流，输出 `nebis-scenario-validation/v1` JSON 报告（含 `verifiedAt`、`cliVersion`、`nodeVersion`、`platform`、`evidenceClass`、`scenarios[]`、`unverified[]`）；支持 `--real-hosts` 可选串联真机宿主脚本（无二进制时诚实标记 `skipped`）。
  3. 修订 `docs/testing/product-validation.zh-CN.md`（补充标准化“验证时间 / 版本 / 证据 / 未验证项目”总表）与 `docs/testing/cross-agent-reuse-validation.zh-CN.md`（补充跨 Agent 实际任务效果对比框架与现状口径）。
- **非目标**：不伪造真实任务 L3 效果数据，不依赖联网或真实外部 LLM 凭证即可通过默认离线场景验证。

## 3. 详细设计

### 3.1 `scripts/verify-scenarios.mjs`
- CLI 参数：`[--scenario S1|...|all] [--json] [--real-hosts]`
- 隔离环境：新建 `mkdtemp`，独立 `HOME`/`USERPROFILE`，清除 `NEBIS_TEAM_DIR`/`NEBIS_REMOTE_DIR`/`NEBIS_REMOTE_PROVIDER`/`DSH_PROFILE_DIR`；执行结束自动清理临时目录。
- 6 个端到端场景验证（调用构建后的 `packages/cli/bin/nebis.mjs`）：
  - **S1（个人首用闭环）**：`setup`/`init` → `add --draft` → `today` → `proposal accept` → `export --write` → `recall` 命中 → `doctor --json`；
  - **S2（知识生命周期与维护）**：记录 S1/S2 → `reflect` → 提案含证据 → `proposal reject` & `proposal accept` → `stale`/`knowledge` 治理预览与确认 → `audit`；
  - **S3（多 Agent 跨宿主复用）**：同一 store 导出到 `claude-code`/`codex`/`opencode`，校验 `nebis-memory` SHA-256 字节一致、`recall` 同 `knowledgeId`、过期项不泄漏、跨项目隔离；
  - **S4（团队供应链门禁）**：签发 Ed25519 团队清单 + `packageDigest` → `remote team validate` 通过 → 篡改技能文件 → `export --write` 退出码 `3` 且账本记录 `skill:admission` 拒绝；
  - **S5（运行时安全证据链）**：`init --preset strict` → `export --policy-target all --write` → `PreToolUse` 拦截写入 `nebis-event/v1` → `skills ingest` 触发 Declared-vs-Observed 违规自动隔离 → 退出码 `3`；
  - **S6（审计、备份与取证恢复）**：`ops backup --write` → 模拟恢复校验 `ops restore --write` → `skills forensics --write` 生成脱敏取证包 → `doctor --strict` 校验账本完整性。
- 报告结构 `nebis-scenario-validation/v1`：
  - `schema: 'nebis-scenario-validation/v1'`
  - `verifiedAt`, `cliVersion`, `nodeVersion`, `platform`
  - `evidenceClass: 'isolated-cli-e2e' | 'real-host-loopback'`
  - `summary: { total, passed, failed, skipped }`
  - `scenarios: Array<{ id, name, status, durationMs, assertions, evidenceClass, error? }>`
  - `unverified: Array<{ area, reason, requiredAction }>`（显式列出真机模型 L3 收益、实体 Windows 机器、外部真实 OpenShell/Conduit 后端等未验证项）。

### 3.2 新增 `docs/product/scenario-validation.md` & 修订两份测试文档
- 清晰对照 `problem-scenarios.md`，补全验收标准、命令、证据分级与未验证清单；
- 修订 `docs/testing/product-validation.zh-CN.md` 与 `docs/testing/cross-agent-reuse-validation.zh-CN.md`，保留全部既有被 `docs-sync.mjs` / `cross-agent-reuse.mjs` 守卫的章节与事实，增量补充规范化验证元信息表与跨 Agent 任务效果对比框架。

## 4. 改动文件清单
- 新增：`scripts/verify-scenarios.mjs`
- 修改：`package.json`（新增 `"verify:scenarios"` 与 `"preverify:scenarios": "npm run build"`）
- 新增：`docs/product/scenario-validation.md`
- 修改：`docs/testing/product-validation.zh-CN.md`、`docs/testing/cross-agent-reuse-validation.zh-CN.md`
- 新增测试：`packages/cli/test/spec-47-scenario-validation.mjs`

## 5. 验收标准
- `npm run build && npm run typecheck` 通过；
- `npm run verify:scenarios -- --json` 全部 6 场景 `passed` 且退出码 `0`；
- `node --test packages/cli/test/spec-47-scenario-validation.mjs packages/cli/test/cross-agent-reuse.mjs packages/cli/test/docs-sync.mjs` 全通过。
