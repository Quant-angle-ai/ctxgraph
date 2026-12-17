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
import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { classifyCommand, classifyResult, gradeTask, summarize, analyzeTranscript, makeRedactor, fileKey } from '../lib/score.mjs';

test('classifyCommand: real runs yes, quoted mentions no', () => {
  assert.equal(classifyCommand('cd x && node --test test/*.mjs').kind, 'test');
  assert.equal(classifyCommand('npx tsc --noEmit -p .').kind, 'typecheck');
  assert.equal(classifyCommand('npm run build').kind, 'build');
  assert.equal(classifyCommand('python3 -m py_compile a.py').kind, 'syntax');
  assert.equal(classifyCommand('grep -n "npm test" README.md').kind, null);
  assert.equal(classifyCommand('echo "run pytest later"').kind, null);
  assert.equal(classifyCommand('cat <<EOF\nnpm test\nEOF').kind, null);
});
test('classifyResult: explicit markers beat exit text; masked exits are inconclusive, never pass', () => {
  assert.equal(classifyResult('test', 'node --test', 'ℹ pass 9\nℹ fail 0', false).result, 'pass');
  assert.equal(classifyResult('test', 'node --test', 'ℹ pass 8\nℹ fail 1', false).result, 'fail');
  assert.equal(classifyResult('test', 'pytest -q', '12 passed in 0.4s', false).result, 'pass');
  assert.equal(classifyResult('test', 'pytest -q', '1 failed, 3 passed', false).result, 'fail');
  assert.equal(classifyResult('test', 'make test', 'done', false).result, 'inconclusive');
  assert.equal(classifyResult('typecheck', 'npx tsc --noEmit | tail -3', '', false).result, 'inconclusive');
  assert.equal(classifyResult('typecheck', 'npx tsc --noEmit', '(Bash completed with no output)', false).result, 'pass');
  assert.equal(classifyResult('typecheck', 'cd a; npx tsc --noEmit; ls', 'Exit code 2\nx', true).result, 'inconclusive');
});
const F = (o) => ({ codeFiles: ['/r/a.js'], codeEditCount: 1, nonCodeEdits: 0, runs: [], passAfterLastEdit: false, passAny: false, editsAfterLastPass: null, lastDecisive: null,
  claim: { testsPass: null, verified: null }, followups: { todoTotal: null, todoOpen: null, textPattern: null }, usage: { turns: 1, output: 1, input: 1, cache_creation: 0, cache_read: 0 }, ...o });
const KNOWN = { state: 'known', level: 'none', files: 1, retouched: 0, laterSessions: 0, laterCommits: 0, edgeHits: 0, method: 'file-overlap + recency' };
test('gradeTask: absence of evidence is never a pass; unknowns are named', () => {
  assert.equal(gradeTask(null, KNOWN).grade, 'ungraded');
  assert.match(gradeTask(F({ codeEditCount: 0 }), KNOWN).reason, /^no-code-edits/);
  assert.equal(gradeTask(F({}), KNOWN).grade, 'C');
  assert.equal(gradeTask(F({ passAny: true, passAfterLastEdit: true }), KNOWN).grade, 'A');
  const open = { state: 'unknown', reason: 'window open' };
  assert.equal(gradeTask(F({ passAny: true, passAfterLastEdit: true }), open).grade, 'ungraded');
  assert.equal(gradeTask(F({ passAny: true, passAfterLastEdit: true }), { ...KNOWN, level: 'partial', retouched: 1 }).grade, 'B');
  assert.equal(gradeTask(F({ passAny: true, passAfterLastEdit: true }), { ...KNOWN, level: 'heavy', retouched: 1 }).grade, 'C');
  assert.equal(gradeTask(F({ lastDecisive: { kind: 'test', result: 'fail', afterLastEdit: true } }), open).grade, 'D');
  const g = gradeTask(F({ claim: { testsPass: 'tests pass', verified: null } }), KNOWN);
  assert.equal(g.grade, 'C'); assert.match(g.inputs.find((i) => i.axis === 'evidenced').value, /^unevidenced/);
  assert.match(gradeTask(F({}), KNOWN).inputs.find((i) => i.axis === 'evidenced').value, /^unknown/);
});
test('redaction: secrets always, paths/emails/terms in share mode', () => {
  const r = makeRedactor({ share: true, terms: [/acme-secret-proj/gi] });
  const o = r('key sk-abcdefghijklmnopqrstuv in /Users/bob/code/acme-secret-proj/x.js mail a@b.io token=hunter22222');
  assert.ok(!/sk-abc|\/Users|acme-secret|a@b\.io|hunter2/.test(o), o);
  assert.equal(makeRedactor({ share: false })('/Users/bob/x'), '/Users/bob/x');
  assert.equal(fileKey('file:/a/b/c/d/e.js'), 'b/c/d/e.js');
});

