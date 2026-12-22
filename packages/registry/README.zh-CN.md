# @nebis/registry

[English](README.md) | **简体中文**（如有出入以英文版为准）

nebis 只读**团队知识层**的参考实现：跨多个项目 `.nebis/` 存储收集技能，按规则产出标准的 `nebis-team.json` + `skills/<name>/SKILL.md` 目录，与 CLI 内核完全解耦。

## 快速开始

```bash
npx @nebis/registry plan    --from ./api,./web --out ../team-knowledge --id platform --name Platform
npx @nebis/registry publish --from ./api,./web --out ../team-knowledge --id platform --name Platform --write
```

在本地启用该团队目录：

```bash
export NEBIS_TEAM_DIR=../team-knowledge
nebis skills   # 读取优先级：项目 > 团队 > 个人 > 内置
```

## 发布判定规则

| 情形 | 处理方式 |
|---|---|
| 2 个以上 store 拥有逐字节一致的技能正文 | 发布，并记录来源 store |
| 仅 1 个 store 拥有 | 跳过（`seen-in-1-store(s), needs 2`），除非传 `--allow` |
| 多个 store 正文不一致 | 报告冲突及双方哈希，退出码 `5`（绝不自动二选一） |
| store 中有不可读或不可用的条目 | `publish` 拒绝应用计划并退出 `5`，已发布目录保持不变（`plan` 会报告问题） |
| 已被人工撤销或所有 store 均已移除 | 保持 `revoked` 状态或从发布目录移除 |
| 2 个以上 store 出现相同记忆主张 | 仅报告为晋升候选，不直接作为团队技能发布 |

## 命令与参数

- `plan` / `publish [--write]`：预览或写入团队目录（最后写清单以保证原子性；内容未变时不产生 diff；保留 `deprecated`/`revoked` 治理状态）。
- `status`：查看当前已发布的团队技能。
- `verify [--expect <digest>]`：校验磁盘正文与清单摘要，发现篡改或不一致退出 `3`。
- `receipt --consumer <alias>` / `feedback --from <files>`：签发消费端校验收据并汇总各端版本更新情况。

常用参数：`--from <paths>`、`--out <dir>`、`--id` / `--name`、`--min-stores <n>`（默认 `2`）、`--allow` / `--deny`、`--review <file>`（启用离线审批文件校验 `manifest.digest`）、`--version-string <v>`、`--write`、`--json`。

MIT。见 [主 README](../../README.zh-CN.md)。
