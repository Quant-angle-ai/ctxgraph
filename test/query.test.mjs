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
import { DatabaseSync } from 'node:sqlite';
const DBP = `/tmp/cgq-test-${process.pid}.db`;
process.env.CTXGRAPH_DB = DBP;
process.env.CTXGRAPH_OLLAMA = 'http://127.0.0.1:9'; // nothing listens: embeddings_unavailable, FTS only
process.env.CTXGRAPH_PROFILE_MAP = `/tmp/cgq-no-such-map-${process.pid}.json`;
const g = await import('../lib/graph.mjs'); const Q = await import('../lib/query.mjs');
const n = (id, kind, title, body = '', project = 'demo-app') => g.addNode({ id, kind, project, title, body, source: 'fixture' });
const e = (a, b, r) => g.addEdge(a, b, r);
n('project:demo-app', 'project', 'demo-app'); n('project:other', 'project', 'other', '', 'other');
n('file:demo-app/src/svc/billing.py', 'file', 'src/svc/billing.py', 'src/svc/billing.py');
n('fix:f1', 'fix', 'Round invoice totals before summing', 'Cents were summed as floats; round per line first. Touches src/svc/billing.py');
n('error:e1', 'error', 'TypeError: unsupported operand for Decimal and float in invoice_total', 'TypeError: unsupported operand for Decimal and float in invoice_total');
n('error:e2', 'error', 'ConnectionResetError while streaming upload chunk', 'ConnectionResetError while streaming upload chunk');
n('decision:d1', 'decision', 'Use integer cents for all money fields', 'Floats drifted. Decided 2026-01 to store integer cents. See src/svc/billing.py');
n('decision:d2', 'decision', 'Store money as decimal strings', 'Older choice for money fields; decimal strings.');
e('fix:f1', 'file:demo-app/src/svc/billing.py', 'about'); e('error:e1', 'fix:f1', 'fixed_by'); e('error:e1', 'file:demo-app/src/svc/billing.py', 'about');
e('decision:d1', 'decision:d2', 'supersedes'); e('fix:f1', 'project:demo-app', 'in_project');

test('ctx_error follows fixed_by to the fix and stays in budget', async () => {
  const o = await Q.ctxError({ text: 'TypeError unsupported operand Decimal float invoice_total', budget_tokens: 300 });
  assert.match(o, /fixed_by: fix:f1/); assert.match(o, /Round invoice totals/); assert.match(o, /embeddings=embeddings_unavailable/);
  assert.ok(g.estimateTokens(o) <= 300, `over budget: ${g.estimateTokens(o)}`);
});
test('ctx_error names no_match, match_no_fix, unknown_project, bad_input', async () => {
  assert.match(await Q.ctxError({ text: 'zzqx flurble quux' }), /state=no_match/);
  assert.match(await Q.ctxError({ text: 'ConnectionResetError streaming upload chunk' }), /state=match_no_fix/);
  assert.match(await Q.ctxError({ text: 'TypeError Decimal', project: 'nope' }), /state=unknown_project/);
  assert.match(await Q.ctxError({ text: '123 456' }), /state=bad_input/);
});
test('ctx_file: absolute (HOME->~), repo-relative and suffix paths resolve', () => {
  assert.equal(Q.normPath('/home/u/code/app/x.py', '/home/u'), 'code/app/x.py');
  for (const p of ['src/svc/billing.py', '/work/demo-app/src/svc/billing.py']) {
    const o = Q.ctxFile({ path: p });
    assert.match(o, /state=ok/); assert.match(o, /fix: fix:f1/); assert.match(o, /decision\(mentions path\): decision:d1/); assert.match(o, /error\(linked\): error:e1/);
  }
  assert.match(Q.ctxFile({ path: 'src/svc/missing.py' }), /state=no_match/);
  assert.match(Q.ctxFile({ path: 'src/svc/billing.py', project: 'nope' }), /state=unknown_project/);
});
test('ctx_why marks superseded decisions and never presents them as current', async () => {
  const o = await Q.ctxWhy({ topic: 'money fields', project: 'demo-app' });
  assert.match(o, /unsuperseded decision:d1/); assert.match(o, /SUPERSEDED decision:d2 .*superseded_by=decision:d1/);
  assert.ok(o.indexOf('decision:d1') < o.indexOf('decision:d2'));
  assert.match(await Q.ctxWhy({ topic: 'zzqx flurble', project: 'demo-app' }), /state=no_match/);
});
test('ctx_timeline, ctx_project (no profile map), ctx_related', () => {
  const t = Q.ctxTimeline({ project: 'demo-app', since: '1d' }); assert.match(t, /state=ok/); assert.match(t, /fix f1/);
  assert.match(Q.ctxTimeline({ project: 'demo-app', since: 'garbage' }), /state=bad_input/);
  assert.match(Q.ctxTimeline({ project: 'nope' }), /state=unknown_project/);
  assert.match(Q.ctxTimeline({ project: 'other', since: '1d' }), /state=no_match/);
  const p = Q.ctxProject({ project: 'demo-app' }); assert.match(p, /state=ok/); assert.match(p, /profile_map_absent/); assert.match(p, /fix=1/);
  const r = Q.ctxRelated({ node_id: 'fix:f1' }); assert.match(r, /fixed_by <- error:e1/); assert.match(r, /about -> file:demo-app/);
  assert.match(Q.ctxRelated({ node_id: 'fix:f' }), /state=unknown_node[\s\S]*fix:f1/);
});
test('redaction is applied on read paths even for a legacy row that bypassed addNode', () => {
  const raw = new DatabaseSync(DBP);
  raw.prepare("INSERT INTO node(id,kind,project,title,body,created_at,updated_at) VALUES('decision:leak','decision','demo-app','legacy leak','token: ghp_abcdefghijklmnopqrstuvwx and mail a@b.io','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')").run(); raw.close();
  const o = Q.ctxRelated({ node_id: 'decision:leak' }) + Q.ctxTimeline({ project: 'demo-app', since: '3650d', kinds: ['decision'] });
  assert.match(o, /legacy leak/); assert.ok(!/ghp_abc|a@b\.io/.test(o));
});
test('an unopenable DB is a named state, never an empty-looking answer', () => {
  g.close(); process.env.CTXGRAPH_DB = '/nonexistent-dir-zz/\0bad.db';
  const o = Q.ctxFile({ path: 'a/b.py' });
  assert.match(o, /state=(db_locked|db_error)/); assert.ok(!/state=no_match/.test(o));
});
