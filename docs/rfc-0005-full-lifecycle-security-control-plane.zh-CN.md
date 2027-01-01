# RFC-0005：演进为全生命周期默认安全控制平面（离线内核 + 渐进式执行面）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | RFC-0005 |
| **状态** | Implemented（SPEC-29 ~ SPEC-37 已落地） |
| **编写日期** | 2027-01-01 |
| **承接文档** | [RFC-0002](./rfc-0002-long-term-positioning-and-slimming.zh-CN.md) · [RFC-0003](./rfc-0003-agent-skills-trust-positioning.zh-CN.md) · [SPEC-15](./spec-15-per-skill-trust-report-and-unified-admission.zh-CN.md) · [SPEC-16](./spec-16-enterprise-governance-control-plane.zh-CN.md) · [SPEC-17](./spec-17-skill-package-integrity-and-audit-chain.zh-CN.md) · [SPEC-25](./spec-25-unified-effective-policy-and-admitted-view.zh-CN.md) · [SPEC-26](./spec-26-revocation-state-machine-and-propagation.zh-CN.md) |

> **目标**：把 `nebis` 从“静态验证门禁”升级为覆盖 **准入前 → 依赖图 → 运行时策略编译 → 事后止损与恢复** 的默认安全控制平面，同时严格守住 `@nebis/cli` 内核的零运行时依赖、零网络、零模型调用、零常驻进程与 12 核心命令 + 3 分组契约。

---

## 1. 架构原则与硬不变量

1. **双层解耦**：
   - **离线控制面内核（`@nebis/cli`）**：负责策略预设、签名/整包/依赖图/Lockfile 校验、能力清单校验、目标策略离线编译、外部扫描/运行证据只读回流对账、本地隔离（quarantine）/撤销/回滚状态机与策略决策链账本。
   - **渐进式执行面（Tier 1 宿主原生 / Tier 2 外部沙箱与 MCP 网关 / Tier 3 可选外围伴侣包）**：消费 `nebis` 编译产出的带 `policyHash` 与 `packageDigest` 的策略文件，并将运行/拦截日志回传给 `nebis`。
2. **绝不破坏的守卫（`packages/cli/test/rfc-guards.mjs`）**：
   - `packages/cli/src/` 与 `packages/cli/bin/` 零网络导入/调用，零第三方运行时依赖；
   - `packages/cli/src/` 模块导入图无环；
   - `packages/cli/src/cli.ts` 保持 ≤ 600 行（帮助文案可抽离到 `cli-help.ts`）；
   - `COMMAND_GROUPS` 严格保持 `asset`（14）、`remote`（5）、`ops`（16），不新增顶层命令；
   - `packages/cli/src/risk-config.ts` 的 `DEFAULTS` 与 `packages/cli/builtin/defaults.json` 严格同步；
   - 保持证据纪律：启发式发现必须标 `source: "heuristic"`，外部扫描结果标 `advisory`，缺失遥测必须标 `runtimeConformance: "unobserved"`，禁止宣称“技能安全”或“已证明无注入”。

---

## 2. 实施工作流（SPEC-29 ~ SPEC-37）

### SPEC-29：分级策略预设与策略决策链账本

- **新增模块**：`packages/cli/src/policy-presets.ts`
- **预设基线**：`strict` | `balanced`（默认） | `permissive`
  - 每档明确定义：`requireSignature`、`requirePackageDigest`、`staticFindings`（`block` / `warn`）、`dependencyLock`（`require` / `warn` / `off`）、`capabilityDefault`（`deny-undeclared` / `restricted-baseline` / `warn`）、`runtimeViolationAction`（`quarantine` / `alert` / `log`）、`skillVerification`（`replay` / `before-after`）。
- **配置与团队继承**：
  - `DEFAULTS` 与 `builtin/defaults.json` 新增 `SECURITY_PRESET: 'balanced'`；
  - `nebis init --preset <strict|balanced|permissive>` 写入或初始化 `.nebis/config.json` 的 `SECURITY_PRESET`；
  - `team-policy.ts` 支持 `policy.preset` 字段并保持单调严格合并（`strict > balanced > permissive`，子级不得弱化父级预设）；
  - `nebis remote team validate --explain` 输出当前预设基线、显式覆盖项与最终有效策略解释。
- **策略决策链与离线 Provenance**：
  - `skill-admission.ts` 的 `skill:admission` 账本事件补充 `policyDecisionChain`（`preset`、`policyHash`、`matchedRules`、`packageDigests`、`dependencyGraphDigests`、`capabilitySummary`、`advisoryDigests`）；
  - `report --skill-admissions`（新增 `--provenance` 开关）输出 in-toto / SLSA 风格的离线 `nebis-admission-provenance/v1` JSON 声明。

### SPEC-30：技能依赖图、本地 Lockfile 锁定与能力声明

