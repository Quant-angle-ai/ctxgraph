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
// Pure helpers for bin/ctxgraph-hydrate: status file, load/memory gates, process lock.
// Contract: every run ends in exactly one NAMED state. Unknown is never written as healthy.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const STATES = ['ok', 'partial', 'deferred_load', 'failed'];
export const dataDir = () => process.env.CTXGRAPH_HOME || path.join(os.homedir(), '.claude', 'ctxgraph');
export const statusPath = () => path.join(dataDir(), 'hydrate-status.json');

/** atomic write: tmp in the same dir + rename, so a reader never sees a half-written file */
export function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}
export function readJson(file, dflt = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; } }

/**
 * Next status record. last_success_at only advances for states where work was verified:
 * ok, deferred_load (ingest verified, embedding named-deferred), or partial that made progress without errors.
 */
export function nextStatus(prev, run) {
  const now = new Date().toISOString();
  const verified = run.state === 'ok' || run.state === 'deferred_load' || (run.state === 'partial' && run.ingest_verified && !run.errors.length);
  return {
    last_run_at: now,
    last_success_at: verified ? now : (prev && prev.last_success_at) || null,
    state: run.state,
    processed: run.processed,
    skipped: run.skipped,
    errors: run.errors,
    duration_ms: run.duration_ms,
    watermark_count: run.watermark_count,
    detail: run.detail || {},
  };
}

/** 5-minute load average (the owner's machine routinely sits far above core count) */
export const load5 = () => os.loadavg()[1];

/** Available memory in MB. macOS os.freemem() undercounts (file cache), so read vm_stat; elsewhere use os.freemem(). */
export function availableMemMB() {
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('vm_stat', { encoding: 'utf8', timeout: 3000 });
      const ps = +(out.match(/page size of (\d+) bytes/) || [])[1] || 16384;
      const pg = (k) => +((out.match(new RegExp(`Pages ${k}:\\s+(\\d+)`)) || [])[1] || 0);
      return Math.round(((pg('free') + pg('inactive') + pg('speculative')) * ps) / 1048576);
    } catch { /* fall through */ }
  }
  return Math.round(os.freemem() / 1048576);
}

/** single-instance lock; a stale lock (dead pid) is taken over */
export function acquireLock(file) {
  for (let i = 0; i < 2; i++) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); return true; } catch {
      const pid = +(fs.readFileSync(file, 'utf8') || 0);
      let alive = false; try { process.kill(pid, 0); alive = pid > 0; } catch { /* dead */ }
      if (alive) return false;
      try { fs.unlinkSync(file); } catch { /* raced */ }
    }
  }
  return false;
}
export const releaseLock = (file) => { try { fs.unlinkSync(file); } catch { /* gone */ } };
