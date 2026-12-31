# 通用团队 Git 仓库契约与接入指南

本文描述**平台无关**的团队知识仓库契约：任何 Git 托管平台、任何成员本机都能按同一套文件结构与命令接入。内核保持离线、零网络调用与零第三方运行时依赖；Git 提交、拉取、推送与 CI 触发由团队自己的工具链完成。

多团队（组织基线 + 多个团队仓库）、审核权限边界、变更/豁免/撤销流程与样例仓库演练见[多团队协作与治理规范](./team-multi-team-governance.zh-CN.md)。

## 1. 单仓目录契约

团队仓库的本地 clone 即团队知识库，采用单仓结构：

```text
<team-repo>/
  nebis-team.json          # 清单 + policy 块（团队模式唯一标识）
  assets/
    index.json             # 已发布页面索引（pages: slug → { slug, title, file, updatedAt }）
    <prefix>/<proposal>.md # 已发布记忆页与技能页
  skills/<name>/           # 团队共享技能整包（SKILL.md 及随包脚本/引用/资源）
```

`nebis-team.json` 保持 `schema: 1`，完整示例：

```json
{
  "schema": 1,
  "id": "team-example",
  "name": "Example Team",
  "policy": {
    "replay": {
      "requireIsolation": true,
      "requireImageDigest": true
    },
    "autoMergeMemoryAdd": false,
    "publish": {
      "enabled": true,
      "allowSkills": false,
      "denyProjects": [],
      "slugPrefix": "nebis"
    }
  },
  "skills": {}
}
```

`policy` 块可选；缺省时按最严默认值生效（`replay.requireIsolation=true`、`replay.requireImageDigest=true`、`autoMergeMemoryAdd=false`、`publish.enabled=true`、`publish.allowSkills=false`、`publish.denyProjects=[]`、`publish.slugPrefix="nebis"`）。未知或非法字段会让清单 fail-closed，不会回退到本机配置。

## 2. 环境变量与 provider 配置

`NEBIS_TEAM_DIR` 与 `NEBIS_REMOTE_DIR` 统一指向**团队仓库根目录**；目录 provider（`packages/cli/examples/remote-provider-dir.mjs`）识别到根目录存在 `nebis-team.json` 时自动读写 `<repo>/assets/`。旧配法 `NEBIS_REMOTE_DIR=<repo>/assets` 仍兼容。

```bash
export NEBIS_TEAM_DIR="$HOME/team-knowledge"
export NEBIS_REMOTE_DIR="$HOME/team-knowledge"
export NEBIS_REMOTE_PROVIDER="$(npm root -g)/@nebis/cli/examples/remote-provider-dir.mjs"
nebis remote provider doctor
```

`NEBIS_REMOTE_DIR` 指向不含 `nebis-team.json` 的普通目录时按个人模式处理，不会误判为团队仓库。

## 3. 团队策略与 fail-closed 规则

