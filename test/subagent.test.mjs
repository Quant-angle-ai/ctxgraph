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
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOOK = fileURLToPath(new URL('../hooks/subagent.mjs', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'ctxg-sub-'));
const run = (payload, env = {}) => spawnSync('node', ['--disable-warning=ExperimentalWarning', HOOK], {
  input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8',
  env: { ...process.env, HOME: home, CTXGRAPH_DB: join(home, 'g.db'), ...env },
});
const agent = (prompt, cwd = '/x/some-proj') => ({ tool_name: 'Agent', cwd, tool_input: { description: 'Do the thing', prompt, subagent_type: 'general-purpose' } });

test('garbage stdin: exit 0, prompt untouched (no output)', () => {
  const r = run('{bad'); assert.equal(r.status, 0); assert.equal(r.stdout, '');
});
test('non-Agent tool: untouched', () => {
  const r = run({ tool_name: 'Bash', tool_input: { command: 'ls' } }); assert.equal(r.status, 0); assert.equal(r.stdout, '');
});
test('empty graph: names a state, prepends block, preserves the rest of tool_input', () => {
  const r = run(agent('Investigate the heartbeat dead loop in detail please'));
  assert.equal(r.status, 0);
  const o = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(o.hookEventName, 'PreToolUse');
  assert.equal(o.permissionDecision, undefined, 'must not alter the permission flow');
  assert.equal(o.updatedInput.subagent_type, 'general-purpose');
  assert.match(o.updatedInput.prompt, /^<ctxgraph-memory project=\S+ (via=\S+ )?state=(unknown_project|no_match|db_error|db_locked)>/);
  assert.ok(o.updatedInput.prompt.endsWith('Investigate the heartbeat dead loop in detail please'));
});
test('already injected: untouched (no double block)', () => {
  const r = run(agent('<ctxgraph-memory project=a>x</ctxgraph-memory>\n\nInvestigate the heartbeat'));
  assert.equal(r.stdout, '');
});
