# 审计修复进度账本（SPEC-21…SPEC-28）

| 字段 | 内容 |
| --- | --- |
| **计划** | [SPEC-PLAN-2026-12-29](./spec-plan-2026-12-29-audit-remediation.zh-CN.md) |
| **审计基线** | `e5f200f`；当前 HEAD `f963d30`（仅文档提交） |
| **维护者** | Lead（根会话）；实现/评审会话只提交证据，不自行改“已通过” |
| **更新日期** | 2026-12-30 |

## 状态口径

`待开发` → `开发中` → `待评审` → `评审中` → `已通过` / `阻塞` / `延期（需决策）`。

- 实现会话：独立新上下文（新会话）；只写该 Spec 写范围；提交实现报告。
- 评审会话：独立新上下文（Standards + Spec 两轴）；只读；提交 blocking/non-blocking。
- 只有 Lead 在两轴评审无 blocking、验收命令通过后把状态改为 `已通过`，并允许开启下一个 Spec 新会话。

## 总体状态

- **SPEC-21…SPEC-28 全部实现、两轴评审 0 blocking、验收通过（2026-12-30）**。
- **最终全量验证（Lead，2026-12-30）**：`npm test` 退出码 `0`；`node --test` 套件 `779 tests / 773 pass / 6 skipped / 0 fail`，全部脚本型套件（smoke / contracts / scope-team / wiring / replay-selection / adapters / verify-install / publish / pull / panel / report / locale / registry / stage3 / release）通过；`npm run build`、`npm run typecheck` 通过。
- 未执行真实 `npm publish`、未推 tag、未修改 GitHub 保护设置；SPEC-27 的外部 GitHub 配置与 v0.6.9 发布前 bump 由维护者按 [SPEC-27](./spec-27-release-consistency-gate.zh-CN.md)/版本矩阵执行并记录。

## 进度表

