# SPEC-06：团队清单与策略契约

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-06（对应方案 Spec A） |
| **状态** | 待实施 |
| **优先级** | P0 |
| **所属计划** | [SPEC-PLAN-2026-12-24](./spec-plan-2026-12-24.zh-CN.md) |
| **依赖** | 无 |
| **预估规模** | M（1–2 人日） |

---

## 1. 背景与问题

当前 [packages/cli/src/team.ts](../packages/cli/src/team.ts) 仅从 `nebis-team.json` 读取 `schema`、`id`、`name` 与 `skills` 状态（`published`/`deprecated`/`revoked`），不包含任何安全或发布策略。所有关键安全开关（`REPLAY_REQUIRE_ISOLATION`、`REPLAY_REQUIRE_IMAGE_DIGEST`、`AUTO_MERGE_MEMORY_ADD`、`PUBLISH_ALLOW_SKILLS`、`PUBLISH_DENY_PROJECTS`）均来自本机 `.nebis/config.json`，且存在三处短板：

1. **普通成员可在本地关闭安全闸门**：在团队协作中修改本机 `config.json` 即可关闭容器隔离或开启自动合入；
2. **`reflect-submit` 绕过配置**：[commands-reflect.ts](../packages/cli/src/commands-reflect.ts#L250) 中 `submission.auto` 直接覆盖 `config.AUTO_MERGE_MEMORY_ADD`；
3. **目录入口不统一**：`NEBIS_TEAM_DIR` 指向团队仓库根，而 [remote-provider-dir.mjs](../packages/cli/examples/remote-provider-dir.mjs) 直接写 `NEBIS_REMOTE_DIR` 根目录，未适配 `<team-repo>/assets/` 单仓结构。

---

## 2. 目标与非目标

### 目标

- 定义通用单仓结构与 `nebis-team.json` 可选 `policy` 块（保持 `schema: 1` 向后兼容）。
- 实现统一的团队模式检测与 fail-closed 策略解析器：团队模式下团队清单策略覆盖本机 `config.json` 同名项及 `reflect-submit` 的 `submission.auto`。
- 定义规范化 `policy` 块的 SHA-256 策略摘要算法（供 SPEC-07 写入审计与 SPEC-08 CI 校验复用）。
- 适配 `remote-provider-dir.mjs` 自动识别团队仓库根并读写 `assets/` 子目录。

### 非目标

- 不在本 Spec 修改 `publish` 门禁或页面渲染格式（见 SPEC-07）。
- 不在本 Spec 实现 CI 校验命令行（见 SPEC-08）。
- 不阻止用户在个人模式下（未配置团队仓库）自由修改本机 `config.json`。

---

## 3. 核心契约设计

### 3.1 单仓目录结构

```text
<team-repo>/
  nebis-team.json          # 清单 + policy 块（团队模式唯一标识）
  assets/                  # 已发布记忆页 + index.json
  skills/<name>/SKILL.md   # 团队共享技能
```

### 3.2 `nebis-team.json` `policy` 块 Schema（`schema: 1`）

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

字段校验规则：
- `policy` 字段可选；若存在，必须为非数组 JSON 对象，且仅允许已知字段（未知顶层/嵌套字段记为 `manifest-policy` problem 并触发 fail-closed）。
- `policy.replay.requireIsolation`：boolean，团队模式缺省 `true`。
- `policy.replay.requireImageDigest`：boolean，团队模式缺省 `true`。
- `policy.autoMergeMemoryAdd`：boolean，团队模式缺省 `false`。
- `policy.publish.enabled`：boolean，团队模式缺省 `true`。
- `policy.publish.allowSkills`：boolean，团队模式缺省 `false`。
- `policy.publish.denyProjects`：非空字符串数组（元素 trim 后去重排序），团队模式缺省 `[]`。
- `policy.publish.slugPrefix`：符合 `/^[a-z0-9][a-z0-9-]*$/` 的字符串，团队模式缺省 `'nebis'`。
- `policy.skills`（可选，对象，仅允许以下字段，出现时进入 canonical policy 与摘要）：
  - `requireDigest` / `requireMandatoryDigest` / `requireSignature`：boolean，分别要求团队技能/强制策略技能/发布签名带有摘要或 Ed25519 签名；
  - `trustedPublicKeys`：PEM 公钥字符串数组（`trustedPublicKeys` 仅在 `requireSignature` 或签名相关策略下生效，进入规范摘要时去重排序）；
  - `verification`：`before-after` | `replay`，团队默认技能验证档位；
  - `verificationRules`：不超过 32 条、匹配顺序在前的技能验证规则（`match` + `require`），与本地规则合并时团队规则在前。
  - `staticFindings`（SPEC-15，可选）：`"warn"` | `"block"`，缺省 `"warn"`；控制 `bypass-phrase` / `second-control-layer` 启发式静态发现是否阻断（`secret` / `local-path` 仍按既有红线硬拒绝）。缺省或显式 `"warn"` 不写入规范摘要，旧策略摘要保持不变；仅 `"block"` 进入规范摘要并参与继承收紧合并。
  - `allowedSkills` / `deniedSkills`（SPEC-16，可选）：技能白名单/黑名单，元素为合法技能名（≤256 项，去重排序）；`deniedSkills` 优先。`allowedSkills` 一旦出现即启用白名单，空数组 `[]` 表示不允许任何团队技能；黑名单空数组省略。继承时白名单取交集、黑名单取并集。
  - `deniedPublicKeys`（SPEC-16，可选）：PEM 公钥数组（去重排序），与 `trustedPublicKeys` 重叠时拒绝优先，签名命中时原因码为 `signature-denied`；继承取并集。
  - **签名者身份与 `keyId` 规范（F-03）**：公钥规范指纹为 SPKI DER 字节的 SHA-256（`sha256:<64小写十六进制>`，跨平台不受 PEM 换行与空白影响），规范 `keyId` 取该指纹前 16 位小写十六进制（`/^[a-f0-9]{16}$/`）。验签必须将 `nebis-team.sig` 的 `keyId`（若存在）严格绑定到实际验签通过的公钥：格式非法（含大写/空白/非十六进制）拒绝为 `signature-key-id-invalid`，与验签公钥不匹配拒绝为 `signature-key-mismatch`；旧签名省略 `keyId` 时仅以显式 `missing-legacy` 状态按实际验签公钥导出 `signerKeyId`/`signerFingerprint`。Trust Report 的 `signatureKeyId` 只能来自验签结果，严禁直接读取未验签信封 JSON。
  - `exemptions`（SPEC-16，可选）：审批/豁免记录数组（≤64 条），每条只允许 `skill` / `code`（仅 `bypass-phrase` 或 `second-control-layer`）/ `reason`（≤500，单行）/ `approvedBy`（≤128）/ `approvedAt` / `expiresAt`（真实 `YYYY-MM-DD`，`expiresAt >= approvedAt`）/ 可选 `ticket`；未知字段、重复 `(skill, code)` 或试图豁免 `secret` / `local-path` / 签名 / 摘要等硬栅栏均在清单校验阶段 fail-closed。继承按 `(skill, code)` 取交集且同键元数据必须一致。无新字段或空数组（`allowedSkills` 除外）时不进入规范摘要，旧策略摘要不变。
- `nebis-team.json` 可选 `extends`：最多 4 个相对路径的父团队清单，继承时父级安全策略只能收紧、不可放宽；父子均固定 `trustedPublicKeys` 时只保留交集，父级 `revoked` 强制向下传播。

### 3.3 团队模式检测规则

统一封装 `resolveTeamMode({ cwd, home, env, config })`：

1. 候选根目录按优先级查找：
   - `env.NEBIS_TEAM_DIR`
   - `config.TEAM_DIR`
   - `env.NEBIS_REMOTE_DIR`（若该目录直接包含 `nebis-team.json` 则命中；否则若目录名为 `assets` 且其父目录包含 `nebis-team.json`，兼容识别父目录为仓库根）
2. 判定结果：
   - **未配置团队源**（候选均为空，或 `NEBIS_REMOTE_DIR` 指向普通非团队目录且不含 `nebis-team.json`）：`teamMode: false`，完全沿用个人模式与本机 `config.json`。
   - **已配置团队源且 `nebis-team.json` 合法**：`teamMode: true, valid: true`，返回归一化后的 `effectivePolicy` 与 `policyHash`。
   - **已配置团队源但目录缺失 / 清单缺失 / JSON 损坏 / `policy` 字段非法**：`teamMode: true, valid: false`，返回 `problems[]`；**严禁回退到本机 `config.json`**，下游门禁一律 fail-closed 拒绝。

### 3.4 策略优先级与 Fail-Closed 语义

提供 `applyTeamPolicy(config, teamState)`：

- 当 `teamState.teamMode === false`：原样返回 `config`（个人模式行为不变；`AUTO_MERGE_MEMORY_ADD` 仍保持默认 `false`，允许本机显式设为 `true`）。
- 当 `teamState.teamMode === true && teamState.valid === true`：以下字段由 `teamState.policy` 强制覆盖，本地 `config.json` 同名项失效：
  - `REPLAY_REQUIRE_ISOLATION` ← `policy.replay.requireIsolation`（缺省 `true`）
  - `REPLAY_REQUIRE_IMAGE_DIGEST` ← `policy.replay.requireImageDigest`（缺省 `true`）
  - `AUTO_MERGE_MEMORY_ADD` ← `policy.autoMergeMemoryAdd`（缺省 `false`）
  - `PUBLISH_ENABLED` ← `policy.publish.enabled`（缺省 `true`）
  - `PUBLISH_ALLOW_SKILLS` ← `policy.publish.allowSkills`（缺省 `false`）
  - `PUBLISH_DENY_PROJECTS` ← `policy.publish.denyProjects`（缺省 `[]`）
  - `PUBLISH_SLUG_PREFIX` ← `policy.publish.slugPrefix`（缺省 `'nebis'`）
  - 若 `policy.skills` 声明 `verification`，`SKILL_VERIFICATION` 由团队策略覆盖；`requireDigest` / `requireMandatoryDigest` 映射为 `TEAM_REQUIRE_SKILL_DIGEST` / `TEAM_REQUIRE_MANDATORY_SKILL_DIGEST`；`policy.skills.trustedPublicKeys` 是 `requireSignature` 的唯一信任来源，本地环境变量或本地配置不得追加信任公钥。
  - 本地 `SKILL_VERIFICATION_RULES` 不可放宽团队规则：合并时团队规则排在本地规则之前（团队规则先命中），总数不超过 32 条。
- 当 `teamState.teamMode === true && teamState.valid === false`：强制设置最严格值（`REPLAY_REQUIRE_ISOLATION: true`、`REPLAY_REQUIRE_IMAGE_DIGEST: true`、`AUTO_MERGE_MEMORY_ADD: false`、`PUBLISH_ENABLED: false`、`PUBLISH_ALLOW_SKILLS: false`），并附带 `teamPolicyInvalid: true` 标记供门禁明确报错。
- **`reflect-submit` 拦截**：[commands-reflect.ts](../packages/cli/src/commands-reflect.ts) 的 `autoMergeMemoryAdds` 在团队模式下（`teamMode === true` 且 `effectiveConfig.AUTO_MERGE_MEMORY_ADD !== true`）强制 `enabled = false`，即使用户/插件传入 `submission.auto = true` 也必须跳过自动合入。

### 3.5 规范化策略摘要（Canonical Policy Hash）

提供 `canonicalTeamPolicy(policy)` 与 `teamPolicyHash(policy)`：

- 先将缺省值补齐为完整规范结构（键按固定顺序排列，`denyProjects` 去重并按字典序升序）：
  ```json
  {
    "autoMergeMemoryAdd": false,
    "publish": {
      "allowSkills": false,
      "denyProjects": [],
      "enabled": true,
      "slugPrefix": "nebis"
    },
    "replay": {
      "requireImageDigest": true,
      "requireIsolation": true
    }
  }
  ```
- 计算完整 64 位小写 hex `sha256(JSON.stringify(canonical))`（`sha256:<64hex>` 或纯 64 位 hex，CLI 与 CI 统一使用 64 位小写 hex）。
- 当 `policy.skills` 设置了任一技能策略字段时，`canonical.skills` 按固定顺序追加 `requireDigest`、`requireMandatoryDigest`、可选 `requireSignature`、可选 `trustedPublicKeys`（去重排序）、可选 `verification`、可选 `verificationRules`、可选 `staticFindings`（仅 `"block"`；缺省/`"warn"` 省略以保持既有摘要兼容）；未设置时 `canonical.skills` 省略。
- 不包含 `nebis-team.json` 中的 `skills`、`version`、`publishedAt`、`description` 等高频运维字段，避免维护技能清单导致策略摘要漂移。

### 3.6 `remote-provider-dir.mjs` 单仓适配

更新 [packages/cli/examples/remote-provider-dir.mjs](../packages/cli/examples/remote-provider-dir.mjs)：
- 计算写入目录 `assetsDir`：若 `path.join(dir, 'nebis-team.json')` 存在，则 `assetsDir = path.join(dir, 'assets')`；否则 `assetsDir = dir`（向后兼容纯目录场景）。
- `index.json` 与 `<slug>.md` 的读写、路径穿越校验全部基于 `assetsDir`。
- `doctor` 输出明确标出 `teamRepoRoot`（若存在）与实际 `assetsDir`。

---

## 4. 涉及文件

- [packages/cli/src/team.ts](../packages/cli/src/team.ts)（`readManifest` 扩展 `policy` 校验、`canonicalTeamPolicy`、`teamPolicyHash`、`resolveTeamMode`、`applyTeamPolicy`）
- [packages/cli/src/cli-core.ts](../packages/cli/src/cli-core.ts)（`loadConfig` / `resolveContext` 接入团队模式与策略覆盖）
- [packages/cli/src/commands-reflect.ts](../packages/cli/src/commands-reflect.ts)（`autoMergeMemoryAdds` 拦截 `submission.auto`）
- [packages/cli/src/reflect-submit.ts](../packages/cli/src/reflect-submit.ts)（透传有效配置）
- [packages/cli/examples/remote-provider-dir.mjs](../packages/cli/examples/remote-provider-dir.mjs)（识别 `nebis-team.json` 自动读写 `assets/`）
- `packages/cli/test/spec-06-team-policy.mjs`（新增单测）

---

## 5. 验收标准

1. **团队模式覆盖生效**：团队模式下本地 `config.json` 设置 `REPLAY_REQUIRE_ISOLATION: false`、`REPLAY_REQUIRE_IMAGE_DIGEST: false`、`AUTO_MERGE_MEMORY_ADD: true`、`PUBLISH_ALLOW_SKILLS: true` 均无效；`reflect-submit` 传入 `submission.auto: true` 同样无法触发自动合入。
2. **向后兼容 + Fail-Closed**：不含 `policy` 块的旧版 `schema: 1` `nebis-team.json` 可正常加载，但安全项自动按最严默认值生效；`nebis-team.json` 损坏或 `policy` 字段非法时 fail-closed，不回退本地配置。
3. **个人模式不变**：未配置团队源时，本机 `config.json` 行为与现有全量测试 100% 一致。
4. **单仓读写正确**：`NEBIS_REMOTE_DIR` 指向含 `nebis-team.json` 的仓库根时，`remote-provider-dir.mjs` 将页面与 `index.json` 写入 `<repo>/assets/`；指向普通目录时仍写入根目录。
5. **摘要稳定性**：调整 `nebis-team.json` 的键顺序、空白、`skills` 列表或 `version` 不改变 `teamPolicyHash`；修改任一 `policy` 字段必然改变 `teamPolicyHash`。
