/**
 * HTML modal fragments for the offline asset library page.
 */
export type AssetsTranslate = (zh: string, en: string) => string

export function renderAssetsModals(t: AssetsTranslate) {
  return `<div id="modal-manual" class="modal-backdrop" role="dialog" aria-modal="true">
  <div class="modal">
    <div class="modal-head">
      <h2>${t('手动记一条资产', 'Add an asset manually')}</h2>
      <button id="m-close" class="ghost sm" aria-label="close">✕</button>
    </div>
    <p id="m-hint" class="card-summary">${t('适用于任何封闭或网页端 AI。当前为离线预览页，保存后可下载 JSON 并用 nebis import --file <文件> --draft --write 落盘。', 'Works for any closed or web AI tool. Offline preview — download the JSON and run nebis import --file <file> --draft --write to persist.')}</p>
    <div class="field-row">
      <div class="field">
        <label for="m-kind">${t('资产类型', 'Type')}</label>
        <select id="m-kind">
          <option value="rule">${t('经验 / 口径', 'Rule')}</option>
          <option value="playbook">${t('模板 / 流程', 'Playbook')}</option>
        </select>
      </div>
      <div class="field">
        <label for="m-cat">${t('适用场景', 'Category')}</label>
        <select id="m-cat">
          <option value="general">${t('通用', 'General')}</option>
          <option value="dev">${t('开发', 'Dev')}</option>
          <option value="doc">${t('文档', 'Docs')}</option>
          <option value="review">${t('审核', 'Review')}</option>
          <option value="comms">${t('沟通', 'Comms')}</option>
        </select>
      </div>
    </div>
    <div class="field"><label for="m-title">${t('一句话标题', 'Short title')}</label><input id="m-title" maxlength="120"></div>
    <div class="field"><label for="m-body">${t('可复用正文 / 约束', 'Reusable rule or playbook')}</label><textarea id="m-body"></textarea></div>
    <details id="m-bounds-wrap" class="optional-drawer">
      <summary>${t('适用场景 / 反例与有效期（可选）', 'Applicability, counter-example & expiry (optional)')}</summary>
      <div class="field"><label for="m-when">${t('适用场景（什么时候用）', 'Applies when')}</label><input id="m-when" maxlength="200" placeholder="${t('例如：Java 8 Maven 多模块构建', 'e.g. Java 8 Maven multi-module builds')}"></div>
      <div class="field"><label for="m-not-when">${t('不适用反例（什么时候别用）', 'Does not apply when')}</label><input id="m-not-when" maxlength="200" placeholder="${t('例如：Gradle 或单模块项目', 'e.g. Gradle or single-module repos')}"></div>
      <div class="field-row">
        <div class="field" style="margin-bottom:0;"><label for="m-tags">${t('标签（英文小写，逗号分隔）', 'Tags (lowercase, comma-separated)')}</label><input id="m-tags" maxlength="120" placeholder="api, maven"></div>
        <div class="field" style="margin-bottom:0;"><label for="m-valid-until">${t('有效至（可选）', 'Valid until (optional)')}</label><input id="m-valid-until" type="date"></div>
      </div>
    </details>
    <div class="field-row">
      <div class="field"><label for="m-before">${t('之前示例（可选）', 'Before example (optional)')}</label><textarea id="m-before" style="min-height:60px;"></textarea></div>
      <div class="field"><label for="m-after">${t('之后示例（可选）', 'After example (optional)')}</label><textarea id="m-after" style="min-height:60px;"></textarea></div>
    </div>
    <div class="modal-foot">
      <button id="m-cancel">${t('取消', 'Cancel')}</button>
      <button id="m-save" class="primary">${t('保存到预览资产库', 'Save to preview library')}</button>
    </div>
  </div>
</div>

<div id="modal-import" class="modal-backdrop" role="dialog" aria-modal="true">
  <div class="modal">
    <div class="modal-head">
      <h2>${t('粘贴对话快速提炼', 'Paste a chat snippet')}</h2>
      <button id="i-close" class="ghost sm" aria-label="close">✕</button>
    </div>
    <p class="card-summary">${t('把来自 WorkBuddy、网页端或其他 AI 的对话片段粘在下面，作为待沉淀线索加入列表。', 'Paste a correction or excerpt from any AI chat to queue it under "To capture".')}</p>
    <div class="field"><label for="i-host">${t('来源工具（可选）', 'Source tool (optional)')}</label><input id="i-host" placeholder="workbuddy / web / chat"></div>
    <div class="field"><label for="i-text">${t('对话片段', 'Chat excerpt')}</label><textarea id="i-text" style="min-height:120px;"></textarea></div>
    <div class="modal-foot">
      <button id="i-cancel">${t('取消', 'Cancel')}</button>
      <button id="i-save" class="primary">${t('加入待沉淀', 'Add to capture queue')}</button>
    </div>
  </div>
</div>

<div id="modal-digest" class="modal-backdrop" role="dialog" aria-modal="true">
  <div class="modal">
    <div class="modal-head">
      <h2>${t('月度资产卡', 'Monthly asset card')}</h2>
      <button id="d-close" class="ghost sm" aria-label="close">✕</button>
    </div>
    <div id="digest-content"></div>
    <div class="modal-foot">
      <button id="d-print">${t('打印 / 存为 PDF', 'Print / Save PDF')}</button>
      <button id="d-copy" class="soft">${t('复制 Markdown 汇报', 'Copy Markdown')}</button>
      <button id="d-done" class="primary">${t('关闭', 'Close')}</button>
    </div>
  </div>
</div>

<div id="modal-export" class="modal-backdrop" role="dialog" aria-modal="true">
  <div class="modal">
    <div class="modal-head">
      <h2>${t('导出预览', 'Export preview')}</h2>
      <button id="x-close" class="ghost sm" aria-label="close">✕</button>
    </div>
    <p class="card-summary">${t('尚未写入。确认后将执行 nebis export --write，刷新记忆并更新宿主链接。', 'Nothing has been written yet. Confirming runs nebis export --write to refresh generated memory and update host links.')}</p>
    <div id="x-preview"></div>
    <div class="modal-foot">
      <button id="x-cancel">${t('取消', 'Cancel')}</button>
      <button id="x-confirm" class="primary">${t('确认导出', 'Export now')}</button>
    </div>
  </div>
</div>

<div id="toast" class="toast" role="status" aria-live="polite">
  <span id="toast-msg"></span>
  <button id="toast-undo" style="display:none;">${t('撤销', 'Undo')}</button>
</div>`
}
