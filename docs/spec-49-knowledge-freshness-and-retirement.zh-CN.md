# SPEC-49：知识新鲜度、有效期基线与淘汰治理

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-49 |
| **状态** | Ready |
| **优先级** | P1 |
| **依赖** | 无 |
| **对应优化项** | P1 #6（知识质量可能随时间下降：加强有效期与淘汰机制） |

## 1. 背景与现状问题

1. 当前 `memory.jsonl` 虽支持 `validFrom` / `validUntil`，但 `nebis add` 与提案合入默认不设有效期、不提供新鲜度分层建议，长期积累后易沉淀过时规则；
2. `packages/cli/src/stale.ts` 检测 `file-changed` / `dependency-changed` 必须依赖用户手工维护的外部 `--file <baseline>` JSON，而记忆与技能已普遍声明 `applicability.paths`，却未自动核对这些路径是否已从项目消失；
3. `stale`、`audit`、`knowledge` 与 `today` 的老化/淘汰工作流分散，缺少统一的“新鲜度分级 + 续期/归档两步预览命令”闭环。

## 2. 目标与非目标

- **目标**：
  1. 在 `lifecycle.ts` 定义确定性新鲜度模型：`FreshnessClass`（`'ephemeral'` 30 天 / `'standard'` 90 天 / `'evergreen'` 无默认过期）与 `FreshnessState`（`'fresh' | 'aging' | 'stale' | 'expired'`），并提供纯函数 `computeFreshness(...)`。
  2. 增强 `nebis add`：支持可选 `--ttl <days>`（在 `cli-flags.ts`/`cli.ts`/`cli-help.ts`/`types.ts` 同步登记）自动换算为 `validUntil`（与 `--valid-until` 互斥，优先校验参数合法性）。
  3. 增强 `stale.ts`：在不破坏现有 `--file <baseline>` 契约的前提下，自动核对活跃记忆中声明了 `applicability.paths` 的字面文件/目录路径——若全部声明路径在当前项目根下均不存在，自动追加原因 `applicability-path-missing`；每条 `stale` 项附带 `freshnessState` 与 `recommendedAction`（`'renew' | 'archive' | 'review'`）。
  4. 增强 `knowledge-review.ts`（`nebis knowledge --json`）：把 `stale` / `expired` / `applicability-path-missing` 统一纳入 `governance.items[]`，为记忆条目生成可预览的两步治理命令（续期或归档：`nebis knowledge govern --action archive|pause --id <id> --reason "..."`，绝不静默删改，仍需 `reviewToken` + `--write`）。
- **非目标**：不自动静默删除或归档任何用户记忆/技能；不破坏现有 `stale --json` 与 `knowledge --json` 既有字段。

## 3. 详细设计

### 3.1 `packages/cli/src/lifecycle.ts`
- 新增常量：`FRESHNESS_TTL_DAYS = { ephemeral: 30, standard: 90, evergreen: null }`
- 新增纯函数 `computeFreshness(entry, { nowMs, lastUsedMs, expiryWindowDays, staleDays, pathMissing })`:
  - 已过期（`lifecycleOf(entry) === 'expired'`）→ `'expired'`
  - 处于到期预警窗口内（`validUntil` 距今 ≤ `expiryWindowDays`）或 `pathMissing` 或长期未用（超过 `staleDays`）→ `'stale'`
  - 超过 `staleDays * 0.6` 未用或距过期 ≤ `expiryWindowDays * 2` → `'aging'`
  - 其余 → `'fresh'`

### 3.2 `packages/cli/src/add.ts` & `cli-flags.ts` & `types.ts` & `cli-help.ts`
- 新增 `--ttl <days>`（正整数 `1..3650`）；同时传入 `--ttl` 与 `--valid-until` 时返回明确错误（退出码 `2`）；计算 `YYYY-MM-DD` 写入 `validUntil`。

### 3.3 `packages/cli/src/stale.ts`
- 检查记忆条目的 `applicability.paths`（仅检查非通配符的字面相对路径，严格禁止 `..` 与符号链接逃逸，复用 `localFile` / `fs.lstatSync` 安全边界）：若该条目声明了至少 1 条字面路径且全部不存在于当前项目根下，增加 `applicability-path-missing` 原因；
- `StaleItem` 增补向后兼容字段：`freshnessState`、`recommendedAction`（`expired` / `applicability-path-missing` → `'archive'`，`inactive` → `'review'`）。

### 3.4 `packages/cli/src/knowledge-review.ts` & `today.ts`
- `knowledge --json` 的 `governance.items[]` 汇总 `stale` 检测到的 `applicability-path-missing` 与长期未用老化项，生成预览命令提示（`archive` / `pause` / `revise`），不自动执行；
- `today --json` 汇总待淘汰/即将过期条目计数与建议命令，保持默认低噪音。

## 4. 改动文件清单
- 修改：`packages/cli/src/lifecycle.ts`、`packages/cli/src/add.ts`、`packages/cli/src/cli-flags.ts`、`packages/cli/src/cli-help.ts`、`packages/cli/src/types.ts`、`packages/cli/src/stale.ts`、`packages/cli/src/knowledge-review.ts`、`packages/cli/src/today.ts`
- 新增测试：`packages/cli/test/spec-49-knowledge-freshness-and-retirement.mjs`

## 5. 验收标准
- `npm run build && npm run typecheck` 通过；
- `node --test packages/cli/test/spec-49-knowledge-freshness-and-retirement.mjs packages/cli/test/rfc-guards.mjs` 全通过。
