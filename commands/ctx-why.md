---
description: Show the decision trail for a topic
argument-hint: <topic>
---
Call the MCP tool `ctx_why` with topic: $ARGUMENTS (prefer it over git log or reading code). Summarise decisions, newest first, superseded ones marked. A named state (`no_match`, `db_locked`, `unknown_project`, `degraded_fts_only`) comes back instead of silence; only `no_match` means nothing is recorded. Report other states as a fault, not as "no memory".
