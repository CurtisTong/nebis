# @nebis/skill

**English** | [简体中文](README.zh-CN.md)

The `nebis` skill for the Agent Skills ecosystem ([agentskills.io](https://agentskills.io/specification)). Pairs with `@nebis/cli`—the offline security supply-chain and verification gate for Agent Skills and rules.

## Install

```bash
npx skills add CurtisTong/nebis
npm i -g @nebis/cli && nebis init
```

## What the skill guides

- **Setup, capture & recall**: `setup` (host wiring preview), `add` (one-step rule/skill capture), `ui` / `nebis-ui` (offline asset library & local write-back bridge), `import` / `mcp` (cross-host capture), and `recall` (pre-task local lookup).
- **Daily review & asset checks**: `today` (pending proposals, repeated corrections, and knowledge review priorities), `gaps`, `health`, `conflicts`, `stale`, `improve`, `patterns`, `recurrence`.
- **Reflection & gating**: `reflect --compact --json` (turn queued signals into ≤3 evidenced proposals), `proposal` review (`accept` / `reject` / `rollback`), and `doctor` / `audit` / `report` health checks.

MIT. See [the main README](../../README.md).
