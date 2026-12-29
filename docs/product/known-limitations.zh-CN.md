# nebis 已知局限与能力边界

| 字段 | 内容 |
| --- | --- |
| **文档编号** | KNOWN-LIMITATIONS |
| **状态** | Active（2026-12-27 建立，对应 P0-09） |
| **适用版本** | CLI 0.6.8 / 离线内核（零网络、零模型调用、零常驻进程） |
| **适用范围** | 能力边界、宿主支持等级、`静态发现 / 运行时观测` 区别、本地账本与备份边界，以及未实现或未验证事项 |
| **相关文档** | [README.zh-CN.md](../../README.zh-CN.md) · [问题场景与采用路径](./problem-scenarios.zh-CN.md) · [产品验证与真实宿主 E2E](../testing/product-validation.zh-CN.md) · [版本兼容矩阵](../testing/version-compatibility.zh-CN.md) · [Recall 质量与离线回归记录](../testing/recall-quality.zh-CN.md) · [错误恢复手册](../guides/recovery.zh-CN.md) · [备份恢复与误操作保护规程](../guides/backup-restore.zh-CN.md) · [Recall 结果契约](../archive/spec-18-recall-result-contract.zh-CN.md) · [P0 能力补齐计划](../plan-2026-12-26-product-capability-remediation.zh-CN.md) |

> **口径约定**：本文集中列出当前已知限制与不保证事项，供 README、验证记录与试点说明统一引用。对外措辞只使用“已核验 / 未验证 / 启发式发现 / 未观测”等可追溯口径。本内核不宣称技能安全，不宣称运行时合规已证明，也不宣称通用 prompt-injection 已检测；这些能力未在当前离线内核中实现或验证。

---

## 1. 静态启发式发现与运行时未观测

- **静态发现是启发式诊断**：`doctor --skills` 与 `nebis remote team validate` 输出的 `bypass-phrase`、`second-control-layer` 等内容模式发现标注 `source: "heuristic"`；`secret` / `local-path` 是既有的硬红线。启发式发现只报告具体模式，不承诺召回率、准确率或安全评分，也不是通用 prompt-injection 检测。
- **签名、摘要与准入证明覆盖 C1–C3**：发布签名、整包 `packageDigest`、团队策略准入和 frontmatter 诊断证明的是发布完整性、策略准入与内容诊断，不证明技能内容一定正确、技能安全，也不证明宿主实际执行了什么。
- **运行时符合性固定未观测**：`runtimeConformance` 始终为 `"unobserved"`（未观测）。内核不读取宿主工具调用遥测、不拦截运行时权限、不做运行时安全监控；在宿主提供可验证的执行证据之前，C4 运行时权限符合性仍是未观测项，而不是已证明或已失败。
- **不替代宿主沙箱与策略系统**：nebis 位于编码智能体之上，不替代 Claude Code、Codex CLI、opencode 等宿主的权限控制、沙箱、网络隔离或凭据管理，也不承担整个 AI Coding Platform 的运行时控制面职责。

## 2. 宿主支持等级、能力层级与未验证项

四级支持等级与 [产品验证记录](../testing/product-validation.zh-CN.md) / [版本兼容矩阵](../testing/version-compatibility.zh-CN.md) 保持同一口径：

| 支持等级（代码值） | 中文 / 英文 | 含义 |
| --- | --- | --- |
| `committed` | 正式承诺 / Official commitment | 首批稳定试点宿主，具备真实宿主“触发 → 采集 → 处理 → 返回结果”证据。 |
| `verified-auxiliary` | 已验证辅助 / Verified auxiliary | 有历史验证记录，但不属于首批稳定试点承诺。 |
| `preview` | 预览（仅配置生成）/ Preview (config only) | 依据厂商文档生成配置，没有真实宿主运行证据。 |
| `unverified` | 未验证 / Unverified | 仅用于发现列表；本地未验证运行行为与配置结构。 |

当前状态：

