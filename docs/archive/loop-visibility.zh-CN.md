# 可见性：让过程、技能形成与筛选看得见

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> 需求讨论稿 v3。已定：受众是**团队成员与领导**；要**实时**，参照 dsh-mnemon 那类宿主内页面；接受**两处小内核改动**；
> 先做 **M1**（契约与命令先行）。**M1 已落地**，实际交付与偏离见文末 §10。
>
> **2026-12-10 之后已被推翻的部分**（详见 [`nebis-panel-redesign.zh-CN.md`](nebis-panel-redesign.zh-CN.md)）：
> 面板不再只读——它有六条路由（其中 `explain` 是第五轮加的），一条执行 `proposal accept|reject`（没有 `--force`、没有回滚、没有
> 批量批准）；`report` 多带的字段也不止一个（`gate.pending.rows[].claim`、`veto.advice`、
> `reflection.batch`、`gate.recent`…）；「技能谱系屏」已作为面板的「来路」做进去。本文其余部分是
> M2 落地时的记录，原文保留。

## 0. 结论

1. **主界面改成宿主内的实时面板**（`@nebis/dsh` 增加浏览器半身，注册 `main` 全局面板 + `sidebar.panellist` 入口）。静态 HTML 从"主界面"降级为"领导的会前材料"——因为要让领导看的东西必须能单独带走，而那正好是 `report --json` 的一次渲染。
2. **数据契约不变**：`nebis.report/v1` + `nebis.trace/v1`，面板与 HTML 都只是它的两个画法。**加一条新约束**：拒绝码要能聚合（缺 `reasonCode`），否则筛选台只有"能看"没有"能比"。
3. **实时用"修订号 + 事件驱动"做，不做推送服务**：Host 半身 `fs.watch` 监视存储库，把变更折算成一个 `revision`；浏览器每 1–2 秒问一次**只有修订号**的极轻端点，只有变了才重取整页数据。内核依然没有网络、没有守护进程——一个由宿主插件持有、随插件卸载即释放的 watcher，不是守护进程。

## 1. 为什么是宿主内页面（而不是又一个静态页）

受众是团队，意味着"这件事每天都在发生"并且"要看的时候正在发生"：有人刚合了一条技能，lead 想立刻看见它；有人连着被拒五条，成员想知道是不是自己的写法有问题。静态页是快照，快照回答不了"刚刚"。

参照 dsh-mnemon 的正确部分（已在本机 0.5.57 上核实）：

| 能力 | mnemon 的做法 | 我们要抄的部分 |
|---|---|---|
| 入口 | `ctx.slots.register({name:'sidebar.panellist', id, order, label, locale})` + `{name:'main', key}` | 一模一样：左侧面板列表一项 + 全局主面板 |
| 数据 | 浏览器经 `ctx.rpc.call(endpoint, payload)` 调 Host 的 Remote 端点 | **不抄**：那是 typert 生成产物；我们用 exact Fetch 路由 |
| 实时 | 客户端 store + `useSyncExternalStore`，Host 侧订阅会话事件 | 抄订阅思路，不抄"订阅会话流" |
| 只读 | `remoteAccess: read-only` | 抄：**面板 v1 只读** |
| 主题 | `--dsw-alias-*` token | 抄 |

不用 typert 的理由：它需要代码生成流水线，而我们只需要三个只读端点。DSH 的 `ctx.connection` 本身就提供**精确 Fetch 路由注册**，这是 dsh-context 0.90.0 已经在走的同一条路：

```js
ctx.connection.fetch.register({ path: '/api/nebis/report', methods: ['POST'], requestBody: 'buffered', fetch })
```

浏览器侧就是同源 `fetch('api/nebis/report', {method:'POST', ...})`——Cookie 认证、Host/Origin 围栏、403/401 全部由 `connection` 负责，插件不碰认证。这一点是选路的关键：**面板不引入任何新的信任边界**。

