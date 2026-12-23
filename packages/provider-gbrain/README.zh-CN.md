# @nebis/provider-gbrain

[English](README.md) | **简体中文**

nebis 的 gbrain 远端 provider。它把平台的 `gbrain-put-smart` / `gbrain-query-smart`
包装脚本适配为 `remote-provider/v1` stdin/stdout JSON 协议，让 nebis 内核可以发布到
gbrain 团队知识库、从中读取，而不必导入任何 gbrain 代码。

本包**独立于 `@nebis/cli`**：内核没有内置远端后端，也不依赖本包，可以单独安装、
替换或不安装。

## 安装与配置

```bash
npm install -g @nebis/provider-gbrain
export NEBIS_REMOTE_PROVIDER="$(command -v nebis-provider-gbrain)"
nebis remote provider list
nebis remote provider doctor
```

这个可执行文件就是全部入口：它从 stdin 读一条 JSON 请求、向 stdout 写一条 JSON
响应，正是 `NEBIS_REMOTE_PROVIDER` / `REMOTE_PROVIDER` 期望的形式。若
`nebis-provider-gbrain` 在 `PATH` 上，`NEBIS_REMOTE_PROVIDER=nebis-provider-gbrain`
同样可用。配置写法是在 `~/.nebis/config.json` 或 `<repo>/.nebis/config.json` 中
设置 `"REMOTE_PROVIDER": "nebis-provider-gbrain"`。

`remote-provider/v1` 只有一个外部 provider 槽位，所以内核以 id `custom` 列出它：

```bash
nebis remote provider doctor custom
nebis remote pull "keyword"
nebis remote publish <proposal-id> --write
```

## 机器上需要什么

provider 是唯一知道 gbrain 文件和包装脚本的部分；内核只跟它说 JSON。它会调用：

| 组件 | 位置 |
|---|---|
| put 包装脚本 | `~/.local/bin/gbrain-put-smart.sh`、`NEBIS_GBRAIN_PUT`，或 `PATH` 上的 `gbrain-put-smart` |
| query 包装脚本 | `~/.local/bin/gbrain-query-smart.sh`、`NEBIS_GBRAIN_QUERY`，或 `PATH` 上的 `gbrain-query-smart` |
| 团队路由 | `~/.gbrain/team-routing.yaml` |
| 绑定用户的 token 缓存 | `~/.gbrain/oauth-token-cache.json` |
| 个人侧 CLI | `PATH` 上的 `gbrain`，或 `GBRAIN_BIN` |

它不安装包装脚本、不注册成员、不执行登录流程——这些属于平台自己的安装器
（`setup-team-gbrain`）与 `gbrain-oauth-helper.py ensure-login`；
`nebis remote provider doctor` 只报告发现的问题和修复方式。provider 自身不打开
socket，只有平台包装脚本会访问团队服务。

## 协议动作

`bin/nebis-provider-gbrain.mjs` 实现了全部 `remote-provider/v1` 动作：

| 动作 | 行为 |
|---|---|
| `detect` | 两个包装脚本、路由和凭据是否齐全 |
| `doctor` | 只读检查与修复建议；`probe: false` 跳过团队查询 |
| `query` | 通过 `gbrain-query-smart` 做团队检索；返回 `ok`/`teamSeen`/`hits` |
| `listPages` | 通过 `gbrain-query-smart --list` 列出最近页面（无正文） |
| `verify` | 按提案 id + 正文哈希回读：`verified` / `conflict` / `missing` / `unchecked` / `unreachable` |
| `publish` | 用 stdin 里的正文运行一次 `gbrain-put-smart --slug <slug> --type <type>` |
| `withdraw` | 报告包装脚本没有删除通道（由人移除页面） |

当包装脚本打印 `revision_required` 拒绝时，publish 结果会带上
`terminalRefusal: "revision_required"` 与面向人的 `reason`。内核据此把任务停为
`needs-review` 而不是重试，自己不再解析 gbrain 的 stderr。verify 在团队查询未被路由
时会报告 `consulted: false`。

`publish` 会固定 `GBS_POLICY=mandatory_dual`（除非调用方已设置），但仍不把零退出码
当作成功证据：内核始终回读页面来确认。
`listPages` 不带正文，所以最近页列表永远不会被报成 `verified`：它只能提示重试或人工
复核，不能证明页面上有本提案的标记与哈希。

## 从内置适配器迁移（0.7.x）

0.7.x 之前 gbrain 适配器位于 `@nebis/cli` 内部（`packages/cli/src/gbrain.mjs`），
并在未配置 provider 时作为默认后端。该文件已删除，内核不再提及 gbrain：

- **没有默认后端。** `NEBIS_REMOTE_PROVIDER` 与 `REMOTE_PROVIDER` 都未设置时
  `resolveRemoteProvider()` 返回 `null`；`nebis pull`、`nebis publish all --write`、`nebis publish <id> --write`、
  `nebis remote provider doctor` 会以“未配置远端 provider”停止。`nebis publish plan`
  / `nebis publish status` 仍是本地命令，`provider` 为 `null`。
- **安装本包并让内核指向它**：
  `NEBIS_REMOTE_PROVIDER="$(command -v nebis-provider-gbrain)"`（或配置键
  `REMOTE_PROVIDER`）。之后 `nebis remote provider list` 只列出一个 provider
  `custom`。
- **既有任务文件继续可用。** 旧内置适配器写下的任务记录 `provider: "gbrain"`；
  迁移后新任务记录解析出的 provider id（`custom`）。`provider` 只是描述字段，
  任务完整性检查与重试不依赖它；旧的 verified 任务会先经已配置的 provider 重新
  回读才会被信任。
- **随适配器一起迁移的行为：** doctor 检查项（`put-wrapper`、`query-wrapper`、
  `routing-file`、`oauth-token`、`personal-cli`、`team-query`）、
  `revision_required` → `needs-review` 及 `gbrain delete <slug>` 提示、回读验证状态、
  以及 `NEBIS_GBRAIN_PUT` / `NEBIS_GBRAIN_QUERY` / `GBRAIN_BIN` 覆盖。
- **仍提到 gbrain 的文档**是迁移说明或平台的实测记录（例如
  `docs/archive/team-knowledge-publish.md`）。

## 测试

本包测试覆盖适配器契约（包装脚本 stdout 解析、路由/token 缓存、doctor、终态拒绝）
与协议可执行文件：

```bash
node --test packages/provider-gbrain/test/adapter.mjs packages/provider-gbrain/test/protocol.mjs
```

它们也会随仓库的 `npm test` 运行。`test/support/team-stub.mjs` 是用于真实包装脚本
契约演练的手工桩服务（模拟 gbrain 团队服务的 wire 形状，不参与 `npm test`）。

MIT。见[主 README](../../README.zh-CN.md)。
