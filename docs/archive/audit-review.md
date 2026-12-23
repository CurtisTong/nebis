# 审计报告复核：Nebis 源码审查的 12 条改进点

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> **历史记录，不再维护。** 这份文件记录 2026-12-03 那次复核的依据与建议顺序，
> 代码位置对应 `ccbe225` 之前的基线，此后仓库又前进了 47 个提交。它保留下来是为了
> 留下"为什么这样改"的线索，**不是当前状态的说明**：
>
> - 当前能力与边界的权威说明是根 `README.md` 的
>   [Known limitations](../../README.md#known-limitations) 与
>   [What the gate proves, and what it does not](../../README.md#what-the-gate-proves-and-what-it-does-not)。
> - 下面"八、修复状态"里标为已落地的条目，请以源码和 `npm test` 为准，不要当作承诺。
> - 2026-12-04 的后续审查发现了这里没有覆盖的问题（空转任务卡可通过门禁、门禁读取自填
>   confidence、三份纠正启发式漂移、适配器静默吞错），已单独修复。

- 被复核对象：ChatGPT 分享会话《分析项目可用性》（`6b10cc9e-…`），第二轮"源码审查"结论，12 条 P0/P1/P2 改进点
- 复核基线：本地 `main` @ `fd6145f`（比 GitHub `origin/main` @ `fbe708d` 领先 7 个提交；审计读的是 `origin/main`）
- 验证方式：逐条读源码定位、跑仓内测试、对 Replay 做端到端实验
- 复核日期：2026-12-03

> 结论先行：**审计报告的 12 条里，11 条成立、1 条已过时**。它最大的判断——"不要重写，先把 Replay 和 Evidence 做成可信度基础"——是对的。但它漏掉了两个更致命的 Replay 评分缺陷，其中一个会让"证据门禁"在实际使用中失效，建议提到 P0 之首。

---

## 一、复核方法与运行结果

| 项目 | 结果 |
|---|---|
| `npm test`（Node 22.23.5） | smoke **287 passed / 0 failed**；adapter **10 passed / 0 failed** |
| Replay 实验（`/tmp/nebis-e2e`，临时 store） | 见 §四 N-01、N-02 |
| 纠正识别实验（直接调用 `looksLikeCorrection`） | 9 条真实语料，**4 条误判为纠正** |
| 测试覆盖情况 | 门禁、hash fence、锁、回滚都有测试；**Replay 评分函数的边界没有测试** |

运行正常，测试全绿——审计明确声明它没有执行过 `npm test`，本次补上了。

---

## 二、逐条复核结论

| 编号 | 审计结论 | 复核判定 | 关键证据 |
|---|---|---|---|
| P0-01 | Replay 未真正绑定候选 Skill 内容 | **成立** | `cli.mjs:3957-3967`、`cli.mjs:2364-2387`、`risk.mjs:148-153` |
| P0-02 | Replay 统计门禁数学模型不严谨 | **成立，且被低估** | `replay.mjs:87-101`、`risk.mjs:344-354`；实验 64/64 全 tie |
| P0-03 | Replay 执行任意命令、无隔离 | **成立**（设计取舍已披露） | `replay.mjs:144-154` |
| P1-04 | Hook 事件采集存在误判 | **成立** | `hook.mjs:24-68`、`hook.mjs:277-286`；实测 4/9 误报 |
| P1-05 | record 对 S1/S2 来源真实性验证不足 | **成立** | `record.mjs:37-52`、`record.mjs:69-98` |
| P1-06 | N_TASKS 计数单位不统一 | **成立，且比审计说的更大** | `record.mjs:114-126`、`dsh/index.js:155`、`opencode/nebis.js:149` |
| P1-07 | 多人协作知识冲突机制不足 | **成立**（子问题逐字成立） | `store.mjs:84-87`、`store.mjs:211-226` |
| P1-08 | Windows 原子写入代码与文档不一致 | **成立**（逐字核对） | `util.mjs:50-71` vs `util.mjs:79-111` |
| P1-09 | 适配器验证等级需要重新定义 | **成立，但部分已过时** | `adapters.mjs:58-65`、`79-83`；README:205 |
| P2-10 | Memory 缺少知识生命周期管理 | **成立** | `store.mjs:211-226` |
| P2-11 | Skill 数量与上下文管理需增强 | **成立** | `risk.mjs:21-24`、`export.mjs:523` |
| P2-12 | 缺少团队级效果分析 | **成立** | `usage`/`audit` 都是本地单机 |

---

## 三、逐条说明

### P0-01 Replay 未绑定候选内容 —— 成立

审计对"已绑定什么、未绑定什么"的描述是准确的，不需要修正：run 结束后读 `readSkill()` 把 body hash 写进 `targetHash`（`cli.mjs:3957-3967`，`null` 表示测量的是"不存在"），`hydrateReplay()` 拿它和当前 body 比较算出 `stale` / `verifiable`（`cli.mjs:2364-2387`）。审计没提到的一点是 `stale === true` 会升级为 `replay-stale` → 高风险 → 必须 `--force`（`risk.mjs:148-153`）。

**核心结论成立**：绑定的是"run 时刻的 baseline body"，不是"proposal 要写入的 `patch.after`"。

- `passesGate()`（`risk.mjs:313-356`）检查 target、verdict、runs、sigma、delta，**没有任何字段把候选命令与 `patch.after` 关联**。
- 审计举的 V1→测外部候选→提交 V3 的场景成立：`stale=false`（body 确实没变），门禁照常放行。
- 另外 `targetHash` 是**跑完之后**读的，如果候选命令自己改了目标 skill，记录下来的就是改后的状态。

**建议评估：采纳，但要改设计。** 不要只 hash `patch.after`；应该在 run 记录里同时写 `baselineHash`（run 前）、`candidateHash`（若候选命令产出/应用了候选体）、`taskHash`（任务卡内容），并在 accept 时要求 `candidateHash === sha256(patch.after)`。否则只是把"没绑定"换成"绑定了另一个 hash"。

### P0-02 Replay 统计门禁不严谨 —— 成立，且被低估

审计的三个观察都对：只比标准差、没算标准误、没有随机交错。但有两处需要修正：

1. **方向上其实偏保守，不是偏宽松。** `combinedSigma = sqrt((b²+c²)/2)` 是合并标准差；正确的均值差标准误是 `sqrt(b²/n + c²/n)`。n=3 时前者是后者的 **1.22 倍**，等效阈值约为 2.45×SE（df≈4，p≈0.07）。所以"2σ 太容易过"这个暗示不成立。
2. **真正致命的是零方差处理，审计只用一句话带过。** `verdictOf()`（`replay.mjs:94-101`）在 `sigma=0` 时直接返回 `tie`；`passesGate` 又要求 `verdict === 'improved'` 且 `sigma > 0`。

对 3 次二值结果的 64 种组合做了穷举：

```
pairs: 64 verdicts: { tie: 64 } improved pairs: []
all-fail -> all-pass: { delta: 1, sigma: 0, verdict: 'tie' }
```

**默认 3 次执行 + `exit` 评分下，任何结果组合都只能是 tie。** 端到端也验证了：

```
$ nebis replay run rt-fix-bug
verdict: tie   delta: 1   sigma: 0
baseline  [0,0,0]   candidate [1,1,1]
```

后果不是"统计不严谨"，而是：**用默认评分方式写的 Replay 永远过不了门禁**，`classify()` 会把每个 skill proposal 升级成高风险，只能 `--force`。门禁退化成形式。详见 §四 N-01。

**建议评估：不要升级成 t 检验 / Bootstrap。** n=3 做任何显著性检验都没有意义。建议按评分类型分开处理：

- 二值任务：用精确检验或直接规则（如 0/5 → 5/5 记 improved，2/5 → 5/5 记 improved 但标注样本量），而不是 2σ。
- 数值任务：baseline/candidate **交错执行**，或至少交错顺序，减小环境漂移；用最小效应量 + 最小样本量代替 2σ。
- sigma=0 时按方向判定（delta>0 即 improved，delta<0 即 regressed），而不是一律 tie。

### P0-03 无隔离执行 —— 成立

`replay.mjs:144-154`：`spawnSync('/bin/sh', ['-c', cmd], { env: process.env })`，无沙箱、无 env 裁剪，命令来自任务卡。`cli.mjs:3945` 在执行前打印了提醒，README 也写明"命令是用户自己的"。对个人 CLI 是合理取舍；接入团队自动化前必须换执行后端。

**建议评估：采纳，但分阶段。** 先做低成本的两件事：任务卡内容 hash 固定（改命令要重新确认）、env 白名单；容器/CI runner 作为团队模式的第二阶段。

### P1-04 纠正误判 —— 成立

`hook.mjs:277-286`：只要 `entry.type === 'user'`（且不是 tool_result）且命中 `CORRECTION_PATTERNS`，就记一次 S2。没有"前一个动作是 agent"的状态，也不区分"需求"和"纠正"。

实测 9 条真实语料，**4 条误判**：

| 语句 | 判定 | 实际语义 |
|---|---|---|
| 把这个字段改成 userId | 误判 S2 | 需求 |
| Don't forget to run the tests | 误判 S2 | 指令 |
| 以后都用 mvn -pl x -am | 误判 S2 | 偏好声明 |
| 改一下 pom 的版本号 | 误判 S2 | 需求 |

有意思的是，审计举的例子"不要修改公共 DTO，只修改当前模块"**并不命中**任何 pattern（实测 false），说明它举错了例子，但结论没错。

**建议评估：采纳，但先做便宜的 80%。** 完整状态机成本不低。先加两条规则就能大幅降噪：会话第一条用户消息不算纠正；只有 agent 上一次有 write/tool_use 之后的用户消息才算。再把 S2 标记为"候选信号"，在 proposal 阶段要求至少两条独立 S2 或一条 S1 佐证。

### P1-05 来源真实性 —— 成立

`record.mjs:37-52` 只校验 signal 的 `type` 合法；`record.mjs:69-98` 的归一化结果里**没有任何来源字段**。`risk.mjs:157-186` 能验证"这个 session 被记录过、并且产生过这个信号"，但验证不了"信号是真的"——因为 plugin 完全可以用 `--tool claude-code` 调 `nebis record` 伪造。

**建议评估：采纳。** 加 `source: native-hook | plugin | agent` 是低成本改动，下游可以据此定证据等级（`source_verified` / `adapter_asserted` / `agent_asserted`）。这是把"经验库"变成"组织规范"之前必须补的一层。

### P1-06 计数单位不统一 —— 成立，且比审计说的更大

审计说"会话级 vs turn 级"。实际情况还多一层：

- Claude/Codex 走 `SessionEnd`（`wire.mjs:145`），每个 session 一条记录，**无论有没有信号**。
- ZCode 走 `Stop`（`wire.mjs:168`），每个 turn 一条。
- DSH 在 `turn/end` 记录，但 `dsh/index.js:155` 有一行 `if (record.signals.length === 0 && !config.alwaysRecord) return`——**没有信号的 turn 直接丢弃**。
- opencode 每个 `session.idle` 一条（`opencode/nebis.js:149`），同一会话可能多次。

所以 N_TASKS=5 在不同工具下可能对应"5 个会话"、"5 个 turn"，或者"5 个出错的 turn"。`decideTrigger()`（`record.mjs:114-126`）和计数窗口都按条数算，跨工具不可比。

**建议评估：采纳。** 先统一计数单位（建议按 `session`，turn 级适配器做 session 聚合），再谈事件模型。审计提的 Event/Session/Task 三层模型是对的，但那是第二步。

### P1-07 多人协作 —— 成立

子问题逐字成立：`store.mjs:84-87` 的 `ensureMachineIgnore()` 只在 `.gitignore` 不存在时写入；已存在就不补。如果后续版本给 `MACHINE_LOCAL_IGNORE`（`store.mjs:70`）加了新条目，老 store 不会更新，机器本地文件可能被提交。

更大的问题是架构性的：`memory.jsonl` 是 append-only 单文件（`store.mjs:211-226`），两人同时 append 必然在 merge 时冲突；`skills/` 同名覆盖没有冲突检测；`proposals/pending` 被 gitignore，评审状态不共享。代码里确实没有任何 merge/conflict 处理。

**建议评估：采纳，但这是产品决策不是 bug。** 报告里建议的"组织/项目/团队/个人"四级分层是合理的长期方案；短期至少应在 README 里写清"多人共享 = Git 冲突自负"，并让 `doctor` 检查 `.gitignore` 是否覆盖了全部机器本地文件。

### P1-08 Windows 原子写 —— 成立（逐字确认）

```js
// util.mjs:50  writeJsonAtomic
try { fs.renameSync(tmp, p) } catch (err) {
  if (err.code === 'EEXIST' || err.code === 'EPERM') {
    try { fs.unlinkSync(p) } catch {}   // 先删旧文件
    fs.renameSync(tmp, p)                // 再 rename，失败就两者都没了
  }
}
```

```js
// util.mjs:79  writeTextAtomic
// 同样捕获 EEXIST/EPERM，但注释写明"retry instead: 旧文件永不先删"
for (let attempt = 0; attempt < 5 && last; attempt += 1) { sleepMs(20); fs.renameSync(tmp, p) }
```

同一个文件里两种策略，`writeJsonAtomic` 还是旧实现，README 的修复记录也没有覆盖它。审计这条是准确的。

**补充**：`writeJsonl()`（`util.mjs:255-262`）连 catch 都没有，Windows 上 EEXIST 直接抛。同类问题，一并修。

### P1-09 适配器验证等级 —— 成立，但部分已过时

- Cursor：`adapters.mjs:79-83` 仍写 "not run on an install"，README:205 说 schema 未验证。**成立。**
- Codex：已按 0.172.0 实测（`adapters.mjs:58-65`）；ZCode 0.18.0、opencode 1.19.6、DSH 0.2.2-rc.5 都已实测。

所以"六个工具同等可用"这个批评现在只对 Cursor 成立；审计说"DSH 只有模拟内核测试"在它读的 `origin/main` 上**是准确的**（README 当时就有一节 "Cursor and DeepSeek Harness: no binary to check against"），到当前 HEAD 才变成过时——本地 `be9c837`/`fd6145f` 之后 DSH 有真机记录。不过审计建议的"Schema/Runtime/Event/E2E 四级"仍然值得写进文档——现在这些信息散落在 `notes` 里。

### P2-10 / P2-11 / P2-12 —— 成立（设计缺口）

- Memory 条目只有 `id/ts/scope/kind/claim/project/evidence/status`（`store.mjs:211-226`），没有 `confidence`、`validFrom/Until`、`tags`、`supersedes`。生命周期靠 `status` 和手工 `retire`。
- 预算只有上限：`MAX_SKILLS=15`、`CONTEXT_TOKENS=200000`、`SKILL_DESC_BUDGET_PCT=1`（`risk.mjs:21-24`），没有 L1/L2/L3 分层加载。
- `usage`/`audit` 是本地单机，没有团队维度。

这三条是长期演进，不影响当前可用性判断。

---

## 四、审计报告漏掉的问题

### N-01（P0）exit 评分下 Replay 永远无法判 improved

见 §三 P0-02。**这是本次复核最重要的发现**：默认 `score.type` 就是 `exit`（`replay.mjs:57`），默认 3 次；穷举证明 64/64 全 tie。也就是说，按文档写一个"修 bug 前失败、修 bug 后通过"的任务卡，得到的永远是 `tie`，proposal 永远需要 `--force`。

> 修复方向：`verdictOf()` 在 sigma=0 时按 delta 方向判定；二值任务改用通过率规则而不是 2σ。

### N-02（P0）number 评分忽略退出码：失败的命令可以判 improved 并通过门禁

`replay.mjs:118-126`：`number` 评分只取 stdout 最后一行数字，**完全不看 `result.exit`**。实测：

```
$ cat .nebis/replay/tasks/rt-num3.json
candidate: "echo $((90 + $$ % 20)); exit 1"
$ nebis replay run rt-num3
verdict: improved   delta: 99.00   sigma: 0.71
candidate exits [1, 1, 1]   scores [100,101,102]
```

每次执行都失败（exit 1）的命令，被记录为 improved；target 匹配时它能完整通过 `passesGate`（verdict、runs、sigma、delta 四项都满足）。这比 P0-02 更直接地击穿了"证据门禁"：不需要伪造 hash，只要让命令最后 echo 一个变大的数字。

另外原文说 `timedOut` 也没有检查，这一点不准确：`spawnSync` 超时会设置 `error.code = ETIMEDOUT`，而 `scoreOf()` 的第一道判断就是 `result.spawnError`，所以超时原本就会被记成 run error。真正漏掉的是"被信号杀死但没超时"（`exit === null`、`spawnError === null`）：那种情况会继续去解析 stdout。修复时一并覆盖了。

> 修复方向：`scoreOf()` 对 `number` 类型要求 `exit === 0`（或任务卡显式声明 `allow_nonzero_exit`），`timedOut`/`spawnError` 一律记 run error。

### N-03（P2）`writeJsonl` 没有 Windows 重试路径

见 P1-08 补充。

### N-04（P3）`cli.mjs` 已经 4,128 行

审计写的是 3,683 行；它读的 `origin/main` 实际是 3,833 行，当前 HEAD 4,128 行、`smoke.mjs` 11,384 行。数字有小出入，但趋势没错，审计"把 cli.mjs 的流程编排与领域逻辑分离"的建议只会越来越成立。

---

## 五、审计建议的取舍

| 审计建议 | 评估 | 说明 |
|---|---|---|
| Replay Candidate Artifact Hash Binding | **采纳，改设计** | 要绑 `candidateHash === sha256(patch.after)`，不是只记 run 时的 body hash |
| Replay 统计模型升级（配对检验/Bootstrap） | **修正** | n=3 做检验无意义；先修零方差判定和样本量 |
| Replay Sandbox 隔离 | **采纳，分阶段** | 先 env 白名单 + 任务卡 hash，再容器 |
| Windows JSON 原子写修复 | **采纳** | 低成本，直接抄 `writeTextAtomic` 的重试 |
| S1/S2 Evidence 来源可信度 | **采纳** | 加 `source` 字段，下游分等级 |
| Hook 纠正识别状态机 | **采纳，降级实施** | 先做两条低成本规则，完整状态机放后面 |
| Task/Session/Turn 统一事件模型 | **采纳，但先统一计数单位** | 先让计数可比，再让模型漂亮 |
| Organization/Project/Team/Personal 分层 | **长期** | 产品决策，不是当前 bug |
| Skill Registry / Team Analytics | **长期** | 同上 |
| Adapter E2E 测试矩阵 | **采纳** | 至少把"四级验证"写进 adapter notes |
| "不要重写，先修 Replay/Evidence" | **完全同意** | 这是全篇最有价值的一句 |

---

## 六、建议的行动顺序

**第一批（1–2 天，全部是小改动，收益最大）**

1. N-01：`verdictOf()` 零方差按方向判定 + 二值任务改用通过率规则。
2. N-02：`scoreOf()` 数值任务检查退出码/超时。
3. P1-08 + N-03：`writeJsonAtomic` / `writeJsonl` 统一成 `writeTextAtomic` 的重试实现。
4. P0-01：把 `candidateHash` 接进 run 记录和 `passesGate`。

**第二批（约 1 周）**

5. P1-05：record 增加 `source`，`risk` 按来源定证据等级。
6. P1-04：会话首条不算纠正 + 只统计 agent 动作之后的消息。
7. P1-06：计数单位统一为 session（DSH/opencode 做聚合）。

**第三批（产品化，按团队推广节奏）**

8. P0-03：Replay 执行后端（env 白名单 → 容器/CI）。
9. P1-07 + P2-*：分层知识、冲突治理、团队分析。

---

## 七、总体判断

- 审计报告**总体可信**：12 条里 11 条成立，1 条（DSH 未实测）在它读的基线之后才过时；"有条件采用、暂不进生产"的结论与本次复核一致。
- 它对 **P0 排序判断错了**：真正挡在路上的不是"统计不严谨"，而是**评分层两个实现缺陷**（N-01/N-02）——一个让门禁永远不放行，一个让门禁可以被一个 exit 1 的命令骗过。这两条应该排在所有改造之前。
- 它建议的"不重写、先修 Replay/Evidence"方向完全正确；但 Evidence 的可信度不止靠 hash 绑定，还取决于**命令退出码**和**信号来源**。

---

## 八、修复状态（2026-12-03 第一批已落地）

第一批四项已经实现并有回归测试，`npm test` 292 + 10 全绿。

| 项 | 实现 | 验证 |
|---|---|---|
| N-01 exit 评分 | `replay.mjs` 新增 `exitVerdict()`：候选用例全过、基线未全过 → `improved`；镜像为 `regressed`；其余 `tie`。`passesGate` 对 `score === 'exit'` 跳过 σ 门槛 | 单测 + 端到端：0/3 → 3/3 记录 `improved`、`passes {0,3}`，proposal 以 low risk 直接 accept |
| N-02 数值退出码 | `scoreOf()` 对 `number` 卡片要求 `exit === 0`，否则 `runError: non-zero-exit(N)` / `terminated-by-signal(X)`；新增 `command-failed(...)` 警告与 `replay-command-failed` 门禁拒绝；`score.allow_nonzero_exit: true` 可显式放行 | `echo 100; exit 1` 从 `improved` 变为 `tie` + run error；opt-in 卡片仍可测 |
| P1-08 / N-03 原子写 | `util.mjs` 抽出 `renameIntoPlace()`，`writeJsonAtomic`、`writeTextAtomic`、`writeJsonl` 共用 | 注入两次 `EPERM` 验证重试；持续失败时旧文件保留、临时文件清理 |
| P0-01 候选绑定 | 任务卡新增 `candidate.artifact`；run 在**执行前**哈希并记录 `candidateHash`；`hydrateReplay` 算 `candidateVerified`；门禁与 `classify` 拒绝 `replay-candidate-mismatch` / `replay-candidate-unbound` | 不同 body 复用同一 run：`propose` 即 high risk，`accept` 退出 3；同一 body 的 exit 卡片可直接 accept |
| P1-07 子问题（顺带） | `ensureMachineIgnore()` 改为合并缺失条目，新增 `replay/candidates/` 到忽略列表 | 旧 store 的 `.gitignore` 补齐缺失行且不重复、不丢自定义规则 |

### 第二批（已落地）

| 项 | 实现 | 验证 |
|---|---|---|
| P1-05 证据来源 | 记录新增 `source`：`native-hook`（仅 `nebis hook` 写入）、`plugin`（DSH/opencode 适配器）、`agent`（默认，外部调用）。`observedSessions` 保留 session→signal→来源，`classify` 对只有 agent 断言的证据升级 `evidence-agent-asserted`；自动合并随 `classify` 跳过 | 默认来源为 agent、`--source native-hook` 被 `record` 拒绝、agent 断言证据 high risk、plugin/native 不升级 |
| P1-04 纠正误判 | 四个采集器统一规则：用户消息之前必须发生过 agent 动作。Claude/通用 transcript 看 assistant 或 tool_result；opencode 看 assistant/tool part；DSH 用 `priorTurns`（事件切片从 turn 边界开始） | 首条消息 "不对，重做" 不再计 S2；动作之后同样的消息计入 |
| P1-06 计数单位 | `N_TASKS` 改为窗口内**不同 session** 数；同 session 的后续记录仍入队但返回 `same-session(<id>)` 且不推进计数 | 单 session 五次 turn = 1 个任务；五个 session 触发；同一 session 不触发 |

### 第三批（已落地，P1-07 的检测部分）

| 项 | 实现 | 验证 |
|---|---|---|
| 合并冲突识别 | `conflictMarker()`：`<<<<<<<` 与 `>>>>>>>` 成对出现才算；`=======` 不算（Markdown 标题下划线）。`readJson`/`readJsonl` 报 `a git merge conflict is left in this file (<<<<<<< at line N)`；`doctor.defects.mergeConflicts` 扫 config/memory/counter/batch/skills/replay tasks，每个文件只报一次 | 冲突文件不再报 `Unexpected token '<'`；同一文件不会同时算作"unreadable memory"或"unusable skill" |
| 冲突 skill 不导出 | `unusableSkill()` 与 `skillFileIssues()` 共用规则：围栏代码块之外的标记才算；导出计划变 `error` 且不建链接 | `export --write` 退出 5，计划里写明 `<<<<<<< at line N`；围栏内的冲突示例不误报 |
| `.gitignore` 漂移 | 旧 store 缺少 `replay/candidates/` 时 `doctor` 给出 note（`defects.ignoreDrift`，不计入 problems），`nebis init` 补齐 | 删除条目后 note 出现、problems 不增加；init 后消失 |
| `doctor` 不再被损坏的 batch 击倒 | `readBatch` 带 `onError`；冲突归 `mergeConflicts`，其他损坏记 `unreadableBatch`（计入 problems），文本说 `reflection: unknown` | 损坏/冲突的 `batch.json` 下 doctor 退出 0，两种视图一致 |

### 第四批（已落地，P1-07 的知识层级）

| 项 | 实现 | 验证 |
|---|---|---|
| 知识层级 | project > team > personal > builtin；项目级和个人级由内核写入，team 为外部只读目录 | `nebis skills` 列出四级并标注 shadowed；export 按优先级链接 |
| 团队外接接口 | 目录契约：`nebis-team.json`（schema/id/name/version/…）+ `skills/<name>/SKILL.md`；`TEAM_DIR` 配置或 `NEBIS_TEAM_DIR` 覆盖；只读，`--scope team` 全命令拒绝 | manifest 缺失/schema 不符/坏 skill 分别报 `defects.teamKnowledge`；一次完整 export 后源目录不变 |
| 消费路径 | `export --write` 链接 team 技能（项目同名优先，项目 plan 带 `shadows the team copy` 注记）；`--uninstall` 可移除；源里撤掉的技能由 export 清扫并在 `doctor` 报告 | 幂等；链接指向 team 源；uninstall 后链接消失；撤销 → doctor 报告 → export 清理 → doctor 干净 |

### 第五批（已落地，P0-03 第一阶段 / P2-10 / 观测补齐）

| 项 | 实现 | 验证 |
|---|---|---|
| P0-03 环境白名单 | `buildReplayEnv`：默认只传 shell/区域设置/常用工具链变量；凭据型名称即便在列表里也丢弃；任务卡可 `env_allow`（从父环境取）或 `env`（固定值）显式放宽；run 只记录名字不记录值 | 默认下 secret 类变量不可见、PATH 可见；opt-in 生效；run 文件不含值；两个放宽字段有校验 |
| P0-03 任务卡固定 | run 记录归一化卡片的 `taskHash`；`propose` 比对当前卡片，`replay-task-changed` 升级并在 accept 拒绝；卡片删除不算变更 | 同卡重跑 hash 相同；改卡后 propose 升级、accept 退出 3 |
| P2-10 记忆生命周期 | 记忆提案可带 `tags`/`validFrom`/`validUntil`；`lifecycle.mjs` 派生 `active/scheduled/expired/retired/rolled_back/superseded`；只有 active 进入 `nebis-memory`；`status`/`doctor` 报计数与到期项；`audit` 立即判 expired 为 stale 并可回滚 | 三条不同生命周期的 claim 端到端；amend 继承未重申的字段；skill 提案带日期被拒 |
| P2-10 置信度派生 | `confidenceOf` 由观测数、是否有机械失败（S1）、是否跨仓库复现（`promotedFrom≥2`）计算，上限 0.95；提案里的 `confidence` 只用于路由，不进这个数 | 单元断言：观测多更高、S1 高于 S2、跨仓库更高、自填字段不影响 |
| 观测补齐 | `status` / `doctor --json` 顶层 `team` 字段（configured/usable/root/name/skills/problems） | 配置时两个命令都报；未配置时 `configured:false` 且文本无该行 |
| 生命周期贯穿 | `promote` 只把 active claim 纳入候选，晋升继承**最晚** `validFrom`、**最早** `validUntil` 与 tags 并集；`status` 不再把过期 claim 算作 history | 双仓库晋升端到端：过期不晋升、边界收紧、写入后可读 |

### 第六批（已落地，P0-03 隔离 / P1-07 治理 / P1-09 / P2-11 / P2-12）

| 项 | 实现 | 验证 |
|---|---|---|
| P0-03 隔离执行后端 | 卡片 `executor:{type:"docker",image}` 或全局 `REPLAY_EXECUTOR`/`REPLAY_IMAGE`；`docker run` 挂载同一绝对路径、默认断网、按调用者 uid、容器内 HOME/TMPDIR 指向 /tmp；环境按名传入；`docker-failed(125)` 带 stderr；`REPLAY_REQUIRE_ISOLATION` 双向拒绝宿主机测量 | 用占位 `docker` 验证 argv、环境、cwd、125 映射、缺镜像退出 2；**未跑真实容器**（本机无镜像且 registry 不可达），README 如实标注 |
| P1-07 发布治理 | 团队 manifest `skills` 状态表：published / deprecated / revoked；撤销的 skill 不加载，export 按名移除旧链接，doctor 列为 withdrawn；未知状态使源不可用 | 撤销+弃用端到端；撤销后链接被清理；未知状态被拒 |
| P1-09 适配器验证等级 | `VERIFICATION` 单一表：schema / runtime / events / e2e 四级；`adapters` 输出四字符徽标与图例，`doctor` 表格同步并对"在用但未完全验证"的适配器点出缺口 | 六个适配器均为 4 个布尔；false 必须有 gap 说明；claude 4/4、codex 3/4、zcode 2/4、cursor 0/4 |
| P2-11 分层加载 | frontmatter `tier: domain\|case`（缺省 core）；非 core 不建链接、改为生成 `nebis-index` 一行一条+路径；`skills` 显示层级；uninstall 仍清理旧链接 | core 链接、domain/case 进索引、改回 core 后恢复链接、手写 index 不被覆盖 |
| P2-12 效度分析 | `nebis analytics [--days N]`：按工具记录/失败/纠正、批次产出、提案通过率与强制数、技能读取、replay 判决与执行器、记忆生命周期；每项标注窗口 | 端到端数字断言；损坏 usage 日志降级并告警；JSON 契约固定 |

### 第七批（P0 / P1 收口）

| 项 | 收口内容 | 验证 |
|---|---|---|
| P0-02 统计 | `standardError`（Welch：`sqrt(σb²/nb + σc²/nc)`）取代合并 σ 作门槛；两变体**交错执行**（baseline/candidate 轮流）；run 记录 `se`、`ci = delta ± 2SE`、`runOrder`；<5 次运行记 `few-samples(n/5)`；旧 run 无 `se` 仍走旧 σ 判定 | 单测 SE 随 n 缩小、区间计算；门禁改用 se 并在拒绝信息里写明 `2se=`；端到端 run 输出 se/ci/order |
| P0-01 指纹 | run 记录 `environment`（node/platform/arch/executor + PATH 哈希）与 `environmentHash`，跨机器/工具链的两次运行不再被当成可比 | 断言 platform、哈希长度、与 executor 一致 |
| P1-04 纠错分类 | `correctionCategory`：explicit / instruction / preference / negation；S2 信号带 `categories` 计数；四类采集器（Claude、通用 transcript、DSH、opencode）统一分类；`classify` 对仅有弱纠正的证据升级 `evidence-correction-weak`；analytics 汇总四类 | 8 条语料分类断言；preference-only 提案升级、explicit 不升级；插件输出 categories |
| P1-07 git 生效性 | `doctor` 用 `git check-ignore` 验证机器本地条目**真的**被忽略；后置 `!queue/`、仓库级 .gitignore、force-add 都能被发现（`gitignoreIneffective`，计入 problems）；非 git 环境静默 | 非 git 无报告；正确规则无报告；加 `!queue/` 后精确报出两个路径并可修复 |

至此审计的 **P0-01 ~ P0-03、P1-04 ~ P1-09 全部落地**并有测试覆盖。

### 第八批（P2 收口）

| 项 | 状态 | 说明 |
|---|---|---|
| P2-10 记忆生命周期 | ✅ 第五批 | `validFrom`/`validUntil`/`tags` + 派生的 `active/scheduled/expired/…`；置信度由证据算出而非自填 |
| P2-11 分层加载 | ✅ 第六批 | `tier: core\|domain\|case` + 生成的 `nebis-index`；core 直连，其余按需 |
| P2-12 团队级效果分析 | ✅ 第八批（本地部分） | `analytics` 新增：**技能效度**（合并/合并后被读/回滚/T+7 陈旧）、**Agent 质量**（可学习率、丢弃轮次、验证等级）、**周趋势**、`--projects` 的**晋升候选**。跨机器聚合按设计归外部 Registry；本命令的 JSON 就是它要采集的结构 |

P0/P1/P2 的全部条目至此有实现与测试；剩余为环境限制（真实容器）与按设计外置的部分（审批发布链路）。

### 第九批（组织级 Registry 参考实现）

审计把"组织/团队级知识"列为长期项，并说它应当是外部系统。现在有了参考实现 `@nebis/registry`（独立包，零依赖，不导入内核）：

| 能力 | 行为 |
|---|---|
| 收集 | `--from a,b,...` 读多个 store（或含 `.nebis` 的仓库）；只依赖**文档化的 store 格式**，因此能读任何版本内核写出的 store |
| 判定 | 同一 body 出现在 ≥2 个 store 才发布；两个 store 不一致 → 报冲突并退出 5，绝不替人挑；单 store 可用 `--allow` 例外，`--deny` 永不上岸 |
| 治理延续 | 人工的 `deprecated`/`revoked` 跨重新发布会保留；撤销的 body 从目录中删除而不是继续分发 |
| 记忆主张 | 只作为晋升候选报告，不发布（主张带着它来自的项目） |
| 写入 | 清单最后写（读者不会看到清单点名一个 body 尚不存在的技能）；内容不变则一个字节都不写 |
| 互操作 | 测试直接让内核读发布目录：`skills` 列出、`doctor` 判定为可用 |

同时修掉一个由此暴露的真实缺陷：团队技能的 `tier` 之前被忽略，`domain` 级团队技能仍被链接（见 `7e91fbc`）。

### 第十批（长期效度 + CI 闭环）

| 项 | 实现 | 验证 |
|---|---|---|
| 长期效度 · 同期群 | `analytics` 新增 `cohorts`：已合并技能变更按采纳月份分组，给出合并后被读比例、首次被读天数中位数、仍生效/被替换/被回滚数量、`readRate` 与 `stuckRate` | 构造跨两个月、含"被替换"与"仍生效"的 fixture，逐项断言 |
| 长期效度 · 衰减 | `decay`：按距上次被读天数分桶 `≤30d`/`31–90d`/`>90d`/从未，并给出冷规则数量 | 同上 fixture 断言分桶 |
| 修一个真 bug | 原先所有读取统计都被 `--days` 窗口过滤，导致"上次被读是什么时候"和"合并后是否被读"对窗口外的真实读取答"没有" | 技能生命周期问题改用全部 usage 行；说"在窗口内"的计数仍用窗口 |
| Registry CI | 新 job：两个夹具 store → `plan` 断言决策 → `publish` → 内核读取（`skills` 列出且 tier 正确、`doctor` 判定可用）；packaged job 打包 registry；release 校验其版本 | 本地按 CI 脚本完整跑通 |

### 第十一批（analytics 采集格式规范化）

跨机器汇总不再只是"那份 JSON 大概长这样"：

| 项 | 实现 |
|---|---|
| 版本化信封 | 报告以 `format: "nebis.analytics"` + `formatVersion: 1` 开头，随后 `generatedAt`、`kernel.version`、`machine`（platform/arch/node/操作者标签，**不含主机名**）、`project`（`id` 为 store 根路径哈希，`label` 为目录名）。版本只在破坏性变更时递增；读取方必须忽略不认识的键 |
| 每个字段的合并规则 | `builtin/analytics.schema.json`（`additionalProperties: false`）为每个节点标注 `x-nebis-aggregate`：`sum` / `sum-by-key` / `union` / `max` / `latest` / `ratio` / `derived` / `not-aggregated` / `identity` / `merge-children` |
| 四个陷阱 | 比率不可平均（先加计数再除一次）；`skills.total` 不可相加（十台机器同一技能仍是一个）；衰减分桶要按同一时钟重算；不同 `days` 的报告不可合并 |
| 程序自取 | `nebis analytics --schema` 打印 tarball 内的 schema，收集方不依赖仓库版本；packaged CI 断言 schema 与报告信封确实随包发布 |
| 防漂移 | 新增 8 条 check：空/满两种真实报告都通过校验、每个节点必须有合并规则、`--schema` 输出必须等于随包文件、以及**故意注入未声明字段时校验必须失败** |

仍未做：审批工作流（按设计交给 CI/仓库评审）、真实容器验证、Windows（按指示不处理）。`analytics --json` 现在就是跨机器聚合的正式契约，收集方实现不再需要猜。

仍然开放（非代码任务或环境限制）：真实容器执行验证（本机无镜像且 registry 不可达，README 已如实标注为"written and unit-tested, not proven against a daemon"）；组织级知识层与发布审批（按设计由外部 Registry 实现，内核只保留接口与状态语义）；Windows 实机验证；P2 剩余项（组织级 Registry、Skill 效果长期分析）。

---

*本文件是 2026-12-03 那次复核的记录，代码位置对应提交 `ccbe225` 之前的基线。*
