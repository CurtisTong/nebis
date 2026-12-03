# @nebis/skill

[English](README.md) | **简体中文**

`nebis` 技能，按 Agent Skills 生态打包
（[agentskills.io](https://agentskills.io/specification)）。

```bash
npx skills add CurtisTong/nebis
```

技能是 nebis 中唯一会思考的部分。它教给智能体三件事：

- **reflect**：把一次入队的失败转化为至多三个提案，每个提案的证据都指向真实的
  会话与步骤
- **review**：把待处理的提案分批，并决定接受 / 改写 / 拒绝
- **audit**：检查 `doctor`，并把 `configured-never-triggered` 当作缺陷

它与 `@nebis/cli` 配合使用，由后者完成文件层面的工作。内核需单独安装：

```bash
npm i -g @nebis/cli && nebis init
```

MIT。见[主 README](https://github.com/CurtisTong/nebis#readme)。
