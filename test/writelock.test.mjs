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
//
// A concurrent writer must not be able to abort a whole ingest run. The failure this pins down was
// real: a deferred `BEGIN` that upgrades to a write is refused INSTANTLY with SQLITE_BUSY and does
// not honour busy_timeout at all, so one competing write killed a 60s hydrate and the doctor then
// reported "ingest exit 1" forever. Waiting for a lock taken up front is the fix; noticing the
// collision afterwards is not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';

const tmp = mkdtempSync(join(tmpdir(), 'ctxgraph-lock-'));
process.env.CTXGRAPH_DB = join(tmp, 'g.db');
process.on('exit', () => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

const g = await import('../lib/graph.mjs');

/** A second connection to the same file, holding a real write lock until released. */
function holdWriteLock(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL;');
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO node(id,kind,project,title,body,hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run('lock:holder', 'note', 'p', 't', 'b', 'h', '2026-01-01', '2026-01-01');
  return () => { try { db.exec('ROLLBACK'); } catch { /* already gone */ } db.close(); };
}

test('busy_timeout is how long a writer WAITS, and it is configurable per process', () => {
  process.env.CTXGRAPH_BUSY_MS = '12345';
  g.close();
  const db = g.open();
  assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 12345,
    'a background ingest must be able to wait far longer than a sub-second hook');
  delete process.env.CTXGRAPH_BUSY_MS;
  g.close();
  assert.equal(g.open().prepare('PRAGMA busy_timeout').get().timeout, 4000, 'default stays short for hooks');
  g.close();
});

test('a DEFERRED begin ignores busy_timeout entirely — this is the bug, not the fix', () => {
  process.env.CTXGRAPH_BUSY_MS = '5000';
  g.close();
  const db = g.open();
  const release = holdWriteLock(process.env.CTXGRAPH_DB);
  try {
    const t0 = Date.now();
    db.exec('BEGIN'); // deferred: acquires nothing now, upgrades on first write
    let err = null;
    try {
      db.prepare("INSERT INTO node(id,kind,project,title,body,hash,created_at,updated_at) VALUES('lock:deferred','note','p','t','b','h','2026-01-01','2026-01-01')").run();
      db.exec('COMMIT');
    } catch (e) { err = e; }
    const waited = Date.now() - t0;
    try { db.exec('ROLLBACK'); } catch { /* nothing open */ }
    assert.ok(err, 'a deferred write under contention fails');
    assert.match(String(err.message), /lock|busy/i);
    assert.ok(waited < 1000, `deferred gave up after ${waited}ms despite busy_timeout=5000 — it never waits`);
  } finally { release(); delete process.env.CTXGRAPH_BUSY_MS; g.close(); }
});

test('BEGIN IMMEDIATE waits for the lock and then succeeds once the other writer is done', async () => {
  process.env.CTXGRAPH_BUSY_MS = '5000';
  g.close();
  const db = g.open();
  // The competing writer must be another PROCESS: node:sqlite is synchronous, so a blocking
  // BEGIN IMMEDIATE stalls this thread's own timers. That is also the real shape of the bug —
  // hydrate's ingest races the hooks, not itself.
  const holder = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(${JSON.stringify(process.env.CTXGRAPH_DB)});
    db.exec('PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL;');
    db.exec('BEGIN IMMEDIATE');
    db.prepare("INSERT INTO node(id,kind,project,title,body,hash,created_at,updated_at) VALUES('lock:holder2','note','p','t','b','h','2026-01-01','2026-01-01')").run();
    process.stdout.write('held');
    setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, 600);
  `], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((res, rej) => {
      const to = setTimeout(() => rej(new Error('holder never took the lock')), 10000);
      holder.stdout.on('data', (b) => { if (String(b).includes('held')) { clearTimeout(to); res(); } });
      holder.on('exit', () => { clearTimeout(to); rej(new Error('holder exited before taking the lock')); });
    });
    const t0 = Date.now();
    db.exec('BEGIN IMMEDIATE'); // blocks here rather than failing: this is the real hold
    db.prepare("INSERT INTO node(id,kind,project,title,body,hash,created_at,updated_at) VALUES('lock:immediate','note','p','t','b','h','2026-01-01','2026-01-01')").run();
    db.exec('COMMIT');
    const waited = Date.now() - t0;
    assert.ok(waited >= 100, `expected a real wait for the lock, got ${waited}ms`);
    assert.equal(db.prepare("SELECT count(*) c FROM node WHERE id='lock:immediate'").get().c, 1,
      'the write lands after waiting — a busy peer delays ingest, it does not kill it');
  } finally { holder.kill('SIGKILL'); delete process.env.CTXGRAPH_BUSY_MS; g.close(); }
});
