# 消费侧自动探测、批量发布与团队大脑只读查看：设计与实现

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> 范围：缺口表里的 **① 消费侧自动探测**（投）与 **③ 团队大脑回流**（投）。
> **④ 多场景信号**按表上的决定不投，本文 §4 只写为什么不投、投的话缺什么。
> 日期：2026-12-10。基线：0.1.10（`c0c0c1a`）+ 工作区里未提交的面板/语言层改动。
> 本文先写设计，再写实现；§5 是验证方式，§6 是刻意没做的事。

## 0. 结论

1. **①**：DSH 插件从会话事件里认出"这一回合读了哪个技能"，回合结束时调用内核的
   `nebis usage skill <名字…> --session <id> --any-scope` 落使用记录。**不进队列、不动计数器**，
   记录形状与手工 `nebis usage` 完全一致，所以 `analytics` / `report` / `audit` / `trace` / `gc`
   一行都不用改。
2. **③**：方向是**单向的**——我的知识进团队，团队的知识不通过本项目进入。缺口表里"无 pull 命令"
   这一行按这个方向作废；缺的是"逐条手动发"：`nebis publish all` 一次处理所有已批准、策略允许、
   尚未发布的提案（仍要 `--write`，永不覆盖任何闸门）。
3. **`nebis pull` 保留为只读查看**：打印团队大脑为某个词返回的摘录，或最近更新的页面清单。
   它不写存储库。团队知识不进入本地记忆、技能或提案——这是决定，不是待办。
4. **④**：不投。信号等级是内核的证据模型，加"业务场景"要么改证据模型、要么加一条不可验证的信号。

## 1. ① 消费侧自动探测

### 1.1 平台事实（在本机 DSH 0.2.2-rc.5 的真实会话日志与源码上核对）

| 事实 | 形状 | 来源 |
|---|---|---|
| 模型调用 `skill` 工具 | `tool/call`：`{turn, step, callId, name:'skill', arguments:'{"name":"nebis-memory"}'}` | `SessionEventMap['tool/call']`；真实会话 seq=18 |
| 工具结果 | `tool/result`：`{message:{role:'tool', toolCallId, isError:false, content:[{type:'text', text:'<skill_content name="nebis-memory">…'}]}}` | 真实会话 seq=19 |
| 用户显式调用技能 | `user/message`，`source:{kind:'skill-invocation', name, form:'instructions'}` | `dsh-tool-skill` 的注入代码 |
| 技能**目录**（不是读取） | `user/message`，`source:{kind:'skill-catalog', form:'catalog', entries:[…]}` | 同上；真实会话 seq=12 |
| 会话工作目录 | `session.header.cwd?`；变化时 `working-directory/change {cwd}` | `SessionHeader` 声明 |

所以"读了哪个技能"有两个真实入口（模型调用、用户显式调用），一个**必须排除**的入口（目录）。
只看正文里有没有 `<skill_content` 不够：目录消息以 `<system-reminder>` 开头，不命中旧的前缀判断；
而工具结果根本不是 `user/message`。旧实现两个入口都没认。

### 1.2 插件（`packages/dsh/index.js`）

每个会话多带三样状态，**不占** 400 条事件窗口（长回合里最早的事件会被挤掉，读取不能因此丢）：

- `reads: Set<name>`——本回合读到的技能名，去重、保持顺序、上限 20；
- `calls: Map<callId, name>`——已发起、还没结果的 `skill` 调用（上限 50）；
- `cwd`——首次见到会话时取 `session.header.cwd`，之后跟随 `working-directory/change`。

事件规则：

| 事件 | 动作 |
|---|---|
| `user/message` 且 `source.kind === 'skill-invocation'` | 记一次读取（名字取 `source.name`）；正文仍按"宿主注入"跳过，不算纠正 |
| `tool/call` 且 `name === 'skill'` | 解析 `arguments` 里的 `name`，按 `callId` 记住 |
| `tool/result` | **成功**（无 `error`、`isError !== true`）才记读取；名字以结果正文 `<skill_content name="…">` 为准，取不到再用调用参数（仅当这次调用在表里）；调用 id 无论成败都从表里删掉；没见过的调用 id，只有在结果正文带 `<skill_content name="…">` 时才算读取 |
| `working-directory/change` | 更新 `cwd` |
| `turn/end` | 汇总本回合；`reads` 非空则另起一个进程 `nebis usage skill … --session <id> --any-scope`，`cwd` 用会话目录；清空 |

三条边界：

- **失败不算读**。`skill` 工具会在加载前拒绝（名字非法、不可被模型调用），那不是消费。
- **名字先过形状**。只传 `^[a-z0-9][a-z0-9-]{0,63}$` 的名字（与内核 `SKILL_NAME` 同一个形状）；
  别的名字不可能是存储库里的技能，不传。
