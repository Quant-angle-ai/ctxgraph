#!/usr/bin/env node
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
// reclassify-errors: re-judge every stored `error` node with lib/errsig.mjs.
//   node scripts/reclassify-errors.mjs [--db PATH] [--apply]        (default: dry run, prints counts, writes nothing)
// For each legacy error node the ORIGINAL tool result is re-read from the transcript line in node.source (the stored body
// was cut to 260 chars, which loses a traceback's decisive last line). If the transcript is gone, the stored body is judged.
//   noise / no signature -> moved to ingest_noise (full legacy row kept in legacy_meta, restorable), node + its edges + embedding removed
//   real                 -> rewritten as a signature node (id = error:<hash of signature key>); sessions that hit the same
//                           signature are merged onto one node; the old node is removed.
// --apply takes a VACUUM INTO backup first and refuses to run without it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { classify, errorNodeParts } from '../lib/errsig.mjs';
import * as g from '../lib/graph.mjs';

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const di = argv.indexOf('--db');
const DB = di >= 0 ? argv[di + 1] : process.env.CTXGRAPH_DB || path.join(os.homedir(), '.claude', 'ctxgraph', 'graph.db');
const h8 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);
const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

if (APPLY) {
  const bak = `${DB}.bak-errors-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const d = new DatabaseSync(DB); d.exec(`VACUUM INTO '${bak.replace(/'/g, "''")}'`); d.close();
  if (!fs.existsSync(bak) || fs.statSync(bak).size < 1024) { console.error('backup failed; refusing to write'); process.exit(1); }
  console.error(`backup -> ${bak}`);
}
process.env.CTXGRAPH_DB = DB;
const db = g.open(DB);

const legacy = db.prepare("SELECT id,project,title,body,meta,source,created_at,updated_at FROM node WHERE kind='error'").all()
  .filter((r) => { try { return !JSON.parse(r.meta || '{}').signature; } catch { return true; } });

// group by transcript file so each file is streamed once
const byFile = new Map();
for (const r of legacy) { const m = /^(.*\.jsonl):(\d+)$/.exec(r.source || ''); const fp = m ? m[1] : null; (byFile.get(fp) || byFile.set(fp, []).get(fp)).push({ r, line: m ? +m[2] : 0 }); }

async function recover(fp, items) { // -> Map(node id -> {body, cmd})
  const out = new Map(); if (!fp || !fs.existsSync(fp)) return out;
  const want = new Map(); let maxLine = 0; for (const it of items) { want.set(it.line, (want.get(it.line) || []).concat(it)); maxLine = Math.max(maxLine, it.line); }
  const cmds = new Map(); let n = 0;
  const rl = readline.createInterface({ input: fs.createReadStream(fp), crlfDelay: Infinity });
  for await (const line of rl) {
    n++; if (n > maxLine) break;
    const isWanted = want.has(n);
    if (!isWanted && !line.includes('"tool_use"')) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const c = o.message?.content; if (!Array.isArray(c)) continue;
    for (const b of c) if (b.type === 'tool_use' && b.name === 'Bash' && b.id) cmds.set(b.id, String(b.input?.command || '').slice(0, 400));
    if (isWanted && o.type === 'user') {
      const blocks = c.filter((b) => b.type === 'tool_result' && b.is_error).map((b) => ({ body: typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? ''), cmd: cmds.get(b.tool_use_id) || '' }));
      for (const it of want.get(n)) { const head = flat(it.r.body).slice(0, 40); const hit = blocks.find((x) => flat(x.body).startsWith(head)) || (blocks.length === 1 ? blocks[0] : null); if (hit) out.set(it.r.id, hit); }
    }
  }
  return out;
}

const tally = { before: legacy.length, recovered_from_transcript: 0, stored_body_only: 0, noise: {}, real: {}, real_nodes_after: 0 };
const plan = [];
for (const [fp, items] of byFile) {
  let rec = new Map(); try { rec = await recover(fp, items); } catch { /* judged on stored body */ }
  for (const { r } of items) {
    const hit = rec.get(r.id); hit ? tally.recovered_from_transcript++ : tally.stored_body_only++;
    const cl = classify(hit ? hit.body : r.body, { command: hit?.cmd || '' });
    if (cl.real) tally.real[cl.class] = (tally.real[cl.class] || 0) + 1; else tally.noise[cl.class] = (tally.noise[cl.class] || 0) + 1;
    plan.push({ r, cl, hit });
  }
}
const si = argv.indexOf('--show'); if (si >= 0) { const w = argv[si + 1]; for (const p of plan.filter((x) => (x.cl.real ? x.cl.class : x.cl.class) === w).slice(0, +(argv[si + 2] || 15))) console.error('  ' + flat(p.hit ? p.hit.body : p.r.body).slice(0, 230) + (p.cl.signature ? '  => ' + p.cl.signature.key : '')); }
const sigKeys = new Set(plan.filter((p) => p.cl.real).map((p) => p.cl.signature.key));
tally.real_nodes_after = sigKeys.size;

if (APPLY) {
  const sess = db.prepare("SELECT src FROM edge WHERE dst=? AND rel='about' AND src LIKE 'session:%'");
  const proj = db.prepare("SELECT dst FROM edge WHERE src=? AND rel='in_project'");
  db.exec('BEGIN');
  try {
    for (const { r, cl, hit } of plan) {
      const ses = sess.all(r.id).map((x) => x.src), prj = proj.all(r.id).map((x) => x.dst);
      if (!cl.real) {
        db.prepare('INSERT OR IGNORE INTO ingest_noise(key,class,project,sample,source,first_at,legacy_node,legacy_meta) VALUES(?,?,?,?,?,?,?,?)')
          .run(r.id, cl.class, r.project, flat(r.body).slice(0, 200), r.source, r.created_at, r.id, JSON.stringify({ title: r.title, body: r.body, meta: r.meta, updated_at: r.updated_at, sessions: ses }));
      } else {
        const sg = cl.signature, { title, body } = errorNodeParts(sg), id = `error:${h8(sg.key)}`;
        const full = flat(hit ? hit.body : r.body), ex = full.length > 400 ? full.slice(0, 140) + ' ... ' + full.slice(-200) : full;
        const exitCode = (/^Exit code (\d+)/.exec(hit ? hit.body : r.body) || [])[1] ?? null;
        g.addNode({ id, kind: 'error', project: r.project, title, body, meta: { signature: sg, class: cl.class, example: ex, command_head: (hit?.cmd || '').replace(/\s+/g, ' ').slice(0, 80), exit_code: exitCode, pointer: 'tool_result; raw output not stored', reclassified_from: r.id }, source: r.source });
        for (const s of ses) g.addEdge(s, id, 'about');
        for (const p of prj) g.addEdge(id, p, 'in_project');
      }
      if (r.id !== (cl.real ? `error:${h8(cl.signature.key)}` : null)) {
        db.prepare('DELETE FROM edge WHERE src=? OR dst=?').run(r.id, r.id);
        db.prepare('DELETE FROM embedding WHERE node_id=?').run(r.id);
        db.prepare('DELETE FROM node WHERE id=?').run(r.id);
      }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); console.error('rolled back:', e.message); process.exit(1); }
  tally.applied = true;
}
tally.error_nodes_now = db.prepare("SELECT count(*) c FROM node WHERE kind='error'").get().c;
tally.noise_rows_now = Object.fromEntries(db.prepare('SELECT class, count(*) c FROM ingest_noise GROUP BY class').all().map((x) => [x.class, x.c]));
console.log(JSON.stringify(tally, null, 1));
