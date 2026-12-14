# AGENTS.md

## Purpose

This file gives coding agents a shared starting point for work in the nebis repository. Follow the user's request and the nearest applicable instructions. When behavior is unclear, inspect the implementation and existing documentation before changing it.

## Project at a glance

nebis is a Node.js 20+ monorepo for an auditable, file-based learning loop for coding agents. It has no database or always-on service; the CLI records and evaluates state in plain files. Packages under `packages/` include the core CLI, registry, team ledger, host adapters, and skill content. The root `package.json` defines npm workspaces and the repository-wide test sequence.

## Working practices

- Keep changes focused on the requested outcome and preserve existing command behavior and documented data formats.
- Read the relevant package README and nearby implementation before editing. Treat JSON schemas, CLI output, persisted files, and adapter contracts as compatibility surfaces.
- Prefer Node.js built-ins and the existing module style (`.mjs`, ES modules); avoid adding dependencies unless the task needs them.
- Keep file operations auditable and robust. Preserve atomic writes, locking, validation, and explicit error handling when touching persistent state.
- Update documentation when a change affects user-visible commands, configuration, formats, or package behavior.
- Do not commit or publish unless the user explicitly asks.

## Validation

- Root `npm test` runs the CLI smoke, plugin, publish, pull, malformed-input, analytics, reporting, locale, panel, registry, and ledger checks.
- Prefer the narrowest relevant existing test or check while developing; run the full suite for broad or cross-package changes when requested or appropriate.
- Do not add tests or run tests unless the user asks for testing or verification.

## Repository map

- `packages/cli/src/`: core commands, store, validation, reporting, and adapters.
- `packages/cli/builtin/`: shipped defaults, schemas, and replay examples.
- `packages/registry/src/`: team knowledge registry and publishing plan.
- `packages/ledger/src/`: analytics aggregation, merge rules, and rendering.
- `packages/dsh/`, `packages/opencode/`: host integrations.
- `packages/skill/skills/nebis/`: agent workflow instructions and references.

## Change completion

Before finishing, review the diff for unintended changes and summarize what changed and what validation was performed. Mention validation that was not run when relevant.
