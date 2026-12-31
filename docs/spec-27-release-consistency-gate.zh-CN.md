# SPEC-27：Release Consistency Gate 与 v0.6.9 发布防复发

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-27 |
| **状态** | **已通过**（2026-12-30；两轴评审 0 blocking，证据见 [进度账本](./audit-remediation-progress.zh-CN.md)） |
| **优先级** | **P0**（RELEASE-004 历史；RELEASE-001 当前发布阻断）+ P1（RELEASE-002/003）+ P2（RELEASE-005…012） |
| **依赖** | 无代码依赖；需要 SPEC-21…26 的变更完成后才能发布最终 0.6.9（本 Spec 可先改发布门禁/测试） |
| **基线** | 审计基线 `e5f200f`；当前 HEAD `f963d30` |
| **审计输入** | [report-release.md](../audit-2026-12-29/report-release.md) · [SUMMARY.md](../audit-2026-12-29/SUMMARY.md) · [audit-fix-plan.md](../audit-2026-12-29/audit-fix-plan.md) WP-07 · [ACCEPTANCE-TESTS.md](../audit-2026-12-29/ACCEPTANCE-TESTS.md) A-RELEASE-001/004 及 P1/P2 表 |
| **写范围** | `.github/workflows/{release,test}.yml`、`.github/scripts/{release,release.test}.mjs`、`.github/dependabot.yml`、`.github/scripts/sigstore-verify.mjs`、`scripts/check-actions-pinned*.mjs`、`docs/templates/team-repo-pr-gate.yml`、根/各包 `package.json`、`package-lock.json`（仅版本/依赖校验）、`README*.md` 发布章节、`docs/testing/version-compatibility.zh-CN.md`、发布测试；不写 CLI 业务代码（SPEC-21…26）。2026-12-31 追加 F-02/F-04 供应链硬化条款 |

## 1. 背景与问题

- **RELEASE-004（P0 历史）**：v0.6.4/v0.6.5 已发布 npm 产物的 `gitHead`（`ac40045e…`/`97f8e2d4…`）不在当前 main；当前 tag 指向重写后的 `c395d557…`/`9c3e847e…`；无 tag ruleset/main 保护；v0.6.3 tag 无 cli/nebis/skill 产物（E4 外部观测）。
- **RELEASE-001（P1，按当前发布阻断升级 P0）**：`v*` 发布静默跳过“同版本但本地内容已变”的外围包；HEAD 的 `@nebis/skill@0.6.7`（5 文件 diff）、`@nebis/opencode@0.6.3`（5 文件 diff）在 v0.6.9 会被跳过，tag 树 ≠ npm 产物（E4）。
- **RELEASE-002（P1）**：无统一发布清单；`buildReleaseManifest` 未接入 workflow，且缺 tag/digest/provenance（E1/E2/E4）。
- **RELEASE-003（P1）**：`workflow_dispatch` 的 `packages` 输入被原始插入 shell（`$(id)` 可执行/引号逃逸）；分支 dispatch 的 `dry_run=false` 绕过 tag/版本校验（E4 模拟）。
- **RELEASE-005（P2）**：无 `concurrency`/`environment`；并发发布可能使 `latest` 回退且无审批。
- **RELEASE-006（P2）**：顶层 `id-token: write` 作用于所有 job + `secrets: inherit` 非最小权限；`DISCLOSURE_DENY` 未配置致外部名称子检查空转。
- **RELEASE-007（P2）**：`NPM_TOKEN` 兜底与“无存储 token”声明/当前 repo secrets=0 不一致；新包首次发布路径不可用。
- **RELEASE-008（P2）**：`v*` 实际发布范围与 README“核心与同版本包”不符；v0.6.7 实测发布 6 包（dsh/registry/gbrain 0.6.5 ≠ tag 0.6.7）。
- **RELEASE-009（P2）**：`release.mjs` 不直接校验 package-lock；lock 漂移时 dry-run 仍 exit 0，依赖 version-compatibility 测试兜底。
- **RELEASE-010（P2）**：无 gitHead 的历史手工发布 provider-gbrain 0.6.2 致 v0.6.3 发布硬失败。
- **RELEASE-011（P2）**：`npm publish` 未带 `--ignore-scripts`（与 pack 不一致），未来生命周期脚本可致 tarball 漂移。
- **RELEASE-012（P2）**：tag 解析、dispatch、lock、manifest、tag 保护/祖先校验均无自动化测试；release.test 只测函数与 YAML 正则。

