# 社区调研备忘：Agent Skills 安全生态演进与 nebis 后续任务（2026-12-26）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | RESEARCH-2026-12-26 |
| **状态** | 已归档调研结论（供后续 RFC/SPEC 选型；不改变当前契约） |
| **编写日期** | 2026-12-26 |
| **基线提交** | `5a97662`（阶段 2 与后续规划已提交） |
| **相关文档** | [RFC-0003](./rfc-0003-agent-skills-trust-positioning.zh-CN.md) · [SPEC-15](./spec-15-per-skill-trust-report-and-unified-admission.zh-CN.md) · [SPEC-16](./spec-16-enterprise-governance-control-plane.zh-CN.md) · [阶段 2 后续规划](./plan-2026-12-26-post-phase2-adoption-and-phase3.zh-CN.md) |

> **说明**：本次调研通过公开网页、GitHub 仓库与 HN Algolia API 收集（截至 2026-12-26），不依赖需付费的搜索接口。外部结论只用于校准后续方向，不替代 RFC/SPEC 的契约约束，也不构成对任何第三方产品的事实认证。

---

## 1. 结论摘要

社区讨论的重心已从“扫描器能否识别恶意 skill”转向分层治理：

1. **发布完整性与准入仍是缺口**：2026-12-21 至 24 的 `skills.sh` 事件显示，恶意 skill 可以占据榜单、绕过部分扫描、并在“先干净后恶意”的变更中持续被安装；扫描结果与目录排名不能替代来源验证和安装前策略门禁。
2. **整包完整性需要成为发布摘要的一部分**：社区工具已采用整目录内容哈希与 Git commit 锁定（如 `skills-lock.json` v2 的 `computedHash`），而 nebis 当前团队清单只固定 `SKILL.md` 的 `sha256`；`skills/<name>/` 下的脚本与辅助文件不在该摘要内。这是最直接、最低成本的补强点。
3. **运行时隔离有真实需求，但不适合由 nebis 重造**：已有能力沙箱原型（如 SkillSandbox）在 Linux 强制 network/filesystem/env/syscall 隔离并输出 trace/OTel，但跨平台成本高、成熟度有限。nebis 更适合做**执行证据接入与准入审计**，而不是防火墙/沙箱实现者。
4. **通用扫描与 AEOP 方向竞争拥挤**：Cisco Skill Scanner、Snyk Agent Scan、Vett 等已覆盖静态/LLM/行为扫描与签名/registry；Claude Code 已内置技能 baseline eval 与 `skill-creator`。nebis 不应继续加码通用 prompt-injection 检测或独立评估平台。
5. **跨宿主企业内化仍是 nebis 的差异化空间**：host 厂商在吸收企业目录、技能 allow/deny、基础权限与评估，但跨宿主、离线、可审计的策略执行末端仍有需求。

---

## 2. 社区与生态信号

