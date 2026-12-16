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
// ctxgraph porter: loads the owner's existing context into the graph. Idempotent + resumable.
//
// Usage: node bin/port.mjs [--db PATH] [--graph PATH_TO_graph.mjs] [--only memory,remember,standing,docs,graphify,git,transcripts]
//                          [--project NAME | --all] [--force] [--llm] [--llm-limit N] [--git-days N] [--max-files N] [--dry | --dry-run]
// Scope: memory/remember/docs come from the project at the current directory (Claude dir = ~/.claude/projects/<cwd with non-alphanumerics -> '-'>).
//   --project NAME limits transcripts to Claude dirs whose derived project is NAME; --all imports every dir.
// Local tuning (automated-prompt patterns, standing-orders path, scan roots) lives in ~/.claude/ctxgraph/port.config.json
// (override: CTXGRAPH_PORT_CONFIG); see lib/portconfig.mjs. No config = generic defaults, reported as config:absent in the output.
// --llm needs CTXGRAPH_LLM (path or file URL of an ES module exporting complete(kind, prompt, {timeoutMs}) -> {state,text}); unset = reported 'llm: unset', never a crash.
//
// Graph API: ../lib/graph.mjs (open/addNode/addEdge/close); adapter below also tolerates a legacy openGraph shape.
// (legacy notes)
//   export function openGraph(dbPath) -> g           [open | createGraph | default]
//   g.upsertNode({id,kind,project,title,body,meta(JSON string),source,hash,created_at?})   [putNode | upsert]
//   g.addEdge({src,dst,rel,weight,meta(JSON string)})  (idempotent on src,dst,rel)          [putEdge | link]
//   g.getNode(id) -> {hash}|undefined (optional; else g.db.prepare('SELECT hash FROM node WHERE id=?'))
//   g.db.exec (optional, used for BEGIN/COMMIT batching), g.close() (optional)
// NEVER stored: secret values (redacted to the env-var NAME), emails, long digit runs, tool-result bytes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { loadPortConfig, expand, anyOf, re as mkRe, encodeCwd } from '../lib/portconfig.mjs';
import { detectProject, canonicalProjectForDir } from '../lib/project.mjs';

