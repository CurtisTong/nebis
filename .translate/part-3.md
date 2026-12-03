## 知识层级

Nebis 自身实现了两个知识层级，并为团队保留第三个层级供其自行拥有。一个层级就是一个形状相同的目录：`skills/<name>/SKILL.md`。

| 层级 | 根目录 | 写入方 | 用途 |
|---|---|---|---|
| project | `<repo>/.nebis` | 内核 | 任何适用于本仓库的内容；提交并通过 git 共享 |
| team | `TEAM_DIR`（配置）或 `NEBIS_TEAM_DIR` | 在**内核之外**，此处只读 | 团队已发布的技能；批准与发布是提供方的事 |
| personal | `~/.nebis`（`user` 作用域） | 内核 | 任何跨仓库适用于你的内容 |
| builtin | 随包发布 | 包本身 | 默认值 |

读取顺序是 project、team、personal、builtin：项目定义的名称会遮蔽团队副本，团队副本又遮蔽个人副本，而 `nebis skills` 会把落败者打印为 shadowed，而不是列出一个没有任何东西会加载的文件。`nebis export --write` 会为每个名称的胜出副本建立链接，配置了来源时也包括团队技能，因此一次导出就能让 agent 拿到整条阶梯。

提供方也控制自己已发布的内容：清单的 `skills` 映射会把某技能标记为 `deprecated`（仍会加载，`doctor` 会说明这一点）或 `revoked`（完全不加载，且 `export --write` 会移除它先前建立的链接）。遇到未知状态时，来源会被判定为不可用，而不是被猜测着处理。

`nebis status` 与 `nebis doctor --json` 都把该层级作为 `team` 字段输出——是否已配置、是否可用、提供哪些技能——这样脚本无须从空的缺陷列表去推断它不存在。

团队层级是一个**接口，不是一项功能**。内核不在那里发布、批准、管理版本或设定过期；它读取的是一个由注册中心（或 git 检出，或共享盘）已经发布的目录，并且从不写入。约定就是一份清单，加上存储库自身的技能形状：

```text
<team dir>/
  nebis-team.json          {"schema": 1, "id": "platform", "name": "Platform Team", "version": "2026.12"}
  skills/<name>/SKILL.md
```

每个写命令都会拒绝 `--scope team`——没有存储库可供写入提案、计数器或记忆行——而 `doctor` 会报告配置的来源是否可用（`team: …`），或者指出它哪里不对。更多细节，包括技能会接受的校验以及未来的注册中心必须提供什么，见：[references/team-provider.md](packages/skill/skills/nebis/references/team-provider.md)。

项目根目录是从工作目录向上发现的：最近的 `.nebis` 存储库或 `.git` 根，且不会越过用户主目录。`~/.nebis` 是用户存储库，永不作为项目标记，因此从子目录运行的钩子会落在该仓库的存储库，而不是新建一个。

### 配置

`builtin/defaults.json` < `~/.nebis/config.json` < `<repo>/.nebis/config.json`。以下配置键会被强制执行：

| 键 | 作用 |
|---|---|
| `N_TASKS` | 窗口内打开一个持久反思批次的独立会话数 |
| `MIN_CONFIDENCE` | 低于该值时，提案会被升级为高风险 |
| `SIGMA_MULTIPLIER` | 回放闸门阈值（`candidate - baseline > k·σ`，σ 由两个样本合并估计） |
| `MAX_PROPOSALS_PER_BATCH` | `propose` 时的待处理提案上限 |
| `MAX_SKILLS` | 超过该值会使新增技能成为高风险；统计的是 agent 实际能看到的技能（跨 project/user/builtin 去重后的名称，最具体者优先） |
| `CONTEXT_TOKENS` | 用于计算预算百分比的标称上下文（默认 200000） |
| `SKILL_DESC_BUDGET_PCT` | 描述预算，按每个技能的 frontmatter 计量；超出即升级为高风险 |
| `BUDGET_RATIO` | 生成的记忆技能预算；`doctor` 会报告该比例，以及该预算到底能否达到 |
| `AUTO_MERGE_ROLLBACK_DAYS` | `nebis audit` 的陈旧判定窗口（默认 7）；覆盖已合并提案**以及**没有任何提案负责的记忆主张（含已提升的）。早于 `USAGE_RETENTION_DAYS` 的条目不会因为缺少使用记录而被判为陈旧——证据已被 `gc` 清理 |
| `AUTO_MERGE_MEMORY_ADD` | 默认 `false`。为 `true` 时，`reflect --done` 可以采纳一条待处理的记忆 `add`，条件是 `confidence: high`、低风险、无升级，且每个被引用的会话都已被观测到；该合并记为一次强制的 `auto-merge`。除此之外没有任何东西会自动合并 |
| `DAILY_BATCH` / `WEEKLY_REPLAY` | `nebis schedule` 打印的时间；`--emit` 还会把它转成 crontab 行或 launchd plist（没有守护进程，内核从不安装该单元） |
| `QUEUE_RETENTION_DAYS` | `nebis gc` 的队列窗口（默认 90） |
| `VERSION_RETENTION` | 每个技能保留的版本数（默认 50） |
| `REPLAY_RETENTION_DAYS` | 回放运行窗口（默认 90） |
| `BATCH_RETENTION_DAYS` | 已关闭批次的窗口 |
| `REPORT_RETENTION_DAYS` | `reports/` 窗口；内核不写报告，但会清理工具放在那里的文件 |
| `USAGE_RETENTION_DAYS` | `nebis usage` 日志窗口（默认 180） |

