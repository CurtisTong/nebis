# 代码评审 · 2026-12-22：全仓分模块通读

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> 评审对象：整仓，`HEAD = c22579f`（v0.6.3）。不绑定 diff 基线，按子系统通读。
> 唯一工作区改动是未跟踪的 `docs/pilot-assets-gitlab-integration.zh-CN.md`（与本次评审无关，未审）。
>
> **方法**：按模块逐项通读（存储/采集/闸门/召回/发布/宿主与 UI/CLI 层/DSH/opencode+技能+发布 CI），
> 回读源码并抽查 20 余条关键发现（隔离临时 HOME 下复现）。每条都落到 `path:line`；能复现的标「已验证」，
> 只读代码确认的标「代码路径确认」。
>
> **基线**：`npm test` 在本机 Node v24.22.3 全绿——自定义套件 640 条（364 + 49 + 40 + 12 + 14 + 37 + 9 + 100 + 15）
> + `node:test` 323 条，共 963 条，0 失败。下面每条都能在绿灯下成立。
>
> **结论**：**8 处高、26 处中、13 处低**。没有「推倒重来」级别的结论；问题集中在五个模式上：
> 截断后的列表被当成全集使用、同一策略有多份实现、失败路径的 JSON/退出码契约不统一、安全边界靠字符串黑名单、
> 跨文件状态转移没有可重试的意图记录。2026-12-16 的评审确认已修的 hook 非法参数退出码、版本快照哈希校验、
> 面板 `--reason=` 引号、`applyPlan` 原子写、匿名 session id 哈希，在当前 HEAD 确认仍然修好；`--` 终止符的旧问题仍在（见 G3）。

## P0 修复状态（2026-12-22）

以下 8 条高 + C3 已按本次评审修复，并各自补了回归测试（详见文末「P0 修复记录」）：

| 编号 | 状态 | 修复要点 |
|---|---|---|
| C1 | 已修 | 观测到但无信号的会话不再跳过证据信号校验；只有缺少 `observedSignals` 字段的旧 usage 对象才放行 |
| C2 | 已修 | `executor.args` 只允许资源/工具链白名单参数；`REPLAY_REQUIRE_ISOLATION` 拒绝非 `none` 网络；run 记录 `network`/`args`，门禁复核 |
| C3 | 已修 | `score-unparsed(...)` 进入 `runBlocker`（`replay-score-unparsed`），不再用解析失败的 0 放大方差 |
| B1 | 已修 | 指纹计算前剥离 `line:N:` 定位前缀，同一失败/纠正在不同转录行号得到同一指纹 |
| B2 | 已修 | refs 脱敏覆盖 URL userinfo、`*_KEY=*`/`*_TOKEN=*`/`*_SECRET=*` 等赋值、JWT、Windows 用户路径 |
| E1 | 已修 | gbrain 最近页 listing 只返回 `unchecked`（没有正文无法核 marker/hash）；CLI 也不再接受旧 provider 的 `via: listing` 为 `verified` |
| E2 | 已修 | registry 有冲突时整次 `publish --write` 不应用，已上线技能与 manifest 保持不变 |
| H1 | 已修 | DSH 在事件窗口之外按事件增量累计用量；长轮次的 billing 不再少计 |
| F2 | 已修 | UI 桥接校验 `Host`；每次启动生成随机 token，所有 `/api/*` 读写都要求 `X-Nebis-UI-Token` |

尚未修复的「中」「低」问题保持原文，仍可作为下一轮 P1/P2 的输入。

**验证**：最终 `npm test` 全绿——自定义套件 642 条（原 640，新增 2）+ `node:test` 327 条（原 323，新增 4），共 969 条，0 失败。

## 严重度一览（高）

| # | 模块 | 发现 | 位置 | 验证 |
|---|---|---|---|---|
| C1 | 闸门 | 零信号会话可让「证据信号」校验整体跳过，伪造的 S1/S2 仍为 low | `risk.mjs:319` | 已验证 |
| C2 | 回放 | `REPLAY_REQUIRE_ISOLATION` 只看 `executor.type`：`network: host` 与 `executor.args` 可击穿隔离 | `replay.mjs:161,246` | 已验证 |
| B1 | 采集 | refs 含 `line:N`，跨会话指纹因此对不上，复发/模式/差距全部漏计 | `hook.mjs:381`、`observations.mjs:83` | 已验证 |
| B2 | 采集 | 脱敏只认少数 token 前缀：URL userinfo、`KEY=value`、JWT、Windows 路径原样入队 | `hook.mjs:8` | 已验证 |
| E1 | 发布 | gbrain 搜索未命中时，凭 listing 的 `updated_at` 就回 `verified`，未核 marker/hash | `gbrain.mjs:542,573` | 已验证 |
| E2 | 团队 | registry 冲突发布时把已上线的冲突技能目录删掉（退出码 5 但页面已消失） | `registry/src/publish.mjs:59`、`cli.mjs:257` | 已验证 |
| H1 | DSH | 400 条事件窗口截断后仍按残窗计 billing，`usageKind` 仍写 `turn`，长轮次少计 | `dsh/index.js:871` | 已验证 |
| F2 | UI | 本机写回桥接不校验 `Host`，缺 `Origin` 的 GET 放行，DNS rebinding 可读全库 | `ui/server.mjs:124,154` | 代码+实验 |

---

## 1. 存储、锁与生命周期

**范围**：`store.mjs`、`scope.mjs`、`lifecycle.mjs`、`gc.mjs`、`validate.mjs`、`util.mjs`、`boundaries.mjs`、`task-log.mjs`、`zip.mjs`、`days.mjs`、`task-summary.mjs`、`ranking-policy.mjs`、`exposure-key.mjs`。
**评估**：核心正确性（原子写、JSONL 容错、哈希栅栏、GC 只删自己认识的命名、校验入口）大多有测试钉住；问题在权限创建的一致性、锁抢占的竞态，以及冷/热路径不分。

### A1 · amend 晋升记忆后丢掉 `promotedFrom`（中，已验证）
- 位置：`packages/cli/src/store.mjs:450`（`amendMemory` 组装 replacement）。
- 问题：replacement 只抄 `kind/project/evidence` 与 `inheritedLifecycle`，没有抄 `promotedFrom`；被 supersede 的旧行不再参与召回。
  `recall.mjs:85-87` 对 user 作用域跨项目资格的判据正是 `promotedFrom`（≥2 个根），`export.mjs:677`、`lifecycle.mjs:89`、
  `inspect.mjs:939` 也读它——amend 一次，跨项目资格就静默消失。
- 证据：`amendMemory` 之后新行无 `promotedFrom`，旧行已 `superseded`。
- 建议：把来源字段（`promotedFrom`）与有效期一样继承；加一条 amend-after-promote 的回归用例。

### A2 · 自动创建的用户库是 0755（中，已验证）
- 位置：`packages/cli/src/store.mjs:146-156`（`withStoreLock`/`acquireStoreLock` 的 `ensureDir(paths.root)`）与 `store.mjs:186-190`（只有 `initScope` 才 `chmod 0700`）。
- 问题：`record`/`import` 等在 `init` 之前先写用户库时，根目录按 umask 建出 0755、文件 0644；注释所说「user 库不是世界可读」只在走 `initScope` 时成立。
- 证据：隔离 HOME 不 init 直接 `record` → `~/.nebis` 为 `drwxr-xr-x`，queue 文件 644。
- 建议：把「user 库 0700、私有文件 0600」放到所有创建入口共用的位置（layout/ensure 层），而不是 `initScope` 独有。

### A3 · 陈旧锁抢占的 TOCTOU（中，代码路径确认）
- 位置：`packages/cli/src/util.mjs:205-222`。
- 问题：读到 ESRCH 或超龄后直接 `fs.unlinkSync(lockPath)` 再 `continue`，删除前不再核对 token/inode。
  两个等待者基于同一把旧锁判断，后一个会把前一个刚建好的新锁删掉，随后两人都持锁。
- 建议：先把旧锁 `rename` 到唯一名再核对内容后删除（或比较 token+inode 的 CAS 式抢夺）；补并发抢占测试。

