---
description: Search the ctxgraph memory graph
argument-hint: <query>
---
Call the MCP tool `ctx_recall` with query: $ARGUMENTS (prefer it over shelling out; fall back to `ctxgraph recall` only if the tool is unavailable). Show the hits tersely. A named state (`no_match`, `db_locked`, `unknown_project`, `degraded_fts_only`) comes back instead of silence; only `no_match` means nothing is recorded. Report other states as a fault, not as "no memory".
