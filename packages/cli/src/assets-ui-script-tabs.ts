/**
 * Client-side tab renderers for the offline asset library.
 */
interface GovernPreviewEntry {
  id?: string
  action?: string
  reason?: string
  at?: string
  reasonCodes?: string[]
}

interface GovernPreviewBase {
  previous?: Array<GovernPreviewEntry | null>
  before?: Array<{ id?: string; text?: string }>
  after?: Array<{ id?: string; text?: string }>
  risk?: string
  next?: string
  reviewToken?: string
}

interface GovernPreviewInput {
  id?: string
  action?: string
  reason?: string
}

interface GovernPreviewLabels {
  beforeLabel: string
  afterLabel: string
  governReason: string
}

export function governPreviewLines(base: GovernPreviewBase, input: GovernPreviewInput, T: GovernPreviewLabels, locale: string) {
  var preview = base || {};
  var request = input || {};
  var zh = locale === 'zh';
  var lines: string[] = [];
  if (request.action || request.id || request.reason) {
    lines.push((zh ? '操作：' : 'Action: ') + [request.action || '—', request.id || '—'].join(' · ') +
      (request.reason ? ' · ' + T.governReason + ': ' + request.reason : ''));
  }
  if (Array.isArray(preview.previous)) {
    preview.previous.forEach(function (previous: GovernPreviewEntry | null) {
      if (previous && typeof previous === 'object') {
        var details: string[] = [];
        if (previous.action) details.push(previous.action);
        if (previous.reason) details.push(T.governReason + ': ' + previous.reason);
        if (previous.at) details.push(String(previous.at));
        if (Array.isArray(previous.reasonCodes) && previous.reasonCodes.length) details.push(previous.reasonCodes.join('+'));
        lines.push((zh ? '当前策略：' : 'Previous policy: ') + (previous.id || request.id || '—') +
          (details.length ? ' · ' + details.join(' · ') : ''));
      } else {
        lines.push((zh ? '当前策略：' : 'Previous policy: ') + (zh ? '无（写入后生效）' : 'none (will apply on write)'));
      }
    });
  }
  if (preview.before) lines.push(T.beforeLabel + ': ' + (preview.before[0] && preview.before[0].text ? preview.before[0].text : ''));
  if (preview.after) lines.push(T.afterLabel + ': ' + (preview.after[0] && preview.after[0].text ? preview.after[0].text : '—'));
  if (preview.risk) lines.push('risk: ' + preview.risk);
  if (preview.next) lines.push(String(preview.next));
  lines.push('reviewToken: ' + (preview.reviewToken || '—'));
  return lines;
}

