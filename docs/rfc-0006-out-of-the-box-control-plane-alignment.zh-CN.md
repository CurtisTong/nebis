# RFC-0006：开箱即用默认安全控制平面协议对齐与全链路增强（SPEC-38 ~ SPEC-43）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | RFC-0006 |
| **状态** | Implemented（SPEC-38 ~ SPEC-43 已实现） |
| **编写日期** | 2027-01-01 |
| **承接文档** | [RFC-0005](./rfc-0005-full-lifecycle-security-control-plane.zh-CN.md) · [RFC-0003](./rfc-0003-agent-skills-trust-positioning.zh-CN.md) · [RFC-0002](./rfc-0002-long-term-positioning-and-slimming.zh-CN.md) · [社区调研备忘](./research-2026-12-26-agent-skills-security-community.zh-CN.md) · [RFC-0005 后续待办](./todo-2027-01-01-control-plane-next-steps.zh-CN.md) |

> **目标**：在 `RFC-0005`（`SPEC-29` ~ `SPEC-37`）已建立离线安全控制平面骨架的基础上，结合 2026 年 Agent Skills 与 MCP 安全社区事实标准（Claude Code OS 沙箱与 `PreToolUse`、Codex CLI Starlark `execpolicy`、OpenCode V2 权限模型、NVIDIA OpenShell Policy YAML v1、ToolHive Cedar 授权、MCP Tool Pinning 防 Rug-Pull、CycloneDX 1.6 SBOM/AIBOM、OTel GenAI/MCP 语义规范、in-toto Statement v1 / DSSE），把 `nebis` 从“契约自洽的离线控制面”推进为真正“开箱即用”的通用默认安全控制平面。

---

## 1. 硬不变量与兼容性边界（绝不破坏）

1. **守卫全通过（`packages/cli/test/rfc-guards.mjs`）**：
   - `packages/cli/src/` 与 `packages/cli/bin/` 零网络导入/调用、零第三方运行时依赖；
   - `packages/cli/src/` 模块导入图严格无环；
   - `packages/cli/src/cli.ts` 保持 ≤ 600 行；
   - `COMMAND_GROUPS` 严格保持 `asset`（14）、`remote`（5）、`ops`（16），不新增顶层命令；
   - `DEFAULTS`（`packages/cli/src/risk-config.ts`）与 `packages/cli/builtin/defaults.json` 严格同步；
   - 所有新增 CLI flag 必须在 `packages/cli/src/cli-flags.ts` 与 `packages/cli/src/cli.ts` / `cli-help.ts` / `types.ts` 同步登记。
2. **向后兼容 `SPEC-29` ~ `SPEC-37`**：
   - 既有 `POLICY_TARGETS`（5 核心目标：`claude-code`、`codex`、`openshell`、`mcp-gateway`、`ahp`）及其 `--policy-target all` 契约保持兼容；扩展原生目标通过 `EXTENDED_POLICY_TARGETS` 与 `--policy-target <target>|all-extended` 提供；
   - 既有证据纪律不变：启发式发现必标 `source: "heuristic"`，外部扫描必标 `advisory`，宿主 transcript 提取标 `host-transcript`（不冒充内核沙箱强隔离），缺失遥测永标 `runtimeConformance: "unobserved"`，不宣称“技能已证明安全”。

---

## 2. 拆分规格清单（SPEC-38 ~ SPEC-43）

### SPEC-38：真实执行面协议对齐与扩展编译目标

