# @nebis/registry

[English](README.md) | **简体中文**（如有出入以英文版为准）

nebis 只读**团队目录层**的参考实现，服务于 Agent Skills 安全供应链场景：跨多个项目 `.nebis/` 存储收集技能、维护版本化撤销（tombstone），并按规则产出标准的 `nebis-team.json` + `skills/<name>/SKILL.md` 目录（支持离线 Ed25519 发布签名与整包摘要），与 CLI 内核完全解耦。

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

## 晋级评估与冲突裁决（SPEC-11）

- `plan --json` / `publish --json` 输出 `promotions[]`：`kind`（`skill` / `memory`）、`stores`、`sources[]`（证据数、T0–T3 档位、衰减状态）、`evidenceCount`、`verificationTier`、`decayStatus`、`readiness`（`ready` / `needs-review` / `blocked`）与 `blockers[]`（`expired-in-source`、`post-read-failing-in-source`、`unresolved-conflict`、`unreadable-source`）。过期副本与读后失败来源会阻断晋级。
- 多仓同名技能正文冲突时输出完整 `sha256:` digest、来源别名 `copies[]` 与行级 `diffs[]`，不传 `--resolution` 仍退出 `5` 且不改动已发布目录。
- `--resolution <file>`（`schema: 1`）支持显式裁决：`pick`（强校验 `winnerStore` + `winnerDigest`，磁盘漂移 fail-closed，退出码 `5`）、`defer`（保留已发布旧版本）、`deprecate`（移除正文并标记 deprecated）；未覆盖冲突继续阻断，非法文件退出 `2`；裁决写入 `manifest.resolutions` 与 JSON 报告。

## 团队侧元数据（SPEC-13）

- `--owner <skill=owner>`（可重复，`plan`/`publish`）：写入 `skills[name].owner`，未指定时沿用旧清单；格式非法或未知技能退出 `2`；进入 release 摘要。
- `status --from <receipts...> --json`：在清单字段基础上为每个技能聚合 `consumers: { total, upToDate, outdated[] }`；未传 `--from` 时不输出 `consumers`。
- `feedback --json` 同时返回 `skillConsumers` 技能级覆盖汇总。

## 版本管理、撤销与回滚

- 每条已发布技能自动维护确定性语义版本号（`skills[name].version`，首次 `1.0.0`，正文 `sha256` 变化自动递增次版本，未变更时严格幂等）与 `history[]` 版本历史。
- 每次 `--write` 发布将不可变正文快照归档至 `.history/skills/<name>/<sha256>.md`。
- `revoke --out <dir> --skill <name> --reason <text> [--write]`：将技能标记为 `revoked`，移除磁盘活跃正文（保留 `.history/` 审计快照）并重算 `manifest.digest`。
- `rollback --out <dir> --skill <name> [--to <ver|sha256>] --reason <text> [--write]`：对 `.history/` 快照执行 SHA-256 完整性校验（篡改即 fail-closed 拒绝），原子恢复正文并递增 patch 版本号。
- `pr-summary --out <dir>`：校验发布摘要后输出可直接用于 Git PR 评论的 Markdown 评审摘要与 Checklist。

## 离线 Ed25519 发布签名

- `keygen --json` 使用内置 `node:crypto` 生成 Ed25519 密钥对（`publicKeyPem`、`privateKeyPem`、`keyId`），不联网、不引入第三方依赖。`keyId` 取 `SHA-256(SPKI DER)` 的前 16 位小写十六进制（跨平台不受 PEM 空白/换行影响；完整指纹为 `sha256:<64位小写十六进制>`）。
- `sign --out <dir> --key <private-key.pem> [--publisher <name>] [--approver <name>] [--write] [--json]` 先校验发布目录，再把规范摘要签入 `nebis-team.sig`（`schema: 1`、`ed25519`，绑定 id/version/digest）。`publisher`/`approver` 只是可选来源元数据，registry 不内置账号/RBAC 或审批身份闸门；审阅仍是绑定 `manifest.digest` 的本地决定文件（`--review`）。
- `verify --out <dir> --public-key <public-key.pem> [--json]` 校验发布目录、Ed25519 签名及 `keyId` 与验签公钥的绑定关系（`keyId` 仅接受规范 16 位小写十六进制，完整 `sha256:` 指纹或旧 PEM 哈希不作为 `keyId`）；清单/签名缺失或被篡改、`keyId` 格式非法或不匹配、公钥不匹配时退出 `3`。
- 团队模式下当 `nebis-team.json` 的 `policy.skills.requireSignature` 为 `true` 时，内核重算清单发布摘要并仅信任 `policy.skills.trustedPublicKeys`（不读取本机环境变量公钥）；`extends` 继承在父子双方都固定公钥时只保留交集，子团队不能扩大父级信任根。

## 命令与参数

- `plan` / `publish [--write]`：预览或写入团队目录（最后写清单以保证原子性；内容未变时不产生 diff；保留 `deprecated`/`revoked`/`mandatory`/`kind`/`policy`/`extends` 治理状态）。
- `revoke --skill <name> --reason <text> [--write]`：撤销已发布技能并移除活跃正文。
- `rollback --skill <name> [--to <ver|sha256>] --reason <text> [--write]`：从已校验的 `.history/` 快照回滚技能版本。
- `pr-summary`：生成 Markdown 格式的 PR 评审摘要。
- `keygen` / `sign --key <path>` / `verify --public-key <path>`：离线 Ed25519 签名与验签（`nebis-team.sig`）。
- `status [--from <receipts...>]`：查看当前已发布的团队技能（含清单中的 `version` 与 `history[]`）、owner 与消费覆盖。
- `verify [--expect <digest>]`：校验磁盘正文与清单摘要，发现篡改或不一致退出 `3`。
- `receipt --consumer <alias>` / `feedback --from <files>`：签发消费端校验收据并汇总各端版本更新情况。

常用参数：`--from <paths>`、`--out <dir>`、`--id` / `--name`、`--min-stores <n>`（默认 `2`）、`--allow` / `--deny`、`--owner <skill=owner>`、`--resolution <file>`、`--review <file>`（启用离线审批文件校验 `manifest.digest`）、`--skill <name>`、`--to <ver|sha256>`、`--reason <text>`、`--version-string <v>`、`--key <path>`（`sign` 私钥 PEM）、`--public-key <path>`（`verify` 公钥 PEM）、`--publisher <name>` / `--approver <name>`（可选签名来源）、`--write`、`--json`。

MIT。见 [主 README](../../README.zh-CN.md)。