## 2. 面板的四屏（团队版）

同一个页签内四屏，顶部一条状态带（`store` / `window` / `revision` / `可回源窗口` / 离线告警）。

### ① 漏斗 —— "回路在跑吗，哪里在漏"

```
采集 4,182 turns ─▶ 612 learnable 14.6% ─▶ 丢弃 23（ingest-failed 19 / unknown-tool 4）
反思   88 batches ─▶ 71 productive（19 empty）─▶ 214 proposals（2.4/批）
闸门  214 ─▶ 141 merged 65.9%（auto 0 · forced 9 = 6.4%）
                    └─▶ 61 rejected 28.5% ─▶ 12 rolled back（占 merged 8.5%）
消费  141 改动 ─▶ 133 live skills ─▶ 读过 ≥1 次 74（55.6%）· 从未读 59
```

每段可点，点开是"这一段的条目表"，每行能展开成 `trace`。团队成员看到的是**自己的**存储库；领导要先切到"团队"范围（见 ④）。

### ② 形成 —— 技能谱系与记忆生命周期

- 技能：按版本带画，`merge` 点标出采纳月份，`live` 标出当前生效正文；读过次数与最后读取时间贴在右侧；被回滚的单独一色。
- 记忆：补丁链（`supersedes`）+ 状态（`active` / `scheduled` / `expired` / `retired`）。**这里必须画两件不同的事**：`expired` 是"到期了没人退役"、`retired` 是"人决定停用"——内核已经把两者分开算了，面板不能又合回去。
- 预算水位：技能 `n/15`、描述占用 `x%/1%`、本周新增。这是"隐性成本"，属于领导要看的那类数字。

### ③ 筛选台 —— 拒绝为什么不丢人

```
拒绝原因 Pareto（61）               拒绝率 90d              force 占比
below-noise-floor       22 ████    ┐                      ▁▂▁▃▂▁
replay-not-improved     14 ███     │ 点开一条：delta 与      （不作褒贬：严格团队
replay-candidate-mism  9 ██       │ 2σ 的原值，以及"要过     天然更高）
repeat-rejected         6 █       │ 还差多少"
budget-exceeded         5 █       │
second-control-layer    3 █  ← --force 不可覆盖
semantic-rule-bypass    2 █       ┘
```

两类拒绝必须分色：**"这次不够好"**（噪声下限、增益不足 —— 正常的筛选）与**"流程坏了"**（证据指错正文、候选哈希不匹配、重复提交同一目标）。混在一张图里，团队会把前者读成后者，把后者读成噪音。

### ④ 范围与团队

顶部范围开关两档：**本机存储库** / **团队账本**。团队档读的是 `nebis-ledger merge` 的产物（已有多机报告 → 一份账本），只显示**聚合**：漏斗、趋势、按适配器的漏损、衰减、`evidence` 的 上报 状态。

必须写在页面上的边界：**跨机不拼身份**。团队档永远显示不出"这台机器上这条技能从哪来"，因为那要把会话、主张、版本身份跨机器 join 起来——analytics 的合并规则正是为禁止这件事而写的。看不到的地方就画成"团队账本不含此项"，而不是留白让人以为没有。

## 3. 实时怎么实现（键盘级细节）

三层，从上到下：

```
Host 插件 (@nebis/dsh)                     浏览器 (client.js)
  fs.watch(store)  ──▶ revision++   ◀── 每 1.5s GET /api/nebis/revision
  读文件 → buildReport()            ──▶ 变了才 POST /api/nebis/report {revision}
  ──▶ /api/nebis/trace {id}
```

四个决定：

