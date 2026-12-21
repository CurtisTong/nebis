# @nebis/cli

[English](README.md) | **简体中文**

`@nebis/cli` 是 nebis 的本地命令行内核，负责采集会话信号、校验提案和生成报告；不调用模型、不发起网络连接，也不保存凭据。

需要 **Node.js 20+**。全局安装并在临时目录体验闭环：

```bash
npm i -g @nebis/cli
nebis --version
nebis demo --locale zh
```

| 目标 | 从这里开始 |
|---|---|
| 接入或卸载宿主 | [核心工作流](#核心工作流) · [按宿主安装](../../README.zh-CN.md#安装) |
| 每日验收与反馈 | `nebis today`、`nebis feedback --pending` |
| 排查失败与召回 | `nebis gaps`、`nebis recall`、`nebis health` |
| 查看完整命令与参数 | [命令列表](#命令列表) · `nebis --help` |
| 架构、信任边界与配置项 | [主 README](../../README.zh-CN.md) |

## 为什么内核保持惰性

反思需要模型，但把模型放进内核会带来隐性花费与自评风险。内核只做采集、把关与文件落盘；具体的复盘推理交给新会话中的 `nebis` 技能。

## 它拒绝做的事

- 接受缺少 `evidence[]` 的提案，或在缺少匹配 `replay.runId` 与 `candidateHash === sha256(patch.after)` 时合入技能改动。
- 为非零退出的 `number` 回放计分（`command-failed`），或采信提案自填的 σ 而不看实测方差。
- 篡改风控规则（`rule-tampering`）、写入 `--scope team`，或覆盖 `baseHash` 已变更的技能与记忆（`--force` 也不行）。
- 发布未合入提案、私有项目、带本机路径的正文，或缺少来源项目的个人记忆主张。
- 安装 `PATH` 中不存在的钩子命令、导出时覆盖真实技能目录，或把损坏文件当作空库处理。

## 核心工作流

- **宿主接入与卸载**：用 `nebis setup --tool zcode`（或 `claude-code` / `codex`）预览，加 `--write` 应用，完成一次会话后用 `nebis doctor --json` 与 `nebis status` 验证；卸载先预览 `nebis setup --tool zcode --uninstall`。
- **每日验收与用量导入**：运行 `nebis today` 或 `nebis feedback --pending` 复制预览命令，核对后再加 `--write`；缺少 ZCode 用量时先用 `nebis sync --tool zcode --db <file>` 预览，再加 `--write` 导入。
- **召回、差距与冲突排查**：用 `nebis recall "关键词"` 检索，用 `nebis recall --preview --task-type bugfix -- "关键词"` 预览自动召回，用 `nebis gaps --days 30` 找高频信号，用 `nebis conflicts` / `nebis improve` 查规则冲突与改进草稿，并用 `nebis knowledge inspect` / `nebis knowledge govern` 治理版本。
- **实验、费用与配对评测**：用 `nebis experiment plan|start|report` 做 14–30 天召回实验，用 `nebis cost` / `nebis roi` / `nebis daily` / `nebis weekly` 看成本，用 `nebis preflight`、`nebis impact`、`nebis lessons`、`nebis ranking` 与 `nebis pilot` 做对照评测。

## 命令列表

配置优先级：`builtin/defaults.json` < `~/.nebis/config.json` < `<repo>/.nebis/config.json`。完整参数见 `nebis --help`。

> `eval` 分组在 0.7.x 已冻结。顶层旧命令名仍 100% 兼容可用，但非 `--json` 调用会向 stderr 输出一行弃用提示并指向 `nebis eval <cmd>`；新用法请走分组形式。`reflection-usage` 同样冻结，计划迁入 `@nebis/dsh`。

```text
init / setup / demo / status / doctor / adapters / export   初始化、宿主接入、诊断与导出
hook / record / reflect / propose / proposal                采集、复盘、提交与审阅提案
today / feedback / tasks / sync / experiment                每日验收、任务边界与实验
recall / gaps / health / effects / conflicts / improve      召回、健康度、冲突与草稿
lessons / preflight / ranking / impact / pilot / compare    配对评测与权重预览
cost / roi / daily / weekly / insights / knowledge          成本、报告与知识治理
ui                                                          汇总或导出离线 AI 资产库页面
add <text…>                                                 一步记录、采纳并导出规则或技能（--skill、--draft、--no-export）
import [--file <path>]                                      导入 JSON/文本或对话片段（--draft、--write）
mcp [--list|--examples]                                     启动 stdio MCP 服务（recall、capture、list_assets）
asset / eval / remote / ops                                 分组命名空间（资产、评测[已冻结]、远端、运维）
corrections / recurrence / outcomes / patterns / stale      重复纠正、趋势与过期检查
replay / skills / versions / usage / promote / gc / audit   回放、技能版本、清理与审计
analytics / report / trace / explain / schedule             汇总、漏斗、追踪与计划模板
provider / publish / pull                                   托管团队库检查、发布与回读
```

完整英文命令对照表见 [packages/cli/README.md](README.md#commands)，均含 `versions <skill> --show <hash>` 等全量子命令。

退出码：`0` 成功、`1` 运行失败、`2` 参数错误、`3` 规则拒绝、`4` 重复或已终结提案、`5` 部分目标失败。

## 漏斗报告、`--force` 与团队发布

- **漏斗与追踪**：`nebis analytics` 统计窗口产量（`--days 1..3650`），`nebis report` 展示四段漏斗（`--write` 生成独立 HTML 到 `reports/`），`nebis trace <ref>` 端到端追踪提案、技能或会话；`--locale en|zh` 可切换提示语言而不改变拒绝码。
- **`--force` 边界**：仅越过风险分级与回放闸门（记为 `forced: true`），**绝不**越过 `baseHash` 栅栏、受保护路径的 `rule-tampering`、超 256 KiB / 坏 frontmatter 拒绝或 `second-control-layer` 检查。
- **团队库（`pull` 与 `publish all`）**：`nebis pull` 只读检索团队库片段，不写入本地 `.nebis/`；`nebis publish all --write` 加锁发布未验证条目且不覆盖冲突（`0` 已验证、`1` 可重试、`3` 需人工处理）。
- **远端 provider**：内核没有内置后端。设置 `NEBIS_REMOTE_PROVIDER`（环境变量）或 `REMOTE_PROVIDER`（配置）指向实现 `remote-provider/v1` stdin/stdout JSON 协议的可执行文件（[协议](../../packages/skill/skills/nebis/references/team-provider.md)）。未配置时，`pull`、`publish all --write`、`publish <id> --write`、`remote provider doctor` 与 `remote provider list` 会提示“未配置远端 provider”；`publish plan` / `publish status` 仍是本地命令，`provider` 为 `null`。原内置 gbrain 适配器已迁出为独立包 [@nebis/provider-gbrain](../../packages/provider-gbrain/README.zh-CN.md)，配置方式与其他 provider 相同。
- **适配器发现**：`adapters.mjs` 与发现的 `nebis-adapter.json` 清单是宿主能力、受保护路径、`exportTargets` 与 `translator` 的唯一注册表（`exportTargets` 只接受项目根目录 / home 之下的相对路径段，`..` 与绝对路径目标会被忽略；`translator` 取 `claude`、`zcode` 或 `generic`，缺失/未知按 `generic`）。`NEBIS_ADAPTER_PATHS` 接收宿主声明的路径分隔符分隔的 `node_modules` 根目录（DSH 插件传入 profile 的 `node_modules`）；`NEBIS_ADAPTERS` 是优先级更高的显式覆盖。
- **记录读取（`usage`）**：`nebis usage skill <names…> --any-scope` 按实际所在作用域记录读取；适配器传 `--tool` 与 `--source plugin`（`native-hook` 仅限 `nebis hook` 使用）。

MIT。见 [主 README](../../README.zh-CN.md)。