| 宿主 | 支持等级 | 能力层级 | 已验证版本 / 日期与边界 |
| --- | --- | --- | --- |
| Claude Code | 正式承诺 | `T0` | `2.1.358`（2026-12-27，隔离 `claude -p` + 回环模型桩）；记录真实宿主触发与原生钩子采集。 |
| Codex CLI | 正式承诺 | `T0` | `0.179.0`（2026-12-27，`/hooks` 授信后的 `codex exec` + 回环模型桩）；首次使用需在宿主内手动授信。 |
| opencode | 正式承诺 | `T1` | `2.6.4`（2026-12-27，`opencode run --standalone` + 回环模型桩）；2.x 仅记录轮次，不支持自动召回注入，1.x 路径保留但未重测。 |
| ZCode | 已验证辅助 | `T0*` | 历史证据 `0.18.0` / 桌面端 `4.2.0`（2026-12-21）；P0-06/P0-07 未复跑。 |
| DeepSeek Harness | 已验证辅助 | `T1` | `0.4.0-rc.1`（2026-12-29，桌面端实测 `@nebis/dsh@0.6.5` + `@nebis/cli@0.6.8`、`autoRecall: true` 注入 3 条记忆写入 `stats/recalls` 且 `turn/end` 写入 `plugin` 观测）；保持已验证辅助定位，不作为正式承诺。 |
| WorkBuddy 桌面端 | 已验证辅助 | `T1` | 历史证据 `5.13.2`（2026-12-21）；MCP-only，无公开 hooks，模型主动 `capture` 记为 `source: "agent"`；P0-06/P0-07 未复跑。 |
| Cursor | 预览（仅配置生成） | — | 未验证；仅依据厂商文档生成配置结构，本地无 Cursor 运行证据，不展示 `T0` 或正式承诺。 |

- **能力层级不是支持承诺**：`T0` / `T0*` / `T1` 只描述宿主可用的钩子/插件/MCP 机制；`preview` 与 `unverified` 宿主不展示能力层级。当前没有宿主标记为 `unverified`，但通过 `NEBIS_ADAPTERS` / `NEBIS_ADAPTER_PATHS` 发现的第三方清单不在正式支持范围内。
- **夹具测试不是真实宿主 E2E**：`packages/cli/test/e2e-hosts.mjs`、`e2e-host-consistency.mjs`、`adapter-contracts.mjs`、`plugins.mjs`、`cross-agent-reuse.mjs` 以及可选 `zcode-desktop.mjs` 使用模拟载荷或回环桩，只守卫内核契约，不能作为真实宿主 E2E 证据；真实宿主验证脚本为 `node scripts/verify-host-e2e.mjs <host> --json` 与 `node scripts/verify-cross-agent-reuse.mjs all --json`（均可选、需要宿主可执行文件；缺宿主时跨宿主脚本标记 `skipped` 而非通过）。
- **跨 Agent 复用的边界**：P1-04 于 2026-12-28 在真实 Claude Code `2.1.358`、Codex CLI `0.179.0`、opencode `2.6.4` 上验证了同一本地 store 的迁移、导出、同版本召回及过期/跨项目不泄漏，证据见[跨 Agent 知识复用验证记录](../testing/cross-agent-reuse-validation.zh-CN.md)。该结果只覆盖记录版本、日期与隔离回环模型桩环境：Claude Code/Codex CLI 自动召回注入已验证，opencode `2.x` 仅记录轮次、不支持自动召回注入（以宿主导出文件存在与手动 `nebis recall` 验证），不证明真实模型是否采用规则、真实任务收益或 L3 效果；夹具回归测试不能替代真实宿主证据，其他宿主或其他版本仍按未验证处理。
- **版本与日期边界**：上述正式承诺版本是 2026-12-27 在隔离目录、回环模型桩下的实测记录，不代表其他版本、操作系统或配置自动成立。回环模型桩不覆盖真实模型推理质量、真实供应商网络或账号行为；真实模型体验属于独立效果验证。需要复核时请重新运行验证脚本并更新版本、日期与脱敏证据。
- **安装与接入边界**：`nebis init` / `nebis setup` / `nebis adapters --apply` 不代替宿主自身的钩子授信步骤（如 Codex 的 `/hooks`、ZCode 的工作区信任）；未授信或命令路径变化时宿主可能静默不触发。

## 3. 本地账本、备份与恢复边界