`nebis schedule` 会打印 `DAILY_BATCH` / `WEEKLY_REPLAY` 计划——其中包括每周的 `nebis audit --rollback` 时段——而 `schedule --emit cron`（或 `--emit launchd --job <reflect|replay|audit>`）会把该单元打印到 stdout。内核没有守护进程，不会触发该计划，也从不写入该单元。`doctor` 会同时报告描述预算与生成的记忆技能预算。

## 风险与闸门

| 变更 | 风险 | 处理方式 |
|---|---|---|
| 新增一条记忆条目 | 低 | 无需 `--force` 即被接受；`proposal rollback` 会标记那条已合并的条目 |
| 新增一个技能 | 低 | 需要一次测量了该 body 并通过闸门的回放运行（`exit` 卡片看 pass 计数，`number` 卡片看 2 SE） |
| 修改记忆或技能 | 高 | 人工复核后加 `--force` |
| 目标现已存在的 `add` | 高 | 在 `propose` 时改写为 `amend` |
| `baseHash` 已不再匹配的 amend | 禁止 | 拒绝；针对当前 body 重新提案 |
| 缺少 `memoryId` 或匹配 `baseHash` 的记忆修改/退役 | 禁止 | 拒绝；回滚会恢复先前的条目 |
| 退役任何内容 | 高 | 人工复核后加 `--force` |
| 重新添加一条已被退役或已回滚的主张 | 高 | `revives-<status>-claim`；下一轮反思无法撤销退役 |
| 添加一条已逐字合并的主张 | 高 | `duplicate-claim`；生成的技能会把它列两次 |
| 任何预设变更 | 高 | `propose` 会拒绝（内核从不应用预设，而一个永远无法合并的待处理条目会占住一个槽位）；手写的预设会在 `accept` 时被移入 `rejected`，且不需要 `--force` |
| 风险规则、阈值或预算 | 禁止 | `rule-tampering`；在 `propose` 时拒绝 |
| 以 `--force` 越过某条规则 | 高 | 允许，且合并记录会保留 `forced: true`，以及它实际越过的确切 `risk:`/`gate:` 理由。它永远不会越过哈希围栏或 rule-tampering |

技能 body 受哈希围栏保护。`propose` 记录当前的 `baseHash`；`accept` 会拒绝针对已有技能的 `add`，以及基准已变动的 `amend`，因此人工编辑不会被悄悄覆盖。`proposal rollback <id>` 恢复先前的 body，`versions <skill> --restore <hash>` 可恢复任一已存储的版本。

记忆的修改与退役属于高风险，必须指明 `memoryId`；内核会记录记忆的 `baseHash`，并拒绝陈旧的哈希。回滚会恢复被取代或已退役的条目，并把替代条目标记为 `rolled_back`；请重新运行 `nebis export --write` 以刷新 `nebis-memory`。

### 失败时的 `--json`

加上 `--json` 时，失败也会在 **stdout** 上产生一份文档，而不只是 stderr 上的一行——一个要求了机器可读输出的脚本，不应该为了弄清哪里出错而去解析散文：

    $ nebis usage skill nope --json   # exit 2
    {"error": "no skill nope", "code": 2}

给人看的那一行仍留在 stderr 上，退出码不变，因此只读 stderr 或只读状态的程序不受影响。不带 `--json` 时，stdout 保持为空。每一次拒绝（`die`）和两条崩溃路径（`reportCrash`，包括 `NEBIS_DEBUG=1`）都经由同一个写出器，所以无论哪里失败，形状都一致；成功负载永远不会多出一个 `error` 键。

