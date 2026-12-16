# @nebis/skill

**English** | [简体中文](README.zh-CN.md)

The `nebis` skill, packaged for the Agent Skills ecosystem
([agentskills.io](https://agentskills.io/specification)).

```bash
npx skills add CurtisTong/nebis
```

The skill guides the agent through these tasks.

- **setup** previews wiring and upgrades. **preflight** checks both arms before dispatch.
- **conflicts**, **improve** and **lessons** guide review. **ranking** previews measured weights.
- **recall** searches active memory and skill descriptions before work. Only open relevant results.
- **today** and **feedback --pending** in 0.6.0 provide a fixed task ID and `reviewToken`. Preview the review and wait for user confirmation before saving.
- **experiment report** separates sampling, displays, responses and skips by arm. Stop assessing effects if either arm has zero responses.
- **outcomes** compares observed failures and explicit corrections by tool across two windows.
- **gaps** finds recurring signals and related proposals across sessions.
- **health** prioritizes skills using recorded reads, failures and corrections.
- **effects** reports exposure, matched reads and later signals per knowledge version.
- **insights** combines gaps, skill health, knowledge effects and paired costs in one read-only list.
- **impact** compares local paired task results after review overhead.
- **reflect** uses `nebis reflect --compact --json` to turn a queued failure into at most three proposals, each with
  evidence pointing at a real session and step
- **review**: batch the pending proposals and decide accept / rewrite / reject
- **audit**: check `doctor` and treat `configured-never-triggered` as a defect

It pairs with `@nebis/cli`, which does the file work. Install the kernel
separately:

```bash
npm i -g @nebis/cli && nebis init
```

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