- 团队仓库合法时，`nebis-team.json` 的 `policy` 覆盖本机 `.nebis/config.json` 中的同名安全与发布开关：`REPLAY_REQUIRE_ISOLATION`、`REPLAY_REQUIRE_IMAGE_DIGEST`、`AUTO_MERGE_MEMORY_ADD`、`PUBLISH_ENABLED`、`PUBLISH_ALLOW_SKILLS`、`PUBLISH_DENY_PROJECTS`、`PUBLISH_SLUG_PREFIX`。
- 成员可在个人机器修改本地配置，但在团队模式下这些本地改动对策略判定无效；`reflect-submit` 的 `submission.auto` 也不能在团队策略禁止时触发自动合入。
- 团队源已配置但目录缺失、清单缺失/损坏、或 `policy` 含未知/非法字段时，判定为 `teamMode=true, valid=false`，所有门禁 fail-closed 拒绝，绝不回退本地配置。
- 团队模式下的发布闸门对带 `overrode: ['auto-merge']` 的历史自动合入条目**一律硬拒绝**，没有 `--force` 豁免；需人工重新记录或 `proposal accept` 后再发布。
- 技能发布需要团队策略 `publish.allowSkills=true`，并且引用的 Replay 运行记录满足隔离与镜像 Digest 要求（`executor.type=docker`、`network=none`、`mount=ro|snapshot`、镜像固定 `@sha256:<64hex>`）；这些拒绝同样不能被 `--force` 豁免。
- 规范策略摘要（`nebis remote team policy-hash`）只覆盖 `policy` 块本身，不包含 `skills`、`version`、`publishedAt`、`description` 等运维字段；键顺序、空白与技能列表变化不会改变摘要。
- **Policy vs Knowledge 分层与运行时 Digest 校验**：`skills.<name>` 支持 `kind: "policy" | "knowledge"`、`mandatory: true` 与 `sha256`/`digest`；`policy.skills` 支持可选 `requireDigest` / `requireMandatoryDigest` / `requireSignature` / `trustedPublicKeys` / `verification` / `verificationRules` / `staticFindings`。声明摘要后运行时与 CI 均强制比对磁盘 `SKILL.md` 的 SHA-256，篡改或缺失（策略开启时）均 fail-closed 拒绝加载、`export --write` 拒绝（退出码 `3`）并清理已存在的宿主软链接。`requireSignature: true` 时仅信任 `policy.skills.trustedPublicKeys` 中的 PEM 公钥（不读取本机环境变量公钥），并重算清单规范摘要后验证 `nebis-team.sig`。
- **整包完整性与统一准入（SPEC-17）**：`skills.<name>.packageDigest` 可选，格式 `sha256:<64hex>`，覆盖 `skills/<name>/` 下全部普通文件（拒绝符号链接/特殊文件，算法见 [SPEC-17](./spec-17-skill-package-integrity-and-audit-chain.zh-CN.md)）；策略可选 `policy.skills.requirePackageDigest` 强制必填。未固定时报告标记 `packageCoverage: "skill-md-only"`，固定后修改任意辅助文件会触发 `skill-package-digest-mismatch` 硬拒绝；`packageDigest` 进入清单规范摘要与 Ed25519 签名覆盖范围。信任报告新增统一 `admissionResult`，`ledger.jsonl` 新记录带哈希链（`seq`/`eventId`/`prevHash`/`hash`，旧账本首次追加写入 `ledger:anchor`），`doctor` 与 `report --skill-admissions` 对断链 fail closed。
- **逐技能信任报告与统一准入（SPEC-15）**：`nebis doctor --skills --json` 输出 `skillTrust`，逐技能列出 `releaseSignature` / `digest` / `policy` / `frontmatter` / `staticFindings` / `runtimeConformance`（固定 `unobserved`）；`remote team validate` 与 `export` 消费同一诊断结果，`export --write` 在团队源不合规时退出 `3`、只清理既有不合规链接并写入 `ledger.jsonl` 的 `skill:admission` 事件。
- **静态启发式发现**：`bypass-phrase` 与 `second-control-layer` 默认只作为 `warnings`（`source: heuristic`）报告；在 `policy.skills.staticFindings: "block"` 时才阻断（`static-finding-blocked`）。`secret` / `local-path` 仍按既有红线硬拒绝。这些结果属于 C3 启发式诊断，不代表运行时权限符合性或通用 prompt-injection 检测。
- **多公钥与轮换**：`trustedPublicKeys` 可并列多个 PEM；先用新旧钥并存重签 `nebis-team.sig`，确认后移除旧钥，旧签名在旧钥移除后必须验证失败。报告中的 `signatureKeyId` 只来自实际验签通过的公钥（SPKI DER SHA-256 指纹前 16 位，SPEC-06 F-03）；信封 `keyId` 若存在必须是规范 16 位小写十六进制且匹配验签公钥（否则 `signature-key-id-invalid` / `signature-key-mismatch`），省略时按 `missing-legacy` 兼容。
- **企业内化治理（SPEC-16）**：`policy.skills` 还支持可选 `allowedSkills`（存在即启用白名单；`[]` 表示不允许任何团队技能）/ `deniedSkills`（黑名单，拒绝优先）、`deniedPublicKeys`（明确拒绝的签名者公钥，即使同时出现在 `trustedPublicKeys` 中也拒绝，原因码 `signature-denied`）以及 `exemptions`（只允许 `bypass-phrase` / `second-control-layer` 的限时审批豁免，字段含 `skill` / `code` / `reason` / `approvedBy` / `approvedAt` / `expiresAt` / 可选 `ticket`）。`exemptions` 不能放宽签名、摘要、凭据、本机路径、结构/frontmatter、撤销或技能白/黑名单；`secret` / `local-path` 豁免会在清单校验阶段 fail-closed。无新字段时旧 `teamPolicyHash` 不变。
- **宿主导出预检**：`export --write`、`export --pack --write` 与自动导出/刷新路径（`add`、`proposal accept`、`reflect` 自动导出、回滚刷新）均调用同一 `preflightTeamHostExport` + `reportBlocking`；团队诊断不合规时拒绝写入新的宿主可见内容（主导出命令退出码 `3`，非导出主命令显式标记拒绝并保持本地操作语义），不提供 `--force` 绕过。
- **离线审计导出**：`nebis report --skill-admissions [--days <n>] [--scope project|user] [--json] [--write]` 从 store 的 `ledger.jsonl` 读取 `skill:admission` 事件，追加 `skillAdmissions` JSON 区块 / 文本 / 自包含 HTML 报告（含采纳/拒绝/排除/未知计数、按技能汇总与豁免留痕，不含技能正文、匹配短语、密钥、绝对路径或豁免 `reason`）。ledger 末尾 torn 或中间损坏时 fail-closed 退出 `3` 并提示 `nebis doctor --repair-ledger --write`；不新增顶层命令。
- **阶段采用门槛**：RFC-0003 §6 的阶段 1→2 门槛（至少 3 个真实团队启用签名/digest 并在 CI 或导出触发拒绝、无诊断漂移）由试点/反馈清单核对（见 `docs/pilot-feedback-template.zh-CN.md` 与 SPEC-16 §4），仓库测试夹具不能替代真实采用证据。
- **多级团队继承（`extends`）**：`nebis-team.json` 支持可选 `extends: ["../org-baseline", ...]`（最多 4 层，自动防环）；父级安全策略只能收紧不可放宽，父子双方都固定 `trustedPublicKeys` 时只保留交集，父级 `mandatory` 策略不可被子级覆盖，父级 `revoked` 状态向下强制传播。
- **已准入视图、继承诊断与内容版本（SPEC-25）**：`recall`/`promptContext`/MCP `recall`/`nebis skills`/`trace` 只消费共享诊断 `admittedTeamSkills` 的 admitted 集合；被 deny、static block、mandatory denied 或 revoked 的团队技能不列出/不注入（active 豁免仍生效）。继承父级技能与其 `node.problems` 进入 doctor/validate/export 同一诊断，`validatePage` 使用合并后的有效策略，父级 `requirePackageDigest`/deny/static 等按合并策略作用于父级技能。`skill:admission` ledger 追加 `contentDigests`；准入后内容变化以 `team-content-changed` 拒绝。**user scope 已纳入团队准入**（SPEC-25 POLICY-010 / SPEC-26 `REVOCATION-001`）：团队源配置时 `export --scope user`、默认 user-scope `export --pack` 与 user-scope 自动导出/刷新运行同一预检，同名 local/user/project 技能命中团队 deny/revoked 会被拒绝（`ERR_SKILL_ADMISSION`）且 `recall` 不再静默返回；不同名 user 技能仍按个人视图导出，user scope 仍不主动拉取团队技能。本地 `SKILL_VERIFICATION_RULES` 只能收紧团队验证为 `replay`，不能降级为 `before-after`。
- **撤销状态机与失效传播（SPEC-26 REVOCATION-001…016）**：`skills.<name>` 保留 `version`/`sha256`/`packageDigest`/`revokedAt`/`since`，manifest 可用 `revokedVersions`/`tombstones` 保存历史撤销；version/digest tombstone 只匹配对应旧版本/摘要，name-level `revoked` 阻断整个名称且父级撤销优先于子级显式 `published`。`export`/`export --pack` 遇到 revoked/denied/unknown 以退出码 `3` 拒绝（清理继续），ledger `skill:admission` 为 `ok:false`、`admissionResult.decision` 非 `admit`；server 端旧快照/旧 pack 在发布同名新版本后仍被 doctor 识别。Host 副本仅在 `host-manifest.json` 记录且摘要匹配时清理，不匹配只报 `host-copy-unmanaged`；unlink/清理失败写 `host:cleanup-failed`/`skill:cleanup-failed` ledger 事件。`pack-manifest.json` 自包含 `revoked` 快照、`generatedAt`/`lastUpdated`、`manifestDigest`、`files[].packageDigest/zipSha256/level/kind`；自定义 `--out` 记录位置，doctor 扫描或报告未监控；离线 pack 明确“可能过期”。快照目录使用 `sha256-<hex>`（兼容旧 `sha256:<hex>`），撤销写 `revoked.json`/本地 tombstone 阻止 manifest 回退重新激活，`gc` 只清理无引用快照。`doctor` 文本/JSON/`problems`/`diagnostics` 输出 `staleExports`（默认退出 `0`，`--strict` 非 0），manifest 缺失撤销时间报 `revocation-time-unknown`；`publishedAt` 暴露并纳入 release digest/签名（旧 manifest 无该字段仍验证）。team 源不可读或签名失败时用本地缓存撤销状态继续扫描并报 `team-source-unavailable`。**运行中 Agent 边界**：撤销只在下次加载/导出/新会话生效，已加载到上下文或已复制/上传的副本不会自动撤回，需 reload/新会话/重新上传，`runtimeConformance` 始终 `unobserved`。

