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
// ctxgraph profile: per-project standing-instruction profiles stored as graph nodes.
//   node(kind='prompt_profile', id='prompt_profile:<project>', meta={schema,rules,conflicts})
// Provenance (every rule): origin = owner | owner-memory | memory | learned
//   owner        typed/edited by the owner via the CLI (never altered by learning)
//   owner-memory verbatim from the owner's feedback memory / STANDING-ORDERS (never altered by learning)
//   memory       curated memory note of something that burned this project (never altered by learning)
//   learned      derived from repeated graph signals; ALWAYS carries evidence node ids + confidence
// Learning only ever creates/updates `learned` rules the owner has not touched. It never deletes anything.
import * as g from './graph.mjs';
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdtempSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_BUDGET = 600;
export const GLOBAL = 'global';
// Owner-specific mappings live OUTSIDE the source, in a local JSON file (never shipped):
//   $CTXGRAPH_PROFILE_MAP or ~/.claude/ctxgraph/profile-map.json  (see profile-map.example.json)
//   { aliases, feedback_map, lesson_map, context_kind, memory_dir, standing_orders, standing_orders_project, unmapped_note, llm, standing_orders_id_prefix }
// Absent/invalid file is a NAMED state (profileMapState()), never a silent empty profile.
let _map = null;
const MAP_PATH = () => process.env.CTXGRAPH_PROFILE_MAP || join(homedir(), '.claude/ctxgraph/profile-map.json');
function loadMap() {
  if (_map) return _map;
  const path = MAP_PATH(), base = { aliases: {}, feedback_map: {}, lesson_map: {}, context_kind: new Set(), memory_dir: null, standing_orders: null, standing_orders_project: null, unmapped_note: null, llm: null, standing_orders_id_prefix: 'standing-' };
  if (!existsSync(path)) return (_map = { ...base, state: 'profile_map_absent', path });
  try {
    const j = JSON.parse(readFileSync(path, 'utf8')), o = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {}), str = (v) => (typeof v === 'string' && v ? v : null);
    return (_map = { aliases: o(j.aliases), feedback_map: o(j.feedback_map), lesson_map: o(j.lesson_map), context_kind: new Set(Array.isArray(j.context_kind) ? j.context_kind : []), memory_dir: str(j.memory_dir), standing_orders: str(j.standing_orders), standing_orders_project: str(j.standing_orders_project), unmapped_note: str(j.unmapped_note), llm: str(j.llm), standing_orders_id_prefix: str(j.standing_orders_id_prefix) || 'standing-', state: 'profile_map_loaded', path });
  } catch (e) { return (_map = { ...base, state: 'profile_map_invalid', path, error: String(e.message).slice(0, 120) }); }
}
export const profileMapState = () => { const m = loadMap(); return { state: m.state, path: m.path, ...(m.error ? { error: m.error } : {}) }; };
const expand = (v) => (v && v.startsWith('~/') ? join(homedir(), v.slice(2)) : v);
const ALIASES = new Proxy({}, { get: (_, k) => loadMap().aliases[k], ownKeys: () => Reflect.ownKeys(loadMap().aliases), getOwnPropertyDescriptor: (_, k) => (k in loadMap().aliases ? { enumerable: true, configurable: true, value: loadMap().aliases[k] } : undefined), has: (_, k) => k in loadMap().aliases });
export const canon = (p) => { const s = String(p || '').trim().toLowerCase(); return ALIASES[s] || s; };
const aliasesOf = (p) => [p, ...Object.entries(ALIASES).filter(([, v]) => v === p).map(([k]) => k)];
const profileId = (p) => `prompt_profile:${canon(p)}`;
const now = () => new Date().toISOString();
const h8 = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 8);
const STOP = new Set('the and for with that this from are was were not but you your all any can will use used using when then than into over only also have has had its our out per via why how who what which while should must never always each every more most some such'.split(' '));
const toks = (s) => new Set(String(s || '').toLowerCase().replace(/[^a-z0-9_ -]+/g, ' ').split(/[\s-]+/).filter((w) => w.length >= 3 && !STOP.has(w)));
const jaccard = (a, b) => { let i = 0; for (const x of a) if (b.has(x)) i++; const u = a.size + b.size - i; return u ? i / u : 0; };
const overlap = (a, b) => { let i = 0; for (const x of a) if (b.has(x)) i++; const m = Math.min(a.size, b.size); return m ? i / m : 0; };
const NEG = /\b(never|don'?t|do not|no|not|without|stop|avoid|forbid(?:den)?)\b/i;
const err = (state, msg) => new g.GraphError(state, msg);

// ---------------- store (all persistence goes through graph.mjs) ----------------
function row(id) { return g.open().prepare('SELECT * FROM node WHERE id=?').get(id); }
export function getProfile(project) {
  const p = canon(project), r = row(profileId(p));
  if (!r) return { project: p, rules: [], conflicts: [], exists: false };
  const m = JSON.parse(r.meta || '{}');
  return { project: p, rules: m.rules || [], conflicts: m.conflicts || [], exists: true, node: r };
}
function tagOf(r) { return r.origin === 'owner' ? 'O' : r.origin === 'owner-memory' ? 'O-mem' : r.origin === 'memory' ? 'mem' : `L n=${r.observations ?? r.evidence.length} c=${(+r.confidence).toFixed(2)}`; }
function fullBody(p) {
  const L = [`# Instruction profile: ${p.project}`, 'Tags: [O]=owner-written  [O-mem]=verbatim owner memory/orders  [mem]=curated lesson  [L]=learned from graph evidence. * = pinned. Only state=rule is injected.', ''];
  for (const st of ['rule', 'candidate', 'disabled']) {
    const rs = p.rules.filter((r) => r.state === st); if (!rs.length) continue;
    L.push(`## ${st} (${rs.length})`);
    for (const r of rs) L.push(`- ${r.id} ${r.pinned ? '*' : ''}[${tagOf(r)}] ${r.text}${r.evidence.length ? `  <- ${r.evidence.join(', ')}` : ''}`);
    L.push('');
  }
  const oc = p.conflicts.filter((c) => c.status === 'open');
  if (oc.length) { L.push(`## open conflicts (${oc.length}) - owner rule wins until resolved`); for (const c of oc) L.push(`- ${c.id}: owner rule ${c.owner_rule} vs proposed "${c.proposed_text}"`); }
  return L.join('\n');
}
function evKind(id) { return row(id)?.kind; }
export function saveProfile(p) {
  const id = profileId(p.project);
  const meta = { schema: 1, rules: p.rules, conflicts: p.conflicts, updated_by: 'ctxgraph-profile' };
  const r = g.addNode({ id, kind: 'prompt_profile', project: p.project, title: `Instruction profile: ${p.project}`, body: fullBody(p), meta, source: 'ctxgraph-profile' });
  const seen = new Set();
  for (const rule of p.rules) for (const ev of rule.evidence) {
    if (seen.has(ev)) continue; seen.add(ev);
    const k = evKind(ev); if (!k) continue; // evidence node must exist; never create dangling edges
    g.addEdge(id, ev, ['finding', 'fix', 'error'].includes(k) ? 'relates_to' : 'about');
  }
  return r;
}
const locked = (r) => r.pinned || r.origin !== 'learned' || r.state === 'disabled' || r.owner_touched;
function ensureProfile(project) { const p = getProfile(project); return p; }
function findRule(p, ref) {
  const m = p.rules.filter((r) => r.id === ref || r.id.startsWith(ref));
  if (m.length !== 1) throw err('bad_rule', m.length ? `ambiguous rule '${ref}'` : `no rule '${ref}' in ${p.project}`);
  return m[0];
}
const touch = (r) => { r.updated_at = now(); };

// ---------------- owner controls ----------------
export function addRule(project, text, { kind = 'convention', pinned = false } = {}) {
  const p = ensureProfile(project); if (!text?.trim()) throw err('bad_input', 'empty rule');
  const rule = { id: 'o-' + h8(text + now()), text: text.trim(), kind, state: 'rule', origin: 'owner', pinned, confidence: 1, evidence: [], observations: 0, created_at: now(), updated_at: now(), history: [] };
  p.rules.push(rule); saveProfile(p); return rule;
}
export function editRule(project, ref, text) {
  const p = getProfile(project), r = findRule(p, ref); if (!text?.trim()) throw err('bad_input', 'empty text');
  (r.history ||= []).push({ at: now(), prev_text: r.text, prev_origin: r.origin });
  r.text = text.trim(); if (r.origin === 'learned') { r.origin = 'owner'; r.edited_from_learned = true; } r.owner_touched = true; touch(r);
  saveProfile(p); return r;
}
export function setPinned(project, ref, v = true) { const p = getProfile(project), r = findRule(p, ref); r.pinned = v; if (v && r.state === 'candidate') r.state = 'rule'; r.owner_touched = true; touch(r); saveProfile(p); return r; }
export function setDisabled(project, ref, v = true) {
  const p = getProfile(project), r = findRule(p, ref);
  if (v && r.state !== 'disabled') { r.prev_state = r.state; r.state = 'disabled'; }
  else if (!v && r.state === 'disabled') r.state = r.prev_state || 'rule';
  r.owner_touched = true; touch(r); saveProfile(p); return r;
}
export function promote(project, ref) { const p = getProfile(project), r = findRule(p, ref); if (r.state === 'disabled') throw err('disabled', 'enable it first'); r.state = 'rule'; r.owner_touched = true; touch(r); saveProfile(p); return r; }
export function demote(project, ref) { const p = getProfile(project), r = findRule(p, ref); if (r.pinned) throw err('pinned', 'unpin first'); if (r.state === 'disabled') throw err('disabled', 'enable it first'); r.state = 'candidate'; r.owner_touched = true; touch(r); saveProfile(p); return r; }
export function resolveConflict(project, cid, choice) {
  const p = getProfile(project), c = p.conflicts.find((x) => x.id === cid || x.id.startsWith(cid)); if (!c) throw err('bad_conflict', `no conflict ${cid}`);
  if (choice === 'accept') p.rules.push({ id: 'l-' + h8(c.id), text: c.proposed_text, kind: 'convention', state: 'candidate', origin: 'learned', pinned: false, confidence: c.confidence, evidence: c.evidence, observations: c.evidence.length, created_at: now(), updated_at: now(), phrasing: 'conflict-accepted', owner_touched: true });
  else if (choice !== 'keep-owner') throw err('bad_choice', 'keep-owner|accept');
  c.status = choice === 'accept' ? 'accepted-as-candidate' : 'kept-owner'; c.resolved_at = now(); saveProfile(p); return c;
}

// ---------------- budgeted render (called by the hook / MCP) ----------------
/** renderProfile(project, budget_tokens=600, {global=true}) -> {text,tokens,budget,included,omitted,pinned_overflow,project} */
export function renderProfile(project, budget_tokens = DEFAULT_BUDGET, { global: incl = true } = {}) {
  const p = canon(project), budget = Number.isFinite(+budget_tokens) && +budget_tokens > 0 ? +budget_tokens : DEFAULT_BUDGET;
  let rules = getProfile(p).rules.filter((r) => r.state === 'rule');
  if (incl && p !== GLOBAL) rules = rules.concat(getProfile(GLOBAL).rules.filter((r) => r.state === 'rule'));
  rules.sort((a, b) => (b.pinned - a.pinned) || (b.confidence - a.confidence)); // stable: ties keep stored (file) order
  if (!rules.length) return { text: '', tokens: 0, budget, included: [], omitted: 0, pinned_overflow: 0, project: p };
  const head = `## Standing instructions: ${p} (ctxgraph; [O]=owner [L]=learned)`;
  const foot = (n) => (n ? `(+${n} more omitted: ctxgraph-profile show ${p})` : '');
  const lines = [], inc = []; let used = g.estimateTokens(head) + g.estimateTokens(foot(rules.length)); let po = 0;
  for (const r of rules) {
    const line = `- ${r.pinned ? '*' : ''}[${r.origin === 'learned' ? 'L' : 'O'}] ${r.text}`;
    const c = g.estimateTokens(line);
    if (used + c > budget) { if (r.pinned) po++; continue; }
    lines.push(line); inc.push(r.id); used += c;
  }
  const omitted = rules.length - inc.length;
  const text = [head, ...lines, foot(omitted)].filter(Boolean).join('\n');
  return { text, tokens: g.estimateTokens(text), budget, included: inc, omitted, pinned_overflow: po, project: p };
}

// ---------------- seeding from owner memory (deterministic, NO model, verbatim text) ----------------
const MEMDIR = () => expand(process.env.CTXGRAPH_MEMDIR || loadMap().memory_dir);
const ORDERS = () => expand(process.env.CTXGRAPH_ORDERS || loadMap().standing_orders);
const FEEDBACK_MAP = () => loadMap().feedback_map;
const LESSON_MAP = () => loadMap().lesson_map;
const CONTEXT_KIND = { has: (n) => loadMap().context_kind.has(n) };
function frontmatter(txt) { const m = txt.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/); if (!m) return { desc: '', body: txt }; const d = m[1].match(/^description:\s*(.*)$/m); let desc = (d?.[1] || '').trim(); if (/^".*"$/.test(desc)) desc = desc.slice(1, -1).replace(/\\"/g, '"'); return { desc, body: m[2] }; }
function firstSentences(s, max = 240) {
  s = s.replace(/\s+/g, ' ').trim(); if (s.length <= max) return s;
  const cut = s.slice(0, max), i = cut.lastIndexOf('. ');
  return i > 60 ? cut.slice(0, i + 1) : cut.slice(0, cut.lastIndexOf(' ')).trimEnd() + ' …';
}
function addSeed(p, key, text, kind, origin, conf, evId) {
  const id = 'm-' + h8(key);
  if (p.rules.some((r) => r.id === id)) return false; // idempotent; never rewrites an existing (possibly owner-edited) rule
  p.rules.push({ id, text, kind, state: 'rule', origin, pinned: false, confidence: conf, evidence: [evId], observations: 1, created_at: now(), updated_at: now(), seed_key: key });
  return true;
}
export function seed({ dry = false } = {}) {
  const m = loadMap(), dir = MEMDIR(), report = { added: {} };
  if (m.unmapped_note) report.unmapped_note = m.unmapped_note;
  if (m.state !== 'profile_map_loaded') report.profile_map = profileMapState();
  if (!dir || !existsSync(dir)) { report.memory_dir = dir ? 'memory_dir_missing' : 'memory_dir_unset'; return report; }
  const profiles = {}; const P = (n) => (profiles[n] ||= getProfile(n));
  const evidence = (name, file, projectName) => {
    const txt = readFileSync(join(dir, file), 'utf8'), { desc, body } = frontmatter(txt);
    const id = `owner_rule:mem-${name}`.toLowerCase().replace(/[^a-z0-9:._/-]/g, '-');
    if (!dry) g.addNode({ id, kind: 'owner_rule', project: projectName === GLOBAL ? null : projectName, title: desc.slice(0, 200), body: body.trim().slice(0, 1800), source: `memory:${file}`, meta: { seeded: true, file } });
    return { id, desc };
  };
  const run = (map, origin, conf, kindFor) => {
    for (const [proj, names] of Object.entries(map)) for (const name of names) {
      const file = `${name}.md`; if (!existsSync(join(dir, file))) { (report.missing ||= []).push(file); continue; }
      const { id, desc } = evidence(name, file, proj); if (!desc) continue;
      const text = origin === 'memory' ? (CONTEXT_KIND.has(name) ? 'Context: ' : 'Burned before: ') + desc : desc;
      if (addSeed(P(proj), `${origin}:${name}`, text, kindFor(name), origin, conf, id)) report.added[proj] = (report.added[proj] || 0) + 1;
    }
  };
  run(FEEDBACK_MAP(), 'owner-memory', 0.95, (n) => (n.startsWith('feedback_') || n.startsWith('owner_') ? 'convention' : 'constraint'));
  run(LESSON_MAP(), 'memory', 0.75, (n) => (CONTEXT_KIND.has(n) ? 'context' : 'burn'));
  // STANDING-ORDERS.md: owner's repeat asks, verbatim leading sentence(s); full line kept in the evidence node
  const of = ORDERS();
  const OP = m.standing_orders_project, IDP = m.standing_orders_id_prefix;
  if (of && OP && existsSync(of)) {
    let n = 0;
    for (const line of readFileSync(of, 'utf8').split('\n')) {
      let m = line.match(/^(?:(\d+)\.|-)\s+(.*)$/);
      if (!m) { const k = line.match(/^((?:Mailbox rule|Hard limits always win):\s*.*)$/); if (k) m = [line, null, k[1]]; }
      if (!m || m[2].length < 20 || /^Check:/.test(m[2])) continue; n++;
      const label = /^\d+$/.test(m[1] || '') ? `order-${m[1]}` : `line-${n}`;
      const full = /^\d+$/.test(m[1] || '') || m[1] == null ? line : line;
      const id = `owner_rule:${IDP}${label}-${h8(line)}`;
      if (!dry) g.addNode({ id, kind: 'owner_rule', project: OP, title: firstSentences(m[2], 160), body: full, source: `${of}#${label}`, meta: { seeded: true } });
      if (addSeed(P(OP), `order:${label}:${h8(line)}`, firstSentences(m[2]), 'constraint', 'owner-memory', 1.0, id)) report.added[OP] = (report.added[OP] || 0) + 1;
    }
  }
  if (!dry) for (const p of Object.values(profiles)) saveProfile(p);
  return report;
}

// ---------------- learner (local models only; never touches locked rules) ----------------
const SIGNAL_KINDS = ['owner_rule', 'decision', 'finding', 'fix', 'learning', 'error'];
async function phrase(items) {
  const p = expand(process.env.CTXGRAPH_LLM || loadMap().llm); // unset = no LLM phrasing (named state 'llm_unset'); deterministic path only
  if (!p) return null;
  try {
    const { complete } = await import(p);
    const prompt = `You write ONE standing instruction for a software project from the evidence items below.\nUse ONLY facts stated in the evidence. If the items do not share one actionable instruction, answer {"rule":null}.\nAnswer with JSON only: {"rule":"<imperative sentence, max 30 words>"}\n\nEVIDENCE:\n${items.map((t) => '- ' + t.slice(0, 300)).join('\n')}`;
    const r = await complete('extract', prompt, { format: 'json', numPredict: 120, temperature: 0, timeoutMs: 45000 });
    const m = String(r?.text || '').match(/\{[\s\S]*\}/); if (!m) return null;
    const rule = JSON.parse(m[0]).rule; if (typeof rule !== 'string' || rule.length < 12 || rule.length > 300) return null;
    const ev = new Set(items.flatMap((t) => [...toks(t)])), rt = [...toks(rule)].filter((w) => w.length >= 4);
    if (!rt.length || rt.filter((w) => ev.has(w)).length / rt.length < 0.6) return null; // grounding check: reject invented content
    return rule.trim();
  } catch { return null; }
}
export async function learn(project, { dry = false, llm = true } = {}) {
  const p = getProfile(project), out = { project: p.project, signals: 0, clusters: 0, created: [], updated: [], conflicts: [], skipped_dup_of_owner: 0 };
  const db = g.open(), names = aliasesOf(p.project);
  const claimed = new Set(p.rules.filter(locked).flatMap((r) => r.evidence)); // evidence already behind owner/pinned/seed rules
  const rows = db.prepare(`SELECT id,kind,title,body FROM node WHERE project IN (${names.map(() => '?').join(',')}) AND kind IN (${SIGNAL_KINDS.map(() => '?').join(',')}) ORDER BY created_at, id`).all(...names, ...SIGNAL_KINDS).filter((r) => !claimed.has(r.id));
  out.signals = rows.length;
  if (llm && !expand(process.env.CTXGRAPH_LLM || loadMap().llm)) out.llm = 'llm_unset';
  const cl = [];
  for (const r of rows) { const t = toks(`${r.title} ${String(r.body || '').slice(0, 300)}`); const c = cl.find((x) => jaccard(x.t, t) >= 0.4); if (c) c.m.push(r); else cl.push({ t, m: [r] }); }
  const owned = p.rules.filter((r) => r.origin !== 'learned' || r.owner_touched);
  for (const c of cl.filter((x) => x.m.length >= 2)) {
    out.clusters++;
    const ev = c.m.map((r) => r.id).sort(), id = 'l-' + h8(ev[0]), n = ev.length, conf = Math.min(0.9, +(0.25 + 0.15 * n).toFixed(2));
    const items = c.m.map((r) => `${r.title}${r.body ? ' :: ' + String(r.body).slice(0, 200) : ''}`);
    const ex = p.rules.find((r) => r.id === id);
    if (ex && locked(ex)) continue; // owner touched / pinned / disabled: hands off
    if (ex && ex.evidence.length === n && ex.evidence.every((e, i) => e === ev[i])) continue; // unchanged
    let text = ex?.text, phr = ex?.phrasing;
    if (!ex || ex.evidence.length !== n) { const t = llm ? await phrase(items) : null; text = t || c.m[0].title; phr = t ? 'llm' : 'verbatim-title'; }
    // conflict / duplicate check against owner-controlled rules
    const tt = toks(text); let blocked = false;
    for (const o of owned) {
      if (overlap(tt, toks(o.text)) < 0.5) continue;
      blocked = true;
      if (NEG.test(o.text) !== NEG.test(text)) {
        const cid = 'c-' + h8(o.id + ev[0]);
        if (!p.conflicts.some((x) => x.id === cid)) { const k = { id: cid, at: now(), owner_rule: o.id, proposed_text: text, evidence: ev, confidence: conf, status: 'open' }; out.conflicts.push(k); if (!dry) p.conflicts.push(k); }
      } else out.skipped_dup_of_owner++;
      break;
    }
    if (blocked) continue;
    const state = n >= 3 && conf >= 0.6 ? 'rule' : 'candidate';
    if (ex) { Object.assign(ex, { text, evidence: ev, observations: n, confidence: conf, state: ex.state === 'rule' && state === 'candidate' ? 'rule' : state, phrasing: phr, updated_at: now() }); out.updated.push(id); }
    else { p.rules.push({ id, text, kind: 'convention', state, origin: 'learned', pinned: false, confidence: conf, evidence: ev, observations: n, created_at: now(), updated_at: now(), phrasing: phr }); out.created.push({ id, state, n, conf, text }); }
  }
  if (!dry && (out.created.length || out.updated.length || out.conflicts.length)) saveProfile(p);
  return out;
}

export function listProfiles() {
  return g.open().prepare("SELECT id,project,meta,updated_at FROM node WHERE kind='prompt_profile' AND source='ctxgraph-profile' ORDER BY project").all().map((r) => { const rs = JSON.parse(r.meta || '{}').rules || []; const c = (s) => rs.filter((x) => x.state === s).length; return { project: r.project, rules: c('rule'), candidates: c('candidate'), disabled: c('disabled'), pinned: rs.filter((x) => x.pinned).length, updated_at: r.updated_at }; });
}
export { tagOf };
