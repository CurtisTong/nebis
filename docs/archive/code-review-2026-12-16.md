# 代码评审 · 2026-12-16：整仓通读

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> 评审对象：整仓，评审时的 `HEAD` = `08546b3`（v0.5.1）。
> 不绑定 diff 基线，按子系统通读。
>
> **行号基线**：报告发出后上游落到 `70ced39`（v0.6.0，receipt-linked delivery reviews），
> 本地改动已在其之上快进并复原，全量测试仍全绿。行号因此有小幅漂移，文中已按 0.6.0
> 重新核对；两处高与全部中/低问题在该版本上**逐条复验仍可复现**。
>
> 方法：按子系统逐项通读（状态机与存储、提案与回放、宿主接入、DSH/opencode 插件、
> CLI 命令层与汇总分发、测试与文档），再逐条核对源码并复现路径。**每条发现都落到
> `path:line`**，并标注是「已验证」（本机复现）还是「代码路径确认，未端到端复现」。
> 判据是仓库成文规范：`AGENTS.md`、根与各包的双语 README、`docs/`。
>
> 结论：**2 处高已修、10 处中、8 处低**。两处高都不是「写错一行」：一处是**写盘与状态转移的
> 先后顺序**，让「生效了但记为拒绝」可以静默发生；一处是**门禁的条件把「无法核实」当成了
> 「无需核实」**，让风险取决于无关数据。两处都已在 `main` 上修复，并各自有回归测试钉住。
>
> **复核更正**：证据门禁并非「条件写反了、伪造证据没有人工复核就合入」。该行为是有意的，
> 由一条带理由的测试钉住，且自动合入路径另有一道独立的「会话已观测」前置条件。最终结论是
> 「能核实就核实，不能核实就明说无法核实」，见 H1。
>
> 基线：`npm test` 全绿（smoke + 全套）。下面每一条都能在绿灯下复现。
>
> 验证结果：`npm run smoke` 358 项通过（新增 1 项），`npm test` 全绿。

## 一、高

### H2 `accept` 先写正文后移提案：部分应用之后被记成 rejected —— **已修**

`packages/cli/src/proposal.mjs:413`（写正文）→ `:475`（`moveProposal`）

顺序是「先 `writeSkill`，再 `moveProposal`」。中间任何失败（`merged/` 只读、磁盘满、进程被杀），
正文已经写进存储库，提案还留在 `pending/`。而重试会撞上 `add-over-existing`，把提案**移进
`rejected/`**。

复现（把 `merged/` 设成 555，`--force` 只用于越过回放门）：

```
第一次 accept --force  → exit 1，skills/atomic-demo2 已写入，提案仍在 pending/
恢复权限后重试         → exit 3，p-…-004 rejected: add-over-existing
最终状态：skills/atomic-demo2 生效，proposals/rejected/p-20261216-004.json
```

结果是：**一个正在生效的技能改动，对应的提案被记为「已拒绝」。** `proposal rollback` 只接受
`merged` 的提案，所以这条改动无法回滚；`trace` 与 `audit` 也找不到它的来源。用户看到的退出码
是 1 和 3，两次都像「没做成」，而磁盘上已经做成了。

修法（三处，都落在同一个不变量上：**存储里的正文与提案所处的桶必须一致**）：

1. `skillFence` 认领「正文已经等于本题 patch」的情形为**本次申请被打断**，放行让 `accept` 收尾，
   而不是报 `add-over-existing` 并把一条已生效的改动记成拒绝。手改过的正文（不等于 patch）
   仍然被这道栅栏拒绝——原有用例未受影响。
   - **勘误（2026-12-16 复核）**：这条最初只写在 `add` 分支下。`amend` 被中断后正文同样等于
     patch，但 `baseHash` 不匹配，栅栏会立刻把提案结算到 `rejected/` —— 活改动记成拒绝的同一
     个缺陷，换个动作又出现一次。已按同一不变量补齐，并让 `amend` 的 `beforeHash` 取
     `proposal.baseHash`（被中断的 `writeSkill` 已把上一版存成版本快照），这样回滚还原的是
     被撤销的那一版，而不是把 v2 重写一遍。用例覆盖 `add` 与 `amend` 两条路径，撤掉修复时该
     用例转红（变异已验证）。
2. `accept` 在写正文前记下**当前正文**（`readSkill`），作为唯一不依赖版本快照落盘的还原点。
3. `moveProposal` 失败时调用新增的 `undoSkillWrite`：原本没有技能就删掉，原本有就写回，
   然后以 `2` 退出并说明提案仍在 `pending/`。若还原本身也失败，消息明确说「这里回不去」，
   不谎称已回滚。

