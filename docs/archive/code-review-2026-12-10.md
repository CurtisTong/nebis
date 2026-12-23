# 代码审查：M1 + M2 未提交改动（report / trace / explain / refusal / gc stats / DSH 面板）

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> 审查范围：工作区里 M1（漏斗报告、因果链、拒绝词表、gc 每日计数、`explain`）与 M2（DSH 只读实时面板：Host 三条路由 + 浏览器半身）的全部改动，共 19 个修改文件 + 12 个新文件。
>
> 验证方式：对每项发现分别在沙箱 `HOME` 与临时存储库中复现（未触碰真实 `~/.nebis`、未重启 DSH），修复后逐条回归，再跑全套件；**每一条被采纳的结论都在本机复现过**。
>
> 结论：**高 4、中 12、低 9、信息 2，其中 29 条已修复、2 条记录为「有意不修」**。核心数据通路（`summarizeQueue` 单一来源、拒绝词表派生、预定值 vs `accept` 的一致性、面板的只读与 ref 围栏）经审查确认正确；被修掉的问题集中在三类：**「预测与命令不一致」**、**「读不到被当成 0 / 当成通过」**、**「面板的静默冻结与无界起进程」**。

---

## 一、结论汇总

| # | 级别 | 位置 | 问题 | 状态 |
|---|---|---|---|---|
| **A1** | **高** | `report.mjs` 闸门预检 | `classify` 在 `hydrateReplay` 之前跑，而 `classify` 读 `replay.verdict`：明明有运行的提案被判成 `replay-run-missing` | **已修复** |
| **A2** | **高** | `report.mjs` warnings | `warnings.push(...warnOf(err))` 把字符串展开成字符，一个坏提案让整条告警通道变成 44 个单字 | **已修复** |
| **A3** | **高** | `report.mjs` 批次统计 | 读不了的批次被静默跳过：反思阶段读作 0 批次，且文字把原因说成「被清理了」——文件明明还在 | **已修复** |
| **A4** | **高** | `explain.mjs` 提案模式 | 用 trace 摘要**重建**提案对象，`replay`/`baseHash`/`patch` 全丢；与 A1 叠加后 `explain` 与 `accept` 说法相反 | **已修复** |
| B1 | 中 | `report.mjs` 目标围栏 | 预览完全不检查「正文被人改过/名字被占/目标被删」，会给出 `would pass` 而 `accept` 立刻拒绝 | **已修复**（抽 `skillFence` 单一实现） |
| B2 | 中 | `report.mjs` / `explain.mjs` | 评估抛异常的待处理提案记成 `veto: null` → 计入 `wouldPass`，方向正好错 | **已修复**（第三态 `not-evaluated`） |
| B3 | 中 | `explain.mjs` | 同一处异常在 `explain` 里直接崩（exit 1 + 栈提示） | **已修复** |
| B4 | 中 | `report.mjs` `decidedWhen` | 回滚被记在合并日期：本周回滚、四月前合并的技能在任何短窗口里都消失 | **已修复**（按桶取时间戳） |
| B5 | 中 | `refusal.mjs` | 旧版 `proposal reject` 写的 `reason: 'manual'` 派生为 `unknown`，`byCategory`/`byCode` 互相矛盾 | **已修复** |
| B6 | 中 | `refusal.mjs` MALFORMED | `assertProposalShape` 的 6 类消息（无证据、`evidence[N]`、非法技能名、生成技能…）全落进 `unknown` | **已修复**（新增 7 条规则） |
| B7 | 中 | `report.mjs` pending | 唯一不做窗口化的阶段，漏斗四个数加不起来，`oldestDays` 可以大于 `days` | **已修复**（`outsideWindow`） |
| B8 | 中 | `report.mjs` consumption | `skills.read` 用全量使用记录，同屏的 `reads` 用窗口 → 1 天窗口说读过了、同时说读了 0 次 | **已修复**（改窗口化） |
| B9 | 中 | `report.mjs` / `explain.mjs` | `--days 7d` 静默退回默认 90 天，屏幕上没有任何提示 | **已修复**（非正整数 exit 2） |
| B10 | 中 | `trace.mjs` 提案分支 | 文本视图不打印 warnings，碎片账本只在 `--json` 里可见 | **已修复** |
| B11 | 中 | `analytics.mjs` | 自带一份可学判定且 `signals` 非数组即崩；`report` 把同一行叫 `malformed` | **已修复**（共用 `isLearnable`） |
| B12 | 中 | `client.js` 拒绝渲染 | `byCode` 没有 `tone`，面板渲染出字面量 `tone.undefined` | **已修复**（tone 随计数走） |
| C1 | 中 | `panel.js` 节流 | 节流后的回答声称自己是**新**修订号，客户端于是记下「我最新」并再也不问 | **已修复** |
| C2 | 中 | `panel.js` / `index.js` | `scope: 'project'` 时 watcher 盯一个库、内核在 `$HOME` 读另一个（内核拒绝） | **已修复**（cwd 由 root 推出） |
| C3 | 中 | `panel.js` | 起进程无界：无缓存时失败的报告每次请求都起一个；`trace` 完全不设上限 | **已修复**（无条件间隔 + 2 并发上限） |
| C4 | 中 | `client.js` 轮询 | 没有 watcher 时页面永不刷新（修订号只有 watcher 会推） | **已修复**（每 4 拍兜底刷新） |
| C5 | 中 | `client.js` 轮询 | 先记 `lastRevision` 再取报告：一次失败之后永不重试，横幅和旧数字一起留着 | **已修复**（成功才记） |
| C6 | 中 | `client.js` 文案 | 漏斗四条数字、表头、"funnel" 标题、`kernel` 标签等硬编码英文，为它们写的中文词条是死的 | **已修复**（全部走词典模板） |
| D1 | 低 | `report.mjs` / `trace.mjs` | 表格/文本细节：`1 batches` 复数、`null` 字面量、`refusal.js` 文件名、`history.days` 数行不数天 | **已修复** |
| D2 | 低 | `trace.mjs` 推断 | 提案 id 正则比 `validate.PROPOSAL_ID` 宽松，形状不对的会话 id 被当提案 | **已修复**（共用常量 + 会话兜底） |
| D3 | 低 | `panel.js` attach | 盯上 0 个句柄也算 latch，永不再试、也不报错 | **已修复**（按 `watching` latch + 10 s 重试 + 记录原因） |
| D4 | 低 | `panel.js` watcher | watcher `'error'` 被吞，句柄留在数组里继续声称 `watching: true` | **已修复**（摘除 + `onError`） |
| D5 | 低 | `panel.js` watchStore | 只走一次树：之后新建的 `versions/<新技能>/` 收不到事件 | **已修复**（创建即挂） |
| D6 | 低 | `index.js` | 注册无 try/catch，面板一抛异常就连 `session/event` 也注册不上——正是本包要防的静默失败 | **已修复** |
| D7 | 低 | `client.js` | `--dsh-code-font-family` 不是客户端发布的 token（应为 `--dsh-font-family-code`） | **已修复** |
| D8 | 低 | `panel.mjs` 测试 | `assert(closed === false \|\| attachCalls > 0)` 永远不可能失败 | **已修复** |
| D9 | 低 | `json-contract.mjs` | `gc` 的 `stats`/`usage` 只在 `allowed` 不在 `required`，删掉它们也不会失败 | **已修复** |
| E1 | 信息 | `client.js` | 可见性靠轮询：隐藏时仍每 5 s 醒一次，切回来最多等 5 s | **已修复**（`visibilitychange`） |
| E2 | 信息 | `panel.js` `due()` | 用 `existsSync(batch.json)` 重算 `status` 已报告的 `reflectionDue` | **有意保留**（见下） |
| E3 | 信息 | `index.js` requestBody | 三条路由都声明 `buffered`，而 `revision`/`report` 从不读 body | **有意保留**（该 API 只有 `buffered\|streaming`） |

