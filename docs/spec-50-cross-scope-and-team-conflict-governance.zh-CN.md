# SPEC-50：跨作用域与团队知识冲突治理增强

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-50 |
| **状态** | Ready |
| **优先级** | P1 |
| **依赖** | SPEC-49 |
| **对应优化项** | P1 #7（团队知识冲突处理复杂：完善冲突治理）、团队策略相关 RFC/规范明确策略继承、冲突及撤销语义 |

## 1. 背景与现状问题

1. `packages/cli/src/conflicts.ts` 目前只做基础句式冲突只读报告，未对跨作用域（`team` vs `project` vs `user`）的优先级裁决、团队强制策略覆盖冲突以及跨作用域重复遮蔽给出结构化裁决建议与可预览治理命令；
2. `nebis knowledge --json` 的治理建议尚未包含跨作用域冲突/重复项；
3. `remote team validate --explain` 对多级 `extends` 继承链中“子团队尝试放宽被父级收紧拦截”的冲突解释不够结构化，且策略继承/冲突/豁免/撤销语义分散在多份历史 SPEC 中。

## 2. 目标与非目标

- **目标**：
  1. 增强 `packages/cli/src/conflicts.ts`：
     - 将每条冲突归类为 `conflictKind`: `'team-mandatory-override' | 'cross-scope-contradiction' | 'same-scope-contradiction' | 'cross-scope-shadow'`；
     - 按确定性作用域优先级（`team:mandatory` > `project` > `team` > `user` > `builtin`）计算 `resolution`: `{ winner, overridable, rationale, suggestedCommands[] }`（可由本地治理解决的冲突给出可直接预览的 `nebis knowledge govern --action pause|archive ...` 命令；`team:mandatory` 冲突标 `overridable: false`）；
     - 导出可复用纯函数 `buildConflicts(scope, cwd, opts)` 供 `knowledge-review.ts` 消费。
  2. 增强 `packages/cli/src/knowledge-review.ts`：将跨作用域冲突与遮蔽纳入 `governance.items[]`（带 `scopeSpan: 'cross-scope' | 'same-scope'` 与 `resolution` 建议），不自动改写任何数据。
  3. 增强 `packages/cli/src/team-policy.ts` / `team-validate.ts`：在 `remote team validate --explain --json` 中输出结构化 `policyInheritance`: `{ chain[], tighteningConflicts[], exemptionIntersection[], revocationPropagation[] }`，直观说明每一条生效策略的来源与冲突裁决原因。
  4. 修订 `docs/team-multi-team-governance.zh-CN.md`（同步版本号至 `0.7.0-beta.1`，新增“策略继承、冲突裁决、豁免交集与撤销传播语义权威矩阵”）。
- **非目标**：不引入在线 RBAC/审批服务；不允许 `--scope team` 写入；不改变团队策略单调收紧语义。

## 3. 详细设计

### 3.1 `packages/cli/src/conflicts.ts`
- 新增 `SCOPE_PRECEDENCE = { 'team:mandatory': 5, project: 4, team: 3, user: 2, builtin: 1 }`；
- 保留 `conflicts --json` 既有顶层结构与 `conflicts[]` 字段（`key`、`reason`、`sources`），为每条冲突增量附加：
  - `conflictKind`
  - `scopes: string[]`
  - `resolution: { winner: ConflictSource | null; overridable: boolean; rationale: string; suggestedCommands: string[] }`
- 同时扫描跨作用域同名/高相似记忆或本地规则与团队强制技能冲突，作为 `cross-scope-shadow` / `team-mandatory-override` 报告（确保无误报且兼容既有 `conflicts` 测试）。

### 3.2 `packages/cli/src/team-policy.ts` & `team-validate.ts`
- 记录继承合并过程中每一项被父级收紧覆盖的子级字段（如子级设 `requireSignature: false` 但父级为 `true` → 记录 `tighteningConflicts[]`：`{ field, parentValue, childValue, effectiveValue, reason: 'monotonic-tighten' }`）；
- 透出到 `remote team validate --explain --json` 的 `policyInheritance` 区块与文本解释输出。

### 3.3 `docs/team-multi-team-governance.zh-CN.md`
- 增补权威语义表：覆盖字段级继承规则（Boolean OR / 数值取更严 / 列表交集或并集 / 豁免交集 / 撤销传播与版本化 tombstone 优先级），并交叉引用 `SPEC-06`/`SPEC-25`/`SPEC-26`/`SPEC-50`。

## 4. 改动文件清单
- 修改：`packages/cli/src/conflicts.ts`、`packages/cli/src/knowledge-review.ts`、`packages/cli/src/team-policy.ts`、`packages/cli/src/team-validate.ts`
- 修改：`docs/team-multi-team-governance.zh-CN.md`
- 新增测试：`packages/cli/test/spec-50-cross-scope-and-team-conflict-governance.mjs`

## 5. 验收标准
- `npm run build && npm run typecheck` 通过；
- `node --test packages/cli/test/spec-50-cross-scope-and-team-conflict-governance.mjs packages/cli/test/policy-detect-conflicts.mjs packages/cli/test/policy-precedence.mjs packages/cli/test/rfc-guards.mjs` 全通过。
