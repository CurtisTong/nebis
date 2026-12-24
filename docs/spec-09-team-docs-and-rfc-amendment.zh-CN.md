# SPEC-09：通用团队仓库文档与 RFC-0002 修订

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-09（对应方案 Spec D） |
| **状态** | 待实施 |
| **优先级** | P1 |
| **所属计划** | [SPEC-PLAN-2026-12-24](./spec-plan-2026-12-24.zh-CN.md) |
| **依赖** | [SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md)、[SPEC-07](./spec-07-team-publish-and-skill-gates.zh-CN.md)、[SPEC-08](./spec-08-team-repo-ci-validation.zh-CN.md) |
| **预估规模** | S（0.5–1 人日） |

---

## 1. 背景与问题

当前仓库文档存在两项需要收敛的问题：

1. **内部试点信息混入开源主仓**：`docs/pilot-assets-gitlab-integration.zh-CN.md` 与 `docs/ai-pilot-onboarding.zh-CN.md` 包含内部 GitLab 仓库对接细节、特定试点分支流程与内部约定，不符合开源主仓“只记录通用契约”的隐私与维护边界。
2. **RFC-0002 Anti-Goal 表述需明确离线基准测评边界**：[rfc-0002-long-term-positioning-and-slimming.zh-CN.md](./rfc-0002-long-term-positioning-and-slimming.zh-CN.md) 的 §1.3 Anti-Goal 第 2 条目前泛写为“不做企业级 AI 费用记账、Token 账单、价格表、ROI 敏感性、A/B 抽样实验或跨机 BI 报表平台”，需明晰**保留离线基准测评（Recall Precision、Knowledge Fix Rate、Regression Rate、多项目离线对比）**，与在线 A/B 实验平台及费用计费划清边界。

---

## 2. 目标与非目标

### 目标

- 修订 RFC-0002 的 Anti-Goal 第 2 条（以明确修订记录标注，不破坏历史 `Implemented` 状态）。
- 将两份内部试点文档从本仓移出（归团队内部仓库自行维护），清理本仓内对它们的悬空引用。
- 新增一份通用的团队 Git 仓库契约与接入指南 `docs/team-git-repo.zh-CN.md`（以及必要时同步更新中英文 README / `docs/README.md`）。

### 非目标

- 不负责把文件提交到内部团队仓库（由维护者按需迁出至团队仓）。
- 不新增内部组织名、域名、仓库地址或特定 CI 平台脚本。

---

## 3. 具体变更清单

### 3.1 修订 RFC-0002

修改 [docs/rfc-0002-long-term-positioning-and-slimming.zh-CN.md](./rfc-0002-long-term-positioning-and-slimming.zh-CN.md)：
- §1.3 第 2 条修订为：
  > 2. 不做在线 A/B 实验平台、企业级 AI 费用/Token 计费统计、价格表、ROI 敏感性或跨机 BI 报表平台，仅保留离线基准测评。
- 在文档头部或末尾增加一条简短的修订记录（`2026-12-24 Amendment`），说明该条澄清了离线基准测评的归属边界。

### 3.2 移出内部试点文档并清理引用

- 删除 `docs/pilot-assets-gitlab-integration.zh-CN.md`；
- 删除 `docs/ai-pilot-onboarding.zh-CN.md`；
- 检索全仓（`docs/`、`README*.md`、`packages/`）中指向上述两份文件的链接，按情况改为指向 `docs/team-git-repo.zh-CN.md` 或移出无效引用。

### 3.3 新增通用团队 Git 仓库契约文档 `docs/team-git-repo.zh-CN.md`

内容限定为平台无关的通用契约与操作说明：
1. **单仓目录契约**：`nebis-team.json`、`assets/`、`skills/<name>/SKILL.md`。
2. **环境变量与 provider 配置**：`NEBIS_TEAM_DIR` / `NEBIS_REMOTE_DIR` 指向仓库根 + `NEBIS_REMOTE_PROVIDER` 指向 `remote-provider-dir.mjs`。
3. **团队策略与 fail-closed 规则**：`policy` 块字段说明、优先级（覆盖本地 `config.json`）、自动合并硬拒绝规则。
4. **发布与回读最小流程**：`publish plan` → `publish <id> --write` → Git 提交与推送 → 其他成员 `git pull` 与 `pull`/`recall`。
5. **CI 校验接入**：`nebis remote team policy-hash` 生成受信变量、`nebis remote team validate` 接入 CI（说明增量 `--changed` 与全量模式，并注明直推 `main` 事后校验与离线静态字段的已知限制）。

### 3.4 同步更新索引与 README

- 更新 [docs/README.md](./README.md) 索引；
- 按需更新根目录 `README.md` / `README.zh-CN.md` 中关于团队模式与新命令 `nebis remote team` 的说明。

---

## 4. 验收标准

1. 本仓中不再存在内部试点 GitLab 文档及任何内部 GitLab 地址/流程引用。
2. `docs/` 与 `README*.md` 中不存在指向已删文档的死链。
3. RFC-0002 Anti-Goal 第 2 条与离线基准测评口径一致且留有修订记录。
4. `docs/team-git-repo.zh-CN.md` 完整覆盖 SPEC-06/07/08 落地后的通用契约、命令与已知限制。
5. `npm test`（含文档/披露守卫检查）全部通过。
