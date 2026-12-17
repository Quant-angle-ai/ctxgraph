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
//
// ctxgraph-score core: grade completed work ONLY from recorded evidence.
// Rule zero: an axis that cannot be determined is `unknown` and never contributes a passing mark.
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { basename, dirname, join } from 'node:path';

// ---------- scale (ordinal; documented in README "ctxgraph-score") ----------
export const SCALE = [
  ['A', 'verified: a test/typecheck/build ran AFTER the last code edit with a recorded passing result, and no cap below applies'],
  ['B', 'verified but capped: passing run exists but edits came after it, OR later sessions re-touched some (under half) of the same files, OR stated follow-ups remain open'],
  ['C', 'unverified or unsettled: code was edited and no passing verification is recorded (or only inconclusive runs), OR half or more of its files were re-touched by later sessions in the window. Says nothing about whether the change is good. An unevidenced "tests pass" claim stays here and is flagged'],
  ['D', 'contradicted: the last recorded test/typecheck/build after the final edit FAILED and no later run passed. Only a recorded failure produces D'],
  ['ungraded', 'a required input is unknown or absent; the reason is always printed. This is the expected answer for most work'],
];
export const REWORK_WINDOW_DAYS = 14;
export const GRADES = ['A', 'B', 'C', 'D', 'ungraded'];

// ---------- command classification ----------
const CODE_EXT = /\.(m?[jt]sx?|cjs|py|go|rs|rb|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|sql|css|scss|html|vue|svelte|lua|dart)$/i;
const NOT_WORK_PATH = /(^|\/)(\.claude|\.remember|memory|\.git|node_modules)\//;
export const isCodePath = (p) => typeof p === 'string' && CODE_EXT.test(p) && !NOT_WORK_PATH.test(p);

