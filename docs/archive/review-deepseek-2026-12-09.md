# 复核：DeepSeek《对项目进行分析和定位》的 8 条设计建议

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> **落地设计**：见 [`design-review-fixes.md`](design-review-fixes.md)（方案推演、改动清单、测试与验收；§9 记录了落地状态）。
>
> **复核对象**：DeepSeek 分享会话 `share/ld6jz87v46ambki7gz`，两轮——①「对项目进行分析和定位」；②「从你的视角确认下这个项目应该如何设计更合理」给出的 8 条设计建议。
>
> **复核基线**：本地 `main` @ `864d0bb`，与 `origin/main` 同一个提交，七个包同为 `0.1.6`。分享读的是 GitHub 上的同一份代码，因此下面每一条都是**同一版本上的对错**，不是新旧版本之差。复核期间分支前进到 `f35982b`（`0.1.7` 发布提交，只改版本号与 release 工作流、未触及 `packages/cli/src`），结论不受影响。
>
> **验证方式**：逐条读源码定位、跑 `npm test`、对分享里的统计结论做数值验算、对「重复运行」做一次小实验。
>
> **运行结果**：`npm test` → smoke **328 passed / 0 failed**（Node 24.22.3，npm 11.19.1）。
>
> **结论先行**：定位判断**成立**——「不是记忆系统，是学习变更控制/审计治理层」与 README 自述一致。8 条设计建议里，**3 条已是现状**、**1 条前提不成立**、**2 条与设计原则冲突**、**2 条部分成立**。确认值得做的优化点 6 条（§4），其中排第一的那条分享没提到，却比它自己提的「频率限制」更对症。

---

## 一、定位判断：3 条成立，2 条需要修正

| 分享的判断 | 复核 | 依据 |
|---|---|---|
| 不是记忆系统，而是「学习变更的审计与治理层」 | **成立** | README:150 给自己的定义就是「闸门是一组关于来源的检查」；README:173「任务卡就是信任根」。 |
| 信任根是人类编写（放进存储库）的任务卡，内核只验证数据来源 | **成立** | `risk.mjs:380-394`；`passesGate()`（`risk.mjs:395`）检查运行是否绑定正文/卡片/target，从不判断度量是否有意义。 |
| 惰性内核：零网络、零模型调用、纯文件 | **成立** | CI 在源码里检索网络 API 与 URL，命中即失败（`.github/workflows/test.yml:30`）；README:115。 |
| 支持 Claude Code / Codex / Cursor / ZCode / opencode / DSH | **需修正** | 六个是**能力层级不同的六个**（README:183-192 的 T0/T1/T0\*），且 Cursor 的 schema 未验证、Codex 的钩子未受信、Windows 从未执行（README:706-711）。平铺成「支持」，把「装上了但不触发」卖成了「支持」。 |
| 采纳由「统计显著性」决定（`candidate - baseline > 2 SE`） | **需修正** | 统计只作用于 **`number` 卡的技能变更**：`exit` 卡看通过次数（`replay.mjs:373` 的 `exitVerdict`），且不套噪声下限（`risk.mjs:473`）；`memory` 完全不走统计（`risk.mjs:397-401` 直接返回 `memory-review-is-human`）；技能的 `amend`/`retire` 无论统计如何都是高风险、必须 `--force`（`risk.mjs:50-54`、`proposal.mjs:249-253`）。准确说法是「证据来源可验证 + 人工决定，统计只给新增技能设一道噪声下限」。 |

---

## 二、8 条建议逐条复核

