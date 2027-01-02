# nebis 产品优化实施计划与 Spec 拆分（SPEC-44 ~ SPEC-52）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | SPEC-PLAN-2027-01-02-PRODUCT-OPTIMIZATION |
| **状态** | Completed（2027-01-02；`SPEC-44` ~ `SPEC-52` 全部由 `opencode-cli` 实现并通过主控全仓验收） |
| **承接基线** | `v0.7.0-beta.1`（已完成 `SPEC-01` ~ `SPEC-43`、[RFC-0005](./rfc-0005-full-lifecycle-security-control-plane.zh-CN.md)、[RFC-0006](./rfc-0006-out-of-the-box-control-plane-alignment.zh-CN.md)） |
| **范围** | 10 项核心产品优化问题、五项架构统一改造（A–E）、六层用户任务文档重构与 4 篇新增文档，拆分为 `SPEC-44` ~ `SPEC-52` |
| **执行模式** | 主控编排 + OpenCode 按 Spec 顺序独立实施 + 主控双轴（Standards / Spec）验收门禁 |

---

## 1. 硬不变量与架构红线（严禁破坏）

1. **离线内核红线（`packages/cli/test/rfc-guards.mjs`）**：
   - `packages/cli/src/` 与 `packages/cli/bin/` 零网络导入/调用、零模型调用、零第三方运行时依赖、零常驻进程；
   - `packages/cli/src/` 导入图严格无环；
   - `packages/cli/src/cli.ts` 保持 ≤ 600 行；
   - `COMMAND_GROUPS` 严格保持 `asset`(14)、`remote`(5)、`ops`(16)，不新增顶层命令，不恢复 RFC-0002 D1 移除的 `eval`/`experiment`/`roi` 等命令；
   - `DEFAULTS`（`packages/cli/src/risk-config.ts`）与 `packages/cli/builtin/defaults.json` 严格同步；
   - 新增 flag 必须在 `cli-flags.ts`、`cli.ts`、`cli-help.ts`、`types.ts` 同步登记。
2. **向后兼容（Additive Only）**：所有现有 JSON 输出与存储格式只做向后兼容增量扩展；旧数据可读且不被静默升级为已验证。
3. **证据与口径红线（`packages/cli/test/docs-sync.mjs`）**：离线夹具测试 ≠ 真实宿主 E2E ≠ 真实任务 L3 效果证明；缺失遥测永标 `runtimeConformance: "unobserved"`；启发式标 `heuristic`，外部扫描标 `advisory`，transcript 提取标 `host-transcript`。
4. **双前端边界冻结（`AGENTS.md`）**：`assets-ui*.ts` 与 `packages/cli/ui/server.mjs` 仅做现有视图维护与缺陷修复，不新增富交互前端功能。
5. **测试隔离**：所有新测试使用独立临时目录与独立 `HOME`/`USERPROFILE`，清除 `NEBIS_TEAM_DIR`、`NEBIS_REMOTE_DIR`、`NEBIS_REMOTE_PROVIDER`、`DSH_PROFILE_DIR`。

---

## 2. Spec 拆分总表

| 编号 | 名称 | 优先级 | 依赖 | 对应优化项 | 验收测试 |
| --- | --- | :---: | --- | --- | --- |
| **SPEC-44** | [统一内部事件协议与运行时证据链](./spec-44-unified-event-and-evidence-chain.zh-CN.md) | P0 | 无 | P0 #2 + 架构 A + `docs/testing/runtime-conformance.md` | `packages/cli/test/spec-44-unified-event-and-evidence-chain.mjs` |
| **SPEC-45** | [统一宿主能力矩阵与降级标准](./spec-45-host-capability-matrix-and-degradation.zh-CN.md) | P0 | 无 | P0 #3 + 架构 B + `known-limitations*.md` | `packages/cli/test/spec-45-host-capability-matrix-and-degradation.mjs` |
| **SPEC-46** | [一键初始化、五步主流程与配置分层](./spec-46-guided-setup-and-core-workflow.zh-CN.md) | P0/P1 | SPEC-45 | P0 #4 + P1 #8 + 架构 E + `first-value*.md` | `packages/cli/test/spec-46-guided-setup-and-core-workflow.mjs` |
| **SPEC-47** | [端到端产品场景验证套件与标准](./spec-47-scenario-validation-suite.zh-CN.md) | P0 | SPEC-44, 45, 46 | P0 #1 + `docs/product/scenario-validation.md` + 验证记录修订 | `packages/cli/test/spec-47-scenario-validation.mjs` |
| **SPEC-48** | [三臂任务效果评价体系](./spec-48-task-effect-evaluation.zh-CN.md) | P0 | SPEC-44, 47 | P0 #5 + 架构 C | `packages/cli/test/spec-48-task-effect-evaluation.mjs` |
| **SPEC-49** | [知识新鲜度、有效期基线与淘汰治理](./spec-49-knowledge-freshness-and-retirement.zh-CN.md) | P1 | 无 | P1 #6 | `packages/cli/test/spec-49-knowledge-freshness-and-retirement.mjs` |
| **SPEC-50** | [跨作用域与团队知识冲突治理增强](./spec-50-cross-scope-and-team-conflict-governance.zh-CN.md) | P1 | SPEC-49 | P1 #7 + 团队策略语义收口 | `packages/cli/test/spec-50-cross-scope-and-team-conflict-governance.mjs` |
| **SPEC-51** | [统一运行时可观测性、健康状态与报告体验](./spec-51-unified-observability-and-health.zh-CN.md) | P2 | SPEC-44, 45 | P2 #10 + 架构 D | `packages/cli/test/spec-51-unified-observability-and-health.mjs` |
| **SPEC-52** | [六层用户任务文档信息架构重构](./spec-52-six-layer-docs-architecture.zh-CN.md) | P1 | SPEC-44 ~ 51 | P1 #9 + 六层文档 + 9 份修订 + `team-onboarding.md` + `troubleshooting.md` | `docs-sync.mjs` + `rfc-guards.mjs` + `host-support.mjs` + `version-compatibility.mjs` |

---

## 3. 验收与进度账本

| Spec | 实现状态 | 构建/类型检查 | 专项测试 | 守卫回归（`rfc-guards`/`docs-sync`） |
| --- | --- | --- | --- | --- |
| SPEC-44 | Implemented & Verified | Pass | Pass (6/6) | Pass (29/29) |
| SPEC-45 | Implemented & Verified | Pass | Pass (5/5) | Pass (35/35) |
| SPEC-46 | Implemented & Verified | Pass | Pass (6/6) | Pass (38/38) |
| SPEC-47 | Implemented & Verified | Pass | Pass (6/6 + 5/5) | Pass (17/17) |
| SPEC-48 | Implemented & Verified | Pass | Pass (10/10) | Pass (32/32) |
| SPEC-49 | Implemented & Verified | Pass | Pass (5/5) | Pass (46/46) |
| SPEC-50 | Implemented & Verified | Pass | Pass (4/4) | Pass (48/48) |
| SPEC-51 | Implemented & Verified | Pass | Pass (6/6) | Pass (22/22) |
| SPEC-52 | Implemented & Verified | Pass | Pass (42/42) | Pass (全仓测试 + eval:gate) |
