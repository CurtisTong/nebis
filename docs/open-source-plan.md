# selfiter · 开源产品方案（Q1–Q4 已定）

> 四个决策：**开源** / **愿意写 DSH 与 opencode 插件** / **个人 + 项目双级别** / **接入 npx skills 生态**
> 可运行骨架：[`selfiter/`](./selfiter/)（14 项冒烟测试全绿，见 §7）

---

## 0. 定位：一个值得开源的理由

市面上不缺"给 agent 加记忆"的项目（mem0、Letta、mnemon 都是）。**selfiter 不是记忆库，是闸门。**

三条别人没做、或不做的：

| 差异点 | 别人怎么做 | selfiter |
|---|---|---|
| **多工具中立** | 各工具自带记忆，互不相通 | 一个中立 store，六个适配器；不写进任何工具的目录 |
| **证据门禁** | 自动总结、自动写入 | 没有 S1（机械失败）/ S2（用户纠正）证据的提案，**在落盘前就被丢弃** |
| **承认能力差异** | 宣称"支持 N 个工具" | 公开分级 T0 / T0\* / T1，并明确说 opencode 和 DSH 只能到 T1 |

第三条其实是最大的卖点。**没有一个同类产品会告诉你"我装好了但没在工作"。** 而这恰恰是自迭代类工具最常见的失败态——Codex 钩子没 `/hooks` 信任、Cursor 钩子 fail-open，装完静默不触发，用户以为在学，其实什么都没发生。

selfiter 的 `doctor` 把这件事变成一等公民：`configured-never-triggered` 被当作**缺陷**报告，不是成功。

---

## 1. Q1 开源：三个必须先定的事

### 1.1 License

**MIT**。理由：与 Agent Skills 生态（agentskills.io 规范、vercel-labs/skills）一致，与你自己两个仓库一致（`stock-analyzer-skill` 已是 MIT、`agent-dev-harness` 还没放 LICENSE）。

> 如果担心专利，换 Apache-2.0。但一个 dev tool 用 Apache-2.0 主要增加的是律师的工作量，不是用户的安全感。

⚠️ **`agent-dev-harness` 目前没有 LICENSE 文件**，`.gitignore` 里也没声明——开源前必须补，否则默认"保留所有权利"，别人不能合法使用。

### 1.2 供应链安全：这是本产品最大的风险面

一个会往 `~/.claude/` 写钩子配置的工具，是标准的供应链攻击面。三条硬规则：

| 规则 | 做法 | 为什么 |
|---|---|---|
| **不用 postinstall** | 安装只落包，接线是显式命令 `selfiter init` / `adapters` | 你现有的 `stock-analyzer-skill` 用 `postinstall` 自动改环境——对开源产品这是反模式，会在 `npm i` 时静默执行代码 |
| **零网络** | kernel 无 HTTP 客户端、无 API key、无遥测 | 可审计：`grep -r "http\|fetch\|net" src/` 结果应为空 |
| **零模型调用** | 反思由用户自己的 agent 执行 | 不需要第二个 API key，不会偷偷计费 |

发布侧：

- npm **provenance**（sigstore 证明，绑到 GitHub Actions 的具体 commit）
- 发布令牌走 **OIDC**，不存长期 token
- 包内容白名单（`files` 字段已写死），不打包测试与插件源码以外的任何东西
- 每个 release 附 `SHA256SUMS`

### 1.3 贡献模型

开源 + 会执行钩子 = 必须能审。最低配置：

- `CONTRIBUTING.md`：改 `src/risk.mjs` 或 `skill/references/risk-rules.md` 需要 maintainer 明确同意（它是闸门本身）
- CI：`node --test` + 一条 `grep` 断言（"源码中不得出现网络调用"）
- issue 模板区分 `adapter-broken`（优先级最高）与 `feature`
- **不接受**未经测试的新适配器 PR——适配器写错的代价是"用户以为在学习，其实没有"

---

## 2. Q2 写插件：把 T1 抬到 T0 的真实成本

你同意写 DSH 与 opencode 两个插件，意味着这两家从 T1 升到 T0。代价要算清楚：

