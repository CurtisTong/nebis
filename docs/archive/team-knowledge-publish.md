# 发布到托管团队知识库：实现记录与阶段 A 清单

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> **0.7.x Phase 2a 迁移（2026-12-18）**：gbrain 适配器已迁出内核，现位于独立包
> `packages/provider-gbrain/`（`@nebis/provider-gbrain`，bin `nebis-provider-gbrain`），
> 通过 `remote-provider/v1` stdin/stdout 协议接入。内核
> `packages/cli/src/remote-provider.mjs` 不再静态导入 gbrain：未配置
> `NEBIS_REMOTE_PROVIDER` / `REMOTE_PROVIDER` 时返回 `null`，需要远端 provider 的命令
> 会提示“未配置远端 provider”。本文以下为迁移前的实现记录，其中
> `packages/cli/src/gbrain.mjs` 与 `packages/cli/test/support/team-stub.mjs`
> 已分别移至 `packages/provider-gbrain/src/gbrain.mjs` 与
> `packages/provider-gbrain/test/support/team-stub.mjs`。

> **状态**：V1（阶段 B + C）已实现并通过本地测试；阶段 A 的平台契约仍有五项需要真实团队库实测。
> 本文是设计稿的实施记录：哪些事情现在为真、依据是什么、哪些还不能声称。
>
> 实现位置：`packages/cli/src/publish.mjs`（策略、队列、状态机、命令）、
> `packages/cli/src/gbrain.mjs`（平台适配器）、`packages/cli/test/publish.mjs`（25 项测试）+ `packages/cli/test/malformed.mjs`（26 项畸形输入）。
> 用户可见说明在根 `README.md` 的 *Publishing to a hosted team brain* 一节。

---

## 1. 与最初设计的差异

| 设计稿 | 实际实现 | 原因 |
|---|---|---|
| 新增可选包 `@nebis/gbrain` | 适配器作为 `@nebis/cli` 内的 `src/gbrain.mjs`，接口按 provider 形状隔离 | 本仓库的发布流水线会发布每一个 `packages/*`。一个契约尚未在真实环境验证的适配器不该先成为一个公共包；`gbrain.mjs` 的导出面（`detect/doctor/publish/query/verify/withdraw`）就是将来拆包时要搬的边界 |
| provider 返回结构化发布结果 | `publish()` 只返回进程结果（rc、超时、耗时、stderr 尾部）；真伪由 `verify()` 的查询回读决定 | 平台 wrapper 没有 `--json`，其成功判定是 stderr 散文加内部 `get_page` 回读。为了让内核不依赖日志措辞，团队侧结果只能来自查询回读 |
| 状态区分「个人侧成功 / 团队侧写入成功 / 远端查回成功」 | 只区分「wrapper 进程结果」与「团队侧查回」 | 一次双写只产生一个退出码，个人侧结果对 Nebis 不可观测。声称知道它就是编造；命令输出里明确写了这一点 |
| 发布计划包含「风险」 | 计划包含提案自身的 `risk` 与 `escalate` 之外的策略判断 | 风险分类在 `proposal accept` 时已经发生过一次；发布不重新裁决风险，只判断「已批准的内容能否离开本机」 |
| `withdraw` 可选实现 | 明确不支持：把任务标为 `withdrawal-pending` 并以 `3` 退出 | wrapper 没有删除通道。假装删除会让本地记录与团队检索状态相反 |

---

## 2. 平台契约（读自 wrapper 模板，非猜测）

来源：`~/.claude/skills/setup-team-gbrain/templates/`（wrapper `0.59.1.0`）。

