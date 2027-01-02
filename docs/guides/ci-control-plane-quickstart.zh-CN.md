# 5 分钟 CI 控制平面快速上手

| 字段 | 内容 |
| --- | --- |
| **文档编号** | GUIDE-CI-CONTROL-PLANE |
| **状态** | Active（2027-01-02；对应 RFC-0005 / RFC-0006，SPEC-29 ~ SPEC-43） |
| **适用版本** | CLI 0.6.x（离线内核：零网络、零模型调用、无常驻进程） |
| **目标** | 5 分钟内把 `nebis` 的策略预设、准入诊断、CycloneDX SBOM 与离线 provenance 接进 CI |
| **相关入口** | [GitHub Actions 模板](../templates/github-actions-nebis-gate.yml) · [GitHub Actions Cosign/Sigstore Provenance 模板](../templates/github-actions-cosign-provenance.yml) · [GitLab CI 模板](../templates/gitlab-ci-nebis-gate.yml) · [试用反馈表与试点证据采集](../pilot-feedback-template.zh-CN.md) · [RFC-0005 控制平面](../rfc-0005-full-lifecycle-security-control-plane.zh-CN.md) · [RFC-0006 协议对齐与全链路增强](../rfc-0006-out-of-the-box-control-plane-alignment.zh-CN.md) · [团队 Git 仓库接入指南](../team-git-repo.zh-CN.md) · [文档索引](../README.md) |

> **这份指南证明什么**：在团队仓库中可复现地运行三条离线门禁（`remote team validate --explain`、`doctor --skills --strict`、`report --skill-admissions --provenance`），产出 `nebis-admission-provenance/v1` JSON，并正确理解成功与拒绝退出码。
>
> **这份指南不证明什么**：这些命令只读取本地文件与本地 ledger，不会访问网络、不会调用模型、也不会启动常驻进程。`provenance` 是离线 attestation 风格的决策链摘要，不是远程签名或透明日志；通过 CI 也不等于真实团队已采用，更不宣称技能安全或已实现运行时权限符合性（没有运行遥测时 `runtimeConformance` 仍是 `unobserved`）。

---

## 1. 选择策略预设（约 1 分钟）

三档预设写在 `.nebis/config.json` 的 `SECURITY_PRESET`，团队仓库也可以在 `nebis-team.json` 的 `policy.preset` 设置；团队策略与本地预设按 `strict > balanced > permissive` 单调收紧，子级不能放宽父级。

```bash
nebis init --preset strict
# 或 balanced（默认）/ permissive
nebis init --preset balanced
nebis init --preset permissive
```

| 预设 | 签名/摘要/锁文件 | 能力声明默认 | 静态启发式发现 | 运行时 L1 越界 |
| --- | --- | --- | --- | --- |
| `strict` | 要求签名、整包摘要与依赖锁 | 拒绝未声明能力（`deny-undeclared`） | 阻断（`block`） | 自动隔离（`quarantine`） |
| `balanced`（默认） | 要求包摘要与内容摘要；锁文件告警 | 未声明时给受限只读基线 | 告警（`warn`） | 告警并给出隔离命令（`alert`） |
| `permissive` | 不强制摘要与锁文件 | 未声明能力仅告警 | 告警（`warn`） | 仅记录（`log`） |

选择建议：首次接入先在分支观察 `balanced`，确认团队仓库、签名与依赖锁稳定后再收紧到 `strict`；展示/试验环境可用 `permissive`，但不要把 `permissive` 当作已具备拦截能力的证据。

用 `--explain` 查看实际生效值（基线、显式覆盖项、最终有效策略）：

```bash
nebis remote team validate --dir . --explain
```

## 2. 复制 CI 模板（约 2 分钟）

- **GitHub Actions**：把 [docs/templates/github-actions-nebis-gate.yml](../templates/github-actions-nebis-gate.yml) 复制为 `.github/workflows/nebis-gate.yml`。模板里的外部 action 全部固定到 40 位 commit SHA（`actions/checkout`、`actions/setup-node`），不使用未固定版本或额外上传 action。如需在 CI 侧用 Cosign / Sigstore 对离线 `nebis-admission-provenance/v1` predicate 追加 OIDC 无密钥 `attest-blob` 透明日志证明，可按需复用 [docs/templates/github-actions-cosign-provenance.yml](../templates/github-actions-cosign-provenance.yml)（可选外围包装，内核本身仍完全离线）。
- **GitLab CI**：把 [docs/templates/gitlab-ci-nebis-gate.yml](../templates/gitlab-ci-nebis-gate.yml) 的 job 合并进 `.gitlab-ci.yml`。

