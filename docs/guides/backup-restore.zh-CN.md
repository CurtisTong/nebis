# nebis 存储备份、恢复与误操作保护规程

| 字段 | 内容 |
| --- | --- |
| **适用版本** | CLI 0.6.x（离线内核，零网络、零模型调用、无常驻进程） |
| **适用存储** | 项目级 `.nebis/` 与用户级 `~/.nebis/` |
| **相关入口** | `nebis ops backup`、`nebis ops restore`、`doctor`、`gc`、[首次使用闭环指南](./first-value.zh-CN.md)、[错误恢复手册](./recovery.zh-CN.md) |

> **原则**：备份与恢复都先预览、再加 `--write` 确认；不覆盖既有备份；不备份锁文件和临时文件；恢复只写入备份清单中的文件，不删除备份之外的新文件，避免静默覆盖更新数据。

## 1. 备份什么、不备份什么

`nebis ops backup` 把存储根目录镜像到 `<backup-dir>/store/`，并写入带 SHA-256 清单的 `<backup-dir>/manifest.json`。备份包含：

- 记忆 `memory.jsonl`；
- 提案 `proposals/{pending,merged,rejected,rolled_back}/`；
- 技能 `skills/` 与历史版本 `versions/`；
- 账本 `ledger.jsonl` 与隔离归档 `.ledger-quarantine/`；
- 配置 `config.json`、`.gitignore`、队列、批次、回放任务/记录、使用记录、发布任务等普通文件。

明确不进入备份的内容：

| 路径/模式 | 原因 | 预览/清单中的标记 |
| --- | --- | --- |
| `.lock`、`.lock.steal`、`.tx/ledger-append.lock` | 运行时互斥锁，恢复旧锁会卡死写入 | `skipped[].reason = "lock"` |
| `publish/locks/` | 发布队列的瞬时锁 | `reason = "lock"` |
| `.tx/active.json` | 正在进行的存储事务日志，应通过 `doctor --recover-tx` 处理 | `reason = "active-transaction"` |
| `*.tmp-*`、`*.tmp` | 原子写入的临时文件（如 `memory.jsonl.tmp-<pid>-...`） | `reason = "temp"` |
| 符号链接/特殊文件 | 不跟随链接到存储外，不复制设备/管道 | `reason = "symlink"` / `"special-file"` |

`manifest.json` 记录 `format: "nebis.backup"`、`schema`、`createdAt`、`scope`、源根目录、排除模式、文件列表（相对路径、大小、SHA-256、权限）与 `skipped[]`。备份不能写到存储根目录内部；目标目录已存在时 `--write` 返回退出码 `3`，不会覆盖已有备份。

## 2. 创建备份

```bash
# 预览：不写任何文件，打印目标目录、文件数、字节数与将被跳过的锁/临时文件
nebis ops backup /path/to/nebis-backups/project-20261227
# 确认预览后落盘
nebis ops backup /path/to/nebis-backups/project-20261227 --write

# 用户作用域（~/.nebis）
nebis ops backup /path/to/nebis-backups/user-20261227 --scope user --write

# 省略路径时默认写到 ~/.nebis-backups/nebis-<scope>-<UTC时间戳>
nebis ops backup --write --json
```

机器可读输出包含 `dryRun`、`scope`、`root`、`backupDir`、`count`、`bytes`、`files[]`、`skipped[]`、`targetExists`、`written`、`manifestFile`。备份写入在存储锁内完成，并先写同目录临时目录再原子改名为目标目录。

建议把备份目录放在存储根目录之外（默认即 `~/.nebis-backups/`），并按日期/标记保留多个快照；备份文件含私有记忆，默认权限为目录 `0700`、文件 `0600`，请按本机权限要求保护备份目录。

## 3. 恢复备份

```bash
# 1) 预览：验证备份完整性并列出 create / update / unchanged / extra，不修改存储
nebis ops restore /path/to/nebis-backups/project-20261227
# 2) 确认预览中的变更后应用
nebis ops restore /path/to/nebis-backups/project-20261227 --write
```

