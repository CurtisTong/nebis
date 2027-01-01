# nebis 问题场景与采用路径

| 字段 | 内容 |
| --- | --- |
| **文档编号** | PROBLEM-SCENARIOS |
| **状态** | Active（2026-12-28 建立，对应 P1-09；命令为维护者隔离复现，真实用户试用反馈尚未收集） |
| **适用版本** | CLI 0.6.9 / 离线内核（零网络、零模型调用、零常驻进程） |
| **适用范围** | 个人、团队、多 Agent 三条采用路径下的 6 个可复现场景，以及每个场景的适用/不适用、命令、成功判定、限制与证据边界 |
| **相关文档** | [README.zh-CN.md](../../README.zh-CN.md) · [首次使用闭环指南](../guides/first-value.zh-CN.md) · [Replay、验证等级与 Promotion 指南](../guides/replay-and-promotion.zh-CN.md) · [团队 Git 仓库契约](../team-git-repo.zh-CN.md) · [多团队协作与治理规范](../team-multi-team-governance.zh-CN.md) · [宿主验证记录](../testing/product-validation.zh-CN.md) · [跨 Agent 知识复用验证记录](../testing/cross-agent-reuse-validation.zh-CN.md) · [Recall 质量与离线回归记录](../testing/recall-quality.zh-CN.md) · [已知局限与能力边界](./known-limitations.zh-CN.md) · [错误恢复手册](../guides/recovery.zh-CN.md) · [备份恢复与误操作保护规程](../guides/backup-restore.zh-CN.md) · [P1 任务拆解](../plan-2026-12-26-product-capability-remediation.zh-CN.md) |

> **先看结论**：这份文档按“你现在想解决什么问题”组织，不按命令清单组织。个人、团队、多 Agent 三条路径共用同一个本地存储、同一套闸门与同一条审计轨迹，可以先用个人路径跑通，再接入团队 Git 仓库或第二个宿主。
>
> **证据边界**：本文命令均由维护者在隔离临时目录 + 独立 `HOME`/`USERPROFILE` 中复现（清除 `NEBIS_*`、`DSH_PROFILE_DIR`、`NEBIS_TEAM_DIR`、`NEBIS_REMOTE_DIR`、`NEBIS_REMOTE_PROVIDER`、`REMOTE_PROVIDER` 等环境变量）。**真实用户对命令可复制性、首次完成耗时、概念负担与“适用/不适用”准确性的试用反馈尚未收集，按“未验证/待试点”处理。** 维护者隔离复现不等于真实用户验证、真实宿主 E2E 或 L3 效果证明。

---

## 0. 怎么用这份文档