已缓解/不能破坏：tag push 校验（错误 v*/@nebis 版本/畸形 tag 均 exit 1；tag 名元字符未执行）；核心锁步/精确依赖；单包 tag 只发目标包；完整 `verify` 复用 `test.yml`（Node 20/22、build、typecheck、test:governance、eval:gate、npm test、quality、Docker、packaged、registry、Windows）；真实 CI v0.6.7 失败跳过 publish、v0.6.8 全绿后发布；7 包最新版本有 provenance；`workflow.path=.github/workflows/release.yml`；`version-compatibility` 5/5、`release.test` 25/25、`verify-install` 通过；当前 HEAD 0.6.9 无 tag 属未发布状态，不是缺陷。

## 2. 目标与非目标

**目标**

1. `v*`/单包发布绝不静默发布/跳过与 tag 树不一致的包：同版本内容变化必须失败或要求显式升版；发布前检查 tag 指向 commit 在 main 祖先、tag 未移动、gitHead 一致。
2. 生成统一 release manifest（commit SHA、tag、包版本、integrity/digest、gitHead、provenance、files），作为 workflow artifact/发布记录。
3. 修复 workflow_dispatch 注入与分支绕过；权限最小化、concurrency/environment、token 兜底策略明确。
4. 发布门禁显式校验 package-lock；publish 带 `--ignore-scripts`；补齐 tag/dispatch/lock/manifest/保护测试。
5. 记录历史 v0.6.4/v0.6.5 异常与 v0.6.3 无产物；通过新版本发布 + GitHub tag/main 保护防复发；不试图改写已发布历史。

**非目标**

- 不真实执行 `npm publish`/推 tag/改 GitHub 设置（外部操作由维护者执行并记录）；不篡改已发布 npm 版本。
- 不改变 7 包独立 SemVer/核心锁步的既有策略（除非产品决定调整 v* 范围；默认按当前行为写文档）。
- 不实现 CLI 业务修复（SPEC-21…26）；发布前必须等它们完成并全量测试通过。

## 3. 设计

### 3.1 同版本内容变化必须阻断/升版（RELEASE-001）

- `release.mjs` 的 `isHistoricalIndependent`/`missing`：只有当本地 tarball `integrity === doc.dist.integrity`（或内容 digest 相同）时才允许跳过“同版本已发布”；若版本相同但 integrity 不同，抛出 `version-reused-with-changed-content`，提示 bump 版本或显式 `--allow-republish`（默认拒绝）。
- 发布前检查：`v*` tag 下，所有被跳过/已发布的外围包必须与本地内容一致；当前 `@nebis/skill@0.6.7`、`@nebis/opencode@0.6.3` 必须先 bump（如 0.6.8/0.6.4）或发布失败。
- 更新 `release.test.mjs` 中“不同 integrity 的 dsh 被跳过”的旧期望为新行为（先确认意图；若历史兼容需要，提供显式 `--skip-changed-peripheral` 并记录警告，但默认 fail）。
- 测试：`release-gate.test.mjs`：同版本同 integrity → 跳过；同版本不同 integrity → 抛错/非 0；升版后 → 正常发布。

### 3.2 发布清单（RELEASE-002）

- 扩展 `buildReleaseManifest`：`{schema, tag, ref, gitSha, generatedAt, workflowRun, packages: {name: {version, integrity, gitHead, provenance, files[], packageDigest}}, coreLockstep:{cli,nebis,dep}}`；`tag`/`ref` 从环境传入；`provenance` 在 verify 后从 registry 读取并写入；输出 `release-manifest.json` 作为 workflow artifact（并可选提交到 release notes）。
- `release.mjs verify` 后生成 manifest；`release.yml` 上传 artifact；`publish`/`verify` 均引用同一 manifest；manifest 写入 Commit SHA/Tag/版本/Digest/Provenance。
- 测试：`release-manifest.test.mjs`：manifest 字段完整；错误版本/依赖/lock 不生成；verify 后 manifest 与 registry 一致。

