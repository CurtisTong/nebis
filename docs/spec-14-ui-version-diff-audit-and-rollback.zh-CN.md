# SPEC-14：`nebis-ui` 版本 Diff、审计与回滚可视化

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-14 |
| **状态** | 已完成（2026-12-24） |
| **优先级** | P1 |
| **所属计划** | [SPEC-PLAN-2026-12-24-ROADMAP](./spec-plan-2026-12-24-roadmap.zh-CN.md) |
| **依赖** | [SPEC-10](./spec-10-knowledge-decay-scope-and-retirement.zh-CN.md) |
| **预估规模** | M（1–2 人日） |

---

## 1. 背景与问题

当前 [packages/cli/src/assets-ui.mjs](../packages/cli/src/assets-ui.mjs)（离线静态页）与 [packages/cli/ui/server.mjs](../packages/cli/ui/server.mjs)（`nebis-ui` 本机 `127.0.0.1` 写回桥接）已经支持资产浏览、提案审阅、「健康与冲突」视图与本机录入/导出，但日常治理仍有两处高频操作需要退回命令行：

1. **版本演进不可视**：技能已有 `versions` 历史（`store.mjs skillVersions` / `showVersion`）与记忆治理修订链（`govern-memory.mjs sourceIds` / `governance`），但界面无法直观对比同一规则/技能相邻版本的正文行级 Diff，也看不到合入时的验证档位、证据数与 `beforeAfter` / Replay 摘要。
2. **审计与回滚缺少闭环**：界面无法直接查看 `nebis audit`（T+7 未读、强制合入/`forced`、`overdue`）与 SPEC-10 衰减/退场建议（`reasonCodes`、`scopeWarnings`、`recommendedAction`、`nextCommand`），也无法在 `nebis-ui` 中以“预览计划 → 展示影响范围 / `reviewToken` → 人工确认写回”的两步方式执行 `knowledge govern` 退场或 `audit --rollback` 回滚。

---

## 2. 目标与非目标

### 目标

- **版本 Diff 视图**（离线页与 `nebis-ui` 共用同一数据与渲染逻辑）：
  - 在资产详情中展示版本时间线及相邻版本的行级 Diff（纯原生、零依赖 LCS 算法）；
  - 每个版本关联显示合入时的验证档位、证据数、`beforeAfter` 与 Replay 摘要；
  - 记忆资产通过治理修订链聚合历史版本；技能资产通过 `versions/` 快照与合并提案元数据聚合历史版本。
- **审计与退场视图**：
  - 展示 `audit` 条目（T+7 过期未读、`forced` 强制合入、`stale` / `superseded` 状态）与 SPEC-10 `decaySuggestions`（`status`、`reasonCodes`、`scopeWarnings`、`recommendedAction`、`nextCommand`）；
  - 离线静态页提供可复制的 CLI 命令，不隐藏审计快照；
  - `nebis-ui` 本机桥接模式新增 `knowledge govern` 与 `audit rollback` 的 preview/apply 两步确认接口：先预览并展示影响范围与 `reviewToken`，再人工确认写回。
- **严格守住 RFC-0002 D4 安全红线**：
  - 零第三方运行时依赖、不引入前端构建链；`ui/server.mjs` 严禁移入 `packages/cli/src/`；
  - 继续严格监听 `127.0.0.1`，校验本地 `Host`、同源 `Origin`、每服务随机 `X-Nebis-UI-Token`、`X-Nebis-UI: 1` 与 `application/json`；
  - 所有写回操作均通过既有 CLI 子命令执行，参数以数组形式传给 `spawnSync(process.execPath, [CLI_BIN, ...args])`（禁止 shell 拼接），**永不传递 `--force`**。

### 非目标

- 不引入 React/Vue/打包器/外部 CDN 资源等前端构建工具链（触发 RFC-0002 D4 拆包红线前保持零依赖原生 HTML/JS/CSS）。
- 不做多用户远程 Web 服务、登录认证或跨机访问。
- 不在浏览器侧直接读写 `.nebis/` 文件；所有写回只能经本机桥接调用 CLI。

---

## 3. 核心契约与设计

### 3.1 UI 视图数据扩展（`nebis ui --json`，向后兼容）

在 `buildAssetView()` 返回对象上新增字段（既有顶层字段与 `assets[]` 原字段不变，同步更新 `test/json-contract.mjs` 允许列表与探针）：

