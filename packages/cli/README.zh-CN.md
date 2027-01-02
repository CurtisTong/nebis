# @nebis/cli

[English](README.md) | **简体中文**

`@nebis/cli` 是 nebis（Agent Skills / Rules 的离线**安全供应链与复核闸门**）的本地命令行内核，负责离线核验团队发布签名、整包摘要、策略准入与版本化撤销，采集会话信号、校验提案并写入哈希链本地审计账本；不调用模型、不发起网络连接，也不保存凭据。

需要 **Node.js 20+**。全局安装并在临时目录体验闭环（也可以不安装，直接运行 `npx @nebis/nebis`；npx 下的钩子接入见主 README）：

```bash
npm i -g @nebis/cli
nebis --version
nebis demo --locale zh
nebis demo --mode team --locale zh
```

| 目标 | 从这里开始 |
|---|---|
| 接入或卸载宿主 | [核心工作流](#核心工作流) · [按宿主安装](../../README.zh-CN.md#安装) |
| 查看今日待办 | `nebis today`、`nebis proposal list` |
| 排查失败与召回 | `nebis gaps`、`nebis recall`、`nebis health` |
| 查看完整命令与参数 | [命令列表](#命令列表) · `nebis --help` |
| 架构、信任边界与配置项 | [主 README](../../README.zh-CN.md) |

## 为什么内核保持惰性

反思需要模型，但把模型放进内核会带来隐性花费与自评风险。内核只做采集、把关与文件落盘；具体的复盘推理交给新会话中的 `nebis` 技能。

## 它拒绝做的事

- 合入没有 `evidence[]` 的提案。改技能时，如果该有的验证没有，也不合入：默认要交有效且不一样的 `beforeAfter` 前后例子；配置要求回放时，要交能对得上 `patch.after` 的回放记录（`replay.runId` 与 `candidateHash === sha256(patch.after)`）。
- 为非零退出的 `number` 回放计分（`command-failed`），或采信提案自填的 σ 而不看实测方差。
- 篡改风控规则（`rule-tampering`）、写入 `--scope team`，或覆盖 `baseHash` 已变更的技能与记忆（`--force` 也不行）。
- 发布未合入提案、私有项目、带本机路径的正文，或在 `publish all` / 未带 `--force` 时发布缺少来源项目的个人记忆主张（对人工审阅过的跨项目/非 Git 个人记忆，可用单条显式 `publish <id> --scope user --write --force` 以 `project: global` 发布，本机路径等其余栅栏仍不可越过）。
- 安装 `PATH` 中不存在的钩子命令、导出时覆盖真实技能目录，或把损坏文件当作空库处理。

## 核心工作流

- **验证托管技能目录**：将 `NEBIS_TEAM_DIR` 指向包含 `nebis-team.json` 的团队 Git 仓库，再运行 `nebis remote team validate` 或 `nebis doctor --skills --json` 获取逐技能信任报告（签名、摘要、策略、frontmatter、启发式静态发现与 `runtimeConformance: "unobserved"`）。团队策略可要求 Ed25519 发布签名（`trustedPublicKeys`）、固定技能摘要、回放核验与 `staticFindings: "block"`；被撤销技能会被排除，团队源不合规时 `export --write` 返回退出码 `3`（清理陈旧链接并记录 `skill:admission` ledger 事件，不可用 `--force` 绕过）。`recall`/`promptContext`/MCP `recall`/`nebis skills`/`trace` 只列出或注入共享的已准入视图（deny、static block、mandatory denied 与 revoked 技能隐藏，active 豁免仍生效）；继承父级技能与父级问题进入同一诊断/校验，`skill:admission.contentDigests` 记录已准入内容，写入前内容变化以 `team-content-changed` 拒绝。团队源配置时 user scope（`export --scope user`、默认 `export --pack`）同样运行准入预检：同名 local 副本命中团队拒绝/撤销会被拒绝，不同名的 user 技能仍可导出。这些检查证明发布完整性与策略准入，不证明运行时权限符合性。
- **宿主接入与卸载**：用 `nebis setup --tool zcode`（或 `claude-code` / `codex`）预览，加 `--write` 应用，完成一次会话后用 `nebis doctor --json` 与 `nebis status` 验证；卸载先预览 `nebis setup --tool zcode --uninstall`。首批正式承诺宿主为 Claude Code、Codex CLI、opencode；支持等级与真实证据见 [宿主验证记录](../../docs/testing/product-validation.zh-CN.md)，同一本地 store 在三宿主间迁移/导出/召回验证见 [跨 Agent 知识复用验证记录](../../docs/testing/cross-agent-reuse-validation.zh-CN.md)（opencode 2.x 仅记录轮次、按手动召回验证）。
- **WorkBuddy（MCP-only）**：先 `nebis mcp --examples --host workbuddy`，再用 `nebis adapters --apply --tool workbuddy --write` 只把 `mcpServers.nebis` 合并进 `~/.workbuddy/mcp.json`（默认用户作用域；`--scope project` 写 `<工作区>/.workbuddy/mcp.json`）。`nebis export --pack workbuddy --write` 生成可上传 zip（`nebis-workbuddy`、`nebis-memory` 与 core 技能）。`capture` 默认 `tool: "workbuddy"`、`source: "agent"`；`doctor` 在首次真实 capture 前显示 `configured-mcp-awaiting-use`。
- **今日待办**：运行 `nebis today` 查看待审提案、重复纠正、知识复核优先动作（优先展示 `expired` / `post-read-failing` / `conflicting` / `scope-mismatch` / `unused-stale` / `expiring-soon` 衰减建议，最多 3 条知识动作），以及批次待处理或存在可学习记录时的 `reflect` 动作（`reflection` 展示批次/可学习状态）。`nebis status --json` 增加只读 `lifecycle` 块，含 `stages`（capture/reflect/propose/verify/review/recall）与 `nextActions`；`propose`/`proposal list`/`proposal show` 输出 SPEC-19 七态 `knowledgeState` 与正交验证等级（`L1`/`L2`/`L3`/`unverified`/`not-applicable`），`knowledge --json` 版本从已合入提案推导验证等级；不新增顶层命令、策略字段或存储枚举。
- **验证等级与闸门档位（P1-05）**：`verificationStatus` 与 `knowledgeState.verification` 增加 `verificationLevel`、`boundary` 与证据指针 `evidence`（L1：`before-after`（含 `distinct`）或 `observed-evidence`（含 `count`）；L2：`replay`，含 `runId`/`taskId`/`verdict`/`candidateHash`/`taskHash`）。空 `evidence[]` 记为 `unverified`，不再标为 L1。`replay run`/`show`/`list --json` 输出时派生 `verification` overlay（不写入 run 文件）：只有 `improved`、基线已测量、Evaluator Contract/回执有效、统计显著（exit/binary 用 Fisher，number/ratio 用 Welch t）且没有 `state-contaminated`/`below-min-effect` 拒绝的 run 是 `L2`；`tie`/`regressed`/基线未测量/不显著保持 `unverified`。运行前记录了 `REPLAY_ALLOW_LEGACY_EVALUATOR: true` 的 run 按旧 2-SE 规则判定，通过时可为 L2。`replay run` 文本注明不是 L3 效果证明。T0–T3 是闸门/证据档位（T2 前后对比 = L1；T3 回放 = L2），**不是** L1–L3 证明等级，T3 不等于 L3。详见 [Replay、验证等级与 Promotion 指南](../../docs/guides/replay-and-promotion.zh-CN.md)。
- **召回、差距与冲突排查**：用 `nebis recall "关键词"` 检索（可选 `--path <files>` 传入逗号分隔文件路径，用于记忆规则与技能的适用范围过滤），用 `nebis recall --preview --task-type bugfix -- "关键词"` 预览自动召回，用 `nebis gaps --days 30` 找高频信号，用 `nebis conflicts` / `nebis improve` 查规则冲突与改进草稿，并用 `nebis knowledge inspect` / `nebis knowledge govern` 治理版本。召回保持离线（不引入模型、embedding、向量库或网络）：`when`/`notWhen` 词面反例过滤候选，目录型 `applicability.paths` 可匹配只提到目录的查询，冲突与治理暂停项不会进入自动 preview/hook（手动 recall 保留供复核并带提示），过期/未生效/退役/回滚记忆与非活跃技能会被排除，`details.notices` 给出 conflict/duplicate/paused/expiring-soon/low-confidence 提示。`knowledge --json` 的每个版本带 `decay`（原因码、范围告警、建议动作与可直接预览的 `nextCommand`）；`knowledge govern` 支持 stdin JSON 或参数式 `--action <merge|revise|archive|restore|pause|demote|resume> --id <versionId> --reason <text> [--text <body>] [--valid-until YYYY-MM-DD] [--reason-codes <codes>] [--context <json>]`，先预览再用 `--review-token` + `--write` 确认，审计轨迹写入 `reasonCodes` / 触发窗口快照。在 `.nebis/config.json` 里设置 `RECALL_STACK_TAGS`，可以只召回本项目技术栈和通用知识，排掉明确标了别的技术栈的条目。记忆规则可声明 `applicability`（`paths` / `taskTypes` / `os` / `stack` / `languages`）及可选置信度/证据，提案与修订会保留这些字段。负反馈健康信号只在 `health --json` / `nebis ui --json` 的 `ineffectiveSkills` 中提示，**绝不静默改变召回排序**；需要降权时使用 `knowledge govern --action demote|pause` 并携带 `reviewToken` 显式确认。`status --json` 按作用域输出 `channels.capture`（`captured` / `dropped` / `total` / `successRate`）与 `channels.recall`（`sessionsWithCapture` / `sessionsWithRecall` / `usageEvents` / `injectionRate`）。
- **重复/冲突/过期统一维护（P1-07）**：`knowledge --json` 的 `governance.items[]` 给出重复（按 `claimKey` 归一，近似重复复用召回相似度阈值）、冲突与过期建议，带可预览 `nextCommand` / 多目标 `commands[]` 与逐条 `knowledgeStates`；可合并记忆重复以 `merge-duplicate` 进入 `priority`/`today`，被暂停/降权或仅涉及技能的重复保持 `inspect` 只读复核。不会自动修改知识：预览返回 `reviewToken`，`--write` 必须携带，动作记录在 `governance.history` / `audit.governance.memory`；`conflicts`/`stale` 输出结构不变。
- **反馈到改进项（P1-08）**：`health --json` 新增只读 `feedback` 对象（`items`、`counts`、`open`、`truncated`、`warnings`、`note`），把采用/拒绝/纠正/失败反馈映射为带稳定 `itemId`、`review` 命令与 `trace`/`recurrence` 入口的可审阅改进项；`health.skills[]` 带 `itemId`/`review`。`usage --json` 汇总行带 `itemId`/`feedbackKind: "adoption"`/`review`；`improve --json` 建议带 `itemId`/`feedbackKind`/`healthItemId`/`review`；`corrections --json` 候选/规则带 `itemId`/`feedbackKind`/`review`，`ignoredItems` 列出被忽略候选；已接受纠正生成的提案记录 `feedback: { kind: "correction", candidateId, fingerprints }`。每类 `items` 最多 50 条（`truncated` 报告省略数量，`counts` 覆盖全部）。该映射只读、离线：不自动改知识、不自动合入、不改变排序，也不复制原始会话/引用/正文/拒绝理由。`recall --json` 的 `details.feedback.recorded` 仍为 `null`（预留）。
- **本机 UI 写回桥接（`nebis-ui`）**：运行 `nebis-ui`（指向 `packages/cli/ui/server.mjs`，仅监听 `127.0.0.1`），在浏览器中直接录入待审资产并审阅提案。记忆录入支持 `when`、`notWhen`、`tags`、`validUntil`；页面与 `nebis ui --json` 的资产和待审提案都会展示这些适用边界（过期判断沿用内核的 UTC 日期），本机页面中的待审提案正文只读。资产详情展示版本时间线、相邻版本行级 Diff 与验证档位/证据/`beforeAfter`/Replay 摘要；「审计与退场」页展示 `audit` 条目与衰减退场建议。离线页无写回按钮、提供可复制 CLI 命令；本机模式新增 `knowledge govern` 与 `audit rollback` 的「预览 → `reviewToken` / 快照确认 → 写回」两步接口。点击「预览导出」先查看 `export` 计划，确认后才会执行 `export --write` 刷新生成的记忆与宿主链接。离线页面和本机页面都有「健康与冲突」页：列出读后仍失败或被纠正的技能、互相矛盾的规则，并给出可复制的排查命令。

## 命令列表

配置优先级：`builtin/defaults.json` < `~/.nebis/config.json` < `<repo>/.nebis/config.json`（团队模式下 `nebis-team.json` 的 `policy` 块**强制覆盖**本机同名安全与发布开关及 `policy.skills.*`，fail-closed）。团队 `policy.skills` 支持 `requireDigest`、`requireMandatoryDigest`、`requireSignature` 与 `trustedPublicKeys`（Ed25519 发布签名校验）、`verification`、`verificationRules` 与 `staticFindings`（缺省 `"warn"`，可设 `"block"`）。完整参数见 `nebis --help`。SDK 使用方可导入 `@nebis/cli`：`main`、`allAdapters`、`inspectAll`、`planWiring`/`planUnwiring`/`applyPlan`、`classify`/`passesGate`、`normalize`/`isLearnable`/`decideTrigger`、`applyTeamPolicy`/`loadTeam`/`mergeStrictTeamPolicy`/`resolveTeamMode`、`createHybridRecallProvider`/`resolveRecallProvider`、`computeContractHashes`/`verifyReplayContract`、`buildHealth`/`effectivenessPenalties`、`verificationStatusOf`；基准评估器只保留在 `benchmarks/`。

`recall --json` 与 `recall --preview --json` 新增 `contract: { name: "nebis.recall", version: 1, mode: "search"|"preview" }` 及逐条叠加 `details`（内容、召回理由/通道、适用范围、来源/审核元数据、生命周期、提示与反馈入口），默认文本、预算、排序与预览曝光副作用不变；见 [SPEC-18](../../docs/archive/spec-18-recall-result-contract.zh-CN.md)。离线基准回归底线在 `benchmarks/gates.mjs`，由 `npm run eval:gate` 执行（仅合成夹具，不是真实宿主或 L3 效果证明）。

存储备份/恢复为 `ops` 分组限定子命令（`nebis ops backup [目录]`、`nebis ops restore <目录>`；默认预览，`--write` 确认；带 SHA-256 清单，排除锁/临时文件，不覆盖已有备份，恢复保留备份中不存在的新文件；`--exact` 将额外文件移入 `.restore-quarantine/`，`restore --write` 会为既有 Store 补齐 `.gitignore`）。外部账本锚定使用 `nebis ops ledger checkpoint create|sign|verify`（同时由包 API 导出）：Checkpoint 必须写到 project/user/builtin 任一 Store 之外，签名只读取私钥，验证默认要求受信公钥并拒绝 legacy（未链式）Checkpoint。

机器错误输出：带 `--json` 失败时保留 `{ error, code }` 并新增稳定 `errorCode`（如 `ERR_LEDGER_TORN`、`ERR_LEDGER_CORRUPT`、`ERR_LEDGER_CHAIN`、`ERR_LEDGER_LOCK`、`ERR_LEDGER_IO`、`ERR_TX_PENDING`、`ERR_TX_CORRUPT`、`ERR_MEMORY_TORN`、`ERR_EVIDENCE_*`）。账本写失败/拒绝以退出码 `3` 退出并带对应 `ERR_LEDGER_*`；参数缺失或非法以 `2` 退出。Checkpoint 校验失败保留 `reason`（`checkpoint-chain-diverged`、`checkpoint-ledger-truncated`、`checkpoint-legacy-unverifiable`、`checkpoint-public-keys-required`、`checkpoint-scope-mismatch`、`checkpoint-signature-invalid` 等）并给出稳定 `errorCode`（`ERR_CHECKPOINT_CHAIN_DIVERGED`、`ERR_CHECKPOINT_LEDGER_TRUNCATED`、`ERR_CHECKPOINT_LEGACY_UNVERIFIABLE`、`ERR_CHECKPOINT_PUBLIC_KEYS_REQUIRED`、`ERR_CHECKPOINT_SCOPE_MISMATCH`、`ERR_CHECKPOINT_SIGNATURE_INVALID` 等）；`--out` 位于任一 nebis Store 内为 `ERR_CHECKPOINT_OUT_INSIDE_STORE`（退出码 `3`）。`nebis init` 与 `doctor` 会检测残缺的 `ledger.jsonl` 末尾但不修改它；修复请运行 `nebis doctor --repair-ledger --write`，无法解析的字节会归档到 `.ledger-quarantine/`（归档先 fsync 再截断，`.ledger-quarantine/repair-pending.json` 让被中断的修复在下次运行补写审计行）。隔离归档默认保留，`doctor` 与 `gc` 不会自动清理，仅在审计审阅后手动删除。`doctor --recover-tx --write` 对 VALID committed 日志先前滚、对 VALID prepared 日志先回滚再清理；只有 CORRUPT/INVALID/UNKNOWN 或显式 `--abandon` 才归档放弃。`doctor --strict` 在 Store↔Ledger 对账漂移时以 `3` 退出（默认 doctor 仍为 `0`）。

> 历史 BI/评测命令（`eval` 分组、`reflection-usage` 与 `@nebis/ledger`）已按 [RFC-0002](../../docs/rfc-0002-long-term-positioning-and-slimming.zh-CN.md) 归档移除。低层机器别名（`hook`、`record`、`usage`、`reflect-submit`、`propose`）长期保留顶层兼容，但不在默认 `--help` 中展示。

```text
init / setup / demo / status / doctor / adapters / export   初始化、宿主接入、诊断与导出（demo 支持 --mode loop|team|control-plane）
doctor --skills                                            输出逐技能信任报告（JSON 与文本）
doctor --recover-tx / --repair-ledger                      预览或恢复/隔离卡住的事务日志 / 修复 ledger.jsonl 残行（加 --write 生效；--abandon 强制放弃恢复）
doctor --strict                                              Store↔Ledger 对账漂移时退出码 3
ops ledger checkpoint create|sign|verify                     创建/签名/校验外部 Ed25519 账本 Checkpoint（--out 必须在 Store 外）
hook / record / reflect / reflect-submit / propose / proposal  采集、复盘、提交与审阅提案
today / knowledge / corrections / recurrence / patterns / stale  今日待办、知识治理与重复纠正
recall / gaps / health / conflicts / improve                召回、健康度、冲突与草稿
ui                                                          汇总或导出离线 AI 资产库页面（nebis-ui 启动本机写回桥接）
add <text…>                                                 一步记录、采纳并导出规则或技能（记忆支持 --when、--not-when、--tags、--aliases、--valid-until、--ttl；另支持 --skill、--draft、--no-export）
import [--file <path>]                                      导入 JSON/文本或对话片段（--draft、--write）
mcp [--scope project|user] [--host <id>] [--list|--examples]  启动 stdio MCP 服务（recall、capture [when/notWhen/tags/aliases/validUntil]、list_assets）
export --pack workbuddy [--skill <name>] [--out <dir>] [--write]  生成 WorkBuddy 技能上传 zip
asset / remote / ops                                        分组命名空间（资产、远端、运维；含 ops backup / ops restore / ops ledger）
replay / skills / versions / usage / promote / gc / audit   回放、技能版本、清理与审计
report / trace / explain / schedule                         本地漏斗、追踪、拒绝解释与计划模板
provider / publish / pull / remote team                     托管团队库检查、发布、回读与 CI 校验（policy-hash / validate）
```

完整英文命令对照表见 [packages/cli/README.md](README.md#commands)，均含 `versions <skill> --show <hash>` 等全量子命令；`recall` 支持 `--path <files>` 适用范围过滤。

退出码：`0` 成功、`1` 运行失败、`2` 参数错误、`3` 规则拒绝、`4` 重复或已终结提案、`5` 部分目标失败。

## 漏斗报告、`--force` 与团队发布

- **漏斗与追踪**：`nebis report` 展示四段本地漏斗（`--write` 生成独立 HTML 到 `reports/`），`nebis explain <code|proposal>` 解释拒绝码或提案卡点，`nebis trace <ref>` 端到端追踪提案、技能或会话；`--locale en|zh` 可切换提示语言而不改变拒绝码。
- **`--force` 边界**：越过风险分级与回放闸门（记为 `forced: true`），在单条 `publish <id> --write --force` 下可显式覆盖 `remote-drift` 或 `personal-scope`（以 `project: global` 发布并记入 `overrode`），但**绝不**越过 `baseHash` 栅栏、受保护路径的 `rule-tampering`、超 256 KiB / 坏 frontmatter 拒绝、`second-control-layer` 检查或其他发布策略护栏（`publish all` 不接受 `--force`）。
- **团队库（`pull` 与 `publish all`）**：`nebis pull` 只读检索团队库片段，不写入本地 `.nebis/`；`nebis publish all --write` 加锁发布未验证条目且不覆盖冲突（`0` 已验证、`1` 可重试、`3` 需人工处理）。
- **远端 provider**：内核没有内置后端。设置 `NEBIS_REMOTE_PROVIDER`（环境变量）或 `REMOTE_PROVIDER`（配置）指向实现 `remote-provider/v1` stdin/stdout JSON 协议的可执行文件（[协议](../../packages/skill/skills/nebis/references/team-provider.md)）。未配置时，`pull`、`publish all --write`、`publish <id> --write`、`remote provider doctor` 与 `remote provider list` 会提示“未配置远端 provider”；`publish plan` / `publish status` 仍是本地命令，`provider` 为 `null`。原内置 gbrain 适配器已迁出为独立包 [@nebis/provider-gbrain](../../packages/provider-gbrain/README.zh-CN.md)，配置方式与其他 provider 相同。
- **适配器发现**：`adapters.ts` 与发现的 `nebis-adapter.json` 清单是宿主能力、受保护路径、`exportTargets` 与 `translator` 的唯一注册表（`exportTargets` 只接受项目根目录 / home 之下的相对路径段，`..` 与绝对路径目标会被忽略；`translator` 取 `claude`、`zcode` 或 `generic`，缺失/未知按 `generic`）。`NEBIS_ADAPTER_PATHS` 接收宿主声明的路径分隔符分隔的 `node_modules` 根目录（DSH 插件传入 profile 的 `node_modules`）；`NEBIS_ADAPTERS` 是优先级更高的显式覆盖。stdio MCP 未传 `--host` / `--scope` 时使用 `NEBIS_HOST` / `NEBIS_SCOPE` 兜底；宿主打包产物位于 `<store>/exports/<host>/`（已由 store `.gitignore` 的 `exports/` 规则忽略）。
- **记录读取（`usage`）**：`nebis usage skill <names…> --any-scope` 按实际所在作用域记录读取；适配器传 `--tool` 与 `--source plugin`（`native-hook` 仅限 `nebis hook` 使用）。

MIT。见 [主 README](../../README.zh-CN.md)。
