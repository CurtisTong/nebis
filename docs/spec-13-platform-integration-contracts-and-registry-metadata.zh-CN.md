# SPEC-13：AI Coding Platform 三大集成契约（v1）与 Registry 团队侧元数据

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-13 |
| **状态** | 已完成（2026-12-24） |
| **优先级** | P0 |
| **所属计划** | [SPEC-PLAN-2026-12-24-ROADMAP](./spec-plan-2026-12-24-roadmap.zh-CN.md) |
| **依赖** | [SPEC-08](./spec-08-team-repo-ci-validation.zh-CN.md)、[SPEC-10](./spec-10-knowledge-decay-scope-and-retirement.zh-CN.md)、[SPEC-12](./spec-12-offline-knowledge-effect-benchmarks.zh-CN.md) |
| **预估规模** | M（1–2 人日） |

---

## 1. 背景与问题

按 [RFC-0002 §1.3](./rfc-0002-long-term-positioning-and-slimming.zh-CN.md#13-与团队级-ai-coding-platform-的边界与三大集成面)，nebis 作为团队级 AI Coding Platform 的 **Knowledge Governance 子系统**，需要同时支撑三条集成契约面：

1. **Git 仓库 + CI 门禁面**（`nebis-team.json`、`nebis remote team policy-hash` / `validate`）；
2. **MCP / 宿主分发面**（`nebis mcp`、`nebis export`、`nebis adapters`）；
3. **数据消费面**（CLI `--json`、`@nebis/registry`、健康度/冲突/审计/离线基准输出）。

当前存在两类风险：

1. **缺少跨命令的版本化集成契约与守卫**：平台侧消费 `remote team validate --json`、MCP tools、`knowledge/health/conflicts/audit --json`、`benchmarks/run-all.mjs --json` 与 `nebis-registry status --json` 时，尚无集中声明的 v1 契约文档和自动化契约回归测试；后续字段改名或退出码漂移容易无意破坏上游平台解析。
2. **团队侧缺少 Owner 与多项目使用情况元数据**：`@nebis/registry` 已有 `receipt` / `feedback` 原语与清单 `schema: 1`，但技能条目尚未统一暴露可选 `owner`，也没有基于多项目收据聚合的技能级 `consumers` 覆盖汇总，平台看板无法直接消费。

---

## 2. 目标与非目标

### 目标

- 编写平台无关的正式集成契约文档 `docs/platform-integration.zh-CN.md`，固化 **Platform Integration Contract v1**，逐项明确三条集成面的命令入口、输入/输出 JSON Schema、稳定错误码与退出码、版本兼容策略与非目标边界。
- 在 `@nebis/registry` 团队清单与状态导出中补齐**可选团队侧元数据**（不污染个人 `.nebis/` 存储）：
  - 技能级可选 `owner`（字符串标识，如团队或维护者代号，不含敏感个人隐私）；
  - 聚合多项目 `receipt` 生成的技能级 `consumers` 覆盖汇总（消费项目别名、当前是否命中团队最新正文、滞后项目列表）。
- 新增自动化契约守卫测试 `packages/cli/test/platform-contracts.mjs`（以及 `@nebis/registry` 元数据测试），锁死三条集成面的关键字段、类型、只读/写入边界与退出码，并接入根 `npm test`。
- 更新 [docs/README.md](./README.md) 索引及必要的中英文 README 说明。

### 非目标

- 不在 nebis 内核引入中心化 HTTP API、数据库、身份认证/RBAC 或组织架构同步逻辑。
- 不在开源主仓文档中写入任何内部公司平台名称、内网域名、内部仓库地址或私有流水线配置。
- 不改变 MCP 工具数量与名称（固定 3 个：`recall` / `capture` / `list_assets`），不改变默认 12 核心命令与 3 命令分组结构。

---

## 3. 核心契约与设计

### 3.1 三大集成面 v1 稳定契约

所有 JSON 成功响应输出到 stdout；失败时若请求 `--json`（或 MCP 工具调用）输出统一错误信封 `{ "error": "<message>", "code": <number> }`，退出码与 `code` 一致。通用退出码沿用 `cli-core.mjs EXIT_CODES`：

| 退出码 | 名称 | 语义 |
| :---: | --- | --- |
| `0` | `OK` | 成功 |
| `1` | `FAILURE` | 一般执行失败/校验不通过（如 `remote team validate`） |
| `2` | `USAGE` | 参数/用法/输入文件非法 |
| `3` | `REFUSED` | 版本/策略/审批/存储校验拒绝或 registry 错误 |
| `4` | `ALREADY_SETTLED` | 目标已处理（如提案已结算） |
| `5` | `PARTIAL` / 冲突阻断 | 部分被拒或发布基于冲突/未解决项被阻断 |

#### 3.1.1 Git 仓库 + CI 门禁面（`nebis-team/v1`）

- 入口命令：
  - `nebis remote team policy-hash [--dir <team-repo>] [--json]`
  - `nebis remote team validate [--dir <team-repo>] [--trusted-policy-hash <64-hex>] [--changed <paths>] [--json]`
- `policy-hash --json` 稳定字段：
  ```json
  { "dir": "/abs/team-repo", "policyHash": "<64位小写hex>" }
  ```
- `validate --json` 稳定字段（`ok` 为布尔；`checked.pages` / `checked.skills` 为数字；`errors[]` 每项固定 `code` / `file` / `detail` 三个字符串字段）：
  ```json
  {
    "ok": false,
    "dir": "/abs/team-repo",
    "policyHash": "<64位小写hex>",
    "trustedPolicyHash": "<64位小写hex或原样非法值>",
    "checked": { "pages": 3, "skills": 1 },
    "errors": [{ "code": "page-policy-hash-mismatch", "file": "assets/nebis/p-20261224-001.md", "detail": "..." }]
  }
  ```
- 契约锁死：退出码语义（`0` 校验通过 / `1` 校验失败或清单非法 / `2` 参数用法错误）；`ok`、`dir`、`policyHash`、`trustedPolicyHash`、`checked`、`errors[].code/file/detail` 字段名与类型；`errors[]` 即使为空也必须是数组。
- 说明：SPEC-08 原文中 `errors[].detail` 为实际字段名（不是 `message`）；平台侧解析必须读取 `detail`。

#### 3.1.2 MCP / 宿主分发面（`nebis-mcp/v1`）

- 入口：`nebis mcp [--scope project|user] [--host <id>]`（stdio JSON-RPC 2.0，支持协议版本 `2024-11-05` / `2025-03-26` / `2025-06-18`）与 `nebis export [--json] [--pack <id>]`。
- JSON-RPC 方法固定支持：`initialize`、`ping`、`tools/list`、`tools/call`；错误码 `-32600`（非法请求）、`-32601`（方法不存在）、`-32602`（参数/工具名缺失）。
- `tools/list` 必须且仅返回 3 个工具，名称与输入 schema 锁死（`additionalProperties: false`）：
  - `recall`：必填 `query`；可选 `limit`（整数 1–50）、`scope`（`project|user`）、`preview`（boolean，默认 `false`）；**只读**，永不写盘；`preview: true` 为向后兼容的可选扩展，走预算治理预览并返回 `mandatoryBudget` 与 `policy.policyHash`。
  - `capture`：必填 `claim`；可选 `title`、`body`、`kind`（`rule|gotcha|preference|playbook`）、`tool`、`before`、`after`、`when`、`notWhen`、`tags`（string[]）、`aliases`（string[]）、`validUntil`、`scope`、`write`（boolean，默认 `false` 预览）；`write: true` 仅生成待审提案/队列记录，**永不自动合入**。
  - `list_assets`：可选 `scope`、`kind`（`rule|playbook`）、`query`、`days`（整数 1–365）、`locale`（`en|zh`）、`examples`；**只读**。
- `tools/call` 响应：`{ content: [{ type: "text", text: "<JSON string>" }], isError: boolean }`；失败时 `isError: true` 且文本 payload 为 `{ "error": "..." }`。
- `export --json` 稳定顶层字段：`dryRun`、`scope`、`targets[]`、`plans[]`、`memory`、`uninstall`、`index`；`export --pack --json` 稳定字段：`pack`、`scope`、`dryRun`、`outDir`、`memory`、`files[]`、`skipped[]`、`warnings[]`。写回仅由 `--write` 触发，绝不传 `--force`。

#### 3.1.3 数据消费面（`nebis-data/v1`）

- 入口与稳定顶层结构（均要求 `--json`）：
  - `nebis knowledge --json`：`scope`、`window`、`issues[]`、`versions[]`（含 SPEC-10 `versions[].decay`）、`workflows[]`、`retireSuggestions[]`、`priority[]`、`priorityTotal`、`truncated`、`governance`、`warnings[]`、`note`；
  - `nebis health --json`：`scope`、`window`、`skills[]`、`excluded`、`warnings[]`、`note`；
  - `nebis conflicts --json`：`scope`、`total`、`items[]`、`warnings[]`、`note`；
  - `nebis audit --json`：`windowDays`、`rows[]`、`usageTruncated[]`、`usageUnreadable[]`、`unreadable[]`、`usageRetentionDays`，以及 SPEC-10 新增的 `governance: { memory: [], policies: [] }`；
  - `node benchmarks/run-all.mjs --json`：SPEC-12 `schema: 1` 报告字段（`schema`、`generatedAt`、`driver`、`suites`、`projects`、`baselineDiff`）；
  - `nebis-registry status --json`：`schema`、`id`、`name`、`version`、`description`、`publishedAt`、`generatedBy`、`sources`、`skills`、`provenance`、`digest`、`present`、`outDir`，以及可选 `skills[].owner` 与带收据时的 `skills[].consumers`（见 §3.2）。
- 契约锁死：上述顶层字段必须存在且类型稳定（数组即数组，空时为 `[]` 而非 `null`，有意的未知值字段除外）；新增字段只允许向后兼容叠加；破坏性变更必须升级为 `v2` 并在 `docs/platform-integration.zh-CN.md` 声明。
- `test/json-contract.mjs` 作为内核 `--json` 单一事实源，SPEC-10/12/13 的新增字段必须同步登记并通过 smoke 契约校验。

### 3.2 `@nebis/registry` 团队侧元数据扩展（`schema: 1` 向后兼容）

清单 `nebis-team.json` 的 `skills` 条目保持 `schema: 1`，新增可选字段：

```json
{
  "schema": 1,
  "id": "platform",
  "name": "Platform Team",
  "version": "1.0.0",
  "skills": {
    "review-guard": {
      "status": "published",
      "sha256": "<64hex 正文摘要>",
      "owner": "platform-eng",
      "consumers": {
        "total": 3,
        "upToDate": 2,
        "outdated": ["legacy-web"]
      }
    }
  },
  "resolutions": {}
}
```

- **`owner`**：
  - 可选字符串，格式 `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`（团队/维护者代号，不接受空格、邮箱、URL、绝对路径或密钥模式）；类型非法或格式不符 → 退出码 `2`。
  - 写入方式：`nebis-registry publish --owner <skill>=<owner>`（可重复，`plan` 同样接受用于预览）；未提供时沿用同名技能旧 manifest 的 `owner`；提供时覆盖并写入 manifest `skills[name].owner`。未知技能名作为 `--owner` 目标 → 退出码 `2`。
  - `owner` 进入 manifest `metadataHash`（既有 `snapshot()` 已覆盖 `skills` 元数据），变更会自动反映在 release digest；缺失时不影响既有技能校验与发布。
- **`consumers`**：
  - 由 `nebis-registry feedback --from <receipts...>` 与 `nebis-registry status --from <receipts...> --json` 聚合生成，**不在无收据时伪造**：未传 `--from` 时 `status --json` 的 `skills[name]` 不包含 `consumers` 字段（或为缺席）。
  - 聚合规则（确定性）：
    - 收据校验沿用 `feedback()` 既有规则（`consumer` 别名合法、与当前 release 的 `id` 匹配、摘要/版本文档校验通过、同一 consumer 多份收据必须 digest 一致否则退出码 `3`）；
    - 对每个技能 `name`：`total` = 收据 `skills` 映射中包含 `name` 的不同 consumer 数；`upToDate` = 其中收据里 `skills[name]` 等于当前 manifest `skills[name].sha256` 且技能状态为 `published` 的数量；`outdated` = 其余 consumer 别名按字典序排列的数组；
    - 技能被 `revoked` 时不计入 `upToDate`，其消费方进入 `outdated`；`deprecated` 且 hash 一致仍按 hash 判定当前。
  - `feedback --json` 结果新增顶层 `skillsConsumers`（或等价 `skills` 映射，字段名在契约测试中锁死为 `skillConsumers`：`{ "<skill>": { total, upToDate, outdated: [] } }`），保持既有 `current`、`outdated`、`consumers[]` 字段不变。
  - `status` 允许 `--from <files>` 参数；输出在既有字段基础上把 `skills[name]` 补充 `owner`（若有）与 `consumers`（仅带收据时）。

### 3.3 `docs/platform-integration.zh-CN.md` 交付内容

新增文档必须为平台无关、脱敏的正式规范，至少包含：

1. 契约版本与兼容策略（`nebis-team/v1`、`nebis-mcp/v1`、`nebis-data/v1`，向后兼容添加字段、破坏性改动升 v2）；
2. 三条集成面的入口命令、输入参数、完整 JSON 示例、字段说明、错误码与退出码表；
3. 安全与只读/写入边界（MCP `recall`/`list_assets` 只读、`capture` 默认 dry-run、所有写回显式 `--write`/`--review-token`、永不 `--force`、团队 CI 离线确定性校验）；
4. 上游平台对接步骤示例：Git+CI 接入片段（通用 YAML/Shell 伪代码，不含内部平台名/域名）、MCP 宿主配置（`nebis mcp` stdio）、数据消费轮询/归档示例（`knowledge`/`health`/`conflicts`/`audit`/基准报告/registry status）；
5. 已知限制与非目标（离线静态字段防伪边界、无中心化服务/账号/RBAC、无在线 A/B 与计费）。

### 3.4 契约守卫测试

- 新增 `packages/cli/test/platform-contracts.mjs`（加入根 `package.json` 的 `npm test` 命令），使用临时目录与隔离 `HOME`/env，至少覆盖：
  1. **Git+CI**：构造合规团队仓库与含违规策略/页面的仓库，断言 `policy-hash --json`、`validate --json` 字段类型、`errors[].code/file/detail`、退出码 `0`/`1`/`2`，无效参数时 `{error, code}` 信封；
  2. **MCP/宿主**：直接导入 `mcp.mjs`（或通过 stdio JSON-RPC）断言 `initialize` 协议协商、`tools/list` 恰为 `recall`/`capture`/`list_assets` 且 schema 关键属性（`when`/`notWhen`/`tags`/`aliases`/`validUntil`/`write`）存在；`recall` 与 `list_assets` 调用前后存储文件字节完全不变（只读）；`capture` 默认不落盘、`write: true` 进入 pending 且未合并；未知工具/缺参数返回 `isError: true`；`export --json` 顶层字段校验；
  3. **数据消费**：在隔离仓库执行 `knowledge`、`health`、`conflicts`、`audit`、`benchmarks/run-all.mjs --json`，断言顶层字段及类型（含 SPEC-10 `versions[].decay`、`audit.governance`、SPEC-12 `schema: 1` / `projects` / `baselineDiff`）；`nebis-registry status --json` 校验 `owner` 透传与 `--from` 收据聚合 `consumers` 字段；
  4. **文档守卫**：检查 `docs/platform-integration.zh-CN.md` 存在、包含三条契约名与退出码表、且不含常见内部域名/路径模式（沿用 disclose 检查思路）与死链。
- 扩展 `packages/registry/test/registry.mjs` / `governance.mjs`：`--owner` 写入/保留/非法值、`status --from` 与 `feedback` 的 `skillConsumers` 聚合、收据冲突拒绝、`schema: 1` 向后兼容（旧 manifest 无 owner/consumers 仍可 verify/status）。

---

## 4. 涉及模块与修改清单

- 新增 `docs/platform-integration.zh-CN.md`：三大集成面 v1 契约规范与脱敏对接示例。
- [docs/README.md](./README.md)：索引补充 `platform-integration.zh-CN.md`。
- 新增 `packages/cli/test/platform-contracts.mjs`：端到端契约守卫测试，并登记到根 `package.json` `test` 脚本。
- [packages/registry/src/store.mjs](../packages/registry/src/store.mjs)：元数据读取补充 `owner` 等字段的 schema 兼容（若需要）。
- [packages/registry/src/plan.mjs](../packages/registry/src/plan.mjs)：`buildManifest` / `previousGovernance` 保留与写出可选 `owner`，兼容 `schema: 1` 旧清单。
- [packages/registry/src/cli.mjs](../packages/registry/src/cli.mjs)：解析 `--owner <skill=owner>`（`plan`/`publish`）与 `status --from <receipts>`，输出 `owner` 与 `consumers`，校验失败退出码 `2`/`3`。
- [packages/registry/src/governance.mjs](../packages/registry/src/governance.mjs)：导出技能级 `skillConsumers(release, receipts)` 聚合函数并在 `feedback` / `status` 复用。
- [packages/registry/README.md](../packages/registry/README.md) & [packages/registry/README.zh-CN.md](../packages/registry/README.zh-CN.md)：补充 `owner`、`status --from` 与 `skillConsumers` 说明。
- [packages/cli/test/json-contract.mjs](../packages/cli/test/json-contract.mjs)：同步 SPEC-10/12 新增字段（如尚未登记）。
- 若 `validate --json` 现有 `errors[].detail` 与文档不一致，以代码现状 `detail` 为准并修正文档，不改字段名以保持 v1 兼容。

---

## 5. 验收标准

1. `docs/platform-integration.zh-CN.md` 完整覆盖三条集成面的入口、JSON Schema 字段、退出码/错误信封、只读与写入边界、兼容策略与平台对接示例，无内部私有信息；链接有效并已加入 `docs/README.md`。
2. `packages/cli/test/platform-contracts.mjs` 独立覆盖三条契约面并全部通过，且已纳入 `npm test`；其中 MCP `recall`/`list_assets` 只读验证（调用前后存储无变化）、`capture` 默认 dry-run 与 `write: true` 仅生成 pending 得到明确断言；`validate --json` 断言 `errors[].code/file/detail` 与 `0/1/2` 退出码。
3. `@nebis/registry` 保持 `schema: 1` 向后兼容：`--owner` 可写入并在后续发布保留、非法值退出码 `2`；`status --json --from <receipts>` 与 `feedback --json` 正确输出技能级 `consumers` / `skillConsumers` 的 `total`、`upToDate`、`outdated[]`，无收据时不伪造 `consumers`，同一 consumer 冲突收据返回退出码 `3`。
4. `node --test packages/cli/test/platform-contracts.mjs`、`node packages/registry/test/registry.mjs`、`node --test packages/registry/test/governance.mjs`、`node packages/cli/test/rfc-guards.mjs` 与根目录 `npm test` 全部通过。