| # | 分享的建议 | 判定 | 关键证据 | 处置 |
|---|---|---|---|---|
| 1 | 守住惰性内核，把「智能」放到内核之外的辅助层 | **已是现状** | `SKILL.md:9`「You do the thinking, with the credentials you already have」；内核零网络由 CI 强制 | 不改；文档里把边界写清 |
| 2 | 按风险分层门控，风险等级由**人类在任务卡中声明** | **分层已是现状；声明方式不采纳** | 分层已存在：`RISK_TABLE`（`risk.mjs:50-54`）+ 十余类升级（`risk.mjs:127-262`）+ `MIN_CONFIDENCE` | 分层保留；声明方式见 §5 |
| 3 | 任务卡质量保障（审查工具、预置库、盲审） | **部分成立** | 内核不判断卡是否有意义，这是明写的局限（README:163-173，含 `rt-vacuous` 示例） | 预置库 + 只报告的形状提示（P2）；盲审不采纳 |
| 4 | 统计更严谨：更保守默认值、效应量门槛、多重比较校正 | **一半已在代码里** | 已做：按样本量的 SE（`replay.mjs:648`）、交错运行、`few-samples(<5)`（`replay.mjs:630`）、`SIGMA_MULTIPLIER` 可配（`risk.mjs:32`） | 多重比较（P2）、效应量（P3）；默认值不动（§3.4） |
| 5 | 拒绝要有结构化理由 + 频率限制，防「钻空子」 | **理由已有；限速缺口，但冷却不是最佳形状** | reason 标签进 `proposal list`、`--json` 错误码、`proposal show` 的 `measured:` 行（`proposal.mjs:113`） | 改成运行级守卫（P0） |
| 6 | 原生 git 集成：自动 commit、log/diff、带回滚门禁 | **不建议采纳** | 内核只写自己的存储库；`ledger.jsonl` 等被**故意**标为 machine-local（`store.mjs:70-84`） | 见 §5 |
| 7 | 多代理并发未处理，建议先限定单代理 | **前提不成立** | 按存储库的锁（`util.mjs:157`、`store.mjs:120`）、`baseHash` 围栏（`proposal.mjs:219-224`）、提案 id 一桶唯一（`proposal.mjs:159-170`）、原子写与重试（README:457/569） | 不改代码；把这段写进定位 |
| 8 | 渐进式采用：observe / suggest / enforce / strict | **事实成立，缺的是文档** | 默认已是 suggest：每次 accept 都要人跑、`AUTO_MERGE_MEMORY_ADD: false`（`risk.mjs:20`）、接线/导出/gc 默认 dry-run | 加一节采用路径（P1） |

---

## 三、逐条说明

### 3.1 辅助层（建议 1）——已经是设计本身

内核里没有、也不该有模型调用：`SKILL.md:9` 明确「你来做思考，用你已有的凭据」。提案由智能体在一个**新会话**里写（`SKILL.md:52-64`），内核只验收据。所以「把智能放到内核之外」不是新架构，而是现状；真正缺的只是把这句话写进 README 的信任模型，免得外部读者以为内核会自己生成提案。

### 3.2 分层门控（建议 2）——分层有，声明方式错

现有分层是**按变更类型**的结构分类，不是按目标的重要性：

| 变更 | 风险 | 处理 |
|---|---|---|
| memory `add` | low | 无需 `--force`；`proposal rollback` 可逆 |
| skill `add` | low | 需要一张测量了正文并通过闸门的运行 |
| memory `amend`/`retire`、skill `amend`/`retire`、preset | high | 人工复核后 `--force` |

分享想要的「中风险=统计门控」「高风险=统计+人工」其实就是上表第一、二行与第三行之间的差别，只是它没见过这张表。

**「风险等级由人类在任务卡中声明」不建议采纳**，两个理由：

1. 任务卡在 `replay/tasks/` 里随仓库提交，代理在同一个工作目录里，**技术上可以写它**。内核的 `taskHash` 只能证明「卡没变」，不能证明「卡是人写的」（`replay.mjs` 只校验 `baseline.cmd` 的形状）。一旦风险等级也写进卡，「被测方能给自己定级」这件事就从文本层面成立了。
2. `classify()` 的分类是不可协商的：提案写 `confidence: high` 只影响走哪条复核路径，碰不到 `RISK_TABLE`；而改风险规则、阈值、预算是 `rule-tampering`（`risk.mjs:112-114`）。把分级权移进一张可写的文件，等于开了一个 `--force` 之外的口子。

### 3.3 任务卡质量（建议 3）——局限已被承认，但「盲审」不可执行

README:163 已经把这件事说透：「基线为 `false`、候选为 `true` 的任务卡能干净地通过 `exit` 闸门，而它什么都没有度量」。这不是遗漏，是信任根设计的必然代价。

