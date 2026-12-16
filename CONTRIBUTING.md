# Contributing

## Rules

- **Zero dependencies.** No npm packages, runtime or dev. Use Node built-ins only (`node:sqlite`, `node:test`, `node:fs`, ...). A PR that adds a `dependencies` entry will not be merged.
- **Node:** develop and test on Node `>=24.14.1` (the version the project is verified on). `node:sqlite` is the gate.
- **Hooks fail open.** A hook must never block or break a session: always exit 0, never throw, respect the wall-clock budget, and on failure either say nothing or emit a named-state line.
- **Licence header.** New source files carry the Apache-2.0 short header (copy from any `.mjs`; after the shebang if there is one).
- **No private data.** No real project names, hostnames, home paths or secrets in code, fixtures or tests. Use synthetic equivalents (`web-app`, "staging box").

## Design rule: unknown is a named state

Anything the code cannot determine must be reported as an explicit, named state (`unknown`, `degraded`, `unavailable`, `locked`, ...). Never report it as `0`, never as `ok`, never as silent success. Examples already in the code: `ctxgraph-doctor` prints `unknwn` rather than `ok` when it cannot read a file; `ctxgraph-backfill` says "giving up", not "done", after repeated failures; recall reports degraded and empty states instead of returning an empty list quietly. New code should follow the same rule, and a review comment citing it is sufficient grounds to ask for a change.

## Tests

```sh
npm test      # node --test test/*.test.mjs
```

Tests use a throwaway database via `CTXGRAPH_DB=/tmp/...`; never point tests at `~/.claude/ctxgraph/graph.db`. Add a test for behaviour you change.