1. 在 [§1](#1-30-秒选场景) 找到最接近你处境的场景，复制该场景的命令。
2. 先看“成功判定”，再按需看“限制”和“证据边界”；不要跳过限制直接对外承诺。
3. 涉及写入的命令先用预览（不加 `--write`），确认后再写入；涉及删除/回滚/发布前先备份或看 `--json` 预览。
4. 建议在**隔离临时目录 + 独立 `HOME`/`USERPROFILE`** 中试跑；完整隔离脚本见[首次使用闭环指南 §9](../guides/first-value.zh-CN.md)。不要在真实个人仓库里直接粘贴示例文本。
5. 安装后命令写作 `nebis …`；直接从本仓库源码运行时用 `node packages/cli/bin/nebis.mjs …` 代替。真实宿主/团队相关命令需要先在仓库根目录或项目目录执行。

---

## 1. 30 秒选场景

| 你想解决什么 | 采用路径 | 从这里开始 | 主要命令 |
| --- | --- | --- | --- |
| 第一次用，想先不接宿主跑通“录入 → 审阅 → 导出 → 召回” | 个人 | [场景 1](#场景-1--个人首次闭环) | `add`、`import`、`today`、`proposal`、`export`、`recall` |
| 已有个人库，日常看待办、查重复失败/冲突/过期、回滚误采纳 | 个人 | [场景 2](#场景-2--个人日常维护与治理) | `today`、`recall`、`knowledge`、`stale`、`conflicts`、`proposal rollback` |
| 同一项目在 Claude Code、Codex CLI、opencode 等多个宿主间共用知识 | 多 Agent | [场景 3](#场景-3--多-agent-跨宿主共享) | `setup`、`adapters`、`export`、`doctor`、`mcp` |
| 小团队用 Git 仓库共享只读技能/知识，并在 CI 离线校验 | 团队 | [场景 4](#场景-4--团队-git-知识库与-ci-门禁) | `remote team`、`remote publish`、`pull`、`doctor --skills` |
| 区分结构材料/行为回放/效果证明，或把重复经验跨项目提升 | 个人 + 团队 | [场景 5](#场景-5--验证与提升replay--promotion) | `demo`、`replay`、`proposal show`、`promote` |
| 清理历史、备份恢复、审计 T+7 未使用/强制合入并回滚 | 个人 + 团队 | [场景 6](#场景-6--保留与审计retention--audit) | `gc`、`ops backup`、`ops restore`、`audit`、`report` |

**当前不适用（不是这些场景能解决的）**：托管 SaaS 控制面、账号/RBAC、云端同步、自动知识生成、运行时安全监控/沙箱、通用 prompt-injection 检测、向量检索/embedding、已记录的真实 L3 效果结果、完整管理 UI。完整清单见[已知局限与能力边界](./known-limitations.zh-CN.md)。

---

## 2. 概念速查（只记这几组）

| 概念组 | 取值 | 回答什么问题 | 不代表什么 |
| --- | --- | --- | --- |
| **知识层级** | `project` > `team` > `user` > `builtin` | 存在哪里、谁可见、优先级如何 | 团队层只读；`project` 不会自动跨项目共享；个人 `user` 不是团队库 |
| **生命周期七态** | `Captured` / `Proposed` / `Active` / `Expiring` / `Paused` / `Archived` / `Revoked` | 这条知识现在能不能用 | `Active` 不代表适用于所有项目；`Verified` 不是生命周期状态 |
| **验证等级** | `L1` 结构 / `L2` 行为 / `L3` 效果 / `unverified` / `not-applicable` | 证据到哪一步 | L1 只是材料存在；L2 只是指定任务/回放上的行为；L3 需基线/对照与 held-out 评估，当前仓库没有已记录的 L3 结果（未验证） |
| **风险档位与宿主支持等级** | 提案风险 `T0–T3`；宿主支持等级：正式承诺 / 已验证辅助 / 预览（仅配置生成）/ 未验证 | 变更风险多大、宿主能不能对外承诺 | `T0–T3` 不是 `L1–L3`；能力层级（H0/H0*/H1，JSON `tier` 旧别名 T0/T0*/T1）不是支持承诺 |

**边界口径**：`Verified` 不代表内容一定正确；签名有效不代表内容安全；`Active` 不代表适用于所有项目；被 `recall` 找到不代表 Agent 应该采用。发布签名、摘要与策略准入证明的是发布完整性、策略准入与内容诊断，不宣称运行时权限符合性或技能安全。

> 验证等级与 T0–T3 的完整定义、输出字段与基线对照流程见[Replay、验证等级与 Promotion 指南](../guides/replay-and-promotion.zh-CN.md)。

---

## 场景 1 · 个人首次闭环

**适用**

- 一个人维护项目规则/SOP，想先不接宿主跑通 Capture → Proposal → Review → Export → Recall。
- 想用人工录入或粘贴笔记验证 nebis 是否值得继续用。
- 非研发/职能用户可先用 `nebis ui --examples --locale zh --write` 看离线示例页，再按本场景人工录入。

**不适用**

- 想验证真实宿主的自动触发/采集（需要真实会话与宿主验证，见[场景 3](#场景-3--多-agent-跨宿主共享)与[宿主验证记录](../testing/product-validation.zh-CN.md)）。
- 需要团队策略、CI 门禁或跨项目共享（见[场景 4](#场景-4--团队-git-知识库与-ci-门禁)）。
- 想证明 L2 行为验证或 L3 效果（见[场景 5](#场景-5--验证与提升replay--promotion)；本场景只产生 L1/未验证）。

**可复现命令**

```bash
# 0) 隔离演练推荐：完整脚本见 first-value 指南 §9；下面假定 nebis 已安装且 PATH 可用
nebis --version
nebis init --scope project --json

# 1) Capture：人工录入两条待审知识（不会自动合入）
nebis add "对外报价必须注明含税与有效期" \
  --when "对外报价或合同" --tags pricing --aliases "含税,报价" \
  --draft --json

cat > notes.md <<'EOF'
用户：内部包发布前必须运行离线测试，并记录结果。

助手：好的，已在发布清单中加入离线测试步骤。
EOF
nebis import --file notes.md --draft --write --json

# 2) Proposal + Review
nebis proposal list --json
nebis today
ID_ADD=$(nebis proposal list --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).pending.find(p=>p.claim.includes("对外报价")).id))')
ID_IMPORT=$(nebis proposal list --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).pending.find(p=>p.claim.includes("内部包发布前")).id))')
nebis proposal show "$ID_ADD" --json
nebis proposal accept "$ID_ADD" --json
nebis proposal accept "$ID_IMPORT" --json

# 3) Export + Recall
nebis export --write --json
nebis recall "对外报价 含税 有效期" --json
nebis recall --preview --task-type simple-qa --json "对外报价 含税 有效期"
nebis doctor --json
```

**成功判定**

- `nebis --version` 退出码 `0`，输出当前 CLI 版本（当前仓库为 `0.6.9`）。
- `init` 返回 `created`/`scope`，生成 `.nebis/`；`add --draft` 返回 `draft: true`、`applied: false`、`exported: false`，`id` 形如 `p-YYYYMMDD-001`。
- `import --draft --write` 生成待审提案；`proposal list` 的 `pending` 中可见两条提案。
- `proposal show` 显示证据与 `verificationStatus`（本示例为 `unverified`；带 `beforeAfter` 的 L1 材料示例见场景 5）；`proposal accept` 重新判定为 `risk: "low"` 并进入 `merged/`。
- `export --write` 生成 `.agents/skills/nebis-memory/SKILL.md`（项目级宿主导出目录），其中包含两条规则；`recall --json` 命中且返回 `contract` 与逐条 `details`；`recall --preview` 不产生曝光副作用。
- `doctor --json` 的 `defects` 中无账本/事务/记忆缺陷；队列记录为 `source: "human"`，**不是** `native-hook`/`plugin`。

**限制**

- 手工 `add`/`import` 是 `source: "human"`（或显式 `"agent"`），不会让 `doctor` 的宿主适配器变成 `live`，不产生真实宿主 Hook 证据。
- 默认 `AUTO_MERGE_MEMORY_ADD: false`；`add` 不带 `--draft` 会立即接受并导出，只适合明确要立即采纳的人。
- 写入时 `risk` 预估可能带 `evidence-unverifiable`；`proposal accept` 会按已观测队列重新判定，不要为此手工改提案或使用 `--force`。
- 本场景只验证流程与结构材料，不证明内容正确、真实宿主采集或真实任务收益。
- 提案 ID 含日期，脚本用 shell 变量提取以保证可复现。

**证据边界**

- 维护者隔离复现 + `packages/cli/test/first-value.mjs` 自动断言（2026-12-27 记录约 4.9 秒，并行负载下约 8.4 秒）；真实新用户 15 分钟人工试用与反馈尚未执行，留待试点阶段。
- 真实宿主 E2E 见[宿主验证记录](../testing/product-validation.zh-CN.md)；本场景不产生真实宿主证据。

**相关测试**

```bash
node --test packages/cli/test/first-value.mjs packages/cli/test/knowledge-lifecycle.mjs
```

---

## 场景 2 · 个人日常维护与治理

**适用**

- 已有个人 store（`project` 或 `user` 作用域），每天看 `today`、查召回/重复失败/健康度/冲突，处理过期或低效知识，必要时回滚。
- 想用离线页面或本机写回桥接做人工审阅：`nebis ui --write` 生成离线页，`nebis-ui` 启动 `127.0.0.1` 本机写回页面。

**不适用**

- 期待系统自动调整召回排序、自动改写知识、自动修复冲突或自动把反馈转成改进项（当前不会；负反馈必须显式 `knowledge govern --action demote|pause`）。
- 还没有任何会话/记录：`gaps`/`health` 为空是正常现象，不代表功能故障。
- 需要团队级审批流/RBAC（见[场景 4](#场景-4--团队-git-知识库与-ci-门禁)与[已知局限](./known-limitations.zh-CN.md)）。

**可复现命令**

```bash
nebis today
nebis status --json
nebis recall "测试 提交" --json
nebis recall --preview --task-type bugfix --json "测试 提交"
nebis knowledge --days 30 --json
nebis stale --json
nebis conflicts --json
nebis gaps --days 30 --json
nebis health --json
nebis improve --days 30 --json

# 治理动作先预览，再用 reviewToken + --write 确认（示例：暂停某条低效知识）
nebis knowledge govern --action pause --id <versionId> --reason "读后持续失败" --json
nebis knowledge govern --action pause --id <versionId> --reason "读后持续失败" --review-token <token> --write --json

# 回滚一次已合入的变更
nebis proposal rollback <proposalId> --json
```

**成功判定**

- `today` 列出待审提案、重复纠正、知识复核动作，以及批次待处理/可学习记录待复盘时的 `reflect` 动作。
- `status --json` 含 `lifecycle.stages`、`nextActions`、知识状态计数与通道指标。
- `knowledge --json` 的版本带 `decay`（原因码、范围告警、建议动作与可预览的 `nextCommand`）；`stale`/`conflicts`/`gaps`/`health`/`improve` 退出码 `0`，其中 `improve` 只生成草稿、不自动应用。
- `knowledge govern` 预览返回 `dryRun`/`reviewToken`；`--write` 必须携带 `reviewToken` 并写入审计轨迹。
- `proposal rollback` 将提案置为 `rolled_back`、恢复前态并刷新已导出的 `nebis-memory`。
- 负反馈不会静默改变召回排序；`recall --json` 的 `notices` 会提示冲突/重复/即将过期，`notWhen` 命中时跳过该条，过期规则不召回。

**限制**

- 当前不自动修改知识、不自动修复冲突、不自动生成改进项；后续 P1-07/P1-08 的增强以实际命令与文档为准。
- 重复检测只看头部候选与词面相似度，可能漏掉语义重复或误报措辞相近但意图不同的规则；提示不改变知识。
- `notWhen` 是保守的自然语言排除，可能漏掉改写/同义表达。
- 健康/反馈信号只作本地提示，不自动调整召回权重；需要显式 `knowledge govern`。
- `nebis-ui` 只监听 `127.0.0.1`，写回需 `reviewToken`，永不 `--force`。

**证据边界**

- 维护者隔离复现（2026-12-28）与 `knowledge-lifecycle.mjs`、`knowledge-state.mjs`、`recall-quality-p103.mjs` 等自动测试；未收集真实用户试用反馈。
- 召回质量数字来自固定合成夹具，不是真实用户收益或 L3 效果，详见[Recall 质量与离线回归记录](../testing/recall-quality.zh-CN.md)。

**相关测试**

```bash
node --test packages/cli/test/knowledge-lifecycle.mjs packages/cli/test/knowledge-state.mjs \
  packages/cli/test/knowledge-review.mjs packages/cli/test/stale.mjs packages/cli/test/conflicts.mjs \
  packages/cli/test/gaps.mjs packages/cli/test/health.mjs packages/cli/test/improve.mjs \
  packages/cli/test/recall-quality-p103.mjs
```

---

## 场景 3 · 多 Agent 跨宿主共享

**适用**

- 同一个人或小团队在 Claude Code、Codex CLI、opencode 之间复用同一份 `project`/`user` 知识；或通过 MCP 接入其他宿主。
- 想检查哪些宿主已配置、是否已产生真实记录、哪些只是配置生成。
- 想理解 `project` > `team` > `user` > `builtin` 的优先级与 `nebis skills` 的遮蔽提示。

**不适用**

- 需要 opencode 2.x 自动召回注入（2.x 仅记录轮次；1.x 路径保留但未重测）。
- 需要 WorkBuddy / DeepSeek Harness 当前版本实机验证（历史辅助证据，需按[宿主验证记录](../testing/product-validation.zh-CN.md)复核）。
- 需要写 `--scope team`（一律拒绝）或把团队目录当本地存储。

**可复现命令**

```bash
nebis init --scope project --json

# 三宿主接入（先预览，确认后加 --write）
nebis setup --tool claude-code --write
nebis adapters --apply --tool codex --scope project --write
nebis adapters --apply --tool opencode --scope project --write

# 导出、分层与诊断
nebis export --write --json
nebis skills
nebis doctor --json
nebis recall "关键词" --json

# 通用 MCP 宿主配置示例（只打印，不写文件）
nebis mcp --examples
```

**成功判定**

- `setup`/`adapters --write` 写出宿主配置：项目作用域下为 `.claude/settings.json`、`.codex/hooks.json`、`.opencode/plugin/nebis.js`；已有配置会保留 `.bak` 备份。
- `export --write` 建立宿主可见链接并生成 `nebis-memory`；`nebis skills` 标出被遮蔽的副本。
- 真实会话前，`doctor --json` 对已配置宿主显示 `configured-never-triggered`（不是失败）；完成宿主信任并跑完一次真实会话后，才应看到 `live`、`lastSeen` 以及队列记录 `source: "native-hook"`（Claude Code / Codex CLI）或 `source: "plugin"`（opencode）。
- `recall --json` 返回 `contract` 与逐条 `details`；`recall --preview` 不产生曝光副作用。
- `mcp --examples` 只打印配置示例，不写文件。
- Codex CLI 首次使用需在宿主内运行 `/hooks` 手动授信；opencode 2.x 仅记录轮次，不自动注入召回。

**限制**

- 真实宿主证据只对已记录版本/日期有效（Claude Code 2.1.358、Codex CLI 0.179.0、opencode 2.6.4，均记录于 2026-12-27）；不代表未测试版本、操作系统或配置自动成立。
- 配置生成与夹具测试不是真实宿主 E2E；`configured-never-triggered` 表示“已配置但无会话记录”，不是“已生效”。
- 手工 `add`/`import`/`record` 不产生 `native-hook` 证据；`doctor` 的 `verdict` 与 `lastSeen` 需真实宿主会话才会变化。
- ZCode、WorkBuddy 为已验证辅助（历史证据，未在 P0-06 复跑）；DeepSeek Harness 为已验证辅助（`0.4.0-rc.1` 已复核）；Windows 未在真实环境验证。
- 团队模式下 `nebis-team.json` 的 `policy` 覆盖本机同名安全/发布开关；本地改动不能放宽团队约束。

**证据边界**

- 本场景的接入命令在隔离临时目录复现（2026-12-28）：配置写入、`export --write`、`doctor --json` 与 `mcp --examples` 均退出码 `0`；`doctor` 显示 `configured-never-triggered`，本次未启动真实宿主。真实宿主 E2E 证据见[宿主验证记录](../testing/product-validation.zh-CN.md)；本场景不声称本次新跑真实宿主验证。
- 未收集真实用户在多宿主间的试用反馈（未验证）；多宿主迁移/复用的真实宿主 + 回环模型桩证据见[跨 Agent 知识复用验证记录](../testing/cross-agent-reuse-validation.zh-CN.md)（P1-04，2026-12-28，不构成真实模型效果或 L3 证据）。

**相关测试**

```bash
node --test packages/cli/test/host-support.mjs packages/cli/test/setup.mjs \
  packages/cli/test/e2e-host-consistency.mjs packages/cli/test/adapter-contracts.mjs \
  packages/cli/test/e2e-hosts.mjs packages/cli/test/version-compatibility.mjs
```

> 其中 `e2e-hosts.mjs`、`e2e-host-consistency.mjs`、`adapter-contracts.mjs` 使用模拟载荷或回环桩，**不是**真实宿主 E2E 证据。

---

## 场景 4 · 团队 Git 知识库与 CI 门禁

**适用**

- 小团队用 Git 仓库共享只读技能/知识页，希望 CI 离线校验策略摘要、签名、摘要与准入；成员本机可只读消费团队源。
- 需要团队策略覆盖本机安全/发布开关（fail-closed），并记录发布与回读结果。
- 想用目录 provider 在本地演练发布/回读，而不连接真实远端。

**不适用**

- 需要账号/RBAC、在线审批流、云同步或内置远端后端（内核没有内置 provider；需外部实现 `remote-provider/v1` 的可执行文件）。
- 需要“直推前阻断”（没有分支保护/PR 审批时，CI 校验属于事后校验）。
- 想写 `--scope team`（一律拒绝），或想用团队仓库替代本机 `.nebis` 存储。

**可复现命令**

```bash
# 0) 先准备一个已合入的记忆提案（场景 1 的后续；把 <proposalId> 换成你的 merged 提案 ID）
nebis add "团队共享：发布前先跑离线测试" --draft --json
ID=$(nebis proposal list --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).pending.find(p=>p.claim.includes("团队共享")).id))')
nebis proposal accept "$ID" --json

# 1) 在团队仓库根目录准备最小清单（示例路径 team-repo/）
mkdir -p team-repo/assets team-repo/skills/hello
cat > team-repo/nebis-team.json <<'JSON'
{
  "schema": 1,
  "id": "team-example",
  "name": "Example Team",
  "policy": {
    "replay": { "requireIsolation": true, "requireImageDigest": true },
    "autoMergeMemoryAdd": false,
    "publish": { "enabled": true, "allowSkills": false, "denyProjects": [], "slugPrefix": "nebis" }
  },
  "skills": {}
}
JSON
printf '{"pages":{}}\n' > team-repo/assets/index.json
cat > team-repo/skills/hello/SKILL.md <<'MD'
---
name: hello
description: Say hello consistently.
---

Greet the user with "hello" and then answer the question.
MD

# 2) 离线策略摘要与校验
nebis remote team policy-hash --dir team-repo --json
nebis remote team validate --dir team-repo --json

# 3) 用参考目录 provider 发布/回读（只写本地目录，不联网）
export NEBIS_TEAM_DIR="$PWD/team-repo"
export NEBIS_REMOTE_DIR="$PWD/team-repo"
export NEBIS_REMOTE_PROVIDER="$PWD/packages/cli/examples/remote-provider-dir.mjs"  # 全局安装时用 $(npm root -g)/@nebis/cli/examples/remote-provider-dir.mjs
nebis remote provider doctor --json
nebis remote publish plan --json
nebis remote publish "$ID" --write --json
nebis remote publish status --verify --json
nebis pull --list
nebis remote team validate --dir team-repo --json
```

> 命令中的 `team-repo/` 与 `$PWD/packages/cli/examples/...` 假设你在 nebis 仓库根目录执行；实际团队仓库与 provider 路径按你的环境替换。发布成功的 `verified` 是本地目录回读核对，不等于已推送到远端 Git 服务器；提交/推送/PR 由团队自己的 Git 工具链完成。

**成功判定**

- `policy-hash --json` 返回 64 位十六进制 `policyHash`，对键顺序/空白/技能列表变化稳定。
- `validate --json` 返回 `ok: true`、`checked.pages`、`checked.skills` 与空 `errors`；策略摘要不匹配、未知/非法字段或清单损坏时 fail-closed 拒绝。
- `remote provider doctor` 识别到目录 provider；`remote publish plan` 显示目标条目 `eligible: true`；`remote publish <id> --write` 通过回查确认并写入 `team-repo/assets/nebis/<id>.md` 与 `assets/index.json`；`publish status --verify` 确认回读；`pull --list` 列出该页。
- 发布后再次 `validate --json` 仍为 `ok: true`，`checked.pages` 至少为 `1`。
- `doctor --skills --json` 的 `skillTrust` 逐技能报告签名/摘要/策略/frontmatter/启发式静态发现，`runtimeConformance` 固定为 `"unobserved"`。
- CI 使用 `NEBIS_TRUSTED_POLICY_HASH` 与 `nebis remote team validate --dir . --trusted-policy-hash … --changed …`；失败退出码 `1` 并输出结构化 `{ ok: false, errors: [...] }`。

**限制**

- 内核没有内置远端后端；`NEBIS_REMOTE_PROVIDER` 需指向外部可执行 provider（示例目录 provider 只写本地目录，不提供云同步）。
- 团队仓库的提交、推送与审批由团队 Git 工具链负责；无分支保护时 CI 校验是事后校验，不合规内容在被拦截前可能已进入分支。
- 团队 `policy` 覆盖本机同名安全/发布开关，本地配置不能放宽；团队源只读，`--scope team` 写入一律拒绝。
- 发布技能需要 `publish.allowSkills=true` 且保留期内的回放记录满足隔离与镜像 digest 要求；`staticFindings` 默认仅告警，`"block"` 才阻断（`secret`/`local-path` 仍是硬红线）。
- 阶段 1→2 真实团队采用门槛（至少 3 个独立真实团队）尚未验证；仓库测试与示例目录不能替代真实采用证据。
- 发布签名、摘要与策略准入证明发布完整性与策略准入，不宣称运行时权限符合性或技能安全。

**证据边界**

- 维护者隔离复现（2026-12-28）：最小团队仓库 `validate` 返回 `ok: true`；目录 provider 的 `publish plan`、`publish --write`、`publish status --verify`、`pull --list` 与发布后 `validate` 均退出码 `0`。本次未连接真实远端、未在真实团队仓库/CI 中运行，也未收集团队试用反馈。
- 真实团队采用门槛与阶段 1→2 证据仍按[试用反馈表](../pilot-feedback-template.zh-CN.md)收集，未达成前不得写成“已被真实团队采用”。

**相关测试**

```bash
node --test packages/cli/test/spec-08-team-ci-validate.mjs packages/cli/test/spec-06-team-policy.mjs \
  packages/cli/test/spec-07-team-publish-gates.mjs packages/cli/test/spec-15-skill-trust-report.mjs \
  packages/cli/test/spec-16-stage2-governance.mjs packages/cli/test/spec-17-trust-integrity.mjs
node packages/cli/test/smoke-scope-team.mjs
```

---

## 场景 5 · 验证与提升（Replay / Promotion）

**适用**

- 维护者/CI 想区分：材料存在（L1）、指定任务/回放行为（L2）、基线对照/真实任务效果（L3）；想给技能改动附回放证据。
- 想把多个项目中重复出现的经验显式提升到个人/团队库，并看清就绪度与阻断原因。

**不适用**

- 想要 L3 效果证明（当前仓库没有已记录的 L3 结果；不要把 `beforeAfter` 或回放当效果证明）。
- 把 `beforeAfter` 当行为验证（它只是 L1 结构材料）。
- 期待 `promote` 自动合并或绕过来源过期阻断（`--write` 才写入，过期来源会阻断）。
- 期待回放覆盖真实模型推理质量或保证真实任务收益。

**可复现命令**

```bash
# 1) 隔离体验回放演示（临时目录，自动清理；0/3 → 3/3）
nebis demo --locale zh

# 2) 列出任务卡示例（只打印，不写文件）
nebis replay --examples

# 3) 写一个最小 exit 任务卡并运行本地回放（先审查任务卡与脚本内容！）
mkdir -p .nebis/replay/tasks
cat > .nebis/replay/tasks/rt-p109.json <<'JSON'
{"id":"rt-p109","target":"p109-skill","runs":3,"score":{"type":"exit"},
 "baseline":{"cmd":"false"},
 "candidate":{"cmd":"true"}}
JSON
nebis replay run rt-p109 --runs 3 --allow-unsafe-local --json
nebis replay show <runId> --json

# 4) L1 结构材料示例：技能提案只带 beforeAfter
printf -- '---\nname: p109-skill\ndescription: demo skill\n---\n\nAlways run the offline check before publishing.\n' > skill.md
nebis add "发布前先跑离线检查" --skill p109-skill --file skill.md \
  --before "直接发布" --after "先跑离线检查再发布" --draft --json
nebis proposal show <proposalId> --json

# 5) 跨项目提升：先预览，再写入
nebis promote --projects <projectA>,<projectB> --json
nebis promote --projects <projectA>,<projectB> --write --json
```

**成功判定**

- `demo --locale zh` 输出 `验证 0/3 → 3/3 通过`、1 份待审提案，并自动清理临时目录。
- `replay --examples` 只打印起始任务卡，不写文件。
- `replay run` 退出码 `0`，返回 run ID；`replay show` 可回读该记录；任务卡与脚本需先人工审查。
- `proposal show <id> --json`：仅带 `beforeAfter` 的技能提案 `knowledgeState.verification.level` 为 `L1`（`unverified-before-after`，`verified: false`）；有通过（`improved`）的回放时显示 `L2`/`behavioral`（见 `knowledge-lifecycle.mjs` 的 L2 剧本），`tie`/`regressed` 回放为 `unverified`；当前不会伪造 `L3`。
- `promote --json` 预览列出 `promotions` 的 `readiness`（`ready`/`blocked`）、`blockers`（如 `expired-in-source`）与 `skipped`；`--write` 只把 ready 条目写入 `~/.nebis/memory.jsonl` 并记入账本。
- 技能发布到团队库前，回放记录需在 `REPLAY_RETENTION_DAYS` 保留期内并满足团队隔离/镜像 digest 要求，否则发布被拒绝（见[场景 4](#场景-4--团队-git-知识库与-ci-门禁)）。

**限制**

- `replay run` 是内核唯一执行命令的入口；本地 `local` 回放必须显式 `--allow-unsafe-local`；团队/CI 建议配置 `REPLAY_EXECUTOR: "docker"`、`REPLAY_REQUIRE_ISOLATION: true` 与 `REPLAY_REQUIRE_IMAGE_DIGEST: true`。
- 回放要求 Evaluator Contract（`contract.assertions` + `nebis-evaluator-receipt/v1` 回执），检查 `candidateHash`、退出码、平衡随机顺序、工作区状态与尝试次数，并对 exit/binary 用 Fisher、number/ratio 用 Welch t；没有断言、没有有效回执、或候选样本声称成功却报告 required 断言失败的 checker 会被拒绝；声明了断言并持续输出一致有效回执的空转 checker 仍可能通过——契约不证明断言测对了行为，也无法发现语义级信息泄漏或保证真实任务收益。
- `beforeAfter` 只是提案方写的两段例子，默认未被自动执行；L1 不代表行为验证。
- `promote` 不调用模型；过期来源会阻断；个人作用域中曾被回滚的条目默认跳过（显式 `--force` 才覆盖）。
- L3 基线对照/真实任务评估的完整契约与当前状态见[Replay、验证等级与 Promotion 指南](../guides/replay-and-promotion.zh-CN.md)；当前仓库没有真实外部效果评估结果，不把 L2 写成 L3。

**证据边界**

- 维护者隔离复现（2026-12-28）：`demo`、`replay run`/`replay show`、L1 `beforeAfter` 提案输出均验证；`promote` 预览/写入由 `spec-11-promote-readiness.mjs` 与 `smoke-contracts-cli.mjs` 覆盖；未执行真实 L3 基线对照或真实用户效果评估。
- 未收集用户对验证概念负担的反馈；L1/L2/L3 与 T0–T3 的完整边界见[Replay、验证等级与 Promotion 指南](../guides/replay-and-promotion.zh-CN.md)。

**相关测试**

```bash
node packages/cli/test/demo.mjs
node packages/cli/test/replay-measurement.mjs
node --test packages/cli/test/replay-contract.mjs packages/cli/test/verification-contract.mjs \
  packages/cli/test/spec-11-promote-readiness.mjs packages/cli/test/knowledge-lifecycle.mjs
```

---

## 场景 6 · 保留与审计（Retention / Audit）

**适用**

- 个人或团队管理员要控制队列/版本/回放/报告/用量的保留期；做 store 备份与恢复演练；审计 T+7 未使用或强制合入条目并回滚；导出离线审计报告。

**不适用**

- 需要自动清理 `.ledger-quarantine/`（不会自动清理）、云备份/定时备份、加密/压缩/远端上传。
- 需要远端公证/防抵赖（账本哈希链只是本地防篡改证据）。
- 把 `ops restore` 当清理工具（不会删除备份之外的新文件）。
- 需要 Windows 实机验证（当前只在 macOS 下测试覆盖）。

**可复现命令**

```bash
# 1) 保留策略：先预览，再清理
nebis gc
nebis gc --write --json

# 2) 备份与恢复：先预览，再写入
BACKUP="$HOME/nebis-backups/p109-$(date +%Y%m%d-%H%M%S)"
nebis ops backup "$BACKUP"
nebis ops backup "$BACKUP" --write
nebis ops restore "$BACKUP"
nebis ops restore "$BACKUP" --write

# 3) 审计与回滚（先看 audit --json，再决定是否 --rollback）
nebis audit --json
nebis audit --rollback --json
nebis report --skill-admissions --json
nebis report --write

# 4) 账本健康
nebis doctor --json
# 仅账本末尾残行可用；哈希链失败没有自动修复：
nebis doctor --repair-ledger --write --json
```

**成功判定**

- `gc` 预览返回 `dryRun: true` 与各类 `counts`；`gc --write` 返回 `dryRun: false`，清理汇总写入 `stats/daily.jsonl`；active memory/skills、未关闭批次、回滚依赖的版本/回放保留。
- `ops backup` 预览不写文件；`--write` 返回 `written: true` 且 `manifestFile` 指向 `<BACKUP>/manifest.json`，清单含 SHA-256，`skipped` 中可见 `.lock` 等；备份位于 store 之外，目标已存在时拒绝覆盖（退出码 `3`）。
- `ops restore` 先校验 `manifest.json` 与 SHA-256，预览后 `--write` 应用；不删除备份中不存在的新文件；存在未完成事务日志时拒绝，需先 `nebis doctor --recover-tx --write`。
- `audit --json` 列出 `stale`/`used` 行；`audit --rollback --json` 后对应行 `rolledBack: true`，账本记录 `proposal:rolled_back`/`memory:rollback` 事件。
- `report --skill-admissions --json` 返回离线 `skillAdmissions` 区块；`--write` 生成自包含 HTML；账本链失败时拒绝（退出码 `3`）。
- `doctor --json` 报告 `ledgerIntegrity` 缺陷；`doctor --repair-ledger --write` 只修复末尾残行，并把不可解析字节保留在 `.ledger-quarantine/`、记录 `ledger:tail-repaired`；哈希链失败不自动修复。

**限制**

- `gc` 只清理过期队列、多余技能版本、旧回放、已关闭批次、报告与过期 usage；不清理 active memory/skills、未关闭批次、回滚依赖的历史版本/回放；隔离归档不自动清理。
- 备份范围有限：只镜像 store 内普通文件，不备份 `.lock`、事务日志、`publish/locks/`、临时文件、符号链接或特殊文件；不提供加密、压缩、远端上传或定时备份；不覆盖已有备份目录。
- 恢复不是清理工具；不删除备份之外的新文件；有未完成事务日志时拒绝。
- 账本哈希链是本地防篡改证据，不是远端公证/防抵赖；拥有本机完整写权限者仍可替换存储或删除账本。
- Windows 未在真实环境运行验证；Docker 回放集成测试需显式启用 `NEBIS_TEST_DOCKER=1`，没有 Docker 的机器只跑静态/契约测试。
- 保留与审计不改变默认自动合入策略（`AUTO_MERGE_MEMORY_ADD` 默认 `false`）。

**证据边界**

- 维护者隔离复现（2026-12-28）：`gc` 预览/写入、`ops backup` 预览/写入（6 files，跳过 `.lock`）、`audit`、`report --skill-admissions`、`report --write` 均退出码 `0`；`backup-restore.mjs`、`ledger-integrity.mjs` 覆盖恢复与链校验。未在真实 Windows/Docker 环境复跑，未收集真实用户反馈。
- 账本/备份/恢复的完整边界见[已知局限](./known-limitations.zh-CN.md)与[备份恢复规程](../guides/backup-restore.zh-CN.md)。

**相关测试**

```bash
node --test packages/cli/test/backup-restore.mjs packages/cli/test/ledger-integrity.mjs \
  packages/cli/test/pending-tx-contract.mjs packages/cli/test/proposal-crash-recovery.mjs \
  packages/cli/test/transaction-recovery.mjs
node packages/cli/test/report.mjs
```

---

## 7. 试用反馈与证据边界（未验证）

- **真实用户试用反馈尚未收集**：本文命令虽经维护者隔离复现，但“命令是否容易复制、首次完成耗时、概念负担、适用/不适用是否准确”均未由真实用户验证；在收集到反馈前，P1-09 的“命令与概念负担有用户试用反馈”验收项按**未验证/待试点**处理。
- **建议收集方式**：按[试用反馈表](../pilot-feedback-template.zh-CN.md)记录填写人角色、所用场景、卡住的命令、看不懂的概念、是否愿意继续用；优先覆盖个人、团队、多 Agent 三类路径。
- **明确未验证项**：
  - 真实新用户 15 分钟首次闭环（P0-08 只完成维护者隔离演练）。
  - 场景文档对真实用户概念负担的影响。
  - 真实宿主 E2E（Claude Code、Codex CLI、opencode 有历史实测记录，但不是本文档新跑）。
  - L3 效果/真实任务收益（契约已定义，但当前仓库没有已记录的 L3 结果）。
  - 真实团队采用门槛（阶段 1→2，至少 3 个独立真实团队）与多团队协作反馈。
- **维护者隔离复现记录**：2026-12-28，macOS；临时目录 + 独立 `HOME`/`USERPROFILE`，清除 `NEBIS_*`、`DSH_PROFILE_DIR`、`NEBIS_TEAM_DIR`、`NEBIS_REMOTE_DIR`、`NEBIS_REMOTE_PROVIDER`、`REMOTE_PROVIDER`；各场景命令均退出码 `0`（细节见各场景“证据边界”）。
- **相关文档**：[已知局限与能力边界](./known-limitations.zh-CN.md) · [宿主验证记录](../testing/product-validation.zh-CN.md) · [跨 Agent 知识复用验证记录](../testing/cross-agent-reuse-validation.zh-CN.md) · [Recall 质量与离线回归记录](../testing/recall-quality.zh-CN.md) · [Replay、验证等级与 Promotion 指南](../guides/replay-and-promotion.zh-CN.md) · [首次使用闭环指南](../guides/first-value.zh-CN.md) · [团队 Git 仓库契约](../team-git-repo.zh-CN.md) · [多团队协作与治理规范](../team-multi-team-governance.zh-CN.md)。

---

## 8. 修订记录

- **2026-12-28（P1-09）**：初版。按个人、团队、多 Agent 三条采用路径组织 6 个问题场景（个人首次闭环、个人日常维护、多 Agent 跨宿主共享、团队 Git 知识库与 CI、Replay/Promotion、Retention/Audit），每场景含适用/不适用、可复现命令、成功判定、限制与证据边界；补充 30 秒选场景、概念速查与未验证的试用反馈说明；命令由维护者隔离复现，真实用户试用反馈尚未收集。
