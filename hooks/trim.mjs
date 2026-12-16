#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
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
// ctxgraph PostToolUse hook: cap oversize tool output + suppress identical re-reads.
// Contract: FAIL OPEN. Any error / timeout / missing DB => no output, original result untouched.
// Never trims: errors, stack traces, non-zero exits, stderr, images. Never silent: every trim states
// withheld bytes + exact retrieval command. CLI: node trim.mjs --get ID [--lines a-b|--grep RE|--head N|--tail N] | --list
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, unlinkSync, openSync, readSync, closeSync, fstatSync, utimesSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const HOME = process.env.CTXGRAPH_HOME || join(homedir(), '.claude', 'ctxgraph');
const SPILL = join(HOME, 'spill'), STATE = join(HOME, 'state');
const DB = process.env.CTXGRAPH_DB || join(homedir(), '.claude', 'ctxgraph', 'graph.db');
const num = (k, d) => { const v = +process.env[k]; return Number.isFinite(v) && v > 0 ? v : d; };
const CAP = num('CTXGRAPH_TRIM_BYTES', 25000), HEAD = num('CTXGRAPH_TRIM_HEAD', 6000), TAIL = num('CTXGRAPH_TRIM_TAIL', 3000);
const SPILL_DAYS = num('CTXGRAPH_SPILL_DAYS', 3), SPILL_MAX = num('CTXGRAPH_SPILL_MAX_MB', 500) * 1048576;
const REREAD_MIN = num('CTXGRAPH_REREAD_MIN_BYTES', 2000), REREAD_MAX_AGE_MS = num('CTXGRAPH_REREAD_MAX_MIN', 20) * 60000;
const WATCHDOG_MS = num('CTXGRAPH_TRIM_TIMEOUT_MS', 450);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const B = (s) => Buffer.byteLength(s);

// ---------- secret redaction for spill files: values -> [REDACTED:NAME] ----------
const SECRET_NAME = '[A-Za-z0-9_.-]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY|CREDENTIAL|AUTH|COOKIE|SESSION[_-]?ID|DSN)[A-Za-z0-9_.-]*';
export function redactSpill(s) {
  let n = 0; const hit = (r) => { n++; return r; };
  let o = s.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, () => hit('[REDACTED:PRIVATE_KEY]'));
  o = o.replace(new RegExp(`(\\b${SECRET_NAME})(\\s*[:=]\\s*)(["']?)([^\\s"',;]{4,})\\3`, 'gi'), (m, k, sep, q) => hit(`${k}${sep}${q}[REDACTED:${k.toUpperCase()}]${q}`));
  o = o.replace(/\b(Authorization["']?\s*[:=]\s*["']?)(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, (m, p) => hit(`${p}[REDACTED:AUTHORIZATION]`));
  o = o.replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]{16,}/g, () => hit('Bearer [REDACTED:TOKEN]'));
  o = o.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\b(?:ghp|gho|ghu|ghs|github_pat|xox[abp]|AKIA|ASIA|AIza)[A-Za-z0-9_-]{12,}/g, () => hit('[REDACTED:TOKEN]'));
  return { text: o, redacted: n };
}