- **目标**：消除策略编译产物与 2026 真实宿主/沙箱 schema 的失配，使编译结果可直接被真实宿主、沙箱和 MCP 网关加载。
- **核心改动**：
  1. **Claude Code OS 沙箱块（`policy-compiler.ts` + `host-policy-wire.ts`）**：
     - `compileClaudeCode` 增补 `sandbox: { enabled, allowUnsandboxedCommands, filesystem: { allowWrite }, network: { strictAllowlist, allowedDomains } }`（严格保持既有 `nebisMeta`/`permissions`/`skills` 不变）；
     - `host-policy-wire.ts` 在合并 `.claude/settings.local.json` 时，若用户未显式配置 `sandbox`，则合并托管 `sandbox` 并在 `host-policy-state.json` 记录 `managedSandbox: true`，`--uninstall` 精确还原原文件（已有用户 `sandbox` 时不覆盖）。
  2. **扩展原生目标 `EXTENDED_POLICY_TARGETS`**（`['opencode', 'codex-rules', 'openshell-v1', 'mcp-cedar']`）：
     - `openshell-v1` → `<store>/policies/openshell-v1.yaml`：严格对齐 NVIDIA OpenShell 官方 YAML schema（`version: 1`、`filesystem_policy`、`landlock`、`process`、`network_policies`），元数据以 `# nebis-meta:` 注释头携带；
     - `codex-rules` → `<store>/policies/codex.rules`：输出 Codex CLI 原生 Starlark `execpolicy` 规则（`prefix_rule(pattern=[...], decision="allow"|"prompt"|"forbidden", justification=...)`）；`host-policy-wire.ts` 支持受控接线至 `.codex/rules/nebis.rules`（带托管头校验、`.bak` 备份、`--uninstall` 清理）；
     - `opencode` → `<store>/policies/opencode.json`：输出 OpenCode V2 有序 `permissions`（`action`/`resource`/`effect`）与 `policies`；`host-policy-wire.ts` 支持受控合并至 `opencode.json`（保留用户其他配置，仅管理托管条目、`--uninstall` 精准移除）；
     - `mcp-cedar` → `<store>/policies/mcp-gateway.cedar`：输出 ToolHive 兼容的 Cedar `forbid`/`permit` 策略；
     - `parsePolicyTargets` 支持全部核心与扩展目标以及 `all-extended`（9 个目标），`detectEnforcementTier` 兼容扩展目标识别。
  3. **后端校验器同步（`scripts/verify-runtime-backends.mjs`）**：增补 `openshell-v1` 官方 schema、`codex-rules`、`opencode`、`mcp-cedar` 契约校验；`--real` 检测到 `openshell` 时尝试 `openshell policy lint`。
- **验收测试**：`packages/cli/test/spec-38-native-protocol-alignment.mjs`

### SPEC-39：隔离联动策略刷新与离线撤销新鲜度闸门

- **目标**：消除“隔离后宿主策略滞后”与“离线陈旧团队撤销表绕过”两大窗口。
- **核心改动**：
  1. **隔离/解除隔离联动刷新策略与宿主接线**：
     - 在 `commands-skills-governance.ts`（含 `skills quarantine`、`skills unquarantine` 与 `skills ingest` 触发自动隔离）增加策略联动刷新：检测到 `<store>/policies/` 已有编译产物或 `host-policy-state.json` 存在受控宿主接线时，预览展示 `policyRefresh` 计划，`--write` 时自动重编已存在的目标策略（将被隔离技能移入 `deniedSkills` / `permissions.deny`）并刷新已接线的 Tier 1 宿主配置，追加 `policy:refreshed-on-quarantine` 账本事件。
  2. **离线撤销新鲜度闸门（`REVOCATION_MAX_AGE_HOURS`）**：
     - 在 `risk-config.ts` 的 `DEFAULTS` 与 `builtin/defaults.json` 新增 `REVOCATION_MAX_AGE_HOURS: 0`（默认 `0` 关闭，支持非负整数配置与团队 `policy.revocationMaxAgeHours` 单调收紧：非零更小值更严格）；
     - 在 `skill-trust.ts` / `skill-admission.ts` 中，当生效 `revocationMaxAgeHours > 0` 且团队清单 `publishedAt`（或最新撤销 `updatedAt`）超过该小时阈值（或缺失合法时间戳）时，报告 `revocation-stale` 阻断原因，使 `export --write` 返回退出码 `3`（fail-closed）。
