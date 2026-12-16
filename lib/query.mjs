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
// Read-only, token-disciplined query tools over the graph (file / error / why / timeline / project / related).
// Every function returns ONE terse text block, never rows or JSON. All SELECT-only. Ranking is recall()'s (graph.mjs);
// budgeting uses graph.estimateTokens; every emitted string passes through graph.redact (defence in depth for legacy rows).
import { homedir } from 'node:os';
import * as g from './graph.mjs';
import * as P from './profile.mjs';

export const DEFAULT_BUDGET = 800, MAX_BUDGET = 4000, MIN_BUDGET = 150, LINE_CHARS = 200;
const HEADROOM = 40; // tokens reserved for header + footer
const budgetOf = (b) => Math.min(MAX_BUDGET, Math.max(MIN_BUDGET, Number.isFinite(+b) && +b > 0 ? Math.floor(+b) : DEFAULT_BUDGET));
const d10 = (s) => String(s || '').slice(0, 10) || '?';
/** redact FIRST, then truncate, so a cut can never leave half a secret that no rule would match */
export const clip = (s, n = LINE_CHARS) => { const t = g.redact(String(s ?? '').slice(0, 3000)).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

class Out {
  constructor(budget) { this.budget = budget; this.lines = []; this.used = 0; this.omitted = 0; }
  add(line) { const t = g.estimateTokens(line) + 1; if (this.used + t > this.budget - HEADROOM) { this.omitted++; return false; } this.lines.push(line); this.used += t; return true; }
  render(head, notes = []) {
    const mk = (lines, om) => { const foot = om ? [`+${om} omitted (budget_tokens=${this.budget}; raise it or narrow the query)`] : []; const body = [...notes, ...lines, ...foot].join('\n'); const f = (n) => `${head} tok=${n}/${this.budget}\n${body}`.trimEnd(); let n = g.estimateTokens(f(0)); n = g.estimateTokens(f(n)); return { text: f(n), n }; };
    let lines = [...this.lines], om = this.omitted, r = mk(lines, om);
    while (r.n > this.budget && lines.length > 1) { lines.pop(); om++; r = mk(lines, om); } // hard guarantee: header/notes can never push the block over budget
    return r.text;
  }
}
const stateLine = (tool, state, extra = '', budget = DEFAULT_BUDGET, msg = '') => { const t = `${tool} state=${state}${extra ? ' ' + extra : ''}${msg ? '\n' + clip(msg, 240) : ''}`; return `${t.split('\n')[0]} tok=${g.estimateTokens(t)}/${budget}${msg ? '\n' + clip(msg, 240) : ''}`; };

/** run a tool body; map storage failures to NAMED states instead of an empty-looking answer */
function guard(tool, budget, fn) {
  try { g.open(); return fn(); } catch (e) {
    const m = String(e.message || e);
    const state = e.state || (/locked|busy/i.test(m) ? 'db_locked' : 'db_error');
    return stateLine(tool, state, '', budget, state === 'db_locked' ? 'database is locked; this is NOT "no history" - retry shortly' : m);
  }
}
const db = () => g.open();
const projCount = (p) => db().prepare('SELECT count(*) c FROM node WHERE project=?').get(p).c;
/** title + body without the common case where the body repeats the title */
const tb = (t, b) => { t = String(t ?? '').trim(); b = String(b ?? '').trim(); return !b ? t : !t || b.startsWith(t.slice(0, 40)) ? b : `${t} - ${b}`; };
const nodeLine = (n) => `${n.id} | ${clip(n.title, 110)} | ${n.project || '-'} | ${d10(n.updated_at)}`;

/** explicit project must exist; an auto-detected one that is unknown widens to all projects (and says so) */
function scopeOf(explicit, auto) {
  if (explicit) { const p = P.canon(explicit); const c = projCount(explicit) ? explicit : (projCount(p) ? p : null); return c ? { project: c, scope: c } : { unknown: explicit }; }
  if (auto && projCount(auto)) return { project: auto, scope: auto };
  return { project: undefined, scope: auto ? `all(auto_project_unknown:${auto})` : 'all' };
}
const searchFields = (r) => {
  const e = r.embeddings || {};
  const emb = e.state === 'unavailable' ? 'embeddings_unavailable' : e.state === 'partial' ? `partial(${e.coverage})` : e.state || 'n/a';
  return `search=${r.state === 'degraded_fts_only' ? 'degraded_fts_only' : 'hybrid'} embeddings=${emb}`;
};
const STOP = new Set('the and for with that this from are was were not but you your all any can will use used using when then than into over only also have has had its our out per via why how who what which error failed failure exception'.split(' '));
/** query tokens for a signature: drop numbers / hex ids / stopwords, dedupe, cap 14 */
export function sigTokens(text) {
  const seen = new Set(), out = [];
  for (const w of String(text ?? '').toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) || []) {
    if (/^\d+$/.test(w) || /^[0-9a-f]{8,}$/.test(w) || STOP.has(w) || seen.has(w)) continue;
    seen.add(w); out.push(w); if (out.length >= 14) break;
  }
  return out;
}
const overlap = (toks, row) => { if (!toks.length) return 0; const hay = `${row.title}\n${String(row.body || '').slice(0, 1500)}`.toLowerCase(); return toks.filter((t) => hay.includes(t)).length / toks.length; };
const getNodes = (ids) => ids.length ? db().prepare(`SELECT id,kind,project,title,body,updated_at FROM node WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) : [];

// ---------------- ctx_error ----------------
export async function ctxError(a = {}) {
  const budget = budgetOf(a.budget_tokens), tool = 'ctx_error';
  const text = String(a.text ?? a.signature ?? '').trim();
  if (!text) return stateLine(tool, 'bad_input', '', budget, 'pass text= (error message) or signature=');
  const toks = sigTokens(text);
  if (!toks.length) return stateLine(tool, 'bad_input', '', budget, 'no usable tokens in input (only numbers/ids/stopwords)');
  let sc; try { g.open(); sc = scopeOf(a.project); } catch (e) { return guard(tool, budget, () => ''); }
  if (sc.unknown) return stateLine(tool, 'unknown_project', `project=${sc.unknown}`, budget);
  let r;
  try { g.open(); r = await g.recall(toks.join(' '), { project: sc.project, kinds: ['error'], k: 20, budget_tokens: 1500, maxItemTokens: 40 }); } catch (e) { return guard(tool, budget, () => { throw e; }); }
  if (['db_locked', 'db_error'].includes(r.state)) return stateLine(tool, r.state, '', budget, r.state === 'db_locked' ? 'database is locked; NOT "no known fix" - retry shortly' : r.error);
  const body = guard(tool, budget, () => {
    const out = new Out(budget), rows = getNodes(r.items.slice(0, 8).map((i) => i.id)), order = new Map(r.items.map((i, k) => [i.id, k]));
    const hits = rows.map((n) => ({ n, ov: overlap(toks, n) })).filter((x) => x.ov >= 0.4).sort((x, y) => y.ov - x.ov || order.get(x.n.id) - order.get(y.n.id)).slice(0, 3);
    const sf = searchFields(r);
    if (!hits.length) {
      const hint = r.state === 'degraded_fts_only' ? ' (semantic leg did not run; a paraphrase may exist)' : '';
      return stateLine(tool, 'no_match', `${sf} scope=${sc.scope} sig="${toks.slice(0, 6).join(' ')}"`, budget, 'no stored error resembles this' + hint + '. Debug normally, then ctx_note kind=fix so the next hit is a known fix.');
    }
    let anyFix = false;
    const ed = db().prepare("SELECT e.rel, CASE WHEN e.src=? THEN 'out' ELSE 'in' END d, n.id, n.kind, n.title, n.body, n.project, n.updated_at FROM edge e JOIN node n ON n.id = CASE WHEN e.src=? THEN e.dst ELSE e.src END WHERE (e.src=? OR e.dst=?) AND e.rel IN ('fixed_by','caused_by') ORDER BY n.updated_at DESC LIMIT 6");
    for (const { n, ov } of hits) {
      out.add(`E ${nodeLine(n)} | match=${ov >= 0.75 ? 'strong' : 'partial'}(${ov.toFixed(2)})`);
      if (n.body && !n.body.startsWith(n.title.slice(0, 40))) out.add(`  err: ${clip(n.body, LINE_CHARS)}`);
      const linked = ed.all(n.id, n.id, n.id, n.id);
      for (const l of linked) { if (l.rel === 'fixed_by') anyFix = true; out.add(`  ${l.rel}${l.d === 'in' ? '(rev)' : ''}: ${l.id} | ${d10(l.updated_at)} | ${clip(tb(l.title, l.body), LINE_CHARS)}`); }
      if (!linked.length) out.add('  fix: none linked (no fixed_by/caused_by edge)');
    }
    return { out, anyFix, hits, sf };
  });
  if (typeof body === 'string') return body;
  const { out, anyFix, hits, sf } = body;
  let state = r.state === 'degraded_fts_only' ? 'degraded_fts_only' : 'ok';
  const notes = [];
  if (!anyFix) {
    state = 'match_no_fix';
    notes.push('error is known but no fix is linked; unlinked text-match fixes follow (verify before trusting)');
    let fx; try { fx = await g.recall(toks.join(' '), { project: sc.project, kinds: ['fix'], k: 10, budget_tokens: 600, maxItemTokens: 50 }); } catch { fx = { items: [] }; }
    const fr = getNodes((fx.items || []).slice(0, 6).map((i) => i.id)).map((n) => ({ n, ov: overlap(toks, n) })).filter((x) => x.ov >= 0.6).sort((x, y) => y.ov - x.ov).slice(0, 2);
    if (!fr.length) out.add('  fix[text_match_only]: none above relevance threshold');
    for (const { n: it } of fr) out.add(`  fix[text_match_only]: ${it.id} | ${d10(it.updated_at)} | ${clip(tb(it.title, it.body), LINE_CHARS)}`);
  }
  return out.render(`${tool} state=${state} ${sf} scope=${sc.scope} errors=${hits.length}`, notes);
}

// ---------------- ctx_file ----------------
/** normalise a path the way bin/port.mjs writes it: $HOME -> ~, then drop the leading ~/ */
export function normPath(p, home = homedir()) {
  let s = String(p ?? '').trim().replace(/\\/g, '/').replace(/^file:\/\//, '');
  if (s === home || s.startsWith(home + '/')) s = '~' + s.slice(home.length);
  return s.replace(/^~\//, '').replace(/^\.\//, '').replace(/\/+$/, '');
}
const likeEsc = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);
export function ctxFile(a = {}) {
  const budget = budgetOf(a.budget_tokens), tool = 'ctx_file';
  const norm = normPath(a.path);
  if (!norm) return stateLine(tool, 'bad_input', '', budget, 'pass path= (absolute or repo-relative)');
  return guard(tool, budget, () => {
    const sc = scopeOf(a.project);
    if (sc.unknown) return stateLine(tool, 'unknown_project', `project=${sc.unknown}`, budget);
    const pf = sc.project ? ' AND project=?' : '', pa = sc.project ? [sc.project] : [];
    const segs = norm.split('/').filter(Boolean);
    let files = [], matched = '', tier = '';
    for (let k = segs.length; k >= Math.min(2, segs.length) && !files.length; k--) {
      const suf = segs.slice(segs.length - k).join('/');
      files = db().prepare(`SELECT id,project,title,updated_at FROM node WHERE kind='file' AND (body=? OR title=? OR id LIKE ? ESCAPE '\\')${pf} LIMIT 12`).all(suf, suf, '%/' + likeEsc(suf), ...pa);
      if (files.length) { matched = suf; tier = k === segs.length ? 'exact' : `suffix(${k}/${segs.length} segments)`; }
    }
    if (!files.length && segs.length > 1) { const b = segs[segs.length - 1]; files = db().prepare(`SELECT id,project,title,updated_at FROM node WHERE kind='file' AND (title=? OR id LIKE ? ESCAPE '\\')${pf} LIMIT 6`).all(b, '%/' + likeEsc(b), ...pa); if (files.length) { matched = b; tier = 'basename_only(ambiguous)'; } }
    const rel = matched || norm;
    const refs = db().prepare(`SELECT id,kind,project,title,body,updated_at FROM node WHERE kind IN ('decision','owner_rule','finding','learning') AND (body LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')${pf} ORDER BY updated_at DESC LIMIT 6`).all('%' + likeEsc(rel) + '%', '%' + likeEsc(rel) + '%', ...pa);
    if (!files.length && !refs.length) return stateLine(tool, 'no_match', `scope=${sc.scope} tried=${segs.length > 1 ? segs.slice(-2).join('/') : norm}`, budget, 'no file node and no decision/finding mentions this path (the graph can be incomplete: absence is not proof it was never touched)');
    const out = new Out(budget), ids = files.map((f) => f.id), ph = ids.map(() => '?').join(',');
    const projs = [...new Set(files.map((f) => f.project).filter(Boolean))];
    let fixes = [], errs = [], direct = [], sessN = 0, last = files.map((f) => f.updated_at).sort().pop();
    if (ids.length) {
      fixes = db().prepare(`SELECT DISTINCT n.id,n.kind,n.project,n.title,n.body,n.updated_at FROM edge e JOIN node n ON n.id=e.src WHERE e.dst IN (${ph}) AND e.rel='about' AND n.kind IN ('fix','finding','decision') ORDER BY n.updated_at DESC LIMIT 6`).all(...ids);
      errs = db().prepare(`SELECT DISTINCT x.id,x.kind,x.project,x.title,x.body,x.updated_at FROM edge s JOIN edge a ON a.src=s.src AND a.rel='about' JOIN node x ON x.id=a.dst AND x.kind='error' WHERE s.dst IN (${ph}) AND s.rel IN ('produced','about') ORDER BY x.updated_at DESC LIMIT 4`).all(...ids);
      direct = db().prepare(`SELECT DISTINCT x.id,x.kind,x.project,x.title,x.body,x.updated_at FROM edge e JOIN node x ON x.id = CASE WHEN e.src IN (${ph}) THEN e.dst ELSE e.src END WHERE (e.src IN (${ph}) OR e.dst IN (${ph})) AND x.kind='error' ORDER BY x.updated_at DESC LIMIT 4`).all(...ids, ...ids, ...ids);
      sessN = db().prepare(`SELECT count(DISTINCT src) c FROM edge WHERE dst IN (${ph}) AND rel IN ('produced','about') AND src LIKE 'session:%'`).get(...ids).c;
      for (const x of [...fixes, ...errs, ...direct]) if (x.updated_at > (last || '')) last = x.updated_at;
    }
    for (const f of files.slice(0, 3)) out.add(`F ${f.id} | proj=${f.project || '-'} | seen=${d10(f.updated_at)}`);
    for (const x of fixes) out.add(`${x.kind}: ${x.id} | ${d10(x.updated_at)} | ${clip(tb(x.title, x.body), LINE_CHARS)}`);
    const dset = new Set(direct.map((x) => x.id));
    for (const x of direct) out.add(`error(linked): ${x.id} | ${d10(x.updated_at)} | ${clip(x.body || x.title, 150)}`);
    for (const x of errs.filter((y) => !dset.has(y.id))) out.add(`error(same session, weak): ${x.id} | ${d10(x.updated_at)} | ${clip(x.body || x.title, 150)}`);
    for (const x of refs) out.add(`${x.kind}(mentions path): ${x.id} | ${d10(x.updated_at)} | ${clip(x.title, 140)}`);
    const state = files.length ? 'ok' : 'no_match';
    const head = `${tool} state=${state === 'ok' ? 'ok' : 'no_file_node'} path=${rel} match=${tier || 'mentions_only'} files=${files.length} projects=${projs.join(',') || '-'} sessions=${sessN} last_seen=${d10(last)} fixes=${fixes.length} errors=${new Set([...direct, ...errs].map((x) => x.id)).size} mentions=${refs.length}`;
    return out.render(head, [files.length > 3 ? `(+${files.length - 3} more file nodes with this suffix)` : null, tier.startsWith('basename') ? 'warn: matched on file name only; may be a different file with the same name' : null, 'last_seen = graph write time, not a git commit time'].filter(Boolean));
  });
}

