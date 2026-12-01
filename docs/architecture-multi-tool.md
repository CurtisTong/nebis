# 从「自迭代技能」到「多工具通用产品」· 架构与决策

> 背景：`self-iter-v0-设计.md` 只解决了 DSH 单工具。本文回答如何做成支持 Claude Code / Codex / Cursor / opencode / DSH / ZCode 的泛用产品。
> 依据：① 本机两个真项目的实测形态（`agent-dev-harness`、`stock-analyzer-skill`）② 六工具扩展点调研（2026-11）

---

## 0. 一句话结论

**你已经把这件事做过两遍了。缺的不是"再写一遍"，是把两处已经验证过的模式抽出来。**

- `agent-dev-harness/scripts/install.sh` 已经支持 5 个工具（codex/claude/zcode/opencode/dsh）
- 它的三个 hook 配置（`.claude/settings.json` / `.codex/config.toml` / `.zcode/config.json`）**调用的是同一个脚本** `hook-plan-gate.sh <tool>`，`tool` 参数只影响日志前缀

**这就是正确的产品架构：一个内核 + N 个薄适配器。** 你现在要做的不是发明，是把它从"门禁脚本"推广成"完整产品"。

而真正难的那件事，不在分发，在**状态**（见 §4）。

---

## 1. 实测：你已有的多工具资产

### 1.1 agent-dev-harness · 分发层

| 项 | 实测事实 |
|---|---|
| 安装方式 | symlink 到 5 个目录，幂等 |
| 目标路径 | `~/.codex/skills/<n>`、`~/.claude/skills/<n>`、`~/.zcode/skills/<n>`、`~/.config/opencode/skill/<n>`、`~/.agents/skills/<n>` |
| 运维能力 | `--list`（看状态+冲突）/ `--uninstall` / `--force` / 冲突检测（指向别处不覆盖） |
| 设计取舍 | 用 symlink 不用复制 → 仓库更新即生效，删链即卸载 |

### 1.2 agent-dev-harness · 钩子层（关键）

三份配置，同一逻辑：

| 工具 | 配置文件 | 内容 |
|---|---|---|
| Claude Code | `.claude/settings.json` | `hooks.PreToolUse` matcher → `${CLAUDE_PROJECT_DIR}/scripts/hook-plan-gate.sh claude` |
| Codex | `.codex/config.toml` | `[[hooks.PreToolUse]]` → `.../scripts/hook-plan-gate.sh codex` |
| ZCode | `.zcode/config.json` | `hooks.enabled=true` + matcher → 同脚本 |
| **DSH** | **无** | 自陈「DSH 无项目级 hook，plan 门禁走 `scripts/check-plan.sh` 命令」 |

### 1.3 stock-analyzer-skill · 分发层（另一条路）

| 项 | 事实 |
|---|---|
| npm 包 | `package.json` + `postinstall: node install-plugin.js` |
| Claude 插件市场 | `.claude-plugin/marketplace.json` + `plugin.json` |
| 项目级落点 | `.claude/skills`、`.codex/skills`、`.dsh/skills`（相对 symlink） |
| 踩过的坑 | **`npm pack` 不打包符号链接 → 分发包缺 DSH 入口**，所以 postinstall 幂等重建 |

> 这两条路正好互补：harness 是"用户级 symlink"，stock 是"npm 包 + marketplace"。产品要两条都支持。

---

## 2. 六工具能力矩阵（这是产品的真正约束）

