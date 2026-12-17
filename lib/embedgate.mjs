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
// Load-aware, resumable embedding drain. Shared by bin/ctxgraph-backfill and bin/ctxgraph-hydrate.
//
// Why not "skip when load is high": on a host that always sits far above its core count a load gate never opens, so the backlog
// never drains (that is what happened). What actually fails is Ollama answering HTTP 500 / hanging when the model must be (re)loaded
// under memory pressure. So the gate is evidence-based:
//   1. memory floor          - do not even try below `minFreeMb` available
//   2. persistent breaker    - consecutive failures set an exponential cooldown (5m, 10m ... cap 6h, +jitter) kept in
//                              <data>/embed-state.json, so a timer that fires every 15 min does NOT retry during the cooldown
//   3. one cheap probe       - a single embed before any batch; a warm model answers in tens of ms, so success means a quiet window
//   4. throttled batches     - small batches, pause scaled by load/core, stop at the first failure (never retry in a loop)
// Everything is resumable: the unit of work is "node without an embedding", priority-ordered, so a stop loses nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir, readJson, writeJsonAtomic, availableMemMB } from './hydrate.mjs';

export const statePath = () => path.join(dataDir(), 'embed-state.json');
const MIN = 60e3;
export const COOLDOWN_MS = (fails) => Math.min(6 * 60 * MIN, 5 * MIN * 2 ** Math.max(0, fails - 1));

/** pure: may we try now? -> {ok, reason?} */
export function mayAttempt(state, { now = Date.now(), freeMb, minFreeMb = 1024, load5, ncpu = os.cpus().length, hardLoadPerCore = 16 } = {}) {
  if (state?.cooldown_until && now < Date.parse(state.cooldown_until)) return { ok: false, reason: `cooldown until ${state.cooldown_until} after ${state.consecutive_failures} consecutive failure(s): ${state.last_error || 'unknown'}` };
  if (Number.isFinite(freeMb) && freeMb < minFreeMb) return { ok: false, reason: `free memory ${freeMb}MB < ${minFreeMb}MB` };
  if (Number.isFinite(load5) && load5 > hardLoadPerCore * ncpu) return { ok: false, reason: `load5 ${load5.toFixed(1)} > ${hardLoadPerCore}/core` };
  return { ok: true };
}
/** pure: next breaker state after an attempt */
export function afterAttempt(prev, ok, { now = Date.now(), error, embedded = 0, jitter = Math.random() } = {}) {
  const t = new Date(now).toISOString();
  if (ok) return { consecutive_failures: 0, cooldown_until: null, last_error: null, last_ok_at: t, last_attempt_at: t, embedded_total: (prev?.embedded_total || 0) + embedded };
  const f = (prev?.consecutive_failures || 0) + 1;
  return { ...prev, consecutive_failures: f, cooldown_until: new Date(now + COOLDOWN_MS(f) * (1 + 0.2 * jitter)).toISOString(), last_error: String(error || 'unknown').slice(0, 300), last_attempt_at: t, last_ok_at: prev?.last_ok_at || null, embedded_total: prev?.embedded_total || 0 };
}
/** pause between batches grows with load per core (0.2s idle .. 3s heavily loaded) */
export const pauseMs = (load5, ncpu = os.cpus().length) => Math.round(Math.min(3000, 200 + 400 * Math.max(0, load5 / ncpu - 1)));

/**
 * drain(g, {deadlineMs, batch, max}) -> {state, embedded, pending_after, reason?}
 *   state: drained | partial | deferred (breaker/memory/load) | unavailable (probe or batch failed; breaker armed)
 * `g` is lib/graph.mjs (already opened on the right DB).
 */
export async function drain(g, { deadlineMs = Date.now() + 120e3, batch = 10, max = 500, minFreeMb, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), file = statePath() } = {}) {
  const st0 = readJson(file, {});
  const load5 = os.loadavg()[1], free = availableMemMB();
  const pend = () => g.open().prepare('SELECT count(*) c FROM node WHERE id NOT IN (SELECT node_id FROM embedding WHERE model=?)').get(g.EMBED_MODEL).c;
  const gate = mayAttempt(st0, { freeMb: free, minFreeMb, load5 });
  if (!gate.ok) return { state: 'deferred', embedded: 0, pending_after: pend(), reason: gate.reason };
  const probe = await g.embed('ctxgraph embedding probe', { timeoutMs: 8000 });
  if (probe.state !== 'available') { writeJsonAtomic(file, afterAttempt(st0, false, { error: probe.reason })); return { state: 'unavailable', embedded: 0, pending_after: pend(), reason: `probe failed: ${probe.reason}` }; }
  let done = 0, last = null;
  while (done < max && Date.now() < deadlineMs) {
    const r = await g.embedPending({ limit: Math.min(batch, max - done) });
    done += r.embedded; last = r;
    if (r.state !== 'available') { writeJsonAtomic(file, afterAttempt({ ...st0, embedded_total: (st0.embedded_total || 0) + done }, false, { error: r.reason })); return { state: 'unavailable', embedded: done, pending_after: r.pending_after, reason: r.reason }; }
    if (r.pending_after === 0 || r.embedded === 0) break;
    await sleep(pauseMs(os.loadavg()[1]));
  }
  writeJsonAtomic(file, afterAttempt(st0, true, { embedded: done }));
  const left = last ? last.pending_after : pend();
  return { state: left === 0 ? 'drained' : 'partial', embedded: done, pending_after: left };
}