- **账本哈希链是本地防篡改证据**：`ledger.jsonl` 的 `seq` / `eventId` / `prevHash` / `hash` 链与旧记录一次锚定可发现首次链式追加后的本地编辑或删除；它不等同于远端公证、防抵赖或可信时间戳。拥有本机完整写权限的操作者仍可替换整个存储或删除账本文件；请按需保留外部备份与 Git 历史。
- **隔离归档不会自动清理**：`nebis doctor --repair-ledger --write` 将不可解析字节保存到 `.ledger-quarantine/`；`doctor` 与 `gc` 默认保留该目录，需在人工审计后自行决定是否删除。
- **备份范围有限**：`nebis ops backup` 只镜像存储内普通文件，必须写入存储之外的目录；不备份 `.lock`、`.tx/active.json`、`publish/locks/`、临时文件、符号链接或特殊文件，也不提供加密、压缩、远端上传或定时备份。它不会覆盖已有备份目录（目标已存在时退出码 `3`）。
- **恢复不是清理工具**：`nebis ops restore` 先校验 `manifest.json` 与 SHA-256，默认预览、`--write` 确认；只写入备份清单中的文件，不删除或覆盖备份之外的目标新文件，也不触碰目标锁/临时文件。目标存在未完成事务日志时恢复会被拒绝，需先用 `nebis doctor --recover-tx --write` 处理。备份与恢复的完整边界与演练见[备份恢复与误操作保护规程](../guides/backup-restore.zh-CN.md)。
- **没有内置远端后端或云同步**：内核不含云端同步、中心化控制平面、账号/RBAC 服务或托管存储；`publish` / `pull` 需要外部可执行 provider 实现 `remote-provider/v1` 协议，内核本身不发起网络请求。团队共享依赖团队 Git 仓库与外部 CI。

## 4. Windows、容器、网络与模型边界

- **Windows 未在实机执行**：目录联接（`junction`）、Shell（`cmd.exe /d /s /c`）、钩子命令引号（`CommandLineToArgvW`）与重定向检测（`isLink`）分支已实现并在 macOS 下完成测试覆盖，但尚未在真实 Windows 环境运行验证。Windows 行为属于未验证项，不应据 macOS 测试推断。
- **容器回放边界**：`nebis replay run` 是内核唯一执行命令的入口，运行前必须审查任务卡与脚本。未隔离的 `local` 回放需显式 `--allow-unsafe-local`；开启 `REPLAY_REQUIRE_ISOLATION` 后，解析为本地执行器的任务会被直接拒绝。Docker 回放断网运行、默认只读挂载项目目录，按需使用 `"snapshot"` 临时副本；快照每组样本从 Git 已跟踪文件重建，不复制未跟踪的自定义凭证文件，非 Git 目录需显式 `executor.snapshot.include`。真实 Docker daemon 集成测试需显式启用（CI 中 `NEBIS_TEST_DOCKER=1`），没有 Docker 的机器只运行静态/契约测试。
- **回放不证明真实收益**：回放检查 `candidateHash`、退出码、交替采样标准误与尝试次数，但无法发现空洞的检测脚本或语义级信息泄漏，也不保证离线回放通过后在真实任务中一定带来改进。前后对比（L1 结构材料）与回放（L2 指定任务/脚本上的行为验证）都不等于 L3 效果证明；T2（`beforeAfter`）不是 L2、T3（replay）不是 L3。L3 需要记录的基线/对照评估；当前仓库没有记录在案的真实 L3 结果，mock 基准为 `mock-non-causal`，不构成 L3。
- **离线与模型边界**：CLI 内核不调用模型、不发起联网请求、不使用凭据、不启动常驻进程；源码中唯一 URL 是 `schedule --emit launchd` 输出的 Apple plist DTD。真实宿主验证使用 `127.0.0.1` 回环模型桩，不连接真实供应商或使用真实凭据。插件、MCP 与真实宿主的模型行为由宿主与外部模型决定，内核不控制、不记录真实模型推理质量。
- **Node.js 与运行环境**：全部 7 个工作区包声明 Node `>=20`，Node `<20` 明确不支持；CI 测试矩阵为 Node `20` / `22`，发布任务使用 Node `24`。本机实测环境与版本见[版本兼容矩阵](../testing/version-compatibility.zh-CN.md)；未在本机逐一复跑所有 Node 主版本。

## 5. 知识、召回、反馈与维护边界

