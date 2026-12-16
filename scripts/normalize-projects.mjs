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
// Merge duplicate worktree-derived `project` keys in the ctxgraph DB. Default --dry-run; --apply backs up first.
// A key is merged only with evidence: (a) the worktree dir still exists and `git rev-parse --git-common-dir`
// names the main repo, or (b) the Claude session dir recorded in node.source ends in the repo name
// configured worktreePatterns (~/.claude/ctxgraph/port.config.json). Anything else is LEFT ALONE and reported.
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename } from 'node:path';
import { canonicalRepoDir, norm } from '../lib/project.mjs';
import { loadPortConfig, re as mkRe, expand } from '../lib/portconfig.mjs';

const APPLY = process.argv.includes('--apply'); // default (and --dry-run) = read-only report
const CONF = loadPortConfig();
const WT_PATTERNS = (CONF.cfg.worktreePatterns || []).map((w) => ({ re: mkRe(w.match), group: w.group ?? 1 })).filter((w) => w.re);
const DB = process.env.CTXGRAPH_DB || join(homedir(), '.claude', 'ctxgraph', 'graph.db');
const db = new DatabaseSync(DB, { readOnly: !APPLY });
const keys = db.prepare("SELECT project p, count(*) c FROM node WHERE project IS NOT NULL GROUP BY p").all();
const known = new Set(keys.map((k) => k.p));
const nullCount = db.prepare('SELECT count(*) c FROM node WHERE project IS NULL').get().c;

