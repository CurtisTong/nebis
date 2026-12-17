# @nebis/cli

[English](README.md) | **简体中文**

`@nebis/cli` 是 nebis 的本地命令行内核，负责采集会话信号、校验提案和生成报告。它不调用模型，不打开网络连接，也不保管凭据。

使用 Node.js 20 或更高版本。以下命令安装 npm 发布版，在临时目录中验证采集、复盘和回放。演示结束后自动清理。

```bash
npm i -g @nebis/cli
nebis --version
nebis demo --locale zh
```

> **版本要求。** 本节新功能需使用 0.6.1 或对应源码。npm 0.2.0 尚不支持 `today`、`knowledge`、`setup --uninstall`、`sync`、`feedback`、`experiment` 和部分任务、技能及费用报告扩展。下文以当前源码为准。在仓库根目录用 `node packages/cli/bin/nebis.mjs --help` 核对命令。在其他项目试用源码时，进入目标项目，将示例中的 `nebis` 换成 `node /path/to/nebis/packages/cli/bin/nebis.mjs`。

**0.6.0 验收本次交付。** 在 DSH 从本轮回执打开验收卡。在 ZCode 或终端运行 `nebis today` 或 `nebis feedback --pending`，核对项目、时间和任务 ID，再复制预览命令。确认后才保存判定，也可以跳过。

**0.5.1 修复说明**

- **任务验收**　DSH 中途开启召回会保留此前可识别的交付。其他项目的任务歧义不会阻塞当前项目验收，重送同轮纠正也不会重开已完成的复验。
- **重复纠正**　过滤旧版 DSH 事件中的宿主提示。提案生效前开始的任务不计为该版本漏召回。预览失败时保留编辑内容，并按方案提示正文长度上限。
- **知识治理**　回滚旧提案前须先撤销后续变更。项目改名后仍可核对治理历史并重新预览恢复操作。旧窗口保存额度上限不会恢复已暂停的自动化。

