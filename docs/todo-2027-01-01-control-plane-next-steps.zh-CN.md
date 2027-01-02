# nebis 后续待办任务清单（RFC-0005 / RFC-0006 落地后）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | TODO-2027-01-01 |
| **状态** | Active（2027-01-02 更新，按优先级跟踪） |
| **基线** | `v0.7.0` + `RFC-0005`（`SPEC-29` ~ `SPEC-37`）+ `RFC-0006`（`SPEC-38` ~ `SPEC-43`）+ 产品优化计划（`SPEC-44` ~ `SPEC-52`） |
| **相关文档** | [RFC-0005](./rfc-0005-full-lifecycle-security-control-plane.zh-CN.md) · [RFC-0006](./rfc-0006-out-of-the-box-control-plane-alignment.zh-CN.md) · [产品优化拆分计划（SPEC-44~52）](./spec-plan-2027-01-02-product-optimization.zh-CN.md) · [平台集成契约（v1/v1.1）](./platform-integration.zh-CN.md) · [阶段 2 后续规划](./plan-2026-12-26-post-phase2-adoption-and-phase3.zh-CN.md) · [团队从零接入指南](./guides/team-onboarding.md) · [5 分钟 CI 快速上手](./guides/ci-control-plane-quickstart.zh-CN.md) · [试点反馈表](./pilot-feedback-template.zh-CN.md) · [已知局限与能力边界](./product/known-limitations.zh-CN.md) |

> **口径说明**：`SPEC-29` ~ `SPEC-52` 的离线控制平面、统一事件协议、宿主能力矩阵、场景验证、三臂评测框架、知识新鲜度与冲突治理、六维健康观测与六层文档体系均已完成并通过全仓验收（含本机隔离实测 Codex CLI `0.179.0` 与 OpenCode `2.6.4` 原生协议校准与真机回环回归）。本文仅记录**尚未完成或依赖外部真实环境/团队/发版决策**的后续待办事项，禁止把离线夹具或模拟验证计为真实试点或真机实测结果。

---

## 0. 已完成基线（无需重复建设）