---

## 二、高优先级详述

### A1 — 闸门预检把顺序搞反了，于是「有运行」被判成「没有运行」

**复现**：待处理技能提案，引用一次真实存在、target 与 candidateHash 都匹配的 `replay run`（`verdict: improved`，但三次运行结果相同，因此 `sigma = 0`）：

```text
$ nebis proposal accept p-20261210-777
nebis: p-20261210-777 blocked by replay gate: replay-noise-floor-not-measured(sigma=0)   # exit 3
$ nebis report --json | jq '.gate.pending.rows[0].veto'
{"type":"risk","code":"replay-run-missing","category":"evidence","detail":"replay-missing, replay-candidate-unbound"}
```

**原因**：`accept` 的顺序是「先 `hydrateReplay` 垫出 `proposal.replay.verdict`，再 `classify`」；预检顺序写反了。`classify` 读到 `verdict === undefined`，升级 `replay-missing` → 直接返回高风险否决，根本没走到闸门；`report` 也就永远看不到真正的原因（噪声下限没测出来）。

**修复**：`vetoOf` 改为与 `accept` 同序——先垫、后判、再闸门，并把「为什么顺序重要」写进注释。

**回归**：新测试「a pending skill with a cited run is judged on the run, not on its absence」——同一 fixture 下断言 `veto.type === 'gate'` 且 `code !== 'replay-run-missing'`，并断言 `explain` 的 code 与 `report` 的一致。

