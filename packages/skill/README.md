# @nebis/skill

**English** | [简体中文](README.zh-CN.md)

The `nebis` skill, packaged for the Agent Skills ecosystem
([agentskills.io](https://agentskills.io/specification)).

```bash
npx skills add CurtisTong/nebis
```

The skill is the only part of nebis that thinks. It teaches the agent three
things:

- **reflect**: turn a queued failure into at most three proposals, each with
  evidence pointing at a real session and step
- **review**: batch the pending proposals and decide accept / rewrite / reject
- **audit**: check `doctor` and treat `configured-never-triggered` as a defect

It pairs with `@nebis/cli`, which does the file work. Install the kernel
separately:

```bash
npm i -g @nebis/cli && nebis init
```

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
