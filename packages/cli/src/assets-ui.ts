/**
 * Self-contained offline AI asset library view (`nebis ui`).
 *
 * Presents the store from the asset owner's perspective (both engineering and
 * non-engineering roles): accumulated rules & playbooks first, pending items
 * to capture second, team sharing third, and audit trails tucked into a
 * collapsible drawer.
 *
 * Stays 100% offline: no network APIs, no external stylesheets, no daemon.
 * In-page edits, manual capture and "add to library" actions operate strictly
 * on the browser preview and offer downloadable JSON drafts or copyable
 * prompts/commands so nothing mutates `.nebis/` behind the user's back.
 */


import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { VERSION, die, out, resolvedScope } from './cli-core.js'
import { layout } from './store.js'
import { ASSETS_CSS, buildAssetsClientJs } from './assets-ui-assets.js'
import { isExpiredOn, parseTagInputValue, versionsWithDiffs } from './assets-ui-diff.js'
import { renderAssetsModals } from './assets-ui-templates.js'
import { buildAssetView, buildCopyPrompt } from './assets-ui-view.js'
import { resolveLocale } from './locale.js'
import { assertDays } from './days.js'
import { oneLine } from './text.js'
import type { AssetView, AssetViewPayload, PendingAssetView, TeamAssetView } from './assets-ui-view.js'
import type { CliFlags } from './types.js'

export { isExpiredOn, parseTagInputValue, versionsWithDiffs } from './assets-ui-diff.js'
export { buildAssetView } from './assets-ui-view.js'

const ICON_DATA_URI =
  'data:image/svg+xml,%3Csvg%20xmlns=%27http://www.w3.org/2000/svg%27%20viewBox=%270%200%20512%20512%27%3E%3Crect%20width=%27512%27%20height=%27512%27%20rx=%27112%27%20fill=%27%230F172A%27/%3E%3Ccircle%20cx=%27246%27%20cy=%27256%27%20r=%27146%27%20fill=%27none%27%20stroke=%27%23F8FAFC%27%20stroke-width=%2728%27/%3E%3Ccircle%20cx=%27246%27%20cy=%27256%27%20r=%2794%27%20fill=%27none%27%20stroke=%27%2338BDF8%27%20stroke-width=%2726%27/%3E%3Cpath%20d=%27M274%20282%20L332%20340%20L432%20240%27%20fill=%27none%27%20stroke=%27%230F172A%27%20stroke-width=%2758%27%20stroke-linecap=%27square%27%20stroke-linejoin=%27miter%27%20stroke-miterlimit=%276%27/%3E%3Cpath%20d=%27M282%20290%20L332%20340%20L424%20248%27%20fill=%27none%27%20stroke=%27%23FBBF24%27%20stroke-width=%2730%27%20stroke-linecap=%27butt%27%20stroke-linejoin=%27miter%27%20stroke-miterlimit=%276%27/%3E%3C/svg%3E'