两个模板执行同一组离线门禁：

```bash
nebis remote team validate --dir . --explain --json
nebis doctor --skills --strict --json
nebis report --skill-admissions --provenance --json > admission-provenance.json
```

模板会先 `nebis init --scope project --json` 准备本地 project store（`report` 需要 store 读取 `ledger.jsonl`），并设置 `NEBIS_TEAM_DIR` 让 `doctor` 指向当前团队仓库。GitHub Actions 模板会把三条门禁的结果写成 Markdown 汇总到 `$GITHUB_STEP_SUMMARY`；GitLab CI 模板始终导出 `admission-provenance.json`（以及 `nebis-validate.json`、`nebis-doctor.json`）作为 job artifact。

> 如果团队使用私有 npm registry 或固定版本，请把模板中的 `npm install --global @nebis/nebis` 改为团队批准的版本/来源；门禁命令本身只读本地文件，不联网。

## 3. 本地 5 分钟验证（约 2 分钟）

在团队仓库根目录（或已 `init` 的项目目录）依次运行：

```bash
# 1) 存量技能冷启动：推导最小权限能力清单草稿（人工审阅后再锁定）
nebis skills draft-caps
nebis skills draft-caps --write

# 2) 锁定并校验本地技能（strict 预设下未锁定技能会触发拒绝；也支持 --file <mcp-tools.json> 锁定 MCP 工具防 Rug-Pull）
nebis skills pin --write
nebis skills verify

# 3) 离线编译 Tier 1 / Tier 2 宿主与原生协议策略（all 为 5 核心目标；all-extended 含 opencode/codex-rules/openshell-v1/mcp-cedar）
nebis export --policy-target all-extended --write
# 3b) 一站式 setup 或受控接线 Tier 1 宿主策略（默认预览；既有文件保留 .bak；--uninstall 仅移除托管项）
nebis setup --tool claude-code --preset strict --write
nebis export --tool codex --policy-target codex-rules --apply-host-policy --write

# 4) 同步运行 CI 的离线门禁，以及可选 CycloneDX 1.6 SBOM 与离线 Ed25519 DSSE 签名
nebis remote team validate --dir . --explain --json
nebis doctor --skills --strict --json
nebis report --skill-admissions --provenance --sbom --json > admission-provenance-sbom.json
# 可选：复用外部 Ed25519 私钥离线签发 DSSE 信封（严禁把私钥提交进仓库）
nebis report --skill-admissions --provenance --private-key /path/to/ed25519.pem --key-id ci-key-1 --json > admission-dsse.json

# 5) 可选：在 CI 中把 CycloneDX SBOM 交给外部 osv-scanner 扫描并将 SARIF 喂回 nebis（仅作 advisory 证据）
# osv-scanner scan --sbom admission-sbom.cdx.json --format sarif > osv.sarif
# nebis skills ingest --file osv.sarif --write

# 6) 事故止损、LKG 回滚与脱敏取证包
# nebis skills quarantine <name> --reason 'incident-123' --write   # 自动联动刷新已编译策略与宿主接线
# nebis skills rollback <name> --reason 'restore-lkg' --write      # 验真恢复上一锁定快照
# nebis skills forensics <name> --write                            # 导出脱敏离线取证 zip

# 7) 30 秒隔离演示完整闭环（临时目录，自动清理，不触碰当前项目）
nebis demo --mode control-plane --locale zh
```

成功判定：

- `nebis skills verify` 输出 `skill lock verified`，没有 drifted / missing / unpinned 项。
- `nebis export --policy-target all --write` 在 `<store>/policies/` 生成 5 个目标文件，并把 `policy:compiled` 写入账本；`doctor --skills --json` 的 `skillTrust.enforcementTier` 在存在 Tier 2 目标时为 `tier2-compiled-backends`。
- `admission-provenance.json` 中的 `provenance.format` 为 `nebis-admission-provenance/v1`（顶层是 `format: nebis.report` 的报告信封）。
- `nebis demo --mode control-plane` 只用于演示，不替代真实团队仓库、真实提交或真实拒绝记录。

## 4. 检查 `admission-provenance.json`

该文件是 `nebis report --skill-admissions --provenance --json` 的完整报告信封（顶层 `format: nebis.report`），是只读派生结果，不重新运行准入，也不包含技能正文、密钥或绝对路径；离线证明位于 `provenance` 字段。关键字段：