- **新增模块**：
  - `packages/cli/src/skill-deps.ts`：
    - 确定性依赖提取：跨技能声明（frontmatter `depends-on` / `skills` 或 `skill-manifest.json`）、随包 `package.json` / `package-lock.json` / `pyproject.toml` / `requirements.txt`、声明的 MCP servers、以及 `skills-lock.json` v2 兼容摘要读取；
    - 启发式引用发现（严格标 `source: "heuristic"`）：`SKILL.md` 及脚本中的 `curl|sh`、`npx`、`pip install`、外部 HTTP(S) URL；
    - 计算确定性 `dependencyGraphDigest`（`sha256:nebis-dep-graph/v1\n...`）。
  - `packages/cli/src/skill-lock.ts`：
    - 本地技能锁定文件 `<store>/skills.lock.json`（`nebis-skills-lock/v1`），无团队仓时也可锁定 `packageDigest`、`dependencyGraphDigest`、`capabilityDigest` 与锁定时间；
    - 扩展 `nebis skills` 子命令：`skills pin [<name>] [--write]`、`skills unpin <name> [--write]`、`skills verify`（校验失配退出码 `3`）；
    - 接入 `export` 准入预检：已锁定本地技能若被篡改或依赖漂移，`export --write` 返回退出码 `3` 并记入账本。
  - `packages/cli/src/skill-capabilities.ts`：
    - 宿主无关能力声明（`nebis-skill-cap/v1`，支持 `skill-manifest.json` 或 frontmatter `capabilities`）：`fs`（`read`/`write`）、`net`（`egress`）、`exec`（`none`/`workspace`/`shell`）、`secrets`（`env`）、`mcp`（`servers`/`tools`）；
    - 按生效预设评估能力合规性：`strict` 拒绝未声明或通配高危能力（如 `net: ["*"]`、`secrets: ["*"]`）；`balanced` 对未声明技能赋予受限只读基线并标 `restricted-baseline` 提示，对通配高危能力阻断或警告。
- **诊断集成**：`skill-trust.ts`（`doctor --skills`）输出 `dependencies`、`lockStatus`、`capabilities` 字段。

### SPEC-31：宿主无关策略编译器（Tier 1 宿主原生 + Tier 2 沙箱与 MCP 网关）

- **新增模块**：`packages/cli/src/policy-compiler.ts`
- **支持编译目标**（均内嵌 `nebisMeta: { schema, policyHash, preset, generatedAt, skills[] }`）：
  1. `claude-code`（Tier 1）：Claude Code `permissions.allow` / `permissions.deny` 与 `Skill(...)` 限制 JSON；
  2. `codex`（Tier 1）：Codex 执行沙箱模式与命令/工具审批策略 JSON；
  3. `openshell`（Tier 2）：OpenShell YAML 策略（文件系统白名单、默认拒绝出站白名单、凭据占位符映射、进程限制）；
  4. `mcp-gateway`（Tier 2）：兼容 Conduit Gateway（`deny-first -> allow -> default-deny` + fsync 审计）、ToolHive、snulbug（任务作用域 lease）及 asa-gateway（状态化污点规则：`SENSITIVE_DATA`/`UNTRUSTED_INPUT` → 阻断 `EXTERNAL_EGRESS`/`STATE_MUTATION`）的统一声明式 MCP 网关策略 JSON；
  5. `ahp`（Tier 2）：ClawSentry AHP 兼容的三层渐进式监督策略 JSON（L1 确定性规则、L2 升级条件、L3 只读边界）。
- **CLI 接入**：扩展 `nebis export --policy-target <claude-code|codex|openshell|mcp-gateway|ahp|all>`（默认预览，`--write` 写入 `<store>/policies/<target>.<ext>` 并记入 `policy:compiled` 账本事件；准入不通过时拒绝编译，退出码 `3`）。

### SPEC-32：运行时证据回流、Declared vs Observed 偏差与止损隔离闭环

- **新增模块**：
  - `packages/cli/src/runtime-evidence.ts`：
    - 只读证据导入契约 `nebis-runtime-evidence/v1`，支持解析外部扫描器 SARIF 2.1.0 / advisory JSON（Cisco/Snyk/SkillAttest，严格标 `advisory`）以及运行日志 JSONL（OpenShell trace、MCP 网关 `tool_call_authorized`/`tool_denied`/`taint_blocked`、ClawSentry AHP 事件、宿主工具遥测）；
    - 执行 **Declared vs Observed 确定性比对**，计算 `runtimeConformance`：`observed-conformant` | `observed-violation` | `unobserved`（缺失遥测永不标为通过）；
    - 证据落盘至 `<store>/evidence/runtime-<stamp>.json` 并计算 `evidenceDigest`。
  - `packages/cli/src/skill-quarantine.ts`：
    - 原子本地止损：`quarantineSkill` 写入 `<store>/quarantine/<name>.json` 与本地 tombstone、清理宿主导出链接/托管副本、输出 `<store>/policies/revoked-tokens.json`（供外部沙箱与 MCP 网关冻结/吊销会话）、追加 `skill:quarantined` 账本事件；
    - 显式恢复：`unquarantineSkill`（必须提供 `--reason`，写 `skill:unquarantined` 账本事件）；
    - 确定性 L1 越界时，按有效预设执行：`strict` 自动触发 `quarantineSkill`，`balanced` 默认告警并生成可确认的隔离命令。
