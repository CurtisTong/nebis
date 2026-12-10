# @nebis/ledger

[English](README.md) ｜ 简体中文（若与英文版冲突，以英文版为准）

nebis 的读取端：把多台机器的 `nebis analytics --json` 收集起来，产出一份「团队 Agent
到底做了什么」的总账。

`@nebis/registry` 是生产端（团队可以共享哪些技能），这里是度量端（Agent 有没有变强）。
两者都是内核特意保留、且刻意不自己实现的那一层的参考实现。

```bash
nebis analytics --json > machine-a.json          # 每台机器上各跑一次
nebis-ledger merge --from ./reports --out ledger.json
nebis-ledger evidence --from ./reports           # 只出上报需要的那几个数
nebis-ledger render --from ./reports --out team.html   # 同一份账本，一页纸
```

`render` 写一个自包含的 HTML 文件——无脚本、无网络、无外部样式表——给要去汇报的那个人：
数字与 JSON 一致，每行都写清来自哪个字段；有报告被拒时，页面顶部就是「这是下界」。
`--in ledger.json` 渲染一份早先归档的账本，而不是重新合并。

## 为什么需要它

`nebis analytics` 回答的是**单个 store** 的问题。评测真正问的三件事，一个 store 答不了，
因为它们不是某个人、某台机器的属性：

- **团队**在积累可复用的能力，还是每个成员各自从零重学；
- 一个人采纳的技能，**别人**到底用没用；
- 在整个窗口里，Agent 有没有**变强**，跨所有跑过它的人算。

单个 store 无论 loop 多好，都只会报「1 台机器、1 个人」。这不是意外，而是一个层级：
读不到成员之间的能力基础设施，和个人的记笔记习惯没有区别。analytics schema 里
`x-nebis-aggregate` 这个关键字就是为此存在的——格式已经承诺了一个 collector。
这个包就是那个 collector。

## 离线的构造方式

报告进，一个 JSON 出。没有 socket、没有模型调用、没有守护进程。理由不是洁癖：
决定「团队 Agent 是否在变强」的数字，必须能被一个不信任何人的人重算。一份被 CI 归档、
可被复核者重新合并的文件是可审计的；一块看板不是。

## 由 schema 驱动，而不是由字段清单驱动

合并器从内核自带的 `packages/cli/builtin/analytics.schema.json` 读
`x-nebis-aggregate`，不维护手抄的字段表。两个后果，都是刻意的：

- 只加字段不加合并规则，会挂在内核 CI 上，所以 ledger 永远遇不到这种报告；
  加了机械规则的新字段，这里不改代码也能正确合并。
- 需要「拿主意」的九个字段（`ratio`、`derived`、`not-aggregated`）列在
  `src/rules.mjs` 里，由 `assertCoverage` 双向证明两边一致：既没有未实现的计算字段，
  也没有指向已删除字段的孤儿实现。`nebis-ledger rules` 会打印这份清单。

那个断言就是这份代码能在格式演进中保持正确的理由：在 schema 里加一个 `ratio` 字段
却不教 ledger，结果是一个失败的测试，而不是一列悄悄缺失的数字。

## 四个陷阱，以及每个测试证明了什么

格式文档点名了四种「朴素收集器会得出更大也更假的数字」的方式。每一个都有一条测试，
构造出朴素实现会算错的那两份报告。

| 陷阱 | 朴素结果 | ledger 结果 | 测试 |
|---|---|---|---|
| **比率** | 1.0 与 0.1 取均值 = 0.55 | 2/11 = **0.182**（先加计数，只除一次） | `trap 1` |
| **技能数** | 3 + 3 = **6** 个技能 | 名字并集 = **4** 个；`read` 取自 `readNames` | `trap 2` |
| **时钟** | 两台机器的 `fresh` 列表直接拼接 | 用合并后的 `lastRead` 对收集方时钟重算 | `trap 3` |
| **窗口** | 30 天报告与 180 天报告相加 | **拒绝**，并在消息里给出修法 | `trap 4` |

第五种情况同样拒绝：project 作用域的报告与 user 作用域的报告永不合并，
因为 user store 跨仓库而 project store 不跨。

还有一条不变量是**被测试**而不是被描述的：合并后的 body 必须仍然符合同一份 schema。
正是它抓到了「布尔字段上的 union」——`skills.effectiveness[].rolledBack` 要折叠成
OR（「在任何一台机器上被回滚过」），而返回一个数组的实现会产出一份谁都解析不了的团队账本。
测试构造了一台回滚过该技能的机器和一台没回滚过的机器，再校验结果。

## 在格式里发现的一处矛盾，以及这里的处理