### A2 — 一条坏提案把整条告警通道变成 44 个字符

**复现**：

```text
$ echo 'this is not json' > .nebis/proposals/pending/p-20260101-001.json
$ nebis report --json | jq '.warnings | length'   # 42
$ nebis report | tail -4
  ,
  "
  )
  ;
```

**原因**：`warnOf(err)` 返回一个字符串，而 4 个调用点写成 `warnings.push(...warnOf(err))`——展开运算符把消息拆成单个字符；随后的 `[...new Set(warnings)]` 再把若干坏文件合并成一串乱码，屏幕上还算成「44 个文件读不了」。

**修复**：四处改为 `warnings.push(warnOf(err))`。

**回归**：新测试「an unreadable file is named, never spread into characters」——同时破坏一个提案与一个批次，断言每条 warning 都是长字符串、都点名文件名、批次计入 `unreadable`、文本视图说「2 file(s)」。

### A3 — 读不了的批次读作「0 批次」，并把原因归给保留策略

**复现**：

```text
$ printf '{oops' > .nebis/batches/b-1.json && nebis report
  reflection   0 batches  ·  0 productive, 0 empty  ·  0 proposals filed
  these stages are a lower bound:
    - closed batches were pruned inside this window
```

**原因**：批次循环里的 `catch {}` 把不可读当不存在；而 `coverage` 只看目录条目（`readdir`/`stat`），所以既能读到 mtime（窗口不完整），又不知道文件是坏的，于是唯一给出的解释是「被清理了」——文件其实还在，这是**内核说自己无法核实的事**。

**修复**：`batches.unreadable` 计数 + 逐个 warning；覆盖度措辞改为「保留的批次比窗口新，所以反思阶段是下界（被清理过，或这段时间没有任何批次关闭）」——只说知道的事。

**回归**：见 A2 的测试（断言 `reflection.batches.unreadable === 1` 且文件名出现在 warning 里）。

### A4 — `explain` 重建提案，丢掉它要解释的那几个字段

**复现**：同一 A1 fixture，`nebis explain p-…` 说 `replay-run-missing`，而 `accept` 说的是别的；申诉文本与命令相反。

**原因**：`explainProposal` 之前用 `trace.proposal` 拼一个「看起来一样」的对象。trace 是对外摘要，不含 `replay`、`baseHash`、`patch`——正是 `hydrateReplay`、围栏与预算需要的东西。这就是「重建状态而不是读取状态」的经典坏味道。

**修复**：`explain` 直接 `listProposals(scope,'pending')` 取**存盘的那一份**；同时补充「内核无法判定」的第三态（B2/B3）。