`add` 的情形里 `beforeHash` 保持 `null`（而不是记录被写进去的正文哈希），所以这类提案回滚时
仍然是**删除技能**，与一次干净 apply 记录的语义一致；`amend` 的情形里 `beforeHash` 取
`proposal.baseHash`，回滚还原被撤销的那一版。

钉住方式：`smoke.mjs` 新增 `a partially applied accept is finished or undone, never left
applied and rejected`，覆盖两条路径（已写入 → 收尾为 merged；结算失败 → 还原并允许重试）。
修复前这两条都会红。

## 二、已修（原判为高，复核后按规则 A 修复）

### H1 队列为空时，证据门禁不提示「无法核实」—— **已修**

`packages/cli/src/risk.mjs:341`

```js
if (Array.isArray(usage.observedSessions) && usage.observedSessions.length > 0) {
```

「提案引用的会话是否真的被观察到」这条检查被套在一个前置条件里：**队列里没有任何观测会话时
整段跳过**。

复现（临时 `HOME`，空队列）：

```json
{ "scope": "memory", "action": "add", "target": "fake-claim",
  "evidence": [{ "session": "session-does-not-exist", "step": 0, "signal": "S2" }] }
```

```
空队列      → risk: low   escalate: []
同一提案、队列里加一行无关记录后 → risk: high  escalate: ['evidence-not-observed(session-does-not-exist)']
```

同一个伪造证据，在空库上是 `low`，在有一条**无关**记录的库上是 `high`——风险取决于无关数据，
这本身不自洽。

**复核更正。** 初稿说「条件写反了、伪造证据没有人工复核就合入」，两点都不准确：

- 这个行为是**有意的**，`packages/cli/test/smoke.mjs:5989` 明确断言它，注释写着「an empty queue
  cannot prove a session is fabricated」——空队列证明不了伪造，所以不指控。
- 自动合入路径 `packages/cli/src/cli.mjs:2029` 另有独立条件「每个被引用的会话都在保留的队列里
  被观测到」。所以缺口**不会**让伪造证据自动合入，只影响人工 `accept` 时拿到的提示。

剩下的真实缺口是：人工 `accept` 时内核不说「队列里根本没有观测，这条证据无法核实」，
而风险值又会因一条无关记录从 `low` 跳到 `high`。

修法（规则 A，用户选定）：**用另一个码升级，不改变指控的含义**。

- `evidence-unverifiable(<sessions>)`：队列里没有任何可对照的观测。它只陈述「无法核实」，
  不指控「伪造」，因此与上面那条测试的措辞和意图都不冲突。
- 新分类 `unverifiable`（tone `expected`）：不塞进 `evidence`，否则报告会把「证据对不上这次改动」
  印在一条没被认定有问题的提案上，并按缺陷配色。
- 登记入 `refusal.mjs` 的码表与匹配规则，`explain` 两种语言都能解释；`references/risk-rules.md`
  与根 README 双语同步。

**代价（用户已知悉）**：全新存储库上、或从没有项目队列的目录采纳 user 提案时，`accept` 现在需要
`--force`。这不是附带损伤，而是这条规则的全部意义所在——内核在那个位置无法作证，所以由人看。

钉住方式：`smoke.mjs` 里原有那条测试改为断言 `evidence-unverifiable` 且 `risk === 'high'`，
同时保留「不得报 `evidence-not-observed`」的断言（空队列不能证明伪造）。夹具层面新增
`observe(dir, session)` 帮助函数：凡是在空库上直接 `accept` 的用例，先给存储库一条真实观测，
让它们继续测原本要测的东西，而不是靠内核看不见证据。共 30 余处夹具按此更新。
**例外一处**：`test/correction-proposal.mjs` 的「从没有项目存储库的目录采纳 user 提案」，
那里 `--force` 正是本条规则要人确认的情形，测试注释写明了理由；除此之外没有用 `--force`
掩盖门禁。

## 三、中

