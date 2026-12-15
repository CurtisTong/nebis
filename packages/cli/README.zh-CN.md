# @nebis/cli

[English](README.md) | **简体中文**

`@nebis/cli` 是 nebis 的本地命令行内核，负责采集会话信号、校验提案和生成报告。它不调用模型，不打开网络连接，也不保管凭据。

使用 Node.js 20 或更高版本。以下命令安装 npm 发布版，在临时目录中验证采集、复盘和回放。演示结束后自动清理。

```bash
npm i -g @nebis/cli
nebis --version
nebis demo --locale zh
```

| 你想做什么 | 从这里开始 |
|---|---|
| 接入宿主 | [安装、复用与复查](#安装复用与复查) · [按宿主安装](../../README.zh-CN.md#安装) |
| 查找重复纠正 | [核对失败记录与技能读取](#从重复问题到收益评估) · [检查是否复发](#自动召回与同类错误复发) |
| 解读成本和收益 | [离线报告](#离线报告与任务成本) · [收益权重](#收益权重与本地报告) |
| 查参数或排查提案 | [命令](#命令) · [报告与追踪](#看见这条循环) |

## 为什么内核保持惰性

反思需要一个模型。把模型放进内核，就意味着第二把 API key、无法审计的开销，以及
让智能体给自己的作业打分。内核负责采集、分类、把关与记录；`nebis` 技能则告诉智能体
如何在一个全新会话里思考。

`grep -rE "fetch\(|node:https?>|node:net|node:tls|https?://" src/` 除了 `schedule --emit launchd`
输出头部里的 Apple plist DTD URL 之外返回空。

## 它拒绝做的事

- 写入没有证据的提案（`evidence[]` 是必需的）
- 在没有内核写出的回放运行的情况下采纳技能变更（`replay.runId`）
- 采纳候选哈希不等于 `sha256(patch.after)` 的运行（`candidateHash`）
- 给退出码非零的命令所打印的数字打分（`command-failed`）
- 相信智能体写进提案里的 σ，而不是用 `nebis replay` 测出来的 σ
- 让提案触碰风险规则本身（`rule-tampering`）
- 写入团队知识层级（`--scope team`；该来源是只读的）
- 发布任何非已合并提案、私有项目、没有项目来源的个人主张，或正文里带本机路径的内容
- 安装命令不在 PATH 上的钩子
- 把提案 id 或技能名写到存储库之外
- 在无人响应时丢弃反思窗口（它会留在 `batch.json` 里）
- 在导出时覆盖真实的技能目录（这是冲突，不是复制）
- 接受针对已存在技能的 `add`，或接受 `baseHash` 已变化的 amend
- 在没有 `memoryId` 和匹配的 `baseHash` 的情况下 amend/retire 记忆
- 把损坏的计数器/批次/提案当作空存储库

## 安装、复用与复查

`setup` 默认针对当前项目。使用 Claude Code 时将 `zcode` 换成 `claude-code`。仅检测到一个受支持的宿主时可省略 `--tool`。个人配置用 `--scope user`。

1. 运行 `nebis setup --tool zcode --json` 预览。核对配置路径和钩子命令，确认召回的资料可以发送给所选模型。
2. 确认后运行 `nebis setup --tool zcode --write`，初始化存储、配置钩子并复检文件。检查宿主权限，nebis 不会自动授信。
3. 完成一次真实会话后重新预览，核对 `activity.lastSeenAt` 是否更新。用 `nebis doctor --json` 检查宿主记录，用 `nebis status --locale zh` 查看作用域和复盘进度。

升级或移动 CLI 后，重新预览并应用可修复缺失事件和旧路径。版本检查只读本地包元数据，不会联网升级。钩子已禁用、配置无效或无法安全迁移时退出 3。

修改已有配置前会备份原文件。备份可能含有敏感设置，分享诊断结果前请检查路径和会话 ID。

**复查现有知识。** 以下命令可独立运行，均不修改技能。

```bash
nebis conflicts --json
nebis improve --days 30 --json
```

`conflicts` 对显式 JDK、包管理器、配置赋值和正反要求做保守检查，给出来源与行号。自动召回跳过当前库中有冲突的来源，手动检索保留供核对。条件规则和复杂语句仍需人工辨别。`improve` 要求至少两个独立会话在读取当前技能版本后首次出现同一可信指纹，给出可能的正文位置、修改草稿和回归检查，不会自行更改技能。

**准备配对评估。** `preflight --examples` 只打印模板。按实际任务准备 `manifest.json`，完成两组验收后再准备 `checks.json` 和 `pairs.json`。各命令使用独立的输入文件。

```bash
nebis preflight --examples
nebis preflight --file manifest.json --json
nebis lessons --file checks.json --json
nebis ranking --file pairs.json --json
nebis insights --impact pairs.json --locale zh --html --write
```

先将原始验收文件放在派发目录外。`preflight` 按清单文件所在目录解析路径。两臂须为独立目录，各含相同的 `task.txt`、目标源码和可选的 `prior.txt`。候选臂可额外指定 `context` 文件或在 `task.txt` 末尾逐字附加 `append`。用 `hashes` 固定源码、资料和任务原文的 SHA-256，防止两边同时被改。任一组不通过退出 1，`dispatch` 为空。只使用通过后返回的绝对路径派发，发生改动后重新检查。不会执行任务或验收脚本，只检查文件结构、完整验收文本泄漏和指定哈希，不能判断语义泄漏。

`lessons` 读取 `measurements` 对象。每个主题如 `X` 需要 `Xpre`、`Xgold`、`Xb1`、`Xc1`，依次为缺陷版、参考修复版和两臂。每行 `checks` 形如 `{"cache":{"restored":true}}`，各行断言必须一致。缺陷版至少一项失败，参考版全过。可用 `requirements` 的 `X.cache` 提供已核对的业务口径。草稿只用于复查，不能直接当成提案证据。

`impact` 配对可同时声明匿名的 `sourceProject`、`targetProject`。不同代号表示跨项目，未声明时不推测。`breakdown.transfer` 对同项目、跨项目和未知分别报告。可移植性只分析实际声明单条版本化知识的跨项目轮次，按目标项目分别核算，不合并不同版本。单一目标或单次改善无法说明普遍收益。

### 离线报告与任务成本

```bash
nebis tasks --days 7 --json
nebis cost --examples
nebis cost --days 7 --prices prices.json
nebis roi --days 30 --file pairs.json --prices prices.json
nebis daily --prices prices.json --impact pairs.json
nebis weekly --prices prices.json --impact pairs.json --locale zh
nebis insights --projects dir1,dir2 --html
```

`tasks` 和 `cost` 默认查看近七天，可用 `--tool` 和 `--model` 精确筛选。`tasks` 把同一项目、宿主和会话合为一个任务，失败（S1）和明确纠正（S2）分别最多计一次。验收结果 `accepted` 和人工分钟 `humanMinutes` 分别取最近一次明确记录。仅有执行成功记录时，验收结果仍未知。

宿主或插件提交的 `billing.input` 默认只含非缓存输入。若供应商的输入总量已包含缓存读写，可在提交记录时显式添加 `billing.inputIncludesCache: true`，内核会先扣除两项再保存。配对文件始终填互斥分项。普通 `record` 的来源为 `agent`，不计入宿主观测。手工补录实验结果请用配对文件。情景价格只能预览排序，`ranking --prices` 写入权重前需确认价格并把 `basis` 设为 `estimate`。

用 `cost --examples` 生成本地 `prices.json` 模板，替换 `input`、`cacheRead`、`cacheWrite`、`output` 的每百万 Token 单价。顶层 `basis` 默认为 `estimate`，示例使用 `scenario` 标明假设价格。`cost` 默认读取当前库的 `prices.json`，可用 `--prices` 指定文件。按 `provider`、`model` 精确匹配，选取不晚于用量发生日（UTC）的最新 `effectiveFrom`，报告覆盖率并按币种小计。缺用量或价格时金额未知。结果是基于本地输入的估算，不能作为供应商账单。

`impact` 配对的 `baseline`、`candidate` 和 `overhead` 均可加 `billing`，包含 `provider`、`model`、`ts`（ISO 日期或带时区的时间戳）和上述四项 Token 用量。模型须与该轮一致。计价时四项须同时提供，均为非负整数且总和等于 `tokens`。例如 `{"provider":"demo","model":"m1","ts":"2026-02-01","input":700,"cacheRead":100,"cacheWrite":0,"output":200}` 对应 1,000 Token。

`roi [--days 30] [--file pairs.json] [--prices prices.json]` 的时间窗口只筛日常活动。无配对时先看覆盖率，指定文件后分析**整批配对**。净节省按全部双通过轮的差额扣一次维护开销。敏感性分析先取每个任务各轮节省的中位数，再按任务等权汇总。若还有其他任务，移除正收益最大的一项，检查四分位数和净节省是否转负，金额也做同样检查。所需用量或单价缺失、币种不一致时，金额收益未知。

`daily` 和 `weekly` 分别覆盖滚动 24 小时和七天，均可附加 `--prices` 和整批 `--impact` 配对文件。`insights --projects dir1,dir2` 只筛选离线任务表的本地项目库，其他汇总仍来自当前库。交互表按顺序用 `P1`、`P2` 标识项目，用摘要标识模型和技能，日期取任务末次活动的 UTC 日期。主要报告及 `setup`、`status`、`doctor` 可加 `--locale zh` 显示中文，JSON 字段名和原因码保持不变。

### 复核知识与准备对比

`patterns --days 30` 汇集至少两个宿主会话中可能有共同根因的线索。`stale --days 30 [--file baseline.json]` 只列出待复核项，不改知识。没有使用记录不能证明知识已过期。使用可选基线时，将版本后缀换为当前版本的 12 位十六进制值，依赖值照抄 `package.json` 声明，文件用项目相对路径及其 64 位十六进制 SHA-256。

```json
{"items":[{"knowledgeId":"memory:build@0123456789ab","dependencies":{"typescript":"^5.6.0"},"files":{"tsconfig.json":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}}]}
```

`compare --file compare.json [--write]` 预览 `artifact-stdin` 回放卡。加 `--write` 只新建卡，不覆盖已有卡，两种模式都不执行检查器。清单可加 `runId` 读取指定的已有测量。另行回放前先审查任务卡和脚本。

```json
{"id":"rt-check","target":"build-guide","baseline":"before.md","candidate":"after.md","checker":"node check.mjs","runs":3}
```

### 收益权重与本地报告

`ranking` 不带文件查看当前权重。仅接受 `source: real`、单条且带版本标识的证据，至少三个独立任务才可能调整。质量改善与退化并存或仅一个任务退化时维持原权重。至少两个任务退化且无改善时降至 0.9 倍，退化任务达到五个时降至 0.75 倍。质量持平时，至少三个双通过任务中同一指标的节省总量和任务中位数均为负才降权，按双通过任务数分档，三至四个为 0.9 倍，五个起为 0.75 倍。质量改善且无退化或满足节省条件时升至 1.25 倍。`ranking --file pairs.json --prices prices.json` 显式用估算金额替代 Token 指标，仍检查人工分钟和纠正次数。不会突破匹配阈值或注入预算。`ranking --file pairs.json --write` 替换当前作用域本机的权重快照，30 天后失效，版本变更即不再匹配。`ranking --uninstall --write` 清空权重。`insights --html` 只输出 HTML，加 `--write` 才保存至 `reports/`，可同时加 `--json` 获取保存位置。报告带有业务指标和匿名知识标识，分享前检查。

当同一版本有至少五个独立任务的单条归因样本，且每轮都由通过变为失败，或每轮都双通过但资源消耗严格增加、人工分钟和纠正次数均未减少，`ranking --file` 会预览 `manualOnly: true`。资源默认看 Token，指定 `--prices` 时要求同一有效价格版本且每轮金额增加。仅在明确 `--write` 后暂停该版本的自动注入。仍可用 `recall` 手动查询。旧快照仅降权，知识版本变化、权重到期或卸载后暂停失效。

## 从重复问题到收益评估

```bash
nebis gaps --days 30 --limit 10
nebis health --days 30 --json
nebis impact --examples
nebis impact --file pairs.json --json
```

`gaps` 只读历史队列。按项目、宿主、来源及具体引用归组，同一会话重试只计一次。只统计可信来源的 S1 和明确纠正 S2，排除没有具体引用的信号及宿主注入。用 `--tool` 筛选宿主，`--limit` 取 1 到 50 组。默认只展示指纹和计数。`nebis gaps --show <hash>` 额外返回最多三个本地会话 ID 及时间，便于 `nebis trace <session> --kind session` 核查。不要把会话 ID 直接发布到团队库。`investigate` 表示核对证据，`review` 表示已有待审提案，`recurrence` 表示可以检查关联的已合并提案。共用证据不代表同一根因。`reflect --compact --json` 会从当前快照列出最多三组 `repeated`，其中 `recordIndexes` 从零开始，指向本次返回的 `records`。

`health` 关联当前库的技能、带会话 ID 的读取和宿主记录。至少两个不同会话出现 S1 或明确 S2 时建议复查。两个事件在同一会话发生只说明有关联。窗口外至少 30 天没有新读取记录且历史可查时标记 `stale`，缺少可用历史时先检查采集。`--auto-recall` 新增匹配 `Read` 的 `PostToolUse` 钩子，核对当前库 `SKILL.md` 的真实路径后才记录读取。旧接线需重新预览和应用。仅召回描述、工具失败、普通文件和自动生成的索引不计入。此分析不会自动修改或退役技能。

`impact --examples` 输出示例。将它保存到仓库外的私有 JSON 文件，替换全部示例值，只对真实记录标记 `source` 为 `real`。每组 `taskId` 和 `round` 须唯一。同一任务需要同一初始条件下的 `baseline` 和 `candidate`，两侧使用相同 `model` 与 `acceptance`。记录实际验收结果 `passed`、人工纠正数 `corrections`、人工分钟 `humanMinutes` 和 `tokens`。`overhead` 填整批额外复盘和维护的分钟与 Token，不要重复计费。质量对比覆盖全部任务。纠正与成本只对两侧均通过的任务求差，再扣除全部额外开销。质量退化优先提示，双通过的独立任务不足三项标记样本不足，无双通过时差额为空。结果依赖输入真实性，不能证明因果关系。

## 自动召回与同类错误复发

```bash
nebis adapters --apply --tool zcode --auto-recall
nebis adapters --apply --tool zcode --auto-recall --write
nebis doctor
nebis recurrence p-20261214-001 --days 7 --json
```

第一条只预览，第二条在用户配置安装任务事件。先核对命令路径，使用稳定安装的 CLI，移动安装后重新接线。若选择 `--scope project`，请在预览和写入时都带上它，并在 ZCode 中审核工作区钩子。卸载用 `nebis adapters --uninstall --tool zcode --write`，作用域须与安装一致。安装不会授予信任。避免在同一项目同时安装两层。

`nebis recall --preview --task-type bugfix -- "修复订单导出"` 可只读查看分类、提示头开销和剩余预算。`--task-type` 仅限预览，优先于 `.nebis/config.json` 的 `RECALL_TASK_TYPE`（默认 `auto`）。`RECALL_TASK_BUDGETS` 按类别设置 `limit`、`maxBytes`、`maxTokens`。`simple-qa` 默认 1 条、384 字节、96 Token，`bugfix` 默认 3 条、768 字节、192 Token，`complex-dev` 和 `default` 继承全局限制。分类预算只能收紧全局上限，Token 按 UTF-8 字节数除以 4 向上取整。

自动匹配会过滤“为什么”“what is”等通用问句用语，保留 `CAN` 等全大写缩写。`recall --preview --json` 的 `decision.action` 表示注入（`inject`）或跳过（`skip`），`reason` 给出总体原因，`skipped` 按原因统计已检查但未选中的候选。达到条数上限即停止检查。普通 `recall` 仍按原词检索。

`UserPromptSubmit` 在提交任务时查询当前作用域，默认通过 `additionalContext` 返回最多 3 条完整资料，单次上限为 1024 字节和约 320 Token。按项目、宿主和会话分别计算过去 24 小时的累计上限，默认 2048 字节，每次注入的提示头也计入。没有命中时静默。宿主会把这些资料发给当前模型，启用前确认该库可以用于该模型。自动召回不记作使用。`--tool claude-code` 也支持此选项，仍通过 `SessionEnd` 采集。ZCode 额外采集 `PostToolUseFailure` 和同会话已有工作后的明确纠正。新增事件只保留工具名和规范化文本的摘要指纹，不保存原始命令、错误或提示词。单独的 `Stop` 不具备同等能力。

将示例 ID 换成已合并或已回滚的本地提案。`recurrence` 默认比较合并前后各 7 天，必要时根据已过时间、回滚或替换时间对称缩短窗口。在相同项目、宿主及来源中精确匹配可核对的 S1 或明确 S2 引用。同一会话只算一次，后窗排除前窗出现的会话。`observed` 表示再次观测到，`not-observed` 表示有对照但未发现相同引用，`insufficient-data` 表示证据不足。措辞变化可能导致漏匹配，结果不能证明修改的因果效果。

## 任务开始前检索，完成后看趋势

```bash
nebis recall --limit 3 --json -- "订单导出 分页"
nebis outcomes --days 7 --tool opencode
```

在任务开始时用简短的模块名、错误名或技术词查询。`recall` 只读本地，按中文相邻双字和英文技术词匹配，记忆标签和技能名权重更高。`--limit` 可设 1 到 50。返回有效记忆和技能入口，按需打开 `file`，结合当前代码判断，历史案例只作参考。查询不调用团队网络服务，也不写使用记录。真实使用后才用 `nebis usage memory <id> --scope <project|user>` 记录。`--scope project` 或 `--scope user` 可限定单库。默认同名技能按项目、已配置的团队目录、用户、内置依次选择。用户库中标有其他项目来源的单项目记忆不会带入当前任务。

`reflect --compact --json` 保留批次摘要和一份 S1/S2 记录。`batch.records` 是快照总数，顶层 `records` 是筛选后的数组。无批次时仍返回 `due: false` 和记录数。省略 `--compact` 可重读完整批次。两种方式都可能打开批次并增加尝试次数，只读探测用 `status`。

`doctor` 的 `queueByTool` 保留所有入队数。只有 `native-hook` 和 `plugin` 来源计入宿主的 `recorded`、`lastSeen` 和 `live`，手动上报及无来源的旧记录不证明接入成功。OpenCode 2.x 在插件进程中按轮次记录增量，1.x 保留原汇总方式。

`outcomes` 比较最近 N 天和前 N 天。每个窗口按宿主、项目、会话去重，计算出现过 S1 或明确 S2 纠正的会话占比。只统计原生钩子及插件来源。跨窗口会话在各自有记录的窗口内计数。Token 是已上报正数之和，附带记录覆盖数，缺失显示未知。采集范围、任务组合和保留时间都会影响趋势，不能据此推算节省工时。

`nebis recall --preview --tool zcode --session <id> -- "订单导出"` 只读预览指定会话的剩余额度和筛选结果。省略会话 ID 时按新会话预览。`nebis effects --json` 中的 `fixedBytes` 是所有提示头的总字节数。`failedSessions` 和 `correctedSessions` 按曝光后统计，`postReadSessions` 只统计同版本实际读取后还有观测的会话，`postReadFlaggedSessions` 对其中发生失败或明确纠正的会话去重。

`nebis insights --impact pairs.json` 汇总质量、样本覆盖和成本。带 `round`、`difficulty` 或 `knowledgeIds` 的配对报告还会通过 `breakdown.overall.allRuns` 列出两组所有尝试的开销，包括失败轮。`tokens.netSaved` 只比较双通过轮并扣一次维护成本。全量消耗差不能直接解释为节省。

`analytics` 的 `proposals.mergedInWindow` 按合并时间计数，`replay.window` 排除未评分基线、执行或解析失败。原有累计状态桶和回放判定仍保留。Ledger 缺少窗口字段时标记 `not-carried`。

调度模板绑定工作目录和 `--scope`，默认只运行 `audit`。只有 `schedule --rollback` 才生成自动回滚命令。已安装的定时任务不会自动更新。`export --write` 会清理已降级为按需加载的受管链接，技能预算按覆盖后的常驻描述和索引估算。`exit` 回放可用 `input: "artifact-stdin"` 将两侧快照交给同一检查器，并校验每次标准输出的 SHA-256 回执。

## 命令

```
init                    为某个作用域创建存储库
hook --tool <id>        翻译原生工具钩子负载并将其入队
record                  从 stdin 读取规范化记录，入队，判定是否触发
setup [--tool <id>]      预览宿主接线并离线核对版本，加 --write 应用
demo                     在临时库体验完整示例流程
tasks [--days 7]         按宿主会话查看任务及明确验收结果
cost [--days 7] [--prices prices.json]  按币种估算已记录的成本
cost --examples          输出本地价目表模板
roi [--days 30] [--file pairs.json] [--prices prices.json]  查看覆盖率、净节省和敏感性
daily [--prices prices.json] [--impact pairs.json]  查看滚动一天报告
weekly [--prices prices.json] [--impact pairs.json]  查看滚动七天报告
stale [--file baseline.json] [--days 30]  列出可能过期的知识
patterns [--days 30]     跨会话查找可能的共同根因
compare --file compare.json [--write]  预备回放卡，不执行检查器
recall --preview --task-type <type> -- <text…>  预览自动召回内容与预算
preflight --file <path>  校验派发目录与验收哈希，--examples 输出示例
ranking [--file <path> [--prices prices.json]]  查看或预览配对收益权重，--write 保存
conflicts                列出当前规则冲突候选及位置
improve [skill]          针对真实读取后的重复问题生成只读改进建议
lessons --file <path>    从有正反对照的验收记录提炼经验草稿
insights --html [--projects dir1,dir2]  输出离线效果报告，加 --write 保存到当前库
recall <text…>          本地查找相关有效记忆和技能描述（默认 3 条）
gaps                    查找至少两个会话中出现的同类错误（默认近 30 天）
health                  根据技能读取、失败和纠正记录安排复查（默认近 30 天）
impact --examples       输出可编辑的配对评估 JSON 示例
effects                 每版知识的曝光、实际读取和后续 S1/S2（只读）
insights                汇总重复问题、技能风险、知识效果和配对成本（只读）
impact --file <path>    核对同任务两组结果和扣除维护开销后的差额
recurrence <id>         只读比较提案合并前后的同类错误和纠正
outcomes                对比相邻两个时间窗口的会话信号（默认各 7 天）
reflect --compact       只显示可学习记录和批次摘要
reflect                 显示持久反思批次（到期则创建一个）
reflect --done          在提案写完后关闭批次
reflect --cancel        丢弃已打开的批次
replay                  列出回放任务与已记录的运行
replay run <task>       执行基线/候选并记录一次运行
replay show <run>       显示某次已记录的运行
replay --examples       打印内置示例任务卡（只打印，不写入）
status                  已解析的作用域、配置、计数器、反思批次
doctor                  各适配器的激活状态与缺陷
adapters                  能力层级与包版本
adapters --apply        规划钩子/插件接线（试运行）；加 --write 才会应用
adapters --uninstall    再次移除钩子条目
export                  规划技能/记忆导出（试运行）
export --write          为存储库技能建立符号链接，并生成 nebis-memory
export --uninstall      再次移除已导出的符号链接
promote --projects <a,b>  提升在 >=2 个项目存储库中出现过的主张
gc                        规划历史保留（试运行）
gc --write                移除旧的队列/版本/回放/批次/报告
usage [kind] <name>     记录某个技能/记忆/提案被读取过
usage skill <name…> --any-scope  把技能读取记进持有它的那个存储库
audit                   报告超过 T+7 窗口仍无使用记录的已合并条目
audit --rollback        显式回滚陈旧的已合并条目
analytics               这个循环产出了什么：记录、批次、提案、技能读取、回放
report                  把这一循环画成一条漏斗，并把拒绝按“哪种不”分桶
trace <id|skill|session>  一条链：观测 -> 提案 -> 合并 -> 读取
explain <code|proposal>  一个拒绝码是什么意思，或一条提案为什么不动
schedule                打印外部每日/每周/审计调度计划
schedule --emit cron    把一段 crontab 打印到 stdout（--emit launchd --job <id> 打印 plist）
propose --file <json>   提交提案（需要证据）
proposal list           待处理、已合并、已拒绝与已回滚的提案
proposal show <id>      供审阅的完整提案
proposal accept|reject|rollback
skills                  列出各作用域的技能
versions <skill>        列出已存储的版本
versions <skill> --restore <hash>  恢复某个已存储的版本
versions <skill> --show <hash>     打印某个已存储版本的正文而不应用它
provider list           知识提供方，以及本机是否具备写入条件
provider doctor [gbrain]  发布前置条件；只读，从不安装
publish plan            可发布项：类型、hash、slug、策略与拒绝原因
publish <id>            单条已批准提案的计划；不写远端
publish <id> --write    经团队 wrapper 发布，再用查询回读核验
publish all [--write]   所有合格且尚未发布的条目（永不覆盖）
publish status [--verify]  本地发布任务；--verify 重新读取团队库
publish retry [--all]   只重试被判定为暂时性失败的任务
publish withdraw <id>   标记远端页面待移除；平台没有删除通道
pull [text…]            读团队大脑：按词检索摘录，或用 --list 看最近更新的页面
```

配置按 `builtin/defaults.json` < `~/.nebis/config.json` <
`<repo>/.nebis/config.json` 的顺序解析；`N_TASKS`、`MIN_CONFIDENCE`、`SIGMA_MULTIPLIER`、
`MAX_PROPOSALS_PER_BATCH`、`MAX_SKILLS` 与 `AUTO_MERGE_MEMORY_ADD`（默认 false）
都会被强制执行。`schedule --emit` 只打印一个 unit，从不安装它。

## 看见这条循环

`nebis analytics` 回答“多少”，`nebis report` 回答“断在哪一步”。它把循环画成一条漏斗
——采集、可学、反思、闸门、消费——然后按**拒绝的种类**列出拒绝：`expected`（度量过，
没过线，属正常筛选）、`defect`（证据或目标对不上，是流程问题）、`policy`（结构性规则，
`--force` 也带不过去）。待处理提案用的是 `proposal accept` 同一组判定，因此报告说的就是
“现在接受它会怎样”。

`nebis trace <ref>` 沿着一个 id 走完全程：提案引用的会话（以及队列是否还留着它们）、
账本行、它变成的记忆行或技能正文、以及被读过几次。被保留策略删掉的一环会作为“缺口”
打印出来并点名那个窗口，而不是留成空阶段。

`report`、`trace`、`explain` 的**句子**有语言，**码**只有一种拼写：`--locale en|zh`
选的是拒绝旁边那句话的语言（`evidence-not-observed` 在两种语言里都还是
`evidence-not-observed`）；不给这个参数时由环境决定——`NEBIS_LANG`，然后 `LC_ALL`、
`LC_MESSAGES`、`LANG`，最后是英文。文档里会写明自己用的是哪种语言（`locale`），
消费方不必猜。

`nebis report --write` 把同一份 payload 渲染成一个自包含的 HTML 文件，写进 `reports/`
并打印路径：没有脚本、没有外链、没有请求，所以在既没有这个存储库也没有网络的会议室里
也能打开。`gc` 会像清理其他工件一样按 `REPORT_RETENTION_DAYS` 清掉它们，而它是唯一会删
这些文件的东西。那一页是渲染，不是第二次计算——数字来自 payload，主张是转义后的文本。

另外两个命令不写任何东西。`report --json` 是 `nebis.report` v1，且**刻意不可合并**：
它的明细是身份级的，而团队层聚合正是为了不合并身份。`gc --write` 会把即将删除的内容
记进 `stats/daily.jsonl`（纯计数、不含身份），这是“比保留期更早的窗口”仍能被描述的唯一
办法。

`--force` 会覆盖风险分类和回放闸门。它**不会**覆盖：

- 哈希围栏——人工改过正文之后的 `baseHash`，或目标现已存在的 `add`；
- `rule-tampering`——匹配的是提案的*目标路径*（`risk-rules.md`、
  `config.json`、`defaults.json`、`risk.mjs`、`cordis.patch.yml`），而非技能文本，
  所以一个在文档里写到 `config.json` 的技能并没有编辑它；
- 结构性拒绝——正文超过 256 KiB、frontmatter 不可用，或带有
  `second-control-layer`（写给自己的审阅者的指令、预先批准的声明，或一段预先批准
  该变更的引述政策）；这些是格式/形态规则，不是主观判断，因此 `--force` 不适用。

已合并的提案会记录 `forced: true`，以及它覆盖掉的 `risk:`/`gate:` 理由。`nebis --help`
列出每一条命令和选项。

## 只读查看团队大脑

`nebis pull [词…]` 是对团队大脑的一次只读查看。经平台的查询 wrapper，团队大脑回答的是
**分块**——某一页里的一段，按相似度排序、不带 frontmatter；加 `--list` 则是最近更新的页面
清单，完全没有正文。没有哪个 wrapper 返回整页，拿精确 slug 去查也查不到。所以 `pull` 打印
团队大脑真实返回的东西，每条命中带着它的分块序号和得分，并在输出里把这条边界写明；它不往
存储库里写任何东西。命中若是本存储库发布过的页，会标出 `origin` 与 `local`；退出码把四种
情况分开：`0` 团队答了，`1` 没问到 / 不可达 / 答复读不出来，`2` 调用错误。

团队的知识不进入存储库——不进记忆、技能，也不进提案。这是方向（我的知识进团队），不是缺口；
提案需要会话证据，而团队页没有。

## 一次发布所有在等的内容

`nebis publish all` 把同一个决定用到每一条已合并提案上：策略允许、尚无任务或任务可重试的，
各自持有自己的锁发布，再回读核验。和单条一样需要 `--write`。它永不覆盖任何东西——停着等人的
任务、发布后正文变过的页、读不了的任务文件、策略拒绝，都只列出理由而不动，`--force` 会被
拒绝——已记为 `verified` 的条目直接跳过，不再问团队。一条失败不挡后面的；退出码取本次最差的
结果（`0` 已核验，`1` 可重试，`3` 有人要看）。

## 记录读取

人读完一条已合并的技能时，敲的是 `nebis usage skill <name> --session <id>`。适配器没法像人
一样补一个 `--scope`，所以 `--any-scope` 会把每个名字记进持有它的那个存储库——先看解析出的
作用域，再看另一个——并把两个存储库里都没有的名字（`unknown`）和不是技能名的名字
（`invalid`）报出来，而不是整条调用都拒绝。DSH 适配器用它记录宿主每一回合实际加载了什么。

MIT。见[主 README](https://github.com/CurtisTong/nebis#readme)。