**回归**：测试「explain answers for a proposal…」断言 pending 的判定与 `report` 一致；`explain` 对非法技能名的提案 exit 0 并打印原因（B3）。

---

## 三、中优先级详述（摘要）

- **B1 目标围栏**：`accept` 的五条哈希/存在性围栏（`add-over-existing`、`base-hash-mismatch`…）此前只存在于命令里，预检看不到。把这段判决抽成纯函数 `skillFence(proposal, currentSkill)`，`accept` 与 `report`/`explain` 共用。测试「the preview verdict is the refusal `accept` actually gives」先让预览断言 `base-hash-mismatch`，再真的跑一次 accept，**断言落盘提案的 `reasonCode` 与预览一致**——这是唯一能防止两处判断漂移的写法。
- **B2/B3 第三态**：`report` 里 `veto: null` 的语义是「没有任何规则拒绝它」。评估抛异常时旧代码给了 `null`，把「读不懂」算成「会通过」——方向最坏。现在给 `{type:'unreadable', code:'not-evaluated'}`，不计入 `wouldPass`；`explain` 同一情形返回 `verdict:'not-evaluated'` + `error`，退出码 0（它回答了问题）。
- **B4 决策时间按桶取**：`decidedWhen` 原先 `appliedAt ?? rejectedAt ?? rolledBackAt`，而回滚的提案同时带 `appliedAt`，所以回滚永远算在合并月。改为按桶取（`rolled_back` → `rolledBackAt`）。复现：合并 100 天前、今天回滚 → 30 天窗口此前 `rolledBack.total = 0`，现在 = 1。
- **B5/B6 词表补全**：新增 `^manual$`（旧内核唯一写的人为拒绝）与 7 条形状/策略规则（`proposal-without-evidence`、`evidence-invalid`、`invalid-skill-name`、`generated-skill-is-generated`、`proposal-incomplete`、`proposal-too-large`、`evidence-too-many`）；同时把 `byCode` 的类别改为查表（`categoryOf`），使 `byCategory` 与 `byCode` 不可能再互相矛盾。复现中 `unclassified` 从 6 降到 0。
- **B7 pending 是存量不是流量**：保持不窗口化（200 天前提交、今天仍在等人的提案必须出现在「待处理」里），但新增 `pending.outsideWindow` 并在文本里点名，漏斗的四个数字因此可以被正确读作「流量 + 存量」。
- **B8 读取窗口化**：`skills.read/readRate/neverRead` 改按窗口内的读取计（`readsBySkill` 早就算了 `inWindow`，只是没用），与同屏的 `consumption.reads` 和 `analytics` 一致；顺带保住「report 与 analytics 不许互相矛盾」的新测试。
- **B9 `--days` 校验**：非正整数（`7d`、`0`、`3.9`）现在 exit 2 一行说明。`analytics` 仍是旧行为，没有一并改（避免超出本次审查范围），在文档里记一句。
- **B10**：文本 trace 的提案分支补上 warnings。
- **B11**：`isLearnable` 改为防御式（非数组即不可学），`analytics` 删掉私有判定改用共用的；`for…of record.signals ?? []` 也加了 `Array.isArray`（字符串会被逐字符遍历）。复现的 `((intermediate value) ?? []).some is not a function` 不再出现。
- **B12**：`byCode` 增加 `tone`（渲染器不该自己维护 category→tone 的映射）；面板不再出现 `tone.undefined`。

---

## 四、面板（M2）中优先级详述

