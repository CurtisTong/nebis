# SPEC-52：六层用户任务文档信息架构重构与重点修订

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-52 |
| **状态** | Ready |
| **优先级** | P1 |
| **依赖** | SPEC-44 ~ SPEC-51 |
| **对应优化项** | P1 #9（文档内容较多，入门成本高）、五、文档体系六层重构、9 份重点文件修订、新增 `docs/guides/team-onboarding.md` & `docs/operations/troubleshooting.md` |

## 1. 背景与现状问题

Nebis 文档数量多、技术细节完整，但缺少以**用户任务为中心**的六层组织结构：`README.md` / `README.zh-CN.md` 超过 80 KB，新手入门路径与高级运维/审计材料混在一起；缺少面向团队从零接入的端到端指南与面向日常排障的统一手册。

## 2. 目标与非目标

- **目标**：
  1. 将 `docs/README.md` 重构为清晰**六层用户任务信息架构**（同时保留所有被 `docs-sync.mjs` 守卫的必选链接）：
     - `01 产品介绍`（解决什么问题、适用/不适用场景、验证标准）
     - `02 快速开始`（安装、一键 `setup`、首次 15 分钟验收）
     - `03 使用手册`（五步主流程：Skills、Recall、Capture、Policy、新鲜度与冲突治理）
     - `04 安全机制`（签名、准入、撤销、Tier 0–2 执行控制与 `runtime-conformance.md`）
     - `05 团队部署`（`team-onboarding.md`、Git 团队目录、CI 门禁、多团队治理与策略语义）
     - `06 验证与运维`（场景/宿主/跨 Agent/三臂评测、`troubleshooting.md`、恢复矩阵、备份与升级）
     - 独立折叠分区：`维护者与审计参考`（RFC-0002~0006、SPEC-01~52、归档索引）
  2. 新增两份缺失文档（加上 SPEC-44 的 `docs/testing/runtime-conformance.md` 与 SPEC-47 的 `docs/product/scenario-validation.md`，补齐全部 4 份新增文档）：
     - `docs/guides/team-onboarding.md`：团队从零接入指南（初始化团队 Git 仓 → 策略预设与签名 → CI 门禁 → 成员接入与日常验收 → 冲突与撤销演练）；
     - `docs/operations/troubleshooting.md`：常见问题与故障恢复总手册（按症状分类：安装/PATH、Hook 未触发、MCP 配置、导出退出码 3、隔离与撤销、账本/事务损坏、锁超时；与 `docs/guides/recovery.zh-CN.md` 互链，不破坏 `doctor-diagnosis.ts` 既有 `guide` 路径）。
  3. 重点审查并同步修订以下核心文件（严格遵守 `docs-sync.mjs` 与 `rfc-guards.mjs` 全部必备章节与验证表格守卫！）：
     - `README.md` 与 `README.zh-CN.md`：在保持所有守卫必选章节与验证表一致性的前提下，突出核心场景、五步主流程（`init/setup → doctor → work → review → improve`）、统一健康观测、快速价值与清晰限制，中英文能力/版本（`0.7.0-beta.1`）/承诺严格一致；
     - `docs/README.md`：六层重构并登记 `SPEC-44` ~ `SPEC-52` 与 4 份新增文档；
     - `AGENTS.md`：明确开发约束（`rfc-guards.mjs`、`docs-sync.mjs`、统一事件协议 `event-protocol.ts`、宿主能力矩阵 `adapters-catalog.ts`、健康观测 `observability.ts` 单一事实源）与分层测试要求（含 `verify:scenarios`、`eval:task-effect`）；
     - 核对并同步 `docs/guides/first-value.md`、`docs/guides/first-value.zh-CN.md`、`docs/product/known-limitations.zh-CN.md`、`docs/product/known-limitations.md`、`docs/testing/product-validation.zh-CN.md`、`docs/testing/cross-agent-reuse-validation.zh-CN.md`、`docs/team-multi-team-governance.zh-CN.md`、`docs/spec-plan-2027-01-02-product-optimization.zh-CN.md` 的交叉链接与进度账本。
  4. 更新 `packages/cli/test/docs-sync.mjs`，将 4 份新增文档加入断链、CLI 命令存在性与无过度声明守卫。
- **非目标**：不删除既有稳定文档路径（防止外部链接和旧测试失效）；不删减 `docs-sync.mjs` / `rfc-guards.mjs` 所要求的 README 必备章节标题与验证表。

## 3. 改动文件清单
- 新增：`docs/guides/team-onboarding.md`、`docs/operations/troubleshooting.md`
- 修改：`docs/README.md`、`README.md`、`README.zh-CN.md`、`AGENTS.md`、`docs/spec-plan-2027-01-02-product-optimization.zh-CN.md`、`packages/cli/test/docs-sync.mjs`
- 核对同步：SPEC-44~51 已更新的各指南/验证/限制/团队文档

## 4. 验收标准
- `npm run build && npm run typecheck` 通过；
- `node --test packages/cli/test/docs-sync.mjs packages/cli/test/rfc-guards.mjs packages/cli/test/host-support.mjs packages/cli/test/version-compatibility.mjs packages/cli/test/cross-agent-reuse.mjs packages/cli/test/first-value.mjs` 全通过；
- 全量 `npm test`、`npm run eval:gate`、`npm run verify:scenarios -- --json`、`npm run eval:task-effect -- --json` 全通过。
