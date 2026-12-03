## 保留

`nebis gc` 默认执行试运行；`--write` 会删除早于 `QUEUE_RETENTION_DAYS` 的队列文件，为每个技能保留最新的 `VERSION_RETENTION` 个版本文件，清理旧的回放运行、已关闭的批次与报告，并重写 `usage.jsonl` 以丢弃早于 `USAGE_RETENTION_DAYS` 的记录。技能、记忆与处于打开状态的 `batch.json` 永远不会被 gc 删除。当某个已合并或待处理的提案把某个版本文件记为 `beforeHash`，或某条账本条目把它记为 `before` 时，该版本文件也会被保留：保留策略绝不能悄悄把一次可回滚的合并变成不可回滚的合并。`afterHash` 不固定任何东西——它描述的是当前生效的正文，因此不需要保留副本——而由于账本为每次写入都记录了 `after`，若把这些也固定下来，`VERSION_RETENTION` 就会变成一个只要存储库有过任何历史就永远无法清理的旋钮。

`ledger.jsonl` 本身没有保留策略：它是审计线索，也是 `gc` 用来查找遗留回滚目标的依据。它始终保持只追加。
回放运行同理，但有一个限制：被**待处理或已合并**提案引用的运行会被保留，因为删除它会使一项生效改动背后的证据变成没人能读的文件。已拒绝与已回滚的提案不固定任何东西——这两类从不被清理，所以若固定它们的运行，就意味着只要存储库有过历史，就再没有运行会过期。

`init` 只创建内核会写入的目录。`reports/` 不在其列：内核里没有任何东西会产出报告，因此只有当某个工具或人往那里放了东西，该目录才会出现——而一旦出现，`gc` 就按 `REPORT_RETENTION_DAYS` 清理它。

该时间窗口覆盖的是**直接位于 `reports/` 内的文件**。以 bundle 形式写在子目录里的报告不会被清理，因为 `gc` 只删除文件，不会删掉某个工具管理的目录树；`gc` 会点名这些目录，而不是把整个目录都算作受管（`1 directory in reports/ is not pruned`）。

## 审计线索

`ledger.jsonl` 只追加，并记录每一次改变存储库的写入：`skill:write`（带 `reason`，例如 `proposal:<id>`、`memory-export`、`restore:<hash>`）、`proposal:<bucket>`、`memory:amend` / `memory:retire` / `memory:promote`、`batch:pruned` 与 `hook:dropped`。提升过去是唯一不留下任何东西的写入路径，因此"这是何时学到的、来自哪些仓库"只能从文件的 mtime 还原；现在它会带上主张、条目 id 与贡献来源的根目录。

`status` 的 `lastRecorded` 与 `doctor` 中按适配器给出的 `lastSeen` 是同一个量——保留队列中最新的 `ts`——只是分别按整个存储库和按适配器计算。

## 循环本身的可观测性

`doctor` 为存储库与适配器回答"是否出了问题"；现在它也为循环回答这个问题。一个无法拿到自己轮次的 `hook`——锁被占用、存储库只读、接线的命令有拼写错误——会在宿主的流上静默跳过，这是对的，但过去它也不会在存储库里留下任何东西：三个被丢弃的轮次与一把卡死的锁，和一个空闲的仓库无法区分。

每次跳过都以 `hook:dropped` 追加到 `ledger.jsonl`（一行短记录，写入时不持锁，因为跳过的常见原因正是锁不可用），而 `doctor` 会报告最近七天：

    WARNING — 4 turn(s) were dropped in the last 7 days (not recorded):
      ingest-failed  3
      unknown-tool   1

`empty-payload` 被排除在外：宿主触发钩子却没有事件，等于没有交给内核一个可以丢失的轮次。

`status` 给出了计数器无法给出的区分：`lastRecorded`，加上一个 `drops.current` 标志，当最新的丢弃晚于最新记录的轮次时该标志为真。计数器停在零时，什么都没发生与一切都在被丢弃看起来完全一样，所以：

    DROPPED: the newest drop (…) is later than the newest recorded turn — the loop
             is losing turns now
    drops: 2 in the last 7 days, the newest (…) — recorded turns after that, so the
           loop recovered

这些丢弃记录行存放在 `ledger.jsonl` 里，而该文件没有保留策略：20 000 行是 2.6 MB，`status` 仍为 0.02 s、`doctor` 仍为 0.05 s，因此其增长受与账本其余部分相同的假设约束（审计线索值它占的字节）。

