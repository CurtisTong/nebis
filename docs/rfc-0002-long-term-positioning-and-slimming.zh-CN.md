# RFC：nebis 长期定位、瘦身终态与多包独立发版

| 字段 | 内容 |
| --- | --- |
| **文档编号** | RFC-0002 |
| **状态** | Implemented（已落地，提交 `a661347`） |
| **承接文档** | [RFC-0001（0.7.x 阶段定位与瘦身）](./archive/rfc-0.7-positioning-and-slimming.zh-CN.md) |
| **编写日期** | 2026-12-21 |
| **基线提交** | `main` @ `a490345`（RFC-0001 Batch 1–9 瘦身解耦已完成） |
| **相关文档** | [README.zh-CN.md](../README.zh-CN.md) · [value-grill.zh-CN.md](./archive/value-grill.zh-CN.md) · [team-provider.md](../packages/skill/skills/nebis/references/team-provider.md) |

> **本文档是什么**：对 [RFC-0001 §7](./archive/rfc-0.7-positioning-and-slimming.zh-CN.md#7-待拍板问题) 中延后的 4 项关键决策（D1–D4）、长期定位以及多包发版策略给出最终拍板，并作为后续代码清理、包结构收敛与发版流水线改造的实施规格。

---

## 0. 决策总表（一页纸结论）

| 编号 | 议题 | 最终拍板 | 关键影响与边界 |
| --- | --- | --- | --- |
| **P0** | 长期产品定位 | **本地、可审计、可核验的人机协作资产层**（双轨分层：通用资产底座 + 研发增强闭环） | 卖可信、可审计、跨宿主携带，不做黑盒自动改写，不做企业 BI/ROI/费用平台 |
| **D1** | `nebis eval` 与 `@nebis/ledger` | **删除并归档**（不拆 `@nebis/eval`）；`@nebis/ledger` 与 `analytics.schema.json` 一并归档移除 | 删除 18 个纯 `eval` 命令 + `reflection-usage` + `eval` 命令分组 + 25 个评测/BI 源码文件；经依赖审计确认，`report` 属零 BI 依赖的本地漏斗/闸门诊断（`explain` 与 `@nebis/dsh` 消费），重归类至 `ops`；`boundaries.mjs`、`tasks.mjs`（去掉 CLI 与 `sync`/`test-results`）、`exposure.mjs`（仅内部 `buildEffects`）收敛为活跃 L1 内部原语 |
| **D2** | `today` 与 `feedback` 归属 | **拆分处置**：删除 `feedback`；保留 **精简版 L1 `today`** 作为核心入口 | `today` 剥离 `roi`、`experiment`、`feedback`、`--review` 与 `--prices`，仅汇报待审提案、重复纠正与知识复核优先动作；`@nebis/dsh` 同步移除 `feedback`/`reflection-usage` 链路并适配精简版 `today` |
| **D3** | 低层机器命令顶层别名 | **长期保留顶层别名**（`hook`、`record`、`usage`、`reflect-submit`、`propose`） | 作为稳定机器契约（类比 Git plumbing），永久不放入默认 12 命令 `--help`，避免破坏存量 Hook、Codex 命令哈希、插件与 Skill |
| **D4** | `packages/cli/ui/server.mjs` 归属 | **继续留在 `@nebis/cli/ui`**，并在 `@nebis/cli` 暴露独立 `nebis-ui` bin | 仍隔离在 `src/` 外、零第三方依赖、仅监听 `127.0.0.1`；与 `assets-ui.mjs` 同包保证前后端桥接协议一致；未来若引入前端构建或第三方依赖再拆 `@nebis/ui` |
| **V1** | 多包版本与发版策略 | **解除全量同版本强制，转为“核心绑定 + 外围独立 SemVer”** | `@nebis/nebis` 与 `@nebis/cli` 保持精确同版本；其余 5 个外围包（`@nebis/skill`、`@nebis/dsh`、`@nebis/opencode`、`@nebis/registry`、`@nebis/provider-gbrain`）独立 SemVer，通过协议/契约版本解耦 |

---

## 1. 长期定位（P0）

### 1.1 正式定位声明

> **nebis 是本地、可审计、可核验的人机协作资产层（a local, auditable asset layer for AI collaboration）。**

它将个人与团队在 AI 协作中沉淀下来的经验、口径、模板、SOP 与技能，统一纳入本地可审计文件存储，经由分级核验闸门（T0–T3）确认后，跨宿主复用。

### 1.2 双轨分层模型

| 轨道 | 目标受众 | 核心入口 | 核验档位 |
| --- | --- | --- | --- |
| **通用资产底座（默认）** | 研发 + 职能（产品、运营、法务、HR、财务等） | `add`、`ui` / `nebis-ui`、`import`、`mcp`、`recall`、`export`、`proposal`、`today` | T0（人工直录 / 跨宿主导入）+ T2（前后对比 `before-after`） |
| **研发可信闭环（增强）** | 使用 CLI / IDE 宿主的研发团队 | `setup`、Hook / 插件自动采集 S1/S2、`reflect`、`replay`、`knowledge`、`corrections` | T1（真实会话证据绑定）+ T3（离线交错回放实测） |

### 1.3 长期 Anti-Goals（明确不做）

1. 不做模型代理、Prompt 托管 SaaS 或 Agent 运行时。
2. 不做企业级 AI 费用记账、Token 账单、价格表、ROI 敏感性、A/B 抽样实验或跨机 BI 报表平台。
3. 不做无证据、无审阅、不可回滚的静默“自动记忆”。
4. 内核（`packages/cli/src/` 与 `packages/cli/bin/`）永久保持 **零运行时依赖、零网络调用、零模型调用、零常驻后台进程**。

---

## 2. 四项延后决策详解（D1–D4）

### 2.1 D1：删除并归档 `nebis eval` 与 `@nebis/ledger`

#### 决策依据

- RFC-0001 已将 20 个 `eval` 命令与 30 个源码模块冻结并在静态 import 层面与 L1 隔离。
- 若整包迁出为 `@nebis/eval`，反而会为 7,600+ 行未经证实需求的历史代码（ZCode SQLite 同步、价格表计费、A/B 实验、ROI 敏感性、多套 HTML 看板）签下跨包存储兼容合同，反向锁死 `.nebis/` 存储结构演进。
- 全部历史代码在 `v0.6.1` 及 `a490345` 提交中完整保留于 Git 历史，随时可追溯或按需重提最小子集。

#### 精确清理与边界审计

1. **移除的 CLI 命令（19 个）与命令分组（1 个）**：
   - 删除 `eval` 命令分组（`COMMAND_GROUPS` 收敛为 `asset`、`remote`、`ops` 3 组）；
   - 删除 18 个原 `eval` 命令：`experiment`、`pilot`、`preflight`、`roi`、`impact`、`cost`、`tasks`、`feedback`、`sync`、`daily`、`weekly`、`insights`、`analytics`、`outcomes`、`effects`、`compare`、`lessons`、`ranking`；
   - 删除 `reflection-usage` 命令（原挂在 `ops` 下的 DSH 专属复盘记账）。
2. **删除的源码与内置文件（25 个模块 + 1 个 schema）**：
   - `packages/cli/src/`：`experiment.mjs`、`pilot.mjs`、`preflight.mjs`、`roi.mjs`、`impact.mjs`、`cost.mjs`、`feedback.mjs`、`sync.mjs`、`sqlite-usage.mjs`、`dashboard.mjs`、`daily-evidence.mjs`、`insights.mjs`、`insights-html.mjs`、`analytics.mjs`、`outcomes.mjs`、`compare.mjs`、`lessons.mjs`、`ranking.mjs`、`review-sampling.mjs`、`savings.mjs`、`score.mjs`、`test-results.mjs`、`usage-tasks.mjs`、`reflection-usage.mjs`、`commands-eval.mjs`；
   - `packages/cli/builtin/analytics.schema.json`。
3. **移除的工作区包（1 个）**：
   - 删除 `packages/ledger/`（`@nebis/ledger`），同步清理根 `package.json`、`package-lock.json`、发版流水线与文档。
4. **经依赖审计确认保留的活跃组件**：
   - **`report`（重归类至 `ops`）**：`report.mjs` 仅读取 L1 本地队列、批次、提案与读取日志，无任何 BI/ROI/计费/实验依赖，且为 `nebis explain` 与 `@nebis/dsh` 侧边栏提供本地漏斗与闸门状态数据，因此保留在 `ops` 分组下（不再标为 `eval` / `frozen`）。
   - **L1 内部任务与曝光原语**：`boundaries.mjs`（66 行，Hook 侧任务边界记录）、`tasks.mjs`（移除 `cmdTasks` CLI 入口及 `sync`/`test-results` 依赖，仅作为 `corrections`/`knowledge`/`exposure` 的内部任务分组器）、`exposure.mjs`（移除 `effects` CLI 入口，仅作为 `knowledge-review.mjs` 的曝光统计内部模块），并将 `daily-evidence.mjs` 中仅有的 38 行 `adoption()` 内联进 `knowledge-review.mjs`。

### 2.2 D2：拆分 `today` 与 `feedback`

- **`feedback`**：随 D1 删除。逐任务人工打分抽样验收在真实日常使用中摩擦过高，且主要服务于已移除的 ROI/实验评测链路。
- **`today`（精简版 L1 核心入口）**：
  - 继续保留在默认 12 个核心命令中，但彻底剥离 `roi.mjs`、`experiment.mjs`、`feedback.mjs` 依赖，移除 `--review` 与 `--prices` 参数；
  - 精简后的 `today` 只做纯粹的 L1 待办汇总：
    1. 当前作用域待审提案数（`proposals`）；
    2. 待处理的重复纠正数（`corrections`）；
    3. 知识复核优先动作（`knowledge.priority`，源自 `buildKnowledgeReview`，最多 3 条可执行下一步命令）；
    4. 组合为统一的 `actions[]` 列表与 `warnings[]`，同时支持 `--scope`、`--locale`、`--json`。
- **`@nebis/dsh` 适配**：
  - `packages/dsh/assistant.js` 移除对 `nebis reflection-usage` 的调用与阻断逻辑；
  - `packages/dsh/shortcuts.js` 与 `packages/dsh/panel.js` 移除 `pending` / `feedbackPreview` / `feedbackConfirm` / `receiptReview` / `reviewDisplayed` 验收链路；`shortcuts.today` 适配精简版 `today` 输出（保留 `proposals`、`corrections`、`actions`、`warnings` 及 `status` 计数）。

### 2.3 D3：长期保留 5 个低层机器命令顶层别名

- `hook`、`record`、`usage`、`reflect-submit`、`propose` 作为稳定机器契约长期保留顶层别名，且**不放回默认 `--help`（12 个核心命令）**，仅在 `nebis --help --all` 与所属分组（`ops` / `asset`）中展示。
- 保证所有已写入宿主配置的 Hook 命令（尤其是绑定命令哈希的 Codex）、外置插件（`@nebis/dsh`、`@nebis/opencode`）与已分发 `SKILL.md` 零破坏升级。

### 2.4 D4：`ui/server.mjs` 留在 `@nebis/cli/ui` 并暴露 `nebis-ui` bin

- `packages/cli/ui/server.mjs`（242 行，零外部依赖）继续保留在 `@nebis/cli/ui/`（严禁进入 `src/`）。
- 在 `packages/cli/package.json` 的 `bin` 中新增：
  ```json
  "nebis-ui": "./ui/server.mjs"
  ```
- 安全与离线守卫不变量不变：
  - `packages/cli/src/` 与 `packages/cli/bin/` 保持 100% 零网络模块与零网络 API；
  - `ui/server.mjs` 是全包唯一 HTTP 监听点，严格绑定 `127.0.0.1`，校验同源 `Origin` 与 `X-Nebis-UI: 1`，所有写操作均通过 CLI 执行且永不传 `--force`。
- **未来拆分红线**：仅当 UI 引入前端构建工具链或任何第三方运行时依赖时，才拆为独立包 `@nebis/ui`。

---

## 3. 多包发版与版本策略（V1）

### 3.1 当前 7 个工作区包与版本分组

移除 `@nebis/ledger` 后，工作区收敛为 **7 个包**，划分为两组：

| 分组 | 包含包 | 版本策略 | 依赖约束 |
| --- | --- | --- | --- |
| **核心绑定组（Lockstep）** | `@nebis/cli`、`@nebis/nebis` | **强制同版本** | `@nebis/nebis` 必须精确依赖同版本 `@nebis/cli` |
| **外围独立组（Independent SemVer）** | `@nebis/skill`、`@nebis/dsh`、`@nebis/opencode`、`@nebis/registry`、`@nebis/provider-gbrain` | **各自独立 SemVer** | 不再要求与 `@nebis/cli` 同版本号；通过稳定协议（`remote-provider/v1`、`nebis-adapter/v1`、CLI `--json` 契约）解耦 |

### 3.2 发版流水线变更（`.github/scripts/release.mjs` & `.github/workflows/release.yml`）

1. **移除全包同版本校验**：
   - `localPackages()` 不再要求 7 个包版本号全等；
   - 仅校验核心绑定组约束：`@nebis/nebis` 存在且与 `@nebis/cli` 同版本，且 `dependencies['@nebis/cli'] === cli.version`。
2. **按目标过滤或按未发布状态增量发布**：
   - 支持显式目标包过滤（如环境变量 `RELEASE_PACKAGES` 或按包 tag `@nebis/<dir>@<version>`）；
   - 未指定过滤（如统一里程碑 `v<version>` 或手工触发）时，对工作区全部包执行检查：公网尚无该版本（HTTP 404）则发布，已存在同版本则校验版本文档（若为当前提交发布则直接确认，若为历史已发布的独立版本包则跳过不覆盖，避免误报错）。
   - 核心组（`@nebis/cli`、`@nebis/nebis`）发生发布时，执行空缓存安装 `@nebis/nebis@<version>` + `nebis --version` + `nebis init --json` 核验；若本次仅发布外围包，则逐包校验其版本文档与 tarball SHA-512。
3. **Tag 触发支持**：
   - `.github/workflows/release.yml` 同时支持：
     - `v*`（全量检查/核心里程碑发布，校验 `@nebis/cli` 与 `@nebis/nebis` 版本等于 tag）；
     - `@nebis/*@*`（单包独立发布，校验对应包版本等于 tag，若为 `cli` 或 `nebis` 则联动核心绑定组）。

---

## 4. 命令面终态（42 个叶子命令 · 12 核心 + 3 分组）

- **12 个核心命令（`nebis --help`）**：`add`、`today`、`recall`、`status`、`ui`、`import`、`reflect`、`proposal`、`export`、`setup`、`mcp`、`demo`。
- **3 个命令分组**：
  - `asset`（14）：`skills`、`knowledge`、`propose`、`proposal`、`replay`、`versions`、`gaps`、`health`、`conflicts`、`stale`、`corrections`、`improve`、`patterns`、`recurrence`
  - `remote`（4）：`provider`、`publish`、`pull`、`promote`
  - `ops`（13）：`init`、`adapters`、`doctor`、`gc`、`audit`、`schedule`、`trace`、`explain`、`report`、`usage`、`hook`、`record`、`reflect-submit`
- **独立 UI 启动命令**：`nebis-ui`（指向 `packages/cli/ui/server.mjs`）。
- **已移除**：`eval` 分组、18 个原 `eval` 命令、`reflection-usage`、`@nebis/ledger`。

---

## 5. 验证与守卫更新

- [rfc-guards.mjs](../packages/cli/test/rfc-guards.mjs) 更新为 RFC-0002 守卫：
  1. 零网络守卫（`src/` 与 `bin/` 无网络导入/调用，无运行时依赖，唯一 HTTP listener 为 `ui/server.mjs` 且仅绑 `127.0.0.1`）；
  2. `nebis-ui` bin 指向 `./ui/server.mjs`；
  3. `eval` 命令分组与 19 个已删命令均已彻底移除、25 个已删源码模块不再存在；
  4. `cli.mjs` 保持薄分发器与 3 分组结构；
  5. 5 个低层机器命令（`hook`、`record`、`usage`、`reflect-submit`、`propose`）顶层别名保持可用。
- 全量 `npm test`（含更新后的 `.github/scripts/release.test.mjs`）0 失败，且离线 `npm pack --workspaces --offline --dry-run` 覆盖全部 7 个包。