// Directories a key's nodes were derived from: graphify reports (~/k/<name>/...), Claude session dirs.
function evidence(p) {
  const rows = db.prepare('SELECT source FROM node WHERE project=? AND source IS NOT NULL LIMIT 200').all(p);
  const dirs = new Set(), claudeDirs = new Set();
  for (const { source } of rows) {
    let m = source.match(/^(\/[^:]*?)\/graphify-out\//); if (m) dirs.add(m[1]);
    m = source.match(/\/\.claude\/projects\/(-[^/]+)\//); if (m) claudeDirs.add(m[1]);
  }
  return { dirs: [...dirs], claudeDirs: [...claudeDirs] };
}
// Claude encodes '/' and '.' etc. as '-', so decoding is ambiguous: only test candidates that actually exist.
function decodeExisting(enc) {
  const parts = enc.replace(/^-/, '').split('-'); // greedy join, longest existing path wins
  const walk = (base, i) => {
    if (i === parts.length) return base;
    for (let j = parts.length; j > i; j--) {
      for (const sep of ['-', '_', ' ', '.']) {
        const seg = parts.slice(i, j).join(sep);
        const cand = join(base, seg);
        if (existsSync(cand)) { const r = walk(cand, j); if (r) return r; }
      }
    }
    return null;
  };
  return walk('/', 0);
}

function resolve(p) {
  if (norm(p) !== p && known.has(norm(p))) return { to: norm(p), why: `exact slug match after normalisation ('${p}' -> '${norm(p)}')` };
  const ev = evidence(p);
  for (const d of ev.dirs) if (existsSync(join(d, '.git'))) {
    const main = canonicalRepoDir(d, 2000);
    if (main) return { to: norm(basename(main)), why: `git common-dir of ${d} -> ${main}` };
  }
  for (const c of ev.claudeDirs) {
    const d = decodeExisting(c);
    if (d && existsSync(join(d, '.git'))) { const main = canonicalRepoDir(d, 2000); if (main) return { to: norm(basename(main)), why: `git common-dir of session cwd ${d} -> ${main}` }; }
    // worktree dir gone: only the optional config patterns (worktreePatterns) can name the repo; the captured group must be an existing key
    for (const w of WT_PATTERNS) {
      const m = c.toLowerCase().match(w.re); const t = m && m[w.group] && norm(m[w.group]);
      if (t && known.has(t)) return { to: t, why: `session dir ${c} matches worktree pattern -> ${t}` };
    }
  }
  // the key may be a repo/worktree directory name under a configured scan root (e.g. a worktree checked out beside the main repo)
  for (const root of (CONF.cfg.scanRoots || []).map(expand)) {
    const d = join(root, p);
    if (existsSync(join(d, '.git'))) { const main = canonicalRepoDir(d, 2000); const t = main && norm(basename(main)); if (t && t !== p) return { to: t, why: `scan-root dir ${d} is a worktree of ${main}` }; }
  }
  // the key itself is a slug of the encoded session dir: owner-config worktree patterns may name the repo directly
  for (const w of WT_PATTERNS) {
    const m = `-${p}`.match(w.re); const t = m && m[w.group] && norm(m[w.group]);
    if (t && known.has(t) && t !== p) return { to: t, why: `key matches worktree pattern -> ${t}` };
  }
  return null;
}

const plan = [], left = [];
for (const { p, c } of keys) {
  const r = resolve(p);
  if (r && r.to !== p && known.has(r.to)) plan.push({ from: p, c, to: r.to, why: r.why });
  else if (r && r.to !== p) left.push({ from: p, c, why: `resolves to '${r.to}' but that key does not exist in DB (not creating one): ${r.why}` });
  else left.push({ from: p, c, why: r ? 'already canonical' : 'no evidence' });
}

// Table: group identical (to, why-pattern) for readability
const groups = new Map();
for (const x of plan) { const k = `${x.to}\t${x.why.replace(/[0-9a-f]{10}/g, '<id>')}`; const g = groups.get(k) || { to: x.to, why: x.why.replace(/[0-9a-f]{10}/g, '<id>'), keys: [], nodes: 0 }; g.keys.push(x.from); g.nodes += x.c; groups.set(k, g); }
console.log(`mode: ${APPLY ? 'APPLY' : 'DRY-RUN'}  db: ${DB}`);
console.log(`config: ${CONF.state} (${CONF.path}); worktree patterns: ${WT_PATTERNS.length}`);
console.log('\nOLD KEY | NODES | NEW KEY | REASON');
for (const g of groups.values()) console.log(g.keys.length === 1 ? `${g.keys[0]} | ${g.nodes} | ${g.to} | ${g.why}` : `${g.keys.length} keys e.g. ${g.keys[0]} | ${g.nodes} | ${g.to} | ${g.why}`);
const leftAlone = left.filter((l) => l.why !== 'already canonical');
console.log(`\nLEFT ALONE (${leftAlone.length}) - no evidence / unresolvable, NOT merged:`);
for (const l of leftAlone) console.log(`  ${l.from} (${l.c}) - ${l.why}`);

const targets = new Set(plan.map((x) => x.to));
const afterKeys = keys.length - plan.length;
console.log(`\nBEFORE: ${keys.length} distinct project keys (+${nullCount} nodes with NULL project)`);
console.log(`AFTER : ${afterKeys} distinct project keys; ${plan.length} keys collapse into ${targets.size} (${[...targets].join(', ')})`);

if (!APPLY) { console.log('\ndry-run only; re-run with --apply to write (backs up first).'); process.exit(0); }

const bak = `${DB}.bak-normalize-${new Date().toISOString().replace(/[:.]/g, '-')}`;
db.close();
copyFileSync(DB, bak); console.log(`backup: ${bak}`);
const w = new DatabaseSync(DB); w.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
try {
  for (const { from, to } of plan) {
    // edges pointing at the old project node move to the canonical one; then drop the now-empty old project node
    w.prepare("UPDATE OR IGNORE edge SET dst=? WHERE dst=?").run(`project:${to}`, `project:${from}`);
    w.prepare("UPDATE OR IGNORE edge SET src=? WHERE src=?").run(`project:${to}`, `project:${from}`);
    w.prepare("DELETE FROM edge WHERE dst=? OR src=?").run(`project:${from}`, `project:${from}`);
    w.prepare("DELETE FROM node WHERE id=? AND kind='project'").run(`project:${from}`);
    w.prepare('UPDATE node SET project=? WHERE project=?').run(to, from);
  }
  w.exec('COMMIT');
} catch (e) { w.exec('ROLLBACK'); console.error('rolled back:', e.message); process.exit(1); }
const after = w.prepare('SELECT count(DISTINCT project) c FROM node').get().c;
console.log(`applied. distinct project keys now: ${after}`);
