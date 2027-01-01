# nebis 试用反馈表（研发 + 职能 · 1 页纸）

> **目的**：用 5–10 分钟收集真实一线反馈，判断“AI 资产库（我的资产 / 待沉淀 / 团队与流转）”是否真的好用、有没有积累感，而不是盲目继续堆功能。

## 怎么开始体验（任选一种）

1. **零安装离线预览（推荐职能同事）**
   - 直接双击收到的 `nebis-assets-preview.html`（或让研发运行 `nebis ui --examples --locale zh --write` 生成）。
   - 页面默认显示真实项目数据；点右上角 **「体验完整示例」** 可查看研发 + 职能混合样例（周报模板、合同初审清单、对外口径、代码门禁等）。
2. **本机写回体验（无需碰命令行操作 JSON）**
   ```bash
   nebis-ui --port 4173 --locale zh
   # 若直接从本仓库源码运行：node packages/cli/ui/server.mjs --port 4173 --locale zh
   ```
   浏览器打开本机地址后，点「+ 手动记一条」或「收进资产库」会直接写入 `.nebis/proposals/pending/`（不会自动改写已生效的记忆/技能）。
3. **接入任意支持 MCP 的宿主（Claude Code / WorkBuddy 等）**
   WorkBuddy 请先运行 `nebis mcp --examples --host workbuddy` 生成配置（使用当前 Node 与 CLI 的绝对路径并带 `--scope user --host workbuddy`，避免桌面端 GUI PATH 找不到 `nebis`），再粘贴到「插件 → MCP 服务器 → 配置 MCP」。其他宿主用 `nebis mcp --examples` 生成配置。直接填裸 `"command": "nebis"` 可能在 GUI 进程里找不到命令。示例：
   ```json
   {
     "mcpServers": {
       "nebis": {
         "command": "/absolute/path/to/node",
         "args": ["/absolute/path/to/nebis.mjs", "mcp"]
       }
     }
   }
   ```
   WorkBuddy 的技能上传包用 `nebis export --pack workbuddy --write` 生成到 `~/.nebis/exports/workbuddy/`。

---

## 3 个核心问题（请直接打分或写一句大白话）

- **填写人角色**：[ ] 研发  [ ] 产品  [ ] 运营/市场  [ ] 法务/合规  [ ] HR/行政  [ ] 财务  [ ] 其他：____
- **平时主要用的 AI 工具**：____
- **本次按哪个场景试用**（场景说明见[问题场景与采用路径](./product/problem-scenarios.zh-CN.md)）：[ ] 个人首次闭环  [ ] 个人日常维护  [ ] 多 Agent 跨宿主共享  [ ] 团队 Git 知识库与 CI  [ ] 回放/提升  [ ] 保留与审计

| # | 问题 | 你的真实反馈 |
| --- | --- | --- |
| 1 | **10 秒内能看懂这页是干嘛的吗？** 哪些词让你觉得太“技术”或看不懂？ | |
| 2 | **有没有“我在攒自己的 AI 资产”的成就感？** 你最愿意点哪个功能（复制给 AI / 前后对比 / 月度资产卡 / 手动记一条 / 团队分享）？ | |
| 3 | **哪一步最让你嫌麻烦、不想继续用？** | |
| 4 | **命令好复制吗？哪个概念最费解？** 你按[问题场景](./product/problem-scenarios.zh-CN.md) 的哪个场景试的？哪条命令卡住、哪个词看不懂？该场景的“适用/不适用”说明准不准？ | |

### 附加（如果愿意）：写 1 条你最近反复提醒 AI 的事
- 场景（如写周报/审合同/写代码/回复客户）：____
- AI 原本容易犯什么错：____
- 你希望 AI 以后怎么做：____

---