- **CLI 接入**：
  - 扩展 `nebis skills` 子命令：
    - `nebis skills quarantine <name> --reason <text> [--write]`
    - `nebis skills unquarantine <name> --reason <text> [--write]`
    - `nebis skills ingest --file <path> [--write]`
  - 扩展 `nebis doctor --skills` 与 `nebis today`：展示当前生效隔离层级（`enforcementTier`）、`runtimeConformance`、已隔离技能、外部扫描 `advisory` 摘要及一键隔离/恢复命令。

---

## 3. 实施落点与回归测试

| 规格 | 核心源码模块 | 回归测试文件 |
| --- | --- | --- |
| SPEC-29 分级预设与决策链 | `packages/cli/src/policy-presets.ts`、`packages/cli/src/team-policy.ts`、`packages/cli/src/skill-admission.ts`、`packages/cli/src/report.ts` | `packages/cli/test/spec-29-policy-presets-and-decision-chain.mjs` |
| SPEC-30 依赖图、Lockfile 与能力声明 | `packages/cli/src/skill-deps.ts`、`packages/cli/src/skill-lock.ts`、`packages/cli/src/skill-capabilities.ts`、`packages/cli/src/skill-trust.ts`、`packages/cli/src/commands-skills-governance.ts` | `packages/cli/test/spec-30-deps-lock-capabilities.mjs` |
| SPEC-31 宿主无关策略编译器 | `packages/cli/src/policy-compiler.ts`、`packages/cli/src/commands-export.ts` | `packages/cli/test/spec-31-policy-compiler.mjs` |
| SPEC-32 运行证据回流与隔离闭环 | `packages/cli/src/runtime-evidence.ts`、`packages/cli/src/skill-quarantine.ts`、`packages/cli/src/commands-skills-governance.ts` | `packages/cli/test/spec-32-runtime-evidence-and-quarantine.mjs` |
| SPEC-33 安全加固、传递依赖闭包与跨面一致性 | `packages/cli/src/skill-deps.ts`、`packages/cli/src/skill-trust.ts`、`packages/cli/src/skill-quarantine.ts`、`packages/cli/src/export-pack.ts`、`packages/cli/src/recall.ts`、`packages/cli/src/commands-skills.ts`、`packages/cli/src/runtime-evidence.ts`、`packages/cli/src/inspect-doctor.ts`、`packages/cli/src/inspect-status.ts` | `packages/cli/test/spec-33-hardening-and-closure.mjs` |
| SPEC-34 Tier 1 宿主策略受控接线 | `packages/cli/src/host-policy-wire.ts`、`packages/cli/src/commands-export.ts` | `packages/cli/test/spec-34-host-policy-wiring.mjs` |
| SPEC-35 Tier 2 后端回环校验器 | `scripts/verify-runtime-backends.mjs`、`package.json` | `packages/cli/test/spec-35-runtime-backend-roundtrip.mjs` |
| SPEC-36 `nebis ui` / `nebis-ui` 控制面面板与两步隔离桥接 | `packages/cli/src/assets-ui.ts`、`packages/cli/src/assets-ui-view.ts`、`packages/cli/src/assets-ui-script-tabs.ts`、`packages/cli/ui/server.mjs` | `packages/cli/test/spec-36-ui-control-plane.mjs` |
| SPEC-37 Windows CI 控制面矩阵与跨平台路径/联接加固 | `packages/cli/src/skill-quarantine.ts`、`packages/cli/src/runtime-evidence.ts`、`packages/cli/src/policy-compiler.ts`、`packages/cli/src/host-policy-wire.ts`、`.github/workflows/test.yml` | `packages/cli/test/spec-37-windows-paths-and-ci.mjs` |

### SPEC-33：安全加固、传递依赖闭包与跨面一致性