- **C1 节流答案冒领修订号**：`report()` 在 400 ms 窗口内返回缓存时，`revision` 填的是**新**修订号 → 客户端 `lastRevision = meta.revision` 之后再也不问，页面停在旧数字上。现在返回 `revision: <缓存描述的修订号>` + `targetRevision` + `stale: true`，客户端只以**回答所述**的修订号为准。测试直接断言这三个字段。
- **C2 project 作用域自我矛盾**：`panel.root` 只喂给 watcher，内核仍以 `$HOME` 启动 → watcher 盯项目库、每次报告都被内核拒绝（`refusing project scope in the home directory`）。改为 `cwd = dirname(root)`，使「看的库」和「读的库」是同一个；文档同步。测试用一个打印 `process.cwd()` 的假内核断言它确实在项目目录里跑。
- **C3 起进程无界**：旧节流条件是 `reportCache !== null && …`，没有缓存的失败场景每次请求都起一个进程（探针：6 次请求 6 个进程）；`trace` 没有任何上限（8 个并发 8 个进程）。现在：间隔无条件生效（无缓存时返回上一次失败），`trace` 最多 2 个并发，第 3 个返回 `{ok:false, code:429}`。
- **C4/C5 客户端静默冻结**：① 没有 watcher 时修订号永不变化，页面永不刷新，而状态行还写着「polling only」；② 失败前就把 `lastRevision` 记成当前，之后一次失败就让页面永远停止重试。现在：无 watcher 时每 4 拍兜底刷新；`lastRevision` 只在**成功**后按回答所述修订号写入；隐藏标签页回来时立刻 poll 一次。
- **C6 文案走词典**：漏斗四条、表头、`funnel` 标题、`kernel` 标签、合并状态的 live/replaced、历史行改为 `t()` + 模板占位（`fill`）；同时清掉 5 个死键、用上 4 个原本没被引用的键（`refusals.unknown`、`history.none`、`trace.hint`、`trace.memory`）。现在 `client.js` 里 61 个键**全部有引用**。

---

## 五、审查确认正确的部分

验证过程中记录了「看过且认为没问题」的内容，摘录如下（均为实验中验证，不是阅读印象）：

- **单一来源确实成立**：`report.capture` 与 `analytics.records` 在同一 fixture 上逐字段相同；`analytics` 在改动前后除 `generatedAt/since` 外**逐字节一致**；`summarizeQueue` 对「可学」的判定与 `record.isLearnable` 一致（S1/S2 才算，空 signals 不算，非数组记 `malformed`）。
- **拒绝派生**：风险/闸门/围栏的全部码（`replay-missing`→`replay-run-missing`、`shadows-*`、`revives-*`、`repeat-rejected(n)`、三种 base hash、预算码）派生正确；`refusalStamp` 不会被非字符串 `reason` 骗过；`moveProposal` 的展开顺序让调用方显式盖章优先。
- **gc 记录与 dry-run 一致**：200 天前的队列日被清理时写下一行 `queue-day`（records/learnable/signals/byTool，无身份），随后 `--days 365` 报 `rowsInsideWindow: 1` 并给出下界警告；被删的行没有回流进 `capture`。
- **面板围栏**：`safeRef` 锚定 ASCII、拒绝前导 `-`/空格/换行/非 ASCII 形近字，值是 `spawn` 的单个 argv 元素；`x:y`、`a.b`、128 字符、`p-…` 等「允许但可疑」的 ref 全部得到 JSON 错误信封，没有变成旗标、路径或栈。没有任何写路由，body 里只有 `ref` 会到达 argv。
- **面板生命周期**：watcher 有上限（500 技能库实测 400）、`unref`、随 effect 关闭；dispose 与解析竞态时不再挂 watcher（变异测试：去掉 `disposed` 守卫该测试会失败）；`.lock` 过滤在本机确实有意义（`fs.watch` 会报它）。
- **React 与插件规则**：hook 顺序稳定、外部 store 快照只在 `set` 时换新、列表都有 key、卸载后不再 set；模块 id = 包名、槽位注册形状与已安装的 `dsh-context` 参考实现逐字段一致、词典经 `ctx.locale.register(ns, {en, zh})`、无 `dangerouslySetInnerHTML`/绝对 URL/`document.body`/`eval`。
- **打包**：`npm pack --dry-run` 12 项（含 `client.js`、`panel.js`、`locale/*`、`docs/DETAIL.md`、`icon.svg`）；`exports` 覆盖 `.`/`./panel`/`./client`/`./locale/*.json`/`./icon`；`createRequire` 经 profile 解析 `@nebis/dsh/client` 指向工作区。

