# 跨 Agent 知识复用真实宿主验证记录（P1-04）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | CROSS-AGENT-REUSE-VALIDATION |
| **状态** | Active（2026-12-28 建立，对应 P1-04） |
| **适用范围** | 首批正式承诺宿主 Claude Code / Codex CLI / opencode 之间的同一知识迁移、导出、召回、不回退验证与边界记录 |
| **真实宿主版本** | Claude Code `2.1.358` · Codex CLI `0.179.0` · opencode `2.6.4` |
| **可复现脚本** | `scripts/verify-cross-agent-reuse.mjs`（真实宿主、可选、需要宿主二进制 + 本地回环模型桩） |
| **夹具回归测试** | `packages/cli/test/cross-agent-reuse.mjs`（接入 `npm test`；离线夹具，不是真实宿主 E2E） |
| **相关文档** | [产品验证与真实宿主 E2E](./product-validation.zh-CN.md) · [版本兼容矩阵](./version-compatibility.zh-CN.md) · [已知局限与能力边界](../product/known-limitations.zh-CN.md) · [P1 能力补齐计划](../plan-2026-12-26-product-capability-remediation.zh-CN.md) |

> **一句话口径**：2026-12-28 在隔离临时目录与本地回环模型桩下，用真实 Claude Code `2.1.358`、Codex CLI `0.179.0`、opencode `2.6.4` 验证同一本地 store 规则迁移并导出到三个宿主项目后，三个宿主项目渲染的 `nebis-memory` 字节一致、`nebis recall --json` 返回同一 `knowledgeId`/版本、过期诱饵不导出不召回、其他项目规则不泄漏；Claude Code 与 Codex CLI 的 `UserPromptSubmit` 自动召回把规则签名送进模型请求，opencode `2.x` 按已知能力边界仅记录轮次，不宣称自动召回注入，改用宿主项目内手动 `nebis recall` 验证同一知识返回。

---

## 1. 验证剧本与隔离方式

脚本 `scripts/verify-cross-agent-reuse.mjs` 使用一次性临时根目录，不写入个人存储：

1. **建立唯一源 store**（隔离临时项目）：
   - `nebis init --scope project --json`；
   - `nebis add "<rule>" --when "neon deployment" --tags deploy,neon --aliases canary,"neon deployment",checklist --draft --json` + `nebis proposal accept <id> --json`（提案 `p-20261228-001`），规则正文含唯一召回签名 `NEBIS_XAGENT_REUSE_SIGNATURE_20261228`；
   - 再加入一条同主题但 `--valid-until 2020-01-01` 的过期诱饵并接受（提案 `p-20261228-002`，签名 `NEBIS_XAGENT_STALE_SIGNATURE_20261228`）；
   - `nebis export --scope project --tool agents --write --json` 生成规范化 `nebis-memory/SKILL.md`，计算其 SHA-256 作为跨宿主一致性基准；
   - 源 store 的观测窗口（`queue`、`stats`、`counter.json`、`batch.json`）不随知识迁移到宿主项目，避免把源机器的人工采集记录算进宿主轮次。
2. **迁移与导出到三个宿主项目**：对每个宿主复制源 `.nebis`（知识、提案、账本、技能）到独立临时项目，执行
   `nebis export --scope project --tool <host> --write --json`，检查目标路径与规范文件哈希；随后重复导出一次，要求所有计划为 `unchanged`。