| | opencode | DeepSeek Harness |
|---|---|---|
| 形态 | 进程内 JS 插件（`.opencode/plugin/*.js`） | Cordis 插件包（`package.json` + `cordis.patch.yml` + `index.js`） |
| 触发点 | `session.idle` 事件 | `agent/turn-stopping` 或 `session/event` 的 `turn/end` |
| 拿数据 | `client.session.messages()` | 事件 payload |
| 维护风险 | 中——事件结构随版本变 | 中——Cordis 事件是内部契约，非公开 API |
| 阻塞点 | 无 | **会阻塞会话（同步等待）**，必须设超时 |

**共同的铁律：适配器失败必须降级为"没有记录"，绝不能降级为"用户的会话卡住"。** 两个插件都已按这个写（30s 超时 + SIGKILL + 吞异常）。

**建议的分层维护策略**：插件放独立包（`selfiter-opencode`、`selfiter-dsh`），不进主包。这样内核的发布节奏不会被两个易变的插件拖住，插件坏了也只是降级到 T1。

---

## 3. Q3 双级别：项目 + 个人

这是四个决策里唯一有真正设计难度的。

### 3.1 三层解析（照抄 Claude Code 的 precedence）

```
project (<repo>/.selfiter)  >  user (~/.selfiter)  >  builtin (包内置)
```

读：逐层合并，具体覆盖抽象。写：**默认落 project**——可评审、随仓库走、爆炸半径小。

### 3.2 晋升规则必须机械化

「这条经验该算项目资产还是个人资产」如果让 LLM 判断，就是 Resolution Hypothesis 说的那个 49.7%≈随机的问题。所以规则是：

> **同一条 claim 在 ≥2 个不同 project 中被观察到 → 自动晋升到 user scope。**

这是可机械计数的（数 `memory.jsonl` 里的 distinct `project` 字段），不需要判断。已实现为 `scope.mjs:shouldPromote()`。

### 3.3 什么进 git，什么不进

这是双级别真正的价值点——**项目级状态要能被团队共享，机器级状态不能**：

| 路径 | git | 理由 |
|---|---|---|
| `.selfiter/config.json` | ✅ 提交 | 团队统一阈值 |
| `.selfiter/memory.jsonl` | ✅ 提交 | 项目经验，新人有价值 |
| `.selfiter/skills/` | ✅ 提交 | 项目技能，可 code review |
| `.selfiter/replay/tasks/` | ✅ 提交 | 回归用例，团队资产 |
| `.selfiter/proposals/` | ❌ 忽略 | 瞬时状态 |
| `.selfiter/queue/`、`counter.json` | ❌ 忽略 | 机器本地 |
| `.selfiter/adapter*/`、`replay/runs/`、`versions/` | ❌ 忽略 | 含本机路径 / 体积大 |

已写进 [`selfiter/.gitignore`](./selfiter/.gitignore)，用 allow-list 注释标明哪几个该提交。

### 3.4 冲突：两个人各自学到同一技能的不同版本

这是双级别引入的真实问题。规则：

- `skills/<name>/SKILL.md` 是普通文本，走 **git merge**——冲突就 Conflict，让人裁决
- 每个技能写入留版本哈希到 `versions/`（不入库），本地可回滚
- 建议在 PR 模板里加一句："本 PR 改了 `.selfiter/skills/`，请确认不是你自己的本地经验"

**不做**自动合并、不做 last-write-wins。技能冲突的代价太高（污染不可逆），必须走人工。

---

## 4. Q4 接 npx skills：能得到什么、会失去什么

### 能拿到

`npx skills add <owner/repo>` 支持 **70+ 工具**，目录约定是 `.agents/skills`，与我们完全一致。

**适配成本极低**：仓库根放 `skills/selfiter/SKILL.md` 即可被识别（已放好）。`npx skills add --global` 对应 user scope，不加参数对应 project scope——**正好匹配双级别决策**。

### 会失去 / 需注意

| 风险 | 说明 | 对策 |
|---|---|---|
| **它只装技能，不装钩子** | `npx skills` 只写 skill 文件，不会生成 `settings.json` | 文档必须写清：`npx skills add` 之后仍需 `npx selfiter init` + `npx selfiter adapters` |
| 版本漂移 | 用户装的是快照，之后不会自动更新 | SKILL.md 里带版本号，`doctor` 检查版本是否落后 |
| 目录被覆盖 | 多工具从同一源装，可能互相覆盖 | 技能目录用软链指回中立 store，不复制 |

**结论**：接，但定位为"**免安装的降级路径**"，主安装渠道仍是 npm 包（因为只有它能生成钩子配置）。