| 事实 | 对实现的影响 |
|---|---|
| 写入是 `cat body \| gbrain-put-smart --slug <s> --type <t>`；读取是 `gbrain-query-smart "<q>"` | 适配器只按这两个入口调用，不直接访问 HTTP/MCP，也不调用裸 `gbrain put` |
| routing 文件的标量**必须不带引号**（`url: http://…`）：带引号时 wrapper 的 `curl` 会把引号当 URL 的一部分，报 `Port number was not a decimal number`，双端失败 | Nebis 的读取器两种都能读，但文档与示例必须写无引号；2026-12-09 真机实测 |
| wrapper 同时写个人与团队；默认 `GBS_POLICY=mandatory_dual`，`both_optional` 下团队侧失败仍返回 `0` | 适配器把 `GBS_POLICY` 固定为 `mandatory_dual`，但**不把 rc=0 当成团队成功** |
| 未给 slug 时默认 `inbox/YYYY-MM-DD-<sha6>`；内容相同 = slug 相同 = 幂等 | Nebis 使用稳定 slug `nebis/<proposalId>`，重复写入是更新而不是新建 |
| 写前会做语义去重（标题 Dice ≥ 0.65 时合并进已有页，slug 变成旧页） | `remote.slug` 以查回命中的 slug 为准，并记录 `dedupedInto`；命中的页必须带有本提案标记，否则算冲突 |
| `put_page` 更新可能重建 frontmatter（自定义键可能丢失） | 提案 ID 与正文 hash 同时写在 frontmatter **和**正文来源行里，查回只依赖正文标记 |
| wrapper 内部会 `get_page` 回读并在失败时把内容排队到 `~/.claude/contexts/pending-captures/` | Nebis 不读那份队列（那是平台自己的恢复），也不把排队当成已发布 |
| `private_projects` 按 frontmatter `project:` 精确匹配，命中即强制 personal | 正文写入 `project: <仓库名>`，让平台这道防线继续生效；Nebis 侧另有 `PUBLISH_DENY_PROJECTS` |
| 查询 wrapper 在团队查询失败时仍以 `0` 退出，只是不打印 `[team]` 段 | 「有没有 `[team]` 段」是团队是否被问到的唯一可靠信号；没问到时不算成功，也不算不存在 |

---

## 3. 发布对象与正文

只有 `merged/`（已批准）的提案可发布。正文由已合并提案确定性重建：

- memory：主张正文；
- skill：`patch.after`，放进四反引号围栏，避免与页面 frontmatter 冲突（且默认策略拒绝技能）。

````markdown
---
title: "…"
type: convention
project: "acme-web"
nebis_proposal: p-20261209-abc
nebis_hash: 3f2a91c4d0b2
nebis_kind: memory
nebis_project: 9c1d2e3f4a5b
source: nebis
---

# …

<知识正文>

---
来源：Nebis 提案 `p-20261209-abc` · 类型 memory · 项目 9c1d2e3f4a5b · 正文 sha256:3f2a91c4d0b2 · 批准于 2026-12-09

这条知识由成员在 Nebis 中批准后，经平台团队写入 wrapper 发布。它只包含知识正文，不包含原始会话记录。
````

- **正文 hash** 只覆盖 `kind + 正文 + 项目标识`，不覆盖发布时间或渲染结果，所以「明天重试」与「今天发布」是同一个文档，而「主张被改过」在写入前就可见。
- **项目标识**：`project:` 是仓库名（平台 `private_projects` 需要它）；`nebis_project` 是 `sha256(git origin URL 或 project:<名>)` 的前 12 位。绝对路径不进入正文——含本机路径的主张在策略阶段就被拒绝。
- **项目作用域 vs 用户作用域**：项目存储库天然有来源。用户存储库聚合多个仓库，所以来源取自已合并记忆行记录的 `project`；该路径必须带 `.git` 或 `.nebis` 标记才算项目。否则（例如记录的是 `/private/tmp`）按个人内容拒绝——绝不拿发布者当前所在目录顶替。

---

## 4. 策略（`config.json`，四个开关）

| 键 | 默认 | 含义 |
|---|---|---|
| `PUBLISH_ENABLED` | `true` | 关闭后 `publish --write` 全部拒绝；plan/status 仍可用 |
| `PUBLISH_ALLOW_SKILLS` | `false` | 打开后技能仍需 `replay` 证据，才可能通过策略 |
| `PUBLISH_DENY_PROJECTS` | `[]` | 仓库名黑名单，命中即本地拒绝，正文不发送 |
| `PUBLISH_SLUG_PREFIX` | `"nebis"` | 远端 slug 前缀，必须是合法 slug 片段 |