- [x] **SPEC-29**：分级策略预设（`strict` / `balanced` / `permissive`）、`init --preset`、`remote team validate --explain`、账本 `policyDecisionChain` 与 `report --skill-admissions --provenance`
- [x] **SPEC-30**：确定性依赖图与启发式扫描、能力声明 `nebis-skill-cap/v1`、本地 `skills.lock.json`（`skills pin|unpin|verify`）与导出篡改退出码 `3`
- [x] **SPEC-31**：零依赖多目标策略编译器（`claude-code`、`codex`、`openshell`、`mcp-gateway`、`ahp`）
- [x] **SPEC-32**：运行时证据导入（SARIF `advisory` + JSONL Declared vs Observed）、`skills quarantine|unquarantine|ingest`、`revoked-tokens.json` 与 `enforcementTier`
- [x] **SPEC-33**：传递依赖闭包校验（环/缺失/隔离/拒绝/锁漂移）、损坏隔离记录 fail-closed、`export --pack`/`recall`/`skills` 一致隐藏与 `doctor --strict` / `status` 可观测性
- [x] **SPEC-34 / SPEC-35**：Tier 1 宿主原生策略受控接线（`export --apply-host-policy` + `.bak` + `--uninstall`）与 Tier 2 后端回环验证脚本（`scripts/verify-runtime-backends.mjs`）
- [x] **SPEC-36 / SPEC-37**：`nebis ui` / `nebis-ui` 控制面面板与两步隔离写回桥接、Windows 路径与 junction 加固、`windows-e2e` CI 矩阵扩展、30 秒控制面演示（`demo --mode control-plane`）、5 分钟 CI 模板与试点证据采集脚本（`scripts/collect-pilot-evidence.mjs`）
- [x] **SPEC-38 / SPEC-39**：真实执行面协议对齐（Claude Code `sandbox` 块、`openshell-v1` 官方 YAML、`codex-rules` Starlark、`opencode` V2 有序权限、`mcp-cedar` ToolHive Cedar）、隔离/解除隔离联动刷新策略与宿主配置、`REVOCATION_MAX_AGE_HOURS` 离线撤销新鲜度闸门
- [x] **SPEC-40 / SPEC-41**：Tier 1.5 `PreToolUse` 离线确定性拦截与会话内即时 Kill-Switch、`skills draft-caps` 最小权限能力草稿推导、`setup --preset` 一站式控制面引导（无宿主名硬编码分支）
- [x] **SPEC-42 / SPEC-43**：MCP Tool Pinning 防 Rug-Pull、`pnpm`/`yarn`/`uv`/`poetry` 锁文件与外部 `skills-lock.json` 交叉校验、Unicode/Bidi/混淆脚本启发式、CycloneDX 1.6 SBOM（`report --skill-admissions --sbom`）、OTel GenAI/MCP 与宿主 Transcript 运行证据桥接、技能级 LKG 回滚（`skills rollback`）、脱敏离线取证包（`skills forensics`）与 in-toto v1 / Ed25519 DSSE Provenance 签名
- [x] **本机真机协议校准（2027-01-02）**：隔离实测 Codex CLI `0.179.0` `codex execpolicy check` 解析 `.codex/rules/nebis.rules`（放行/禁止准确匹配）；隔离实测 OpenCode `2.6.4` `debug config/agents --standalone` 并据此校准 `compileOpencode` 增补 `skill` 与 `edit` 拒绝规则；`windows-e2e` CI 矩阵已补齐 `SPEC-38` ~ `SPEC-43`
- [x] **SPEC-44 ~ SPEC-52 产品优化与六层文档体系（2027-01-02）**：完成 `nebis-event/v1` 统一事件与运行时证据链、`HostCapabilityMatrix` 与降级契约、三宿主统一 `setup` + 五步主流程与配置分层、S1–S6 场景验证（`scripts/verify-scenarios.mjs`）、三臂任务效果评价引擎（`benchmarks/eval-task-effect.mjs` / `scripts/run-task-effect-eval.mjs`）、知识新鲜度与 `add --ttl` / `applicability.paths` 漂移检测、跨作用域与团队冲突治理、六维健康观测 `nebis-health/v1`（`doctor`/`status`/`report` 同源）、六层用户任务文档导航与 4 篇新增文档（`scenario-validation.md`、`runtime-conformance.md`、`team-onboarding.md`、`troubleshooting.md`）
- [x] **Windows CI 矩阵扩展、平台契约 v1.1 与双宿主真机回环回归（2027-01-02）**：`.github/workflows/test.yml` 的 `windows-e2e` 已增补 `SPEC-44`~`SPEC-51`、`verify-scenarios` 与 `run-task-effect-eval`；[平台集成契约](./platform-integration.zh-CN.md) 与 `platform-contracts.mjs` 已完成 v1.1 增量扩展（纳入 `nebis-event/v1`、`HostCapabilityMatrix`、`nebis-health/v1`、`securityControlPlane`、`policyDecisionChain`、`nebis-admission-provenance/v1` 与场景/三臂协议）；本机隔离实跑 `verify-scenarios.mjs --real-hosts --json`（8/9 通过、Claude Code 未安装标 `skipped`）及 `verify-host-e2e` / `verify-cross-agent-reuse`（Codex `0.179.0` 与 opencode `2.6.4` 全通）

---

## 1. P0：近期必须完成（发版准备与真实环境验证）

