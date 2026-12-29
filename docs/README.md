# Cairn — documentation

Cairn is an autonomous TypeScript agent that studies a running application and generates tests for it:
`@playwright/test` suites and methodology-tagged test cases, over a plain async pipeline
(ADR-0013) on Anthropic Claude / OpenRouter / Groq, with self-improvement via Langfuse.

Package: **`@plune-ai/cairn`** · CLI: **`cairn`** · License: Apache-2.0.
Start at the [root README](../README.md) for the 30-second pitch; this page is the map of everything below `docs/`.

## Where to look

| I want… | See |
|---|---|
| To install it and get a first suite out | [`getting-started.md`](./getting-started.md) |
| To point it at an app behind a login | [`sessions.md`](./sessions.md) |
| To describe the environment (Basic Auth → login → start path) | [`environment.md`](./environment.md) |
| To read a confirmation e-mail or use a TOTP code in a scenario | [`mailbox.md`](./mailbox.md) |
| To add accessibility (axe), layout-defect and visual-diff checks at three widths | [`ui-checks.md`](./ui-checks.md) |
| To read the possible bugs `explore` saw (`observations.json`: severity, repro, evidence) | [`observations.md`](./observations.md) |
| To read or test a desktop app (`--app`, `--cdp`) | [`desktop-apps.md`](./desktop-apps.md) |
| To know what a green run proved (tests that did not run, passes without an assertion or with a write nobody read back, `--strict-exit`) | [`receipt.md`](./receipt.md) |
| To prove a fix: one test red before the change and green after it | [`confirm.md`](./confirm.md) |
| To see what is checked in a generated spec before it runs (`assess.json`) | [`assess.md`](./assess.md) |
| To set up a UI test's data or sign-in through the API, and clean it up | [`api-flows.md`](./api-flows.md) |
| To write an app's user docs by walking its UI | [`collect-docs.md`](./collect-docs.md) |
| To check in CI that those docs still match the UI | [`check-docs.md`](./check-docs.md) |
| To configure providers, profiles and role routing | [`configuration.md`](./configuration.md) |
| To change the house style of generated cases | [`prompts-and-styles.md`](./prompts-and-styles.md) |
| To drive it from a terminal UI | [`tui.md`](./tui.md) |
| To call it from another agent (Claude Code, Cursor) | [`mcp.md`](./mcp.md) |
| To test an MCP server (read it, build cases from its schemas, run them on a test account) | [`mcp-test.md`](./mcp-test.md) |
| To propose variants of a `plune.yaml` eval under a provider failure (no model call) | [`propose-failures.md`](./propose-failures.md) |
| To read the run metrics and scores | [`metrics.md`](./metrics.md) |
| To know what a run costs | [`cost.md`](./cost.md) |
| To wire up tracing and experiments | [`langfuse.md`](./langfuse.md) |
| To let a small System One model (Jev / Laya) answer pick-from-a-list steps | [`decider.md`](./decider.md) |
| To see it move | [`demo/`](./demo/) |
| **Why it is built this way** | [`adr/README.md`](./adr/README.md) — the decision index |
| How the pieces fit together | [`architecture/overview.md`](./architecture/overview.md) |
| To run a specific procedure step by step | [`runbooks/`](./runbooks/) |

## Architecture

| Document | What it covers |
|---|---|
| [`architecture/overview.md`](./architecture/overview.md) | The system in one page |
| [`architecture/module-map.md`](./architecture/module-map.md) | Which module owns what |
| [`architecture/state-machine.md`](./architecture/state-machine.md) | The pipeline stages and their order |
| [`architecture/browser-gateway.md`](./architecture/browser-gateway.md) | The two browser backends behind one seam |
| [`architecture/self-improvement.md`](./architecture/self-improvement.md) | Scores, judges, datasets, experiments |
| [`architecture/data-contracts.md`](./architecture/data-contracts.md) | The zod schemas that cross module boundaries |

## Runbooks

Operational procedures, each self-contained:
[save a session](./runbooks/save-session.md) ·
[run an exploration](./runbooks/run-exploration.md) ·
[design then automate](./runbooks/design-and-automate.md) ·
[run API cases](./runbooks/run-api-cases.md) ·
[test an MCP server](./runbooks/test-an-mcp-server.md) ·
[smoke a real site](./runbooks/real-site-smoke.md) ·
[curate a dataset](./runbooks/curate-dataset.md) ·
[run an experiment](./runbooks/run-experiment.md) ·
[promote a prompt](./runbooks/promote-prompt.md).

## Decisions

Locked decisions live in [`adr/`](./adr/) — **19 records**, indexed in [`adr/README.md`](./adr/README.md).
The index also carries the reverse view: which shipped features were judged **not** to need an ADR, and why.

The ones worth reading first:

- [ADR-0013](./adr/0013-drop-langgraph.md) — why there is no graph framework, just async functions.
- [ADR-0014](./adr/0014-versioned-artifact-contract.md) — `report.json` is a public contract with a version.
- [ADR-0012](./adr/0012-relicense-to-apache-2.0.md) — why Apache-2.0 and not MIT or GPL.
- [ADR-0002](./adr/0002-llm-anthropic-tiering.md) + [ADR-0011](./adr/0011-per-role-model-routing.md) — how a model gets picked for a step.

## Directory layout

```
docs/
├─ README.md              ← this file
├─ getting-started.md     ← onboarding
├─ sessions.md · configuration.md · prompts-and-styles.md · tui.md · mcp.md
├─ metrics.md · cost.md · langfuse.md · decider.md
├─ adr/                   ← Architecture Decision Records (+ README index)
├─ architecture/          ← system design
├─ runbooks/              ← operational procedures
├─ demo/                  ← recorded demo
└─ assets/                ← images
```

Some working documents (the roadmap, sprint plans, task files, prompt specs) are kept local to the
authoring checkout and are not published — see `.gitignore` for the exact list. Nothing on this page
links to them, which is the point.