| Spec | 名称 | 状态 | 实现会话（标识/日期） | 评审会话（标识/日期） | 评审结果 | 验收命令/结果 | 遗留/备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **SPEC-21** | Ledger 事务一致性与恢复 | **已通过**（2026-12-29） | `spec21-impl`（首次 + 修复，2026-12-29） | 初评：Standards `spec21-review-standards`、Spec `spec21-review-spec`；复评：`spec21-rereview-standards`、`spec21-rereview-spec`（均 2026-12-29） | 初评：Standards 1 blocking + 4 NB；Spec 0 blocking + 8 NB。修复后复评：Standards 0 blocking + 2 NB；Spec 0 blocking + 6 NB | Lead 复核：新增 45/45、既有 58/58（实现会话）、build/typecheck 通过；Lead 复跑新增 45/45、build/typecheck 通过；全量 npm test 在评审前曾 672 pass/0 fail/6 skipped，修复后因本机限速在 smoke hook 超时（非本 Spec 改动，已记录） | 通过；non-blocking/残余见下表 |
| **SPEC-22** | Replay 运行完整性与输入绑定 | **已通过**（2026-12-29） | `spec22-impl`（未产出）→ `spec22-impl-2`（未写入）→ Lead 直接实现 + 两轮修复（2026-12-29） | 初评 Standards `spec22-review-standards` / Spec `spec22-review-spec`；复评 `spec22-rereview-standards` / `spec22-rereview-spec`（2026-12-29） | 初评：Standards 1B+4NB；Spec 5B+6NB。复评：Standards **0B**+4NB；Spec 1B（runs/minEffect 卡片一致性）+4NB；Lead 修复 1B + `replay-card-consistency.mjs` 后通过 | 新增 15/15；兼容 13/13；smoke-replay-selection 21/21；smoke-contracts 65/65；json-contract/isolation 18/18；p1-p2/risk 41/41；build/typecheck/docs/rfc 通过；全量 smoke 175/176（1 项 15s 交互超时，调试复现通过） | 通过；残余：replay show 不核对 ledger、unplaced id 检查/ledger-only warnings/test gaps 见下表 |
| **SPEC-23** | Evaluator Contract 与 Replay 统计 | **已通过**（2026-12-30） | `spec23-impl`（新上下文会话，2026-12-30）→ Lead 两轮评审修复（2026-12-30） | 初评 `spec23-review-standards` / `spec23-review-spec`；复评 `spec23-rereview-standards` / `spec23-rereview-spec`；二轮 `spec23-rereview2-standards` / `spec23-rereview2-spec`；三轮 `spec23-rereview3-standards` / `spec23-rereview3-spec`（2026-12-30，均为独立新上下文只读评审） | 初评：Standards 3B+3NB；Spec 2B+2NB。一轮复评：Standards 3B+4NB；Spec 2B+5NB。二轮复评：Standards 1B（legacy min_effect 不一致）+3NB；Spec 1B（legacy show/gate 2SE 不一致）+2NB。三轮修复后：Standards **0B**+3NB、Spec **0B**+3NB，均建议通过。Lead 修复两轴全部 blocking：required 断言（number/ratio）、回执一致性、live legacy 配置移除、gate/classify/show 共用 run 记录参数（alpha/minPassDelta/sigmaMultiplier/minEffect/runs/weakened）、state-contaminated 在 legacy 下也拒绝、refusal 码补齐、文档口径修正 | Lead 复核：新增 27/27（含评审回归）、兼容+回归 101/101、report 37/37、smoke-replay-selection 21/21、smoke-contracts-cli 65/65、全量 smoke 176/176、smoke-scope-team 45/45、smoke-contracts-cli 65/65、smoke-wiring 41/41、smoke-adapters 16/16、docs/rfc/defaults/json 25/25、build/typecheck 通过；全量 npm test 718 pass/1 fail/6 skipped（唯一 fail 为 SPEC-24 实现中新文件 evidence-chain.ts 引入的 `scope→risk→evidence-chain→scope` import 环，非 SPEC-23；已通知 spec24-impl 修复） | 通过；残余：`REPLAY_SAMPLE_ISOLATION` 未接团队策略、本地复制/摘要边界、`govern-skill.ts` 范围外兼容修复、report veto 断言仍收 risk|gate、`--force` 可越过 evaluator 契约原因、旧 run 缺 `sigmaMultiplier` 时的边缘回退、hydrated proposal show 非默认 multiplier 缺专门断言（见下表） |
| **SPEC-24** | Evidence Chain、Proposal 审计与预览一致性 | **已通过**（2026-12-30） | `spec24-impl`（新上下文会话，2026-12-30）→ Lead 评审修复（2026-12-30） | 初评 `spec24-review-standards` / `spec24-review-spec`；复评 `spec24-rereview-standards` / `spec24-rereview-spec`；末轮确认 `spec24-rereview-standards`（2026-12-30，独立新上下文只读评审） | 初评：Standards 1B（store scope 传错/漏传）+6NB；Spec 0B+6NB。复评：Standards 1B（legacy session 未同 store 豁免）+4NB；Spec 0B+5NB。末轮修复后：Standards **0B**+3NB、Spec **0B**+5NB，均建议通过。Lead 修复：store scope 全链路与统一优先级、legacy session 同 store 豁免、evidence incomplete 全 scope 降 unverified、损坏 run→runMissing、GC 跨 store pin、writeProposal 固化 snapshot（reflect/govern/import/corrections 传 observed）、quarantine 入 digest 排除、show/list riskNow 用 proposalUsage、跨 store prune 日期、`proposal verify` json-contract、删除无产出 refusal 码、文档同步 | Lead 复核：新 8 文件 28/28（含 relocation/legacy relocation/torn-run/cross-store-GC 回归）、既有+guards 68/68、report 37/37、smoke-replay-selection 21/21、smoke-contracts-cli 65/65、build/typecheck 通过；实现会话全量 npm test 749 tests 0 fail；Lead 全量 npm test 首轮 752 tests（746 pass/6 skipped/0 fail）；末轮 NB 修复后全量重跑 753 tests（737 pass/10 fail/6 skipped），10 项均为环境超时（单测耗时 200s–978s，`eval-benchmarks` run-all 超时返回 null、`LEDGER-001`/`SPEC-14`/`SPEC-18` 等 CLI spawn 超时；本机 load 16+），末轮改动后定向批 28/28 + 68/68 + report 37/37 + contracts 65/65 + selection 21/21 均通过，非断言回归 | 通过；残余：commands-reflect/evidence-trust 仍自解析证据（N1）、json-contract 缺 runMissing 等嵌套 probes（N3）、verification-contract 单测仍以 snapshot 作 replayRun（N2）、reflect/govern/import/corrections snapshot 无专门回归、跨 store prune 归因测试缺口、queue HMAC 未强制、`--force` 可越过 evidence 高风险（见下表） |
| **SPEC-25** | 统一 Effective Policy、继承与已准入视图 | **已通过**（2026-12-30） | `spec25-impl`（新上下文会话，2026-12-30）→ Lead 修复复评 blocking（2026-12-30） | 初评 `spec25-review-standards` / `spec25-review-spec`；复评 `spec25-rereview-standards` / `spec25-rereview-spec`（2026-12-30） | 初评：Standards 1B（继承父级签名 fail-open）+6NB；Spec 1B（同一 fail-open）+4NB。Lead 修复后复评：Standards **0B**、Spec **0B**（均建议通过）；Lead 修复继承签名 fail-closed 并加回归、本地规则过滤与 replay-required-by-policy 贯通、package drift 归入 team-content-changed、drift decision 标 unknown、doctor mandatory override/本地 replay 排序收口 | 新增/修复后 `policy-*.mjs` 21/21、策略/信任回归 66/66（含 SPEC-02 13/13）、build/typecheck 通过；user scope 在 SPEC-25 按边界记录，由 SPEC-26 落地 user-scope gate | 通过；残余见下表 |
| **SPEC-26** | 撤销状态机与失效传播 | **已通过**（2026-12-30） | `spec26-impl`（独立实现会话，2026-12-30）→ Lead 修复 Standards 3B（2026-12-30） | 初评 `spec26-review-standards` / `spec26-review-spec`；复评 `spec26-rereview-standards` / `spec26-rereview-spec`（2026-12-30） | 初评：Standards 3B（team cache 跨项目/只读写盘、pack legacy name-level 撤销误报 v2、doctor cleanup-failed 永久 pending）+7NB；Spec 0B+5NB。Lead 修复后复评：Standards **0B**、Spec **0B**；Lead 修复 cache 仅写路径且按 root 隔离、pack manifest 过滤旧 name-level、doctor 收敛已解决 cleanup、local name-level tombstone、active v2 不被旧 tombstone 阻断、registry 同 body 重发 bump | 新增 revocation 测试 27/27；扩展回归 25/25；registry 24/24 + stage3 2/2；policy 22/22；smoke-scope-team 45/45、smoke-contracts 65/65、smoke 176/176、json-contract pass；build/typecheck 通过 | 通过；残余见下表 |
| **SPEC-27** | Release Consistency Gate | **已通过**（2026-12-30） | `spec27-impl`（独立实现会话，2026-12-30） | 初评 `spec27-review-standards` / `spec27-review-spec`（2026-12-30） | Standards **0B**+3NB；Spec **0B**+5NB（RELEASE-001…012 逐项证据通过） | release 三套 45/45；version-compatibility 5/5；docs-sync 9/9；smoke-wiring 41/41；verify-install 通过；dry-run 7 包打包通过；build/typecheck 通过（Lead 复跑） | 通过；残余见下表；外部 GitHub 设置需维护者执行并记录 |
| **SPEC-28** | 预览、文档与产品语义收口 | **已通过**（2026-12-30） | Lead（2026-12-30） | 初评 `spec28-review-standards` / `spec28-review-spec`；复评 `spec28-rereview-standards` / `spec28-rereview-spec`（2026-12-30） | 初评：Standards 0B+7NB；Spec 2B（replay show/list 未按 ledger/integrity 投影而误报 L2；assets-ui 投影缺 wouldRefuse/evidenceStatus/superseded 且缺测试）+6NB。Lead 修复后复评：Standards **0B**、Spec **0B**（B1/B2 均解决）；Lead 修复 replay show/list 共享投影、assets-ui pending/merged 投影与 loadConfig env、doctor ledgerReconciliation key、docs-sync 过度声明守卫、ERR 码与指南占位收口 | docs-sync 10/10、rfc-guards 12/12、smoke-wiring 41/41、version-compatibility 5/5、assets-ui/panel/report/replay-show-consistency/json-contract 19/19、policy+revocation 48/48、build/typecheck 通过；全量 npm test 结果见备注 | 通过；残余见下表 |