## 并发

每条读—改—写路径都会获取按存储库划分的锁（`.nebis/.lock`），因此并发写入者永远不会看到只应用了一半的改动。锁*不*保证的是两个都成功的操作之间的顺序：`export --write` 与 `proposal accept` 交错执行时，生成的 `nebis-memory` 只是 `export` 持锁那一刻的快照。该快照可能比存储库更旧——重新运行 `export` 会使其收敛，而技能自身的描述带有它构建时依据的条目数，因此这种差异是可见的，而不是隐含的。

无法同时获胜的竞争会产生拒绝，而不是部分写入：`gc` 在 `versions --restore` 需要某个版本时清理掉它，会让恢复失败并报 `no version <hash> for <name>`，而不是写出一个被截断的技能。

锁的等待是一个截止时间，而不是一个定时器（见可靠性说明）：每次等待之前都会检查预算，而 `hook` 传入零预算，因此它只尝试一次就跳过，而不是等待——钩子里 700 ms 的等待就是宿主轮次中的 700 ms，而一次睡过头的 `Atomics.wait` 把它变成了 47 秒。

## 文件损坏时会发生什么

损坏并不是一套策略。一个被撕裂的文件该怎么办，取决于它是什么文件：历史可以跳过并点名，派生状态可以重建，产物必须被拒绝而不是写一半，而一处配置拼写错误绝不能把 CLI 弄挂。

| 文件 | 撕裂的行或无效 JSON |
|---|---|
| `queue/*.jsonl` | 跳过并点名；`record` 仍会入队（`its rows are not counted here`） |
| `memory.jsonl` | 报告类命令保留能解析的部分并点名该文件；`export --write` 会**拒绝**（`3`），而不是生成一个有洞的技能 |
| `ledger.jsonl` | 只追加，因此追加仍然可用；`gc` 会**停止清理**版本与运行，因为账本是回滚目标的兜底来源 |
| `counter.json` | `record` 从 0 重新开始，修复该文件并说明这一点；`status`/`reflect` 拒绝，因为把它读成零会跳过一次反思 |
| `batch.json` | `record` 将其视为"没有打开的批次"并说明这一点；下次打开批次时该文件会被修复 |
| `usage.jsonl` | 可读的行会被使用，该文件会被点名，而 `audit` 不会报告任何陈旧项——"未被使用"无法证明 |
| `proposals/*.json` | 跳过，并在 `proposal list`/`show`/`doctor`/`audit` 中点名；`gc` 停止清理 |
| `replay/{tasks,runs}/*.json` | 跳过并点名；可读的那些仍会被列出并运行 |
| `config.json` | 跳过，所有阈值取默认值，并由 `status`、`doctor` 与 `record` 报告 |
| `SKILL.md` | 不会损坏，但正文超过 256 KiB 或不是有效 UTF-8 时，`export` 会拒绝并由 `doctor` 报告 |