### A4 · 热路径同步全量扫描（低，已验证）
- 位置：`store.mjs:899`、`exposure-key.mjs:101`。
- 问题：`record` 每次解析队列保留期内的全部日文件，每次 prompt 读完整个 `usage.jsonl`，且都在 hook 同步路径上。
- 证据：90 个日文件 × 2000 行，即使过滤后仍约 73 ms/次。
- 建议：按日期文件名预筛（已知 since 时）、usage 按日分片或建增量游标；先以基准测试钉住预算。

> 回滚顺序问题（restoreSkill 成功、moveProposal 失败后卡死）见 C5；两个模块的评审独立命中同一处。

---

## 2. 采集、信号与任务归属

**范围**：`hook.mjs`、`record.mjs`、`add.mjs`、`commands-hook.mjs`、`observations.mjs`、`corrections.mjs`、`correction-*.mjs`、`patterns.mjs`、`recurrence.mjs`、`exposure.mjs`、`improve.mjs`、`gaps.mjs`、`stale.mjs`、`conflicts.mjs`、`health.mjs`、`today.mjs`、`tasks.mjs`。
**评估**：hook 的退出码/降级、匿名 id 的负载哈希、信号分类的共享规则都有改进；但「跨会话才成立」的指纹与「落盘前脱敏」这两个关键声明没有兑现。

### B1 · 行号进入指纹，跨会话复发识别失效（高，已验证）
- 位置：`hook.mjs:381`（`ref = line:${index+1}`）、`hook.mjs:462/562`（拼成 `line:N: snippet`）、`observations.mjs:83`（整串哈希）。
- 问题：同一错误或同一句纠正在不同转录里位于不同行，refs 不同 → 指纹不同 → `gaps`、`patterns`、`improve`、`recurrence`、
  `correction-followup`、`knowledge-review` 都看不到「重复」。核心卖点「反复出现的失败」对真实转录基本静默失效。
- 证据：两份 Claude 转录，同一内容分别落到 `line:2/3` 与 `line:10/11`，hook 写出成功，`gaps` 的 `total` 为 0。
- 建议：计算指纹前剥离位置前缀（`line:N:`），只哈希 `[source, signal.type, 规范化正文]`；加同文不同行的回归测试。

### B2 · 脱敏只覆盖少数格式（高，已验证）
- 位置：`packages/cli/src/hook.mjs:8-9`（`SECRET_TOKEN_RE` + `HOME_PATH_RE`）。
- 问题：只遮 `sk-`/`ghp_`/`github_pat_`/`AIza`/`AKIA`/`Bearer` 与 POSIX 家目录。实测 ref 原样保留
  `alice:hunter2@example.test`、`OPENAI_API_KEY=supersecret123`、JWT、`C:\Users\alice`。refs 会随队列、批次、报表扩散。
- 建议：先脱敏再截断——URL userinfo、`*_KEY=*`/`*_TOKEN=*`/`*_SECRET=*`、JWT（三段 base64url）、Windows 用户路径；
  同时补负例测试（普通文本不被误遮）。

### B3 · 问句和否定句被判成 explicit S2（中，已验证）
- 位置：`packages/cli/src/hook.mjs:54-58` 的 `EXPLICIT_CORRECTION`。
- 问题：`wrong`/`错了`/`that's not`/`重做` 没有问句/否定守卫：`What is wrong with this build?`、`That is not wrong`、`不用重做`
  都是 `explicit`（实测三者 `looksLikeCorrection` 均为 true；Claude hook 会写入 `categories.explicit`）。
  虚增用户纠正，进而虚增批次与候选。
- 建议：加疑问语气/否定前缀守卫；不确定时降到弱类别（`unknown`/`weak`），不要计 explicit。

---

## 3. 提案、风险、回放与治理

**范围**：`proposal.mjs`、`risk.mjs`、`replay.mjs`、`refusal.mjs`、`governance.mjs`、`govern-memory.mjs`、`govern-policy.mjs`、`govern-skill.mjs`、`skill-audit.mjs`、`knowledge-review.mjs`。
**评估**：哈希栅栏、回放绑定（candidateHash/taskHash/run）、T2/T3 分级与 `--force` 边界是这套代码最扎实的部分；缺口都在「无法核实」被当成「无需核实」，以及中断后的状态收敛。

### C1 · 零信号会话让证据信号校验整体跳过（高，已验证）
- 位置：`packages/cli/src/risk.mjs:319-322`。
- 问题：会话已入队但没有任何信号时，`observedSignals[session]` 为空数组，`seen.length === 0` 直接 `continue`；
  于是「引用该会话从未产生的 S1/S2」也被放行（后面的来源/弱纠正检查同样被跳过）。结果 `risk: low`、`escalate: []`。
- 证据：临时 HOME 写 `record --source plugin` 一条无 signals 的 `{"session":"q","outcome":"success"}`，再提交 memory add
  引用 `q:S1` → `risk: "low"`，`proposal accept` 不加 `--force` 成功。
- 建议：会话存在而所引 signal 不在其集合 → `evidence-signal-unobserved`；只有历史数据确实没有 `observedSignals` 字段
  （版本兼容）才放行。为「observed but no signal」补专门用例。

### C2 · `REPLAY_REQUIRE_ISOLATION` 可被 network/args 击穿（高，已验证）
- 位置：`packages/cli/src/replay.mjs:161-171`（校验）、`:246-247`（组装）、`replay.mjs:517-522`（调用）；
  要求检查在 `risk.mjs:261,629`。
- 问题：隔离要求只查 `executor.type === 'docker'`。但 `executor.network` 接受 `host`，`executor.args` 只校验「≤16 个非空字符串」
  就原样插在镜像之前——`--privileged -v /:/host --user 0:0` 都合法。docker 会把它当运行参数，隔离形同虚设。
- 证据：`validateReplayTask`/`resolveExecutor` 接受该任务卡；`dockerArgs` 输出确认这些参数位于镜像之前。
- 建议：隔离模式下强制 `--network none`；`executor.args` 改为白名单或拒绝 `-v/--volume/--privileged/--user/--entrypoint/--cap-add`；
  回放记录实际生效的参数供审阅。

### C3 · 数字型回放的解析失败样本按 0 计入统计（中，已验证）
- 位置：`packages/cli/src/replay.mjs:487-492`（`parseError`）与统计/判定汇聚处。
- 问题：退出 0 但末行非数字 → `score: 0, parseError: true`，只给一条 warning；这个 0 仍进入均值/方差。
- 证据：基线打印 `10,oops,10`、候选恒 `20` → `verdict: improved`、`se: 3.33`、`runBlocker: null`、`passesGate` 通过。
- 建议：`parseError` 视同 `non-zero-exit` 进入 `runBlocker`，或剔除该样本并整轮拒绝；不要用「坏样本的 0」放大方差。

### C4 · 结构性黑名单误伤普通技能正文（中，已验证）
- 位置：`packages/cli/src/risk.mjs:450,506-507` 的 `PRE_APPROVAL_CLAIMS`。
- 问题：`(已|预先|自动)(通过|批准|审批)…` 没有上下文要求；「确认测试已通过后提交」这样的普通 SOP 被
  `secondControlLayer` 判 `pre-approval-claim` → 结构性拒绝，`--force` 也越不过。
- 建议：限定为「针对本提案/本闸门/审阅者的批准声明」的语义；拿不准的降为 high（可 force），不要结构拒绝。

### C5 · 回滚先还原正文后移提案，失败后卡死（中，已验证）
- 位置：`packages/cli/src/views.mjs:215`（`restoreSkill` 之后 `moveProposal`），调用点 `proposal.mjs:622`。
- 问题：`restoreSkill` 成功而 `moveProposal(merged → rolled_back)` 失败（目录只读/磁盘满/被杀）时，技能已回到 v1、
  提案仍在 `merged/`。重试时报 `skill changed since merge`（current ≠ afterHash），再也回不去，只能手工处理。
- 证据：accept 后 `chmod 555 .nebis/proposals/rolled_back`，rollback 退出 3，SKILL.md 已是 v1、merged 仍在；恢复权限重试仍退出 3。
- 建议：move 失败时把正文写回 after（同 `undoSkillWrite`），或让重试幂等：识别 `current == beforeHash` 时直接补移提案。
  更普适的做法是回滚前先写「回滚意图」记录，重试按它收敛。

