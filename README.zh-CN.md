# nebis

[English](README.md) | **简体中文**

nebis 在本地记录编码智能体反复犯的错误和你的纠正，帮你审阅记忆与技能的修改建议。默认由你决定是否采纳。内核不调用模型。

例如，智能体每次构建后都漏跑测试。你可以查出哪些会话出现过这个问题，回放新旧两版构建技能，再跟踪采纳后是否仍需提醒。

## 快速上手

使用 Node.js 20 或更高版本。先用 npm 发布版跑一次演示，无需配置宿主。

```bash
npx @nebis/nebis demo --locale zh
```

示例检查器会检查技能正文里是否包含 `npm test`。看到 `0/3 → 3/3` 和一份待审提案，说明示例回放成功。演示结束后会清理临时项目和主目录，不会运行你的项目测试。

- 想采集真实会话，按[安装说明](#安装)接入宿主，完成一次会话后检查 [Doctor 状态](#doctor-状态)。
- 想找出反复纠正的问题，先看[重复问题与收益评估](#从重复问题到收益评估)，再按[工作原理](#工作原理)复盘并提交提案。
- 想判断改动有没有帮助，先[核对任务与验收](#导入本地用量与核对任务)，再看[效率评分](#解读效率评分)和[配对对比](#离线报告与任务成本)。

> **版本要求。** 本节新功能需使用 0.6.1 或对应源码。npm 0.2.0 尚不支持 `today`、`knowledge`、`setup --uninstall`、`sync`、`feedback`、`experiment` 和部分任务、技能及费用报告扩展。下文以当前源码为准。在仓库根目录用 `node packages/cli/bin/nebis.mjs --help` 核对命令。在其他项目试用源码时，进入目标项目，将示例中的 `nebis` 换成 `node /path/to/nebis/packages/cli/bin/nebis.mjs`。

**0.6.0 验收本次交付。** 在 DSH 从本轮回执打开验收卡。在 ZCode 或终端运行 `nebis today` 或 `nebis feedback --pending`，核对项目、时间和任务 ID，再复制预览命令。确认后才保存判定，也可以跳过。

**0.5.1 修复说明**

- **任务验收**　DSH 中途开启召回会保留此前可识别的交付。其他项目的任务歧义不会阻塞当前项目验收，重送同轮纠正也不会重开已完成的复验。
- **重复纠正**　过滤旧版 DSH 事件中的宿主提示。提案生效前开始的任务不计为该版本漏召回。预览失败时保留编辑内容，并按方案提示正文长度上限。
- **知识治理**　回滚旧提案前须先撤销后续变更。项目改名后仍可核对治理历史并重新预览恢复操作。旧窗口保存额度上限不会恢复已暂停的自动化。

本文为 [README.md](README.md) 的简体中文译本，如有出入以英文版为准。

## 目录

- **开始** —— [快速上手](#快速上手) · [工作原理](#工作原理) · [安装](#安装) · [Doctor 状态](#doctor-状态)
- **它承诺什么** —— [内核保证什么](#内核保证什么) · [哪些内容不可信](#哪些内容不可信) · [闸门证明了什么](#闸门证明了什么又没有证明什么) · [能力层级](#能力层级) · [知识层级](#知识层级)
- **日常使用** —— [采用路径](#采用路径) · [风险与闸门](#风险与闸门) · [命令](#命令) · [日常工作流](#日常工作流) · [它度量什么](#它度量什么) · [提升](#提升)
- **长期运维** —— [保留](#保留) · [审计线索](#审计线索) · [循环本身的可观测性](#循环本身的可观测性) · [并发](#并发) · [文件损坏时会发生什么](#文件损坏时会发生什么) · [可靠性](#可靠性)
- **它到哪里为止** —— [已知局限](#已知局限) · [在真实宿主上验证](#在真实宿主上验证) · [待决问题](#待决问题)
- **发布它** —— [包](#包) · [发布](#发布) · [开发](#开发) · [许可](#许可)

## 工作原理

```text
宿主钩子或插件 → 本地队列 → 复盘批次（batch.json）
    ↓
nebis reflect --compact --json     读取本批次的失败和纠正
    ↓
审阅证据，起草修改                  技能提案还需先回放候选正文
    ↓
nebis propose --file proposal.json  逐份提交有证据的提案
nebis reflect --done                所有提案已提交或确认无需修改时关闭批次
    ↓
nebis proposal show <id>            人工审阅待处理提案
nebis proposal accept <id>          确认采纳，内核检查风险与证据
nebis export --write                按需导出技能和记忆到宿主
```

**采集。** 钩子（`nebis hook --tool <id>`）或插件（`nebis record`）将宿主、会话、摘要和信号写入队列。同一窗口内，一个会话只计一次，后续轮次仍会入队。记录保留来源 `native-hook`、`plugin` 或 `agent`。只有调用方自行声明的 `agent` 证据时，提案需要人工复核。

**复盘。** 不同会话数达到 `N_TASKS`（默认 5）时，窗口内有机械失败（`S1`）或用户纠正（`S2`）才会自动创建批次，否则计数归零。有信号时也可以提前运行 `nebis reflect`。已有批次会保留到显式关闭，期间新记录进入下一窗口。

**提交。** 在新会话中按 [`nebis` 技能](packages/skill/skills/nebis/SKILL.md)审阅快照。`reflect` 不会代写提案。若返回 `due: false`，本次无需继续。若提交失败，保留批次以便重试。当前作用域默认最多有 3 份待审提案。

**采纳检查。** 提案必须引用真实会话中出现 S1 或 S2 的步骤。技能提案还要引用 `nebis replay run` 的实测结果，且 `candidateHash` 必须等于 `sha256(patch.after)`。默认按回放类型判断改进，忽略提案中自填的数字。

- `exit` 要求候选版每次都通过，基线版至少失败一次。`1/3 → 2/3` 仍判为持平。
- `number` 要求候选版均值减去基线版均值，差值大于两倍标准误。

项目状态保存在 `.nebis/`，用户状态保存在 `~/.nebis/`，均为普通文件。

## 采用路径

按团队希望参与的程度选择流程。下列名称仅用于说明，无需设置模式。

| 流程 | 操作 | 结果 |
|---|---|---|
| 先观察（observe） | 接入宿主，查看 `nebis status` 和 `nebis gaps` | 收集记录，定位重复问题 |
| 只提议（suggest） | 复盘后提交提案，用 `nebis proposal list` 查看 | 提案留待审阅，默认不采纳 |
| 批量确认（enforce） | 在交互终端运行 `nebis proposal accept --all` | 确认一次，逐项检查并导出 |
| 逐项确认（strict） | 用 `nebis proposal show <id>` 审阅，再决定采纳或拒绝 | 每项修改单独决策 |

想一次审阅并最终确认，可在交互式终端运行 `nebis proposal accept --all`。命令会展示当前通过闸门的提案，只询问一次；确认后在存储锁内逐项核对审阅时的提案摘要和采纳条件，再统一导出。提案内容变更会中止本批操作。同批重复的新增记忆和未通过闸门的提案会保留待处理。若中途采纳失败，此前成功项会保留审计记录并导出，尚未处理的合格提案可修复问题后重跑命令；若导出失败，则运行 `nebis export --write` 重试。两种失败都会以非零状态退出。

可选配置 `AUTO_MERGE_MEMORY_ADD`（默认 `false`）是另一种无人确认模式，只适用于少数记忆新增。若要求每项变更都等最终确认，请保持 `false`。提案无法修改此配置：`config.json` 受 `rule-tampering` 保护。

## 安装

### 安装已发布版本

在目标项目根目录运行 `npm i -g @nebis/cli`，再用 `nebis --version` 确认终端能找到它。每个宿主只需选择一条接入路径。各宿主能采集的信号和实测范围见[能力层级](#能力层级)。

| 宿主 | 如何接入 | 默认作用域 |
|---|---|---|
| ZCode、Claude Code、Codex CLI | `setup` 初始化存储并配置采集与自动召回 | 当前项目 |
| Codex CLI、Cursor | `init` 初始化存储，再用 `adapters --apply` 配置采集 | `init` 为项目，`adapters` 为用户，下面显式指定项目 |
| DeepSeek Harness、opencode | 运行 `nebis init`，按 [DSH](packages/dsh/README.zh-CN.md) 或 [opencode](packages/opencode/README.zh-CN.md) 指南安装并注册插件 | 按插件配置 |

### ZCode 或 Claude Code

先运行 `nebis setup --tool zcode` 预览。Claude Code 用户将本节的 `zcode` 换成 `claude-code`。检查配置路径和模型可能收到的召回内容。确认后执行写入，无需单独运行 `init`。

```bash
nebis setup --tool zcode --write
```

在 ZCode 设置里检查工作区钩子信任。完成一次真实会话后，在同一项目执行以下命令，核对 `activity.lastSeenAt` 是否更新，并检查宿主的 `lastSeen`。

```bash
nebis setup --tool zcode --json
nebis doctor --json
```

需要跨项目配置时，在预览、写入和复查时都加 `--scope user`。升级、移除和备份说明见[安装、复用与复查](#安装复用与复查)。

### Codex CLI 或 Cursor

下面以 Codex 为例。Cursor 用户将 `codex` 换成 `cursor`。`init` 只创建存储，第二条命令预览将要修改的宿主文件。

```bash
nebis init
nebis adapters --apply --tool codex --scope project
```

确认预览后再写入。在 Codex 中用 `/hooks` 审阅并信任钩子，修改钩子命令后需重新授信。

```bash
nebis adapters --apply --tool codex --scope project --write
```

`adapters --apply` 保留无关配置，拒绝无效 JSON，改写已有文件时保留 `.bak`。用 `nebis adapters --uninstall --tool codex --scope project` 预览移除，确认后加 `--write`。

**仅使用 npx 时。** 宿主启动钩子时可能找不到 `nebis`，此时默认接线会拒绝写入（退出码 5）。可全局安装 CLI，或用 `--command` 指定完整命令。以下是 Claude Code 仅采集的预览，明确指定 `--tool` 以免把同一命令写给其他宿主。含空格的路径需自行加引号。

```bash
npx @nebis/nebis init
npx @nebis/nebis adapters --apply --tool claude-code --scope project --command "npx -y @nebis/cli hook --tool claude-code"
```

### 安装前验收本地包

在仓库根目录使用 Node.js 20 或更高版本。在临时目录安装本地包，确认 CLI 和代理入口的 `nebis --version` 一致，再运行 `nebis demo --locale zh`。

```bash
(
  set -e
  scratch=$(mktemp -d)
  export npm_config_offline=true
  npm_config_pack_destination="$scratch" npm pack ./packages/*
  cd "$scratch"
  npm init -y
  npm install ./*.tgz
  node node_modules/@nebis/cli/bin/nebis.mjs --version
  node node_modules/@nebis/nebis/bin/nebis.mjs --version
  node_modules/.bin/nebis demo --locale zh
)
```

## Doctor 状态

完成一次真实会话后运行 `nebis doctor --json`。先看对应宿主的 `verdict` 和 `lastSeen`。`status` 反映检测到的配置，`recorded` 只统计保留队列中来自钩子或插件的记录。

| `verdict` | 如何判断和处理 |
|---|---|
| `live` | 有宿主记录。核对 `lastSeen` 是否对应刚完成的会话，旧记录无法证明新配置生效。 |
| `configured-never-triggered` | 已发现配置，保留期内没有宿主记录。首次接入或清理历史后可能出现。检查钩子信任和命令路径，再完成一次会话。 |
| `present-but-unconfigured` | 找到宿主配置文件，未发现接入标记。重新预览对应宿主的配置。 |
| `absent` | 未找到预期配置。检查项目目录、宿主和作用域。 |
| `plugin-not-installed` | 未检测到插件包。只需安装你使用的插件。 |
| `plugin-installed-unconfigured` | 已检测到插件包，请按插件指南检查注册。 |

若 `queueByTool` 有记录但 `recorded` 为零，检查记录来源。手动执行 `nebis record` 默认标记为 `agent`，无法验证宿主接入。更多排查步骤见[在真实宿主上验证](#在真实宿主上验证)。

## 内核保证什么

- 自身不联网、无模型调用、无守护进程、无凭据。CI 会在内核源码里检索可能触网的东西（`fetch(`、`node:http`/`node:net`/`node:tls`、
  `XMLHttpRequest`、`WebSocket`、任何 `http(s)://` URL），命中即失败；唯一例外是 `schedule --emit launchd`
  输出头部里的 Apple plist DTD URL。团队查询与发布通过平台包装程序访问服务。
  启用自动召回后，宿主可能将选中的资料发送给模型。
- 存储库使用普通文件。只有显式调用 `sync` 才会以只读方式查询指定的 ZCode SQLite 数据库。
- 预设变更绝不会由内核施加。
- 没有 `postinstall`。接线是一条命令，你在读明白它做什么之后自己运行。
- 接线与导出在给出 `--write` 之前都是试运行。
- 接线时会在修改已有宿主配置前备份原文件。新建文件没有旧版备份。
- 卸载钩子只处理可识别的受管条目，请按宿主和作用域检查预览。

## 哪些内容不可信

内核从自身之外读到的一切都不可信，而每一类的处理方式都不同，因为风险不同。表格背后的规则是：*按这个值能造成什么来判断，而不是按它从哪里来。*

| 输入 | 视作 | 理由 |
|---|---|---|
| 钩子负载或 stdin 上的 `record` | 先做形状校验，再解析信号 | 宿主交来的是其转录文本里恰好含有的内容；工具结果可以是任意文本 |
| 一个 `transcript_path` | 最多读取 32 MiB，且只读尾部 | 路径来自负载，而文件有多大由宿主决定 |
| 信号名、`refs`、`tool`、`outcome` | 折叠为一行，在 `normalize` 处限定长度（64/200 字符） | 记录是一行摘要，其中的换行没有意义 |
| 记录的 `source` | 由内核自身的路径设定：`nebis hook` 写入 `native-hook`，而 `record` 只能传入 `plugin` 或 `agent` | 这个标签说明内核距原始字节有多远；如果调用方能自称 `native-hook`，这种区分就形同虚设 |
| 一条主张、一个 `evidence[]` 条目 | 提案的主张由 schema 限制在 300 字符以内，其 `evidence[]` 限制在 20 条（session ≤ 128）；被引用的会话会与队列核对；渲染时该行会被折叠，超过 500 字符的记忆行会被截断并显出可见的 `…` | 队列是内核自己对所发生之事的记录，因此被引用的会话可以核对；文本本身仍然是智能体的 |
| `.nebis/` 下的文件名 | 在内核写入处校验（提案 id、技能名、12 位十六进制版本号）；对来自外部的文件**打印时折叠** | 工具或人手动都可能把任何东西丢进这些目录 |
| `err.message`、错误中的路径 | 在两个输出 `nebis: ` 的写入点折叠为一行 | 91 处拒绝点会回显参数或路径 |
| 命令行上的值（id、hash、scope、`--command`） | 使用前校验；输出时折叠 | id 就是文件名，因此要加围栏；`--command` 按原样接受，但其程序会被检查 |
| `memory.jsonl` 或技能正文中的任何内容 | 数据，绝不是指令 | 生成的技能在自己的文本里就写明了这一点：主张属于项目上下文，与代码冲突的主张应当被核实而不是被遵循；要求 agent 运行命令、抓取 URL、向用户隐瞒步骤或无视已有指令的主张应当被拒绝并报告 |

有两点后果值得直说：

- **JSON 不会被折叠。** `--json` 报告真实的路径、真实的主张、真实的错误文本——脚本必须能够打开错误所指的文件。折叠针对的是面向行的渲染器可以声明什么，而每一条断言折叠行的检查，同时也断言 JSON 保留了原样。
- **折叠不是转义。** 主张不是 shell 命令，也永远不会被求值；这里的关切更窄——一次*列表输出*不会打印出内核并未决定的行。在这里把一个值当作不可信，并不会让它执行起来是安全的，也并非为此。

内核运行人类所写内容的地方恰好只有一处：`nebis replay run <task>` 会启动 `replay/tasks/` 中某张任务卡里的 `baseline.cmd` / `candidate.cmd`。这条路径不做净化，因为它不是数据——它就是度量本身，内核在运行前会说明这一点（`replay executes user-defined commands`），并要求先审阅该任务卡。没有任何钩子负载、主张或文件名会到达这条路径：任务卡是人放进存储库的文件，只有 `replay run` 会读取它。

`nebis replay` 会列出卡片与仍在的运行时，然后列出**只追加的 ledger 还记得的那些**：被保留策略删掉文件、但账本仍记着的运行，按它们所属的测量分组（`ledger`），以及 `replay/runs/` 已不再覆盖多少条（`pruned`）。早于分组字段写下的运行只被计数、不被分组——它无法归位，账本就直说这一点，而不是给它编一个组名。

## 闸门证明了什么，又没有证明什么

闸门是一组关于来源的检查。它回答"这个数字从哪里来，它是否仍然描述这个正文？"它不回答"这条主张是真的吗？"或"这次度量有意义吗？"把 `low risk` 当作第二种答案的读者会被误导，所以两种答案都写在这里。

**闸门通过时所确立的事**

- 提案引用的会话确实是存储库观测到的，且这些会话确实产生过那些信号（`evidence-not-observed`、`evidence-signal-unobserved`）。完全没有保留观测的存储库两者都核对不了，会明说这一点（`evidence-unverifiable`），而不是保持沉默——沉默会被读成背书。
- 对技能而言：存在一次由 `nebis replay run` 写下的运行，其判决为 `improved`，运行强度与任务卡要求一致，任务卡此后未被改动，且它哈希的正文与即将写入的正文逐字节相同（`candidateHash === sha256(patch.after)`）。
- 提案提交之后被人工编辑过的正文永远不会被覆盖（`baseHash`），`--force` 也不行。
- 内核以结构方式执行的规则没有被越过：预设变更、风险规则本身、试图支配自身审阅的正文。

**它没有确立的事**

- 检查器的判断有意义。即便能核对候选文件的摘要，仍需审阅检查器是否真正检查了所需行为。
- 记忆主张可以放心遵循。memory `add` 不需要任何 replay 运行：它是追加式的、可单独回滚，因此改为按证据与生命周期把关。但主张里的任何文本仍会通过生成的 `nebis-memory` 技能到达之后的每一次会话。
- 主张是真的。证据表明发生过一次失败，而不是所提规则修好了它。

```jsonc
{"id":"rt-vacuous","target":"db-helper","runs":3,"score":{"type":"exit"},
 "baseline":{"cmd":"false"},
 "candidate":{"cmd":"true","artifact":"body.md"}}
```

这张卡会得到 `improved`，但默认基线全部未通过，`accept` 将以 `replay-baseline-unmeasured` 拒绝。要核验真实零通过，使用下方的标准输入模式。

在项目中准备 `check.mjs` 和两份不同的非空正文，把卡放入 `.nebis/replay/tasks/rt-check.json`。已安装技能的 `before.md` 须与当前正文相同。检查脚本后执行 `nebis replay run rt-check`。两侧共用工作目录和命令。检查器只输出所收字节的完整摘要，退出 0 表示通过，1 表示未通过。这里仅验证文本是否含构建命令。

```json
{"id":"rt-check","target":"build-guide","input":"artifact-stdin","runs":3,"score":{"type":"exit"},
 "baseline":{"cmd":"node check.mjs","artifact":"before.md"},
 "candidate":{"cmd":"node check.mjs","artifact":"after.md"}}
```

```js
import fs from 'node:fs'
import { createHash } from 'node:crypto'
const bytes = fs.readFileSync(0)
process.exitCode = bytes.toString('utf8').includes('npm run build:ci') ? 0 : 1
console.log(createHash('sha256').update(bytes).digest('hex'))
```

**实践上这意味着什么**

在 `replay run` 之前读任务卡，在 `accept` 之前读 `proposal show`。`low risk` 的意思是"内核能检查的东西都没有问题"，而它能检查的清单有意做得很短。

## 能力层级

这六个工具做不到同样的事，层级正说明了这一点。

| 工具 | 层级 | 原因 |
|---|---|---|
| Claude Code | **T0** | 完整的钩子；`Stop` 退出码 2 可以继续 |
| Codex CLI | **T0** | 完整的钩子；`decision:"block"` 可以继续 |
| Cursor | **T0** | 完整的钩子；`followup_message`（循环上限 5）。配置 schema 未经核实：当时没有可用来比对的 Cursor 安装 |
| ZCode | **T0\*** | 没有 `SessionEnd`，仅按轮次 |
| opencode | **T1** | 没有轮次结束钩子；插件挂在 `session.idle` 上 |
| DeepSeek Harness | **T1** | 没有钩子文件；Cordis 插件挂在 `session/event`（`turn/end`）上 |

`@nebis/dsh` 与 `@nebis/opencode` 弥合了这一差距，但层级标准依然严格：插件可能丢失事件；钩子则不可能丢失。

### 实际验证了什么

层级只说明工具*能*做什么，并不说明本内核是否见过它真的做到。四个相互独立的级别，每一级都蕴含前一级；一个点表示“未验证”——绝不是“已损坏”：

| 工具 | schema | 运行时 | 事件 | 端到端 | 检查于 |
|---|:--:|:--:|:--:|:--:|---|
| Claude Code | ✓ | ✓ | ✓ | ✓ | 2.1.332——真实的 `claude -p` SessionEnd，原生转录文本 |
| Codex CLI | ✓ | ✓ | ✓ | · | 0.172.0——`hooks/list` 能解析该条目与 rollout 结构；此处从未执行过一次*受信任*的运行 |
| Cursor | · | · | · | · | 无——当时没有可用的安装；schema 依照厂商文档 |
| ZCode | ✓ | ✓ | · | · | 旧版仅 `Stop`。4.2.0 的完整任务事件组合已另行验证，见下文 |
| opencode | ✓ | ✓ | ✓ | ✓ | 2.5.0——`{ id, setup }` + `event.subscribe` + `session.context`、`metadata.exit`，一次真实运行记录了 S1/S2。1.x 的 `server()` 路径保留，但没有重测 |
| DeepSeek Harness | ✓ | ✓ | ✓ | ✓ | 0.2.2-rc.5——插件在 `session/event` 上记录了一次真实轮次 |

- **schema**：该工具解析了本内核写入的配置。
- **运行时**：该工具真的运行了接线的钩子，或加载了插件。
- **事件**：负载/转录文本携带了内核读取的字段，且取值正确。
- **端到端**：一次真实宿主会话产生的记录抵达了存储库的反思窗口。

`nebis adapters` 会按适配器打印这四个级别，`doctor` 则在自己的表格中重复它们，并为任何*在用*但未完全验证的适配器点明缺口——Cursor 缺失属于可用性问题，而不是对循环发出的警告。什么都不声明的第三方适配器会显示为 `····`，因为仅有层级只是一个内核尚未核实的承诺。

## 知识层级

Nebis 自身实现了两个知识层级，并为团队保留第三个层级供其自行拥有。一个层级就是一个形状相同的目录：`skills/<name>/SKILL.md`。

| 层级 | 根目录 | 写入方 | 用途 |
|---|---|---|---|
| project | `<repo>/.nebis` | 内核 | 通过 git 共享经审核的项目规则和技能，运行日志留在本机 |
| team | `TEAM_DIR`（配置）或 `NEBIS_TEAM_DIR` | 在**内核之外**，此处只读 | 团队已发布的技能；批准与发布是提供方的事 |
| personal | `~/.nebis`（`user` 作用域） | 内核 | 任何跨仓库适用于你的内容 |
| builtin | 随包发布 | 包本身 | 默认值 |

读取顺序是 project、team、personal、builtin：项目定义的名称会遮蔽团队副本，团队副本又遮蔽个人副本，而 `nebis skills` 会把落败者打印为 shadowed，而不是列出一个没有任何东西会加载的文件。`nebis export --write` 会为每个名称的胜出副本建立链接，配置了来源时也包括团队技能，因此一次导出就能让智能体拿到整条阶梯。

提供方也控制自己已发布的内容：清单的 `skills` 映射会把某技能标记为 `deprecated`（仍会加载，`doctor` 会说明这一点）或 `revoked`（完全不加载，且 `export --write` 会移除它先前建立的链接）。遇到未知状态时，来源会被判定为不可用，而不是被猜测着处理。

仓库在 CI 里跑完整的往返——两个夹具存储库、一次 `nebis-registry publish`、然后内核读取结果——因为团队实际安装的是「注册表 + 内核」这一对，而不是其中任何一个。

`@nebis/registry` 是生产端的参考实现：它读取多个项目 store，只有两个以上独立得到同一 body 时才发布该技能，遇到分歧报告为冲突而不是替人挑边，并把人工的 `deprecated`/`revoked` 决定带到下一次发布。

`nebis status` 与 `nebis doctor --json` 都把该层级作为 `team` 字段输出——是否已配置、是否可用、提供哪些技能——这样脚本无须从空的缺陷列表去推断它不存在。

团队层级是一个**接口，不是一项功能**。内核不在那里发布、批准、管理版本或设定过期；它读取的是一个由注册中心（或 git 检出，或共享盘）已经发布的目录，并且从不写入。约定就是一份清单，加上存储库自身的技能形状：

```text
<team dir>/
  nebis-team.json          {"schema": 1, "id": "platform", "name": "Platform Team", "version": "2026.12"}
  skills/<name>/SKILL.md
```

每个写命令都会拒绝 `--scope team`——没有存储库可供写入提案、计数器或记忆行——而 `doctor` 会报告配置的来源是否可用（`team: …`），或者指出它哪里不对。更多细节，包括技能会接受的校验以及未来的注册中心必须提供什么，见：[references/team-provider.md](packages/skill/skills/nebis/references/team-provider.md)。

项目根目录是从工作目录向上发现的：最近的 `.nebis` 存储库或 `.git` 根，且不会越过用户主目录。`~/.nebis` 是用户存储库，永不作为项目标记，因此从子目录运行的钩子会落在该仓库的存储库，而不是新建一个。

团队离线分发支持按摘要审批、核验版本、生成收据及汇总下游变更通知，见 [registry 操作说明](packages/registry/README.zh-CN.md)。收据只证明接收版本。

### 发布到托管团队知识库

知识放在托管服务上的团队，有一条显式的出口：`nebis publish`。上面的目录约定仍然只读；发布是通过平台自己的团队路由 wrapper 完成的写入（写入用 `gbrain-put-smart.sh`，读取用 `gbrain-query-smart.sh`），而内核把团队知识库——而不是自己的退出码——当作“队友能读到什么”的权威。

一条内容只有在以下每一条都成立时才允许发布：

- 提案在 `merged/` 里：有人运行过 `proposal accept`，而发布依赖的正是这条被记录的批准；
- `PUBLISH_ENABLED` 不为 `false`（默认开启，因为发布永远是一次显式的 `publish <id> --write`）；
- 它是一条记忆主张，正文非空、小于 64 KiB、不包含本机路径，且其项目不在 `PUBLISH_DENY_PROJECTS` 里；从用户存储库发布时，这条主张对应的已合并记忆行必须记录了一个项目来源（`.git` 或 `.nebis` 根）——不属于任何仓库的主张属于个人内容，留在本地；
- 若是技能，则要求 `PUBLISH_ALLOW_SKILLS=true` *并且*背后有回放门禁。技能默认被拒绝：技能会改变每个队友的智能体行为，影响面比单条主张大得多。

`nebis publish plan` 把这个决定摊开给人看而不写任何东西：类型、项目、正文 hash、目标 slug、策略，以及被拒绝的每一条原因。`nebis publish <id>` 只展示单条提案的同样内容，只有 `--write` 才会真正调用 wrapper。

结果绝不从 wrapper 的退出码推断。wrapper 同时写个人与团队两侧，默认策略在任一侧失败时返回 `1`，而个人配置可以切成 `both_optional`——此时团队侧写失败仍然以 `0` 退出。因此写入之后，Nebis 会用 `gbrain-query-smart` 查询团队知识库，找它埋在页面里的提案 ID 与正文 hash。`verified` 表示这次查回成功。查不到是 `retryable-failure`，连续两次进入 `needs-review`；页面带着该 ID 但 hash 不同，或 slug 已被别的正文占用而没有标记，则是冲突，绝不覆盖。个人侧是平台自己的事：Nebis 不声称知道它是否成功。

同一条提案不会被两个进程同时发布：每个任务在写入期间持有自己的锁（`publish/locks/`），第二个进程会被告知「正在发布」，而不是和第一个一起穿过同一个「远端是否已有」检查。自动重试在 5 次后停止（`retry-exhausted(5)`）——每次失败的 wrapper 运行都会在平台自己的待发队列里留下副本；人工显式执行的 `publish <id> --write` 不受此限，次数在 `publish status` 里可见。

`publish status` 报告的是最后一次核验；`publish status --verify` 会（只读地）再问一次团队库，说明每个页面现在是否还在：`verified`、`missing`、`conflict`、`unchecked`（wrapper 没有把查询路由到团队侧）或 `unreachable`。记录为已发布但现已消失时以 `3` 退出；团队未被询问则不会，因为什么也没丢。

`nebis pull` 是只读的查看。平台能返回的东西很小：查询返回的是**分块**——某一页里的一段，按相似度排序、不带 frontmatter；`--list` 返回最近更新的页面，没有正文。没有哪个 wrapper 返回整页，拿精确 slug 去查也查不到。所以 `pull [词…]` 打印团队大脑真实返回的摘录，每条带着分块序号与得分，`pull --list` 打印最近的页面；命中若是本存储库发布过的页会被标出。它不写任何东西，而且这是设计而不是缺口：方向是单向的，我的知识进团队，团队的知识不进入本项目的记忆、技能或提案。退出 `0` 表示团队答了，`1` 表示没问到 / 不可达 / 答复读不出来，`2` 是调用错误。

`nebis publish all` 是同一条路，一次处理所有在等的内容：每一条策略允许、尚无任务或任务可重试的已合并提案，逐条发布、各自持有自己的锁，并且和平时一样需要 `--write`。它永不覆盖任何东西——停着等人的任务、发布后正文变过的页、读不了的任务文件、策略拒绝，都只列出理由而不动，`--force` 会被拒绝——已记为 `verified` 的条目直接跳过，不再问团队（"还在不在"由 `publish status --verify` 问）。一条失败不挡后面的。退出码取本次最差的结果：`0` 发出去的都已核验，`1` 有可重试的（`publish retry --all`），`3` 有人要看。不带 `--write` 就是计划。

搜索不是唯一的读法。在真实团队库上实测：`query` 按语义排序，刚写入几秒的页**不在它自己 slug 的命中里**——192 条无关结果，我们的页面一条都不在。wrapper 的 `--list` 则是按 `updated_at` 排序的最近页列表，恰好能回答发布唯一要问的那个问题：写入落地了吗。所以新页可以由「最近页列表里有这个 slug，且 `updated_at` 在本次尝试之后（容忍两分钟时钟偏差）」确认，而 `remote.via` 会记录**是哪一种读法**给出的答案：`query` 找到了页面**和**它的正文标记，`listing` 只在本次尝试后找到了这个页面、没有重读正文。`publish status` 会把两者说清楚，因为它们不是同一种证据。

`verified` 是某一刻的事实，不是现在的保证——团队管理员可以删页、从备份恢复会带回来一个已经不再成立的 `verified`、wrapper 的团队侧也可能被排队而不是写入。所以 `publish <id> --write` 在采信记录里的答案之前会**再查回一次**：页面已经不在时拒绝（`needs-review(remote-drift)`，退出 `3`），而不是报成“已经发布过”，`--force` 才会把它放回去，并在任务上记下这次覆盖。下一次普通 `--write` 仍会被拒绝，这是有意的——一条能被下一条命令走过去的拒绝只是建议，不是闸门。问不到的时候（`unchecked`/`unreachable`）沿用记录里的答案：查不了不等于页面没了。

本地 `publish/` 目录为每个提案保存一个任务文件，外加一份状态迁移日志。`proposalId + bodyHash + provider` 是幂等键，重试先查回再决定是否写入，正文每次都由已合并提案重新生成，所以存储库不保留团队知识的第二份副本。页面在 frontmatter 与结尾的来源行里都带有 `nebis_proposal`、`nebis_hash`、`nebis_kind`、`nebis_project`、`project` 和 `type`——团队侧的更新可能重建 frontmatter，而正文里的标记是能活下来的那一个。

接入本身是平台的事：SSO（`gbrain-oauth-helper.py register` 拿成员凭据、`ensure-login` 拿用户绑定 token）。这条路上有两处会直接把 wrapper 弄坏：helper 把 `team_brain` 的三项写成**带引号**的 YAML，而 wrapper 用 `awk` 读取，curl 于是收到 `"http://…"` 并报 `Port number was not a decimal number`——必须去掉引号；另外路由模板的 `whoami` 行尾带注释，会被带进 token cache 的 `user_id`。这两件事都不是 Nebis 做的，是平台安装器当前的产物，写在这里是因为它们会花掉一个下午。

`nebis provider doctor gbrain` 只检查 Nebis 自己的前置条件：wrapper 可执行、路由文件存在、团队路由开启、存在带用户绑定的 token，以及一次只读的团队查询。它从不安装 wrapper、注册成员或启动登录——那些属于平台的 `knowledge-cli doctor`，这样安装器和诊断器各自只有一个。`withdraw` 是刻意不支持的：wrapper 没有删除通道，所以该命令把任务标记为 `withdrawal-pending`，并说明页面仍在团队检索里，而不是假装它已经消失。

平台契约读自平台随附的 wrapper 模板（`setup-team-gbrain`，wrapper 0.59.1.0），并已在**本机用真实 wrapper** 对着一个本地桩服务（`packages/cli/test/support/team-stub.mjs`）跑通过——其中一次 wrapper 以 `1` 退出（个人侧失败），团队页却已写入并由查回确认。真实团队服务本身也已实测（阶段 A，`test/` 命名空间，测完清理）：同 slug 二次写入是**更新**，自定义 frontmatter 键全部保留；平台的语义去重**没有触发**——两条标题相同的页面被并存创建，因为团队 `query` 是语义排序、根本没召回同页——所以真正的风险是重复页，而不是静默合并；`both_optional` 在团队写入失败时确实返回 `0`（用「个人侧成功」构造验证）；`delete_page` 存在于 MCP 面，是 72 小时软删除、可用 `restore_page` 恢复，但没有任何 wrapper 暴露它。[docs/team-knowledge-publish.md](docs/team-knowledge-publish.md) 把它们列为阶段 A，[docs/review-publish-2026-12-09.md](docs/review-publish-2026-12-09.md) 记录了这次代码复核与畸形输入模拟。

### 配置

`builtin/defaults.json` < `~/.nebis/config.json` < `<repo>/.nebis/config.json`。以下配置键会被强制执行：

| 键 | 作用 |
|---|---|
| `N_TASKS` | 自动复盘的独立会话数阈值，窗口内还需有 S1 或 S2 |
| `MIN_CONFIDENCE` | 低于该值时，提案会被升级为高风险 |
| `SIGMA_MULTIPLIER` | 回放闸门阈值（`candidate - baseline > k·σ`，σ 由两个样本合并估计） |
| `MAX_PROPOSALS_PER_BATCH` | `propose` 时的待处理提案上限 |
| `MAX_SKILLS` | 按项目、团队、用户、内置的优先级去重。按需技能只计索引，尚未生成的索引和待采纳补丁也会预估 |
| `CONTEXT_TOKENS` | 用于计算预算百分比的标称上下文（默认 200000） |
| `SKILL_DESC_BUDGET_PCT` | 描述预算，按每个技能的 frontmatter 计量；超出即升级为高风险 |
| `BUDGET_RATIO` | 生成的记忆技能预算；`doctor` 会报告该比例，以及该预算到底能否达到 |
| `AUTO_MERGE_ROLLBACK_DAYS` | `nebis audit` 的陈旧判定窗口（默认 7）；覆盖已合并提案**以及**没有任何提案负责的记忆主张（含已提升的）。早于 `USAGE_RETENTION_DAYS` 的条目不会因为缺少使用记录而被判为陈旧——证据已被 `gc` 清理 |
| `AUTO_MERGE_MEMORY_ADD` | 默认 `false`。为 `true` 时，`reflect --done` 可以采纳一条待处理的记忆 `add`，条件是 `confidence: high` **且证据撑得起**（推导出的词也必须是 `high`）、低风险、无升级，且每个被引用的会话都已被观测到；该合并记为一次强制的 `auto-merge`。DSH 的 `reflect-submit` 单独按本次授权判断 |
| `DAILY_BATCH` / `WEEKLY_REPLAY` | `nebis schedule` 打印的时间；`--emit` 还会把它转成 crontab 行或 launchd plist（没有守护进程，内核从不安装该单元） |
| `QUEUE_RETENTION_DAYS` | `nebis gc` 的队列窗口（默认 90） |
| `VERSION_RETENTION` | 每个技能保留的版本数（默认 50） |
| `REPLAY_RETENTION_DAYS` | 回放运行窗口（默认 90） |
| `BATCH_RETENTION_DAYS` | 已关闭批次的窗口 |
| `REPORT_RETENTION_DAYS` | `reports/` 窗口；内核不写报告，但会清理工具放在那里的文件 |
| `RECALL_LIMIT` | 每次自动注入的条目上限（默认 3，1–50） |
| `RECALL_MAX_BYTES` | 单次注入的硬字节上限，含提示头（默认 1024） |
| `RECALL_MAX_TOKENS` | 单次注入的估算 Token 上限，含提示头（默认 320） |
| `RECALL_SESSION_BYTES` | 同项目、宿主和会话过去 24 小时的累计字节上限，含每次提示头（默认 2048） |
| `RECALL_MIN_SCORE` | 自动注入的最低匹配分（默认 2；手动 `recall` 不受限） |
| `RECALL_SOURCES` | 项目自动召回的额外来源，默认 `[]` |
| `RECALL_SEMANTIC_GROUPS` | 本地同义概念组，默认 `[]` |
| `RECALL_TASK_TYPE` | 自动召回分类，默认 `auto`，也可固定为 `simple-qa`、`bugfix`、`complex-dev` 或 `default` |
| `RECALL_TASK_BUDGETS` | 分类别收紧 `limit`、`maxBytes`、`maxTokens`，仍受会话余额限制 |
| `USAGE_RETENTION_DAYS` | `nebis usage` 日志窗口（默认 180）；同时限制召回曝光历史 |

调度模板绑定工作目录和 `--scope`，默认只运行 `audit`。只有 `schedule --rollback` 才生成自动回滚命令。已安装的定时任务不会自动更新。`export --write` 会清理已降级为按需加载的受管链接，技能预算按覆盖后的常驻描述和索引估算。`exit` 回放可用 `input: "artifact-stdin"` 将两侧快照交给同一检查器，并校验每次标准输出的 SHA-256 回执。 `schedule --emit cron` 和 `schedule --emit launchd --job audit` 只打印模板。

## 风险与闸门

| 变更 | 风险 | 处理方式 |
|---|---|---|
| 新增一条记忆条目 | 低 | 无需 `--force` 即被接受；`proposal rollback` 会标记那条已合并的条目 |
| 新增一个技能 | 低 | 需要一次测量了该正文并通过闸门的回放运行（`exit` 卡片看 pass 计数，`number` 卡片看 2 SE） |
| 修改记忆或技能 | 高 | 人工复核后加 `--force` |
| 目标现已存在的 `add` | 高 | 在 `propose` 时改写为 `amend` |
| `baseHash` 已不再匹配的 amend | 禁止 | 拒绝；针对当前正文重新提案 |
| 缺少 `memoryId` 或匹配 `baseHash` 的记忆修改/退役 | 禁止 | 拒绝；回滚会恢复先前的条目 |
| 退役任何内容 | 高 | 人工复核后加 `--force` |
| 重新添加一条已被退役或已回滚的主张 | 高 | `revives-<status>-claim`；下一轮反思无法撤销退役 |
| 添加一条已逐字合并的主张 | 高 | `duplicate-claim`；生成的技能会把它列两次 |
| 任何预设变更 | 高 | `propose` 会拒绝（内核从不应用预设，而一个永远无法合并的待处理条目会占住一个槽位）；手写的预设会在 `accept` 时被移入 `rejected`，且不需要 `--force` |
| 风险规则、阈值或预算 | 禁止 | `rule-tampering`；在 `propose` 时拒绝 |
| 以 `--force` 越过某条规则 | 高 | 允许，且合并记录会保留 `forced: true`，以及它实际越过的确切 `risk:`/`gate:` 理由。它永远不会越过哈希围栏或 rule-tampering |

技能正文受哈希围栏保护。`propose` 记录当前的 `baseHash`；`accept` 会拒绝针对已有技能的 `add`，以及基准已变动的 `amend`，因此人工编辑不会被悄悄覆盖。`proposal rollback <id>` 恢复先前的正文，`versions <skill> --restore <hash>` 可恢复任一已存储的版本。

记忆已写入但提案仍在待审区时，修复存储后重试同一条 `proposal accept <id>`，保留原有审阅要求。内核核对提案来源、正文和版本关系后只补记合并结果。历史冲突或旧写入缺少可核实的提案摘要时保留待审状态，请人工核对 `memory.jsonl`。要撤销已生效的内容，先完成合并再执行 `proposal rollback <id>`。如果记忆已撤销但提案仍在合并区，修复存储后可重试同一命令。内核会核对记忆编号、正文和版本关系，切换分支后若同号提案对应不同记忆则拒绝写入。

记忆的修改与退役属于高风险，必须指明 `memoryId`；内核会记录记忆的 `baseHash`，并拒绝陈旧的哈希。回滚会恢复被取代或已退役的条目，并把替代条目标记为 `rolled_back`。`nebis-memory` 是 `memory.jsonl` 的渲染结果，所以一次把主张留在那个文件里的回滚，并没有把它从 agent 的上下文里拿走：只要存储库已经有该文件，**`proposal rollback` 与 `audit --rollback` 会自己重建**生成技能，并说明（`nebis-memory rebuilt`）。从未导出过的存储库不在此列 —— 回滚不负责创建导出。回滚看不到的其他东西（例如工具技能目录里的链接）仍需 `nebis export --write`。

### 失败时的 `--json`

加上 `--json` 时，失败也会在 **stdout** 上产生一份文档，而不只是 stderr 上的一行——一个要求了机器可读输出的脚本，不应该为了弄清哪里出错而去解析给人看的文字：

    $ nebis usage skill nope --json   # exit 2
    {"error": "no skill nope", "code": 2}

给人看的那一行仍留在 stderr 上，退出码不变，因此只读 stderr 或只读状态的程序不受影响。不带 `--json` 时，stdout 保持为空。每一次拒绝（`die`）和两条崩溃路径（`reportCrash`，包括 `NEBIS_DEBUG=1`）都经由同一个写出器，所以无论哪里失败，形状都一致；成功负载永远不会多出一个 `error` 键。

成功时的形状是 `packages/cli/test/json-contract.mjs` 里写定的契约：每个命令都会列出它总会输出的键（`required`）以及它可能输出的每一个键（`allowed`）。冒烟测试套件对每个命令各跑一个探针，针对一个每样东西都各放一份的存储库，并在键被移除时失败，*也*在出现未记录的新键时失败——增加一个字段意味着要修改契约，而这正是追问它是否该进入公开形状的时刻。重命名一个键，就是下游脚本在无人察觉时坏掉的方式；这个测试就是察觉的那一个。

## 命令

```
init                      为某个作用域创建存储库（默认：project）
hook --tool <id>          从 stdin 读取原生工具的钩子负载，转换后入队
record                    从 stdin 读取规范化记录，入队，判定是否触发
setup [--tool <id>]      预览宿主接线并离线核对版本，加 --write 应用
setup --uninstall [--tool <id>] [--write]  预览或移除受管钩子
demo                     在临时库体验完整示例流程
sync --tool zcode --db <file> [--session <id>] [--days 7] [--write]  预览或合并项目用量
tasks [--days 7] [--prices prices.json]  查看任务边界、用量与验收
today                     查看今日工作、待办与实验进度
knowledge [--days <n>]    复查知识版本、反复问题与技能改进
feedback --pending [--sample <percent>]  查看待验收任务
feedback [--task <id>] --accepted|--rejected|--corrected [--write]  预览或记录一项判定或纠正
feedback --task <id> --review-token <hash> --skip [--write]  跳过当前快照
feedback --task <id> --review-token <hash> --displayed --write  宿主确认已展示入样卡片
experiment plan|start|stop|report [--days 14..30]  观察项目召回，启动或停止需加 --write
cost [--days 7] [--prices prices.json]  按币种估算已记录的成本
cost --examples          输出本地价目表模板
roi [--days 30] [--file pairs.json] [--prices prices.json]  查看覆盖率、净节省和敏感性
daily [--prices prices.json] [--impact pairs.json]  查看滚动一天报告
weekly [--prices prices.json] [--impact pairs.json]  查看滚动七天报告
stale [--file baseline.json] [--days 30]  列出可能过期的知识
pilot --file <path>      比较一周独立任务的两种召回策略，--examples 输出样例
knowledge inspect        按标准输入中的版本标识查看本地正文
knowledge govern         预览人工治理决定，确认后带 reviewToken 和 --write
corrections             核对跨会话重复纠正、改进提案及后续任务
corrections review      从标准输入预览决定，带 reviewToken 和 --write 才保存
patterns [--days 30]     跨会话查找可能的共同根因
compare --file compare.json [--write]  预备回放卡，不执行检查器
recall --preview --task-type <type> -- <text…>  预览自动召回内容与预算
preflight --file <path>  校验派发目录与验收哈希，--examples 输出示例
ranking [--task-type <type>] [--file <path> [--prices prices.json]]  预览权重，加 --write 保存
conflicts                列出当前规则冲突候选及位置
improve [skill]          针对真实读取后的重复问题生成只读改进建议
improve --skill <name> --draft  查看草稿证据与回归检查
lessons --file <path>    从有正反对照的验收记录提炼经验草稿
insights --html [--projects dir1,dir2] [--prices prices.json]  生成离线看板，加 --write 保存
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
reflection-usage        记录 DSH 复盘用量，仅供宿主通过标准输入调用
reflect-submit          从标准输入提交新增记忆草稿并关闭匹配的批次
reflect                   显示持久反思批次（到期则创建一个）
reflect --done            关闭已打开的批次，视为已消费
reflect --cancel          丢弃已打开的批次
replay                    列出回放任务与已记录的运行
replay run <task>         执行基线（baseline）与候选（candidate），记录一次运行
replay show <run>         显示某次已记录的运行
replay --examples         打印内置的示例任务卡（只打印，不写入）
status                    已解析的作用域、配置、计数器、反思批次
doctor                    各适配器的激活状态与缺陷
adapters                  能力层级与包版本
adapters --apply          规划钩子接线（试运行）；加 --write 才应用
adapters --uninstall      再次移除钩子条目
export                    规划技能与记忆导出（试运行）
export --write            为技能建立符号链接，并生成 nebis-memory
export --uninstall        再次移除已导出的符号链接
promote --projects <a,b>  把在 ≥2 个项目存储库中出现过的主张提升到用户作用域
gc                        规划历史保留（试运行）
gc --write                移除旧的队列/版本/回放/批次/报告
usage [kind] <name>       记录某个技能/记忆/提案被读取过
usage skill <name…> --any-scope  把技能读取记进持有它的那个存储库
audit                     报告超过 T+7 窗口仍无使用记录的已合并项，以及每一次强制合并
audit --rollback          显式回滚陈旧的已合并项
analytics                 这一循环产出了什么：记录、批次、提案、读取
report                    把这一循环画成一条漏斗，并把拒绝按“哪种不”分桶
trace <id|skill|session>  一条链：观测 -> 提案 -> 合并 -> 读取
explain <code|proposal>  一个拒绝码是什么意思，或一条提案为什么不动
schedule                  打印外部的每日/每周/审计调度计划
schedule --emit cron      把一段 crontab 打印到 stdout（--emit launchd --job <id> 打印 plist）
propose --file <json>     提交提案（需要证据）
proposal list             待处理、已合并、已拒绝与已回滚的提案
proposal show <id>        供审阅的完整提案
proposal accept|reject|rollback
skills                    列出各作用域的技能
skills audit|overlap|optimize [--dir <path>]  只读检查技能、触发重叠与优化建议
versions <skill>          列出已存储的版本
versions <skill> --restore <hash>  恢复某个已存储的版本
versions <skill> --show <hash>     打印某个已存储版本的正文而不应用它
provider list             知识提供方，以及本机是否具备写入条件
provider doctor [gbrain]  发布前置条件，只读
publish plan              可发布项：类型、hash、slug、策略、风险
publish <id>              单条已批准提案的计划（不写远端）
publish <id> --write      经团队 wrapper 发布，再用查询回读核验
publish all [--write]     一次发布所有合格且尚未发布的条目（永不覆盖）
publish status [--verify]  本地发布任务；--verify 重新读取团队库
publish retry [--all]     只重试被判定为暂时性失败的任务
publish withdraw <id>     标记远端页面待移除（平台没有删除通道）
pull [text…]              读团队大脑：按词检索摘录，或用 --list 看最近更新的页面
```

`nebis --help` 列出所有标志。

退出码：`0` 成功，`1` 运行时失败，`2` 调用错误，`3` 被某条规则拒绝，`4` 提案重复或已定案，`5` 某个目标被拒绝而其他目标已写入。`4` 也覆盖对已拒绝或已回滚提案的操作——消息会指明是哪一种——而一个在任何桶里都不存在的 id 属于调用错误（`2`）。仍留在 `merged/` 里的提案*不算*已定案：那是它在回滚之前的正常状态，所以一次失败的回滚会报告它真实的原因（`version e070fe678212 not found`）并以 `3` 退出。误用——未知的 `--tool`、无效的 `--scope`、缺少 id 或 `--file`、stdin 不是 JSON、`--tool` 与 `--all` 同时给出、同一个取值标志给出两次（`--tool a --tool b`）——以 `2` 退出，只输出一行且不给栈提示，这样脚本就能区分一个自己可以修正的调用与一个它无法修正的失败。`export` 与 `adapters --apply` 在任一目标被拒绝时以 `5` 退出，这样链式命令不会照常运行，仿佛每个目标都已写入。`publish` 在任务仍可重试时以 `1` 退出，在需要人介入时以 `3` 退出——策略拒绝、与团队已有页面冲突、或不支持撤回；`provider doctor` 在任一检查失败时以 `1` 退出。

## 日常工作流

### 安装、复用与复查

`setup` 默认针对当前项目。使用 Claude Code 或 Codex CLI 时将 `zcode` 换成 `claude-code` 或 `codex`。仅检测到一个受支持的宿主时可省略 `--tool`。个人配置用 `--scope user`。

1. 运行 `nebis setup --tool zcode --json` 预览。检查 `wiring.privacy` 中的采集事件和发给宿主的资料。接入不会自动同步数据库、启动实验或导出全部技能。
2. 确认后运行 `nebis setup --tool zcode --write`，初始化存储、配置钩子并复检文件。检查宿主权限，nebis 不会自动授信。
3. 完成一次真实会话后重新预览，核对 `activity.lastSeenAt` 是否更新。用 `nebis doctor --json` 检查宿主记录，用 `nebis status --locale zh` 查看作用域和复盘进度。

升级或移动 CLI 后，重新预览并应用可修复缺失事件和旧路径。版本检查只读本地包元数据，不会联网升级。钩子已禁用、配置无效或无法安全迁移时退出 3。

卸载时保持宿主和作用域一致。先预览 `nebis setup --tool zcode --uninstall`，加 `--write` 只移除能识别的直接调用，保留自定义钩子、信任设置和存储数据。`setup` 和 `adapters` 检查配置路径，遇到符号链接或多重硬链接会停止写入。更新前先私密备份，再在同目录原子替换并保留权限。卸载 ZCode 时参考备份还原原有开关和空容器，保留后续自定义钩子。新建配置时，旁边的 `.nebis-<摘要>.created` 文件标明该配置由 nebis 创建。重复安装时，`.origin` 文件可关联首次安装前的备份。无法核实来源时保留现有开关和外层容器。无法保留原权限时停止替换。安装后的 `missingEvents`、`staleEvents` 反映复查结果。配置备份包含完整原文件，可能有其他敏感设置。分享前检查诊断输出中的路径以及队列、使用记录、追踪结果中的本机会话 ID。旧库尤其要核对 Git 是否忽略 `.nebis/stats/` 和日志。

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

### 每日待办和长期复查

```bash
nebis today --locale zh
nebis feedback --pending
nebis feedback --latest --accepted
nebis feedback --batch 0123456789abcdef01234567,123456789abcdef012345678 --accepted
nebis feedback --task 0123456789abcdef01234567 --test-result checks.json
nebis knowledge --days 30 --json
nebis insights --days 90 --html --locale zh
```

`today` 只读汇总近 24 小时、跨日待验收、待审提案和实验进度，最多建议三项操作。`feedback --pending` 列出待验收任务。有合适的交付时，两者会突出一项，显示固定任务 ID、`reviewToken` 和可复制的预览命令。使用 `--json` 时分别查看 `pending.review` 和 `review` 中的 `previewCommands`。没有可靠标识时，从列表手动核对，别按最近时间猜测。需要交互式验收时，在终端运行 `nebis today --review`。它只显示 突出的一项，选择判定（通过 / 需纠正 / 未通过 / 跳过）、可留空填写实际干预分钟，确认后才写入；跳过不询问分钟，取消或输入结束不写入。即使确认后，快照变化仍会被 `reviewToken` 复核拒绝，且只处理这一项，其他待验收任务保持不变。非终端或搭配 `--json` 时拒绝执行，可回到 `today` 的预览命令流程。

1. 核对项目、宿主、时间和任务号。复制该项的预览命令，例如 `nebis feedback --scope project --task <id> --review-token <hash> --accepted`。也可改为 `--rejected`、`--corrected` 或 `--skip`。
2. 如需记录实测时间或用途，在判定预览中加入 `--minutes 8 --maintenance 2 --purpose delivery`，换成实际值。跳过时省略这些参数。
3. 核对预览，再运行它给出的固定确认命令（JSON 中的 `writeCommand`）。保留作用域、任务 ID 和 `--review-token`，只有带 `--write` 才保存。任务有新活动、测试结果或反馈时，重新读取列表并预览。跳过只针对当前快照，验收保持未知。纠正后需重新验收，复验通过也不恢复首次通过。

缺少 ZCode 用量时，可自行选择 `nebis sync --tool zcode --db <file>` 预览当前项目根会话及子请求的用量元数据，确认后加 `--write` 导入，再刷新验收卡。查看待办不会自动查找或读取个人数据库。仅导入用量无法补出验收或知识采用凭证。

`feedback --pending --sample 20` 按任务摘要稳定筛选当前列表的 20%（可选 1–100%）。`--latest` 仅预览，最近时间并列时须指定 ID。`--batch` 在写入前核对全部 ID，分钟数按每项分别记录。

`--test-result` 读取项目根下不超过 64 KiB 的 JSON，例如 `{"status":"passed"}` 或 `{"status":"failed"}`，也识别带 `success`、`numPassedTests` 和 `numFailedTests` 的 Jest/Vitest 摘要。若提供 `taskId` 必须匹配。只保留摘要、时间、状态与任务 ID，不运行脚本。单独导入测试结果不会判定业务验收。

`tasks`、`daily` 和 `weekly` 用 `periodFeedback` 单列报告期内的人工反馈，包括旧任务补录，不重计旧费用。Claude Code 多任务会话按可核验的时间与请求关联，无法拆分的用量以及 Codex 多任务会话中无法定位的失败保留在 `sessionUsage`，任务上的 `attribution` 标出归属。ZCode 同步区间之外的用量保持未知，重新同步覆盖报告窗口后再看单位交付成本。

`knowledge` 按版本汇总曝光、读取、凭证采纳、后续复发和相关任务成本。`issues` 帮助区分缺少知识、未召回、已注入未读、使用后失败和过期。`workflows` 关联草稿、回放、提案和下一步复查命令。证据不足时保留未知。命令不会改权重、执行回放或自动接受提案。任务成本可能关联多条知识，不可相加作为某条知识的收益。

看板按 UTC 月份和任务类型统计，首尾月可能不完整。复发只计窗口内同项目、同宿主、同来源的相同指纹出现在后续独立会话中，分母为有可比较信号的会话。展开异常任务可跳到匿名任务和关联知识。配对文件的 `breakdown.transfer.projects` 分目标列出同项目与跨项目表现，`T1` 等编号仅在本批有效，与工作区项目编号无关。仅整批净收益扣除维护费。

### 复盘用量与面板验收

DSH 插件和 CLI 要使用配套的 0.6.1 版本。`nebis reflection-usage --scope user|project --json` 是插件接口。插件用随机调用 ID 先登记开始，再提交同一调用的完成、失败或取消回执。未发送的调用不计费。重送同一回执不会重复计费，实际重试使用新 ID。计量独立写入所选库的 `stats/reflection-usage/`，不保存提示、模型正文或原始调用 ID，不触发新复盘。


**版本一致性自检。** 插件与 CLI 混装时只按旧能力工作，容易被误读成“没有数据”。两者版本不一致时，收件箱顶部和「检查状态」会点名两个版本并要求一起升级。无法读取内核版本时保持未知，不推断不一致。

`cost.usage.reflection` 是维护费用中来自复盘的部分。`today --json` 可直接查看 `reflectionUsage`。按请求开始时间计入窗口，自动与手动分列。总量已知而缓存分项未知时仅报告 Token。缺少用量、费率或完整回执时，已计价部分仍显示小计，单位交付成本和成本评分保留未知。配对文件中的 `overhead` 仍由实验方独立提供，不会再次扣除本地复盘开销。

**知识治理。** DSH「知识 → 知识效果」和 `nebis knowledge --json` 的 `governance` 优先展示一项建议，其余按需展开。检查冲突、过期、相同记忆、技能描述重叠及证据不足。只有同一版本有采用凭证和明确人工否定的独立会话才计入持续负面线索。2 个会话建议降权，3 个建议暂停，5 个建议归档记忆。阈值仅用于人工复核。技能描述重叠不证明正文等同。读取量和曝光后纠正不能单独改变策略。

向 `nebis knowledge inspect --json` 的标准输入传 `{"ids":["<完整版本标识>"]}` 核对本地正文。向 `nebis knowledge govern --json` 传 `{"action":"revise","ids":["<完整版本标识>"],"text":"修订后的完整正文","reason":"说明依据"}` 预览。核对后在同一对象加入 `reviewToken`，再次执行并加 `--write`。`merge` 需要两个同类版本，第一条为主。`archive`、`restore`、`demote`、`pause`、`resume` 省略 `text`。合并记忆保留来源，用 `governance.history` 中可恢复的任一旧版本撤回整次合并，先撤销更新的变更。回滚旧提案前，请先恢复后续治理改动并撤销后续提案，按时间从新到旧处理。技能只形成待审提案，缺来源时保留手工指引，回放和采纳仍须另审。合并后另一技能需另行暂停，旧版可用 `versions` 核对和恢复。`pause` 仅停止自动召回，`resume` 撤销手工覆盖。导出变化另行预览。

**独立试点。** 用 `nebis pilot --examples` 获取 JSON 样例，再用 `nebis pilot --file pilot.json --json` 离线复核。一份清单限一位用户一周、相同项目、宿主、模型和验收标准。新任务和未污染声明由填报者核实，两个策略使用不同会话。任务 `humanMinutes` 只计解释、纠错和重复操作。`overhead` 只填整批额外维护、返工、实付费用和 Token，各计一次。`paid` 使用同币种实际账单。未测量留空，不能用 Token 折算工时。`audit` 可另报新安装首次应写结果、每天提醒数和自动变更恢复核验。

先看 `coverage`、分组应答、首交、最终质量和复发。`humanMinutes`、`money`、`tokens` 分别对双通过任务计算 `netSaved` 和 `withoutBestNet`，去最佳后保留全部开销。基线零时只看绝对差。至少 3 个独立双通过任务、3 个适用复发反馈、完整应答、质量不退化、复发相对减少 30%、人工干预减少 20%、每周维护不超过 5 分钟且三项净收益稳健为正，才建议考虑新策略。证据不足或示例维持现状。此判断不会改权重。`ranking` 的配对文件另有格式，质量优先，成本升权需经去最佳复核。项目依赖变化后新权重快照失效，需重新评估。

**重复纠正与后续复查。** 在 DSH「知识 → 重复纠正」查看近 30 天同项目和宿主的独立会话。相同指纹仅提示核对。不同措辞从每个来源最近五个单次指纹中成对抽查，可能漏掉更早的线索。临时要求、工具失败和同会话重试不能单独触发建议。仅有历史指纹时无法判断原话或当时是否临时。可自行编辑对象、约束、改法，或明确授权宿主模型仅处理本次填写的两条摘要。建议会占用复盘配额，模型不可用时仍可手工处理。

用 `nebis corrections --json` 查看候选 `id`、证据、已采纳规则和复查结果。将 `{"action":"accept","id":"<id>","sameScope":true,"object":"生产配置","constraint":"不覆盖","solution":"rule","text":"保留现有配置文件"}` 作为标准输入交给 `nebis corrections review --json`。核对后在同一对象中加入返回的 `reviewToken`，再加 `--write`。`ignore` 只需要 `action` 和 `id`。偏好 `memory`、项目规则 `rule` 和技能 `skill` 需另审提案。用户库中的项目规则和技能、补测试 `test`、检查工具 `lint` 保留为人工行动项。复查用 `action=check`，另传 `id`、`taskId`、布尔 `applicable`、`repeated` 和 `adopted`，后两项允许 `null`。复发率仅计已明确反馈的适用独立任务，分开核对匹配、提供、采用和验收。疑似误合并、漏匹配或未核实的任务单列。仅对提案生效后开始的任务判断该版本是否漏召回，更早任务的人工复查仍保留。

DSH 待办按本轮事件显示时间和回执。未收到事件、正在记录、配置跳过、写入失败和无法确认分别显示。只有命令成功且回执匹配才显示已记录。首次观测未必对应新安装，不能据此计算安装成功率。出现异常可从待办打开接入检查。

**从 DSH 回执验收。** 配套的 0.6.1 插件和 CLI 在用户库中使用此入口。宿主在本地按项目、会话、任务号或轮次号及对应的入队记录精确匹配。只有唯一匹配当前待验收快照时，才能在收到回执后 5 分钟内点击「验收本次交付」。点击只打开这张卡。回执过期、归属有歧义或不匹配时，只能从「待办 → 任务验收」手动选择。例如，订单导出的回执晚到时，不会替换正在核对的登录页任务。

选择「通过」「未通过」「需纠正」或「跳过」后，先核对预览中的项目、时间和任务号，再点「确认记录」。面板在预览和写入时都核对任务 ID 和 `reviewToken`。快照已变或回执已过期时，从手动列表重新预览。跳过保留未知，技术测试通过也不能代替人工验收。

**实验提醒与统计。** 同一用户的 DSH 窗口按本地日历日合计最多主动提示一次。实验期间只主动提示已入样任务，手动列表始终可用。每组在任务分配时按 20% 概率预抽样，保留原分组，不补抽。`feedback --pending --sample` 只筛选列表。

只有宿主能确认用户实际看到入样验收卡时，才可运行 `nebis feedback --task <id> --review-token <hash> --displayed --write` 记录展示。后台查询、预取和预览命令都不算展示。无法确认时保留未知。展示和应答独立记录，不能从一项推断另一项。

用 `nebis experiment report --json` 分组查看 `reviewSampling` 的抽中、确认展示、明确应答、跳过和缺失。展示率下界与应答率都以原入样任务数为分母，保留展示未知、跳过和未应答的任务。未带 `--review-token` 的手工反馈、未入样反馈和诊断反馈与抽样应答分开统计。`reviewSampling.displayChannel` 标明该组宿主的展示通道：`panel` 为面板宿主，`none` 为无自动展示通道的宿主（如 ZCode），`mixed`/`unknown` 为混合或无法判断。存在展示通道且抽中任务零应答时，**停止效果判定**，先排查卡片展示和应答缺失；无展示通道时提示改用明确验收与纠正证据判断效果，零应答不推断为用户拒绝。`--displayed` 仍是用户主动确认展示的唯一可信来源，打印列表不算展示。

`effects --json` 保留会话统计，按版本查看 `taskEvidence` 和无法归属的曝光。同一会话中的其他任务不能替代该任务的证据。`knowledge --json` 中每个版本的 `tasks.rows` 最多列出最近 10 项仅关联该版本的任务，省略提示正文和路径。

### 选择召回来源和排查漏召回

`nebis adapters --json` 中的 `autoRecall` 说明宿主能力与开关。Codex CLI 可用 `nebis setup --tool codex` 预览，再按宿主要求在 `/hooks` 中确认信任。OpenCode 1.x 可显式设 `NEBIS_OPENCODE_AUTO_RECALL=1`，DeepSeek Harness 插件配置可设 `autoRecall: true`。OpenCode 2.x 和 Cursor 的自动注入未启用。接入前核对宿主版本和模型可接收的内容。

默认只查询当前库。需要跨库复用时，在受信项目的 `.nebis/config.json` 中按需加入以下字段。两个数组默认均为空。

```json
{
  "RECALL_SOURCES": ["team", "user", "builtin"],
  "RECALL_SEMANTIC_GROUPS": [["导出订单", "export orders"], ["幂等", "idempotency"]]
}
```

按项目、团队、用户、内置库的顺序检查，用户库只取由至少两个不同项目晋升的通用记忆。所有来源共用冲突、去重和预算检查。显式同义词组在本地匹配，每组至多加 2 分，最多 64 组，每组 2–12 个短语。用 `recall --preview --json` 查看来源和匹配分数。启用前确认允许将这些资料发送给宿主模型。

`tasks --json` 中的 `recall` 和实验组的 `recallReasons`、`recallSkipped` 显示提示次数及过滤原因。决策日志只保存时间和分类计数。全部提示都有明确跳过记录时才判未曝光。`recordedCoverage` 用已记录正例除以全部任务，`observationCoverage` 表示已知比例，`rate` 仅统计已知样本。读取无记录仍为未知。基线分组主动跳过与未命中分别记录。

### 导入本地用量与核对任务

**先查看已有任务。** 在项目根目录运行以下只读命令，无需准备数据库、价目表或配对文件。

```bash
nebis tasks --days 7 --json
nebis daily --locale zh
nebis weekly --locale zh
```

**可选导入 ZCode 用量。** 将数据库路径和根会话 ID 换成本机值。下面只预览，确认后加 `--write` 并重新运行 `tasks`。

```bash
nebis sync --tool zcode --db ./usage.db --session root-id --days 7
```

`sync --tool zcode` 仅查看已同步的项目快照。导入时须显式指定本地 ZCode SQLite 文件。它通过 `/usr/bin/sqlite3` 只读打开数据库，系统缺少该程序时尝试 `node:sqlite`。核对根会话归属后纳入其子孙请求，省略 `--session` 时选取当前项目所有匹配的根会话。每次显式调用都重查窗口（默认近七天），没有后台同步。预览计数后加 `--write`，按请求 ID 合并到 `.nebis/stats/sync-zcode.json`。同一请求更新元数据，不重复计数。不同重试请求仍计用量。有请求 ID 时按 ID 核对，匿名 Stop 快照仅在可核验的同步区间内被替代。旧同步快照缺少起始时间时，请重新同步完整报告窗口。

查询只选会话、请求和轮次表中的指定列。保存标识摘要、时间、经校验的模型与变体、子请求与重试标记、Token 和工具计数，不导入消息正文、提示词、工具输出、配置或原始会话 ID。拒绝链接形式的数据库及其附属文件。数据库须保密，终端历史也可能保留路径和 ID。

ZCode、Claude Code 和 Codex CLI 的 `UserPromptSubmit` 钩子记录任务边界，不保存提示正文。显式任务 ID 优先，同轮重试去重。没有 ID 时，新请求开启任务，识别到的继续或纠正沿用前一任务，推断边界需核查。事件先按任务或轮次关联，再按时间归属。没有边界的旧记录按项目、宿主、会话合为一个任务，轮次未知。

**记录人工反馈。** 下例不带 `--review-token`，在实验中单列。要回应入样任务，请保留验收卡预览命令中的任务 ID 和令牌。将示例 ID 和分钟数替换为实际值，预览一次纠正。

```bash
nebis feedback --task 0123456789abcdef01234567 --corrected --minutes 8 --maintenance 2 --purpose delivery
```

从 `tasks` 复制当前项目保留任务的完整 24 位十六进制 ID，只有唯一匹配时才能省略 `--task`。`--accepted`、`--rejected`、`--corrected` 三选一，先预览，加 `--write` 才追加。纠正排除首次通过，已验收的任务需再次确认。无纠正时看首次明确判定。仅执行成功时验收仍未知。验收、人工分钟（`--minutes`）与维护分钟（`--maintenance`）分别取最近明确值。分钟非负，实测为零时填零，缺失不能当零。`--purpose` 标注任务费用用途，可选 `delivery`（默认）、`maintenance`、`experiment`。

**可选绑定知识采用凭证。** 仅导入历史用量无法补出知识版本。先确认提示钩子记录了任务边界，并在 `tasks --json` 中找到该任务实际曝光或读取的版本。若 `knowledgeIds` 和 `readIds` 都为空，仍可记录人工反馈，请省略 `--proof`。

```bash
nebis feedback --task 0123456789abcdef01234567 --accepted --evidence test --knowledge skill:orders@0123456789ab --proof proof.json
```

附带 `--proof` 或 `--test-result` 时，核对文件路径和预览后，在原命令上加 `--write`，保留已有的任务 ID 和令牌。`--evidence` 默认为 `user`。只填 `test`、`ci` 或 `commit` 标签及版本化 `--knowledge` 仍属人工声明。使用 `--proof` 须同时传入上述三种标签之一、`--task` 及该任务 `knowledgeIds` 或 `readIds` 里的确切版本（如 `skill:orders@0123456789ab`、`memory:build@0123456789ab`）。`proof.json` 只含以下四个字段，摘要替换为产物实际的小写 SHA-256。

```json
{"taskId":"0123456789abcdef01234567","knowledgeId":"skill:orders@0123456789ab","file":"checks/result.json","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
```

清单与产物都用项目根相对路径，须为项目内的普通文件，拒绝链接和 `..`。清单上限为 64 KiB，反馈中保存其摘要。核验只能绑定任务、版本和文件字节，不运行测试、不验证提交真实性，也不能证明知识导致了结果。

### 在日常任务中观察自动召回

```bash
nebis experiment plan --days 14
nebis experiment start --days 14 --write
nebis experiment report --prices prices.json --json
```

实验仅限项目。`plan` 和 `report` 只读，`start` 和 `stop` 默认预览，需加 `--write` 才生效。启动时锁定 14–30 个整天（默认 14 天），提前结束用 `nebis experiment stop --write`。**请在停止或到期前保存验收反馈。** 截止后补录的反馈不会计入本轮报告。开始新一轮前先保存本轮报告。

启用提示钩子后，符合条件的新会话按任务类型和工具以 1:1 为目标分组，同一会话内任务固定同组。基线组跳过自动召回，候选组遵循常规策略，也可能不注入。每个真实任务只执行一次，已有会话和事后导入的历史不能补作对照。核对分组、关联、缺失及污染数，基线组出现曝光或使用时保留原组。差值为候选减基线，先在会话内平均已知任务，再对有观测的会话等权。金额标明价格依据：`estimate` 表示本地费率乘实测用量，`scenario` 表示假设金额，`unknown` 表示没有价目来源，`mixed` 表示同一币种混用依据。费用差值要求双方依据一致且已知，否则留空。模型只作事后分层。二元指标的逐项 95% Hoeffding 区间假设会话独立，排除缺失结果。反馈稀少、反复查看和提前结束都会限制判断，不能据此推断因果。

### 离线报告与任务成本

```bash
nebis tasks --days 7 --json
nebis cost --examples
nebis cost --days 7 --prices prices.json
nebis roi --days 30 --file pairs.json --prices prices.json
nebis daily --prices prices.json --impact pairs.json
nebis weekly --prices prices.json --impact pairs.json --locale zh
nebis insights --projects dir1,dir2 --prices prices.json --html
```

`tasks` 和 `cost` 默认查看近七天，可用 `--tool` 和 `--model` 精确筛选。`tasks` 按模型筛选时排除多模型任务。任务金额要求同一币种且计价完整。

宿主或插件提交的 `billing.input` 默认只含非缓存输入。若供应商的输入总量已包含缓存读写，可在提交记录时显式添加 `billing.inputIncludesCache: true`，内核会先扣除两项再保存。配对文件始终填互斥分项。普通 `record` 的来源为 `agent`，不计入宿主观测。单独测量的配对对比用配对文件。情景价格只能预览排序，`ranking --prices` 写入权重前需确认价格并把 `basis` 设为 `estimate`。

用 `cost --examples` 生成本地 `prices.json` 模板，替换 `input`、`cacheRead`、`cacheWrite`、`output` 的每百万 Token 单价。顶层 `basis` 默认为 `estimate`，示例使用 `scenario` 标明假设价格。`cost` 默认读取当前库的 `prices.json`，可用 `--prices` 指定文件。按 `provider`、`model` 精确匹配，选取不晚于用量发生日（UTC）的最新 `effectiveFrom`，报告覆盖率并按币种小计。缺用量或价格时金额未知。结果是基于本地输入的估算，不能作为供应商账单。

`impact` 配对的 `baseline`、`candidate` 和 `overhead` 均可加 `billing`，包含 `provider`、`model`、`ts`（ISO 日期或带时区的时间戳）和上述四项 Token 用量。模型须与该轮一致。计价时四项须同时提供，均为非负整数且总和等于 `tokens`。例如 `{"provider":"demo","model":"m1","ts":"2026-02-01","input":700,"cacheRead":100,"cacheWrite":0,"output":200}` 对应 1,000 Token。

`roi [--days 30] [--file pairs.json] [--prices prices.json]` 的时间窗口只筛日常活动。无配对时先看覆盖率，指定文件后分析**整批配对**。净节省按全部双通过轮的差额扣一次维护开销。敏感性分析先取每个任务各轮节省的中位数，再按任务等权汇总。若还有其他任务，移除正收益最大的一项，检查四分位数和净节省是否转负，金额也做同样检查。所需用量或单价缺失、币种不一致时，金额收益未知。

`daily` 和 `weekly` 分别覆盖滚动 24 小时和七天，均可附加 `--prices` 和整批 `--impact` 配对文件。主要报告及 `setup`、`status`、`doctor` 可加 `--locale zh` 显示中文，JSON 字段名和原因码保持不变。

`insights --projects dir1,dir2` 生成本地 `dashboard`，包含任务明细及分项目 `summaries`。可对照每日和模型分组、计价覆盖与分币种金额、技能上下文、知识曝光、读取和采纳情况。指定的项目按顺序编号 `P1`、`P2`，模型、技能和知识使用摘要标识。日期取末次宿主记录的 UTC 日期，缺失时取任务开始日。`--prices` 指定共用价目表，省略时各项目使用自己的价目表。其余章节仍取当前库，分享前请检查完整报告。

### 解读效率评分

用 `nebis roi --days 14 --prices prices.json --json` 比较相邻两个 14 天窗口。`daily`、`weekly` 和 `roi` 按各自窗口提供同样的 `efficiency` 指标。先查 `coverage.pending` 及每项 `current` 和 `previous` 的分子、分母。

| 指标 | 权重 | 分子 / 分母 |
| --- | ---: | --- |
| `firstPass` | 30% | 首次通过任务数 / 有首次判定的任务数 |
| `correction` | 20% | 明确纠正任务数 / 纠正状态已知的任务数 |
| `recurrence` | 20% | 复发会话数 / 可比新会话数。同一提案扣除上期累计数，取单个提案的最高复发率。 |
| `costPerSuccess` | 15% | 全部尝试估算金额 / 明确验收成功的交付任务数。人工分钟用相同分母另列。 |
| `turns` | 10% | 交互总轮次 / 有正数轮次记录的任务数 |
| `maintenance` | 5% | 维护总分钟 / 有维护时间记录的任务数 |

两期每项分母都须至少为 3，包括每个可比提案。合计至少覆盖 14 个不同 UTC 日期，跨度不超过 30 天，因此仅凭日报窗口无法出总分。检查任务 ID 冲突或跨期重复、日期、模型、失败、验收、人工分钟、同币种完整估价及历史记录告警。缺证时返回 `insufficient-data`，总分为空，不补零、不重分权重。

若总分为空，按 `efficiency.coverage.pending` 中的原因排查。

| 原因 | 优先检查 |
|---|---|
| `recurrence` | 只统计两期内生效且仍为 `merged` 的提案。上期就要有符合条件的提案和可比会话，仅本期合并的提案不够。 |
| `history` | 查看 `tasks --json` 的 `excluded` 和 `warnings`。任一期存在排除记录或历史不完整都会阻止评分，包括默认来源为 `agent` 的手动 `record`。 |
| `pricing` | 核对费率及其生效日期，确认使用 `estimate`。示例中的 `scenario` 仅供模拟。 |

只有首次通过率越高越好。单项以 50 为持平分，加上 50 乘有利方向差值除以两期较大值，两者均为零时持平。任一项退化、失败率上升、验收率下降或每成功任务人工分钟增加，加权总分封顶 49。观测差异不能证明因果。

`accounting.purposes` 分列交付、维护和实验金额。`perAcceptedDelivery` 将含额外开销的全部尝试金额仅除以验收通过的**交付**任务数。交付验收缺失、没有成功交付、计价不全或无法核对总额时结果未知。分钟单列。`--prices` 用于观测用量及配对对比计价。`scenario` 为假设情景金额，不参与效率评分。`estimate` 按本地单价和实测用量估算。实际费用请核对供应商账单。

`adoption` 按知识版本分列曝光、读取、有凭证的采纳以及采纳后的任务验收。复发看同项目、宿主、来源、版本的后续独立会话中是否再次出现相同指纹。没有可比会话时复发率未知。三种报告的 `priority` 均按动作和对象去重，每份最多列三条建议，处理前先核查证据。

### 复核知识与准备对比

用 `nebis skills audit --dir ./extra-skills` 查看清单和描述开销，`nebis skills overlap --dir ./extra-skills` 核对触发重叠，`nebis skills optimize --dir ./extra-skills` 查看优化建议。可选目录补充项目库或用户库，外部技能读取情况未知，跳过链接。常驻开销按每项 core 描述的 UTF-8 字节数除以四向上取整估算 Token。缺少读取记录不能直接判定应删除。`nebis improve --skill x --draft` 补充当前版本的证据和回归检查。这四种操作均只读。

`patterns --days 30` 按来源汇集至少两个可识别宿主会话中的相关指纹。结合类别、变体、时间和置信度核查，不能直接认定共同根因。`stale --days 30 [--file baseline.json]` 只列出待复核项，不改知识。没有使用记录不能证明知识已过期。使用可选基线时，将版本后缀换为当前版本的 12 位十六进制值，依赖值照抄 `package.json` 声明，文件用项目相对路径及其 64 位十六进制 SHA-256。

```json
{"items":[{"knowledgeId":"memory:build@0123456789ab","dependencies":{"typescript":"^5.6.0"},"files":{"tsconfig.json":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}}]}
```

`compare --file compare.json [--write]` 预览 `artifact-stdin` 回放卡。加 `--write` 只新建卡，不覆盖已有卡，两种模式都不执行检查器。清单可加 `runId` 读取指定的已有测量。另行回放前先审查任务卡和脚本。

```json
{"id":"rt-check","target":"build-guide","baseline":"before.md","candidate":"after.md","checker":"node check.mjs","runs":3}
```

### 收益权重与本地报告

先选好同类配对，再用 `nebis ranking --task-type bugfix --file pairs.json` 预览。该参数指定独立权重快照，可选 `simple-qa`、`bugfix`、`complex-dev`、`default`，不会筛选文件内容。用 `nebis recall --preview --task-type bugfix --json -- "修复订单导出"` 查入选项、权重来源和仅手动检索的跳过项。自动召回按版本优先使用对应类别权重，再回退到全局权重和相关性。`auto` 只供召回预览。`nebis ranking --task-type bugfix --uninstall --write` 只清除此类别。

`ranking` 默认查看全局权重快照。仅接受 `source: real`、单条且带版本标识的证据，至少三个独立任务才可能调整。质量改善与退化并存或仅一个任务退化时维持原权重。至少两个任务退化且无改善时降至 0.9 倍，退化任务达到五个时降至 0.75 倍。质量持平时，至少三个双通过任务中同一指标的节省总量和任务中位数均为负才降权，按双通过任务数分档，三至四个为 0.9 倍，五个起为 0.75 倍。质量改善且无退化或满足节省条件时升至 1.25 倍。`ranking --file pairs.json --prices prices.json` 显式用估算金额替代 Token 指标，仍检查人工分钟和纠正次数。不会突破匹配阈值或注入预算。`ranking --file pairs.json --write` 替换当前作用域本机的全局权重快照，30 天后失效，版本变更即不再匹配。`ranking --uninstall --write` 清空全局权重。`insights --html` 只输出 HTML，加 `--write` 才保存至 `reports/`，可同时加 `--json` 获取保存位置。报告带有业务指标和匿名知识标识，分享前检查。

当同一版本有至少五个独立任务的单条归因样本，且每轮都由通过变为失败，或每轮都双通过但资源消耗严格增加、人工分钟和纠正次数均未减少，`ranking --file` 会预览 `manualOnly: true`。资源默认看 Token，指定 `--prices` 时要求同一有效价格版本且每轮金额增加。仅在明确 `--write` 后暂停该版本的自动注入。仍可用 `recall` 手动查询。旧快照仅降权，知识版本变化、权重到期或卸载后暂停失效。

### 从重复问题到收益评估

```bash
nebis gaps --days 30 --limit 10
nebis health --days 30 --json
nebis impact --examples
nebis impact --file pairs.json --json
```

`gaps` 只读历史队列。按项目、宿主、来源及具体引用归组，同一会话重试只计一次。只统计可信来源的 S1 和明确纠正 S2，排除没有具体引用的信号及宿主注入。用 `--tool` 筛选宿主，`--limit` 取 1 到 50 组。默认只展示指纹和计数。`nebis gaps --show <hash>` 额外返回最多三个本地会话 ID 及时间，便于 `nebis trace <session> --kind session` 核查。不要把会话 ID 直接发布到团队库。`investigate` 表示核对证据，`review` 表示已有待审提案，`recurrence` 表示可以检查关联的已合并提案。共用证据不代表同一根因。`reflect --compact --json` 会从当前快照列出最多三组 `repeated`，其中 `recordIndexes` 从零开始，指向本次返回的 `records`。

`health` 关联当前库的技能、带会话 ID 的读取和宿主记录。至少两个不同会话出现 S1 或明确 S2 时建议复查。两个事件在同一会话发生只说明有关联。窗口外至少 30 天没有新读取记录且历史可查时标记 `stale`，缺少可用历史时先检查采集。`--auto-recall` 新增匹配 `Read` 的 `PostToolUse` 钩子，核对当前库 `SKILL.md` 的真实路径后才记录读取。旧接线需重新预览和应用。仅召回描述、工具失败、普通文件和自动生成的索引不计入。此分析不会自动修改或退役技能。

`impact --examples` 输出示例。将它保存到仓库外的私有 JSON 文件，替换全部示例值，只对真实记录标记 `source` 为 `real`。每组 `taskId` 和 `round` 须唯一。同一任务需要同一初始条件下的 `baseline` 和 `candidate`，两侧使用相同 `model` 与 `acceptance`。记录实际验收结果 `passed`、人工纠正数 `corrections`、人工分钟 `humanMinutes` 和 `tokens`。`overhead` 填整批额外复盘和维护的分钟与 Token，不要重复计费。质量对比覆盖全部任务。纠正与成本只对两侧均通过的任务求差，再扣除全部额外开销。质量退化优先提示，双通过的独立任务不足三项标记样本不足，无双通过时差额为空。结果依赖输入真实性，不能证明因果关系。

### 自动召回与同类错误复发

```bash
nebis adapters --apply --tool zcode --auto-recall
nebis adapters --apply --tool zcode --auto-recall --write
nebis doctor
nebis recurrence p-20261214-001 --days 7 --json
```

第一条只预览，第二条在用户配置安装任务事件。先核对命令路径，使用稳定安装的 CLI，移动安装后重新接线。若选择 `--scope project`，请在预览和写入时都带上它，并在 ZCode 中审核工作区钩子。卸载用 `nebis adapters --uninstall --tool zcode --write`，作用域须与安装一致。安装不会授予信任。避免在同一项目同时安装两层。

`nebis recall --preview --task-type bugfix -- "修复订单导出"` 可只读查看分类、提示头开销和剩余预算。在 `recall` 中，`--task-type` 需搭配 `--preview`，优先于 `.nebis/config.json` 的 `RECALL_TASK_TYPE`（默认 `auto`）。`RECALL_TASK_BUDGETS` 按类别设置 `limit`、`maxBytes`、`maxTokens`。`simple-qa` 默认 1 条、384 字节、96 Token，`bugfix` 默认 3 条、768 字节、192 Token，`complex-dev` 和 `default` 继承全局限制。分类预算只能收紧全局上限，Token 按 UTF-8 字节数除以 4 向上取整。

自动匹配会过滤“为什么”“what is”等通用问句用语，保留 `CAN` 等全大写缩写。`recall --preview --json` 的 `decision.action` 表示注入（`inject`）或跳过（`skip`），`reason` 给出总体原因，`skipped` 按原因统计已检查但未选中的候选。达到条数上限即停止检查。普通 `recall` 仍按原词检索。

`UserPromptSubmit` 在提交任务时默认查询当前作用域，默认通过 `additionalContext` 返回最多 3 条完整资料，单次上限为 1024 字节和约 320 Token。按项目、宿主和会话分别计算过去 24 小时的累计上限，默认 2048 字节，每次注入的提示头也计入。曝光日志损坏导致预算无法核实时，自动注入暂停，仍可手动 `recall`。自动升级钩子遇到自定义包装命令时会停止写入，请先核对原命令。没有命中时静默。宿主会把这些资料发给当前模型，启用前确认该库可以用于该模型。自动召回不记作使用。`--tool claude-code` 也支持此选项，仍通过 `SessionEnd` 采集。ZCode 额外采集 `PostToolUseFailure` 和同会话已有工作后的明确纠正。新增事件只保留工具名和规范化文本的摘要指纹，不保存原始命令、错误或提示词。单独的 `Stop` 不具备同等能力。

将示例 ID 换成已合并或已回滚的本地提案。`recurrence` 默认比较合并前后各 7 天，必要时根据已过时间、回滚或替换时间对称缩短窗口。在相同项目、宿主及来源中精确匹配可核对的 S1 或明确 S2 引用。同一会话只算一次，后窗排除前窗出现的会话。`observed` 表示再次观测到，`not-observed` 表示有对照但未发现相同引用，`insufficient-data` 表示证据不足。措辞变化可能导致漏匹配，结果不能证明修改的因果效果。

### 任务开始前检索，完成后看趋势

```bash
nebis recall --limit 3 --json -- "订单导出 分页"
nebis outcomes --days 7 --tool opencode
```

在任务开始时用简短的模块名、错误名或技术词查询。`recall` 只读本地，按中文相邻双字和英文技术词匹配，记忆标签和技能名权重更高。`--limit` 可设 1 到 50。返回有效记忆和技能入口，按需打开 `file`，结合当前代码判断，历史案例只作参考。查询不调用团队网络服务，也不写使用记录。真实使用后才用 `nebis usage memory <id> --scope <project|user>` 记录。`--scope project` 或 `--scope user` 可限定单库。默认同名技能按项目、已配置的团队目录、用户、内置依次选择。用户库中标有其他项目来源的单项目记忆不会带入当前任务。

`reflect --compact --json` 保留批次摘要和一份 S1/S2 记录。`batch.records` 是快照总数，顶层 `records` 是筛选后的数组。无批次时仍返回 `due: false` 和记录数。省略 `--compact` 可重读完整批次。两种方式都可能打开批次并增加尝试次数，只读探测用 `status`。

宿主可用 `nebis reflect --compact --expect-batch ID [--expect-attempt N] --json` 限定已打开的批次。`N` 是读取前的尝试次数。批次不存在或不匹配时命令失败，不会新开批次或增加次数。先用 `nebis reflect-submit --check --json` 探测支持情况。若旧版 npm 安装不支持，请升级宿主实际调用的 CLI。

`nebis reflect-submit --scope user|project --json` 从标准输入读取 `{batchId, attempt, auto, drafts}`，其中 `batchId` 和 `attempt` 取自本次读取返回的 `batch.id` 和 `batch.attempts`。成功后批次已关闭，无需再执行 `reflect --done`。`auto: false` 留待人工审阅。仅在用户授权后传 `auto: true`，它只尝试合并本次提交中符合条件的新增记忆。普通 `reflect --done` 仍由 `AUTO_MERGE_MEMORY_ADD` 控制。

`doctor` 的 `queueByTool` 保留所有入队数。只有 `native-hook` 和 `plugin` 来源计入宿主的 `recorded`、`lastSeen` 和 `live`，手动上报及无来源的旧记录不证明接入成功。OpenCode 2.x 在插件进程中按轮次记录增量，1.x 保留原汇总方式。

`outcomes` 比较最近 N 天和前 N 天。每个窗口按宿主、项目、会话去重，计算出现过 S1 或明确 S2 纠正的会话占比。只统计原生钩子及插件来源。跨窗口会话在各自有记录的窗口内计数。Token 是已上报正数之和，附带记录覆盖数，缺失显示未知。采集范围、任务组合和保留时间都会影响趋势，不能据此推算节省工时。

`nebis recall --preview -- "任务关键词"` 只渲染自动注入的内容，不写曝光记录，便于启用前核对预算。自动注入会跳过低于 `RECALL_MIN_SCORE` 的弱匹配、任务里已经写出的要求、同一会话近 24 小时内已注入或已记录读取的版本，以及只差标点的近似主张。提示头、估算 Token 和字节上限都按宿主实际收到的内容计算，这些限制都不作用于手动 `recall`。

`nebis effects` 按版本只读列出注入次数、匹配会话中真正打开技能正文的数量，以及这些会话随后出现 S1 或明确 S2 的数量。曝光写入 `stats/recalls/<日期>.jsonl`，只含摘要后的会话、摘要后的项目、带版本的标识和字节数，不保存提示、主张或原始会话 ID；`gc` 按 `USAGE_RETENTION_DAYS` 清理。曝光不等于读取，后续信号只是关联。

`nebis insights [--days 30] [--impact pairs.json]` 默认提供只读汇总，覆盖重复问题、技能健康、知识效果、趋势窗口及最近至多三个提案的复发检查，按优先级给出下一步动作与证据，缺少数据时明确报告而不是当作零，且从不写入存储库。

`impact` 的每个 pair 还可带 `round`、`difficulty`（`standard` 或 `hard`）和 `knowledgeIds`。同一 `taskId` 用不同 `round` 重复才是重复测量：报告把独立任务数与配对轮数分开，先按任务取中位数，并标出各轮结论不一致的任务。`knowledgeIds` 每项可用 `@` 加 12 位小写十六进制固定版本；每轮恰好一个标识才做单条知识归因，多个只报共同曝光，缺字段表示未知而非未曝光。分组节省不扣维护费，整批开销仍只从全局 `netSaved` 扣一次。

`nebis recall --preview --tool zcode --session <id> -- "订单导出"` 只读预览指定会话的剩余额度和筛选结果。省略会话 ID 时按新会话预览。`nebis effects --json` 中的 `fixedBytes` 是所有提示头的总字节数。`failedSessions` 和 `correctedSessions` 按曝光后统计，`postReadSessions` 只统计同版本实际读取后还有观测的会话，`postReadFlaggedSessions` 对其中发生失败或明确纠正的会话去重。

`nebis insights --impact pairs.json` 汇总质量、样本覆盖和成本。带 `round`、`difficulty` 或 `knowledgeIds` 的配对报告还会通过 `breakdown.overall.allRuns` 列出两组所有尝试的开销，包括失败轮。`tokens.netSaved` 只比较双通过轮并扣一次维护成本。全量消耗差不能直接解释为节省。

`analytics` 的 `proposals.mergedInWindow` 按合并时间计数，`replay.window` 排除未评分基线、执行或解析失败。原有累计状态桶和回放判定仍保留。Ledger 缺少窗口字段时标记 `not-carried`。


存储库在导出之前是惰性的。`nebis export --write` 会把存储库中的每个技能符号链接到已检测到的工具的技能目录中，外加通用的 `.agents/skills`，并把合并后的记忆渲染为一个生成的 `nebis-memory` 技能。它会像任何手写的技能一样被发现。

除非给出 `--write`，否则导出是试运行。已存在的真实目录视为冲突，绝不会被覆盖。`nebis export --uninstall --write` 只移除它自己拥有的符号链接。这一步让学到的技能或记忆可供下一次普通会话使用，而它之所以需要显式执行，是因为它会写到存储库之外。

读取由 `nebis usage` 记录，DSH 适配器会自己记录技能读取。它认得两种意味着“读了一个技能”的形态——成功返回的 `skill` 工具调用，以及 `source.kind` 为 `skill-invocation` 的用户消息——并在回合结束时于**会话自己的工作目录**里运行 `nebis usage skill <名字…> --session <id> --any-scope`。`--any-scope` 会把每个名字记进持有它的那个存储库（先看解析出的作用域，再看另一个），并报出两个存储库里都没有的名字，因为适配器没法像人一样补一个 `--scope`。适配器还会带上 `--tool` 和 `--source plugin`：没有来源的读取不算采纳证据，Knowledge impact 会把它排除在外，而循环里没有任何别的步骤能把它补回来。人自己敲这条命令时不必带这两项，得到的就是一行普通读取记录。这里 `--source` 只接受 `plugin` 或 `agent`——`native-hook` 由 `nebis hook` 写入，否则手工调用就能把自己冒充成宿主观测，传 `native-hook` 会以 2 退出。技能目录不是读取，失败的调用什么也没加载。

## 它度量什么

`nebis analytics` 报告这一循环在某个窗口内实际产出了什么——按工具分列的记录、其中有多少带可学习的信号、批次数以及其中有多少以空批次收尾、被接受与被拒绝的提案数（以及有多少需要 `--force`）、回放的判定结果以及其中有多少在沙箱中运行、记忆主张在其生命周期中处于什么位置。有三个小节回答一个总量回答不了的问题：

- **技能有效性**——按技能列出：有多少次合并产生了它、合并*之后*它被读过多少次、它是否被回滚、以及它是否在 T+7 窗口下变得陈旧。一个没人读、也没人回滚的技能，正是预算要约束的隐性成本。
- **智能体**——按工具列出：记录数、其中有多少可学习、被丢弃的轮次，以及该适配器的验证级别，于是“哪个智能体的数据可信”成了一个数字，而不是一种看法。
- **趋势**——同样的计数按周分列，因为“它是否在变好”与“总量是多少”是两个不同的问题。

另外两个小节回答单窗口回答不了的长期问题：

- **同期群（cohorts）**——把已合并的技能变更按采纳月份分组，给出有多少个在其合并*之后*被读过（以及首次被读的天数中位数）、有多少个仍是当前生效的正文、有多少个已被替换、有多少个被回滚。一个被读过且仍生效的同期群说明它站住了；一个大多被替换的没有站住，而任何总量都看不出来。
- **衰减（decay）**——每个技能距离上次被读已过去多少天，按 `≤30d` / `31–90d` / `>90d` / 从未 分桶。一条一个季度都没人打开过的规则，要么是问题已解决，要么是已经死了，而无论哪种，它都还在占用上下文。

两者的范围都受使用日志目前还保留多少限制，并且会明确说明：那里的空缺读作“未被保留”，绝不会读成“什么也没发生”。

这份 JSON 是一份**采集格式**，而不只是输出：`nebis analytics --schema` 会打印 schema，其中每个节点都带有合并规则（`sum`、`union`、`ratio`、`derived`、`not-aggregated` 等），报告还会说明自己是哪个存储库、哪台机器、哪个内核产出的。收集方读取多台机器的报告，回答单个存储库回答不了的问题——并点明四个陷阱：绝不平均比率、绝不把两台机器的技能数相加（要合并的是 `skills.names[]`，旁边的计数都是单机的）、按同一个时钟重算衰减分桶、绝不混合窗口。契约见 [references/analytics-format.md](packages/skill/skills/nebis/references/analytics-format.md)。

`analytics --days` 接受 1 到 3650 的十进制整数，非法值以退出码 2 拒绝。

加上 `--projects a,b` 时，它还会列出在这些存储库中至少两个里出现过、且尚未进入用户存储库的主张：即 `nebis promote` 会处理的那批候选，以只读方式算出。它只读本地文件，因此它是审计所要的团队分析在本地的那一半；另一半也在本仓库里——`@nebis/ledger` 把这些文档从多台机器合并成一份离线、可审计的团队账本，`nebis-ledger render --from ./reports --out team.html` 再把它变成一个可以带走的页面。汇总刻意留在内核之外：它只读文件、不开端口，CI 可以挨着存储库直接跑。每个计数都标明自己的窗口，因为文件会被清理。

## 提升

`nebis promote --projects <rootA>,<rootB> --write` 会把在至少两个项目存储库中出现的完全一致的主张提升到用户存储库。默认是试运行；内核用 `shouldPromote()` 统计去重后的项目根，而不询问模型。已经存在于用户作用域的主张会被跳过。

归档到项目存储库的记录会标上该项目的标签，而不是负载所声称该轮次运行的位置。两者可能不一致（钩子接线时用了不同的工作目录），而一个位于 `repo` 存储库内却声称 `project: other` 的队列文件自相矛盾。`cwd` 仍记录真实位置，而在**用户**存储库中，负载里的项目会作为来源证明保留下来，因为该存储库聚合了所有仓库。

项目根在计数前会先规范化，因此用两种写法（`/tmp/x` 与 `/private/tmp/x`，或一条 `..` 路径）到达的同一个存储库仍是一个项目——“在两个项目中出现”的规则无法由单个存储库满足。

人类回滚（或退役）过的主张会保持该状态：`promote` 会跳过它并报告 `already-rolled_back-in-user-scope`。若非如此，下一次 promote 运行就会把 `audit --rollback` 刚刚移除的东西原样复活。`--force` 则是有意重新提升。

## 保留

`nebis gc` 默认执行试运行；`--write` 会删除早于 `QUEUE_RETENTION_DAYS` 的队列文件，为每个技能保留最新的 `VERSION_RETENTION` 个版本文件，清理旧的回放运行、已关闭的批次与报告，并重写 `usage.jsonl` 以丢弃早于 `USAGE_RETENTION_DAYS` 的记录。技能、记忆与处于打开状态的 `batch.json` 永远不会被 gc 删除。当某个已合并或待处理的提案把某个版本文件记为 `beforeHash`，或某条账本条目把它记为 `before` 时，该版本文件也会被保留：保留策略绝不能悄悄把一次可回滚的合并变成不可回滚的合并。`afterHash` 不固定任何东西——它描述的是当前生效的正文，因此不需要保留副本——而由于账本为每次写入都记录了 `after`，若把这些也固定下来，`VERSION_RETENTION` 就会变成一个只要存储库有过任何历史就永远无法清理的旋钮。

`ledger.jsonl` 本身没有保留策略：它是审计线索，也是 `gc` 用来查找遗留回滚目标的依据。它始终保持只追加。
回放运行同理，但有一个限制：被**待处理或已合并**提案引用的运行会被保留，因为删除它会使一项生效改动背后的证据变成没人能读的文件。已拒绝与已回滚的提案不固定任何东西——这两类从不被清理，所以若固定它们的运行，就意味着只要存储库有过历史，就再没有运行会过期。

`init` 只创建内核会写入的目录。`reports/` 不在其列：内核里没有任何东西会产出报告，因此只有当某个工具或人往那里放了东西，该目录才会出现——而一旦出现，`gc` 就按 `REPORT_RETENTION_DAYS` 清理它。

该时间窗口覆盖的是**直接位于 `reports/` 内的文件**。以 bundle 形式写在子目录里的报告不会被清理，因为 `gc` 只删除文件，不会删掉某个工具管理的目录树；`gc` 会点名这些目录，而不是把整个目录都算作受管（`1 directory in reports/ is not pruned`）。

`stats/daily.jsonl` 是另一个例外，而它之所以存在正是因为保留策略。`gc` 是唯一知道
“什么即将被删除”的代码，因此在删掉一个队列日、一次回放运行、一个已关闭批次或一份报告
之前，它会把那个文件里装了什么追加记下来：多少轮次、多少可学、多少批次产出了东西。
纯计数，绝不含身份——被删掉的成员关系正是保留策略要求移除的，留在这里等于换个名字把删除
撤销。它是机器本地的（机器本地 `.gitignore` 条目 `stats/`），也是“比保留期更早的窗口”
还能被描述的唯一原因：写下它的那次运行，正是原本会销毁它的那次。整行写在文件消失**之后**，
从不提前，因此两次之间崩溃会少记一天（报告比实际少），而不是在下次运行时把同一天重复
计数（报告比实际多）——而报告在能察觉时会点明这个差别。

## 审计线索

`ledger.jsonl` 只追加，并记录每一次改变存储库的写入：`skill:write`（带 `reason`，例如 `proposal:<id>`、`memory-export`、`restore:<hash>`）、`proposal:<bucket>`、`memory:amend` / `memory:retire` / `memory:promote`、`batch:pruned` 与 `hook:dropped`。提升过去是唯一不留下任何东西的写入路径，因此“这是何时学到的、来自哪些仓库”只能从文件的 mtime 还原；现在它会带上主张、条目 id 与贡献来源的根目录。

`status` 的 `lastRecorded` 与 `doctor` 中按适配器给出的 `lastSeen` 是同一个量——保留队列中最新的 `ts`——只是分别按整个存储库和按适配器计算。

## 循环本身的可观测性

`doctor` 为存储库与适配器回答“是否出了问题”；现在它也为循环回答这个问题。一个无法拿到自己轮次的 `hook`——锁被占用、存储库只读、接线的命令有拼写错误——会在宿主的流上静默跳过，这是对的，但过去它也不会在存储库里留下任何东西：三个被丢弃的轮次与一把卡死的锁，和一个空闲的仓库无法区分。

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

这些丢弃记录行存放在 `ledger.jsonl` 里，而该文件没有保留策略：20 000 行是 2.6 MB，`status` 仍为 0.02 s、`doctor` 仍为 0.05 s，因此其增长受与账本其余部分相同的假设约束（审计线索值得占用这些字节）。

## 把循环看成一个漏斗

`analytics` 回答“多少”，`report` 回答“断在哪一步”：它把四个阶段放进同一个地方
——采集、可学、反思、闸门、消费——因为它们分别住在四个文件家族里（队列、批次、提案、
使用记录），彼此只共享一个 id。

    capture      412 turns  ·  63 learnable (15.3%)  ·  2 dropped (lock-timeout 2)
    reflection     9 batches  ·  8 productive, 1 empty  ·  21 proposals filed
    gate          21 filed  ·  14 merged (66.7%)  ·  forced 1  ·  5 rejected  ·  2 rolled back
                  pending 2  ·  would pass now 1  ·  refused 1
    consumption    6 skills  ·  4 read (66.7%)  ·  2 never read  ·  memory 3 active

三条性质是承重的，每一条都对应这条命令要防住的一种失败：

- **屏幕上每个数字都在 `--json` 里。** 文本是那份载荷的一种画法，绝不是第二次计算：
  两个互相矛盾的数比一个数更糟。
- **被清理掉的窗口不等于空窗口。** 保留策略会删掉队列日、回放运行与已关闭的批次；
  `coverage` 说明请求的窗口里哪一段仍被完整保留，没保留的部分被点名为“下界”，而不是
  打印成 0。
- **拒绝按“哪种不”分桶。** `expected`（度量过、没过线，属正常筛选）、`defect`（证据或
  目标对不上，是流程问题）、`policy`（结构性规则，`--force` 也带不过去）。
  `below-noise-floor(delta=0.03, 2σ=0.08)` 与同一拒绝的第二次运行是同一个码，所以这张
  表能数。

载荷里还带着正处在循环中间的人需要的两样东西：`reflection.batch` 是此刻打开着的那个
批次（它装了多少条记录、`nebis reflect` 在它上面跑过几次、已经产出了多少条提案——也就是
`reflect --done` 随后记为 `produced` 的那个数），`gate.recent` 是闸门在这个窗口里裁决了
什么，最新在前，截到 10 条并数出剩下的。

待处理提案用的是 `proposal accept` 自己的两个判定（`classify` 与 `passesGate`），所以
“现在会过”就是那条命令会给的答案，而不是估计。`report --json` 是 `nebis.report` v1，
且**刻意不可合并**：它的明细是身份级的，而团队层聚合正是为了不合并身份。

`trace <ref>` 沿着一个 id 走完全程。提案：它引用的会话（队列是否还留着它们、它们是否
真的产生过那个信号）、账本行、它变成的记忆行或技能正文、以及被读过几次。技能：哪一层
胜出、被遮蔽因而永不加载的副本、每个已存储版本及其写入它的提案、以及读取次数。会话：
它产生的轮次、它们开启的批次、以及引用它的提案。被保留策略删掉的一环会作为“缺口”打印
出来，并点名删掉它的那个窗口——一条无声中断的链读起来像“没有证据”，而那正是存储库所说
的反面。

这两个命令都只读、不取锁：它们是另一个人在写的时候，你打开来看的东西。

[DSH 面板](packages/dsh/README.zh-CN.md) 展示这份报告，按阶段标出漏记、损坏的批次文件和强制合并，列出记忆状态、待审判定、拒绝原因与最近处理。可按提案 ID、技能名或会话 ID 追溯来源。点「审阅」核对主张、变更、证据、回放测量、正文和命令，再用 `proposal accept` 逐条合并。面板不提供 `--force` 或批量批准。宿主用 `fs.watch` 监视存储库。页面可见时通常每 1.5 秒轮询修订号和复盘状态，修订号或语言变化时刷新报告，无法监视时定期刷新。

快捷操作可查看今日概况、检查 DSH、搜索经验和预览导出。默认点击「立即复盘」才发起模型请求。DSH 在独立的无工具上下文中把精简记录发给配置的模型，消耗模型额度。成功提交后批次关闭，提案留待人工审阅。用户确认开启全自动后，插件只接管已打开且未处理的批次，不会为未达阈值的记录新开批次。默认每天最多 3 次，连续失败 2 次暂停，可调整上限、暂停或切回人工。无需额外守护进程。

自动审核未通过的提案交给人工。只有 DSH 的 `nebis-memory` 新建或更新且无冲突时才会自动导出。其他技能、移除和冲突需人工预览处理。操作历史只允许撤销可回滚的新增记忆，须填写理由，撤销后手动更新 DSH。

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
| `batch.json` | `record` 将其视为“没有打开的批次”并说明这一点；下次打开批次时该文件会被修复 |
| `usage.jsonl` | 可读的行会被使用，该文件会被点名，而 `audit` 不会报告任何陈旧项——“未被使用”无法证明 |
| `proposals/{pending,merged,rejected,rolled_back}/*.json` | 跳过，并在 `proposal list`/`show`/`doctor`/`audit` 中点名；`gc` 停止清理 |
| `replay/{tasks,runs}/*.json` | 跳过并点名；可读的那些仍会被列出并运行 |
| `stats/daily.jsonl` | 能解析的行照常使用，该文件会被点名；`report` 会说“保留窗口之前的历史未知”，而不是把它数成 0 |
| `config.json` | 跳过，所有阈值取默认值，并由 `status`、`doctor` 与 `record` 报告 |
| `SKILL.md` | 不会损坏，但正文超过 256 KiB 或不是有效 UTF-8 时，`export` 会拒绝并由 `doctor` 报告 |

未解决的 `git merge` 与写入撕裂是两种不同的故障：文件并不短，它装着两个版本以及两者之间的标记。内核会照实点名——`a git merge conflict is left in this file (<<<<<<< at line N)`——而不是报告 `Unexpected token '<'`，并且 `doctor` 会把每个冲突文件只列一次（`defects.mergeConflicts`），这样同一次合并就不会再被算作“不可读的记忆”或“不可用的技能”。有冲突的技能**不会被导出**：正文可以解码，其第一个 frontmatter 块甚至能解析，所以过去链接照样会被创建，智能体把两边都当成规则读了。技能正文里一个围栏形式的冲突示例是合法的，不计入——只统计 ``` 围栏之外的标记。

`doctor` 还会把项目 `.nebis/.gitignore` 缺少某个机器本地条目（`defects.ignoreDrift`）报告为一条提示，而不是故障：在新条目加入之前创建的存储库会保留它原来的文件，于是下一次 `git add -A` 可能把计数器或队列提交上去。`nebis init` 会补上缺失的内容。

这种区分背后的规则是：当丢失某个文件不会让内核声称不实之事时，该文件才可以被跳过。跳过一行队列记录只是丢失一次观测；跳过一处配置拼写错误，除了一点意外之外什么也不丢失。把撕裂的 `memory.jsonl` 当作空、或把撕裂的计数器当作零，会让内核报告一个它无法核实的状态——这就是那两者选择拒绝的原因。

## 可靠性

下面每一条都是代码强制执行的行为，而不是意图。每条都点名它防住的那次失败。

### 锁、写入与崩溃

- `record`、`reflect`、`propose`、`promote --write`、`export --write`、`versions --restore` 以及 `proposal accept/reject/rollback` 都会获取按存储库划分的锁，因此并发会话既不会丢失计数器自增、超出待处理上限，也不会把同一份提案应用两次。`audit --rollback` 会报告失败的条目，并继续处理其余各项。
- JSON 与 `SKILL.md` 的写入会先落到临时文件再重命名；崩溃之后留下的要么是旧文件、要么是新文件，而不会是截断的文件。
- 一个提案 id 只能存在于一个桶里。中断的桶迁移可能留下重复项，因此 `propose` 和 `proposal accept` 会拒绝已经定论的 id —— 重放一次 accept 无法把改动应用两次。
- 意外失败会打印一行，包含原因和 `set NEBIS_DEBUG=1 to see the stack trace`；默认绝不倾倒调用栈。`NEBIS_DEBUG=1` 可以把它恢复出来。
- 如果存储库无法写入（只读、磁盘已满），`proposal accept` 会带着原因以退出码 2 结束，并说明它停在哪一步。技能正文会先被放回，所以修好存储库后重试是安全的。记忆条目是追加式的、没有逆操作：那一行会说明改动已经写入，再跑一次会再应用一遍。同样的失败过去会打印一段 Node 调用栈。

### 什么算证据

- 证据被限制在可校验的范围内：`session` 最多 128 个字符（记录不会存更长的值，所以更长的 id 指认不了任何一条记录），`step` 从 0 到 100000，且最多 20 条。若不设上限，这份列表就成了看起来详尽、实际没多说任何东西的手段。
- 证据条目按 `session`+`step`+`signal` 唯一：同一次观察不能列两遍来显得更有支撑。重复项会在 `propose` 阶段被拒绝，并给出原本那条的序号。
- `confidence` 只能是 `low`、`medium` 或 `high`。未知词过去会被排成 `undefined`，于是 `confidence: "very-high"` 绕过了 `MIN_CONFIDENCE` 升级；现在 `classify` 也把未知词当作最低档，所以手写的提案同样绕不过去。
- `--force` 只覆盖风险和回放闸门。技能正文自提案以来发生变化、记忆主张发生变化，以及目标触及规则的改动，仍然会被拒绝 —— 哈希围栏正是让人工编辑变得安全的东西，因此一个参数不能跳过它。
- 计数器（`tokens.in/out`、`files_written`）取非负安全整数或零：负数或 1e308 这样的值会被丢弃，而不是累加进一个读起来毫无意义的总数。
- 提案在写入时会记录 `ts`（schema 一直写着这个字段，却没有任何地方给它赋值），并且 `proposal show` 会打印 `created`/`applied`。两个从来只装着空值的字段被删掉了：`replay.cases`（恒为 1，暗示存在一个实际并不存在的多用例运行器）和账本里的 `scopeOfChange`（抄自一个无人赋值的 `changeScope`）。
- 超过 128 个字符的会话 id 会被缩短，而不是被改名：`slice(0, 128)` 会把两个共享前缀的 id —— 带命名空间的 id 正是这个样子 —— 变成同一个会话，而证据是绑定在会话 id 上的。截断保留前 119 个字符，再加上整个值的 8 字符摘要。
- `project` 由内核从 `cwd` 推导。负载或提案里若写了另一个仓库会被忽略，因此 `memory.jsonl` 无法声称某条主张来自它从未运行过的地方。
- `hook` 遇到未知工具、重复选项或解析错误会跳过，退出码为 0。加 `--json` 可查看 `queued: false` 和原因。`record --tool` 仍以 2 拒绝未知工具。
- 超过 32 MiB 的转录文本只从尾部读取，记录会以 `unknown` 而不是 `success` 归档：干净的尾部说明不了它从未读过的头部。
- 同一处纠正按其文本只计一次。Claude 会在 `api-request-blob` 条目里重发提示历史，所以同一句“不对，重做”会在一份转录文本里出现多次。
- 纠正必须跟在一次智能体动作之后。会话的第一条消息是需求本身，而“别动共享 DTO，只改当前模块”这类话一度被判成用户在纠正尚未发生的工作 —— 于是在之后每次反思都要读的数据里留下一个虚假的 S2。Claude 和通用转录文本的读取器，以及两个插件的摘要器，现在都要求该消息之前存在一个助手轮次或一条工具结果；DSH 插件则要求会话已经完成过一个轮次，因为它的事件切片从轮次边界开始。若一个会话除首条消息之外用户再没说过别的，就不会产生 S2，这是保守的方向：漏掉一次纠正只损失一次观察，而捏造一次纠正会给循环喂进一条没人要求过的规则。
- 既没有用户轮次也没有工具输出的转录文本同样记为 `unknown`。ZCode 的 `transcript_path` 里只有助手的最后一条消息，仅用 `Stop` 时不能据此判断 S1/S2。完整任务接线会从独立事件采集。

### 损坏与无法读取的文件

- `gc` 会说明哪个目录读不了、哪个文件删不掉。此前一刀切的 `catch { return [] }` 让读不了的目录、不存在的目录和空目录变得一模一样：一次被权限挡住的运行会报告 `versions: 0`，看起来与一次无内容可清理的运行完全相同。
- 无法解析的 `config.json` 会被跳过，以免一个笔误搞垮整个 CLI，但并不静默：每个阈值都回退到默认值，`status`/`doctor` 会指出该文件（`status.configErrors`、`doctor.defects.unparsableConfig`）。
- 损坏的 `replay/tasks/*.json` 或 `replay/runs/*.json` 会被跳过并点名，而不会让 `replay` 失败；可读的条目仍然能列出、也仍然能运行。
- 损坏的 `counter.json` 会在 `record` 时自愈，而对 `status`/`reflect` 依然是致命错误。计数器是派生状态 —— 队列才是实际发生之事的记录，而 `bumpCounter` 会整体重写该文件 —— 所以拿它堵住循环的前门是笔错误的取舍；`record` 从 0 重新开始，并说明这一点（`the reflection counter restarted at 0`）。`status` 和 `reflect` 仍会大声拒绝，因为在那里把损坏的计数器读作零会悄无声息地跳过一次反思。
- 含不可读行的 `memory.jsonl` 会导致两种不同的处理：`status`/`audit`/`proposal list`/`doctor` 继续工作并报告该文件，但 `export --write` **拒绝**从它生成 `nebis-memory`。`doctor` 过去报告得太晚 —— 它会崩在正需要它诊断的那个文件上（现在是 `defects.unreadableMemory`，预算按能解析的部分计算），而 `usage memory <id>` 在无法读文件核对时会声称该 id 不存在；现在它以 `3` 拒绝并说明原因。一个静默省略某条主张而生成的技能，比完全不刷新更糟 —— 智能体会继续遵循一套有洞的规则。
- 损坏的 `batch.json` 不会让一次入库失败：那时记录已经入队，失败只会招来一次重试，把同一条记录排两次队。它会被报告出来，按“没有打开的批次”处理，并在下次打开批次时自愈（文件会被整体重写）。
- 损坏的 `ledger.jsonl` 会让 `gc` 停止清理版本和回放运行，因为账本是回滚目标的兜底来源 —— 账本读不了，就无法证明任何东西可以安全删除。
- 损坏的 `usage.jsonl` 不会把 `audit`、`usage` 和 `gc` 一起废掉。可读的行会被使用，文件会被点名，而 `audit` 不再把任何东西判为陈旧 —— 日志读不了时，“未被使用”是无法证明的。`gc` 会跳过使用记录的保留清理，而不是用恰好能解析出来的行重写日志。
- 损坏的 `counter.json` / `batch.json` 会被当作错误报告。损坏的**提案文件**则不同：过去一个损坏的文件就能让 `proposal list`、`proposal show` 和 `doctor` 彻底失效。现在它会被跳过并点名（JSON 里是 `unreadable`，文本里是一行 `WARNING`），可读的提案仍然能列出，并且在任何提案不可读时 `gc` 会拒绝清理版本或回放运行 —— 一份损坏的合并记录可能是唯一知道某次回滚需要哪个版本的东西。它绝不会被静默当作空存储库处理。

### 技能、版本与作用域

- `.nebis/skills` 里用符号链接接入的技能目录会像真实目录一样被列出并导出，而这正是 `readSkill` 原本就假定的行为。
- `versions` 只列出 12 位十六进制的哈希，因为只有这种哈希 `--restore` 才接受；过去一个混进来的 `nothex.md` 会显示成一个永远无法恢复的版本。
- `versions` 对从更宽作用域继承来的技能也会明确说明：它指出持有该技能的作用域，以及能找到它的那个参数。
- 从更宽作用域继承来的技能也会被明确指出：在项目里对用户作用域技能执行 `amend` 时，会提示你用 `--scope user` 重新执行；而一个会遮蔽它的 `add` 会升级为 `shadows-<scope>-skill`，而不是悄悄覆盖它。

### 导出与链接

- `export --write` 会校验每条新链接都能解析，并在技能于规划与写入之间消失时把它移除，因此与“记忆被清空”的竞态不会留下指向虚无的链接。
- `export --write` 会基于**真实的**父目录计算相对链接，因此共享的工具目录（`.agents/skills -> /shared`）能得到一条可解析的链接。此前链接是相对字面路径计算的，指向了虚无，而 `planExport` 随后又把自己写的链接称作冲突，`--uninstall` 也拒绝移除它。
- `export --write` 会清理存储库技能已消失的链接（清空记忆会移除 `nebis-memory`），并且绝不碰指向存储库之外的链接。

### 适配器与接线

- 钩子条目按命令形态识别，包括 `--command 'node /abs/nebis.mjs record'`；重复应用是幂等的，卸载时会移除它。
- 接线会写入解析后的绝对命令路径（含空格时加引号），且 `resolveOnPath` 在 Windows 上遵循 `PATHEXT`。
- `doctor` 和 `adapters --apply` 看的是同一批路径：`adapters` 安装的 opencode 插件文件（`.opencode/plugin/nebis.js`）也正是 `doctor` 检查的对象，所以不会出现一个刚写完、另一个却称其缺失的情况。在结论中，产出的记录压过文件缺失：适配器确实运行过的证据胜过关于配置的推断。
- `doctor` 会检查插件清单文件与目录；第三方的 `nebis-adapter.json` 包会与六个内置项并列列出。它还会报告描述 token 预算、生成的记忆技能预算，以及一个已打开的反思批次等待了多久 —— 批次不会自行过期。
- ZCode 的接线使用已验证的 `hooks.events.Stop` 形态，并保留显式写出的 `hooks.enabled:false`；卸载会移除空的外层包裹。
- `adapters --apply` 会把 opencode 插件作为一个文件安装（`.opencode/plugin/nebis.js` 或 `~/.config/opencode/plugin/nebis.js`），并把解析后的内核路径固化进去。重复应用是幂等的，`--uninstall` 只移除带有 `nebis-plugin` 标记的文件，该路径上手写的文件则原样保留。
- Claude Code 2.1.332 曾用一个真实的 `claude -p` 项目 `SessionEnd` 钩子跑通：钩子以真实会话 id 记录下 `tool=claude-code`，随后 `adapters --uninstall` 将其移除。伪造钩子的端到端测试仍留在冒烟测试套件中。
- Codex 自带的 `codex app-server` 的 `hooks/list` 方法，是不消耗模型轮次就能确认接线的最省事办法：它返回解析后的事件、handler 类型、超时、来源和信任状态。它没有提供授予信任的方式 —— 那条路要走交互式的 `/hooks` 流程。
- `@nebis/opencode` 曾在 opencode 1.19.6 上跑过，并在 2.5.0 上重测（`{ id, setup }`、`event.subscribe`、`session.context`）；1.x 的 `server()` 路径保留，但不再重测。促成了代码修改的真实发现：`Plugin` 是异步的，`session.messages` 接受 `{ path: { id } }` 并返回 `{ data: [{ info, parts }] }`，而非零的 bash 退出是 `status: "completed"` 加 `metadata.exit`，不是 `"error"`。

### 各个视图报告什么

- `doctor` 会标记那些引用的回放运行已不存在的待处理提案（`pendingMissingReplay`）。否则唯一的症状是 accept 时的 `replay-run-missing`，而它并没有说明文件被删除了。
- `proposal list` 和 `doctor` 都不会假装其他作用域是空的：当前作用域之外的待处理积压在两者中都会被计入，因为从项目内部看，一个卡在 `user` 里的循环和一个闲置的循环看起来一模一样。
- `status` 会把适配器实际报告过的 token 用量（`tokens.in` / `tokens.out`）累加起来，并说明这个总数是有界的：`tokens: 3000 in / 1500 out since 2026-12-02 — totals cover the retained queue window only; pruned records are not included`。`gc` 按 `QUEUE_RETENTION_DAYS` 清理队列，所以一次清理后总和会从 6000 掉到 3000，而没有任何说明 —— 当成累计总量来读，那就是在说谎。JSON 里带有 `from`、`windowDays` 和同样的 `note`，而且这行文字在文本视图中确实存在（该字段过去只出现在 JSON 里）。opencode 会按消息报告用量，Codex 的转录文本带有累计总量，Claude 的 `cost-state` 带有按模型的总量；其余适配器一律记录为零，而零的意思是“未报告”，不是“免费”。
- `status` 会分别统计活跃主张（`memory`）和历史（`memoryRows`）；已回滚的行不再看起来像一条你还拥有的主张。
- `proposal list` 会说明你正在把多个要走闸门的提案放在一起读：每一个都是对着自己那一次运行单独判的，所以三个并不是三个独立的发现。它只给一句话而不去修正阈值，因为样本量各不相同，硬造一个族错误率只会是假精确；闸门本身没有变，`--json` 里同样的提醒在 `notes`。
- `proposal show` 会点名一种它确实能从测量里分辨出来的卡片形状：`baseline.cmd` 与 `candidate.cmd` 是同一个字符串的卡片，关于这次改动什么都没测。它只说到这里 —— 命令有没有*读过*那个产物是卡片判断不了的（`measuredCommands`），所以不会给出更强的断言。

## 已知局限

这里没有任何一条是"以后会做"的承诺。大多数是决定：一条设计边界，以及内核跨不过它时
改用什么办法。

### 闸门与什么可以被合并

- **自动合并范围很窄，且需要显式开启。** 当 `AUTO_MERGE_MEMORY_ADD: false`（默认值）时，普通 `reflect --done` 不会自动采纳提案；设为 `true` 时，`reflect --done` 只能采纳 `confidence: high` 且被引用的证据同样撑得起（四个观察且带机械信号，或三个观察加第二个仓库）的记忆 `add`，并且低风险、无升级、每个被引用的会话都被观察到过 —— 记为一次强制合并 `auto-merge`，由 `audit` 发现。证据撑不起的声明会被跳过并记为 `confidence-not-earned(<推导值>)`。技能、修正和退役永远不会自动合并。`nebis audit` 会报告陈旧合并，但不会删除它们。
- 普通卡的全零基线会标记 `baselineUnscored`，采纳时拒绝。历史记录缺少标记时，按逐次得分或退出码通过数核验。`artifact-stdin` 允许有有效回执的零通过基线。
- 失败命令打印出的数字不算测量。`echo 99; exit 1` 每次都拿到 99 分，于是一个从未成功过的候选也能过闸门；现在 `number` 运行会记录 `runError: non-zero-exit(N)`（或 `terminated-by-signal`），运行记录写 `command-failed(...)`，闸门会以这个名字拒绝它。若某张卡片的指标确实能在非零退出下成立，可以用 `score.allow_nonzero_exit: true` 显式开启。
- 置信度有两半，而且它们不是同一件事。提案里的 `confidence` 词是作者自己贴的标签，`MIN_CONFIDENCE` 阈值读的就是它：写下 `high` 的提案就能越过默认门槛，所以这个阈值只是决定走哪条复核路径，而不是证明什么。`audit` 显示的数字由主张引用的东西推导（观察最多算四条、其中是否有机械信号 `S1` 而非人的纠正、该主张是否在两个及以上仓库里被独立看到过），并且从不读那个词。在没有人看着的地方——`AUTO_MERGE_MEMORY_ADD`——推导出的词也必须是 `high`，声明高于证据所能支撑的会被跳过并记为 `confidence-not-earned(<推导值>)`。有人参与的 `accept` 仍然接受声明的词，因为那正是有人在读。
- 证据要对照存储库实际看到过的东西来校验。引用队列从未观察到的会话的提案会升级（`evidence-not-observed(<session>)`），引用了该会话从未产生的信号的提案同样会升级（`evidence-signal-unobserved(s1:S2)`）—— 同一类过度声称，只是低了一层 —— 依赖一个不存在的会话的主张是编造的证据，不是有力的证据。队列为空时内核无法替哪一方背书，现在会以 `evidence-unverifiable(<sessions>)` 升级，而不是保持沉默：沉默会被读成背书，而且它让提案的风险取决于无关数据——同一份证据在空库上是 `low`，只要出现一条无关记录就变成 `high`。这个码刻意不用 `evidence-not-observed`，后者说的是队列看到了别的流量而不是这个会话。两个作用域的会话都算数，时间戳不可读的行仍然能为其会话背书。
- 每个提案桶都会记录它何时被决定：`appliedAt`（已合并）、`rejectedAt`、`rolledBackAt` —— 由 `moveProposal` 自己盖上，因为有七处调用会把提案移到 `rejected`，而一个每个调用方都必须记得的字段，就是第八个调用方会忘掉的字段。`proposal show` 会打印适用的那个，所以“这是什么时候定的”不再需要查账本。
- `proposal accept` 会说明它刚写入的技能在当前仓库里被遮蔽了（`shadowWarning` / 一行 `WARNING:`）。遮蔽的副本可能在提案等待期间出现，所以提案阶段的 `shadows-<scope>-skill` 升级覆盖不到；没有这一点，一个用户作用域技能可能被接受进一个本仓库永远不会读取的位置。
- 同一个主张或技能反复被拒是循环，不是洞见。`propose` 会统计**同一主体**在审计窗口（`AUTO_MERGE_ROLLBACK_DAYS`）内被拒的次数，达到三次即升级（`repeat-rejected(n)`），于是数字在任何人重读正文之前就已经进了 `proposal list`。主体在技能提案里是技能名，在记忆提案里是主张文本：记忆提案的 `target` 一律是字面量 `memory.jsonl`，按 target 计数会让三条无关主张把第四条全新的主张升成高风险——而记忆 `add` 正是应该保持增量、低风险的那类改动。时间解析不出来的拒绝记录不计入：一份没有日期的旧副本既无法证明它很近，猜一下要么掩盖了一次重复、要么凭空造出一次。

### 回放

- **重复运行是选择，不是测量。** `replay run` 每次写一条新运行，而闸门只读提案引用的那一条：跑到某一次出现 `improved` 再引用它，是挑结果。零效应下每多跑一次，偶然通过的概率就上升一档（3+3 样本时单次约 5.8%）。现在每条运行都记录它属于「同一次测量」的第几次尝试，引用第一次之后的运行会升级为高风险（`run-selected(k/n)`）交给人。一次测量由卡片的 **id**、候选正文与基线正文共同确定，而**不是**卡片的文本：加一个注释字段就会改变哈希却不改变实际跑的东西，于是「改一个字段就重置」的计数只能挡住手滑。因此改卡片仍然算同一次测量，写一张**新卡**才算新的测量——但**复制**一张卡不管用：第二张卡若命令、计分、样本量、执行器与工作目录都和另一张一致，那就是同一次测量换了个名字，会升级（`card-copy(<cards>)`）。两张卡测同一个正文只有在测**不同**东西时才正当，那种情况只报告不升级：`proposal list` 会标出被多张卡测过的正文（`[measured-by-2-cards]`），`proposal show` 点名是哪几张。命令从未跑起来的运行不计入尝试（修好再跑不算第二次），读不出来的运行文件则升级（`run-history-unreadable(n)`），因为读不了就无法证明这是第一次。`--force` 仍然可以放行被选中的运行，并记录下是人放的。
- 卡片可以要求一个最小增益：`min_effect`（数字，仅 `number` 卡）让闸门拒绝低于它的增益（`below-min-effect`）。统计显著和值不值得是两件事，只有卡片作者知道多大的改进值得它占用的上下文。不声明就不启用。
- 从未运行过的回放命令不计分。超过 8 MiB 捕获上限的命令会被以 `ENOBUFS` 杀掉，留下不完整的 stdout，而过去这会按一次测量来解析 —— 被截断的 `yes 12345` 会得 12345 分且 `sigma: 0`。运行现在带有 `runError`，运行记录里写 `command-did-not-run(...)`，并说明是哪种：`output exceeded the 8 MiB capture limit`、`timed out` 或 `could not be executed`。从未执行过的运行也不会额外被报成解析失败。
- `replay` 的判定跟着卡片走，而不是对所有东西用一条规则。`exit` 卡片按通过次数判定 —— 0/3 → 3/3 是 `improved`，3/3 → 2/3 是 `regressed` —— 因为二元结果没有可度量的方差，而旧的“sigma 0 即平局”规则让每张 exit 卡片都无法通过闸门。`number` 卡片保有一个噪声下限：其增益必须超过 `SIGMA_MULTIPLIER` 个标准误（见下文）。运行会记录 `passes`、`se`、`ci` 和 `candidateHash`，而报告的 `delta` 仍是 `candidate - baseline`。
- 回放运行会记录它发生在哪台机器上（`environment`：node、平台、架构、执行器以及 `PATH` 的一个哈希）和 `environmentHash`。这样来自不同工具链的两次运行会被看出是不同的，而不是被平均到一起。
- 回放命令运行在白名单环境里，而不是 `process.env`。任务卡可能是任何人写的（候选命令还可能由智能体拼出来），继承环境就等于把操作者导出的每一个 token、密钥和密码都交给它。默认集合是 shell、locale 以及常见的工具链变量（`JAVA_HOME`、`M2_HOME`、`GOROOT`、`CARGO_HOME`、…）；看起来像凭据的名字即使本来会被允许，也会被丢弃。卡片可以有意放宽：`env_allow: ["NAME"]` 从调用方复制一个变量，`env: {"NAME": "value"}` 设置一个变量。运行只记录传入的变量名，从不记录值，所以记录可以提交。
- 回放卡片可以在容器里运行，而不是在宿主机上。`executor: {type: "docker", image: "…"}`（或在配置里用 `REPLAY_EXECUTOR`/`REPLAY_IMAGE` 作用于所有卡片）会让两个变体都通过 `docker run` 运行：把项目挂载到相同的绝对路径，默认禁用网络，以调用方的 uid 运行，容器的 `HOME`/`TMPDIR` 指向 `/tmp` —— 宿主机的主目录不会被挂载，所以一个写不了缓存的构建会因与本次改动无关的原因而失败。环境仍按白名单传递，且只按*名称*（`-e NAME`），因此进程表里不会出现任何值。从未启动的容器记为 `docker-failed(125)`，并带上 docker 自己的最后一行 stderr，而不是一次零测量。`REPLAY_REQUIRE_ISOLATION: true` 会让存储库在 propose 和 accept 时拒绝宿主机测量的运行（`replay-not-isolated`）。
  用一个放在 `PATH` 上的替身 `docker` 验证过，它记录自己的 argv 然后运行命令：argv 契约、环境传递、退出码映射和 cwd 都在一台没有镜像可跑的机器上做了断言。**这里没有真正执行过容器** —— 这台机器没有本地镜像，也连不上镜像仓库 —— 所以容器路径只能算写好了并做过单元测试，而不是对着守护进程验证过。
- `number` 卡片的增益按差值标准误衡量，而不是合并的 σ。`se = sqrt(σ_b²/n_b + σ_c²/n_c)` 把每个方差除以各自的样本量，所以同分布下十次运行和三次运行不会共用一个阈值 —— 而旧的 `2σ` 规则正是那样。运行还会记录区间 `delta ± 2 SE`，两个变体现在**交错**运行（基线、候选、基线……），这样一台在两段之间变得更忙的机器会把漂移摊到两边而不是只落在一边。少于五次运行还会记录 `few-samples(n/5)`：三次运行只用两个自由度估计方差 —— 够做判断，但不够让人放心到忘记。`se` 出现之前写下的运行仍然通过旧的合并 σ 检查，所以旧证据不会被悄然重判。
- 回放运行会固定产生它的那张卡片。`taskHash` 是规范化卡片的哈希，记在运行里；`propose` 会把它与磁盘上现在的卡片比对，改动过的卡片会升级（`replay-task-changed`）并在 accept 时被拒绝。编辑卡片是正当操作 —— 它只是意味着旧数字属于已经不存在的命令。被删除的卡片不算改动：运行就是它留存下来的记录。
- 回放运行是关于某份正文的证据，而不是关于“某个候选”。`candidate.artifact` 指明候选命令所测试的正文存放在哪个文件；内核会在运行任何东西之前对它做哈希并记录 `candidateHash`。`propose` 计算 `sha256(patch.after)`，闸门会拒绝不匹配的运行（`replay-candidate-mismatch`）以及没有指定任何正文的运行（`replay-candidate-unbound`），两者都可以用 `--force` 覆盖，且都会被记录下来。没有它任务卡仍然可用 —— 只是运行无法承载技能提案。
- `replay run` 使用平台上真实存在的 shell：POSIX 上是 `/bin/sh`，Windows 上是 `cmd.exe /d /s /c`。路径过去是写死的，所以回放在 Windows 上根本启动不了命令。为 POSIX shell 写的任务正文（管道、`head -c`）在那边仍需改写。
- 从未运行过的回放命令会按那个来诊断。命令不存在的任务卡经由 shell 以 `127` 退出 —— shell 本身启动了，所以这不是 spawn 错误 —— 而运行过去报的是 ``score-unparsed: the last non-empty stdout line was not a number``，把读者引向自己的解析逻辑，而真正缺的是那个可执行文件。`replay run` 现在会说 `the shell could not find the command (exit 127)`，`passesGate` 会拒绝任何带有 `command-did-not-run` 警告的运行（`replay-command-did-not-run`）：在零值上算出的判定不算测量，而对一次半途而废的运行加 `--force` 过去会记下 `replay-tie`，对缺失的样本只字不提。
- 回放运行会记录**它测量的是哪份正文**（`targetHash`）。没有它，一次运行只能证明某个*目标*变好了，而证明不了某份*正文*变好了：针对一个版本做的运行可能承载一份把技能改写成别的东西的提案，而 2σ 闸门却通过了在另一份制品上的测量。现在不匹配会升级 `replay-stale`，太旧而无法带上哈希的运行会升级 `replay-unverified`，两者都需要 `--force` —— 而它会记录这次覆盖。`null` 是一个真实的值：为一个尚不存在的技能做 `add`，确实没有测量任何正文。
- 回放运行会记录 `runs`、`runsRequested` 和 `runsOverridden`。`--runs` 可以调低卡片要求的样本量，这会削弱证据；运行会带上这两个数字，CLI 当时就会警告，而闸门拒绝让它通过（`run-weakened(3/8 runs, card asked for more)`），除非 `--force` 记录下一次人工覆盖。

### 采集：钩子、记录与会话

- `ts` 离谱地落在未来的记录会被盖上内核自己的时间。反思窗口是 `ts >= since`，所以一条标着 2099 年的记录会出现在之后每个批次里，把真实记录挤出去。最多超前 60 秒仍按普通时钟漂移保留。
- `hook` 也不再等待永远不会到来的 stdin。一个打开管道后既不写也不关的宿主过去会让 `for await` 无限挂起；现在读取在静默 1.5 秒后放弃（返回 `empty-payload`），另有 2.5 秒的总预算约束持续写入的宿主（这两个上限的解释见下文）。
- `hook` 对不可用的作用域也是跳过而不是拒绝：在主目录里触发 `--scope project`（或 `--scope` 拼错）会返回 `{queued: false, reason}` 并以退出码 0 结束，因为 `record` 用的那种 `die()` 会阻塞主机的轮次。`record` 仍然大声拒绝。
- `N_TASKS` 数的是会话，不是记录。会话结束钩子每个会话写一条记录，轮次钩子每轮写一条，而 opencode 的 `session.idle` 对同一个会话可能触发多次，所以“五条记录”在 Claude 上意味着五个会话，在 ZCode 上意味着五个轮次。现在窗口内去重后的会话 id 才是计量单位：对已计入的会话再来一条记录时，它照样入队（批次需要每一行），但答复 `same-session(<id>)` 且不推进计数器。一个把许多轮次都报在同一个会话 id 下的服务，凑满一个批次会更慢，而这正是正确的方向 —— 那些是一段对话，不是五个任务。
- 记录会说明是哪一层观察到的。`nebis hook` 写 `native-hook`（内核解析了负载或转录文本），DSH 和 opencode 插件传 `plugin`（某个适配器对会话做了摘要），其余一律默认为 `agent`。若证据引用的会话对该信号的唯一观察是 `agent` 断言的，就会升级为高风险（`evidence-agent-asserted`），因此模型无法靠断言自己犯了错来满足闸门。`nebis record --source native-hook` 会被拒绝：内核唯一能背书的标签只由钩子路径写入。这是一个标签，不是身份认证 —— 传 `--source plugin` 的调用方仍然会被相信 —— 但它把自我评分路径的成本从零提高到一次故意的声称。该字段出现之前写入的记录是 `unknown`，不触发任何东西。
- 纠正要说明它**是什么**，而不只是**发生过**。`refs` 一直是反思用来点名「哪件事出错」的字段——S1 那一半填了，S2 那一半两个插件适配器都没填，于是所有由插件写入的 S2 都以 `refs: []` 到达存储库。在真实存储库上实测：93 条 S2，没有一条带引用，这正是那次对 90 条记录的反思只能说出「用户纠正了两次」、拿不出任何可写成提案的东西的原因。两个插件现在都会记录一句**有界的单行原文**（`hook.mjs` 早就会记录它能指向的转录位置），而 `nebis reflect` 会打印每个信号的前两条 ref，读者不必再去翻记录文件。
- DSH 注入的每一段上下文都以 `user/message` 送到模型，区分它和人写的东西靠 `source.kind`。在本机 `~/.dsh/sessions` 的 682 个会话文件上实测：19 种 kind，只有 `user`（1246 条）是人打的字 —— `goal`（305）、`subagent-settled`（194）、`tool-jobs`（286）、`user-approval`（56）、`skill-invocation`（33）、`schedule`（15）以及另外十种都是宿主在跟模型说话。当成反馈去读，“Round 1/256 … continue working”和“do not act on it — wrong instead”都会变成 S2：本机队列里 S2 的十条 `refs` 中九条引用的是注入文本，第十条来自智能体自己用 `--source agent` 写下的记录，不是适配器产出的。适配器现在要求 `source.kind === 'user'`（kind 缺失仍算人写的，用于早于该字段的采集），`<skill_content>` 前缀检查保留为恰好这些采集的兜底。把当初产生误报的三个真实会话重放一遍：182 条注入消息，零 S2；同一个 summariser 仍然把真实纠正全部数出来。
- 纠正会被分类，而不只是计数。`S2` 信号带有 `categories` —— 分别统计 `explicit`（“不对，重做”，“that's not what I asked”）、`instruction`（“改成…”）、`preference`（“以后都用…”）和 `negation`（“no”）—— 由读到该消息的那个适配器完成分类。若一条主张的 `S2` 证据只是弱证据，会升级 `evidence-correction-weak` 并需要人工介入，因为关键词启发式过去能证明的只是“用户说了点什么”，而一条长期偏好并不等于用户否定了智能体的工作。不做分类的适配器会让该字段缺失，这不会被视为它们的过失。`analytics` 会报告这四类。
- 钩子对 stdin 的读取有两个上限，而第二个此前缺失。`idleMs` 约束静默；每到一个字节它就重置，于是一个细水长流的宿主 —— 或者一个因为卡死而一点点吐字节的宿主 —— 能把钩子**无限期**挂住：实测每 900 ms 一个字节时撑到了 55 秒，而同样的形态上一轮刚从锁路径里移除。现在读取还有一个总预算（`maxMs`，2.5 秒 —— 低于 Codex 对 `SessionEnd` 的 3 秒上限，那个时限还要覆盖进程启动和存储库写入），每个分块都会检查，所以持续写入的宿主无法一直占着轮次。两个上限都是靠把它们去掉来验证的：没有总预算时，一个细流主机把钩子挂了 62 秒；两个都没有时，一个静默主机把它挂了 52 秒。诚实地说：这些是定时器，被节流的进程可能睡过头 —— 预算消除的是*逻辑上*的无界性，而正常情况不付出任何代价，因为主机会立刻关闭 stdin。
- 缺少会话 ID 时，稳定的事件或请求 ID 可用于识别重投。内核区分来源、宿主、目录、事件、任务和轮次。工具失败仅有请求 ID 时还需工具调用 ID。重投保留队列记录，在当前复盘窗口内只计一次。Claude Code 的 `SessionEnd` 可从完整转录中取唯一的真实请求 ID。只有相同文本或局部序号时，仍按独立任务记录。
- 任务日志末行缺少换行时，内核保留原字节并暂停该会话的边界写入。`tasks` 提示末行不完整，`doctor` 记录 `task-boundary-incomplete`。只读报告保留完整前缀，只归入显式关联或位于两个已知边界之间的事件。先备份并核对末行，修复后再继续。
- `hook` 从不返回非零退出码，现在这一点是结构性的：整个函数体都跑在 try/catch 里，所以任何没人预料到的负载形状也走不到 `die()`。用数组、`null`、非对象、数字型 `cwd`、含 NUL 的 `cwd`、4 KB 路径和非法 JSON 做过模糊测试 —— 全部以 0 退出，并给出 `queued: true` 或一个点名的 `reason`。Claude Code 把 `Stop` 钩子上的退出码 2 当作“阻塞并继续对话”，于是一个接好的命令里的笔误、一个畸形的负载、一个损坏的队列或一个只读的存储库，都会打断用户的轮次 —— 与一个惰性内核的本意正好相反。失败默认静默，只有 `NEBIS_DEBUG=1` 时才在 stderr 上报告；`--json` 携带 `{queued: false, reason}`。

### 锁、写入与并发

- 锁的策略看归属，而不只看时间：已死持有者的锁会立刻被打破；活着的持有者只有在 30 秒之后才会被推翻。仅按时间抢占会让两个写入者同时运行 —— 只要合法的持有者耗时超过等待窗口 —— 而等待降到 2s 之后这很容易触发。
- `record` 最多等锁 2 秒，`hook` 最多 0.7 秒。每个持有者只做几次文件操作，所以 2 秒已很宽裕；等待钩子的宿主等不起三十秒，那会把一次并发写入变成一次卡住的轮次。
- 锁测试的挂钟上限是一道防线，不是速度承诺：钩子只尝试一次然后跳过（完全不等待），`record` 最多等 2 秒，而测试给钩子 2 秒余量，好让“睡眠后又走回那条路径”立刻失败，同时又不至于让一台负载高的机器挂在一条关于逻辑的检查上。
- 原子写入现在会重试重命名，而不是先删除目标。Windows 拒绝替换另一个进程（杀毒软件、编辑器）打开着的文件，而旧的回退做法是先删目标再重命名 —— 如果第二次重命名失败，原有内容就没了。现在重命名会重试五次，在新文件落地之前保留旧文件，放弃时删除自己的临时文件。这个修复先落到 `writeTextAtomic`，把 `writeJsonAtomic`（计数器、批次、提案、回放运行）留在破坏性路径上，而 `writeJsonl` 则完全没有处理；现在一个 `renameIntoPlace` 支撑这三者，并且有一条冒烟检查注入 `EPERM` 来验证重试和拒绝两者。
- 锁超时是一个**截止时间**，不是定时器。重试退避用的是 `Atomics.wait`，而在被节流的进程上（macOS App Nap、负载很高的机器）实测一次 10 ms 的等待在 **47 秒**后才返回 —— 循环只在睡完之后才检查预算，于是一次睡过头就把 700 ms 的预算超了 4700 倍。现在等待之前会先查预算，等待时长也被剩余预算封顶；睡过头的等待会报告 `gave up after 47000ms (budget 700ms — the wait overslept…)`，而不是声称自己等了 700 ms。**钩子路径完全不等待**（`timeoutMs: 0`，尝试一次然后跳过）：钩子运行在宿主机的轮次之内，所以等待定时器可能卡住那个本该对它无感的轮次。被丢弃的轮次会被记录（`hook:dropped`）并由 `doctor` 报告，这就让这笔取舍可见了。
- 跨进程的不变式由一条检查固定住：十二个并发 `usage` 追加留下十二行可解析的记录，六个并发 `reflect` 运行共用一个批次并把尝试次数记成 1–6，十个并发 `propose` 调用在上限为三时恰好落盘三个、其余以 `limit reached` 拒绝，而对不同提案的并发 accept 每次都会留下一条 id 各不相同的已合并行。值得说明这条检查证明了什么、没证明什么：手动去掉锁它仍然通过，因为单次简短的 `appendFileSync` 在进程之间是原子的。它固定的是锁之所以存在的结果，并且能抓住现实中会发生的回归 —— 一条路径从“追加一行”改成“读取、添加、写回”，后者两个进程就可能丢行。

### 输出说了什么

- `replay` 的任务数与运行数会承认自己读不了的部分（`replay tasks (1, 1 unreadable)`），被隐藏的文件会归到它所属的那一节 —— 与提案桶遵循同一条规则。
- `proposal list` 的桶计数会承认读不了的部分：`rejected (0, 1 unreadable)`，而不是目录里明明躺着一个文件却显示 `rejected (0)`。`unreadable` 条目会带上自己的 `bucket`，所以计数是能归因的，而不只是靠底部一条笼统的警告来解释。
- 同一个取值参数给两次会被拒绝（`--tool was given twice (agents, codex); pass it once`）。`parseArgs` 过去会静默保留最后一个值，于是传了两个工具的脚本只拿到其中一个，也没有任何提示说另一个被丢弃 —— 与 `--tool` 搭配 `--all` 的老问题一样，而那种情况本来就已经被拒绝。
- **宿主写下的「纠正」不是人做的纠正。** 在 `444f08e` 之前，DSH 把每一个上下文块——goal 轮次、已结算的子代理、加载的技能——都当作 `user/message` 投递，于是 `Round 2/256 continue working` 被记成用户在反对，而且记在闸门会当作证据的 `source: plugin` 记录上。适配器不再这样做。但队列里已有的那些行是**审计轨迹，不是工作区**，因此既不改写也不删除：`analytics` 会数出 `refs` 指向宿主标记的那些，并把它们列在真正的纠正**旁边**（`11 host-injected, not counted above`），与其他计数一样跨机器求和。
- **为了演练内核而提交的提案，不是对内核的测量。** `kind: "fixture"` 就是那个标记，`analytics` 与 `report` 会把它们分开计数并写明数量（`4 fixture(s) not counted`），而不是折进闸门的数字里。这个标记是**显式**的，不是推断出来的：存储库分不清测试主张与真实主张，而靠短会话 id 去猜又会把内核自己的冒烟检查一起抓进来——它们全都引用 `session: 's'`。它也不被删除：夹具仍然可查、仍保留历史，只是不再充当「循环学到了什么」的证据。
- `nebis analytics` 会在每个数字上标明其窗口，因为它读的文件会被清理。它报告每个工具的记录数（含失败与纠正）、关闭的批次及其中空批次的数量、被接受/拒绝/回滚的提案及接受率和强制合并数、被读过的技能与从未被读过的技能、回放判定及其中在容器里运行的数量，以及记忆的生命周期。不可读的文件会被点名，其行被排除在外而不是计为零 —— 与 `usage` 和 `audit` 遵循的规则相同。
- 一次拒绝就是一行 `nebis:`，不管它回显的是什么值。91 处 `die` 调用点会插入负载值、参数或文件名，其中一处里的换行会造出第二条看起来彼此独立的错误（`nebis: … stored as "no` / `nebis: forged error line"`）。在发出该前缀的两个写入器里做了折叠（`die`；唯一一个有意多行的拒绝是帮助输出，由 `dieBlock` 负责）；`reportCrash` 和调试用的 `hook skipped` 行也各自折叠。有一条检查断言没有其他模块写 `nebis: ` 前缀，因此新增的拒绝路径无法仅凭存在就绕过这条规则。
- **文件名**同样无法伪造一行，这是同一类问题从另一个方向来。`.nebis/` 下的路径会经由 `WARNING — …` 块和计划行进入文本：一个名为 `p-…\nWARNING — merged changes whose result no longer exists:\n  fake.json` 的不可读提案，会给 `doctor` 和 `proposal list` 添上一个标题；一个外来版本文件会给 `versions` 添上一个；一条悬空链接会给 `export` 添上一行计划。现在每个文本视图（`doctor`、`proposal list`、`versions`、`gc` 的注释、`export` 与 `adapters` 的计划行）在渲染时都会折叠路径和错误消息，而 JSON 保留真实路径 —— 脚本必须能够打开错误所指的那个文件。
- 自由文本无法在列表中伪造一行。`proposal list` 是人工闸门的索引，`reflect` 的批次列表则是做反思的智能体要读的东西，两者都会内联智能体写的文本 —— 主张、信号名、工具字段、证据会话 id。其中任何一处出现换行，都会造出第二条读起来像内核输出的条目：

      pending (1)
        p-…            low   memory/add  memory.jsonl  innocent claim
      merged (1)                                        <- injected by a claim
        p-20270101-999 low   memory/add  pwned.jsonl   fake

  来自负载的字段（信号名、refs、tool）在 `normalize` 时折叠；作者写的文本（主张、证据会话）以及由它构造的升级标签，在渲染时由一个 `oneLine()` 辅助函数折叠，它放在一个零依赖的叶子模块（`text.mjs`）里，因为 `risk.mjs` 和 `validate.mjs` 是刻意不导入任何东西的。JSON 视图保留原始文本 —— 这个修复关乎面向行的渲染器可以声称什么，而不是改写已经存下的内容。
- `scope` 有两层含义，现在两层都说清楚了。在提案上它是改动的**类别**（`skill`/`memory`/`preset`）；在 `status`、`skills`、`export`、`gc` 和 `audit` 里它是**存储库**（`project`/`user`）。用 `scope === 'user'` 过滤提案的脚本匹配不到任何东西，而这个内核自己的代码也曾有这个 bug。`propose`、`proposal list` 和 `proposal show` 现在还会报告 `storeScope`，各行的旧含义保持不变，schema 也记录了这层区别。
- 三个窗口有两个名字。`windowDays` 在 `usage` 里指**使用日志保留**，在 `audit` 里指**审计窗口**（`AUTO_MERGE_ROLLBACK_DAYS`），于是一个同时读两者的脚本在一个键下拿到两个不同的量；`status` 的 `tokens.windowDays` 是第三个，指队列保留。现在两者都是 `retentionDays`（`usage.retentionDays`、`status.scopes[].tokens.retentionDays`），`audit` 为自己的窗口保留 `windowDays` 并另加 `usageRetentionDays`，而 status 的注释会写出具体规模（`totals cover the last 90d of the queue`）而不只是概念。
- `doctor` 的“不在 PATH 上”建议也进了 `--json`（`kernel.pathAdvice`、`defects.kernelNotOnPath[].advice`）。它过去只在文本里，而比较两种视图的那条检查看不见它：测试套件继承了调用方的 PATH，于是 `npm test` —— 它会前置 `node_modules/.bin`，也就是工作区 `nebis` bin 所在处 —— 有内核在 PATH 上，从不渲染那条警告；而直接跑 `node test/smoke.mjs` 会渲染它并失败。该检查现在固定 PATH（`/usr/bin:/bin`），于是 CI 会走到这条分支而不是跳过它，测试套件的结果也不再取决于它是怎么启动的。
- `proposal list` 会显示一个待处理提案为何高风险（`[evidence-not-observed(ghost)]`），而不只是 `high`。常规原因（`replay-missing`）和严重原因在列表里看起来一样，复核者只好逐份打开文件才能区分。
- `usage` 会说明它的计数覆盖哪个窗口：`counts cover the last 180d; older records are pruned by gc`，而空日志读作 `no usage recorded in the retained window (30d)`，而不是“没有使用记录”。`gc` 会清理这份日志，所以在那个专门负责报告使用记录的命令里说一句干巴巴的“没有记录”，与审计行犯的是同一个把被清理的证据当作没有证据的错误。
- 失败的 rollback 会说明原因。我自己早先的改动把任何出现在 `merged/` 里的提案都当成“已定论”，于是一次找不到所存版本的回滚会报 `already merged; nothing to roll back` 并以 `4` 退出 —— 调用方被告知无事可做，而真正的原因是版本缺失。`merged` 是回滚*之前*的正常状态，所以它不再被算作已定论。
- `nebis --help` 会列出调度器接受的每一条命令，以及 `parseArgs` 接受的每一个选项（`--force`、`--reason`、`--rollback` 和 `--file` 过去全都不在，而各种消息还一直让人用 `--force`）。`propose` —— 提交每一份提案的命令，也就是循环的中段 —— 竟然缺在人们唯一会去找它的地方。现在有测试解析调度器的各个分支，并要求每一个都出现在帮助输出里。
- **`config` 是 schema 允许、但内核在 `propose` 阶段就拒绝的一个动作。** `accept` 的记忆分支只处理 `add`/`amend`/`retire`；`config` 过去能被干净地提交，然后在 accept 时死在 `unknown memory action: config`，永久占住一个 pending 槽位，`--force` 和重试都清不掉。现在它在读文件时就被拒绝，形状与预设拒绝相同——因为它们是同一个错误：一个永远无法合并的提案不该占用上限。枚举里保留这个词，是为了让针对旧内核写下的文件得到这条消息，而不是一个形状错误。
- `2` 与 `3` 之间的界线在于*坏值来自哪里*：畸形的命令行值是一次坏的调用（`2`），文件里的畸形值则由某条规则拒绝（`3`）。`versions --restore zzzz` 过去给 `3`，而同一个哈希走 `--show zzzz` 却给 `2`；`usage skill ../../x` 会走到崩溃路径（`1`），而 `usage memory ../../x` 给 `2`。现在格式在参数侧就校验，因此 `3` 那一档只会看到不可用的内容。`promote --projects /nope/a,/nope/b` 过去也把两个不存在的路径算进“至少两个根”，跳过两者并以退出码 0 规划一次空的晋升；现在点名一个没有 `.nebis` 的根会按名字被拒绝。
- 伪造的 `--scope` 在每条命令里都是退出码 `2`，包括那四条从不解析作用域的命令（`doctor`、`skills`、`adapters`、`schedule` —— 它们过去会像类型正确一样照常运行）。在解析之后统一校验一次；`hook` 仍是例外，原因与它从不以非零码退出相同。`adapters --tool <unknown>` 也是退出码 `2`：列出时过去忽略该参数、打印全部六行，而 `adapters --apply --tool <unknown>` 对同一个值却拒绝。
- `proposal show/accept/reject/rollback` 会指出持有该 id 的作用域（`no proposal p-… in project scope; it is pending in user — re-run with --scope user`）。一次查找服务这四个命令，所以提示不会在它们之间走样，而一个到处都不存在的 id 仍然只得到朴素的消息。
- `usage` 会指出它找不到的条目所在的作用域（`no skill uonly in project scope; it is in user — re-run with --scope user`），与 `versions` 早已做到的一致。一句干巴巴的“没有这个技能”会让读者去找一个缺失的条目，而不是一个缺失的参数。
- 操作者能采取行动的文件系统故障会以一行点名路径的方式报告 —— `permission denied on the store (or a tool directory) — check its mode (<path>)`；这个措辞覆盖两个方向，因为 `skills` 是在一次*读取*上失败的，而告诉它存储库“不可写”点错了问题 —— 取代了 `EACCES: permission denied, mkdir '...'` 加一句“set NEBIS_DEBUG=1 to see the stack trace”。调用栈解释不了一个缺失的权限；`EACCES`/`EPERM`/`EROFS`/`ENOSPC`/`EISDIR`/`ENOTDIR`/`ENAMETOOLONG` 得到这种处理，其余则保留堆栈提示。
- 管道关闭不是崩溃：`nebis proposal show | head` 会安静退出，而不是在 EPIPE 上带着调用栈死掉。
- `proposal show` 会预览过长的 `patch.after`（40 行 / 4000 字符）并说明如何取余下部分；`--json` 始终携带完整正文。把 200 KiB 的正文打到终端上，会淹没它本应支持的复核。

### 存储库、文件与保留

- `gc` 会点名那些它永远不会清理的 `reports/` 条目。它的保留窗口只覆盖该目录直接包含的文件，而 `counts.reports` 只统计文件，使得放在子目录里的报告集合看起来受管理，实际却没有任何东西会碰它。这些目录会被列出（`unmanagedReports`），并说明窗口的作用范围；当没有这类目录时，该注释消失。
- `VERSION_RETENTION` 现在真的能清理了。每次技能写入都会追加一行账本，带上此前正文的哈希，而把**每一行**账本的 `before` 都固定住，就等于固定了所有写过的版本 —— 于是在任何用过的存储库里，保留策略永远删不掉一个文件，和当初把 `after` 固定住让它变成废旋钮一模一样。现在只有当还有东西可能回滚到某个 `before` 时才固定它：某个 `proposal:<id>` 写入且其提案仍处于已合并或待处理，或一次 `restore:` 写入。技能写入的账本行还带有 `event: "skill:write"`；它们曾是读者唯一无法识别的事件。
- `memory.jsonl` 按设计只追加，`gc` 从不清理它：`rollbackMemoryProposal` 会从同一个文件里恢复 `superseded` 和 `retired` 行，所以删除历史会让回滚悄无声息地无法撤销一次修正。因此 `status` 展示的是增长 —— `memory=1 +2 history` —— 而不是一个让只追加日志看起来像定长集合的活跃条数。
- 损坏的队列文件不再让循环停摆。`readQueueSince` 过去遇到任何格式错误的已终止行就抛错，而 `record`/`reflect` 会读整个队列 —— 于是旧日子里的一行坏数据就让 `record` 在前门失败，`status`/`doctor` 也随之失败。现在该文件被跳过并点名（`record` 报告 `… its rows are not counted here`），与 `usage.jsonl` 和 `batch.json` 早已得到的处理相同。
- `gc --write` 报告它实际移除了什么，而不是它计划移除什么。一个删不掉的文件（只读目录）过去会让页眉写着 `gc (files removed)`、计数写着 `versions 1`，而文件还在原处 —— 退出码 0。现在它会打印 `gc (0 of 1 removed, 1 failed)`，点名该文件，并以 1 退出，所以定时的清理不会静默失败。
- 用户存储库（`~/.nebis`）以 `0700` 模式创建：它聚合机器上每个仓库的记忆，所以其他账户读不到。项目存储库保持通常的模式，因为它是用来提交的。
- **项目**存储库要求 git 忽略的内容，与打算提交到那里的内容一致：`config.json`、`memory.jsonl`、`skills/` 和 `replay/tasks/` 被跟踪；`ledger.jsonl`、`queue/`、`proposals/`、`versions/`、`usage.jsonl` 和 `.lock` 不被跟踪。（本仓库是例外：它是内核本身，整个 `.nebis/` 都被忽略 —— 任何人在本机产生的记录都不该进它的历史，见 `.gitignore`。）`ledger.jsonl` 过去会被提交，让一份只追加日志出现在每一次合并里。

### 记忆与提升

- 记忆主张有生命周期，只有仍然有效的那部分才会到达智能体。两个可选日期 —— `validFrom`、`validUntil`（某一天，以及它适用的最后一天）—— 加上 `tags` 会随行一起存储；`status` 会报告有多少条处于 `active`、`scheduled`、`expired`、`retired` 等等，`nebis-memory` 只渲染活跃的那些，`doctor` 会把过期的主张点名为该退役或修正的东西。在此之前，一条与某次迁移绑定的规则会永远有效，因为主张唯一拥有的状态就是 `status`。`audit` 会立即把过期主张判为陈旧，而 `audit --rollback` 会将其退役。
- 晋升会把生命周期一并带上去。在两个仓库里都出现过的记忆主张，只有仍然活跃时才会晋升，并取各来源中**最晚**的 `validFrom` 和**最早**的 `validUntil` —— 一条在两个项目里都出现过的过期规则仍然是过期的，而有期限的规则不该一下子在所有地方变成永久。
- 用户作用域记忆主张上的来源标签使用 `path.basename`，而不是按 `/` 切分，因此位于 `C:\repos\app` 的仓库会被打上 `[app]`，而不是整条路径。
- `promote` 会说明某条主张为何没被晋升。只有一个项目持有的主张过去被静默丢弃，于是一个存有主张的存储库会打印 `nothing to promote.` —— 和空存储库一模一样的字眼。现在它是一次点名的跳过（`seen-in-1-project(s), needs 2`），与已有的 `already-rolled_back-in-user-scope` 并列，而晋升流程（两个项目 → 用户存储库 → 打上来源标签的 `nebis-memory`）本身也是一条检查。
- 当传入的项目存储库里有不可读行时，`promote` 会（以 `3`）拒绝，并点名该文件。“两个项目里都见过”是一个结论；仅凭恰好能解析的那个文件下这个结论，等于凭空造出第二次观察。
- id 带有随机后缀，而不只是一个时间戳。`appendMemory` 过去铸造 `m-<base36 time>`，而 `promote --write` 会在一个锁内循环追加多条主张 —— 八条被晋升的主张全都拿到了同一个 id。每条命令都会把 id 解析成一条主张然后对整个集合采取动作，所以一次修正就会把八条全部取代。`amendMemory` 曾有自己的一份生成器拷贝，让修正过的主张继续碰撞，现在一个共用的 `newMemoryId()` 消除了这个问题。批次 id 和运行 id 也是同样只有时间的形状：被复用的批次 id 会在 `doctor` 对已清理判定的去重中合并两个批次，而运行 id 之后还要由 `replay show` 解析。
- `nebis-memory` 会说明它略去了什么。超过 `MAX_CLAIM_CHARS` 的主张过去会在词中间被切断，没有任何标记 —— 而尾部可能正是规则真正管用的那一半（`ALWAYS run the build with … before committing`），于是智能体会把一条被截断的规则读成完整的；现在它以 `…` 结尾，前言会解释这个标记。同样，渲染器只保留最新的 `MAX_MEMORY_ENTRIES` 条，所以一个列出 120 条中 100 条的文件过去说 `100 merged entries` —— 现在描述读作 `100 of 120 merged entries`，正文则说明还有多少更早的条目在存储库里但不在文件中。
- `nebis-memory` 的标签过去分不清两个同名的仓库：来源按 `path.basename` 去重，于是从 `/work/a/app` 和 `/home/b/app` 晋升来的主张会渲染成 `[cross-project: app]` —— 单数，而这条主张在两个仓库里都见过，恰好与标签存在的意义相反。现在来源按路径去重，重名则显示为路径的最后两段（`[cross-project: a/app, b/app]`）。同一个根被列两次算一个来源，不是两个。
- 生成的 `nebis-memory` 描述与它的作用域相匹配：项目技能说“在本仓库开始工作前先读”，用户技能则说明它采集自每个仓库、且每条主张都带标签。描述是智能体决定打开文件之前能看到的全部内容，所以不能写错。
- **用户作用域**的 `nebis-memory` 会给每条主张打上它来自何处的标签 —— 每个项目的条目是 `[repo]`，被晋升的是 `[cross-project: a, b]`，最多列出三个来源（超出则用 `+N`）。一个光秃秃的 `[cross-project]` 只能说明某条规则具有普遍性，却说不清是从什么推广出来的，而来源本来就在 `promotedFrom` 里。用户存储库聚合了每个仓库，所以一条不带标签的“本仓库使用 Maven 3.6.3”在 pnpm 仓库里读起来也同样成立。项目作用域的技能不需要标签，因为里面的所有内容都属于那个项目。
- `export` 会报告哪些内容**没有**进入 `nebis-memory`：渲染器保留最新的 100 条主张，并把每条截到 500 个字符，所以一个有 150 条主张的存储库会产出 `100 of 150 entries; 50 older entries not rendered`。`doctor` 会补充 `memoryDropped`。

### 技能、版本与导出

- 即使运行时把目录链接报成普通目录，它也会被识别为重定向。`isSymbolicLink()` 对 Windows 的 junction 并不可靠，而把一个 junction 称作“外来目录”会让 `export` 拒绝自己写的链接、让 `--uninstall` 把它留下。真实路径与字面路径不同的目录按重定向处理；真正的外来目录仍然会被尊重，也仍然不会被移除。
- `export` 在 Windows 上使用 **junction**，在其他平台上使用相对符号链接。Windows 上的目录符号链接需要开发者模式或提权，那会让 `export` 在那边不可用；junction 两者都不需要，但需要绝对目标，两条分支的差别正在于此。链接创建被拒绝时现在会说明该怎么做，而不是把 `EPERM` 直接抛出来。
- 团队技能同样服从自己的 `tier`。frontmatter 由提供方书写，所以团队发布一条 `domain` 规则时，不会把它的描述塞进每个成员每一轮的上下文：`export` 会把它列进 `nebis-index`（路径写成可移植的 `$NEBIS_TEAM_DIR/skills/<name>/SKILL.md`，绝不写死某一台机器），而不是建立链接。
- 技能可以自行决定是否按需加载。技能正文 frontmatter 里的 `tier: domain`（或 `case`）意味着它**不会**被链接进工具的技能目录 —— 它的描述不出现在任何轮次的上下文里 —— 而是列在一个生成的 `nebis-index` 技能中，一行一条并给出要读取的路径。`core` 是默认值，也是旧行为，所以在正文显式开启之前一切不变。`nebis skills` 会显示层级，`export` 会规划它，而 `--uninstall` 仍会移除层级变更之前遗留的链接。这就是审计要求的 L1/L2/L3 划分，用技能本来就有的格式表达，而不是另造一份清单。
- `export` 的失效链接清扫比较的是真实路径。它过去比较字面路径，而在 macOS 上 `/tmp/x` 与 `/private/tmp/x` 是同一个目录，于是用另一种写法写下的链接不被认作自己的，清扫恰好跳过了它存在意义所在的那类链接。
- 在链接竞态中落败的导出不是错误。`planExport`/`applyExport` 在存储库锁之外运行 —— 它们写进工具的目录，那不在存储库锁的覆盖范围内 —— 所以两个导出可能都看到链接不存在，然后都去创建它。落败者过去会报 `target appeared during export`，为一个正是它想要的链接报错；当出现的条目指向同一个来源时，现在记为 `unchanged`（`another export created this link first`），只有指向不同的条目才算冲突。重新导出改动过的正文会让链接留在原处（同一个 inode），所以智能体从不会看到技能消失。
- `export` 会提示它链接的那份副本何时不会被加载（`! shadowed by the project copy while inside this repository`），或何时会胜出（`! shadows the user-scope copy of the same name`）—— 链接一个没人读的技能，是同一个陷阱从写入侧的呈现。
- `nebis skills` 会说明同名被遮蔽时运行的是哪一份：`project demo (shadows user)` / `user demo (shadowed by project — this copy is not loaded)`。同一个名字可以存在于多个作用域，而只有最具体的那份会被加载，所以一份朴素的列表会诱使你去编辑一个永远不会运行的文件。`--json` 以 `notes` 携带同样的事实。
- 由一个谓词决定什么算技能目录（`skillDirNames`，包含跟随符号链接的规则）；`listSkills` 和 `orphanSkillDirs` 过去是可能各走各的两份拷贝。同样，`gc` 的两条固定规则经由一个 `liveProposals(scope)` 读取活跃提案，而不是各自遍历 merged 加 pending。
- `export --uninstall` 会移除存储库技能已消失的链接。悬空链接的清扫过去只在导出时运行，于是 uninstall —— 那个职责就是“移除 nebis 放在那里的东西”的命令 —— 报 `nothing to change` 并留下一条指向虚无的链接。只有解析结果落在本存储库内的链接会被处理，所以用户在智能体技能目录里自己的符号链接得以保留。
- `doctor` 和 `export` 现在在**读取**侧施加同一条 frontmatter 规则：没有 frontmatter（或写的是另一个技能名）的 `SKILL.md` 会报告为 `bad-frontmatter`，并且不会为它创建链接。`writeSkill` 拒绝写入这样的正文，但手写或拷贝进来的技能仍可能在存储库里，而它过去能同时通过两项检查 —— 于是 `export` 链接了一个没有任何宿主会加载的技能，而 `doctor` 一声不吭。每个技能只报告一个问题：先大小，再编码，最后 frontmatter。
- `versions --restore` 和 `proposal rollback` 会拒绝超过 256 KiB、不是合法 UTF-8，或 frontmatter 缺失/写了另一个技能名的正文 —— 原因与 `export` 相同：恢复它会把一个不可用的技能重新放回智能体的路径里。frontmatter 检查放在 `writeSkill` 里，所以覆盖每个写入方；恢复一个早于该规则的版本，或恢复一个手工拷贝进来的版本，过去会写出一个 `demo/SKILL.md`，其 frontmatter 写着 `name: somethingelse`。这些以 `3`（一条规则）拒绝，而不是 `2`（一次坏的调用）—— 文件不可用，命令本身没问题。每次拒绝都会点名**存下的版本**（`version aaaaaaaaaaaa of demo has no frontmatter block`）并给出出路 —— `— inspect it with \`nebis versions demo --show aaaaaaaaaaaa\`` —— 因为“demo 正文没有 frontmatter”会把操作者指向活着的技能，而问题其实在 `versions/demo/` 里。

`versions --show <hash>` 就是这条出路：它打印存下的正文而不应用它，并说明 `--restore` 会不会拒绝它。它只读，所以不绕过任何闸门。对于早于 frontmatter 规则的版本，恢复流程是 `--show` → 手工修正 frontmatter → `propose --file` → `accept`，也就是说修好的正文要像任何其他改动一样再过一遍同样的闸门，而不是被直接写入。该检查先读原始字节 —— 有损的 UTF-8 解码会把非法输入变成 U+FFFD 并通过。
- 更新或移除技能前，内核按原始字节原子保存快照。`versions --show`、`versions --restore` 和提案回滚会核对 SHA-256 前 12 位与文件名。摘要不匹配时只能查看，现用技能保持不变。
- 有一条规则决定什么算存下的版本 —— `^[a-f0-9]{12}\.md$` —— `versions`、`versions --restore` 和 `gc` 都用它。同样的规则也适用于 `replay/runs/`（`r-*.json`）和 `batches/`（`b-*.json`）：`gc` 过去会清理这些目录里的*每一个*文件，所以手写的 `notes.txt` 或拷贝来的 `backup.json` 因为待错了地方而被删掉。`gc` 过去还会清理 `versions/<skill>` 目录里*任何* `.md`（于是手工拷进来的 `notes.md` 被当作历史删掉），却从不碰 `…​.txt`；`versions` 把不匹配的东西全部隐藏起来，于是同一个目录看起来比实际更空。现在外来文件会被列出（JSON 里是 `foreign`，文本里是一条 `note`）并原样保留。
- `skills/` 下没有 `SKILL.md` 的目录会由 `doctor` 报告（`problem: "no-skill-md"`）。`listSkills` 会把它过滤掉 —— 这是对的，它不是技能 —— 但这也意味着手工建的目录或一次中断的写入在任何地方都不留痕迹：`skills` 少了一个，而 `doctor` 一声不吭。
- 已经在存储库里的技能若超过 256 KiB 或不是合法 UTF-8，会由 `doctor` 报告（`defects.unusableSkills`），并被 `export` 拒绝 —— 指向它的既有链接会被移除，而不是留在智能体的路径里。与提案正文的上限相同，所以这条规则同样约束早于它的技能。
- 技能正文必须带有可加载的 frontmatter：`name` 和 `description`，且 `name` 与提案目标一致。没有它，智能体侧技能加载器根本看不见该文件，于是它会待在存储库里、干净地导出、然后什么都不做 —— 而 `--force` 覆盖不了它，因为这是格式要求，不是风险判断。
- 技能正文上限为 256 KiB（`patch.after` / `patch.before`）。技能会被加载进智能体的上下文，并在之后每次写入时复制进 `versions/`，所以 5 MB 的粘贴会被拒绝而不是存下。

### 接线、安装与平台

- `--command` 是逐字的覆盖值，所以一个裸路径会用无子命令的方式运行内核：它打印帮助、什么都不记录，而钩子看起来却是接好的。PATH 探测的错误现在会说明该传什么（`"<path> hook --tool claude-code"`），而不是只说“一个显式路径”；试运行时若拿到的覆盖值里既没有 `hook` 也没有 `record`，两种视图里都会带一条 `note`。
- `adapters --uninstall` 报告的来源证明与接线时相同。`planUnwiring` 丢掉了 `verified`/`documented`，于是 `formatPlan` 落到 `(unverified schema)` —— 告诉操作者，移除一个 Claude Code 钩子所依据的 schema 未经验证，而同一个适配器的接线却是已验证的。现在两条路径都带上适配器策略中的事实。
- 钩子命令会针对将要运行它的 shell 加引号。旧的判断是 `/\s"'"/`，于是含 `$` 或反引号的路径不会被加引号 —— `/opt/q$d/bin/nebis` 变成 `/opt/q/bin/nebis`，而反引号会被当作命令替换执行。POSIX 上现在用单引号（内嵌引号用 `'\''` 转义）；Windows 上使用 `CommandLineToArgvW` 的双引号规则。`MARK_RE` 接受两种引号风格，否则 nebis 认不出自己刚写入的条目，`adapters --apply` 对带引号的路径也永远不会是幂等的。
- `setup --uninstall` 保留配置备份。`adapters --uninstall` 单独处理自己的 `.bak` 文件。名字过去是 `<file>.nebis-<ms>.bak`，所以同一毫秒内的两次重写（或者两个拿到同一个 `now` 的 `applyPlan` 调用）会要求同一个路径，第二个会静默替换掉第一个 —— 一张能被覆盖的安全网不算安全网；现在名字带有随机后缀，文件以 `wx` 创建，存不下备份的写入会被拒绝而不是照常执行。`--uninstall` 会移除存放 nebis 时期快照的备份，并保留那份“第一次写入之前”的文件。它*不*做的事是：当配置里根本没有 `hooks` 键时，把该文件逐字节还原 —— 空的 `hooks: {}` 会留下，因为要还原出精确的原始内容就得恢复最旧的备份，那同时也会丢掉用户在接线之后所做的任何改动；而用户本来就有 `hooks` 对象则原样回来。
- `adapters --apply --command <cmd>` 现在会**重指向**本内核已经接好的条目。四个 JSON 策略都在“我们的条目已经在这里了”上短路，于是带不同命令的第二次运行报 `unchanged` 并把新命令丢掉 —— 而 Codex 的提醒却让你在 `--command` 变更*之后*重新授予信任，而那次变更你根本执行不了。只有显式覆盖才会重指向：没有覆盖时，人工手改过的命令永远不会被重写，条目的同级字段（`timeout`、`enabled`、手工加上的键）也会保留。
- `adapters --apply --command <cmd>` 在它指定的程序不存在时会给出警告。默认命令是经过校验的 —— 解析不出来时，接线会拒绝 —— 但覆盖值按原样接受，从来没人检查，所以 `` --command "/nope/nebis hook …" `` 会被一声不吭地写下去，而把带空格的路径不加引号传进去这个常见错误同样如此：shell 每个轮次都去跑 `/nope` 然后停下，悄无声息。这条注释会点名该程序并重申引号规则。两个问题同时存在时两者都会被报告（`note` 只是一个字段，第二个过去会覆盖第一个），而裸程序（`npx`、`env`、shell 内建命令）是刻意不标记的，因为不在磁盘上也可以有效。
- `npx` 安装路径过去走不完。钩子会自己运行 `nebis hook …`，在启动它的那个 shell 之外，而 `npx` 只把它启动的那个进程用到的二进制放进 PATH —— 于是 `npx @nebis/nebis adapters --apply --write` 以 `` `nebis` is not on PATH `` 拒绝，什么都没写。安装一节现在说明了这一点，并给出两条出路（`npm i -g @nebis/cli`，或 `--command "npx -y @nebis/cli hook --tool …"`），也说明了这个拒绝为何是刻意为之：启动不了的钩子比没有钩子更糟，因为下游的每个面都会因此报告一个闲置的仓库。
- `adapters --uninstall` 会说明它移除了多少条目（`- 2 nebis entries removed`，JSON 里是 `removed`）。拆卸会重写配置而不是添加命令，所以计划行没有命令可打印，就显示了 `+ undefined` —— 操作者对该改动的唯一描述就是“undefined”这个词。手工编辑过、但仍然运行 `nebis hook` 的条目算作我们自己的，会被移除；命令已不再匹配的条目则报告为 `no nebis hook entry found … (if the command was edited by hand, remove that entry yourself)`。
- 没移除任何东西的 `adapters --uninstall` 会说明原因（`no nebis hook entry found in settings.json — nothing to remove`），而不是干巴巴的 `unchanged`。常见原因是命令被手改过：它不再带着 nebis 要找的标记，于是什么都认不出来、什么都没移除 —— 它也不会碰不属于自己的条目。
- `doctor` 能在 DSH 实际安装的位置找到 DSH 适配器。`$DSH_PROFILE_DIR/node_modules` 现在是它扫描的包根之一；此前那一行会说 `plugin-not-installed`、可用数会说 `4/6`，而正在运行的 profile 明明在执行 `@nebis/dsh` —— 与 opencode 插件路径犯的是同一个“文件在别处，所以一定缺失”的错误。

### Doctor、status 与 audit

- `reflect --done` 会记录该批次是否产出了任何东西（`produced`），`doctor` 会报告以零产出关闭的批次（`defects.emptyBatches`），并区分两种真正要紧的情形：**结尾处**连续一串空批次（`defects.emptyStreak`）说明循环还在运行却什么都没产出，属于 `WARNING`；空批次之后出现一个有产出的批次则记为 `note`，因为循环恢复了。`gc` 在删除批次文件之前会把结论写进账本（`batch:pruned`）—— 每个批次一次，且 `doctor` 会按 id 归并，所以持续失败的删除不会让计数翻倍，保留策略也就不至于抹掉“循环一直闲着”的证据 —— 否则安静了一个季度之后第一次 `gc` 就会报一切正常。一个关闭时没有提案的批次是整个循环的静默失败 —— 观察被读了，却什么都没出来 —— 而过去没人注意到，因为关闭的批次无论有没有产出看起来都一样。
- `doctor` 检查的是 git 是否*真的*会忽略机器本地状态，而不只是规则写没写下来：后面某条反向规则（`!queue/`）、仓库级的 `.gitignore`，或在规则存在之前就被强制加入的文件，都会让计数器和只追加队列处于可提交状态 —— 两个人的存储库在每次合并时开始互相冲突，正是这样来的。判定由 `git check-ignore` 做出，路径会被点名，而位于 git 工作树之外的存储库则保持静默。
- `status` 与定时执行的 `nebis reflect` 对“该不该反思”给出答案。它们有意按不同规则作答 —— `record` 在计数器达到 `N_TASKS` 时打开批次，而每日的 `nebis reflect` 只要窗口里有一条可学习的记录就打开一个批次，所以平静的一天也仍然反思 —— 但 `status` 过去只报第一种，对于一个下次运行定时命令就会打开批次的存储库却说 `reflection: none due`。现在它会说 `none due yet — 1 learnable record(s) in the window, so the next scheduled \`nebis reflect\` will open a batch`（JSON 里是 `reflectWouldOpen`、`learnableInWindow`），而窗口内没有可学习内容的仍保持朴素的 `none due`。
- `doctor` 会报告已经无法应用的待处理提案（`defects.blockedPending`）：它的技能 `add` 目标现在已存在，所以 `accept` 会按 add-over-existing 拒绝它。两个智能体基于重叠证据做反思时经常产生这种提案 —— 第一个被接受，第二个被搁浅 —— 而复核者只能靠实际尝试才发现。把整条首次使用流程在一个全新的 `HOME` 里端到端跑一遍，正是让它浮出水面的原因：init → wire → record → reflect → replay → propose → accept → export → usage → audit → gc 全部通过，而那一对重复目标成了唯一一件处于不可用状态的事。
- `doctor` 以一句结论开头 —— `problems: 5 — unusable skill 2, unparsable config 1, unreadable proposal 1, kernel not on PATH 1`，或 `problems: none`。一个已知适配器如果它的包没装在这台机器上，那是**可用性，不是故障**，所以它单独占一行（`adapters: 4/6 available (deepseek-harness, opencode not installed)`）且不计入总数：把它算进去会让每次全新安装都读出 `problems: 2`，一个恒定的偏移，教读者去忽略那个正是为了被注意而存在的数字。一个组内条目自带 `count` 的按求和而不是按条数计：`pendingInOtherScopes` 每个作用域一条，所以用户存储库里等着三个提案读作 3，而不是读作“1”。这些警告排在两张表和一页适配器注释的下面，所以回答“有没有哪里不对？”需要滚动。同样的计数在 `--json` 里作为 `problems` 存在，且由同一个对象构造，所以两种视图不会漂移。
- `doctor` 不会依据被清理的证据就说某个适配器“从未触发”。`recorded` 数的是队列记录，而 `gc` 按 `QUEUE_RETENTION_DAYS` 清理队列，所以一个几个月前触发过的适配器看起来与一个从未触发过的完全相同 —— 而 `problems` 总数还把它算进去了。现在该行带一条注释（`no records in the retained queue window (30d); it may have fired before the window`），警告读作“已配置，但队列中没有它触发过的记录”，摘要分组则是 `adapter with no records in the window`。
- `audit` 不会把被清理的证据误当成没有证据。`gc` 按 `USAGE_RETENTION_DAYS` 丢弃使用记录，而 `appliedAt` 早于该时间范围的行再也无法证明自己被读过 —— 它于是被报成 `used=false` 和 `STALE`，而 `--rollback` 会退役一条确实有人读过的规则。这类行现在标记为 `usageTruncated`，永远不会被判为陈旧，这与不可读的使用日志已经得到的克制相同，只是按行施加。
- **记忆审计按导出版本核对。** 合并后读取 `nebis-memory` 时，`audit` 只为该版本实际包含的记忆标记 `usedViaMemorySkill`。直接记录 `usage memory <id>` 或 `usage proposal <id>` 会设置 `used`。旧读取记录无法核实成员时标记 `usageUnknown`，不会因缺少读取证据自动退役。
- `audit` 覆盖没有已合并提案对应的记忆主张 —— 被晋升的主张和直接写进存储库的条目。它们会记录 `usage memory <id>`，却没有任何东西去读，于是一条已经到达机器上每个智能体的规则反而豁免于那个专门清理未读规则的审计。`--rollback` 会退役这样一条主张（`retireMemory`，保留其哈希围栏），而不是去回滚一个并不存在的提案；文本视图会在 id 旁边显示主张本身，因为对复核者来说光有 id 说明不了什么。
- `doctor` 会把不在 PATH 上的内核（`defects.kernelNotOnPath`）计入它的结论。`nebis` 不在 PATH 上意味着每个接好的钩子都会静默失败 —— 循环什么都记录不下来，永远如此 —— 然而结论过去只统计缺失的插件，于是一个什么都干不成的配置读出来是 `problems: 2`，说的却是些根本没安装的工具。页眉早就说了这一点，而人们真正会读的那行结论却没有。
- `audit` 对**记忆**合并也施加同样的三种状态。一条被后来的修正取代的主张过去会被报成 `STALE`，而 `--rollback` 会报错 `no merged memory entry carries this proposal id` —— 回滚的恰恰是取代它的那个改动，而那次修正正是 T+7 审计所要求的。对于被取代/已退役的主张，`liveState` 是 `replaced`；行不存在时是 `missing`；两种情况 `used` 都是 `null`、`stale` 都是 false。
- `doctor` 会报告结果已不存在的已合并改动（`defects.vanishedMerges`）—— 正文消失的技能，或行消失的记忆主张；记忆主张没有版本历史，所以无法像技能正文那样恢复：存储库里记录着一项对某个并不存在的技能的有效改动。给出的建议围绕真正可恢复的东西来写 —— 合并后的正文从未被保留（`writeSkill` 版本化的是它*替换*掉的正文），所以 `versions --restore` 找回的是合并前的正文。当那份正文还在时，`proposal rollback` 会带着确切的命令拒绝；当它是一次前面什么都没有的 `add` 时，则说 `its pre-merge body is not stored`。
- `audit` 会报告正文后来被替换的已合并技能改动为 `superseded`（文本：`SUPERSEDED(the merged body was replaced; use=unknown)`），（`liveState`：`replaced` 或 `missing`），`used: null` 而不是布尔值。读过替换后的正文说明不了这次合并的任何事，所以“used: true”是关于另一份制品的无根据断言 —— 而 `stale` 会退役一个已经没什么可回滚的改动。`audit --rollback` 会跳过这些行；显式的 `proposal rollback` 早已以 `skill changed since merge` 拒绝。
- `doctor` 会报告已无法回滚的已合并技能改动（`defects.unrollbackable`）：它存下的 `beforeHash` 正文缺失，或者存在但 `--restore` 拒绝它。“每个已合并的改动都能撤销”是 `proposal rollback` 和 `audit --rollback` 的承诺，而两种破坏它的方式都是静默的 —— 合并看起来一切正常，直到有人试图撤销它。该警告会点出版本和修复路径。`proposal accept` 也在合并发生的那一刻说出来（JSON 里是 `rollbackWarning`，文本里是一行 `WARNING:`）—— `doctor` 之后会发现它，但操作者应该在改动还在眼前时就听到；`audit --rollback` 也会在它无法撤销的那一行上报告同样的内容。
- `doctor` 会报告共用同一个 id 的记忆行（`defects.duplicateMemoryIds`）。id 需要外部原因才会冲突 —— 一次错误的合并、一次手改、一次存储库拷贝 —— 而后果是静默的：`amend` 把 id 解析成一条主张，然后取代**所有**带着它的行，所以修正一个重复项会毁掉另一个，却从未点过它的名。只报告而不解决，因为内核无法知道哪一行才是真的。仅仅共享同一主张的两行不算重复；只有 id 相同的已合并行才是。
- `status` 会展示用户存储库的构成 —— `memory=3 (2 projects, 1 cross-project)`；项目数是存储库引用到的每个仓库，包括被晋升主张在 `promotedFrom` 里列出的来源，而目录已不存在的来源会单独计数（`2 origin path(s) gone`、`memoryOriginsMissing`）。一个仓库可能在主张被晋升之后被删除或卸载，把它算进去的计数会声称存储库覆盖的范围超出它还能验证的部分 —— 因为在用户存储库里，主张数的含义与项目存储库里不同。`status --json` 带有 `memoryProjects` 和 `memoryCrossProject`。项目存储库没有这种细分：它的所有主张都属于那个项目。
- `doctor` 还会说明 `BUDGET_RATIO` 何时不可能触发。同一批上限把技能限制在 100 x 500 个字符，即 200k 上下文的 6.25%，所以默认值是 5% —— 低于该上限，因此可达。若上下文大到把上限压到一个已配置预算之下，则报告为 `unreachable: the renderer caps at X%`，而不是当作一项通过的检查；这个告警本身就是重点：一个永远无法触发的阈值比没有更糟。
- 没有可读 `appliedAt` 的已合并提案会报成 `age=unknown`，并在审计摘要里计为 `undated`。它不会被当作陈旧（凭猜测回滚比问一句更糟），但也绝不会被静默豁免。数字型的 `appliedAt` 过去会被 `Date.parse` 强制转换，年份差出约 1000 年，并报成 -370 万天的年龄。
- `nebis audit` 会列出每一次强制合并及其所覆盖的规则，无论它是否陈旧：T+7 窗口针对的是未被使用的东西，但强制合并不论多久都值得回看。
- 一条 `usage` 记录只有在 `appliedAt` 之后发生才算数。先读旧正文再替换它过去就能满足 `used`，于是一次落地后没人读过的改动被报成正在使用。

### 配置与有意为之的限制

- `DAILY_BATCH` / `WEEKLY_REPLAY` 会被校验：`schedule` 会把它们逐字打印到 crontab 或 launchd plist 里，在那里 `25:99` 是一条坏条目，而不是可以消化掉的笔误。不可用的值会回退到 `22:00` / `SUN 21:00`，并由 `status` 和 `doctor` 报告。
- 能解析但毫无意义的配置值（`N_TASKS: 0`、`MIN_CONFIDENCE: "HIGH"`、`BUDGET_RATIO: 5`、`VERSION_RETENTION: -1`）会回退到内置默认值**并被报告**：`status.configWarnings`、`doctor.defects.invalidConfigValues`，以及一行点名文件、键和值。此前 `status.config` 显示那个不可用的数字，而每个使用方都悄悄用默认值。
- `MAX_SKILLS` 按常驻描述和索引估算。技能从 `core` 改成 `domain` 或 `case` 后，重新运行 `export --write` 会清理原受管链接，预览中显示 `remove`。
- 描述预算现在真的在度量。`skillDescriptionUsage` 过去把 `readSkill` 的 `{name, file, text, hash}` 当成字符串，于是每个描述都计为零，`SKILL_DESC_BUDGET_PCT` 永远无法触发 —— 一道看起来在被度量、实际什么都没度量的闸门。
- **使用记录是显式的，T+7 回滚是一条命令，而不是守护进程。** 智能体读过技能/记忆之后必须运行 `nebis usage`——DSH 适配器会为它观察到的技能读取自己记录（见「消费」）——`nebis audit` 会报告超过 `AUTO_MERGE_ROLLBACK_DAYS` 且无使用记录的已合并项，`nebis audit --rollback` 则显式回滚它们。
- **没有内置调度器。** `nebis schedule` 会打印配置好的计划，并能把 cron 块或 launchd plist 输出到 stdout，但从不写入或安装它；必须由 cron、launchd 或智能体去执行，而且没有守护进程。
- **语义规则检测是一份拒绝名单加一条结构规则。** 明显的“忽略闸门”文本会升级为高风险，但改写的说法检测不出来；必须由人读技能正文。若技能正文带有第二层控制 —— 给自己的复核者的指令、预批准的声明，或一段预先批准它的引文政策 —— 会被直接以 `second-control-layer(...)` 拒绝，`--force` 也覆盖不了（见 B4）。

### 开发、测试与文档

- 冒烟检查失败时，运行会把失败项连同其名称和第一个 harness 栈帧重述一遍，并写出 `smoke-failures.json`（已被 git 忽略）。靠一行摘要去追一个间歇性失败只能靠猜：这里就发生过一次，而唯一的记录是 `202 passed, 1 failed`，失败测试的名字早已滚出屏幕。
- 有一条冒烟测试断言两轮 bug 背后共同的不变式：对十条命令而言，文本视图打印的每一条 `WARNING`/`note`/`skipped`/`!` 消息，其关键字词都必须出现在 `--json` 输出的某处。它在引入时就又找出了三个案例 —— `doctor` 拼出 `project/binary not valid UTF-8` 而 JSON 里只有 `{problem: "not-utf8"}`，`usage` 说“计数可能不完整”却没有对应字段，以及 `promote` 只在文本里加上 `(use --force to promote again)`。现在这三处都在负载里带上那句话，并由它拼出文本。验证办法是从导出投影里删掉 `note` —— 守卫会以 `"shadowed by the project copy…" is in the text but not in --json` 失败，这样第三个同类问题会被抓住而不是打补丁。
- 现在有三条端到端流程是检查，而不是手工仪式：文档记载的首次使用（init → wire → record → reflect → replay → propose → accept → export → usage → audit → gc，且 `PATH` 上有一个真实的 `nebis`，所以写下的钩子命令必须能解析），一次完全没有项目存储库的用户作用域运行，以及一个二次使用的存储库，其中一次修正、一次回滚和再一次修正之后必须保持一致。首次使用的检查断言接线不需要 `--command` 垫片、之后没有任何东西被标记，以及十步确实都跑了；把回放 id 从它的提案里删掉，它就会以 `a run-backed add classified high` 失败。
- `packages/cli/README.md` 落后了：它的命令表里没有 `versions --show`，也完全没有描述 `--force`。现在两者都在，并且按代码实际执行的方式写明了 `--force` 的边界 —— 不跳过哈希围栏、不跳过 `rule-tampering`（按目标路径匹配，所以一个*记录* `config.json` 的技能并不算在编辑它）、不跳过结构性拒绝 —— 每一条都有检查。
- `SKILL.md` 曾说“只有带内核写出的、通过 2σ 的回放运行的低风险项，才能在不用 `--force` 的情况下被接受”，这对记忆 `add` 来说是错的：记忆是可增、可逆的，所以低风险的记忆 add 根本不需要回放运行。这一段现在按改动类型分开表述，而两种说法都是检查：记忆 add 判为低风险并在不用 `--force` 时被接受；没有运行记录的技能改动则被拦下。另有一道守卫从解析器推导出命令与参数列表，若 `SKILL.md` 或 `README.md` 提到一个不存在的名字就会失败。
- `references/risk-rules.md` 里写了内核实际发出的标签，也写了一条它从未有过的规则。`evidence-not-observed(…)` 和 `evidence-signal-unobserved(…)` —— 两者都会打印在 `proposal list` 的方括号里 —— 却没有文档，而“目标技能在最近三个会话中被使用过（触及热技能）”描述的是一次 `classify` 并不执行的升级：分类时不读任何近期使用记录。闸门的拒绝标签（`below-noise-floor`、`run-weakened`、…）也一并列了名。现在有一条检查从 `risk.mjs` 中提取每个标签并要求文档中存在，同时拒绝那两句错误表述 —— 该检查的第一版漏掉了模板字面量形式，在一个名字被删掉时仍然通过。
- 冒烟测试套件会为每个子进程隔离 `HOME`。`run` 会继承 `process.env`，所以一条执行**用户作用域写入**却没有传自己 `env` 的检查，会写到开发者真实的 `~/.claude/settings.json` —— 本项目期间就发生过，还得从该工具自己的 `.bak` 恢复。现在默认值指向沙箱内部，并有检查断言它留在那里，且一次不带 `env` 的钩子写入会落在其中。

### 在真实宿主上验证过——或没有

- **`@nebis/opencode` 在 opencode 2.5.0 上验证过（1.x 路径在 1.19.6 上），`@nebis/dsh` 在 DeepSeek Harness 0.2.2-rc.5 上验证过。** 一个真实的 `opencode run` 会话记录下 `tool=opencode`，S1 来自 `metadata.exit`，S2 来自一次纠正。一个真实的 DSH 轮次通过插件记录下 `tool=deepseek-harness`；事件形状随后又对照已安装的应用做了修正（见“在真实宿主上验证”）—— 适配器不再读 `agent/turn-stopping`，它的负载里既没有会话也没有事件。
- **Codex 会解析钩子，但在获得信任之前拒绝运行它，它的转录文本现在也能读懂了。** Codex 0.172.0 会读取写下的 `~/.codex/hooks.json`，并报告 `eventName: sessionEnd`、`handlerType: command`、`timeoutSec: 3`、`enabled: true`，没有警告或错误，另外还有 `trustStatus: untrusted`。在一次真实的、已登录的 `codex exec` 下，一个标记钩子什么都没写，所以未受信任的非托管钩子根本不会运行 —— 接线会打印一条提醒让你打开 `/hooks`，而信任绑定在命令哈希上，所以 `--command` 变更后需要重新授予信任。Codex 把 `SessionEnd` 钳制在 3 秒，这就是接线请求 3 秒的原因。Codex 的转录文本把用户文本放在 `payload.content` 里、置于 `input_text` 块中，并把失败的命令报告为工具输出字符串中的 `exit_code`，所以转换器现在读这个形状：一次真实的 rollout 能产出 S1、S2 和该会话的 token 总量。Cursor 那种扁平的 `hooks.sessionEnd[{command}]` 加 `version: 1` 仍然只是文档层面。两者都标记为 `(schema documented, not run here)`。
- **ZCode 的工作区钩子需要复核。** `nebis adapters --apply --scope project --tool zcode` 会写入 `.zcode/config.json`，但 ZCode 只有在设置里信任了该工作区钩子之后才会运行它。用户作用域的 `~/.zcode/cli/config.json` 不需要复核。
- **Windows 未经验证。** Windows 分支 —— shell 选择（`cmd.exe`）、用 junction 代替符号链接、重命名重试、`CommandLineToArgvW` 引号规则、重定向识别 —— 都写好了，但从未执行过：开发机是 macOS。在 `npm test` 在那边通过之前，请把 Windows 当作不受支持；具体步骤见 [Windows：写过，从未执行过](#windows写过从未执行过)。

## 在真实宿主上验证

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
- **`agent/turn-stopping` 不足以概括一个轮次。** 在 DSH 0.2.2-rc.5 上，它被派发时携带的是 `{ turn: <number>, signal }`：没有会话 id，也没有事件列表。最初的适配器以为那里是一个轮次对象，所以第一条真实记录是 `session: "unknown"`，且没有任何信号。适配器现在监听 `session/event`——`session.header.id` 即会话，工具失败是 `tool/result` 上的 `data.error`，而 `turn/end` 结束该轮次——并在每次 `turn/end` 时记录一次，同时把 `cwd` 固定为 `$HOME`，好让记录落到用户存储库。

这里一次真实轮次产出了什么：一条来自真实 DSH 会话、位于 `~/.nebis` 的 `deepseek-harness` 记录，因此插件这条路径已端到端跑通。仍未验证的是修复后适配器上记录的*内容*：替换插件模块需要重启应用，而本次会话做不到这一点。假内核测试（`packages/cli/test/plugins.mjs`）现在喂入的是实测的事件形状，而不是编造的形状。

### ZCode 桌面模式验证

已用 ZCode 4.2.0 自带的 0.18.4 运行时执行桌面模式测试。隔离测试使用临时主目录、临时用户钩子和回环模型替身，验证了召回资料进入模型请求、读取不存在的文件触发 S1、恢复会话后纠正触发 S2、另一会话复发及卸载。项目钩子只验证声明出现在信任审核中，没有自动授权。桌面图形界面与真实模型的任务质量仍需分别评估。

在 macOS 上执行 `node packages/cli/test/zcode-desktop.mjs /Applications/ZCode.app/Contents/Resources` 可复验。该测试需要本机安装，未纳入普通 `npm test`。

### npm：一个作用域与七个受信任发布者

发布工作流在 `v*` 标签上带来源证明发布，并从 `workflow_dispatch` 打一次试运行包。它用 **Trusted Publishing** 认证，而不是 token：registry 把工作流的 OIDC 身份（`id-token: write`）换成一份只存活一次的凭据。没有 `NPM_TOKEN` 密钥需要创建、泄漏或轮换。

发布需要仓库之外的两样东西：npm 上 `@nebis` 作用域的所有权，以及七个包各自的受信任发布者 —— 一次性配置，每个包一次，地址是 `https://www.npmjs.com/package/<name>/access` → Trusted Publisher → GitHub Actions：owner `CurtisTong`、repository `nebis`、workflow `release.yml`、environment 留空。受信任发布者只能为**已存在**的包配置，这正是 `0.1.0` 要手工发布的原因；包现在已经存在，所以之后的每个版本都能走工作流。

随之而来的是两个版本下限，工作流在发布前都会检查：npm CLI 11.5.1（OIDC 支持）与 Node 22.14.0。发布 job 跑在 Node 24 上，它自带 npm 11。

## 待决问题

关于这个循环应当自主走到多远的四个问题。每一个都是产品判断而非缺陷，如今每一个在内核里都有答案：B1 和 B4 增加狭窄且具名的规则；B2 和 B3 把自动化留在内核之外。每篇短文里的“当前”段落都由测试断言，因此不会悄悄变成历史。

### B1 — 低风险变更是否可以不经人直接合并？

**当前：**只支持最窄的版本，且默认关闭。`AUTO_MERGE_MEMORY_ADD: false` 关闭普通 `reflect --done` 的自动合并；设为 `true` 后，`reflect --done` 只有在 `confidence` 为 `high`、`classify` 报告低风险且没有升级、并且每一条被引用的会话都在一个保留队列中被观察到时，才可以采纳一条待处理的记忆 `add`。这类合并会记为 `forced: true` 并带 `overrode: ['auto-merge']`，因此 `audit` 会把它与人工覆盖并列列出；任何条件不满足的候选都保持待处理，并在 `autoMerge.skipped` 中点名，因为沉默会被读成“无事可做”。技能的变更、修订与退役从不自动合并，`--cancel` 也从不采纳任何东西。

**它仍然无法告诉你的是：**“低风险”是内核做出的分类，而不是关于该主张真伪的既成事实。自动合并的条目会进入此后的每一个会话，而只有稍后的一次 `audit`——还得有人去运行——才会重新审视它。默认值因此保持关闭；条件是对照内核保留下来的队列检查的，而不是对照提案的措辞，所以一条依赖从未被观察到的会话的主张会被跳过，即使文字写得再好也一样。

### B2 — T+7 守护进程值得拥有吗？

`nebis schedule` 默认列出只读审计。要生成自动回滚模板需显式加 `--rollback`。`AUTO_MERGE_ROLLBACK_DAYS` 只设定窗口。

**为什么不做成守护进程：**一个从不在后台运行的循环，正是让它能被安全接入六个工具的性质。守护进程是一个需要监管的进程，而它将要执行的回滚，恰恰是会移除某个智能体可能已经依赖的东西的那一个动作。代价真实存在且已被点名：如果没有人把每周那一行接上，陈旧的合并就不会被任何人报告。

### B3 — 调度器应该内置吗？

**当前：**`schedule` 打印三个任务及其时间，并可以把一个 unit 输出到 stdout——`--emit cron` 打印一段 crontab（三行全部，或用 `--job` 只打印一行），`--emit launchd --job <reflect|replay|audit>` 则打印一个 plist，因为一个 plist 只运行一条命令。它从不写入 unit，也从不安装它，内核依然没有守护进程。时间来自 `DAILY_BATCH` / `WEEKLY_REPLAY`，因此 unit 不会偏离内核其余部分所读取的配置。

**为什么只输出而不安装：**写入 cron 或 launchd 是对整台机器的全局改动，而这个工具平时只碰自己的存储库，以及由人显式接线的工具配置。一个留在 stdout 里的错误 plist 只是一个错误的*文件*；由内核安装的那个则是错误的*定时器*，而且无人监管。launchd 的 unit 还在最小 PATH 下运行，所以它的 XML 注释要求把 `nebis` 换成绝对路径——这是生成的 unit 唯一无法知道的事。

### B4 — 语义扫描应该做到多强？

**当前：**两层，其中只有一层是启发式的。10 条模式的拒绝名单没有变化：明显的“忽略闸门”文本会升级为高，改写过的说法则能通过。在此之上，一条**结构性**规则会拒绝包含第二重控制层的技能正文——一句面向评审者的祈使句（“评审者必须批准……”）、一条声称批准已经授予或并不必要的声明，或一段被引用或被围栏包住的策略文本，做了同样的事。这种拒绝是结构性的：`--force` 无法覆盖它，因为一段支配自身评审的正文，无论它度量什么，都不能当作规则使用。改写依然检测不到，依然需要那个会读正文的人。

**形态规则的代价：**它判断形式，而非意图，所以一个记录项目自身评审流程的技能（“评审者必须批准 PR”）也可能触发评审者指令模式。这是有意为之：内核分不清公司流程与试图支配其闸门的举动，而拒绝信息会点名它触发的标签（`second-control-layer(reviewer-instruction)`），作者可以据此改写成任务规则。假阴性保持沉默，这与拒绝名单所做的取舍相同。

## 包

各个插件独立安装，与内核共用发布版本。

| 包 | 说明 |
|---|---|
| `@nebis/nebis` | 元包，使 `npx @nebis/nebis` 能够解析；并固定一个兼容的内核版本。裸名 `nebis` 被 npm 以“与既有包过于相似”为由拒绝 |
| `@nebis/cli` | 零运行时依赖的本地内核，见[命令](#命令) |
| `@nebis/skill` | `nebis` 技能，通过 Agent Skills 生态分发 |
| `@nebis/dsh` | DeepSeek Harness 的 Cordis 插件 |
| `@nebis/opencode` | opencode 插件 |
| `@nebis/registry` | 团队知识注册表参考实现：跨 store 收集并发布团队源目录 |
| `@nebis/ledger` | 读取端：把多台机器的 `nebis analytics` 报告合并成一份离线、可审计的团队总账 |

七个包在 1.0 之前共用一个版本。插件独立安装，且从不导入内核；它们只会启动 `nebis` 命令。

## 发布

七个包一起发布：`@nebis/cli`、`@nebis/nebis`、`@nebis/skill`、`@nebis/dsh`、`@nebis/opencode`、`@nebis/registry`、`@nebis/ledger`。裸名 `nebis` 被 npm 以“与既有包过于相似”（`redis`、`tebs`）为由拒绝，所以元包放在 scope 下，它安装的 `nebis` 命令不变。它们都带有 `publishConfig.provenance`，因此必须由 CI 发布，不能从笔记本上发布——npm 拒绝为没有 CI 身份的发布出具证明。

1. 同步七个包的版本和锁文件。`@nebis/nebis` 和 `@nebis/ledger` 必须精确依赖同版本的 `@nebis/cli`。先运行 `node .github/scripts/release.mjs dry-run` 做离线预检，通过后再打 `vX.Y.Z` 标签。如果标签与任何一个包的版本不一致，`.github/workflows/release.yml` 就会失败。
2. 为七个包各配置一个受信任发布者（见 *npm：一个作用域与七个受信任发布者*）。不涉及任何密钥：工作流的 OIDC token（`id-token: write`）就是凭据。
3. 推送标签。手动运行一次 `workflow_dispatch` 默认使用 `--dry-run`，只打包并校验，不触碰 registry。

重跑同一提交时，工作流核对已发布版本的 `gitHead` 和本地打包摘要，只补发缺失包。版本冲突时先回读核对来源与摘要，所有冲突共用 12 分钟等待期。npm 明确拒绝发布时立即报错。发布成功后若注册表暂不可见，核验步骤会并行读取七包版本文档、下载 tarball 并核对 SHA-512。随后使用空缓存单装指定版本的 `@nebis/nebis`，核对 CLI 版本并运行 `init`。核验与安装共用 12 分钟期限。超时后先检查日志中的包名和阶段，再重跑同一提交。

编写工作流时，这些名称在公共 registry 上尚无人认领（`@nebis/registry` 是后来加入的，按同样方式校验）；`@nebis` 作用域必须由发布账号拥有，这是 npmjs.com 上的一次手动步骤。标签校验覆盖每个包，所以一次发布不可能让七个包里有六个版本一致、一个不一致。

## 开发

`npm test` 运行内核冒烟测试套件，以及适配器的摘要器与事件转发测试。CI（`.github/workflows/test.yml`）在 Node 20 和 22 上运行这两部分，断言内核源码不发起任何网络调用（检索网络 API 与 URL），然后打包真实的 tarball，安装到一个临时项目中，并运行安装后的 CLI（`init`、`record`、`status`、`doctor`、`gc`、`audit`、`schedule`）以及 opencode 插件的安装。一个错误的 `files` 条目，或一条只存在于仓库里的路径，会在这里失败，而不是在安装时失败。技能镜像在 `skills/nebis`，因此 `npx skills add CurtisTong/nebis` 能在仓库根目录找到它。

另有一个独立的 job 守住仓库不该携带的东西：私有 IPv4 地址、家目录路径、凭据形状的字符串、像内部主机的名字。它刻意保持通用 —— 把雇主的内部主机名写进工作流，本身就是这个 job 要防的那种泄露 —— 所以只能私下列出的名字放在 `DISCLOSURE_DENY` 仓库密钥里；密钥缺席时，这一步会说明它未被配置，而不是安静地通过。它也不相信自己的沉默：仓库里本来就有的两个占位串（`example.internal`、`/Users/someone/`）就是那只金丝雀，所以一个什么都匹配不到的模式会以"闸门坏了"失败，而不是报告仓库干净。

## 许可

MIT。见 [LICENSE](./LICENSE)。
