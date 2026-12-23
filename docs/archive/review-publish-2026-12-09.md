# 发布能力代码复核 + 畸形输入模拟（2026-12-09）

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> **范围**：`packages/cli/src/publish.mjs`、`packages/cli/src/gbrain.mjs`、
> `packages/cli/src/{cli,risk,store}.mjs` 的发布相关改动，以及 `test/publish.mjs`。
> **方法**：读代码 → 写畸形输入模拟（`test/malformed.mjs`，26 项）→ 用失败复现每个问题
> → 修复 → 真实 wrapper 端到端跑一遍（本机）。
> **结论**：26 项畸形模拟全绿；真实流程跑通（含一次「wrapper rc=1 但团队页已写入」）；
> 另有 2 项平台契约事实被这次真机运行刷新（见 §4）。

---

## 1. 复核发现（按严重度）

| # | 严重度 | 问题 | 后果 | 处理 |
|---|---|---|---|---|
| R1 | **P0** | 预检只检查写入 wrapper，不检查查询 wrapper | 会在「写了但无法核验」的状态下调用写入；每次重试都再写一遍，团队侧出现重复页 | 预检要求两者都在；缺失即 `query-wrapper-missing`，不写 |
| R2 | **P0** | 记录里 `state: verified` 被无条件信任 | 手工改坏/半写/恢复的 job 文件可以让 `publish --write` 直接以 0 退出并报告「已发布」，全程没有任何查回 | `jobIntegrity()`：`verified` 必须带 slug + 同 hash + 可解析时间；否则转 `needs-review(job-inconsistent)` |
| R3 | P1 | `withdrawal-pending` 的页可以被后续 `--write` 重新发布并翻回 `verified` | 本地记录「待撤」与远端被刷新同时成立 | 该状态直接拒绝发布，退出 3，状态不变 |
| R4 | P1 | 「归属」用子串匹配 `chunk_text.includes(proposalId)` | 别的页面正文里提一句本提案，就可能被当成我们的页（或反过来漏判） | 只认结构化标记（frontmatter / `nebis_proposal:` / 来源行）；仅被提及 → 冲突待人工 |
| R5 | P1 | `retry --all` 用 job 文件里的 `proposalId` 拼路径 | 手改的 `../../..` 可写到 store 外 | `jobFile()` 校验 id；文件名与内部 id 不一致的 job 视为不可读 |
| R6 | P2 | `listJobs` 把数组/字符串也当 job；`publish plan` 静默丢掉读不出的提案 | 状态里出现 `undefined` 计数；计划看起来「没有待发布项」而实际有坏文件 | 非对象/名不符者进 `unreadable`；`plan` 输出并打印不可读清单 |
| R7 | P2 | routing 标量解析先剥引号再剥注释 | `whoami: "someone"  # …` 解析成 `"someone"`（带引号） | 先剥注释再剥引号；补 CRLF/引号布尔用例 |
| R8 | P2 | `available` 只看 wrapper+routing，不看凭据 | 本机（凭据仍是 TBD_）显示 `available: yes`，把人送去 `publish` 再被预检拦 | `available` 纳入 `credentials === 'configured'`；doctor 另报 `preflight` |
| R9 | P2 | rc=2/127 归为 `needs-review` | 装回 gbrain CLI 后 `retry` 仍拒绝，只能手工重跑 | 归为可重试；`needs-review` 只留给「报成功但查不回」「冲突」「job 损坏」 |
| R10 | P2 | `publish retry <id> --all` 静默忽略 id | 想重试一条，实际重试全部 | 同时给出即 `2` |
| R11 | P2 | `retry --all` 遇到不可读 job 时以 0 退出 | 脚本以为扫干净了 | 跳过项进 `skipped`，仍有不可读时退出 3 |
| R12 | P3 | 技能正文用固定 4 反引号围栏 | 技能自身含 4 连反引号时页面被截断 | 围栏长度按正文最长反引号串动态取 |
| R13 | P3 | 重复的 JSDoc 注释块挂错函数 | 可读性 | 合并 |
| R14 | P2（测试） | 两个测试套件会经由 PATH 回退命中开发者本机的真实 wrapper | 测试可能打到真实团队库 | 测试内收窄 PATH；畸形套件用绝对路径 |

每一条都在 `test/malformed.mjs` 里有对应用例（修复前失败、修复后通过），例如：

- R2 的复现：写入 `{state:"verified", remote:null}` 的 job，旧代码 `publish --write` 直接 0 退出；
- R5 的复现：job 里写 `proposalId: "../../../../evil"`，旧代码 `retry --all` 会在 store 外尝试建文件；
- R4 的复现：伪造一条只提 `supersedes p-…` 的命中，旧代码可能据此确认「已验证」。

## 2. 畸形模拟覆盖（`packages/cli/test/malformed.mjs`，26 项）

平台侧（wrapper stdout）：伪 section 头、HTML 502 页、空 team 段、5 种命中列表形状 + 混入
null/数字/字符串、只在散文里提到提案 id、hash 前缀相同但更长、永不返回的 wrapper（300ms 超时）、
17MB 输出、**非零退出但打印了页面**（仍算证据）。