| # | 位置 | 问题 | 触发 | 验证 |
|---|---|---|---|---|
| M1 | `cli.mjs:2598` 注释 vs `:2509` | 注释与 `cmdHook` 都声明 hook「must never exit non-zero」，但 `assertNoRepeatedFlags` 在分发之前跑，不计入豁免 | `nebis hook --tool codex --tool claude-code`（或 `--zzz`）→ **exit 2**。Claude Code 把 Stop hook 的 2 读作「阻止并继续会话」，正是注释说要避免的 | 已验证 |
| M2 | `store.mjs:644`、`:729` | 版本快照用裸 `fs.writeFileSync` 写（全仓其它写入都是 tmp+rename）；`restoreSkill` 只校验 frontmatter，**从不重算文件名里的哈希** | 把 `versions/demo/3eda6c4caf7a.md` 截断成 120 字节（原名 903）后 `versions demo --restore 3eda6c4caf7a` → 成功，活技能变成 120 字节，无任何提示 | 已验证 |
| M3 | `setup.mjs:38-44` vs `wire.mjs:340` | ZCode 的 `hooks.enabled: true` 安装时置位，`setup --uninstall` 不还原；`adapters --uninstall` 会还原。同一配置两条命令结果相反 | `{"theme":"dark"}` → setup --write → setup --uninstall --write → `{"theme":"dark","hooks":{"enabled":true,"events":{}}}` | 已验证 |
| M4 | `hook.mjs:527`、`record.mjs:196` | 无 `session_id` 时每次调用生成新的 `anon-` id，宿主重投**同一负载**被计成两个任务 | 同一负载投两次：无 id → `counter.n=2`；带 id → `n=1` | 已验证 |
| M5 | `analytics.mjs:47` | `--days` 非法值静默回退配置窗口，而 `report.mjs` 同一参数 `exit 2` | `analytics --days=abc --json` → 退出 0，`days: 180` | 已验证 |
| M6 | `panel.js:749` | 拒绝理由以 `-` 开头时以 `['--reason', said]` 传入，内核解析器拒绝，**stdout 为空**，面板只能显示解析错误，拒绝不落盘 | `proposal reject p-… --reason '-请简短'` → exit 2、无输出；`--reason='-请简短'` 正常 | 已验证 |
| M7 | `smoke.mjs:14457`、`:14638` | 名为「every package in the workspace shares one version」「every publishable package…」的两个检查硬编码 6 个包，漏 `@nebis/ledger`（第 7 个，已发布、`provenance: true`）；`release.yml:80` 检查全部 7 个 | 只让 `ledger` 版本或发布元数据漂移，`npm test` 仍绿 | 已验证 |
| M8 | `README.md:1137`、`README.zh-CN.md:879` | 两份根 README 都写 `nebis-ledger render --html`，该 flag 不存在。正确用法是 `--out`（`packages/ledger/README.md:16`） | 照抄 → `unknown option --html`，exit 2 | 已验证 |
| M9 | `wire.mjs:804` | `applyPlan` 用 `fs.writeFileSync(plan.file, plan.after)` 原地写宿主配置，是全仓唯一不走 tmp+rename 的状态写入 | 写入瞬间 kill -9 / 磁盘满 → 宿主 `settings.json` 被截成非法 JSON。备份可救、`doctor` 会以 3 报错，但宿主此刻拿到坏配置 | 代码路径确认，未崩溃测试 |
| M10 | `boundaries.mjs:56` vs `:136` | 末行无换行时 `readTaskLog` 抛 `Incomplete task log.`，调用方 `catch { return null }` 吞掉；而 `util.mjs:288` 对同一现象是**容忍**（丢弃未终止的末行） | 日志尾部被写入半行后，该会话的边界不再更新，无任何告警 | 代码路径确认 |

## 四、低

1. `packages/registry/src/cli.mjs:79` —— `--from` 重复时静默取最后一个，而同文件 `:76` 对
   `--review/--expect/--consumer` 明确报 `duplicate flag`。`publish.mjs:60-72` 会把不在计划里的
   技能目录**删除**，所以「两个 store 看到一个、单 store 只看到一个」的重复参数会触发删团队技能。
   代码路径确认，未端到端复现。
2. `packages/ledger/src/cli.mjs:81` 起的手写解析不支持 `--flag=value`：`check --days=90` → exit 2，
   而内核 `cli.mjs:2487` 注释写明两种写法都接受。
3. `packages/ledger/src/cli.mjs`（`--out` 缺值）—— `merge --from X --out`（无值）→ **exit 0**，
   账本 JSON 打到 stdout，被当作「不写文件」。用户以为写了。
4. `packages/cli/src/cli.mjs:2485` `assertNoRepeatedFlags` 不识别 `--` 终止符：
   `recall --preview -- --days 30 --days 60` → 「given twice」，而 `-- <text…>` 是
   `packages/cli/README.md:389` 的文档用法。
5. `cli.mjs` 未知位置参数静默忽略：`report ghost` → exit 0 并出报告（未知 `--flag` 会正确报错）。
6. `packages/cli/src/validate.mjs:234` —— `MAX_PATCH_BYTES` 只在 `scope === 'skill'` 时生效，
   `memory` 提案的 `patch.after` 无长度上限。
7. `packages/dsh/shortcuts.js:31` `validText` 拒绝前导 `-`，但回 `Invalid proposal id or rollback
   reason`：合法 id + 以 `-` 开头的理由被判成「id 非法」。
8. `packages/dsh/nebis-adapter.json:20`（及 `docs/DETAIL.md:134-136`）称 shortcut 路由只接受 12 个
   op，`panel.js:826-878` 实际接受 19 个；`test/panel.mjs` 无多出的 7 个 op 的用例。