- **盲审不可执行**：`replay/tasks/` 不在 machine-local 列表里（`store.mjs:70-84`），卡片随仓库提交，代理能读。要真盲审，只能把卡放在代理访问不到的仓库或分支里——那是流程约定，不是内核能力。
- **内核判断卡质量会破坏信任根**：一旦内核说「这张卡有意义」，它就替人类做了它没能力做的判断（README:152 的立场）。
- **可做的两件小事**：随包发模板卡；`proposal show` 在 `measured:` 行之后加一条**只报告**的形状提示（baseline 与 candidate 命令逐字相同）。另一个候选判据“两变体逐次结果完全相同”不另做：数组相同即均值相同，`delta` 必为 0，门禁已经判 `tie`，再加一条提示只是重复。

### 3.4 统计（建议 4）——一半已在，分享的数学错了

分享说「`2 SE` 约等于 95% 单侧置信度，对高风险不够」。实测：`runs: 3` 时每变体 3 个样本，Welch 自由度约 4，`2.0·SE` 的单侧 p ≈ **0.058（约 94.2%）**，`2.13·SE` 才是 95%。所以默认值只比名义值松 1.3 个百分点，不是「明显太宽」；把它当成 95% 恰好说明分享没有算样本量（它算的是合并 σ，而代码用的是 `se = sqrt(σ_b²/n_b + σ_c²/n_c)`）。

它说对的另一半是**多重比较**：`MAX_PROPOSALS_PER_BATCH` 默认 3（`risk.mjs:15`），`propose` 在待审队列达到上限时拒绝（`proposal.mjs:551-554`），而每个提案各自独立地对着 `2.0·SE` 判；若三个都走到「无需 `--force` 接受」这一格，批级假阳性 ≈ `1-(1-0.058)^3 ≈ 16%`。多数提案仍要人点 accept，所以这不是致命缺陷，但这是一个可以廉价标注的数字。

**效应量**：`number` 卡只要求 `delta > k·SE`（`risk.mjs:475`），没有最小绝对/相对增益。是否是问题取决于产品取舍（一个稳健但 0.3% 的增益值不值得占上下文预算），不是统计错误。

**默认值不动**：改成 2.5 会让 `SIGMA_MULTIPLIER` 含义变化，已有运行在 accept 时按新阈值重判、被迫 `--force`；需要更严的人改配置即可，这个旋钮已经存在。

### 3.5 拒绝反馈与频率（建议 5）——理由已有，限速要换形状

理由已经是机器可读的：`risk.mjs` 的升级标签会带数字进 `proposal list`（`below-noise-floor(delta=…, 2se=…)`、`replay-candidate-mismatch(run=…, proposal=…)`、`evidence-not-observed(…)`），`--json` 带错误码，`proposal show` 打印这张卡实际执行的命令（`proposal.mjs:113` 的 `measured:` 行）。分享说「代理不知道差多少」不成立——它知道差多少。

缺的是**限速**：`propose` 只受 pending 上限 3 约束（`proposal.mjs:551-554`），被拒后可用新 id 无限重提（`proposal.mjs:547` 只挡同 id）。不过时间冷却不是最好的形状：真正要防的是「反复跑同一张卡、挑一次 improved 来提案」，那是一个**统计选择偏差**问题，见 P0。

### 3.6 git 集成（建议 6）——同「不采纳」

- 内核的边界是不碰存储库之外的东西；接线、导出、调度这些会碰到外面的命令，默认都是 dry-run。
- 状态其实分两类：`skills/`、`memory.jsonl`、`replay/tasks/`、`config.json` 入库；`queue/`、`proposals/`、`ledger.jsonl`、`replay/runs/`、`versions/`、`usage.jsonl` 是 machine-local（`store.mjs:70-84`）。所以「所有状态天然适合 git」是半句真话——**能被共享的只有知识，审计线索是本机的**，这是刻意的。
- 自动 commit 会在人不知情时改写仓库历史，与「内核从不施加预设变更」「`--write` 才写」的立场冲突；回滚已有 `proposal rollback` 与 `versions --restore`，且回滚本身要走同样的 accept 路径。

### 3.7 多代理（建议 7）——前提不成立