1. **watcher 归插件所有**：`ctx.effect(() => fs.watch(...), 'nebis: store watcher')`。插件卸载、面板关闭、profile 重载都会移除它；它不写文件、不联网、不睡在后台。内核保持"没有守护进程"这条性质。
2. **修订号而不是推送**：不做 WebSocket。mnemon 有 Remote 流可用，但为这点数据引入一条持久流，代价是连接状态、断线重连、权限缺口，全都得写在"我们证明了什么"那一节里。轮询一个整型不行的话，我们才升级。
3. **降采样与合并**：`fs.watch` 在 macOS 上一次写入可能触发多个事件，用 200 ms 的合并窗口；面板不可见时（`document.visibilityState !== 'visible'`）停止轮询——dsh-context 已经这么干（30 s + 可见性门），我们只是把 30 s 降到 1.5 s，因为它问的只有一个整数。
4. **大存储库的保护**：`buildReport()` 在 10 万条队列行下必须 < 1 s；超过阈值时先返回摘要（数字 + "正在构建明细"），明细二次请求。**页面永不为了实时而阻塞**。

代价要提前说：实时让"数字"看起来比它实际的精度更高。所以页眉永远带着 `window` 和 `revision`，并且页脚写着"可回源窗口：队列 90d / 回放 90d / 批次 90d / 使用 180d；窗口外的空白读作未被保留"。

## 4. 两处内核改动（已同意）

| 改动 | 为什么现在必须做 | 落点 |
|---|---|---|
| **拒绝码 `reasonCode`** | 筛选台要按原因聚合；今天的 `reason` 是 `below-noise-floor(delta=0.03, 2σ=0.08)` 这类带参数的字符串，只能正则凑合 | `proposal.mjs` 里 4–5 个 `reject()` 调用点同时写 `reasonCode` + `reasonDetail`；旧文件按首个 `(` 之前的前缀回退解析，因此历史提案不需要迁移 |
| **`gc` 写 `stats/daily.jsonl`** | 窗口外的长程漏斗今天无从重建，只剩某台机器上的旧报告 | `gc --write` 在删之前把自己知道将被删的计数写一行；纯计数，不含身份，不参与合并；必须同步写进 README 的保留策略，否则它又是一条"读作保证的规则" |

另有一条**不做但要说清**的：记忆条目级读取不存在（只有生成的 `nebis-memory` 整体被读）。面板不伪造这个数据——"形成"屏画生命周期，并在角落注明"记忆的读取只记在生成技能上"。

## 5. 拓展顺序（按受众重排）

| 路线 | 内容 | 现在做？ |
|---|---|---|
| **A 面板** | `@nebis/dsh` 浏览器半身 + 四屏 + 实时修订号 | **是**（受众是团队，且要实时） |
| **B 团队档** | 面板读 `nebis-ledger` 产物；同源的 `ledger render --html` 给领导带走 | 紧随其后，与 A 共用渲染 |
| **C 预检** | `explain` 词表 + `propose --check`：写提案前就知道会怎么死 | 与 A 并行，成本在文案 |
| **D 更多适配器** | 扩采集面 | **否**。适配器是商品，可读性是护城河 |

`report`/`trace` 仍然是先行件：面板只是它们的调用方。先有命令，再有页面——否则面板里的每个数字都没有第二个地方能复算。

## 6. 落地形状（`packages/dsh`）

```
packages/dsh/
  package.json       + "exports": { "./client": "./client.js" }
                     + "dsh.client": { inject: [...], platform: "web" }
                     + files 加 client.js / locale
  cordis.patch.yml   不变（仍插一行 nebis-dsh）
  index.js           + 三个 exact Fetch 路由 + fs.watch + buildReport()
  client.js          window.__ModuleLoader__.load({ id:'@nebis/dsh', factory }) 的手写产物
  locale/{en,zh}.json  面板标题、四屏文案、边界说明
  icon.svg / docs/DETAIL.md  插件管理器里的说明
```

三条硬规矩（来自 DSH 的 UI 实践文档，已核实）：