本地状态：损坏 JSON、JSON 数组、`verified` 无 remote、文件名与内部 id 不一致、未知状态、
穿越 id、损坏的 merged 提案文件。

预检：只有写入 wrapper 没有查询 wrapper；撤回待办状态再写。

配置：带注释的引号标量、CRLF、截断 token cache、数组 token cache、`_broken` 仍带 token。

断言只有三类：**不写**、**不声称成功**、**不吐栈**（一行说明 + 退出码）。

## 3. 本机真实流程

环境：真实 `gbrain-put-smart.sh`（0.59.1.0，88KB）+ 真实 `gbrain-query-smart.sh`，
真实 routing/token 文件，本地起 `test/support/team-stub.mjs` 扮演团队服务（同 wire 形状），
`sandbox HOME` 与真实机器隔离。

| 步骤 | 结果 |
|---|---|
| 真实机器 `provider list` / `doctor`（未配置凭据） | `available: no`；4 项 FAIL 各有修复指引；不安装任何东西 |
| 真实仓库 `publish plan` | 两条已合并的用户作用域主张被 `personal-scope` 拒绝（无项目来源） |
| 沙箱项目 `publish plan` → `publish <id>` | 只读；hash/slug/策略可见 |
| `publish <id> --write`（团队不可达） | 7.3s 后 `retryable-failure`，`rc=1`，`verify=missing`，退出 1；未误报 |
| `publish <id> --write`（团队可达） | **`verified`**，尽管 wrapper **rc=1**（个人侧没有 gbrain CLI），团队页 1 条、puts=1 |
| 再跑一次 `--write` | `alreadyVerified`，puts 仍为 1 |
| `provider doctor`（此时） | 全绿（`team-query` 1 hit），退出 0 |
| `publish withdraw` | `withdrawal-pending`，退出 3，明确「页面仍在团队检索中」 |

第 5 步是这次真机运行最有价值的一条：**rc=1 + 团队成功**，Nebis 靠查回判定为已发布；
这正是设计里「不能从 wrapper 总退出码推断团队侧结果」的实测证据。

## 4. 被真机刷新/确认的平台契约

1. **routing 里的 url 不能带引号**：`url: "http://…"` 会让 wrapper 的 `curl` 拿到带引号的
   URL，报 `Port number was not a decimal number`，个人/团队双失败。模板渲染本就是无引号。
   Nebis 的读取器两种都接受，但文档必须写「无引号」。已补进
   [`team-knowledge-publish.md`](team-knowledge-publish.md) §2。
2. **wrapper 的个人侧失败会污染 rc**：没有 `gbrain` CLI 时 `do_personal` 重试 3 次（1+2+4s）
   后 `mandatory_dual` 以 1 退出，团队侧却可能已成功。Nebis 的处理（查回）是对的，
   但 `publish --write` 的耗时下限因此约为 7s。
3. **失败时 wrapper 会把正文排进 `~/.claude/contexts/pending-captures/`**：每重试一次多一份。
   Nebis 不读这份队列（那是平台自己的恢复），但**重复 `retry` 会累积平台侧副本**。
   已在文档里记为已知行为；V1 不做自动退避。
4. **frontmatter 里的自定义键**：stub 不解析 frontmatter，无法验证「团队侧更新是否保留自定义键」。
   正文来源行已足够我们查回，但该契约仍是阶段 A 的待测项。

## 5. 第二轮修复（2026-12-10）

复核第一轮「明确不做」的三项里，有两项其实是代码问题，已修：

| # | 严重度 | 问题 | 处理 |
|---|---|---|---|
| R15 | **P0** | `publish --write` 完全不取锁：两个进程（或 `--write` 与 `retry --all`）会同时穿过「远端是否已有」检查，各写一次；两次 `saveJob` 还会互相覆盖 | `withPublishLock()`：每提案一把锁（250ms 获取超时、10 分钟陈旧），第二个进程得到 `publish-in-progress`（退出 1）；`withdraw` 同样持锁 |
| R16 | P1 | 重试无上限：每次失败的 wrapper 运行都会在平台 `pending-captures` 里多一份副本 | 自动重试 5 次后转 `needs-review(retry-exhausted(5))`，与平台模板的 `max_attempts: 5` 同义；人工 `--write` 不受限 |
| R17 | P1 | `verify` 把「wrapper 没把查询路由到团队」当成 `missing` | 新增 `unchecked` 状态：既非存在也非不存在；发布侧计入 miss 并写明原因，`status --verify` 不据此报丢失 |
| R18 | P2 | `publish status` 只是历史记录，无法回答「现在还在吗」 | `publish status --verify`：只读复查，`missing`/`conflict` 时退出 3，且不修改 job |

测试：`publish.mjs` 29 项（新增并发双写、重试预算、`--verify` 三种情形），`malformed.mjs` 26 项。

## 6. 仍未解决的（明确不做，或留待阶段 A）

- **语义去重与 frontmatter 保留**只能对真实团队服务测（stub 只证明 wire 形状）。
- **个人侧结果不可观测**：输出里已明确写出这一点，而不是伪造第三种状态。
- **重试无时间退避**：只限次数，不做指数退避；`retry` 由人触发，连续 5 次足以暴露配置问题。