已有：按存储库的锁、`baseHash` 围栏、提案 id 一桶唯一、原子写与重命名重试、会话级去重（README:419-425、557-571）。真正没有专门定义的是「两个代理对同一个技能同时提案」的语义，而这恰好就是乐观锁：第一个 merge 后，第二个的 `baseHash` 不再匹配 → `base hash mismatch` 拒绝并提示对当前正文重新提案（`proposal.mjs:219-224`）。分享建议的「先限定单代理」会让已有能力倒退。

### 3.8 渐进采用（建议 8）——事实成立，缺的是名字

默认值本身就是保守的：每次合并都要 `proposal accept`；`AUTO_MERGE_MEMORY_ADD: false`；接线、导出、`gc` 默认 dry-run。三档可以用现有能力表达，不需要新配置：

| 档位 | 做法 | 现状 |
|---|---|---|
| observe | 只接 hook/record，不跑 reflect | 可以，但文档没写 |
| suggest | reflect + propose，人审但不 accept | 可以，但文档没写 |
| enforce | accept + export（当前默认） | 已经是默认 |
| strict | 技能变更一律 `--force` | `--force` 已具备 |

价值在文档：第一次用的人不知道「可以先只采集，看看它提什么」。

---

## 四、确认的优化点

### P0 — 重放运行的选择偏差守卫（分享未提）

- **缺口**：`replay run` 每次都铸新 id（`cli.mjs:1967`），`passesGate` 只读被引用的那一次运行（`risk.mjs:395-483`），没有任何地方统计同一 `(taskHash, candidateHash)` 的历史运行次数。代理可以反复跑同一张卡，挑一次 `improved` 的来提案——这正是 2σ 门禁的 p-hacking 面，而且它不需要伪造任何字段。
- **实验佐证**：在临时存储库里对同一张卡连跑两次，`replay runs` 从 1 变 2，两个 run 各自独立、都可被引用（`r-mxft70ck-…`、`r-mxft70dy-…`），没有任何一处把它们关联起来。
- **最小实现**：`propose`/`passesGate` 统计同 `taskHash`+`candidateHash` 的既有运行；若被引用的运行不是该组合的第一次，或该组合已有 >3 次运行，升级 `run-selected(k/n)`（→ high risk，需 `--force`），并把「第 k 次尝试」写进 `proposal show`。
- **为什么优于时间冷却**：直接对着统计风险，不依赖时钟；数据已在 `replay/runs/`（`REPLAY_RETENTION_DAYS` 90 天内）；不会误伤「改了卡片重跑」——那是新的 `taskHash`。
- **验收**：一张卡跑 5 次后引用第 5 次 → `proposal list` 显示 `run-selected(5/5)`；引用第 1 次 → 无标签；`--force` 可覆盖并记入账本。

### P1 — 定位首屏与验证矩阵对齐

- **缺口**：仓库描述与 README 第一屏平铺「支持六个工具」；正文的能力层级（README:181-212）说的是 T0/T1/T0\*，且 Cursor 未验证、Codex 未受信、Windows 不支持。第三方定位也照抄了这个平铺。
- **动作**：首屏加一行「六个适配器的层级与验证状态见能力层级」，或直接标层级；把「未验证」从事后章节提到第一眼。
- **验收**：没读过正文的人，不会以为 Cursor 与 Claude Code 同等支持。

### P1 — 采用路径写进 README

- **动作**：约 30 行，用 §3.8 那张表，明确「档位由人设定，代理不能自切」（配置在 `config.json`，本来就受 `rule-tampering` 保护）。
- **验收**：新用户能回答「我想先看它提什么、不采纳，怎么做」。

### P2 — 批内多重比较提示

- **动作**：`proposal list` 在批内 >1 个可接受提案时打一行 note：`3 proposals in this batch each cleared a one-sided ~94% test; family-wise ≈16%`。
- **只报告，不改门禁**：改门禁会让已有运行在 accept 时被迫 `--force`。

### P2 — 重复提案计数

- **动作**：`propose` 统计近 N 天同 `target` 被拒次数 ≥3 → 升级 `repeat-rejected(n)`。
- **与 P0 互补**：P0 管「运行」，这一条管「提案」。

### P2 — 任务卡模板库 + 形状提示