```json
{
  "assets": [
    {
      "id": "skill:weekly-check",
      "kind": "playbook",
      "versions": [
        {
          "versionId": "skill:weekly-check@a1b2c3d4e5f6",
          "hash": "a1b2c3d4e5f6",
          "at": "2026-12-20T10:00:00.000Z",
          "current": false,
          "text": "<旧版全文>",
          "source": "skill",
          "proposalId": "p-20261220-001",
          "tier": "T2",
          "evidenceCount": 2,
          "beforeAfter": { "before": "...", "after": "..." },
          "replay": null,
          "diffFromPrevious": null
        },
        {
          "versionId": "skill:weekly-check@f6e5d4c3b2a1",
          "hash": "f6e5d4c3b2a1",
          "at": "2026-12-24T02:00:00.000Z",
          "current": true,
          "text": "<当前全文>",
          "source": "skill",
          "proposalId": "p-20261224-002",
          "tier": "T3",
          "evidenceCount": 3,
          "beforeAfter": null,
          "replay": { "runId": "r-20261224-001", "verdict": "improved", "passed": true },
          "diffFromPrevious": {
            "fromVersionId": "skill:weekly-check@a1b2c3d4e5f6",
            "toVersionId": "skill:weekly-check@f6e5d4c3b2a1",
            "added": 1,
            "removed": 1,
            "truncated": false,
            "lines": [
              { "type": "equal", "text": "---", "oldLine": 1, "newLine": 1 },
              { "type": "del", "text": "旧步骤", "oldLine": 7, "newLine": null },
              { "type": "add", "text": "新步骤", "oldLine": null, "newLine": 7 }
            ]
          }
        }
      ]
    }
  ],
  "auditEntries": [
    {
      "id": "p-20261216-001",
      "scope": "memory",
      "target": "memory.jsonl",
      "appliedAt": "2026-12-16T00:00:00.000Z",
      "ageDays": 8,
      "used": false,
      "forced": false,
      "overrode": [],
      "stale": true,
      "liveState": "live",
      "lifecycle": "active"
    }
  ],
  "decaySuggestions": [
    {
      "knowledgeId": "memory:m-20261201-001@a1b2c3d4e5f6",
      "kind": "memory",
      "status": "retire-recommended",
      "reasonCodes": ["expired"],
      "scopeWarnings": [],
      "recommendedAction": "archive",
      "nextCommand": "nebis knowledge govern --scope project --action archive --id memory:m-20261201-001@a1b2c3d4e5f6 --reason \"expired\" --json"
    }
  ],
  "governanceHistory": {
    "memory": [],
    "policies": []
  }
}
```

- **`assets[].versions[]`**：
  - 按时间从旧到新排列，最后一项为当前版本（`current: true`）；每项 `diffFromPrevious` 为上一版本 → 本版本的行级 diff，第一项为 `null`；
  - 技能：从 `skillVersions` + `showVersion` 读取 `versions/<name>/<hash>.md` 历史正文，结合匹配的合并提案补充 `proposalId` / `tier` / `evidenceCount` / `beforeAfter` / `replay`；`at` 取提案 `appliedAt`/`ts`，缺失时取版本文件 `mtime` ISO；仅纳入可解析、非符号链接的本地版本；
  - 记忆：从当前记忆行沿 `sourceIds` / `supersedes` 与 `governance` 修订事件向前追溯历史正文，`versionId` 使用 `memory:<id>@<memoryHash 前12位>`，`tier` 按现有 T1/T0 规则，`diffFromPrevious` 为相邻修订正文 diff；
  - 行级 diff 使用确定性 LCS 算法（纯函数，可单测），单次最多输出 200 行（超出置 `truncated: true`），行结构固定 `{ type: 'equal' | 'add' | 'del', text, oldLine: number|null, newLine: number|null }`。