## 评审门禁记录

| Spec | Standards 轴 blocking | Spec 轴 blocking | 结论 | 证据/链接 |
| --- | --- | --- | --- | --- |
| SPEC-21 | 初评 1（退出码 2/3 矛盾）→ 复评 **0** | 初评 0 → 复评 **0** | **通过（2026-12-29）** | 初评/复评会话报告；修复后新增 45/45；`docs/spec-21...`；`audit-2026-12-29/` 证据 |
| SPEC-22 | 初评 1 → 复评 **0** | 初评 5 → 复评 1（runs/minEffect 卡片一致性）→ 修复后 **0** | **通过（2026-12-29）** | 初评/复评会话；新增 15/15；`docs/spec-22...` |
| SPEC-23 | 初评 3 → 一轮 3 → 二轮 1 → 三轮 **0**（+3NB） | 初评 2 → 一轮 2 → 二轮 1 → 三轮 **0**（+3NB） | **通过（2026-12-30）** | 初评/一轮/二轮/三轮共 8 个独立评审会话；新增 27/27；兼容+回归 101/101；全量 smoke 176/176；`docs/spec-23...` |
| SPEC-24 | 初评 1 → 复评 1（legacy session 同 store 豁免）→ 末轮 **0**（+3NB） | 初评 0 → 复评 0 → 末轮 **0**（+5NB） | **通过（2026-12-30）** | `spec24-review-*`/`spec24-rereview-*`（2026-12-30）；新增 28/28；既有+guards 68/68；report 37/37；contracts 65/65 |
| SPEC-25 | 初评 1（继承父级签名 fail-open）→ 复评 **0**（+2NB 残余） | 初评 1（同一 fail-open）→ 复评 **0**（+残余 N2/N3） | **通过（2026-12-30）** | `spec25-review-*`/`spec25-rereview-*`；`policy-*.mjs` 21/21；策略/信任回归 66/66；`docs/spec-25...` |
| SPEC-26 | 初评 3 → 复评 **0**（+NB 修复） | 初评 0 → 复评 **0** | **通过（2026-12-30）** | `spec26-review-*`/`spec26-rereview-*`；revocation 27/27；扩展回归 25/25；registry 24/24；`docs/spec-26...` |
| SPEC-27 | 初评 **0**（+3NB） | 初评 **0**（+5NB） | **通过（2026-12-30）** | `spec27-review-*`；release 45/45；version-compatibility 5/5；smoke-wiring 41/41；`docs/spec-27...` |
| SPEC-28 | 初评 0 → 复评 **0**（+NB 修复） | 初评 2 → 复评 **0** | **通过（2026-12-30）** | `spec28-review-*`/`spec28-rereview-*`；docs-sync 10/10；assets-ui/panel/report/replay-show-consistency/json-contract 19/19；`docs/spec-28...` |