每个任务记录 `policy.hash`（上述四项的规范化哈希）与当时的取值，所以「当时的哪套规则允许了这条发布」在配置改动之后仍可回答。非布尔值、非法数组、非法前缀会被 `checkConfigValues` 警告并按默认值处理，而不是被猜测。

**本地拒绝的原因**（`publish plan` 全部列出，不只列第一条）：`publishing-disabled`、`personal-scope`（从用户存储库发布时，已合并记忆行没有记录一个真正的项目根；这类主张属于个人内容——单条 `publish <id> --write --force` 经人工复核后可显式覆盖并以 `project: global` 发布，记为 `overrode: ["policy:personal-scope(...)"]`，其余策略拒绝均不可覆盖且 `publish all` 无 `--force`）、`skills-not-enabled`、`skill-without-replay-gate`、`skill-replay-missing`（提案引用的那次回放已经不在存储库里）、`skill-replay-expired(<n>d > REPLAY_RETENTION_DAYS <m>d)`（回放早于保留窗口）、`skill-replay-unchecked`（调用方根本没查——只会在代码写错时出现）、`unsupported-kind`、`empty-body`、`body-too-large`、`private-project(<名>)`、`contains-local-path(<路径>)`、`not-approved(<桶>)`。

---

## 5. 状态机与幂等

```
approved ──► queued ──► sending ──► verified ──► withdrawal-pending
                                  ├──► retryable-failure ──┐
                                  └──► needs-review        │ retry
                        approved ◄─────────────────────────┘
```

- 并发：每个提案在写入期间持有 `publish/locks/<id>.lock`（250ms 获取超时，10 分钟视为陈旧）。第二个进程得到 `publish-in-progress`，而不是与第一个同时穿过「远端是否已有」检查——那会让同一份正文写两次，并在平台侧每次失败都多一份待发副本。
- 自动重试预算：`retry`（含 `--all`）在 5 次尝试后转 `needs-review(retry-exhausted(5))`，与平台 routing 模板里的 `max_attempts: 5` 同义。人工 `publish <id> --write` 不受限，次数在 `publish status` 可见。
- 幂等键：`proposalId + bodyHash + provider`。重试与二次 `--write` 都先查询回读：已存在且 hash 相同 → 补记 `verified`，不写；hash 不同 → `needs-review`，不覆盖。
- 任务文件：`.nebis/publish/jobs/<proposalId>.json`；迁移日志 `publish/log.jsonl`。两者都是机器本地状态（已加入存储库 `.gitignore` 模板），不是团队知识的副本。
- `sending` 在调用 wrapper **之前**落盘，所以崩溃留下的是可重试状态，而不是一次不可见的半写。
- 查回失败：`rc=0` 时记为 `verify-miss(n)`；第一次是可重试，连续两次进入 `needs-review`。人核对后可以重新 `publish <id> --write`（它会先查回，仍不存在才写）。

判定顺序（`settle`）：**查回命中且 hash 一致 → verified**（即使 rc≠0，因为个人侧可能在团队侧成功之后才失败）；命中但 hash 不同 → `needs-review`；命中只提到提案 id 而没有标记 → `needs-review`（可能是语义去重丢了来源行）；否则按 rc 分类：`0` → verify-miss/可重试，其余（含超时、`1`、`2`、`127`）→ `retryable-failure`。

**查回的四种否定答案**：`missing`（团队答了，确实没有）、`conflict`（有但 hash 不同，或 slug 被别的正文占用，或只是提到提案 id）、`unchecked`（wrapper 没把查询路由到团队侧：toggle 关或团队调用失败——既不是存在也不是不存在）、`unreachable`（问了但答复读不出来）。`unchecked` 计入「miss」并写进原因，因为重复出现说明配置有问题；`unreachable` 不计入，因为什么都没被证明。