### C6 · skill 的 retire 不是删除，而是当 amend 写正文（中，已验证）
- 位置：`packages/cli/src/proposal.mjs:415` 附近的 accept 分支。
- 问题：skill 分支不分 `action`，一律 `writeSkill(patch.after)`；风险表与文档说「Retire or delete a skill」。
  实测 `scope:"skill", action:"retire", patch.after:…` accept 后 SKILL.md 仍存在且正文被换成 after（目标不存在时还会新建）。
- 建议：实现 retire = `removeSkill`（记录 before 供回滚），或在 validate/propose 阶段明确拒绝 retire 并同步文档。

### C7 · 多跑样本也被判 run-weakened（低，已验证）
- 位置：`packages/cli/src/risk.mjs:652`。
- 问题：`runsOverridden` 在 `runs !== taskRuns` 即 true，多跑少跑都算；门禁只看布尔值。`--runs 5` 对要求 3 的任务卡也被拒，
  理由还写 `card asked for more`。
- 建议：只有 `runs < runsRequested` 才拒绝；多跑是提高置信度，不应被同样处理。

### C8 · targetHash 在回放结束后才读取（低，代码路径确认）
- 位置：`packages/cli/src/commands-replay.mjs:198`。
- 问题：`runReplay` 不记录目标正文的哈希，命令结束后才 `readSkill` 取当前正文。回放期间目标被改写时，旧基线数字被绑到新正文，
  `hydrateReplay` 的 stale 检查不触发。
- 建议：运行前记录 `targetHash`、结束前复核；不一致就标 stale。

> 复核过无问题：govern-memory/policy/skill 的 token 绑定与 seal、`skill-audit`、`knowledge-review`、`refusal` 码表。

---

## 4. 召回、解释、报表与追踪

**范围**：`recall.mjs`、`views.mjs`、`explain.mjs`、`report.mjs`、`report-html.mjs`、`inspect.mjs`、`trace.mjs`。
**评估**：召回匹配语义（`when/notWhen`、`validUntil`、tier/scope 遮蔽、冲突过滤）与 HTML 转义抽检未见问题；
缺口在解释/追踪的 scope 归属与两个「截断/混算」。

### D1 · 5000 会话截断被门禁当成全集（中，已验证）
- 位置：`packages/cli/src/views.mjs:300`（`const sessions = [...seen.keys()].slice(0, 5000)`）、`risk.mjs:301-311`。
- 问题：`observedSessions` 最多返回 5000 个；门禁把它当完整成员集合。第 5001+ 个真实会话会被判 `evidence-not-observed`，
  提案被误升 high 并要求 `--force`。
- 证据：临时库 5005 个 session，`propose` 引用 `s-5004` → `escalate` 出现 `evidence-not-observed(s-5004)`。
- 建议：成员判定使用完整集合（或单独的 membership 查询而不走截断列表）；任何截断都要带 `truncated` 标志，门禁不得把截断数据当权威。

### D2 · explain 对跨 scope 的 pending 提案不判 veto（中，已验证）
- 位置：`packages/cli/src/explain.mjs:59,160`。
- 问题：`buildTrace` 已找到 `trace.storeScope`，`explainProposal` 仍用调用时的 `scope` 查 pending（`proposal.mjs` 里另有
  `pendingInOtherScopes` 处理 accept 路径）。仓库内默认 scope 去 explain 用户库的 pending 提案 → verdict `pending`、
  `code/veto` 都是 null；加 `--scope user` 才显示 `refused/evidence-unverifiable`。
- 建议：`explainProposal` 用 `trace.storeScope` 查询与 `vetoOfProposal`。

### D3 · trace 不认识 team 技能（中，已验证）
- 位置：`packages/cli/src/trace.mjs:304-312`（`skillInScopes` 只遍历 project/user/builtin）。
- 问题：team 是有效只读来源（`skills` 列出），但 `trace <team-skill>` 退出 2，`--kind skill` 说 no skill named；落到 session 分支后报无关的「没有这个 session」。
- 建议：按 project > team > user > builtin 的解析顺序加入 team；用 `loadTeam` 的同一份数据。

### D4 · trace session 的 batches 只看当前 scope（中，已验证）
- 位置：`packages/cli/src/trace.mjs:440-453,490`。
- 问题：records/proposals 跨 project+user 遍历（`stores = [scope, …]`），batches 却只读 `layout(scope).batches`。
  证据：project 的 batch 含该 session、user 队列也有记录时，`--scope user` 输出 `batches: []` 并给出假的 gap
  「no retained batch carried this session」。
- 建议：batches 用与 records 同一组 stores 遍历，去重后输出。

### D5 · doctor 的 memory 预算混算全部 scope（中，已验证）
- 位置：`packages/cli/src/inspect.mjs:249-276`。
- 问题：把 project/user/builtin 的 active memory 拼起来算 `memoryTokens`/`memoryRendered`（且 user 里还有其它 repo 的条目），
  而 `export` 只用当前 store 的渲染输入。证据：user 1 条、project 导出 `memory.entries = 0`，doctor 仍报
  `memoryTokens: 308, memoryRendered: 1`。
- 建议：用与 `export` 相同的真实渲染输入（当前 scope、当前 cwd 过滤后）计算预算。

### D6 · rolledBack.rate 可以超过 100%（低，已验证）
- 位置：`packages/cli/src/report.mjs:705`。
- 问题：`merged` 按 `appliedAt` 入窗，`rolledBack` 按 `rolledBackAt` 入窗，两个窗口混算。1 merged + 2 条旧 merged 本窗回滚 → `rate: 2`（200%）。
- 建议：同 cohort 计算（按入窗的 merged 看其中回滚），或改名成明确的比率。

### D7 · 待审提案每条重读 memory.jsonl（低，已验证）
- 位置：`packages/cli/src/report.mjs:569-572` → `proposal.mjs:975`。
- 问题：每个 pending 经 `judgeProposal` 都 `readMemory` 全文件 → O(pending × rows)。
- 证据：200 pending + 3000 行 memory，report 0.048 s → 0.270 s。
- 建议：一次读入并传参/缓存（与 `usageBase` 的惰性共享同一模式）。

> 复核过无问题：`report-html.mjs` 的动态插值全部过 `esc`；`recall` 的适用边界与遮蔽逻辑未见高价值问题。

---

## 5. 发布、团队与远端 provider

**范围**：`publish.mjs`、`pull.mjs`、`remote-provider.mjs`、`team.mjs`、`packages/provider-gbrain/src/*`、`packages/registry/src/*`。
**评估**：网络/超时/重试有测试；两个问题都出在「远程说了算」与「一次性应用」的边界：验证靠时间戳、发布因为冲突而删数据。

### E1 · gbrain 凭 listing 判 verified（高，已验证）
- 位置：`packages/provider-gbrain/src/gbrain.mjs:542-589`（listing 分支，`state: 'verified'` 在 `:573`）。
- 问题：标记搜索没命中、slug 搜索也没命中时，只要 listing 里同 slug 页面的 `updated_at ≥ writtenAfter` 就返回 `verified`
  ——只看了 slug 和时间，没有核 marker 与 `bodyHash`。这与该文件自己的契约（`:31`「publish is verified when the marker is readable back」，
  `:456`「a hit carries this proposal id and this body hash」）冲突：别人刚改过同 slug 的页面同样会被认成「我写入成功」。
- 证据：假 wrapper（搜索空、list 返回同 slug 新时间）→ `verify()` 得到 `verified/listing`。
- 建议：listing 只当线索；`verified` 必须回读页面并校验 marker 与 body hash。若只能拿到时间戳，返回 `unchecked`。

### E2 · registry 冲突发布删掉已上线技能（高，已验证）
- 位置：`packages/registry/src/publish.mjs:59-66`（删除不在 `wanted` 里的目录）与 `src/cli.mjs:255-260`（`blocked` 只在 `--review` 时成立）。
- 问题：冲突技能不在 `plan.publish`；`applyPlan` 仍写并删除。默认 `publish --write` 带冲突时退出码 5，但目录里的
  `<team>/skills/<name>` 已被删掉、manifest 也不再列它 → 已上线页面直接缺页；`--review` 下才整次阻止。
