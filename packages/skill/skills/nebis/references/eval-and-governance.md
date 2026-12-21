# nebis · 治理、发布与回放细则（按需查阅）

> 本文档承接自原 `SKILL.md` 的扩展口径，仅在执行自动召回预览、知识治理、重复纠正审阅、团队发布或脚本回放时按需阅读。主闭环见 `../SKILL.md`。
>
> **RFC-0002 清理说明**：原 `eval` 分组（18 个评测/BI/实验/费用/反馈命令）、`reflection-usage` 与 `@nebis/ledger` 已归档移除；`today` 已瘦身为纯 L1 待办入口，`report` 归入 `ops` 分组。下文仅保留活跃的 `knowledge`、`corrections`、`recall`、`recurrence`、`replay`、`remote` 等口径作为参考，若引用到已移除的 `eval` 命令请忽略。
## 任务前召回与采纳后复查

用户要求接入自动召回时，先用 `nebis adapters --apply --tool zcode --auto-recall` 预览，确认目标和授权后才加 `--write`。也可指定 `claude-code` 或 `codex`。用 `nebis adapters --json` 查看各宿主的 `autoRecall` 能力。项目默认只查本库，`RECALL_SOURCES` 显式增加团队、已晋升的用户记忆或内置技能，`RECALL_SEMANTIC_GROUPS` 可定义本地同义词。先核对来源和发送授权。默认每次最多 3 条、单次 1024 字节和约 320 Token，同一项目和宿主的同一会话近 24 小时累计上限 2048 字节（含每次提示头）；弱匹配、任务里已写出的要求、同会话已注入或已读取的版本以及只差标点的近似主张会被跳过。用 `nebis recall --preview --tool zcode --session <id> -- "任务关键词"` 查看指定会话的候选内容，不写曝光。省略会话 ID 可预览新会话。工作区钩子留给用户审核信任，不自动授权。ZCode 只配置 `Stop` 时没有完整事件覆盖。

用 `nebis recall --preview --task-type bugfix -- "修复订单导出"` 检查 `policy`、提示头和剩余预算。加 `--json` 可查 `decision.action`、`reason` 和已检查候选的 `skipped` 分类计数。通用问句可能不触发自动召回，可手动 `recall` 核对。在 `recall` 中，`--task-type` 需搭配 `--preview`，覆盖 `RECALL_TASK_TYPE`（默认 `auto`）。查看 `ranking.source` 和 `decision.manualOnly` 判断权重来源与暂停自动注入的版本。`RECALL_TASK_BUDGETS` 按 `limit`、`maxBytes`、`maxTokens` 收紧全局预算。`simple-qa` 默认 1 条、384 字节、96 Token，`bugfix` 为 3 条、768 字节、192 Token，`complex-dev` 和 `default` 继承全局上限。

判断召回是否值得保留时，用 `nebis effects --json` 分开看注入、真实读取和后续 S1/S2。曝光不是读取，后续信号只是关联。读取其余问题、技能风险与配对成本时，用只读的 `nebis insights --json`，不要据此自动删除或退役知识。

用户要判断某条提案是否减少了重复错误时，运行只读命令 `nebis recurrence <id> --days 7 --json`。报告实际窗口、匹配会话数及分母，并注明缺失或歧义证据。`observed` 表示新会话出现了相同引用，`not-observed` 仅表示当前样本未发现，`insufficient-data` 表示无法判断。不要从摘要还原原文，也不要仅凭未复发推断因果收益。

## 核对任务、验收与实验