- **验收测试**：`packages/cli/test/spec-39-quarantine-policy-sync-and-freshness.mjs`

### SPEC-40：Tier 1.5 `PreToolUse` 确定性拦截钩子与会话内即时 Kill-Switch

- **目标**：无需外部沙箱或代理进程，仅用 `nebis hook` 在工具调用前做毫秒级离线确定性拦截。
- **核心改动**：
  1. **新增模块 `packages/cli/src/pre-tool-guard.ts`**：
     - 纯离线、零网络、零常驻进程；评估宿主 `PreToolUse` 载荷（`tool_name`/`toolName`、`tool_input`/`toolInput`）；
     - 读取当前 scope 的 `quarantine/`、`revoked-tokens.json`、`policies/claude-code.json`（若存在）及生效 `SECURITY_PRESET`；
     - 确定性阻断规则：
       - `skill-quarantined`：阻断对已隔离技能的 `Skill` 调用或 `Read` 读取其 `SKILL.md`/脚本；
       - `sensitive-path-denied`：在 `strict`/`balanced` 下阻断 `Read`/`Write`/`Edit`/`Bash` 访问 `~/.ssh`、`~/.aws`、`.env` 等敏感路径（除非策略白名单显式放行）；
       - `dangerous-command-denied`：阻断 `curl|sh`、`wget|sh`、`rm -rf /`、`mkfs`、`dd if=` 等高危命令（`strict` 同步阻断 `eval`/`base64 -d | sh`）；
       - `mcp-tool-denied`：阻断命中策略 deny 列表或关联已隔离技能的 `mcp__<server>__<tool>` 调用；
     - 返回标准 Claude Code `PreToolUse` 输出：`{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny"|"ask"|"allow", permissionDecisionReason } }`，并在阻断时将轻量事件写入 `<store>/evidence/guard-events.jsonl`（容错、不阻塞宿主）。
  2. **接入 `commands-hook.ts`**：识别 `event === 'PreToolUse'` 时执行 `evaluatePreToolUse` 并输出决策 JSON（保持退出码 `0`，绝不影响其他 hook 事件）。
  3. **可选接线支持**：在 `host-policy-wire.ts` 扩展可选的 Claude Code `PreToolUse` hook 合并/卸载辅助，使 `setup` 或 `export --apply-host-policy` 可安全接入并可 `--uninstall` 还原。
- **验收测试**：`packages/cli/test/spec-40-pre-tool-use-guard.mjs`

### SPEC-41：存量技能能力草稿推导与 `setup` 一站式控制面引导

- **目标**：大幅降低存量社区技能冷启动成本与多命令串联负担。
- **核心改动**：
  1. **新增模块 `packages/cli/src/skill-cap-draft.ts`**：
     - `draftSkillCapabilities(skillDir, { runtimeEvents })`：基于 `SKILL.md` frontmatter（`allowed-tools`）、脚本路径/命令/域名/环境变量静态扫描以及已有运行时观测，生成最小权限 `nebis-skill-cap/v1` 草稿，明确标注 `draft: true`、`source: 'heuristic'` 与逐条 `rationale[]`（文件、行号、依据）；
     - 接入 `nebis skills draft-caps [<name>] [--write]`（默认预览；`--write` 仅对尚无 `skill-manifest.json` 的技能写入草稿，绝不静默覆盖手工清单）。
  2. **一站式 `nebis setup` 编排（`setup.ts` + `cli-flags.ts`）**：
     - 允许 `--preset` 用于 `setup`（同步 `cli-flags.ts`）；
     - `nebis setup --tool <host> [--preset <strict|balanced|permissive>] [--write]` 输出 `controlPlane` 预览与状态（生效预设、未锁定技能提示、宿主策略接线计划）；当显式传入 `--preset` 且 `--write` 时，原子写入 `SECURITY_PRESET`、接线 Hook，并对支持的 Tier 1 宿主（`claude-code`、`codex`、`opencode`）同步编译与受控接线策略。
