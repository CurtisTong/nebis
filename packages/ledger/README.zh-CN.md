# @nebis/ledger

[English](README.md) | **简体中文**（若与英文版冲突，以英文版为准）

nebis 的离线团队分析合并器与静态 HTML 渲染器：收集多台机器的 `nebis analytics --json` 报告，依据 `packages/cli/builtin/analytics.schema.json` 中的 `x-nebis-aggregate` 规则生成团队汇总账本。

## 快速开始

```bash
nebis analytics --json > machine-a.json
nebis-ledger merge --from ./reports --out ledger.json
nebis-ledger evidence --from ./reports
nebis-ledger render --from ./reports --out team.html    # 或 --in ledger.json
```

`render` 生成单文件自包含 HTML（无外部脚本、网络请求或样式表），保留数据来源字段名，并在存在被拒报告时标注「下界（lower bound）」。

## 命令与参数

| 命令 | 退出码 | 用途 |
|---|---|---|
| `merge` | `0` 成功 · `1` `--strict` 下存在拒绝 · `2` 参数错误 | 合并报告到 stdout 或 `--out` |
| `check` | `0` 全部有效 · `1` 存在拒绝 · `2` 参数错误 | 仅校验，不合并 |
| `evidence` | 同 `merge` | 仅输出 7 项汇总证据块 |
| `rules` | `0` | 打印与 schema 双向校验的派生/比率规则 |

常用参数：`--days` / `--scope` 在混合文件堆中筛选目标窗口与作用域；`--map <file>` 将 `project.id` 映射到统一团队项目键；`--strict` 在任一报告被拒时令 `merge` 返回失败。

## 聚合保证

- **离线且由 schema 驱动**：无网络、无守护进程、不调用模型；聚合规则直接读取 `analytics.schema.json`，并与 `src/rules.mjs` 双向断言覆盖一致。
- **规避四类统计陷阱**：比率先累加分子分母再相除（不平均比率）；技能数取名字并集；衰减分桶按统一时钟用合并后的 `lastRead` 重算；拒绝混用不同窗口或混合 `project` 与 `user` 作用域。
- **`skills.neverRead` 修正**：按 `names − readNames` 计算并在 `deviations[]` 中公开记录，避免在一台机器已读的技能仍出现在全局未读中。
- **拒绝即显式标注与去重**：格式错误或校验失败的文件记入 `refusals[]` 并将结果标为下界；建议为每台机器设置唯一 `NEBIS_MACHINE_LABEL`，重复收集时按标签与 store 保留最新快照。

## 测试与边界

```bash
node packages/ledger/test/merge.mjs
node packages/ledger/test/cli.mjs
```

每次仅合并单一作用域与单一窗口；格式本身刻意不携带业务指标（`not-carried`）。

MIT。见 [主 README](../../README.zh-CN.md)。