const HOME = os.homedir();
const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (n) => argv.includes('--' + n);
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const DB = opt('db', process.env.CTXGRAPH_DB || path.join(HOME, '.ctxgraph', 'ctxgraph.db'));
const ONLY = new Set(opt('only', 'memory,remember,standing,docs,graphify,git,transcripts,causal').split(','));
const FORCE = flag('force'), DRY = flag('dry') || flag('dry-run'), USE_LLM = flag('llm');
const LLM_LIMIT = +opt('llm-limit', 50), GIT_DAYS = +opt('git-days', 365), MAX_FILES = +opt('max-files', 1e9);
// Budgets for unattended runs (bin/ctxgraph-hydrate): stop cleanly, report why, resume next run from the watermark.
const MAX_NODES = +opt('max-nodes', 1e12), DEADLINE = +opt('deadline', 0) || Infinity, GIT_SINCE = opt('git-since', null), MEM_ALL = flag('mem-all');
let newNodes = 0, stopped = null;
const overBudget = () => { if (stopped) return true; if (Date.now() > DEADLINE) stopped = 'max-seconds'; else if (newNodes >= MAX_NODES) stopped = 'max-nodes'; return !!stopped; };
const CONF = loadPortConfig(); const CFG = CONF.cfg;
const PROJ_DIR = path.join(HOME, '.claude', 'projects');
const CWD = process.cwd();
const CUR_PROJECT = detectProject(CWD); // slug of the repo at cwd (worktrees resolve to the main repo)
const REPO_ROOT = (() => { try { return execFileSync('git', ['-C', CWD, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || CWD; } catch { return CWD; } })();
const ALL = flag('all') || CFG.defaultAll === true, ONLY_PROJECT = opt('project', null);
// Claude dir for this cwd; fall back to the git root's encoding when launched from a subdirectory.
const MEM_DIR = [CWD, REPO_ROOT].map((d) => path.join(PROJ_DIR, encodeCwd(d), 'memory')).find((d) => fs.existsSync(d)) || path.join(PROJ_DIR, encodeCwd(CWD), 'memory');
const FS3 = REPO_ROOT; // current project's working tree: .remember/ and docs/ are read from here
const SCAN_ROOTS = (CFG.scanRoots || []).map(expand).filter((d) => fs.existsSync(d));
const kids = () => SCAN_ROOTS.flatMap((r) => fs.readdirSync(r).map((d) => path.join(r, d)));
const HOME_ENC = encodeCwd(HOME);
const AUTOMATED = anyOf(CFG.automatedPrompts); // null = no dir is treated as automated
const STRIP = (CFG.projectStrip || []).map(mkRe).filter(Boolean);
process.env.CTXGRAPH_DB = DB; // lib's addNode() re-opens via dbPath(); keep it on the same file
const T0 = Date.now();

// ---------- helpers ----------
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const h8 = (s) => sha(s).slice(0, 10);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'x';
const cap = (s, n) => (s.length > n ? s.slice(0, n) + ' ...[truncated]' : s);
const SKIP_PERSONAL = anyOf(['bank', 'password', 'credential', 'login', 'secret', ...(CFG.skipMemoryFiles || [])]); // personal/financial/credential memory files are never ingested (extend via skipMemoryFiles)

const REDACT = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<private-key-redacted>'],
  [/\b([A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIAL|COOKIE|AUTH)[A-Za-z0-9_]*)(\s*[=:]\s*)(["']?)[^\s"'`,;)}\]]{6,}\3/gi, (m, n, sep) => `${n}${sep}<redacted:${n}>`],
  [/("(?:password|passwd|secret|token|api[_-]?key|authorization)"\s*:\s*")[^"]{4,}(")/gi, '$1<redacted>$2'],
  [/\b(sk-(?:ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,})\b/g, '<token-redacted>'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{12,}/gi, '$1 <redacted>'],
  [/(:\/\/)[^\s:@\/]+:[^\s@\/]+@/g, '$1<userinfo-redacted>@'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '<email>'],
  [/\b[0-9a-f]{40,}\b/gi, '<hex>'],
  [/\b\d{9,}\b/g, '<digits>'],
];
const redact = (s) => { let o = String(s ?? ''); for (const [re, to] of REDACT) o = o.replace(re, to); return o; };

// ---------- graph adapter ----------
// Real lib API (lib/graph.mjs): open(path)->db (singleton), addNode(n)->{action}, addEdge(src,dst,rel,{weight,meta}), close().
// Falls back to a legacy shape (openGraph/upsertNode/addEdge(obj)) for stubs.
async function loadGraph() {
  const p = opt('graph', path.join(HERE, '..', 'lib', 'graph.mjs'));
  if (!fs.existsSync(p)) throw new Error(`graph lib missing: ${p} (pass --graph)`);
  const m = await import(pathToFileURL(p).href);
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  let db, up, ed, closeFn;
  if (m.addNode) {
    db = m.open(DB);
    up = (n) => m.addNode({ ...n, meta: n.meta }).action;
    ed = (e) => m.addEdge(e.src, e.dst, e.rel, { weight: e.weight, meta: e.meta });
    closeFn = () => m.close();
  } else {
    const g = await (m.openGraph || m.open || m.default)(DB); db = g.db;
    up = (n) => { g.upsertNode({ ...n, meta: JSON.stringify(n.meta) }); return 'inserted'; };
    ed = (e) => g.addEdge({ ...e, meta: JSON.stringify(e.meta) });
    closeFn = () => g.close?.();
  }
  let inTx = false;
  const begin = () => { if (!inTx && db?.exec) { db.exec('BEGIN'); inTx = true; } };
  const commit = () => { if (inTx) { db.exec('COMMIT'); inTx = false; } };
  return { db, up, ed, begin, commit, close: () => { commit(); closeFn(); } };
}

const stats = { src: {}, kind: {}, edges: 0, skippedPersonal: 0 };
let G, cur = 'init';
const projects = new Set();
const bump = (src, st, kind) => { (stats.src[src] ||= { new: 0, updated: 0, same: 0 })[st]++; if (st === 'new') stats.kind[kind] = (stats.kind[kind] || 0) + 1; };
function node(n) {
  const row = { project: null, meta: {}, ...n, body: n.body ?? '' };
  const act = DRY ? 'inserted' : G.up(row);
  bump(cur, act === 'unchanged' ? 'same' : act === 'updated' ? 'updated' : 'new', n.kind);
  if (act !== 'unchanged') newNodes++;
  return n.id;
}
const edgeSeen = new Set();
const pendEdges = [];
function edge(src, dst, rel, weight = 1, meta = {}) {
  if (!src || !dst) return;
  const k = `${src}|${dst}|${rel}`; if (edgeSeen.has(k)) return; edgeSeen.add(k);
  pendEdges.push({ src, dst, rel, weight, meta });
}
function flushEdges() { // endpoints must exist (lib rejects dangling), so edges are written after their nodes
  for (const e of pendEdges.splice(0)) { try { if (!DRY) G.ed(e); stats.edges++; } catch (err) { stats.dangling = (stats.dangling || 0) + 1; } }
}
function project(name) {
  const id = `project:${slug(name)}`;
  if (!projects.has(id)) { projects.add(id); node({ id, kind: 'project', project: slug(name), title: name, body: `Project ${name}`, source: 'derived' }); }
  return id;
}

// ---------- markdown helpers ----------
function frontmatter(t) {
  const m = t.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return [{}, t];
  const fm = {}; for (const l of m[1].split('\n')) { const x = l.match(/^\s*([A-Za-z_]+):\s*(.*)$/); if (x && x[2] !== '') fm[x[1]] = x[2].replace(/^["']|["']$/g, ''); }
  return [fm, t.slice(m[0].length)];
}
function sections(t, maxSecs = 60) {
  const out = []; let title = null, buf = [], start = 1;
  const flush = () => { const b = buf.join('\n').trim(); if (b.length > 20 && out.length < maxSecs) out.push({ title: title || 'intro', body: b, line: start }); };
  t.split('\n').forEach((l, i) => { if (/^#{1,3}\s/.test(l)) { flush(); title = l.replace(/^#+\s*/, '').trim(); buf = []; start = i + 1; } else buf.push(l); });
  flush(); return out;
}

// ---------- sources ----------
let memSkipped = 0; const memSigs = new Map();
function portMemory() {
  cur = 'memory';
  // --mem-all: every Claude project dir's memory/ (project derived from the dir name), per-file watermark so unchanged notes cost one stat.
  const targets = MEM_ALL
    ? (fs.existsSync(PROJ_DIR) ? fs.readdirSync(PROJ_DIR).map((d) => ({ dir: path.join(PROJ_DIR, d, 'memory'), proj: slug(projectOfDir(d)) })) : [])
    : [{ dir: MEM_DIR, proj: CUR_PROJECT }];
  for (const t of targets) { if (overBudget()) break; if (fs.existsSync(t.dir)) portMemoryDir(t.dir, t.proj, MEM_ALL); }
}
function portMemoryDir(MEM_DIR, CUR_PROJECT, incremental) {
  const pid = project(CUR_PROJECT);
  const idBy = new Map(); const pend = [];
  const TYPEKIND = { feedback: 'owner_rule', user: 'learning', project: 'learning', reference: 'artifact' };
  for (const f of fs.readdirSync(MEM_DIR).filter((x) => x.endsWith('.md'))) {
    const fp = path.join(MEM_DIR, f); const base = f.replace(/\.md$/, '');
    if (SKIP_PERSONAL.test(base)) { stats.skippedPersonal++; continue; }
    if (incremental && !FORCE) { const s = fs.statSync(fp); const sig = `${s.size}:${Math.floor(s.mtimeMs)}`; if (state.files[fp] === sig) { memSkipped++; continue; } memSigs.set(fp, sig); }
    const raw = fs.readFileSync(fp, 'utf8');
    if (f === 'MEMORY.md') { node({ id: 'artifact:memory-index', kind: 'artifact', project: CUR_PROJECT, title: 'MEMORY.md index', body: redact(cap(raw, 12000)), source: `${fp}:1` }); continue; }
    const [fm, body] = frontmatter(raw);
    const type = (raw.match(/^\s*type:\s*(\w+)/m) || [])[1] || 'project';
    const kind = TYPEKIND[type] || 'learning';
    const id = `${kind}:mem-${slug(base)}`;
    idBy.set(base, id); idBy.set(fm.name || base, id); idBy.set(slug(base), id);
    node({ id, kind, project: CUR_PROJECT, title: fm.name || base, body: redact(cap(`${fm.description ? fm.description + '\n\n' : ''}${body.trim()}`, 8000)), meta: { memory_type: type, curated: true, file: f }, source: `${fp}:1` });
    edge(id, pid, 'in_project');
    for (const m of body.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) pend.push([id, m[1].trim()]);
  }
  for (const [fp, sig] of memSigs) state.files[fp] = sig; memSigs.clear();
  for (const [id, t] of pend) { const d = idBy.get(t) || idBy.get(t.replace(/\.md$/, '')) || idBy.get(slug(t)); if (d && d !== id) edge(id, d, 'relates_to'); }
}

function portRemember() {
  cur = 'remember';
  const dir = path.join(FS3, '.remember'); if (!fs.existsSync(dir)) return;
  const pid = project(CUR_PROJECT);
  const files = ['now.md', 'recent.md', 'archive.md', 'core-memories.md', ...fs.readdirSync(dir).filter((f) => /^today-.*\.done\.md$/.test(f))];
  for (const f of files) {
    const fp = path.join(dir, f); if (!fs.existsSync(fp)) continue;
    const t = fs.readFileSync(fp, 'utf8'); const base = f.replace(/\.md$/, '');
    const secs = f === 'core-memories.md' || f === 'archive.md' ? sections(t, 40) : [];
    if (secs.length > 1) {
      for (const s of secs) { const id = `learning:remember-${slug(base)}-${h8(s.title + s.body)}`; node({ id, kind: 'learning', project: CUR_PROJECT, title: `${base}: ${s.title}`.slice(0, 120), body: redact(cap(s.body, 3000)), source: `${fp}:${s.line}`, meta: { file: f } }); edge(id, pid, 'in_project'); }
    } else {
      const id = `artifact:remember-${slug(base)}`;
      node({ id, kind: 'artifact', project: CUR_PROJECT, title: `.remember/${f}`, body: redact(cap(t, 8000)), source: `${fp}:1`, meta: { file: f, volatile: f === 'now.md' } }); edge(id, pid, 'in_project');
    }
  }
}

function portStanding() {
  cur = 'standing';
  const so = CFG.standingOrders; if (!so?.path) { stats.standing = 'skipped: no standingOrders.path in port config'; return; }
  const fp = expand(so.path); if (!fs.existsSync(fp)) { stats.standing = `skipped: ${fp} not found`; return; }
  const SOP = slug(so.project || CUR_PROJECT); const pid = project(SOP);
  let item = null, sec = ''; const out = [];
  const push = () => { if (item && item.t.length >= 20) out.push(item); item = null; };
  fs.readFileSync(fp, 'utf8').split('\n').forEach((l, i) => {
    if (/^#{1,4}\s/.test(l)) { push(); sec = l.replace(/^#+\s*/, ''); }
    else if (/^\s{0,2}(?:[-*]|\d+[.)])\s+/.test(l)) { push(); item = { t: l.replace(/^\s*(?:[-*]|\d+[.)])\s+/, ''), line: i + 1, sec }; }
    else if (item && /^\s+\S/.test(l)) item.t += ' ' + l.trim(); else if (l.trim() === '') push();
  }); push();
  for (const it of out) { const t = redact(it.t); const id = `owner_rule:standing-${h8(t.toLowerCase())}`; node({ id, kind: 'owner_rule', project: SOP, title: cap(t, 90), body: t, meta: { section: it.sec, standing_order: true }, source: `${fp}:${it.line}` }); edge(id, pid, 'in_project'); }
}

function portDocs() {
  cur = 'docs';
  const d = path.join(FS3, 'docs'); if (!fs.existsSync(d)) return;
  const pid = project(CUR_PROJECT);
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.md'))) {
    const fp = path.join(d, f); if (fs.statSync(fp).size > 400000) continue;
    for (const s of sections(fs.readFileSync(fp, 'utf8'), 25)) { const id = `owner_rule:doc-${slug(f)}-${h8(s.title)}`; node({ id, kind: 'owner_rule', project: CUR_PROJECT, title: `${f}: ${s.title}`.slice(0, 120), body: redact(cap(s.body, 3000)), meta: { doc: f, derived_from: 'docs' }, source: `${fp}:${s.line}` }); edge(id, pid, 'in_project'); }
  }
}

function portGraphify() {
  cur = 'graphify';
  const cands = [FS3, ...(CFG.extraDirs || []).map(expand), ...kids()];
  for (const r of cands) {
    const fp = path.join(r, 'graphify-out', 'GRAPH_REPORT.md'); if (!fs.existsSync(fp)) continue;
    const name = (() => { try { if (fs.statSync(path.join(r, '.git')).isFile()) return detectProject(r); } catch {} return path.basename(r); })(); // linked worktree -> its main repo's key
    const pid = project(name);
    const t = fs.readFileSync(fp, 'utf8'); const aid = `artifact:graphify-${slug(name)}`;
    node({ id: aid, kind: 'artifact', project: slug(name), title: `graphify report: ${name}`, body: redact(cap(t, 10000)), source: `${fp}:1`, meta: { reuse: 'graphify-out' } });
    edge(aid, pid, 'in_project');
    const god = t.match(/#+\s*God Nodes[\s\S]*?(?=\n#+\s|$)/i);
    if (god) { const id = `learning:graphify-god-${slug(name)}`; node({ id, kind: 'learning', project: slug(name), title: `God nodes: ${name}`, body: redact(cap(god[0], 4000)), source: `${fp}:1` }); edge(id, pid, 'in_project'); }
  }
}

function git(repo, args, timeout = 60000) { timeout = Math.max(5000, Math.min(timeout, DEADLINE - Date.now())); return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }); }
function portGit() {
  cur = 'git';
  const dirs = [FS3, ...kids()].filter((d) => fs.existsSync(path.join(d, '.git')));
  const seenCommon = new Set(), seenSha = new Set();
  for (const repo of dirs) {
    if (overBudget()) break;
    let common; try { common = path.resolve(repo, git(repo, ['rev-parse', '--git-common-dir']).trim()); } catch { continue; }
    if (seenCommon.has(common)) continue; seenCommon.add(common);
    const name = path.basename(path.basename(common) === '.git' ? path.dirname(common) : repo); const pid = project(name);
    let out; try { out = git(repo, ['log', '--all', GIT_SINCE ? `--since=${GIT_SINCE}` : `--since=${GIT_DAYS}.days`, '--max-count=4000', '-i', '-E', '--grep=fix|bug|repair|regress|root cause|resolve|hotfix', '--name-only', '--format=%x1e%H%x1f%aI%x1f%s%x1f%b%x1f'], 120000); } catch { stats.gitFailed = (stats.gitFailed || 0) + 1; if (Date.now() >= DEADLINE - 100) stopped ||= 'max-seconds'; continue; }
    for (const rec of out.split('\x1e').slice(1)) {
      const [sha1, date, subj, bodyRaw, files] = rec.split('\x1f'); if (!sha1 || seenSha.has(sha1)) continue; seenSha.add(sha1);
      if (/^auto:/i.test(subj) || !/\b(fix|bug|repair|regress|root cause|resolve|hotfix)/i.test(subj)) continue;
      const id = `fix:git-${sha1.slice(0, 12)}`;
      node({ id, kind: 'fix', project: slug(name), title: redact(cap(subj, 140)), body: redact(cap(`${subj}\n\n${(bodyRaw || '').trim()}`, 2000)), meta: { sha: sha1, date, origin: 'git-commit-subject', note: 'commit says fix; not independently verified' }, source: `git:${name}@${sha1.slice(0, 12)}`, created_at: date });
      edge(id, pid, 'in_project');
      const fl = (files || '').split('\n').map((x) => x.trim()).filter(Boolean);
      if (fl.length <= 40) for (const f of fl) { const fid = `file:${slug(name)}/${f}`; node({ id: fid, kind: 'file', project: slug(name), title: f, body: `${name}/${f}`, source: `git:${name}` }); edge(id, fid, 'about'); }
    }
    flushEdges(); G.commit(); G.begin();
  }
}

// ---------- causal edges (error --fixed_by--> fix) ----------
// Evidence-only. A link is written ONLY when the fix itself carries evidence about the error:
//   R1 signature-quote : the fix body quotes the error's normalized signature (exception/errno token + >=24 chars of message),
//                        the signature matches at most 2 fix nodes (else ambiguous -> rejected), same project, and the fix is not
//                        older than the error's session.        confidence 0.9 (sig >= 60 chars) / 0.75
//   R2 file+token      : the error text names a file the fix commit touched (path-suffix match, generic names excluded) AND the
//                        error and the commit text share a rare identifier (>=8 chars), same project, commit dated within
//                        [error session start, error session end + 14d].   confidence 0.55
// NEVER used: same-session proximity. Everything else is counted as a rejection by reason, and no edge is written.
const GENERIC_FILE = /^(index|main|app|utils?|config|settings|package|readme|test|__init__|setup|server|client|types?|models?|route|routes|page|layout)\.[a-z0-9]+$/i;
const HARNESS_NOISE = /requires? approval|<tool_use_error>|^Blocked:|Commands that change directories|The user doesn't want|was rejected|Path does not exist|Exit code \d+\s*$/i;
const NOISE_SIG = /requires approval|permission|multiple operations|user doesn't want|tool use was rejected|no such file or directory$/i;
const normSig = (t) => t.toLowerCase().replace(/\/[^\s'"`:)]+/g, '<p>').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
function errSignature(body) {
  const m = /\b([A-Z][A-Za-z]{2,}(?:Error|Exception)|E[A-Z]{3,}|ERR_[A-Z_]+|Traceback|fatal)\b[:\s]/.exec(body); if (!m) return null;
  const sig = normSig(body.slice(m.index, m.index + 160)).split(/\s+(?:at|in|from|on|file)\s+<p>|\s+<p>/)[0].replace(/[\s:,.;]+$/, '').slice(0, 110); // drop the location tail: it is where the error happened, not what it was
  return sig.length >= 24 + m[1].length && !NOISE_SIG.test(sig) ? sig : null;
}
const rareTokens = (t) => new Set((String(t).match(/[A-Za-z_][A-Za-z0-9_]{7,}/g) || []).map((x) => x.toLowerCase()));
function portCausal() {
  cur = 'causal'; const db = G.db; const R = { fixed_by: 0, rejected: {}, candidates: 0 };
  const rej = (why) => { R.rejected[why] = (R.rejected[why] || 0) + 1; };
  const sessMeta = new Map(); // session uuid -> [startMs, endMs]
  for (const r of db.prepare("SELECT id, meta FROM node WHERE kind='session'").all()) { try { const m = JSON.parse(r.meta) || {}; if (m.start) sessMeta.set(r.id.slice(8), [Date.parse(m.start), Date.parse(m.end || m.start)]); } catch {} }
  const fixes = db.prepare("SELECT id, project, title, body, meta FROM node WHERE kind='fix'").all().map((f) => {
    let m = {}; try { m = JSON.parse(f.meta) || {}; } catch {}
    const t = Date.parse(m.date || m.ts || ''); const text = normSig(`${f.title}\n${f.body}`);
    return { ...f, t, text, tokens: rareTokens(`${f.title} ${f.body}`), git: f.id.startsWith('fix:git-') };
  });
  const files = new Map(); // fix id -> touched paths (git fixes: fix --about--> file:<proj>/<path>)
  for (const r of db.prepare("SELECT e.src, n.title FROM edge e JOIN node n ON n.id=e.dst WHERE e.rel='about' AND e.src LIKE 'fix:git-%' AND n.kind='file'").all()) (files.get(r.src) || files.set(r.src, []).get(r.src)).push(r.title);
  for (const er of db.prepare("SELECT id, project, body, source FROM node WHERE kind='error'").all()) {
    if (HARNESS_NOISE.test(er.body)) { rej('harness-noise-not-a-real-failure'); continue; }
    const sig = errSignature(er.body);
    const sid = (/([0-9a-f-]{36})\.jsonl:/.exec(er.source || '') || [])[1]; const sw = sessMeta.get(sid);
    const links = new Map();
    if (sig) {
      const key = sig.slice(0, 80); const hits = fixes.filter((f) => f.text.includes(key));
      if (hits.length > 2) rej('ambiguous-signature'); else for (const f of hits) {
        R.candidates++;
        if (f.project !== er.project) { rej('different-project'); continue; }
        if (!Number.isFinite(f.t)) { rej('fix-has-no-timestamp'); continue; }
        if (sw && f.t < sw[0]) { rej('fix-predates-error-session'); continue; }
        links.set(f.id, { rule: 'signature-quote', confidence: sig.length >= 60 ? 0.9 : 0.75, evidence: `fix text quotes error signature: ${key}` });
      }
    } else rej('error-has-no-distinctive-signature');
    const paths = [...new Set(er.body.match(/[\w.@-]+(?:\/[\w.@-]+)+\.[A-Za-z0-9]{1,6}|\b[\w-]{8,}\.[a-z]{1,4}\b/g) || [])].filter((x) => !GENERIC_FILE.test(path.basename(x)));
    const et = rareTokens(er.body);
    if (paths.length && sw) for (const f of fixes) {
      if (!f.git || links.has(f.id) || f.project !== er.project) continue;
      const fl = files.get(f.id) || []; const hit = paths.find((p) => fl.some((x) => x === p || x.endsWith('/' + p) || p.endsWith('/' + x)));
      if (!hit) continue; R.candidates++;
      if (!(f.t >= sw[0] && f.t <= sw[1] + 14 * 864e5)) { rej('file-match-outside-time-window'); continue; }
      const shared = [...et].filter((t) => f.tokens.has(t) && !hit.toLowerCase().includes(t));
      if (!shared.length) { rej('file-match-without-shared-identifier'); continue; }
      links.set(f.id, { rule: 'file+token', confidence: 0.55, evidence: `commit touched ${hit}; shared identifier(s): ${shared.slice(0, 3).join(', ')}` });
    }
    for (const [fid, l] of links) { edge(er.id, fid, 'fixed_by', l.confidence, { rule: l.rule, confidence: l.confidence, evidence: l.evidence, note: 'evidence-linked; session proximity is NOT used' }); R.fixed_by++; }
  }
  stats.causal = R;
}

// ---------- transcripts ----------
const ROOT = /\b(root cause|the (?:bug|problem|issue|culprit) (?:was|is)|caused by|turns out)\b/i;
const FIXED = /\b(fixed|the fix|patched|resolved|now works|corrected)\b/i;
const VERIFY = /\b(tests? pass(?:ed|es)?|all pass|verified|confirmed|HTTP 200|returns? 200|0 failures|green|PASS)\b/;
const DIRECT = /\b(always|never|from now on|must|don'?t|do not|stop |I want|make sure|remember|rule:)\b/i;
const NOISE_ERR = /doesn'?t want to proceed|Request interrupted|tool use was rejected|STOP what you are doing|hook/i;
const state = (() => { try { return JSON.parse(fs.readFileSync(DB + '.port-state.json', 'utf8')); } catch { return { files: {}, llm: {} }; } })();
const saveState = () => { if (DRY) return; const t = DB + '.port-state.json.tmp'; fs.writeFileSync(t, JSON.stringify(state)); fs.renameSync(t, DB + '.port-state.json'); };

let complete = null, llmUsed = 0;
async function llmSummary(sid, first, last) {
  if (state.llm[sid]) return state.llm[sid];
  if (!USE_LLM || llmUsed >= LLM_LIMIT) return null;
  if (!process.env.CTXGRAPH_LLM) { stats.llm = 'unset: --llm requested but CTXGRAPH_LLM is not set; summaries skipped'; return null; }
  try {
    const mod = process.env.CTXGRAPH_LLM; complete ||= (await import(/^(file|https?):/.test(mod) ? mod : pathToFileURL(path.resolve(expand(mod))).href)).complete;
    llmUsed++;
    const r = await complete('ask', `Summarise this coding session in 2 factual sentences. Do not invent outcomes; if unclear say "outcome unclear".\nOwner asked: ${first}\nFinal assistant message: ${last}`, { timeoutMs: 60000 });
    if (r.state === 'served' && r.text) { state.llm[sid] = redact(cap(r.text.trim(), 500)); return state.llm[sid]; }
  } catch (e) { stats.llm = `unavailable: ${String(e.message).slice(0, 120)}`; }
  return null;
}

const WT_PATTERNS = (CFG.worktreePatterns || []).map((w) => ({ re: mkRe(w.match), group: w.group ?? 1 })).filter((w) => w.re);
let KNOWN_KEYS = null; const projCache = new Map(); const unresolvedProj = new Map();
function projectOfDir(d) {
  if (projCache.has(d)) return projCache.get(d);
  let p = d.startsWith(HOME_ENC) ? d.slice(HOME_ENC.length).replace(/^-/, '') : d.replace(/^-/, '');
  for (const r of STRIP) p = p.replace(r, '');
  p = p || 'home';
  // Canonicalise: worktree transcript dirs must not mint a project key each (that fragmented recall: 33 -> 660 keys).
  KNOWN_KEYS ||= new Set(G?.db ? G.db.prepare('SELECT DISTINCT project p FROM node WHERE project IS NOT NULL').all().map((r) => r.p) : []);
  const r = canonicalProjectForDir(d, p, { patterns: WT_PATTERNS, known: KNOWN_KEYS });
  if (r.how === 'unresolved') unresolvedProj.set(r.key, (unresolvedProj.get(r.key) || 0) + 1); // named, reported in the run output
  KNOWN_KEYS.add(r.key); projCache.set(d, r.key); return r.key;
}
const txt = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '');
async function portTranscript(fp, dirName) {
  const sid = path.basename(fp, '.jsonl'); const sessId = `session:${sid}`;
  const auto = !!AUTOMATED?.test(dirName); const proj = projectOfDir(dirName);
  const pslug = slug(proj); const pid = project(proj);
  const rl = readline.createInterface({ input: fs.createReadStream(fp), crlfDelay: Infinity });
  let n = 0, firstUser = '', lastAsst = '', userN = 0, asstN = 0, toolN = 0, resBytes = 0, errN = 0, t0 = null, t1 = null, cwd = '', branch = '';
  const files = new Map(), agents = new Set(), seenText = new Set(); let nFind = 0, nUser = 0, nErr = 0;
  for await (const line of rl) {
    n++; if (line.length < 20) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.timestamp) { t0 ||= o.timestamp; t1 = o.timestamp; } if (o.cwd) cwd ||= o.cwd; if (o.gitBranch) branch ||= o.gitBranch;
    if (o.isSidechain) continue;
    const c = o.message?.content;
    if (o.type === 'user') {
      if (Array.isArray(c)) for (const b of c) if (b.type === 'tool_result') {
        const body = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? ''); resBytes += body.length;
        if (b.is_error && nErr < 15 && !NOISE_ERR.test(body)) {
          const t = redact(body.replace(/\s+/g, ' ').trim()).slice(0, 260); if (t.length < 15) continue;
          const key = t.replace(/\d+/g, '#').replace(/\/[^\s]*\//g, '/.../').slice(0, 160);
          const id = `error:${h8(key)}`; node({ id, kind: 'error', project: pslug, title: cap(t, 100), body: t, meta: { pointer: 'tool_result is_error; raw output not stored' }, source: `${fp}:${n}` });
          edge(sessId, id, 'about'); edge(id, pid, 'in_project'); nErr++; errN++;
        }
      }
      const t = txt(c).trim(); if (!t || o.isMeta || /^</.test(t) || /^(Caveat:|\[Request interrupted|Base directory for this skill)/.test(t)) continue;
      userN++; firstUser ||= t;
      if (!auto && t.length >= 25 && nUser < 40) {
        const r = redact(cap(t, 1500)); const directive = DIRECT.test(t) && t.length < 600; // NOT prompt_profile: that kind means STANDING INSTRUCTIONS - renderProfile and the inject hook treat it
        // as rules to apply to every future prompt in the project. A one-off owner message ('reply with the
        // single word ok') is not a rule. 2,125 raw prompts were filed that way on the first port and had to
        // be re-kinded. Only a directive earns owner_rule; everything else is session context.
        const kind = directive ? 'owner_rule' : 'session';
        const id = `${kind}:${sid.slice(0, 8)}-${h8(r)}`;
        node({ id, kind, project: pslug, title: cap(r.replace(/\s+/g, ' '), 90), body: r, meta: { role: 'owner_message', directive, ts: o.timestamp, note: directive ? 'cue-matched from owner message, not curated' : 'owner message' }, source: `${fp}:${n}`, created_at: o.timestamp });
        edge(id, sessId, 'about'); edge(id, pid, 'in_project'); nUser++;
      }
    } else if (o.type === 'assistant' && Array.isArray(c)) {
      asstN++;
      for (const b of c) {
        if (b.type === 'tool_use') {
          toolN++; const fpth = b.input?.file_path;
          if (fpth && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name) && files.size < 40 && !files.has(fpth)) files.set(fpth, n);
          if (/^(Agent|Task)$/.test(b.name) && b.input?.subagent_type) agents.add(String(b.input.subagent_type));
        } else if (b.type === 'text' && b.text) {
          lastAsst = b.text;
          if (auto || nFind >= 15 || b.text.length < 80) continue;
          for (const para of b.text.split(/\n{2,}/)) {
            if (nFind >= 15) break; const p = para.trim(); if (p.length < 60 || p.length > 900) continue;
            const root = ROOT.test(p), fixed = FIXED.test(p); if (!root && !fixed) continue;
            const r = redact(p); const key = h8(r); if (seenText.has(key)) continue; seenText.add(key);
            const verified = VERIFY.test(p); const kind = fixed && verified ? 'fix' : 'finding';
            const id = `${kind}:${sid.slice(0, 8)}-${key}`;
            node({ id, kind, project: pslug, title: cap(r.replace(/\s+/g, ' '), 100), body: r, meta: { verified, uncertain: kind === 'finding', has_root_cause: root, ts: o.timestamp, note: kind === 'finding' ? 'assistant claim; outcome not verified in-text' : 'fix claimed with verification language in same paragraph' }, source: `${fp}:${n}`, created_at: o.timestamp });
            edge(sessId, id, 'produced'); edge(id, pid, 'in_project'); nFind++;
            if (/^(?:\*\*)?(?:Decision|Decided)\b/i.test(p)) { const did = `decision:${sid.slice(0, 8)}-${key}`; node({ id: did, kind: 'decision', project: pslug, title: cap(r, 100), body: r, meta: { stated_by: 'assistant', unconfirmed_by_owner: true }, source: `${fp}:${n}` }); edge(did, sessId, 'about'); }
          }
        }
      }
    }
  }
  const summ = await llmSummary(sid, redact(cap(firstUser, 600)), redact(cap(lastAsst, 1200)));
  const body = redact(`Owner's first message: ${cap(firstUser.replace(/\s+/g, ' '), 400)}\n\nFinal assistant message: ${cap(lastAsst.replace(/\s+/g, ' '), 700)}` + (summ ? `\n\nLocal-LLM summary (unverified): ${summ}` : ''));
  node({ id: sessId, kind: 'session', project: pslug, title: redact(cap(firstUser.replace(/\s+/g, ' ') || sid, 90)), body, meta: { cwd, branch, start: t0, end: t1, lines: n, user_msgs: userN, assistant_msgs: asstN, tool_calls: toolN, errors: errN, tool_result_bytes_not_stored: resBytes, automated: auto, edited_files: files.size }, source: `${fp}:1`, created_at: t0 });
  edge(sessId, pid, 'in_project');
  for (const [f, ln] of files) { const fid = `file:${f.replace(HOME, '~')}`; node({ id: fid, kind: 'file', project: pslug, title: path.basename(f), body: f.replace(HOME, '~'), source: `${fp}:${ln}` }); edge(sessId, fid, 'produced'); }
  for (const a of agents) { const aid = `agent:${slug(a)}`; node({ id: aid, kind: 'agent', project: null, title: a, body: `Subagent type ${a}`, source: 'derived' }); edge(sessId, aid, 'relates_to'); }
}

async function portTranscripts() {
  cur = 'transcripts';
  const todo = [];
  if (!fs.existsSync(PROJ_DIR)) { stats.transcripts = { state: `no Claude projects dir at ${PROJ_DIR}` }; return; }
  const curEnc = encodeCwd(CWD);
  for (const d of fs.readdirSync(PROJ_DIR)) {
    if (!ALL) { if (ONLY_PROJECT ? slug(projectOfDir(d)) !== slug(ONLY_PROJECT) : d !== curEnc && d !== encodeCwd(REPO_ROOT)) continue; }
    const dp = path.join(PROJ_DIR, d); let st; try { st = fs.statSync(dp); } catch { continue; } if (!st.isDirectory()) continue;
    for (const f of fs.readdirSync(dp)) if (f.endsWith('.jsonl')) { const fp = path.join(dp, f); const s = fs.statSync(fp); todo.push({ fp, d, sig: `${s.size}:${Math.floor(s.mtimeMs)}` }); }
  }
  let done = 0, skipped = 0;
  for (const t of todo) {
    if (done >= MAX_FILES || overBudget()) break;
    const sid = path.basename(t.fp, '.jsonl');
    const wantLlm = USE_LLM && !state.llm[sid] && llmUsed < LLM_LIMIT;
    if (!FORCE && state.files[t.fp] === t.sig && !wantLlm) { skipped++; continue; }
    try { G.begin(); await portTranscript(t.fp, t.d); flushEdges(); G.commit(); state.files[t.fp] = t.sig; } catch (e) { try { G.commit(); } catch {} console.error('transcript failed', t.fp, e.message); }
    if (++done % 25 === 0) { saveState(); process.stderr.write(`\r transcripts ${done}+${skipped}/${todo.length} ${((Date.now() - T0) / 1000) | 0}s`); }
  }
  saveState(); process.stderr.write('\n'); stats.transcripts = { total: todo.length, parsed: done, skipped_unchanged: skipped, llm_summaries: llmUsed, remaining: todo.length - done - skipped };
}

// ---------- main ----------
G = await loadGraph();
G.begin();
const steps = [['memory', portMemory], ['remember', portRemember], ['standing', portStanding], ['docs', portDocs], ['graphify', portGraphify], ['git', portGit], ['transcripts', portTranscripts], ['causal', portCausal]];
for (const [n, fn] of steps) if (ONLY.has(n) && !overBudget()) { const t = Date.now(); await fn(); flushEdges(); G.commit(); saveState(); G.begin(); console.error(`[${n}] ${((Date.now() - t) / 1000).toFixed(1)}s`); }
saveState();
G.close();
console.log(JSON.stringify({ db: DB, dry: DRY, new_or_updated_nodes: newNodes, stopped: stopped || null, memory_unchanged_skipped: memSkipped, git_failed: stats.gitFailed || 0, watermarks: Object.keys(state.files).length, seconds: +((Date.now() - T0) / 1000).toFixed(1), by_source: stats.src, by_kind_new: stats.kind, edges_touched: stats.edges, dangling_edges_skipped: stats.dangling || 0, personal_files_skipped: stats.skippedPersonal, transcripts: stats.transcripts, standing: stats.standing, causal: stats.causal, project_keys_unresolved: unresolvedProj.size ? { count: unresolvedProj.size, keys: [...unresolvedProj.keys()].slice(0, 20) } : 0, llm: USE_LLM ? (stats.llm || (process.env.CTXGRAPH_LLM ? 'enabled' : 'unset')) : 'off', scope: ALL ? 'all' : ONLY_PROJECT ? `project:${ONLY_PROJECT}` : `cwd:${CUR_PROJECT}`, config: { state: CONF.state, path: CONF.path } }, null, 1));