- **验收测试**：`packages/cli/test/spec-41-cap-draft-and-unified-setup.mjs`

### SPEC-42：MCP Tool Pinning（防 Rug-Pull）、多生态锁文件、隐写静态检测与 CycloneDX SBOM 导出

- **目标**：覆盖 2026 最高频供应链攻击面，打通外部漏洞库（OSV）离线闭环。
- **核心改动**：
  1. **MCP Tool Pinning（`skill-lock.ts` + `commands-skills-governance.ts`）**：
     - 在 `skills.lock.json` 中向后兼容扩展可选 `mcpTools` 表（按 `server::tool` 索引，保存 `schemaDigest` = canonical SHA-256 of `{ name, description, inputSchema }` 与 `descriptionDigest`）；
     - 支持 `nebis skills pin --file <mcp-snapshot.json> [--write]` 导入并锁定 MCP `tools/list` 快照；
     - 支持 `nebis skills verify --file <mcp-snapshot.json>`（以及 `runtime-evidence.ts` 导入含工具定义的事件）检测漂移并报告 `mcp-tool-rug-pull`（`critical`，退出码 `3`）。
  2. **多生态锁文件与外部 `skills-lock.json` 交叉比对（`skill-deps.ts` + `skill-trust.ts`）**：
     - `skill-deps.ts` 新增纯离线解析 `pnpm-lock.yaml`、`yarn.lock`、`uv.lock`、`poetry.lock`；
     - 若存在外部 `skills-lock.json` v2 且包含当前技能 `computedHash`，与当前技能目录实际 `packageDigest` 交叉比对，失配时报告 `external-lock-mismatch`（`strict` 阻断、`balanced` 告警）。
  3. **隐写注入与混淆载荷启发式检测（`skill-trust.ts`）**：
     - 新增 `hidden-unicode-tags`（Unicode Tag Block `U+E0000`–`U+E007F` 及连续零宽隐写）、`bidi-control-chars`（Trojan Source `U+202A`–`U+202E`/`U+2066`–`U+2069`）、`obfuscated-script-exec`（随包脚本 Base64/Hex 解码执行），统一标 `source: 'heuristic'`，`strict` 下按 `staticFindings: 'block'` 阻断。
  4. **CycloneDX 1.6 SBOM/AIBOM 离线导出（新增 `packages/cli/src/sbom.ts` + `report.ts`）**：
     - `nebis report --skill-admissions --sbom [--json]` 输出标准 CycloneDX 1.6 JSON（`bomFormat: "CycloneDX"`、`specVersion: "1.6"`、`components[]` 含技能/npm/pypi PURL/MCP servers 与哈希、`dependencies[]`），可直接供 `osv-scanner --sbom` 扫描并回流 SARIF。
- **验收测试**：`packages/cli/test/spec-42-mcp-pinning-stego-sbom.mjs`

### SPEC-43：OTel GenAI/MCP + Transcript 运行时证据桥接、LKG 回滚、离线取证包与 DSSE Provenance