`publish status --verify` 只读地再做一次上述判断：记录为已发布而现在 `missing`/`conflict` 时退出 `3`，`unchecked`/`unreachable` 不退出非零（没有东西丢失），且**不修改** job 文件。

**漂移与修复**（端到端模拟里发现并补上的一条）：`verified` 是某一刻的事实，不是现在的保证——团队管理员可以删页、从备份恢复会带回来一个已经不再成立的 `verified`、wrapper 的团队侧也可能被排队而不是写入。补这条之前，`publish <id> --write` 会在查回之前就直接短路成「已发布」，`retry` 又只处理可重试状态，于是**页面消失之后唯一的修复方式是手工删掉 job 文件**。

现在 `publish <id> --write` 在采信本地 `verified` 之前先查回一次：

| 查回结果 | 行为 |
|---|---|
| `verified` | 记为「已经可读回」，不写第二页（原有行为） |
| `unchecked` / `unreachable` | 沿用记录里的 `verified`（问不到问题不等于页面没了——原有短路正是为此） |
| `missing` / `conflict`，无 `--force` | 拒绝，转 `needs-review(remote-drift(<state>))`，退出 `3`，**不写**，并打印唯一出路 |
| `missing` / `conflict`，带 `--force` | 重新写入，job 记录 `overrode: ["review:remote-drift(<state>)"]` |

被这条规则停下的 job **不会**被下一次普通 `--write` 悄悄放过（否则拒绝只是多一步）：它以 `remote-drift-pending(...)` 再拒绝一次，直到人带 `--force`。这道屏障**只针对 drift**；其它 `needs-review` 原因（如 `verify-miss`）仍保留「人核对后直接重跑 `--write`」的旧出口——那可能只是索引延迟，而随后的写入+查回会给出答案。

**job 文件完整性**：`verified` 只有在同时记录 `remote.slug`、`remote.bodyHash === job.bodyHash`、可解析的 `remote.verifiedAt` 时才被信任。手工改坏、半写、从备份恢复的 job 一律转 `needs-review(job-inconsistent)`，不写、不报告成功。`jobFile()` 会校验提案 id，`retry --all` 不会因为 job 文件里的路径而写到 store 外。

`withdraw`：只有 `verified` / `withdrawal-pending` 任务可执行。平台无删除通道，因此状态变为 `withdrawal-pending`，输出「页面仍在团队检索中」，退出码 `3`。

**批量（`publish all`，2026-12-10）**：把同一条判定用到 `merged/` 里的每一条提案上。策略允许、尚无任务或任务处于 `approved` / `queued` / `sending` / `retryable-failure` 的进入就绪队列，逐条走 `publishItem`（各自持锁、先查回再写、写后查回，`auto: true` 所以 5 次尝试预算照常生效）；策略拒绝、任务 `verified`（正文 hash 未变）、正文 hash 已变、任务 `needs-review` / `withdrawal-pending`、任务文件读不了的，一律跳过并写明理由。**没有 `--force`**：这条命令里的每个覆盖都源于「有人看过这一条」，用到全部上就等于「循环找到什么就覆盖什么」。一条失败不中断，退出码取本次最差结果（`0` / `1` / `3`）；一条都没发而有人在等（任务停着或文件读不了）时是 `3`。不带 `--write` 是计划，不写任何东西。

### 退出码

| 码 | 场景 |
|---|---|
| `0` | 计划完成；或发布已 `verified` |
| `1` | 任务处于 `retryable-failure`；或 `publish retry` 后仍有未验证项 |
| `2` | 调用错误（未知 provider 子命令、缺少提案 id、非法提案 id） |
| `3` | 策略拒绝、未批准、冲突、`needs-review`、撤回不受支持 |
| `provider doctor` | 全部检查通过 `0`；任一 `fail` 为 `1` |

---

## 6. 失败与安全行为