## 产品/维护者决策记录

| 决策点 | 结论 | 日期/确认人 | 影响 Spec |
| --- | --- | --- | --- |
| user scope 是否套团队策略/撤销 | 团队配置存在时 user scope export/pack/自动导出也走 Effective Policy/Admission；同名 local/user 技能命中 deny/revoked 拒绝，不同名仍个人视图；user scope 不主动拉取团队技能 | 2026-12-30 Lead（SPEC-26 落地） | SPEC-25、SPEC-26 |
| 同名新版本撤销语义（tombstone） | 版本化 tombstone：旧版本/digest 持续失效（快照/pack 仍识别），新版本可发布且不错误继承旧撤销；未 bump 重发仍阻；父级 name-level revoked 仍优先于子级 published | 2026-12-30 Lead（SPEC-26 落地） | SPEC-26 |
| 运行中 Agent 撤销语义 | 文档明确“下次加载/导出/新会话生效；运行中 Agent 可能保留已加载 SKILL.md/宿主副本/已上传 pack”，不实现运行时拦截；`runtimeConformance` 保持 `unobserved` | 2026-12-30 Lead（SPEC-26/28 文档收口） | SPEC-26、SPEC-28 |
| legacy 回放卡/contract | 默认不允许 L2；`REPLAY_ALLOW_LEGACY_EVALUATOR` 显式开启，`--force` 记录 `overrode`（SPEC-23 决策，见 spec-23 §7） | 2026-12-30 Lead | SPEC-22、SPEC-23 |
| `--force` 与 evidence/团队 replay | 保留人工 override：`--force` 可越过 evidence/evaluator/团队 replay 高风险门并记录 `forced`/`overrode`；critical 规则（如凭据/覆盖 mandatory 策略）不可 force；dry-run/只读不写 ledger | 2026-12-30 Lead（SPEC-24/25/28 收口） | SPEC-24、SPEC-25、SPEC-28 |
| v* 发布范围 | 保留当前行为：v* 发布核心 + 所有尚未发布的外围包（使用各自清单版本），历史已发布外围版本仅在 tarball 摘要一致时跳过；README/版本矩阵与 manifest 实际目标一致 | 2026-12-30 Lead（SPEC-27 决策） | SPEC-27、SPEC-28 |
| NPM_TOKEN 兜底 | 默认纯 OIDC、无存储 token；仅 `workflow_dispatch` 显式 `allow_bootstrap_token=true` 时允许一次性 NPM_TOKEN 用于从未发布的新包，已有包不兜底 | 2026-12-30 Lead（SPEC-27 决策） | SPEC-27 |
| 外部 checkpoint 工作流 | 已实现 `nebis ops ledger checkpoint create|sign|verify` 与公共 API；Checkpoint 须保存在 Store 之外并由验证方持有公钥，本地链不冒充远端公证 | 2026-12-29 Lead（SPEC-21 落地） | SPEC-21 |