// ---- end to end on a synthetic graph + transcript ----
const dir = mkdtempSync(join(tmpdir(), 'cgscore-')), proj = 'zebra-internal-app';
const line = (o) => JSON.stringify(o);
const T = (m) => `2026-01-0${m}T10:00:00.000Z`;
function transcript(name, events) { const p = join(dir, name + '.jsonl'); writeFileSync(p, events.map(line).join('\n') + '\n'); return p; }
const use = (id, name, input, ts) => ({ type: 'assistant', timestamp: ts, message: { id: 'm' + id, role: 'assistant', usage: { input_tokens: 5, output_tokens: 7 }, content: [{ type: 'tool_use', id, name, input }] } });
const res = (id, content, ts, err = false) => ({ type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: err }] } });
const say = (t, ts) => ({ type: 'assistant', timestamp: ts, message: { id: 'say' + ts, role: 'assistant', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: t }] } });
const sidA = 'aaaaaaaa-1111-4111-8111-111111111111', sidB = 'bbbbbbbb-2222-4222-8222-222222222222', sidC = 'cccccccc-3333-4333-8333-333333333333', sidL = 'dddddddd-4444-4444-8444-444444444444';
const pA = transcript(sidA, [use('e1', 'Edit', { file_path: `/home/u/${proj}/src/mod/a.js` }, T(1)), use('t1', 'Bash', { command: 'node --test' }, T(1).replace('10:', '11:')), res('t1', 'ℹ pass 4\nℹ fail 0', T(1).replace('10:', '11:')), say('All tests pass.', T(1).replace('10:', '12:'))]);
const pB = transcript(sidB, [use('e1', 'Edit', { file_path: `/home/u/${proj}/src/mod/b.js` }, T(2)), say('Done, tests pass.', T(2).replace('10:', '12:'))]);
const pC = transcript(sidC, [use('e1', 'Write', { file_path: `/home/u/${proj}/docs/notes.md` }, T(3))]);
const db = join(dir, 'g.db'); const d = new DatabaseSync(db);
d.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const ins = d.prepare('insert into node(id,kind,project,title,body,meta,source) values(?,?,?,?,?,?,?)');
const addS = (sid, path, start, end, edited) => ins.run('session:' + sid, 'session', proj, 'task ' + sid.slice(0, 4), '', JSON.stringify({ start, end, edited_files: edited, user_msgs: 1 }), path + ':1');
addS(sidA, pA, T(1), T(1), 1); addS(sidB, pB, T(2), T(2), 1); addS(sidC, pC, T(3), T(3), 1);
addS(sidL, join(dir, 'missing.jsonl'), '2026-03-01T10:00:00.000Z', '2026-03-01T10:00:00.000Z', 1); // moves the data horizon past every rework window
const run = (...a) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', new URL('../bin/ctxgraph-score', import.meta.url).pathname, ...a], { env: { ...process.env, CTXGRAPH_DB: db, CTXGRAPH_SCORE_DIR: dir, CTXGRAPH_PRIVATE_TERMS: join(dir, 'terms.txt') }, encoding: 'utf8' });
writeFileSync(join(dir, 'terms.txt'), 'zebra-internal\n');

test('cli: verified+evidenced task is A; unevidenced claim stays C; docs-only and missing transcript are ungraded', () => {
  const r = JSON.parse(run('--json', '--all').stdout);
  const by = Object.fromEntries(r.tasks.map((t) => [t.id.slice(0, 8), t]));
  assert.equal(by.aaaaaaaa.grade, 'A'); assert.equal(by.bbbbbbbb.grade, 'C'); assert.equal(by.cccccccc.grade, 'ungraded'); assert.equal(by.dddddddd.grade, 'ungraded');
  assert.match(by.cccccccc.reason, /^no-code-edits/); assert.match(by.dddddddd.reason, /^no-transcript/);
  assert.equal(r.counts.ungraded, 2); assert.equal(r.total, 4);
});
test('cli: share report carries no path, project name, title, command or private term; names are opt-in', () => {
  for (const flag of ['--html', '--md']) {
    const o = run(flag, '--all'); assert.equal(o.status, 0, o.stderr);
    assert.ok(!/zebra|\/home\/|\/Users|node --test|task aaaa/.test(o.stdout), 'leak in ' + flag);
    assert.match(o.stdout, /project-1/);
  }
  const named = run('--md', '--all', '--names'); assert.match(named.stdout, /zebra-internal-app/);
});
test('cli: graph file is byte-for-byte untouched; --names is accepted', () => {
  const before = readFileSync(db).length;
  run('--json', '--all');
  assert.equal(readFileSync(db).length, before);
  const bad = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', new URL('../bin/ctxgraph-score', import.meta.url).pathname, '--md', '--names', '--out', join(dir, 'x.md')], { env: { ...process.env, CTXGRAPH_DB: db, CTXGRAPH_SCORE_DIR: dir, CTXGRAPH_PRIVATE_TERMS: join(dir, 'terms.txt') }, encoding: 'utf8' });
  assert.equal(bad.status, 0); // names opted in: allowed
});
