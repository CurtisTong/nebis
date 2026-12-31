# SPEC-16：企业内化治理控制面（策略扩展、离线审计导出与宿主导出预检）

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-16 |
| **状态** | 已实现（2026-12-26；实现与测试见 `packages/cli/src/skill-admission.ts`、`packages/cli/src/skill-admission-audit.ts`、`packages/cli/test/spec-16-stage2-governance.mjs`）。RFC-0003 §6 阶段 1→2 采用门槛仍未由真实试点/反馈清单证明（见 §4），不得将代码合入等同于门槛达成或阶段 2 已采用 |
| **优先级** | P1（阶段 2 第一篇；在阶段 1→2 门槛满足后实施） |
| **所属计划** | [RFC-0003 阶段 2：企业内化执行末端](./rfc-0003-agent-skills-trust-positioning.zh-CN.md#阶段-2企业内化执行末端3-9-个月) |
| **依赖** | [RFC-0003](./rfc-0003-agent-skills-trust-positioning.zh-CN.md)、[SPEC-15](./spec-15-per-skill-trust-report-and-unified-admission.zh-CN.md)、[SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md)、[SPEC-07](./spec-07-team-publish-and-skill-gates.zh-CN.md)、[SPEC-08](./spec-08-team-repo-ci-validation.zh-CN.md) |
| **预估规模** | L–XL（3–5 人日，含测试、模板与文档同步） |

> **本文档是什么**：定义 RFC-0003 阶段 2 的“企业内化治理轻量级控制面（本地执行末端）”实施契约，包括团队策略扩展、离线审计导出、CI 集成模板、宿主导出前预检，以及阶段 1→2 采用门槛的验证方式。实现必须以下文的字段、枚举、退出码、兼容约束和采用门槛为准；代码实现与测试只证明机制，不替代 §4 的真实试点证据。

---

## 1. 背景与问题

RFC-0003 已 Accepted，阶段 0 文档切换完成，阶段 1 已通过 [SPEC-15](./spec-15-per-skill-trust-report-and-unified-admission.zh-CN.md) 实现：`doctor --skills` 输出逐技能信任报告，`export` 与 `remote team validate` 消费同一诊断结论，团队策略已有 `requireDigest` / `requireMandatoryDigest` / `requireSignature` / `trustedPublicKeys` / `verification` / `verificationRules` / `staticFindings`，`export --write` 已向 `ledger.jsonl` 写入 `skill:admission`。

从“有诊断”走到“企业内化治理的本地执行末端”，仍有四个明确缺口：

1. **策略只有硬锚点，没有运营级准入与豁免留痕**：`trustedPublicKeys` 只能表达信任公钥，不能表达“本团队只允许这些技能 / 明确拒绝这些技能 / 明确拒绝已泄露的签名者”；`staticFindings: "block"` 一旦开启，无法按技能和发现码记录经审批的例外；也没有可审计的审批/豁免记录。
2. **审计事件只写入、未形成可交付报告**：`ledger.jsonl` 已有 `skill:admission` 事件，但没有离线聚合视图；团队无法把一个可交付的采纳/拒绝/覆盖报告交给管理员或审计人员，只能手读 JSONL。
3. **CI 模板未固化机器可读产物**：现有 [team-repo-pr-gate.yml](./templates/team-repo-pr-gate.yml) 只调用文本模式的 `remote team validate`，没有把 `--json`（其中含 `skillTrust`）留作 CI artifact，也没有把“退出码决定阻断、报告只做呈现”的边界写死。
4. **宿主导出入口尚未全部经过同一预检**：`export --write` 已做团队准入，但 `export --pack --write`、`add` / `proposal accept` / `reflect` 自动导出以及回滚后的 `nebis-memory` 刷新等会写入或刷新宿主可见内容的路径，尚未统一经过同一诊断结论；存在“导出主命令拒绝，但旁路写入仍发生”的漂移风险。

同时，RFC-0003 §6 的**阶段 1→2 推进门槛尚未由仓库代码证明**：仓库内只有测试夹具和命令测试，不能伪造“已有 ≥3 个真实团队启用签名/digest 并实际触发拒绝”的采纳证据。本 SPEC 单列 [§4 采用门槛与试点验证](#4-采用门槛与试点验证) 来约束实施与对外表述。

---

## 2. 目标与非目标

### 目标

- **策略扩展（向后兼容）**：在 `nebis-team.json` 的 `policy.skills` 下新增可选的技能白名单/黑名单、签名者黑名单（现有 `trustedPublicKeys` 即签名者白名单）、静态启发式发现的审批豁免记录；保持 `schema: 1`，无新字段的旧清单 `teamPolicyHash` 不变。
- **硬栅栏不可豁免**：审批/豁免只能作用于 `bypass-phrase` / `second-control-layer` 这两个启发式静态发现（且仅在 `staticFindings: "block"` 时生效），绝不能放宽签名、摘要、凭据、本机路径、结构/frontmatter、撤销或技能白/黑名单等硬门禁。
- **统一判定不漂移**：所有新策略只在 `skill-trust.ts` 的 `diagnoseTeamSkills` 中评估一次；`doctor --skills`、`remote team validate`、`export` / `export --pack` 以及自动导出路径全部调用同一诊断与 `reportBlocking`，不得产生第二套判定。
- **离线审计导出**：扩展现有 `nebis report`，新增 `--skill-admissions` 开关，从 `ledger.jsonl` 的 `skill:admission` 事件生成 JSON 与自包含 HTML 可交付报告，展示采纳/拒绝/覆盖与豁免使用记录；不新增顶层命令。
- **CI 集成模板**：更新现有 GitHub Actions 模板，调用 `remote team validate --json` 产出机器可读信任报告 artifact，失败时仍上传报告并以 validate 退出码阻断；CI 不重算、不改写诊断结论。
- **宿主写入前预检**：抽出共享的宿主写入预检入口，覆盖 `export --write`、`export --pack --write` 和会写入宿主链接/生成物的自动导出路径；不通过时不得写入新的宿主可见内容。
- **明确采用门槛**：把 RFC-0003 阶段 1→2 门槛的验证方式、证据字段与未达成时的约束写入本 SPEC，明确它由试点/反馈清单验证而非由仓库测试伪装完成。

### 非目标

- **不做运行时防火墙 / Agent Proxy**：不拦截宿主实际工具调用，不做执行前 hook，不做网络/进程沙箱扩展。
- **不做 C4 运行时权限符合性**：不采集工具调用轨迹，不比较“声明权限 vs 实际调用”，不输出 `runtime-scope-exceeded`，不把静态发现或策略准入写成“运行时权限合规”。
- **不做中心化控制平面 / 账号 RBAC / 在线审批流**：不新增服务端、数据库、账号体系、角色权限、远程策略拉取或在线审批系统；`approvedBy` 只是随团队策略签名/评审留痕的声明标签，不是已认证身份。
- **不新增顶层命令或命令分组**：保持 12 核心命令 + `asset` / `remote` / `ops` 3 分组；唯一新增开关是 `report --skill-admissions`（以及可能补充的 `export --pack` 既有字段），不把审计导出做成新命令。
- **保持零网络、零模型调用、零常驻进程**：所有检查、聚合、HTML 生成均为本地文件读写；不访问 Git 托管、不调用模型、不启动后台服务。
- **不改变 SPEC-15 的静态发现证据边界**：静态规则仍是启发式 `source: "heuristic"`，不承诺通用 prompt-injection 检测或安全评分；`runtimeConformance` 固定 `"unobserved"`。
- **不新增独立账本/存储文件**：继续使用既有 store `ledger.jsonl` 追加式事件；不迁移旧 ledger，不重写历史事件。
- **不改变 `publish` 门禁、`evidence[]` 契约、`--force` 语义**：不把技能准入结果塞进 `evidence[]`；不新增导出 `--force`；现有 `--force` 也不能绕过团队准入或本 SPEC 的硬栅栏。
- **不提供已认证身份/签名者作者身份**：不引入在线密钥发现、透明日志、单技能作者签名或市场身份体系；签名仍只证明“托管目录发布清单由策略信任的密钥签发且未被篡改”。

---

## 3. 核心契约设计

### 3.1 模块职责与与 SPEC-15 的复用边界

本 SPEC **不复制** SPEC-15 的任何摘要、签名、frontmatter 或静态扫描实现。职责边界如下：

| 模块 | 职责 | 不得做的事 |
| --- | --- | --- |
| `packages/cli/src/skill-trust.ts` | 唯一的团队/本地技能诊断实现；在 SPEC-15 的 `diagnoseTeamSkills` 中追加新策略字段评估、豁免状态和原因码；继续提供唯一结论函数 `reportBlocking(report)` | 不写文件、不读 ledger、不访问网络/模型、不构造第二套 `ok` 判定 |
| `packages/cli/src/team-policy.ts` | 新策略字段的校验、规范化、规范摘要、继承合并与冲突记录 | 不改变旧字段规范顺序；不改变无新字段时的 `teamPolicyHash` |
| `packages/cli/src/team-signature.ts` | 复用现有 `verifyManifest` / `verifyTeamNodeSignature`；增加签名者黑名单判定与 `signature-denied` 原因；可导出公钥指纹辅助函数（仅用于校验/去重，不作为信任来源） | 不引入新的签名算法/格式；不以信封 `keyId` 作为信任来源（SPEC-06 F-03 只将其作为与实际验签公钥的强绑定一致性校验） |
| `packages/cli/src/team.ts` | 继续提供 `readManifest` / `loadTeamNode` / `teamForConfig` / `readTeamSkills`；透传已规范化的策略字段 | 不在读取层再做一次准入判断或静态扫描 |
| `packages/cli/src/team-validate.ts` | 将 `doctor` 同源的 `skillTrust` 中的 `reasons[]` 映射为既有 `errors` / `warnings` 结构；输出 `skillTrust` | 不自行判断白/黑名单、豁免或签名，不调用二次规则 |
| `packages/cli/src/commands-export.ts` | 使用 `reportBlocking` 判断 `export` 拒绝；继续执行 SPEC-15 的清理与退出码 3；改用共享的 `skill:admission` 记录构造器 | 不在导出层重算策略或豁免 |
| `packages/cli/src/export-pack.ts` | `export --pack` 写入前调用同一宿主写入预检；在适用时输出 `skillTrust` 与继续既有 pack 行为 | 不绕过预检写 pack，不自行判定 `ok` |
| 新增 `packages/cli/src/skill-admission.ts`（名称可按实现微调） | 共享的宿主写入预检与 `skill:admission` 事件构造：输入已解析配置/团队快照，调用 `diagnoseTeamSkills` + `reportBlocking`，返回 `{ applicable, skillTrust, blocking, ledgerRecord }`；不重新实现诊断 | 不写第二套规则；不在无团队模式时改变个人模式行为；不访问网络 |
| 新增 `packages/cli/src/skill-admission-audit.ts` | 只读聚合 `ledger.jsonl` 中的 `skill:admission` 事件，构造 `skillAdmissions` 报告对象；复用 `readJsonl` / `inspectJsonlTail` 的完整性语义。既有 `skill-audit.ts` 是 `nebis skills audit` 命令实现，本 SPEC 不改动它 | 不读技能正文、不重新判决任何事件、不修改 ledger、不访问网络 |
| `packages/cli/src/report.ts`、`report-format.ts`、`report-html.ts` | 在 `report --skill-admissions` 时渲染同一 `skillAdmissions` 对象到 JSON / 文本 / 自包含 HTML | 不由模板重算数字；不加入脚本或外部请求 |
| `packages/cli/src/cli.ts`、`cli-flags.ts` | 注册 `report` 的布尔开关 `--skill-admissions` 与归属校验；保持命令面不变 | 不新增顶层命令/分组，不把开关挂到其他命令静默接受 |

**证据纪律（沿用 RFC-0003 §4 与 SPEC-15 §3.9）**：

- 本 SPEC 只增强 **C2（策略准入与审计）** 和少量 **C3（静态发现策略化）**：可声明“策略字段被签名/摘要覆盖、准入结论一致、采纳/拒绝/豁免有离线审计记录”。
- 禁止宣称：技能内容安全、通用 prompt-injection 检测、运行时权限符合、宿主实际只执行了声明权限。
- `runtimeConformance` 仍固定 `"unobserved"`；新增字段不得出现 `safe` / `secure` / `runtime-scope-exceeded` / `prompt-injection detected` 等越权字段或文案。

### 3.2 团队策略 Schema 扩展（`nebis-team.json`，`schema: 1` 不变）

在现有 `policy.skills` 下新增可选字段；未声明时行为与 SPEC-15 完全一致：

```json
{
  "schema": 1,
  "id": "team-example",
  "name": "Example Team",
  "policy": {
    "skills": {
      "requireDigest": true,
      "requireSignature": true,
      "trustedPublicKeys": ["-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"],
      "staticFindings": "block",
      "allowedSkills": ["code-review", "deploy-checklist"],
      "deniedSkills": ["legacy-helper"],
      "deniedPublicKeys": ["-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"],
      "exemptions": [
        {
          "skill": "deploy-checklist",
          "code": "bypass-phrase",
          "reason": "A quoted legacy command trips the static heuristic; reviewed manually.",
          "approvedBy": "security-reviewer",
          "approvedAt": "2026-12-26",
          "expiresAt": "2027-03-31",
          "ticket": "SEC-123"
        }
      ]
    }
  },
  "skills": {}
}
```

#### 3.2.1 技能白名单 / 黑名单

| 字段 | 类型 | 语义 | 规范化 |
| --- | --- | --- | --- |
| `policy.skills.allowedSkills` | `string[]`（≤256） | 技能白名单；只要字段存在（包括空数组）即启用白名单，只有名单内技能可准入；空数组 `[]` 表示不允许任何团队技能 | 每项 trim 后必须是既有 `SKILL_NAME`（`/^[a-z0-9][a-z0-9-]{0,63}$/`，复用 `validate.ts`）；去重并按字典序升序；字段存在即写入 canonical（含空数组），未声明才省略 |
| `policy.skills.deniedSkills` | `string[]`（≤256） | 技能黑名单；名单内技能拒绝准入 | 同上；黑名单优先于白名单 |

- 同一技能同时命中 `deniedSkills` 与白名单不包含时，原因码为 `skill-denylisted`（黑名单优先；不再重复追加 `skill-not-allowed`）。
- 名单只作用于团队技能诊断；本地（`store`）技能诊断仍为 `not-applicable`，个人模式完全不受影响。
- 被名单拒绝属于**硬策略门禁**，不可被 `exemptions` 豁免，不可被 `--force` 绕过；`revoked` 状态优先表达为 `excluded`（原因 `skill-revoked`），不计入 `ok` 失败但不得被导出/链接。

#### 3.2.2 签名者白名单 / 黑名单

- **白名单**继续复用既有 `policy.skills.trustedPublicKeys`：`requireSignature: true` 时，它是唯一信任锚来源；不新增 `allowedSigners` 这类重复字段。信封中的 `keyId` 不作为选择密钥或判定信任的来源；按 SPEC-06 F-03，`keyId` 若存在必须是规范 16 位小写十六进制并与实际验签公钥 keyId 一致（非法 `signature-key-id-invalid`、不匹配 `signature-key-mismatch`），省略时按 `missing-legacy` 兼容，报告字段来自验签结果。
- 新增 `policy.skills.deniedPublicKeys`（可选，PEM 公钥字符串数组，校验方式与 `trustedPublicKeys` 相同：非空字符串且包含 `BEGIN PUBLIC KEY`；trim、去重、按字典序排序）。
- 判定语义（仅在 `requireSignature: true` 时执行签名检查）：

  1. 有效信任锚 = `trustedPublicKeys` 中排除与 `deniedPublicKeys` 等价（按规范化公钥指纹比较）的公钥。
  2. 用有效信任锚验证 `nebis-team.sig`；任一通过 → `releaseSignature: "verified"`。
  3. 若有效信任锚验证失败，但签名能被 `deniedPublicKeys` 中某把公钥验证通过 → `releaseSignature: "failed"`，原因码 `signature-denied`（表示“签名有效但签名者已被策略拒绝”，不是 `verified` 也不是普通 `signature-invalid`）。
  4. 否则保持现有既有失败码：无有效受信公钥 → `signature-untrusted`；信封/摘要/Ed25519 不匹配 → `signature-invalid`；文件缺失 → `signature-missing`。
- 同一把公钥同时出现在 `trustedPublicKeys` 与 `deniedPublicKeys` 时**拒绝优先**：不从有效信任锚中复活，按第 3 步给出 `signature-denied`。
- 公钥指纹辅助函数只用于比较/去重（例如对 SPKI DER 做 SHA-256 并表示为 `sha256:<64hex>`），不进入策略字段，不作为新的身份体系；不改变 `trustedPublicKeys` 的既有字符串规范化，避免旧 `teamPolicyHash` 漂移。
- `requireSignature` 未开启时签名检查仍为 `not-required`，`deniedPublicKeys` 不改变准入（但策略中出现该字段仍进入规范摘要，提示管理员它已配置）。

#### 3.2.3 静态发现阻断级别与审批/豁免留痕

- **阻断级别复用既有字段**：继续使用 `policy.skills.staticFindings: "warn" | "block"`（缺省 `"warn"`），不新增第二套静态发现开关。`bypass-phrase` / `second-control-layer` 在 `"warn"` 下只告警，在 `"block"` 下默认阻断；`secret` / `local-path` 仍为既有硬拒绝，任何情况下都不能被豁免。
- 新增 `policy.skills.exemptions`（可选数组，≤64 条），每条是一条**审批记录**：

  | 字段 | 类型 | 必填 | 约束 |
  | --- | --- | --- | --- |
  | `skill` | string | 是 | 既有 `SKILL_NAME` 技能名（不支持通配符） |
  | `code` | string | 是 | 只能是 `bypass-phrase` 或 `second-control-layer` |
  | `reason` | string | 是 | trim 后非空，≤500 字符，不含控制字符/换行 |
  | `approvedBy` | string | 是 | trim 后非空，≤128 字符，不含控制字符；仅作为评审留痕标签，不提供身份认证/RBAC |
  | `approvedAt` | string | 是 | `YYYY-MM-DD` 的真实日历日期 |
  | `expiresAt` | string | 是 | `YYYY-MM-DD` 的真实日历日期，且不得早于 `approvedAt` |
  | `ticket` | string | 否 | trim 后非空，≤128 字符，不含控制字符（如变更单/工单号） |

- 只允许上述字段；未知字段、重复的 `(skill, code)`、空对象、非数组均导致 `manifest-policy` problem 并 fail-closed（清单不可用，不回退）。
- **硬栅栏拒绝**：`code` 不是上述两个可豁免静态启发式发现码时（包括 `secret`、`local-path`、`signature-*`、`skill-digest-*`、结构/frontmatter 错误、`skill-revoked`、`static-finding-blocked` 等任何其他码），必须产生 `manifest-policy` problem 并使清单解析失败，提示“该门禁不可豁免”。不得接受后再在运行时静默忽略。
- **豁免生效条件**（以 UTC 日历日计算，诊断时使用调用方传入的 `now` 以便测试可复现）：
  - `approvedAt <= today <= expiresAt` 为 active；`today > expiresAt` 为 `expired`；`today < approvedAt` 为 `pending`（pending 不生效）。
  - 仅当 `staticFindings === "block"`、技能命中对应的可豁免静态发现、且豁免状态为 active 时，该发现不产生阻断；`checks.staticFindings` **仍保留原始启发式发现**（不隐藏证据），技能记录中追加该豁免的应用状态。
  - 豁免**只影响** `bypass-phrase` / `second-control-layer` 的阻断判定；不改变 `releaseSignature`、`digest`、`frontmatter`、`policy` 对白/黑名单与撤销的判定，也不改变任何 `secret` / `local-path` / 结构原因码。

### 3.3 规范化、摘要兼容与严格继承

#### 3.3.1 规范化与旧 `policyHash` 不变

- `nebis-team.json` 仍为 `schema: 1`；不新增清单级必需字段。
- `canonicalTeamPolicy({})` 的既有键与顺序不变；`policy.skills` 的既有字段顺序为：
  `requireDigest`、`requireMandatoryDigest`、可选 `requireSignature`、可选 `trustedPublicKeys`、可选 `verification`、可选 `verificationRules`、可选 `staticFindings`。
- 新字段仅在**非空且非缺省**时追加在 `staticFindings` 之后，固定顺序为：
  `allowedSkills`、`deniedSkills`、`deniedPublicKeys`、`exemptions`。
  - `deniedSkills` / `deniedPublicKeys` / `exemptions` 为空数组或未声明时，**不写入 canonical**；`allowedSkills` 只要存在（包括 `[]`）就写入 canonical。无新字段时与旧清单计算出的 `teamPolicyHash` 完全一致。
  - `exemptions` 按 `(skill, code)` 字典序排序；每条按钮顺序与固定字段顺序构造（`skill`, `code`, `reason`, `approvedBy`, `approvedAt`, `expiresAt`, 可选 `ticket`），字符串做 trim，保证空白/键顺序不影响摘要。
  - 既有 `staticFindings: "warn"` 仍不写入 canonical、`"block"` 仍写入；不改变 SPEC-15 的摘要规则。
- `normalizePolicy` 对未知 `policy.skills` 字段仍 fail-closed；对类型/取值非法的新字段也返回 `manifest-policy` problem，`policy` 置 `null`。
- `replayPolicyHash` 不包含本 SPEC 新增的治理字段（它仍只覆盖 `replay.*` 与 `skills.verification*`），避免技能治理策略变化误报既有 replay 运行漂移。

#### 3.3.2 继承（`extends`）与冲突记录（严格收紧）

`mergeStrictTeamPolicy(parent, child)` 与 `detectPolicyConflicts(layers)` 必须对新字段采用“子级只能收紧、不能放宽父级”的规则：

| 字段 | 合并规则 | 说明 |
| --- | --- | --- |
| `allowedSkills` | 双方都有非空名单 → **交集**；仅一方有名单 → 取该名单；双方都无 → 省略 | 子级新增允许项不能扩大父级白名单 |
| `deniedSkills` | **并集**（去重排序） | 父级或子级任一拒绝即拒绝 |
| `trustedPublicKeys` | 维持 SPEC-06/15 的“双方都有则交集，否则取有的一方” | 不扩大父级信任锚 |
| `deniedPublicKeys` | **并集**（去重排序） | 子级可追加拒绝签名者；与 `trustedPublicKeys` 重叠时拒绝优先 |
| `exemptions` | 按 `(skill, code)` **交集**；同一键只有在父子规范化后**完全一致**时才保留，任何元数据不一致（批准人、日期、原因、工单）均按更严格处理——不保留该豁免，并在 `detectPolicyConflicts` 记录 `resolved` | 子级不能凭新增、续期或改写审批元数据放宽父级策略 |
| `staticFindings` | 任一方 `"block"` → `"block"`，否则省略 | 维持 SPEC-15 |

- 父级已有 `staticFindings: "block"` 时，子级不能通过新增 `exemptions` 放宽；由于采用交集，子级想在继承链中增加豁免必须在父级策略中同样声明（受同一签名/评审约束）。
- `detectPolicyConflicts` 仍以 `resolvedBy: "stricter-wins"` 记录被收紧的字段；对上述列表/豁免的合并冲突记录 `sources` 与最终 `value`，但不把可单调收紧的差异当作 fail-closed 冲突；真正不可合并的既有非有序字段（如 `publish.slugPrefix`、显式冲突 `verification`）保持原 fail-closed。
- `applyTeamPolicy` 不新增本地配置开关：新增字段只从团队有效策略读取，本机 `.nebis/config.json`、环境变量、命令行参数都不能放宽或覆盖。

### 3.4 诊断模型扩展与准入映射（`TRUST_SCHEMA = 1`，追加字段）

`skill-trust.ts` 仍是唯一诊断实现；`TrustReport` 继续输出 SPEC-15 的 `schema: 1`、`scope`、`ok`、`source`、`summary`、`skills[]`，新增内容均为向后兼容的追加：

#### 3.4.1 新增原因码与判定顺序

| 原因码 | 触发条件 | `checks` 映射 | 是否可豁免 |
| --- | --- | --- | --- |
| `skill-not-allowed` | `allowedSkills` 非空且技能名不在其中 | `policy: "denied"`，`admission: "denied"` | 否（清单 fail-closed；运行时豁免无效） |
| `skill-denylisted` | 技能名在 `deniedSkills` 中 | 同上 | 否 |
| `signature-denied` | 签名有效但由 `deniedPublicKeys` 中的公钥签发 | `releaseSignature: "failed"`，`admission: "denied"` | 否 |

- 既有原因码（`skill-digest-missing`、`skill-digest-mismatch`、`signature-missing`、`signature-invalid`、`signature-untrusted`、`secret`、`local-path`、`skill-frontmatter`、`skill-revoked` 等）保持不变，不新增同义码。
- 逐技能 `admission` 判定优先级（与 SPEC-15 兼容并明确新字段）：

  1. `status === "revoked"`（或继承撤销）→ `admission: "excluded"`，`policy: "denied"`，`reasons` 含 `skill-revoked`；不得添加白/黑名单或静态阻断使其变成 `denied`。
  2. 清单/策略不可读导致必要检查为 `unknown` → `admission: "unknown"`（不可当作 `admitted`；`source.usable=false`）。
  3. 任一硬门禁失败 → `admission: "denied"`：签名必需且失败/未知/被拒绝、摘要缺失或不匹配、结构/frontmatter 错误、`secret`、`local-path`、技能白/黑名单命中。
  4. `staticFindings === "block"` 且命中 `bypass-phrase` / `second-control-layer`，且没有匹配的 active 豁免 → `policy: "denied"`，`reasons` 含 `static-finding-blocked`，`admission: "denied"`。
  5. 其余 → `admission: "admitted"`（`deprecated` 仍可 `admitted` 并在 `status` 标注）。
  6. `staticFindings === "warn"` 时命中静态发现仍只进入 `checks.staticFindings` 与 `summary.withStaticFindings`，不改变准入；即使存在 active 豁免也只记录为未使用/已批准状态，不隐藏发现。

#### 3.4.2 豁免记录字段

团队技能记录追加：

```json
{
  "exemptions": [
    {
      "code": "bypass-phrase",
      "status": "applied",
      "approvedBy": "security-reviewer",
      "approvedAt": "2026-12-26",
      "expiresAt": "2027-03-31",
      "ticket": "SEC-123",
      "reason": "A quoted legacy command trips the static heuristic; reviewed manually."
    }
  ]
}
```

- `exemptions` 是每个团队技能记录都存在的数组（无相关策略豁免时为 `[]`）；按 `code` 排序。
- `status` 稳定枚举：`applied`（active 且实际阻止了一次 block 阻断）、`active`（active 但未命中发现或当前策略非 block）、`expired`（已过期）、`pending`（尚未到 `approvedAt`）。本地 `store` 技能不读取团队豁免，记录为 `[]`。
- 应用豁免时**不删除** `checks.staticFindings` 中的启发式发现，也不改变其 `source: "heuristic"`、`severity`、`detail`；审计/文本必须仍能看见原始发现与审批记录。
- `reportBlocking(report)` 继续作为唯一结论函数：返回 `{ ok, deniedSkills, unknownSkills, blockingReasons, warnings }`；`blockingReasons` 包含新原因码；`warnings` 对未阻断的启发式发现照旧报告（被豁免的发现仍是 heuristic warning，不因豁免而变成“无发现”）。
- `diagnoseTeamSkills` 增加可选的 `now` 参数（毫秒时间戳，缺省 `Date.now()`），仅用于豁免日期状态；不读取系统时区做日期判断。
- `doctor --skills --json` 的 `skillTrust.skills[]` 透传 `exemptions`；文本输出在技能行展示 `exemptions=<n>`（或等价稳定标记），并对每条豁免输出 `exemption=<code> status=<enum>`；不得输出“安全/合规/prompt-injection detected/runtime-scope-exceeded”。

#### 3.4.3 `remote team validate` 映射与 `export` 拒绝

- `validateTeamRepo` 继续调用 `diagnoseTeamSkills`；将其 `reasons[]` 映射为 `errors`（阻断原因）与 `warnings`（启发式/声明警告）：
  - `skill-not-allowed`、`skill-denylisted`、`signature-denied` 必须进入 `errors`（文件指向 `skills/<name>/SKILL.md` 或签名文件，detail 使用固定短句），导致 `ok: false`、退出码 `1`。
  - `signature-denied` 属于签名错误集合，避免与顶层 `sigProblem` 重复报错：`verifyTeamNodeSignature` 返回该 problem 时，顶层错误与逐技能原因保持既有去重规则一致。
  - 存在 active 豁免且 `staticFindings: "block"` 时，该发现不进入 `errors`；`skillTrust` 中仍含原始 `staticFindings` 和 `exemptions[].status = "applied"`；不会生成 `static-finding-blocked`。
  - `exemption` 过期/未生效时仍按阻断策略输出 `static-finding-blocked` error；过期记录仍可在 `skillTrust` 中查看。
- `export` 与 `remote team validate` 对同一团队夹具的 `admission`、原因码集合、静态发现集合、豁免应用状态必须一致；二者都只消费同一 `TrustReport` 与 `reportBlocking`，不各自实现白/黑名单或豁免判断。

### 3.5 宿主导出前预检（同一诊断覆盖所有宿主写入入口）

#### 3.5.1 共享预检契约

新增共享预检逻辑（放在 `skill-admission.ts` 或由 `skill-trust.ts` 提供薄封装；职责不得分散）：

```js
// 输入：已加载的 config（含 __teamState 快照）或已解析的 team 快照
// 输出：{ applicable, skillTrust, blocking, ledgerRecord }
preflightTeamHostExport({
  config, scope, cwd, home, env,
  source, // 'export' | 'export-pack' | 'auto-export'
  now,
})
```

- 团队模式已配置（`team.configured`）时 `applicable: true`，`project` 与 `user` scope 都适用；未配置团队时 `applicable: false`，原行为不变（`skillTrust: null` / 无新增检查）。**SPEC-25 POLICY-010 / SPEC-26 `REVOCATION-001`**：user scope 已纳入团队准入——`export --scope user`、默认 user-scope `export --pack` 与 user-scope 自动导出运行同一预检，同名 local/user 技能命中团队 `deniedSkills`/`revoked` 时拒绝（`ERR_SKILL_ADMISSION`）；不同名的 user 技能仍按个人视图导出，运行中 Agent/宿主副本与撤销数据模型由 SPEC-26 承接。
- **SPEC-25 更新**：`recall`/`promptContext`/MCP `recall`/`nebis skills`/`trace` 只消费 `admittedTeamSkills` 的 admitted 集合（denied/static-blocked/mandatory-denied/revoked 不列出/不注入，active 豁免仍生效）；继承父级技能与 `node.problems` 进入 doctor/validate/export 同一诊断，`validatePage` 使用合并后的有效策略；`skill:admission` ledger 追加 `contentDigests`，内容在准入后变化以 `team-content-changed` 拒绝；`audit --rollback` 的 `hostExport`/`memorySkillRefreshed` 结构化报告拒绝。
- 内部必须调用 `diagnoseTeamSkills(...)` 与 `reportBlocking(report)`；复用 `loadConfig` 的 `__teamState` 契约或调用方传入的同一团队快照，保证 `policyHash` 与 `doctor` / `validate` / `export` 一致。
- 不允许任何调用方绕过预检自行调用 `applyExport` / `generateMemorySkill` / `planExport` 写入宿主可见内容，或自行实现第二套 `ok` 判断。
- `preflight` 是纯判定 + 构造审计记录；写文件/写锁仍由各命令在确认结论后执行，避免引入常驻服务或跨命令副作用。

#### 3.5.2 所有宿主写入路径的行为矩阵

| 入口 | 预检时机 | 不通过时行为 | 通过时行为 |
| --- | --- | --- | --- |
| `nebis export`（dry run） | 生成任何商店文件与宿主链接前 | 输出 `skillTrust` 与拒绝摘要，退出码 `3`（dry run 不写 ledger） | 正常计划，退出码按原有逻辑 |
| `nebis export --write` | 写 ledger/生成技能/链接前（沿用 SPEC-15） | 退出码 `3`；不创建/更新 `nebis-memory`、`nebis-index` 或宿主新链接；允许清理既有 `denied/excluded/unknown` 团队链接（只删不建）；写一条 `skill:admission`（`ok:false`） | 写一条 `skill:admission`（`ok:true`），仅链接 `admitted` 技能 |
| `nebis export --pack --write`（`scope === "project"` 且团队已配置） | 构建/写入任何 pack 文件前 | 退出码 `3`；不写/不更新 `outDir` 内任何 pack 文件；不产生新宿主安装包；既有 project store 存在时写一条 `skill:admission`（`source: "export-pack"`，`ok:false`），不因审计而新建 store | 正常写 pack；JSON 输出 `skillTrust`；既有 project store 存在时写 `skill:admission`（`source: "export-pack"`，`ok:true`） |
| `nebis export --pack`（dry run） | 构建计划前 | 仍输出计划/拒绝结论与 `skillTrust`，退出码 `3`；不写 ledger、不写文件 | 正常 dry run |
| `nebis add` 自动导出 | 首次写入自动导出的宿主链接或生成技能前 | 不写任何新的宿主链接/自动导出产物；本地提案与 store 变更保持既有行为；结果中显式 `exported: false` 并带拒绝原因（如 `exportNote` 或 `hostExportRefused`） | 正常自动导出 |
| `nebis proposal accept` 刷新 `nebis-memory` | 合并本地提案后、写宿主可见生成物前 | 本地提案合并结果保留；跳过刷新/导出并在输出中标记拒绝（不得声称已导出）；不写新宿主链接 | 正常刷新 |
| `nebis reflect --done` 自动合并/自动导出 | 写宿主链接或生成物前 | 不写宿主链接；`autoExport.exported: false` 且给出 `reason`（如 `team-admission-refused`）与阻断原因码；本地 batch/合并行为保持既有 | 正常自动导出 |
| `proposal rollback` 刷新 `nebis-memory` | 写生成物前 | 回滚结果保留；刷新返回拒绝状态（不写/不创建生成物）；提示运行 `export --write` 或 `doctor --skills` 查看 | 正常刷新 |
| UI 导出桥（`packages/cli/ui/server.mjs` 调用 CLI `export`） | 继承 `export` 命令 | 原样透传退出码 `3` 与错误信息；UI 不直接写宿主目录 | 正常 |
| `nebis export --uninstall` | 移除链接不需要放行 | 继续允许移除链接，不受准入拒绝阻塞（与 SPEC-15 一致） | 正常移除 |

- **`export --pack` 的 JSON 输出**：追加可空字段 `skillTrust`（无团队或 user scope 为 `null`），既有字段不删除/不改名；`--json` 允许字段加入 `json-contract.mjs`。对适用团队模式的拒绝在既有 payload 上追加 `error` 与 `code: 3`（`EXIT_CODES.REFUSED`），并保留 `skillTrust`（与 `finish` 既有契约一致）。
- **自动导出路径**：不改变本地 store 操作的成功/失败语义，但任何“已导出/已刷新”字段只能在预检通过且写入成功后为 `true`；拒绝时必须给出可机器消费的拒绝状态和原因码（例如 `hostExport: { refused: true, code: "team-admission-refused", blockingReasons: [...] }` 或沿用各命令既有 `exportNote`/`autoExport.reason` 字段并补充明确文本），不得静默忽略或先写后报错。
- 预检拒绝写入时仍保持 **fail-closed**：不得因为 `--force`、环境变量、本机配置或宿主工具目录已存在而绕过；不新增 `--force` 给 `export`/`export --pack`。
- 预检是“写入前本地检查”，不是运行时防火墙：不监控宿主加载技能后的行为，也不承诺 C4。

### 3.6 审计事件与离线可交付报告

#### 3.6.1 `skill:admission` 事件扩展（追加字段，兼容旧事件）

继续使用既有 store `ledger.jsonl`，不新建账本文件。在 SPEC-15 事件结构上追加：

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
    {
      "skill": "demo",
      "admission": "denied",
      "reasons": ["signature-denied"]
    },
    {
      "skill": "deploy-checklist",
      "admission": "admitted",
      "reasons": [],
      "exemptions": [
        {
          "code": "bypass-phrase",
          "approvedBy": "security-reviewer",
          "approvedAt": "2026-12-26",
          "expiresAt": "2027-03-31",
          "ticket": "SEC-123"
        }
      ]
    }
  ]
}
```

- `source` 稳定枚举：`export` | `export-pack` | `auto-export`（与触发路径对应，用于审计区分入口）。
- `decisions[].reasons`：去重并排序后的原因码；只含枚举码，不含自由文本、技能正文、匹配短语、密钥值或绝对本机路径。
- `decisions[].exemptions`：仅当该决策实际应用了至少一条 active 豁免时出现（无豁免时省略，保证无豁免场景与 SPEC-15 旧事件完全一致）；按 `code` 排序；只写 `{ code, approvedBy, approvedAt, expiresAt, ticket? }`，**不写**豁免 `reason` 到 ledger；tooltip/详情以团队仓库中的签名策略为准。
- `ok`：沿用 `reportBlocking` 的结论（`report.ok`）；拒绝事件同样先写 `ok:false` 再返回 `3`，不得跳过审计。
- 写入仍走 `appendLedger` + store lock 的既有完整性约束（torn tail fail-closed，提示 `doctor --repair-ledger`）；`doctor`、`remote team validate`、`report --skill-admissions` 等只读命令不写 ledger；dry run 不写 ledger。
- 旧事件没有 `source`/`exemptions`/新原因码时仍可被新报告读取；旧版本读取器忽略新增字段即可。

#### 3.6.2 `nebis report --skill-admissions`

**命令面与归属**：

```bash
nebis report --skill-admissions [--scope project|user] [--days <n>] [--json] [--write] [--locale en|zh]
nebis ops report --skill-admissions [--json]
```

- `report` 仍在 `ops` 分组，不新增顶层命令/分组；12 核心命令 + 3 分组守卫不变。
- `--skill-admissions` 是布尔开关，只属于 `report`：在 `cli.ts` 的解析选项与 `cli-flags.ts` 的 owner 表登记；其他命令传入时退出码 `2`，错误为 `--skill-admissions is only for report`。
- 不带 `--skill-admissions` 时，`report` 的 JSON/文本/HTML 字段、退出码与既有测试保持不变。
- 带 `--skill-admissions` 时：
  - JSON 在现有 report payload 上**只新增**顶层字段 `skillAdmissions`（`schema: 1`），不删除/改名既有字段；`report --write` 仍追加 `written`。
  - 文本在既有 report 文本后追加“skill admissions / 技能准入审计”区块，数字全部来自由同一 `skillAdmissions` 对象，不重复计算。
  - `--write` 生成的自包含 HTML 追加同一区块（无脚本、无外部请求、所有来自 ledger/policy 的字符串均转义），并显示在 `written` 同一文件中；不新增模板引擎或网络字体。
  - `--days` 沿用 report 的窗口参数：`skillAdmissions.window` 给出 `{ days, since, until }`；窗口外的 `skill:admission` 事件计入 `source.admissionEvents` 但不计入 `summary.events`/`events[]`（明确标注 `outsideWindow` 计数，避免把窗口外事件误当全量）。
  - `--scope` 表示读取哪个 store 的 `ledger.jsonl`（project/user）；`report` 仍按现有 `resolveContext` 解析，不改变 store 定位逻辑。

**`skillAdmissions` 字段契约**：

```json
{
  "schema": 1,
  "source": {
    "scope": "project",
    "file": "ledger.jsonl",
    "sha256": "<64-hex or null>",
    "eventsScanned": 42,
    "admissionEvents": 3,
    "outsideWindow": 1
  },
  "window": { "days": 90, "since": "2026-09-27T00:00:00.000Z", "until": "2026-12-26T00:00:00.000Z" },
  "summary": {
    "events": 2,
    "admitted": 1,
    "denied": 1,
    "excluded": 0,
    "unknown": 0,
    "decisions": 2,
    "skills": 2,
    "exemptedDecisions": 1
  },
  "events": [
    {
      "ts": "2026-12-26T00:00:00.000Z",
      "source": "export",
      "teamId": "team-example",
      "policyHash": "<64-hex>",
      "ok": false,
      "summary": { "total": 2, "admitted": 1, "denied": 1, "excluded": 0, "unknown": 0, "withStaticFindings": 1 },
      "decisions": [
        { "skill": "demo", "admission": "denied", "reasons": ["signature-denied"] },
        {
          "skill": "deploy-checklist",
          "admission": "admitted",
          "reasons": [],
          "exemptions": [
            {
              "code": "bypass-phrase",
              "approvedBy": "security-reviewer",
              "approvedAt": "2026-12-26",
              "expiresAt": "2027-03-31",
              "ticket": "SEC-123"
            }
          ]
        }
      ]
    }
  ],
  "bySkill": [
    {
      "skill": "demo",
      "admitted": 0,
      "denied": 1,
      "excluded": 0,
      "unknown": 0,
      "lastAdmission": "denied",
      "lastTs": "2026-12-26T00:00:00.000Z",
      "reasons": [{ "code": "signature-denied", "count": 1 }],
      "exemptions": []
    }
  ],
  "warnings": []
}
```

- `source.sha256` 为本次读取的 `ledger.jsonl` 原始字节的 SHA-256（文件不存在则为 `null`）；`file` 固定 `"ledger.jsonl"`，不输出绝对本机路径。
- `events[]` 保留 ledger 追加顺序（按发生时间升序），只包含窗口内、事件名为 `skill:admission` 且结构可识别的记录；事件字段只保留上述稳定字段与既有 `decisions` 结构，未知额外字段不原样透传到交付物；为与 ledger 留痕一致，**事件明细保留 `decisions[].exemptions` 的完整对象**（`code/approvedBy/approvedAt/expiresAt/ticket?`），`bySkill[].exemptions` 汇总为含次数与最近时间的对象列表。
- `bySkill[]` 按 `skill` 字典序排序；`reasons[]` 按 `code` 字典序排序；`exemptions[]` 同样按 `code` 排序并附 `count`、`lastTs`。
- `warnings[]` 为 `{ code, line?, detail }`，至少覆盖：
  - `ledger-absent`（store 尚无 ledger，报告为空但退出码 `0`）；
  - `event-invalid`（某条 JSON 有效但字段结构不合法，跳过并给出 ledger 行号；不得静默丢弃）；
  - `event-ts-invalid`（事件 `ts` 不可解析：**保留该事件并以 `ts: null` 呈现**，同时给出警告，窗口无法判定时不把它错误排除）。
- **完整性 fail-closed**：读取 ledger 时先检查尾部与解析完整性：
  - 文件不存在 → 返回空事件集 + `ledger-absent` 警告，退出码 `0`（不把“没有 ledger”误报为文件损坏）。
  - 末尾 torn tail（`inspectJsonlTail` 为 `TORN`）或中间行损坏/合并冲突 → 不生成/不写出交付报告，退出码 `3`，错误提示使用 `nebis doctor --repair-ledger --write`；不得静默跳过损坏行生成看似完整的审计报告。
  - 写入 `--write` 失败时按既有 report 写入失败错误退出，不产生半截 HTML；HTML 写入使用临时文件 + 原子替换（复用现有报告写入方式）。
- 报告只读、无锁、无网络、无模型调用；不运行 `diagnoseTeamSkills`，不重新解释策略，仅是 ledger 事件的离线呈现与汇总。`ok` / `admission` / `reasons` 均原样来自事件。

### 3.7 CI 集成模板与机器可读信任报告

- 更新 [docs/templates/team-repo-pr-gate.yml](./templates/team-repo-pr-gate.yml)（不新增第二个判定命令）：
  1. 保留 `actions/checkout`、Node 20、`--changed` 计算、`@nebis/registry verify` 与 `pr-summary` 步骤；
  2. `nebis remote team validate` 改为 `--json` 并将 stdout 写入 `nebis-team-trust-report.json`；shell 使用 `set +e` 捕获退出码、`set -e` 后打印/上传报告，最后以原退出码结束该 step（打印/渲染失败不能覆盖 validate 的失败状态）；
  3. 新增 `actions/upload-artifact@v4`，`if: always()` 上传 `nebis-team-trust-report.json`（`if-no-files-found: ignore`）；artifact 内容就是 validate 的既有 JSON 契约（含 `errors`、`warnings`、`skillTrust`），不另造 JSON schema；
  4. 如输出 `$GITHUB_STEP_SUMMARY`，只做 `skillTrust.summary` 等字段的渲染（可用 Node 内置 `fs` 读取 JSON），不得根据报告重新判定通过/不通过；阻断条件唯一来源是 validate 退出码。
- 模板与 [team-git-repo.zh-CN.md](./team-git-repo.zh-CN.md) §5 的说明同步：机器可读信任报告 = `remote team validate --json` 输出；CI 不新增第二套准入规则，也不重复实现白/黑名单或豁免计算。
- 非 GitHub CI 平台（GitLab 等）不需要内核新增适配器：文档给出等价的 shell 片段（`nebis remote team validate --dir . --json ... > report.json`，保留退出码并保存 artifact）。
- 模板不运行 `doctor --skills` 作为门禁判定（CI 容器可能没有项目 store）；`doctor --skills` 仍是本地开发者诊断入口，二者共用同一诊断结论。

### 3.8 非目标与安全边界（集中声明）

| 不做 | 原因/边界 |
| --- | --- |
| 运行时防火墙、Agent Proxy、pre-tool hook | 需要宿主执行前拦截面，属于未来独立 RFC；本 SPEC 只在写入宿主前做本地预检 |
| C4 运行时权限符合性 / `runtime-scope-exceeded` | 缺少宿主工具调用遥测；`runtimeConformance` 固定 `unobserved` |
| 中心化控制平面、账号、RBAC、在线审批流 | 团队 Git 仓库仍是策略与目录载体；`approvedBy` 只是声明标签 |
| 在线密钥发现、透明日志、市场身份体系 | 复用 `trustedPublicKeys` + `nebis-team.sig`；不扩大信任模型 |
| 新顶层命令/新分组 | 保持 12 核心命令 + `asset` / `remote` / `ops` 3 分组 |
| 泛化 prompt-injection 检测/安全评分 | 仅复用既有启发式规则并强制 `source: "heuristic"` |
| 网络/模型/常驻进程/新存储 | 全离线、文件原生；报告基于既有 `ledger.jsonl` |
| 用豁免放宽签名/摘要/凭据/本机路径/结构/撤销/名单 | 策略校验直接拒绝，非“运行时忽略” |

---

## 4. 采用门槛与试点验证

> **本节不是自动测试清单，而是 RFC-0003 §6 的采用门槛记录方式。** 仓库代码与夹具可以证明“机制可工作”，**不能证明**“已有真实团队采用并触发拒绝”。

### 4.1 RFC 阶段 1→2 门槛（必须满足）

[RFC-0003 §6](./rfc-0003-agent-skills-trust-positioning.zh-CN.md#6-推进门槛与成功信号) 规定：

1. 至少 **3 个真实团队**（独立管理的团队仓库，非同一团队的 3 个分支/镜像，非测试夹具）启用 `requireSignature` 或 `requireDigest`（含 `requireMandatoryDigest`）；
2. 这些团队至少在 **CI 或导出**中实际触发过 **1 次拒绝**（`remote team validate` 退出码 `1` 或 `export --write` / `export --pack --write` 退出码 `3`）；
3. 无“诊断与导出/CI 结论不一致”（诊断漂移）的已知缺陷。

### 4.2 当前证据状态（必须如实标注）

- 截至本 SPEC 编写时，仓库内只有单元与集成测试夹具（如 `spec-15-skill-trust-report.mjs` 中的临时团队目录），**没有**满足上述门槛的真实团队试点清单证据。
- 因此阶段 1→2 门槛状态为：**未验证 / 未达成**。不得在 README、发布说明、Issue 或对外材料中写成“已由仓库证明”或“阶段 2 已采用”；本 SPEC 的运行时代码实现与仓库测试已按契约完成（用于验证机制），但这些测试夹具不构成真实团队采用证据。按 RFC §6 “未达到时先修可用性与文档，不扩策略面”，在门槛证据补齐前不应发布默认承诺或扩张更多策略面（或必须以 RFC 修订明确豁免，且不得伪造证据）。
- 阶段 2→3 门槛（至少 1 个团队将托管目录 + 策略准入 + 审计用于日常流程并提出 C4/AEOP 需求）同样不由本 SPEC 证明；C4/AEOP 仍不在本 SPEC 范围。

### 4.3 试点/反馈清单验证方式

在 `docs/pilot-feedback-template.zh-CN.md`（或团队试点反馈记录）中为每次试点记录以下字段，由试点负责人填写并在评审时核对原始产物：

| 字段 | 说明 | 证据要求 |
| --- | --- | --- |
| `team` | 脱敏团队/组织标识 | 独立团队，不与另一行共用同一管理员或同一仓库副本 |
| `repo` | 团队仓库地址或脱敏仓库标识 + commit SHA | 可定位到真实提交，不用本地临时夹具路径 |
| `policy` | 已启用的字段（`requireSignature` / `requireDigest` / `requireMandatoryDigest` 等） | 对应 `policyHash` / 清单片段或私有链接 |
| `policyHash` | 触发当时 `remote team policy-hash --dir .` 输出 | 64 位 hex，与拒绝记录一致 |
| `trigger` | 实际拒绝入口与命令（CI validate 或本地 export/export-pack） | 退出码 + 时间戳 + 原因码（如 `skill-digest-missing`、`signature-invalid`） |
| `artifact` | CI 日志/报告 artifact 或导出 ledger 记录位置 | 可核验的日志链接或脱敏片段；不得仅写“已人工确认” |
| `drift` | 试点期间是否发现 doctor/validate/export 结论不一致 | “无”或列出 issue 链接/修复版本；存在未修复项则门槛未达成 |
| `verifiedBy` / `verifiedAt` | 核对人与核对日期 | 人工审核记录 |

- **计数规则**：同一团队多个仓库去重；同一拒绝重复触发只算该团队达标一次；必须有实际不合规提交/导出被拒绝，不接受仅“启用配置但从未触发拒绝”。测试夹具、demo、CI dry-run 未产生真实拒绝、伪造日志均不算。
- **核对流程**：试点负责人收集清单 → 维护者核对原始产物/日志 → 在 RFC-0003 修订记录或阶段评审记录中写明“门槛已达成/未达成”，并把清单纳入 `docs/pilot-feedback-template.zh-CN.md` 的填写结果。无签名/摘要真实团队的拒绝证据时，禁止用“测试通过”“文档完成”或“代码已合并”替代。
- **未达标时的行动**：优先修复可用性、误导文案、误报与诊断一致性；不得继续扩张策略面（本 SPEC 的白/黑名单、豁免、审计导出、预检均属于策略面扩展，应等待门槛证据或 RFC 修订）。

---

## 5. 涉及文件

实现阶段预计涉及（本 SPEC 阶段只改文档，不改代码）：

- 修改：[team-policy.ts](../packages/cli/src/team-policy.ts)（新增字段校验、规范化、canonical 摘要、严格继承合并、冲突记录）
- 修改：[team-signature.ts](../packages/cli/src/team-signature.ts)（`deniedPublicKeys` 判定、`signature-denied`、公钥指纹比较辅助）
- 修改：[skill-trust.ts](../packages/cli/src/skill-trust.ts)（新原因码、白/黑名单、豁免状态与应用、`now` 参数、`exemptions` 追加字段、`reportBlocking` 保持唯一结论）
- 新增：`packages/cli/src/skill-admission.ts`（共享宿主写入预检与 `skill:admission` 记录构造）
- 新增：`packages/cli/src/skill-admission-audit.ts`（只读 ledger 聚合与 `skillAdmissions` 报告构造；不触碰既有 `skill-audit.ts`）
- 修改：[team-validate.ts](../packages/cli/src/team-validate.ts)（新原因码映射、豁免不误报 error、既有 `skillTrust` 输出）
- 修改：[commands-export.ts](../packages/cli/src/commands-export.ts)（复用共享预检/记录构造，保持清理与退出码 3）
- 修改：[export-pack.ts](../packages/cli/src/export-pack.ts)（`--pack` 预检、`skillTrust` 输出、适用时 ledger 事件）
- 修改：自动导出侧 `add.ts`、`proposal-apply.ts`、`commands-reflect.ts`（宿主写入前预检与拒绝状态，不绕过）
- 修改：[cli.ts](../packages/cli/src/cli.ts)、[cli-flags.ts](../packages/cli/src/cli-flags.ts)（`--skill-admissions` 布尔解析、owner 校验、help 文本；命令面不变）
- 修改：[report.ts](../packages/cli/src/report.ts)、`report-format.ts`、`report-html.ts`（`skillAdmissions` JSON/文本/HTML 区块）
- 修改：[json-contract.mjs](../packages/cli/test/json-contract.mjs)（`report --skill-admissions`、`export --pack` 的 `skillTrust`、新增嵌套 probe；既有报告契约不变）
- 修改/新增测试：`packages/cli/test/spec-16-stage2-governance.mjs`、`spec-06-team-policy.mjs`、`spec-08-team-ci-validate.mjs`、`spec-15-skill-trust-report.mjs`、`security-malicious-skills.mjs`、`report.mjs`、`json-contract.mjs`、`rfc-guards.mjs` 等
- 文档同步：[README.md](./README.md)、[SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md)（策略字段表若需同步）、[team-git-repo.zh-CN.md](./team-git-repo.zh-CN.md)、[pilot-feedback-template.zh-CN.md](./pilot-feedback-template.zh-CN.md)、[team-repo-pr-gate.yml](./templates/team-repo-pr-gate.yml)、中英文 README 的 `report` / 团队策略 / CI 说明
- 根 `package.json` 的 `test` 脚本：如新增测试文件，加入 `node --test` 列表

---

## 6. 兼容性与迁移

1. **旧策略摘要不变**：无新字段（或仅 `deniedSkills` / `deniedPublicKeys` / `exemptions` 为空数组）时 `canonicalTeamPolicy` 与旧版本逐字节一致，`teamPolicyHash` 不变；`schema` 仍为 `1`。显式 `allowedSkills: []` 是启用“全部拒绝”白名单的新字段，必然改变摘要。回归测试需固定 SPEC-06/15 的旧摘要 fixture。
2. **新字段改变摘要**：非空 `allowedSkills` / `deniedSkills` / `deniedPublicKeys` / `exemptions` 会进入 canonical 并改变 `teamPolicyHash`；修改这些字段需要同步更新仓库外 CI 受信变量 `NEBIS_TRUSTED_POLICY_HASH`（既有流程），否则 `remote team validate` 报 `policy-hash-mismatch`。这是预期审计行为，不是兼容性破坏。
3. **诊断 JSON 向后兼容**：`TRUST_SCHEMA` 仍为 `1`；`skillTrust` 仅追加 `exemptions` 字段与新原因码，既有字段名、枚举和含义不变；`runtimeConformance` 仍固定 `"unobserved"`。旧消费者忽略 `exemptions` 即可。
4. **`report` 兼容**：不带 `--skill-admissions` 时 JSON/文本/HTML 不变；带开关时只追加 `skillAdmissions`（`--write` 仍追加 `written`）。`report --json` 旧键不重命名、不删除。
5. **`remote team validate` 兼容**：默认仍只用既有 `errors` / `warnings` / `skillTrust`；新增原因码只有命中新策略时才出现；旧清单和旧团队仓库仍按 SPEC-15 通过/失败。
6. **`export --pack` 兼容**：团队配置时 `project` 与 `user` scope 都执行团队准入门禁（SPEC-25 POLICY-010 / SPEC-26 `REVOCATION-001`）；未配置团队时 user scope 默认 pack 行为不变（`skillTrust: null`）。新增 `skillTrust` 为可空追加字段，既有字段不变；非法/不适用团队模式的用户不应被新字段破坏脚本（`null`）。
7. **Ledger 兼容**：继续复用 `ledger.jsonl` 与 `appendLedger`，不迁移旧文件、不改写历史；旧 `skill:admission` 事件可被新报告读取；旧版本读取新事件时忽略 `source` 新值与 `exemptions` 字段即可。`report --skill-admissions` 不修改 ledger、不写新事件。
8. **无新状态迁移 / 无后台迁移**：不新增独立账本、数据库或后台进程；策略字段出现后自动按 manifest 解析。**旧版本回滚注意**：旧版本 `normalizePolicy` 对未知 `policy.skills` 字段 fail-closed，因此新清单一旦写入新字段，旧版本会把清单判为无效。这是既有的 fail-closed 迁移约束：升级团队 CLI/CI 后再在团队仓库引入新字段；发布说明必须写明“包含 SPEC-16 策略字段的清单需要支持该版本的 CLI/CI”，回滚前先从清单移除新字段（受 Git 评审与签名约束）。
9. **豁免过期**：基于 UTC 日期；跨时区机器按 UTC 日判断一致；不引入网络时间/NTP 依赖。

---

## 7. 测试计划

新增 `packages/cli/test/spec-16-stage2-governance.mjs`，并补充既有套件：

### 7.1 策略校验、摘要与继承

- 向后兼容：构造无新字段的策略、仅含空 `deniedSkills` / `deniedPublicKeys` / `exemptions` 的策略，断言 `canonicalTeamPolicy` 与旧 fixture 逐字节一致、`teamPolicyHash` 与 SPEC-15 旧值相同；`replayPolicyHash` 不受新字段影响；`allowedSkills: []` 进入 canonical 并改变摘要、拒绝所有团队技能。
- 规范化：技能名 trim/去重/排序；`allowedSkills` 与 `deniedSkills` 同时包含同一技能时诊断以 `skill-denylisted` 为准；`deniedPublicKeys` trim/去重/排序；`exemptions` 按 `(skill, code)` 排序且固定字段顺序；空白/键顺序不改变摘要。
- 非法 fail-closed：未知 `policy.skills` 字段；非法技能名/非数组/超限；`deniedPublicKeys` 非 PEM；`exemptions` 缺字段/未知字段/非法日期（含 `2026-02-31`）/`expiresAt < approvedAt`/控件字符/重复 `(skill, code)`；豁免码为 `secret`、`local-path`、`signature-invalid`、`skill-digest-mismatch` 等非可豁免码 → `manifest-policy` 问题且清单不可用（doctor/validate/export 全部 fail-closed）。
- 继承：父级 `allowedSkills` + 子级试图加入新技能 → 交集不放宽；父级/子级 `deniedSkills` 并集；父级/子级 `trustedPublicKeys` 交集 + `deniedPublicKeys` 并集 + 重叠时拒绝优先；父级 `staticFindings: block` + 子级新增豁免不能放宽；父级/子级 `exemptions` 交集且同键元数据不一致时丢弃并记录 `resolved`；`detectPolicyConflicts` 记录 `resolved` 且既有 `slugPrefix`/`verification` 冲突仍 fail-closed。

### 7.2 诊断与准入（`skill-trust.ts`、`doctor --skills`）

- 白/黑名单：名单内技能 `admitted`；白名单外 `skill-not-allowed` / `denied`；黑名单命中 `skill-denylisted` / `denied`；`revoked` 仍 `excluded` 且不被名单改写；本地 scope `policy: not-applicable`。
- 签名者黑名单：仅 `deniedPublicKeys` 签发 → `releaseSignature: failed`、原因 `signature-denied`、`admission: denied`；同时在同一公钥在 `trustedPublicKeys` 与 `deniedPublicKeys` → 仍拒绝；受信且未被拒绝 → `verified`；按 SPEC-06 F-03，`keyId` 被篡改为其他规范值时拒绝为 `signature-key-mismatch`，格式非法为 `signature-key-id-invalid`，省略时为 `missing-legacy` 验证通过；`requireSignature` 关闭时 `not-required`。
- 静态发现与豁免：`staticFindings: block` + 命中 `bypass-phrase` + active 豁免 → `admission: admitted`、`checks.staticFindings` 仍含该发现、无 `static-finding-blocked`、`exemptions[0].status = "applied"`；过期豁免 → 仍 `denied` + `status: "expired"`；`pending` 不生效；`staticFindings: warn` + 豁免 → `status: "active"`、仍 warning 不阻断；`secret` / `local-path` / 签名失败 / 摘要缺失或不匹配 / 结构错误 / `skill-frontmatter` 即使存在同名技能豁免也不可能被放行（或清单直接 fail-closed）。
- 文本与 JSON 同源：`doctor --skills --json` 与文本均显示 `exemptions` 状态与新原因码；不出现禁止措辞。

### 7.3 三入口一致与 validate / export / preflight

- 同一夹具下 `doctor --skills --json`、`remote team validate --json`、`export --json`/`export --write` 对白/黑名单、签名者拒绝、豁免应用/过期的 `admission`、原因码集合、`exemptions` 状态一致；不允许 doctor 拒绝而 validate/export 放行或反向。
- `remote team validate`：`skill-not-allowed` / `skill-denylisted` / `signature-denied` 映射为 `errors`、`ok:false`、退出码 `1`；active 豁免使 block 不报 error 且 `warnings` 仍可见 heuristic 发现；`--json` 保持既有必需键。
- `export --write`：名单拒绝/签名拒绝/过期豁免 → 退出码 `3`，不写新链接/生成技能，清理既有不合规链接，`ledger` 写 `skill:admission`（`ok:false`，原因码包含新码）；active 豁免 → 退出码 `0`，`decisions[].exemptions` 写入账本且不含 `reason`；无豁免事件结构与 SPEC-15 兼容；`export --force` 仍为未知参数退出 `2`。
- `export --pack --write`：project+团队模式拒绝 → 退出码 `3` 且 `outDir` 无任何新/更新文件、ledger `source: "export-pack"` `ok:false`；通过时写 pack 与 `ok:true`；`--scope user` 不受团队门禁影响且 `skillTrust: null`。
- 自动导出：`add`、`proposal accept`、`reflect --done` 自动导出、`proposal rollback` 刷新在团队预检拒绝时不写宿主链接/不刷新生成物，并在 JSON 中给出明确拒绝状态；本地提案/回滚行为保持既有测试通过；通过时 `exported: true`。
- 宿主写入路径扫查：测试/代码断言所有写宿主链接或 pack 的入口都经过共享预检（至少上述矩阵覆盖），没有旁路调用 `applyExport(..., {write:true})` / `writeBufferAtomic` 写 pack。

### 7.4 审计导出 `report --skill-admissions`

- 构造含旧格式（无 `source`/`exemptions`）与新格式（`export`/`export-pack`/`auto-export`、`signature-denied`、`skill-not-allowed`、豁免决策）混合的 ledger：
  - `--json` 返回 `skillAdmissions`，字段/枚举/排序/聚合计数（`summary`、`bySkill`、`reasons`、`exemptions`）正确；`eventsScanned`/`admissionEvents`/`outsideWindow` 正确；`source.sha256` 等于读取字节哈希；不包含技能正文、匹配短语、密钥值、绝对本机路径或豁免 `reason`。
  - 不带 `--skill-admissions` 时 report JSON/文本不变；带开关时既有 report 顶层字段不丢失。
  - `--days` 窗口过滤正确，窗口外事件只计入 `outsideWindow`；`--scope user` 读取 user store ledger。
  - `--write` 输出自包含 HTML（无 `<script`、无外部 URL 请求、转义 ledger 中的自由文本如 `teamId`/`ticket`），且 HTML 中的数字与 JSON 一致；`report --write --skill-admissions --json` 包含 `written`。
  - 文本输出 en/zh 均来自同一对象，包含 `skill admission` 语义；不出现“安全/合规”承诺。
- 完整性：ledger 末尾 torn tail 或中间损坏/合并冲突 → 退出码 `3`、不写 HTML、提示 `doctor --repair-ledger --write`；ledger 不存在 → `warnings` 含 `ledger-absent`，退出码 `0` 且报告为空。
- 命令面守卫：`rfc-guards.mjs` 验证 12 核心命令与 3 分组不变；`report --skill-admissions` 仅在 `report` 有效；其他命令传 `--skill-admissions` 报退出码 `2`。

### 7.5 CI 模板与文档检查

- 文档/模板测试读取 [team-repo-pr-gate.yml](./templates/team-repo-pr-gate.yml) 并断言：包含 `remote team validate` 的 `--json` 输出重定向、`if: always()` 的上传 artifact、保留 validate 退出码阻断、未引入第二套判定命令或重复扫描逻辑。
- 文档索引检查：`docs/README.md` 包含 SPEC-16 链接；SPEC-16 内部相对链接均可解析（至少 `./spec-15-...`、`./rfc-0003-...`、`./templates/team-repo-pr-gate.yml` 等）；SPEC-16 的采用门槛章节明确写出“未验证/未达成”，防止被误读为已完成。
- JSON 契约：`json-contract.mjs` 登记 `report --skill-admissions` / `report --write --skill-admissions` 的 `skillAdmissions` 与嵌套 probes、`export --pack` 的 `skillTrust`；现有 `doctor --skills`、`export`、`remote team validate`、`report` 契约测试通过。
- 文档同步：`team-git-repo.zh-CN.md` 的策略字段/CI/审计说明、`pilot-feedback-template.zh-CN.md` 的试点清单字段、相关 README 更新。

---

## 8. 验收标准

1. **策略扩展向后兼容**：`nebis-team.json` 保持 `schema: 1`；无新字段（或仅空 `deniedSkills` / `deniedPublicKeys` / `exemptions`）时旧策略 `teamPolicyHash` 逐字节不变；新增 `allowedSkills`、`deniedSkills`、`deniedPublicKeys`、`exemptions` 校验完整，非法值 fail-closed；继承严格收紧（白名单交集、黑名单并集、信任锚交集、拒绝签名者并集、豁免交集且同键元数据一致、`staticFindings` 严格合并）。
2. **硬栅栏不可豁免**：`exemptions` 只允许 `bypass-phrase` / `second-control-layer`，策略校验阶段拒绝任何签名/摘要/凭据/本机路径/结构/撤销/名单豁免；运行时不因豁免改变这些检查或隐藏 `checks.staticFindings`；`runtimeConformance` 永远 `unobserved`。
3. **统一诊断与准入**：`doctor --skills`、`remote team validate`、`export`（含 `--pack` 和自动导出预检）对同一团队仓库的 `admission`、原因码、静态发现与豁免状态一致；所有宿主写入入口在写入前通过同一 `preflight` + `reportBlocking`，无第二套判定、无旁路写入；`--force` 无法绕过。
4. **审计导出可交付**：`report --skill-admissions --json` 输出稳定 `skillAdmissions` 契约，`--write` 生成自包含、无脚本、无外部请求的 HTML；数据来自 `ledger.jsonl`，不包含正文/短语/密钥/绝对路径/豁免 reason；ledger torn/corrupt 时退出码 `3` 且不产出误导性报告；不新增顶层命令，12 核心命令 + 3 分组不变。
5. **CI 模板**：PR 门禁模板用 `remote team validate --json` 产出机器可读信任报告 artifact 并以 validate 退出码阻断；不重算诊断、不新增第二套规则；失败时仍上传报告。
6. **采用门槛诚实标注**：SPEC-16 单独章节写明阶段 1→2 RFC 门槛尚未由仓库代码证明、当前为“未验证/未达成”，并给出试点/反馈清单字段与核对规则；实现/文档不得伪造达标或把阶段 2 宣称为已采用；未达标时按 RFC 优先修可用性/文档，不扩张策略面。
7. **验证通过**：实现阶段运行新增 `spec-16-stage2-governance.mjs`、`spec-06-team-policy.mjs`、`spec-08-team-ci-validate.mjs`、`spec-15-skill-trust-report.mjs`、`security-malicious-skills.mjs`、`report.mjs`、`json-contract.mjs`、`rfc-guards.mjs` 及文档/链接检查；跨包公共行为改动后运行根 `npm test`。

---

## 9. 实施前置与决策记录

- **实施前检查**：确认 [§4](#4-采用门槛与试点验证) 的试点/反馈清单是否已提供 ≥3 个真实团队证据；若未提供，阶段 1→2 门槛仍未达成，先修阶段 1 可用性、误报与诊断一致性，不得对外宣称阶段 2 已采用或继续扩张策略面。若 RFC 维护者决定调整门槛，必须先修订 RFC-0003 §6 并记录理由，不能在本 SPEC 或实现中假造达标。
- **本 SPEC 拍板事项（可被后续 RFC 修订覆盖）**：
  - 技能名单字段名：`allowedSkills` / `deniedSkills`；黑名单优先。
  - 签名者字段：复用 `trustedPublicKeys` 为白名单，新增 `deniedPublicKeys` 为黑名单；拒绝优先；不以 `keyId` 作为信任来源（`keyId` 仅按 SPEC-06 F-03 与验签公钥强绑定）。
  - 豁免字段：`exemptions` 仅允许两个可豁免启发式静态发现码；审批日期用 UTC 日；豁免不写自由文本 `reason` 到 ledger。
  - 审计导出入口：扩展现有 `report --skill-admissions`（`ops` 分组），不新增顶层命令。
  - 宿主预检：覆盖 `export` / `export --pack` 及自动导出路径；主导出命令拒绝退出码 `3`，非导出主命令阻断写入并显式标记拒绝。