export function exampleAssetView(locale: string = 'zh', now: number = Date.now()): AssetViewPayload {
  const zh = locale === 'zh'
  const iso = (daysAgo: number) => new Date(now - daysAgo * 86_400_000).toISOString()
  const assets: AssetView[] = zh
    ? [
        {
          id: 'ex-weekly-report',
          kind: 'playbook',
          subkind: 'template',
          title: '周报模板 · 先写阻塞项与风险，再写本周完成项',
          summary: '用于运营/产品/研发周报汇报，避免流水账，3 分钟让主管看清需要协调的事项。',
          body: '请按以下 3 段输出本周周报：\n1. **需要协助 / 风险阻塞**（最多 3 条，每条写明卡点、影响和期望解决时间；若无则写“无”）。\n2. **核心进展与结果**（只写有产出/数据变化的事项，每条一行，避免过程流水账）。\n3. **下周最重要的 3 件事**（按优先级排序，附验收标准）。\n\n约束：总字数控制在 400 字以内；不堆砌空泛形容词；首次出现的内部缩写用括号写明中文全称。',
          category: 'doc',
          tier: 'T2',
          tierDetail: '案例已验 · 已复核',
          reuses: 11,
          reusesTotal: 19,
          lastUsedAt: iso(1),
          updatedAt: iso(3),
          evidenceCount: 3,
          evidence: [{ session: 'demo-doc-01', signal: 'S2', step: 2 }, { session: 'demo-doc-02', signal: 'S2', step: 1 }],
          beforeAfter: {
            before: '本周参加了很多会议，推进了活动页面的设计和沟通，也看了一些竞品资料，整体进展顺利，下周继续推进。',
            after: '1. 阻塞：活动页法务免责文案待确认，若周三前未定稿将顺延上线 1 天。\n2. 进展：完成 3 套主视觉初稿并确定 B 方案；拉齐 5 个渠道投放排期。\n3. 下周：周二定稿文案、周四完成埋点验收、周五上线。',
          },
          shareReady: true,
          shareReason: '已通过前后对比复核且高频复用，可直接分享给部门',
          audit: { storageKind: 'skill', rawKind: 'template', scope: 'example', proposalId: 'p-demo-01', hash: 'a1b2c3d4e5f6', forced: false, status: 'example' },
        },
        {
          id: 'ex-contract-check',
          kind: 'playbook',
          subkind: 'checklist',
          title: '供应商合同初审 5 项清单',
          summary: '法务/采购在提交正式法务审批前的快速自查，重点捞出自动续约、违约金不对等与数据归属条款。',
          body: '请逐条核对以下 5 项，并以表格输出（条款位置 / 原文摘录 / 风险等级 / 修改建议）：\n1. **付款与验收**：是否绑定明确验收节点，避免无条件预付。\n2. **自动续约与解约**：是否存在静默自动续约或过长提前通知期。\n3. **违约责任对等**：我方违约金与对方违约金是否严重失衡。\n4. **知识产权与数据**：合作产出与我方业务数据归属是否明确。\n5. **保密与免责**：保密期限是否合理，是否排除了对方重大过失责任。',
          category: 'review',
          tier: 'T2',
          tierDetail: '案例已验 · 已复核',
          reuses: 6,
          reusesTotal: 9,
          lastUsedAt: iso(2),
          updatedAt: iso(6),
          evidenceCount: 2,
          evidence: [{ session: 'demo-legal-01', signal: 'S2', step: 3 }],
          beforeAfter: {
            before: '这份合同整体看起来比较规范，主要约定了服务内容和费用，建议注意一下保密条款。',
            after: '【高风险】第 8.2 条：约定到期前 60 日未书面通知即自动续约 1 年。建议改为“双方书面确认后续约”。',
          },
          shareReady: true,
          shareReason: '含真实对比案例，适合沉淀为团队审核清单',
          audit: { storageKind: 'skill', rawKind: 'checklist', scope: 'example', proposalId: 'p-demo-02', hash: 'b2c3d4e5f6a1', forced: false, status: 'example' },
        },
        {
          id: 'ex-precommit',
          kind: 'playbook',
          subkind: 'skill',
          title: 'precommit · 提交前必做的三项检查',
          summary: '研发提交代码前的标准门禁：全量测试、脱敏检查与多包版本号核对。',
          body: '提交前按顺序完成三项检查：\n1. 运行全量测试，失败先修，不用参数绕过。\n2. 跑敏感信息检查，确保不含私网地址、本机路径或密钥。\n3. 核对所有子包与根 package.json 版本号一致。',
          category: 'dev',
          tier: 'T3',
          tierDetail: '实测通过 · 3 轮',
          reuses: 8,
          reusesTotal: 14,
          lastUsedAt: iso(0),
          updatedAt: iso(5),
          evidenceCount: 2,
          evidence: [{ session: 'demo-dev-01', signal: 'S1', step: 1 }],
          beforeAfter: null,
          shareReady: true,
          shareReason: '已通过回放实测核验，可直接共享',
          audit: { storageKind: 'skill', rawKind: 'skill', scope: 'example', proposalId: 'p-demo-03', hash: 'c3d4e5f6a1b2', forced: false, status: 'example' },
        },
        {
          id: 'ex-no-jargon',
          kind: 'rule',
          subkind: 'rule',
          title: '对外公告和客户回复禁止直接抛出内部缩写',
          summary: '向客户或跨部门发消息时，所有内部代号和英文缩写必须翻译成对方能看懂的中文。',
          body: '面向客户或非技术部门撰稿时，禁止直接使用未经解释的内部系统代号或英文缩写；首次出现需改为通俗中文表达，并用温和、不推诿的语气说明下一步时间点。',
          when: '面向客户或非技术部门的对外沟通',
          notWhen: '研发内部排障日志或代码注释',
          category: 'comms',
          tier: 'T1',
          tierDetail: '4 次对话提及',
          reuses: 7,
          reusesTotal: 7,
          lastUsedAt: iso(1),
          updatedAt: iso(4),
          evidenceCount: 4,
          evidence: [{ session: 'demo-comms-01', signal: 'S2', step: 1 }, { session: 'demo-comms-02', signal: 'S2', step: 2 }, { session: 'demo-comms-03', signal: 'S2', step: 1 }, { session: 'demo-comms-04', signal: 'S2', step: 1 }],
          beforeAfter: null,
          shareReady: true,
          shareReason: '已在 4 次真实对话中被反复强调，建议共享给客服与运营',
          audit: { storageKind: 'memory', rawKind: 'rule', scope: 'example', proposalId: 'p-demo-04', hash: 'd4e5f6a1b2c3', forced: false, status: 'example' },
        },
        {
          id: 'ex-exit-code',
          kind: 'rule',
          subkind: 'gotcha',
          title: '远端写入包装脚本不能只看退出码，必须回读确认',
          summary: '部分双写策略下远端失败仍返回 0，调用方必须在写入后回查目标页或唯一标识。',
          body: '调用外部知识库双写脚本时，退出码为 0 不能保证远端已落库；必须在写入后回读目标标识或正文摘要确认结果，不能把退出码当作最终凭证。',
          validUntil: new Date(now + 180 * 86_400_000).toISOString().slice(0, 10),
          category: 'dev',
          tier: 'T1',
          tierDetail: '2 次对话提及',
          reuses: 4,
          reusesTotal: 4,
          lastUsedAt: iso(4),
          updatedAt: iso(8),
          evidenceCount: 2,
          evidence: [{ session: 'demo-dev-02', signal: 'S1', step: 1 }, { session: 'demo-dev-03', signal: 'S2', step: 2 }],
          beforeAfter: null,
          shareReady: true,
          shareReason: '已有来源记录且不含本机路径，可推荐给团队',
          audit: { storageKind: 'memory', rawKind: 'gotcha', scope: 'example', proposalId: 'p-demo-05', hash: 'e5f6a1b2c3d4', forced: false, status: 'example' },
        },
        {
          id: 'ex-meeting-notes',
          kind: 'rule',
          subkind: 'preference',
          title: '会议纪要末尾必须单列“结论与负责人”表',
          summary: '每条待办必须有唯一负责人和截止日期，不写“相关部门跟进”。',
          body: '整理会议纪要时，先写 3 句以内核心结论，末尾必须附“行动项 | 负责人（具体到人） | 截止日期”三列表；禁止出现“后续跟进”“相关同学配合”等模糊表述。',
          category: 'doc',
          tier: 'T0',
          tierDetail: '人工直录',
          reuses: 2,
          reusesTotal: 2,
          lastUsedAt: iso(5),
          updatedAt: iso(7),
          evidenceCount: 0,
          evidence: [],
          beforeAfter: null,
          shareReady: false,
          shareReason: '当前为人工直录，建议再累积 1 次对话来源或对比案例后分享',
          audit: { storageKind: 'memory', rawKind: 'preference', scope: 'example', proposalId: null, hash: 'f6a1b2c3d4e5', forced: false, status: 'example' },
        },
      ]
    : [
        {
          id: 'ex-weekly-report',
          kind: 'playbook',
          subkind: 'template',
          title: 'Weekly update · Lead with blockers and risks',
          summary: 'Keeps product, ops and engineering updates crisp so leads see what needs help in 30 seconds.',
          body: 'Format the weekly update in 3 sections:\n1. **Blockers & risks** (max 3; include owner and due date, or "None").\n2. **Key outcomes** (results only, one line each).\n3. **Top 3 priorities next week** (ordered with clear done criteria).\n\nKeep under 250 words and expand internal acronyms on first use.',
          category: 'doc',
          tier: 'T2',
          tierDetail: 'before/after reviewed',
          reuses: 11,
          reusesTotal: 19,
          lastUsedAt: iso(1),
          updatedAt: iso(3),
          evidenceCount: 3,
          evidence: [{ session: 'demo-doc-01', signal: 'S2', step: 2 }],
          beforeAfter: {
            before: 'Had several meetings this week, kept moving the launch page forward, and reviewed some competitors.',
            after: '1. Blocker: legal disclaimer copy pending; slips launch by 1 day if unresolved by Wed.\n2. Outcomes: finalized hero concept B; locked 5 channel slots.\n3. Next week: freeze copy Tue, QA tracking Thu, ship Fri.',
          },
          shareReady: true,
          shareReason: 'Reviewed with a before/after case and reused frequently',
          audit: { storageKind: 'skill', rawKind: 'template', scope: 'example', proposalId: 'p-demo-01', hash: 'a1b2c3d4e5f6', forced: false, status: 'example' },
        },
        {
          id: 'ex-contract-check',
          kind: 'playbook',
          subkind: 'checklist',
          title: 'Vendor contract 5-point pre-review',
          summary: 'Quick pre-screen for ops/legal before formal sign-off.',
          body: 'Check 5 areas in a table (Clause / Quote / Risk / Suggested edit): payment milestones, auto-renewal, liability symmetry, IP & data ownership, confidentiality.',
          category: 'review',
          tier: 'T2',
          tierDetail: 'before/after reviewed',
          reuses: 6,
          reusesTotal: 9,
          lastUsedAt: iso(2),
          updatedAt: iso(6),
          evidenceCount: 2,
          evidence: [{ session: 'demo-legal-01', signal: 'S2', step: 3 }],
          beforeAfter: {
            before: 'The contract looks standard overall; pay attention to confidentiality.',
            after: '[High] §8.2 auto-renews for 1 year unless cancelled 60 days prior. Suggest requiring written renewal.',
          },
          shareReady: true,
          shareReason: 'Includes real before/after example',
          audit: { storageKind: 'skill', rawKind: 'checklist', scope: 'example', proposalId: 'p-demo-02', hash: 'b2c3d4e5f6a1', forced: false, status: 'example' },
        },
        {
          id: 'ex-precommit',
          kind: 'playbook',
          subkind: 'skill',
          title: 'precommit · Three checks before every commit',
          summary: 'Full test run, secret/path disclosure check, and version alignment.',
          body: 'Before committing: run full tests, run the disclosure regex check, and confirm all workspace packages share the same version.',
          category: 'dev',
          tier: 'T3',
          tierDetail: 'replay passed · 3 runs',
          reuses: 8,
          reusesTotal: 14,
          lastUsedAt: iso(0),
          updatedAt: iso(5),
          evidenceCount: 2,
          evidence: [{ session: 'demo-dev-01', signal: 'S1', step: 1 }],
          beforeAfter: null,
          shareReady: true,
          shareReason: 'Passed replay verification',
          audit: { storageKind: 'skill', rawKind: 'skill', scope: 'example', proposalId: 'p-demo-03', hash: 'c3d4e5f6a1b2', forced: false, status: 'example' },
        },
        {
          id: 'ex-no-jargon',
          kind: 'rule',
          subkind: 'rule',
          title: 'Avoid unexplained internal acronyms in external replies',
          summary: 'Translate internal codenames into plain language for customers and partner teams.',
          body: 'When drafting for customers or non-technical teams, never leave internal acronyms unexplained; replace them with plain wording and state the concrete next timestamp.',
          when: 'Customer-facing replies and cross-team announcements',
          notWhen: 'Internal engineering logs or code comments',
          category: 'comms',
          tier: 'T1',
          tierDetail: 'seen in 4 sessions',
          reuses: 7,
          reusesTotal: 7,
          lastUsedAt: iso(1),
          updatedAt: iso(4),
          evidenceCount: 4,
          evidence: [{ session: 'demo-comms-01', signal: 'S2', step: 1 }],
          beforeAfter: null,
          shareReady: true,
          shareReason: 'Repeated in 4 sessions; ready to share',
          audit: { storageKind: 'memory', rawKind: 'rule', scope: 'example', proposalId: 'p-demo-04', hash: 'd4e5f6a1b2c3', forced: false, status: 'example' },
        },
      ]

  for (const a of assets) {
    a.copyPrompt = buildCopyPrompt(a.title, a.body, a.kind, locale, { when: a.when ?? '', notWhen: a.notWhen ?? '' })
  }

  const pending: PendingAssetView[] = zh
    ? [
        {
          id: 'ex-p-1',
          sourceType: 'signal',
          kind: 'rule',
          title: '报价单给客户前必须同时注明“含税价”与“有效期”',
          body: '起草对外报价说明或邮件时，必须在金额旁明确标注是否含税及税率，并在文末写明报价有效期（默认 15 个自然日），避免客户误解。',
          category: 'comms',
          reason: '你在 3 次不同对话里都提醒了 AI 补上含税和有效期',
          tier: 'T1',
          tool: 'workbuddy',
          signalType: 'S2',
          createdAt: iso(0),
          evidence: [{ session: 'demo-sales-01', signal: 'S2', step: 2 }, { session: 'demo-sales-02', signal: 'S2', step: 1 }],
          beforeAfter: {
            before: '本次年度服务报价为 48,000 元，期待与贵司合作。',
            after: '本次年度服务报价为 48,000 元（含 6% 增值税专票），本报价自发出之日起 15 个自然日内有效。',
          },
          batchId: 'b-demo-01',
          commandHint: 'nebis import --file draft.json --draft --write',
          draftProposal: { id: 'p-demo-quote', scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'high', kind: 'rule', claim: '起草对外报价说明或邮件时，必须明确标注是否含税及税率，并写明报价有效期。', evidence: [] },
        },
        {
          id: 'ex-p-2',
          sourceType: 'proposal',
          kind: 'rule',
          title: '生成数据分析结论时，必须先写样本量与统计口径',
          body: '输出数据汇总或汇报结论前，先在第一行注明时间窗口、样本总数和是否剔除异常值；缺少数据时写“未知”，不要用 0 替代。',
          category: 'review',
          reason: '来自待审提案，关联 2 次真实对话证据',
          tier: 'T1',
          tool: 'ai-assistant',
          signalType: 'S2',
          createdAt: iso(1),
          evidence: [{ session: 'demo-bi-01', signal: 'S2', step: 1 }],
          beforeAfter: null,
          batchId: 'b-demo-01',
          commandHint: 'nebis proposal accept p-demo-data',
          draftProposal: { id: 'p-demo-data', scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'medium', kind: 'rule', claim: '输出数据汇总结论前先注明时间窗口、样本总数与统计口径，缺失写未知不填 0。', evidence: [] },
        },
      ]
    : [
        {
          id: 'ex-p-1',
          sourceType: 'signal',
          kind: 'rule',
          title: 'Always state tax status and expiry on customer quotes',
          body: 'Every external quote or pricing email must state whether tax is included and include an explicit validity window (default 15 days).',
          category: 'comms',
          reason: 'You corrected the AI on tax & expiry in 3 separate sessions',
          tier: 'T1',
          tool: 'workbuddy',
          signalType: 'S2',
          createdAt: iso(0),
          evidence: [{ session: 'demo-sales-01', signal: 'S2', step: 2 }],
          beforeAfter: {
            before: 'Our annual service quote is $4,800.',
            after: 'Our annual service quote is $4,800 (excl. tax), valid for 15 calendar days.',
          },
          batchId: 'b-demo-01',
          commandHint: 'nebis import --file draft.json --draft --write',
          draftProposal: { id: 'p-demo-quote', scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'high', kind: 'rule', claim: 'Every external quote must state tax status and validity window.', evidence: [] },
        },
      ]

  const teamAssets: TeamAssetView[] = zh
    ? [
        {
          id: 'team-onboarding',
          kind: 'playbook',
          title: '新人入职首周学习计划模板',
          summary: 'HR 部门维护 · 按第 1 天 / 第 3 天 / 第 5 天列出目标与导师核对项。',
          body: '请根据岗位名称与直属导师，生成一份 5 天新人入职计划，包含每天核心目标、必读文档、需认识的关键同事及周五 15 分钟复盘问题。',
          category: 'doc',
          tier: 'T2',
          tierDetail: '团队已发布 · 复用 34 次',
          status: 'published',
        },
        {
          id: 'team-pr-review',
          kind: 'playbook',
          title: '跨团队 PR 评审回复模板',
          summary: '研发平台维护 · 区分“阻塞项 / 建议项 / 确认项”，减少无谓拉扯。',
          body: '评审 PR 时为每条评论加上前缀：[阻塞] 必须修改才能合入；[建议] 可选优化；[确认] 需要作者解释背景。优先肯定清晰的设计点。',
          category: 'dev',
          tier: 'T3',
          tierDetail: '实测通过 · 复用 27 次',
          status: 'published',
        },
      ]
    : [
        {
          id: 'team-pr-review',
          kind: 'playbook',
          title: 'Cross-team PR review template',
          summary: 'Platform team · Labels every comment as blocking, suggestion, or question.',
          body: 'Prefix every review comment with [blocking], [suggestion], or [question] to keep reviews crisp and respectful.',
          category: 'dev',
          tier: 'T3',
          tierDetail: 'replay passed · 27 reuses',
          status: 'published',
        },
      ]
  for (const t of teamAssets) {
    t.copyPrompt = buildCopyPrompt(t.title, t.body, t.kind, locale)
  }

  return {
    scope: 'project',
    locale,
    source: 'example',
    generatedAt: new Date(now).toISOString(),
    days: 30,
    projectName: zh ? '示例工作区' : 'Sample workspace',
    summary: {
      totalAssets: assets.length,
      rules: assets.filter((a) => a.kind === 'rule').length,
      playbooks: assets.filter((a) => a.kind === 'playbook').length,
      reusesInWindow: assets.reduce((s, a) => s + a.reuses, 0),
      reusesTotal: assets.reduce((s, a) => s + a.reusesTotal, 0),
      pendingCount: pending.length,
      teamCount: teamAssets.length,
      verifiedCount: assets.filter((a) => a.tier !== 'T0').length,
      generatedSkipped: 0,
    },
    assets,
    pending,
    team: { configured: true, usable: true, assets: teamAssets },
    health: {
      scope: 'project',
      window: { days: 30, start: new Date(now - 30 * 86_400_000).toISOString(), end: new Date(now).toISOString() },
      days: 30,
      totalSkills: assets.length,
      issueCount: 0,
      issues: [],
      warnings: [],
      note: zh ? '示例数据无已知健康告警。' : 'Sample data has no health alerts.',
    },
    conflicts: {
      scope: 'project',
      total: 0,
      count: 0,
      items: [],
      warnings: [],
      note: zh ? '示例数据无已知冲突。' : 'Sample data has no known conflicts.',
    },
    governance: {
      team: {
        configured: true,
        usable: true,
        chain: ['example-team'],
        mandatoryCount: 1,
        revokedCount: 0,
        requireDigest: true,
        requireSignature: false,
        requireIsolation: true,
      },
      channels: {
        capture: { captured: 18, dropped: 0, total: 18, successRate: 1 },
        recall: { sessionsWithCapture: 12, sessionsWithRecall: 10, usageEvents: 55, injectionRate: 0.8333 },
      },
      ineffectiveSkills: [],
    },
    controlPlane: {
      preset: 'balanced',
      enforcementTier: 'tier0-admission-only',
      pinnedSkills: 1,
      quarantinedSkills: 1,
      observedViolations: 1,
      skills: [
        {
          name: 'weekly-check',
          scope: 'project',
          admission: 'admitted',
          lockStatus: 'verified',
          capabilityStatus: 'restricted-baseline',
          deterministicDeps: 1,
          heuristicDeps: 0,
          runtimeConformance: 'unobserved',
          advisoryCount: 0,
          quarantined: false,
          quarantineReason: null,
        },
        {
          name: 'release-helper',
          scope: 'project',
          admission: 'denied',
          lockStatus: 'drifted',
          capabilityStatus: 'denied',
          deterministicDeps: 0,
          heuristicDeps: 1,
          runtimeConformance: 'observed-violation',
          advisoryCount: 1,
          quarantined: true,
          quarantineReason: zh
            ? '示例：检测到未声明的外部写入'
            : 'Sample: undeclared external write detected',
        },
      ],
    },
    audit: {
      version: VERSION,
      storePath: '(example preview)',
      storeExists: false,
      batch: { id: 'b-demo-01', records: 5, learnable: pending.length, attempts: 0, ageHours: 4 },
      usageRows: 55,
      memorySkillReads: 12,
      queueTokensIn: 184200,
      queueTokensOut: 29400,
      queueRecords: 18,
      mergedProposals: 5,
    },
    auditEntries: [],
    decaySuggestions: [],
    governanceHistory: { memory: [], policies: [] },
    warnings: [],
    note: zh
      ? '当前展示的是内置示例数据（非真实存储），用于演示研发与职能部门的资产库体验。'
      : 'Built-in sample data (not your real store) demonstrating both engineering and non-engineering workflows.',
  }
}