- **不 import 任何 `@deepseek-ai/dsh-client-ui-*` 包**。控件自己写，样式只用 `--dsw-alias-*` token，否则一次上游重命名就让条目崩在 slot 里。
- **不在组件外写 DOM、不往 `document.body` 追加**。所有注册走 `ctx.slots.inject(owner, () => ctx.slots.register(...))`，随声明坍塌自动撤销。
- **面板 v1 只读**。没有"accept"按钮：一次采纳是一条 `proposal:<bucket>` 账本条目和一次人工签名，按钮是点击不是决定。页面上给的是**可复制的命令**（`nebis proposal show p-… ; nebis proposal accept p-…`），团队要一键化，那是另一场讨论。

## 7. 验收（面板特有）

- **实时但不假精确**：页眉永远带 `revision` 与窗口；用固定时钟的 fixture 断言输出稳定。
- **变更传播**：往队列追加一条 ⇒ 1.5 s 内 `revision` 变化；断言面板不是靠"每 1.5 s 全量重读"实现的（全量重读在 10 万行 fixture 上会被超时断言抓住）。
- **卸载即停**：禁用插件后断言 `fs.watch` 已释放（`process.listenerCount`/句柄计数），profile 里不留后台任务。
- **转义**：claim 里放 `<script>alert(1)</script>`，断言渲染为文本。claim 来自转录与用户输入，是不可信文本——面板是它的第一个富渲染器，最危险。
- **只读**：断言面板没有注册任何写路由；`fetch` 只有 `GET /revision`、`POST /report`、`POST /trace`。
- **空洞诚实**：gc 掉一批数据后，漏斗对应位置显示"未保留"，断言它不是 0。
- **离线**：断网时面板不得白屏——Host 侧只是读本地文件，客户端只需要不发起外部请求。

## 8. 里程碑

| 档 | 交付 | 一句话验收 |
|---|---|---|
| M1 | `trace` + `report --json`（漏斗 + 筛选台）+ `reasonCode` + `gc` 每日计数 | 能指着一次合并说清来路；能按原因说清这批为什么被拒 |
| M2 | 面板两屏（漏斗、筛选台）+ 修订号实时 | 有人合入一条技能，另一个人的面板几秒内自己变了 |
| M3 | 谱系屏 + 团队档 + `ledger render --html` | 领导会前拿到一页纸；成员在面板里看到的数字与它一致 |

> 2026-12-10 进展：M3 的第二半先落了——`nebis report --write` 把同一份 payload 渲染成一个
> 自包含 HTML 文件（`reports/`，`gc` 按 `REPORT_RETENTION_DAYS` 清理），无脚本、无外链、
> 无请求。`nebis-ledger render --from ./reports --out team.html`（或 `--in ledger.json`）把团队账本渲染成同一种自包含页面；面板也有一节「团队账本」读同一个文件（`panel.ledger`）。M3 的四件都已落地。

## 9. 已定的顺序

M1 先行（已交付）。M2 的面板每一屏都调用 `report --json`，所以先把那个 JSON 的形状定下来，面板就只是渲染；反过来先做面板，等于在浏览器里发明一遍数字的口径，之后还要搬回来。

## 10. M1 已落地（2026-12-10）

实际交付（`packages/cli`，零依赖，依旧不联网、无守护进程）：

| 交付 | 位置 | 与计划的差异 |
|---|---|---|
| `nebis report [--days N] [--json]` | `src/report.mjs` | 默认窗口取**最短**保留期（queue/replay/batches 的最小值）而非 usage 的 180d：报告的首页不该是一条覆盖度免责声明 |
| `nebis trace <ref> [--kind] [--json]` | `src/trace.mjs` | 自动判定 kind（提案 id 形态 → 提案；能解析为技能 → 技能；否则会话），`--kind` 可强制 |
| 拒绝码 `reasonCode` / `reasonCategory` / `reasonSource` | `src/refusal.mjs` + `store.mjs` 的 `moveProposal` | **不是**在 9 个 reject 站点各传一次，而是由“移动提案的那一处”统一盖章（与既有的 `decidedAt` 同一理由）；旧提案读取时用同一张表派生，**不需要迁移** |
| `gc --write` 写 `stats/daily.jsonl` | `src/gc.mjs` | 先删后写：少记一天（下界）优于重复计数（虚构）。dry run 会显示 planned 行数 |
| 可学记录的唯一定义 | `views.summarizeQueue`，`analytics` 也改用它 | 计划外的顺手修正：两个命令原本各写了一遍“可学”的判定 |
| 待处理预检 | `report.gate.pending[].veto` | 复用 `classify` + `passesGate`（accept 用的同一对函数），所以“现在会过”是那条命令的答案，不是估计；`type` 区分 `risk`（--force 可带过）与 `gate`（回放闸门） |