- **召回是离线可解释检索**：`recall` 只使用本地词面、BM25/别名、同义词组/内置双语概念、`when`/`notWhen` 词面反例、目录型 `applicability.paths`、任务类型与技术栈过滤等既有因子，不引入 embedding、向量库、网络或模型重排。`recall --json` / `--preview --json` 的 `contract` 与 `details` 解释已有因素，并在 `notices` 给出 `conflict`/`duplicate`/`paused`/`expiring-soon`/`low-confidence` 提示；冲突与治理暂停项在自动 preview/hook 被拦住，过期/未生效/退役/回滚记忆与非活跃技能不进入召回，手动 `recall` 保留冲突/暂停项供人工复核。该过滤与排序只减少误召回，不会自动修复冲突或重复知识；召回命中不代表内容正确、适用于当前项目，也不代表 Agent 应该采用；`Verified`（提案验证状态）与 `Active`（生命周期）同样不是正确性保证。`npm run eval:gate` 的召回/效果压力集指标来自确定性合成离线基准（`benchmarks/`），不是真实宿主 E2E、真实用户试用或 L3 效果对照，也不代表真实任务收益；基准脚本仅对宿主侧 `spawnSync` 超时（`ETIMEDOUT`）做有限重试，真实命令失败不会被重试掩盖。
- **自动合入默认关闭**：`AUTO_MERGE_MEMORY_ADD` 默认 `false`，所有提案默认需要人工 `proposal accept`。显式开启后也只自动合入低风险、声明与推导置信度至少 `medium`、证据来自独立可信观测的新增记忆，且存在冲突或其他技能改动时不自动导出；技能新增/修改/退役、记忆修改/退役一律不自动合入。包含凭据或试图覆盖团队强制策略技能的提案为 `critical`，不能被自动合入或由 `--force` 绕过。
- **反馈不会静默改变排序**：`usage` / `health` / `improve` / `corrections` 等反馈只作为本地可追溯记录；`health --json` 的只读 `feedback` 块把采用（`usage` 读取）、拒绝（被拒提案 / 被忽略的纠正候选）、纠正（已接受的纠正候选）与失败（带 S1 或显式 S2 的技能健康行）映射为带稳定 `itemId`、`review` 命令与 `trace`/`recurrence` 入口的可审阅改进项，`usage` 汇总、`improve` 建议与 `corrections` 候选/规则/`ignoredItems` 复用同一 `itemId`。反馈映射只读、离线，不自动改知识、不生成提案、不自动合入；负反馈不会自动调整召回权重，必须通过 `nebis knowledge govern --action demote|pause`（预览后以 `reviewToken` + `--write` 确认）显式治理。没有自动知识生成或自学习闭环；`recall --json` 的 `details.feedback.recorded` 仍为 `null`（预留字段，当前不由 `recall` 写入反馈）；原始会话、引用、正文与拒绝理由不会进入 `feedback` 映射。
- **重复/冲突/过期维护是启发式建议**：`knowledge --json` 的重复发现是确定性词法启发式（`claimKey` 归一 + 召回 `textSimilarity` 阈值），可能漏掉语义重复或产生候选；不会自动合并或修改知识。技能重复与仅技能冲突只给只读复核，不生成 `knowledge govern` 合并/修订命令；跨作用域（project/user/team）重复仍不在单次 `knowledge` 复核内。所有治理动作仍需预览、`reviewToken` + `--write` 确认并留审计。
- **知识生命周期已补闭环入口但仍有未完成项**：P1-01/P1-02 已实现 `Captured / Proposed / Active / Expiring / Paused / Archived / Revoked` 七态只读投影（`status`/`recall`/`knowledge`/`proposal`/`ui` 共享，验证属性 L1/L2/L3 与生命周期正交展示）以及 Capture → Reflect → Propose → Verify → Review → Recall 的既有命令闭环、阶段状态与下一步提示；`packages/cli/test/knowledge-lifecycle.mjs` 用隔离临时目录与本地回放覆盖正常路径、零提案、缺失证据、拒绝、回滚与审计一致性；P1-03 增强冲突/重复/过期/暂停提示与离线召回质量并由 `benchmarks/gates.mjs` + `eval:gate` 固定回归下限。**仍未完成/不承诺**：不做一次性数据迁移或自动跨状态转换，不自动修复冲突/重复知识；P1-05 已定义 L1/L2/L3 与 T0–T3 的契约及 L3 基线对照流程，但当前仓库没有记录在案的真实外部效果评估（L3）结果，mock 基准为 `mock-non-causal`；用户反馈到可审阅改进项的只读映射已由 P1-08 实现（见上），但不自动改知识、自动合入或自动调整排序；L1 仅表示结构材料存在、L2 仅表示指定任务/回放上的行为验证，二者都不代表内容正确、安全或真实任务收益；生命周期剧本测试是维护者隔离自动测试，不是真实宿主 E2E、真实新用户试用或真实效果验证。历史评测/BI 命令（`eval` 分组、`reflection-usage`、`@nebis/ledger`）已按 RFC-0002 移除。
- **存储规模与导出上限**：`memory.jsonl` 是扁平追加文件，不维护派生索引，召回在内存中解析与过滤；当前性能上限见 `packages/cli/test/perf-recall.mjs`（20k 有效记忆行、80k 账本行夹具）。`nebis-memory` 最多渲染 `100` 条有效记忆，单条超过 `500` 字符会截断；`tier: domain` / `case` 技能通过 `nebis-index` 按需索引而非直接链接。派生记忆索引暂缓引入，待真实存储或性能数据超出夹具再评估。
- **团队协作与治理边界**：团队仓库为只读来源，写入命令拒绝 `--scope team`；没有内置多团队 RBAC、审批流控制面或中心化服务。`nebis-team.json` 策略可强制覆盖同名本机配置，但不能把本机配置放宽为团队策略未允许的行为；多团队通过各自 Git 仓库 + `extends` 继承组织基线，`approvedBy`/`ticket` 只是随仓库评审的声明留痕，不是已认证身份，真正的权限与审批由 Git 平台/CI/工单承担。P1-06 的样例仓库演练与规范见[多团队协作与治理规范](../team-multi-team-governance.zh-CN.md)，真实多团队试点反馈尚未收集。

