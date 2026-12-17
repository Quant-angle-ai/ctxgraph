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
// The error-storage rule: harness noise is never an `error`; a real failure always carries a stable signature.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, normMsg } from '../lib/errsig.mjs';

test('harness / tool-protocol noise is never real', () => {
  const noise = {
    harness_permission: ['This Bash command contains multiple operations. The following part requires approval: cd x && ls', 'Commands that change directories and perform write operations require explicit approval', "grep in '/x' was blocked. For security, Claude Code may only search", "Permission to use Bash has been denied because Claude Code is running in don't ask mode."],
    tool_protocol: ['<tool_use_error>File does not exist.</tool_use_error>', 'Path does not exist: src/a.py. Note: your current working directory is /w', '{"error":{"code":"NOT_FOUND","message":"Target not found: x"}}'],
    harness_infra: ['[Request interrupted by user for tool use]', 'MCP server "x" tool "y" sent no response or progress for 1800s; aborting.'],
  };
  for (const [cls, list] of Object.entries(noise)) for (const b of list) { const c = classify(b); assert.equal(c.real, false, b); assert.equal(c.class, cls, b); }
});

test('exploration misses and signature-less exits are named, not stored as errors', () => {
  assert.equal(classify('Exit code 1 ls: admin/app/terms: No such file or directory').class, 'probe_miss');
  assert.equal(classify('Exit code 2 grep: lib: No such file or directory').class, 'probe_miss');
  assert.equal(classify('Exit code 28 3023 000').class, 'nosig');
  assert.equal(classify('Exit code 143 Command timed out after 1m 0s').class, 'nosig');
  assert.equal(classify('Exit code 1 error: failed').real, false, 'a message of only stopwords is not distinctive');
});

test('real failures carry error class + normalised message (+ file:line)', () => {
  const py = classify('Exit code 1\nTraceback (most recent call last):\n  File "/w/app/svc.py", line 42, in run\n    x = d["final"]\nKeyError: \'final\'');
  assert.equal(py.real, true); assert.equal(py.class, 'exception');
  assert.deepEqual([py.signature.error_class, py.signature.file, py.signature.line], ['KeyError', 'svc.py', 42]);
  const ts = classify("src/components/Card.tsx(12,5): error TS2322: Type 'string' is not assignable to type 'number'.");
  assert.deepEqual([ts.class, ts.signature.error_class, ts.signature.file, ts.signature.line], ['build_error', 'TS2322', 'Card.tsx', 12]);
  const nf = classify('Exit code 127 (eval):1: command not found: timeout');
  assert.deepEqual([nf.class, nf.signature.error_class, nf.signature.message], ['cli_failure', 'command_not_found', 'timeout']);
  assert.equal(classify("Error: Cannot find module './cleanall.mjs'\n    at Module._resolveFilename (node:internal/x:1:1)").signature.error_class, 'Error');
  assert.equal(classify('npm error code E404\nnpm error 404 Not Found - GET https://registry/x').signature.error_class, 'npm_E404');
  assert.equal(classify('EACCES: permission denied, mkdir \'/x/y\'').class, 'os_error');
});

test('the decisive last line of a long traceback is found (it is cut by head-only truncation)', () => {
  const frames = Array.from({ length: 60 }, (_, i) => `  File "/lib/m${i}.py", line ${i + 1}, in f\n    call()`).join('\n');
  const c = classify(`Exit code 1\nTraceback (most recent call last):\n${frames}\nValueError: bad quantity -5`);
  assert.equal(c.signature.error_class, 'ValueError');
});

test('same failure on different paths/numbers/hosts has the same key; different failures differ', () => {
  const a = classify('Traceback (most recent call last):\n  File "/a/b/x.py", line 3, in <module>\nFileNotFoundError: [Errno 2] No such file or directory: \'/tmp/run-123/out.json\'');
  const b = classify('Traceback (most recent call last):\n  File "/c/d/x.py", line 90, in <module>\nFileNotFoundError: [Errno 2] No such file or directory: \'/var/run-998/out.json\'');
  assert.equal(a.signature.key, b.signature.key);
  const c = classify('Traceback (most recent call last):\n  File "/c/d/x.py", line 9, in <module>\nFileNotFoundError: [Errno 2] No such file or directory: \'/var/run-998/other.json\'');
  assert.notEqual(a.signature.key, c.signature.key);
  assert.equal(normMsg('failed at 0a1b2c3d4e5f6 after 350ms in /Users/x/p/file.js'), 'failed at <hex> after # in <p>/file.js');
});
