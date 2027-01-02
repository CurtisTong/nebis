# 多团队协作与治理规范（P1-06）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | TEAM-MULTI-GOVERNANCE-2026-12-28 |
| **状态** | Active（P1-06 文档与样例仓库演练完成；真实多团队试点反馈尚未收集） |
| **适用版本** | CLI 0.7.0 / 离线内核（零网络、零模型调用、零常驻进程） |
| **样例演练** | `node scripts/verify-team-governance.mjs --json`（2026-12-28，27 步全部通过） |
| **相关文档** | [团队 Git 仓库契约与接入指南](./team-git-repo.zh-CN.md) · [团队从零接入指南](./guides/team-onboarding.md) · [故障排查与恢复总手册](./operations/troubleshooting.md) · [运行时证据与控制](./testing/runtime-conformance.md) · [SPEC-06 团队清单与策略](./spec-06-team-manifest-and-policy.zh-CN.md) · [SPEC-07 发布与技能门禁](./spec-07-team-publish-and-skill-gates.zh-CN.md) · [SPEC-08 CI 校验](./spec-08-team-repo-ci-validation.zh-CN.md) · [SPEC-15 逐技能信任报告](./spec-15-per-skill-trust-report-and-unified-admission.zh-CN.md) · [SPEC-16 企业内化治理](./spec-16-enterprise-governance-control-plane.zh-CN.md) · [SPEC-17 整包完整性与审计链](./spec-17-skill-package-integrity-and-audit-chain.zh-CN.md) · [P1 任务拆解](./plan-2026-12-26-product-capability-remediation.zh-CN.md) |

> **边界口径**：nebis 不提供账号体系、RBAC、中心化控制平面或在线审批流。真正的“谁可以改什么、谁批准了什么”由团队使用的 Git 平台（分支保护、PR/MR 审阅、必需检查）和 CI 承担；`nebis-team.json` 的 `policy`、`exemptions.approvedBy`、`ticket` 只是随仓库版本化并接受评审的**声明与留痕**，不是已认证身份或权限服务。本文档与样例演练不构成真实团队采用证据。

## 1. 多团队目录模型

### 1.1 一个团队仓库 = 一个团队知识库

每个团队维护自己的 Git 仓库，目录结构与 [团队 Git 仓库契约](./team-git-repo.zh-CN.md) 相同：

```text
org-baseline/              # 可选的组织基线（父级）
  nebis-team.json          # policy + extends 目标 + 可选 mandatory/revoked 技能
  skills/shared-policy/    # 组织强制策略技能
  assets/index.json

team-a/                    # 团队 A 的知识库
  nebis-team.json          # extends: ["../org-baseline"]
  skills/team-a-skill/     # 团队 A 自己的技能
  assets/index.json

team-b/                    # 团队 B 的知识库
  nebis-team.json          # extends: ["../org-baseline"]
  skills/team-b-skill/
  assets/index.json
```

- **多团队 = 多个独立仓库/项目**：一次运行只解析一个 `NEBIS_TEAM_DIR`（或 `config.TEAM_DIR` / `NEBIS_REMOTE_DIR`）。不同团队使用各自的仓库、各自的项目与 CI；nebis 不把多个团队的技能自动合并成一个全局目录，也不做跨团队自动发现。
- **组织基线通过 `extends` 复用**：子团队 `nebis-team.json` 可声明 `extends: ["../org-baseline", ...]`（最多 4 层，自动防环）。父级策略只能收紧、不能放宽；父级 `mandatory` 技能与 `revoked` 状态向下传播；父级 `allowedSkills` 与子级取交集，`deniedSkills` 取并集。
- **团队层只读**：`--scope team` 写入一律拒绝（退出码 `2`，`ERR_USAGE`），团队仓库只能通过 Git 变更；本地 `project`/`user` 是成员自己的写入层，不能反向改写团队目录。
- **跨团队共享的两种方式**：① 在团队仓库之间用 Git PR 把技能/知识页复制或合并到另一个团队仓库；② 通过团队 Git 仓库的 `remote publish` / `pull` 流程共享页面。二者都不改变“一次运行一个团队源”的边界。

### 1.2 目录层级与职责