### 3.3 workflow_dispatch 注入与分支绕过（RELEASE-003）

- `release.yml` 目标步骤：不要直接 `${{ inputs.packages }}` 插入 shell；用 `env: PACKAGES_INPUT: ${{ inputs.packages }}`，读取 `${PACKAGES_INPUT}`；先校验 `^[a-z-]+(,[a-z-]+)*$` 且每个 dir 在 7 包内，再写 `GITHUB_OUTPUT`。
- 分支 dispatch（非 tag）：默认只允许 `dry_run=true`；若 `dry_run=false`，要求显式 `allow_untagged_publish=true` 输入或拒绝；`workflow_dispatch` 发布仍执行 build/typecheck/test/verify。
- 测试：`release-gate.test.mjs` 模拟 `$(id)`、反引号、引号逃逸、空输入、`ledger`、未知 dir、分支 dry_run=false；期望不执行命令、非 0 或拒绝。

### 3.4 Tag 保护、祖先校验与历史缺陷（RELEASE-004）

- 无法回溯修复 v0.6.4/v0.6.5 已发布产物；需发布新版本（0.6.9+）并建立 tag 保护。**外部操作**（维护者）：GitHub tag ruleset（禁止移动/删除 `v*`）、main branch protection（禁止 force push/删除）、必要时 `environment: release` 审批。
- workflow：发布前校验 `git merge-base --is-ancestor HEAD origin/main`（或 tag commit 在 main 上）与 `git tag --points-at HEAD` 匹配 `GITHUB_REF`；`release.mjs` 记录 `gitSha`/`tag` 到 manifest；`verify` 校验 npm `gitHead` 与 manifest 一致。
- 文档：记录 v0.6.4/v0.6.5 历史异常、v0.6.3 无产物；说明新版本是修复路径。
- 测试：模拟 tag 指向非 main commit / 移动后的 tag → 失败；正常 tag → 通过。

### 3.5 权限、secrets、concurrency、environment（RELEASE-005/006/007）

- `release.yml`：`id-token: write` 仅移到 `publish` job；`verify`/`test` 不需要；移除 `secrets: inherit` 或只传必要 secret；`concurrency: { group: release-${{ github.ref }}, cancel-in-progress: false }`；`publish` 使用 `environment: release`（若配置）。
- `NPM_TOKEN` 兜底：按用户“Trusted Publisher OIDC”口径，默认移除 token 兜底；如保留首次发布兜底，必须：README 明确“OIDC 为主，首次新包可一次性 token”，workflow 仅在显式 `allow_bootstrap_token=true` 时传 `NPM_PUBLISH_TOKEN`，并记录 provenance/审计；当前 repo secrets=0，兜底为死代码。更新 `release.test.mjs`/`smoke-wiring` 期望。
- `DISCLOSURE_DENY`：未配置时输出“未检查”；如需强制，配置 secret 或在 workflow 中明确为可选；不要在文档宣称已检查。

### 3.6 lock、ignore-scripts、范围与测试（RELEASE-008/009/010/011/012）

- `release.mjs` 直接读取 `package-lock.json`：校验 7 包版本、`@nebis/nebis` 依赖精确 pin、root 版本；不一致在打包前失败。复用/抽取 `version-compatibility.mjs` 的断言逻辑。
- `npm publish` 增加 `--ignore-scripts`（与 `npm pack --ignore-scripts` 一致）；确认无生命周期脚本需要执行。
- `v*` 范围：与 README 对齐——要么 README 说明“v* 发布全部尚未发布的外围包，跳过历史已发布独立版本”，要么 workflow 只发布 core + 与 tag 同版本外围包；当前行为是前者（v0.6.7 发 6 包）；推荐更新 README，并在 release manifest 列出实际发布包。
- 历史 `provider-gbrain@0.6.2` 无 gitHead：文档记录；新发布前要求所有目标包有 gitHead 或显式处理（当前 7 包最新均有）。
- 测试：`release-gate.test.mjs` + 扩展 `release.test.mjs`：tag 解析（从 YAML 抽成脚本或直接测函数）、dispatch 输入、lock 漂移、manifest、tag 保护/祖先、ignore-scripts。

