# SPEC-08：团队仓库通用 CI 校验入口

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-08（对应方案 Spec C） |
| **状态** | 待实施 |
| **优先级** | P0 |
| **所属计划** | [SPEC-PLAN-2026-12-24](./spec-plan-2026-12-24.zh-CN.md) |
| **依赖** | [SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md)、[SPEC-07](./spec-07-team-publish-and-skill-gates.zh-CN.md) |
| **预估规模** | M（1–2 人日） |

---

## 1. 背景与问题

由于试点期成员可直接 push 团队仓库 `main`（不设 MR 审批），且 nebis 内核离线运行在成员个人机器上，本地门禁无法阻止成员绕过工具直接手工修改团队仓库文件后推送。因此必须在团队仓库 CI 中提供一道**确定性、离线可运行、与具体 Git 托管平台解耦**的校验命令，作为真正的服务端防线。

---

## 2. 目标与非目标

### 目标

- 在 `remote` 命令组下新增通用子命令：
  - `nebis remote team policy-hash`：输出规范化 `policy` 块的 64 位 SHA-256 摘要，供维护者写入仓库外 CI 受信变量。
  - `nebis remote team validate`：对团队仓库执行全项静态合规校验，不合规时返回非零退出码并输出结构化错误清单（支持 `--json`）。
- 校验覆盖：策略摘要防篡改、`assets/index.json` 完整性、正文 hash 一致性、来源与审计元数据完整、无本机路径与敏感信息、拒绝自动合入条目、技能 Replay 证据字段合规、`skills/` 目录合法性。
- 区分**仓库级全量校验**与**页面级增量策略摘要校验**，避免未来升级团队策略导致存量历史页面误报失败。

### 非目标

- 不在本仓内提交任何内部 GitLab CI 文件、内部域名或 Runner 标签（仅提供平台无关的通用命令与最小 YAML 示例片段）。
- 不在离线校验命令中调用 Docker 或网络接口。

---

## 3. 核心契约设计

### 3.1 CLI 命令面（挂在 `remote` 分组）

不新增顶层核心命令，不新增命令分组（满足 RFC-0002 守卫）：

```bash
# 计算团队仓库 nebis-team.json 的规范化 policy 摘要
nebis remote team policy-hash [--dir <team-repo>] [--json]

# 校验团队仓库合规性（CI 入口）
nebis remote team validate \
  [--dir <team-repo>] \
  [--trusted-policy-hash <64-hex>] \
  [--changed <relpath1,relpath2,...>] \
  [--json]
```

参数说明：
- `--dir <team-repo>`：目标团队仓库根目录，缺省取 `NEBIS_TEAM_DIR` 或当前工作目录。
- `--trusted-policy-hash <64-hex>`：可选，也可通过环境变量 `NEBIS_TRUSTED_POLICY_HASH` 传入（命令行参数优先）。当提供时，强制要求当前 `nebis-team.json` 的 `policy` 摘要与之严格一致。
- `--changed <paths>`：可选，逗号分隔（或重复传参）的本次变更相对路径列表（由 CI 从 `git diff --name-only` 传入）。
  - 传入 `--changed` 时：仅要求**本次新增/修改的页面**的 `nebis_policy_hash` 等于当前受信策略摘要；存量未改页面只校验格式、正文 hash、无敏感信息等不变量。
  - 未传 `--changed` 时（全量模式）：要求全仓所有资产页的 `nebis_policy_hash` 均等于当前策略摘要。

### 3.2 校验项清单（逐项 fail-closed）

