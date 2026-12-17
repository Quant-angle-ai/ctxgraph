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
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveIncoming } from '../lib/project.mjs';

const keys = new Map([['alpha-repo', 40], ['beta', 3], ['stub-x', 1]]);
const rules = [{ re: /\/headless\/work\//i, project: 'alpha-repo' }, { re: /\/ghost\//, project: 'missing-key' }];

test('direct slug match', () => assert.equal(resolveIncoming('/nowhere/alpha-repo', { keys }).how, 'direct'));
test('cwd rule maps a vanished headless dir', () => {
  const r = resolveIncoming('/x/headless/work/JOB-12', { keys, rules });
  assert.deepEqual([r.project, r.how], ['alpha-repo', 'cwd-rule']);
});
test('cwd rule to a non-existent key is ignored, not invented', () => assert.equal(resolveIncoming('/x/ghost/q', { keys, rules }).how, 'unresolved'));
test('ancestor dir that is a substantive key', () => assert.equal(resolveIncoming('/gone/alpha-repo/sub/dir', { keys }).project, 'alpha-repo'));
test('affix match needs a substantive key', () => {
  assert.equal(resolveIncoming('/tmp/alpha-repo-qa', { keys }).how, 'affix');
  assert.equal(resolveIncoming('/tmp/stub-x-qa', { keys }).how, 'unresolved'); // 1-node stub: too thin to trust
});
test('unresolved stays unresolved (never guessed)', () => {
  const r = resolveIncoming('/private/var/folders/aa/T', { keys, rules });
  assert.deepEqual([r.project, r.how], ['t', 'unresolved']);
});