## 6. 文档、验证与发布边界

- **15 分钟首次闭环是维护者隔离演练**：[首次使用闭环指南](../guides/first-value.zh-CN.md) 与 `packages/cli/test/first-value.mjs` 证明文档命令在隔离 `HOME`/临时目录中可复现；`add` / `import` 手工入口记录为 `source: "human"`（或显式 `"agent"`），不是真实宿主 Hook 采集，也不会让 `doctor` 的宿主适配器变为 `live`。真实新用户 15 分钟人工试用与反馈尚未执行，留待试点阶段。
- **场景指南与概念负担的真实用户反馈尚未收集**：[问题场景与采用路径](./problem-scenarios.zh-CN.md) 与[首次使用闭环指南](../guides/first-value.zh-CN.md) 中的命令由维护者在隔离临时目录 + 独立 `HOME`/`USERPROFILE` 中复现；真实用户对命令可复制性、首次完成耗时、概念负担与“适用/不适用”准确性的试用反馈尚未收集（未验证），留待试点阶段。维护者隔离复现不等于真实用户验证、真实宿主 E2E 或 L3 效果证明。
- **离线召回质量是合成夹具指标**：[Recall 质量与离线回归记录](../testing/recall-quality.zh-CN.md) 与 `npm run eval:gate` 中的 R@1/R@3/MRR/nDCG/Precision/False-Recall 等数字来自固定合成语料与隔离行为测试，只说明这些固定样例上的检索行为，不是真实用户收益、真实宿主 E2E 或 L3 效果；`notWhen` 是保守的自然语言排除，重复提示只看头部候选的词面相似度，可能漏判或误报，提示不改变知识。
- **版本兼容矩阵只记录已验证组合**：核心绑定组 `@nebis/cli` 与 `@nebis/nebis` 必须同版本；外围包（`@nebis/skill`、`@nebis/dsh`、`@nebis/opencode`、`@nebis/registry`、`@nebis/provider-gbrain`）独立 SemVer。插件不声明对内核的 peer dependency，也没有自动版本协商；外围包与 CLI 的任意跨版本组合未经逐一实测，技能包与 CLI 版本无绑定。详见[版本兼容矩阵](../testing/version-compatibility.zh-CN.md)。
- **发布流程未在本轮实跑**：npm Trusted Publisher / release 工作流配置由静态测试核对；本轮 P0 未触发真实 npm 发布，不能据此推断发布环境已完成端到端演练。
- **不扩张命令与策略面**：当前不新增顶层命令，命令面保持 12 个核心命令与 3 个分组（`asset`、`remote`、`ops`）；文档中的命令由 `packages/cli/test/docs-sync.mjs` 校验可对应当前 CLI。更多适配器、云端同步、embedding/向量检索、自动知识生成、运行时安全监控、完整管理 UI 与阶段 3 能力仍为明确不做或暂缓项，不构成对外承诺。
- **不是通用安全产品**：nebis 是离线、可审计的技能与规则供应链/采纳闸门及知识治理工具，不是通用漏洞扫描器、运行时权限执行器、通用 prompt-injection 检测器或内容真实性认证服务；任何“发现为空”或“签名通过”的结论都只在其已验证边界内成立。