成功时的形状是 `packages/cli/test/json-contract.mjs` 里写定的契约：每个命令都会列出它总会输出的键（`required`）以及它可能输出的每一个键（`allowed`）。冒烟测试套件对每个命令各跑一个探针，针对一个每样东西都各放一份的存储库，并在键被移除时失败，*也*在出现未记录的新键时失败——增加一个字段意味着要修改契约，而这正是追问它是否该进入公开形状的时刻。重命名一个键，就是下游脚本在无人察觉时坏掉的方式；这个测试就是察觉的那一个。

## 命令

```
init                    create the store for a scope (default: project)
hook --tool <id>        translate a native tool hook payload from stdin and queue it
record                  read a normalized record on stdin, queue it, decide trigger
reflect                 show the durable reflection batch (creates one if due)
reflect --done          close the open batch as consumed
reflect --cancel        discard the open batch
replay                  list replay tasks and recorded runs
replay run <task>       execute baseline and candidate, record a run
replay show <run>       show a recorded run
status                  resolved scopes, config, counter, reflection batch
doctor                  per-adapter activation state and defects
adapters                capability tiers and package versions
adapters --apply        plan hook wiring (dry run); --write to apply
adapters --uninstall    remove the hook entries again
export                  plan skill and memory export (dry run)
export --write          symlink skills and generate nebis-memory
export --uninstall      remove the exported symlinks again
promote --projects <a,b>  promote claims seen in >=2 project stores to user scope
gc                      plan history retention (dry run)
gc --write              remove old queue/versions/replay/batches/reports
usage [kind] <name>     record that a skill/memory/proposal was read
audit                   report merged items past the T+7 window without usage, and every forced merge
audit --rollback        roll back stale merged items explicitly
schedule                print the external daily/weekly/audit scheduler plan
schedule --emit cron    print a crontab block to stdout (--emit launchd --job <id> for a plist)
propose --file <json>   submit a proposal (evidence required)
proposal list           pending, merged, rejected and rolled-back proposals
proposal show <id>      full proposal for review
proposal accept|reject|rollback
skills                  list skills across scopes
versions <skill>        list stored versions
versions <skill> --restore <hash>  restore a stored version
```

`nebis --help` 列出所有标志。

退出码：`0` 成功，`1` 运行时失败，`2` 调用错误，`3` 被某条规则拒绝，`4` 提案重复或已定案，`5` 某个目标被拒绝而其他目标已写入。`4` 也覆盖对已拒绝或已回滚提案的操作——消息会指明是哪一种——而一个在任何桶里都不存在的 id 属于调用错误（`2`）。仍留在 `merged/` 里的提案*不算*已定案：那是它在回滚之前的正常状态，所以一次失败的回滚会报告它真实的原因（`version e070fe678212 not found`）并以 `3` 退出。误用——未知的 `--tool`、无效的 `--scope`、缺少 id 或 `--file`、stdin 不是 JSON、`--tool` 与 `--all` 同时给出、同一个取值标志给出两次（`--tool a --tool b`）——以 `2` 退出，只输出一行且不给栈提示，这样脚本就能区分一个自己可以修正的调用与一个它无法修正的失败。`export` 与 `adapters --apply` 在任一目标被拒绝时以 `5` 退出，这样链式命令不会照常运行，仿佛每个目标都已写入。

## 提升

`nebis promote --projects <rootA>,<rootB> --write` 会把在至少两个项目存储库中出现的完全一致的主张提升到用户存储库。默认是试运行；内核用 `shouldPromote()` 统计去重后的项目根，而不询问模型。已经存在于用户作用域的主张会被跳过。

归档到项目存储库的记录会标上该项目的标签，而不是负载所声称该轮次运行的位置。两者可能不一致（钩子接线时用了不同的工作目录），而一个位于 `repo` 存储库内却声称 `project: other` 的队列文件自相矛盾。`cwd` 仍记录真实位置，而在**用户**存储库中，负载里的项目会作为来源证明保留下来，因为该存储库聚合了所有仓库。

项目根在计数前会先规范化，因此用两种写法（`/tmp/x` 与 `/private/tmp/x`，或一条 `..` 路径）到达的同一个存储库仍是一个项目——“在两个项目中出现”的规则无法由单个存储库满足。

人类回滚（或退役）过的主张会保持该状态：`promote` 会跳过它并报告 `already-rolled_back-in-user-scope`。若非如此，下一次 promote 运行就会把 `audit --rollback` 刚刚移除的东西原样复活。`--force` 则是有意重新提升。