| 仓库 | 典型职责 | 可包含 | 不应包含 |
| --- | --- | --- | --- |
| 组织基线 `org-baseline` | 统一安全策略、强制策略技能、组织级撤销/弃用 | `policy`、`mandatory`/`kind: policy` 技能、`extends` 目标的父策略、撤销列表 | 某个团队的私有项目知识、成员个人笔记 |
| 团队仓库 `team-a` / `team-b` | 团队自己的技能、知识页与收紧后的策略 | 团队技能、`extends`、更严格的白/黑名单、团队级豁免（须与父级一致才生效） | 放宽父级策略、覆盖父级 mandatory、绕过签名/摘要/凭据/本机路径硬栅栏 |
| 成员项目 store（`.nebis/`、`~/.nebis/`） | 成员本地提案、审阅、个人经验与导出 | 本地知识、待审提案、本地策略覆盖（团队模式下被团队策略覆盖） | 直接写团队目录、把个人密钥/本机路径写进团队资产 |

## 2. 审核权限边界

nebis 的权限模型是“**Git 权限 + CI 门禁 + 本地人工审阅 + 受限豁免**”，不是内置 RBAC：

| 动作 | 谁负责批准 | nebis 的强制边界 |
| --- | --- | --- |
| 修改团队技能/策略/知识页 | Git 平台的分支保护、PR/MR 审阅、CODEOWNERS/必需检查 | `remote team validate` 离线校验；不合规时 `export --write` 退出 `3` 并清理不合规宿主链接；`--force` 不能越过硬栅栏 |
| 合并本地提案到项目 store | 成员本人（或团队约定的本地审阅流程） | 默认 `AUTO_MERGE_MEMORY_ADD=false`；`proposal accept` 人工确认；技能改动需对应验证（T2 before-after 或 T3 replay） |
| 团队策略豁免（仅启发式静态发现） | 组织/团队评审人按 Git 流程批准 | 仅 `bypass-phrase` / `second-control-layer` 可豁免；必须写 `approvedBy`/`approvedAt`/`expiresAt`（可选 `ticket`）；不能豁免 secret、本机路径、签名、摘要、frontmatter/结构、撤销或白/黑名单；父级 `block` 时子级单独声明豁免无效，必须在父级同样声明 |
| 团队技能发布 | 团队负责人 + 发布流程 | `publish.allowSkills`、Replay 隔离与镜像 digest 要求；团队模式拒绝历史自动合入条目；不能 `--force` 绕过 |
| 团队仓库写入 | 只能通过 Git 提交/PR | `--scope team` 写入退出 `2`；nebis 不直接写团队仓库（目录 provider 的 `remote publish` 只写 clone 的 `assets/`，由人提交推送） |
| 撤销/退役 | 团队评审后改清单/registry revoke | `status: revoked/deprecated` 向下传播；版本化 tombstone 只失效对应旧版本/摘要，name-level 撤销阻断整个名称且父级优先；被撤销技能不能导出，user/project 同名本地技能也被拒绝；不因本地配置放宽 |

**重要限制**：`approvedBy` 只是声明标签，不是已认证身份；`ticket` 只是留痕，不是工单系统集成。若需要真正的身份认证、审批流或职责分离，必须由外部 Git 平台/工单系统提供；nebis 不新增账号/RBAC/在线审批服务。

## 3. 变更流程

### 3.1 团队技能/知识变更（建议流程）

1. 在团队仓库开分支，修改 `skills/<name>/SKILL.md` 或 `assets/` 页面；
2. 同步更新 `nebis-team.json` 中的 `sha256` / `packageDigest`（如策略要求）；需要签名时重签 `nebis-team.sig`；
3. 本地运行 `nebis remote team validate --dir . --json`；CI 使用 `--trusted-policy-hash` 与 `--changed <paths>`；
4. 人工评审（PR/MR）后合并；成员同步仓库；
5. 成员本地 `export --write` 重新链接宿主可见技能；若策略收紧导致不合规，导出会拒绝（退出码 `3`）并清理链接，需先修复团队源。

### 3.2 策略变更

1. 修改 `nebis-team.json` 的 `policy`（父级/子级按严格继承规则）；
2. 运行 `nebis remote team policy-hash --dir .` 得到新摘要；
3. 由维护者在**仓库外**更新 CI 受信变量 `NEBIS_TRUSTED_POLICY_HASH`；
4. 走 PR/CI；子团队若试图放宽父级策略，合并后的有效策略仍取更严格值，CI 应提示冲突/收紧结果；
5. 策略变更后，团队技能的 Replay 证据、摘要、签名与豁免可能失效，需重新验证。

