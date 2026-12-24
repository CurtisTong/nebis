# 代码评审 · 2026-12-24：全仓分模块复核与优化

> **归档文档**：本文为本次评审与修复的快照，不代表当前行为；当前契约以 [文档索引](../README.md)、源码和测试为准。

- **评审对象**：整仓，2026-12-24 `main`（含 SPEC-10~14、模块拆分）上的工作区优化。
- **方法**：六个独立复核会话先只读检查模块拆分、质量工具、知识衰减、Registry 晋级/冲突、离线基准、UI 版本/回滚，再由各会话与根代理复现、修复并做跨模块回归。
- **验证环境**：隔离的临时 store/HOME；另外在当前会话带有 `NEBIS_REMOTE_DIR` 的环境下跑全量测试，防止测试偶然依赖本机无团队策略。
- **结果**：确认的问题全部修复并补回归测试；`npm test` exit 0（0 failed），离线基准通过。真实 Docker 集成测试 5 条因 `NEBIS_TEST_DOCKER` 未开启而 skipped。

## 1. 拆分与跨模块卫生

| 问题 | 修复 |
| --- | --- |
| `assets-ui.mjs` 拆分后，默认 `nebis ui --write`（不带 `--file`）调用 `layout()` 时缺少导入，正常落盘会 `ReferenceError` | 补回导入；测试覆盖默认写入 `.nebis/reports` 的路径 |
| `export.mjs` 作为兼容门面丢失了拆分前的 9 个公开导出（`DEFAULT_KERNEL_ROOT`、`isLink`、`isDir`、`lstat`、`realOrSelf` 等） | 全部恢复为重导出；删除重复的 `isLink` 实现；加 facade 导出一致性测试 |
| smoke 测试直接 grep 旧文件里的 `isLink`、Windows junction 分支，拆分后假失败 | 断言改指向 `export-primitives.mjs` / `export.mjs` 的真实归属；行为断言不变 |
| 模块拆分后需要防止重新引入循环依赖 | `rfc-guards.mjs` 新增静态/动态相对 import 图无环检查；当前 `packages/cli/src` 无环 |
| `NEBIS_REMOTE_DIR` 被大量测试 fixture 从宿主环境继承，会静默进入 team mode，导致 5 个测试失败或被测行为不再隔离 | 所有复制 `process.env` 的 CLI/registry 测试 fixture 清理该变量；更新 [AGENTS.md](../../AGENTS.md) 的测试隔离约定 |

涉及的拆分入口：`packages/cli/src/export-primitives.mjs`、`publish-core.mjs`（本轮新增的共享门面），以及 Batch 1~5 的 `assets-ui-*`、`publish-*`、`proposal-*`/`risk-*`、`wire-*`/`export-*`、`store-*`/`replay-*`。

## 2. 质量报告与测试守卫

- `scripts/quality-report.mjs` 不再把生成物 `packages/dsh/client.js` 当作手写关键源文件；改为统计 4 个 `client-parts` 源片段，并对最终生成包做语法检查。
- 行数统计不再把末尾换行多算一行；覆盖率输出明确标注为 CLI 单元测试抽样，而非全仓覆盖率。
- 新增的守卫钉住：`packages/cli/src` 无 import 环、export 门面保持旧公开 API、quality 报告排除生成物并纳入 `client-parts`。

## 3. 知识衰减与治理（SPEC-10）

| 已修复问题 | 结果 |
| --- | --- |
| `nextCommand` 原本丢失原因码和触发窗口快照，确认后审计没有 `reasonCodes`/`context` | 参数式 `knowledge govern` 支持 `--reason-codes`、`--context`；`nextCommand` 用安全的 shell 引号携带两者；`audit --json` 能读回相同快照；`--text=` 支持以 `-` 开头的正文 |
| 历史技能版本套用当前正文的栈标签和当前 health 信号，得到错误的 `scope-mismatch` / `post-read-failing` | 历史版本只按自己的版本快照、frontmatter 栈标签和自己的版本证据判断 |
| 历史技能版本只读，但 `nextCommand` 仍输出必然失败的治理命令 | 历史版本保留原因码/warning，`recommendedAction` 与 `nextCommand` 为 `null` 且不进入 `today.priority`；直接调用治理仍明确退出 3 |
| 非字符串 `validUntil` 漏报 `invalid-valid-until`；非法 `validFrom` 会让已过期条目读成 healthy | 日期存在性/真实性分别处理，非法日期告警不再遮蔽真实的过期判定 |
| 参数式 `pause`/`demote`/`resume` 被固定上限 2 个 id 误拦 | 上限交由各治理 handler；`inspect` 仍限 2 个 |

文档同步：[packages/cli/README.md](../../packages/cli/README.md)、[packages/cli/README.zh-CN.md](../../packages/cli/README.zh-CN.md) 的 `knowledge govern` flags。

## 4. Registry 晋级、冲突与状态（SPEC-11 / SPEC-13）