---

## 5. 内核必须零 LLM —— 这是开源的关键决定

这一条值得单独说，因为它决定了产品能否被信任。

反思需要模型。有三种做法：

| 方案 | 代价 |
|---|---|
| A. 内核自己调 LLM API | 需要用户配第二个 API key；内核持有凭据；无法审计计费 |
| B. 内核 spawn 各工具的 headless 模式（`claude -p` / `codex exec` / `dsh headless`） | 5 套 CLI 差异；headless 输出不稳定 |
| **C. 内核完全不思考** | 反思由 `SKILL.md` 指导用户自己的 agent 在**新会话**里完成 |

**选 C。** 三个直接好处：

1. 内核可审计：零网络、零凭据，~1200 行纯文件操作
2. 用户零额外成本：复用已有订阅
3. 天然满足"生成方不得自评"——反思跑在新会话，看不见原任务上下文

代价是：`reflect` 的质量取决于模型。但这本来就不是产品该假装能控制的事。

---

## 6. 发布路线

| 阶段 | 内容 | 验收 |
|---|---|---|
| **v0.1** | 内核 6 命令 + 4 个配置文件型适配器 + SKILL.md | 冒烟测试全绿（已达成，14/14） |
| **v0.2** | `selfiter adapters --apply`（真正写钩子配置，默认 dry-run） | 在一台机器上装完 doctor 报 `configured` |
| **v0.3** | opencode + DSH 插件 | 两个 T1 工具产生真实记录 |
| **v0.4** | `replay` 命令 + 噪声底测量 | 一次完整的 2σ 采纳判据跑通 |
| **v1.0** | npm provenance + CI + CONTRIBUTING + 首个 release | 干净机器 `npx` 全流程 |

**v1.0 之前不做的事**：不做 marketplace 插件、不做 Windows、不做云端同步。

---

## 7. 已交付的可运行骨架

```
selfiter/
├── package.json            # zero-dep, node>=20, provenance: true
├── LICENSE                 # MIT
├── README.md               # 定位 / 分层 / 风险表 / 命令
├── .gitignore              # allow-list 注释标明哪些该提交
├── bin/selfiter.mjs
├── src/
│   ├── cli.mjs             # 10 个命令
│   ├── scope.mjs           # 三层解析 + 晋升规则
│   ├── store.mjs           # 纯文件存储 + 版本哈希
│   ├── record.mjs          # S0–S3 信号 + 触发决策
│   ├── risk.mjs            # 机械风险分级 + 2σ 闸门
│   └── adapters/index.mjs  # 6 个适配器 + 能力分级
├── skills/selfiter/
│   ├── SKILL.md            # reflect / review / audit 三段流程
│   └── references/
│       ├── risk-rules.md
│       └── proposal.schema.json
├── plugins/
│   ├── dsh/                # Cordis 插件 starter
│   └── opencode/           # JS 插件 starter
├── builtin/defaults.json
└── test/smoke.mjs          # 14 项端到端，全绿
```

**已实测通过的行为**（不是文档声称）：

- `init` 建 project scope；三层顺序 `project,user,builtin`
- 无 S1/S2 信号 → 不触发反思；S0 信号 → 拒绝写入
- 计数到 N=5 触发；全清洁窗口 → 重置不触发
- 无证据提案 → 拒绝；触碰风险规则 → `rule-tampering` 拒绝
- 低风险记忆 → 采纳并落盘
- 技能提案回落噪声底内 → 阻断；超出 2σ → 采纳并写 SKILL.md
- `doctor` 正确报告 6 个适配器与分级

---

## 8. 仍需你决定的三件事

| # | 事项 | 影响 |
|---|---|---|
| **D1** | 包名 / scope：`selfiter` 已被占？用 `@yourscope/selfiter` 还是换名 | 影响 npm 发布 |
| **D2** | `agent-dev-harness` 要不要也开源？它现在是**内网 GitLab** | 开源则它的"团队业务知识库"部分需要剥离 |
| **D3** | 插件放独立包还是主包 | 独立包：内核发布不受插件影响；主包：安装简单 |

我的建议：D1 用 `@selfiter/cli` 或换一个更独特的名字（`selfiter` 在 npm 上大概率已存在）；D2 开源于否取决于内网知识能否脱敏；D3 独立包。