### 3.3 豁免与复核

1. 仅在父级与子级都声明同一条豁免（`skill` + `code` 相同、元数据一致）时生效；
2. 写清 `approvedBy`、`approvedAt`、`expiresAt`、可选 `ticket`；`expiresAt` 到期后自动失效；
3. 豁免只放宽启发式静态发现，不放宽 secret/本机路径/签名/摘要/撤销/白黑名单；
4. `nebis report --skill-admissions` 从账本生成离线审计报告（含豁免留痕，不写豁免 reason）；`ledger.jsonl` 哈希链断链时 fail-closed。

### 3.4 撤销、退役与回滚

- 撤销/弃用：在团队清单把技能状态改为 `revoked`/`deprecated`，或经 `@nebis/registry revoke` 写入完整 ISO `revokedAt`/`since` 并保留 `sha256`/`packageDigest`/`version` 与 `revokedVersions` tombstone；父级 name-level 撤销强制传播到子级（子级显式 `published` 不能覆盖），父级/子级 versioned tombstone 只匹配对应版本/摘要。
- 成员同步后 `@nebis/registry publish` 对撤销名称默认仍拒绝“同名同版本/未 bump”重发，显式 `--allow` 或 `rollback` 只发布新版本且保留旧 tombstone；`export --write` / `export --pack --write` 清理受管链接/副本/zip，同时因 revoked/denied 以退出码 `3` 拒绝并把 `skill:admission` 记为 `ok:false`。`doctor` 文本/JSON/`problems` 报告 `staleExports`（链接、副本、pack、清理失败、过期 pack 位置），离线 pack 明确“可能过期”，`gc` 保留被引用快照。
- 运行中 Agent 的已加载 `SKILL.md`、已复制到宿主的目录副本与已上传 pack 不会即时撤回；清理后需要 reload/新会话/重新上传，`host-copy-unmanaged` 副本只报告不删除。
- 团队仓库回滚：用 Git revert/回退到上一合规提交，重新运行 `remote team validate` 与 CI；nebis 不提供远程仓库回滚命令。manifest 回退不能重新激活本地已标记撤销的快照（`revoked.json`/本地 tombstone 阻止复用）。
- 本地提案回滚：使用 `proposal rollback` / `audit --rollback`（预览确认），不影响团队仓库。

### 3.5 策略继承、冲突裁决、豁免交集与撤销传播语义权威矩阵

本节是团队策略继承与冲突治理的权威语义汇总，与 [SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md)、[SPEC-25](./spec-25-unified-effective-policy-and-admitted-view.zh-CN.md)、[SPEC-26](./spec-26-revocation-state-machine-and-propagation.zh-CN.md) 和 [SPEC-50](./spec-50-cross-scope-and-team-conflict-governance.zh-CN.md) 保持一致；父级只能收紧、不能放宽。`remote team validate --explain --json` 的 `policyInheritance` 实时输出生效链、收紧冲突、豁免交集与撤销传播明细。