`skills.neverRead` 标的是 `union`，而它自己的描述顺带承认了问题：
*「a skill read on one machine is no longer never-read globally」*。
并集恰恰表达不了这件事。给定机器 A（读过 `build`）与机器 B（没读过 `build`），
并集会让 `build` **同时**出现在 `readNames` 和 `neverRead` 里，两个列表不再是划分，
`neverRead` 就夸大了「没人用」的范围。

ledger 改为计算语义——`names − readNames`——并把这次偏离写进它产出的每一份账本：

```json
"deviations": [
  { "pointer": "skills.neverRead", "schemaRule": "union",
    "applied": "derived: skills.names − skills.readNames", "why": "…" }
]
```

按语义而非字面执行，只有在选择可见时才站得住，所以它是一个输出字段，而不是本文件里的一句注释。
上游的修法是把该字段改标为 `derived` 并说明它对 `derived` 的定义；在那之前，
复核者能清楚看到做了什么，并公开表示不同意。

## 拒绝是一等公民

以下情况报告会被**拒绝**而不是丢弃：不是 JSON；`format` 不是 `nebis.analytics`；
`formatVersion` 不是 1；不符合 schema。被拒报告连同原因列进 `refusals[]`，
它本应贡献的那份账本被打上**下界**标记。

- 有拒绝时 `merge` 仍然成功并在 stderr 警告（其余报告仍然真实），`check` 退出码 1。
- `--strict` 让 `merge` 也退出 1，供「不允许发布残缺总数」的 CI 门禁使用。
- `evidence` 在 `warnings[]` 非空时把该项标为 `lower-bound`，因为带不可读文件的报告，
  在其**每一个**计数里都缺行。

## 命令

| 命令 | 退出码 | 作用 |
|---|---|---|
| `merge` | 0 合并成功（拒绝仅警告）· 2 不可用 · 1 在 `--strict` 且有拒绝时 | 账本输出到 stdout，或 `--out` |
| `check` | 0 全部有效 · 1 任一被拒 · 2 用法错误 | 只校验不合并 |
| `evidence` | 同 `merge` | 只出证据块 |
| `rules` | 0 | 计算字段清单，且已对 schema 证明完备 |

`--days` 与 `--scope` 在给到混装的一堆报告时是**选择**（常见情况：团队里躺着 30 天和
180 天的报告）。当选择不可能成立时它们**拒绝**，并在消息里说明该传哪个参数。

`--map <file>` 把 `project.id → 团队项目键` 映射过去。`project.id` 是 store 根目录的哈希，
所以同一个仓库的两个 clone 天然是两个 id；想要一个项目账户的团队自己提供这份映射，
而不是让内核去猜哪几个 checkout 是同一个项目。

## 证据块

上报要的七个测量项，每一项都附上它算自哪个字段：

| 项目 | 来源 | 缺失时的诚实说法 |
|---|---|---|
| 采集覆盖率 | `records.learnable / records.total` | 目标 ≥40% |
| 闭环率 | `proposals.merged ÷ (days/30)` | 目标 ≥5 条/月 |
| 改动有效性 | `replay.verdicts.improved / decisive` | 回放 0 次时为 `not-carried`——未测量不等于 0 |
| 沉淀存活率 | `decay.fresh.length / skills.total` | 目标 ≥60% |
| 覆盖面 | machines / projects / adapters / skills | 未达 ≥3 台机器、≥2 个项目时是 `below` |
| 可信度 | `agents[].verified ≥ 3`、`warnings[]` | 有 warnings 则为 `lower-bound` |
| 业务指标 | — | **`not-carried`**：格式刻意不携带业务数据 |

最后两项和前面五项一样重要。一个说不出「这项没测」的收集器，迟早会被用来宣称「这项是零」。

## 测试

```bash
node packages/ledger/test/merge.mjs   # 24 条：按它防住的失败来测规则
node packages/ledger/test/cli.mjs     # 15 条：退出码、拒绝、输出形状
```

固定数据在测试内部构造，并在使用前按内核自带的 schema 校验一遍，
所以测试不可能靠一份内核会拒绝写出的报告通过。

## 已知边界

- **同一时间只处理一个作用域。** project 账户与 user 账户永不合并；两者都跑的团队
  要么出两份账本，要么用 `--scope` 指定一份。
- **一旦有报告被拒或有 warning，账本就是下界。** 这一点写在输出里而不是被「修正」，
  因为修正意味着编造缺失的行。
- **`skills.neverRead` 偏离了字面规则**——见上文。
- **尚未进入发布集合。** 这是一个 workspace 包；六包发布流水线与根 README 的包表
  尚未为它更新。那是发布决策，不是代码决策。
