# 翻译任务说明（README → 简体中文）

目标：把 `README.md` 的技术内容翻译成高质量简体中文，供 `README.zh-CN.md` 使用。
这是对外发布的项目文档，语气要像一位严谨的中文技术作者在写文档：准确、克制、术语统一，
不要口语化，不要营销腔，不要增删原文的事实与论点。

## 硬性规则

1. **只翻译散文。** 以下内容一律逐字保留英文原样，不得改写、不得翻译、不得重排：
   - 反引号包裹的行内代码：命令、参数（`--json`）、文件路径、JSON 字段、标签、标识符。
   - 围栏代码块（```…```）内的所有内容，包括 ASCII 流程图。
   - 表格里的代码值、命令、字段名、退出码数字、版本号。
   - 产品名与包名：nebis、Claude Code、Codex CLI、Cursor、ZCode、opencode、DeepSeek Harness、
     npm、launchd、cron、Windows、macOS、Node、docker 等。
   - 程序真实输出示例（例如 `WARNING — …`、`DROPPED: …`、`pending (1)` 列表、
     `$ nebis usage skill nope --json` 的返回）：这些是程序输出，保持英文原文。
   - 唯一的例外见第 5 条（命令清单块）。

2. **保持结构完全一致。** 标题层级、标题数量、段落切分、列表层级与顺序、表格行列数、
   粗体/斜体、引用块、空行，都必须与原文一一对应。不要合并或拆分段落，不要新增小标题、
   不要添加译者注。

3. **标题要翻译。** 除产品名外，把标题译成中文；标题里出现的代码/参数保持原样。
   原文唯一的内部锚点链接 `](#windows-written-never-executed)` 保持不变；
   在对应译文章节标题前单独加一行：
   `<a name="windows-written-never-executed"></a>`
   （该行前后各留一个空行，且不译。）

4. **外部链接保持原样。** `[文字](路径)` 只翻译方括号里的文字，圆括号里的路径/URL 一字不改。

5. **命令清单块**（`## Commands` 下那个以 `init`、`hook --tool <id>` 开头的围栏块）：
   命令名与参数列保持原样，只把右侧的英文说明译成中文；不必强求列对齐，用两个以上空格分隔即可。

6. **表格里的散文要译，代码值不译。** 例如 `| `absent` | no hook configured |` 译成
   `| `absent` | 未配置钩子 |`。

7. **术语统一。** 严格使用下面的对照表；表中没有的术语，选一个准确译法并全篇保持一致。
   同一概念不要时而中文时而英文（代码块、专有名词除外）。

8. **数字、单位、版本、时间**保持不变（`2 SE`、`256 KiB`、`T+7`、`2026.12` 等）。

9. **不要出现翻译腔。** 避免"被……所"、"进行……的操作"、"一个……的"堆叠；
   英文长句可拆分，但不得丢失限定条件（only、never、unless、at most 这类词必须译出）。
   原文里很多句子带自嘲或强调（"which is why…"、"the same mistake…"），译出语气，不要抹平。

10. **引号与标点**用中文全角标点；代码前后保留原空格；中英文之间不强行加空格（遵循原文排版即可）。

## 术语对照表

| 英文 | 中文 |
|---|---|
| kernel | 内核 |
| store / project store / user store | 存储库 / 项目存储库 / 用户存储库 |
| proposal | 提案 |
| pending / merged / rejected / rolled back | 待处理 / 已合并 / 已拒绝 / 已回滚 |
| accept / reject / rollback | 接受 / 拒绝 / 回滚（命令名保持 `accept` 等） |
| reflection / reflect | 反思（命令保持 `nebis reflect`） |
| batch / durable batch | 批次 / 持久批次 |
| replay / replay run | 回放 / 回放运行 |
| gate / replay gate | 闸门 / 回放闸门 |
| skill | 技能 |
| memory / memory claim / claim | 记忆 / 记忆主张 / 主张 |
| adapter | 适配器 |
| hook / hook payload / wiring | 钩子 / 钩子负载 / 接线 |
| scope | 作用域 |
| queue / counter / ledger | 队列 / 计数器 / 账本 |
| evidence / signal / escalation | 证据 / 信号 / 升级 |
| risk / confidence | 风险 / 置信度 |
| tier / capability tier | 层级 / 能力层级 |
| knowledge level | 知识层级 |
| provider / manifest | 提供方 / 清单 |
| dry run | 试运行 |
| retention / prune | 保留 / 清理 |
| daemon | 守护进程 |
| hash fence | 哈希围栏 |
| pin (verb) | 固定 |
| transcript | 转录文本 |
| turn / session | 轮次 / 会话 |
| exit code | 退出码 |
| smoke suite / smoke test | 冒烟测试套件 / 冒烟测试 |
| fail open | 失败时放行 |
| byte-for-byte | 逐字节 |
| provenance | 来源证明 |
| deprecated / revoked | 弃用 / 撤销 |
| shadowed / shadows | 被遮蔽 / 遮蔽 |
| defect | 缺陷 |
| stale | 陈旧 |
| forced merge | 强制合并 |
| usage | 使用记录 |
| analytic | 分析（`nebis analytics` 保持命令名） |

## 质量自检（写文件前逐条过一遍）

- [ ] 该范围内的每一个段落、列表项、表格行都有对应译文，没有遗漏，也没有新加内容。
- [ ] 每个围栏代码块、每个行内代码都还在，且内容与英文完全一致（命令清单块除外）。
- [ ] 标题数量与层级和原文一致；内部锚点行已加在该标题前。
- [ ] 术语符合对照表；同一术语全篇一致。
- [ ] 中文读起来自然，没有漏译 only/never/unless/at most 这类限定词。
- [ ] 文件以换行符结尾。

## 输出

把译文写入任务指定的文件（例如 `.translate/part-3.md`），内容只包含该行段的译文，
不要附加任何解释、标题包装或代码围栏。回复只需要一行：`part=N lines=<译文的行数>`。
