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
// ctxgraph core API. Zero deps: node:sqlite (FTS5 verified). Local Ollama only.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const KINDS = ['project','session','decision','finding','fix','file','tool','agent','learning','artifact','error','owner_rule','prompt_profile'];
export const RELS = ['in_project','about','caused_by','fixed_by','supersedes','relates_to','produced','verified_by','contradicts'];
export const EMBED_MODEL = 'nomic-embed-text';
export const OLLAMA_HOSTS = (process.env.CTXGRAPH_OLLAMA || 'http://127.0.0.1:11434,http://127.0.0.1:11435,http://127.0.0.1:11437').split(',');
const SCHEMA = join(dirname(fileURLToPath(import.meta.url)), '..', 'schema.sql');

export class GraphError extends Error { constructor(state, msg) { super(msg); this.state = state; } }

let _db = null, _path = null;
export function dbPath() { return process.env.CTXGRAPH_DB || join(homedir(), '.claude', 'ctxgraph', 'graph.db'); }
export function open(path = dbPath()) {
  if (_db && _path === path) return _db;
  try {
    mkdirSync(dirname(path), { recursive: true });
    _db = new DatabaseSync(path); _path = path;
    _db.exec('PRAGMA busy_timeout=4000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=OFF;');
    _db.exec(readFileSync(SCHEMA, 'utf8'));
  } catch (e) { throw wrap(e); }
  return _db;
}
export function close() { if (_db) _db.close(); _db = null; _path = null; }
function wrap(e) {
  if (e instanceof GraphError) return e;
  const m = String(e.message || e);
  if (/locked|busy/i.test(m)) return new GraphError('db_locked', 'database is locked: ' + m);
  return new GraphError('db_error', m);
}

