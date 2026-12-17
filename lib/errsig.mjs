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
// Error classification + signature extraction. Pure, no I/O, no deps.
//
// THE RULE (testable: test/errsig.test.mjs). A tool result is stored as an `error` node only if BOTH hold:
//   1. it is not harness/tool-protocol noise (permission prompts, tool_use_error, path-does-not-exist, mode denials,
//      MCP transport timeouts, JSON tool-envelope errors, interrupted requests), and
//   2. a distinctive signature can be extracted: an error class (exception name, TS/Rust code, errno, test-runner
//      failure, command-not-found, npm code ...) plus a normalised message, and a file(:line) where one is present.
// Everything else gets a NAMED class and is counted in the ingest_noise table - it is never silently dropped and never
// becomes an `error` node, because a node that anyone can match with "permission" or "No such file" teaches
// ctx_error nothing and buries the real failures in recall.

export const NOISE_CLASSES = ['harness_permission', 'tool_protocol', 'harness_infra', 'probe_miss', 'nosig'];

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const strip = (s) => String(s ?? '').replace(ANSI, '').replace(/\r/g, '');

// ---- harness / tool-protocol noise: explicit, ordered, each with a class ----
const NOISE_RULES = [
  ['harness_permission', /requires? (?:explicit )?approval|require approval|^Blocked:|Commands that change directories|was blocked\. For security|can't be checked before it runs|cannot be checked before it runs|numeric-range glob|The user doesn't want|doesn'?t want to proceed|tool use was rejected|was rejected|Permission to use \S+ has been denied|don'?t ask mode|STOP what you are doing/i],
  ['tool_protocol', /<tool_use_error>|^Path does not exist:|^File does not exist\.|^File has not been read yet|String to replace not found|InputValidationError|^Unknown skill:|Found \d+ matches of the string to replace|^\{"error":\{"code":"[A-Z_]+"/],
  ['harness_infra', /Request interrupted|sent no response or progress|auto mode classifier|classifier gave no verdict|hook (?:blocking )?error|^\[ctxgraph-trim\]/i],
];
export function noiseClass(body) {
  const t = strip(body).replace(/^Exit code \d+\s+/, '').trim();
  for (const [cls, re] of NOISE_RULES) if (re.test(t) || re.test(String(body))) return cls;
  return null;
}

// ---- normalisation: what makes two occurrences "the same error" ----
const base = (p) => /^<.*>$/.test(String(p)) ? '' : String(p).replace(/[)\],;:'"]+$/, '').split('/').filter(Boolean).pop() || p;
export function normMsg(m, { max = 160 } = {}) {
  return String(m ?? '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\b[0-9a-f]{7,40}\b/gi, (x) => (/\d/.test(x) && /[a-f]/i.test(x) ? '<hex>' : x))
    .replace(/(?:file:\/\/)?[\w.@~+-]*(?:\/[^\s'"`:,;()<>[\]{}]+)+/g, (p) => '<p>/' + base(p)) // keep the basename: it is the discriminator
    .replace(/\btmp[A-Za-z0-9_]{6,}\b/g, 'tmp<r>')
    .replace(/\b\d+(?:\.\d+)*(?:ms|s|m|kb|mb|gb|%)?\b/gi, '#')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}
/** same normalisation, no length cap: used to look for an error's message inside a longer fix/commit text */
export const normText = (t) => normMsg(t, { max: Infinity }).toLowerCase();
const clean = (s) => strip(s).replace(/^Exit code (\d+)\s*/, '');
export const exitCodeOf = (body) => { const m = /^Exit code (\d+)/.exec(String(body)); return m ? +m[1] : null; };

// ---- extractors, strongest first. Each returns {errClass, msg, file?, line?, extractor} or null ----
const PYTB = /Traceback \(most recent call last\):/;
const EXC = /^(?:\w+\.)*((?:[A-Z][A-Za-z0-9]*)?(?:Error|Exception|Exit|Interrupt|Warning)|KeyboardInterrupt|StopIteration|AssertionError)(?:\s*\[\w+\])?:\s*(.*)$/;
function pyTraceback(t) {
  if (!PYTB.test(t)) return null;
  const lines = t.slice(t.lastIndexOf('Traceback (most recent call last):')).split('\n');
  let last = null, file, line;
  for (const l of lines) {
    const f = /^\s*File "([^"]+)", line (\d+)/.exec(l); if (f && !/site-packages|<frozen|<string>|<stdin>/.test(f[1])) { file = base(f[1]); line = +f[2]; } else if (f && !file) { file = base(f[1]); line = +f[2]; }
    const m = EXC.exec(l.trim()) || (/^\S/.test(l) && !/^(?:Traceback|File|During handling|The above)/.test(l) ? /^(?:\w+\.)*([A-Za-z_]\w*):\s+(.*)$/.exec(l) : null); if (m) last = { errClass: m[1], msg: m[2] };
  }
  return last ? { ...last, file, line, extractor: 'python-traceback' } : null;
}
function nodeError(t) {
  const m = /^(?:#{1,3} Error\s+)?(?:Uncaught\s+)?(?:\w+\.)*((?:[A-Z][A-Za-z0-9]*)?(?:Error|Exception))(?:\s*\[(\w+)\])?:\s*(.+)$/m.exec(t); if (!m) return null;
  const hdr = /^(?:file:\/\/)?([^\s:]+\.(?:m?js|cjs|ts|tsx|jsx)):(\d+)\s*$/m.exec(t.slice(0, m.index + 1)) || /\(((?:file:\/\/)?[^\s():]+\.(?:m?js|cjs|ts|tsx|jsx)):(\d+):\d+\)/.exec(t.slice(m.index)) || /\bat (?:file:\/\/)?(\/[^\s():]+\.(?:m?js|cjs|ts|tsx|jsx)):(\d+):\d+/.exec(t.slice(m.index));
  return { errClass: m[2] || m[1], msg: m[3], file: hdr ? base(hdr[1]) : undefined, line: hdr ? +hdr[2] : undefined, extractor: 'js-error' };
}
function tsc(t) {
  const m = /([\w./@-]+\.(?:tsx?|jsx?|mts|cts))[(:](\d+)[,:]\d+\)?\s*[:-]\s*error (TS\d+):\s*(.+)/.exec(t); if (!m) return null;
  return { errClass: m[3], msg: m[4], file: base(m[1]), line: +m[2], extractor: 'tsc' };
}
function rustc(t) {
  const m = /^error(?:\[(E\d{4})\])?:\s*(.+)$/m.exec(t); if (!m || !/-->\s/.test(t)) return null;
  const loc = /-->\s+([^\s:]+):(\d+)/.exec(t);
  return { errClass: m[1] || 'rustc', msg: m[2], file: loc && base(loc[1]), line: loc && +loc[2], extractor: 'rustc' };
}
function ccStyle(t) { // gcc/clang/eslint-unix/go: file:line[:col]: error: msg
  const m = /^([\w./@+-]+\.[A-Za-z]{1,5}):(\d+)(?::\d+)?:\s*(?:fatal )?error:\s*(.+)$/m.exec(t); if (!m) return null;
  return { errClass: 'compile_error', msg: m[3], file: base(m[1]), line: +m[2], extractor: 'cc-style' };
}
function pytest(t) {
  let m = /^FAILED ([\w./-]+?)::(\S+)(?:\s+-\s+(.*))?$/m.exec(t);
  if (m) { const e = EXC.exec((m[3] || '').trim()); return { errClass: e ? e[1] : 'pytest_failure', msg: e ? e[2] : (m[3] || m[2]), file: base(m[1]), test: m[2], extractor: 'pytest' }; }
  m = /^E\s+((?:\w+\.)*[A-Z]\w*(?:Error|Exception)):\s*(.*)$/m.exec(t); if (m) return { errClass: m[1], msg: m[2], extractor: 'pytest-E' };
  return null;
}
function nodeTest(t) {
  let m = /^\s*(?:not ok \d+ - |✖ |× )(.+?)(?: \(\d[\d.]*ms\))?$/m.exec(t);
  if (m && /(?:^|\n)\s*(?:# fail [1-9]|ℹ fail [1-9]|failureType|AssertionError|\d+ failed|Tests?:\s+\d+ failed)/.test(t)) {
    const a = /(AssertionError(?: \[\w+\])?):?\s*(.*)$/m.exec(t); const f = /([\w./-]+\.(?:m?js|ts|tsx|py)):(\d+)/.exec(t);
    return { errClass: 'test_failure', msg: m[1] + (a ? ' | ' + a[1] + ' ' + a[2] : ''), file: f && base(f[1]), line: f && +f[2], extractor: 'node-test' };
  }
  m = /^\s*●\s+(.+? › .+)$/m.exec(t) || /^FAIL\s+(\S+)/m.exec(t); // jest
  if (m) return { errClass: 'test_failure', msg: m[1], extractor: 'jest' };
  return null;
}
function npmErr(t) {
  const c = /npm (?:ERR!|error) code (\w+)/.exec(t); if (!c) return null;
  const s = /npm (?:ERR!|error) (?!code|path|errno|syscall|command|a complete|A complete|\s)(.+)/.exec(t);
  return { errClass: 'npm_' + c[1], msg: s ? s[1] : c[1], extractor: 'npm' };
}
function cmdNotFound(t) {
  const m = /command not found:\s*(\S+)/.exec(t) || /(?:^|[:\s])(\S+): command not found/.exec(t); if (!m) return null;
  return { errClass: 'command_not_found', msg: m[1].replace(/^.*\//, ''), extractor: 'shell' };
}
function errno(t) {
  const m = /\b(E(?:ACCES|ADDRINUSE|ADDRNOTAVAIL|AGAIN|CONNREFUSED|CONNRESET|EXIST|MFILE|NOENT|NOTDIR|NOTEMPTY|PERM|PIPE|ROFS|TIMEDOUT|NOTFOUND|AI_AGAIN|ISDIR|NOSPC)):\s*([^\n]{0,140})/.exec(t); if (!m) return null;
  return { errClass: m[1], msg: m[2], extractor: 'errno' };
}
function pythonErrno(t) {
  const m = /\[Errno (\d+)\]\s*([^:\n]+?)(?::\s*'?([^'\n]*)'?)?\s*$/m.exec(t); if (!m) return null;
  return { errClass: 'Errno' + m[1], msg: `${m[2]} ${m[3] || ''}`, extractor: 'py-errno' };
}
function sqlErr(t) {
  const m = /^(?:psql: )?(ERROR|FATAL):  (.{8,})$/m.exec(t) || /\b(sqlite3?\.\w*Error|OperationalError|IntegrityError):\s*(.+)$/m.exec(t); if (!m) return null;
  return { errClass: 'sql_' + m[1], msg: m[2], extractor: 'sql' };
}
function netAndGh(t) {
  let m = /\bnet::(ERR_[A-Z_]+)/.exec(t); if (m) { const u = /(?:at|to) (https?:\/\/[^\s"]+)/.exec(t); return { errClass: 'net_' + m[1], msg: u ? u[1].replace(/^https?:\/\/([^/]+).*$/, '$1') : m[1], extractor: 'net' }; }
  m = /\bgh: (.+?) \(HTTP (\d{3})\)/.exec(t); if (m) return { errClass: 'gh_http_' + m[2], msg: m[1], extractor: 'gh' };
  m = /^(?:FAILED|FAIL|ERROR):\s+(.{12,})$/m.exec(t); if (m) return { errClass: 'gate_failed', msg: m[1], extractor: 'gate' };
  return null;
}
function curlErr(t) {
  const m = /^curl: \((\d+)\)\s*(.+)$/m.exec(t); return m ? { errClass: 'curl_' + m[1], msg: m[2], extractor: 'curl' } : null;
}
function goPanic(t) {
  const m = /^panic:\s*(.+)$/m.exec(t); if (!m) return null; const f = /\n\s+([\w./-]+\.go):(\d+)/.exec(t);
  return { errClass: 'go_panic', msg: m[1], file: f && base(f[1]), line: f && +f[2], extractor: 'go' };
}
function dockerGit(t) {
  const m = /^(fatal|error):\s+(.{10,})$/m.exec(t) || /^Error response from daemon:\s*(.+)$/m.exec(t); if (!m) return null;
  return m[2] ? { errClass: 'cli_' + m[1], msg: m[2], extractor: 'cli-fatal' } : { errClass: 'docker_daemon', msg: m[1], extractor: 'cli-fatal' };
}
const EXTRACTORS = [pyTraceback, tsc, rustc, goPanic, pytest, nodeTest, npmErr, nodeError, cmdNotFound, sqlErr, curlErr, netAndGh, errno, pythonErrno, ccStyle, dockerGit];

// A message of only stopwords/numbers is not distinctive (e.g. "Error: failed").
const WORDS_STOP = new Set('the and for with that this from are was not but you all any can use error failed failure exception unknown unexpected invalid'.split(' '));
const richMsg = (m) => (String(m).match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) || []).filter((w) => !WORDS_STOP.has(w.toLowerCase())).length >= 1;
// Classes that are distinctive by themselves even with an empty message.
const SELF_DISTINCT = /^(TS\d+|E\d{4}|Errno\d+|npm_E\w+|curl_\d+|E[A-Z]{3,}|command_not_found|net_ERR_\w+|gh_http_\d+)$/;

// Read-only inspection commands whose "No such file" is exploration, not failed work.
const PROBE = /^(?:Exit code \d+\s+)?(?:ls|cat|head|tail|grep|egrep|rg|sed|find|stat|wc|file|diff|readlink|realpath|du|test)\b[^\n]{0,200}?(?:No such file or directory|Not a directory|no matches found)|\(eval\):\d+: no such file or directory|\(eval\):\d+: no matches found|^Exit code \d+\s+(?:ls|cat|grep|head|tail|find|stat|wc|diff): /;

/**
 * classify(body, {command?}) -> {class, real, signature?}
 *   class: one of NOISE_CLASSES, or 'exception' | 'test_failure' | 'build_error' | 'cli_failure' | 'os_error'
 *   signature: {error_class, message, file?, line?, key, extractor}   (key = stable identity of the error)
 * Pass the FULL tool result: the decisive line of a traceback is at the END and a head-only cut loses it.
 */
export function classify(body, o = {}) {
  const raw = String(body ?? '');
  const n = noiseClass(raw); if (n) return { class: n, real: false };
  const t = clean(raw);
  let hit = null;
  for (const fn of EXTRACTORS) { try { hit = fn(t); } catch { hit = null; } if (hit) break; }
  if (hit) {
    const message = normMsg(hit.msg);
    if (hit.errClass === 'ENOENT' || hit.errClass === 'Errno2' || hit.errClass === 'ENOTDIR') { if (PROBE.test(raw) || (o.command && /^\s*(?:ls|cat|head|tail|grep|rg|sed|find|stat|wc|test|\[)\b/.test(o.command))) return { class: 'probe_miss', real: false }; }
    if (!SELF_DISTINCT.test(hit.errClass) && !richMsg(message)) return { class: 'nosig', real: false };
    if (!hit.file) { delete hit.file; delete hit.line; }
    const key = `${hit.errClass}|${message}|${hit.file || ''}`;
    const cls = /^TS\d+$|^E\d{4}$|compile_error|rustc|^npm_/.test(hit.errClass) ? 'build_error' : hit.errClass === 'test_failure' || /pytest|node-test|jest/.test(hit.extractor) ? 'test_failure' : /^E[A-Z]{3,}$|^Errno/.test(hit.errClass) ? 'os_error' : /^(command_not_found|curl_|cli_|docker_|sql_|net_|gh_http_|gate_failed)/.test(hit.errClass) ? 'cli_failure' : 'exception';
    return { class: cls, real: true, signature: { error_class: hit.errClass, message, ...(hit.file ? { file: hit.file } : {}), ...(hit.line ? { line: hit.line } : {}), ...(hit.test ? { test: hit.test } : {}), key, extractor: hit.extractor } };
  }
  if (PROBE.test(raw)) return { class: 'probe_miss', real: false };
  return { class: 'nosig', real: false };
}

/** strong failure markers that are worth a look even when the tool reported success (exit masked by `| tail`, `|| true`) */
export const MASKED_FAILURE = /Traceback \(most recent call last\)|npm (?:ERR!|error) code \w+|error TS\d+:|^FAILED \S+::|^\s*(?:not ok \d+ - |✖ )|# fail [1-9]|panic: |SyntaxError: |ModuleNotFoundError: |Cannot find module /m;
/** commands whose output merely DISPLAYS text (so an error-looking string in it is content, not a failure) */
export const DISPLAY_CMD = /^\s*(?:cat|head|tail|grep|egrep|rg|sed|awk|echo|printf|less|jq|git (?:log|show|diff|blame)|find|ls|wc|sort|nl|bat|curl -s)\b/;

/** stable node id + title/body for a real error signature */
export function errorNodeParts(sig) {
  const where = sig.file ? ` @ ${sig.file}${sig.line ? ':' + sig.line : ''}` : '';
  const title = `${sig.error_class}: ${sig.message}`.slice(0, 120);
  // body stays deterministic per key (no line numbers, no counts) so re-ingest is 'unchanged' and embeddings survive
  const body = `${sig.error_class}: ${sig.message}` + (sig.file ? `\nfile: ${sig.file}` : '') + (sig.test ? `\ntest: ${sig.test}` : '');
  return { title: title + (sig.file ? ` [${sig.file}]` : ''), body, where };
}
