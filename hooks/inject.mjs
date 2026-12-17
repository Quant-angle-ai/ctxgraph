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
// UserPromptSubmit hook: inject budgeted, relevance-floored ctxgraph memory.
// Contract: ALWAYS exit 0, never throw, hard 800ms wall clock. Failure => silence + log (or a named-state line).
import { appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveIncoming, projectKeyCounts } from '../lib/project.mjs';
import { loadPortConfig, re as mkRe } from '../lib/portconfig.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BUDGET = Math.max(100, parseInt(process.env.CTXGRAPH_BUDGET || '1500', 10) || 1500);
const FLOOR = parseFloat(process.env.CTXGRAPH_FLOOR || '0.35');
const HARD_MS = parseInt(process.env.CTXGRAPH_HOOK_TIMEOUT_MS || '800', 10);
const XFLOOR = Math.min(0.95, FLOOR + 0.15); // cross-project recall (project unresolved) must clear a higher bar
const LOG = join(homedir(), '.claude', 'ctxgraph', 'hook.log');
const tok = (s) => Math.max(1, Math.ceil(String(s).length / 4));

// secrets: log/inject NAMES only, never values
const SECRET_RES = [
  [/\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*)\s*[=:]\s*\S+/g, '$1=<redacted>'],
  [/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[bap]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,})/g, '<redacted>'],
];
const scrub = (s) => SECRET_RES.reduce((o, [re, to]) => o.replace(re, to), String(s ?? ''));

function log(msg) {
  try { mkdirSync(dirname(LOG), { recursive: true }); appendFileSync(LOG, `${new Date().toISOString()} ${scrub(msg).slice(0, 400)}\n`); } catch {}
}
function out(text) {
  if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } }));
  process.exit(0);
}
const STOP = new Set('the a an and or of to in on for with is are was were be it this that how what why when do does did can could should would i you we my your me not no yes please just make use using from by as at if then than so but about into out up all any'.split(' '));
const terms = (s) => [...new Set(String(s).toLowerCase().match(/[a-z0-9_.-]{3,}/g) || [])].filter((w) => !STOP.has(w));

// watchdog: silence + log on timeout
const wd = setTimeout(() => { log(`timeout>${HARD_MS}ms: injected nothing`); out(''); }, HARD_MS);

async function readStdin() {
  const chunks = []; for await (const c of process.stdin) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

async function main() {
  const t0 = Date.now();
  const inp = await readStdin();
  const prompt = String(inp.prompt ?? '').trim();
  const qt = terms(prompt);
  if (prompt.length < 12 || prompt.startsWith('/') || qt.length === 0) return out('');
  let g;
  try { g = await import(pathToFileURL(join(HERE, '..', 'lib', 'graph.mjs')).href); }
  catch (e) { log(`graph load failed: ${e.message}`); return out(`[ctxgraph project=? state=unavailable] memory tool is broken (graph module failed to load); this is NOT "no relevant memory".`); }
  let res = { project: null, how: 'unresolved' };
  try {
    const cfg = loadPortConfig().cfg;
    const rules = (cfg.cwdRules || []).map((r) => ({ re: mkRe(r.match), project: r.project })).filter((r) => r.re && r.project);
    const patterns = (cfg.worktreePatterns || []).map((w) => ({ re: mkRe(w.match), group: w.group ?? 1 })).filter((w) => w.re);
    res = resolveIncoming(inp.cwd, { keys: projectKeyCounts(g.open()), rules, patterns });
  } catch (e) { log(`resolve failed: ${e.message}`); res = { project: basename(inp.cwd || '') || 'unknown', how: 'unresolved' }; }
  const project = res.project;
  const via = res.how === 'direct' ? '' : ` via=${res.how}`;
  const head = `[ctxgraph project=${project}${via}`;
  const where = `cwd=…/${basename(inp.cwd || '')} how=${res.how}`;

  const room = BUDGET - 60; // header + write-back hint overhead is inside the budget
  let r = await Promise.race([
    g.recall(prompt, { project, budget_tokens: room }),
    new Promise((res) => setTimeout(() => res(null), Math.max(150, HARD_MS - 350))),
  ]);
  let note = '';
  if (!r) { r = await g.recall(prompt, { project, budget_tokens: room, forceFtsOnly: true }); note = ' embeddings=skipped(slow)'; }

  if (r.state === 'db_locked' || r.state === 'db_error') {
    log(`recall ${r.state}: ${r.error}`);
    return out(`${head} state=${r.state}] memory DB unavailable (${scrub(r.error).slice(0, 120)}); this is NOT "no relevant memory". Proceed without it.`);
  }
  if (r.project_state === 'unknown_project') {
    // Project could not be mapped to any stored key. Widen scope ONLY with a higher floor, keyword-only, every line tagged with its real project, header keeps state=unknown_project.
    const x = await g.recall(prompt, { budget_tokens: room, forceFtsOnly: true });
    const xneed = Math.min(3, qt.length);
    const xkeep = (x.items || []).filter((it) => it.score >= XFLOOR && qt.filter((w) => (it.title + ' ' + it.text).toLowerCase().includes(w)).length >= xneed).slice(0, 4);
    const xlines = xkeep.map((it) => scrub(`- [${it.project || '?'}] ${it.kind}:${it.title} — ${it.text}`.replace(/\s+/g, ' ')).slice(0, 600));
    log(`unknown project ${project} ${where} cross=${xlines.length}`);
    const xhead = `${head} state=unknown_project scope=cross-project embeddings=skipped`;
    const xblock = xlines.length ? `${xhead} items=${xlines.length}]\nproject could not be resolved; these come from OTHER projects (tagged) and may not apply.\n${xlines.join('\n')}` : '';
    if (xblock && tok(xblock) <= BUDGET) return out(xblock);
    return out(`${head} state=unknown_project] nothing stored for this project yet; use ctx_note to record decisions/findings.`);
  }
  if (!r.items.length && r.omitted?.count === 0) {
    // graph exists for project but nothing matched: silence beats noise
    log(`no match project=${project} how=${res.how} ${Date.now() - t0}ms`); return out('');
  }
  const need = Math.min(2, qt.length);
  const keep = r.items.filter((it) => {
    if (it.score < FLOOR) return false;
    const hay = (it.title + ' ' + it.text).toLowerCase();
    return qt.filter((w) => hay.includes(w)).length >= need;
  });
  if (!keep.length) { log(`below floor project=${project} top=${r.items[0]?.score ?? 'n/a'}`); return out(''); }

  const state = r.state === 'ok' ? '' : ` state=${r.state}`;
  let lines = [], used = 0;
  const emb = r.embeddings?.state && r.embeddings.state !== 'available' ? ` embeddings=${r.embeddings.state}` : note;
  const tail = '(ctx_note records decisions/findings; ctx_recall searches deeper)';
  const budgetFor = BUDGET - tok(head + state + emb + ']') - tok(tail) - 4;
  for (const it of keep) {
    const line = scrub(`- ${it.kind}:${it.title} — ${it.text}`.replace(/\s+/g, ' '));
    const c = tok(line);
    if (used + c > budgetFor) continue;
    lines.push(line); used += c;
  }
  if (!lines.length) return out('');
  const block = `${head}${state}${emb} items=${lines.length}]\n${lines.join('\n')}\n${tail}`;
  const total = tok(block);
  log(`injected items=${lines.length} tokens=${total}/${BUDGET} project=${project} how=${res.how} ${Date.now() - t0}ms`);
  return out(total <= BUDGET ? block : '');
}

main().catch((e) => { log(`hook error: ${e?.message}`); out(''); }).finally(() => clearTimeout(wd));