- **动作**：随包发 3 张卡（`number` / `exit` / `docker`），放在 `packages/cli/builtin/replay-tasks/` 并由 `nebis replay --examples` 打印；`proposal show` 在 `measured:` 后加一条只报告的形状提示（命令逐字相同；逐次结果相同的那类必然 `delta=0`，门禁已判 `tie`，不再重复提示）。
- **验收**：`nebis replay` 能列出一张可直接改的示例卡。

### P3 — 效应量可选门槛

- **动作**：卡片可选 `min_effect`（绝对增益，仅 `number` 卡），默认不设；`passesGate` 给 `below-min-effect(delta=…, min=…)`。
- **理由**：是产品取舍，不是统计错误；默认不设，以免误伤真实的小改进。

---

## 五、建议不采纳（及理由）

| 建议 | 为什么不采纳 |
|---|---|
| 任务卡盲审 | 卡随仓库提交、代理可读（`store.mjs:70-84` 未忽略 `replay/tasks/`）。真要盲审只能把卡放进代理访问不到的仓库/分支，那是流程约定，写成内核能力是假的。 |
| 代理生成任务卡 | `taskHash` 只证明「卡没变」，不证明「卡是人写的」。一旦代理可写卡，信任根就从人转移到代理。 |
| 每次采纳自动 git commit / 自带 revert | 内核不写存储库之外的东西；回滚已有 `proposal rollback` / `versions --restore`。自动 commit 会在人不知情时改写历史。 |
| 默认阈值提到 2.5 / 3 SE | `2.0` 在 df≈4 时 p≈0.058，只差 1.3 个百分点；提到 3 会把 α 压到 2%、过度保守，且让已有运行在 accept 时被迫 `--force`。`SIGMA_MULTIPLIER` 已可配。 |
| 「先限定单代理」 | 现有锁 + `baseHash` 就是乐观锁；限定反而是能力倒退。 |
| 拒绝理由不暴露阈值 | 阈值写在文档里；`measured:` 行的存在意义就是给审阅者看。隐藏只会让人更依赖代理的转述。 |

---

## 六、分享中的事实错误

| 分享的说法 | 实际 |
|---|---|
| 「采纳就被 `candidate - baseline > 2 SE` 决定」 | 只覆盖 `number` 卡的技能变更；`exit` 卡看通过次数（`replay.mjs:373`），不套噪声下限（`risk.mjs:473`）；`memory` 不走统计（`risk.mjs:397-401`）；`amend`/`retire` 一律 `--force`。 |
| 「2 SE ≈ 95% 单侧」 | df≈4 时 `2.0·SE` 单侧 p≈0.058（94.2%）；`t_{.05,4}=2.13`。 |
| 「所有状态在 `.nebis/` 天然适合 git」 | 半句真话：知识入库，队列/提案/账本/运行/版本是 machine-local（`store.mjs:70-84`）。 |
| 「多代理并发没处理」 | 锁、`baseHash` 围栏、id 唯一、原子写、会话去重都在（`util.mjs:157`、`proposal.mjs:219-224`、`store.mjs:120`）。 |
| 「拒绝后代理不知道原因」 | 升级标签带数字进 `proposal list`，`proposal show` 打印 `measured:`，`--json` 带错误码。 |
| 「任务卡由人类编写」是内核保证 | 是**前提**，不是保证：内核只能证明卡没变（`taskHash`），不能证明谁写的。 |

---

## 七、复现

```bash
git rev-parse HEAD                       # 864d0bb
npm test                                 # smoke 328 passed / 0 failed
grep -n "passesGate" packages/cli/src/risk.mjs
grep -n "MAX_PROPOSALS_PER_BATCH\|SIGMA_MULTIPLIER" packages/cli/src/risk.mjs
grep -n "MACHINE_LOCAL_IGNORE" packages/cli/src/store.mjs
grep -rn "minImprovement\|bonferroni\|cooldown" packages/cli/src   # 空：三者都不存在
```

统计验算（每变体 3 个样本，Welch df≈4）：

| 阈值 | 单侧 p |
|---|---|
| 2.0·SE | 0.058 |
| 2.13·SE | 0.050 |
| 2.5·SE | 0.033 |
| 3.0·SE | 0.020 |

批级（3 个提案）：`1-(1-0.058)^3 ≈ 16%`。
