#!/usr/bin/env node
// Copyright 2026 Quantangle
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ctxgraph MCP server (stdio, newline-delimited JSON-RPC, zero deps).
import { createInterface } from 'node:readline';
import { dirname, join, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const g = await import(pathToFileURL(join(HERE, '..', 'lib', 'graph.mjs')).href);

import { detectProject as detectProjectShared } from '../lib/project.mjs';
const detectProject = (cwd = process.cwd()) => detectProjectShared(cwd);
const Q = await import(pathToFileURL(join(HERE, '..', 'lib', 'query.mjs')).href);

const TOOLS = [
  { name: 'ctx_recall', description: 'Search the persistent cross-session memory graph (decisions, findings, fixes, owner rules). Returns the best items that fit budget_tokens. Reports degraded/empty/locked states explicitly.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, project: { type: 'string', description: 'defaults to project of server cwd' }, budget_tokens: { type: 'number', description: 'default 1500' } }, required: ['query'] } },
  { name: 'ctx_note', description: 'Write a decision/finding/fix/learning back to the graph for future sessions. Deduplicated by id (kind+title); re-noting the same title updates instead of duplicating. Never put secret values in body; env-var NAMES only.',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: g.KINDS }, title: { type: 'string' }, body: { type: 'string' }, project: { type: 'string' }, links: { type: 'array', items: { type: 'string' }, description: 'node ids to link (relates_to)' } }, required: ['kind', 'title', 'body'] } },
  { name: 'ctx_error', description: 'Reach for this BEFORE debugging any error/stack trace/failed command: returns the stored fix if this error was hit before. Faster and cheaper than re-investigating or grepping logs.',
    inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'the error message or a distinctive line of it' }, project: { type: 'string', description: 'optional; default searches all projects' }, budget_tokens: { type: 'number', description: 'default 800' } }, required: ['text'] } },
  { name: 'ctx_file', description: 'Reach for this BEFORE reading or grepping a file you did not write this session: prior fixes, errors, decisions and owning project for that path. Accepts absolute or repo-relative paths.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, project: { type: 'string' }, budget_tokens: { type: 'number', description: 'default 800' } }, required: ['path'] } },
  { name: 'ctx_why', description: 'Reach for this when asked "why is it done this way / what did we decide about X" instead of reading code or git log. Returns decisions and owner rules, superseded ones marked.',
    inputSchema: { type: 'object', properties: { topic: { type: 'string' }, project: { type: 'string', description: 'defaults to project of server cwd, widening to all if unknown' }, budget_tokens: { type: 'number', description: 'default 800' } }, required: ['topic'] } },
  { name: 'ctx_timeline', description: 'Reach for this for "what changed/happened recently in this project" instead of git log or listing files. Newest first, one line each.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, since: { type: 'string', description: '7d (default), 36h, or ISO date' }, limit: { type: 'number', description: 'default 15, max 40' }, kinds: { type: 'array', items: { type: 'string', enum: g.KINDS } }, budget_tokens: { type: 'number' } } } },
  { name: 'ctx_project', description: 'Reach for this on first contact with a project: its standing instructions plus what the graph holds (node counts by kind). Cheaper than reading CLAUDE.md and memory files.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'defaults to project of server cwd' }, budget_tokens: { type: 'number' } } } },
  { name: 'ctx_related', description: 'Reach for this to follow a thread from a node id returned by another ctx_* tool (fix, error, decision, file) to its neighbours, without a new search.',
    inputSchema: { type: 'object', properties: { node_id: { type: 'string' }, depth: { type: 'number', description: '1 (default) or 2' }, budget_tokens: { type: 'number', description: 'default 800' } }, required: ['node_id'] } },
  { name: 'ctx_stats', description: 'Graph size by kind/project, embedding coverage, Ollama state.', inputSchema: { type: 'object', properties: {} } },
];

async function call(name, a = {}) {
  if (name === 'ctx_recall') {
    const project = a.project || detectProject();
    const r = await g.recall(String(a.query ?? ''), { project, budget_tokens: Math.min(a.budget_tokens || 1500, 8000) });
    return r;
  }
  if (name === 'ctx_note') {
    const project = a.project || detectProject();
    if (!a.title || !a.body) throw new Error('title and body required');
    g.addNode({ kind: 'project', slug: project, project, title: project, body: `project ${project}`, source: 'ctx_note' }); // idempotent
    const n = g.addNode({ kind: a.kind, slug: a.title, project, title: a.title, body: a.body, source: 'ctx_note' });
    const edges = []; const skipped = [];
    try { g.addEdge(n.id, g.nodeId('project', project), 'in_project'); } catch (e) { skipped.push(`in_project: ${e.message}`); }
    for (const l of a.links || []) {
      try { edges.push(g.addEdge(n.id, l, 'relates_to').dst); } catch (e) { skipped.push(`${l}: ${e.message}`); }
    }
    return { ...n, project, linked: edges, skipped_links: skipped, note: n.action === 'unchanged' ? 'duplicate; graph not grown' : undefined };
  }
  if (name === 'ctx_error') return await Q.ctxError(a);
  if (name === 'ctx_file') return Q.ctxFile(a);
  if (name === 'ctx_why') return await Q.ctxWhy({ ...a, default_project: detectProject() });
  if (name === 'ctx_timeline') return Q.ctxTimeline({ ...a, default_project: detectProject() });
  if (name === 'ctx_project') return Q.ctxProject({ ...a, default_project: detectProject() });
  if (name === 'ctx_related') return Q.ctxRelated(a);
  if (name === 'ctx_stats') return await g.stats();
  throw new Error(`unknown tool ${name}`);
}

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  const { id, method, params } = m;
  if (id === undefined) return; // notification
  try {
    if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ctxgraph', version: '0.1.0' } } });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      try {
        const r = await call(params.name, params.arguments);
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r) }] } });
      } catch (e) {
        return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `${e.state || 'error'}: ${e.message}` }] } });
      }
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${method}` } });
  } catch (e) { send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } }); }
});