| 字段 | 含义 |
| --- | --- |
| `provenance.format` / `provenance.predicateType` | 固定为 `nebis-admission-provenance/v1` / `urn:nebis:attestation:skill-admission:v1` |
| `provenance.subject[]` | 最近一次可识别准入事件中的技能名、`packageDigest`、`skillSha256`（缺失时为 `null`） |
| `provenance.predicate.scope` | 账本作用域（`project` / `user`） |
| `provenance.predicate.preset` | 生成准入事件时生效的策略预设（缺失时为默认 `balanced`） |
| `provenance.predicate.policyHash` | 团队策略哈希或本地策略哈希（没有团队仓库且未提供哈希时可能为 `null`） |
| `provenance.predicate.teamId` | 团队清单 `id`，无团队时为 `null` |
| `provenance.predicate.decisions[]` | 每个技能的 `admission`（`admitted` / `denied` / `excluded` / `unknown`）与按字典序排序的 `reasons[]` |
| `provenance.predicate.generatedAt` | 生成时间（ISO-8601） |

可复制的检查命令：

```bash
node -e '
  const fs = require("node:fs");
  const report = JSON.parse(fs.readFileSync("admission-provenance.json", "utf8"));
  const p = report.provenance;
  if (!p || p.format !== "nebis-admission-provenance/v1") process.exit(1);
  console.log({
    format: p.format,
    preset: p.predicate.preset,
    policyHash: p.predicate.policyHash,
    subjects: p.subject.length,
    decisions: p.predicate.decisions.length,
  });
'
```

注意：`decisions` 为空只表示窗口内没有 `skill:admission` 账本事件（例如刚初始化、没有导出或拒绝），不表示“已证明安全”；`admission: admitted` 也只说明本次静态/策略准入通过，不证明运行时行为合规。

## 5. 退出码怎么读

CI 模板保留第一条失败命令的原始退出码，不在 CI 中重算规则或另造判定：

| 退出码 | 含义 | 常见原因与处理 |
| --- | --- | --- |
| `0` | 通过 | 三条离线门禁均成功；保存 `admission-provenance.json` 与汇总即可。 |
| `1` | 校验/运行失败 | `remote team validate` 发现仓库不合规（摘要不匹配、清单/页面错误、策略哈希漂移等）；按 JSON `errors[].code` / `file` 修复。 |
| `2` | 参数或环境错误 | 命令拼写/flag 错误、缺少 store（先执行 `nebis init --scope project`）、目录不存在等；修 CI 配置，不要当作策略拒绝。 |
| `3` | 策略拒绝（fail-closed） | `doctor --skills --strict` 发现隔离技能、本地 lockfile 漂移、运行违例或账本不一致，或 `export` 被 quarantine / 依赖闭包拒绝；按 `errorCode`、`reason` 与 `reasons[]` 处理。 |

> `validate` 自身以 `1` 表示“仓库校验未通过”，`doctor --strict` 以 `3` 表示策略拒绝，两者遵守既有 CLI 退出码约定。若同一次运行有多条失败，模板报告每条的退出码，并以第一个非零码结束 job。

## 6. 证据边界与试点记录

- **离线控制面**：所有检查只读本地文件与本地账本；不宣称运行时权限符合性，不检测通用 prompt-injection，也不把静态启发式发现当作攻击证明。
- **本地/演示不是真实采用**：`demo --mode control-plane`、仓库夹具和 CI 绿勾只能证明机制可工作，不能替代真实团队的仓库、提交与真实拒绝记录。
- **收集脱敏试点证据**：使用只读采集脚本生成可粘贴到[试用反馈表](../pilot-feedback-template.zh-CN.md)的脱敏行与 JSON 摘要：

  ```bash
  node scripts/collect-pilot-evidence.mjs --team-dir <团队仓库目录> --project-dir <项目目录> --team-alias <脱敏标签> --json
  ```

  输出会明确标记 `sanitized: true` 与 `realTeamRequired: true`，移除本机路径，记录 `policyHash`、`preset`、`enforcementTier`、拒绝退出码与原因码，并对比 `validate` 与 `doctor --skills` 的结论是否出现诊断漂移。它不会伪造真实试点，也不代替人工核对 CI 日志 / artifact / ledger 脱敏片段。
- **阶段门槛**：RFC-0003 / RFC-0005 的采用门槛与 RFC-0005 新增字段（`preset`、`dependencyClosure`、`provenance`）按[试用反馈表](../pilot-feedback-template.zh-CN.md)逐项收集；未收集到真实团队证据前保持“未验证 / 未达成”，不得写成已完成。