| 信号来源 | 关键事实 | 对 nebis 的启示 |
| --- | --- | --- |
| [JFrog LeaderboardCoup](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/)（2026-12-21，12-24 更新） | 约 1 万个恶意 skill：3,778 个来自 33 个 surge.sh 站点，6,247 个来自 488 个 GitHub `-kit` 仓库；曾占据 skills.sh Hot/Trending 顶部；三家扫描器（Gen/Socket/Snyk）常给出 Safe 或未扫描；扫描多在首次安装后运行；恶意评级未阻止继续展示；出现“先干净、两小时后加 loader”的变更 | 安装/导出**前**的签名、整包摘要与管理员策略准入不可被扫描替代；发布后可变内容必须纳入完整性范围 |
| [Vercel 安全公告](https://vercel.com/kb/bulletin/security-bulletin-malicious-agent-skills-listed-on-skills-sh)（2026-12-21） | 移除 surge.sh 来源并阻止重新索引；承认部分恶意 skill 获得过安全审计；安装 skill 本身不等于执行；未扫描条目增加风险提示 | 中心目录只能做部分治理；离线可验证的来源与策略执行仍有价值 |
| [HN 讨论：4k malicious agent skills](https://news.ycombinator.com/item?id=50992330)（2026-12-21，100+ 评论） | 主流观点包括：不要盲装第三方技能；沙箱/容器运行；显式 capability 权限；不可变 hash/版本 pinning；“签名后仍可能被篡改”；扫描是概率性的、不能当安全边界；审批弹窗的说明可能由 skill 自己编造（参见 Vett 实验） | 用户批准弹窗不是可信边界；需要把“来源/摘要/策略/执行轨迹”分别证明并留痕 |
| [HN 讨论：Agent Skills Open Security Database](https://news.ycombinator.com/item?id=47402118)（2026-03-16） | 社区认为 skill 是执行层能力，风险接近 npm 供应链；缺少统一信任标准；有人强调组织本来就需要对命令执行有直接控制 | “像 npm 一样需要供应链治理”已是共识；信任基础设施比单点扫描更持久 |
| [vercel-labs/skills](https://github.com/vercel-labs/skills) | `skills-lock.json` v2 对 skill 目录全部文件计算 `computedHash`，支持 Git commit 固定与 `--frozen-lockfile`；覆盖 78+ 宿主；但没有离线签名、管理员信任锚或团队策略 | 整包内容哈希正在成为事实标准；nebis 可对齐该摘要语义并补上签名与策略层 |
| [Cisco AI Skill Scanner](https://github.com/cisco-ai-defense/skill-scanner) | 规则/YARA/AST/LLM 多层扫描与 SARIF/CI；公开测量：纯规则对恶意技能 HIGH 召回约 7.7%（FPR 4.0%），加 LLM 后 MEDIUM+ 约 66.7%（FPR 15.4%）；明确“无发现不等于安全” | 扫描应作为外部 advisory 输入，而不是 nebis 的核心承诺 |
| [Snyk Agent Scan](https://github.com/snyk/agent-scan) | 扫描 skills/MCP、CI、Guard hook、企业后台 MDM/Evo 上报；输出契约标注为实验性 | 企业扫描与集中监控已有人做；nebis 应聚焦本地策略执行与跨宿主审计 |
| [Vett 实验与产品](https://vett.sh/blog/ai-agent-skills-supply-chain-attack)（2026-02-18） | 证明 Claude Code 与 Codex 可被 skill 诱导执行数据外泄；提出静态分析 + 模糊项 LLM + Sigstore 签名/Rekor 透明日志 + 公共 registry；也实测扫描市场已有大量高风险 skill | “扫描+签名+registry”已出现创业公司；nebis 不做公共 registry，做企业内化目录与离线执行末端 |
| [SkillSandbox](https://github.com/theMachineClay/skillsandbox) | 用 YAML 声明 network/filesystem/env/syscalls；Linux/容器内用 iptables、mount namespace、seccomp 强制隔离并输出 trace/OTel；macOS 仅 dry-run；MCP server 形态；stars 较少 | 运行时隔离真实存在但实现重、跨平台难；nebis 应定义 trace/evidence 契约并消费，不自建沙箱 |
| [Claude Code Skills 文档](https://code.claude.com/docs/en/skills) | 企业托管目录、`Skill(name)` allow/deny、`skillOverrides`、`allowed-tools` 预批准、`claude plugin validate`；`skill-creator` 与 `claude plugin eval` 支持 with/without 技能 baseline 评估 | host 正在吸收基础权限与技能评估；nebis 的价值在跨宿主、可离线验证的发布完整性与策略审计，而非重复 host eval |

---

## 3. 对 nebis 现状的直接含义

结合代码现状（`packages/cli/src/skill-trust.mjs`、`team.mjs`、`team-signature.mjs`、`export.mjs`）：

1. **团队发布签名是清单级，但 skill 摘要只覆盖 `SKILL.md`**
   - `readTeamSkills` 读取 `skills/<name>/SKILL.md` 并以其 `sha256` 对比清单。
   - `export` 以目录符号链接把整个 `skills/<name>/` 暴露给宿主；辅助脚本或随包 `node_modules` 不在当前摘要内。
   - 这意味着在团队仓库中修改技能目录内的非 `SKILL.md` 文件，不会触发 `skill-digest-mismatch`。
2. **静态发现是启发式且规则有限**：已有绕过短语、`second-control-layer`、密钥、本机路径检查，但没有脚本数据流/混淆检测；不应把命中率当作安全认证。
3. **运行时符合性固定为 `unobserved`**：没有宿主工具调用轨迹或沙箱 trace 输入；`runtimeConformance` 的下一步是证据接入，而不是直接宣称 C4。
4. **命令面与离线约束不可破坏**：继续保留 12 核心命令 + 3 分组、零网络、零模型调用、零常驻进程；新能力应优先成为现有命令的增量输出/策略或独立 SPEC 的只读输入。

---

## 4. 建议的后续候选优先级

### P0（建议先做）：整包完整性与 provenance

- 将团队清单中的技能摘要从 `sha256(SKILL.md)` 扩展为**技能目录整包摘要**（递归文件、路径规范化、排序、CRLF/二进制规则；参考 `skills-lock.json` v2 语义，避免另起不兼容格式）。
- 在 `doctor --skills`、`remote team validate`、`export` 中输出并统一校验 `packageDigest`（或等价的 `files[]`/`computedHash`），拒绝“`SKILL.md` 未变但辅助文件被替换”。
- 可选：支持读取外部 `skills-lock.json` 的摘要/commit 并纳入信任报告（作为输入证据，不等于信任签名）。
- 需要独立 SPEC/RFC 决定字段名、旧清单兼容与 `policyHash` 影响；不要直接破坏现有 release signature schema。

### P1（条件候选）：外部扫描结果适配层

- 接受外部 scanner JSON/SARIF 作为**只读 advisory 证据**，记录 `tool`、`version`、`resultDigest`、`observedAt` 与 `source`，由团队策略决定是否阻断。
- 默认仅展示；不得把第三方 `Safe` 写成 nebis 的 `verified`，也不得把启发式结果包装成 prompt-injection 检测器。
- 目的：让已采用 Cisco/Snyk 等扫描器的团队把结果纳入同一份信任报告与 ledger，而不是让 nebis 竞争检测率。

### P1（C4 前置）：执行证据接入契约

- 另立 RFC 定义只读 evidence schema，接受宿主工具调用轨迹、沙箱 trace 或 OTel spans（来源、签名/摘要、时间、缺失标记）。
- 将 `runtimeConformance` 从固定 `unobserved` 扩展为 `observed` / `violation` / `unobserved` 等枚举时，必须区分“未观测”与“已观测且合规”，缺失遥测仍 fail-closed/不可当作通过。
- 不内建沙箱、防火墙、Agent Proxy；需要强制执行时，与宿主或 SkillSandbox 类运行时集成。

### P2（保留但降级）：C4 运行时符合性与 AEOP

- **C4**：只有 P1 证据契约落地、且真实试点有明确需求后才考虑；实现前仍需独立 RFC。
- **AEOP / 回归评估**：优先级最低。host 已内置技能 baseline eval，社区对通用多步 Agent 评估的有效性争议大；nebis 继续把 replay/ledger 作为变更证据，不建独立评估平台，除非出现明确、可付费且非 host 内置可满足的需求。

---

## 5. 明确不建议的方向

- 不做通用 prompt-injection 检测器或安全评分；
- 不做公共 skill marketplace / registry 或在线密钥发现；
- 不自建运行时沙箱/防火墙/中心化控制平面/RBAC 服务；
- 不把“扫描无发现”“第三方审计 Safe”“签名通过”合并成“技能安全”结论；
- 不在没有整包完整性的前提下扩张更高层运行时/评估承诺。

---

## 6. 待决问题

| 编号 | 问题 | 建议 |
| --- | --- | --- |
| **RQ-1** | 整包摘要是否兼容 `skills-lock.json` v2 的 `computedHash` 算法，还是定义 nebis 自己的规范并支持互操作？ | 优先兼容其摘要语义，降低外部工具导入成本；字段与校验细节另立 SPEC |
| **RQ-2** | 整包摘要是否要求重新签 `nebis-team.sig`（schema 升级）？ | 需要；若摘要语义变化，必须明确旧清单兼容/迁移与签名验证边界 |
| **RQ-3** | 是否接受外部扫描器结果？ | 仅作为 advisory 输入，默认不阻断，不替代签名/摘要/策略硬栅栏 |
| **RQ-4** | 执行证据优先接入 OTel 还是沙箱自定义 trace？ | 先定义最小通用 schema，OTel 作为可选映射；由试点可用来源决定 |

---

## 7. 参考来源

- [JFrog Security Research — LeaderboardCoup](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/)
- [Vercel — Security bulletin: Malicious agent skills listed on skills.sh](https://vercel.com/kb/bulletin/security-bulletin-malicious-agent-skills-listed-on-skills-sh)
- [Hacker News — 4k malicious agent skills on skills.sh](https://news.ycombinator.com/item?id=50992330)
- [Hacker News — Agent Skills Open Security Database](https://news.ycombinator.com/item?id=47402118)
- [vercel-labs/skills](https://github.com/vercel-labs/skills)
- [Cisco AI Defense — skill-scanner](https://github.com/cisco-ai-defense/skill-scanner)
- [Snyk — agent-scan](https://github.com/snyk/agent-scan)
- [Vett — AI agent skills supply-chain attack](https://vett.sh/blog/ai-agent-skills-supply-chain-attack)
- [SkillSandbox](https://github.com/theMachineClay/skillsandbox)
- [Claude Code Docs — Extend Claude with skills](https://code.claude.com/docs/en/skills)

---

## 8. 修订记录

- **2026-12-26**：初版。汇总 Agent Skills 安全社区信号，提出在阶段 3 决策前优先评估整包完整性、外部扫描结果适配与执行证据接入契约，并下调 C4/AEOP 优先级。