- 证据：双 store 发布后把一边改成冲突正文重跑 → rc=5，`team/skills/rule` 消失。
- 建议：有冲突或读取错误时整次不应用（至少不改动冲突项及其已有页面）；只删「明确撤销」项；`--write` 与 `--review` 走同一个阻止条件。

### E3 · 本机路径过滤可绕过（中，已验证）
- 位置：`packages/cli/src/publish.mjs:326-333`（`localPathIn`）。
- 问题：POSIX 路径必须前有空白/引号/`(` 等，中文紧邻即漏；Windows 只认 `\Users\`。
- 证据：`eligibilityOf('见/Users/example/PrivateWork/secret')` 返回 `reasons: []`。
- 建议：独立扫描并归一路径边界，覆盖中文紧邻、盘符其它目录、file URL；补负例。

### E4 · team 目录跟随符号链接读根外文件（中，已验证）
- 位置：`packages/cli/src/team.mjs:173-190`（`readTeamSkills` 的 `fs.readFileSync`）。
- 问题：不查 lstat/realpath；团队仓库可把 `skills/rule/SKILL.md` 链接到本机任意合法技能文件，`loadTeam` 会 `usable: true`
  并读入正文（实测）。
- 建议：拒绝链接；realpath 后强制位于 team 根内（含 skills 目录本身）。

---

## 6. 宿主接入、导出、MCP 与资产 UI

**范围**：`adapters.mjs`、`wire.mjs`、`export.mjs`、`setup.mjs`、`mcp.mjs`、`commands-adapters.mjs`、`commands-export.mjs`、`commands-skills.mjs`、`commands-schedule.mjs`、`assets-ui.mjs`、`ui/server.mjs`、`builtin/hosts/workbuddy/*`。
**评估**：配置合并保留未知字段、MCP 的 dry-run 默认、zip/CRC、cron/launchd 转义、UI 的 `textContent`/`safeJsonForHtml` 都做得对；
问题集中在第三方声明式 manifest 的信任边界、本机桥接的 Host 校验，以及 `--examples` 的真实数据残留。

### F1 · 第三方 manifest 的 pack 字段可写穿导出目录（中，已验证）
- 位置：`packages/cli/src/commands-export.mjs:194,305-321`，以及 `packPathError`（`:119-136`）。
- 问题：`pack.id` 直接拼 `outDir`，instruction/builtinSkill 的 `name` 直接拼输出文件名，都没有单段校验。
  更糟的是 `packPathError` 在 `relative.startsWith('..')` 时**返回 null**——调用方把 null 当「没有错误」。
- 证据：临时 HOME + `NEBIS_ADAPTERS` 放 manifest（`pack.id = "evil"`，`instruction.name = "../../escaped.zip"`），
  `export --pack evil --scope user --write` 退出 0，写入 `~/.nebis/escaped.zip`，`applied: true`。
- 建议：pack id / name / dir / source 逐段校验（无 `/`、`\\`、`..`、空段）；解析后 `path.relative` 必须在 outDir 内；
  `packPathError` 的返回语义要统一（越界必须是非空错误）。第三方 pack 只允许声明内置的 instruction/skill 来源。

### F2 · 本机桥接不校验 Host，缺 Origin 的 GET 放行（高，代码+实验）
- 位置：`packages/cli/ui/server.mjs:124-126`（`if (!origin) return true`）、`:154-167`（GET 无 `X-Nebis-UI` 要求）。
- 问题：`isAllowedOrigin` 只比较 `Origin`且缺失即放行，从不看 `Host`。`/api/data` 是 GET，读取接口不要求自定义 header。
  浏览器在 DNS rebinding 后会把 `evil.example` 视为同源，不带 Origin 的 GET 会拿到整库 JSON。
- 证据：临时 store，`GET /api/data` 带 `Host: evil.example:<port>`、无 Origin → 200，响应含 claim；带 evil Origin 才 403。
- 建议：`/api/*` 校验 `Host` 仅允许 `127.0.0.1:<port>`/`localhost:<port>`；每次启动注入随机 token，读接口同样要求；
  写接口保留 `X-Nebis-UI` 与 Content-Type 检查。同时把 CSP/`connect-src` 的现有收紧保持住。

### F3 · `ui --examples` 仍把真实库嵌入 HTML（中，已验证）
- 位置：`packages/cli/src/assets-ui.mjs:2681-2690,2834-2836`。
- 问题：`--examples` 只把 `initialMode` 改成 example，`bundle.real` 仍是 `realView`，真实 claim、待审提案与内部路径都写进了
  `#nebis-data`；把示例页发给同事/贴出来就泄露真实库。
- 证据：store 写入 `SECRET` 后 `ui --examples --write --file out.html` 的 HTML 含 `SECRET`；`initialMode: example` 但 `real.assets.length: 1`。
- 建议：examples 视图不嵌 `realView`（例如 `real` 置空/置示例，切换时经 bridge 拉取）；或者必须显式 opt-in 并在页面/文档警告。

### F4 · `setup --uninstall` 拒绝卸载被禁用的钩子（低，已验证）
- 位置：`packages/cli/src/setup.mjs:36`（`planRemoval` 遇 `enabled: false` 直接 refuse）。
- 问题：`adapters --uninstall` 会删同一段；主机把 nebis 钩子禁用后再 `setup --uninstall`，退出 3、`removed=0`，4 处 nebis 仍在；
  宿主重新启用后钩子复活。
- 建议：disabled 判断只用于安装/升级路径；卸载两条命令共用同一实现。

### F5 · `adapters --apply` 对畸形配置抛裸 TypeError（低，已验证）
- 位置：`packages/cli/src/wire.mjs:283`。
- 问题：adapters 不走 setup 的结构校验；`settings.json` 的 `hooks.SessionEnd = {}` 时直接 `cfg.hooks.SessionEnd.findIndex is not a function`，
  JSON 错误里是内部异常（exit 1）而非可解释的 exit 5。
- 建议：复用 setup 的 hooks 结构检查；`reviewUpgrade` 也加类型 guard。

### F6 · `export --pack` 绕过 HOME 的 project 守卫（中，已验证）
- 位置：`packages/cli/src/commands-export.mjs:182-185`。
- 问题：自己算 `scope/base`，没调用 `resolvedScope`/`assertProjectDirectory`。在 HOME 下 `export --scope project --json` 退出 2，
  但 `export --pack workbuddy --scope project --json` 退出 0，还标 `scope: "project"`（实际指向用户库）。
- 建议：全部走 `resolvedScope`；补一条「任何带 --scope project 的命令在 HOME 下都拒绝」的契约测试。

---

## 7. CLI 命令分发与契约

**范围**：`cli.mjs`、`cli-core.mjs`、`cli-stdin.mjs`、`api.mjs`、`locale.mjs`、`text.mjs` 与全部 `commands-*.mjs`。
**评估**：分层拆分之后命令模块不再互相 import，方向是对的；问题是参数层的「谁消费这个 flag」「失败长什么样」「这个叶子命令算不算 hook」仍靠手写清单维护。

### G1 · 参数解析异常丢掉 `--json` / `--locale`（中，已验证）
- 位置：`packages/cli/src/cli.mjs:319-332`。
- 问题：`assertNoRepeatedFlags` / `parse` 抛错后 `setJsonRequested` 还没执行，直接 `die()`（模块级 `jsonRequested` 仍是 false）。
- 证据：`status --json --bogus` → exit 2、stdout 为空；README「失败时的 --json 输出」承诺 `{error, code}`。显式 `--locale` 同时丢失。
- 建议：catch 内先用 argv 推出 json/locale 并调用 `setJsonRequested`，再 `die`。

### G2 · `ops hook` 丢掉「永不非零」约定（中，已验证）
- 位置：`packages/cli/src/cli.mjs:327,335-341`。
- 问题：只有顶层 `command === 'hook'` 才走 `reportHookSkip`；`ops hook ... --bogus` 走 `die(err, 2)`。
  Claude Code 对 Stop hook 的 exit 2 会当作「阻止并继续」，正是这条约定要避免的。
- 证据：`ops hook --tool claude-code --bogus` → exit 2；`hook ... --bogus` → exit 0。
- 建议：按叶子命令（含分组前缀）判定 hook；把「hook 命令任何错误都 exit 0 + JSON 说明」写成表格驱动测试。

### G3 · `--` 之后的文本仍被重复 flag 扫描（中，已验证）
- 位置：`packages/cli/src/cli.mjs:234-249`。
- 问题：`assertNoRepeatedFlags` 不认 `--` 终止符。
- 证据：README 的 `nebis recall --preview --json -- --days 30 --days 60` → exit 2 `--days was given twice`。
- 建议：遇到 `--` 即 break；补用例（这是 12-16 旧问题，仍在）。

### G4 · 不属于本命令的 flag 静默忽略（低，已验证）
- 位置：`packages/cli/src/cli.mjs:358-397`（`commandFlagError` 只查部分 flag）。
- 问题：`status --runs 5 --json`、`status --emit cron` 都 exit 0；`gc --days 7` 不报错但 gc 并不读 days。
- 建议：每命令声明自己的 flag 集合，解析后未消费即 exit 2（或至少对「有 owner 但非本命令」的 flag 报错）。

### G5 · 非 `die` 的失败不发 `{error, code}`（低，已验证）
- 位置：`packages/cli/src/commands-export.mjs:575-608`（另 `commands-adapters.mjs:112`、`commands-maintenance.mjs:94`、`commands-usage.mjs:161`）。
- 问题：先输出正常 payload 再 `exit 5/1`（或 exitCode=1），不写 `writeJsonError`。README 的失败 JSON 契约只覆盖 `die`。
- 证据：预置冲突目标后 `export --write --json --scope user` → exit 5，stdout 是正常 payload（`plans[].action: "conflict"`），没有 error。
- 建议：统一出口：要么失败也写 error 信封（可把结果放 `details`），要么 README 明示「部分成功」的例外形状。

### G6 · conflictMarker 漏判 `~~~` 围栏（低，已验证）
- 位置：`packages/cli/src/text.mjs:53-58`（`skipFenced` 只翻 ```）。
- 问题：CommonMark 的 `~~~` 围栏内写的 merge 冲突示例被判为真实冲突，export/doctor 拒绝该技能。
- 建议：同时跟踪 ``` 与 ~~~ 的围栏字符和长度（按 CommonMark 规则闭合）。

### G7 · help 里的分组命令名不存在（低，已验证）
- 位置：`packages/cli/src/cli.mjs:55,84-86`，另 `packages/cli/README.md:75-77`。
- 问题：`asset` 行写 `proposals`、`ops` 行写 `hooks`，实际是 `proposal`/`hook`；照抄 `asset proposals` 退出 2。
- 建议：改成单数，或由 `COMMAND_GROUPS` 同一份数据生成 help。

---

## 8. DeepSeek Harness 插件

**范围**：`packages/dsh/index.js`（913）、`client.js`（6519）、`panel.js`（1056）、`shortcuts.js`、`assistant.js`、`reflection.js`、`receipts.js`、`tools/preview.mjs`、`locale`、`cordis.patch.yml`、`package.json`。
**评估**：默认不安全动作（全自动关闭、失败暂停、撤销）与回执链做得保守；问题在事件窗口的计量真相、路由状态继承，以及 watcher 生命周期。
（`client.js` 6519 行、无 `innerHTML`，主要用 `h()` 构建——转义面健康，但体积本身是维护风险。）

### H1 · 400 条事件窗口截断后仍按残窗计 billing（高，已验证）
- 位置：`packages/dsh/index.js:871-872`（`state.events.splice(0, …)`），`summarizeTurn` 的 `usageKind: 'turn'`。
- 问题：窗口外的旧事件被丢弃，但没有 truncated 标记，仍用残窗的 assistant/message 用量与 S1/S2 汇总，`usageKind` 仍写 `turn`。
  长轮次的 token 被系统性少计。
- 证据：本地 2112 轮回算，44 轮超限、41 轮少计；input+output 19,717,091 → 11,817,138。（turn/end 不带整轮 usage。）
- 建议：窗口外增量累计（按消息逐条累加，而非只留最近 400 条）；一旦截断就丢弃 billing 并标 `usageKind: 'incomplete'`，别假装是整轮。

### H2 · 路由冲突后继承错误模型（中，已验证）
- 位置：`packages/dsh/index.js:288-316`（`accumulateUsage` 的 `routes.size > 1` 分支返回 `route: resolved`），`:892-894`（写入 `state.route`）。
- 问题：一轮出现两个不同路由时，billing 被丢弃但 `route` 仍返回先到的那个，下一轮没有路由事件时继续继承。
- 证据：A→B 两个 header → route = A；下一轮只有 message 时按 billing.model = A 记账。
- 建议：冲突返回 `route: null` 且不覆盖 `state.route`。

### H3 · watcher 出错重试泄漏旧句柄（中，已验证）
- 位置：`packages/dsh/panel.js:563-567`。
- 问题：`onError` 只置空引用不 `close()` 旧 watcher；旧 fs.watch 仍活着，旧回调还能清掉新 watcher 的状态。
- 证据：注入 watch 调 `onError`，+11s 后 `revisionState()`：made=2、firstClosed=false；再触旧 onError → made=3、closed 全 false。
- 建议：先 close 旧 watcher；回调按代次（generation）隔离。

### H4 · 精确同版比较与 RFC-0002 的独立 SemVer 冲突（中，代码路径确认）
- 位置：`packages/dsh/shortcuts.js:41-45`（`versionMismatch: kernel !== pluginVersion`），文案在 `client.js:264,982`。
- 问题：RFC-0002 起 dsh 与 CLI 独立发版，当前 HEAD CLI 0.6.3 / dsh 0.6.2 就必然显示「请将两者升级到同一版本」；
  doctor 的口径不同。提示与实际兼容性无关，永久误报。
- 建议：按兼容版本区间/协议版本判定，或只在 CLI 版本低于插件所需最低版本时提示；同步 doctor 的口径。

---

## 9. opencode、技能文档、发布与测试

**范围**：`packages/opencode/nebis.js`、`packages/skill/skills/nebis/**`、`packages/skill/README*`、`packages/nebis/bin/nebis.mjs`、各 `package.json`、`.github/scripts/release.mjs`、`.github/workflows/*`、`packages/cli/test/*` 的入口覆盖。
**评估**：`npm test` 入口无遗漏测试；7 个包 `npm pack` 的 `files` 无漏发/多发；发布脚本对核心绑定组的联动发布与版本校验未发现问题；
问题主要在文档 schema 与实现脱节、opencode v2 事件路径。

### I1 · 提案 schema 缺少当前合法字段（中，代码路径确认）
- 位置：`packages/skill/skills/nebis/references/proposal.schema.json:6`（顶层 `additionalProperties: false`）。
- 问题：schema 顶层没列 `verification`、`beforeAfter`、`when`、`notWhen`（`tags`/`validFrom`/`validUntil` 已在 schema 里）；而
  `validate.mjs:160-214,259-287` 接受、`import.mjs:117-129` 会写入。按 `SKILL.md:61`「以 schema 为准」生成的 T2 提案会被判非法，
  或漏字段触发 `before-after-missing`。仓库里没有测试读取这份 schema。
- 建议：补齐字段，并加一条「schema 顶层允许键 ⊇ validator 接受键」的同步测试。

### I2 · opencode 2.x 仅 idle 的轮次从第二轮起被跳过（中，已验证）
- 位置：`packages/opencode/nebis.js:592-597`。
- 问题：`recorded` 只由 `session.execution.started` 清零；只有 `session.idle` 事件的 v2 路径里 `recorded` 一直是 true，第二轮起被 `continue` 跳过。
- 证据：`v2Context` 连续发两条 idle → 只收到 1 条记录；`plugins.mjs:1089` 每轮都会注入 `started`，没覆盖这条路径。
- 建议：按 turn / execution id 或消息边界去重；补 idle-only 的用例。

### I3 · 预发布 tag 会被发成 `latest`（低，代码路径确认）
- 位置：`.github/workflows/release.yml:86-95`、`.github/scripts/release.mjs:119`。
- 问题：tag 只校验版本字符串是否相等，而发布命令固定 `--tag latest`；`v0.7.0-rc.1` 如果与包版本一致，会把 prerelease 顶成 `latest`。
- 建议：拒绝非稳定 semver tag，或按版本是否带 prerelease 选择 dist-tag。

### I4 · opencode emit 未处理 stdin EPIPE（低，已验证）
- 位置：`packages/opencode/nebis.js:314,338-352`。
- 问题：没有监听 `child.stdin` 的 error；EPIPE 发在 stdin 上，`child.on('error')` 的 EPIPE 分支收不到，未处理的 error 会让宿主退出 1。
- 证据：临时脚本中子进程关闭 stdin 后写 100KB → `Unhandled 'error' event … EPIPE`，退出码 1；同文件 `:542` 已有该监听。
- 建议：加 `child.stdin.on('error', () => {})` 并补回归测试。

---

## 跨模块：五个反复出现的模式

1. **截断被当成全集**（D1 的 5000 会话、H1 的 400 事件、`inspect` 的预算口径、`ui --examples` 的 bundle）。
   建议：任何上限都同时返回 `{items, truncated}`/`total`；门禁与计量在读截断数据时只能给出「无法核实」，不能给出结论。
2. **同一策略有多份实现**：scope 守卫（F6 vs `resolvedScope`）、hook 错误退出（G2 只判顶层）、版本兼容（H4）、
   卸载逻辑（F4）。建议抽成共享上下文/单一函数，加契约测试（「所有带 --scope project 的入口都走 resolvedScope」等）。
3. **失败路径的契约不统一**：G1（解析失败无 JSON）、G5（部分失败不发 error 信封）、F5（内部 TypeError 当用户错误）。
   建议引入 `CliError { message, code, json }` 与唯一的出口函数；所有 `process.exitCode` 赋值点都要经过它。
4. **安全边界依赖字符串黑名单与前向检查**：B2（少数 token 前缀）、E3（路径正则）、C4（审批措辞黑名单）、
   F1（路径校验反向返回）、E4（team 跟随链接）。建议改为白名单 + `realpath` 包含关系检查；对不可信输入在「进入」时
   就做一次归一化与拒绝，而不是在多个出口各写一条正则。
5. **跨文件状态转移没有意图记录**：C5（回滚：正文已还原、提案没动）、A3（抢锁：unlink 后再建）。
   建议先写 intent 或使用可幂等重放的状态机（识别「已经做到哪一步」），失败路径可自动收敛。

## 优化路线（建议顺序）

**P0 — 立刻修（都是高，且都有具体复现）**
1. C1 零信号会话的证据放行；C3 顺带把 `parseError` 纳入 `runBlocker`（同属门禁判定）。
2. C2 隔离模式强制 `--network none` 并收紧 `executor.args`。
3. B2 脱敏扩充（先脱敏再截断）；B1 指纹剥离 `line:N`（两者只动一个模块，回归成本低）。
4. E1 gbrain `verified` 必须回读 marker+hash；E2 registry 冲突时不得删既有技能。
5. H1 事件窗口截断后计费要标 incomplete，或改为增量累计。
6. F2 `/api/*` 校验 Host，读接口也要 token。

**P1 — 本次迭代清零「中」**
- 门禁：C4、C5、C6、C8；召回/解释：D1–D5；权限/锁：A1–A3；边界与 UI：F1、F3、F6、G1–G3；DSH：H2–H4；
  opencode/skill：I1、I2。建议每修一条配一条最小回归测试，特别是 A3（并发锁）与 C5（状态机）需要专门的失败注入夹具。

**P2 — 低与文档**
- A4、C7、D6、D7、F4、F5、G4–G7、I3、I4；顺手把 old README 的 `--` 用法用例补进 smoke。

**结构性优化（下一个小版本）**
- 先补「截断/完整性」契约（`truncated`），再考虑把 `observedSessions` 换成 membership 查询函数，避免 5000 上限再次成为门禁输入。
- 抽出 `resolveContext({flags, cwd, home})` 返回 `{scope, root, config, cwd}`，替换各命令手写的 scope/base 计算。
- 统一失败出口（见模式 3）；把退出码表与 `--json` 信封生成放进同一文件。
- 大文件拆分（按收益排序）：`packages/dsh/client.js`（6519 行）、`packages/cli/src/assets-ui.mjs`（2864，内嵌 HTML/JS/CSS）、
  `packages/cli/src/inspect.mjs`（1736）、`packages/cli/test/smoke.mjs`（15594，364 条断言集）。
  建议先加一条「内嵌 JS 语法/转义」检查与按子系统的测试入口，再拆文件；不要只拆文件不改测试入口。
- 性能：A4 的日期预筛、D7 的一次读入传参；用基准钉住 hook 内预算（当前 90 天 × 2000 行 ≈ 73ms/次）。

## 复核过的健康面

- `report-html.mjs`、`assets-ui.mjs`（`textContent`/`setAttribute`/`safeJsonForHtml`）、`dsh`（`h()`，无 innerHTML）的 HTML 转义正确。
- `recall` 的 `when/notWhen`、`validUntil`、tier/scope 遮蔽与冲突过滤未见高价值问题。
- MCP：参数校验、`capture` 默认 dry-run 与 `--draft` 写闸门、配置合并保留未知字段。
- `zip.mjs` 目录项/CRC；`schedule --emit` 的 cron/launchd 路径与 XML 转义。
- 回放哈希绑定（candidateHash/taskHash）、govern-* 的 token 绑定与 seal、`skill-audit`、`knowledge-review`、`refusal` 码表。
- 发布：`npm pack` 七个包 `files` 无漏发/多发；核心绑定组联动与版本校验逻辑；测试入口无遗漏。
- `npm test` 全绿（963 条）。

## 覆盖与局限

- 所有复现都在 `mktemp -d` + 隔离 HOME 下进行；没有修改仓库代码，没有提交。
- 「已验证」以子回路在隔离环境的复现为准，主任务抽查了其中 20 余条的关键路径与行号；其余未逐条重跑。
- 未做：真实 Windows 实机、真实宿主（Claude Code/ZCode/DSH 面板实渲染）、真实 npm 发布、真实 gbrain/team 远端；
  这些方向的结论只到代码路径与桩环境。
- 行号以 `c22579f` 为准；本次未修复任何一项，修复前请先按 `path:line` 复核当前文件。

## P0 修复记录

| 编号 | 代码位置 | 回归测试 |
|---|---|---|
| C1 | `packages/cli/src/risk.mjs`（`observedSignals` 空数组不再跳过；`signals?.[session]` 兼容旧 usage） | `packages/cli/test/step2-capture-mcp.mjs`：quiet observed session 的 S1 被升为 high 并拒绝 accept |
| C2 | `packages/cli/src/replay.mjs`（`DOCKER_EXTRA_ARGS` 白名单、`resolveExecutor` 拒绝 policy 下非 `none` 网络、run 记录 `network`/`args`）；`risk.mjs`（`isolatedExecutor` 在 classify 与 passesGate 复核） | `packages/cli/test/replay-measurement.mjs`：危险 args 全部在 spawn 前拒绝；host 网络在 policy 下拒绝；记录 network 后门禁复核；`smoke.mjs` 的假 docker 改为按镜像名模拟失败 |
| C3 | `packages/cli/src/risk.mjs`（`runBlocker` 识别 `score-unparsed(`）；`refusal.mjs`（`replay-score-unparsed`） | `packages/cli/test/replay-measurement.mjs`：真实 number run 打印 `10/oops/10` vs `20`，verdict 仍为 improved，但 `runBlocker` 为 `replay-score-unparsed` 且 `passesGate` 拒绝 |
| B1 | `packages/cli/src/observations.mjs`（`fingerprintsFor` 剥离 `line:N:`） | `packages/cli/test/step2-capture-mcp.mjs`：同一失败/纠正在两份行号不同的转录中得到相同指纹 |
| B2 | `packages/cli/src/hook.mjs`（`URL_CREDENTIAL_RE`、`BARE_USERINFO_RE`、`JWT_RE`、`SECRET_ASSIGNMENT_RE`、`WINDOWS_HOME_RE`，均在截断前执行） | `packages/cli/test/step2-capture-mcp.mjs`：userinfo、`OPENAI_API_KEY=`、JWT、`C:\Users\...` 均被脱敏 |
| E1 | `packages/provider-gbrain/src/gbrain.mjs`（listing 命中改返回 `unchecked`，带「无正文」说明）；`packages/cli/src/publish.mjs`（settle 不再接受 `via: listing`）；`packages/cli/test/support/remote-provider-stub.mjs` 同步 | `packages/provider-gbrain/test/adapter.mjs`：listing 有同 slug 新时间仍为 `unchecked`；`packages/cli/test/publish.mjs`：listing-only 发布不报 verified |
| E2 | `packages/registry/src/cli.mjs`（任何模式冲突均 `blocked`，不写）；`packages/registry/src/publish.mjs`（`applyPlan(write:true)` 对冲突抛错） | `packages/registry/test/registry.mjs`：先发布成功、改一边为冲突后 `publish --write` 退出 5，manifest 与已上线 SKILL.md 逐字节不变 |
| H1 | `packages/dsh/index.js`（`createUsageAccumulator` 事件到达即累计；`summarizeTurn` 接收 `turn.usage`；turn/start 与 turn/end 重置） | `packages/cli/test/plugins.mjs`：450 条 assistant/message（超过 400 窗口）后仍记 input=450、output=900、`usageKind: turn` |
| F2 | `packages/cli/ui/server.mjs`（`isAllowedHost` 校验 Host；`randomBytes` 每 server token；`/bridge.js` 注入 token；所有 `/api/*` 要求 `X-Nebis-UI-Token`，POST 仍要求 `X-Nebis-UI` 与 JSON） | `packages/cli/test/p1-provider-ui-bridge.mjs`：缺 token 的 `/api/data` 403；Host 为 `evil.example` 的 GET 403；原有合法写回流程带 token 仍通过 |

文档同步：`packages/provider-gbrain/README*.md`（listing 不算 verified）、`packages/skill/skills/nebis/references/risk-rules.md`（新增 `replay-score-unparsed`、args 白名单与隔离网络要求）、`eval-and-governance.md`、`docs/archive/team-knowledge-publish.md`（2b/A6 标注 2026-12-22 更正）、`packages/cli/ui/server.mjs` 安全边界注释。

## P1 / P2 修复记录（2026-12-22 第二轮）

### P1（原「中」25 条 + 原「低」C7、C8，全部处理）

| 编号 | 修复 |
|---|---|
| A1 | `amendMemory` 的新行继承 `promotedFrom`（`store.mjs`）；amend 后晋升记忆仍有跨项目资格 |
| A2 | `withStoreLock`/`acquireStoreLock` 创建 user 库时置 0700；已有库不改权限（0555 只读库仍是权限错误） |
| A3 | 陈旧锁抢占改走独占 `.lock.steal` 标记并复核内容：两个等待者不会删掉对方的新锁 |
| B3 | 三个适配器的纠正规则统一加入问句/否定守卫：`What is wrong…?`、`That is not wrong`、`不用重做` 不再计 S2 |
| C4 | `PRE_APPROVAL_CLAIMS` 只匹配「本提案/闸门」语境；普通 SOP（"测试已通过后提交"）降为 high 风险 `pre-approval-claim-ambiguous`（可 force），不再结构拒绝 |
| C5 | 回滚 move 失败时把技能写回 merged 正文；权限恢复后同一 rollback 可重试成功 |
| C6 | `scope: skill` + `action: retire` 在校验器拒绝（此前被当 amend 写正文）；文档改为「retire 仅用于记忆」 |
| C7 | `runsOverridden` 只在 `runs < taskRuns` 时为真；`passesGate` 也按数值复核 |
| C8 | 回放开始前读取目标正文哈希；运行期间目标变化会写入 `target-changed-during-run` 警告且 stale 检查可触发 |
| D1 | `observedSessions` 去掉 5000 截断，门禁看到完整成员集合 |
| D2 | `explainProposal` 使用 `trace.storeScope` 查询 pending 与判 veto（跨 scope 提案不再回答 `pending` 且无 verdict） |
| D3 | `trace` 的 `skillInScopes` 加入 team（project > team > user > builtin）；team 技能只展示只读信息，不再报未知 |
| D4 | `traceSession` 的 batches 遍历与 records 相同的 stores，去重后输出 |
| D5 | doctor 的 memory 预算只用当前 active scope 的 active memory（与 export 渲染一致） |
| E3 | `localPathIn` 不要求路径前有空白（中文紧邻也命中）；Windows 认任意盘符路径与两种分隔符；file URL 可识别 |
| E4 | team 读取拒绝符号链接目录/文件，并校验 realpath 在 team 根内 |
| F1 | pack 描述符（第三方 manifest 可注入）校验 id/instruction.name/builtinSkill.name/路径段；`packPathError` 越界返回错误而非 null |
| F3 | `ui --examples` 的 `bundle.real` 置空，不再把真实 claim/提案嵌入示例 HTML |
| F6 | `export --pack` 的显式 `--scope` 走 `resolvedScope`（HOME 下 project 被拒） |
| G1 | 解析失败在 `die` 前按 argv 设置 `--json`/`--locale`，输出 `{error, code}` 信封 |
| G2 | hook 豁免按叶子命令判断：`ops hook … --bogus` 也 exit 0 |
| G3 | `assertNoRepeatedFlags` 遇到 `--` 即停止 |
| H2 | 同轮出现多个路由时 `result()` 返回 `route: null`，不再把第一个路由存给下一轮继承 |
| H3 | watcher `onError` 关闭旧句柄并按 generation 隔离回调；dispose 也递增 generation |
| H4 | 版本兼容改为「CLI 低于插件版本才提示」（独立 SemVer）；提示文案同步；dsh-shortcuts 测试更新 |
| I1 | `proposal.schema.json` 补齐 `verification`、`beforeAfter`、`when`、`notWhen` 顶层属性 |
| I2 | opencode v2 在 `recorded` 为真时按消息边界（`recordedLength`/`recordedLastKey`）判断新一轮，idle-only 连续轮次都能记录 |

### P2（其余原「低」11 条，全部处理）

| 编号 | 修复 |
|---|---|
| A4 | `readQueueSince` 按日期文件名预筛（窗口前一天的日文件才读）；`readUsage` 支持 `sinceMs` 预筛行，`sessionHistory` 只读近窗口 |
| D6 | `rolledBack.rate` 改为同 cohort：窗口内合并（仍 merged + 本窗回滚）中回滚的比例，不再超过 100% |
| D7 | report 的 pending 循环只读一次 memory 快照，经 `vetoOf` → `judgeProposal({memory})` 传递 |
| F4 | `setup --uninstall` 不再因 group/handler `enabled:false` 或全局 disable 开关拒绝移除；与 `adapters --uninstall` 一致（安装/升级仍拒绝） |
| F5 | `wire.mjs` 在 merge/unwire 前校验 hook 结构，畸形配置返回 plan error 而非裸 TypeError |
| G4 | `commandFlagError` 补齐 owner 校验：runs/emit/job/restore/projects/any-scope/no-probe/verify/compact/check/task-type/auto-recall/command/reason/html/preview/host/pack/out 及共享的 show/session/limit/list/examples/kind/days；布尔默认 false 按 `=== true` 判定 |
| G5 | 非 `die` 的失败（export 冲突、adapters 拒绝、gc failed、usage any-scope 空记录）在 JSON payload 中带 `error` 与 `code` |
| G6 | `conflictMarker` 的 `skipFenced` 同时支持 ``` 与 ~~~ 围栏（同字符、长度≥开栏、闭合无 info string） |
| G7 | help 短/长文本与 `packages/cli/README.md` 的分组命令名改为 `proposal`/`hook` |
| I3 | release.mjs 对预发布版本（`x.y.z-…`）使用 `--tag next`，不再占用 `latest` |
| I4 | opencode `emit` 给 `child.stdin` 加 error 监听，避免 EPIPE 未处理退出 |

### 新增回归测试

- `packages/cli/test/p1-p2-fixes.mjs`（24 条，已加入根 `npm test`）：A1/A2/A3、C4/C5/C6、D1–D5、E3/E4、F1/F3/F6、G1–G6、H2、I1。
- `packages/cli/test/plugins.mjs`：opencode v2 idle-only 连续轮次、问句/否定语料。
- `packages/cli/test/setup.mjs`：禁用状态下卸载、disableAllHooks 卸载。
- `packages/cli/test/dsh-shortcuts.mjs`：独立 SemVer（新 CLI 不误报、旧 CLI 提示）。
- `packages/cli/test/publish.mjs`、`packages/provider-gbrain/test/adapter.mjs`、`packages/registry/test/registry.mjs`、`packages/cli/test/replay-measurement.mjs`、`packages/cli/test/step2-capture-mcp.mjs`：P0 回归（见上）。

### P1 / P2 验证结果

- 定向套件全绿：`p1-p2-fixes.mjs`（24）、`step2-capture-mcp.mjs`、`assets-ui.mjs`、`dsh-shortcuts.mjs`、`setup.mjs`、`p1-provider-ui-bridge.mjs`（合计 46 条 `node:test`）、`plugins.mjs`（51）、`replay-measurement.mjs`、`report.mjs`（37）、`provider-gbrain`（28）、`registry`（16 + 5）、`release.test.mjs`（22）。
- `smoke.mjs`：364 passed / 0 failed。
- 运行 `npm test` 时工作区还有另一路并发修改（`packages/dsh/assistant.js`、`reflection.js`、`commands-reflect.mjs` 及 `auto-handoff`/`dsh-assistant`/`correction-assistant` 测试，正在把全自动模式改为默认开启）。本次未触碰这些文件；该批次的 `correction-assistant.mjs:83` 仍断言 `mode === 'manual'`，与并发改动后的默认值 `'auto'` 不一致，是当时 `npm test` 唯一的失败项，与本次 P1/P2 改动无关。

## 第二轮复审修复（2026-12-22 15:2x）

复审发现及处理：

- **registry 读错误仍会删已上线技能（高）**：`packages/registry/src/cli.mjs` 的 `blocked` 现在同时看 `plan.problems`，`publish --write` 有读错误即整次不应用、退出 5（`plan` 仍只报告并退出 0）；`applyPlan` 的冲突保护保持。新增回归：改坏一个 store 后 `publish --write` 被拒，manifest 与已上线技能逐字节不变。
- **旧回放的 `executor` 缺 `network`/`args` 被当作 isolated（中）**：`risk.mjs` 的 `isolatedExecutor` 要求显式 `network === 'none'` 且 `args` 为数组；旧 run 视为无法核实，`isolationLabel` 给出 `network=unrecorded` / `args=unrecorded`。回归加入 `replay-measurement.mjs`。
- **缺少回归测试（中）**：`p1-p2-fixes.mjs` 新增 A3 并发抢占（4 个子进程抢同一把死锁，日志必须成对交替）、C7 多跑样本、C8 回放期间目标被改写、D6 回滚率 cohort、D7 memory 快照传入、H3 watcher 代际隔离、F5 畸形 hook 配置 plan error、G4 扩展 flag 校验；`release.test.mjs` 新增预发布 `--tag next` 用例；`plugins.mjs` 新增 opencode 子进程提前退出（stdin EPIPE）用例。
- **用户库文件权限（低）**：`util.mjs` 的写函数支持 `mode`，`store.mjs` 对 user scope 的 ledger/memory/usage/queue/proposals/versions/counter/batch/replay 等写入传 `0o600`；A2 测试同时断言根目录 0700 与文件 0600。
- **dry-run export 冲突信封（低）**：并发修复让 `ui/server.mjs` 的预览放行不再依赖 `!out.data.error`；export dry-run 冲突仍带 `error`/`code`，G5 用例覆盖。
- **G4 只做一半**：`cli.mjs` 的共享 flag owner 表补上 `file`/`tool`/`source` 以及 `write`/`force`/`all`/`rollback`/`uninstall`/`apply`；`status` 等不再静默接受未消费选项。知识复核命令保留自己的只读错误文案（测试断言不出现 `--force|--write`），故把 `knowledge` 加入这些 flag 的放行名单由其自行拒绝。
- **DSH 文案与默认全自动矛盾（中）**：`packages/dsh/nebis-adapter.json` 改为默认开启全自动、可随时暂停/切人工、连续失败后退避 6 小时；`client.js` 的 `mode.failure` 中英文改为「达到连续失败上限后等待 6 小时」，不再声称暂停。
- **`pre-approval-claim-ambiguous` 未登记（低）**：`refusal.mjs` 增加建议文案与匹配规则，`explain` 可解释该风险码。

验证：`npm test` 全绿——自定义套件 646 条 + `node:test` 362 条，共 1008 条，0 失败（`packages/cli/test/p1-p2-fixes.mjs` 32 条）。

## 第三轮：结构性优化与 CI 收尾（2026-12-22）

- **离线闸门**：修正 `packages/cli/src/publish.mjs` 注释中的 URL 字面量，CI 的 `kernel stays offline` 步骤通过。
- **真实 Docker CI**：`docker-replay-integration` job 在 GitHub Actions Ubuntu runner 上通过（run `51014712315`，提交 `d1560f9`）。
- **统一上下文**：`cli-core.mjs` 新增 `resolveContext({ flags, cwd, home })`，迁移 `explain` / `report` / `trace` / `proposal` / `propose` / `import` / `publish` / `pull` / `reflect` / `replay` / `gc` / `usage` / `recall` 等入口；`loadConfig` 支持传入 `home`。
- **统一失败出口**：新增 `EXIT_CODES` 与 `finish()`，`adapters` / `export` / `gc` / `usage` 的部分失败统一输出 `{ error, code }` 信封并设置退出码。
- **截断契约**：`import` 返回 `total` / `truncated`；`gaps` 返回 `truncated`；`recall` 返回 `total` / `truncated`；JSON 契约同步更新。
- **成员查询**：新增 `packages/cli/src/observed.mjs`（`observedSessionSet` / `observedSessionMembership`），门禁与 `reflect` / `trace` 共用同一成员判断。
- **大文件拆分**：`assets-ui.mjs` 的 CSS 与客户端脚本抽到 `assets-ui-assets.mjs`（原文件约 2995 行降至约 1240 行），保留内嵌 JS 语法/转义测试。
- **性能基准**：新增 `packages/cli/test/perf-hook.mjs`（90 天 × 2000 行队列），以 1500ms 预算钉住 `readQueueSince` 窗口查询，并加入 `npm test` / `npm run bench`。
- **SPEC-05 微调**：存在健康告警或规则冲突时，首页展示告警条并可一键跳转到「健康与冲突」Tab。
- **验证**：`npm test` 全绿；GitHub Actions run `51014712315` 的 `docker-replay-integration`、`test (20)`、`test (22)`、`disclosure`、`registry`、`packaged` 全部通过。

### 补充拆分与截断契约（2026-12-22 后续）

- `packages/dsh/client.js` 源码拆为 `client-parts/01-shell.js`、`02-components.js`、`03-assets.js`、`04-panel.js`，由 `tools/build-client.mjs` 拼装；`npm test` 先执行 `--check` 防止生成物漂移，浏览器仍只加载单个 `client.js`。
- `packages/cli/test/smoke.mjs` 抽出共享 `smoke-harness.mjs`，并把 wiring 与 replay selection 两个子系统拆为 `smoke-wiring.mjs` / `smoke-replay-selection.mjs`，根 `npm test` 依次运行三个入口。
- `recall --preview` 与 `knowledge` 输出补齐 `total` / `truncated`（knowledge 另有 `priorityTotal`）；`perf-hook.mjs` 增加 `observedSessions` 全量扫描与完整 `record` 路径预算。

### 继续拆分与面板基准（2026-12-22 后续二）

- `packages/cli/src/inspect.mjs` 拆为 `inspect-doctor.mjs` / `inspect-status.mjs` / `inspect-audit.mjs` / `inspect-shared.mjs` / `inspect-text.mjs`，原文件保留 barrel 导出。
- `smoke.mjs` 再拆出 `smoke-adapters.mjs`，四个 smoke 入口合计仍覆盖原有 364 项检查。
- `report.gate.recent` 增加 `total` / `truncated`；新增 `perf-panel.mjs` 钉住 DSH 面板缓存轮询预算；`perf-hook.mjs` 增加 `observedSessions` 与完整 `record` 路径预算。
- README 开发章节补充 `client:build` / `client:check`、拆分 smoke 入口与 `npm run bench` 的维护说明。