| 已修复问题 | 结果 |
| --- | --- |
| `defer` 只保留磁盘正文且 hash 匹配的旧技能；先 `deprecate` 再 `defer` 时 manifest 中的旧状态丢失，发布清理可能删正文 | `plan.deferred` / `plan.keep`：保留旧 manifest 的状态、sha256、owner、原因、provenance；`applyPlan` 不删除 defer 技能；版本推导不因 defer 抖动 |
| “1 个 active + 另 1 个 expired” 被当成单项目跳过 | 仍生成 promotion，`readiness=blocked`、`blockers=[expired-in-source]`，并在 `skipped` 报 `blocked-by-expired-source` |
| 某来源技能不可读时该来源完全消失，readiness 可误报 ready | 将不可读来源加入 `sources`（`decayStatus=unknown`）并触发 `unreadable-source`；技能目录/正文/`memory.jsonl` 的符号链接逃逸均拒绝并报 problem |
| 损坏的 merged proposal JSON 被静默吞掉，相关技能健康状态回落 warning/T0 | 读取时记 `unreadable-proposal`；元数据不可读时技能 `decayStatus=unknown` |
| `status --json` 不带 `--from` 时透传手写 manifest 中的 `consumers` | 无收据时剥离 `consumers`，仅 `--from` 聚合时输出 |
| 聚合严重度顺序与规格相反；写前 digest 漂移退出码落到通用 3 | `DECAY_RANK` 对齐规格；apply 阶段 digest 漂移抛 `ResolutionBlockedError`（退出 5） |

## 5. 离线基准（SPEC-12）

- 损坏的 baseline（`schema`/`suites`/`projects` 形状错误、项目项非法）在运行前以退出码 2 拒绝，不再抛 `TypeError`。
- `projects`/`e2e` 任务 id 重复、corpus 的 `memory`/`skills` 条目非法（如 `[null]`）在运行前 fail-closed。
- 基线里有、当前报告缺失的项目列入 `missing[]` 并产生 `baseline-project-missing` 告警；`--fail-on-regression` 可阻断。
- Markdown 基线对比区输出完整差值表、缺失指标与告警表。
- 测试补齐：每项目至少 2 个修复任务 + 2 个守护任务、秘密扫描、坏 baseline/重复 taskId/项目缺失回归。

## 6. UI 本地桥接与回滚（SPEC-14）

- `audit rollback` 的 `reviewToken` 绑定解析后的 `{scope, root, snapshotHash}`；无 `--scope` 时若默认 scope/root 改变，apply 返回 409。
- 审计快照 hash 覆盖候选行的全部审计字段（只忽略时间派生 `ageDays`），`claim`/`used` 等变化也返回 409，不再沿用旧快照。
- `audit --rollback` 部分失败时使用 `EXIT_CODES.PARTIAL`（5），JSON 带 `error`/`code`，桥接将失败透传给 UI；UI 清除过期预览并刷新，不再显示“已执行回滚”。
- 版本历史与 Diff 拒绝符号链接的版本文件/目录；缺失无效版本时仍会补上当前版本。
- 治理预览显示操作、原因与 `pause`/`demote`/`resume` 的 `previous` 策略影响。

注：SPEC-14 的 15 分钟 TTL 约束的是服务器维护的回滚 token（`ui/server.mjs` 已按 15 分钟）；记忆/策略治理 token 的 30 分钟是 SPEC-10 明确写明的既有 handler TTL，未改。

## 7. 复核边界与未覆盖项

- 真实 Docker 回放集成测试需要 `NEBIS_TEST_DOCKER=1` 与可用 daemon，本轮未执行；离线 `npm test` 中该组按设计 skipped。
- 未发版；本轮改动保留在工作区，交付前可再次 `npm test` 复验。
- 更早的 [2026-12-22 全仓评审](./code-review-2026-12-22.md) 中历史已修项不再重复；本轮回归测试为各修复点的证据。
- 剩余结构债：quality report 仍显示 5 个超过 1000 行的前端源文件（4 个 DSH `client-parts` 与 `panel.js`）；本轮修正了统计口径，不把它们误报成生成物，也没有为行数而继续拆分功能。

## 8. 验证记录

- `npm test`：exit 0。smoke 四个入口 364 项检查全过；node:test 主组 386（381 pass + 5 Docker skipped）、拆分组与外围组及全部 node:test/自定义脚本均 0 failed。
- `npm run eval:offline`：exit 0。Recall R@3 63.89%，alias R@3 100%，E2E knowledgeFixRate 90%、regressionRate 0%，两个项目 FixRate 100%。
- `node packages/cli/test/smoke.mjs`：286 passed，0 failed。
- `node packages/registry/test/registry.mjs`：23 passed，0 failed。
- `node --test packages/cli/test/spec-10-knowledge-decay.mjs`：7 passed，0 failed。
- `node scripts/quality-report.mjs --json`：`syntaxFailures: 0`；生成物 `packages/dsh/client.js` 已从手写源统计中排除并单独做语法检查。
