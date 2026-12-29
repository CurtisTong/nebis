declare const require: (id: string) => any



    /**
     * The nebis panel.
     *
     * Four decisions shape this file, and each one came out of a review rather
     * than out of taste:
     *
     * 1. 首屏先显示待审阅提案，运行统计与历史记录放在操作之后。
     * 2. **The loop is a chain of stages, not a tapering funnel.** The stages
     *    do not share a unit (turns, batches, proposals, skills), so a funnel
     *    that narrows would draw a comparison the data does not support. Each
     *    stage shows its own split instead, and every bar says what it measures.
     * 3. 人工合并前展示提案摘要。自动化须明确授权，不提供强制合并。
     *    仅操作历史中的新增记忆可以申请撤销，宿主在执行前再次核验。
     * 4. **What the loop loses is on the page.** A dropped turn, a batch that
     *    could not be read, a merge that needed `--force`, a memory claim that
     *    expired and nobody retired: each is a sentence the kernel already
     *    computed, and without them an idle loop and a loop quietly losing work
     *    look exactly alike.
     *
     * 轮询同时读取修订号与复盘进度。所有操作走宿主接口，页面不执行命令或原始 HTML。
     */
    export const React = require('react')
    export const h = React.createElement