function safeJsonForHtml(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}


export interface RenderAssetsOptions {
  exampleView?: AssetViewPayload | null
  realView?: AssetViewPayload | null
}

export function renderAssetsHtml(view: AssetViewPayload, { exampleView = null, realView = null }: RenderAssetsOptions = {}): string {
  const locale = view.locale === 'zh' ? 'zh' : 'en'
  const zh = locale === 'zh'
  const isExample = view.source === 'example'
  const emptyReal = { ...view, source: 'store', assets: [], pending: [], team: { configured: false, usable: false, assets: [] }, health: { scope: view.scope, window: view.health?.window ?? null, days: view.days, totalSkills: 0, issueCount: 0, issues: [], warnings: [], note: '' }, conflicts: { scope: view.scope, total: 0, count: 0, items: [], warnings: [], note: '' }, governance: { team: { configured: false, usable: false, chain: [], mandatoryCount: 0, revokedCount: 0, requireDigest: false, requireSignature: false, requireIsolation: false }, channels: { capture: { captured: 0, dropped: 0, total: 0, successRate: null }, recall: { sessionsWithCapture: 0, sessionsWithRecall: 0, usageEvents: 0, injectionRate: null } }, ineffectiveSkills: [] }, controlPlane: { preset: 'balanced', enforcementTier: 'tier0-admission-only', pinnedSkills: 0, quarantinedSkills: 0, observedViolations: 0, skills: [] }, auditEntries: [], decaySuggestions: [], governanceHistory: { memory: [], policies: [] }, summary: { totalAssets: 0, rules: 0, playbooks: 0, reusesInWindow: 0, reusesTotal: 0, pendingCount: 0, teamCount: 0, verifiedCount: 0, generatedSkipped: 0 } }
  // `--examples` renders a shareable page. Embedding the real store in it (the
  // old behaviour, via `realView`) leaked real claims, pending proposals and
  // internal paths into the HTML even though the initial tab was the example.
  // The example page starts with an empty real store; a bridge page reloads the
  // real data over the API when the user switches tabs.
  const bundle = {
    initialMode: isExample ? 'example' : 'real',
    real: isExample ? emptyReal : view,
    example: isExample ? view : (exampleView ?? exampleAssetView(locale)),
  }
  const t = (z: string, e: string) => (zh ? z : e)
  const clientJs = buildAssetsClientJs({ iconDataUri: ICON_DATA_URI, parseTagInputValue, isExpiredOn })
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">
<link rel="icon" type="image/svg+xml" href="${ICON_DATA_URI}">
<title>nebis · ${t('AI 资产库', 'AI Asset Library')}</title>
<style>${ASSETS_CSS}</style>
</head>
<body>
<div id="example-banner" class="banner hidden"></div>
<main id="app" class="wrap"></main>

${renderAssetsModals(t)}

<script type="application/json" id="nebis-data">${safeJsonForHtml(bundle)}</script>
<script>${clientJs}</script>
</body>
</html>
`
}

export interface SaveAssetsOptions extends RenderAssetsOptions {
  file?: string | null
}

export function saveAssetsHtml(view: AssetViewPayload, cwd: string, { file: targetFile = null, exampleView = null, realView = null }: SaveAssetsOptions = {}): { path: string; bytes: number } {
  const html = renderAssetsHtml(view, { exampleView, realView })
  if (targetFile) {
    const resolved = path.resolve(cwd, targetFile)
    fs.mkdirSync(path.dirname(resolved), { recursive: true })
    fs.writeFileSync(resolved, html, { mode: 0o600 })
    return { path: resolved, bytes: Buffer.byteLength(html) }
  }
  const dir = layout(view.scope, { cwd }).reports
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `assets-${view.generatedAt.slice(0, 10)}-${randomUUID().slice(0, 8)}.html`)
  fs.writeFileSync(file, html, { flag: 'wx', mode: 0o600 })
  return { path: file, bytes: Buffer.byteLength(html) }
}

export function cmdUi(flags: CliFlags, args: string[], cwd: string) {
  if (args.length || flags.rollback || flags.apply || flags.uninstall || (flags.html && flags.json && !flags.write) || (flags.file && !flags.write)) {
    die('ui accepts [--html] [--write [--file <path>]] [--examples] [--days <n>] [--locale en|zh] [--json]', 2)
  }
  const locale = resolveLocale(flags.locale)
  const zh = locale === 'zh'
  const days = Number(flags.days ?? 30)
  assertDays(days, 'ui')
  const scope = resolvedScope(flags, cwd)

  const realView = buildAssetView(scope, cwd, { days, locale })
  const view = flags.examples ? { ...exampleAssetView(locale), scope } : realView

  if (flags.write) {
    const written = saveAssetsHtml(view, cwd, { file: flags.file ?? null, realView })
    if (flags.json) return out({ ...view, written }, true)
    const msg = zh
      ? `已生成离线资产页：${oneLine(written.path)}（${written.bytes} 字节）\n用浏览器打开：open "${written.path}"`
      : `Saved offline asset page: ${oneLine(written.path)} (${written.bytes} bytes)`
    return out({ ...view, written }, false, msg)
  }

  if (flags.html) {
    process.stdout.write(renderAssetsHtml(view, { realView }))
    return
  }

  if (flags.json) return out(view, true)

  const s = view.summary
  const lines = zh
    ? [
        `nebis · AI 资产库（${view.source === 'example' ? '示例数据' : (scope === 'project' ? '项目库' : '个人库')} · ${view.projectName}）`,
        `已沉淀 ${s.totalAssets} 条资产（${s.rules} 条经验 · ${s.playbooks} 个模板）· 近 ${days} 天复用 ${s.reusesInWindow} 次 · 待沉淀 ${s.pendingCount} 条`,
        `健康告警 ${view.health?.issueCount ?? 0} 条 · 规则冲突 ${view.conflicts?.total ?? 0} 条`,
        s.teamCount > 0 ? `团队可用资产：${s.teamCount} 条` : '团队资产目录：未配置或暂无条目',
        '运行 `nebis ui --write` 生成可交互的离线 HTML 资产页（加 `--examples` 查看研发+职能完整示例）。',
      ]
    : [
        `nebis · AI Asset Library (${view.source === 'example' ? 'example' : scope} · ${view.projectName})`,
        `${s.totalAssets} saved assets (${s.rules} rules, ${s.playbooks} playbooks) · ${s.reusesInWindow} reuses in ${days}d · ${s.pendingCount} to capture`,
        `${view.health?.issueCount ?? 0} health alert(s) · ${view.conflicts?.total ?? 0} rule conflict(s)`,
        s.teamCount > 0 ? `Team assets: ${s.teamCount}` : 'Team catalog: not configured or empty',
        'Run `nebis ui --write` to save the offline interactive HTML page (add `--examples` for sample data).',
      ]
  return out(view, false, lines.join('\n'))
}