- **不阻塞回合**。与 `emit` 同样的做法：stdin 不写、stdout 丢弃、stderr 抽干、30 秒强杀、
  失败只在 `NEBIS_DEBUG=1` 时打印一行。

记录里也顺手带上 `artifacts.skills_used`（内核本来就规范化这个字段，之前恒为 `[]`）。
它只是信息：记录仍然只在有信号时才发。

### 1.3 内核（`packages/cli/src/cli.mjs` 的 `cmdUsage`）

新增 `--any-scope`，只改"写到哪里"的判定，不改行的形状：

```
nebis usage skill <名字…> [--session <id>] [--any-scope]
```

| 情形 | 行为 |
|---|---|
| 不带 `--any-scope`、一个名字 | **与今天完全一致**：当前作用域没有就报错，并点名它在哪个作用域 |
| 带 `--any-scope` | 每个名字独立判定：先看当前作用域，再看另一个作用域；都没有 → `unknown`，跳过；名字非法 → `invalid`，跳过；其余按作用域分组、各自持锁追加 |
| 带 `--any-scope` 且显式 `--scope` | 只认这个作用域，不回退 |

为什么需要回退：会话在某个仓库里读到的技能，可能只存在于用户存储库（项目没有 `nebis init`，
或没有导出它）。人工命令让读者自己补 `--scope`，自动化没有第二次机会。
判定是确定的（两个存储库里查得到就是查得到），不是猜。

输出：每人一行；`--json` 给 `{recorded, unknown, invalid}`。退出码 `0`（有记录）、
`1`（一个都没记上）、`2`（调用错误）。

### 1.4 为什么不经由 `record`

`record` 是证据入口：它推进计数器、可能开反思批次。把"这一回合读了技能"变成一条队列记录，
会让干净回合也进队列，改变 `records.total`、`learnableRate` 和批次节奏——为了遥测改回路的形状，
不值。使用记录本来就是独立的一行（`usage.jsonl`），插件直接写它。

## 2. ③ 团队发布：从逐条到批量

### 2.1 方向（2026-12-10 决定）

- **我的知识进团队**：`nebis publish` 是唯一的出口，已实测可用（`p-20261210-101` 发布并回读确认）。
- **团队的知识不通过本项目进入**：不写本地记忆、技能或提案。缺口表里"无 pull 命令"按这个方向作废。
- `nebis pull` 保留为**只读查看**（§2.3）。

### 2.2 `nebis publish all [--write]`

```
nebis publish all            # 计划：现在会发哪些、哪些被跳过、为什么；什么都不写
nebis publish all --write    # 逐条发布，每条各自持锁、各自回读核验
```

选取规则（只看 `merged/` 里的提案，与 `publish plan` 同一套 `planItem`）：

| 提案 / 任务状态 | 处理 |
|---|---|
| 策略拒绝（技能未开、私有项目、含本机路径、过大……） | 跳过，写明原因 |
| 没有任务，或任务处于 `approved` / `queued` / `sending` / `retryable-failure` | **就绪**，发布 |
| 任务 `verified`、正文 hash 未变 | 跳过：`already-verified`（是否还在由 `publish status --verify` 问） |
| 任务 `verified`、正文 hash 变了 | 跳过：`body-changed-since-publish`，由人决定 |
| 任务 `needs-review` / `withdrawal-pending` | 跳过，原样带出任务上的理由 |
| 任务文件读不了 | 跳过：`job-unreadable`（"读不了"不等于"没发过"） |

三条硬规矩：

- **没有 `--force`**。这条命令里每一个覆盖都源于"有人看过这一条"；把覆盖用到全部上，
  "我看过这一条"就变成"循环找到什么就覆盖什么"。`publish all --force` 直接以 `2` 拒绝。
- **失败不中断**。一条失败不挡后面的；每条结束在 stderr 打一行进度，stdout 留给 `--json` 的那份文档。
- **不重复问团队**。已记为 `verified` 的不重新查询——那是 `publish status --verify` 的事。

退出码取本次最差的结果：`0` 发出去的都 `verified`（或没有可发的）；`1` 有 `retryable-failure`
（`publish retry --all`）；`3` 有 `needs-review`，或一条都没发而有人在等（任务停着、文件读不了）。
不带 `--write` 是计划，退出 `0`。

### 2.3 `nebis pull`：只读查看团队大脑

```
nebis pull [词…]            # 语义检索：打印团队脑返回的摘录
nebis pull --list           # 最近更新的页面清单（无正文）
  [--limit N]               # 1..50，默认 10
  [--json]
```

平台事实（2026-12-10 对生产团队脑只读实测）：