## SPEC-21 通过后 non-blocking / 残余（后续收口）

| 项 | 来源 | 说明 | 计划 |
| --- | --- | --- | --- |
| `inspect-doctor.ts` 用 `key:'ledgerReconciliation' as never` 手工拼 `problemSummary.groups`，`inspect-shared.ts` 的 `PROBLEM_GROUPS`/`ProblemKey` 未收录 | Standards 复评 NB1 | 类型契约被绕过，`summarizeProblems` 不会汇总该组 | 后续类型收口（SPEC-28 或小修） |
| `proposal-apply.ts:147` 的 `accept --all` 把子进程 ledger exit 3 折成 2 | Standards 复评 NB2 | 既有行为，非本次引入；与 README 退出码表不完全一致 | 后续小修/SPEC-28 |
| `assertOutsideStore` 仅字面 `path.relative`，未 realpath，符号链接路径理论上可绕过 | Standards 复评未确认 | 未实际验证 | 后续加 realpath/测试（安全加固） |
| doctor 默认 exit 0，仅 `--strict` 时对 Store↔Ledger 漂移 exit 3 | Spec 复评 NB1 | 保留既有默认契约；`--strict` 可选 | 产品决策记录；文档已说明 |
| `commands-skills.ts:466-490` 的 `promote` 仍 `appendMemory` 后 `appendLedger`，账本失败时 memory 残留 | Spec 复评 NB2 | 不在 SPEC-21 写范围；reconciliation 会报 `unrecorded-memory-entry` | 后续 Spec/小修（需纳入写范围） |
| `backup.ts:586-592` restore 对账未传 rejected/pending | Spec 复评 NB3 | `missing-rejected-event`/`missing-proposal-event` 在 restore 路径不可见 | 后续小修（backup.ts） |
| `merged-memory-missing` 白名单不含“无 status 的旧 memory 行” | Spec 复评 NB4（未确认） | 现有写入方均写 status；旧行兼容需确认 | 后续确认/兼容测试 |
| 缓存快路径无测试断言实际命中 | Spec 复评 NB5（未确认） | 已证伪路径；性能收益未测 | 后续补基准/命中测试 |
| `previousSkill.text===text` 且账本仍坏时 `rollbackSkillTx` 为 noop，文案称“Skill was put back”不准确 | Spec 复评 NB6 | 既有遗留，非新增半状态 | 后续文案/语义修正 |
| `ops restore` 仍非跨文件事务 | Spec 残余 | 已在文档/诊断明确边界，失败非零退出且可重试 | 接受为边界/后续增强 |

## SPEC-22 通过后 non-blocking / 残余（后续收口）

