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
process.env.CTXGRAPH_DB = `/tmp/cgp-test-${process.pid}.db`;
const g = await import('../lib/graph.mjs'); const P = await import('../lib/profile.mjs');
// FIXTURE signals (test-only, synthetic): three near-identical owner corrections + a fix pattern seen twice
const sig = (id, kind, title, body = '') => g.addNode({ id, kind, project: 'web-app', title, body, source: 'test-fixture' });
test('learn -> candidate/rule with evidence; owner edit survives re-learn; budget honoured', async () => {
  P.seed({ dry: false });
  ['a', 'b', 'c'].map((x) => sig(`owner_rule:t-${x}`, 'owner_rule', 'Run the smoke test on the staging box before declaring a deploy pipeline change done'));
  ['x', 'y'].map((x) => sig(`fix:t-${x}`, 'fix', 'Restart the kicker timer after editing production_plan.json otherwise lanes stay stale'));
  const r1 = await P.learn('web-app', { llm: false });
  assert.equal(r1.created.length, 2);
  const three = r1.created.find((c) => c.n === 3), two = r1.created.find((c) => c.n === 2);
  assert.equal(three.state, 'rule'); assert.equal(two.state, 'candidate');
  const rule = P.getProfile('web-app').rules.find((r) => r.id === three.id);
  assert.deepEqual(rule.evidence, ['owner_rule:t-a', 'owner_rule:t-b', 'owner_rule:t-c']);
  P.editRule('web-app', three.id, 'OWNER VERSION: always run the smoke test on the staging box');
  P.setPinned('web-app', three.id, true); P.setDisabled('web-app', two.id, true);
  sig('owner_rule:t-d', 'owner_rule', 'Run the smoke test on the staging box before declaring a deploy pipeline change done');
  await P.learn('web-app', { llm: false });
  const after = P.getProfile('web-app').rules;
  const a = after.find((r) => r.id === three.id), b = after.find((r) => r.id === two.id);
  assert.equal(a.text, 'OWNER VERSION: always run the smoke test on the staging box'); assert.equal(a.origin, 'owner'); assert.equal(a.pinned, true); assert.equal(a.evidence.length, 3);
  assert.equal(b.state, 'disabled');
  const out = P.renderProfile('web-app', 600); assert.ok(out.tokens <= 600); assert.ok(out.text.includes('OWNER VERSION'));
  const small = P.renderProfile('web-app', 120); assert.ok(small.tokens <= 120); assert.ok(small.text.includes('OWNER VERSION')); assert.ok(small.omitted > 0);
});
