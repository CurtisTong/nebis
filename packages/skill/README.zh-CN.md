# @nebis/skill

[English](README.md) | **简体中文**

`nebis` 技能，按 Agent Skills 生态打包
（[agentskills.io](https://agentskills.io/specification)）。

```bash
npx skills add CurtisTong/nebis
```

技能引导智能体按任务选择操作。

- **setup** 预览安装和升级，**preflight** 在派发前校验两臂。
- **conflicts**、**improve** 与 **lessons** 用于人工复核，**ranking** 预览收益权重。
- **recall** 在任务前查找有效记忆和技能描述，只打开相关正文。
- **today** 和 **feedback --pending** 在 0.6.0 中提供固定任务 ID 和 `reviewToken`，先预览，用户确认后再写入。
- **experiment report** 分组核对抽样、展示、应答和跳过。任一组零应答时停止效果判定。
- **outcomes** 按宿主比较两个窗口中的失败和明确纠正。
- **gaps** 从不同会话找出重复信号并提示已有提案。
- **health** 根据真实读取及关联的失败和纠正安排技能复查。
- **effects** 汇总知识版本的注入、真实读取和后续信号。
- **insights** 把重复问题、技能健康、知识效果和配对成本汇成一份只读清单。
- **impact** 对比本地配对任务的验收结果，分别扣除人工和 Token 开销。
- **reflect** 使用 `nebis reflect --compact --json` 把一次入队的失败转化为至多三个提案，每个提案的证据都指向真实的
  会话与步骤
- **review**：把待处理的提案分批，并决定接受 / 改写 / 拒绝
- **audit**：检查 `doctor`，并把 `configured-never-triggered` 当作缺陷

它与 `@nebis/cli` 配合使用，由后者完成文件层面的工作。内核需单独安装：

```bash
npm i -g @nebis/cli && nebis init
```

MIT。见[主 README](https://github.com/CurtisTong/nebis#readme)。