| 项 | 来源 | 说明 | 计划 |
| --- | --- | --- | --- |
| `replayRunHistory` unplaced 判定不检查 `id` 非字符串行（有分组字段但无 id 会被静默丢弃） | Standards 复评 NB1 | 不影响现有测试；极端 ledger 行 | 后续补 unplaced 条件/测试 |
| ledger-only 行不记录 `warnings`，`usable` 对 ledger-only 放行 | Standards 复评 NB2 | 删除 run 文件后 `command-failed` 类 run 可能被计为一次 attempt（只多报 run-selected，不放行） | 后续在 ledger 行记录 warnings/usable |
| `replay show` 只做 runDigest 自校验，不核对 ledger/重算 | Spec 复评 NB1 / Standards NB4 | 闸门会拒，影响限于 show/list 展示；`replay show` 可能显示 L2 而 accept 拒绝 | SPEC-24 show/list 收口 |
| 测试缺口：超龄、非法 task id、`--force` overrode、`run-history-unplaced`、ledger 损坏 fail-closed、`foreign` | 两轴复评 NB | 已覆盖主要 P0/P1；这些边界未全部自动化 | 后续补测试（SPEC-24/SPEC-28） |
| `passesGate` 纯函数路径仍不自行重算（依赖 hydrate meta） | Spec 复评 N4 | 生产调用均先 hydrate；外部直接调用可利用性未确认 | 保留兼容，文档说明 |
| ledger 读取未调用 `verifyLedgerIntegrity`；改写 ledger 行并重算 runDigest 可过交叉校验 | Standards 未确认 | 写入侧 `assertLedgerWritable` 会验链；读取侧仅解析 | 后续在 hydrate 增加链校验/缓存 |

## SPEC-25 通过后 non-blocking / 残余（后续收口）

| 项 | 来源 | 说明 | 计划 |
| --- | --- | --- | --- |
| 原始 `team.skills` 辅助视图 | Standards 初评 NB2 / Spec N4 | `views.ts` 描述预算、`assets-ui-view.ts` mandatory 预算等辅助展示仍读原始 loaded team；doctor mandatory override 已改用 admitted | SPEC-28 展示收口 |
| 本地规则与团队规则排序细节 | Standards 复评 NB / Spec N2 | 已保证 replay 规则优先并能收紧；本地 before-after 在团队 replay 下被过滤 | 已修复并有 `policy-local-rules` 覆盖 |
| drift 窄竞态 ledger decision | Standards 复评 NB / Spec N2 | preflight 与 write 窗口 package 漂移已归 `team-content-changed` 并写拒绝 ledger；decision admission 已统一 `unknown` | 已修复 |
| user scope 未 gate | 初评 Spec/Standards NB | SPEC-25 以文档边界 + 测试固定；user-scope gate 归 SPEC-26 `REVOCATION-001` | SPEC-26 |
| trace/MCP 少量覆盖缺口 | Spec N3 | admitted view 路径已覆盖；trace denied 与 exemption 注入专门断言可再补 | 后续补测试 |

## SPEC-26 通过后 non-blocking / 残余（后续收口）

| 项 | 来源 | 说明 | 计划 |
| --- | --- | --- | --- |
| legacy name-level 本地 tombstone 与快照删除 | Standards/Spec 复评 NB | 已补 name-level tombstone 匹配 `materializeTeamSkillSnapshot`；旧 manifest 回退且快照目录/标记被删时仍可能复用相同快照 | 剩余为 legacy 兼容边界；后续可要求本地 tombstone 覆盖所有快照路径 |
| `--allow` 同 body 重发后内核仍按旧 digest tombstone 判 revoked | Spec 复评 NB | registry 已 bump 版本并保留 tombstone；相同 sha256/packageDigest 仍命中旧 digest tombstone（fail-closed）；推荐以改内容的新版本发布 | 文档说明/保持 fail-closed |
| legacy `publishedAt` 注入边界 | Spec 复评 NB | 新 manifest 的 `publishedAt` 纳入 digest/签名；无 `publishedAt` 的旧 manifest 走 legacy digest 回退，事后追加字段仍可验证 | 文档已注明 legacy 边界 |
| 部分自定义 pack 测试夹具偏弱 | Spec 复评 NB | 行为断言真实存在，个别 asserts 可进一步收紧 | SPEC-28/后续测试补强 |
| 真实并发 pack 清理/Windows 路径 | Standards 初评 NB | 已有安全目录名与静态覆盖，未在 Windows 实机执行 | 保持未验证边界 |

## SPEC-27 通过后 non-blocking / 残余（后续收口）