- **传递依赖闭包**：`skill-deps.ts` 新增 `verifyDependencyClosure`，按预设校验传递依赖的隔离/撤销/锁漂移/缺失与循环依赖（隔离与撤销始终阻断；循环、漂移、缺失在 `strict`/`balanced` 阻断、`permissive` 仅告警），并收窄父目录 `skills-lock.json` 仅匹配当前技能及其声明依赖；`doctor --skills` 与 `export` 共享该闭包结论，并回写 `transitiveSkills` 与阻断原因。
- **失败关闭与跨面一致**：损坏的 `<store>/quarantine/<name>.json` 视为已隔离（fail-closed）；`export --pack` 写入前执行本地隔离与 lockfile 预检（失败退出码 `3` 且记录 `skill:admission`，无 `--force` 绕过）；`recall`、`promptContext` 与 `skills` 列表隐藏已隔离技能，`doctor --skills` 仍展示其隔离状态。
- **运行证据与可观测性**：声明了显式 MCP 允许列表的技能若出现未声明的 `mcp_tool_authorized`，产生 L1 `runtime-undeclared-mcp`；`doctor --skills` 文本补充 `enforcementTier` 与行级 `lock`/`cap`/`runtime`/`[quarantined]`/`advisory` 摘要；`doctor --strict` 在活动作用域存在隔离技能、本地 lockfile 校验失败或运行违例时返回非零；`status --json` 增加 `securityControlPlane` 摘要。

### SPEC-34：Tier 1 宿主策略受控接线

- **新增模块**：`packages/cli/src/host-policy-wire.ts`。
- `nebis export --apply-host-policy` 默认只预览；`--write` 把编译后的 Tier 1 策略受控写入宿主原生配置：Claude Code 合并 `permissions.allow` / `deny` 并保留用户其他设置，Codex 仅覆盖带 `nebisMeta` 的托管策略文件；修改既有文件前写出 `.bak` 备份，拒绝覆盖损坏或未托管文件。
- 托管状态记录在 `<store>/policies/host-policy-state.json`；`--uninstall` 只移除该文件记录的托管条目或托管 Codex 策略文件，用户自有条目保持不变；与 `--tool` / `--all` 同用时先编译并接线策略，再按该目标导出技能链接。

### SPEC-35：Tier 2 后端回环校验器

- **新增脚本**：`scripts/verify-runtime-backends.mjs`（`npm run verify:runtime-backends`）。
- 默认离线校验 OpenShell 与 Conduit/MCP Gateway 的契约和模拟回环（策略文件 schema、默认拒绝、fsync 审计、任务作用域 lease、污点防火墙、隔离/撤销后导出退出码 `3`）；`--real` 仅探测外部 `openshell` / `conduit` 二进制，缺失时如实报告 `skipped`，绝不伪造通过。

### SPEC-36：`nebis ui` / `nebis-ui` 控制面面板与两步隔离桥接

- `nebis ui --json` / `--html` 新增「安全控制面 / Control Plane」只读面板（预设、`enforcementTier`、锁定/隔离数量、逐技能准入与运行状态、离线隔离命令），恶意技能文本在离线 HTML 中以 JSON 安全转义。
- `nebis-ui` 本机回环桥接新增 `/api/quarantine/preview` 与 `/api/quarantine/apply`：校验 `Origin`、`X-Nebis-UI` 请求头与 `content-type`，预览返回一次性 64 位 `reviewToken`，apply 校验技能/动作/理由一致后才写入隔离与撤销文件，**不提供** `--force` 或隐式写入。

### SPEC-37：Windows CI 矩阵与跨平台路径 / 联接加固

- **跨平台加固**：`skill-quarantine.ts` 使用能识别 Windows 目录联接的 `isLink`，并按规范化路径键匹配 `host-manifest.json`；`runtime-evidence.ts` 识别 Windows 敏感写入路径（`System32`、`%USERPROFILE%\\.ssh`/`.aws`、`AppData\\Roaming\\.env` 等）与反斜杠技能路径；`policy-compiler.ts` 将 `fs.read` / `fs.write` 反斜杠规范化为 `/` 以保证跨平台摘要一致；`host-policy-wire.ts` 规范化 `host-policy-state.json` 路径并支持含空格目录。
- **Windows CI**：`.github/workflows/test.yml` 的 `windows-e2e` 任务运行 `SPEC-29`~`SPEC-37` 套件与 `scripts/verify-runtime-backends.mjs --json`，并在 `User Home` / `My Project` 含空格路径下执行 `init --preset strict`、`skills pin`、策略编译/宿主接线、隔离移除联接、导出退出码 `3`、解除隔离与 `--uninstall` 回环；所有外部 action 继续固定到 40 位 commit SHA。该任务在 GitHub Actions `windows-latest` 运行，不代表已在本地实体 Windows 机器实测。

证据边界保持不变：没有显式导入运行遥测时 `runtimeConformance` 仍为 `unobserved`，外部扫描器 SARIF/advisory 结果始终标 `advisory`，Markdown 引用发现标 `heuristic`，`@nebis/cli` 不引入网络、模型调用或常驻沙箱/代理进程；宿主策略接线与 UI 桥接只写本地文件，不替代宿主执行沙箱，也不宣称运行时权限符合性。