| 序号 | 校验类别 | 校验规则 | 失败条件 |
| :---: | --- | --- | --- |
| 1 | **清单与策略合法性** | 读取并严格校验 `nebis-team.json`（`schema: 1`、`id`、`name`、`policy`、`skills`） | 清单缺失、JSON 非法、schema 不符、含未知或非法 `policy` 字段 |
| 2 | **策略防篡改** | 计算 `teamPolicyHash(manifest.policy)` 并比对 `trustedPolicyHash`（若传入） | 摘要不匹配，或 `trustedPolicyHash` 非合法 64 位 hex |
| 3 | **索引完整性** | 校验 `assets/index.json` 为合法 JSON；每条索引指向的 `.md` 文件必须存在且不逃逸 `assets/`（拒绝符号链接）；`assets/` 下不得存在未登记在 `index.json` 中的孤立 `.md` 页面 | 索引损坏、悬空索引、路径穿越、符号链接、孤立页面 |
| 4 | **来源与审计元数据** | 解析每篇资产页 YAML frontmatter，校验必填字段：`title`、`type`、`project`、`nebis_proposal`（`p-YYYYMMDD-NNN`）、`nebis_hash`（12 位 hex）、`nebis_kind`（`memory`\|`skill`）、`nebis_project`（12 位 hex）、`nebis_policy_hash`（64 位 hex）、`nebis_auto_merged`（boolean）、`source: nebis` | 缺字段、格式非法、`source !== 'nebis'` |
| 5 | **策略摘要一致性** | 对待检页面（全量或 `--changed` 命中页）校验 `nebis_policy_hash === currentPolicyHash` | 页面策略摘要与当前受信策略不一致 |
| 6 | **禁止自动合入条目** | 校验 `nebis_auto_merged === false` | `nebis_auto_merged !== false` |
| 7 | **正文 Hash 一致性** | 从页面正文提取知识主体，按 `bodyHashOf({ kind, text, projectId })` 重算并与 `nebis_hash` 比对 | 正文被篡改导致 hash 不一致 |
| 8 | **隐私与凭据红线** | 复用 [publish.mjs](../packages/cli/src/publish.mjs) 的 `localPathIn` 与 [secrets.mjs](../packages/cli/src/secrets.mjs) 的 `findSecrets` 扫描所有资产页与 `skills/*/SKILL.md` | 命中本机路径（`/Users/...`、`/home/...`、`C:\...` 等）或密钥/凭据模式 |
| 9 | **技能发布与 Replay 证据** | 若 `nebis_kind === 'skill'`：校验 `policy.publish.allowSkills === true`；当 `policy.replay.requireIsolation === true` 时校验 `nebis_replay_run` 非空、`nebis_replay_executor === 'docker'`、`nebis_replay_network === 'none'`、`nebis_replay_mount` ∈ `{'ro','snapshot'}`；当 `policy.replay.requireImageDigest === true` 时校验 `nebis_replay_image` 含 `@sha256:<64hex>` | 策略禁止技能发布、缺 Replay 字段、非隔离执行或未钉住 Digest |
| 10 | **团队 `skills/` 目录** | 复用 [team.mjs](../packages/cli/src/team.mjs) 的 `readTeamSkills` 规则校验所有 `skills/<name>/SKILL.md`（命名、非符号链接、UTF-8、大小上限、frontmatter、无合并冲突标记） | 任一技能存在结构或冲突错误 |

### 3.3 输出格式与退出码

- 全部通过：退出码 `0`；`--json` 输出 `{ ok: true, dir, policyHash, trustedPolicyHash, checked: { pages, skills }, errors: [] }`。
- 存在任一错误：退出码 `1`；`--json` 输出 `{ ok: false, dir, policyHash, trustedPolicyHash, checked: { pages, skills }, errors: [{ code, file, detail }] }`。
- 参数错误：退出码 `2`。

### 3.4 通用 CI 接入示例（平台无关）

```sh
# 1. 维护者首次或在变更策略后，计算并更新 CI 受信变量 NEBIS_TRUSTED_POLICY_HASH
nebis remote team policy-hash --dir .

# 2. CI 流水线中执行（传入本次提交变更的文件列表）
CHANGED=$(git diff --name-only "$CI_BASE_SHA" "$CI_HEAD_SHA" | paste -sd, -)
nebis remote team validate \
  --dir . \
  --trusted-policy-hash "$NEBIS_TRUSTED_POLICY_HASH" \
  --changed "$CHANGED"
```

---

## 4. 涉及文件

- `packages/cli/src/team-validate.mjs`（新增：核心校验实现与命令处理）
- [packages/cli/src/cli.mjs](../packages/cli/src/cli.mjs)（`remote` 命令组新增 `team` 子命令路由与帮助文本）
- [packages/cli/src/publish.mjs](../packages/cli/src/publish.mjs)（导出 `localPathIn` 或共享正文解析原语，避免双份实现）
- `packages/cli/test/spec-08-team-ci-validate.mjs`（新增正负向单测，覆盖全部 10 项校验与 `--changed` 增量模式）

---

## 5. 验收标准

1. 合规团队仓库运行 `nebis remote team validate --trusted-policy-hash <hash>` 返回退出码 `0`。
2. 篡改 `nebis-team.json` 中任一 `policy` 字段、修改页面正文未更新 `nebis_hash`、注入本机路径或密钥、伪造 `nebis_auto_merged: true`、技能缺 Digest 或 `mount: rw`、存在未登记孤立页面，均导致校验返回退出码 `1` 并准确报告错误码与文件路径。
3. 升级 `nebis-team.json` 的 `policy` 并更新 `trustedPolicyHash` 后，配合 `--changed` 仅校验变更页面摘要，存量未改页面不会误报策略摘要失败。
4. `packages/cli/test/rfc-guards.mjs` 与全量 `npm test` 全部通过。