### 1.1 补齐真机三宿主与 Windows CI 实跑核对
- [x] **GitHub Actions `test.yml` 全绿确认（2027-01-02）**：已确认远端仓库最新 `main` 提交（含 `SPEC-44` ~ `SPEC-52` 与扩展后的 `windows-e2e` 矩阵）触发的 [test.yml run 53255577886](https://github.com/CurtisTong/nebis/actions/runs/53255577886) 全部 7 个 job 绿灯（含 `test` Node 20/22、`docker-replay-integration`、`disclosure`、`packaged`、`registry` 与 **`windows-e2e`（`windows-latest`）**）。
- [x] **补跑 Claude Code 真机 E2E 与全三宿主回环回归（2027-01-02）**：已在隔离前缀安装 `@anthropic-ai/claude-code@2.1.358` 并通过 `NEBIS_CLAUDE_BIN` 在 `v0.7.0-beta.1` 上完成 `verify-host-e2e.mjs claude-code --json`（`live`/`SAW_RECALL`）、`verify-cross-agent-reuse.mjs all --json`（三宿主 3/3 通过、`sameExportedAsset=true`）与 `verify-scenarios.mjs --real-hosts --json`（9/9 通过、0 跳过），脱敏结果已同步至 [宿主验证记录](./testing/product-validation.zh-CN.md) 与 [跨 Agent 复用验证记录](./testing/cross-agent-reuse-validation.zh-CN.md)。

### 1.2 `v0.7.0-beta.1` 预发布与 `v0.7.0` 正式发版准备（按 SPEC-27 门禁执行）
- [x] **`v0.7.0-beta.1` 预发布升版与 npm `next` 发布（2027-01-02）**：首次 `v0.7.0-beta.0` 被 `windows-e2e` 阻断未发布；修复 Windows CI（`70bfd52`）全绿后，核心锁步组（`@nebis/cli`、`@nebis/nebis` → `0.7.0-beta.1`）与 5 个未发布外围包（`@nebis/skill` `0.6.9-beta.0`、`@nebis/dsh` `0.6.7-beta.0`、`@nebis/opencode` `0.6.5-beta.0`、`@nebis/registry` `0.6.7-beta.0`、`@nebis/provider-gbrain` `0.6.7-beta.0`）已同步 `package-lock.json`、[版本兼容矩阵](./testing/version-compatibility.zh-CN.md) 与中英文 README，通过 `release.mjs` 锁文件与 dry-run 门禁并推送 `v0.7.0-beta.1` 触发 `release.yml` OIDC 发布至 npm `next` tag（不动稳定线 `latest`）。
- [x] **`v0.7.0` 正式版转正与发布（2027-01-02）**：核心锁步组 `@nebis/cli` / `@nebis/nebis` 从 `0.7.0-beta.1` 转正至 `0.7.0`（`@nebis/nebis` 精确依赖 `@nebis/cli@0.7.0`），外围 5 包去预发布转为稳定 SemVer（`@nebis/skill` `0.6.9`、`@nebis/dsh` `0.6.7`、`@nebis/opencode` `0.6.5`、`@nebis/registry` `0.6.7`、`@nebis/provider-gbrain` `0.6.7`）；已同步 `package-lock.json`、[版本兼容矩阵](./testing/version-compatibility.zh-CN.md)、中英文 README、AGENTS 与当前适用版本文档，通过 `release.mjs` 锁文件与 dry-run 门禁并提交、推送 `v0.7.0` 标签触发 `release.yml` 以 OIDC 发布至 npm `latest` 稳定线；既有 2026-12-27 宿主证据与 2027-01-02 beta 发布记录保持原样。
- [x] **仓库治理外部设置核对（2027-01-02 已启用并复核）**：通过 GitHub API 配置并复核三项外部保护均已生效：`main` 分支 `protected: true`（绑定 `test (20)`、`test (22)`、`windows-e2e`、`disclosure`、`packaged`、`registry` 6 项 GitHub Actions 必过检查，禁止 `allow_force_pushes` 与 `allow_deletions`）；Tag ruleset `Protect release tags`（ID `31088945`，`target: tag`，`enforcement: active`，覆盖 `refs/tags/v*` 与 `refs/tags/@nebis/*@*`，启用 `deletion` 与 `non_fast_forward`）；`release` 环境（ID `32725959087`）已配置 `required_reviewers: [CurtisTong]` 与 `custom_branch_policies: true`（`v*`、`@nebis/*@*`、`main`）。
- [x] **复核 `release.yml` Run 53258347061 第 14 步验证日志（2027-01-02 已定位并修复）**：[Run 53258347061](https://github.com/CurtisTong/nebis/actions/runs/53258347061) 全部 7 包均已成功发布并通过 tarball SHA-512 与空缓存单装校验，失败原因是 `.github/scripts/release.mjs` 的 `verify()` 仅单次请求 `/-/npm/v1/attestations/...`，在最晚传播完成的 `@nebis/cli@0.7.0` 与 `@nebis/provider-gbrain@0.6.7` 上遭遇 npm attestation 端点短暂 HTTP 404 传播延迟。现已通过生产 Sigstore TUF 信任根对全部 7 个已发布包完成实盘回读核验（`gitHead=8fcf49ce35083b8107b785b845ee5436b2b8033f`、`verified=true`、`signatureVerified=true`、`tlogVerified=true`），并在 `.github/scripts/release.mjs` 为 provenance 端点补齐共享 12 分钟期限内的传播重试及单元测试覆盖（同步修复 `smoke.mjs` 在 `test (20)` 中的 `EPIPE` 竞态）。

### 1.3 阶段 1→2 真实团队试点与采用门槛验收（承接 PLAN-2026-12-26 轨道 A）
- [ ] **招募并接入 ≥3 个独立真实团队仓库**：各团队按 [5 分钟 CI 快速上手](./guides/ci-control-plane-quickstart.zh-CN.md) 启用 `balanced` 或 `strict` 预设（含 `requireSignature` / `requirePackageDigest` 或本地锁定）。
- [ ] **采集真实拒绝与误报证据**：由各试点团队执行：
  ```bash
  node scripts/collect-pilot-evidence.mjs --team-dir <team-repo> --team-alias <alias> --json
  ```
  汇总至少 1 次真实不合规拒绝（退出码 `1` 或 `3`），核对 `validate` / `doctor --skills` / `export` 三入口无漂移。
- [ ] **填写反馈表并更新门槛结论**：将脱敏行填入 [试点反馈表](./pilot-feedback-template.zh-CN.md)，由维护者核对原始产物并在 [RFC-0003](./rfc-0003-agent-skills-trust-positioning.zh-CN.md) 修订记录中更新阶段 1→2 门槛状态。

---

## 2. P1：中期演进（真机外部执行面联调与体验深化）

### 2.1 真实 Tier 2 外部运行时端到端联调（`--real`）
- [ ] **OpenShell 真机验证**：在安装 OpenShell（Linux / 容器环境）的机器上执行：
  ```bash
  node scripts/verify-runtime-backends.mjs --backend openshell --real --json
  ```
  验证 `<store>/policies/openshell.yaml` 可被真实 OpenShell 直接加载，并将真实沙箱 trace 回流至 `nebis skills ingest --file <trace> --write`，根据真实格式差异微调 `policy-compiler.ts` 与 `runtime-evidence.ts`。
- [ ] **Conduit Gateway / MCP 网关真机验证**：在安装 Conduit Gateway（或兼容 MCP 网关）的环境执行：
  ```bash
  node scripts/verify-runtime-backends.mjs --backend conduit --real --json
  ```
  验证 `<store>/policies/mcp-gateway.json` 与 `<store>/policies/revoked-tokens.json` 的真实工具策略执行、污点阻断与会话冻结。
- [ ] **外部扫描器 SARIF 真机样例回归**：使用真实 Cisco Skill Scanner / Snyk Agent Scan 产出的脱敏 SARIF 2.1.0 文件，验证 `nebis skills ingest` 的规则映射、技能路径提取与 `advisory` 展示准确性。

### 2.2 宿主策略接线与多宿主扩展
- [x] **验证 Claude Code 真机读取编译策略与 `PreToolUse` 实时拦截（2027-01-02）**：已在隔离工作区通过 `nebis setup --tool claude-code --preset strict --write` + 真实 Claude Code `2.1.358`（回环 `tool_use` 桩）验证 `.claude/settings.local.json` 的 Tier 1 权限/沙箱（`Bash` 禁用、`~/.ssh` 拒绝）与 Tier 1.5 `PreToolUse` 实时阻断敏感文件读取（`guard-events.jsonl` 写入 `nebis-event/v1` `guard.pre_tool_use` `deny`，`doctor` 报 `live`），脱敏记录见 [宿主验证记录 §3.9](./testing/product-validation.zh-CN.md)。
- [x] **Codex `execpolicy` 与 opencode 2.6.4 原生策略协议真机校准**：已于 2027-01-02 在隔离环境通过 `codex execpolicy check`（`0.179.0`）与 `opencode debug config/agents --standalone`（`2.6.4`）验证，并同步校准 `compileOpencode`；后续在真实交互式工具执行轮次中继续补充实测证据。

### 2.3 真实用户首次体验与效果评估（L3）
- [ ] **真实新用户 15 分钟首次闭环测试**：按 [首次使用闭环指南](./guides/first-value.zh-CN.md) 与 `nebis demo --mode control-plane` 收集外部新用户的耗时、概念负担与报错清晰度反馈，精简冗余提示。
- [ ] **按需收集真实 L3 基线对照数据**：在有真实团队场景时，按 [Replay、验证等级与 Promotion 指南](./guides/replay-and-promotion.zh-CN.md) 记录至少 1 组可复核的真实任务对照数据（不以合成 `eval:gate` 替代 L3）。

---

## 3. P2：条件触发任务（须先满足 P0/P1 前置门槛）

> **铁律**：以下事项均不得破坏 `@nebis/cli` 零运行时依赖、零网络、零模型调用、零常驻进程与 12 核心命令 + 3 分组约束（`packages/cli/test/rfc-guards.mjs`）。

- [ ] **独立可选外围伴侣包（仅当试点团队明确提出“一键拉起沙箱/网关”需求时）**：
  - 沿用 `@nebis/provider-gbrain` / `@nebis/dsh` / `@nebis/opencode` 的协议解耦模式，另立独立包（如 `@nebis/runtime-openshell`、`@nebis/gateway-mcp`），由外围包消费 `<store>/policies/` 与 `<store>/policies/revoked-tokens.json` 并回灌运行日志至 `nebis skills ingest`，严禁引入 `@nebis/cli` 内核。
- [x] **离线 Provenance 外部 Ed25519 DSSE 签名与 CI Cosign/Sigstore `attest-blob` 互操作模板**：离线 DSSE 签名已在 SPEC-43 落地（`report --skill-admissions --provenance --private-key <pem> --key-id <id>`）；CI 侧 `cosign attest-blob` / `verify-blob-attestation` 互操作模板已于 2027-01-02 补齐至 [docs/templates/github-actions-cosign-provenance.yml](./templates/github-actions-cosign-provenance.yml)（全部外部 action 固定 40 位 SHA，内核保持零网络）。
- [x] **跨项目/跨团队集中策略看板数据契约（面向 AI Coding Platform，2027-01-02）**：
  - 已在 [平台集成契约（v1/v1.1）](./platform-integration.zh-CN.md) 与 `packages/cli/test/platform-contracts.mjs` 纳入 `nebis-event/v1`、`HostCapabilityMatrix`、`nebis-health/v1`、`securityControlPlane`、`policyDecisionChain`、`policyInheritance`、`nebis-admission-provenance/v1`、CycloneDX 1.6 SBOM 及场景/三臂评测契约。
- [ ] **大规模存储索引评估**：仅当真实存储规模超过当前性能基线（`20k` 记忆 / `80k` 账本行，`npm run bench`）时，再评估是否引入可重建的派生索引。