---

## 7. 修订记录

- **2026-12-27（P0-09）**：建立集中已知局限清单，覆盖静态启发式与运行时未观测、四级宿主支持等级与未验证/预览项、夹具测试与真实宿主 E2E 边界、本地账本/备份/恢复范围、Windows/容器/网络/模型边界、召回/反馈/知识生命周期/存储规模限制、文档试用与发布边界；与 `README.md` / `README.zh-CN.md`、`docs/testing/product-validation.zh-CN.md`、`docs/testing/version-compatibility.zh-CN.md` 口径保持一致，并由 `packages/cli/test/docs-sync.mjs` 守卫。
- **2026-12-27（P1-01/P1-02）**：更新知识生命周期边界：七态投影与闭环入口已实现并有隔离自动剧本测试；仍需明确 L1/L2/L3 边界、无自动跨状态转换/冲突自动修复/反馈自动改进，且维护者测试不等于真实宿主 E2E 或真实效果验证。
- **2026-12-28（P1-03）**：更新召回边界：离线相关性/适用性/提示增强已落地并有隔离自动测试与确定性合成基准（`eval:gate` 固定下限）；冲突/暂停/过期/重复不会自动修复或被写成真实效果证明，合成基准不等于真实宿主 E2E、真实用户试用或 L3 效果。
- **2026-12-28（P1-04）**：补充跨 Agent 复用边界：记录真实三宿主（Claude Code 2.1.358 / Codex CLI 0.179.0 / opencode 2.6.4）迁移/导出/召回/不回退证据仅覆盖当次版本、日期与回环桩；opencode 2.x 仅记录轮次、手动召回验证，不宣称自动召回注入；`packages/cli/test/cross-agent-reuse.mjs` 是离线夹具，真实证据见 `docs/testing/cross-agent-reuse-validation.zh-CN.md`。
- **2026-12-28（P1-09/P1-03）**：补充场景指南的真实用户试用边界（命令为维护者隔离复现，命令可复制性与概念负担反馈尚未收集，链接[问题场景与采用路径](./problem-scenarios.zh-CN.md)）与离线召回质量为合成夹具指标的边界（链接[Recall 质量与离线回归记录](../testing/recall-quality.zh-CN.md)）；既有口径与守卫措辞保持不变。
- **2026-12-28（P1-05）**：补充 L1/L2/L3 与 T0–T3 区分、Replay 的 verification overlay（仅 `improved` 为 L2，`tie`/`regressed` 为 `unverified`）与 L3 基线对照契约；明确 T2 不是 L2、T3 不是 L3，空 `evidence[]` 不再标 L1；当前无真实 L3 结果、mock 非 L3；详见 [Replay、验证等级与 Promotion 指南](../guides/replay-and-promotion.zh-CN.md)。
- **2026-12-28（P1-07）**：新增重复/冲突/过期统一维护建议与可预览命令（`governance.items[].nextCommand`/`commands[]`/`knowledgeStates`），重复按 `claimKey` 归一并复用召回相似度阈值；明确不会自动合并/修改、技能重复与跨作用域限制，以及 `memory:rollback` 重试幂等修复（账本事件新增 `memoryRollbackHash` 摘要字段）。
- **2026-12-28（P1-08）**：新增只读反馈→改进项映射：`health --json` 的 `feedback`、`usage` 汇总、`improve` 建议与 `corrections` 候选/规则/`ignoredItems` 共用稳定 `itemId` 与 `review`/`trace` 入口；覆盖采用、拒绝、纠正与失败反馈，保持只读、离线、不自动改知识、不改变默认排序或自动合入；`recall --json` 的 `details.feedback.recorded` 仍为 `null`（预留），原始会话/引用/正文/拒绝理由不进入映射；隔离 CLI 端到端测试 `packages/cli/test/feedback-loop.mjs` 覆盖链路与只读性（维护者隔离测试，不是真实宿主 E2E 或真实效果验证）。
- **2026-12-28（P1-06）**：补充多团队治理边界（无 RBAC/在线审批、`approvedBy` 声明标签、样例仓库演练非真实试点）；链接[多团队治理规范](../team-multi-team-governance.zh-CN.md)。
