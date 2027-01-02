# nebis 错误恢复矩阵与运营手册

| 字段 | 内容 |
| --- | --- |
| **适用版本** | CLI 0.6.x（离线内核，零网络、零模型调用、无常驻进程） |
| **受众** | 维护者、试点负责人、日常运营者 |
| **相关入口** | `nebis doctor --json`、`nebis doctor --locale zh`、[首次使用闭环指南](./first-value.zh-CN.md)、[故障排查与恢复总手册](../operations/troubleshooting.md)、[故障诊断计划](../plan-2026-12-26-product-capability-remediation.zh-CN.md) |

> **怎么用**：`nebis doctor --json` 的每个 `diagnosis` 与 `diagnostics[]` 条目都带有 `guide` 字段，指向本手册对应小节（例如 `docs/guides/recovery.zh-CN.md#transaction-pending`）；终端输出也会打印 `guide:` / `手册：` 行。本手册只提供人工可执行的恢复步骤，`doctor` 永远不会自动执行修复命令。

## 快速索引

| 症状 / 场景 | Doctor 诊断码或 `defects` 键 | 本手册条目 |
| --- | --- | --- |
| 安装失败、`nebis` 不在 PATH | `not-on-path`、`kernelNotOnPath`、`plugin-not-installed` | [安装失败或不在 PATH](#install-failed) |
| 已配置但无记录、等待首次写入 | `configured-never-triggered`、`configured-mcp-awaiting-use` | [Hook 未触发或等待首次使用](#hook-not-triggered) |
| 存在宿主配置但没有 nebis 标记 | `present-but-unconfigured` | [宿主存在但未接入](#present-but-unconfigured) |
| MCP 配置 JSON 或命令路径无效 | `mcp-config-invalid`、`mcpConfigInvalid` | [MCP 配置无效](#mcp-config-invalid) |
| 导出返回退出码 3 | `ERR_SKILL_ADMISSION`、`teamKnowledge`、`danglingTeamLinks` | [导出退出码 3](#export-exit-3) |
| 写入被事务日志阻断 | `pending-transaction`、`ERR_TX_PENDING`、`ERR_TX_CORRUPT` | [事务未完成或损坏](#transaction-pending) |
| 账本末行不完整 | `ledger-torn`、`ERR_LEDGER_TORN`、`incompleteLedgers` | [账本残行](#ledger-torn) |
| 账本哈希链校验失败 | `ledger-chain-mismatch`、`ERR_LEDGER_CHAIN`、`ledgerIntegrity` | [账本哈希链失败](#ledger-chain) |
| Store 与账本不一致 | `ledger-reconciliation`、`ERR_LEDGER_RECONCILIATION`、`ledgerReconciliation` | [Store 与账本对账漂移](#ledger-reconciliation) |
| 外部 Checkpoint / 整链重写 / 历史截断 | `checkpoint-*`、`ERR_CHECKPOINT_*` | [外部 Checkpoint 与恢复边界](#ledger-checkpoint) |
| 记忆文件损坏或合并冲突 | `unreadableMemory`、`mergeConflicts`、`ERR_MEMORY_TORN` | [记忆损坏或冲突](#memory-corrupted) |
| 权限不足、锁超时、Hook 丢失记录 | `permission denied`、`lock timeout`、`droppedTurns` | [权限与锁超时](#permission-lock) |
| 技能不可用或被跳过 | `unusableSkills` | [技能不可用](#unusable-skill) |

通用建议：

1. 修改或移动 `.nebis/`、`~/.nebis/` 文件前先做可校验备份：`nebis ops backup <存储外目录>` 预览，再加 `--write` 创建；详见[备份、恢复与误操作保护规程](./backup-restore.zh-CN.md)。紧急情况下也可粗略 `cp -R .nebis .nebis.bak-$(date +%Y%m%d-%H%M%S)`，但该手工副本不包含完整性清单。
2. 优先预览再写入：`doctor --repair-ledger`、`doctor --recover-tx`、`export`、`adapters --apply` 不加 `--write` 都是预览。
3. 所有恢复完成后重新运行 `nebis doctor --json`；不要只看一次退出码就认为修复完成。

退出码约定：`0` 成功、`1` 运行失败、`2` 参数错误、`3` 规则拒绝、`4` 重复或已终结提案、`5` 部分目标失败。

<a id="doctor-diagnostics"></a>
## 诊断输出怎么读

- `doctor --json` 旧字段保持兼容：`kernel`、`adapters`、`defects`、`problems`、`budget`、`reflectionDue`、`team`。
- 新增结构化字段：每个 adapter 行和对象型 defect 条目带 `diagnosis`，顶层 `diagnostics[]` 汇总所有条目。每条包含 `code`、`severity`、`source`、`target`、`reason`、`impact`、`remediation`、`nextCommand`、`expectedExitCode`、`guide`。
- `nextCommand` 为 `null` 表示需要人工修复（例如无效 JSON、未识别的 MCP 条目、账本链失败），不要尝试自动覆盖。
- 终端文本与 `--json` 输出同样的英文诊断；`nebis doctor --locale zh` 输出对应中文。

<a id="install-failed"></a>
## 1. 安装失败或 `nebis` 不在 PATH

| 项 | 内容 |
| --- | --- |
| **症状** | `npm i -g @nebis/cli` 失败；`nebis --version` 提示找不到命令；`doctor` 显示 `binary on PATH: NOT FOUND` 或 `kernel.diagnosis.code = "not-on-path"`；钩子静默不触发。 |
| **原因** | Node.js 低于 20、npm 全局目录不在 PATH、离线/代理环境无法访问包缓存，或者用 `npx @nebis/nebis` 时没有为钩子显式传 `--command`。 |
| **影响** | 宿主钩子调用 `nebis` 失败且不会写记录，采集、复盘与提案证据一直为空。 |
| **恢复步骤** | 1. 确认 `node --version` 为 20 及以上。<br>2. 全局安装：`npm i -g @nebis/cli`；确认 `npm prefix -g` 的 `bin` 目录在 PATH 中。<br>3. 如果只能使用 `npx`：不要直接写默认钩子命令，改用具名 `--command`：`npx @nebis/nebis adapters --apply --tool claude-code --scope project --command "npx -y @nebis/cli hook --tool claude-code" --write`。<br>4. 仓库维护者可在隔离环境验证打包与安装：`npm run verify:install`。 |
| **验证命令** | `nebis --version`（预期退出码 `0`）、`nebis doctor --json`（`kernel.onPath` 非空且 `kernel.diagnosis.code = "kernel-on-path"`）、新开一个 shell 再执行一次 `nebis doctor --json`。 |

<a id="hook-not-triggered"></a>
## 2. Hook 未触发或等待首次使用

| 项 | 内容 |
| --- | --- |
| **症状** | `doctor` 中 adapter 的 `verdict` 为 `configured-never-triggered`（诊断码同名）或 `configured-mcp-awaiting-use`；`lastSeen` 为空；`status --json` 的 `channels.capture` 没有新增。 |
| **原因** | 宿主尚未授信钩子（如 Codex 需在交互界面运行 `/hooks`）、钩子命令路径已移动、`PATH` 与安装位置不一致、宿主只支持只读 MCP recall 而尚未调用 `capture(write: true)`，或记录只在保留窗口之外（`QUEUE_RETENTION_DAYS` 默认 90 天）。 |
| **影响** | 该宿主的真实会话不会进入队列；复盘批次不会打开，提案缺少证据。手工 `nebis record` 只能证明手工会话，不能证明宿主钩子已生效。 |
| **恢复步骤** | 1. 先看 `doctor --json` 的 `diagnostics[]` 中 `configured-never-triggered` 的 `reason` 与 `guide`。<br>2. Claude Code / Codex / ZCode 预览并重写钩子：`nebis setup --tool <id> --scope project`，确认后加 `--write`；Codex 另需在宿主内运行 `/hooks` 授信，ZCode 需在设置中确认工作区钩子信任。<br>3. 其他宿主使用 `nebis adapters --apply --tool <id> --scope project --write`。<br>4. 完成一次真实会话后重新运行 `doctor`；MCP 宿主（如 WorkBuddy）需在任务中调用 `capture(write: true)`。 |
| **验证命令** | `nebis doctor --json`：对应 adapter 的 `verdict` 变为 `live`、`recorded > 0`、`lastSeen` 更新；`nebis status --json` 的对应作用域 `channels.capture` 增长。 |

<a id="present-but-unconfigured"></a>
## 3. 宿主存在但未接入

| 项 | 内容 |
| --- | --- |
| **症状** | adapter 的 `verdict` / `diagnosis.code` 为 `present-but-unconfigured`：检测到宿主配置或目录存在，但没有 nebis 钩子/MCP 条目。 |
| **原因** | 宿主已安装并生成过配置（如 `.claude/settings.json`、`~/.codex/config.toml`），但尚未运行 `setup` 或 `adapters --apply`，或配置写在另一个作用域。 |
| **影响** | nebis 不会采集该宿主的会话，`export` 也不会向该宿主写入链接。 |
| **恢复步骤** | 1. 预览：`nebis adapters --apply --tool <id> --scope project`（个人配置把 `--scope project` 换成 `--scope user`）。<br>2. 确认预览无误后加 `--write` 落盘：`nebis adapters --apply --tool <id> --scope project --write`。<br>3. 若该宿主需要用户授信（Codex `/hooks`、ZCode 工作区信任），按宿主提示完成。 |
| **验证命令** | `nebis doctor --json`：对应 adapter 不再为 `present-but-unconfigured`（通常变为 `configured-never-triggered`）；对应钩子文件存在且包含 nebis 条目。 |

<a id="mcp-config-invalid"></a>
## 4. MCP 配置无效

| 项 | 内容 |
| --- | --- |
| **症状** | adapter `verdict = "mcp-config-invalid"`，`defects.mcpConfigInvalid[]` 非空（诊断码 `mcp-config-invalid`）；文本出现 `invalid MCP server configuration` / `MCP 配置无效`。 |
| **原因** | 宿主 MCP JSON 语法错误（如 `{broken`）、`mcpServers.nebis` 不是对象/缺少 `command`、`args` 不是字符串数组、绝对命令路径不存在，或已有条目不是可识别的 nebis MCP 条目。 |
| **影响** | 宿主无法启动 nebis MCP 服务，`recall`、`capture`、`list_assets` 都不可用。 |
| **恢复步骤** | 1. 无效 JSON 或未识别条目：内核永不覆盖非受管内容，先按反馈手动修复 JSON 结构，或删除无法识别的 `mcpServers.nebis` 后重新接入。<br>2. 可识别的 nebis 条目且命令路径失效（`command does not exist`）：重新写入受管条目：`nebis adapters --apply --tool workbuddy --scope user --write`（项目作用域用 `--scope project`）；写入前会保留 `.nebis-<ts>.bak` 备份。<br>3. 无法自动修复时 `diagnosis.nextCommand` 为 `null`，只按 `remediation` 手动处理。 |
| **验证命令** | `nebis doctor --json`：`defects.mcpConfigInvalid` 为空，adapter `verdict` 变为 `configured-mcp-awaiting-use`（已有真实捕获记录时为 `live`）；`nebis mcp --examples --host workbuddy` 可打印有效配置片段。 |

<a id="export-exit-3"></a>
## 5. 导出退出码 3（团队源准入拒绝）

| 项 | 内容 |
| --- | --- |
| **症状** | `nebis export --write`、`export --pack --write` 或自动导出钩子返回退出码 `3`，`--json` 含 `errorCode: "ERR_SKILL_ADMISSION"`，消息以 `team skill admission refused` 开头；账本出现 `skill:admission` 事件。 |
| **原因** | `NEBIS_TEAM_DIR` 指向的团队仓库不满足策略准入：整包摘要/签名不匹配、公钥不受信、技能被撤销或不在白名单、启发式静态发现被策略阻断、技能结构无效等。 |
| **影响** | 不合规技能不会写入宿主可见目录，既有不合规链接会被清理并记录审计事件；`--force` 不能绕过准入门禁。 |
| **恢复步骤** | 1. 查看原因：`nebis doctor --skills --json` 或 `nebis remote team validate --dir "$NEBIS_TEAM_DIR" --json`（校验失败通常退出码为 `1`，并列出每个技能的 reasons）。<br>2. 在团队仓库修复问题：重新计算并签署发布摘要/整包摘要、改用受信公钥、把技能加入策略白名单或移出黑名单、修正技能 frontmatter，或删除不合规技能。<br>3. 再次验证团队仓库，然后重新导出。不要手工绕过准入或编辑宿主目录冒充导出结果。 |
| **验证命令** | `nebis remote team validate --dir "$NEBIS_TEAM_DIR" --json`（`ok: true`，退出码 `0`）；`nebis export --scope project --tool agents --write --json` 退出码 `0`；`nebis doctor --skills --json` 无拒绝项。 |

<a id="transaction-pending"></a>
## 6. 事务未完成或损坏

| 项 | 内容 |
| --- | --- |
| **症状** | 写入命令（`proposal accept`、`gc`、`export --write` 等）被拒绝；`doctor --json` 的 `defects.pendingTransactions[]` 非空，`errorCode` 为 `ERR_TX_PENDING`（`prepared`/`committed`）或 `ERR_TX_CORRUPT`；诊断码 `pending-transaction`。 |
| **原因** | 上一位写入者在多文件提案合入过程中崩溃（SIGKILL/断电），留下 `.nebis/.tx/active.json` 或 `~/.nebis/.tx/active.json`；或日志 JSON 损坏。 |
| **影响** | 该作用域所有需要存储锁的写入被阻断，避免半写入状态继续扩大；读取和 `doctor` 仍可用。 |
| **恢复步骤** | 1. 预览：`nebis doctor --recover-tx --json`（只报告待处理状态与 `would-roll-forward` / `would-roll-back`，不改文件）。<br>2. **VALID committed**：重试 `nebis proposal accept`，或执行 `nebis doctor --recover-tx --write --json`；doctor 会先按与 accept 相同的 handler 前滚（补 `skill:write`/`proposal:merged`、补写丢失的 memory 行），成功后清日志。VALID prepared：doctor 会先回滚未提交写入（skill 恢复旧正文/删除新增；prepared memory accept 会删除未提交行或恢复被 supersede/retire 的行，并写 `tx:rollback`）再清日志；prepared memory 也可直接重试 `nebis proposal accept` 完成提交。<br>3. 恢复失败（例如账本仍是残行/只读）：doctor 以非零退出并**保留日志**，先按第 7/8 节修复账本再重试。<br>4. CORRUPT/INVALID/UNKNOWN 或显式 `--abandon`：原始日志与诊断信息归档到 `<store>/.tx/quarantine/`，记录 `tx:quarantined` 并解除写入阻塞；这会**放弃恢复，store 可能残留半状态**，输出同时给出 `reconciliation` 供后续核对。 |
| **验证命令** | `nebis doctor --recover-tx --write --json` 退出码 `0`；随后 `nebis doctor --json` 的 `defects.pendingTransactions` 为空且 `ledgerReconciliation` 无漂移；重试之前失败的写入命令应恢复。 |

<a id="ledger-torn"></a>
## 7. 账本残行（`ERR_LEDGER_TORN`）

| 项 | 内容 |
| --- | --- |
| **症状** | 写入命令失败并返回 `errorCode: "ERR_LEDGER_TORN"`；`doctor --json` 的 `defects.incompleteLedgers[]` 非空；诊断码 `ledger-torn`；文本提示 `ledger.jsonl` 末行不完整。 |
| **原因** | 追加写 `ledger.jsonl` 时进程被中断，末行缺少换行或不是完整 JSON。直接继续追加会把两条记录拼成一条损坏行。 |
| **影响** | 所有需要追加账本的写入被 fail-closed 阻断；读取仍尽可能工作。 |
| **恢复步骤** | 1. 预览：`nebis doctor --repair-ledger --json`，确认是 `would-terminate`（完整 JSON 仅缺换行）、`would-quarantine`（不可解析残行）还是 `would-finalize-repair`（上次截断后未及写审计行）。<br>2. 执行：`nebis doctor --repair-ledger --write --json`。整个“检查 → 归档并 fsync → 截断/补换行 → 追加 `ledger:tail-repaired`”在 `.tx/ledger-append.lock` 内完成；归档字节先落盘并 fsync，再截断账本。不可解析尾行会逐字节保存到 `<store>/.ledger-quarantine/ledger-tail-*.jsonl`。<br>3. 若进程在截断后、写审计行前被杀，`.ledger-quarantine/repair-pending.json` 会保留；下一次 `doctor --repair-ledger --write` 发现 `COMPLETE` 尾行 + 待处理标记时会补写 `ledger:tail-repaired` 并清除标记（不会重复归档或重复审计）。<br>4. 隔离归档默认保留，`doctor` 与 `gc` 不会自动清理；仅在完成审计审阅后手动删除。 |
| **验证命令** | `nebis doctor --repair-ledger --write --json` 退出码 `0`；`nebis doctor --json` 的 `defects.incompleteLedgers` 为空；原失败写入重试成功；确认 `.ledger-quarantine/` 中归档字节仍保留且没有 `repair-pending.json`。 |

<a id="ledger-chain"></a>
## 8. 账本哈希链失败（`ERR_LEDGER_CHAIN`）

| 项 | 内容 |
| --- | --- |
| **症状** | `doctor --json` 的 `defects.ledgerIntegrity[]` 非空，`errorCode: "ERR_LEDGER_CHAIN"`；诊断码 `ledger-chain-mismatch`；`nebis report --skill-admissions` 以退出码 `3` fail-closed。 |
| **原因** | `ledger.jsonl` 中存在被修改、删除、重排或拼接的链式记录（`seq`、`prevHash`、`hash` 不连续），或旧账本锚点之后出现断层。 |
| **影响** | 审计轨迹无法证明完整，准入报告与依赖账本的校验拒绝继续；追加写入会 fail-closed 并返回 `ERR_LEDGER_CHAIN`（不会在损坏链上继续增长），该状态不能靠继续追加新记录“修好”。 |
| **恢复步骤** | 1. **没有自动修复命令**（`diagnosis.nextCommand` 为 `null`）。保持现场不变，先复制备份用于审计。<br>2. 逐条核对 `defects.ledgerIntegrity[].issues` 中的行号与原因，排查手工编辑、同步冲突、磁盘损坏或非法脚本写入。<br>3. 只有确认存在可信的合法备份时，才在隔离目录中恢复并重新运行 `doctor`；否则保留现场用于审计，不要追加或截断账本骗过校验。恢复后确认 `ledger.jsonl` 的 `hash/prevHash/seq` 连续，再重试被拒绝的写入。 |
| **验证命令** | 调查或恢复后 `nebis doctor --json` 的 `defects.ledgerIntegrity` 为空；`nebis report --skill-admissions --json` 退出码 `0`；账本链可连续校验。 |

<a id="ledger-reconciliation"></a>
## 8a. Store 与账本对账漂移（`ERR_LEDGER_RECONCILIATION`）

| 项 | 内容 |
| --- | --- |
| **症状** | `doctor --json` 的 `ledgerReconciliation.<scope>.ok = false`、`defects.ledgerReconciliation[]` 非空，诊断码 `ledger-reconciliation`；`doctor --strict` 退出码非零；`problems` 汇总出现 `ledger reconciliation mismatch`。 |
| **原因** | `ledger.jsonl` 与 Store 状态不一致：merged/rolled_back/rejected/pending 提案缺少对应 `proposal:*` 事件、`memory:retire`/`memory:rollback` 与记忆行状态不符、live 技能缺少 `skill:write`、`skill:removed` 后技能仍存在，或账本存在没有 Store 依据的 `proposal:rejected`/`proposal:rolled_back`/`skill:write` 孤儿事件。常见于手工编辑文件、绕过内核的写入或旧版本在账本失败时留下的半状态。 |
| **影响** | 审计轨迹无法解释 Store 当前状态；默认 `doctor` 仍以 0 退出以兼容既有脚本，但 `--strict` 会以 `3` 退出；内核**不会自动改写账本或 Store**。 |
| **恢复步骤** | 1. 查看 `ledgerReconciliation.<scope>.mismatches[]` 的 `code`/`id`/`detail` 与 `defects.ledgerReconciliation[].diagnosis`。<br>2. 按 code 核对：`missing-merged-event`/`missing-rejected-event`/`missing-rollback-event` 先确认对应提案文件与操作是否真实发生；`missing-proposal-event` 检查 pending 提案是否有 `proposal` 事件；`missing-memory-retire-event`/`missing-memory-rollback-event` 核对记忆行与账本；`unrecorded-skill`/`skill-removed-but-live`/`orphan-skill-write` 核对 `skills/` 与 `skill:write`/`skill:removed` 顺序。<br>3. 若来自被中断的 `proposal accept/reject/rollback`，先按第 6 节恢复事务日志；其余漂移需人工修复 Store 或账本，并在修复后重新运行 `doctor --json`（`--strict`）确认 `ok: true`。 |
| **验证命令** | `nebis doctor --json` 的 `ledgerReconciliation.<scope>.ok = true` 且 `mismatches = []`；`nebis doctor --strict --json` 退出码 `0`；`nebis report --skill-admissions --json` 通过。 |

<a id="ledger-checkpoint"></a>
## 8b. 外部 Checkpoint、整链重写与恢复边界

| 项 | 内容 |
| --- | --- |
| **症状** | `nebis ops ledger checkpoint verify` 的 `reason` 为 `checkpoint-chain-diverged`、`checkpoint-ledger-truncated`、`checkpoint-legacy-unverifiable`、`checkpoint-public-keys-required`、`checkpoint-scope-mismatch` 或 `checkpoint-signature-invalid`，`--json` 的稳定 `errorCode` 分别为 `ERR_CHECKPOINT_CHAIN_DIVERGED`、`ERR_CHECKPOINT_LEDGER_TRUNCATED`、`ERR_CHECKPOINT_LEGACY_UNVERIFIABLE`、`ERR_CHECKPOINT_PUBLIC_KEYS_REQUIRED`、`ERR_CHECKPOINT_SCOPE_MISMATCH`、`ERR_CHECKPOINT_SIGNATURE_INVALID`（`--out` 落在任一 Store 内为 `ERR_CHECKPOINT_OUT_INSIDE_STORE`，legacy 创建失败为 `ERR_CHECKPOINT_LEGACY_UNVERIFIABLE`）；`ops restore` 把账本回退到备份时点。 |
| **原因** | 本地哈希链只是本地防篡改证据，拥有完整写权限的操作者可以整链重写或截断；legacy（未链式）账本没有可锚定的前缀；未提供受信公钥时无法验证签名；`ops restore` 会用备份中的 `ledger.jsonl` 覆盖当前账本。 |
| **影响** | 未用外部 Checkpoint 时，整链重写/历史截断只能靠本地链之外的证据发现；`restore` 之后账本历史会回退，不能只靠本地链判断恢复前后是否被改写。 |
| **恢复步骤** | 1. 生成并签名 Checkpoint（放在任一 Store 之外）：`nebis ops ledger checkpoint create --scope project --key-id <id> --out <store 外路径>`，`nebis ops ledger checkpoint sign --in <cp> --private-key <pem> --key-id <id> --out <store 外路径>`；私钥只读取，不写入 Store；`--out` 位于 project/user/builtin 任一 Store 内会以 `ERR_CHECKPOINT_OUT_INSIDE_STORE` 拒绝。<br>2. 验证（默认要求公钥）：`nebis ops ledger checkpoint verify --checkpoint <cp> --public-key <pem> --key-id <id> --scope project`；legacy 账本无法创建 Checkpoint（`ERR_CHECKPOINT_LEGACY_UNVERIFIABLE`），需先完成任意一次链式写入锚定旧前缀。<br>3. 整链重写/截断：保留现场与外部 Checkpoint，按第 8 节核对；不要通过继续追加或 `ops restore` 掩盖。<br>4. `ops restore` 后如要确认历史是否被改写/截断，使用恢复前保存在 Store 外的 Checkpoint 校验；`--exact` 产生的 `.restore-quarantine/` 由 `restore --write` 自动补进 Store `.gitignore`（旧 Store 也会补齐）并保留供审计，需手动清理。 |
| **验证命令** | `nebis ops ledger checkpoint verify ... --json` 返回 `ok: true`、`signatureVerified: true`；篡改账本/截断到 Checkpoint seq 以下/更换 scope/去掉公钥时均非零退出并给出稳定 `reason`；`ops restore --write` 输出包含 `ledgerCheckpointNote`。 |

**持久性与恢复边界**：`writeSkill`/`versions` 快照、`memory.jsonl` 追加与改写、`proposal` 移动与事务日志均使用 fsync（文件与尽量目录 fsync），降低断电后“日志 committed 而制品未落盘”的概率；`rollForward` 会在 committed 事务缺少 memory 行或 skill 正文时按提案重新写入。`ops restore` 是逐文件覆盖、不是跨文件事务：中途失败不会静默成功（非零退出并报告），但可能留下部分恢复的 Store；恢复前请备份并按[备份恢复规程](./backup-restore.zh-CN.md)校验，恢复后运行 `nebis doctor --json` 与外部 Checkpoint 校验。本地哈希链仍不等于远程公证，外部 Checkpoint 的保存与公钥信任由调用方/维护者负责。

<a id="memory-corrupted"></a>
## 9. 记忆文件损坏或合并冲突

| 项 | 内容 |
| --- | --- |
| **症状** | `doctor --json` 的 `defects.unreadableMemory[]` 或 `defects.mergeConflicts[]` 非空；写入报 `ERR_MEMORY_TORN`（`incomplete memory.jsonl final line`）；`status`/`doctor` 的统计不完整，冲突技能不会导出。 |
| **原因** | `memory.jsonl` 被中断写入留下无换行残行、手工编辑产生非法 JSON、Git 合并留下冲突标记，或复制了被截断的文件。 |
| **影响** | 解析器只统计可解析行，导出的记忆不完整；存在残行时后续记忆写入会被拒绝；含冲突的技能不会被导出。 |
| **恢复步骤** | 1. 先备份：`cp .nebis/memory.jsonl .nebis/memory.jsonl.bak`。<br>2. 先预览读取：`nebis doctor --json` 与 `nebis status --json`。如果只是末行完整 JSON 缺换行，补一个换行；如果是不可解析的残行，把残行原样另存到审计备份后再从 `memory.jsonl` 移除（保留前面所有有效行和结尾换行）；内核不会自动截断记忆。<br>3. 若为合并冲突，手动编辑文件消除 `<<<<<<<` / `=======` / `>>>>>>>`，保留正确版本后重新运行命令。 |
| **验证命令** | `nebis doctor --json` 的 `defects.unreadableMemory` 与 `defects.mergeConflicts` 为空；`nebis status --json` 的记忆条数恢复；`nebis export --write` 成功且不跳过冲突技能。 |

<a id="permission-lock"></a>
## 10. 权限与锁超时

| 项 | 内容 |
| --- | --- |
| **症状** | 命令报 `EACCES`/`permission denied` 或 `lock timeout after 2000ms`；`doctor --json` 出现 `defects.droppedTurns`（诊断码 `droppedTurns`）；`status --json` 的 `channels.capture.dropped > 0`，文本出现 `DROPPED:`。 |
| **原因** | 存储目录或文件属主/权限不足、只读文件系统、磁盘已满；另一个写入者仍持有 `.nebis/.lock`；进程被强杀留下过期锁；Hook 为不阻塞宿主而采用 `timeoutMs: 0`，拿不到锁时直接跳过并写 `hook:dropped`。 |
| **影响** | 前台命令失败退出码 `1`；Hook 本轮记录被丢弃但不阻塞宿主，若持续丢回合会导致批次缺证据。 |
| **恢复步骤** | 1. 检查路径与权限：`ls -ld .nebis .nebis/.lock`（用户作用域为 `~/.nebis`），确认当前用户可读写；确认磁盘空间 `df -h`。<br>2. 确认是否有其他 nebis 写入正在运行；等待其结束再重试。<br>3. 过期锁（属主进程已退出或超过 stale 阈值）在下一次命令获取锁时会自动回收，并在账本写入 `lock:stale-recovered`；不要在属主进程仍存活时手工删除 `.lock`。<br>4. 修复权限/释放锁后完成一次新的真实会话或写入。 |
| **验证命令** | 重新执行之前失败的命令退出码 `0`；`nebis status --json` 的 `channels.capture.dropped` 不再增长且最新一次记录时间晚于 drop；`nebis doctor --json` 的 `defects.droppedTurns` 会保留最近 7 天历史记录，但新的写入成功且 `dropped` 计数停止增加即说明恢复。 |

<a id="unusable-skill"></a>
## 11. 技能不可用

| 项 | 内容 |
| --- | --- |
| **症状** | `doctor --json` 的 `defects.unusableSkills[]` 非空（诊断码 `unusableSkills`）；技能未导出，或被 `export`/`proposal accept` 拒绝。 |
| **原因** | 缺少 `SKILL.md`、文件不是有效 UTF-8、超过 256 KiB、frontmatter 缺失/错误，或文件中残留合并冲突标记。 |
| **影响** | 宿主无法加载该技能，相关记忆/技能不会出现在召回与导出结果中。 |
| **恢复步骤** | 1. 按 `defects.unusableSkills[].problem`（`no-skill-md`、`not-utf8`、`oversized`、`bad-frontmatter`）修复文件或删除损坏目录。<br>2. 有历史版本时用 `nebis versions <skill> --show <hash>` 查看，`nebis versions <skill> --restore <hash>` 恢复。<br>3. 冲突文件先按[记忆损坏或冲突](#memory-corrupted)手工解决冲突标记。 |
| **验证命令** | `nebis doctor --json` 的 `defects.unusableSkills` 为空；`nebis export --write` 不再跳过该技能。 |

## 维护者回归测试

> **与《故障排查与恢复总手册》的关系**：[`docs/operations/troubleshooting.md`](../operations/troubleshooting.md) 按症状汇总常见问题与日常操作入口；`nebis doctor --json` 的每条 `guide` 仍固定指向本手册对应锚点（`docs/guides/recovery.zh-CN.md#<anchor>`），不改变 `packages/cli/src/doctor-diagnosis.ts` 的 `RECOVERY_GUIDE` 路径。两篇文档需保持互链与口径一致。

本手册覆盖的关键路径在隔离临时目录与独立 `HOME` 下自动回归：

- `node packages/cli/test/doctor-diagnosis.mjs`：诊断字段、双语文本与可执行修复命令/退出码。
- `node packages/cli/test/recovery-matrix.mjs`：逐场景验证本手册的诊断链接、锚点、恢复步骤与验证命令。

更新任何本手册条目时，请同步检查 `packages/cli/src/doctor-diagnosis.ts` 中的 `guide` 映射与上述测试。