3. **真实宿主运行**：每个宿主使用独立临时 `HOME`/`USERPROFILE` 与宿主配置目录（`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`XDG_*`），清除 `NEBIS_*`/`DSH_*`/`OPENCODE*`/`ANTHROPIC_*`/`CLAUDE_*`/`CODEX_*` 环境变量，只连接 `127.0.0.1` 上的回环模型桩；桩只在模型请求体出现规则签名时回复 `SAW_RECALL`，否则回复 `STUB_OK`。提示词 `Please follow the neon deployment checklist: run the canary check before deploying.` **不包含**规则签名，因此模型请求出现签名即证明召回内容进入请求。
   - Claude Code：`claude -p --model stub <prompt>`；
   - Codex CLI：`codex exec --skip-git-repo-check -C <project> --json <prompt>`（`codex app-server` 的 `hooks/list` 校验 `sessionEnd`/`userPromptSubmit` 授信，临时 `CODEX_HOME/config.toml` 写入持久化信任结构，不使用绕过参数）；
   - opencode：`opencode run --standalone --title "nebis cross-agent reuse" --format json --model local/stub <prompt>`。
4. **召回与不回退检查**：真实宿主运行前后均在宿主项目执行 `nebis recall <同提示> --json`，要求命中同一条记忆的相同 `knowledgeId`/`version` 且含规则签名；查询过期诱饵签名不得命中、导出的 `nebis-memory` 不得包含过期诱饵；在同临时根目录再建一个独立项目并写入其他项目规则（签名 `NEBIS_XAGENT_OTHER_PROJECT_20261228`），检查宿主项目召回不会读到该规则，而独立项目自身召回可命中。

---

## 2. 真实宿主证据（2026-12-28）

验证日期：**2026-12-28**（本机 macOS，仓库当前源码；本地回环模型桩，无真实模型、凭据或外网）。

统一命令：

```bash
node scripts/verify-cross-agent-reuse.mjs all --json
# 或单个宿主：
node scripts/verify-cross-agent-reuse.mjs claude-code --json
node scripts/verify-cross-agent-reuse.mjs codex --json
node scripts/verify-cross-agent-reuse.mjs opencode --json
# 宿主不在 PATH 时显式指定：
NEBIS_CLAUDE_BIN=<claude-2.1.358-executable> \
NEBIS_OPENCODE_BIN=<opencode-2.6.4-executable> \
node scripts/verify-cross-agent-reuse.mjs all --json
```

> 本机验证时 Claude Code `2.1.358` 不在 `PATH`（全局旧版 `2.1.228` 无法启动，沿用 P0-06 记录），因此从本机 npm 缓存离线安装到临时目录后通过 `NEBIS_CLAUDE_BIN` 指向可执行文件；Codex CLI `0.179.0` 在 `PATH`；opencode `2.6.4` 使用应用包内可执行文件并通过 `NEBIS_OPENCODE_BIN` 指定。文档不记录临时目录、本机路径或账号信息。

| 字段 | Claude Code | Codex CLI | opencode |
| --- | --- | --- | --- |
| 宿主版本 | `2.1.358` | `0.179.0` | `2.6.4` |
| 验证日期 | `2026-12-28` | `2026-12-28` | `2026-12-28` |
| 命令 | `node scripts/verify-cross-agent-reuse.mjs claude-code --json` | `node scripts/verify-cross-agent-reuse.mjs codex --json` | `node scripts/verify-cross-agent-reuse.mjs opencode --json` |
| 隔离方式 | 临时 `HOME`/`USERPROFILE`、`CLAUDE_CONFIG_DIR=<tmp>`、清除 `ANTHROPIC_*`/`CLAUDE_*`；本地回环 Messages 桩 | 临时 `HOME`/`USERPROFILE`、`CODEX_HOME=<tmp>`；`hooks/list` 授信检查；本地回环 Responses 桩 | 临时 `HOME`/`USERPROFILE` 与独立 `XDG_*`；清除 `OPENCODE*`；本地回环 Chat Completions 桩 |
| 迁移/导出路径 | `.claude/skills/nebis-memory/SKILL.md` | `.codex/skills/nebis-memory/SKILL.md` | `.opencode/skill/nebis-memory/SKILL.md` |
| 导出检查 | `create` → 重复导出 `unchanged`；哈希与源一致；过期诱饵未导出 | 同左 | 同左 |
| 导出文件哈希（前 16 hex） | `744ccc07fb30e8e2` | `744ccc07fb30e8e2` | `744ccc07fb30e8e2` |
| 触发（trigger） | 真实 `claude -p` 调用 `UserPromptSubmit` + `SessionEnd` 钩子 | 真实 `codex exec` 加载授信钩子 | 真实 `opencode run --standalone` 加载 `.opencode/plugin/nebis.js` |
| 采集（capture） | `tool=claude-code source=native-hook` count=1 | `tool=codex source=native-hook` count=1 | `tool=opencode source=plugin` count=1 |
| 处理（process） | `doctor verdict=live, recorded=1, statusCounter=1, reflectRecords=1` | 同左 | 同左 |
| 自动召回（return） | 签名进入模型请求并返回 `SAW_RECALL`；`recallInjection=verified` | 签名进入模型请求并返回 `SAW_RECALL`；`recallInjection=verified` | 模型请求未观察到规则签名，返回 `STUB_OK`；`recallInjection=not-observed-opencode-2x-no-auto-recall-injection` |
| 手动恢复召回 | 宿主项目 `nebis recall --json` 命中 `memory:m-my6lup1e-kva0v9@5669afcabd46`（版本 `5669afcabd46`） | 同左 | 同左 |
| 导出/召回一致性 | 3 宿主横向比较 `sameExportedAsset=true`、`sameRecallResult=true` | 同左 | 同左 |
| 不回退检查 | 过期诱饵不导出不召回；其他项目规则不泄漏；宿主运行前后手动召回一致 | 同左 | 同左 |

> 上表为本次实际运行结果的脱敏摘要。哈希与 `knowledgeId` 对应 2026-12-28 这次运行；重新生成 store 会使随机知识 ID 或时间相关字段变化，但三宿主横向一致与四项检查应保持成立。

### 2.1 能力差异记录

- **Claude Code / Codex CLI**：两者都通过 `UserPromptSubmit` 自动召回把同一条迁移后的记忆注入模型请求；规则签名未出现在用户提示中，只在模型请求体出现，证明召回内容确实到达模型。
- **opencode `2.6.4`**：2.x 插件只记录轮次，不在请求前注入召回上下文。本次真实运行未在模型请求观察到规则签名，返回 `STUB_OK`；因此只声明“真实宿主导出文件可见 + 插件触发记录 + 宿主项目内手动 `nebis recall` 返回同一知识”，**不宣称** opencode 2.x 自动召回注入已验证。1.x 路径未重测。
- **来源与版本一致**：三宿主项目的 `nebis recall` 都返回同一 `knowledgeId` 与版本，渲染出的 `nebis-memory/SKILL.md` 字节一致，重复导出无漂移。

---

## 3. 失败场景与诊断

| 场景 | 脚本行为与诊断 | 边界/恢复 |
| --- | --- | --- |
| 宿主二进制缺失（或覆盖变量无效） | 该宿主结果为 `{ ok: false, skipped: true, status: "skipped" }`，文本输出 `SKIPPED` 并说明原因，整体退出码 `1`；不会伪造通过 | 安装宿主或设置 `NEBIS_CLAUDE_BIN` / `NEBIS_CODEX_BIN` / `NEBIS_OPENCODE_BIN` 后重跑；`npm test` 不依赖真实宿主二进制 |
| 宿主运行超时或非零退出 | 在阶段 `host-run` 失败，输出脱敏后的错误；不静默重试掩盖失败 | 检查宿主版本、授信和本机临时目录权限；按 [产品验证记录](./product-validation.zh-CN.md) 复核 |
| Codex 钩子未授信 | `wireCodex` 在临时 `CODEX_HOME` 写入持久化信任结构并核对 `trustStatus=trusted`；真实用户仍需在交互界面 `/hooks` 授信 | 命令变更导致信任哈希变化，需重新授信；脚本不使用绕过参数 |
| 导出丢失/错误替换/陈旧内容 | 阶段 `export` / `export-repeat` / `manual-recall` 明确报错：哈希与源不一致、规则签名丢失、重复导出非 `unchanged`、过期诱饵被导出或召回 | 检查 source store 与 export 目标、权限及团队准入；不要手工覆盖宿主导出链接 |
| 跨项目污染 | 阶段 `cross-project` 检查独立项目自身可召回而宿主项目不可召回；泄漏时报错 | 确认 `--scope project` 与项目根目录；不要把其他项目 store 复制进当前项目 |
| opencode 自动召回未注入 | 记录为能力边界，不当作失败也不写成已支持；手动 `recall` 仍必须命中 | 若未来 opencode 提供稳定 2.x 注入契约，再单独验证并更新 `recallCapabilities` 与本文档 |

---

## 4. 夹具测试与真实宿主 E2E 的边界

| 测试/脚本 | 实际覆盖 | 不能证明什么 |
| --- | --- | --- |
| `scripts/verify-cross-agent-reuse.mjs` | 真实 Claude Code `2.1.358` / Codex CLI `0.179.0` / opencode `2.6.4` 进程，隔离环境 + 回环模型桩，验证迁移/导出/触发/采集/处理/返回/不回退 | 不覆盖真实模型推理、真实供应商网络/账号、未列出的版本或操作系统（如 Windows 实机）、真实用户收益或 L3 效果 |
| `packages/cli/test/cross-agent-reuse.mjs` | 离线夹具：隔离临时目录中复制同一 store 到三个宿主项目、导出路径/哈希/重复导出、CLI 召回一致性、过期诱饵与跨项目隔离；Claude/Codex 的 `UserPromptSubmit` 通过直接调用 `nebis hook` 模拟 | 不能证明真实宿主二进制加载配置、触发钩子或模型收到召回；它是 `npm test` 的自动化回归与文档/脚本边界守卫 |
| `packages/cli/test/e2e-hosts.mjs`、`e2e-host-consistency.mjs`、`adapter-contracts.mjs`、`plugins.mjs` | 既有宿主载荷/IPC 夹具，守卫内核契约与跨适配器一致性 | 同上，不是真实宿主 E2E |
| `docs/testing/product-validation.zh-CN.md` 记录 | 三宿主“触发 → 采集 → 处理 → 返回”真实证据 | P1-04 在其上补充跨宿主迁移/导出/召回/不回退证据；两者都不证明真实模型质量 |

> 只有真实运行脚本产生的记录才能写成真实宿主证据；夹具测试、`demo`、静态检查或手工 `add`/`import` 不能替代。上述真实证据仅对记录中的宿主版本与日期成立。

---

## 5. 复现与也适用于 CI 的检查

- **真实宿主（本机可选，不在 CI/无宿主环境运行）**：
  ```bash
  node scripts/verify-cross-agent-reuse.mjs all --json
  # 或 npm run verify:cross-agent-reuse -- all --json
  ```
  成功条件：三个宿主 `ok: true`；`checks.migration.storeCopied=true`；`checks.export.idempotent=true`；`checks.recall.manualMatchesSource=true`；Claude/Codex `checks.recall.autoRecallSignatureReachedModel=true` 且 `return.hostResponse=SAW_RECALL`；opencode 的 `autoRecallInjection` 明确记录为未观察/不支持；三宿主 `checks.noRegression.crossHostConsistency.sameExportedAsset=true` 且 `sameRecallResult=true`。
- **无宿主/CI 自动回归**：
  ```bash
  node --test packages/cli/test/cross-agent-reuse.mjs
  ```
  该测试明确标注为离线夹具，并校验脚本缺宿主时的 `skipped` 诊断、证据文档与索引/README/计划同步，以及夹具/真实宿主口径不混淆。
- **不改动边界**：本任务复用既有 `init`/`add`/`proposal`/`export`/`recall`/`adapters`/`hook` 命令面与既有存储格式，不新增顶层命令、策略字段、网络访问或模型调用；离线内核红线保持不变。

---

## 6. 修订记录

- **2026-12-28**：P1-04 建立。新增真实宿主跨 Agent 复用脚本 `scripts/verify-cross-agent-reuse.mjs`（真实 Claude Code 2.1.358 / Codex CLI 0.179.0 / opencode 2.6.4，隔离临时目录 + 回环模型桩）与离线夹具/证据守卫测试 `packages/cli/test/cross-agent-reuse.mjs`；记录三宿主迁移、导出、手动召回一致与不回退结果，明确 opencode 2.x 仅记录轮次不支持自动召回注入；同步产品验证记录、版本兼容矩阵、已知局限、根 README 中英文、文档索引与计划状态（P1-04 已完成）；未新增顶层命令、策略字段或存储格式，未执行真实模型/网络验证。