未解决的 `git merge` 与写入撕裂是两种不同的故障：文件并不短，它装着两个版本以及两者之间的标记。内核会照实点名——`a git merge conflict is left in this file (<<<<<<< at line N)`——而不是报告 `Unexpected token '<'`，并且 `doctor` 会把每个冲突文件只列一次（`defects.mergeConflicts`），这样同一次合并就不会再被算作"不可读的记忆"或"不可用的技能"。有冲突的技能**不会被导出**：正文可以解码，其第一个 frontmatter 块甚至能解析，所以过去链接照样会被创建，智能体把两边都当成规则读了。技能正文里一个围栏形式的冲突示例是合法的，不计入——只统计 ``` 围栏之外的标记。

`doctor` 还会把项目 `.nebis/.gitignore` 缺少某个机器本地条目（`defects.ignoreDrift`）报告为一条提示，而不是故障：在新条目加入之前创建的存储库会保留它原来的文件，于是下一次 `git add -A` 可能把计数器或队列提交上去。`nebis init` 会补上缺失的内容。

这种区分背后的规则是：当丢失某个文件不会让内核声称不实之事时，该文件才可以被跳过。跳过一行队列记录只是丢失一次观测；跳过一处配置拼写错误，除了一点意外之外什么也不丢失。把撕裂的 `memory.jsonl` 当作空、或把撕裂的计数器当作零，会让内核报告一个它无法核实的状态——这就是那两者选择拒绝的原因。

## 在真实宿主机上验证

这个内核的一些行为无法通过测试套件证明，因为它们依赖另一个程序的运行时。下面把它们连同确切步骤一起列出，好让后来的人不必重新发现哪些检查过、哪些没检查过。

### Codex：钩子必须被信任一次

Codex 会解析我们写入的钩子，但拒绝运行不受信任的非受管命令，而信任绑定在命令的哈希上——所以改动 `--command` 后需要重新信任。在装有 Codex 的机器上：

```bash
nebis adapters --apply --write --tool codex    # prints a reminder to open /hooks
codex                                          # then: /hooks -> trust the SessionEnd entry
codex exec 'say hello'                         # a real turn, so the hook can fire
nebis status --json | grep reflectionDue       # a record arrived if the counter moved
```

信任无法从命令行授予；它是 Codex 里的一个图形界面操作。

在开发机上，用户作用域的条目是以绝对路径的 `--command` 写入的（`~/.codex/hooks.json`，timeout 3）。它仍然不受信任，因此最后一步——一次真实的 `codex exec` 轮次经由它完成记录——尚未发生；该文件证明的是接线已就位，而不是钩子会触发。

<a name="windows-written-never-executed"></a>

### Windows：写过，从未执行过

shell（用 `cmd.exe /d /s /c` 而不是 `/bin/sh`）、目录链接（用 `junction` 而不是需要提权的符号链接）、原子写入（重试 `rename`）、钩子命令的引号处理（`CommandLineToArgvW`）、重定向检测（用 `isLink` 而不是 `isSymbolicLink`）以及路径处理，都有 Windows 分支。它们没有一个在 Windows 上运行过——开发机是 macOS。在一台 Windows 机器上：

```bash
npm test                                       # the smoke suite exercises all of the above
nebis init && nebis adapters --apply --tool claude-code --write
nebis export --write --tool agents             # a junction should appear, not an error
```

要留意的三种失败是：以 `EPERM` 失败的 junction、`cmd.exe` 提示符无法运行的钩子命令，以及丢失目标的 `rename`；前两种由只被读过、从未运行过的代码路径处理。

### Cursor：没有可对比的对象

这里没有安装 Cursor，因此它的钩子模式（`version: 1` 加上扁平的 `hooks.sessionEnd[{command}]`）只是文档性质的；`adapters --apply --tool cursor` 是试运行，会打印它将编辑的配置路径，这是在装有该工具的机器上确认路径正确的最快方式。它在层级表中的那一行会一直标注为 `(schema documented, not run here)`，直到有人真正运行它；没运行就改掉这个标签，是唯一要避免的事。

### DeepSeek Harness：一次真实轮次修正了适配器

DeepSeek Harness 没有钩子文件——唯一的接入面是 Cordis 插件，`adapters --apply --tool deepseek-harness` 会说明这一点。该插件现已在一个真实安装上运行过（DSH 0.2.2-rc.5），而这次运行两次改变了适配器：

- **随包提供的补丁行无法解析。** `cordis.patch.yml` 插入了一行名为 `nebis-dsh` 的条目；profile bundle 会把行名解析为包标识符，因此 `install_bundle` 需要 `@nebis/dsh`——即该包自己的名字。已在包内修复。
- **`agent/turn-stopping` 不足以概括一个轮次。** 在 DSH 0.2.2-rc.5 上，它被派发时携带的是 `{ turn: <number>, signal }`：没有会话 id，也没有事件列表。最初的适配器以为那里是一个 turn 对象，所以第一条真实记录是 `session: "unknown"`，且没有任何信号。适配器现在监听 `session/event`——`session.header.id` 即会话，工具失败是 `tool/result` 上的 `data.error`，而 `turn/end` 结束该轮次——并在每次 `turn/end` 时记录一次，同时把 `cwd` 固定为 `$HOME`，好让记录落到用户存储库。

这里一次真实轮次产出了什么：一条来自真实 DSH 会话、位于 `~/.nebis` 的 `deepseek-harness` 记录，因此插件这条路径已端到端跑通。仍未验证的是修复后适配器上记录的*内容*：替换插件模块需要重启应用，而本次会话做不到这一点。假内核测试（`packages/cli/test/plugins.mjs`）现在喂入的是实测的事件形状，而不是编造的形状。