- **`auditEntries[]`**：复用从 [packages/cli/src/inspect-audit.mjs](../packages/cli/src/inspect-audit.mjs) 抽出的纯只读构建函数（`audit --json` 的 `rows` 字段集合；不触发 `--rollback` 写盘），全量保留 `stale` / `forced` / `used` / `liveState` 等判定，不含本机绝对路径以外的新增敏感信息。
- **`decaySuggestions[]`**：复用 SPEC-10 `versions[].decay` 派生，字段固定为 `knowledgeId`、`kind`、`status`、`reasonCodes`、`scopeWarnings`、`recommendedAction`、`nextCommand`，按 `reasonCodes` 优先级排序；无命中时为空数组。
- **`governanceHistory`**：透传 SPEC-10 治理历史（`memory` / `policies`，含 `reasonCodes`、`context`、`canRestore`），用于展示退场/恢复轨迹。
- `--examples` 页面继续只包含内置示例，**严禁**把真实 store 的 versions/audit/decay 快照嵌入示例 HTML（既有防泄露行为不得回退）。

### 3.2 本地桥接新端点（`packages/cli/ui/server.mjs`）

在既有安全层（`Host` 白名单、`X-Nebis-UI-Token`、同源 `Origin`、`X-Nebis-UI: 1`、`application/json`、256KB 请求体上限）之后新增：

| 端点 | 方法 | 请求体 | 行为 |
| --- | --- | --- | --- |
| `/api/knowledge/govern/preview` | `POST` | `{ id, action, reason, text?, validUntil? }` | 校验后调用 `nebis knowledge govern --action ... --scope ... --id ... --reason ... [--text ...] [--valid-until ...] --json`（**不带 `--write`**），返回 CLI 预览 JSON（含 `reviewToken`、`before`/`after`、`risk`、`next`） |
| `/api/knowledge/govern/apply` | `POST` | 同上 + `reviewToken`（64 位小写 hex） | 携带 `--review-token <token> --write --json` 调用 CLI 写回；缺/非法 token 一律拒绝，不写盘 |
| `/api/audit/rollback/preview` | `POST` | `{}` | 调用 `nebis audit --json --scope ...`（只读），返回 `{ candidates, snapshotHash, reviewToken, expiresAt }`：`candidates` 为 `stale === true` 的审计行，`snapshotHash` 为候选集的稳定摘要，`reviewToken` 由服务端随机生成并绑定 `{scope, root, snapshotHash}` |
| `/api/audit/rollback/apply` | `POST` | `{ reviewToken }` | 校验一次性 `reviewToken`（未过期、未使用）后重新运行 `audit --json` 并比对 `snapshotHash`；一致时调用 `nebis audit --rollback --json --scope ...`，不一致返回 `409` 且不写盘 |

入参白名单与校验（任一不满足返回 HTTP `400` 与 `{ error, message? }` / `{ error, code }`，绝不执行 CLI）：

- 允许的 `action` 固定为 `revise` / `pause` / `demote` / `archive` / `resume`；`id` 必须匹配完整版本标识（`memory:<id>@<12hex>` 或 `skill:<name>@<12hex>`，沿用 `versionedId` 校验）；`reason` 非空 trim 长度 1–300；`text` 仅 `revise` 允许且非空；`validUntil` 仅记忆 `revise` 允许且匹配真实 `YYYY-MM-DD`；
- 拒绝未知字段（尤其是 `force` / `--force` / `shell` / `command` / `args` 等）；`reviewToken` 必须 `^[a-f0-9]{64}$`；
- 参数一律通过数组传给 `spawnSync(process.execPath, [CLI_BIN, ...args], { cwd })`，不得拼接 shell 字符串；`--scope` 固定使用服务端启动参数解析结果；
- 服务端维护进程内一次性 token 表（TTL 15 分钟，使用后立即失效）；服务重启后旧 token 自动失效；
- 对 CLI 非零退出：保持现有 `parseJsonResult` 语义映射为 HTTP `400`（`--json` CLI 错误信封透传）；跨源/缺 token/缺 `X-Nebis-UI`/Host 非法仍返回 `403`，`content-type` 不符返回 `415`。

### 3.3 渲染与离线降级