| 工具 | 会话结束 | 回合结束/续跑 | 工具前后 | 原生记忆 | 触发档位 |
|---|---|---|---|---|---|
| **Claude Code** | `SessionEnd` | `Stop`（exit 2 可续跑） | `PreToolUse`/`PostToolUse`/`PostToolUseFailure` | ❌ 无（只有 CLAUDE.md） | **T0 全自动** |
| **Codex CLI** | `SessionEnd` | `Stop`（`decision:"block"`） | 同上 | ✅ `memories_v2/` 后台自动 | **T0 全自动** |
| **Cursor** | `sessionEnd` | `stop`（`followup_message`，loop 上限 5） | 同上 + `beforeShellExecution` 等 | ✅ Memories + Rules | **T0 全自动** |
| **ZCode** | ❌ **无 SessionEnd** | `Stop`（block，最多 3 次） | 同上 | ✅ Memory 页 | **T0-\*** 只有回合级 |
| **opencode** | ❌ | ❌ **无回合结束钩子** | ✅ 进程内插件 | ❌ 无 | **T1** 需外部调度 |
| **DSH** | ✅ `session/event` | ✅ `agent/turn-stopping` | ✅ Cordis 事件 | ✅ mnemon | **T1** 需写插件 |

**这张表就是产品要面对的全部现实**：
- 「回合结束」这一个语义，六家有 **5 种实现**，其中 **2 家没有现成位点**
- 四个工具的名字已经基本同名（`SessionStart`/`Stop`/`PreToolUse`/`PostToolUse`）—— 这是好消息
- 但**"能否阻断并续跑"完全不等价**：exit 2 / block / followup(≤5) / block(≤3) / 无

---

## 3. 三层通用性判定

### ✅ 真通用（写一次，六家通吃）

| 层 | 载体 | 为什么通用 |
|---|---|---|
| 知识/流程层 | `SKILL.md` + `references/` + `scripts/` | 六家**全部**遵循 Agent Skills 标准，且都做渐进式披露（先给 name+description，按需读正文） |
| 静态指令层 | `AGENTS.md` | Codex/Cursor/opencode/ZCode/DSH 原生读；Claude 靠软链或 Codex 的 `project_doc_fallback_filenames` 对齐 |
| **复盘脚本本体** | 无状态 CLI（stdin JSON → stdout JSON） | 六家都能跑命令；钩子本质都是"启动一个进程" |

### ⚠️ 半通用（语义相近但不能等价）

| 层 | 差异 |
|---|---|
| 生命周期语义 | 名字像，能力不等（见 §2） |
| 记忆 | 4 家有原生存储、格式各不同；2 家（Claude/opencode）**没有** |
| 环境变量 | `CLAUDE_PROJECT_DIR` / `CURSOR_PROJECT_DIR` / `ZCODE_PROJECT_DIR` / `CODEX_HOME` / `PLUGIN_ROOT` 各异 |

### ❌ 必须按工具适配（适配器层，无法共用）

| 层 | 事实 |
|---|---|
| 钩子注册 | Claude=`settings.json`；Codex=`config.toml`/`hooks.json`；Cursor=`hooks.json`；ZCode=`hooks.events`；opencode=TS 插件；DSH=Cordis 插件 |
| 续跑协议 | 5 种，见 §2 |
| 信任门 | Codex 需 `/hooks` 逐条信任；ZCode 工作区钩子需审核；Cursor 默认 fail-open；Claude 有 `allowManagedHooksOnly` |

---

## 4. 真正的产品难题：状态分叉

**这是本文最重要的一节。**

你本机现在有 **5 个独立的记忆/配置根**：

```
~/.claude/     ~/.codex/     ~/.zcode/     ~/.mnemon/     ~/.config/opencode/
```

假设同一个仓库，你在 Claude Code 里跑一次自迭代、在 DSH 里跑一次、在 Codex 里跑一次 —— **你会得到三份互相不知道对方存在的"学习成果"**。Codex 的 `memories_v2/` 还会后台自动生成，你连它写了什么都不知道。

> **多工具 + 自迭代 = 自我分叉。** 这不是理论风险，是默认结果。

而且它会**互相覆盖**：产品往 `SKILL.md` 里写改进，但三份 `~/.xxx/skills/` 是三个符号链接或三份副本——如果用户装了两次，第二次会覆盖第一次的成果。

### 解法：中立制品库（the single source of truth）

