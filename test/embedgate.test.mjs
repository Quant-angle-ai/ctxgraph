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
// Embedding drain: the breaker must stop retries, a failure must never be reported as done, success must reset.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mayAttempt, afterAttempt, COOLDOWN_MS, pauseMs, drain } from '../lib/embedgate.mjs';

test('cooldown grows exponentially, is capped, and blocks attempts until it expires', () => {
  assert.equal(COOLDOWN_MS(1), 5 * 60e3); assert.equal(COOLDOWN_MS(2), 10 * 60e3); assert.equal(COOLDOWN_MS(30), 6 * 3600e3);
  const now = Date.parse('2026-01-01T00:00:00Z');
  const s = afterAttempt({}, false, { now, error: 'HTTP 500', jitter: 0 });
  assert.equal(s.consecutive_failures, 1);
  assert.equal(mayAttempt(s, { now: now + 60e3, freeMb: 4000 }).ok, false);
  assert.equal(mayAttempt(s, { now: now + 6 * 60e3, freeMb: 4000 }).ok, true);
  const ok = afterAttempt(s, true, { now: now + 7 * 60e3, embedded: 5 });
  assert.deepEqual([ok.consecutive_failures, ok.cooldown_until, ok.embedded_total], [0, null, 5]);
});

test('memory floor defers; load only slows (never gates a host that always runs hot)', () => {
  assert.equal(mayAttempt({}, { freeMb: 200, minFreeMb: 1024 }).ok, false);
  assert.equal(mayAttempt({}, { freeMb: 4000, load5: 60, ncpu: 18 }).ok, true);
  assert.ok(pauseMs(60, 18) > pauseMs(2, 18));
});

test('drain: a failing probe arms the breaker and a second run defers without calling Ollama', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ctxgate-')), 'embed-state.json');
  let calls = 0;
  const g = { EMBED_MODEL: 'm', open: () => ({ prepare: () => ({ get: () => ({ c: 7 }) }) }), embed: async () => { calls++; return { state: 'unavailable', reason: 'HTTP 500' }; }, embedPending: async () => { throw new Error('must not run'); } };
  const a = await drain(g, { file, minFreeMb: 0 });
  assert.equal(a.state, 'unavailable'); assert.equal(a.embedded, 0); assert.equal(a.pending_after, 7);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).consecutive_failures, 1);
  const b = await drain(g, { file, minFreeMb: 0 });
  assert.equal(b.state, 'deferred'); assert.equal(calls, 1, 'no second probe during cooldown');
});

test('drain: stops at the first failed batch, keeps what it embedded, reports partial progress honestly', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ctxgate-')), 'embed-state.json');
  let n = 0;
  const g = { EMBED_MODEL: 'm', open: () => ({ prepare: () => ({ get: () => ({ c: 5 }) }) }), embed: async () => ({ state: 'available' }),
    embedPending: async () => (++n === 1 ? { embedded: 4, pending_after: 6, state: 'available' } : { embedded: 0, pending_after: 6, state: 'unavailable', reason: 'HTTP 500' }) };
  const r = await drain(g, { file, minFreeMb: 0, batch: 4, sleep: async () => {} });
  assert.deepEqual([r.state, r.embedded, r.pending_after], ['unavailable', 4, 6]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).embedded_total, 4);
});