- `nebis knowledge --json` 中先核对 `governance.first`。治理时用 `knowledge inspect` 查看本地来源，`knowledge govern` 从标准输入预览，人工核对旧版本与恢复方式后才能带 `reviewToken` 和 `--write`。模型或依赖变化后重新评估，不主动恢复自动化。
- `nebis pilot --examples` 查看清单，`nebis pilot --file pilot.json --json` 核对独立配对的质量、人时、实付和 Token。只计实测、互斥的时间，分开报告各宿主和去最佳任务结果。
- `nebis corrections --json` 查独立会话的明确纠正。先由用户核对对象、约束和适用范围，不能从指纹还原原文。`corrections review --json` 从标准输入预览，人工确认后带 `reviewToken` 和 `--write`。代码、配置和提案另审。后续独立任务须分别复查匹配、提供、采用、验收和同类复发。
- DSH 按项目、会话、任务号或轮次号和对应入队记录精确匹配本轮写入回执。收到回执后 5 分钟内，「验收本次交付」只导航到唯一匹配的卡片。过期、歧义、不匹配或缺少稳定标识时仅用手动列表，不按时间猜任务。核对项目、宿主、时间和任务号，选择判定或跳过，预览后由用户二次确认。未经明确授权，不开启自动模式或向外部模型发送验收数据。
- ZCode 和 CLI 优先用 `nebis today --locale zh` 看近 24 小时、跨日待办与实验进度，或用 `nebis feedback --pending` 展开列表。复制目标项的预览命令，例如 `nebis feedback --task <id> --review-token <hash> --accepted`。保留固定任务 ID、`reviewToken` 和作用域，用户确认后才运行预览给出的固定 `--write` 命令。用户在终端里希望直接逐步确认时，可运行 `nebis today --review`（交互；仅处理突出的一项，最后确认才写入，非终端或 `--json` 拒绝）。新活动、测试结果或反馈使旧快照失效，重新读取列表并预览。`nebis feedback --task <id> --review-token <hash> --skip` 只预览跳过当前快照，确认写入后验收仍未知。
- `today.reflectionUsage` 和 `daily.cost.usage.reflection` 是同一窗口的复盘用量，费用已计入维护开销。不要重复相加。回执缺失时先核对操作历史，不手工补造账单。

- `nebis feedback --latest --accepted` 只预览，不能代替核对回执。批量传 `--batch <id,id>`，分钟按每项计算。`--task <id> --test-result checks.json` 独立关联技术报告，不能代替业务验收。按版本核对 `effects --json` 的 `taskEvidence`，同会话的其他任务不能代替本次交付的证据。
- 用 `nebis knowledge --days 30 --json` 查看 `issues`、`versions` 和 `workflows`，核对具体版本、指纹、草稿、回放和提案。缺少证据时保留未知，不根据曝光次数自动改规则。先审查任务卡及脚本，再决定是否运行回放。