```
~/.selfiter/                     ← 唯一的真相源（工具中立，纯文件）
├── store/
│   ├── memory.jsonl             # 工具中立的事实条目
│   ├── skills/<name>/SKILL.md   # 权威技能正文
│   └── notes/<name>/notes.md    # 给无原生记忆的工具用
├── proposals/{pending,merged,rejected,rolled_back}/
├── ledger.jsonl                 # 三态台账
├── replay/{tasks,runs}/
└── adapters/<tool>.json         # 每个工具的能力探测结果 + 上次同步时间
```

**三条硬规则：**

1. **所有写入只写 `store/`**，绝不直接写 `~/.claude/` `~/.codex/` 等
2. **各工具的 memory 是"导出/导入端点"，不是权威**：只做单向同步，冲突以 store 为准
3. **技能用软链指回 store**，不复制 —— 复制必然分叉

### 一个反直觉的推论

Claude Code 和 opencode **没有原生记忆**——看起来是短板，其实逼出了正确设计：

> **正因为有两家不提供记忆，产品才必须自己拥有记忆层。而一旦有了，六家就统一了。**

有原生记忆的四家，把它们的记忆降级为"缓存/导入源"，而不是权威。这不是迁就，是解耦。

---

## 5. 产品架构

```
┌──────────────────────────────────────────────────────────┐
│  内核 kernel（无状态 CLI，唯一需要写对的东西）              │
│  selfiter reflect | audit | replay | apply | doctor       │
│  stdin: {tool, cwd, transcript_path, event} → stdout JSON │
└───────────────┬──────────────────────────────────────────┘
                │ 读写
┌───────────────▼──────────────────────────────────────────┐
│  中立制品库  ~/.selfiter/store/                            │
└───────────────┬──────────────────────────────────────────┘
                │ 各适配器安装/同步
┌───────────────▼──────────────────────────────────────────┐
│  适配器 ×6（每层一个目录，只做三件事）                       │
│  claude/  codex/  cursor/  opencode/  dsh/  zcode/        │
│    ① 生成钩子配置（或插件）                                │
│    ② 声明能力档位 + 续跑策略                               │
│    ③ 把该工具的记忆/技能同步进 store（单向）                │
└──────────────────────────────────────────────────────────┘
```

### 为什么内核必须是「无状态 CLI」

因为这是**唯一六家都支持的接口**：
- 四个工具（Claude/Codex/Cursor/ZCode）的钩子是"command handler"→ 天然是 CLI
- 两家（opencode/DSH）是进程内插件 → 但也都能 `execFile` 一个 CLI
- 手动模式 → 直接跑 CLI

把它做成库/服务/SDK 都会砍掉一部分工具。

### 适配器清单（每家的三件事）

| 适配器 | ① 钩子落点 | ② 档位与续跑 | ③ 特殊处理 |
|---|---|---|---|
| `claude/` | `.claude/settings.json` 写 `SessionEnd` + `Stop` | T0；`Stop` 用 exit 2 | 无原生记忆 → 用 `notes/` |
| `codex/` | `.codex/config.toml` 或 `hooks.json` | T0；`decision:"block"` | **首次需 `/hooks` 信任**，必须提示 |
| `cursor/` | `.cursor/hooks.json` | T0；`followup_message` + `loop_limit` | 默认 fail-open，需显式检查 |
| `zcode/` | `.zcode/config.json` `hooks` | T0-*；`block` ≤3 次 | **无 SessionEnd**，只能做回合级 |
| `opencode/` | `.opencode/plugin/*.ts` 或 `~/.config/opencode/` | **T1**；无回合结束钩子 | 用 `session.idle` 事件 + 外部调度兜底 |
| `dsh/` | **必须发布一个 Cordis 插件** | T1；`agent/turn-stopping` | 无配置文件钩子；或用 `schedule_create` 定时兜底 |

---

## 6. 分发：三个渠道并行