拒绝词表：8 个类别、30+ 个码，三个 tone（`expected` / `defect` / `policy`），每个已知码带一句可执行建议（`REFUSAL_ADVICE`）——这就是 M2 里 `nebis explain` 的种子。未识别的拒绝**不猜类别**，保留首个子句作为码并计入 `unknown`；`unclassified` 的计数就是词表待办清单。

性能（本机，99 000 条队列行 / 450 提案 / 50 技能 / 2 000 条使用记录）：

- `report --json` 无待处理提案 **0.12 s**，积压 20 条时 **0.19 s**
- `trace <session> --json` **0.07 s**

第一次测量就是因为这个才把闸门预检里的 `observedSessions`（会扫全队列）改成**惰性**：面板 1.5 s 轮询的前提是“没有待处理提案时不要扫队列”。

验证：新增 `packages/cli/test/report.mjs`（20 项），smoke 345 项全绿，`npm test` 九个套件 513 项全绿；CI 的离线门（源码里不许有网络调用）与泄露门在本地各跑过一遍，均干净。

刻意**没做**的两件：

1. **没有发 `builtin/report.schema.json`。** `analytics` 之所以有 schema，是因为外部采集器要读它；`report` 的第一个消费者是 M2 的面板，到那时再发 schema，形状才有约束力。眼下形状由 `json-contract.mjs` 的顶层键与 `report.mjs` 测试里的嵌套键断言钉住。
2. **记忆条目级读取仍然不可见。** 面板的“形成”屏必须把它标成盲区，而不是画成 0 读取。

## 11. M2 已落地（2026-12-10）：宿主内的实时面板

路线 A 的前两屏，按 §8 的定义完成，且比定义多做了两屏：

| 交付 | 位置 | 说明 |
|---|---|---|
| Host 半身：三条只读 exact Fetch 路由 | `packages/dsh/panel.js` | `/api/nebis/revision`、`/report`、`/trace`；全部 `POST` + `buffered`；无认证代码（挂在 Host 自己的 Cookie 围栏后面）、无写路由 |
| 修订号实时 | 同上 | `fs.watch`（深度 2、过滤 `.lock`、150 ms 合并窗口）→ 内存计数器；浏览器 1.5 s 问一个整数，只有变了才取报告 |
| 浏览器半身：全局面板 + 侧栏入口 | `packages/dsh/client.js` | 手写浏览器模块（无构建步骤），`main` 槽 `key: 'nebis'` 与 `sidebar.panellist` 同一 id；`ctx.locale.register` 双语字典 |
| 四块内容 | 同上 | 漏斗（采集/反思/闸门/消费）、待处理（含 `proposal accept` 的判定）、按 tone 分桶的拒绝（带每个码的建议）、保留窗口之前的历史 + 覆盖度下界；点开一条待处理提案 → 它的 `trace` 链 |
| 清单与展示资源 | `package.json`、`locale/{en,zh}.json`、`icon.svg`、`docs/DETAIL.md` | `dsh.client.platform: web` + `exports["./client"]`；Plugin Manager 里的标题/描述/图标/详情页 |
| 报告多带一个字段 | `report.mjs` | `gate.rejected.byCode[].advice`：建议跟着计数走，渲染器不必自己维护一张词表 |
| `nebis explain <code\|proposal>` | `explain.mjs` | 码模式回答“这个拒绝是什么意思、窗口内发生了几次”；提案模式回答“它现在被什么挡住 / 当初为什么被拒”，复用 `classify`/`passesGate`（accept 的同一对函数），所以不会给出第三种意见 |