---

## 六、有意不修的

| # | 条目 | 理由 |
|---|---|---|
| E2 | `panel.js` 用 `existsSync(batch.json)` 重算 `due` | 同一个事实（`status` 的 `reflectionDue` 也读这个文件），但换成 `status` 要**每次 poll 起一个进程**去拿一个 bit。文件位置是存储库自身的契约（`store.mjs` 的 `layout`），不是需要推导的实现细节。已在代码注释里写明这是取舍而非疏漏。 |
| E3 | 三条路由都声明 `requestBody: 'buffered'` | `ConnectionRequestBodyMode` 只有 `buffered \| streaming`，没有 `none`；改成 `streaming` 反而更复杂且要自己销毁流。`trace` 确实需要 JSON body，另外两条收到的是 `{}`。 |

另有一条**范围外**的记录：`analytics --days abc` 仍静默退回默认窗口（旧行为），本次只给新命令 `report`/`explain` 加了校验，避免把一次审查扩大成一次行为迁移。

---

## 七、验证与回归

- 新增/更新的测试：`packages/cli/test/report.mjs`（29 项，含 A1/A4/B1/B2/B4/B5/B6/B8 的回归）、`packages/cli/test/panel.mjs`（24 项，含 C1/C2/C3/C4/C5/D5/D6 与「面板注册失败不影响录制」）、`json-contract.mjs`（`explain` 新字段、`gc` 的 `stats`/`usage` 转 required）。
- 全套件：**548 项全绿**（346 smoke + 25 plugins + 36 publish + 27 malformed + 8 analytics-format + 29 report + 24 panel + 14 registry + 24 ledger-merge + 15 ledger-cli）。
- CI 的两道门在本地各跑一遍：内核离线门（`packages/cli/src|bin` 无网络调用）干净；泄露门 0 命中且 canary 仍在。
- 每个高优先级条目都在修复后重跑了**原复现命令**，输出记在上面各节。

## 八、给下一轮的三条建议

1. **`report` 与 `accept` 的一致性应该被结构性地保证，而不是靠注释。** 本次抽了 `skillFence` 与 `vetoOfProposal`，但 `accept` 仍有自己的一段顺序（形状→垫→分类→围栏→预算→闸门）。下一步可以把「判定一个待处理提案会怎样」抽成 `accept` 与预览共用的**唯一**入口，让 `report`/`explain` 连顺序都不可能写错。
2. **`json-contract.mjs` 只比顶层键集合**，本次的 warning 类型错误与 `byCode` 缺字段都是从这个缝里过去的。建议给 `report`/`trace`/`explain` 的嵌套加一个「类型探针」：`warnings: string[]`、`byCode[].tone`、`veto.type ∈ {...}`。
3. **面板还没有真人看过。** 注册、数据、契约、生命周期都已验证，但「页面长什么样」需要重启 DSH 后由人在浏览器里确认（左侧栏入口、中文切换、点开一条待处理提案的链）。这是 M2 唯一剩下的未验证项。

> **2026-12-10 进展**：第 1 条已落地——`proposal.mjs` 的 `judgeProposal` 是判定顺序的唯一入口，
> `accept`、`report`、`explain` 都调它；`gate.pending.rows[].veto.settles` 写明 `accept` 会
> 移走还是留下这条提案，面板按这个字段决定给不给「合并」。`report.mjs` 里再出现
> `classify(` / `passesGate(` / `skillFence(` 之类的调用，`report` 测试会红。
> 第 2 条也已落地：`json-contract.mjs` 的 `probes` 给 `report`/`trace`/`explain` 的嵌套加上类型（86 + 19 + 18 条），由 smoke 的契约检查与 `report` 测试各跑一遍。第 3 条仍是未验证项，验收清单写在 `nebis-panel-redesign.zh-CN.md` 第十一节。
