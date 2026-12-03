## 包

各个插件分别发布，因此某个滞后的插件不会拖住内核的发布。

| 包 | 说明 |
|---|---|
| `nebis` | 元包，使 `npx nebis` 能够解析；并固定一个兼容的内核版本 |
| `@nebis/cli` | 内核，18 条命令，零依赖 |
| `@nebis/skill` | `nebis` 技能，通过 Agent Skills 生态分发 |
| `@nebis/dsh` | DeepSeek Harness 的 Cordis 插件 |
| `@nebis/opencode` | opencode 插件 |

五个包在 1.0 之前共用一个版本。插件独立安装，且从不导入内核；它们只会启动 `nebis` 命令。

## 安装

```bash
# project scope: state travels with the repo and is shared with the team
npx nebis init

# user scope: state follows you across repos
npx nebis init --scope user

# plugins, for tools with no hooks surface
npm i -D @nebis/dsh @nebis/opencode
```

接下来接线钩子。先做一次试运行：

```bash
npx nebis adapters --apply           # show what would change
npx nebis adapters --apply --write   # write it, leaving a .bak beside each file
npx nebis adapters --uninstall       # take it back out
```

钩子会在你的 shell 之外自行运行 `nebis hook …`，因此它写入的命令必须能在那个环境里被解析。用 `npx` 时则不行：`npx` 只把它所启动的那一个进程要用的二进制放进 PATH，所以 `adapters --apply` 会以 `` `nebis` is not on PATH, so this hook would never fire `` 拒绝（退出码 5，且不写入任何内容）。有两条路可走：

```bash
npm i -g @nebis/cli                  # then the default `nebis hook …` resolves
# or keep npx and pin the command:
npx nebis adapters --apply --write --command "npx -y @nebis/cli hook --tool claude-code"
```

`--command` 会被逐字采用，因此含空格的路径需要加引号（接线在构建默认值时会替你处理这一点）。这种拒绝是有意为之：无法启动的钩子比没有钩子更糟，因为下游的一切都会报告这个仓库处于空闲状态。

`--apply` 默认写入**用户**作用域。钩子是个人的工具偏好，若默认落到项目作用域，就会改动一份要被提交、供团队其他人使用的配置。要给仓库接线，请传 `--scope project`。

当 `nebis` 不在 `PATH` 上时，接线会**拒绝**执行：命令找不到的钩子永远不会触发，而安装这样一个钩子，恰恰会制造出本工具专门要捕获的那种静默失败。请全局安装它，或用 `--command` 传入显式路径。

```bash
npx nebis adapters   # capability tier and package version per adapter
npx nebis doctor     # what is actually wired on this machine
```

`--apply` 是增量且幂等的：已有的 nebis 条目保持不动，同一文件中无关的键会被保留，而无效 JSON 的配置会被拒绝，而不是被重写。

## Doctor 状态

`doctor` 会把看起来相似的状态区分开：

| 状态 | 含义 |
|---|---|
| `absent` | 未配置钩子 |
| `present-but-unconfigured` | 工具已安装，但钩子未配置 |
| `plugin-not-installed` | 适配器包本可以安装，却未安装 |
| `plugin-installed-unconfigured` | 适配器已存在，插件未注册 |
| `configured-never-triggered` | 钩子已声明，但产生的记录数为零，这属于缺陷 |

Codex 钩子在通过 `/hooks` 获得信任之前一直保持沉默；Cursor 钩子则失败时放行。两者看起来都已安装却什么都不做，这正是最后一种状态被报告为缺陷、而非成功的原因。

## 能力层级

这六个工具做不到同样的事，层级正说明了这一点。

| 工具 | 层级 | 原因 |
|---|---|---|
| Claude Code | **T0** | 完整的钩子；`Stop` 退出码 2 可以继续 |
| Codex CLI | **T0** | 完整的钩子；`decision:"block"` 可以继续 |
| Cursor | **T0** | 完整的钩子；`followup_message`（循环上限 5）。配置 schema 未经核实：当时没有可用来比对的 Cursor 安装 |
| ZCode | **T0\*** | 没有 `SessionEnd`，仅按轮次 |
| opencode | **T1** | 没有轮次结束钩子；插件挂在 `session.idle` 上 |
| DeepSeek Harness | **T1** | 没有钩子文件；Cordis 插件挂在 `session/event`（`turn/end`）上 |

`@nebis/dsh` 与 `@nebis/opencode` 弥合了这一差距，但层级标准依然严格：插件可能丢失事件；钩子则不可能丢失。

### 实际验证了什么

层级只说明工具*能*做什么，并不说明本内核是否见过它真的做到。四个相互独立的级别，每一级都蕴含前一级；一个点表示“未验证”——绝不是“已损坏”：

| 工具 | schema | 运行时 | 事件 | 端到端 | 检查于 |
|---|:--:|:--:|:--:|:--:|---|
| Claude Code | ✓ | ✓ | ✓ | ✓ | 2.1.332——真实的 `claude -p` SessionEnd，原生转录文本 |
| Codex CLI | ✓ | ✓ | ✓ | · | 0.172.0——`hooks/list` 能解析该条目与 rollout 结构；此处从未执行过一次*受信任*的运行 |
| Cursor | · | · | · | · | 无——当时没有可用的安装；schema 依照厂商文档 |
| ZCode | ✓ | ✓ | · | · | 0.18.0——记录到了真实的 `Stop` 负载；其转录文本只携带最后一条助手消息，因此任何工具结果都无法抵达内核 |
| opencode | ✓ | ✓ | ✓ | ✓ | 1.19.6——`session.messages` 结构、`metadata.exit`，一次真实运行记录了 S1/S2 |
| DeepSeek Harness | ✓ | ✓ | ✓ | ✓ | 0.2.2-rc.5——插件在 `session/event` 上记录了一次真实轮次 |

- **schema**：该工具解析了本内核写入的配置。
- **运行时**：该工具真的运行了接线的钩子，或加载了插件。
- **事件**：负载/转录文本携带了内核读取的字段，且取值正确。
- **端到端**：一次真实宿主会话产生的记录抵达了存储库的反思窗口。

`nebis adapters` 会按适配器打印这四个级别，`doctor` 则在自己的表格中重复它们，并为任何*在用*但未完全验证的适配器点明缺口——Cursor 缺失属于可用性问题，而不是对循环发出的警告。什么都不声明的第三方适配器会显示为 `····`，因为仅有层级只是一个内核尚未核实的承诺。