9. `packages/cli/src/setup.mjs:106-111` —— 安装成功后 `--json` 仍带安装前算出的
   `missingEvents`，同时 `status:"installed"`、`verified:true`、`applied:true`。
10. `packages/nebis/bin/nebis.mjs` 缺 `packages/cli/bin/nebis.mjs:9-15` 的 EPIPE 守卫：
    输出被 `head` 截断时以未捕获 EPIPE 崩溃（未实测，代码差异确定）。
11. `README.md:1327` 损坏文件表写 `proposals/*.json`，实际是 `proposals/{pending,merged,rejected,rolled_back}/*.json`。
12. `packages/cli/test/smoke.mjs:9629` —— `HOME_ORIGINAL` 全仓无赋值、恒为 `null`，
    `void realHome` 之后复查的是沙箱内文件，该段注释所声称的「真实 HOME 未被写入」检查**永不会红**。

## 五、保留意见

- `packages/cli/src/util.mjs:212` 的锁过期判定是 `age > staleMs && !(ownerKnown && ownerAlive)`。
  持有者被 SIGKILL 后锁文件留下；若该 pid 恰被一个长期进程复用，`kill(0)` 成功，这把锁
  **永不过期**。注释解释了为何不按年龄抢锁（避免抢走正在慢写的合法持有者），是明确权衡；
  但「pid 复用」这一侧没有出口。属判断题，未实测。
- `setup.mjs:38-44` 拒绝符号链接配置（用 stow/chezmoi 的用户装不上），`adapters --apply`
  却写穿链接目标。两条入口对同一件事策略相反。判断题：策略应有一处，或两处显式对齐。
- `publish retry` 把 `needs-review` 报成 1，而单条 `publish --write` 报 3（`publish.mjs:1456` vs
  `:1380`），与 `docs/archive/consumption-and-pull.zh-CN.md` §2.2 不符。

## 六、复核过、没有问题的部分

写下来是为了让下一轮评审不必重做：

- **路径穿越**：`skillDir`/`readReplayTask`/`readReplayRun`/`moveProposal` 等所有从用户输入拼
  文件名的入口都有 `assertSkillName`/`assertReplayTaskId`/`assertProposalId` 守卫。
- **进程执行**：`replay` 与 `proposal` 都用 `spawnSync(file, args)`，无 shell 字符串拼接，
  无命令注入面。回放执行任务卡命令是产品语义，`AGENTS.md:27` 已把它写成操作者义务。
- **原子写**：`writeJson` 已委托 `writeJsonAtomic`；`renameIntoPlace` 的 Windows 重试、
  `readJsonl` 的末行容错、锁的 exit 钩子都实现正确。H2/M2 是顺序与校验问题，不是原子写缺失。
- **HTML 注入**：`packages/dsh/` 下 `innerHTML`/`insertAdjacentHTML` 命中 0 次，`client.js`
  全部走 `h()`；三份 HTML 报表各自有完整转义函数（含 `"` 与 `'`）。
- **双语**：根 README 两语各 81 个标题、层级序列与 40 个锚点一一对应；`locale/en.json` 与
  `zh.json` 各 563 键完全对齐，无单边键。
- **离线边界**：`gbrain` 只在 `publish`/`pull`/`provider doctor` 显式命令下执行包装程序；
  未发现隐藏网络调用、模型调用、凭据读取或后台常驻进程。
- **测试卫生**：63 个 cli 测试全部在 `npm test` 入口内，无孤儿测试；抽查 2120 条断言，无
  `assert.ok(true)` 类恒真断言（M7 与第 12 条是覆盖面缺口，不是恒真）。
- `skills/nebis` 确为指向 `packages/skill/skills/nebis` 的符号链接，SKILL.md 的 YAML 头可解析。

## 七、未覆盖

- 真实宿主验证：M1、M3、M6 的宿主侧后果（Claude Code 的 Stop hook 语义、ZCode 设置页状态、
  DSH 面板的实际渲染）只做到内核退出码与配置文件层面，没有在真实宿主里跑一轮。
- 崩溃测试：M9（宿主配置原地写）、H2 的 kill -9 变体只做了权限失败注入。H2 的修法覆盖了
  「结算失败」与「重试收尾」，`add` 与 `amend` 都由 `skillFence` 的收尾逻辑恢复，但**没有**
  引入日志：恢复依赖下一次 `accept` 被重跑，而不是进程自己在启动时收敛。
- **H2 的 memory 分支未修**：`appendMemory` → `moveProposal` 是同一段顺序，`memory/add` 在
  结算失败后重试仍可能写入重复条目。撤销一次 append 需要改写 `memory.jsonl` 或走
  `retireMemory`，语义比技能重，留待单独决定。
- 发布流程：未执行 `npm pack` / 仓库外安装验证，`.github/workflows/release.yml` 只做了静态对照。
