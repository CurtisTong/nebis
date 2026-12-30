# SPEC-17：技能整包完整性、统一准入结果与防篡改审计链

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-17 |
| **状态** | 已完成（2026-12-26；实现见 `packages/cli/src/skill-package.ts`、`admission-result.ts`、`ledger.ts`、`evidence-trust.ts`） |
| **优先级** | P0（整包完整性、准入结果、账本链）+ P1（证据分级、多宿主一致性） |
| **关联** | [RFC-0003](./rfc-0003-agent-skills-trust-positioning.zh-CN.md) · [SPEC-15](./spec-15-per-skill-trust-report-and-unified-admission.zh-CN.md) · [SPEC-16](./spec-16-enterprise-governance-control-plane.zh-CN.md) · [调研备忘](./research-2026-12-26-agent-skills-security-community.zh-CN.md) |

## 1. 背景

外部审查与调研指出三项高优先级缺口，本 SPEC 在不新增顶层命令、不破坏旧清单/旧账本读取的前提下补齐：

1. 团队清单的 `sha256` 只覆盖 `SKILL.md`；`skills/<name>/` 下的脚本、引用文件或资源被替换不会触发摘要拒绝，而 `export` 把整个技能目录链接给宿主。
2. 各入口虽已共享 `diagnoseTeamSkills`，但缺少一个跨入口可比较的准入结果数据契约。
3. `ledger.jsonl` 只有“只追加”约定与尾部完整性修复，没有哈希链、序号或锚点；直接修改本地 JSON 行后仍会被视为正常审计。

同时补齐证据可信分级展示、跨宿主一致性 E2E 与 `Trust / Learn / Audit` 产品入口说明。

## 2. 整包摘要（`packageDigest`）

### 2.1 规范算法

对 `skills/<name>/` 递归收集普通文件（不跟随符号链接）：

- 拒绝技能根目录为符号链接、任意嵌套符号链接、特殊文件（FIFO/设备等）、不可读条目、越界真实路径；限制 512 个文件与 8 MiB 总量。
- 相对路径统一使用 `/` 分隔、按字节序排序。
- 每个文件取原始字节 `sha256`，拼接为 `sha256hex + "  " + path + "\n"`。
- 最终摘要为 `"sha256:" + sha256("nebis-skill-package/v1\n" + 上述拼接文本)`。
- 与 `skills-lock.json` v2 的整目录哈希语义一致：任一文件增删改都会改变摘要。

### 2.2 清单与策略字段

- `nebis-team.json` 的 `skills.<name>.packageDigest` 可选，格式 `sha256:<64hex>`；写入清单后自动进入 `canonicalReleaseDigest` 与 Ed25519 签名覆盖范围，修改摘要不重签会被 `signature-invalid` 拒绝。
- `policy.skills.requirePackageDigest` 可选布尔值；为 `true` 时缺少 `packageDigest` 拒绝为 `skill-package-digest-missing`。
- **SPEC-25 更新**：合并后的 `requirePackageDigest` 同样作用于继承父级技能；`diagnoseTeamSkills` 按有效策略重校父级技能摘要/整包/allow-deny/static。`skill:admission` ledger 追加 `contentDigests`（技能名 → 已准入 `SKILL.md` SHA-256）；导出/打包写链接或 zip 前复核同一摘要，准入后内容变化以 `team-content-changed` 拒绝，避免“准入内容 A、写入内容 B”的内容版本 TOCTOU。该检查不覆盖运行时宿主副本或运行中 Agent。
- 未声明 `packageDigest` 的旧清单保持可用，但信任报告标记 `packageCoverage: "skill-md-only"`；声明后为 `"package"`。
- 新原因码：`skill-package-invalid`、`skill-package-digest-mismatch`、`skill-package-digest-missing`，均属硬拒绝。
- `skills.<name>.packageDigest` 校验结果、`skillSha256`、`packageCoverage`、`packageFiles` 写入逐技能信任报告。
- Registry 发布时对已发布技能目录写入 `packageDigest`，`verifyRelease` 重算整目录摘要并拒绝额外文件、符号链接或摘要不匹配。