- 缺少 ZCode 用量时，告知用户可自行选择 `sync` 补充项目根会话与子请求的用量元数据，导入后重新读取验收卡。仅在用户要求且指定数据库后，运行 `nebis sync --tool zcode --db <file> [--session <id>] [--write]`。先省略 `--write` 预览。仅项目作用域，只读查询本地 SQLite 指定列，按当前项目根会话纳入子孙请求。每次显式调用重查 `--days` 窗口（默认 7 天），写入时按请求摘要合并，同会话同步用量替代快照，不后台轮询。保留标识摘要、时间、模型与计数，不导入消息、工具正文、原始会话 ID 或配置。不要自动搜索数据库或分享路径、终端历史、原始队列与配置备份。
- `nebis tasks --days 7 --prices prices.json --json` 查任务边界。ZCode、Claude Code 和 Codex 提示钩子优先用任务 ID，同轮去重，缺 ID 时按新请求切分，继续或纠正可能沿用前一任务。核查推断，旧记录无边界时按项目、宿主、会话回退，轮次未知。执行成功不能代替验收。
- 记录实测时间和用途时预览 `nebis feedback --task <id> --review-token <hash> --corrected --minutes 8 --maintenance 2 --purpose delivery`。用当前项目的完整 24 位任务 ID，跳过时省略明细。`--accepted`、`--rejected`、`--corrected` 三选一。纠正后重新等待验收，不再计作首次通过。首次通过看首次判定和纠正，验收、人工与维护分钟分别取最近明确值。分钟非负，缺失不填零。任务用途为 `delivery`（默认）、`maintenance` 或 `experiment`。只在用户明确要求记录时加 `--write`。
- 只有版本匹配且通过产物核验才有知识采用凭证。`nebis feedback --task <id> --review-token <hash> --accepted --evidence test --knowledge skill:orders@0123456789ab --proof proof.json` 中的版本须来自该任务的 `knowledgeIds` 或 `readIds`。`--evidence` 默认 `user`，核验要求 `test`、`ci` 或 `commit`。清单仅含 `taskId`、`knowledgeId`、`file`、`sha256`，上限 64 KiB。清单和产物都用项目根相对路径，拒绝链接和越界。附带 `--proof` 或 `--test-result` 时核对原命令与文件路径，用户确认后原样加 `--write`，保留已有的任务 ID 和令牌。核对产物完整小写 SHA-256，反馈保留清单摘要。标签或口头主张无法证明采纳，摘要匹配也不能代替测试或证明因果。
- 同一用户的 DSH 窗口按本地日历日合计最多主动提示一次。实验按组在任务分配时以 20% 概率预抽样，只向已入样任务主动提示，不补抽。`nebis feedback --pending --sample 20` 仅稳定筛选当前列表。
- 只有能确认用户实际看到入样卡片的宿主，才可执行 `nebis feedback --task <id> --review-token <hash> --displayed --write`。后台查询、预取和命令预览都不算展示。无法确认就留未知，不能根据应答补记展示，展示也不代表应答。
- 在 `nebis experiment report --json` 中按组核对 `reviewSampling` 的抽中、展示、明确应答、跳过和缺失。无 `--review-token` 的手工反馈与诊断分列。保留原分组和全部入样任务作分母，跳过不算应答。存在展示通道且抽中任务零应答时停止效果判定，先排查展示与应答缺失；`reviewSampling.displayChannel` 为 `none` 的宿主（如 ZCode）改用明确验收与纠正证据判断效果，零应答不推断拒绝。详见[本地报告的解读](references/analytics-format.md#本地报告的解读)。
- 项目实验先用 `nebis experiment plan --days 14`，经授权用 `nebis experiment start --days 14 --write` 启动，锁定 14–30 天。提示钩子按类型和工具为符合条件的新会话分组，目标 1:1，同会话不换组。基线跳过自动召回，候选遵循正常策略。每项真实任务只做一次，禁止用旧记录事后分组。用 `nebis experiment report --prices prices.json --json` 报告分母、缺失、基线污染和进度。差值按已知会话等权，候选减基线。金额带价格依据：`estimate` 是本地费率乘实测用量，`scenario` 是假设金额，`unknown` 是没有价目来源，`mixed` 是同币种混用依据；情景金额不能当实测费用，费用差值要求双方依据一致且已知，否则留空。二元指标逐项 95% Hoeffding 区间假设会话独立，排除缺失结果。模型分层属事后分析，反复查看或早停会影响解释。需提前结束时先预览 `nebis experiment stop`，有授权再加 `--write`。

## 找出重复问题，验证收益

- `nebis gaps --days 30 --json` 查找重复信号。`nebis gaps --show <hash> --json` 只在本地核查会话。先看已有提案，不重复提交。精简复盘的 `repeated[].recordIndexes` 指向该快照顶层 `records[]` 的零基下标，不能拿它当会话中的步骤号。不能将历史查询结果直接补入当前批次。
- `nebis health --json` 先看 `review` 并检查会话证据和当前正文。`check-coverage` 先核对是否采集了读取。相关性不能证明技能出错，无读取记录也不能直接退役。已安装 `PostToolUse` 读取钩子时不要重复上报。
- `nebis impact --file <path> --json` 比较经过授权的本地配对数据。先报告质量变化与双通过分母，再分别报告扣除维护开销后的分钟和 Token。有 `breakdown` 时同时列出 `overall.allRuns` 的全量开销，单独说明失败轮，不能把提前失败产生的差额算成节省。示例只能验证格式。无真实数据时用 `nebis impact --examples` 展示模板，不填猜测值。
- `nebis cost --days 7 --prices prices.json --json` 分币种列出估算和覆盖率。`tasks` 和 `cost` 支持 `--tool`、`--model` 精确筛选。用 `nebis cost --examples` 查看按百万 Token 计价的本地模板。顶层 `basis` 默认为 `estimate`，示例为 `scenario`。情景金额只作假设，估算与实际账单分开报告。
- `nebis roi --days 30 --file pairs.json --prices prices.json --json` 仅用时间窗口筛日常活动。省略配对文件时只解读本地观测结果，不推算配对净节省。提供文件时分析整批，报告双通过净节省、独立任务中位数、去掉最大正收益任务后是否转负及金额敏感性。两侧和维护开销可加 `billing`，提供 `provider`、`model`、`ts` 和总和等于 `tokens` 的 `input`、`cacheRead`、`cacheWrite`、`output`。缺量或缺价时金额未知，本地估算不能作为账单。
- `nebis daily` 和 `nebis weekly` 分别看滚动一天和七天，可选 `--prices prices.json` 与 `--impact pairs.json`。三种报告均先看 `efficiency.coverage.pending` 和六项分母，按 `accounting` 分列用途，按 `adoption` 区分曝光、读取、凭证采纳、验收和后续复发。每日 `priority` 最多三条，具体口径见 [分析格式与本地报告](references/analytics-format.md#本地报告的解读)。`nebis insights --projects dir1,dir2 --prices prices.json --html` 按 `P1`、`P2` 汇总 `dashboard` 的任务、日期、模型、技能上下文、知识与分币种金额。未指定公共价目表时用各项目的本地价目表。看板以摘要标识模型、技能和知识，其他章节仍取当前库，分享前审查整份报告。主要报告和 `setup`、`status`、`doctor` 可加 `--locale zh`。
- `nebis patterns --days 30` 只读查看至少两个独立宿主会话的关联指纹、变体、类别和置信度，不能直接认定共同根因。`nebis stale --days 30 --file baseline.json` 只读复核，基线可省略。`items[]` 每项用 `knowledgeId` 固定版本（如 `memory:build@0123456789ab`），`dependencies` 将包名映射到 `package.json` 原声明，`files` 将项目相对路径映射到 64 位十六进制 SHA-256。缺少使用记录时先核实采集。

## 评测派发与规则复核

- 验收安装先核对 CLI 与代理入口的 `nebis --version` 一致，再用 `nebis demo --locale zh` 在临时项目和主目录演练全流程，示例不能证明真实收益。
- 安装或升级先用 `nebis setup --tool zcode --json` 预览，按宿主可替换为 `claude-code` 或 `codex`。仅唯一明确识别宿主时可省略 `--tool`。版本检查只读本地包信息，默认项目作用域。只在明确授权后加 `--write`，不要自动授信。卸载先在相同作用域预览 `nebis setup --tool zcode --uninstall`，写入只移除受管命令，保留自定义钩子、信任设置、配置备份和存储数据。遇到链接配置请停止写入，先核对实际宿主路径。
- 用 `nebis skills audit --dir ./extra-skills`、`nebis skills overlap --dir ./extra-skills`、`nebis skills optimize --dir ./extra-skills` 只读检查常驻描述开销、触发重叠和优化建议。可省略额外目录，外部技能使用情况未知。`nebis improve --skill x --draft` 需要至少两个独立会话在读取当前版本后首次出现相同具体信号。结合来源、定位行与回归检查复核，不直接改技能。
- `nebis ranking --task-type bugfix --file pairs.json` 针对指定类别预览，先手工选择对应配对，参数本身不筛数据。自动召回按版本优先用类别快照，再回退全局和相关性。按类别卸载也要带同一个 `--task-type`，`auto` 只用于召回预览。
- 批量评测在派发前运行 `nebis preflight --file manifest.json --json`。用已冻结的哈希锁定任务和源码，要求 `ok` 为真。只用 `dispatch` 中对应轮次和组别的绝对目录，拒绝后不得猜路径或沿用旧目录。跨项目复用时在配对中同时声明 `sourceProject`、`targetProject` 和实际版本化 `knowledgeIds`。
- `nebis conflicts --json` 查看冲突位置，`nebis improve --json` 定位读取后重复失败的技能步骤，`nebis lessons --file checks.json --json` 从正反对照检查中整理困难场景。核实草稿再按正常提案流程处理。
- `nebis ranking --file pairs.json --json` 仅预览收益权重。仅用真实、单条版本化知识且至少三个独立任务的证据。退化与改善并存或仅一个任务退化时不调权。无改善且至少两个任务退化，或质量持平且至少三个双通过任务的同一指标总节省和任务中位数均为负时降至 0.9 倍。对应退化或双通过任务达到五个时降至 0.75 倍。显式加 `--prices prices.json` 可用金额代替 Token，仍看人工分钟和纠正次数。若预览显示 `manualOnly: true`，写入后该版本仅供手动检索。至少五项独立任务每轮都退化，或每轮双通过且资源增耗、人工分钟和纠正次数均未减少时才暂停。明确确认后才能使用 `--write` 替换，`nebis ranking --uninstall --write` 清空全局权重。生成本地可视化报告用 `nebis insights --impact pairs.json --html --write --locale zh`，不自动分享。


## Publishing to a hosted team brain (only when asked)

A team may keep its shared knowledge in a hosted service instead of a directory.
`nebis publish` is the only route out, and it never runs during reflect or
export:

1. only a proposal already in `merged/` can be published — the human gate has
   happened, and publishing does not re-decide it;
2. `nebis publish <id>` prints the plan (slug, body hash, policy, every refusal
   reason) and writes nothing; `--write` is what runs the configured remote
   provider (`NEBIS_REMOTE_PROVIDER` / `REMOTE_PROVIDER`, e.g.
   `@nebis/provider-gbrain`). There is no built-in provider: with none
   configured the command says so instead of falling back to a backend;
3. success is `verified`, which means the provider's `verify` read the page
   back with this proposal's id and body hash. A provider exit code is never
   enough: it can report `0` while the remote side failed.

`nebis publish all [--write]` applies the same decision to every merged proposal
that is eligible and not published yet. It never overrides anything: a job parked
for a person, a page whose body changed since it was published and a policy
refusal are listed with their reason and left alone, so `--force` does not exist
for it. The direction is one-way — team knowledge does not come back into the
store. `nebis pull` only prints what the team brain returns; it writes nothing.

Run it only when the user asks you to publish, and never to "share" something
you decided was useful. Skills are refused unless the team turned
`PUBLISH_ALLOW_SKILLS` on, and a withdrawn page needs a team admin when the
provider has no delete path (the gbrain provider's wrapper does not). 仅检查本机
provider 配置时用 `nebis provider doctor --no-probe`（已配置的 provider id 是
`custom`）。省略 `--no-probe` 会发起团队查询。`nebis publish retry` 可能重新发送
内容，只有在用户授权的发布范围内才能执行。


## /nebis replay: measure, don't type numbers

用 `nebis compare --file compare.json` 预览 `artifact-stdin` 回放卡。清单示例为 `{"id":"rt-check","target":"build-guide","baseline":"before.md","candidate":"after.md","checker":"node check.mjs","runs":3}`。清单可加 `runId` 读取已有测量。授权后加 `--write` 只新建卡，不执行检查器。另行回放前先核对两份正文、卡和检查脚本。

A skill proposal is adopted only with a kernel-written run. The task card lives
at `replay/tasks/<id>.json`:

```json
{
  "id": "rt-maven",
  "target": "maven-jdk8",
  "runs": 3,
  "score": { "type": "number" },
  "baseline": { "cmd": "./measure.sh baseline" },
  "candidate": { "cmd": "./measure.sh candidate", "artifact": ".nebis/replay/candidates/maven-jdk8.md" }
}
```

- `nebis replay` lists cards and recorded runs. `nebis replay --examples` prints
  three starter cards (a `number` card, an `exit` card and a container card);
  copy one into `.nebis/replay/tasks/` and replace both commands.
- Running the same measurement again does not strengthen the evidence. The kernel
  counts attempts per card id, candidate body and baseline body: a proposal citing
  anything but the first usable run is escalated (`run-selected(k/n)`), because
  taking runs until one improves is a selection, not a measurement. Editing the
  card does not reset that count; a *new* card does — and copying a card is not a
  way around it either: a second card whose commands, score and sample size are
  the same as another card's is the same measurement (`card-copy`), whatever it
  is called. Two cards for one body are legitimate only when they measure
  different things. Re-run only after the card or the body changed — or say why a
  human should accept it with `--force`.
- 执行前检查 `baseline.cmd`、`candidate.cmd`、调用脚本、工作目录、`env_allow` 和 `env`。确认两侧用同一标准测量，候选命令确实读取 `candidate.artifact`。哈希只能证明文件内容，无法证明命令使用过它。
- 核对任务卡的 `executor` 和配置 `REPLAY_EXECUTOR`、`REPLAY_IMAGE`。`REPLAY_REQUIRE_ISOLATION` 会拦截采用宿主测量结果的提案，不能阻止命令先在宿主执行。需要隔离时先确认实际使用 Docker，例如 `"executor": { "type": "docker", "image": "node:22-alpine" }`。环境变量白名单无法隔离宿主文件。
- 用 `nebis replay run <task> --json` 按卡片指定次数运行（每侧 3–10 次，默认 3）。核对 `verdict`、`warnings` 和 `candidateHash`。写出 `replay/runs/<id>.json` 只表示有运行记录，不能据此宣布改进。
- The run records `taskHash`, the card it executed. Editing the card afterwards
  makes that run stale (`replay-task-changed`), so re-run it before proposing.
- Put the returned id in the proposal: `"replay": { "runId": "r-..." }`.

需要区分真实零通过和基线文件缺失时，使用 `input: "artifact-stdin"`，规则见 `references/risk-rules.md`。两侧共用检查器，先审查它是否真正判断了任务要求。校验输入摘要无法保证检查器使用了正确的标准。

`candidate.artifact` is the file holding the body the candidate command tests.
The kernel hashes it **before** running anything, and the gate refuses a proposal
whose `patch.after` does not hash to the same value: numbers about a candidate
nobody named are not evidence about this patch.

A card may also set `min_effect` (a number, `number` cards only): the gate then
refuses a gain below it (`below-min-effect`). Significance and usefulness are
different questions, and the card's author is the one who knows what is worth the
context the rule will consume. Off unless declared.

`score.type` decides what a gain means. `number` (the default) needs a measured
noise floor: a deterministic `number` task is a `tie`, not a gain. `exit` is a
pass/fail card and is judged on pass counts — a clean sweep against a baseline
that was not clean is `improved`, which is the one result a variance rule can never
express. A `number` command that exits non-zero is not scored at all; set
`score.allow_nonzero_exit: true` only when the metric survives the failure.

Do not type `baseline`, `candidate` or `sigma` into a proposal. The kernel
ignores them and reads the run file.
