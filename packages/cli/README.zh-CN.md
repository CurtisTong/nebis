# @nebis/cli

[English](README.md) | **简体中文**

nebis 内核。它搬运文件并执行规则；不发起模型调用，不打开套接字，也不持有凭据。

```bash
npm i -g @nebis/cli
nebis init
nebis doctor
```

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

## 命令

```
init                    为某个作用域创建存储库
hook --tool <id>        翻译原生工具钩子负载并将其入队
record                  从 stdin 读取规范化记录，入队，判定是否触发
reflect                 显示持久反思批次（到期则创建一个）
reflect --done          在提案写完后关闭批次
reflect --cancel        丢弃已打开的批次
status                  已解析的作用域、配置、计数器、反思批次
doctor                  各适配器的激活状态与缺陷
adapters --apply        规划钩子/插件接线（试运行）；加 --write 才会应用
adapters --uninstall    再次移除钩子条目
export                  规划技能/记忆导出（试运行）
export --write          为存储库技能建立符号链接，并生成 nebis-memory
export --uninstall      再次移除已导出的符号链接
replay                  列出回放任务与已记录的运行
replay run <task>       执行基线/候选并记录一次运行
replay show <run>       显示某次已记录的运行
replay --examples       打印内置示例任务卡（只打印，不写入）
promote --projects <a,b>  提升在 >=2 个项目存储库中出现过的主张
gc                      规划历史保留（试运行）；加 --write 执行清理
usage [kind] <name>     记录某个技能/记忆/提案被读取过
audit                   报告超过 T+7 窗口仍无使用记录的已合并条目
audit --rollback        显式回滚陈旧的已合并条目
analytics               这个循环产出了什么：记录、批次、提案、技能读取、回放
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
publish status [--verify] 本地发布任务；--verify 重新读取团队库
publish retry [--all]   只重试被判定为暂时性失败的任务
publish withdraw <id>   标记远端页面待移除；平台没有删除通道
```

配置按 `builtin/defaults.json` < `~/.nebis/config.json` <
`<repo>/.nebis/config.json` 的顺序解析；`N_TASKS`、`MIN_CONFIDENCE`、`SIGMA_MULTIPLIER`、
`MAX_PROPOSALS_PER_BATCH`、`MAX_SKILLS` 与 `AUTO_MERGE_MEMORY_ADD`（默认 false）
都会被强制执行。`schedule --emit` 只打印一个 unit，从不安装它。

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

MIT。见[主 README](https://github.com/CurtisTong/nebis#readme)。