| 你想做什么 | 从这里开始 |
|---|---|
| 接入或移除宿主 | [安装、复用与复查](#安装复用与复查) · [按宿主安装](../../README.zh-CN.md#安装) |
| 查找重复纠正 | [核对失败记录与技能读取](#从重复问题到收益评估) · [检查是否复发](#自动召回与同类错误复发) |
| 记录任务验收 | [任务与反馈](#导入本地用量与核对任务) · [自动召回实验](#在日常任务中观察自动召回) |
| 解读成本和收益 | [离线报告](#离线报告与任务成本) · [效率评分](#解读效率评分) |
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

`nebis recall --preview --task-type bugfix -- "修复订单导出"` 可只读查看分类、提示头开销和剩余预算。在 `recall` 中，`--task-type` 需搭配 `--preview`，优先于 `.nebis/config.json` 的 `RECALL_TASK_TYPE`（默认 `auto`）。`RECALL_TASK_BUDGETS` 按类别设置 `limit`、`maxBytes`、`maxTokens`。`simple-qa` 默认 1 条、384 字节、96 Token，`bugfix` 默认 3 条、768 字节、192 Token，`complex-dev` 和 `default` 继承全局限制。分类预算只能收紧全局上限，Token 按 UTF-8 字节数除以 4 向上取整。

自动匹配会过滤“为什么”“what is”等通用问句用语，保留 `CAN` 等全大写缩写。`recall --preview --json` 的 `decision.action` 表示注入（`inject`）或跳过（`skip`），`reason` 给出总体原因，`skipped` 按原因统计已检查但未选中的候选。达到条数上限即停止检查。普通 `recall` 仍按原词检索。

`UserPromptSubmit` 在提交任务时默认查询当前作用域，默认通过 `additionalContext` 返回最多 3 条完整资料，单次上限为 1024 字节和约 320 Token。按项目、宿主和会话分别计算过去 24 小时的累计上限，默认 2048 字节，每次注入的提示头也计入。曝光日志损坏导致预算无法核实时，自动注入暂停，仍可手动 `recall`。自动升级钩子遇到自定义包装命令时会停止写入，请先核对原命令。没有命中时静默。宿主会把这些资料发给当前模型，启用前确认该库可以用于该模型。自动召回不记作使用。`--tool claude-code` 也支持此选项，仍通过 `SessionEnd` 采集。ZCode 额外采集 `PostToolUseFailure` 和同会话已有工作后的明确纠正。新增事件只保留工具名和规范化文本的摘要指纹，不保存原始命令、错误或提示词。单独的 `Stop` 不具备同等能力。

将示例 ID 换成已合并或已回滚的本地提案。`recurrence` 默认比较合并前后各 7 天，必要时根据已过时间、回滚或替换时间对称缩短窗口。在相同项目、宿主及来源中精确匹配可核对的 S1 或明确 S2 引用。同一会话只算一次，后窗排除前窗出现的会话。`observed` 表示再次观测到，`not-observed` 表示有对照但未发现相同引用，`insufficient-data` 表示证据不足。措辞变化可能导致漏匹配，结果不能证明修改的因果效果。

## 任务开始前检索，完成后看趋势

```bash
nebis recall --limit 3 --json -- "订单导出 分页"
nebis outcomes --days 7 --tool opencode
```

在任务开始时用简短的模块名、错误名或技术词查询。`recall` 只读本地，按中文相邻双字和英文技术词匹配，记忆标签和技能名权重更高。`--limit` 可设 1 到 50。返回有效记忆和技能入口，按需打开 `file`，结合当前代码判断，历史案例只作参考。查询不调用团队网络服务，也不写使用记录。真实使用后才用 `nebis usage memory <id> --scope <project|user>` 记录。`--scope project` 或 `--scope user` 可限定单库。默认同名技能按项目、已配置的团队目录、用户、内置依次选择。用户库中标有其他项目来源的单项目记忆不会带入当前任务。

`reflect --compact --json` 保留批次摘要和一份 S1/S2 记录。`batch.records` 是快照总数，顶层 `records` 是筛选后的数组。无批次时仍返回 `due: false` 和记录数。省略 `--compact` 可重读完整批次。两种方式都可能打开批次并增加尝试次数，只读探测用 `status`。

宿主可用 `nebis reflect --compact --expect-batch ID [--expect-attempt N] --json` 限定已打开的批次。`N` 是读取前的尝试次数。批次不存在或不匹配时命令失败，不会新开批次或增加次数。先用 `nebis reflect-submit --check --json` 探测支持情况。若旧版 npm 安装不支持，请升级宿主实际调用的 CLI。

`nebis reflect-submit --scope user|project --json` 从标准输入读取 `{batchId, attempt, auto, drafts}`，其中 `batchId` 和 `attempt` 取自本次读取返回的 `batch.id` 和 `batch.attempts`。成功后批次已关闭，无需再执行 `reflect --done`。`auto: false` 留待人工审阅。仅在用户授权后传 `auto: true`，它只尝试合并本次提交中符合条件的新增记忆。普通 `reflect --done` 仍由 `AUTO_MERGE_MEMORY_ADD` 控制。

`drafts` 可为空数组。每条草稿只含 `scope: memory`、`action: add`、`target: memory.jsonl`、`claim`、`confidence` 和 `evidence`。证据 `{session, step, signal}` 中的 `step` 从 1 开始，指向精简结果的 `records`。内核核对批次、尝试次数和证据，分配提案 ID。自动合并要求声明和推导的置信度都为 `high`，风险低、无升级，且每条证据都来自不同的已观测会话，来源为 `plugin` 或 `native-hook`。未通过自动审核的提案保留待审，原因见 `autoMerge.skipped`。若提交中断，先核对待审项，再人工收尾。

`doctor` 的 `queueByTool` 保留所有入队数。只有 `native-hook` 和 `plugin` 来源计入宿主的 `recorded`、`lastSeen` 和 `live`，手动上报及无来源的旧记录不证明接入成功。OpenCode 2.x 在插件进程中按轮次记录增量，1.x 保留原汇总方式。

`outcomes` 比较最近 N 天和前 N 天。每个窗口按宿主、项目、会话去重，计算出现过 S1 或明确 S2 纠正的会话占比。只统计原生钩子及插件来源。跨窗口会话在各自有记录的窗口内计数。Token 是已上报正数之和，附带记录覆盖数，缺失显示未知。采集范围、任务组合和保留时间都会影响趋势，不能据此推算节省工时。

`nebis recall --preview --tool zcode --session <id> -- "订单导出"` 只读预览指定会话的剩余额度和筛选结果。省略会话 ID 时按新会话预览。`nebis effects --json` 中的 `fixedBytes` 是所有提示头的总字节数。`failedSessions` 和 `correctedSessions` 按曝光后统计，`postReadSessions` 只统计同版本实际读取后还有观测的会话，`postReadFlaggedSessions` 对其中发生失败或明确纠正的会话去重。

`nebis insights --impact pairs.json` 汇总质量、样本覆盖和成本。带 `round`、`difficulty` 或 `knowledgeIds` 的配对报告还会通过 `breakdown.overall.allRuns` 列出两组所有尝试的开销，包括失败轮。`tokens.netSaved` 只比较双通过轮并扣一次维护成本。全量消耗差不能直接解释为节省。

`analytics` 的 `proposals.mergedInWindow` 按合并时间计数，`replay.window` 排除未评分基线、执行或解析失败。原有累计状态桶和回放判定仍保留。Ledger 缺少窗口字段时标记 `not-carried`。

调度模板绑定工作目录和 `--scope`，默认只运行 `audit`。只有 `schedule --rollback` 才生成自动回滚命令。已安装的定时任务不会自动更新。`export --write` 会清理已降级为按需加载的受管链接，技能预算按覆盖后的常驻描述和索引估算。`exit` 回放可用 `input: "artifact-stdin"` 将两侧快照交给同一检查器，并校验每次标准输出的 SHA-256 回执。

## 命令

记忆已写入但提案仍在待审区时，修复存储后重试同一条 `proposal accept <id>`，保留原有审阅要求。内核核对提案来源、正文和版本关系后只补记合并结果。历史冲突或旧写入缺少可核实的提案摘要时保留待审状态，请人工核对 `memory.jsonl`。要撤销已生效的内容，先完成合并再执行 `proposal rollback <id>`。如果记忆已撤销但提案仍在合并区，修复存储后可重试同一命令。内核会核对记忆编号、正文和版本关系，切换分支后若同号提案对应不同记忆则拒绝写入。技能恢复和回滚会校验快照文件名中的哈希。

`analytics --days` 接受 1 到 3650 的十进制整数，非法值以退出码 2 拒绝。

```
init                    为某个作用域创建存储库
hook --tool <id>        翻译原生工具钩子负载并将其入队
record                  从 stdin 读取规范化记录，入队，判定是否触发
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
skills audit|overlap|optimize [--dir <path>]  只读检查技能、触发重叠与优化建议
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
（`invalid`）报出来，而不是整条调用都拒绝。DSH 适配器用它记录宿主每一回合实际加载了什么，并带上 `--tool` 与 `--source plugin`，让这条记录能算作采纳证据：没有来源的读取会被 Knowledge impact 排除，只留在读取记录里。这里 `--source` 只接受 `plugin` 或 `agent`；`native-hook` 属于 `nebis hook`，传它会以 2 退出，所以手工调用无法冒充宿主观测。

MIT。见[主 README](https://github.com/CurtisTong/nebis#readme)。