### 3.7 Sigstore 完整信任链校验（F-02，2026-12-31 追加）

- `verifyProvenanceAttestations` 在缺少/为空/无法解析 trust material 时 fail-closed 返回 `missing-trust-root`，绝不跳过信任根校验；`release.mjs verify` 必须以 `loadProductionTrustMaterial({ env, allowTufFetch: true })` 加载信任材料（失败即非零退出）。
- 新增 `sigstore-verify.mjs`（零外部运行时依赖）：Fulcio X.509 PKI 链（`checkIssued` + 签名、BasicConstraints `cA`/`pathLenConstraint`、KeyUsage、ExtendedKeyUsage codeSigning、信任锚匹配、有效期按透明日志认证时间校验）、DSSE PAE 验签与 SAN 身份绑定；Rekor 条目完整校验（RFC 6962 Merkle inclusion proof、C2SP checkpoint 签名与 treeSize/rootHash 一致性、canonicalizedBody 绑定 DSSE、SET 签名、`tlogVerified`）。
- 信任材料加载顺序：`SIGSTORE_TRUSTED_ROOT_PATH`（Sigstore `trusted_root.json`）优先；否则当 `allowTufFetch: true` 时从 Node 前缀下的 npm 内置 `@sigstore/tuf` 获取官方 TrustedRoot（兼容 toolcache/全局/本地布局，失败报 `missing-trust-root`）。`release.yml` 的 verify 前显式执行一次 trust material 加载预检，使真实 CI 依赖可见且早失败。
- 测试：`release.test.mjs` 的 F-02 用例覆盖缺失/空/错误信任材料 fail-closed、完整证书链/扩展/有效期、Rekor inclusion/checkpoint/SET/canonical body 篡改拒绝、`SIGSTORE_TRUSTED_ROOT_PATH` 与 protobuf TrustedRoot 形态、npm 内置 `@sigstore/tuf` 路径解析与缺失拒绝。

### 3.8 GitHub Actions 不可变 SHA 固定（F-04，2026-12-31 追加）

- 所有 workflow、composite action 与 `docs/templates/` 模板中的外部 Action/可复用 workflow 必须固定到 40 位 commit SHA（Docker action 固定 `@sha256:<64-hex>`）；本地 `./` 引用允许。仓库现有 actions 固定版本：`actions/checkout@v5.0.0`、`actions/setup-node@v5.0.0`、`actions/upload-artifact@v4.6.2`、`actions/github-script@v7.0.1`。
- 新增 `scripts/check-actions-pinned.mjs` 静态守卫与 `scripts/check-actions-pinned.test.mjs`，并接入 `test.yml` 与根 `package.json` 的 `test` 脚本；`.github/dependabot.yml` 每周为 `github-actions` 发起保持 SHA + 版本注释同步的更新 PR。
- PR 门禁模板同样固定 SHA；模板继续使用 `node-version: '20'` 是兼容既有支持矩阵的刻意选择（Node.js ≥ 20 仍受支持），不因 Action 升到 v5 改变消费者运行时要求。
- 测试：`check-actions-pinned.test.mjs` 覆盖可变 tag/分支/短 SHA/Docker 未固定 digest 拒绝、完整 SHA/本地引用/注释与 block scalar 忽略、全仓扫描通过。

## 4. 实现清单

| 文件 | 改动点 |
| --- | --- |
| `.github/scripts/release.mjs` | 同版本内容变化阻断、lock 校验、manifest、ignore-scripts、tag/祖先、token 兜底策略、发布清单输出 |
| `.github/workflows/release.yml` | dispatch 输入 env 化/校验、分支限制、concurrency/environment、权限/secrets、tag/祖先校验、manifest artifact、`--ignore-scripts` |
| `.github/workflows/test.yml` | 如需要：发布/权限相关调整；保持全量门禁 |
| `.github/scripts/release.test.mjs` | 更新旧期望、补测试；新增 `release-gate.test.mjs`/`release-manifest.test.mjs` |
| `package.json`/`packages/*/package.json`/`package-lock.json` | 仅版本/依赖/脚本校验；当前 HEAD 0.6.9 未发布，发布前按需 bump skill/opencode |
| `README.md`/`README.zh-CN.md` | 发布章节：v* 范围、OIDC/token 兜底、tag 保护、release manifest、历史异常 |
| `docs/testing/version-compatibility.zh-CN.md` | 版本/已发布产物一致时更新；历史 v0.6.4/v0.6.5 记录 |
| `.github/scripts/sigstore-verify.mjs`（F-02） | 零依赖 Sigstore DSSE/Fulcio/Rekor 校验与生产信任材料加载 |
| `scripts/check-actions-pinned*.mjs`、`.github/dependabot.yml`、`docs/templates/team-repo-pr-gate.yml`（F-04） | Actions 全 SHA 固定静态守卫、依赖更新与模板同步；模板保留 Node 20 支持 |