恢复行为与安全边界：

1. **先校验再预览**：读取 `manifest.json`，检查格式/版本、路径安全（拒绝绝对路径、`..`、反斜杠）、重复条目，并逐个核对备份文件大小与 SHA-256；任一校验失败即退出码 `3`，不触碰目标存储。
2. **作用域一致**：默认使用备份清单的 `scope`；显式 `--scope` 与备份不一致时拒绝（退出码 `3`），避免把用户库写入项目库或反过来。
3. **预览不写入**：`changes[]` 中 `create`（目标缺失）、`update`（目标存在但内容不同）、`unchanged`（内容相同）会明确列出；`extra[]` 列出目标中不在备份里的文件。
4. **确认后原子写入**：`--write` 只在存储锁内写入 `create`/`update` 条目，逐个使用临时文件 + 重命名；`unchanged` 不重写。
5. **不静默覆盖更新数据**：`extra[]` 中的新文件**不会被删除或覆盖**，文本与 JSON 都会显示保留列表；`--exact` 会把额外文件移入 `.restore-quarantine/`（`restore --write` 会为既有 Store 补齐 `.gitignore` 中的 `.restore-quarantine/`，默认保留供审计）；恢复前若目标存在未完成事务日志 `.tx/active.json`，`--write` 返回退出码 `3` 并提示先运行 `nebis doctor --recover-tx --write`（避免把恢复操作与半完成事务混写）。
6. **不碰锁与临时文件**：这些路径不在备份清单内，恢复不会创建或删除目标中的 `.lock*`、`publish/locks/` 与 `*.tmp-*`。
7. **不是跨文件事务**：恢复逐文件覆盖，没有跨文件回滚日志；中途失败会非零退出并报告，但可能留下部分恢复的 Store。恢复会把 `ledger.jsonl` 回退到备份时点，输出中的 `ledgerCheckpointNote` 会提示用恢复前保存在 Store 外的 Checkpoint 执行 `nebis ops ledger checkpoint verify` 来检测历史重写/截断。

机器可读输出包含 `dryRun`、`scope`、`root`、`backupDir`、`manifest`、`manifestFile`、`counts: { create, update, unchanged, extra }`、`changes[]`、`extra[]`、`pendingTransaction`、`verified`、`written`、`restored`。

恢复后建议验证：

```bash
nebis doctor --json
nebis status --json
nebis proposal list --json
```

若恢复后 `doctor` 仍报告历史遗留问题（例如目标里多出的损坏提案文件），按[错误恢复手册](./recovery.zh-CN.md)处理；`doctor` 只报告，不会自动删除文件。

## 4. 可重复演练（隔离临时目录）

下面演练在临时 `HOME` 和临时项目中完成，不会读写真实存储。需要 Node.js 20+，并在仓库根目录使用当前源码（或已安装的 `nebis`）：

```bash
(
  set -eu
  BIN="$(pwd)/packages/cli/bin/nebis.mjs"
  scratch="$(mktemp -d)"
  export HOME="$scratch/home" USERPROFILE="$scratch/home"
  mkdir -p "$HOME" "$scratch/project/.git"
  cd "$scratch/project"

  node "$BIN" init --scope project --json >/dev/null
  node "$BIN" add "Always state tax on quotes." --no-export --json >/dev/null
  node "$BIN" add "Draft rule sample." --draft --json >/dev/null
  mkdir -p .nebis/skills/backup-demo
  printf '%s\n' '---' 'name: backup-demo' 'description: backup demo' '---' 'Follow the checklist.' \
    > .nebis/skills/backup-demo/SKILL.md

  # 1. 预览并创建备份
  node "$BIN" ops backup "$scratch/backup-1"
  node "$BIN" ops backup "$scratch/backup-1" --write --json

  # 2. 模拟损坏：截断记忆、破坏配置与账本、删掉待审提案
  printf '%s\n' '{"broken' > .nebis/memory.jsonl
  printf '%s\n' '{"broken' > .nebis/config.json
  printf '%s\n' '{"ts":"cut' > .nebis/ledger.jsonl
  find .nebis/proposals/pending -type f -delete
  printf '%s\n' 'newer data' > .nebis/new-after-backup.txt

  # 3. 预览不修改；确认后恢复，额外新文件保留
  node "$BIN" ops restore "$scratch/backup-1" --json
  node "$BIN" ops restore "$scratch/backup-1" --write --json
  test -f .nebis/new-after-backup.txt

  # 4. 验证
  node "$BIN" doctor --json
  node "$BIN" status --json
  rm -rf "$scratch"
)
```