- **目标**：补齐单机/企业双轨观测回流、技能级恢复与取证能力、标准签名 Provenance 及文档叙事同步。
- **核心改动**：
  1. **OTel GenAI/MCP Spans 导入 & Transcript 工具调用自动提取（`runtime-evidence.ts`）**：
     - `parseEvidenceInput` 支持标准 OTLP JSON（`resourceSpans[].scopeSpans[].spans[]`），将 `execute_tool` / `gen_ai.tool.name` / `mcp.method.name` span 归一化为 `RuntimeEvent`；
     - 支持直接向 `nebis skills ingest --file <transcript.jsonl>` 输入 Claude Code / Codex 会话 transcript，自动提取 `Read .../SKILL.md` 之后的 `Write`/`Edit`/`Bash`/`WebFetch`/`mcp__*` 调用，产出 `source: 'host'`、`detail` 带 `host-transcript` 标识的事件。
  2. **技能级 LKG 快照与一键回滚（`skill-lock.ts` + `commands-skills-governance.ts`）**：
     - `skills pin --write` 在覆盖既有锁定记录前，保存上一次已锁定快照至 `<store>/versions/skills-lkg/<name>/`（保留最新 5 份）；
     - 新增 `nebis skills rollback <name> --reason <text> [--write]`：预览或回滚到最近一份已验证 LKG 快照，校验恢复后 `packageDigest` 精确一致，更新 `skills.lock.json` 并追加 `skill:rolled-back` 账本事件。
  3. **离线事故取证包（新增 `packages/cli/src/forensics.ts` + `commands-skills-governance.ts`）**：
     - 复用零依赖 `zip.ts`，支持 `nebis skills forensics <name> [--out <path>] [--write]` 生成脱敏离线取证 zip（含 `manifest.json`、quarantine 记录、关联 `ledger.jsonl` 切片、最新 `evidence/`、`skills.lock.json` 与 `admission-provenance.json`，不泄露本机绝对路径或密钥）。
  4. **in-toto Statement v1 / DSSE 离线 Ed25519 签名（`skill-admission.ts` + `report.ts` + `cli-flags.ts`）**：
     - `buildAdmissionProvenance` 向后兼容保留全部既有字段，增补 `_type: 'https://in-toto.io/Statement/v1'` 与每条 subject 的 `digest: { sha256 }`；
     - 支持 `nebis report --skill-admissions --provenance --private-key <pem> [--key-id <id>]` 生成离线 Ed25519 DSSE 信封（`payloadType: 'application/vnd.in-toto+json'`、`payload`、`signatures[]`），并提供离线验签函数 `verifyAdmissionProvenanceEnvelope`。
  5. **文档与定位同步**：更新 `README.md`、`README.zh-CN.md`、`docs/README.md`、`packages/skill/skills/nebis/SKILL.md`，统一为“离线安全控制平面 + 渐进式执行面”叙事。
- **验收测试**：`packages/cli/test/spec-43-otel-transcript-lkg-forensics-dsse.mjs`

---

## 3. 实施与主控验收矩阵

| 规格 | 主要模块 | 回归测试 | 状态 |
| --- | --- | --- | --- |
| SPEC-38 | `policy-compiler.ts`、`host-policy-wire.ts`、`commands-export.ts`、`scripts/verify-runtime-backends.mjs` | `spec-38-native-protocol-alignment.mjs` | Implemented |
| SPEC-39 | `commands-skills-governance.ts`、`skill-quarantine.ts`、`risk-config.ts`、`builtin/defaults.json`、`team-policy.ts`、`skill-trust.ts`、`skill-admission.ts` | `spec-39-quarantine-policy-sync-and-freshness.mjs` | Implemented |
| SPEC-40 | `pre-tool-guard.ts`、`commands-hook.ts`、`host-policy-wire.ts` | `spec-40-pre-tool-use-guard.mjs` | Implemented |
| SPEC-41 | `skill-cap-draft.ts`、`commands-skills-governance.ts`、`setup.ts`、`cli-flags.ts`、`cli.ts`、`cli-help.ts` | `spec-41-cap-draft-and-unified-setup.mjs` | Implemented |
| SPEC-42 | `skill-lock.ts`、`skill-deps.ts`、`skill-trust.ts`、`sbom.ts`、`report.ts`、`commands-skills-governance.ts`、`cli-flags.ts`、`cli.ts` | `spec-42-mcp-pinning-stego-sbom.mjs` | Implemented |
| SPEC-43 | `runtime-evidence.ts`、`skill-lock.ts`、`forensics.ts`、`skill-admission.ts`、`report.ts`、`commands-skills-governance.ts`、`cli-flags.ts`、`README*.md` | `spec-43-otel-transcript-lkg-forensics-dsse.mjs` | Implemented |