## 阶段验收门槛（面向团队负责人）
- 收集 **2–3 位研发 + 2–3 位职能** 的真实反馈。
- 在 1–2 个活跃场景中沉淀出 **15–20 条真实高频复用资产**（其中职能侧至少 3 条通过默认 T2 `before-after` 前后对比核验）。
- P1-09 的“命令与概念负担有用户试用反馈”以本表第 4 题收集到的真实反馈为准；在反馈收集前按**未验证**处理，不写成真实用户验证。

## RFC-0003 阶段 1→2 门槛试点清单（SPEC-16，含 RFC-0005 字段）

> 至少 **3 个独立真实团队** 满足下方证据才可判定阶段 1→2 门槛达成；仓库测试夹具、demo 与未实际触发拒绝的配置不计入。当前仓库代码不能替代此清单。

| 团队 / 组织（脱敏） | 团队仓库 + commit | 启用的策略字段 | `preset` | `dependencyClosure` | `policyHash` | 实际拒绝入口与命令（CI validate 或 export / export-pack） | 退出码 + 时间 + 原因码 | `provenance`（`nebis-admission-provenance/v1` 摘要或 artifact 位置） | 证据位置（CI 日志 / artifact / ledger 脱敏片段） | 诊断漂移（doctor/validate/export 不一致） | 核对人 / 核对日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
|  |  | `requireSignature` / `requireDigest` / `requireMandatoryDigest` | `strict` / `balanced` / `permissive` | 通过 / 阻断原因码 / 传递依赖列表 |  |  |  | `nebis report --skill-admissions --provenance --json` 脱敏摘要或 artifact 路径 |  | 无 / issue 链接 |  |
|  |  |  |  |  |  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |  |  |  |  |  |

- 计数规则：同一团队多个仓库去重；同一拒绝重复触发只计一次；必须存在真实不合规提交或导出被拒绝的记录。
- RFC-0005 字段说明：
  - `preset`：`nebis remote team validate --dir . --explain --json` 输出的生效预设（`policyExplanation.preset`），或 `nebis init --preset` 写入的本地预设；团队与本地冲突时按 `strict > balanced > permissive` 单调收紧。
  - `dependencyClosure`：`nebis doctor --skills --json` 中依赖闭包的结论，记录是否通过、阻断原因码（如 `dependency-node-missing`、`dependency-cycle`、`dependency-node-drifted`）与传递依赖技能列表；没有依赖时写“通过（无传递依赖）”。
  - `provenance`：`nebis report --skill-admissions --provenance --json` 产出的离线 `nebis-admission-provenance/v1` 决策链摘要或 CI artifact 位置（通常为 `admission-provenance.json`）；只需记录脱敏摘要或可核验位置，不要把技能正文、密钥或绝对路径贴进本表。它是离线 attestation 风格摘要，不是远程签名或透明日志。
- 若门槛未达成：优先修复可用性、误报与诊断一致性，不按 RFC-0003 §6 扩张策略面；不得把本清单未填满写成“已完成”。

### 只读脱敏证据采集脚本

在仓库根目录运行只读采集脚本，可生成可粘贴到上表的 Markdown 行与结构化 JSON 摘要：

```bash
node scripts/collect-pilot-evidence.mjs \
  --team-dir <团队仓库目录> \
  [--project-dir <项目目录>] \
  [--team-alias <脱敏标签>] \
  [--json]
```

- 脚本只运行 `nebis remote team validate --dir <dir> --explain --json` 与 `nebis doctor --skills --json` 并读取结果，不修改团队仓库或项目 store。
- 文本模式输出一行脱敏 Markdown；`--json` 输出完整 JSON 摘要（包含 `markdownRow`、`policyHash`、`preset`、`enforcementTier`、拒绝退出码与原因码、`dependencyClosure`，以及 `validate` 与 `doctor` 的漂移检查结果）。
- 所有 `/Users/...`、`/home/...`、`C:\...` 及输入目录等本机路径会被替换为占位符；输出固定标记 `sanitized: true` 与 `realTeamRequired: true`，不会伪造真实团队试点。真实采用门槛仍需人工核对真实仓库/commit、真实拒绝日志/artifact 与核对人/日期。
