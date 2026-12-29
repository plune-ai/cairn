# MCP server — Cairn as a tool for Claude Code / Cursor

Cairn exposes its core as an [MCP](https://modelcontextprotocol.io) server, so other agents (Claude
Code, Cursor, …) can call **“generate / maintain tests for this target”** as a tool. It is a thin
wrapper over the same core the CLI uses — no separate generation logic.

## Run

```bash
cairn mcp
```

This starts an MCP server over **stdio** (the transport MCP clients launch as a child process). The
`@modelcontextprotocol/server` package is an **optional dependency** (like Ink for the TUI) — install it
once if you haven't:

```bash
npm i @modelcontextprotocol/server
```

Without it `cairn mcp` says so on stderr, prints nothing on stdout and exits with code 1; every other command works.

### Protocol revisions

The server speaks both eras of the protocol, and the first message a client sends picks the era for the whole
connection:

| Client opens with | Revision served |
|-------------------|-----------------|
| `initialize` | the client's revision (2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, 2024-10-07), or 2025-11-25 when it asks for one the server does not know |
| `server/discover`, or any request with the 2026-07-28 `_meta` (no handshake) | 2026-07-28 |

The tools, their input and output schemas and their hints are the same in both. Their schemas use the JSON Schema
2020-12 dialect (`$schema`), also for clients of the older revisions. Stdout carries protocol only, one message per
line; anything else goes to stderr. The server exits when the client closes stdin.

## Tools

| Tool | What it does | Returns | Hints |
|------|--------------|---------|-------|
| `explore`  | Explore a page → methodology-based cases → `@playwright/test` code → validate ⇄ repair | cases, validation summary, metrics, Pilot verdict, cost, run dir | not read-only, not destructive, not idempotent, open world |
| `design`   | Explore a page → cases in ATC/MTC format, **no code** | cases, metrics, cost, run dir | not read-only, not destructive, not idempotent, open world |
| `automate` | Generate `@playwright/test` code from a previous run's ready ATC cases (the second half of design → automate) | spec files, validation, cost, run dir; with an active decider, `decider` and, when any, `notRepaired` and `healed` | not read-only, **destructive**, not idempotent, open world |

The hints are the tool `annotations` a client may show when it asks you to confirm a call. They describe what the
code does and are hints to the client, not a guarantee:
- every call is paid (model calls) and writes files, and every tool reaches the outside world (models, the target
  site);
- `explore` and `design` write a new `runs/<id>/` folder per call; `explore` with `intoProject` adds spec files to the
  project's testDir and renames its own file rather than overwrite one that exists;
- `automate` writes into the run it is given and replaces that run's `tests/` folder (with `intoProject` it adds the
  specs to the project's testDir and removes the run's `tests/`); `validate` runs the new tests against the target
  site.

Each result comes back twice: as JSON text, and as `structuredContent` matching the tool's `outputSchema`.
The `explore` result also carries `observations`: possible bugs seen while exploring (console errors, failed
requests, dead clicks, UI-check defects), each with `kind`, `severity`, `title`, `page`, `repro` and `evidence`
— never cases; see [observations.md](observations.md).

`explore` and `design` take the same input: `url` (required) plus optional `session`, `flow`, `setup`,
`gaps`, `critique`, `fresh`, `checklist`, `style`, `routing`, `backend`, `channel`, `maxPages`, `decider` —
mirroring the matching `cairn explore` flags. `automate` instead takes `run` (the run id/dir returned
by `design` or `explore`) plus optional `validate` / `session` / `routing` / `channel` / `decider`. Results come
back as JSON (run id, the generated cases or spec files, validation / metrics / Pilot, cost, and the
`runs/<id>/` directory).

Three parameters take a closed set of values, listed as an `enum` in the input schema; any other value is a
validation error and the call does no work:

| Parameter | Values | Same list as |
|-----------|--------|--------------|
| `decider` | `off`, `jev`, `laya`, `compat` (lower case) | `--decider` / `DECIDER` |
| `routing` | `volume`, `volume-fast`, `fast` | `LLM_ROUTING` presets |
| `backend` (`explore`, `design`) | `lib`, `cli` | `BROWSER_BACKEND` |

`channel` (`chrome`, `msedge`, …) and `style` (a style name or a pack path) stay free strings.

`decider` (`off` | `jev` | `laya` | `compat`) switches the [decision layer](decider.md) for one call, like
`--decider`. Everything else comes from the MCP server's own environment, as it does for the CLI:
- the provider's address and key ([Providers](decider.md#providers): `laya` reads `DECIDER_BASE_URL` and
  `LAYA_API_KEY`, `jev` the `TYPESAFE_*` pair);
- `DECIDER_USES`, `DECIDER_SHADOW` and the limits.

On `design` the parameter changes nothing unless the call passes a `checklist` and `coverage` is enabled; a
configuration error still fails the call at start. `coverage` is enabled when `DECIDER_USES` names it, or in shadow
mode with `DECIDER_USES` unset or empty, which asks every use point.
The default use point, repair triage, lives in the repair loop, which `design` does not run.

An active decider is reported by `explore` and `design` in the run's `report.json`. `automate` writes no report,
so it returns `decider`, `notRepaired` and `healed` instead; with `validate`, `healed` and `cost` are also in the run's
[`receipt.json`](receipt.md#cost-and-healed-locators). In shadow mode none of these keys appear: the answers go to
`runs/<id>/decider-shadow.json` (`decider-shadow-automate.json` for `automate`). A `decider: "off"` call is an
error while the server's environment sets `DECIDER_SHADOW=1`, just as `--decider off` is on the command line.

A typical agent flow: `design` a page → review the cases → `automate` the run dir it returned.

## Connect

Cairn reads the same environment as the CLI (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`,
`LLM_PROFILE`, …) — set them in the MCP client's environment. Config, role routing, and cost reporting
are reused from core unchanged.

### Claude Code

```bash
claude mcp add cairn -- cairn mcp
```

…or commit a project `.mcp.json`:

```json
{
  "mcpServers": {
    "cairn": {
      "command": "cairn",
      "args": ["mcp"],
      "env": { "ANTHROPIC_API_KEY": "sk-…" }
    }
  }
}
```

### Cursor

Add to `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project):

```json
{
  "mcpServers": {
    "cairn": {
      "command": "cairn",
      "args": ["mcp"],
      "env": { "ANTHROPIC_API_KEY": "sk-…" }
    }
  }
}
```

If `cairn` isn't on `PATH`, run it through `npx`:
`{ "command": "npx", "args": ["-y", "@plune-ai/cairn", "mcp"] }`.

## Notes

- Runs are written to `runs/<id>/` exactly like the CLI; the tool result includes `runDir`.
- Authenticated targets need a saved session — capture one with `cairn session capture` first, then
  pass `session: "<name>"`. See [Authenticated targets](sessions.md).
- The server is a thin adapter: each tool validates input, calls the same `runExploration` /
  `runDesign` core entry points the CLI uses, and returns a structured result. No new generation logic.

## Testing someone else's MCP server: `cairn mcp-test`

This page is about `cairn mcp`: Cairn **as** a server, for other agents to call. The other direction, where Cairn is the
client and tests a server you name (reads it, builds cases from its schemas and, only when you allow it, calls its tools),
is a separate command with its own guide: [`mcp-test.md`](./mcp-test.md), and a checklist in
[`runbooks/test-an-mcp-server.md`](./runbooks/test-an-mcp-server.md).

| | `cairn mcp` | `cairn mcp-test` |
|---|---|---|
| Cairn is | the server | the client |
| Who calls whom | an agent (Claude Code, Cursor) calls Cairn | Cairn calls your server |
| Calls made by default | only the ones the agent sends | none; calls need `--allow-*` |
| Guide | this page | [`mcp-test.md`](./mcp-test.md) |