自动化回归：`node --test packages/cli/test/backup-restore.mjs` 在隔离 `HOME` 中覆盖项目/用户作用域备份、锁/临时文件排除、哈希校验失败、先预览后恢复、待审提案/记忆/技能/账本/配置恢复、额外新文件保留、目标已存在不覆盖与事务日志阻断。

## 5. 既有误操作保护边界核对

| 能力 | 现有保护 | 边界/注意 |
| --- | --- | --- |
| `--write` 预览 | `export`、`adapters --apply`、`gc`、`propose`/`knowledge govern` 等默认 dry-run，`--write` 才落盘；`doctor --repair-ledger` / `--recover-tx` 先预览再 `--write` | 不是所有命令都需要 `--write`（如 `add` 直接记录，`proposal accept` 需人工确认/ID） |
| `.bak` 备份 | `setup` / `adapters` 写宿主配置前在旁生成 `.nebis-<ts>.bak`；卸载只清理自己留下的旧备份 | 仅覆盖宿主配置文件，不备份 `.nebis` 存储内容；恢复备份后应复核宿主配置 |
| 事务恢复 | `proposal accept` 多文件写入使用 `.tx/active.json` 日志；`doctor --recover-tx --write` 对 VALID committed/prepared 日志先前滚/回滚再清理，只有 CORRUPT/INVALID/UNKNOWN 或 `--abandon` 才归档到 `<store>/.tx/quarantine/` 并解除写锁 | 有效事务也可直接重试 `proposal accept`；放弃恢复可能残留半状态，输出会给出 reconciliation |
| 账本修复/隔离 | `doctor --repair-ledger --write` 在账本锁内先归档并 fsync 再截断，保留残行到 `<store>/.ledger-quarantine/`，不可解析字节不丢失；`.ledger-quarantine/repair-pending.json` 让被中断的修复在下次运行补写审计行；`gc` 与 `doctor` 不自动清理隔离目录 | 可解析仅缺换行的尾行只补换行不隔离；哈希链失败没有自动修复，追加会 fail-closed（`ERR_LEDGER_CHAIN`） |
| `gc` 保护 | `gc` 只清理过期队列/版本/回放/批次/报告/usage；不删除有效记忆、技能、未关闭批次与回滚依赖版本 | `gc --write` 前同样要求无未完成事务；历史汇总保留在 `stats/daily.jsonl` |
| 备份/恢复自身 | 默认预览；不覆盖既有备份；不写存储内部；清单 SHA-256 校验；恢复不删除额外文件；待处理事务阻断恢复；不备份锁/临时文件 | 恢复是快照回滚：`update` 会以备份内容覆盖当前同名文件（含 `ledger.jsonl`），执行前必须查看预览；恢复不是跨文件事务；备份目录需在存储外自行保护 |

## 6. 常见问题

- **备份目录能放在 `.nebis/` 里吗？** 不能，命令返回退出码 `3`；否则备份会递归包含自身，恢复时也会互相影响。
- **恢复会删掉备份之后新建的提案/技能吗？** 不会。它们出现在 `extra[]` 并保持原样；需要删除时请人工确认后处理。
- **目标上还有 `.tx/active.json` 怎么办？** 先运行 `nebis doctor --recover-tx --write` 归档事务并解除写锁，再恢复备份。
- **备份校验失败怎么办？** 返回退出码 `3` 且不写目标；换用较早的完整备份，或检查备份存储介质/权限。