## 4. 发布与回读最小流程

```bash
# 1. 在团队仓库 clone 中同步最新（保持工作区干净）
cd "$HOME/team-knowledge" && git pull --rebase

# 2. 回到沉淀了知识的项目目录，预览并发布
cd /path/to/project
nebis remote publish plan
nebis remote publish <proposal-id> --write
# 或一次发布所有就绪项
nebis remote publish all --write

# 3. 页面与 assets/index.json 已写入团队仓库 clone；由人检查后提交并推送
cd "$HOME/team-knowledge"
git diff -- assets/
git add assets/ && git commit -m "assets: publish <proposal-id>" && git push
```

其他成员同步团队仓库后可用 `nebis pull`（或 `nebis remote pull`）只读查询；发布成功的 `verified` 表示本地目录回读核对通过，不等于已经推送到远端 Git 服务器。

已发布页面包含 `title`、`type`、`project`、`nebis_proposal`、`nebis_hash`、`nebis_kind`、`nebis_project`、`nebis_policy_hash`、`nebis_auto_merged`、`source: nebis`；技能页额外写入 `nebis_replay_run`、`nebis_replay_executor`、`nebis_replay_image`、`nebis_replay_network`、`nebis_replay_mount`。本地 `publish/jobs/<id>.json` 记录 `policy.source`、`policy.hash`、`teamRepoBaseHead` 与 `approval.autoMerged` 便于审计。