| 能力 | 实测 |
|---|---|
| 语义检索 `gbrain-query-smart "<词>"` | 返回**分块**：`{slug, page_id, title, type, chunk_text, chunk_index, chunk_id, score, …}`，按向量相似度排序；`chunk_text` 是一段，不是整页；不带 frontmatter |
| 最近页面 `gbrain-query-smart --list` | `{slug, type, title, updated_at}`，按更新时间倒序，**没有正文** |
| 按 slug / 提案 id 查回某一页 | 不可靠：实测精确 slug 查回 192 行、目标页一条不在；提案 id 排第 9/10 |
| 整页读取 `get_page` | 只在 MCP 上；两个 wrapper 都不暴露（`put-smart` 内部自用）。内核不直连 MCP |

每条命中打印 slug、类型、`chunk #N`、得分、摘录；每条清单项打印 slug、类型、标题、更新时间。
再标两件本机知道的事：

- `origin`——slug 以 `PUBLISH_SLUG_PREFIX/` 开头，或摘录里带 `来源：Nebis 提案 p-…` 这行 →
  标出它是不是 nebis 发布的页、提案 id 是多少（只在标记真的出现在这一段里时才标）。
- `local`——本机 `publish/jobs/` 里有没有这条提案的任务、当时是否 `verified`、什么时候。
  读不了的任务文件会被点名（`unreadableJobs`），而不是当作"本机没发布过"。

输出里常驻一句边界：**摘录是团队脑为这个查询排出来的分块，不是整页；前 N 条里没有某页，不证明它不存在。**
退出码：`0` 团队答了；`1` 没问到 / 不可达 / 答复读不出来 / 缺 wrapper；`2` 调用错误。

### 2.4 团队页不写进本地知识

这是决定（§2.1）。即便要写，也得先解决两件事，而它们现在都不成立：

1. **整页正文**。只能拿到分块，凑不出整页；把"凑到的几块"当作整页就是编造。
2. **证据**。`assertProposalShape` 要求 `evidence[]` 非空且每条是 `{session, step, signal: S1|S2}`。
   团队页没有本机会话。写一个假 session id 会被 `evidence-not-observed` 抓住并升为高风险——
   那是闸门在正确地工作，不是要绕过的障碍。

### 2.5 没做定时发布

`schedule` 里没有发布任务，本次也没加。挂上 cron 之后，`publish all --write` 会在无人再看一眼的
情况下把新合并的内容发出去；而这条命令的定位是"人跑一次"。要加的话是一行的事（在
`scheduleJobs` 里加一个 `publish` 任务），代价就是上面那一条。

## 3. 顺带确认的现状（不改动）

- ② `stats/daily.jsonl` 已在 `gc --write` 里落盘（先删后写），`report` 读它。
- `report` / `trace` / `explain`、面板四屏与批准动作都在。
- `replay` 已跑过 1 次（`r-mxh9rscl-mr2ssg`，improved，被合并的提案引用）。
- `machines=1`：账本目标是 ≥3 台机器、≥2 个项目；这是组织动作，不是代码缺口。

## 4. ④ 多场景信号：为什么不投

信号等级是内核的证据模型本身（`S1` 机械失败 / `S2` 用户纠正 / `S3` 只做基线 / `S0` 禁止）。
"业务场景"不是新证据，而是给已有观察加标签。要让它有用，得先有一张场景词表和它的来源：

- 词表写在配置里 → 适配器各自解释，两台机器对同一个词的理解会漂移；
- 由模型判定 → 就是 `S0`（模型自评），内核明令禁止；
- 由适配器按规则判定 → 规则写在适配器里，等于第二份词表。

所以它不是"加一个字段"，而是"加一层归类并为它负责"。在有真实场景数据要归类之前不做。

## 5. 验证

```bash
node packages/cli/test/plugins.mjs   # 插件：两种读取入口、目录不算读、失败不算读、长回合不丢、回合末调用
node packages/cli/test/smoke.mjs     # 内核：--any-scope 的作用域判定与行形状；单名严格行为不变
node packages/cli/test/publish.mjs   # 批量：计划不写、一次发完、二次不重发、跳过规则、失败不中断、退出码
node packages/cli/test/pull.mjs      # 只读查看：假 wrapper 下的检索/清单、诚实状态、退出码、标注、不写存储库
npm test                             # 全量
```

插件半身要**重启 DSH** 才会加载（本机装的是指向工作区的符号链接）；在那之前只有测试能证明它的行为。

## 6. 刻意没做

- 没有让团队页写进本地知识（§2.4）。
- 没有给 `publish all` 加 `--force`（§2.2）。
- 没有加定时发布任务（§2.5）。
- 没有改 S2 纠正判定：宿主注入的消息（目录、运行时上下文、mnemon 召回）现在仍只靠正文前缀排除。
  用 `source.kind === 'user'` 会更准，但它改变采集口径，不在这次范围内。
- 没有给其它适配器（claude-code / opencode / codex / cursor / zcode）加技能读取探测：
  缺口表写的是"插件不认"，先把它修对；其它宿主的事件形状要各自实测。