实测（本机 DSH 0.2.2-rc.5 + mnemon 0.5.57 同装）：`report`/`trace` 两条命令的耗时不变；面板空转
时每 1.5 s 只需一个 JSON；有变更时一次内核启动（99 000 行 = 0.12–0.19 s）。`packages/cli/test/panel.mjs`
17 项全绿，覆盖：ref 白名单（`--force` 进不来）、JSON 信封、拒绝句透传、超时 kill、同一修订号
不重复起进程、debounce 合并、`.lock` 不触发、并发只起一个、路由的注册形状（恰好三条、只 POST、
buffered）、缺失内核时的一句人话、`enabled:false` 不注册任何东西、双语字典键集合一致、以及
浏览器半身“不 import 上游 client 包 / 无 dangerouslySetInnerHTML / 无绝对 URL / 不写 document.body”。

安装：`npm i -g <repo>/packages/dsh` 与 `npm i -g <repo>/packages/cli` 把那台机器的
`~/.local/lib/node_modules/@nebis/{dsh,cli}` 变成指向工作区的符号链接（面板 spawn 的是 PATH 上的
`nebis`，所以内核也要一起更新），profile 里已有的 `dsh-bundle` 逐文件符号链接随后补上新增的
`client.js`/`panel.js`/`locale`/`icon.svg`/`docs`；`createRequire` 通过 profile 解析
`@nebis/dsh/client` 已验证指向工作区文件。

用 Host 半身自己的代码路径对着**真实用户存储库**跑了一遍（`createPanel().start()` → 轮询 → 报告 →
trace）：0.8 s 内解析到 `~/.nebis`，挂上 **15 个 watcher**，`due: true`（确实有一个批次
开着），`report` 65 ms 且第二次命中缓存，`trace p-20260909-96x` 正常返回 `pending`；`stop()` 之后
`watching: false / watchers: 0`。这一步还修掉一个真实缺陷：卸载发生在“解析存储库根”这半个异步里时，
watcher 会在卸载之后才挂上、且没人再关它——现在 `attach` 会检查 `disposed`。

**Host 半身要重启 DSH 才会加载新代码**（HMR 不替换已装包的模块代次），客户端半身在下一次页面加载时
生效；因此本次的“页面长什么样”属于**未验证**，只验证了注册、数据、契约与生命周期。

> 2026-12-10 代码审查（`docs/archive/code-review-2026-12-10.md`）之后新增 7 项面板测试并修掉 6 个面板问题：
> 无 watcher 时页面冻结、失败后不再重试、节流答案冒领修订号、project 作用域读写不同库、
> 起进程无界、面板注册失败会连累录制。全套件 548 项全绿。

M3 已全部落地（2026-12-10 / 11），四件都在：

- 技能谱系屏 → 面板的「来路」（`nebis-panel-redesign.zh-CN.md` 第九节）；
- `report --write` 的自包含 HTML 工件（写进 `reports/`，由 `gc` 按 `REPORT_RETENTION_DAYS` 清理）；
- `nebis-ledger render --html`（可从报告合并，也可用 `--in` 渲染归档账本）；
- 面板的团队档：`panel.ledger` 指向账本文件，页面按原样显示，从不加进本地循环的数字；
- 面板里的 `explain`：只读路由 + 判定块下面的「为什么这样判」。

M3 之后还没做的，见 `docs/archive/code-review-2026-12-11.md` §四（观察项）与
`docs/archive/team-knowledge-publish.md` §9（发布线剩下的阶段 D 端到端、撤回、遥测）。