### 2.3 导出边界

- `export --pack` 在构建 zip 前对实际读取到的原始文件字节重算整包摘要，与准入报告的 `packageDigest` 不一致则拒绝打包，确保归档字节与验证字节一致。
- `export` 的目录符号链接在创建前后各复核一次整包摘要，发现变化则拒绝并移除链接。由于符号链接指向可变团队检出，链接建立后的本机外部修改仍无法仅靠链接模式消除；需要字节级封存时使用 `export --pack` 或将团队检出视为不可变输入（已写入 README 已知局限）。

## 3. 统一 `AdmissionResult`

`skill-trust.ts` 为每个 TrustReport（团队与本地）附加 `admissionResult`，字段稳定：

```js
{
  schema: 1,
  decision: "admit" | "deny",
  artifactDigest: "sha256:<hex>",   // 规范化后的逐技能产物摘要集合
  policyDigest: "<policyHash|null>",
  evidenceRefs: [],
  checks: [{ name, passed, reason? }],
  decisions: [{ skill, admission, artifactDigest, reasons }],
  timestamp: "<ISO-8601>"
}
```

`doctor --skills`、`export`、`export --pack`、自动导出与 `remote team validate` 复用同一结果，不再各自拼装判定字段。

## 4. Ledger 哈希链

- 所有通过 `appendLedger` 写入的新记录追加字段：`seq`（从 1 递增）、`eventId`（调用方传入时保留，否则生成 `evt-<seq>-<随机>`）、`prevHash`、`hash`。
- `hash = sha256("nebis-ledger/v1\n" + canonicalJson(record 去掉 hash))`，键排序稳定。
- 旧账本不迁移、不改写；首次链式追加前写入一条 `ledger:anchor`（`seq: 1`），保存旧字节数量、字节长度与 SHA-256，后续记录接在其后。锚点后的旧前缀被修改会报 `ledger-legacy-tampered`。
- `verifyLedgerIntegrity` 校验尾部、JSON 可解析、锚点、序号连续、`prevHash` 链、`hash` 内容、`eventId` 唯一；任何不一致返回 `ok: false`。
- `doctor` 在 `defects.ledgerIntegrity` 中报告链失败（`ERR_LEDGER_CHAIN`）并计入问题分组；`report --skill-admissions` 在链失败时以退出码 `3` 拒绝生成报告。
- 追加使用 `fsync`；并发写入仍由 store lock 串行化。

## 5. 证据可信等级

`evidence-trust.ts` 为 `proposal show` 提供展示层分级（不改变默认采纳语义）：

| 等级 | 含义 |
| --- | --- |
| `unseen` | 无观测记录 |
| `agent-claim` | 仅模型自述层 |
| `host-hook` | 宿主原生 hook 或插件采集 |
| `user-confirmed` | 人工明确确认层 |
| `replay-measured` | 独立脚本回放实测通过 |

`proposal show` 的 `evidenceProvenance[]` 增加 `tier`，并输出 `evidenceTrust: { highest, counts, replayVerified }`。

## 6. 多宿主一致性验证

新增 `packages/cli/test/e2e-host-consistency.mjs`：同一任务夹具分别通过 Claude Code、Cursor、Codex 原生 hook 路径执行，比较：

- 数据：队列记录 `outcome`、信号类型与计数、来源、会话；
- 行为：同一技能召回命中与计数器；
- 审计：同一团队技能准入决策、账本链校验与离线审计报告汇总一致。

## 7. 测试与文档

- 新增 `packages/cli/test/spec-17-trust-integrity.mjs` 覆盖整包摘要、旧清单兼容、策略强制、符号链接、签名绑定、准入结果、账本篡改/删除/旧前缀/并发追加与证据分级。
- 更新 `README.md` / `README.zh-CN.md`：新增 `Trust / Learn / Audit` 三个工作流入口与边界说明。
- 更新 `docs/team-git-repo.zh-CN.md` 与 `docs/README.md`。