// ---------- response shape handling ----------
const blocksText = (a) => a.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
const hasImage = (v) => Array.isArray(v) && v.some(b => b && (b.type === 'image' || b.type === 'document'));
export function shape(r) {
  if (typeof r === 'string') return { kind: 'str', text: r, rebuild: (t) => t };
  if (Array.isArray(r)) return hasImage(r) ? null : { kind: 'arr', text: blocksText(r), rebuild: (t) => [{ type: 'text', text: t }] };
  if (!r || typeof r !== 'object') return null;
  if (r.type === 'image' || r.isImage || hasImage(r.content) || r.file?.type === 'image' || r.image) return null;
  if (typeof r.stdout === 'string') return { kind: 'bash', text: r.stdout, stderr: r.stderr, rebuild: (t) => ({ ...r, stdout: t }) };
  if (r.file && typeof r.file.content === 'string') return { kind: 'read', text: r.file.content, rebuild: (t) => ({ ...r, file: { ...r.file, content: t } }) };
  if (Array.isArray(r.content)) return { kind: 'carr', text: blocksText(r.content), rebuild: (t) => ({ ...r, content: [{ type: 'text', text: t }] }) };
  if (typeof r.content === 'string') return { kind: 'cstr', text: r.content, rebuild: (t) => ({ ...r, content: t }) };
  if (typeof r.output === 'string') return { kind: 'out', text: r.output, rebuild: (t) => ({ ...r, output: t }) };
  return null;
}
const nonzero = (v) => v !== undefined && v !== null && v !== 0 && v !== '0' && v !== false;
export function isError(r, text) {
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    if (r.is_error || r.isError || r.interrupted || r.timedOut) return true;
    for (const k of ['exitCode', 'exit_code', 'returnCode', 'return_code', 'code', 'status']) if (typeof r[k] === 'number' && r[k] !== 0) return true;
  }
  if (/^\s*(Exit code [1-9]|Error:|error:|<tool_use_error>)/.test(text)) return true;
  // stack traces / crashes anywhere in the output: never trim
  return /Traceback \(most recent call last\)|\n\s+at [^\n]+\([^\n]*:\d+:\d+\)|\n\s+at [^\n(]+:\d+:\d+\n|^panic: |goroutine \d+ \[|Exception in thread|Segmentation fault|UnhandledPromiseRejection|Caused by: |FATAL ERROR:/m.test(text);
}

// ---------- helpers ----------
const snapLeft = (s, n) => { let c = s.slice(0, n); const i = c.lastIndexOf('\n'); return i > n * 0.5 ? c.slice(0, i + 1) : c; };
const snapRight = (s, n) => { let c = s.slice(-n); const i = c.indexOf('\n'); return i >= 0 && i < n * 0.5 ? c.slice(i + 1) : c; };
const fmt = (n) => n.toLocaleString('en-US');
function sweep() {
  try {
    mkdirSync(SPILL, { recursive: true });
    const mark = join(SPILL, '.sweep');
    if (existsSync(mark) && Date.now() - statSync(mark).mtimeMs < 3600e3) return;
    writeFileSync(mark, String(Date.now()));
    const now = Date.now(); let files = readdirSync(SPILL).filter(f => !f.startsWith('.')).map(f => { const p = join(SPILL, f), s = statSync(p); return { p, m: s.mtimeMs, z: s.size }; }).sort((a, b) => a.m - b.m);
    let total = files.reduce((t, f) => t + f.z, 0);
    for (const f of files) if (now - f.m > SPILL_DAYS * 864e5 || total > SPILL_MAX) { try { unlinkSync(f.p); total -= f.z; } catch {} }
    if (existsSync(STATE)) for (const f of readdirSync(STATE)) { const p = join(STATE, f); if (now - statSync(p).mtimeMs > SPILL_DAYS * 864e5) try { unlinkSync(p); } catch {} }
  } catch {}
}
function summaryLine(tool, input, text) {
  const first = (text.split('\n').find(l => l.trim()) || '').trim().slice(0, 100);
  const what = tool === 'Bash' ? String(input?.command || '').replace(/\s+/g, ' ').slice(0, 100) : tool === 'Read' ? String(input?.file_path || '') : tool === 'Grep' ? `pattern=${input?.pattern || ''}` : '';
  return redactSpill(`${tool}${what ? ' `' + what + '`' : ''}: ${text.split('\n').length} lines; starts "${first}"`).text;
}
function errorLines(mid) {
  const out = []; for (const l of mid.split('\n')) { if (/\b(error|fail(ed|ure)?|fatal|exception|panic|denied|not found|refused|timed out)\b/i.test(l)) { out.push(l.slice(0, 200)); if (out.length >= 30) break; } } return out;
}
// tail-scan the transcript: has the context been compacted since `sinceMs`? (then an earlier read may be gone)
function compactedSince(tp, sinceMs) {
  try {
    const fd = openSync(tp, 'r'); const sz = fstatSync(fd).size, n = Math.min(sz, 3 * 1048576); const buf = Buffer.alloc(n); readSync(fd, buf, 0, n, sz - n); closeSync(fd);
    const s = buf.toString('utf8'); let i = -1;
    while ((i = s.indexOf('compact_boundary', i + 1)) >= 0) { const ts = /"timestamp":"([^"]+)"/.exec(s.slice(Math.max(0, i - 600), i + 600)); if (!ts || Date.parse(ts[1]) >= sinceMs - 1000) return true; }
    if (s.includes('isCompactSummary')) return true;
    return false;
  } catch { return true; } // unknown => assume compacted => do not suppress
}

