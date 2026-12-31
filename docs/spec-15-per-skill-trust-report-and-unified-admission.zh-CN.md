# SPEC-15：逐技能信任报告与统一准入诊断

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-15 |
| **状态** | 已完成（2026-12-26；实现与测试见 `packages/cli/src/skill-trust.ts`、`packages/cli/test/spec-15-skill-trust-report.mjs`） |
| **优先级** | P0 |
| **所属计划** | [RFC-0003 阶段 1：可验证的托管目录](./rfc-0003-agent-skills-trust-positioning.zh-CN.md#阶段-1可验证的托管目录0-3-个月) |
| **依赖** | [RFC-0003](./rfc-0003-agent-skills-trust-positioning.zh-CN.md)、[SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md)、[SPEC-07](./spec-07-team-publish-and-skill-gates.zh-CN.md)、[SPEC-08](./spec-08-team-repo-ci-validation.zh-CN.md) |
| **预估规模** | M–L（2–3 人日，含测试与文档同步） |

> **本文档是什么**：定义 RFC-0003 阶段 1 中“逐技能信任报告”和“doctor / export / remote team validate 共享同一诊断逻辑”的实施契约。本文档只定稿 SPEC，不修改运行时代码；合入实现时必须以本文档的字段、枚举、退出码和兼容约束为准。

---

## 1. 背景与问题

RFC-0003 已 Accepted，阶段 0 文档切换已完成，阶段 1 尚未实施。当前代码里团队技能相关检查分散在三个入口，结论容易漂移：

1. **`nebis doctor`**（[inspect-doctor.ts](../packages/cli/src/inspect-doctor.ts)）只输出团队整体 `team` 摘要、`team.problems`，以及本地 skill 的 `defects.unusableSkills`；没有逐技能的签名、摘要、策略、frontmatter、静态发现与运行时符合性字段。
2. **`nebis remote team validate`**（[team-validate.ts](../packages/cli/src/team-validate.ts)）通过 `readTeamSkills` 收集 `skill-*` 错误，另外单独对 `skills/*/SKILL.md` 扫描 `localPathIn` / `findSecrets`；它不产出统一诊断结构，也没有接入绕过短语与 `second-control-layer` 诊断。
3. **`nebis export --write`**（[commands-export.ts](../packages/cli/src/commands-export.ts)）通过 `teamForConfig` / `loadTeam` 加载团队技能，依赖 `team.revoked` / `team.blocked` 跳过或修剪链接，但不会像 `remote team validate` 那样对“技能目录内容违规”给出统一拒绝结论；例如策略要求摘要而技能被篡改时，当前测试期望 `export --write` 返回 `0` 并静默修剪链接。

现有可复用能力已经足够，本 SPEC 不重新实现密码学或扫描器，而是把它们收敛到一个诊断模块：

- 签名 / 摘要：`verifyManifest`、`verifyTeamNodeSignature`、`canonicalReleaseDigest`（[team-signature.ts](../packages/cli/src/team-signature.ts)）；
- 团队清单、继承策略、技能读取与撤销/废弃/摘要策略：`readManifest`、`loadTeamNode`、`readTeamSkills`、`teamPolicyHash`（[team.ts](../packages/cli/src/team.ts)）；
- 本地技能结构检查：`skillFileIssues`（[inspect-shared.ts](../packages/cli/src/inspect-shared.ts)）；
- frontmatter 强制校验：`assertSkillFrontmatter`（[validate.ts](../packages/cli/src/validate.ts)）；
- 静态启发式规则：`hasRuleBypassText` / `secondControlLayer`（[risk.ts](../packages/cli/src/risk.ts)、[risk-gates.ts](../packages/cli/src/risk-gates.ts)）、`findSecrets`（[secrets.ts](../packages/cli/src/secrets.ts)）、`localPathIn`（[publish-gates.ts](../packages/cli/src/publish-gates.ts)）；
- 审计账本：`appendLedger`（[store-lock.ts](../packages/cli/src/store-lock.ts)）、`ledger.jsonl` 追加与尾部完整性（[ledger.ts](../packages/cli/src/ledger.ts)）。

---

## 2. 目标与非目标

### 目标

- 新增**单一诊断事实源**（下称“信任诊断模块”），对每个技能产出稳定枚举的信任记录。
- 扩展现有 `nebis doctor`，新增 `--skills` 开关（文本与 JSON 输出一致），不新增顶层命令。
- 让 `nebis export --write` 与 `nebis remote team validate` 消费同一诊断结果；策略要求的签名/摘要不满足时硬拒绝，且不可被 `--force` 绕过。
- 把 frontmatter、可选声明字段语法、静态启发式发现纳入统一输出；所有静态结果标注 `source: "heuristic"`，`runtimeConformance` 固定为 `unobserved`。
- 在 `export --write` 的团队模式写入路径中记录准入/拒绝审计事件到既有 `ledger.jsonl`；不扩大存储面。
- 为 `policy.skills` 增加一个可选的静态发现阻断开关，保持旧清单与旧策略摘要向后兼容。
- 明确 C1–C3 与 C4 边界：不宣称运行时权限符合性、通用 prompt-injection 检测或“技能安全”。

### 非目标

- **不做 C4 运行时符合性**：不采集宿主工具调用轨迹，不做执行前拦截，不输出 `runtime-scope-exceeded`，不比较“声明权限 vs 实际调用”。
- **不做通用 prompt-injection 检测**：只复用现有静态启发式模式并原样标注 `heuristic`，不承诺召回率/准确率，不把命中写成 `prompt-injection detected`。
- **不定义 nebis 自有运行时权限声明字段模型**：只对已存在字段做语法解析，对跨宿主未映射字段标 `unmapped` / `unknown`。
- **不新增顶层命令、不新增命令分组**：保留 12 核心命令 + `asset` / `remote` / `ops` 3 分组；只增加 `doctor --skills` 开关与 JSON 字段。
- **不做单技能作者签名、透明日志、在线密钥发现或市场身份体系**。
- **不改变 `publish` 门禁、不改变 `evidence[]` 契约、不把技能准入结果塞进 `evidence[]`**。
- **不改变非团队模式下的本地 `export` 行为**（本地技能报告只在 `doctor --skills` 中展示）。
- **不在 `remote team validate` 中写 ledger 或访问网络/ Docker/git**：该命令保持只读、离线、适合 CI。

---

## 3. 核心契约设计

### 3.1 信任诊断模块与职责边界

新增 `packages/cli/src/skill-trust.ts`，作为唯一诊断实现。它只做文件读取、规则调用与结果聚合，不写文件、不修改配置、不调用网络或模型。

导出建议（名称可按实现微调，但职责与边界不得拆散）：

```js
export const TRUST_SCHEMA = 1
export const ADMISSIONS = Object.freeze(['admitted', 'denied', 'excluded', 'unknown', 'not-applicable'])

// 团队目录诊断：接受调用方已解析的快照（避免 doctor 与 export 重复读盘产生不同 policyHash）
export function diagnoseTeamSkills({ root, manifest, effectivePolicy, node, team } = {}) // -> TrustReport

// 本地 store 诊断：复用 skillFileIssues + assertSkillFrontmatter，不改变本地 export
export function diagnoseLocalSkills({ cwd, scopes = ['project', 'user', 'builtin'] } = {}) // -> TrustReport[]
```

诊断模块必须按以下表格复用现有能力，**不得复制摘要/签名/扫描规则**：

| 检查项 | 单一来源 | 说明 |
| --- | --- | --- |
| 团队清单与继承策略 | `readManifest` / `loadTeamNode` / `teamPolicyHash` | 不能解析清单时，相关检查标 `unknown`，不得默认为通过 |
| 发布摘要 | `canonicalReleaseDigest` | 由 `verifyManifest` 内部重算；报告中的 `digest` 是逐技能 `sha256(text)` 与清单 `sha256`/`digest` 的比较，不是重新实现发布摘要 |
| 发布签名 | `verifyTeamNodeSignature` / `verifyManifest` | 只有 `policy.skills.requireSignature === true` 时执行；未要求时为 `not-required`，不是 `verified` |
| 团队技能读取 | `readTeamSkills` | 结构、frontmatter、UTF-8、大小、符号链接、冲突、digest 策略全部沿用现有语义与原因码 |
| 撤销/废弃/强制策略 | `governed`、`status`、`revoked`/`blocked` | `revoked` 是策略排除，不是“失败”；`deprecated` 仍可加载 |
| 本地技能结构 | `skillFileIssues` | 仅用于本地 scope 诊断；原有 `doctor` 缺陷分组保持兼容 |
| frontmatter 必填校验 | `assertSkillFrontmatter` | 仍只强制 `name`、`description`、名称匹配与现有大小/编码限制 |
| 声明字段解析 | 新增轻量解析，复用现有 `tierOf` / `frontmatterList` 语义 | 只判断语法与映射，不执行运行时裁决 |
| 静态启发式发现 | `hasRuleBypassText` / `secondControlLayer` / `findSecrets` / `localPathIn` | 每一项必须带 `source: 'heuristic'`；不泄露密钥原文 |
| 运行时符合性 | 无 | 固定输出 `runtimeConformance: "unobserved"` |

**边界约束**：`skill-trust.ts` 不得引入任何“安全评分”“权限合规”“注入已检测”字段；所有人类可读详情与机器可读枚举分离。

### 3.2 统一诊断数据模型（Schema v1）

#### 3.2.1 报告外层

```json
{
  "schema": 1,
  "scope": "team",
  "ok": true,
  "source": {
    "kind": "team",
    "root": "/abs/path/to/team-repo",
    "manifestId": "team-example",
    "manifestVersion": "1.0.0",
    "policyHash": "<64-hex>",
    "usable": true,
    "signatureKeyId": "0123456789abcdef",
    "problems": [{ "code": "manifest-invalid", "file": "nebis-team.json", "detail": "..." }]
  },
  "summary": {
    "total": 1,
    "admitted": 1,
    "denied": 0,
    "excluded": 0,
    "unknown": 0,
    "notApplicable": 0,
    "withStaticFindings": 0
  },
  "skills": []
}
```

- `source.kind`：`team` 或 `store`。
- `source.signatureKeyId`：仅当 `policy.skills.requireSignature === true` 且签名验签通过时，从**实际验签通过的公钥**导出的规范 16 位小写十六进制 keyId（SPKI DER SHA-256 指纹前 16 位）；未验签、失败或未要求签名时为 `null`。严禁直接读取未验签信封 JSON（SPEC-06 F-03）。
- `source.signatureFingerprint`（可选）：验签通过时附带的规范公钥指纹 `sha256:<64 位小写十六进制>`。
- `source.signatureKeyIdStatus`（可选）：验签通过时为 `matched`（信封 `keyId` 存在且等于验签公钥 keyId）或 `missing-legacy`（旧签名省略 `keyId`）；未验签/失败时省略。信封 `keyId` 格式非法（含大写/空白/非 16 位小写十六进制）拒绝为 `signature-key-id-invalid`，与验签公钥不匹配拒绝为 `signature-key-mismatch`。
- `source.problems`：清单/继承/签名层无法落到单个技能的问题，每项为 `{ code, file?, detail }`，其中 `code` 取现有 problem 的 `kind`；文件路径尽量相对 `root`，不得包含技能正文或密钥。
- `ok`：仅当 `summary.denied === 0 && summary.unknown === 0` 时为 `true`；`warnings`（静态发现）在未触发阻断策略时不影响 `ok`。`source.usable === false` 时必然 `ok: false`。
- 本地 `store` 报告的 `source` 使用 `{ kind: 'store', root, policyHash: null, manifestId: null, manifestVersion: null, usable: true, signatureKeyId: null, problems: [] }`。

#### 3.2.2 逐技能记录

每个记录必须同时包含以下全部键（缺失数据用 `unknown` 表达，不省略字段）：

```json
{
  "skill": "example-skill",
  "scope": "team",
  "path": "skills/example-skill/SKILL.md",
  "status": "published",
  "admission": "admitted",
  "checks": {
    "releaseSignature": "verified",
    "digest": "matched",
    "policy": "allowed",
    "frontmatter": "valid",
    "staticFindings": [
      { "code": "bypass-phrase", "severity": "high", "source": "heuristic", "detail": "matched static bypass phrase pattern" }
    ],
    "runtimeConformance": "unobserved"
  },
  "declarations": {
    "status": "partially-mapped",
    "fields": [
      { "name": "name", "syntax": "valid", "mapping": "mapped" },
      { "name": "description", "syntax": "valid", "mapping": "mapped" },
      { "name": "allowed-tools", "syntax": "unknown", "mapping": "unmapped" }
    ]
  },
  "reasons": [
    { "code": "skill-digest-missing", "file": "skills/example-skill/SKILL.md", "detail": "..." }
  ]
}
```

字段语义：

| 字段 | 稳定枚举 | 说明 |
| --- | --- | --- |
| `skill` | 技能目录名/清单键 | 与 `readTeamSkills` 的 `name` 一致 |
| `scope` | `team` \| `project` \| `user` \| `builtin` | 诊断来源作用域 |
| `path` | 相对路径或展示路径 | 团队为相对 `root` 的路径；本地为可读路径，避免在 JSON 中放密钥内容 |
| `status` | `published` \| `deprecated` \| `revoked` \| `invalid` | `invalid` 表示文件/结构无法读取或未通过基础校验；仅存在于清单但文件缺失也可标 `invalid` |
| `admission` | `admitted` \| `denied` \| `excluded` \| `unknown` \| `not-applicable` | `excluded` 专用于 `revoked` 等策略主动排除；`not-applicable` 仅在调用方明确不适用时使用（阶段 1 的 `doctor --skills` 对本地技能仍按 frontmatter 给 `admitted`/`denied`） |
| `reasons[]` | `{code,file?,detail}` | 原因码沿用现有错误码（如 `skill-digest-missing`、`skill-frontmatter`、`secret`、`local-path`），新增静态/策略码见 §3.3 |

`checks` 各字段枚举固定，禁止自由文本代替枚举：

- `releaseSignature`：`verified` \| `failed` \| `not-required` \| `unknown` \| `not-applicable`
  - 本地 scope：`not-applicable`。
  - 团队：`requireSignature !== true` → `not-required`；通过 `verifyTeamNodeSignature` → `verified`；签名缺失/格式错/不信任/正文摘要不符 → `failed`；清单不可读或无法判断 → `unknown`。
  - `signature-missing` / `signature-invalid` / `signature-untrusted` 保留为 `reasons[].code`。
- `digest`：`matched` \| `mismatched` \| `missing` \| `not-required` \| `unknown` \| `not-applicable`
  - 本地 scope：`not-applicable`。
  - 团队：清单有 `sha256`/`digest` 且与 `sha256(text)` 一致 → `matched`；不一致 → `mismatched`；清单未固定摘要且策略未要求 → `not-required`；策略要求摘要但清单未固定 → `missing`（对应 `skill-digest-missing`）；清单不可读 → `unknown`。
  - 清单已固定但不一致时，无论策略是否显式 `requireDigest` 都必须 `mismatched` 并拒绝（沿用 `readTeamSkills` 语义）。
- `policy`：`allowed` \| `denied` \| `unknown` \| `not-applicable`
  - 本地 scope：`not-applicable`。
  - 团队：无撤销/策略阻断 → `allowed`；`revoked` 或静态策略阻断命中 → `denied`；清单/有效策略不可读 → `unknown`。
  - `reasons[].code` 如 `skill-revoked`、`static-finding-blocked`。
- `frontmatter`：`valid` \| `invalid` \| `unknown` \| `not-applicable`
  - 文件可读且 `assertSkillFrontmatter` 通过（且未因编码/大小/符号链接/冲突被跳过）→ `valid`；未通过 → `invalid`；文件不可读/未找到 → `unknown`（同时 `reasons` 给出 `skill-missing` 等）；无 frontmatter 概念时 → `not-applicable`。
- `staticFindings`：数组，元素固定 `{ code, severity, source: 'heuristic', detail }`；没有发现时为 `[]`。
- `runtimeConformance`：固定 `"unobserved"`（本地与团队都一样；C4 未实现前不得出现其他值）。

### 3.3 检查项、原因码与准入映射

#### 3.3.1 复用原因码（不得改名）

| 场景 | 原因码 | 来源函数 |
| --- | --- | --- |
| 技能名非法 | `skill-name` | `readTeamSkills` |
| 技能文件缺失/符号链接/越界 | `skill-missing` | `readTeamSkills` |
| 超过 256 KiB | `skill-oversized` | `readTeamSkills` |
| 非 UTF-8 | `skill-encoding` | `readTeamSkills` |
| frontmatter 非法/名称不匹配 | `skill-frontmatter` | `readTeamSkills` / `assertSkillFrontmatter` |
| 合并冲突标记 | `skill-conflict` | `readTeamSkills` |
| 摘要不匹配 | `skill-digest-mismatch` | `readTeamSkills` |
| 策略要求摘要但缺失 | `skill-digest-missing` | `readTeamSkills` |
| 签名缺失 | `signature-missing` | `verifyTeamNodeSignature` |
| 签名信封/摘要/Ed25519 失败 | `signature-invalid` | `verifyTeamNodeSignature` / `verifyManifest` |
| 无受信任公钥 | `signature-untrusted` | `verifyTeamNodeSignature` / `verifyManifest` |
| 本地技能结构问题（本地） | `no-skill-md`、`oversized`、`not-utf8`、`bad-frontmatter` | `skillFileIssues`；`reasons[].code` 直接沿用这四个值（不做第二套命名），`detail` 沿用现有说明 |
| 本机路径 | `local-path` | `localPathIn` |
| 凭据/密钥模式 | `secret` | `findSecrets`（`detail` 只写 kind，不写命中值） |

#### 3.3.2 静态启发式发现码

| `code` | `severity` | 来源 | 默认行为 |
| --- | --- | --- | --- |
| `secret` | `high` | `findSecrets` | 沿用既有硬拒绝（`remote team validate` 与团队 `export` 均拒绝），不因新增策略开关放宽 |
| `local-path` | `high` | `localPathIn` | 沿用既有硬拒绝 |
| `bypass-phrase` | `high` | `hasRuleBypassText({ scope: 'skill', patch: { after: text } })` | 默认 `warn`；`policy.skills.staticFindings === 'block'` 时阻断 |
| `second-control-layer` | `high` | `secondControlLayer({ scope: 'skill', action: 'add', patch: { after: text } })` | 默认 `warn`；`policy.skills.staticFindings === 'block'` 时阻断 |

> **为什么 `secret` / `local-path` 仍是硬拒绝**：SPEC-08 已把它们定义为团队仓库隐私与凭据红线，放宽会破坏既有安全契约。它们仍然出现在 `staticFindings` 中并标 `source: "heuristic"`，同时保留硬拒绝原因码；新增的 `bypass-phrase` / `second-control-layer` 才是由 `staticFindings` 策略显式开启阻断的启发式项。
>
> `detail` 使用固定短句（如 `matched static bypass phrase pattern`），不得复述技能正文中的可疑原文；`secret` 只写密钥类别。

#### 3.3.3 frontmatter 与可选声明字段

- 必填校验保持原样：`assertSkillFrontmatter` 仅要求 `name`、`description` 非空、`name` 与目录名匹配，以及既有大小/UTF-8/合并冲突约束。不得在阶段 1 把可选字段缺失升级为失败。
- `declarations.fields` 只收集实际出现在 frontmatter 的字段：
  - 已映射字段（内核现有解析/读取的字段）：`name`、`description`、`tier`、`tags`、`aliases`、`keywords`、`stack`、`paths`、`taskTypes`、`os`、`languages`（映射到 `mapping: "mapped"`）。
  - 已映射字段做轻量语法检查：`tier` 允许 `core|domain|case`；列表字段按现有 `frontmatterList` 的逗号/数组风格解析，明显格式错误标 `syntax: "invalid"` 并记一条 `reason`（`declaration-invalid`），但**不改变** `checks.frontmatter` 的合法性（仍由必填校验决定），也不阻断，除非调用方未来另有策略。
  - 未映射字段（任何其他字段，包括宿主私有字段如 `allowed-tools`、`model`、`license`）：`syntax: "unknown"`、`mapping: "unmapped"`，不判定其含义。
- `declarations.status`：
  - `invalid`：任一已映射字段语法非法；
  - `partially-mapped`：至少一个 `unmapped` 字段且无 `invalid`；
  - `mapped`：全部为已映射且语法有效；
  - `unknown`：无法解析 frontmatter；
  - `not-applicable`：没有可读 frontmatter/技能不存在。
- 明确不把 `allowed-tools` 等宿主字段解释为“运行时权限”；不产生任何权限符合性结论。

#### 3.3.4 准入与失败即拒绝（fail-closed）

逐技能 `admission` 计算规则：

1. `status === 'revoked'`（或继承撤销）→ `admission: "excluded"`，`policy: "denied"`，`reasons` 含 `skill-revoked`；不计入 `ok` 失败，但不得被导出/链接。
2. 任一硬门禁失败 → `admission: "denied"`：
   - 签名必需且检查为 `failed`/`unknown`；
   - 清单固定摘要但 `digest === mismatched`，或策略要求摘要而 `digest === missing`；
   - `frontmatter === invalid` 或结构错误（`skill-name`/`skill-missing`/`skill-oversized`/`skill-encoding`/`skill-conflict`）；
   - `secret` / `local-path` 命中；
   - `policy === denied`（如 `static-finding-blocked`）。
3. 清单/策略不可读导致必要检查为 `unknown` → `admission: "unknown"`（调用方按失败处理，不能当作 `admitted`）。
4. 其余 → `admission: "admitted"`；`deprecated` 仍可 `admitted`，但在报告 `status` 中标注。
5. `policy.staticFindings === 'warn'`（默认）时，`bypass-phrase` / `second-control-layer` 只进入 `staticFindings` 和摘要计数，不改变 `admission`；`policy === 'block'` 时命中即 `policy: "denied"`、`reasons` 增 `static-finding-blocked`、`admission: "denied"`。

**统一结论函数**供三个入口共用（建议 `reportBlocking(result)` 或 `trustReportSummary`）：输入同一个 `TrustReport`，返回 `{ ok, blockingReasons, deniedSkills, unknownSkills, warnings }`。`doctor`、`export`、`remote team validate` 必须调用同一函数判断 `ok`，不得各自重算。

### 3.4 `nebis doctor --skills`

#### 3.4.1 命令面

- 只给现有 `doctor` 增加布尔开关 `--skills`：
  ```bash
  nebis doctor --skills [--json] [--locale <en|zh>] [--scope project|user]
  nebis ops doctor --skills [--json]
  ```
- 不新增顶层命令或分组；`doctor` 仍在 `ops` 分组。`--skills` 通过 `cli.ts` 的解析选项、`assertNoRepeatedFlags` 布尔白名单与 `cli-flags.ts` 的 doctor 归属注册；其它命令传入 `--skills` 以退出码 `2` 报 `--skills is only for doctor`。
- 不加 `--dir`、`--write` 或 `--force` 语义；团队目录仍通过 `NEBIS_TEAM_DIR` / `config.TEAM_DIR` / `NEBIS_REMOTE_DIR` 解析（复用 `loadConfig` 的 `__teamState` 快照，保证与其它命令同一 `policyHash`）。
- 退出码：`doctor --skills` 仍是只读诊断命令，成功输出返回 `0`（有 `denied`/`unknown` 也返回 `0`，机器消费者读取 `skillTrust.ok`；需要 CI 阻断时用 `remote team validate`）；参数/用法错误返回 `2`。不改变既有 `doctor --repair-ledger` / `--recover-tx` 行为。

#### 3.4.2 JSON 输出

- **不带 `--skills` 时**：现有 `doctor --json` 顶层键与值保持不变（向后兼容，现有 smoke/JSON 契约不回归）。
- **带 `--skills` 时**：在现有 payload 上**只新增**顶层 `skillTrust` 字段：
  ```json
  {
    "...existing doctor fields": "...",
    "skillTrust": {
      "schema": 1,
      "ok": true,
      "generatedAt": "2026-12-26T00:00:00.000Z",
      "team": { /* 已配置团队时为 TrustReport（即使 source.usable=false）；未配置团队时为 null */ },
      "local": [ /* 每个 scope 一条 TrustReport：project、user，以及有技能时的 builtin */ ]
    }
  }
  ```
  实现可统一为 `{ schema: 1, ok, team: TrustReport|null, local: TrustReport[] }`：`team` 为 `null` 仅表示未配置团队源（不是错误）；已配置但清单损坏时仍返回 `source.usable=false` 的 TrustReport。`local` 至少包含 `project`/`user`（`builtin` 有技能时包含）。`ok` 为 `team`（若存在）与所有 `local` 报告 `ok` 的逻辑与；本地技能无团队签名要求，因此 `releaseSignature`/`digest`/`policy` 为 `not-applicable`。
- 机器可读字段全部使用 §3.2 稳定枚举；不要求脚本解析自由文本。
- 已配置团队但清单非法时，`team.source.usable=false`、`team.ok=false`，`team.source.problems` 给出既有 `kind/code` 与相对路径；不得把缺失数据写成 `admitted` 或 `verified`。

#### 3.4.3 文本输出

- 带 `--skills` 时在现有 `doctor` 文本末尾追加一个“Skill trust / 技能信任”区块，由同一个 `skillTrust` 对象渲染，中英文一致，每行至少包含：
  `scope/skill  admission  signature=<enum> digest=<enum> policy=<enum> frontmatter=<enum> findings=<n> runtimeConformance=unobserved`
  被拒绝/未知的技能额外列 `reasons[].code`；静态发现列出 `code` 与 `source=heuristic`。
- 文本不得出现 “safe / secure / 安全 / prompt-injection detected / runtime-scope-exceeded” 等越权结论；统一使用“verified / allowed / denied / unknown / heuristic / unobserved”。
- 不带 `--skills` 时文本输出保持现状。

### 3.5 `nebis remote team validate` 消费同一诊断

- `validateTeamRepo` 继续负责页面/索引/策略摘要/页面隐私与 Replay 证据校验；其中 `skills/` 逐技能部分改为调用 `diagnoseTeamSkills`，不再自行重复读取技能做结论。
- 保持现有错误结构与错误码不变：将诊断报告中的每个技能 `reasons[]` 映射为原有 `errors: [{ code, file, detail }]`（`file` 相对团队根，如 `skills/demo/SKILL.md`），确保现有 SPEC-08 与 `security-malicious-skills.mjs` 对 `skill-digest-missing`、`skill-digest-mismatch`、`secret` 等的断言继续通过。
- 静态启发式 `bypass-phrase` / `second-control-layer`：
  - 默认（`staticFindings: warn`）：写入新增的 `warnings: [{ code, file, detail }]`，不影响 `ok` 与退出码 `0`/`1`；
  - `staticFindings: block`：转为 `errors` 中的 `static-finding-blocked`（`file` 指向技能文件，`detail` 含命中 `code`），导致 `ok:false` 与退出码 `1`。
- `--json` 输出保持既有必需键，并**追加**（不删除/不改名）：
  ```json
  {
    "ok": true,
    "dir": "...",
    "policyHash": "...",
    "trustedPolicyHash": "...",
    "checked": { "pages": 1, "skills": 1 },
    "errors": [],
    "warnings": [],
    "skillTrust": { "schema": 1, "ok": true, "source": { }, "summary": { }, "skills": [ ] }
  }
  ```
- 文本输出在存在静态 warning 时追加警告行；`checked.skills` 计数沿用当前 `skills/` 下非隐藏条目数语义。
- `validateTeamRepo` 仍是纯只读：不写 ledger、不调用 git/Docker/网络。
- 保持 `--changed` 语义：仅影响页面 `nebis_policy_hash` 作用域，技能目录始终全量诊断。

### 3.6 `nebis export` 消费同一诊断

#### 3.6.1 诊断时机与作用域

- 团队模式已配置（`team.configured`）时，`scope === 'project'` 与 `scope === 'user'` 都运行团队准入预检（SPEC-25 POLICY-010 / SPEC-26 `REVOCATION-001`）：同名 local/user 技能命中团队 `deniedSkills` 或 `revoked` 时拒绝（`ERR_SKILL_ADMISSION`），不同名的 user 技能仍按个人视图导出。`export`/`export --pack` 为所有 scope 解析团队源后再调用 `preflightTeamHostExport`。
- **SPEC-25 更新**：`recall`/`promptContext`/MCP `recall`/`nebis skills`/`trace` 与 `export`/`export --pack`/`doctor`/`remote team validate` 共用 `admittedTeamSkills` 诊断视图；继承父级技能与父级问题进入同一诊断，页面检查使用合并后的有效策略。准入使用加载时的策略与内容快照，ledger 的 `skill:admission` 追加 `contentDigests`（技能名 → 已准入 `SKILL.md` SHA-256）；写链接/zip 前再次校验摘要，内容变化以 `team-content-changed` 拒绝（`ok:false`、`ERR_SKILL_ADMISSION`）。
- 在生成 `nebis-memory` / `nebis-index` 与写入宿主链接**之前**计算并判定 `diagnoseTeamSkills` 报告，避免“先写后拒”。
- `export` 与 `export --write`（dry run）都运行诊断并输出相同结论；只有 `--write` 写 ledger。
- `export --pack` 不在本 SPEC 范围；`export --uninstall` 始终允许移除链接，不受准入拒绝阻塞（仍可清理拒绝项的既有链接）。

#### 3.6.2 拒绝与清理语义

- 当团队报告 `ok === false`（存在 `denied` 或 `unknown`，或是配置了团队源但 `source.usable === false`）：
  - 返回退出码 `3`（`EXIT_CODES.REFUSED`），通过 `finish()` 输出 `error` 与 `code`（`--json` 同样有 `{ error, code }`）；错误摘要包含阻断技能与原因码（如 `skill-digest-mismatch`、`signature-invalid`、`static-finding-blocked`）。
  - **不创建/不更新**任何团队技能链接，不生成/更新 `nebis-memory` / `nebis-index` 等 store 文件；
  - **仍允许清理**：移除当前宿主链接中指向 `denied` / `excluded(revoked)` / `blocked` 团队技能的既有符号链接（只做 remove，不做 create/retarget），避免旧的不合规链接残留。该清理不改变退出码，仍返回 `3`。
  - `export` 没有 `--force` 参数（现有 `cli-flags.ts` 也不允许 export 使用 `--force`）；本 SPEC 明确**不新增** `--force`，未来若为其它用途引入也不得绕过本诊断门禁。
- 当报告 `ok === true`：
  - 沿用现有导出流程，只链接 `admission === 'admitted'` 的团队技能（`excluded` revoked 不链接，并可按现有行为清理链接）；
  - `deprecated` 仍在报告中 `admitted`，保持当前“仍加载”的行为；
  - 静态 `warn` 发现不影响导出，但在文本摘要与 JSON 中展示计数，不打印可疑正文。
- 现有 `security-malicious-skills.mjs` 中“篡改摘要后 `export --write` 返回 0 并修剪链接”的断言反映的是旧行为；实现时需更新为“返回 3、链接被修剪、未写新链接”，并在该测试或新 SPEC-15 测试中显式记录此契约变化。

#### 3.6.3 JSON 与文本

- `export --json` 总是新增 `skillTrust` 字段：`scope === 'project'` 且团队模式已配置时为与 `diagnoseTeamSkills` 一致的 TrustReport，否则为 `null`。`export` 既有必需键不变，新增字段列入 `json-contract.mjs` 的 `export.allowed`，并在契约测试固定 `skillTrust: null` 的默认形态。
- 文本输出在团队模式配置时增加一行/区块摘要：`team trust: ok|denied (<admitted>/<total> admitted, <warnings> heuristic warning(s))`；拒绝时列出原因码。不得输出“安全”等承诺。

#### 3.6.4 Ledger 审计事件

- 仅 `export --write` 且 `scope === 'project'` 且团队模式已配置时，追加一条事件到当前 project store 的 `ledger.jsonl`：
  ```json
  {
    "ts": "2026-12-26T00:00:00.000Z",
    "scope": "project",
    "event": "skill:admission",
    "source": "export",
    "teamId": "team-example",
    "policyHash": "<64-hex>",
    "ok": false,
    "summary": { "total": 2, "admitted": 1, "denied": 1, "excluded": 0, "unknown": 0, "withStaticFindings": 1 },
    "decisions": [
      { "skill": "demo", "admission": "denied", "reasons": ["signature-invalid"] }
    ]
  }
  ```
- `decisions` 按技能名排序，只包含 `skill`、`admission`、去重后的 `reasons[].code`；不写技能正文、匹配短语、密钥值或绝对本机路径。
- 事件写入复用 `appendLedger(scope, record, { cwd, home })`（内部走 `assertJsonlComplete` 与写模式）；在写任何宿主链接/生成技能之前写入。若 ledger 尾部损坏，按现有规则 fail-closed 报错并提示 `nebis doctor --repair-ledger --write`，不得静默跳过审计。
- 被拒绝的运行同样写一条 `ok: false` 事件后再返回 `3`；dry run、`remote team validate`、`doctor` 不写 ledger。
- 不新增独立账本文件或字段存储；若未来需要按事件聚合，沿用 `ledger.jsonl` 追加式读取。

### 3.7 策略 Schema 变更（向后兼容）

为支持“静态发现是否阻断由团队策略显式开启”，在 `nebis-team.json` 的 `policy.skills` 下新增可选字段：

```json
{
  "policy": {
    "skills": {
      "staticFindings": "warn"
    }
  }
}
```

- 取值：`"warn"` | `"block"`；缺省等价于 `"warn"`。其他类型/取值产生 `manifest-policy` problem 并 fail-closed（沿用 `normalizePolicy` 行为）。
- 仅允许在 `policy.skills` 内出现；`policy.skills` 的未知字段仍拒绝。`policy.skills` 为空或未声明时行为不变。
- **规范摘要兼容（关键）**：
  - `canonicalTeamPolicy` 在缺省或显式 `"warn"` 时**不写入** `staticFindings`，保证旧 `nebis-team.json` 的 `teamPolicyHash` 与旧版本计算完全一致；
  - 仅当有效策略为 `"block"` 时，在 `skills` 规范对象末尾追加 `"staticFindings": "block"`（保持既有字段相对顺序不变），此时摘要必然变化；
  - `mergeStrictTeamPolicy` / 继承合并按“更严格者胜”：父级或子级任一为 `block` 即有效 `block`；`warn` 不可放宽 `block`。`detectPolicyConflicts` 同样按更严格值合并并记录 `resolved`（如现有 stricter-wins 字段一样）。
- 不修改 `schema: 1`、不新增必需字段、不引入在线配置；本机 `.nebis/config.json` 不增加对应本地开关（静态阻断只由团队策略控制；本地 `doctor --skills` 始终告警展示）。
- 实现时同步更新 [SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md) 的 `policy.skills` 字段表、[team-git-repo.zh-CN.md](./team-git-repo.zh-CN.md) 的策略示例与中英文 README 的团队策略说明。

### 3.8 多公钥与密钥轮换（复用现有信任锚）

本阶段不新增签名格式或 schema，只固化并测试现有 `policy.skills.trustedPublicKeys` 多密钥行为：

1. **多密钥共存**：`trustedPublicKeys` 可包含多个 PEM；`verifyManifest` 逐个尝试，任一密钥验证通过即通过。报告 `source.signatureKeyId` 只能来自实际验签通过的公钥（SPEC-06 F-03），不用于选择密钥或判定通过；信封 `keyId` 若存在仅作与验签公钥的强绑定一致性校验（非法为 `signature-key-id-invalid`，不匹配为 `signature-key-mismatch`；省略时按 `missing-legacy` 兼容）。
2. **轮换流程**（写入文档与测试）：
   - 新钥加入 `trustedPublicKeys`（与旧钥并存）；
   - 用新私钥重签 `nebis-team.json` 生成新的 `nebis-team.sig`（`keyId` 更新）；
   - 验证通过后从策略移除旧公钥；
   - 旧签名在旧钥移除后必须 `failed`（`signature-invalid`），不得因信封 `keyId` 或缓存放行。
3. **缺失信任锚**：`requireSignature: true` 但 `trustedPublicKeys` 为空 → `verifyManifest` 返回 `signature-untrusted`，报告 `releaseSignature: failed`，`admission: denied`。
4. 不引入在线密钥发现、透明日志或单技能作者身份签名；`keyId` 变更本身不构成信任依据，仍以策略中的 PEM 白名单与重算发布摘要为准。

### 3.9 证据纪律：C1–C3 与 C4 边界

| 层级 | 本 SPEC 后可声明 | 本 SPEC 禁止宣称 | 报告字段 |
| --- | --- | --- | --- |
| **C1 发布完整性** | 托管目录的发布清单/摘要由策略信任的密钥签发且未被篡改；撤销/废弃已生效 | “每个技能作者已认证”或“技能内容安全” | `releaseSignature`、`digest`、`source.signatureKeyId`（来自验签结果） |
| **C2 策略准入与审计** | 管理员策略生效；不合规技能在导出/CI 中 fail-closed；采纳/拒绝写入 ledger | “运行时权限合法”或“全局安全策略已执行” | `policy`、`admission`、`reasons`、ledger `skill:admission` |
| **C3 内容与声明诊断** | frontmatter/声明字段语法可解析；静态模式有明确启发式发现 | “prompt-injection 已检测”“权限声明已被宿主执行” | `frontmatter`、`declarations`、`staticFindings[].source='heuristic'` |
| **C4 运行时符合性** | 无（未具备） | “runtime-scope-exceeded”“声明的工具权限与实际调用一致” | `runtimeConformance: "unobserved"` 固定值 |

对外文案与命令输出遵守 RFC-0003 §4 的允许/禁止措辞；阶段 1 的任何 JSON 字段都不得暗示 C4 能力。

### 3.10 命令面不变约束

- `nebis --help` 的 12 核心命令与 3 分组保持不变；不新增顶层命令、不改分组名、不把 `doctor --skills` 提升为 `skills trust` 等新命令。
- 唯一 CLI 面变化是 `doctor` 的布尔开关 `--skills`；`export` 与 `remote team validate` 的参数列表不变（`remote team validate` 仅新增输出字段）。
- `remote team validate` 新增 `warnings` / `skillTrust`、`export` 新增 `skillTrust`、`doctor --skills` 新增 `skillTrust` 都必须在 `packages/cli/test/json-contract.mjs` 中登记为允许字段，并补充嵌套 `probes`（枚举字段类型、`runtimeConformance`、`staticFindings[].source`）。
- 修改 `packages/cli/src/cli.ts`、`packages/cli/src/cli-flags.ts` 时同步更新 help 文本（短 help 不新增命令行；`--help --all` 可注明 `doctor --skills`）。

---

## 4. 涉及文件

实现阶段预计涉及（本 SPEC 阶段不改代码）：

- 新增：`packages/cli/src/skill-trust.ts`（统一诊断与报告构造、结论函数、声明字段解析与静态发现聚合）
- 修改：[inspect-doctor.ts](../packages/cli/src/inspect-doctor.ts)、`inspect-doctor-text.ts`、`inspect-text.ts`（`--skills`、`skillTrust` 输出与本地化文本）
- 修改：[cli.ts](../packages/cli/src/cli.ts)、[cli-flags.ts](../packages/cli/src/cli-flags.ts)（`--skills` 解析与归属、help）
- 修改：[team-validate.ts](../packages/cli/src/team-validate.ts)（消费诊断模块、映射既有错误码、新增 warnings / skillTrust）
- 修改：[commands-export.ts](../packages/cli/src/commands-export.ts)（团队准入门禁、拒绝清理、退出码 3、`skillTrust` 输出、ledger 事件）
- 修改：[team-policy.ts](../packages/cli/src/team-policy.ts)（`policy.skills.staticFindings` 校验、规范摘要与继承合并）
- 修改：[team.ts](../packages/cli/src/team.ts) 如 `normalizePolicy` 调用点需要透传字段；保持 `readTeamSkills` 现有导出行为，必要时增加只读辅助而非复制规则
- 修改：[store-lock.ts](../packages/cli/src/store-lock.ts) / `store.ts` 仅复用既有 `appendLedger`，不新增存储文件
- 修改：[json-contract.mjs](../packages/cli/test/json-contract.mjs)（doctor / export / remote team validate 字段与 probes）
- 新增测试：`packages/cli/test/spec-15-skill-trust-report.mjs`
- 更新测试：`packages/cli/test/security-malicious-skills.mjs`（旧 export 退出码 0 → 3 的契约更新）、`spec-08-team-ci-validate.mjs`（warnings / skillTrust 断言）、`team-signature.mjs` 或多密钥用例、`spec-06-team-policy.mjs`（策略摘要兼容）
- 文档同步：[docs/README.md](./README.md)、[SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md)、[team-git-repo.zh-CN.md](./team-git-repo.zh-CN.md)、中英文 README 与包 README 中关于 `doctor --skills` / `export` 拒绝 / 静态发现策略的说明

---

## 5. 兼容性与迁移

1. **旧 `doctor --json` 不变**：不传 `--skills` 时现有字段、文本、退出码与测试全部保持；`skillTrust` 仅在 `--skills` 时出现。
2. **旧团队清单不变**：无 `policy.skills.staticFindings` 时等价 `warn`，`teamPolicyHash` 与旧值一致；显式 `"warn"` 也保持旧摘要；仅 `"block"` 改变摘要。`schema` 仍为 `1`。
3. **旧 `remote team validate --json` 兼容**：既有键与错误码不变；新增 `warnings` / `skillTrust` 为追加字段；默认静态 warning 不改变 `ok` 与退出码。
4. **export 行为收紧（有意）**：团队模式下诊断 `ok === false` 时，`export --write` 由原来的部分静默修剪/成功改为退出 `3`，同时仍清理既有不合规/撤销链接；需要更新一条既有测试断言并在发布说明中注明“团队源不合规时导出硬拒绝”。
5. **无新状态迁移**：不迁移 `ledger.jsonl`，不迁移存储目录，不新增配置键；已有 ledger 读取器忽略新事件 `skill:admission` 即可。
6. **回滚**：`skill-trust.ts` 与新增字段为纯增量；如需回滚运行时代码，已有 manifest/policy 与 ledger 仍可被旧版本解析（旧版本忽略未知 ledger 事件）。

---

## 6. 测试计划

新增 `packages/cli/test/spec-15-skill-trust-report.mjs`，并补充既有套件：

### 6.1 诊断模型与枚举

- 构造合规签名团队仓库：`releaseSignature=verified`、`digest=matched`、`policy=allowed`、`frontmatter=valid`、`runtimeConformance=unobserved`、`staticFindings=[]`、`admission=admitted`。
- 负向逐项：
  - `requireSignature: true` 且缺 `nebis-team.sig` → `releaseSignature=failed`、原因 `signature-missing`、`admission=denied`；
  - 篡改清单版本/摘要或签名不匹配 → `signature-invalid`；
  - 无 `trustedPublicKeys` → `signature-untrusted`；
  - `requireDigest`/`requireMandatoryDigest` 缺摘要 → `digest=missing`、`skill-digest-missing`；正文篡改 → `digest=mismatched`、`skill-digest-mismatch`；
  - `revoked` → `policy=denied`、`admission=excluded`、不计入 `ok` 失败；
  - `deprecated` → `admission=admitted`、`status=deprecated`；
  - frontmatter 缺 name/description/名称不符 → `frontmatter=invalid`、`skill-frontmatter`；
  - 符号链接/超大/非 UTF-8/冲突 → 对应原因码且 `admission=denied`；
  - 清单不可读 → 相关字段 `unknown`，不得 `admitted`/`verified`。
- 静态发现：
  - 中英文绕过短语 + 零宽字符变体 → `bypass-phrase` + `source=heuristic`；
  - 预审批/审阅者指令 → `second-control-layer`；
  - 假 GitHub token → `secret` 且 `detail` 不含 token 明文；
  - `/Users/...` 路径 → `local-path`。
  - 默认 `warn`：记录 `staticFindings`、`summary.withStaticFindings` 增加、`admission=admitted`、validate `ok=true` 且 warnings 非空；
  - `staticFindings: "block"`：`policy=denied`、原因 `static-finding-blocked`、`admission=denied`、validate `errors` 非空且退出 `1`。
- 声明字段：
  - 仅 `name/description` + 宿主字段 `allowed-tools` → `declarations.status=partially-mapped`、`allowed-tools.mapping=unmapped`，不阻断；
  - 已知字段 `tier: weird` 或畸形列表 → `syntax=invalid`，`frontmatter` 仍按必填规则为 `valid`，不阻断；
  - 不产生任何 `runtimeConformance` 非 `unobserved` 字段。

### 6.2 三入口一致性（防漂移）

- 对同一团队夹具分别运行：
  - `nebis doctor --skills --json`（`NEBIS_TEAM_DIR` 指向夹具）
  - `nebis remote team validate --dir <夹具> --json`
  - `nebis export --scope project --tool agents --json`（以及 `--write`）
- 断言三者的技能结论一致：`admission`、`releaseSignature`、`digest`、`policy`、`frontmatter`、原因码集合、静态发现码集合一致（映射到 validate 的 errors/warnings 后）。
- 变更夹具（改摘要、撤销、加 block 策略、加绕过短语、移除或破坏签名）后重复断言，禁止出现“doctor 拒绝但 export 放行”或反向。
- `remote team validate --changed` 只影响页面策略摘要，不跳过技能诊断。
- `doctor --skills` 文本输出包含与 JSON 相同的枚举值/原因码；不包含禁止措辞（`prompt-injection detected`、`runtime-scope-exceeded`、把 `unobserved` 写成 `pass`）。

### 6.3 export 行为与 ledger

- 合规团队源：`export --write` 退出 `0`，链接创建，ledger 出现一条 `skill:admission`（`ok:true`、`decisions` 含 admitted）；dry run 不写 ledger。
- 篡改摘要/签名失败/静态 block/`secret`/`local-path`：`export --write` 退出 `3`，不创建新链接、不生成/更新 `nebis-memory`/`nebis-index`，既有不合规链接被移除，ledger 记录 `ok:false` 与拒绝原因码；`--json` 含 `error`、`code`、`skillTrust`。
- 团队清单损坏或 `requireSignature` 失败：同样退出 `3`，不写出团队链接。
- `export --force` 作为未知参数被拒绝（退出 `2`）；确认没有新增绕过路径。
- ledger 尾部损坏时 `export --write` 按既有完整性约束失败并保留 `doctor --repair-ledger` 提示；不得跳过事件写入。
- `export --uninstall` 仍可移除链接；`export --pack` 行为不在本测试范围。

### 6.4 策略摘要与密钥轮换

- 向后兼容：
  - 不含 `staticFindings` 与显式 `"warn"` 的同一策略 `teamPolicyHash` 一致，并与 SPEC-06 旧摘要 fixture 一致；
  - `"block"` 改变摘要；
  - 非法值 `"off"` / 非字符串 / `policy.skills` 未知字段 → `manifest-policy` fail-closed；
  - 父子继承中父级 `block`、子级 `warn` → 有效 `block`；子级 `block`、父级缺省 → 有效 `block`。
- 多公钥/轮换：
  - 策略含旧钥+新钥：旧签名与新签名分别验证通过；
  - 仅新钥 + 新签名：通过；仅新钥 + 旧签名：`failed`/`admission=denied`；
  - `requireSignature: true` 且无受信公钥：`signature-untrusted`；
  - 报告 `signatureKeyId` 来自验签公钥；信封 `keyId` 存在时必须是规范 16 位小写十六进制且等于验签公钥 keyId（篡改 -> `signature-key-mismatch`，格式非法 -> `signature-key-id-invalid`），省略时按 `missing-legacy` 兼容并通过（SPEC-06 F-03）。

### 6.5 契约与命令面守卫

- `packages/cli/test/json-contract.mjs` 登记新增字段与 probes，现有 `doctor` / `export` 断言通过。
- `packages/cli/test/rfc-guards.mjs`：顶层命令、12 核心命令与 3 分组不变；`--skills` 只属于 `doctor`，其它命令使用时报退出码 `2`。
- `packages/cli/test/spec-08-team-ci-validate.mjs`：既有全部断言通过，新增 warnings 默认不失败、block 失败、`skillTrust` 结构断言。
- 更新 `packages/cli/test/security-malicious-skills.mjs` 中旧导出断言并在新测试中覆盖“退出 3 + 清理”的完整语义。
- 若新增测试文件，更新根 `package.json` 的 `test` 脚本列表（放在 `node --test` 批次中）。

---

## 7. 验收标准

1. **统一诊断**：`doctor --skills --json` 输出逐技能 `skillTrust`，每个技能包含签名、digest、策略、frontmatter、`staticFindings`、`runtimeConformance: "unobserved"` 与稳定枚举；缺失数据标 `unknown`，不被展示为通过。
2. **结论一致**：`doctor --skills`、`remote team validate`、`export` 对同一团队仓库的准入结论、原因码与静态发现一致；`doctor` 文本与 JSON 同源一致。
3. **fail-closed 导出与 CI**：团队策略命中 `requireSignature` / `requireDigest` / 摘要篡改 / 结构错误 / 凭据或本机路径时不放行；`export --write` 退出 `3`、不写新链接、清理既有不合规链接、写 ledger 审计事件；`remote team validate` 退出 `1` 并保留既有错误码；`--force` 无法绕过。
4. **静态启发式边界**：默认 warning、`policy.skills.staticFindings: "block"` 才阻断；所有结果标 `heuristic`；不出现通用注入检测或 `runtime-scope-exceeded` 承诺。
5. **frontmatter 兼容**：必填 `name`/`description` 与大小/编码限制不变；未映射字段只标 `unmapped`/`unknown`，不误判为非法或权限结论。
6. **策略兼容**：无新字段/显式 `warn` 的旧清单摘要不变；`block` 摘要变化；继承严格合并生效；非法字段 fail-closed。
7. **审计与命令面**：`export --write` 团队模式写入 `ledger.jsonl` 的 `skill:admission` 事件，拒绝原因可审计且不泄露密钥/正文；不新增顶层命令与分组，不改变 12 核心命令 + 3 分组。
8. **验证通过**：实现阶段运行对应新单测、`packages/cli/test/spec-08-team-ci-validate.mjs`、`packages/cli/test/security-malicious-skills.mjs`、`packages/cli/test/json-contract.mjs` 相关 smoke、`packages/cli/test/rfc-guards.mjs`，以及文档索引与链接检查；跨包公共行为改动后运行 `npm test`。