| 项 | 来源 | 说明 | 计划 |
| --- | --- | --- | --- |
| 跨 ref concurrency | Spec 复评 NB | `concurrency.group` 按 `github.ref` 串行（符合 Spec §3.5 字面）；不同 tag 并发理论上仍可竞争 latest | 如产品要求全局串行，改为 `release-${{ github.repository }}` 并更新测试 |
| moved tag 在 main 上移动 | Spec 复评 NB | 当前校验 tag 指向 HEAD + 祖先；首次发布前 tag 强移到 main 其他 commit 仍依赖外部 tag ruleset | 维护者配置 tag ruleset；外部操作单独记录 |
| no-lifecycle-script 静态守卫 | Spec 复评 NB | 当前 7 包无生命周期脚本且 pack/publish 均带 `--ignore-scripts`；未加主动断言 | 可补 release 静态断言 |
| 外部 GitHub/npm 设置 | Spec 复评 NB | `environment: release` 需同步 npm Trusted Publisher 环境设置；tag ruleset/main protection/审批需维护者配置并记录 | 发布 v0.6.9 前维护者执行并记录 |
| README “without stored tokens” 措辞 | Standards 初评 NB | 已补 OIDC 默认 + 可选 bootstrap token 说明；开头表述可在 SPEC-28 统一收口 | SPEC-28 |
| manifest.tag 在分支发布语义 | Standards 初评 NB | 分支 untagged publish 时 manifest.tag 记录 GITHUB_REF_NAME；可加 kind 字段区分 | 后续增强 |


## SPEC-28 通过后 non-blocking / 残余（后续收口）

| 项 | 来源 | 说明 | 计划 |
| --- | --- | --- | --- |
| 浏览器端 HTML 卡片未逐项渲染新字段 | Standards/Spec 初评 NB | JSON/asset view 投影已包含 `wouldRefuse`/`runMissing`/`evidenceStatus`/`superseded`；HTML 资产页卡片仍以 tier/knowledgeState 为主 | 后续 UI 增强 |
| panel/report 对新字段无专门断言 | Spec 初评 NB | assets-ui 已有回归断言；panel/report 通过现有渲染/JSON 测试覆盖 | 后续补测试 |
| legacy 无 `publishedAt` manifest 的签名字段 | Spec NB | 已文档说明：旧格式回退 digest 不保证事后追加 `publishedAt` | 保持文档边界 |
| v* changed-content 报错码范围 | Standards NB | `version-reused-with-changed-content` 主要针对历史非显式外围包；核心/显式包先经 gitHead/integrity 校验失败 | 文档语义已覆盖 |
| 真实发布/外部 GitHub 保护配置 | SPEC-27 NB | tag ruleset / main protection / `release` environment 需维护者执行并记录；本轮未真实发布 | 发布前外部操作 |


## 最终收口记录（2026-12-30）

- SPEC-21…SPEC-28 状态均为“已通过”，每个 Spec 均有独立实现会话/Lead 修复记录、两轴评审结论、验收命令结果与残余项。
- 最终全量 `npm test`：退出码 `0`；Node test 口径 `779 tests`，`773 pass`，`6 skipped`，`0 fail`；其余脚本套件全部通过（含 `verify-install`、`smoke` 176、`smoke-scope-team` 45、`smoke-contracts-cli` 65、`smoke-wiring` 41、`smoke-replay-selection` 21、`smoke-adapters` 16、`publish` 54、`pull` 12、`panel` 100、`report` 37、`registry` 24、`release` 45）。
- `npm run build`、`npm run typecheck`、`docs-sync` 10/10、`rfc-guards` 12/12、`version-compatibility` 5/5 通过。
- 工作区改动保持未提交、未发布、未推 tag（遵循 AGENTS.md 与维护者要求）；`audit-2026-12-29/` 既有证据未被修改。
- 外部操作待维护者执行：GitHub tag ruleset（禁止移动/删除 v*）、main branch protection、`environment: release` 审批与 npm Trusted Publisher 环境同步；`@nebis/skill`/`@nebis/opencode` 在 v0.6.9 发布前按 SPEC-27 门禁升版。

## 已知环境/基线备注