// ---------- main hook ----------
async function hook() {
  let raw = ''; for await (const c of process.stdin) raw += c;
  const ev = JSON.parse(raw);
  const tool = ev.tool_name || '', input = ev.tool_input || {}, resp = ev.tool_response;
  if (!existsSync(DB)) return null;                         // missing DB => fail open
  const sh = shape(resp); if (!sh) return null;
  const text = sh.text; if (typeof text !== 'string') return null;
  if (isError(resp, text)) return null;                     // errors always pass untouched
  // deliberate retrieval of spilled output is never re-trimmed
  if (tool === 'Bash' && (String(input.command || '').includes(SPILL) || String(input.command || '').includes('trim.mjs --get'))) return null;
  if (tool === 'Read' && String(input.file_path || '').startsWith(SPILL)) return null;

  const sid = String(ev.session_id || 'nosession').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  // ---- re-read suppression (Read only; keyed on content hash, never on path alone) ----
  if (tool === 'Read' && input.file_path && B(text) >= REREAD_MIN) {
    mkdirSync(STATE, { recursive: true });
    const sp = join(STATE, sid + '.json'); let st = {}; try { st = JSON.parse(readFileSync(sp, 'utf8')); } catch {}
    const key = `${input.file_path}|${input.offset ?? ''}|${input.limit ?? ''}`, h = sha(text), now = Date.now(), prev = st[key];
    st[key] = prev && prev.h === h ? prev : { h, t: now, bytes: B(text) };   // keep first-read time while content is unchanged
    try { writeFileSync(sp, JSON.stringify(st)); } catch {}
    if (prev && prev.h === h && now - prev.t < REREAD_MAX_AGE_MS && ev.transcript_path && !compactedSince(ev.transcript_path, prev.t)) {
      const when = new Date(prev.t).toISOString().slice(11, 19) + 'Z';
      return sh.rebuild(`[ctxgraph] ${input.file_path} is UNCHANGED since you read it at ${when} in this session (sha256 ${h.slice(0, 12)}, ${fmt(prev.bytes)} bytes, same offset/limit). `
        + `Its full content is in your earlier Read result above; ${fmt(B(text))} bytes not re-sent. If you need it again: Bash \`cat ${JSON.stringify(input.file_path)}\` or Read a different offset/limit. A modified file is always returned in full.`);
    }
  }
  // ---- oversize cap ----
  if (B(text) <= CAP) return null;
  if (sh.kind === 'bash' && sh.stderr && /\S/.test(sh.stderr)) { /* stderr stays untouched by rebuild(); only stdout is capped */ }
  const { text: safe, redacted } = redactSpill(text);
  const id = sha(text).slice(0, 12);
  mkdirSync(SPILL, { recursive: true });
  const path = join(SPILL, `${sid.slice(0, 8)}-${tool.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}-${id}.txt`);
  writeFileSync(path, safe, { mode: 0o600 });
  if (!existsSync(path) || statSync(path).size !== B(safe)) return null;   // spill must be verifiable before we withhold anything
  const lines = text.split('\n').length, head = snapLeft(text, HEAD), tail = snapRight(text, TAIL);
  const withheld = Math.max(0, B(text) - B(head) - B(tail));
  const mid = text.slice(head.length, text.length - tail.length), errs = errorLines(mid);
  const sum = summaryLine(tool, input, text);
  // graph node (artifact pointing at the spill). Failure => fail open (original output).
  const g = await import('../lib/graph.mjs');
  g.addNode({ kind: 'artifact', slug: 'trim-' + id, project: basename(ev.cwd || '') || null, title: `trimmed output ${id}: ${sum}`.slice(0, 200), body: `spill: ${path}\nbytes: ${B(text)}\n${sum}`, source: 'trim-hook', meta: { path, bytes: B(text), sha256: sha(text), tool, session: sid, redacted } });
  const get = `node ${SELF} --get ${id}`;
  const note = `\n\n[ctxgraph-trim] OUTPUT CAPPED. ${fmt(B(text))} bytes / ${fmt(lines)} lines total; shown: first ${fmt(B(head))} + last ${fmt(B(tail))} bytes; ${fmt(withheld)} bytes (~${fmt(Math.ceil(withheld / 4))} tokens) WITHHELD from the middle.\n`
    + `Summary: ${sum}\nFull output saved: ${path}${redacted ? ` (${redacted} secret value(s) redacted to [REDACTED:NAME])` : ''}  [node artifact:trim-${id}]\n`
    + `Retrieve: ${get} [--lines 120-200 | --grep REGEX | --head N | --tail N]   or   sed -n '120,200p' ${path}   or   Read ${path} offset/limit.\n`;
  const errBlock = errs.length ? `[ctxgraph-trim] error-like lines preserved from the withheld middle (${errs.length}):\n${errs.join('\n')}\n` : '';
  const marker = `\n[ctxgraph-trim] ... ${fmt(withheld)} bytes withheld here ...\n`;
  return sh.rebuild(head + marker + (errBlock ? errBlock + '[ctxgraph-trim] ... end of preserved lines ...\n' : '') + tail + note);
}