// ---------------- ctx_why ----------------
export async function ctxWhy(a = {}) {
  const budget = budgetOf(a.budget_tokens), tool = 'ctx_why';
  const topic = String(a.topic ?? '').trim();
  const toks = sigTokens(topic);
  if (!toks.length) return stateLine(tool, 'bad_input', '', budget, 'pass topic= (a few concrete words)');
  let sc; try { g.open(); sc = scopeOf(a.project, a.default_project); } catch (e) { return guard(tool, budget, () => { throw e; }); }
  if (sc.unknown) return stateLine(tool, 'unknown_project', `project=${sc.unknown}`, budget);
  const first = await whyRun(a, sc, toks, budget);
  // an AUTO-detected project that has no hit is widened to all projects (and says so); an explicit project is never widened
  if (!a.project && sc.project && first.startsWith(`${tool} state=no_match`)) {
    const wide = await whyRun(a, { project: undefined, scope: `all(widened:no_match_in_${sc.project})` }, toks, budget);
    return wide;
  }
  return first;
}
async function whyRun(a, sc, toks, budget) {
  const tool = 'ctx_why';
  let r;
  try { r = await g.recall(toks.join(' '), { project: sc.project, kinds: ['decision', 'owner_rule'], k: 20, budget_tokens: 1500, maxItemTokens: 40 }); } catch (e) { return guard(tool, budget, () => { throw e; }); }
  if (['db_locked', 'db_error'].includes(r.state)) return stateLine(tool, r.state, '', budget, r.state === 'db_locked' ? 'database is locked; NOT "no decision recorded" - retry shortly' : r.error);
  return guard(tool, budget, () => {
    const sf = searchFields(r), need = Math.max(1, Math.ceil(toks.length * 0.5));
    const rows = getNodes(r.items.slice(0, 12).map((i) => i.id)), order = new Map(r.items.map((i, k) => [i.id, k]));
    let hits = rows.map((n) => ({ n, ov: overlap(toks, n) })).filter((x) => x.ov * toks.length >= need - 1e-9);
    if (!hits.length) return stateLine(tool, 'no_match', `${sf} scope=${sc.scope} topic="${toks.slice(0, 6).join(' ')}"`, budget, 'no decision/owner_rule on this topic' + (r.state === 'degraded_fts_only' ? ' (semantic leg did not run; try other wording)' : ''));
    const supBy = db().prepare("SELECT n.id,n.title FROM edge e JOIN node n ON n.id=e.src WHERE e.dst=? AND e.rel='supersedes' LIMIT 2");
    const supOf = db().prepare("SELECT n.id FROM edge e JOIN node n ON n.id=e.dst WHERE e.src=? AND e.rel='supersedes' LIMIT 2");
    const contra = db().prepare("SELECT e.dst id FROM edge e WHERE e.src=? AND e.rel='contradicts' UNION SELECT e.src FROM edge e WHERE e.dst=? AND e.rel='contradicts' LIMIT 2");
    hits = hits.map((h) => ({ ...h, by: supBy.all(h.n.id), of: supOf.all(h.n.id), ct: contra.all(h.n.id, h.n.id) }));
    hits.sort((x, y) => (!!x.by.length - !!y.by.length) || (x.n.kind === y.n.kind ? 0 : x.n.kind === 'owner_rule' ? -1 : 1) || y.ov - x.ov || order.get(x.n.id) - order.get(y.n.id));
    const totalSup = db().prepare("SELECT count(*) c FROM edge WHERE rel='supersedes'").get().c;
    const out = new Out(budget); let cur = 0, old = 0;
    for (const h of hits.slice(0, 8)) {
      const sup = h.by.length;
      sup ? old++ : cur++;
      out.add(`${sup ? 'SUPERSEDED' : 'unsuperseded'} ${h.n.id} | ${d10(h.n.updated_at)} | ${h.n.project || '-'} | ${clip(h.n.title, 120)}${sup ? ` | superseded_by=${h.by.map((b) => b.id).join(',')}` : ''}${h.of.length ? ` | supersedes=${h.of.map((b) => b.id).join(',')}` : ''}${h.ct.length ? ` | contradicts=${h.ct.map((b) => b.id).join(',')}` : ''}`);
      if (h.n.body && clip(h.n.body, 40) !== clip(h.n.title, 40)) out.add(`  why: ${clip(h.n.body, LINE_CHARS)}`);
    }
    const notes = totalSup === 0 ? ['note: the graph has zero supersedes edges, so "unsuperseded" means no supersession is RECORDED, not that the decision is verified current'] : [];
    return out.render(`${tool} state=${r.state === 'degraded_fts_only' ? 'degraded_fts_only' : 'ok'} ${sf} scope=${sc.scope} current=${cur} superseded=${old}`, notes);
  });
}