export const ASSETS_CLIENT_TABS = `
  var governPreviewLines = ${governPreviewLines.toString()};
  function renderAssetCard(asset) {
    var isOpen = Boolean(state.openIds[asset.id]);
    var card = el('article', { class: 'card' + (isOpen ? ' open' : '') });

    var badges = [
      el('span', { class: 'badge kind-' + asset.kind, text: asset.kind === 'playbook' ? T.kindPlaybook : T.kindRule }),
      el('span', { class: 'badge ' + asset.tier, text: (T.tiers[asset.tier] || asset.tier) + (asset.tierDetail && asset.tierDetail !== T.tiers[asset.tier] ? ' · ' + asset.tierDetail : '') }),
      asset.isPreviewDraft ? el('span', { class: 'badge draft', text: T.previewDraft }) : null,
      el('span', { text: T.cats[asset.category] || asset.category }),
      el('span', { text: T.reuseFmt(asset.reusesTotal, relDate(asset.lastUsedAt)) }),
    ];

    var head = el('div', { class: 'card-head' }, [
      el('div', { class: 'card-main' }, [
        el('h3', { class: 'card-title', text: asset.title }),
        asset.summary && asset.summary !== asset.title ? el('p', { class: 'card-summary', text: asset.summary }) : null,
        el('div', { class: 'meta-row' }, badges),
        renderBounds(asset),
      ]),
      el('div', { class: 'card-actions' }, [
        el('button', { class: 'soft sm', text: T.copyAi, onClick: function () { copyText(asset.copyPrompt || makeCopyPrompt(asset.title, asset.body, asset.kind, asset)); } }),
        el('button', { class: 'sm', text: isOpen ? T.collapse + ' ▴' : T.details + ' ▾', onClick: function () { state.openIds[asset.id] = !isOpen; render(); } }),
      ]),
    ]);

    var evText = asset.evidence && asset.evidence.length
      ? asset.evidence.map(function (e) { return (e.signal || 'S?') + ' · ' + (e.session || 'unknown'); }).join(', ')
      : T.noEvidence;

    var auditItems = [
      'id: ' + asset.id,
      'tier: ' + asset.tier,
      'state: ' + (asset.knowledgeState ? asset.knowledgeState.state : '—'),
      'verification: ' + (asset.knowledgeState && asset.knowledgeState.verification
        ? asset.knowledgeState.verification.level + (asset.knowledgeState.verification.verified ? ' (verified)' : ' (unverified)')
        : '—'),
      'kind: ' + (asset.audit ? asset.audit.storageKind : asset.kind),
      'hash: ' + (asset.audit && asset.audit.hash ? asset.audit.hash : '—'),
      'proposal: ' + (asset.audit && asset.audit.proposalId ? asset.audit.proposalId : '—'),
      'updated: ' + (asset.updatedAt ? asset.updatedAt.slice(0, 10) : '—'),
    ];

    var detailActions = [
      el('button', { class: 'sm', text: T.teamCopyCard, onClick: function () { copyText(makeShareMarkdown(asset)); } }),
      el('button', { class: 'sm', text: T.downloadDraft, onClick: function () {
        var fname = (asset.id || 'asset').replace(/[^a-zA-Z0-9_-]/g, '_') + '.json';
        var payload = {
          scope: asset.kind === 'playbook' ? 'skill' : 'memory',
          kind: asset.kind === 'playbook' ? 'playbook' : (asset.subkind || 'rule'),
          title: asset.title,
          claim: asset.body,
          body: asset.body,
          tool: 'ui-manual',
        };
        if (asset.kind !== 'playbook') {
          if (asset.when) payload.when = asset.when;
          if (asset.notWhen) payload.notWhen = asset.notWhen;
          if (asset.tags && asset.tags.length) payload.tags = asset.tags;
          if (asset.validUntil) payload.validUntil = asset.validUntil;
        }
        if (asset.beforeAfter) {
          payload.beforeAfter = asset.beforeAfter;
          if (asset.kind === 'playbook') payload.verification = 'before-after';
        }
        downloadJson(fname, payload);
        showToast(locale === 'zh' ? '已下载 ' + fname + '，可用 nebis import --file ' + fname + ' --draft --write 落盘' : 'Downloaded ' + fname + ' — run: nebis import --file ' + fname + ' --draft --write');
      } }),
    ];
    if (asset.isPreviewDraft) {
      detailActions.push(el('button', { class: 'sm ghost', text: T.removeDraft, onClick: function () {
        var d = cur();
        var idx = d.assets.indexOf(asset);
        if (idx >= 0) {
          d.assets.splice(idx, 1);
          render();
          showToast(T.toastRemoved, function () { d.assets.splice(idx, 0, asset); render(); });
        }
      } }));
    }

    var detail = el('div', { class: 'card-detail' }, [
      el('div', { class: 'body-box', text: asset.body }),
      renderBeforeAfter(asset.beforeAfter),
      renderVersionPanel(asset),
      el('div', { class: 'meta-row', style: 'margin-bottom: 10px;' }, [
        el('strong', { text: T.evidenceTitle + '：', style: 'color: var(--muted);' }),
        el('span', { text: evText }),
      ]),
      el('div', { class: 'card-actions', style: 'margin-bottom: 8px;' }, detailActions),
      el('details', { class: 'audit-drawer' }, [
        el('summary', { text: T.auditSummary }),
        el('div', { class: 'audit-grid' }, auditItems.map(function (s) { return el('div', { text: s }); })),
      ]),
    ]);

    card.appendChild(head);
    card.appendChild(detail);
    return card;
  }

  function renderAssetsTab(d) {
    var container = el('div');
    var catKeys = ['all', 'dev', 'doc', 'review', 'comms', 'general'];
    var pills = el('div', { class: 'pills' }, catKeys.map(function (c) {
      return el('button', {
        class: 'pill' + (state.cat === c ? ' active' : ''),
        text: T.cats[c],
        onClick: function () { state.cat = c; render(); },
      });
    }));

    var kindSel = el('select', { class: 'select-sm', onChange: function (e) { state.kind = e.target.value; render(); } },
      ['all', 'rule', 'playbook'].map(function (k) {
        var opt = el('option', { value: k, text: T.kinds[k] });
        if (state.kind === k) opt.selected = true;
        return opt;
      })
    );

    var search = el('input', {
      id: 'asset-search',
      class: 'search-input',
      type: 'search',
      placeholder: T.searchPh,
      value: state.query,
      onInput: function (e) { state.query = e.target.value; render(); },
    });

    container.appendChild(el('div', { class: 'toolbar' }, [
      pills,
      el('div', { class: 'search-wrap' }, [kindSel, search]),
    ]));

    var q = state.query.trim().toLowerCase();
    var filtered = d.assets.filter(function (a) {
      if (state.cat !== 'all' && a.category !== state.cat) return false;
      if (state.kind !== 'all' && a.kind !== state.kind) return false;
      if (q && (a.title + ' ' + a.body + ' ' + (a.summary || '') + ' ' + (a.when || '') + ' ' + (a.notWhen || '') + ' ' + (a.validUntil || '') + ' ' + (a.tags ? a.tags.join(' ') : '')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });

    if (!filtered.length) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.emptyAssetsTitle }),
        el('p', { text: T.emptyAssetsDesc }),
        mode === 'real' ? el('button', { class: 'soft', text: T.switchToExample, onClick: function () { mode = 'example'; render(); } }) : null,
      ]));
      return container;
    }

    var list = el('div', { class: 'list' }, filtered.map(renderAssetCard));
    container.appendChild(list);
    return container;
  }

  function renderPendingTab(d) {
    var container = el('div');
    var topBar = el('div', { class: 'toolbar' }, [
      el('div', { class: 'meta-row', text: T.statPendingSub }),
      el('div', { class: 'card-actions' }, [
        el('button', { class: 'sm', text: T.importBtn, onClick: function () { openModal('modal-import'); } }),
        el('button', { class: 'primary sm', text: T.addManual, onClick: function () { openModal('modal-manual'); } }),
      ]),
    ]);
    container.appendChild(topBar);

    var items = d.pending.filter(function (p) { return !state.deferredIds[p.id]; });
    var deferred = d.pending.filter(function (p) { return state.deferredIds[p.id]; });
    var ordered = items.concat(deferred);

    if (!ordered.length) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.emptyPendingTitle }),
        el('p', { text: T.emptyPendingDesc }),
      ]));
      return container;
    }

    var list = el('div', { class: 'list' }, ordered.map(function (item) {
      var isLockedProposal = Boolean(bridge() && item.sourceType === 'proposal');
      var titleInput = el('input', { value: item.title, readonly: isLockedProposal ? 'readonly' : null });
      var bodyInput = el('textarea', { readonly: isLockedProposal ? 'readonly' : null });
      bodyInput.value = item.body;
      if (!isLockedProposal) {
        titleInput.addEventListener('input', function () { item.title = titleInput.value; });
        bodyInput.addEventListener('input', function () { item.body = bodyInput.value; });
      }

      var isDeferred = Boolean(state.deferredIds[item.id]);
      var meta = [
        el('span', { class: 'badge kind-' + item.kind, text: item.kind === 'playbook' ? T.kindPlaybook : T.kindRule }),
        el('span', { class: 'badge ' + item.tier, text: T.tiers[item.tier] || item.tier }),
        item.tool ? el('span', { text: item.tool }) : null,
        item.signalType ? el('span', { text: item.signalType }) : null,
        item.createdAt ? el('span', { text: relDate(item.createdAt) }) : null,
      ];

      var acceptBtn = null;
      var dismissBtn = null;
      var accept = function () {
        var b = bridge();
        if (b && item.sourceType === 'proposal') {
          if (acceptBtn) acceptBtn.disabled = true;
          b.accept(item.id).then(function (res) {
            var refreshed = Boolean(res && res.memoryRefreshed && res.memoryRefreshed.written);
            showToast(refreshed ? T.acceptRefreshed : T.acceptNoExport);
            syncFromBridge();
          }).catch(function (err) {
            if (acceptBtn) acceptBtn.disabled = false;
            showToast((locale === 'zh' ? '采纳失败：' : 'Accept failed: ') + err.message);
          });
          return;
        }
        if (b && item.sourceType === 'signal') {
          if (acceptBtn) acceptBtn.disabled = true;
          var sigPayload = {
            scope: item.kind === 'playbook' ? 'skill' : 'memory',
            kind: item.kind === 'playbook' ? 'playbook' : 'rule',
            title: item.title,
            claim: item.body,
            body: item.body,
            tool: item.tool || 'ui-bridge',
            beforeAfter: item.beforeAfter || undefined,
          };
          if (item.kind !== 'playbook') {
            if (item.when) sigPayload.when = item.when;
            if (item.notWhen) sigPayload.notWhen = item.notWhen;
            if (item.tags && item.tags.length) sigPayload.tags = item.tags;
            if (item.validUntil) sigPayload.validUntil = item.validUntil;
          }
          b.capture(sigPayload).then(function () {
            showToast(locale === 'zh' ? '已生成待审提案并写入 .nebis/' : 'Saved as pending proposal in .nebis/');
            syncFromBridge();
          }).catch(function (err) {
            if (acceptBtn) acceptBtn.disabled = false;
            showToast((locale === 'zh' ? '写入失败：' : 'Write failed: ') + err.message);
          });
          return;
        }
        var idx = d.pending.indexOf(item);
        if (idx < 0) return;
        d.pending.splice(idx, 1);
        var newAsset = {
          id: 'preview-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
          kind: item.kind,
          subkind: 'rule',
          title: item.title.trim() || item.body.slice(0, 48),
          summary: item.body.trim().slice(0, 140),
          body: item.body.trim(),
          category: item.category || 'general',
          tier: item.beforeAfter ? 'T2' : item.tier,
          tierDetail: item.beforeAfter ? T.tiers.T2 : (T.tiers[item.tier] || item.tier),
          reuses: 0,
          reusesTotal: 0,
          lastUsedAt: null,
          updatedAt: new Date().toISOString(),
          evidenceCount: (item.evidence || []).length,
          evidence: item.evidence || [],
          beforeAfter: item.beforeAfter || null,
          shareReady: false,
          shareReason: '',
          copyPrompt: makeCopyPrompt(item.title, item.body, item.kind, item),
          isPreviewDraft: true,
          audit: { storageKind: item.kind === 'playbook' ? 'skill' : 'memory', scope: d.scope, proposalId: item.id, hash: 'preview' },
        };
        if (item.when) newAsset.when = item.when;
        if (item.notWhen) newAsset.notWhen = item.notWhen;
        if (item.tags && item.tags.length) newAsset.tags = item.tags;
        if (item.validUntil) newAsset.validUntil = item.validUntil;
        d.assets.unshift(newAsset);
        render();
        showToast(T.toastAdded, function () {
          var aIdx = d.assets.indexOf(newAsset);
          if (aIdx >= 0) d.assets.splice(aIdx, 1);
          d.pending.splice(idx, 0, item);
          render();
          showToast(T.toastUndone);
        });
      };

      var dismiss = function () {
        var b = bridge();
        if (b && item.sourceType === 'proposal') {
          if (dismissBtn) dismissBtn.disabled = true;
          b.reject(item.id, 'dismissed in UI').then(function () {
            showToast(T.toastRemoved);
            syncFromBridge();
          }).catch(function (err) {
            if (dismissBtn) dismissBtn.disabled = false;
            showToast((locale === 'zh' ? '拒绝失败：' : 'Reject failed: ') + err.message);
          });
          return;
        }
        var idx = d.pending.indexOf(item);
        if (idx < 0) return;
        d.pending.splice(idx, 1);
        render();
        showToast(T.toastRemoved, function () {
          d.pending.splice(idx, 0, item);
          render();
          showToast(T.toastUndone);
        });
      };

      var leftBtns = [
        item.sourceType === 'signal' ? el('button', { class: 'sm', text: T.askAiRefine, onClick: function () { copyText(makeRefinePrompt(item)); } }) : null,
        item.commandHint ? el('button', { class: 'sm ghost', text: T.copyCmd, onClick: function () { copyText(item.commandHint); } }) : null,
        el('button', { class: 'sm ghost', text: T.downloadDraft, onClick: function () {
          var draft = clone(item.draftProposal || { id: item.id, scope: 'memory', action: 'add', target: 'memory.jsonl' });
          draft.claim = item.body;
          if (item.kind !== 'playbook') {
            if (item.when) draft.when = item.when;
            if (item.notWhen) draft.notWhen = item.notWhen;
            if (item.tags && item.tags.length) draft.tags = item.tags;
            if (item.validUntil) draft.validUntil = item.validUntil;
          }
          downloadJson((item.id || 'proposal').replace(/[^a-zA-Z0-9_-]/g, '_') + '.json', draft);
        } }),
      ];

      dismissBtn = el('button', { class: 'sm ghost', text: T.dismissBtn, onClick: dismiss });
      acceptBtn = el('button', { class: 'primary sm', text: T.acceptBtn, onClick: accept });
      var rightBtns = [
        dismissBtn,
        !isDeferred ? el('button', { class: 'sm', text: T.deferBtn, onClick: function () { state.deferredIds[item.id] = true; render(); } }) : null,
        acceptBtn,
      ];

      var boundsEl = renderBounds(item);
      return el('article', { class: 'card', style: isDeferred ? 'opacity: 0.7;' : '' }, [
        el('div', { class: 'reason-bar', text: item.reason }),
        el('div', { class: 'meta-row', style: 'margin-bottom: 10px;' }, meta),
        boundsEl,
        isLockedProposal ? el('div', { class: 'readonly-note', style: 'margin-top: 8px;', text: T.proposalLockedNote }) : null,
        el('div', { class: 'field', style: boundsEl && !isLockedProposal ? 'margin-top: 10px;' : '' }, [el('label', { text: T.titleLabel }), titleInput]),
        el('div', { class: 'field' }, [el('label', { text: T.bodyLabel }), bodyInput]),
        renderBeforeAfter(item.beforeAfter),
        el('div', { class: 'pending-footer' }, [
          el('div', { class: 'card-actions' }, leftBtns),
          el('div', { class: 'card-actions' }, rightBtns),
        ]),
      ]);
    }));

    container.appendChild(list);
    return container;
  }

  function renderGovernanceSection(d) {
    var gov = d.governance || null;
    if (!gov) return null;
    var team = gov.team || {};
    var ch = gov.channels || {};
    var cap = ch.capture || {};
    var rec = ch.recall || {};
    var pendingTx = gov.pendingTransaction || null;
    var ineff = Array.isArray(gov.ineffectiveSkills) ? gov.ineffectiveSkills : [];
    var pct = function (v) { return typeof v === 'number' ? Math.round(v * 100) + '%' : '—'; };

    var cards = [];
    var teamBadges = [];
    if (team.requireIsolation) teamBadges.push(el('span', { class: 'badge T3', text: locale === 'zh' ? '隔离强制' : 'isolation' }));
    if (team.requireDigest) teamBadges.push(el('span', { class: 'badge T3', text: locale === 'zh' ? '摘要锁定' : 'digest' }));
    if (team.requireSignature) teamBadges.push(el('span', { class: 'badge T3', text: locale === 'zh' ? 'Ed25519 验签' : 'signature' }));
    var mb = team.mandatoryBudget || null;
    var mbOver = Boolean(mb && Array.isArray(mb.exceeded) && mb.exceeded.length > 0);
    if (mbOver) teamBadges.push(el('span', { class: 'badge T0', text: locale === 'zh' ? '强制预算超限' : 'mandatory budget exceeded' }));
    var chainText = Array.isArray(team.chain) && team.chain.length
      ? team.chain.join(' → ')
      : (team.configured ? (team.usable ? 'configured' : 'unusable') : (locale === 'zh' ? '未配置团队源（个人/项目模式）' : 'No team source (local mode)'));
    var teamMeta = teamBadges.concat([
      el('span', { text: (locale === 'zh' ? '强制策略 ' : 'mandatory ') + (team.mandatoryCount || 0) + (mb ? '/' + mb.maxItems : '') }),
      el('span', { text: (locale === 'zh' ? '已撤销 ' : 'revoked ') + (team.revokedCount || 0) }),
    ]);
    if (team.policyHash) {
      teamMeta.push(el('span', { text: 'policy ' + String(team.policyHash).slice(0, 12) }));
    }
    cards.push(el('article', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('div', { class: 'card-main' }, [
          el('h3', { class: 'card-title', text: locale === 'zh' ? '团队策略与供应链状态' : 'Team Policy & Supply Chain' }),
          el('p', { class: 'card-summary', text: chainText }),
          el('div', { class: 'meta-row' }, teamMeta),
        ]),
      ]),
    ]));

    if (pendingTx) {
      cards.push(el('article', { class: 'card' }, [
        el('div', { class: 'card-head' }, [
          el('div', { class: 'card-main' }, [
            el('h3', { class: 'card-title', text: locale === 'zh' ? '存储事务告警（.tx/active.json）' : 'Store Transaction Alert (.tx/active.json)' }),
            el('p', {
              class: 'card-summary',
              text: pendingTx.status === 'corrupted'
                ? (locale === 'zh' ? '事务日志已损坏，写入已自动阻断：' : 'Transaction journal corrupted; writes blocked: ') + (pendingTx.detail || '')
                : (locale === 'zh' ? '存在未完成事务 ' : 'Unfinished transaction ') + (pendingTx.txId || '') + ' (' + pendingTx.status + ')',
            }),
          ]),
        ]),
      ]));
    }

    cards.push(el('article', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('div', { class: 'card-main' }, [
          el('h3', { class: 'card-title', text: locale === 'zh' ? '采集与召回双通道健康度' : 'Capture vs Recall Channels' }),
          el('p', {
            class: 'card-summary',
            text: (locale === 'zh' ? '采集成功率 ' : 'Capture ') + pct(cap.successRate) +
              ' (' + (cap.captured || 0) + '/' + (cap.total || 0) + ', ' + (locale === 'zh' ? '丢弃 ' : 'dropped ') + (cap.dropped || 0) + ') · ' +
              (locale === 'zh' ? '召回注入率 ' : 'Recall injection ') + pct(rec.injectionRate) +
              ' (' + (rec.sessionsWithRecall || 0) + '/' + (rec.sessionsWithCapture || 0) + ' ' + (locale === 'zh' ? '会话' : 'sessions') + ')',
          }),
        ]),
      ]),
    ]));

    if (ineff.length) {
      cards.push(el('article', { class: 'card' }, [
        el('div', { class: 'card-head' }, [
          el('div', { class: 'card-main' }, [
            el('h3', { class: 'card-title', text: locale === 'zh' ? '负反馈降权技能（待复查）' : 'Negative-Feedback Demoted Skills' }),
            el('p', {
              class: 'card-summary',
              text: ineff.map(function (item) {
                return item.name + ' (×' + item.factor + ', ' + (item.flaggedSessions || 0) + '/' + (item.sessions || 0) + ')';
              }).join(' · '),
            }),
          ]),
        ]),
      ]));
    }

    var alertCount = ineff.length + (pendingTx ? 1 : 0) + (mbOver ? 1 : 0);
    return el('section', { style: 'margin-bottom: 24px;' }, [
      el('h2', { class: 'section-title' }, [
        locale === 'zh' ? '治理与通道概览' : 'Governance & Channels',
        el('span', { class: 'count-dot' + (alertCount ? ' alert' : ''), text: alertCount }),
      ]),
      el('div', { class: 'list' }, cards),
    ]);
  }

  function renderHealthTab(d) {
    var health = d.health || { issues: [], issueCount: 0 };
    var conflicts = d.conflicts || { items: [], total: 0 };
    var issues = health.issues || [];
    var items = conflicts.items || [];
    var container = el('div');

    var govSection = renderGovernanceSection(d);
    if (govSection) container.appendChild(govSection);

    if (!issues.length && !items.length) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.healthEmpty }),
      ]));
      return container;
    }

    container.appendChild(el('h2', { class: 'section-title' }, [
      T.healthTitle,
      el('span', { class: 'count-dot' + (issues.length ? ' alert' : ''), text: issues.length }),
    ]));
    if (issues.length) {
      container.appendChild(el('div', { class: 'list' }, issues.map(function (issue) {
        return el('article', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('div', { class: 'card-main' }, [
              el('h3', { class: 'card-title', text: issue.name }),
              el('p', { class: 'card-summary', text: (issue.reasons || []).join(' ') }),
              el('div', { class: 'meta-row' }, [
                el('span', { class: 'badge T0', text: issue.priority + ' / ' + issue.status }),
                el('span', { text: T.healthReads(issue.sessions || 0, issue.failedSessions || 0, issue.correctedSessions || 0) }),
              ]),
            ]),
            el('div', { class: 'card-actions' }, [
              el('button', { class: 'sm', text: T.copyGovernance, onClick: function () { copyText(issue.command || ('nebis asset improve ' + issue.name)); } }),
            ]),
          ]),
        ]);
      })));
    } else {
      container.appendChild(el('p', { class: 'card-summary', text: T.healthEmpty }));
    }

    container.appendChild(el('h2', { class: 'section-title', style: 'margin-top: 24px;' }, [
      T.conflictsTitle,
      el('span', { class: 'count-dot' + (items.length ? ' alert' : ''), text: items.length }),
    ]));
    if (items.length) {
      container.appendChild(el('div', { class: 'list' }, items.map(function (item) {
        var sources = (item.sources || []).map(function (source) {
          return '[' + source.scope + '/' + source.kind + '] ' + source.id + (source.line ? ':' + source.line : '');
        }).join(' · ');
        return el('article', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('div', { class: 'card-main' }, [
              el('h3', { class: 'card-title', text: item.key + ' · ' + T.conflictsSummaryLabel(item.reason) }),
              el('p', { class: 'card-summary', text: sources }),
            ]),
            el('div', { class: 'card-actions' }, [
              el('button', { class: 'sm', text: T.copyGovernance, onClick: function () { copyText(item.command || 'nebis conflicts'); } }),
            ]),
          ]),
        ]);
      })));
    } else {
      container.appendChild(el('p', { class: 'card-summary', text: locale === 'zh' ? '当前无已知规则冲突。' : 'No known rule conflicts.' }));
    }
    return container;
  }

  function renderAuditCell(d) {
    var container = el('div');
    var suggestions = Array.isArray(d.decaySuggestions) ? d.decaySuggestions : [];
    var entries = Array.isArray(d.auditEntries) ? d.auditEntries : [];
    var history = d.governanceHistory || { memory: [], policies: [] };
    var count = suggestions.length + entries.length;
    container.appendChild(el('h2', { class: 'section-title' }, [
      T.auditHistoryTitle,
      el('span', { class: 'count-dot' + (count ? ' alert' : ''), text: count }),
    ]));
    if (!count && !(history.memory || []).length && !(history.policies || []).length) {
      container.appendChild(el('p', { class: 'card-summary', text: T.auditEmpty }));
    }
    suggestions.forEach(function (s) {
      var actions = [
        el('button', { class: 'sm', text: T.copyCmd, onClick: function () { copyText(s.nextCommand || 'nebis knowledge'); } }),
      ];
      var b = bridge();
      if (b && b.governPreview && ['revise', 'pause', 'demote', 'archive', 'resume'].indexOf(s.recommendedAction) >= 0) {
        actions.push(el('button', { class: 'soft sm', text: T.previewGovern, onClick: function () {
          var input = { id: s.knowledgeId, action: s.recommendedAction, reason: 'decay: ' + (s.reasonCodes || []).join('+') };
          if (s.recommendedAction === 'revise') {
            var body = window.prompt(locale === 'zh' ? '请输入修订后的正文（记忆可留空并仅更新有效期）' : 'Enter revised body (memory may be blank to extend expiry)', '');
            if (body === null) return;
            if (body.trim()) input.text = body.trim();
            if (s.knowledgeId.indexOf('memory:') === 0) {
              var until = window.prompt(locale === 'zh' ? '有效至 YYYY-MM-DD（可留空）' : 'Valid until YYYY-MM-DD (optional)', '');
              if (until && until.trim()) input.validUntil = until.trim();
              if (!input.text && !input.validUntil) return;
            } else if (!input.text) return;
          }
          b.governPreview(input).then(function (preview) {
            state.governPreview = { input: input, preview: preview };
            render();
          }).catch(function (err) {
            showToast((locale === 'zh' ? '预览失败：' : 'Preview failed: ') + err.message);
          });
        } }));
      }
      container.appendChild(el('article', { class: 'card' }, [
        el('div', { class: 'card-head' }, [
          el('div', { class: 'card-main' }, [
            el('h3', { class: 'card-title', text: s.knowledgeId }),
            el('p', { class: 'card-summary', text: (s.reasonCodes || []).join(', ') + ((s.scopeWarnings || []).length ? ' · ' + s.scopeWarnings.join(', ') : '') }),
            el('div', { class: 'meta-row' }, [
              el('span', { class: 'badge T0', text: s.status || '—' }),
              el('span', { text: s.recommendedAction || '—' }),
            ]),
          ]),
          el('div', { class: 'card-actions' }, actions),
        ]),
      ]));
    });
    if (state.governPreview) {
      var gp = state.governPreview;
      var base = gp.preview || {};
      var lines = governPreviewLines(base, gp.input, T, locale);
      var confirmBtn = el('button', { class: 'primary sm', text: T.confirmGovern, disabled: state.busy ? 'disabled' : null, onClick: function () {
        var b = bridge();
        if (!b || !b.governApply || state.busy) return;
        state.busy = true;
        render();
        var payload = clone(gp.input);
        payload.reviewToken = gp.preview.reviewToken;
        b.governApply(payload).then(function () {
          state.busy = false;
          state.governPreview = null;
          showToast(locale === 'zh' ? '治理变更已写入' : 'Governance change written');
          syncFromBridge();
        }).catch(function (err) {
          state.busy = false;
          render();
          showToast((locale === 'zh' ? '写入失败：' : 'Write failed: ') + err.message);
        });
      } });
      container.appendChild(el('article', { class: 'card' }, [
        el('h3', { class: 'card-title', text: T.governPreviewTitle }),
        el('div', { class: 'card-summary' }, lines.map(function (line) { return el('div', { text: line }); })),
        el('div', { class: 'card-actions' }, [
          confirmBtn,
          el('button', { class: 'sm ghost', text: T.cancel, onClick: function () { state.governPreview = null; render(); } }),
        ]),
      ]));
    }
    entries.forEach(function (row) {
      var auditCmd = 'nebis audit' + (d.scope ? ' --scope ' + d.scope : '') + ' --json';
      var actions = [
        el('button', { class: 'sm', text: T.copyCmd, onClick: function () { copyText(auditCmd); } }),
      ];
      if (bridge() && bridge().rollbackPreview) {
        actions.push(el('button', { class: 'soft sm', text: T.previewRollback, onClick: function () {
          var b = bridge();
          b.rollbackPreview().then(function (preview) {
            state.rollbackPreview = preview;
            render();
          }).catch(function (err) {
            showToast((locale === 'zh' ? '预览失败：' : 'Preview failed: ') + err.message);
          });
        } }));
      }
      container.appendChild(el('article', { class: 'card' }, [
        el('div', { class: 'card-head' }, [
          el('div', { class: 'card-main' }, [
            el('h3', { class: 'card-title', text: row.id }),
            el('p', { class: 'card-summary', text: row.scope + ' / ' + row.target + (row.stale ? ' · ' + T.auditStale : '') + (row.forced ? ' · ' + T.auditForced : '') }),
            el('div', { class: 'meta-row' }, [
              el('span', { text: 'used=' + String(row.used) }),
              el('span', { text: row.ageDays === null || row.ageDays === undefined ? 'age=unknown' : 'age=' + Number(row.ageDays).toFixed(1) + 'd' }),
              el('span', { text: 'lifecycle=' + (row.lifecycle || row.liveState || '—') }),
            ]),
          ]),
          el('div', { class: 'card-actions' }, actions),
        ]),
      ]));
    });
    if (state.rollbackPreview) {
      var rp = state.rollbackPreview;
      var candidates = Array.isArray(rp.candidates) ? rp.candidates : [];
      var rbConfirm = el('button', { class: 'primary sm', text: T.confirmRollback, disabled: state.busy ? 'disabled' : null, onClick: function () {
        var b = bridge();
        if (!b || !b.rollbackApply || state.busy) return;
        state.busy = true;
        render();
        b.rollbackApply({ reviewToken: rp.reviewToken }).then(function () {
          state.busy = false;
          state.rollbackPreview = null;
          showToast(locale === 'zh' ? '已执行回滚' : 'Rollback applied');
          syncFromBridge();
        }).catch(function (err) {
          state.busy = false;
          state.rollbackPreview = null;
          render();
          showToast((locale === 'zh' ? '回滚失败：' : 'Rollback failed: ') + err.message);
          syncFromBridge();
        });
      } });
      container.appendChild(el('article', { class: 'card' }, [
        el('h3', { class: 'card-title', text: T.auditCandidateCount(candidates.length) }),
        el('div', { class: 'card-summary' }, [
          el('div', { text: 'snapshotHash: ' + rp.snapshotHash }),
          el('div', { text: 'reviewToken: ' + rp.reviewToken }),
          el('div', { text: 'expiresAt: ' + rp.expiresAt }),
          ...candidates.slice(0, 10).map(function (candidate) { return el('div', { text: candidate.id + ' · ' + candidate.scope + '/' + candidate.target }); }),
        ]),
        el('div', { class: 'card-actions' }, [
          rbConfirm,
          el('button', { class: 'sm ghost', text: T.cancel, onClick: function () { state.rollbackPreview = null; render(); } }),
        ]),
      ]));
    }
    var histRows = [];
    (history.memory || []).forEach(function (item) { histRows.push('memory: ' + item.action + ' ' + item.id + (item.reasonCodes ? ' [' + item.reasonCodes.join(',') + ']' : '') + (item.canRestore ? ' (restorable)' : '')); });
    (history.policies || []).forEach(function (item) { histRows.push('policy: ' + item.action + ' ' + item.id + (item.reasonCodes ? ' [' + item.reasonCodes.join(',') + ']' : '')); });
    if (histRows.length) {
      container.appendChild(el('h2', { class: 'section-title', style: 'margin-top: 20px;', text: T.governanceHistoryTitle }));
      container.appendChild(el('div', { class: 'list' }, histRows.map(function (line) {
        return el('article', { class: 'card' }, [el('p', { class: 'card-summary', text: line })]);
      })));
    }
    return container;
  }

  function quarantineCommandFor(skill, reason) {
    var action = skill.quarantined ? 'unquarantine' : 'quarantine';
    var typed = reason && String(reason).trim() ? String(reason).trim() : '...';
    var safeReason = typed.split('"').join("'");
    var scopeFlag = skill.scope === 'project' || skill.scope === 'user' ? ' --scope ' + skill.scope : '';
    return 'nebis skills ' + action + ' ' + skill.name + ' --reason "' + safeReason + '"' + scopeFlag + ' --write';
  }

  function renderControlPlaneTab(d) {
    var cp = d.controlPlane || {};
    var skills = Array.isArray(cp.skills) ? cp.skills : [];
    var container = el('div');

    var summaryItems = [
      [T.cpPreset, cp.preset || '—'],
      [T.cpEnforcementTier, cp.enforcementTier || '—'],
      [T.cpPinnedSkills, String(cp.pinnedSkills == null ? 0 : cp.pinnedSkills)],
      [T.cpQuarantinedSkills, String(cp.quarantinedSkills == null ? 0 : cp.quarantinedSkills)],
      [T.cpObservedViolations, String(cp.observedViolations == null ? 0 : cp.observedViolations)],
    ];
    container.appendChild(el('div', { class: 'cp-summary' }, summaryItems.map(function (item) {
      return el('div', { class: 'cp-summary-item' }, [
        el('div', { class: 'cp-summary-label', text: item[0] }),
        el('div', { class: 'cp-summary-val', text: item[1] }),
      ]);
    })));

    var b = bridge();
    if (!b) {
      container.appendChild(el('p', { class: 'card-summary', text: T.cpOfflineHint }));
    }

    if (!skills.length) {
      container.appendChild(el('div', { class: 'empty', style: 'padding: 24px;' }, [
        el('p', { style: 'margin:0;', text: T.cpEmpty }),
      ]));
      return container;
    }

    var headCells = [
      T.cpColSkill, T.cpColScope, T.cpColAdmission, T.cpColLock, T.cpColCapability,
      T.cpColDeps, T.cpColRuntime, T.cpColAdvisories, T.cpColQuarantine, T.cpColActions,
    ].map(function (label) { return el('th', { text: label }); });

    var rows = skills.map(function (skill) {
      var key = String(skill.scope || '') + ':' + String(skill.name || '');
      var reasonValue = state.quarantineReasons[key] || '';
      var action = skill.quarantined ? 'unquarantine' : 'quarantine';

      var admissionClass = skill.admission === 'admitted' ? 'T3' : (skill.admission === 'denied' ? 'T0' : 'T1');
      var runtimeClass = skill.runtimeConformance === 'observed-violation'
        ? 'T0'
        : (skill.runtimeConformance === 'observed-conformant' ? 'T3' : 'T1');
      var quarantineChildren = [
        el('span', {
          class: 'badge ' + (skill.quarantined ? 'T0' : 'T3'),
          text: skill.quarantined ? T.cpQuarantined : T.cpNotQuarantined,
        }),
      ];
      if (skill.quarantined && skill.quarantineReason) {
        quarantineChildren.push(el('div', { class: 'cp-reason', text: skill.quarantineReason }));
      }

      var actionChildren = [];
      if (b && b.quarantinePreview && b.quarantineApply) {
        actionChildren.push(el('input', {
          type: 'text',
          class: 'cp-reason-input',
          maxlength: '300',
          placeholder: T.cpReasonPlaceholder,
          value: reasonValue,
          onInput: function (e) { state.quarantineReasons[key] = e.target.value; },
        }));
        actionChildren.push(el('div', { class: 'card-actions', style: 'margin-top: 6px;' }, [
          el('button', {
            class: 'soft sm',
            text: skill.quarantined ? T.cpUnquarantineAction : T.cpQuarantineAction,
            onClick: function () {
              var reason = String(state.quarantineReasons[key] || '').trim();
              if (!reason || reason.length > 300) { showToast(T.cpNeedReason); return; }
              var currentBridge = bridge();
              if (!currentBridge || !currentBridge.quarantinePreview) return;
              currentBridge.quarantinePreview({ skill: skill.name, action: action, reason: reason }).then(function (preview) {
                state.quarantinePreview = {
                  key: key,
                  input: { skill: skill.name, action: action, reason: reason },
                  preview: preview,
                };
                render();
              }).catch(function (err) {
                showToast((locale === 'zh' ? '预览失败：' : 'Preview failed: ') + err.message);
              });
            },
          }),
        ]));
      } else {
        var offlineCmd = quarantineCommandFor(skill, reasonValue);
        actionChildren.push(el('div', { class: 'cp-command', text: offlineCmd }));
        actionChildren.push(el('button', {
          class: 'sm',
          style: 'margin-top: 6px;',
          text: T.copyCmd,
          onClick: function () { copyText(offlineCmd); },
        }));
      }

      return el('tr', null, [
        el('td', null, [el('strong', { text: skill.name })]),
        el('td', { text: skill.scope || '—' }),
        el('td', null, [el('span', { class: 'badge ' + admissionClass, text: skill.admission || 'unknown' })]),
        el('td', { text: skill.lockStatus || '—' }),
        el('td', { text: skill.capabilityStatus || '—' }),
        el('td', { text: String(skill.deterministicDeps == null ? 0 : skill.deterministicDeps) + ' / ' + String(skill.heuristicDeps == null ? 0 : skill.heuristicDeps) }),
        el('td', null, [el('span', { class: 'badge ' + runtimeClass, text: skill.runtimeConformance || 'unobserved' })]),
        el('td', { text: String(skill.advisoryCount == null ? 0 : skill.advisoryCount) }),
        el('td', null, quarantineChildren),
        el('td', null, actionChildren),
      ]);
    });

    container.appendChild(el('div', { class: 'cp-table-wrap' }, [
      el('table', { class: 'cp-table' }, [
        el('thead', null, [el('tr', null, headCells)]),
        el('tbody', null, rows),
      ]),
    ]));

    if (state.quarantinePreview) {
      var qp = state.quarantinePreview;
      var resp = qp.preview || {};
      var pv = resp.preview || {};
      var reviewToken = resp.reviewToken || '';
      var previewLines = [
        (locale === 'zh' ? '动作：' : 'Action: ') + qp.input.action + ' · ' + qp.input.skill,
        (locale === 'zh' ? '原因：' : 'Reason: ') + qp.input.reason,
        'dryRun: ' + String(pv.dryRun !== undefined ? pv.dryRun : true),
        'quarantine: ' + String(pv.quarantinePath || '—'),
        'revokedTokens: ' + String(pv.revokedTokensPath || '—'),
        'plannedExports: ' + String(Array.isArray(pv.plannedExports) ? pv.plannedExports.length : 0),
        'reviewToken: ' + String(reviewToken || '—'),
      ];
      var confirmBtn = el('button', {
        class: 'primary sm',
        text: T.cpConfirm,
        disabled: state.busy || !reviewToken ? 'disabled' : null,
        onClick: function () {
          var currentBridge = bridge();
          if (!currentBridge || !currentBridge.quarantineApply || state.busy) return;
          var current = state.quarantinePreview;
          if (!current) return;
          var currentResp = current.preview || {};
          var token = currentResp.reviewToken || '';
          if (!token) return;
          state.busy = true;
          render();
          currentBridge.quarantineApply({
            skill: current.input.skill,
            action: current.input.action,
            reason: current.input.reason,
            reviewToken: token,
          }).then(function () {
            state.busy = false;
            state.quarantinePreview = null;
            delete state.quarantineReasons[current.key];
            showToast(locale === 'zh' ? '隔离状态已更新' : 'Quarantine updated');
            syncFromBridge();
          }).catch(function (err) {
            state.busy = false;
            state.quarantinePreview = null;
            render();
            showToast((locale === 'zh' ? '写入失败：' : 'Write failed: ') + err.message);
            syncFromBridge();
          });
        },
      });
      container.appendChild(el('article', { class: 'card', style: 'margin-top: 16px;' }, [
        el('h3', { class: 'card-title', text: T.cpPreviewTitle }),
        el('div', { class: 'card-summary' }, previewLines.map(function (line) { return el('div', { text: line }); })),
        el('div', { class: 'card-actions' }, [
          confirmBtn,
          el('button', { class: 'sm ghost', text: T.cancel, onClick: function () { state.quarantinePreview = null; render(); } }),
        ]),
      ]));
    }
    return container;
  }
`