## 5. CI 校验接入

维护者首次配置或修改团队策略后，计算规范化策略摘要并写入**仓库外**的 CI 受信变量 `NEBIS_TRUSTED_POLICY_HASH`：

```bash
nebis remote team policy-hash --dir .
```

CI 中执行确定性、离线可运行的校验：

```bash
CHANGED=$(git diff --name-only "$CI_BASE_SHA" "$CI_HEAD_SHA" | paste -sd, -)
nebis remote team validate \
  --dir . \
  --trusted-policy-hash "$NEBIS_TRUSTED_POLICY_HASH" \
  --changed "$CHANGED"
```

- `--dir <team-repo>`：目标团队仓库根目录，缺省取 `NEBIS_TEAM_DIR` 或当前工作目录。
- `--trusted-policy-hash <64-hex>` 或环境变量 `NEBIS_TRUSTED_POLICY_HASH`：校验当前 `nebis-team.json` 的策略摘要未被篡改。
- `--changed <paths>`：逗号分隔或重复传入的变更路径列表；只要求本次新增/修改页面的 `nebis_policy_hash` 等于当前策略摘要，存量未改页面只校验格式、正文 hash、来源元数据、隐私与禁自动合入等不变量。
- 不传 `--changed` 为全量模式：全仓所有资产页的 `nebis_policy_hash` 都必须等于当前策略摘要。
- 通过退出码 `0`；校验失败退出码 `1` 并输出结构化 `{ ok: false, errors: [{ code, file, detail }], warnings: [], skillTrust }`（`--json`）；参数错误退出码 `2`。默认静态启发式发现只进入 `warnings`，不改变退出码。
- CI 模板（[docs/templates/team-repo-pr-gate.yml](./templates/team-repo-pr-gate.yml)）用 `nebis remote team validate --dir . --json ... > nebis-team-trust-report.json` 生成机器可读信任报告 artifact，并在失败时仍上传报告；阻断与否只由 validate 的退出码决定，CI 不重算规则、不产生第二套判定。其他 CI 平台按相同 shell 契约保存该 JSON 即可。

校验覆盖：清单与 `policy` 合法性、策略摘要防篡改、`assets/index.json` 完整性与孤立页面/符号链接、页面来源与审计字段、策略摘要一致性、禁止自动合入条目、正文 hash 一致性、本机路径与密钥红线、技能 Replay 证据字段、`skills/<name>/SKILL.md` 结构、frontmatter/声明字段、Digest 一致性、静态启发式发现与合并冲突检查。

可复用的 GitHub Actions PR 门禁模板见 [docs/templates/team-repo-pr-gate.yml](./templates/team-repo-pr-gate.yml)（串联 `nebis remote team validate`、`@nebis/registry verify` 与 `@nebis/registry pr-summary` 自动 PR 评论）。

### 已知限制

- **直推默认分支属于事后校验**：不设 MR 审批或分支保护时，CI 在 push 后运行；不合规内容在被拦截前可能已进入分支，需要维护者手工回退清理。
- **离线静态字段无法防伪造**：CI 校验技能页中的 Replay 证据字段（`docker`、`@sha256`、`network=none`、`mount!=rw`），但离线内核不做远程签名，无法仅凭静态字段证明本地确实在容器内运行过；彻底防伪需后续在受控 CI runner 中重跑 Replay。
