# @nebis/skill

**English** | [简体中文](README.zh-CN.md)

The `nebis` skill for the Agent Skills ecosystem ([agentskills.io](https://agentskills.io/specification)). Pairs with `@nebis/cli`.

## Install

```bash
npx skills add CurtisTong/nebis
npm i -g @nebis/cli && nebis init
```

## What the skill guides

- **Setup & recall**: `setup` (host wiring preview), `recall` (pre-task local lookup), `conflicts` / `improve` / `lessons` / `preflight` (review & evaluation prep).
- **Daily review & asset checks**: `today` (pending proposals, repeated corrections, and knowledge review priorities), `gaps`, `health`, `conflicts`, `stale`, `improve`, `patterns`, `recurrence`.
- **Reflection & gating**: `reflect --compact --json` (turn queued signals into ≤3 evidenced proposals), `proposal` review (`accept` / `reject` / `rollback`), and `doctor` / `audit` health checks.

MIT. See [the main README](../../README.md).