| 情况 | 实际行为 |
|---|---|
| 无 wrapper / 无路由 / 无凭据 | 预检失败，任务 `retryable-failure` 并写明原因；**不调用 wrapper**；本地采集与提案不受影响 |
| wrapper 不存在 | `provider doctor` 报缺失并给安装指引；Nebis 不静默绕过 |
| 只有写入 wrapper、没有查询 wrapper | 预检直接拒绝（`query-wrapper-missing`）：写了也无法核验，重试只会重复写 |
| job 文件损坏 / 被手工改成 verified | 不信任：转 `needs-review(job-inconsistent)`，不写、不报成功 |
| 页面已标记待撤回 | 拒绝再次发布，状态保持 `withdrawal-pending` |
| 团队库不可达 | 任务留在本地队列，可重试；已批准提案不丢 |
| wrapper 报成功但查回失败 | `verify-miss`，不显示为已发布；两次后转人工 |
| 远端已有相同提案与 hash | 幂等成功，不重复写 |
| slug 冲突 / 语义去重到已有条目 | 标记 `dedupedInto` 并以命中页为准；若命中页没有本提案标记 → 冲突，不覆盖不新建副本 |
| 私有项目 / 未批准 / 含本机路径 | 本地拒绝，正文不发送 |
| store 损坏 | 读取失败时命令报错退出，不发起发布 |
| 平台不支持撤回 | `withdrawal-pending` + 明确说明仍可被检索 |
| 双写只成功一侧 | 团队侧以查回为准；个人侧不推断、不声称 |

---

## 7. 验收标准对照

| # | 验收标准 | 现状 |
|---|---|---|
| 1 | 批准 → 查回全程保留提案 ID 与正文 hash | ✅ 正文/frontmatter/任务三处一致，测试断言 |
| 2 | 重跑不重复创建 | ✅ 二次 `--write` 与 `retry` 都先查回；测试断言 put 次数为 1 |
| 2b | 写入落地能被确认（搜索看不见的页） | ⚠️ 2026-12-22 撤回：最近页列表只有 slug+时间、没有正文；`listing` 命中只返回 `unchecked`，不再算 `verified`（旧列表项仍不算数） |
| 3 | wrapper 只写个人时显示未发布 | ✅ `rc=0` 无 `[team]` 段 → `verify-miss`，退出 1 |
| 4 | 服务中断不丢任务，恢复后可重试 | ✅ 任务文件先于写入落盘；`retry` 测试覆盖 |
| 4b | 页面在团队侧消失后可修复（不必手删 job 文件） | ✅ 查回确认 `missing`/`conflict` → 拒绝并指出 `--force`；`--force` 重写并记录 `overrode` |
| 5 | 另一成员可通过团队查询找到 | ⏳ 阶段 A：需要真实团队库与第二个成员 |
| 6 | 私有项目与未批准提案无法发布 | ✅ 策略拒绝，测试断言 wrapper 未被调用 |
| 7 | 用户能看到并处理所有 pending/失败/冲突/撤回待办 | ✅ `publish status` 计数与逐条原因；`needs-review` 需人工重跑 |
| 8 | 诊断只检查集成，不安装/注册/改钩子 | ✅ `provider doctor` 只读；测试断言它没有安装 wrapper |

---

## 8. 阶段 A：仍需真实环境验证的契约

本地测试用两个假 wrapper 覆盖了**内核这一侧**的判断；以下五项只能对着真实团队库测。它们是 `docs/design` 里阶段 A 的收敛版，建议在测试命名空间（如 `nebis-contract-<user>`）里做，并在完成后把结论写回本节。

1. **slug 与重复写入**：`--slug nebis/<id>` 连续写两次，第二次是更新同一页还是被语义去重到别处？团队 `get_page`/`query` 返回的 slug 是否符合预期？
2. **frontmatter 保留**：写入后一次更新，`nebis_proposal` / `nebis_hash` / `nebis_project` 是否还在 frontmatter？正文来源行是否仍在？（我们的验证只依赖正文行，但需要确认它也能被查询命中。）
3. **语义去重的目标标识**：构造一条标题与已有页高度相似的主张，确认 wrapper 合并到旧 slug 后，`query` 能否通过提案 ID 找回该页；`remote.dedupedInto` 的记录是否与实际一致。
4. **失败是否被 rc 暴露**：在团队不可达时分别用 `mandatory_dual` 与 `both_optional` 各写一次，确认前者 `rc≠0`、后者 `rc=0` 且无 `[team]` 段——两种都被 Nebis 判为未发布。
5. **查回与撤回**：`gbrain-query-smart` 对正文里的提案 ID 是否稳定可检索（长页、多 chunk 时分块是否包含标记）；平台是否有管理员删除接口可被文档化为 `withdraw` 的后继。