// ---------------- ctx_timeline ----------------
/** since: ISO date, or relative 90m / 36h / 14d / 4w. returns ISO string or null */
export function parseSince(s, nowMs = Date.now()) {
  if (s == null || s === '') return new Date(nowMs - 7 * 864e5).toISOString();
  const m = String(s).trim().match(/^(\d+)\s*([mhdw])$/i);
  if (m) return new Date(nowMs - +m[1] * { m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m[2].toLowerCase()]).toISOString();
  const t = Date.parse(s); return Number.isNaN(t) ? null : new Date(t).toISOString();
}
const TL_DEFAULT = ['decision', 'fix', 'finding', 'learning', 'owner_rule']; // outcomes; sessions/errors are noise unless asked for via kinds
export function ctxTimeline(a = {}) {
  const budget = budgetOf(a.budget_tokens), tool = 'ctx_timeline';
  const limit = Math.min(40, Math.max(1, Math.floor(+a.limit || 15)));
  const since = parseSince(a.since);
  if (!since) return stateLine(tool, 'bad_input', '', budget, `since="${clip(a.since, 40)}" not understood; use 14d / 36h / 2026-12-01`);
  return guard(tool, budget, () => {
    const sc = scopeOf(a.project, a.default_project);
    if (sc.unknown) return stateLine(tool, 'unknown_project', `project=${sc.unknown}`, budget);
    if (!sc.project) return stateLine(tool, 'bad_input', '', budget, 'project required (could not infer one)');
    const kinds = Array.isArray(a.kinds) && a.kinds.length ? a.kinds.filter((k) => g.KINDS.includes(k)) : null;
    const ka = kinds?.length ? kinds : TL_DEFAULT, kf = `kind IN (${ka.map(() => '?').join(',')})`;
    const rows = db().prepare(`SELECT id,kind,title,updated_at FROM node WHERE project=? AND ${kf} AND updated_at>=? ORDER BY updated_at DESC LIMIT ?`).all(sc.project, ...ka, since, limit);
    const total = db().prepare(`SELECT count(*) c FROM node WHERE project=? AND ${kf} AND updated_at>=?`).get(sc.project, ...ka, since).c;
    if (!rows.length) {
      const l = db().prepare('SELECT max(updated_at) m FROM node WHERE project=?').get(sc.project).m;
      return stateLine(tool, 'no_match', `project=${sc.project} since=${d10(since)} latest_in_project=${d10(l)}`, budget, 'project is known but nothing changed in this window');
    }
    const out = new Out(budget);
    for (const r of rows) out.add(`${String(r.updated_at).slice(0, 16).replace('T', ' ')} ${r.kind} ${r.id.split(':').slice(1).join(':').slice(0, 24)} | ${clip(r.title, 130)}`);
    return out.render(`${tool} state=ok project=${sc.project} since=${d10(since)} shown=${out.lines.length}/${total} order=newest_first ts=graph_write_time`);
  });
}

