/**
 * Client-side boot, modals and event wiring for the offline asset library.
 */
export interface AssetsClientBootDeps {
  iconDataUri: string
}

export function buildAssetsClientBoot({ iconDataUri }: AssetsClientBootDeps) {
  return `  function renderTeamTab(d) {
    var container = el('div');
    var shareable = d.assets.filter(function (a) { return a.shareReady; });
    container.appendChild(el('h2', { class: 'section-title' }, [
      T.teamShareable,
      el('span', { class: 'count-dot', text: shareable.length }),
    ]));

    if (shareable.length) {
      container.appendChild(el('div', { class: 'list' }, shareable.map(function (a) {
        return el('article', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('div', { class: 'card-main' }, [
              el('h3', { class: 'card-title', text: a.title }),
              el('p', { class: 'card-summary', text: a.shareReason }),
              el('div', { class: 'meta-row' }, [
                el('span', { class: 'badge ' + a.tier, text: (T.tiers[a.tier] || a.tier) + ' · ' + a.tierDetail }),
                el('span', { text: T.reuseFmt(a.reusesTotal) }),
              ]),
            ]),
            el('div', { class: 'card-actions' }, [
              el('button', { class: 'soft sm', text: T.teamCopyCard, onClick: function () { copyText(makeShareMarkdown(a)); } }),
            ]),
          ]),
        ]);
      })));
    } else {
      container.appendChild(el('div', { class: 'empty', style: 'padding: 24px;' }, [
        el('p', { style: 'margin:0;', text: locale === 'zh' ? '暂无满足共享门槛的资产（建议先补充来源依据或前后对比案例）。' : 'No assets meet the sharing checklist yet.' }),
      ]));
    }

    container.appendChild(el('h2', { class: 'section-title' }, [
      T.teamCatalog,
      el('span', { class: 'count-dot', text: d.team.assets.length }),
    ]));

    if (!d.team.configured) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.teamNotConfiguredTitle }),
        el('p', { style: 'margin:0;', text: T.teamNotConfiguredDesc }),
      ]));
    } else if (!d.team.assets.length) {
      container.appendChild(el('div', { class: 'empty' }, [
        el('h3', { text: T.teamEmptyTitle }),
      ]));
    } else {
      container.appendChild(el('div', { class: 'list' }, d.team.assets.map(function (ta) {
        return el('article', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('div', { class: 'card-main' }, [
              el('h3', { class: 'card-title', text: ta.title }),
              el('p', { class: 'card-summary', text: ta.summary }),
              el('div', { class: 'meta-row' }, [
                el('span', { class: 'badge kind-' + ta.kind, text: T.kindPlaybook }),
                el('span', { class: 'badge ' + ta.tier, text: ta.tierDetail }),
              ]),
            ]),
            el('div', { class: 'card-actions' }, [
              el('button', { class: 'sm', text: T.copyAi, onClick: function () { copyText(ta.copyPrompt || makeCopyPrompt(ta.title, ta.body, ta.kind)); } }),
              el('button', { class: 'soft sm', text: T.teamImport, onClick: function () {
                var added = clone(ta);
                added.id = 'imported-' + Date.now();
                added.reuses = 0;
                added.reusesTotal = 0;
                added.isPreviewDraft = true;
                added.updatedAt = new Date().toISOString();
                d.assets.unshift(added);
                render();
                showToast(T.toastTeamImported, function () {
                  var i = d.assets.indexOf(added);
                  if (i >= 0) d.assets.splice(i, 1);
                  render();
                });
              } }),
            ]),
          ]),
        ]);
      })));
    }

    var a = d.audit || {};
    var mgrRows = [
      'kernel: ' + (a.version || '—'),
      'scope: ' + d.scope,
      'queue records (' + d.days + 'd): ' + (a.queueRecords || 0),
      'tokens in: ' + (a.queueTokensIn || 0).toLocaleString(),
      'tokens out: ' + (a.queueTokensOut || 0).toLocaleString(),
      'usage rows: ' + (a.usageRows || 0),
      'nebis-memory reads (' + d.days + 'd): ' + (a.memorySkillReads || 0),
      'merged proposals: ' + (a.mergedProposals || 0),
      'open batch: ' + (a.batch ? (a.batch.id + ' (' + a.batch.records + ' records, ' + a.batch.learnable + ' learnable)') : 'none'),
      'store: ' + (a.storePath || '—'),
    ];
    container.appendChild(el('details', { class: 'audit-drawer', style: 'margin-top: 24px;' }, [
      el('summary', { text: T.mgrSummary }),
      el('div', { class: 'audit-grid' }, mgrRows.map(function (s) { return el('div', { text: s }); })),
    ]));

    return container;
  }

  function openModal(id) {
    if (id === 'modal-digest') renderDigestModal();
    if (id === 'modal-manual') { syncManualModeUi(); syncManualKindUi(); }
    if (id === 'modal-export') renderExportPreview(state.exportPlan);
    document.getElementById(id).classList.add('open');
  }
  function closeModal(id) { document.getElementById(id).classList.remove('open'); }

  function renderDigestModal() {
    var d = cur();
    var body = document.getElementById('digest-content');
    body.textContent = '';
    var rules = d.assets.filter(function (a) { return a.kind === 'rule'; }).length;
    var playbooks = d.assets.filter(function (a) { return a.kind === 'playbook'; }).length;
    var top3 = d.assets.slice().sort(function (a, b) { return b.reusesTotal - a.reusesTotal; }).slice(0, 3);

    var box = el('div', { class: 'digest-box' }, [
      el('h3', { text: T.digestTitle + ' · ' + d.projectName }),
      el('div', { class: 'sub', text: (mode === 'example' ? T.exampleBadge : T.realBadge) + ' · ' + d.generatedAt.slice(0, 10) }),
      el('div', { class: 'digest-metrics' }, [
        el('div', null, [el('strong', { text: d.assets.length }), el('span', { text: T.statTotalSub(rules, playbooks) })]),
        el('div', null, [el('strong', { text: d.summary.reusesInWindow }), el('span', { text: T.statReuse(d.days) })]),
        el('div', null, [el('strong', { text: d.assets.filter(function (a) { return a.tier !== 'T0'; }).length }), el('span', { text: T.statVerified })]),
      ]),
      el('div', { class: 'digest-top' }, [
        el('strong', { text: T.digestTopTitle }),
        el('ol', { style: 'margin: 6px 0 0; padding-left: 18px;' },
          top3.length
            ? top3.map(function (a) { return el('li', { text: a.title + '（' + a.reusesTotal + ' 次）' }); })
            : [el('li', { text: '—' })]
        ),
      ]),
    ]);
    body.appendChild(box);
  }

  function render() {
    var activeEl = document.activeElement;
    var keepSearchFocus = activeEl && activeEl.id === 'asset-search';
    var selStart = keepSearchFocus ? activeEl.selectionStart : null;
    var selEnd = keepSearchFocus ? activeEl.selectionEnd : null;
    var d = cur();
    var rules = d.assets.filter(function (a) { return a.kind === 'rule'; }).length;
    var playbooks = d.assets.filter(function (a) { return a.kind === 'playbook'; }).length;
    var verified = d.assets.filter(function (a) { return a.tier !== 'T0'; }).length;

    var banner = document.getElementById('example-banner');
    banner.textContent = '';
    if (mode === 'example') {
      banner.classList.remove('hidden');
      banner.appendChild(document.createTextNode(T.exampleBanner));
      banner.appendChild(el('button', { class: 'sm', text: T.switchToReal, onClick: function () { mode = 'real'; render(); } }));
    } else {
      banner.classList.add('hidden');
    }

    var app = document.getElementById('app');
    app.textContent = '';

    app.appendChild(el('header', { class: 'top' }, [
      el('div', { class: 'brand' }, [
        el('img', { class: 'brand-mark', src: '${iconDataUri}', alt: 'nebis', width: '30', height: '30' }),
        el('h1', { text: 'nebis · ' + T.title }),
        el('span', { class: 'scope-pill' + (mode === 'example' ? ' example' : ''), text: (mode === 'example' ? T.exampleBadge : T.realBadge) + ' · ' + d.projectName }),
      ]),
      el('div', { class: 'top-actions' }, [
        el('button', { class: 'sm', text: mode === 'example' ? T.switchToReal : T.switchToExample, onClick: function () { mode = mode === 'example' ? 'real' : 'example'; render(); } }),
        bridge() ? el('button', {
          class: 'sm',
          text: state.exportPreparing ? T.exportPreparing : T.exportPreview,
          disabled: (state.exportPreparing || state.exporting) ? 'disabled' : null,
          onClick: function () {
            var b = bridge();
            if (!b || !b.exportPlan || state.exportPreparing || state.exporting) return;
            state.exportPreparing = true;
            render();
            b.exportPlan().then(function (plan) {
              state.exportPreparing = false;
              state.exportPlan = plan;
              render();
              openModal('modal-export');
            }).catch(function (err) {
              state.exportPreparing = false;
              render();
              showToast(T.exportPreviewFailed + err.message);
            });
          },
        }) : null,
        el('button', { class: 'sm', text: T.monthlyCard, onClick: function () { openModal('modal-digest'); } }),
        el('button', { class: 'primary sm', text: T.addManual, onClick: function () { openModal('modal-manual'); } }),
      ]),
    ]));

    if (d.warnings && d.warnings.length) {
      app.appendChild(el('div', { class: 'warn-note', text: d.warnings.join(' · ') }));
    }

    app.appendChild(el('section', { class: 'stats' }, [
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label', text: T.statTotal }),
        el('div', { class: 'stat-val', text: d.assets.length }),
        el('div', { class: 'stat-sub', text: T.statTotalSub(rules, playbooks) }),
      ]),
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label', text: T.statReuse(d.days) }),
        el('div', { class: 'stat-val', text: d.summary.reusesInWindow }),
        el('div', { class: 'stat-sub', text: T.statReuseSub(d.summary.reusesTotal, d.audit && d.audit.memorySkillReads ? d.audit.memorySkillReads : 0) }),
      ]),
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label', text: T.statPending }),
        el('div', { class: 'stat-val', text: d.pending.length }),
        el('div', { class: 'stat-sub', text: T.statPendingSub }),
      ]),
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label', text: T.statVerified }),
        el('div', { class: 'stat-val', text: verified }),
        el('div', { class: 'stat-sub', text: T.statVerifiedSub(d.assets.length) }),
      ]),
    ]));

    var healthIssues = (d.health && d.health.issueCount) || 0;
    var conflictCount = (d.conflicts && d.conflicts.total) || 0;
    var cpSummary = d.controlPlane || {};
    var cpAlerts = (cpSummary.quarantinedSkills || 0) + (cpSummary.observedViolations || 0);
    if (healthIssues + conflictCount > 0) {
      app.appendChild(el('div', { class: 'warn-note health-alert', style: 'display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;' }, [
        el('span', { text: T.healthAlert(healthIssues, conflictCount) }),
        el('button', { class: 'sm', text: T.viewHealth, onClick: function () { state.tab = 'health'; render(); } }),
      ]));
    }

    app.appendChild(el('nav', { class: 'tabs-bar' }, [
      el('div', { class: 'tabs' }, [
        el('button', { class: 'tab' + (state.tab === 'assets' ? ' active' : ''), onClick: function () { state.tab = 'assets'; render(); } }, [
          T.tabAssets, el('span', { class: 'count-dot', text: d.assets.length }),
        ]),
        el('button', { class: 'tab' + (state.tab === 'pending' ? ' active' : ''), onClick: function () { state.tab = 'pending'; render(); } }, [
          T.tabPending, el('span', { class: 'count-dot' + (d.pending.length ? ' alert' : ''), text: d.pending.length }),
        ]),
        el('button', { class: 'tab' + (state.tab === 'team' ? ' active' : ''), onClick: function () { state.tab = 'team'; render(); } }, [
          T.tabTeam,
        ]),
        el('button', { class: 'tab' + (state.tab === 'health' ? ' active' : ''), onClick: function () { state.tab = 'health'; render(); } }, [
          T.tabHealth,
          el('span', { class: 'count-dot' + (((d.health && d.health.issueCount) || 0) + ((d.conflicts && d.conflicts.total) || 0) ? ' alert' : ''), text: ((d.health && d.health.issueCount) || 0) + ((d.conflicts && d.conflicts.total) || 0) }),
        ]),
        el('button', { class: 'tab' + (state.tab === 'controlPlane' ? ' active' : ''), onClick: function () { state.tab = 'controlPlane'; render(); } }, [
          T.tabControlPlane,
          el('span', { class: 'count-dot' + (cpAlerts ? ' alert' : ''), text: cpAlerts }),
        ]),
        el('button', { class: 'tab' + (state.tab === 'audit' ? ' active' : ''), onClick: function () { state.tab = 'audit'; render(); } }, [
          T.tabAudit,
          el('span', { class: 'count-dot' + (((d.auditEntries && d.auditEntries.length) || 0) + ((d.decaySuggestions && d.decaySuggestions.length) || 0) ? ' alert' : ''), text: ((d.auditEntries && d.auditEntries.length) || 0) + ((d.decaySuggestions && d.decaySuggestions.length) || 0) }),
        ]),
      ]),
    ]));

    if (state.tab === 'assets') app.appendChild(renderAssetsTab(d));
    else if (state.tab === 'pending') app.appendChild(renderPendingTab(d));
    else if (state.tab === 'health') app.appendChild(renderHealthTab(d));
    else if (state.tab === 'controlPlane') app.appendChild(renderControlPlaneTab(d));
    else if (state.tab === 'audit') app.appendChild(renderAuditCell(d));
    else app.appendChild(renderTeamTab(d));

    app.appendChild(el('footer', { class: 'foot' }, [
      el('span', { text: bridge() ? T.liveNote : T.previewNote, style: bridge() ? 'color: var(--t3); font-weight: 500;' : '' }),
      el('span', { text: 'nebis ' + (d.audit && d.audit.version ? d.audit.version : '') + ' · ' + d.generatedAt.slice(0, 16).replace('T', ' ') + ' UTC' }),
    ]));

    syncManualModeUi();
    if (keepSearchFocus) {
      var nextSearch = document.getElementById('asset-search');
      if (nextSearch) {
        nextSearch.focus();
        if (selStart !== null && selEnd !== null) {
          try { nextSearch.setSelectionRange(selStart, selEnd); } catch (e) { /* ignore */ }
        }
      }
    }
  }

  function setupModals() {
    document.getElementById('toast-undo').addEventListener('click', function () {
      if (state.undoFn) state.undoFn();
      document.getElementById('toast').classList.remove('open');
      state.undoFn = null;
    });

    ['modal-manual', 'modal-import', 'modal-digest', 'modal-export'].forEach(function (id) {
      var bg = document.getElementById(id);
      bg.addEventListener('click', function (e) { if (e.target === bg) closeModal(id); });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        ['modal-manual', 'modal-import', 'modal-digest', 'modal-export'].forEach(closeModal);
      }
    });

    document.getElementById('x-close').addEventListener('click', function () { closeModal('modal-export'); });
    document.getElementById('x-cancel').addEventListener('click', function () { closeModal('modal-export'); });
    document.getElementById('x-confirm').addEventListener('click', confirmExport);

    // Manual add modal
    var mTitle = document.getElementById('m-title');
    var mBody = document.getElementById('m-body');
    var mKind = document.getElementById('m-kind');
    var mCat = document.getElementById('m-cat');
    var mBoundsWrap = document.getElementById('m-bounds-wrap');
    var mWhen = document.getElementById('m-when');
    var mNotWhen = document.getElementById('m-not-when');
    var mTags = document.getElementById('m-tags');
    var mValidUntil = document.getElementById('m-valid-until');
    var mBefore = document.getElementById('m-before');
    var mAfter = document.getElementById('m-after');
    var mSave = document.getElementById('m-save');
    mKind.addEventListener('change', syncManualKindUi);
    syncManualKindUi();
    syncManualModeUi();
    function resetManualForm() {
      mTitle.value = ''; mBody.value = ''; mBefore.value = ''; mAfter.value = '';
      if (mWhen) mWhen.value = '';
      if (mNotWhen) mNotWhen.value = '';
      if (mTags) mTags.value = '';
      if (mValidUntil) mValidUntil.value = '';
      if (mBoundsWrap) mBoundsWrap.open = false;
    }
    document.getElementById('m-cancel').addEventListener('click', function () { closeModal('modal-manual'); });
    document.getElementById('m-close').addEventListener('click', function () { closeModal('modal-manual'); });
    mSave.addEventListener('click', function () {
      if (state.savingManual) return;
      var title = mTitle.value.trim();
      var body = mBody.value.trim();
      if (!title || !body) { showToast(T.needTitleBody); return; }
      var isRule = mKind.value !== 'playbook';
      var when = isRule && mWhen ? mWhen.value.trim() : '';
      var notWhen = isRule && mNotWhen ? mNotWhen.value.trim() : '';
      var tags = isRule && mTags ? parseTagsInput(mTags.value) : [];
      if (isRule && tags.length) {
        var tagErr = validateTags(tags);
        if (tagErr) { showToast(tagErr); return; }
      }
      var validUntil = isRule && mValidUntil ? mValidUntil.value.trim() : '';
      var before = mBefore.value.trim();
      var after = mAfter.value.trim();
      var hasBa = Boolean(before && after);
      var b = bridge();
      if (b) {
        var payload = {
          scope: isRule ? 'memory' : 'skill',
          kind: isRule ? 'rule' : 'playbook',
          title: title,
          claim: body,
          body: body,
          tool: 'ui-manual',
          beforeAfter: hasBa ? { before: before, after: after } : undefined,
        };
        if (when) payload.when = when;
        if (notWhen) payload.notWhen = notWhen;
        if (tags.length) payload.tags = tags;
        if (validUntil) payload.validUntil = validUntil;
        state.savingManual = true;
        mSave.disabled = true;
        mSave.textContent = T.saving;
        b.capture(payload).then(function () {
          resetManualForm();
          closeModal('modal-manual');
          state.tab = 'pending';
          showToast(locale === 'zh' ? '已写入待审提案（可在「待沉淀」核验采纳）' : 'Saved as pending proposal');
          syncFromBridge();
        }).catch(function (err) {
          showToast((locale === 'zh' ? '写入失败：' : 'Write failed: ') + err.message);
        }).finally(function () {
          state.savingManual = false;
          mSave.disabled = false;
          syncManualModeUi();
        });
        return;
      }
      var asset = {
        id: 'manual-' + Date.now(),
        kind: mKind.value,
        subkind: mKind.value === 'playbook' ? 'template' : 'rule',
        title: title,
        summary: body.slice(0, 140),
        body: body,
        category: mCat.value,
        tier: hasBa ? 'T2' : 'T0',
        tierDetail: hasBa ? T.tiers.T2 : T.tiers.T0,
        reuses: 0,
        reusesTotal: 0,
        lastUsedAt: null,
        updatedAt: new Date().toISOString(),
        evidenceCount: 0,
        evidence: [],
        beforeAfter: hasBa ? { before: before, after: after } : null,
        shareReady: hasBa,
        shareReason: hasBa ? (locale === 'zh' ? '含前后对比示例，可推荐给团队' : 'Includes before/after example') : '',
        copyPrompt: makeCopyPrompt(title, body, mKind.value, { when: when, notWhen: notWhen }),
        isPreviewDraft: true,
        audit: { storageKind: mKind.value === 'playbook' ? 'skill' : 'memory', scope: cur().scope, proposalId: null, hash: 'preview' },
      };
      if (when) asset.when = when;
      if (notWhen) asset.notWhen = notWhen;
      if (tags.length) asset.tags = tags;
      if (validUntil) asset.validUntil = validUntil;
      cur().assets.unshift(asset);
      resetManualForm();
      closeModal('modal-manual');
      state.tab = 'assets';
      render();
      showToast(T.toastAdded, function () {
        var i = cur().assets.indexOf(asset);
        if (i >= 0) cur().assets.splice(i, 1);
        render();
        showToast(T.toastUndone);
      });
    });

    // Import modal
    var iText = document.getElementById('i-text');
    var iHost = document.getElementById('i-host');
    document.getElementById('i-cancel').addEventListener('click', function () { closeModal('modal-import'); });
    document.getElementById('i-close').addEventListener('click', function () { closeModal('modal-import'); });
    document.getElementById('i-save').addEventListener('click', function () {
      var text = iText.value.trim();
      if (!text) { showToast(T.needPaste); return; }
      var host = iHost.value.trim() || (locale === 'zh' ? '手动导入' : 'imported');
      cur().pending.unshift({
        id: 'import-' + Date.now(),
        sourceType: 'signal',
        kind: 'rule',
        title: text.split(/[。！？\\n]/)[0].slice(0, 48),
        body: text,
        category: 'general',
        reason: (locale === 'zh' ? '从 ' : 'Imported from ') + host + (locale === 'zh' ? ' 粘贴导入，可编辑后收进资产库' : '; edit and save'),
        tier: 'T0',
        tool: host,
        signalType: 'S2',
        createdAt: new Date().toISOString(),
        evidence: [],
        beforeAfter: null,
        commandHint: 'nebis import --file draft.json --draft --write',
      });
      iText.value = ''; iHost.value = '';
      closeModal('modal-import');
      state.tab = 'pending';
      render();
      showToast(T.toastImported);
    });

    // Digest modal
    document.getElementById('d-close').addEventListener('click', function () { closeModal('modal-digest'); });
    document.getElementById('d-done').addEventListener('click', function () { closeModal('modal-digest'); });
    document.getElementById('d-print').addEventListener('click', function () { window.print(); });
    document.getElementById('d-copy').addEventListener('click', function () {
      var d = cur();
      var top3 = d.assets.slice().sort(function (a, b) { return b.reusesTotal - a.reusesTotal; }).slice(0, 3);
      var md = [
        '# ' + T.digestTitle + ' · ' + d.projectName,
        '',
        '- ' + T.statTotal + '：' + d.assets.length + '（' + T.statTotalSub(d.assets.filter(function (a) { return a.kind === 'rule'; }).length, d.assets.filter(function (a) { return a.kind === 'playbook'; }).length) + '）',
        '- ' + T.statReuse(d.days) + '：' + d.summary.reusesInWindow,
        '- ' + T.statVerified + '：' + d.assets.filter(function (a) { return a.tier !== 'T0'; }).length,
        '',
        '## ' + T.digestTopTitle,
      ].concat(top3.map(function (a, i) { return (i + 1) + '. ' + a.title + '（' + a.reusesTotal + ' 次）'; })).join('\\n');
      copyText(md);
    });
  }

  window.addEventListener('nebis-bridge-ready', function () { render(); });
  setupModals();
  render();
})();`
}