每项应记录：命令、退出码、stdout/stderr 摘要、查回结果、以及是否改变本文的结论。

**2026-12-10 真实团队库实测（本机 + 一个生产团队脑；地址与账号不写在这里——这是公开仓库）**

一位成员走完平台 SSO 自助接入（member 复用），凭据写入
`~/.gbrain/team-routing.yaml` 后：

| 项 | 结果 |
|---|---|
| 只读团队查询（client_credentials） | ✅ 返回真实页面（team section 57 行） |
| 用户绑定 token（ensure-login / PKCE） | ✅ 写入 `oauth-token-cache.json`（带 user_id、refresh_token） |
| `provider doctor gbrain` | ✅ 全绿（7 项 ok + withdraw warn） |
| 真实写入 `publish p-20261210-101 --write` | ✅ `verified`：wrapper **rc=1**（个人侧缺 gbrain CLI），团队页已写入并回读确认 |
| 远端页面 | ✅ `nebis/p-20261210-101`，`type: convention`，`author: <SSO 显示名>`，`source_kind: mcp:put_page` |
| **frontmatter 保留（写入路径）** | ✅ 6 个自定义键全部保留：`source/project/nebis_hash/nebis_kind/nebis_project/nebis_proposal` |
| 二次 `--write` | ✅ 先回读命中，未重复写入 |
| `publish status --verify` | ✅ 「still readable in the team brain」 |

**这次实测推翻了两个假设，也确认了一个**：

1. **frontmatter 在 put_page 创建路径上确实保留**（阶段 A 第 2 项的一半）。更新路径未测（二次写入没有触发更新）。
2. **query 是排序检索，不是过滤**：同一条页面在自己的提案 ID 查询里排在 **第 9/10 位**。所以「前 N 条里没有」不能证明「团队库没有」——`verify` 现在把「返回了满页仍没命中」判为 `unchecked` 而不是 `missing`，避免据此重复写入。这是真机才暴露的问题（stub 永远只返回一条）。
3. **rc=1 + 团队成功**在生产环境复现：个人侧没有 `gbrain` CLI，wrapper 重试 3 次后整体返回 1，团队侧已写入。Nebis 靠回读判定 `verified`，这正是设计的前提。

**2026-12-09 本地预演**：用 `packages/cli/test/support/team-stub.mjs`（同 wire 形状的桩服务）
+ 真实 wrapper 跑通了「发布 → 查回 → verified → 二次写入不重复 → 撤回待办」。它验证了
wire 形状与适配器判断，但**没有**验证真实服务的三件事：语义去重、frontmatter 保留、
管理员撤回接口。那次运行还发现了「routing url 不能带引号」与「个人侧失败会污染 rc」
两条契约事实，已写进 §2 与
[`review-publish-2026-12-09.md`](review-publish-2026-12-09.md) §4。

---

### 8.1 阶段 A 实测结果（2026-12-10，一个生产团队脑）

在 `test/` 命名空间、`--type test`、slug `test/nebis-contract-*` 下用真实 wrapper 与 MCP 只读探针做的四项实验，测完即软删除清理。