## 5. 测试计划

- `release-gate.test.mjs`：同版本同 integrity → 跳过；同版本不同 integrity → 抛错/非 0；升版后 → 正常；dispatch `$(id)`/反引号/引号逃逸不执行命令；非法 dir 拒绝；分支 dry_run=false 被拒/要求 allow；tag 指向非 main/移动 tag → 失败；lock 漂移 → 失败；publish 参数含 `--ignore-scripts`；workflow concurrency/environment/权限断言。
- `release-manifest.test.mjs`：manifest 含 commit SHA/tag/版本/digest/gitHead/provenance/files；verify 后与 registry 一致；错误版本/依赖/lock 不生成。
- 扩展：`release.test.mjs`（25+ 项 + F-02 Sigstore 信任链/信任根测试）、`version-compatibility.mjs`、`smoke-wiring.mjs`（OIDC/无存储 token/provenance）、`docs-sync.mjs`；`check-actions-pinned.test.mjs`（F-04）与 `scripts/check-actions-pinned.mjs` 全仓扫描。
- 模拟：用 `/tmp` 副本/替身；不真实 `npm publish`、不推 tag。

## 6. 验收标准

```bash
node --test --test-reporter=tap .github/scripts/release.test.mjs packages/cli/test/release-gate.test.mjs packages/cli/test/release-manifest.test.mjs scripts/check-actions-pinned.test.mjs
node scripts/check-actions-pinned.mjs
node packages/cli/test/version-compatibility.mjs
node packages/cli/test/docs-sync.mjs
node packages/cli/test/smoke-wiring.mjs
node scripts/verify-install.mjs
# 隔离 npm cache 后：
node .github/scripts/release.mjs dry-run
```

**必须满足**：A-RELEASE-001/004 通过；同版本内容变化被阻断/要求升版；release manifest 字段完整；dispatch 注入/分支绕过修复；tag 保护/祖先校验有测试；lock 校验/ignore-scripts 生效；错误 tag/版本/依赖/lock/dispatch 全部阻断；现有发布测试不回归；不真实发布/推 tag/改 GitHub 设置。

## 7. 风险、回滚与未决决策

- **外部操作**：GitHub tag ruleset/main protection/environment 需维护者在仓库设置中配置并记录；无法由代码 commit 完成。v0.6.4/v0.6.5 历史产物不可逆，只能新版本 + 保护。
- **产品决策**：v* 范围（当前行为 vs 只发 core+同版本包）；NPM_TOKEN 兜底（移除 vs 显式 bootstrap）；是否要求 environment 审批。
- **兼容性**：已有 `release.test` 可能断言旧“跳过不同 integrity 外围包”行为，需更新并说明；单包 tag 路径历史未实际使用，需测试覆盖；发布 manifest 新 artifact 不破坏既有 npm 包内容。
- **回滚**：发布相关改动独立 commit；不得与 SPEC-21…26 代码混在一起；发布前跑全量 `npm test`。
- **外部操作记录**：在进度账本记录 GitHub 设置变更/维护者确认；不伪造已配置。

## 8. 评审检查表

**Standards 轴**：workflow 最小权限/无注入；测试隔离/不真实发布；文档与行为一致；版本/lock/依赖校验；不篡改历史；TypeScript/脚本风格。

**Spec 轴**：RELEASE-001…012 逐项覆盖；同版本内容变化阻断；manifest 字段；dispatch 注入/分支绕过；tag 祖先/保护；lock/ignore-scripts；v* 范围；历史记录；验收命令真实执行。