// ---------------- ctx_project ----------------
export function ctxProject(a = {}) {
  const budget = budgetOf(a.budget_tokens), tool = 'ctx_project';
  return guard(tool, budget, () => {
    const sc = scopeOf(a.project, a.default_project);
    if (sc.unknown) return stateLine(tool, 'unknown_project', `project=${sc.unknown}`, budget);
    if (!sc.project) return stateLine(tool, 'bad_input', '', budget, 'project required (could not infer one)');
    const kinds = db().prepare('SELECT kind,count(*) c FROM node WHERE project=? GROUP BY kind ORDER BY c DESC').all(sc.project);
    const last = db().prepare('SELECT max(updated_at) m FROM node WHERE project=?').get(sc.project).m;
    const out = new Out(budget);
    out.add('nodes: ' + kinds.map((k) => `${k.kind}=${k.c}`).join(' '));
    let prof = null, pstate = 'profile_none';
    try {
      const mapState = P.profileMapState().state;
      prof = P.renderProfile(sc.project, Math.max(100, budget - 120));
      pstate = prof.text ? 'profile_ok' : mapState === 'profile_map_absent' ? 'profile_map_absent' : 'profile_empty';
      if (mapState !== 'profile_map_loaded' && prof.text) pstate = `profile_ok(${mapState})`;
    } catch (e) { pstate = 'profile_error'; out.add('profile error: ' + clip(e.message, 120)); }
    if (prof?.text) for (const l of prof.text.split('\n')) out.add(clip(l, LINE_CHARS + 60));
    else out.add(pstate === 'profile_map_absent' ? 'profile: none (no profile map configured; not an error, the project simply has no rules injected)' : 'profile: no standing rules for this project');
    return out.render(`${tool} state=ok project=${sc.project} ${pstate} last_activity=${d10(last)}`);
  });
}