| # | 契约问题 | 实测结果 | 对实现的影响 |
|---|---|---|---|
| A1 | 同 slug 二次写入：更新还是新建？frontmatter 保留吗？正文是替换还是合并？ | **更新同一页**。wrapper 明确打印 `already exists in TEAM — will update`。6 个自定义 frontmatter 键全部保留，并随新正文更新（`nebis_hash` 111… → 222…）。正文**整体替换**，不合并。`updated_at` 变化，旧正文进入 `get_versions` 版本历史（可 `revert_version`） | 我们的「同 slug 不同 hash 不覆盖、转人工」是**协议层唯一的保护**——平台本身会照写。同时确认：即使发生覆盖，平台留有版本历史可恢复 |
| A2 | 语义去重真的会把新页合并到旧页吗？ | **没有触发**。两条标题完全相同、project 相同的页面，被写成两个独立页。原因查清：dedup 依赖团队 `query` 的 top-N 召回，而真实 query 是**语义/向量排序**，我们这类测试页根本进不了前 5（同一条实测：某页对自己的提案 ID 查询排第 9/10） | 「语义去重会把内容合并到别的 slug」在实际环境下**不是可靠行为**，反而「重复页并存」是真实风险。我们的稳定 slug + 冲突检测因此比依赖平台去重更重要 |
| A3 | `both_optional` 下团队失败会不会 rc=0？ | **会**。构造「个人侧成功（假 gbrain CLI）+ 团队不可达」：`both_optional` → **rc=0**，同时打印 `legacy-queued ... (team write deferred)`；`mandatory_dual` → rc=1，`retry_target=[team]`。两种策略下团队页都不存在 | 这是整个验证设计的实测依据：**rc=0 不能证明团队侧写入**。适配器固定 `GBS_POLICY=mandatory_dual` 但依然只认查回 |
| A4 | 平台有没有可靠的撤回通道？ | **有，但不在 wrapper 里**。MCP `delete_page` = 软删除：删除后 `get_page` 返回 `page_not_found`、`query` 不再返回、`include_deleted: true` 能看到 `deleted_at`；`restore_page` 可恢复，**恢复窗口 72 小时** | `publish withdraw` 仍标记 `supported: false`（Nebis 不直连 MCP），但输出与 job 里现在记录了这条真实能力，交给管理员执行时不再含糊 |

| A5 | 个人侧 CLI 缺失时，`mandatory_dual` 的退出码说明什么？ | **团队侧成功（`t_rc=0`）但整体 `rc=1`**，同时把内容排进 `~/.claude/contexts/pending-captures/`（`retry_target=[personal]`）。本机没有 `gbrain` CLI，且平台 bootstrap 只装两个 `-smart` wrapper、不装它 | 退出码不能判断团队侧；Nebis 原有实现因此把一次**成功**的团队写入报成 `team-not-consulted: the wrapper did not route this to the team brain`。现已改为按证据区分（见 A6），并让 `provider doctor` 报 `personal-cli` warn |
| A6 | 语义 `query` 能查回刚写入的页吗？ | **不能**。拿精确 slug 查，返回 192 行语义排序结果，目标页一条都不在；`--list` 则**不是搜索**：忽略查询词、按 `updated_at` 倒序返回最近页，刚写的页排第一并带 `updated_at`，软删后立即消失 | 这就是 `verified` 在真实环境不可达的原因：每次 publish 都判 `unchecked`，每次重试再写一遍、再排一个 capture。**2026-12-22 更正**：`--list` 没有正文，不能证明 marker 与 hash；`verify()` 对 listing 命中只返回 `unchecked`（说明只有 slug+时间），CLI 也不再接受旧 provider 的 `via: listing` 为 `verified` |

**顺带确认的两条**：

- `type` 由 wrapper 的 `--type` 决定并落到页面 `type` 列；`author` 取自 `X-Gbrain-User`（实测为成员 SSO 显示名），不是 token 里的 `user_id`。
- 平台已有查询/使用遥测：`log_access`、`knowledge_quality_overview`、`knowledge_quality_rank`、`knowledge_quality_alert`、`mcp_request_log_list`。也就是说设计稿里「被检索」这一档指标**平台确实能提供**，只是 V1 的 Nebis 侧还没有消费它——这属于阶段 D，不是这次的范围。

