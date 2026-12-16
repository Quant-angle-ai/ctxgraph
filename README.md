# ctxgraph

A local memory graph for Claude Code. It stores decisions, findings, fixes and standing rules in a SQLite file on your machine, and injects the few that are relevant into each prompt. It also caps oversize tool results before they reach the context window.

## The problem

1. **The agent re-derives the same context every session.** What you decided last week, the bug you already root-caused, the rule you keep repeating: none of it survives the session boundary unless you paste it back. ctxgraph keeps it in a graph and recalls the relevant part at prompt time, within a token budget.
2. **Oversize tool results eat the context window.** One `cat` of a large log or one broad `grep` can put tens of kilobytes into context that the model reads on every later turn. A `PostToolUse` hook caps those results, writes the full text to disk, and leaves a pointer showing exactly how to retrieve a slice.

If neither of those is a problem for you, you do not need this.

## What it is

- Zero npm dependencies. Storage is `node:sqlite` with FTS5 full-text search.
- Optional semantic recall: if a local [Ollama](https://ollama.com) is reachable with `nomic-embed-text`, nodes are embedded and recall blends vector and keyword matches. Without Ollama, recall is keyword-only and still works.
- Two Claude Code hooks and one MCP server (below).
- All data stays on your machine. The only network traffic is to your local Ollama (`127.0.0.1`).

## Requirements

Node.js with `node:sqlite`. **Tested on Node v24.14.1 (macOS)**, where `node:sqlite` loads without a flag, FTS5 works and the test suite passes. No other version has been tested. `package.json` declares `>=24.0.0`; `node:sqlite` was introduced in Node 22.5 behind `--experimental-sqlite`, so on anything older than 24 you may need that flag — run `npm test` first to find out. `node:sqlite` is still marked experimental and prints a warning; the bin scripts suppress it with `--disable-warning=ExperimentalWarning`.

## Quick install

    git clone https://github.com/Quant-angle-ai/ctxgraph && cd ctxgraph
    bin/ctxgraph-install --dry-run   # show exactly what would change
    bin/ctxgraph-install             # idempotent; backs up settings.json and ~/.claude.json first

It syncs the app, registers the hooks and the MCP server, installs the `/ctx-recall`, `/ctx-why`, `/ctx-error`, `/ctx-note`, `/ctx-doctor`, `/ctx-hydrate` commands, and schedules the hydrator (macOS). `bin/ctxgraph-install --uninstall` removes only what it added and never deletes `graph.db`.

As a Claude Code plugin (hooks + MCP server + commands, loaded from the plugin root): the manifest is in `.claude-plugin/`. The plugin does not install the SessionStart health check or the launchd hydrator; use `ctxgraph-install` for the full setup. Do not enable both, or the hooks run twice.

## Install (manual)

```sh
git clone https://github.com/Quant-angle-ai/ctxgraph.git
cd ctxgraph
npm test                         # sanity check on your Node
ln -s "$PWD"/bin/ctxgraph* ~/.local/bin/   # or add ./bin to PATH
```

`ctxgraph-sync` copies the checkout to a stable path, `~/.claude/ctxgraph/app`, so your hooks keep working while you edit or switch branches in the repo. Source defaults to the checkout containing the script; override with `CTXGRAPH_SRC`. `ctxgraph-doctor` assumes this stable path. If you would rather point hooks at the checkout directly, that works, but `ctxgraph-doctor` will warn about it.

```sh
ctxgraph-sync
ctxgraph-doctor
```

## Register the hooks

Add to `~/.claude/settings.json` (merge with your existing `hooks` object). Replace `/home/you` with your home directory; use absolute paths.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /home/you/.claude/ctxgraph/app/hooks/inject.mjs",
            "timeout": 5
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /home/you/.claude/ctxgraph/app/hooks/trim.mjs",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

- **`inject.mjs` (UserPromptSubmit)** reads the prompt, detects the project (git root; worktrees resolve to the main repo), recalls relevant nodes above a relevance floor, and returns them as `additionalContext` within a token budget. Hard wall-clock limit is 800 ms (`CTXGRAPH_HOOK_TIMEOUT_MS`). On any failure or timeout it injects nothing and logs to `~/.claude/ctxgraph/hook.log`. Prompts under 12 characters and slash commands are skipped.
- **`trim.mjs` (PostToolUse)** caps tool results larger than 25 KB (`CTXGRAPH_TRIM_BYTES`), keeping a head and tail and writing the full, secret-redacted text to `~/.claude/ctxgraph/spill/`. The replacement states how many bytes were withheld and the exact retrieval command (`node trim.mjs --get ID [--lines a-b | --grep RE | --head N | --tail N]`). It does not trim errors, stack traces, non-zero exits, stderr or images. It also suppresses an identical re-`Read` of an unchanged file (keyed on content hash). It fails open: on error or a 450 ms timeout the original result passes through untouched. It rewrites results through the `updatedToolOutput` field of the hook response. That mechanism has only been exercised against one Claude Code build and is not verified across versions, so confirm trimming actually happens on yours before relying on it (`ctxgraph-waste` and the spill directory will show whether it did).

Spill files are pruned after 3 days or 500 MB (`CTXGRAPH_SPILL_DAYS`, `CTXGRAPH_SPILL_MAX_MB`).

## Register the MCP server

```sh
claude mcp add --scope user ctxgraph -- node /home/you/.claude/ctxgraph/app/mcp/ctxgraph_mcp.mjs
```

or in `~/.claude.json`:

```json
{
  "mcpServers": {
    "ctxgraph": {
      "command": "node",
      "args": ["/home/you/.claude/ctxgraph/app/mcp/ctxgraph_mcp.mjs"]
    }
  }
}
```

Tools: `ctx_recall` (search within a token budget), `ctx_note` (write a decision/finding/fix/learning back; deduplicated by kind+title), `ctx_stats` (counts, embedding coverage, Ollama state). Read-only query tools, each capped by `budget_tokens` and returning terse lines with a named `state=`: `ctx_error` (seen this error before? linked fix), `ctx_file` (history of a path), `ctx_why` (decision trail, superseded ones marked), `ctx_timeline`, `ctx_project`, `ctx_related`.

## CLI

All output is JSON (`--pretty` to indent).

| Command | What it does |
|---|---|
| `ctxgraph add --kind K --title T [--body B \| stdin] [--project P] [--source S] [--meta JSON] [--no-embed]` | Add or update a node (deduplicated by id). |
| `ctxgraph link SRC DST REL [--weight N]` | Add a typed edge. |
| `ctxgraph recall "query" [--project P] [--budget TOKENS] [--kinds a,b] [--fts-only]` | Recall within a token budget (default 2000). |
| `ctxgraph embed [--limit N]` | Embed nodes that have no embedding yet (needs Ollama). |
| `ctxgraph stats [--no-probe]` | Counts by kind and project, embedding coverage, Ollama state. |
| `ctxgraph gc [--apply] [--older-than-days N] [--kinds a,b]` | Remove orphan edges/embeddings and optionally expired nodes. Dry run unless `--apply`. |
| `ctxgraph-profile list\|show\|add\|edit\|pin\|unpin\|disable\|enable\|promote\|demote\|resolve\|render\|seed\|learn` | Per-project standing-instruction profiles with provenance; learned rules always carry evidence node ids. |
| `ctxgraph-waste [--days N] [--since ISO] [--until ISO] [--threshold N] [--top N] [--json] [--dir DIR]` | Scans `~/.claude/projects/*/*.jsonl` transcripts and reports where tokens went (oversize results, repeated reads). |
| `ctxgraph-doctor` | Checks that the app is installed, both hooks and the MCP server are registered, the graph opens, recall is landing (from `hook.log`), and Ollama is reachable. Exits non-zero on failure. |
| `ctxgraph-sync` | Copies the checkout to `~/.claude/ctxgraph/app` with `rsync --delete`. |
| `ctxgraph-backfill` | Loops `ctxgraph embed` until nothing is pending, tolerating transient Ollama errors; gives up (and says so) after 12 consecutive failures. Logs to `~/.claude/ctxgraph/embed-backfill.log`. |

## Data model

Nodes have `id, kind, project, title, body, meta, source, hash, created_at, updated_at`. Edges are `(src, dst, rel, weight)`. The schema is in `schema.sql`.

| | Values |
|---|---|
| Node kinds | `project` `session` `decision` `finding` `fix` `file` `tool` `agent` `learning` `artifact` `error` `owner_rule` `prompt_profile` |
| Edge relations | `in_project` `about` `caused_by` `fixed_by` `supersedes` `relates_to` `produced` `verified_by` `contradicts` |

## Where data lives

`~/.claude/ctxgraph/graph.db` (override with `CTXGRAPH_DB`; base directory with `CTXGRAPH_HOME`). Hook log, spill files and hook state are under the same directory. Nothing is uploaded anywhere. Embeddings are computed by your local Ollama (`CTXGRAPH_OLLAMA`, default `127.0.0.1:11434`, `:11435`, `:11437`).

## Redaction

Secret values are removed before anything is written: every node write passes through `redact()` (key/token/secret/password-style assignments, `Bearer` tokens, and common key shapes such as `sk-`, `ghp_`, `AKIA`, JWTs), keeping the variable name and dropping the value. The same applies to spill files and the hook log. This is pattern-based: it will miss secrets that do not look like secrets. Treat the graph as sensitive, do not commit it (`*.db` is in `.gitignore`), and do not put secret values in `ctx_note` bodies.

## Limitations

- **Recall does not reach subagents.** `UserPromptSubmit` does not fire for subagents (Task/Agent tool), so injected memory is only seen by the main session. Subagents can still call the MCP tools if they have them, but nothing is injected for them.
- Recall quality depends on what is in the graph. Nothing is written automatically except by the importers and by what you or the agent `ctx_note`. An empty graph injects nothing.
- Relevance is a keyword/embedding score with a floor; it can miss relevant nodes and surface stale ones. Use `supersedes`/`contradicts` edges and `gc` to curate.
- The 800 ms hook budget means a cold Ollama model can cause a timeout, in which case you get keyword-only recall or nothing for that prompt (logged).
- `ctxgraph-profile learn` derives rules from repeated graph signals without an LLM unless configured (`CTXGRAPH_LLM`); treat learned rules as suggestions and review them.
- `bin/port.mjs` and `scripts/seed.mjs` are importers written for the author's own memory layout (Claude Code project memory directories, `.remember/`, git history). They contain author-specific paths and are not general-purpose; read them before running.
- No benchmarks. I have not measured token savings across a population of sessions, so this README makes no such claim.
- `node:sqlite` is experimental in Node; its API may change.

## License

Apache License 2.0. See `LICENSE` and `NOTICE`. Copyright 2026 Quantangle.
