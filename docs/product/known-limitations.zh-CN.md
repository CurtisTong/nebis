# nebis 已知局限与能力边界

| 字段 | 内容 |
| --- | --- |
| **文档编号** | KNOWN-LIMITATIONS |
| **状态** | Active（2026-12-27 建立，对应 P0-09） |
| **适用版本** | CLI 0.7.0 / 离线内核（零网络、零模型调用、零常驻进程） |
| **适用范围** | 能力边界、宿主支持等级、`静态发现 / 运行时观测` 区别、本地账本与备份边界，以及未实现或未验证事项 |
| **相关文档** | [README.zh-CN.md](../../README.zh-CN.md) · [问题场景与采用路径](./problem-scenarios.zh-CN.md) · [产品场景验证标准](./scenario-validation.md) · [多宿主能力矩阵与降级标准](./known-limitations.zh-CN.md#多宿主能力矩阵与降级标准spec-45) · [产品验证与真实宿主 E2E](../testing/product-validation.zh-CN.md) · [运行时证据与控制](../testing/runtime-conformance.md) · [版本兼容矩阵](../testing/version-compatibility.zh-CN.md) · [Recall 质量与离线回归记录](../testing/recall-quality.zh-CN.md) · [错误恢复手册](../guides/recovery.zh-CN.md) · [故障排查与恢复总手册](../operations/troubleshooting.md) · [团队从零接入指南](../guides/team-onboarding.md) · [备份恢复与误操作保护规程](../guides/backup-restore.zh-CN.md) · [Recall 结果契约](../archive/spec-18-recall-result-contract.zh-CN.md) · [P0 能力补齐计划](../plan-2026-12-26-product-capability-remediation.zh-CN.md) |

> **口径约定**：本文集中列出当前已知限制与不保证事项，供 README、验证记录与试点说明统一引用。对外措辞只使用“已核验 / 未验证 / 启发式发现 / 未观测”等可追溯口径。本内核不宣称技能安全，不宣称运行时合规已证明，也不宣称通用 prompt-injection 已检测；这些能力未在当前离线内核中实现或验证。

---

## 1. 静态启发式发现与运行时未观测

- **静态发现是启发式诊断**：`doctor --skills` 与 `nebis remote team validate` 输出的 `bypass-phrase`、`second-control-layer` 等内容模式发现标注 `source: "heuristic"`；`secret` / `local-path` 是既有的硬红线。启发式发现只报告具体模式，不承诺召回率、准确率或安全评分，也不是通用 prompt-injection 检测。
- **签名、摘要与准入证明覆盖 C1–C3**：发布签名、整包 `packageDigest`、团队策略准入和 frontmatter 诊断证明的是发布完整性、策略准入与内容诊断，不证明技能内容一定正确、技能安全，也不证明宿主实际执行了什么。
- **运行时符合性默认未观测**：在没有通过 `nebis skills ingest` 显式导入外部运行证据时，`runtimeConformance` 始终为 `"unobserved"`（未观测）。内核不直接读取宿主工具调用遥测、不拦截运行时权限、不做运行时安全监控；外部扫描器 SARIF/advisory 结果始终标 `advisory` 且不改变未观测结论，只有显式导入的运行日志才进入 Declared vs Observed 比对；在缺乏可验证执行证据时，C4 运行时权限符合性仍是未观测项，而不是已证明或已失败。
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
| Claude Code | 正式承诺 | `H0` | `2.1.358`（2026-12-27，隔离 `claude -p` + 回环模型桩）；记录真实宿主触发与原生钩子采集。 |
| Codex CLI | 正式承诺 | `H0` | `0.179.0`（2026-12-27，`/hooks` 授信后的 `codex exec` + 回环模型桩）；首次使用需在宿主内手动授信。 |
| opencode | 正式承诺 | `H1` | `2.6.4`（2026-12-27，`opencode run --standalone` + 回环模型桩）；2.x 仅记录轮次，不支持自动召回注入，1.x 路径保留但未重测。 |
| ZCode | 已验证辅助 | `H0*` | 历史证据 `0.18.0` / 桌面端 `4.2.0`（2026-12-21）；P0-06/P0-07 未复跑。 |
| DeepSeek Harness | 已验证辅助 | `H1` | `0.4.0-rc.1`（2026-12-29，隔离桌面端实测 `@nebis/dsh@0.6.6` + `@nebis/cli@0.6.9`、`autoRecall: true`、本地回环模型桩：3 条记忆写入 `stats/recalls` 且 `turn/end` 写入 `plugin` 观测）；保持已验证辅助定位，不作为正式承诺。 |
| WorkBuddy 桌面端 | 已验证辅助 | `H1` | 历史证据 `5.13.2`（2026-12-21）；MCP-only，无公开 hooks，模型主动 `capture` 记为 `source: "agent"`；P0-06/P0-07 未复跑。 |

- **能力层级不是支持承诺**：`H0` / `H0*` / `H1` 只描述宿主可用的钩子/插件/MCP 机制（JSON `tier` 保留旧别名 `T0` / `T0*` / `T1`）；`preview` 与 `unverified` 宿主不展示能力层级。当前没有宿主标记为 `unverified`，但通过 `NEBIS_ADAPTERS` / `NEBIS_ADAPTER_PATHS` 发现的第三方清单不在正式支持范围内。
- **夹具测试不是真实宿主 E2E**：`packages/cli/test/e2e-hosts.mjs`、`e2e-host-consistency.mjs`、`adapter-contracts.mjs`、`plugins.mjs`、`cross-agent-reuse.mjs` 以及可选 `zcode-desktop.mjs` 使用模拟载荷或回环桩，只守卫内核契约，不能作为真实宿主 E2E 证据；真实宿主验证脚本为 `node scripts/verify-host-e2e.mjs <host> --json` 与 `node scripts/verify-cross-agent-reuse.mjs all --json`（均可选、需要宿主可执行文件；缺宿主时跨宿主脚本标记 `skipped` 而非通过）。
- **跨 Agent 复用的边界**：P1-04 于 2026-12-28 在真实 Claude Code `2.1.358`、Codex CLI `0.179.0`、opencode `2.6.4` 上验证了同一本地 store 的迁移、导出、同版本召回及过期/跨项目不泄漏，证据见[跨 Agent 知识复用验证记录](../testing/cross-agent-reuse-validation.zh-CN.md)。该结果只覆盖记录版本、日期与隔离回环模型桩环境：Claude Code/Codex CLI 自动召回注入已验证，opencode `2.x` 仅记录轮次、不支持自动召回注入（以宿主导出文件存在与手动 `nebis recall` 验证），不证明真实模型是否采用规则、真实任务收益或 L3 效果；夹具回归测试不能替代真实宿主证据，其他宿主或其他版本仍按未验证处理。
- **版本与日期边界**：上述正式承诺版本是 2026-12-27 在隔离目录、回环模型桩下的实测记录，不代表其他版本、操作系统或配置自动成立。回环模型桩不覆盖真实模型推理质量、真实供应商网络或账号行为；真实模型体验属于独立效果验证。需要复核时请重新运行验证脚本并更新版本、日期与脱敏证据。
- **安装与接入边界**：`nebis init` / `nebis setup` / `nebis adapters --apply` 不代替宿主自身的钩子授信步骤（如 Codex 的 `/hooks`、ZCode 的工作区信任）；未授信或命令路径变化时宿主可能静默不触发。

### 多宿主能力矩阵与降级标准（SPEC-45）

统一事实源为 `packages/cli/src/adapters-catalog.ts` 的 `HostCapabilityMatrix` 与 `HostDegradationRule[]`（辅助导出 `hostCapabilityMatrixOf` / `hostDegradationOf`）；`nebis adapters --json`、`nebis adapters` 文本摘要与 `nebis doctor --json` 的 `adapters[]` 均透出同一份 `capabilityMatrix` 与 `degradation`，并保留既有 `tier` / `capabilityLevel` / `capabilities` 字段。下表覆盖全部 7 个托管宿主（含 `preview` 的 Cursor），支持等级与实测证据仍以既有 `SUPPORT_LEVELS` / `VERIFICATION` 为准，不因能力矩阵而升级。

| 宿主 | supportedHooks | preExecutionBlock | postExecutionCapture | contextInjection | realtimeRevocation | taskIsolation | policyCompileTargets | supportsPreToolGuard |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `claude-code` | `SessionEnd`, `UserPromptSubmit`, `PostToolUse`, `PreToolUse` | `native-hook` | `native-hook` | `auto-hook` | `pre-tool-guard` | `host-sandbox` | `claude-code` | `true` |
| `codex` | `SessionEnd`, `UserPromptSubmit` | `host-policy` | `native-hook` | `auto-hook` | `next-session-export` | `external-replay-docker` | `codex`, `codex-rules` | `false` |
| `opencode` | — | `host-policy` | `plugin` | `exported-skill-only` | `next-session-export` | `external-replay-docker` | `opencode` | `false` |
| `zcode` | `Stop`, `UserPromptSubmit`, `PostToolUse`, `PostToolUseFailure` | `none` | `native-hook` | `auto-hook` | `next-session-export` | `external-replay-docker` | — | `false` |
| `deepseek-harness` | — | `none` | `plugin` | `plugin-middleware` | `next-session-export` | `external-replay-docker` | — | `false` |
| `workbuddy` | — | `none` | `mcp-agent` | `manual-recall` | `manual-reupload` | `external-replay-docker` | — | `false` |
| `cursor` | `sessionEnd` | `none` | `native-hook` | `manual-recall` | `next-session-export` | `external-replay-docker` | — | `false` |

各宿主降级行为与可执行回退：

| 宿主 | 受限能力 | 限制与降级标准 | 回退行为与用户操作 |
| --- | --- | --- | --- |
| `claude-code` | `preExecutionBlock` | `disableAllHooks` 开启时所有钩子静默失效，`PreToolUse` 守卫不会拦截。 | 尊重用户显式退出且不覆盖设置；重新启用钩子并用 `nebis setup --tool claude-code --write` 保留 PreToolUse 接线。 |
| `codex` | `preExecutionBlock` / `postExecutionCapture` / `realtimeRevocation` | 无实时 `PreToolUse` 拦截；`UserPromptSubmit` 与 `SessionEnd` 需在 `/hooks` 中授信，未授信时静默空操作且信任绑定命令哈希；撤销只在下次导出/会话生效。 | 依赖编译后的 `codex` / `codex-rules` 策略与外部 Replay Docker 隔离；在 `/hooks` 信任两个钩子，命令变更后重新授信；执行 `nebis export --write` 后开启新会话。 |
| `opencode` | `contextInjection` / `preExecutionBlock` / `postExecutionCapture` | `opencode 2.x` 无自动上下文注入，插件只在轮次边界记录；无原生 Hook / PreToolUse 拦截，预执行依赖 `host-policy` 编译目标。 | 降级为导出 `.opencode/skill/` + 手动 `nebis recall`（仅 1.x 可用 `NEBIS_OPENCODE_AUTO_RECALL=1`）；应用编译后的 opencode 策略并用外部 Replay Docker 隔离；接线插件文件。 |
| `zcode` | `supportedHooks` / `preExecutionBlock` | 无 `SessionEnd` 与 `PreToolUse`，仅按轮次钩子；无策略编译目标，无法在执行前拦截。 | 按轮次 Stop 记录反思；在 ZCode Settings 审查工作区钩子信任（setup 不自动授信）；不可信执行使用外部 Replay Docker 隔离。 |
| `deepseek-harness` | `postExecutionCapture` / `contextInjection` / `preExecutionBlock` | 无 hooks.json，采集依赖 `@nebis/dsh` 插件；自动召回需显式 `autoRecall: true`；无 PreToolUse 与策略编译目标。 | 在宿主 profile 安装 `@nebis/dsh` 并设置 `autoRecall: true`，否则手动 `nebis recall`；不可信执行使用外部 Replay Docker 隔离。 |
| `workbuddy` | `postExecutionCapture` / `contextInjection` / `realtimeRevocation` | MCP-only 无自动 Hook，recall/capture 需模型主动调用；无自动上下文注入；撤销需重新上传 pack，无实时 PreToolUse。 | 通过 `nebis-workbuddy` 技能或项目指令引导模型调用 recall/capture；用 `nebis export --pack workbuddy --write` 重新打包并在 WorkBuddy 上传/信任。 |
| `cursor` | `preExecutionBlock` / `contextInjection` / `postExecutionCapture` | `preview`（仅配置生成）：无 PreToolUse / 策略编译目标，钩子默认 fail-open；无已确认的模型上下文注入；`sessionEnd` 仅按厂商文档声明且未在真实安装运行。 | 缺席输出视为未观测；手动 `nebis recall`；不可信执行使用外部 Replay Docker 隔离；在真实 Cursor 会话记录脱敏证据前保持 preview。 |

## 3. 本地账本、备份与恢复边界

- **账本哈希链是本地防篡改证据**：`ledger.jsonl` 的 `seq` / `eventId` / `prevHash` / `hash` 链与旧记录一次锚定可发现首次链式追加后的本地编辑或删除；它不等同于远端公证、防抵赖或可信时间戳。拥有本机完整写权限的操作者仍可替换整个存储或删除账本文件；请按需保留外部备份与 Git 历史。整链重写/历史截断的检测依赖保存在 Store 之外、由评审方持有公钥的 Ed25519 Checkpoint：`nebis ops ledger checkpoint create|sign|verify`（API 导出 `createLedgerCheckpoint`/`signLedgerCheckpoint`/`verifyLedgerCheckpoint`）。验证默认要求受信公钥并拒绝 legacy（未链式）Checkpoint；私钥与 Checkpoint 的保管、轮换和公钥信任不在内核内。legacy 账本需先完成一次链式写入锚定旧前缀后才能创建 Checkpoint。
- **队列、回放运行与提案是本地明文 JSON，source 是调用方声明**：`queue/*.jsonl`、`replay/runs/*.json` 与 `proposals/*.json` 都是本机可读写的普通文件，没有签名或 HMAC；`record --source plugin` 可以由任何本地调用者生成 `source: "plugin"` 的观测，内核无法证明它来自受信适配器。`--source plugin` 仅应由受信适配器调用；能写 store 的本地进程/agent 也能改 queue、run 或提案文件。证据门禁与 `proposalDigest`/`runDigest` 能发现引用缺失、失配、跨项目、重复 ID 与决策后改写，但不是对本地恶意操作者的认证边界（queue HMAC/适配器 token 是否强制属未拍板的产品决策）。`nebis proposal verify <id>` 与 `audit` 会重算 `proposalDigest` 并与账本最后一条 `proposal*` 事件比较；旧数据没有摘要时按 `legacy` 跳过，不误报。
- **证据快照、retention 与历史视图**：新提案固化 `evidenceSnapshot`（observationId/session/signal/source/project/storeScope/queueDay/recordDigest）与 `evidenceDigest`；pending 提案引用的 queue day 由 `gc` pin 住，merged 提案允许按 `QUEUE_RETENTION_DAYS` 清理并在删除前写 `gc:queue-pruned` 账本事件。`proposal show/list` 与 `knowledge` 据此显示 `evidenceStatus`（`complete` / `incomplete` / `pruned-by-retention` / `missing` / `unverifiable` / `not-applicable`）；observation 已消失时不再显示 L1 “observed evidence only”。`proposal show/list` 会重新 hydrate 完整 replay run 并重算 stale/taskChanged/contractChanged/candidateVerified/verdict；merged 的 `liveState`/`liveHash` 与 `afterHash` 不一致显示 `superseded`/unverified。run 文件缺失时不会静默退回 before-after，需要 `--force` 并在账本/提案记录 `forced`/`overrode`。旧提案没有快照时按当前 queue 重算并标注 legacy/unverifiable，不伪造历史。**产品决策（2026-12-31 更新）**：user-scope 提案是跨项目的，引用 user 库中在其他项目记录的观测按 user 证据解析（同库不因审查目录不同而变 `missing`）；project 提案引用其他项目或 user 库的观测仍按 `evidence-project-mismatch` 升级为 high。同一 store root 在 `$HOME` 下不会被重复读取，避免单条 observation 变成 `ambiguous`。
- **账本写入与事务恢复边界**：账本追加在 `.tx/ledger-append.lock` 内做链完整性校验，中段损坏、非法 JSON 或残行会 fail-closed（`ERR_LEDGER_TORN`/`ERR_LEDGER_CORRUPT`/`ERR_LEDGER_CHAIN`），不会继续污染账本；`doctor --recover-tx --write` 对 VALID committed/prepared 日志先执行前滚/回滚再清理，只有 CORRUPT/INVALID/UNKNOWN 或显式 `--abandon` 才归档放弃（可能残留半状态）。`doctor` 默认仍以 0 退出，Store↔Ledger 漂移通过 `defects.ledgerReconciliation`/`ledgerReconciliation` 报告；`doctor --strict` 会以非零退出。对账只报告不自动修复。
- **隔离归档不会自动清理**：`nebis doctor --repair-ledger --write` 将不可解析字节保存到 `.ledger-quarantine/`；修复在账本锁内先归档并 fsync、再截断，`.ledger-quarantine/repair-pending.json` 让被中断的修复在下次运行时补写 `ledger:tail-repaired`。`doctor` 与 `gc` 默认保留该目录，需在人工审计后自行决定是否删除。`ops restore --exact` 产生的 `.restore-quarantine/` 同样保留并已加入 Store `.gitignore`，不会被自动清理。
- **备份范围有限**：`nebis ops backup` 只镜像存储内普通文件，必须写入存储之外的目录；不备份 `.lock`、`.tx/active.json`、`publish/locks/`、临时文件、符号链接或特殊文件，也不提供加密、压缩、远端上传或定时备份。它不会覆盖已有备份目录（目标已存在时退出码 `3`）。
- **恢复不是清理工具**：`nebis ops restore` 先校验 `manifest.json` 与 SHA-256，默认预览、`--write` 确认；只写入备份清单中的文件，不删除或覆盖备份之外的目标新文件，也不触碰目标锁/临时文件。目标存在未完成事务日志时恢复会被拒绝，需先用 `nebis doctor --recover-tx --write` 处理。恢复是逐文件覆盖、不是跨文件事务，也没有跨文件回滚日志：中途失败会非零退出并报告，但可能留下部分恢复的 Store，恢复前应备份并在恢复后运行 `nebis doctor --json`。`restore` 会把 `ledger.jsonl` 回退到备份时点，无法靠本地链判断恢复前后是否被改写；如需检测历史重写/截断，请用恢复前保存在 Store 外的 Checkpoint 执行 `nebis ops ledger checkpoint verify`（输出中的 `ledgerCheckpointNote` 会提示这一点）。备份与恢复的完整边界与演练见[备份恢复与误操作保护规程](../guides/backup-restore.zh-CN.md)。
- **没有内置远端后端或云同步**：内核不含云端同步、中心化控制平面、账号/RBAC 服务或托管存储；`publish` / `pull` 需要外部可执行 provider 实现 `remote-provider/v1` 协议，内核本身不发起网络请求。团队共享依赖团队 Git 仓库与外部 CI。

## 4. Windows、容器、网络与模型边界

- **Windows CI 覆盖与本地边界**：目录联接（`junction`）、Shell（`cmd.exe /d /s /c`）、钩子命令引号（`CommandLineToArgvW`）与重定向检测（`isLink`）分支已实现，并在 GitHub Actions 的 `windows-e2e` 任务（`.github/workflows/test.yml`，`windows-latest`）中运行 `SPEC-29`~`SPEC-37` 控制面套件、`scripts/verify-runtime-backends.mjs --json` 以及 `User Home` / `My Project` 含空格路径的 init、pin、策略接线、隔离/解除隔离与卸载回环；Windows 路径/联接处理也由该 CI 任务覆盖。本项目未在真实 Windows 环境运行验证（本地实体机器），因此仍不据 CI 或 macOS 测试推断其他 Windows 配置或真实宿主行为。
- **控制面宿主接线、UI 与后端校验边界**：`nebis export --apply-host-policy` 默认仅预览，写入前保留 `.bak` 并按 `host-policy-state.json` 记录托管项，`--uninstall` 只移除 nebis 管理的条目、不覆盖未托管用户配置；它只修改本地宿主配置文件，宿主是否实际遵守策略与隔离仍由宿主决定，不宣称运行时权限符合性。`nebis ui` / `nebis-ui` 的「安全控制面 / Control Plane」视图与两步隔离/解除隔离桥接只读本地文件、经本机回环与一次性 `reviewToken` 确认写入，不替代宿主的运行时沙箱或常驻监控。`npm run verify:runtime-backends`（`node scripts/verify-runtime-backends.mjs`）默认只覆盖离线契约与模拟回环，`--real` 仅探测外部 `openshell`/`conduit` 二进制且缺失时如实标记 `skipped`，不代表已对真实外部后端完成验证；CI 接入步骤见 [5 分钟 CI 控制平面快速上手](../guides/ci-control-plane-quickstart.zh-CN.md)。
- **容器回放边界**：`nebis replay run` 是内核唯一执行命令的入口，运行前必须审查任务卡与脚本。未隔离的 `local` 回放需显式 `--allow-unsafe-local`；开启 `REPLAY_REQUIRE_ISOLATION` 后，解析为本地执行器的任务会被直接拒绝。Docker 回放断网运行、默认只读挂载项目目录，按需使用 `"snapshot"` 临时副本；快照每组样本从 Git 已跟踪文件重建，不复制未跟踪的自定义凭证文件，非 Git 目录需显式 `executor.snapshot.include`。真实 Docker daemon 集成测试需显式启用（CI 中 `NEBIS_TEST_DOCKER=1`），没有 Docker 的机器只运行静态/契约测试。
- **回放不证明真实收益**：回放要求 Evaluator Contract（`contract.assertions` + `nebis-evaluator-receipt/v1` 回执绑定 evaluator/输入摘要），检查 `candidateHash`、退出码、平衡随机顺序、工作区状态与尝试次数，并对 exit/binary 用单侧 Fisher、对 number/ratio 用 Welch t 与稳健统计/离群点诊断；未声明断言、没有有效回执、或候选样本声称成功却报告 required 断言失败的检查器会被拒绝；但一个声明了断言并持续输出一致有效回执的空转/自证 checker 仍可能通过。契约证明“有断言、有回执、输入绑定”，不证明断言本身测对了行为，也无法发现语义级信息泄漏，也不保证离线回放通过后在真实任务中一定带来改进。前后对比（L1 结构材料）与回放（L2 指定任务/脚本上的行为验证）都不等于 L3 效果证明；T2（`beforeAfter`）不是 L2、T3（replay）不是 L3。L3 需要记录的基线/对照评估；当前仓库没有记录在案的真实 L3 结果，mock 基准为 `mock-non-causal`，不构成 L3。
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
- **已准入团队技能视图与继承边界（POLICY-002/003/004/005/006/009）**：`recall`、`promptContext`、MCP `recall`、`nebis skills` 与 `trace` 只消费共享诊断 `admittedTeamSkills` 的 admitted 集合；被 deny、static block、mandatory denied 或 revoked 的团队技能不再列出或注入，active 豁免仍生效。这是安全修复，会改变旧版本依赖 `team.skills` 的可见集合。继承父级技能与其 `node.problems` 进入同一诊断与校验，`doctor --skills`、`remote team validate`、`export`/`export --pack` 对同一资产结论一致，页面检查使用合并后的有效策略。准入使用加载时的策略与内容快照，并在 `skill:admission.contentDigests` 记录已准入 `SKILL.md` 摘要；写链接/zip 前再次校验摘要，内容变化以 `team-content-changed` 拒绝。该检查只覆盖加载→写入之间的内容版本，不构成对运行时宿主副本或运行中 Agent 的撤销/防篡改。
- **user scope 已纳入团队准入（POLICY-010，REVOCATION-001）**：团队配置生效时，`export`/`export --pack`（含 `--scope user` 与默认 user-scope pack）以及 user-scope 自动导出/刷新都运行同一团队准入预检；同名 local/user/project 技能若命中团队 `deniedSkills` 或 `revoked`（含 tombstone/版本撤销）会被拒绝（`ERR_SKILL_ADMISSION`），且 `recall` 不再静默返回这些本地同名技能，旧版本“同名 user 技能绕过团队 deny/revoked 被导出/打包”的缺口已关闭。残余边界：与团队拒绝/撤销**不同名**的 user 技能仍按个人视图导出（团队策略不是个人知识白名单）；user scope 仍不主动拉取团队技能；准入只发生在导出/打包写入前，不拦截运行中 Agent 已加载的宿主副本。`packages/cli/test/policy-user-scope.mjs` 固定 user-scope 拒绝与无冲突时放行的行为。
- **撤销状态机与失效传播边界（SPEC-26，REVOCATION-001…016）**：撤销数据模型支持版本化 tombstone（`version`/`sha256`/`packageDigest`/`revokedAt`/`since`/`status`，manifest `revokedVersions`/`tombstones` 保留历史）；同名新版本发布后旧版本快照/pack 仍被 doctor 识别，旧版本不会被新版本“洗白”，而父级 name-level 撤销优先于子级显式 `published`；未 bump 的同名重发仍被 registry 阻止，显式 `--allow`/rollback 只解除当前版本且保留旧 tombstone。`export --write`/`export --pack --write` 在团队记录存在 revoked/denied 时以退出码 `3` 拒绝（清理仍继续）、ledger `skill:admission` 记 `ok:false`、`admissionResult.decision` 不再为 `admit`；自动导出/刷新拒绝并记录。Host 目录副本仅在生效 `host-manifest.json` 记录且摘要匹配时清理，不匹配副本只报 `host-copy-unmanaged` 不删除；清理失败写 `host:cleanup-failed`/`skill:cleanup-failed` ledger 事件并在 doctor 文本/JSON/`problems`/`defects.staleExports` 中显示（默认 `doctor` 仍退出 `0`，`--strict` 非 0）。快照使用安全目录名 `sha256-<hex>`（兼容读取旧 `sha256:<hex>`），撤销会写 `revoked.json` 与本地 tombstone，manifest 回退不能重新激活旧快照；`gc` 只清理无引用快照。自定义 `--out` pack 记录在 store 的 pack 位置表并由 doctor 扫描（缺失报 out-of-store 未监控）；`pack-manifest.json` 自包含 `revoked` 快照、`generatedAt`/`lastUpdated`、`manifestDigest`、`files[].packageDigest/zipSha256/level/kind`，离线复制只能明确“可能过期”，不保证实时撤销；`inspectPackManifestRevocations` 按 `teamId`/`level`/`packageDigest`/`version` 匹配避免本地同名/异团队误报。manifest `revokedAt`/`since` 为完整 ISO 时间，`publishedAt` 已暴露并纳入 release digest/签名（旧的无 `publishedAt` manifest 仍可验证），缺失撤销时间输出 `revocation-time-unknown`。团队源不可读或签名失败时使用本地缓存的撤销状态继续扫描 stale 链接并报 `team-source-unavailable`，不静默跳过。**运行中 Agent 边界**：撤销只保证下一次导出/加载/新会话不再加载已撤销技能，不能即时撤回已进入上下文的 `SKILL.md`、已复制到宿主的副本或已上传/安装的 pack；需要 reload/新会话/重新上传/人工隔离，`runtimeConformance` 保持 `unobserved`。

## 6. 文档、验证与发布边界

- **15 分钟首次闭环是维护者隔离演练**：[首次使用闭环指南](../guides/first-value.zh-CN.md) 与 `packages/cli/test/first-value.mjs` 证明文档命令在隔离 `HOME`/临时目录中可复现；`add` / `import` 手工入口记录为 `source: "human"`（或显式 `"agent"`），不是真实宿主 Hook 采集，也不会让 `doctor` 的宿主适配器变为 `live`。真实新用户 15 分钟人工试用与反馈尚未执行，留待试点阶段。
- **场景指南与概念负担的真实用户反馈尚未收集**：[问题场景与采用路径](./problem-scenarios.zh-CN.md) 与[首次使用闭环指南](../guides/first-value.zh-CN.md) 中的命令由维护者在隔离临时目录 + 独立 `HOME`/`USERPROFILE` 中复现；真实用户对命令可复制性、首次完成耗时、概念负担与“适用/不适用”准确性的试用反馈尚未收集（未验证），留待试点阶段。维护者隔离复现不等于真实用户验证、真实宿主 E2E 或 L3 效果证明。
- **离线召回质量是合成夹具指标**：[Recall 质量与离线回归记录](../testing/recall-quality.zh-CN.md) 与 `npm run eval:gate` 中的 R@1/R@3/MRR/nDCG/Precision/False-Recall 等数字来自固定合成语料与隔离行为测试，只说明这些固定样例上的检索行为，不是真实用户收益、真实宿主 E2E 或 L3 效果；`notWhen` 是保守的自然语言排除，重复提示只看头部候选的词面相似度，可能漏判或误报，提示不改变知识。
- **版本兼容矩阵只记录已验证组合**：核心绑定组 `@nebis/cli` 与 `@nebis/nebis` 必须同版本；外围包（`@nebis/skill`、`@nebis/dsh`、`@nebis/opencode`、`@nebis/registry`、`@nebis/provider-gbrain`）独立 SemVer。插件不声明对内核的 peer dependency（`@nebis/dsh` 仅声明可选的 `react >= 18` 宿主 peer dependency），也没有自动版本协商；外围包与 CLI 的任意跨版本组合未经逐一实测，技能包与 CLI 版本无绑定。详见[版本兼容矩阵](../testing/version-compatibility.zh-CN.md)。
- **发布流程未在本轮实跑**：npm Trusted Publisher / release 工作流配置由静态测试核对；本轮 P0 未触发真实 npm 发布，不能据此推断发布环境已完成端到端演练。
- **发布一致性门禁与历史异常（SPEC-27）**：`release.mjs` 在打包前直接校验 `package-lock.json`、7 包版本与 `@nebis/nebis` 对 `@nebis/cli` 的精确依赖；同版本但 tarball 摘要变化报 `version-reused-with-changed-content` 并要求升版；`npm publish` 带 `--ignore-scripts`；`verify` 产出并上传 `release-manifest.json`（tag/ref/gitSha/版本/integrity/gitHead/provenance/files/packageDigest）。`workflow_dispatch` 的 packages 输入经 `env` 校验后才进入命令，分支发布必须显式 `dry_run=false` + `allow_untagged_publish=true`；`release.yml` 使用按 ref 的 concurrency（`cancel-in-progress: false`）、`environment: release`、最小权限与显式 secret 映射；`NPM_TOKEN` 仅在显式 `allow_bootstrap_token=true` 时作为未发布新包的一次性兜底，默认 OIDC。历史 `v0.6.3` 无核心产物、`v0.6.4`/`v0.6.5` 的 npm gitHead 不在当前 main 且 tag 指向重写提交，不重写历史；修复依赖新版本发布与维护者外部配置的 tag ruleset / main protection / `release` 环境审批（本仓库代码不会自动修改 GitHub 设置）。`v*` 实际发布范围是核心 + 所有尚未发布的外围包（使用各自清单版本），历史已发布外围版本仅在 tarball 摘要一致时跳过；`@nebis/skill`/`@nebis/opencode` 在 v0.6.9 前需按门禁升版。legacy 无 `publishedAt` 的旧 manifest 仍按旧 digest 验证，因此旧格式下事后追加 `publishedAt` 不具新增签名保证；新 manifest 的 `publishedAt` 已纳入签名。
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
- **2026-12-30（SPEC-25）**：补充已准入团队技能视图（deny/static/mandatory denied/revoked 不再注入或列出、豁免仍生效）、继承父级技能与问题进入同一诊断/校验、页面检查使用合并有效策略，以及 `team-content-changed` 内容版本检查与 `skill:admission.contentDigests` 边界；**user scope 已纳入团队准入**（SPEC-26 REVOCATION-001 落地 preflight，SPEC-25 接入 export/pack 与测试），同名 user 技能不再绕过团队 deny/revoked，残余边界为不同名 user 技能、运行中 Agent 副本与撤销数据模型。
- **2026-12-30（SPEC-27/28）**：记录发布一致性门禁、release manifest、dispatch/tag/权限/token 策略、v* 实际范围与 v0.6.3/0.6.4/0.6.5/0.6.2 历史及外部 GitHub 保护操作边界；同步 preview/UI 的 `wouldRefuse`/`runMissing`/`evidenceStatus`/`superseded` 投影说明与旧 `publishedAt` 签名兼容边界。
- **2026-12-30（SPEC-26）**：实现版本化撤销 tombstone 与同 name 新版本语义、全 Export 入口（含 user scope）准入拒绝与 ledger/non-admit 结果、host 副本 `host-manifest`/`host-copy-unmanaged`、清理失败 ledger、pack manifest 自包含快照/时间戳/自摘要与自定义 `--out` 监控、快照安全目录名/撤销标记/GC、`revocationUpdatedAt`/`publishedAt` 签名与时间未知警告、team 源不可用缓存回退，以及运行中 Agent 仅下次加载/新会话生效的边界文档。
- **2027-01-01（RFC-0005 / SPEC-29~32）**：补充全生命周期离线控制面能力与边界：`runtimeConformance` 在没有通过 `nebis skills ingest` 导入外部运行遥测前保持 `unobserved`（缺失遥测永不视为通过）；外部扫描器 SARIF/advisory JSON 严格标 `advisory`，Markdown 引用发现标 `heuristic`；`@nebis/cli` 仍不运行自有的沙箱、代理或常驻守护进程，也不宣称技能安全或通用 prompt-injection 已检测；分级预设、Lockfile、策略编译与隔离闭环仅在本地文件与账本内生效。
- **2027-01-01（RFC-0005 / SPEC-34~37）**：同步 Tier 1 宿主策略受控接线、Tier 2 后端回环校验器、`nebis ui` / `nebis-ui` 控制面面板与两步隔离桥接，以及 Windows CI 矩阵与跨平台路径/联接加固；明确 `verify-runtime-backends.mjs` 默认仅离线契约与模拟回环、`--real` 探测外部二进制缺失标 `skipped`，`windows-e2e` 在 GitHub Actions `windows-latest` 上覆盖 `SPEC-29`~`SPEC-37` 与含空格路径/联接回环，但未在本地实体 Windows 机器运行验证。
- **2027-01-02（SPEC-45）**：适用版本升至 `0.7.0-beta.1`；新增“多宿主能力矩阵与降级标准”统一对照表，覆盖 7 个宿主的 Hook、执行前拦截、执行后采集、上下文注入、实时撤销、任务隔离、策略编译目标与 PreToolUse 守卫能力，并逐项列出来源单一的降级回退与用户操作；由 `packages/cli/test/spec-45-host-capability-matrix-and-degradation.mjs` 守卫与 `adapters-catalog.ts` 一致。
- **2027-01-02（SPEC-52）**：补充[产品场景验证标准](./scenario-validation.md)、[运行时证据与控制](../testing/runtime-conformance.md)、[团队从零接入指南](../guides/team-onboarding.md)与[故障排查与恢复总手册](../operations/troubleshooting.md)交叉链接；同步六维健康观测（`nebis-health/v1`）与五步主流程口径，既有未验证/启发式/未观测与不宣称边界保持不变。
- **2027-01-02（v0.7.0 正式版）**：从 `0.7.0-beta.1` 转正至稳定版 `0.7.0`（核心 `@nebis/cli` / `@nebis/nebis` `0.7.0`；外围稳定版 `@nebis/skill` `0.6.9`、`@nebis/dsh` `0.6.7`、`@nebis/opencode` `0.6.5`、`@nebis/registry` `0.6.7`、`@nebis/provider-gbrain` `0.6.7`）；能力边界与未验证/启发式/未观测等不宣称口径保持不变。