**没有测到的**：提交到语义相近的**生产页**时 dedup 是否会合并（会污染真实知识，不做）；`mandatory_dual` 下团队成功但个人失败时 wrapper 是否仍 rc=1（已在 A3 的反向组合与真实发布中间接观察到，即 2026-12-10 那次 rc=1 + 团队成功）。

## 9. 后续阶段

- **读回（`nebis pull`，只读查看，已实现）**：2026-12-10 起有 `nebis pull [词…]` / `nebis pull --list`，经查询 wrapper 把团队脑返回的**分块摘录**与**最近页面清单**打印给人看，并标注命中是否为本机发布过的页；它不写存储库。方向是单向的（我的知识进团队），把团队页**采纳**为本地记忆/提案不在范围内。设计与实测见 [`consumption-and-pull.zh-CN.md`](consumption-and-pull.zh-CN.md) §2。
- **阶段 D（技能发布）**：`PUBLISH_ALLOW_SKILLS=true` 之后，技能提案除了要有 replay 证据，**那份证据还必须还在、还在窗口内**（2026-12-11 落地）：`planItem` 用 `replayEvidenceOf()` 按 `proposal.replay.runId` 读回放文件，`eligibilityOf` 据此给出 `skill-replay-missing`（文件已不在）或 `skill-replay-expired(<n>d > REPLAY_RETENTION_DAYS <m>d)`（早于保留期）。理由：页面上把一条技能说成「测过了」、背后却是一次 retention 已经删掉的运行，等于一个没人能再核对的声明。开关关着时**不加**这条理由——那时先要解决的是开关，多一条只会把人引到改了也没用的地方。仍未做：在测试命名空间里用只读技能对真实 wrapper 端到端跑一遍（需要平台侧，见下一条）。
- **撤回**：平台已有 `delete_page`（72h 软删除、可恢复），但只经 MCP 暴露，wrapper 没有。要实现真正的 `publish withdraw`，最早路径是平台补一个 `gbrain-delete-smart.sh`（与 put/query 同族），Nebis 再照现有 provider 形状接上；在它出现前 `withdrawal-pending` 是诚实的终态。
- **遥测**：V1 只报告能直接观察的量（`publish status` 计数、`publish/log.jsonl`、以及 `remote.verifiedAt` 到 `createdAt` 的耗时）。「被检索」「被采用」「有效」需要平台侧读日志与评测，不能从发布量推断。
- **自动发布**：设计稿允许「证据充分时自动发布 memory add」。V1 不做：`accept` 已经是一次人工决定，自动发布会让同一条内容在无人再确认的情况下跨出本机。

---

## 10. 测试覆盖（`packages/cli/test/publish.mjs`）

25 项，分四组：

- **纯函数**：策略默认值、正文 hash 的语义、正文标记、路径泄漏拒绝、技能双条件、查询输出解析（含「没有 `[team]` 段不等于零命中」）。
- **provider**：无 wrapper 时 `list`/`doctor` 的诊断与修复建议、doctor 不安装任何东西、齐全环境绿灯、`--no-probe` 只读文件。
- **发布主路径**：plan 不写、批准门禁、dry run、`--write` 后查回并记录远端 slug、二次写入不重复。
- **批量（`publish all`）**：dry run 不写也不建任务文件、不接受 id 与 `--force`；一次发完所有就绪项且各自落盘；二次运行不重发、不再问团队；停着的任务与读不了的任务文件只跳过并点名（一条都没发时退出 `3`）；一条失败不挡其余，退出码取最差结果。
- **技能证据的时效**：允许发布技能时，引用的回放不在存储库 / 早于 `REPLAY_RETENTION_DAYS` / 没有可读时间 / 调用方没查，各自的理由名与顺序；以及 `planItem` 一定带着查好的结果（没查到就不能被说成可发布）。
- **失败与冲突**：wrapper 失败可重试、rc=0 无团队段不算发布、两次查回失败转人工、hash 冲突不覆盖、slug 被占用算冲突、私有项目/技能开关本地拒绝、撤回只标本地、状态计数、非法配置值告警。