// ---------------- ctx_related ----------------
export function ctxRelated(a = {}) {
  const budget = budgetOf(a.budget_tokens), tool = 'ctx_related';
  const id = String(a.node_id ?? '').trim(), depth = Math.min(2, Math.max(1, Math.floor(+a.depth || 1)));
  if (!id) return stateLine(tool, 'bad_input', '', budget, 'pass node_id= (e.g. fix:abc from another tool result)');
  return guard(tool, budget, () => {
    const n = db().prepare('SELECT id,kind,project,title,updated_at FROM node WHERE id=?').get(id);
    if (!n) {
      const near = db().prepare("SELECT id FROM node WHERE id LIKE ? ESCAPE '\\' LIMIT 3").all('%' + likeEsc(id.slice(0, 60)) + '%').map((r) => r.id);
      return stateLine(tool, 'unknown_node', `node_id=${clip(id, 80)}`, budget, near.length ? 'did you mean: ' + near.join(', ') : 'no such node id (ids come from other ctx_* tool output)');
    }
    const out = new Out(budget), seen = new Set([id]);
    const tot = db().prepare("SELECT rel, 'out' d, count(*) c FROM edge WHERE src=? GROUP BY rel UNION ALL SELECT rel,'in',count(*) FROM edge WHERE dst=? GROUP BY rel").all(id, id);
    const nb = (x, per) => db().prepare(`SELECT rel,d,id,kind,title,project,updated_at FROM (SELECT e.rel rel,'out' d,m.id id,m.kind kind,m.title title,m.project project,m.updated_at updated_at, row_number() OVER (PARTITION BY e.rel ORDER BY m.updated_at DESC) rn FROM edge e JOIN node m ON m.id=e.dst WHERE e.src=?1 UNION ALL SELECT e.rel,'in',m.id,m.kind,m.title,m.project,m.updated_at, row_number() OVER (PARTITION BY e.rel ORDER BY m.updated_at DESC) FROM edge e JOIN node m ON m.id=e.src WHERE e.dst=?1) WHERE rn<=?2 ORDER BY rel,d,updated_at DESC`).all(x, per);
    out.add(`N ${nodeLine(n)}`);
    if (!tot.length) return out.render(`${tool} state=no_match node=${id} depth=${depth}`, ['node exists but has no edges (isolated)']);
    out.add('edges: ' + tot.map((t) => `${t.rel}${t.d === 'in' ? '<-' : '->'}${t.c}`).join(' '));
    const PER = 5, shown = new Map();
    const first = nb(id, PER);
    for (const r of first) {
      seen.add(r.id); const k = r.rel + r.d; shown.set(k, (shown.get(k) || 0) + 1);
      out.add(`${r.rel}${r.d === 'in' ? ' <-' : ' ->'} ${r.id} | ${clip(r.title, 100)} | ${d10(r.updated_at)}`);
      if (depth === 2 && r.kind !== 'project' && r.kind !== 'session') {
        for (const s of nb(r.id, 2).filter((x) => !seen.has(x.id) && x.kind !== 'project').slice(0, 3)) { seen.add(s.id); out.add(`    ${s.rel}${s.d === 'in' ? ' <-' : ' ->'} ${s.id} | ${clip(s.title, 90)}`); }
      }
    }
    const more = tot.map((t) => [t, t.c - (shown.get(t.rel + t.d) || 0)]).filter(([, m]) => m > 0).map(([t, m]) => `${t.rel}${t.d === 'in' ? '<-' : '->'}+${m}`);
    return out.render(`${tool} state=ok node=${id} depth=${depth}`, more.length ? [`not shown (per-relation cap ${PER}): ${more.join(' ')}`] : []);
  });
}