| 字段/语义 | 继承规则 | 冲突裁决与说明 | 规范来源 |
| --- | --- | --- | --- |
| Boolean 安全开关（`replay.requireIsolation`、`replay.requireImageDigest`、`skills.requireDigest`、`requirePackageDigest`、`requireMandatoryDigest`、`requireSignature`） | 逻辑 OR：任一层为 `true` 即生效 | 子级 `false` / 缺省被父级 `true` 覆盖时记录 `tighteningConflicts`，`reason: 'monotonic-tighten'` | SPEC-06、SPEC-25、SPEC-50 |
| Boolean 放宽类开关（`autoMergeMemoryAdd`、`publish.enabled`、`publish.allowSkills`） | 逻辑 AND：任一层为 `false` 即收紧 | 子级 `true` 被父级 `false` 覆盖时记录收紧冲突；不允许子级重新开启 | SPEC-06、SPEC-25、SPEC-50 |
| 预设与枚举（`preset`、`staticFindings`、`skills.verification`） | 取更严格档位：`strict > balanced > permissive`、`block > warn`、`replay > before-after` | 父级更严格时覆盖子级并记录收紧冲突；子级放宽声明不能生效 | SPEC-06、SPEC-25、SPEC-29、SPEC-50 |
| 数值阈值（`skills.revocationMaxAgeHours`） | 正整数取更小值；`0` 仅在没有任何层启用门禁时表示关闭 | 父级更小（或启用正数而子级关闭/缺省）时覆盖并记录收紧冲突 | SPEC-26、SPEC-39、SPEC-50 |
| 技能允许列表（`allowedSkills`） | 列表交集：所有声明层都必须允许 | 父级删去子级条目的交集收缩记录为收紧冲突；`[]` 表示不允许任何技能，不能被子级扩大 | SPEC-06、SPEC-16、SPEC-25、SPEC-50 |
| 技能拒绝列表与拒绝公钥（`deniedSkills`、`deniedPublicKeys`） | 列表并集：任一层拒绝即拒绝 | 父级新增的拒绝项覆盖子级，记录收紧冲突；拒绝优先于允许 | SPEC-06、SPEC-16、SPEC-50 |
| 信任公钥（`trustedPublicKeys`） | 列表交集（按 SPKI 指纹）；空交集 fail-closed | 父级移除子级固定公钥时记录收紧冲突；子级不能扩大父级信任锚 | SPEC-06、SPEC-07、SPEC-50 |
| 策略豁免（`exemptions`） | 豁免交集：按 `(skill, code)` 取交集，且所有声明层元数据必须一致 | 仅父级与所有子级都声明同一豁免才生效；仅子级或仅父级声明均不进入有效豁免；`exemptionIntersection` 列出生效项及声明来源 | SPEC-16、SPEC-50 |
| 策略撤销与版本化 tombstone（`revoked`、`revokedVersions`/`tombstones`） | name-level 撤销强制向下传播且父级优先；versioned tombstone 按 `version`/`sha256`/`packageDigest` 定向失效 | 子级显式 `published` 不能覆盖父级 name-level 撤销；新版本需显式 bump 且不被旧版本 tombstone 误伤；`revocationPropagation` 列出传播到子级的条目 | SPEC-26、SPEC-50 |
| 跨作用域知识冲突 | `team:mandatory` > `project` > `team` > `user` > `builtin` | `team:mandatory` 覆盖冲突 `overridable: false`；跨作用域矛盾/遮蔽给出 `resolution` 与可预览 `nebis knowledge govern --action pause|archive ...` 建议，不自动改写数据 | SPEC-50 |
| `--scope team` 写入 | 一律只读拒绝（退出码 `2`，`ERR_USAGE`） | 团队仓库只能经 Git/PR 变更；本地 `project`/`user` 治理命令不能反向写团队目录 | SPEC-06、SPEC-08、SPEC-50 |

## 4. 样例仓库演练

### 4.1 演练内容

`scripts/verify-team-governance.mjs` 在隔离临时目录创建：

- `org-baseline`：`allowedSkills` 含共享策略、团队 A/B 技能、额外技能与 bypass 测试技能；`deniedSkills: ["blocked-skill"]`；`requireDigest: true`；`staticFindings: "block"`；`shared-policy` 为 mandatory policy 技能；
- `team-a`：`extends: ["../org-baseline"]`，只允许 `shared-policy` 与 `team-a-skill`；
- `team-b`：`extends: ["../org-baseline"]`，尝试把 `autoMergeMemoryAdd` 设为 `true`、`staticFindings` 设为 `"warn"`，并允许 `team-b-skill`、`extra-skill`、`bypass`。

脚本依次验证：两团队独立 `policy-hash`/`validate`/`doctor` 目录、`--scope team` 只读、父级白名单交集、父级黑名单、摘要篡改检测与导出拒绝、父级 `staticFindings: block` 传播、子级单独豁免无效、父级批准后豁免生效。

### 4.2 本次结果（2026-12-28）

- 27 步全部通过，`ok: true`；
- 策略摘要（示例）：`org-baseline` `abdffc6b…`、`team-a` `f9282c7c…`、`team-b` `ce14a6c4…`；
- 目录：`team-a` 只看到 `shared-policy` + `team-a-skill`；`team-b` 只看到 `shared-policy` + `team-b-skill` + `extra-skill`；
- `nebis add ... --scope team` 退出码 `2`，`errorCode: ERR_USAGE`；
- 子级加入父级未允许的 `not-in-parent`：validate 退出 `1`，`admission: denied`；父级 `deniedSkills` 中的 `blocked-skill` 同样被拒绝；
- 修改 `team-a-skill` 正文后 validate 退出 `1`（`skill-digest-mismatch`），`export --write` 退出 `3`；恢复正文后 validate 通过；
- 子级 `staticFindings: "warn"` 不能放宽父级 `block`：`bypass` 技能触发 `static-finding-blocked`；子级单独声明豁免仍失败；父级与子级都声明同一豁免后 validate 通过，`bypass` 为 `admitted`，豁免状态 `applied`。