- **离线 `nebis ui --write` / `--html`**：完整嵌入版本时间线、相邻版本行级 Diff、验证档位/证据/`beforeAfter`/Replay 摘要、`auditEntries`、`decaySuggestions` 与 `governanceHistory` 快照；**不渲染写回按钮**，每条审计/退场项提供“一键复制 CLI 命令”；页面 100% 离线可用，不发起网络请求。
- **本机 `nebis-ui`**：注入 `/bridge.js` 后，版本/审计/退场区块显示 preview → confirm 交互：点击治理动作先调用 preview 端点，弹出影响范围（before/after、原因码、`reviewToken` 摘要）与“确认写回”按钮；确认后调用 apply 端点；成功后调用 `/api/data` 刷新。审计回滚同样先 preview 展示候选行与 `snapshotHash`，再确认 apply。
- **安全渲染**：所有文本使用 `textContent` / 已有转义辅助函数或 `safeJsonForHtml` 注入，禁止把 store 内容拼入 `innerHTML`；保持 HTML CSP（离线页 `default-src 'none'`，桥接页仅由服务器替换 `script-src`/`connect-src` 允许同源脚本），不引入外部资源。
- 未注入桥接（离线页）时检测 `window.__nebisBridge` 是否存在，不存在则隐藏所有写回按钮、仅保留复制命令，严禁在离线页调用 `/api/*`。

---

## 4. 涉及模块与修改清单

- [packages/cli/src/inspect-audit.mjs](../packages/cli/src/inspect-audit.mjs)：抽出并导出纯只读 `buildAuditReport(scope, cwd, { now?, days? })`（供 CLI 与 UI 共用同一判定；不改变既有 `audit` 输出与退出码）。
- [packages/cli/src/assets-ui-assets.mjs](../packages/cli/src/assets-ui-assets.mjs)：新增行级 diff 纯函数与版本时间线/审计/退场渲染、复制命令与桥接 preview/apply 交互脚本；保持零依赖与原 CSP。
- [packages/cli/src/assets-ui.mjs](../packages/cli/src/assets-ui.mjs)：`buildAssetView` 汇总 `assets[].versions[]`、`auditEntries[]`、`decaySuggestions[]`、`governanceHistory`；在离线与非离线模式复用同一视图数据。
- [packages/cli/ui/server.mjs](../packages/cli/ui/server.mjs)：新增 `/api/knowledge/govern/preview|apply` 与 `/api/audit/rollback/preview|apply` 路由、入参白名单、一次性 token 表与快照校验；扩展 `bridgeJs` 暴露对应方法。
- [packages/cli/test/json-contract.mjs](../packages/cli/test/json-contract.mjs)：登记 `ui` 视图新增字段（`assets[].versions`、`auditEntries`、`decaySuggestions`、`governanceHistory`）。
- 测试：扩展 [packages/cli/test/assets-ui.mjs](../packages/cli/test/assets-ui.mjs) 与 [packages/cli/test/p1-provider-ui-bridge.mjs](../packages/cli/test/p1-provider-ui-bridge.mjs)，覆盖版本时间线/行级 Diff 数据与渲染、离线页隐藏写回按钮与复制命令、`--examples` 不泄露真实数据、跨源/缺 token/缺 `X-Nebis-UI`/非法参数/`force` 拒绝、govern preview→apply 与 audit rollback preview→apply 闭环、快照漂移 `409` 与一次性 token 失效。

---

## 5. 验收标准

1. 离线 `nebis ui --write` / `--html` 与本地 `nebis-ui` 均能正确渲染知识/技能的版本时间线、相邻版本行级 Diff、验证档位/证据/`beforeAfter`/Replay 摘要，以及审计条目与 SPEC-10 衰减/退场建议；离线页无写回按钮、提供可复制 CLI 命令且 100% 离线可用；`--examples` 页面不包含真实 store 数据。
2. `nebis-ui` 治理写回严格两步确认：preview 不修改任何文件并返回 `reviewToken`；apply 缺少/非法/过期/重复使用 token 或含未知参数（含 `force`）时拒绝且数据不变；成功 apply 后 `knowledge` / `audit` 可见一致轨迹。审计回滚 preview 返回候选与快照；apply 时 token 无效或审计快照已变化（`409`）拒绝写盘；成功 apply 后 `nebis audit --json` 与数据状态一致。
3. 所有 `/api/*` 请求继续强制校验 `Host`、同源 `Origin`、`X-Nebis-UI-Token`、POST 的 `X-Nebis-UI: 1` 与 `application/json`；跨源请求返回 `403`；桥接与内核中均不存在 shell 拼接或 `--force` 传递。
4. `node --test packages/cli/test/assets-ui.mjs`、`node --test packages/cli/test/p1-provider-ui-bridge.mjs`、`node --test packages/cli/test/json-contract.mjs`（或包含其的 smoke）与 `node packages/cli/test/rfc-guards.mjs` 全部通过；根目录 `npm test` 通过。