// ---------- redaction: secret VALUES never stored; env-var NAME kept ----------
const KEYNAME = '[A-Za-z0-9_.-]*(?:key|token|secret|passw(?:or)?d|passwd|pwd|auth(?:orization)?|credential|cookie|bearer)[A-Za-z0-9_.-]*';
const RULES = [
  [/\b(authorization\s*[:=]\s*)(?:bearer|basic|token)\s+[^\s"',;]+/gi, '$1[REDACTED]'],
  [new RegExp(`(\\b${KEYNAME}\\s*[:=]\\s*)(["']?)[^\\s"',;]{4,}\\2`, 'gi'), '$1[REDACTED]'],
  [/(authorization["']?\s*[:=]\s*["']?)(?:bearer|basic|token)?\s*[^\s"',;]+/gi, '$1[REDACTED]'],
  [/\bBearer\s+[A-Za-z0-9._~+\/=-]{12,}/g, 'Bearer [REDACTED]'],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
  [/\b(?:ghp|gho|ghu|ghs|github_pat|xox[abp]|AKIA|ASIA|AIza)[A-Za-z0-9_-]{12,}/g, '[REDACTED]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED]'],
  [/\b[A-Fa-f0-9]{40,}\b/g, '[REDACTED]'],
  [/\b[A-Za-z0-9+\/]{48,}={0,2}(?![A-Za-z0-9+\/])/g, '[REDACTED]'],
  // Prose form: transcripts say "the password is hunter2", not "PASSWORD=hunter2". The key=value and header
  // rules above miss every one of those, and transcripts are mostly prose - this was a real leak found in test.
  // Deliberately narrow: it needs the secret NOUN plus a copula, so ordinary sentences are untouched.
  [new RegExp(`\\b(password|passwd|passphrase|secret|api[ _-]?key|access[ _-]?key|token|credential)s?\\s+(?:is|was|=|:)\\s+(["']?)([^\\s"',;.]{6,})\\2`, 'gi'), '$1 is [REDACTED]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]'],
  [/\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g, '[PHONE]'],
];
export function redact(s) { if (s == null) return s; let o = String(s); for (const [re, to] of RULES) o = o.replace(re, to); return o; }
const redactJSON = (m) => m == null ? null : JSON.stringify(JSON.parse(redact(JSON.stringify(m))));

export const estimateTokens = (s) => Math.max(1, Math.ceil(String(s ?? '').length / 4));
const now = () => new Date().toISOString();
const sha = (s) => createHash('sha256').update(s ?? '').digest('hex');
export const nodeId = (kind, slug) => `${kind}:${String(slug).toLowerCase().replace(/[^a-z0-9._/-]+/g, '-').slice(0, 120)}`;

// ---------- writes ----------
/** addNode({id?,kind,slug?,project,title,body,meta,source}) -> {id, action:'inserted'|'updated'|'unchanged', embedding_stale} */
export function addNode(n) {
  const db = open();
  try {
    if (!KINDS.includes(n.kind)) throw new GraphError('bad_kind', `unknown kind '${n.kind}'`);
    const body = redact(n.body ?? ''), title = redact(n.title ?? '');
    const id = n.id || nodeId(n.kind, n.slug || title || sha(body).slice(0, 16));
    const hash = sha(title + '\n' + body);
    const ex = db.prepare('SELECT hash,created_at FROM node WHERE id=?').get(id);
    const t = now();
    if (ex && ex.hash === hash) return { id, action: 'unchanged', embedding_stale: false };
    const args = [n.kind, n.project ?? null, title, body, redactJSON(n.meta), redact(n.source ?? null), hash];
    if (ex) {
      db.prepare('UPDATE node SET kind=?,project=?,title=?,body=?,meta=?,source=?,hash=?,updated_at=? WHERE id=?').run(...args, t, id);
      db.prepare('DELETE FROM embedding WHERE node_id=?').run(id);
      return { id, action: 'updated', embedding_stale: true };
    }
    db.prepare('INSERT INTO node(kind,project,title,body,meta,source,hash,id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(...args, id, t, t);
    return { id, action: 'inserted', embedding_stale: true };
  } catch (e) { throw wrap(e); }
}
/** addEdge(src,dst,rel,{weight,meta}) -> {src,dst,rel,action}. Dangling endpoints are rejected by name. */
export function addEdge(src, dst, rel, o = {}) {
  const db = open();
  try {
    if (!RELS.includes(rel)) throw new GraphError('bad_rel', `unknown rel '${rel}'`);
    for (const x of [src, dst]) if (!db.prepare('SELECT 1 FROM node WHERE id=?').get(x)) throw new GraphError('unknown_node', `no such node: ${x}`);
    const r = db.prepare('INSERT INTO edge(src,dst,rel,weight,meta,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(src,dst,rel) DO UPDATE SET weight=excluded.weight, meta=excluded.meta').run(src, dst, rel, o.weight ?? 1, redactJSON(o.meta), now());
    return { src, dst, rel, action: 'upserted' };
  } catch (e) { throw wrap(e); }
}
/** upsertEmbedding(nodeId, vec:Float32Array|number[], model=EMBED_MODEL) */
export function upsertEmbedding(id, vec, model = EMBED_MODEL) {
  const db = open();
  try {
    if (!db.prepare('SELECT 1 FROM node WHERE id=?').get(id)) throw new GraphError('unknown_node', `no such node: ${id}`);
    const f = vec instanceof Float32Array ? vec : Float32Array.from(vec);
    db.prepare('INSERT INTO embedding(node_id,model,vec) VALUES(?,?,?) ON CONFLICT(node_id,model) DO UPDATE SET vec=excluded.vec').run(id, model, new Uint8Array(f.buffer, f.byteOffset, f.byteLength));
    return { id, model, dim: f.length };
  } catch (e) { throw wrap(e); }
}

// ---------- embeddings (local Ollama only) ----------
/** Measured: a WARM nomic-embed-text answers in 12-36ms, a COLD one takes 334ms+ while it loads. The inject
 *  hook has an 800ms total watchdog, so an evicted model pushed it past budget and it fell back to
 *  degraded_fts_only - the vector half of hybrid retrieval silently never ran. keep_alive pins the model
 *  resident so the hook gets the fast path it was designed for. CTXGRAPH_KEEP_ALIVE overrides. */
/** embed(text) -> {state:'available', vec, host} | {state:'unavailable', reason} ; never throws */
export async function embed(text, { timeoutMs = 8000 } = {}) {
  const errs = [];
  for (const h of OLLAMA_HOSTS) {
    try {
      const r = await fetch(h.trim() + '/api/embeddings', { method: 'POST', body: JSON.stringify({ model: EMBED_MODEL, prompt: text.slice(0, 6000), keep_alive: process.env.CTXGRAPH_KEEP_ALIVE || '30m' }), signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) { errs.push(`${h}: HTTP ${r.status}`); continue; }
      const j = await r.json();
      if (Array.isArray(j.embedding) && j.embedding.length) return { state: 'available', vec: Float32Array.from(j.embedding), host: h };
      errs.push(`${h}: empty embedding`);
    } catch (e) { errs.push(`${h}: ${e.name === 'TimeoutError' ? 'timeout (hung?)' : e.cause?.code || e.message}`); }
  }
  return { state: 'unavailable', reason: errs.join('; ') };
}
/** embedPending({limit,concurrency}) -> {embedded, pending_after, state, reason?} */
export async function embedPending({ limit = 500 } = {}) {
  const db = open();
  const rows = db.prepare('SELECT id,title,body FROM node WHERE id NOT IN (SELECT node_id FROM embedding WHERE model=?) LIMIT ?').all(EMBED_MODEL, limit);
  let done = 0, state = 'available', reason;
  for (const r of rows) {
    const e = await embed(`${r.title}\n${r.body}`);
    if (e.state !== 'available') { state = 'unavailable'; reason = e.reason; break; }
    upsertEmbedding(r.id, e.vec); done++;
  }
  const pending = db.prepare('SELECT count(*) c FROM node WHERE id NOT IN (SELECT node_id FROM embedding WHERE model=?)').get(EMBED_MODEL).c;
  return { embedded: done, pending_after: pending, state, ...(reason ? { reason } : {}) };
}

// ---------- recall ----------
const ftsQuery = (q) => (String(q).toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) || []).map((w) => `"${w}"`).join(' OR ');
function cosine(a, b) { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / (Math.sqrt(na * nb) || 1); }

/**
 * recall(query, {project, budget_tokens=2000, kinds, k=50, maxItemTokens, forceFtsOnly})
 * -> { state:'ok'|'degraded_fts_only'|'db_locked'|'db_error',
 *      embeddings:{state:'available'|'unavailable'|'partial'|'skipped', reason?, coverage},
 *      project_state:'all'|'known'|'unknown_project', budget_tokens, used_tokens,
 *      items:[{id,kind,project,title,text,tokens,score,truncated,updated_at}],
 *      omitted:{count, reason:'budget'|null} }
 */
export async function recall(query, o = {}) {
  const budget = o.budget_tokens ?? 2000;
  const res = { state: 'ok', embeddings: { state: 'available' }, project_state: 'all', budget_tokens: budget, used_tokens: 0, items: [], omitted: { count: 0, reason: null } };
  let db;
  try { db = open(); } catch (e) { return { ...res, state: e.state || 'db_error', error: e.message, embeddings: { state: 'skipped' }, project_state: 'unknown' }; }
  try {
    if (o.project) {
      const c = db.prepare('SELECT count(*) c FROM node WHERE project=?').get(o.project).c;
      res.project_state = c ? 'known' : 'unknown_project';
      if (!c) { res.state = 'unknown_project'; res.embeddings = { state: 'skipped', reason: 'project unknown' }; return res; }
    }
    const filt = []; const fa = [];
    if (o.project) { filt.push('n.project=?'); fa.push(o.project); }
    if (o.kinds?.length) { filt.push(`n.kind IN (${o.kinds.map(() => '?').join(',')})`); fa.push(...o.kinds); }
    const where = filt.length ? ' AND ' + filt.join(' AND ') : '';
    const k = o.k ?? 50;
    const cand = new Map();
    const fq = ftsQuery(query);
    if (fq) {
      const rows = db.prepare(`SELECT n.id, bm25(node_fts,3.0,1.0) r FROM node_fts JOIN node n ON n.rowid=node_fts.rowid WHERE node_fts MATCH ?${where} ORDER BY r LIMIT ?`).all(fq, ...fa, k);
      const best = Math.max(...rows.map((r) => -r.r), 1e-9);
      for (const r of rows) cand.set(r.id, { fts: -r.r / best, sem: 0 });
    }
    // semantic leg
    let semOK = false;
    if (o.forceFtsOnly) res.embeddings = { state: 'unavailable', reason: 'forceFtsOnly requested' };
    else {
      const q = await embed(query, { timeoutMs: 6000 });
      if (q.state !== 'available') res.embeddings = { state: 'unavailable', reason: q.reason };
      else {
        const rows = db.prepare(`SELECT e.node_id id, e.vec FROM embedding e JOIN node n ON n.id=e.node_id WHERE e.model=?${where}`).all(EMBED_MODEL, ...fa);
        const total = db.prepare(`SELECT count(*) c FROM node n WHERE 1=1${where}`).get(...fa).c;
        res.embeddings = { state: rows.length === 0 ? 'unavailable' : rows.length < total ? 'partial' : 'available', coverage: `${rows.length}/${total}` };
        if (rows.length === 0) res.embeddings.reason = 'no node has an embedding yet (run: ctxgraph embed)';
        else if (rows.length < total) res.embeddings.reason = `${total - rows.length} nodes not yet embedded; they are reachable by keyword only`;
        const sc = rows.map((r) => ({ id: r.id, s: cosine(q.vec, new Float32Array(r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength))) })).sort((a, b) => b.s - a.s).slice(0, k);
        for (const x of sc) { const c = cand.get(x.id) || { fts: 0, sem: 0 }; c.sem = Math.max(0, x.s); cand.set(x.id, c); }
        semOK = rows.length > 0;
      }
    }
    if (!semOK) res.state = 'degraded_fts_only';
    const ids = [...cand.keys()];
    if (!ids.length) return res;
    const nodes = db.prepare(`SELECT id,kind,project,title,body,updated_at FROM node WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
    const nowMs = Date.now();
    const ranked = nodes.map((n) => {
      const c = cand.get(n.id);
      const rel = semOK ? 0.6 * c.sem + 0.4 * c.fts : c.fts;
      const age = (nowMs - Date.parse(n.updated_at)) / 864e5;
      return { n, score: rel * (0.8 + 0.2 * Math.exp(-age / 30)) };
    }).sort((a, b) => b.score - a.score || (b.n.updated_at > a.n.updated_at ? 1 : -1));
    const maxItem = o.maxItemTokens ?? Math.max(50, Math.floor(budget / 3));
    let used = 0, omitted = 0;
    for (const { n, score } of ranked) {
      const head = `[${n.kind}] ${n.title}`;
      let text = n.body || '', truncated = false;
      const cap = Math.min(maxItem, budget - used) ;
      let full = estimateTokens(head + '\n' + text);
      if (full > cap) {
        const room = Math.max(0, cap - estimateTokens(head) - 2) * 4;
        text = room > 40 ? text.slice(0, room) + '…' : ''; truncated = true;
        full = estimateTokens(head + '\n' + text);
        if (!text || full > budget - used) { omitted++; continue; }
      }
      used += full;
      res.items.push({ id: n.id, kind: n.kind, project: n.project, title: n.title, text, tokens: full, score: +score.toFixed(4), truncated, updated_at: n.updated_at });
    }
    res.used_tokens = used; res.omitted = { count: omitted, reason: omitted ? 'budget' : null };
    return res;
  } catch (e) { const w = wrap(e); return { ...res, state: w.state, error: w.message }; }
}

// ---------- stats / gc ----------
/** stats() -> counts by kind/project, edges by rel, embedding coverage, db size, ollama state */
export async function stats({ probe = true } = {}) {
  const db = open();
  try {
    const q = (s, ...a) => db.prepare(s).all(...a);
    const nodes = db.prepare('SELECT count(*) c FROM node').get().c;
    const emb = db.prepare('SELECT count(*) c FROM embedding WHERE model=?').get(EMBED_MODEL).c;
    const out = {
      db: _path, nodes, edges: db.prepare('SELECT count(*) c FROM edge').get().c,
      by_kind: Object.fromEntries(q('SELECT kind,count(*) c FROM node GROUP BY kind').map((r) => [r.kind, r.c])),
      by_project: Object.fromEntries(q("SELECT coalesce(project,'(none)') p,count(*) c FROM node GROUP BY p ORDER BY c DESC").map((r) => [r.p, r.c])),
      edges_by_rel: Object.fromEntries(q('SELECT rel,count(*) c FROM edge GROUP BY rel').map((r) => [r.rel, r.c])),
      embeddings: { model: EMBED_MODEL, embedded: emb, unembedded: nodes - emb },
      approx_tokens_stored: Math.ceil(db.prepare('SELECT coalesce(sum(length(title)+length(body)),0) s FROM node').get().s / 4),
    };
    if (probe) { const e = await embed('ping', { timeoutMs: 4000 }); out.ollama = e.state === 'available' ? { state: 'available', host: e.host } : { state: 'unavailable', reason: e.reason }; }
    else out.ollama = { state: 'not_probed' };
    return out;
  } catch (e) { throw wrap(e); }
}
/** gc({apply=false, olderThanDays, kinds}) -> counts; dry-run unless apply */
export function gc({ apply = false, olderThanDays, kinds } = {}) {
  const db = open();
  try {
    const orphanEdges = db.prepare('SELECT count(*) c FROM edge WHERE src NOT IN (SELECT id FROM node) OR dst NOT IN (SELECT id FROM node)').get().c;
    const orphanEmb = db.prepare('SELECT count(*) c FROM embedding WHERE node_id NOT IN (SELECT id FROM node)').get().c;
    let expired = [];
    if (olderThanDays != null) {
      const cut = new Date(Date.now() - olderThanDays * 864e5).toISOString();
      const kk = kinds?.length ? kinds : ['session', 'error'];
      expired = db.prepare(`SELECT id FROM node WHERE updated_at<? AND kind IN (${kk.map(() => '?').join(',')})`).all(cut, ...kk).map((r) => r.id);
    }
    const r = { mode: apply ? 'applied' : 'dry_run', orphan_edges: orphanEdges, orphan_embeddings: orphanEmb, expired_nodes: expired.length };
    if (apply) {
      for (const id of expired) { db.prepare('DELETE FROM node WHERE id=?').run(id); }
      db.prepare('DELETE FROM edge WHERE src NOT IN (SELECT id FROM node) OR dst NOT IN (SELECT id FROM node)').run();
      db.prepare('DELETE FROM embedding WHERE node_id NOT IN (SELECT id FROM node)').run();
      db.exec("INSERT INTO node_fts(node_fts) VALUES('optimize'); PRAGMA wal_checkpoint(TRUNCATE);");
    }
    return r;
  } catch (e) { throw wrap(e); }
}
