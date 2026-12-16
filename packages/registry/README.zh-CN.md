# @nebis/registry

[English](README.md) | **简体中文**

本文件是 [README.md](README.md) 的简体中文译本；如中英文有出入，以英文版为准。

nebis 预留的**团队知识层**的参考实现。

内核自己拥有两级知识——项目级（`.nebis/`）与个人级（`~/.nebis/`）——并读取第三级：一个团队目录，但不拥有它。本包负责产出那个目录：跨多个项目 store 收集技能，判断哪些真的值得团队发布，并写出内核已能读取的 `nebis-team.json` + `skills/<name>/SKILL.md` 结构。

```bash
npx @nebis/registry plan    --from ./api,./web --out ../team-knowledge --id platform --name Platform
npx @nebis/registry publish --from ./api,./web --out ../team-knowledge --id platform --name Platform --write
```

然后让某台机器指向它：

```bash
export NEBIS_TEAM_DIR=../team-knowledge
nebis skills   # 项目 > 团队 > 个人 > 内置，被遮蔽的副本会标注
```

## 为什么独立成包

内核是刻意保持惰性的：不联网、无守护进程、不调用模型、只用纯文件。注册表恰恰相反——它按计划运行、读别人的目录、写到谁的 kernel 都不拥有的地方。把它放在内核之外，内核那句承诺（"它做的一切都是你本可以手动完成的文件操作"）才继续成立。

它也不从内核导入任何东西。它读的是**有文档的 store 格式**，所以对任何版本内核写出的 store 都能工作——而"逐台机器升级"的团队手上正是这种 store。

## 它如何判断

| 情形 | 行为 |
|---|---|
| 同一份技能 body 出现在 2 个以上 store | 发布，并记录是哪些 store 各自得出了它 |
| 只有 1 个 store 有 | 跳过（`seen-in-1-store(s), needs 2`）——除非 `--allow` |
| 两个 store 的 body 不同 | 报告**冲突**并给出两边的哈希，退出码 `5`；绝不替人挑 |
| 被人工撤销的技能 | 保持撤销。重新发布不会让它复活 |
| 没有任何 store 再有的技能 | 从发布目录中移除 |
| 出现在 2 个以上 store 的记忆主张 | 报告为晋升候选；从不发布 |

`2+` 这条规则与内核在晋升时用的相同：只有当不止一个项目独立得出了同一条规则时，它才值得被放宽。对技能而言门槛更高——body 必须**逐字节相同**——因为团队技能是所有人都要加载的，而两个项目副本之间细微的差别，正是"共享规则"变成"没人能推理的规则"的方式。

记忆主张只报告、不发布是有意的：一条主张带着它来自的项目，而团队若想把它变成规则，就应当以技能的形式发布——那里有 body、有描述、有层级。

## 命令

```
plan      展示会发布什么、跳过了什么以及原因、以及任何冲突
publish   写入目录（除非 --write，否则是试运行）
status    展示目录当前发布了什么
verify    校验分发目录并显示弃用和撤销通知
receipt   核验成功后向标准输出打印一份 JSON 收据
feedback  将本地收据与已核验的当前版本比较
```

| 参数 | 含义 |
|---|---|
| `--from <paths>` | 只能传一次。逗号分隔的 store 根目录或包含 `.nebis` 的仓库。`feedback` 接受收据文件列表 |
| `--review <file>` | `plan`、`publish` 要求指定文件批准本次发布摘要 |
| `--expect <digest>` | `verify`、`receipt`、`feedback` 额外核对可信渠道提供的完整 SHA-256 |
| `--consumer <alias>` | `receipt` 使用的消费方代号，最多 64 位，以字母或数字开头，可包含 `.`、`_` 和 `-` |
| `--out <dir>` | 要写入的团队目录 |
| `--id` / `--name` | 新目录的身份（之后会从清单中读取） |
| `--version-string <v>` | 指定版本号；默认由已发布的 body 推导 |
| `--min-stores <n>` | 需要多少个 store 携带同一 body（默认 2） |
| `--allow` / `--deny` | 允许单 store 发布 / 永不发布 |
| `--write` | 真正写入 |
| `--json` | 机器可读输出 |

## 它保证什么

- **清单最后写入。** 发布过程中查看目录的读者，绝不会看到清单里点名了一个 body 尚未落盘的技能。这是该格式对所有提供方提出的唯一顺序要求。
- **没有变化的发布会什么都不写。** 版本号与 `publishedAt` 只在内容变化时移动，所以按计划运行会让 git 保持干净，而不是每小时产生一次 diff。
- **治理决定会延续。** `deprecated` 与 `revoked` 是人的决定，会被带到下一次；被撤销的技能不会因为它仍存在于某些 store 中就被重新发布。
- **坏输入会被点名，而不是被跳过。** 内核会拒绝的 body（frontmatter 名字不符、超大、残留合并冲突）会进入 `problems` 并被挡在目录之外；不是 store 的根目录是拒绝，而不是忽略。

## 可选的离线审批与核验

默认沿用前面的发布流程。要启用审批，先运行 `plan --json`，检查拟发布的正文、来源、治理状态和删除项。审批人从 `manifest.digest` 复制完整的 64 位小写十六进制摘要，在分发目录之外保存 `review.json`，填写实际决定。`decision` 可取 `approved` 或 `rejected`，`reviewer` 必填，`reason` 可选。

```json
{
  "schema": 1,
  "digest": "替换成所审计划的 manifest.digest",
  "decision": "approved",
  "reviewer": "ops",
  "reason": "已核对来源和正文"
}
```

```bash
nebis-registry publish --from ./api,./web --out ../team-knowledge --id platform --name Platform --review review.json --write
nebis-registry verify --out ../team-knowledge --expect "$APPROVED_DIGEST" --json
```

`--review` 每次显式启用。团队可在 CI 中固定这个参数，并用仓库权限保护审批文件。审批记录缺失、无效、被拒或过期时，命令退出 `3`，不会改动目录。审批模式下发生冲突时整次发布停止，退出 `5`。`--allow` 不会绕过审批。审批人代号由文件提供，本工具不认证身份或验证签名。

`version` 仍是展示标签。schema 1 清单新增每个在发技能的 `sha256` 和整次发布的 `digest`，后者覆盖正文摘要、团队标识、版本、治理状态与来源证据（含路径），排除 `publishedAt`。旧清单可继续消费，重新发布一次即可加入摘要。`verify` 逐个核对磁盘正文和技能集合。核验失败退出 `3`。单独校验可发现目录内部不一致，若要防止清单与正文被一同替换，请将独立保存的审批摘要传入 `--expect`。

## 消费反馈和失效通知

```bash
nebis-registry receipt --out ../team-knowledge --consumer web --expect "$APPROVED_DIGEST" --json > web.json
nebis-registry feedback --out ../team-knowledge --from web.json,api.json --json
```

各消费方核验后自行保存和传递收据。收据包含代号、团队 ID、版本、元数据摘要和技能摘要，不复制正文或来源路径。`feedback` 比较每个代号的一份收据，按发布摘要统计 `current` 与 `outdated`。重复收据只计一次，同一代号的不同版本、其他团队或损坏的收据会被拒绝。收据只表明消费方报告核验过该版本，无法证明技能已加载或产生效果。

`verify` 和 `feedback` 的 `notices` 列出当前 `deprecated`、`revoked` 及其原因。`feedback` 的 `consumers[].notices` 还列出旧副本已移除（`removed`）或正文已变化（`changed`）的技能。通知在运行命令时生成。注册表不联网、不推送、不调用模型，也不扫描用户使用日志。