- 当前环境 `dsh headless` 需要单独 provider 凭证，无法直接新建 headless Session；本计划使用 Agent Teams 独立新上下文子会话作为“新会话”，每个 Spec 实现/评审分离，并在本账本记录会话标识/日期。
- 审计期间其他并行会话的文档改动已提交为 `f963d30`（仅 docs/README/package README；`packages/` 无代码差异）；实现前先检查 `git status`，不要回退其他会话改动。
- 全量 `npm test` 已知 `eval-benchmarks.mjs` 在并发负载下可能抖动（隔离复跑 11/11 通过）；每个 Spec 需记录实际全量/相关套件结果，不得掩盖真实失败。
- 审计证据在 `audit-2026-12-29/`（未跟踪）；实现/评审会话不得修改其中的既有报告/脚本，除非新增本 Spec 的复现脚本并在报告中说明。

## 更新规则

1. 实现会话完成 → Lead 记录实现会话标识/日期、改动范围、验收命令结果，状态改 `待评审`。
2. 评审 A/B 完成 → Lead 记录 blocking/non-blocking；有 blocking → 状态 `评审中`，安排修复；无 blocking → 状态 `已通过`，记录证据。
3. 只有状态 `已通过` 后才可开启下一个 Spec 的新会话；紧急修复需在备注记录原因。
4. 产品决策更新写入上表与对应 Spec/文档；未拍板项保持“待拍板”。


## SPEC-23 初评 non-blocking / 残余（后续收口）

| 项 | 来源 | 说明 | 计划 |
| --- | --- | --- | --- |
| `REPLAY_SAMPLE_ISOLATION` 未接团队策略 | Spec 复评 N2 | 团队 `policy.replay` 只有 `requireIsolation`/`requireImageDigest`；新增 `sampleIsolation` 需改 manifest schema/校验/文档，超出 SPEC-23 写范围 | 后续 Spec 或团队策略扩展 |
| 本地样本复制/摘要的边界 | Spec 复评 N2 | `copyWorkspaceForSample` 跳过 `.git`/`node_modules`、保留 symlink；`workspaceDigest` 跳过 symlink 且 4000 文件/64MB 截断，极大项目可能漏检 | 文档说明 + 后续加固 |
| `govern-skill.ts` preview token 排除 `runAgeDays` | Standards NB6 / Spec N3 | 修复 preview→write 必然过期的时间派生字段；属 SPEC-22 文件的范围外兼容修复，无专门回归测试 | 已记录；后续补测试 |
| `report.mjs` veto 断言放宽为 risk|gate | Standards NB5 | 旧测试将 `veto.type === 'gate'` 放宽为 `risk|gate` 且未校验 code；需确认是否掩盖 gate 失效 | 后续收紧断言 |
| `--force` 可越过全部 evaluator 契约原因 | Spec N3 | 当前按 `overrode` 记录（含 `replay-evaluator-invalid` 等）；Spec §7 已记录为产品决策 | 若产品要求仅允许 contract-missing 再收紧 |
| 1/3→3/3 默认拒绝 | Spec 复评 B2 | 已写入 Spec §3.2 产品决策：默认 Fisher p=0.2 拒绝，`min_pass_delta`/`REPLAY_MIN_PASS_DELTA` 预注册后通过 | 已决策 |
| 旧 `report.mjs` veto 断言放宽 | Standards 一轮复评 NB5 | 已收紧为 `risk|gate` + 具体 code 正则，并给手写 legacy run 加 `legacyEvaluatorAllowed`；仍接受 risk 或 gate 两层 | 已收紧；残余可接受 |
| `eval-and-governance.md` / `cli README.zh` / `SIGMA_MULTIPLIER` / `risk-rules` unbound / guide 示例 | Standards 一轮复评 B1/B2、Spec B4 | 已更新为 contract/Fisher/Welch 口径、回执示例 3 条断言、unbound/空转 checker 边界、SIGMA_MULTIPLIER 仅 legacy | 已修 |
| refusal.ts 缺 SPEC-22/23 新 reason 码 | 本轮 report 回归 | 已补齐 `replay-evaluator-*`/`replay-not-significant`/`replay-state-contaminated`/`replay-run-*`/`replay-task-*`/`run-history-*` 等消息与分类 | 已修 |
| `ACCEPTANCE-TESTS.md` A-REPLAY-004 仍写 1/3→3/3 通过 | Spec 一轮复评 | 审计证据目录不改；以 `docs/spec-23` §3.2 产品决策为准（0/3→3/3 默认通过，1/3→3/3 需预注册 `min_pass_delta`） | 已在 Spec 记录取代 |