### 4.3 复现

```bash
node scripts/verify-team-governance.mjs --json
node --test packages/cli/test/multi-team-governance.mjs
```

`packages/cli/test/multi-team-governance.mjs` 已接入 `npm test`，作为样例仓库演练的自动回归守卫。

## 5. 与既有 SPEC/测试的对应

| 主题 | 规范/测试 |
| --- | --- |
| 清单、策略、严格继承 | [SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md)；`packages/cli/test/spec-06-team-policy.mjs`、`policy-precedence.mjs`、`team-policy-snapshot.mjs` |
| 发布/技能门禁 | [SPEC-07](./spec-07-team-publish-and-skill-gates.zh-CN.md)；`spec-07-team-publish-gates.mjs`、`publish.mjs`、`pull.mjs` |
| CI 校验 | [SPEC-08](./spec-08-team-repo-ci-validation.zh-CN.md)；`spec-08-team-ci-validate.mjs` |
| 逐技能信任/准入 | [SPEC-15](./spec-15-per-skill-trust-report-and-unified-admission.zh-CN.md)；`spec-15-skill-trust-report.mjs`、`host-support.mjs` |
| 策略扩展/豁免/审计 | [SPEC-16](./spec-16-enterprise-governance-control-plane.zh-CN.md)；`spec-16-stage2-governance.mjs`、`next-round-governance.mjs` |
| 整包完整性/签名/审计链 | [SPEC-17](./spec-17-skill-package-integrity-and-audit-chain.zh-CN.md)；`spec-17-trust-integrity.mjs`、`ledger-integrity.mjs` |
| 多团队样例演练 | `scripts/verify-team-governance.mjs`、`packages/cli/test/multi-team-governance.mjs` |

## 6. 限制与未验证

- **不是真实多团队试点**：样例仓库在临时目录中创建，使用本地 Git 之外的直接文件变更模拟评审后的提交；没有真实远程 Git、分支保护、CODEOWNERS、工单系统或团队成员参与。
- **没有内置 RBAC/在线审批**：权限与审批由外部 Git 平台/CI/工单承担；nebis 只做离线校验、策略执行与审计留痕。
- **`approvedBy` 不认证身份**：它只是策略声明标签；无法防止有写权限的人伪造批准字段，需由 Git 评审/签名与受控 CI 保护。
- **跨团队自动发现不在范围内**：一次运行只解析一个团队源；跨团队共享通过 Git 或发布/拉取流程，不提供多租户目录服务。
- **真实试点反馈未收集**：多团队协作流程、审核职责与变更耗时尚未由真实团队验证；按计划只补文档与样例演练，不扩张策略面或实现新控制面。
- **不宣称运行时权限符合性**：团队策略证明的是发布完整性、策略准入与内容诊断，不是运行时权限符合、技能安全或通用 prompt-injection 检测。

## 7. 修订记录

- **2026-12-28**：P1-06 完成。新增多团队目录模型、审核权限边界、变更流程、样例仓库演练与限制说明；新增 `scripts/verify-team-governance.mjs` 与 `packages/cli/test/multi-team-governance.mjs`；27 步演练通过；未新增顶层命令、策略字段、RBAC 或在线审批服务；真实团队试点反馈仍未收集。
- **2027-01-02**：SPEC-50 完成。同步版本至 CLI `0.7.0-beta.1`，新增“策略继承、冲突裁决、豁免交集与撤销传播语义权威矩阵”；补充跨作用域冲突裁决与 `--scope team` 只读边界说明；策略继承仍保持单调收紧，未引入在线 RBAC 或自动改写。
- **2027-01-02（SPEC-52）**：补充[团队从零接入指南](./guides/team-onboarding.md)、[故障排查与恢复总手册](./operations/troubleshooting.md)与[运行时证据与控制](./testing/runtime-conformance.md)交叉链接；既有 RBAC/`approvedBy` 声明、真实试点未收集与证据边界不变。
- **2027-01-02（v0.7.0 正式版）**：从 `0.7.0-beta.1` 转正至稳定版 CLI `0.7.0`；多团队治理语义、RBAC/`approvedBy` 声明边界与真实试点未收集口径保持不变。