const TEST_RE = /(?:^|[\s;&|(])(?:node\s+(?:--?[\w-]+(?:=\S+)?\s+)*--test\b|(?:npm|pnpm|bun)\s+(?:run\s+)?test\b|yarn\s+test\b|npx\s+(?:--no-install\s+)?(?:vitest|jest|mocha|playwright\s+test)\b|vitest\b|jest\b|mocha\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|go\s+test\b|cargo\s+(?:nextest|test)\b|bats\b|rspec\b|phpunit\b|mvn\s+(?:\S+\s+)*test\b|gradlew?\s+test\b|swift\s+test\b|make\s+(?:test|check)\b|(?:ba)?sh\s+\S*test\S*\.sh\b)/;
const TYPE_RE = /(?:^|[\s;&|(])(?:tsc\b|mypy\b|pyright\b|cargo\s+check\b|go\s+vet\b|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:typecheck|type-check|check-types)\b)/;
const BUILD_RE = /(?:^|[\s;&|(])(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build\b|next\s+build\b|vite\s+build\b|cargo\s+build\b|go\s+build\b|swift\s+build\b|xcodebuild\b|webpack\b|make(?:\s+all)?\s*(?:$|[;&|]))/;
const SYNTAX_RE = /(?:node\s+(?:--check|-c)\b|py_compile|ast\.parse|(?:ba)?sh\s+-n\b)/;

function unquote(cmd) {
  const head = cmd.split(/<<-?\s*['"]?\w+['"]?/)[0];            // drop heredoc bodies
  if (/(?:^|[;&|]\s*)(?:ba|z)?sh\s+-c\b|\bssh\b/.test(head)) return head; // the verifier lives inside the quotes
  return head.replace(/'[^']*'|"[^"]*"/g, ' ');                   // a word inside a quoted grep/echo is not a run
}
// -> { kind: 'test'|'typecheck'|'build'|'syntax'|null }
export function classifyCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd) return { kind: null };
  const c = unquote(cmd);
  if (/^\s*(?:grep|rg|echo|printf|cat|ls|git\s+(?:log|show|commit|diff))\b/.test(c) && !/&&|;/.test(c)) return { kind: null };
  if (TEST_RE.test(c)) return { kind: 'test' };
  if (TYPE_RE.test(c)) return { kind: 'typecheck' };
  if (BUILD_RE.test(c)) return { kind: 'build' };
  if (SYNTAX_RE.test(c)) return { kind: 'syntax' };
  return { kind: null };
}

const MASK_RE = /\|\s*(?:tail|head|grep|tee|cat|wc|sed|awk|cut)\b|\|\|\s*(?:true|echo|:)|;\s*echo\b/;
const textOf = (c) => typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n') : '';

// Result classification. Numbers only in `summary` (never raw output) so it is safe to share.
export function classifyResult(kind, cmd, content, isError) {
  const t = textOf(content);
  const exitM = /^Exit code (\d+)/.exec(t);
  const exitNonZero = (exitM && exitM[1] !== '0') || isError === true || isError === 'True';
  let m;
  // node --test
  const nf = /(?:ℹ|#)\s*fail\s+(\d+)/.exec(t), np = /(?:ℹ|#)\s*pass\s+(\d+)/.exec(t);
  if (nf && np) return +nf[1] > 0 ? R('fail', 'marker', `pass ${np[1]}, fail ${nf[1]}`) : +np[1] > 0 ? R('pass', 'marker', `pass ${np[1]}, fail 0`) : R('inconclusive', 'marker', 'zero tests ran');
  // pytest
  const pp = /(\d+)\s+passed/.exec(t), pf = /(\d+)\s+(?:failed|errors?)\b/.exec(t);
  if (pp || pf) return pf && +pf[1] > 0 ? R('fail', 'marker', `passed ${pp ? pp[1] : 0}, failed ${pf[1]}`) : R('pass', 'marker', `passed ${pp[1]}, failed 0`);
  if (/no tests ran/i.test(t)) return R('inconclusive', 'marker', 'zero tests ran');
  // cargo / go
  if ((m = /test result: (ok|FAILED)\./.exec(t))) return R(m[1] === 'ok' ? 'pass' : 'fail', 'marker', `cargo ${m[1]}`);
  if (kind === 'test' && /^FAIL\b|--- FAIL/m.test(t)) return R('fail', 'marker', 'go FAIL');
  if (kind === 'test' && /^ok\s+\S+/m.test(t)) return R('pass', 'marker', 'go ok');
  // jest/vitest
  if ((m = /Tests?:?\s+(?:(\d+)\s+failed,\s*)?(?:\d+\s+skipped,\s*)?(\d+)\s+passed/.exec(t))) return m[1] && +m[1] > 0 ? R('fail', 'marker', `passed ${m[2]}, failed ${m[1]}`) : R('pass', 'marker', `passed ${m[2]}, failed 0`);
  if (/error TS\d+|error\[E\d+\]|Build failed|Failed to compile|SyntaxError/.test(t)) return R('fail', 'marker', 'compiler errors');
  if (exitNonZero) {
    // An exit code only speaks for the verifier when it is the LAST statement and not piped away; otherwise it may belong to anything.
    if (MASK_RE.test(cmd || '') || !lastStatementIs(kind, cmd)) return R('inconclusive', 'exit-unattributable', 'non-zero exit, but it cannot be tied to the check');
    return R('fail', 'exit-code', exitM ? `exit ${exitM[1]}` : 'tool error');
  }
  if (kind === 'test') return R('inconclusive', 'none', 'no recognisable result marker');
  // typecheck / build / syntax: accept a clean exit only when the exit code was not masked by a pipe
  if (/Compiled successfully|Found 0 errors|Build succeeded|built in|Finished (?:dev|release)|✓ Compiled/.test(t)) return R('pass', 'marker', 'success marker');
  if (!MASK_RE.test(cmd || '')) return R('pass', 'exit-0', 'exit 0, no error text');
  return R('inconclusive', 'masked-exit', 'exit code hidden by a pipe');
}
function lastStatementIs(kind, cmd) {
  const stmts = unquote(String(cmd || '')).split(/;|&&|\n/).map((x) => x.trim()).filter(Boolean);
  const last = stmts[stmts.length - 1] || '';
  return classifyCommand(last).kind === kind;
}
const R = (result, basis, summary) => ({ result, basis, summary });

// ---------- claim / follow-up text patterns (heuristics, always labelled as such) ----------
const CLAIM_PASS = /\b(?:all\s+)?(?:tests?|specs?|checks?|build|typecheck|type-check|ci)\b[^.\n]{0,40}\b(?:pass(?:es|ed|ing)?|green|succeed(?:s|ed)?|clean)\b|\b(?:\d+\s*\/\s*\d+|all)\s+(?:tests?\s+)?pass/i;
const CLAIM_VERIFIED = /\b(?:verified|confirmed working|works end-to-end)\b/i;
const OPEN_FOLLOWUP = /\b(?:not (?:yet )?(?:done|implemented|verified|tested)|left (?:open|undone)|still (?:open|todo|needs?|broken)|follow[- ]?ups?\b|todo\b|remaining (?:work|items|issues)|next steps?\b|blocker)/i;

// ---------- redaction ----------
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/g, /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bAKIA[0-9A-Z]{16}\b/g, /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(?:password|passwd|secret|token|api[_-]?key|authorization)\b\s*[=:]\s*['"]?[^\s'"]{6,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, /\bAIza[0-9A-Za-z_-]{30,}/g,
];
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
const ABS_PATH = /(?:\/(?:Users|Volumes|home|private|tmp|var|opt|etc|mnt)\/[^\s'"`)\]}>,;:]*)|(?:~\/[^\s'"`)\]}>,;:]*)/g;
export function redactSecrets(s) { let o = String(s ?? ''); for (const re of SECRET_PATTERNS) o = o.replace(re, '[secret]'); return o; }
export function makeRedactor({ share = false, terms = [] } = {}) {
  return (s) => {
    let o = redactSecrets(s);
    if (!share) return o;
    o = o.replace(ABS_PATH, '<path>').replace(EMAIL, '<email>').replace(IPV4, '<ip>');
    for (const re of terms) o = o.replace(re, '<redacted>');
    return o;
  };
}
// Terms come from a file on the owner's machine at RUN time; never embedded in source.
export function loadTerms(path) {
  try { return String(readFileSyncSafe(path)).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).flatMap((l) => { try { return [new RegExp(l, 'gi')]; } catch { return []; } }); } catch { return []; }
}
import { readFileSync } from 'node:fs';
function readFileSyncSafe(p) { try { return readFileSync(p, 'utf8'); } catch { return ''; } }

// ---------- transcript analysis ----------
export function transcriptFiles(mainPath) {
  const out = [];
  if (!mainPath || !existsSync(mainPath)) return out;
  out.push(mainPath);
  const sub = join(dirname(mainPath), basename(mainPath, '.jsonl'), 'subagents');
  try { for (const f of readdirSync(sub)) if (f.endsWith('.jsonl')) out.push(join(sub, f)); } catch { /* none */ }
  return out;
}
export function sourcePath(source) { return typeof source === 'string' ? source.replace(/:\d+$/, '') : null; }

export async function analyzeTranscript(files) {
  const events = [], pending = new Map(), seen = new Map(), usage = { input: 0, cache_creation: 0, output: 0, cache_read: 0, turns: 0 };
  let finalText = '', finalTs = '', todo = null, lines = 0, bad = 0, lastTs = 0; const usedIds = new Set();
  for (let fi = 0; fi < files.length; fi++) {
    const main = fi === 0;
    const rl = createInterface({ input: createReadStream(files[fi]), crlfDelay: Infinity });
    for await (const line of rl) {
      if (line.length < 20) continue;
      let o; try { o = JSON.parse(line); } catch { bad++; continue; }
      lines++;
      const m = o.message; if (!m) continue;
      const ts = Date.parse(o.timestamp) || lastTs; lastTs = ts;
      if (o.type === 'assistant' && m.usage) {
        // one message is streamed as several records whose counters grow: keep the per-field maximum per message id
        const k = (m.id || '') + ':' + (o.requestId || '') + ':' + (m.id ? '' : lines), u = m.usage;
        const cur = seen.get(k) || { i: 0, c: 0, o: 0, r: 0 };
        seen.set(k, { i: Math.max(cur.i, u.input_tokens || 0), c: Math.max(cur.c, u.cache_creation_input_tokens || 0), o: Math.max(cur.o, u.output_tokens || 0), r: Math.max(cur.r, u.cache_read_input_tokens || 0) });
      }
      if (!Array.isArray(m.content)) continue;
      if (o.type === 'assistant' && main && !o.isSidechain) {
        const txt = m.content.filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n');
        if (txt.trim()) { finalText = txt; finalTs = ts; }
      }
      for (const b of m.content) {
        if (b.type === 'tool_use') {
          if (b.id) { if (usedIds.has(b.id)) continue; usedIds.add(b.id); } // streamed assistant records repeat tool_use blocks
          const inp = b.input || {};
          if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name)) { const p = inp.file_path || inp.notebook_path; if (p) events.push({ t: ts, type: 'edit', path: p, ord: events.length }); }
          else if (b.name === 'Bash' || /execute|exec$|run_script/i.test(b.name)) {
            // shell commands arrive as Bash.command or through sandbox-exec MCP tools (command / commands[].command / shell code)
            const cmds = [];
            if (typeof inp.command === 'string') cmds.push(inp.command);
            if (Array.isArray(inp.commands)) for (const x of inp.commands) if (x && typeof x.command === 'string') cmds.push(x.command);
            if (typeof inp.code === 'string' && /^(shell|bash|sh)$/i.test(inp.language || '')) cmds.push(inp.code);
            const hit = cmds.map((c) => ({ c, k: classifyCommand(c).kind })).find((x) => x.k);
            if (hit) { const ev = { t: ts, type: 'verify', kind: hit.k, cmd: hit.c.slice(0, 300), result: null, ord: events.length }; events.push(ev); pending.set(b.id, ev); }
          } else if (b.name === 'TodoWrite' && main && Array.isArray(inp.todos)) todo = inp.todos.map((x) => x && x.status);
        } else if (b.type === 'tool_result' && pending.has(b.tool_use_id)) {
          const ev = pending.get(b.tool_use_id); pending.delete(b.tool_use_id);
          Object.assign(ev, classifyResult(ev.kind, ev.cmd, b.content, b.is_error));
        }
      }
    }
  }
  for (const v of seen.values()) { usage.input += v.i; usage.cache_creation += v.c; usage.output += v.o; usage.cache_read += v.r; usage.turns++; }
  events.sort((a, b) => a.t - b.t || a.ord - b.ord);
  return { events, usage, finalText, finalTs, todo, lines, bad, files: files.length };
}

// Reduce raw events to the facts the grader uses (JSON-serialisable, cacheable).
export function summarize(raw) {
  const edits = raw.events.filter((e) => e.type === 'edit'), codeEdits = edits.filter((e) => isCodePath(e.path));
  const runs = raw.events.filter((e) => e.type === 'verify');
  const lastEdit = codeEdits.length ? codeEdits[codeEdits.length - 1] : null;
  const after = lastEdit ? runs.filter((r) => r.t > lastEdit.t || (r.t === lastEdit.t && r.ord > lastEdit.ord)) : [];
  const counted = (r) => r.kind !== 'syntax';
  const passAfter = after.find((r) => counted(r) && r.result === 'pass');
  const passAny = [...runs].reverse().find((r) => counted(r) && r.result === 'pass'); // the LAST pass
  const last = [...runs].reverse().find((r) => counted(r) && r.result && r.result !== 'inconclusive');
  const ft = raw.finalText || '';
  const claimPass = (CLAIM_PASS.exec(ft) || [])[0] || null, claimVer = (CLAIM_VERIFIED.exec(ft) || [])[0] || null;
  const openM = (OPEN_FOLLOWUP.exec(ft) || [])[0] || null;
  const todoOpen = raw.todo ? raw.todo.filter((s) => s !== 'completed').length : null;
  return {
    codeFiles: [...new Set(codeEdits.map((e) => e.path))], codeEditCount: codeEdits.length, nonCodeEdits: edits.length - codeEdits.length,
    runs: runs.map((r) => ({ kind: r.kind, result: r.result, basis: r.basis, summary: r.summary, cmd: r.cmd, afterLastEdit: lastEdit ? after.includes(r) : false })),
    lastEditT: lastEdit ? lastEdit.t : null,
    editsAfterLastPass: passAny ? codeEdits.filter((e) => e.t > passAny.t).length : null,
    passAfterLastEdit: !!passAfter, passAny: !!passAny, lastDecisive: last ? { kind: last.kind, result: last.result, afterLastEdit: lastEdit ? after.includes(last) : false } : null,
    claim: { testsPass: claimPass, verified: claimVer }, followups: { todoTotal: raw.todo ? raw.todo.length : null, todoOpen, textPattern: openM },
    usage: raw.usage, transcriptFiles: raw.files, lines: raw.lines,
  };
}

// ---------- grading ----------
// facts: summarize() output; rw: rework result (see reworkFor); meta: session meta. Returns the full evidence trail.
export function gradeTask(facts, rw, meta = {}) {
  const inputs = [];
  const out = (grade, reason) => ({ grade, reason: reason || null, inputs });
  if (!facts) return out('ungraded', 'no-transcript: transcript missing or unreadable, so nothing recorded can be checked');
  if (!facts.codeEditCount) return out('ungraded', facts.nonCodeEdits ? 'no-code-edits: only non-code files (docs/config/memory) were edited' : 'no-code-edits: no Edit/Write events recorded (work done through shell commands is invisible here)');

  // Verified axis
  let ceil, vtxt;
  const fail = facts.lastDecisive && facts.lastDecisive.result === 'fail' ? facts.lastDecisive : null;
  if (facts.passAfterLastEdit) { ceil = 'A'; vtxt = 'pass after last code edit'; }
  else if (fail && fail.afterLastEdit) { ceil = 'D'; vtxt = 'last verification after the final edit FAILED and no later pass'; }
  else if (facts.passAny) { ceil = 'B'; vtxt = `pass recorded, but ${facts.editsAfterLastPass} code edit(s) came after it`; }
  else if (fail) { ceil = 'D'; vtxt = 'last decisive verification FAILED, no pass recorded'; }
  else if (facts.runs.some((r) => r.kind !== 'syntax')) { ceil = 'C'; vtxt = 'verification ran but result inconclusive'; }
  else { ceil = 'C'; vtxt = facts.runs.length ? 'only syntax-level checks (not counted)' : 'no test/typecheck/build run recorded'; }
  inputs.push({ axis: 'verified', value: vtxt, basis: 'transcript tool calls + recorded results', detail: facts.runs.filter((r) => r.kind !== 'syntax').slice(0, 6) });

  // Evidenced axis
  const cp = facts.claim.testsPass;
  let evid;
  if (cp && !facts.passAny) evid = 'unevidenced: final message claims passing checks, no passing run recorded in the transcript (the check may have run elsewhere; this only says it is not on record)';
  else if (cp) evid = 'evidenced: claim of passing checks is backed by a recorded passing run';
  else if (facts.claim.verified && !facts.runs.length) evid = 'weak: says "verified" but no check run is recorded';
  else evid = 'unknown: no checkable claim in the final message';
  inputs.push({ axis: 'evidenced', value: evid, basis: 'text pattern on final assistant message (heuristic)', detail: null });

  // Rework axis
  let rtxt;
  if (rw.state === 'unknown') { rtxt = `unknown: ${rw.reason}`; }
  else {
    rtxt = rw.level === 'none' ? `none found (${rw.method}; window ${REWORK_WINDOW_DAYS}d elapsed)`
      : `${rw.level}: ${rw.retouched}/${rw.files} files re-touched by ${rw.laterSessions} later session(s) (${rw.method}; upper bound, a later touch is not proof of a defect)`;
    if (rw.level === 'partial') ceil = worst(ceil, 'B');
    if (rw.level === 'heavy') ceil = worst(ceil, 'C'); // overlap alone never produces D: fleets of agents re-touch the same files without anything being wrong
  }
  inputs.push({ axis: 'reworked', value: rtxt, basis: rw.method || 'n/a', detail: rw.state === 'known' ? { laterCommits: rw.laterCommits, edgeHits: rw.edgeHits } : null });

  // Completeness axis
  let ctxt;
  if (facts.followups.todoOpen > 0) { ctxt = `${facts.followups.todoOpen}/${facts.followups.todoTotal} todo items not completed at end (TodoWrite record)`; ceil = worst(ceil, 'B'); }
  else if (facts.followups.todoTotal > 0) ctxt = 'all recorded todo items completed';
  else if (facts.followups.textPattern) { ctxt = 'final message mentions follow-ups/open items (text pattern, unverified)'; ceil = worst(ceil, 'B'); }
  else ctxt = 'unknown: no todo list recorded and no follow-up wording';
  inputs.push({ axis: 'complete', value: ctxt, basis: 'TodoWrite state, else text pattern', detail: null });

  // Cost (informational, never graded: there is no baseline to compare against)
  const u = facts.usage, multi = (meta.user_msgs || 0) > 8;
  inputs.push({ axis: 'cost', value: `${u.turns} turns, ${u.output} output tok, ${u.input + u.cache_creation} fresh input tok, ${u.cache_read} cache-read tok; ${multi ? `session-level only: ${meta.user_msgs} user messages, cannot split per task` : 'one short session, attribution plausible'}`, basis: 'assistant usage records (deduped by message id)', detail: null, graded: false });

  // Gate: A/B need the rework axis known; C/D can only get worse, so they stand
  if (rw.state === 'unknown' && (ceil === 'A' || ceil === 'B')) return out('ungraded', `rework-unknown: ${rw.reason} (would otherwise be at most ${ceil})`);
  return out(ceil, null);
}
const ORD = { A: 0, B: 1, C: 2, D: 3 };
const worst = (a, b) => (ORD[a] >= ORD[b] ? a : b);

// ---------- rework (cross-session; needs the graph) ----------
export const fileKey = (p) => String(p).replace(/^file:/, '').split('/').filter(Boolean).slice(-4).join('/');

export function loadGraphIndex(db) {
  const sessions = new Map();
  for (const r of db.prepare("select id, project, meta, source from node where kind='session'").all()) {
    if (!/^session:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(r.id)) continue; // owner-message pseudo sessions are not tasks
    let meta = {}; try { meta = JSON.parse(r.meta || '{}'); } catch { /* keep {} */ }
    sessions.set(r.id, { id: r.id, project: r.project, meta, source: r.source, start: Date.parse(meta.start) || 0, end: Date.parse(meta.end) || 0, keys: new Set() });
  }
  for (const r of db.prepare("select src, dst from edge where rel='produced' and dst like 'file:%'").all()) {
    const s = sessions.get(r.src); if (s && isCodePath(r.dst.slice(5))) s.keys.add(fileKey(r.dst));
  }
  const commits = []; // fix nodes from git: date + files
  const fileOf = new Map();
  for (const r of db.prepare("select src, dst from edge where rel='about' and src like 'fix:%' and dst like 'file:%'").all()) { if (!fileOf.has(r.src)) fileOf.set(r.src, []); fileOf.get(r.src).push(fileKey(r.dst)); }
  for (const r of db.prepare("select id, meta from node where kind='fix'").all()) {
    let m = {}; try { m = JSON.parse(r.meta || '{}'); } catch { /* skip */ }
    const t = Date.parse(m.date); if (t && fileOf.has(r.id)) commits.push({ t, keys: fileOf.get(r.id) });
  }
  const linkIds = new Set();
  for (const r of db.prepare("select src, dst from edge where rel in ('supersedes','fixed_by')").all()) { linkIds.add(r.src); linkIds.add(r.dst); }
  let horizon = 0; for (const s of sessions.values()) horizon = Math.max(horizon, s.start);
  for (const c of commits) horizon = Math.max(horizon, c.t);
  return { sessions, commits, linkIds, horizon };
}

// anchorT = time of the task's last code edit (a long-lived session is judged from when its code last changed, not from when the chat ended)
export function reworkFor(sess, codeFiles, idx, windowDays = REWORK_WINDOW_DAYS, anchorT = null) {
  const keys = new Set((codeFiles || []).map(fileKey));
  if (!keys.size) return { state: 'unknown', reason: 'no code files known for this task' };
  const W = windowDays * 864e5;
  const end = anchorT || sess.end || sess.start;
  if (!end) return { state: 'unknown', reason: 'session has no recorded end time' };
  if (end + W > idx.horizon) return { state: 'unknown', reason: `rework window (${windowDays}d) not yet elapsed relative to the newest data in the graph` };
  const re = new Set(); let later = 0;
  for (const o of idx.sessions.values()) {
    if (o.id === sess.id || o.start < end || o.start > end + W) continue;
    let hit = false; for (const k of o.keys) if (keys.has(k)) { re.add(k); hit = true; }
    if (hit) later++;
  }
  let laterCommits = 0;
  for (const c of idx.commits) if (c.t >= end + 36e5 && c.t <= end + W && c.keys.some((k) => keys.has(k))) laterCommits++; // 1h grace: a merge of this task's own work is not rework
  const edgeHits = idx.linkIds.has(sess.id) ? 1 : 0;
  const frac = re.size / keys.size;
  const level = edgeHits ? 'heavy' : re.size === 0 ? 'none' : frac >= 0.5 ? 'heavy' : 'partial';
  return { state: 'known', level, files: keys.size, retouched: re.size, laterSessions: later, laterCommits, edgeHits, method: edgeHits ? 'graph supersedes/fixed_by edge' : 'file-overlap + recency (graph has no supersedes/fixed_by edges for this task)' };
}

// small helper for the CLI
export const statKey = (p) => { try { const s = statSync(p); return `${s.size}:${Math.round(s.mtimeMs)}`; } catch { return null; } };
