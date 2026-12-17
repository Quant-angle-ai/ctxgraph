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
// Evidence rules for fixed_by edges: quote links, proximity does not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const here = new URL('..', import.meta.url).pathname;
test('fixed_by only where the fix quotes the error; same-session neighbours get nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxcausal-')); const db = join(dir, 'g.db');
  const env = { ...process.env, CTXGRAPH_DB: db, HOME: dir, CTXGRAPH_PORT_CONFIG: join(dir, 'none.json') };
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(here, 'bin/port.mjs'), '--db', db, '--only', 'memory'], { env, cwd: dir });
  const d = new DatabaseSync(db);
  const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const ins = d.prepare("INSERT INTO node(id,kind,project,title,body,meta,source,hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)");
  const n = (id, kind, body, meta, source = null) => ins.run(id, kind, 'p', id, body, JSON.stringify(meta), source, id, 1, 1);
  const sig = { error_class: 'TypeError', message: "cannot read properties of undefined (reading 'schedule')", file: 'queue.js', key: 'k' };
  n('session:' + sid, 'session', 's', { start: '2026-01-01T00:00:00Z', end: '2026-01-01T05:00:00Z' });
  n('error:e1', 'error', "TypeError: cannot read properties of undefined (reading 'schedule')\nfile: queue.js", { signature: sig }, '/p/' + sid + '.jsonl:5');
  n('error:legacy', 'error', 'TypeError: something with no structured signature at all', {});
  d.prepare("INSERT INTO edge(src,dst,rel,weight,created_at) VALUES(?,?,?,?,?)").run('session:' + sid, 'error:e1', 'about', 1, '1');
  n('fix:good', 'fix', "Fixed: TypeError: Cannot read properties of undefined (reading 'schedule') because the queue was not initialised", { ts: '2026-01-01T03:00:00Z' });
  n('fix:neighbour', 'fix', 'Fixed the unrelated CSS padding bug in the header', { ts: '2026-01-01T02:00:00Z' });
  n('fix:early', 'fix', "TypeError: Cannot read properties of undefined (reading 'schedule')", { ts: '2025-06-01T00:00:00Z' });
  n('finding:cause', 'finding', "Root cause: TypeError cannot read properties of undefined (reading 'schedule') - the queue is built lazily", { ts: '2026-01-01T02:30:00Z', has_root_cause: true });
  d.close();
  const out = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(here, 'bin/port.mjs'), '--db', db, '--only', 'causal'], { env, cwd: dir, encoding: 'utf8' }));
  const e = new DatabaseSync(db, { readOnly: true }).prepare("SELECT dst,rel,meta FROM edge WHERE rel IN ('fixed_by','caused_by') ORDER BY rel").all();
  assert.deepEqual(e.map((r) => `${r.rel}:${r.dst}`), ['caused_by:finding:cause', 'fixed_by:fix:good']);
  assert.equal(JSON.parse(e[1].meta).rule, 'signature-quote');
  assert.ok(JSON.parse(e[0].meta).confidence < JSON.parse(e[1].meta).confidence, 'an unverified cause claim must score below a quoted fix');
  assert.equal(out.causal.rejected['fix-predates-error-session'], 1);
  assert.equal(out.causal.rejected['error-has-no-structured-signature'], 1);
});
