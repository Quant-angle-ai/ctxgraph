---
description: Has this error been seen and fixed before
argument-hint: <error text>
---
Call the MCP tool `ctx_error` with text: $ARGUMENTS. If a stored fix is returned, apply it; otherwise debug normally. A named state (`no_match`, `db_locked`, `unknown_project`, `degraded_fts_only`) comes back instead of silence; only `no_match` means nothing is recorded. Report other states as a fault, not as "no memory".