// ---------- retrieval CLI ----------
function cli(a) {
  const val = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  if (a.includes('--list')) { for (const f of readdirSync(SPILL).filter(f => f.endsWith('.txt'))) console.log(`${f}\t${statSync(join(SPILL, f)).size}`); return; }
  const id = val('--get'); const f = readdirSync(SPILL).find(x => x.includes(String(id)) && x.endsWith('.txt'));
  if (!id || !f) { console.error(`ctxgraph-trim: no spill for '${id}' (expired after ${SPILL_DAYS}d or never existed). Re-run the original command.`); process.exit(2); }
  const lines = readFileSync(join(SPILL, f), 'utf8').split('\n');
  const l = val('--lines'), g = val('--grep'), h = val('--head'), t = val('--tail');
  let out = lines;
  if (l) { const [x, y] = l.split('-').map(Number); out = lines.slice(Math.max(0, x - 1), y || x); }
  else if (g) { const re = new RegExp(g, 'i'); out = lines.map((s, i) => [s, i + 1]).filter(([s]) => re.test(s)).map(([s, i]) => `${i}:${s}`); }
  else if (h) out = lines.slice(0, +h); else if (t) out = lines.slice(-t);
  process.stdout.write(out.join('\n') + '\n');
}

if (process.argv[1] === SELF) {
  const a = process.argv.slice(2);
  if (a.includes('--get') || a.includes('--list')) { try { cli(a); } catch (e) { console.error('ctxgraph-trim: ' + e.message); process.exit(1); } }
  else {
    const wd = setTimeout(() => process.exit(0), WATCHDOG_MS);          // fail open on timeout
    process.on('uncaughtException', () => process.exit(0)); process.on('unhandledRejection', () => process.exit(0));
    try {
      const out = await hook();
      if (out !== null && out !== undefined) { try { sweep(); } catch {} writeFileSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: out } })); }
    } catch { /* fail open: print nothing */ }
    clearTimeout(wd); process.exit(0);
  }
}