| 渠道 | 覆盖 | 取舍 |
|---|---|---|
| **`.agents/skills/<name>/` 目录** | 六家通吃（Cursor/opencode/DSH 直读；Claude/Codex/ZCode 软链） | 最简单，社区已有 `npx skills` 这种 CLI |
| **npm 包 + `postinstall`** | 所有工具（跑 `install` 命令生成各自配置） | 能带脚本、能重建 symlink（你踩过 `npm pack` 剥链的坑） |
| **插件市场清单** | Claude（`.claude-plugin/`）、Codex（`.codex-plugin/`）、ZCode（两者都认）、Cursor（`.cursor-plugin/`） | 一键安装、可捆绑 hooks，但每家格式不同 |

**建议**：主渠道 = npm 包（因为只有它能跑 postinstall 生成钩子配置）；`.agents/skills` 作为免安装的降级路径；插件市场作为后续分发渠道。

---

## 7. 让它成为「产品」而非「脚本」的六个硬要求

| # | 要求 | 为什么 |
|---|---|---|
| 1 | **幂等安装 + 冲突检测 + `--list`/`--uninstall`** | 你已有（`install.sh`），直接复用 |
| 2 | **能力探测 + 显式降级** | 装了但没触发 = 假绿。必须能说出"本工具是 T1，需手动跑" |
| 3 | **`selfiter doctor`** | 体检每个工具的真实激活状态：钩子配置存在？被信任？上次触发时间？—— 这是防假绿的唯一办法 |
| 4 | **版本 + 回滚** | 技能/记忆每次写入留版本哈希，可回到任意历史版本 |
| 5 | **中立存储** | 见 §4，否则自我分叉 |
| 6 | **成本护栏** | 迭代开销 ≤ 任务开销 10%；回测有周预算 |

> 第 2、3 条是这个产品能不能被信任的关键。你项目里的"三态口径"（登记/接线/行使）直接适用：**装了 ≠ 接线了 ≠ 真的触发了。**

---

## 8. 分阶段落地

| 阶段 | 产出 | 验收（必须是"已行使"） |
|---|---|---|
| **S1 · 内核** | `selfiter` CLI（reflect/audit/apply/doctor），先只支持 DSH + Claude | 一次真实的 reflect → proposal → apply 全链路 |
| **S2 · 中立库** | `~/.selfiter/store/` + 两个适配器的单向同步 | 同一 skill 在 DSH 改完后，Claude Code 会话能读到同一版本 |
| **S3 · 适配器扩展** | codex / cursor（同构，抄 claude 的）+ zcode（扣掉 SessionEnd） | 每个工具 `doctor` 报真实触发时间 |
| **S4 · 插件型** | opencode TS 插件 + DSH Cordis 插件 | opencode 能在 session.idle 触发一次复盘 |
| **S5 · 分发** | npm 包 + `.agents/skills` 降级 + marketplace 清单 | 干净机器 `npx` 装完，doctor 全绿 |

---

## 9. 明确不做

1. **不做"六家完全一致"的承诺** —— 能力天生不等价，诚实分档比强行拉平好
2. **不做云端同步** —— 状态分叉的解药是"一个本地真源"，不是"多端同步"
3. **不把记忆写进各工具的原生存储** —— 只做导入，避免被各家的自动机制污染
4. **不在 v1 支持 Windows** —— `install.sh` 的 symlink 在 Windows 需管理员权限，且 Codex 官方不支持

---

## 10. 待确认

| # | 事项 | 为什么重要 |
|---|---|---|
| Q1 | 你的目标用户是「自己」还是「团队/开源」？ | 前者只要 3 个工具，后者要处理信任门和安装引导 |
| Q2 | 是否愿意为 DSH/opencode 各写一个插件？ | 这是 T1→T0 的唯一路径，但要维护两套插件代码 |
| Q3 | 中立库放 `~/.selfiter/` 还是项目内 `.selfiter/`？ | 前者跨项目共享经验，后者随仓库走、可团队共享 |
| Q4 | 是否要接 `npx skills` 生态？ | 能白拿 40+ 工具的分发，但要跟随其目录约定 |
