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
// rescan-errors: one-off / resumable back-fill of real failures from transcripts that were already ingested.
//   node scripts/rescan-errors.mjs [--db PATH] [--apply] [--max-seconds 600] [--nice]
// The first ingest kept at most 15 errors per session, cut each to 260 chars, ignored failures whose exit code was masked
// (`cmd | tail`), and could not see a traceback's last line. This re-reads each transcript's tool results, classifies them
// with lib/errsig.mjs, and writes only real, signatured failures. Sessions without a session node are skipped (their project
// is unknown). Idempotent: node ids derive from the signature, edges upsert. Progress is kept in <db>.errscan-state.json so a
// time-boxed run resumes where it stopped.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { classify, errorNodeParts, MASKED_FAILURE, DISPLAY_CMD } from '../lib/errsig.mjs';
import * as g from '../lib/graph.mjs';

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const DB = opt('db', process.env.CTXGRAPH_DB || path.join(os.homedir(), '.claude', 'ctxgraph', 'graph.db'));
const MAX_MS = +opt('max-seconds', 600) * 1000;
const T0 = Date.now();
const h8 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);
const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const STATE = `${DB}.errscan-state.json`;
const state = (() => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { done: {} }; } })();
process.env.CTXGRAPH_DB = DB;
const db = g.open(DB);
const sessProject = db.prepare("SELECT n.project p, (SELECT dst FROM edge WHERE src=n.id AND rel='in_project' LIMIT 1) pid FROM node n WHERE n.id=?");
const exists = db.prepare('SELECT 1 FROM node WHERE id=?');

const root = path.join(os.homedir(), '.claude', 'projects');
const files = [];
for (const d of fs.readdirSync(root)) { const dir = path.join(root, d); let ents; try { ents = fs.readdirSync(dir); } catch { continue; } for (const f of ents) if (f.endsWith('.jsonl')) files.push(path.join(dir, f)); }
const R = { files_total: files.length, files_scanned: 0, files_skipped_done: 0, files_no_session_node: 0, candidates: 0, real: 0, masked_real: 0, noise: {}, new_error_nodes: 0, edges: 0, timed_out: false };
const newIds = new Set();
const CAND = /"is_error":true|Traceback \(most recent|npm (?:ERR!|error) code|error TS\d|FAILED |not ok \d+ - |# fail [1-9]|panic: |SyntaxError: |ModuleNotFoundError: |Cannot find module/;

for (const fp of files) {
  if (Date.now() - T0 > MAX_MS) { R.timed_out = true; break; }
  let st; try { st = fs.statSync(fp); } catch { continue; }
  const sig = `${st.size}:${st.mtimeMs}`;
  if (state.done[fp] === sig) { R.files_skipped_done++; continue; }
  const sid = path.basename(fp, '.jsonl'), sessId = `session:${sid}`;
  const sp = sessProject.get(sessId);
  if (!sp) { R.files_no_session_node++; state.done[fp] = sig; continue; }
  const cmds = new Map(); const found = [];
  const rl = readline.createInterface({ input: fs.createReadStream(fp), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.length < 40) continue;
    const isUse = line.includes('"type":"tool_use"') && line.includes('"Bash"'); const isCand = line.includes('"tool_result"') && CAND.test(line);
    if (!isUse && !isCand) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.isSidechain) continue; const c = o.message?.content; if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b.type === 'tool_use' && b.name === 'Bash' && b.id) cmds.set(b.id, String(b.input?.command || '').slice(0, 400));
      else if (b.type === 'tool_result') {
        const body = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? ''); const cmd = cmds.get(b.tool_use_id) || '';
        let cl = null;
        if (b.is_error) cl = classify(body, { command: cmd });
        else if (cmds.has(b.tool_use_id) && body.length < 400000 && MASKED_FAILURE.test(body) && !DISPLAY_CMD.test(cmd)) { cl = classify(body, { command: cmd }); cl = cl.real ? { ...cl, masked: true } : null; }
        if (!cl) continue; R.candidates++;
        if (!cl.real) { R.noise[cl.class] = (R.noise[cl.class] || 0) + 1; continue; }
        R.real++; if (cl.masked) R.masked_real++;
        found.push({ cl, body, cmd, n: 0, ts: o.timestamp });
      }
    }
  }
  const seen = new Set(); let kept = 0;
  for (const f of found) {
    const sg = f.cl.signature; if (seen.has(sg.key) || kept >= 40) continue; seen.add(sg.key); kept++;
    const id = `error:${h8(sg.key)}`; const had = exists.get(id) || newIds.has(id);
    if (APPLY) {
      const { title, body } = errorNodeParts(sg); const full = flat(f.body);
      g.addNode({ id, kind: 'error', project: sp.p, title, body, meta: { signature: sg, class: f.cl.class, example: full.length > 400 ? full.slice(0, 140) + ' ... ' + full.slice(-200) : full, command_head: f.cmd.replace(/\s+/g, ' ').slice(0, 80), exit_code: (/^Exit code (\d+)/.exec(f.body) || [])[1] ?? null, ...(f.cl.masked ? { exit_masked: true } : {}), pointer: 'tool_result; raw output not stored' }, source: `${fp}` });
      g.addEdge(sessId, id, 'about'); if (sp.pid) g.addEdge(id, sp.pid, 'in_project'); R.edges++;
    }
    if (!had) { newIds.add(id); R.new_error_nodes++; }
  }
  R.files_scanned++;
  if (APPLY) { state.done[fp] = sig; if (R.files_scanned % 50 === 0) fs.writeFileSync(STATE, JSON.stringify(state)); }
}
if (APPLY) fs.writeFileSync(STATE, JSON.stringify(state));
R.error_nodes_now = db.prepare("SELECT count(*) c FROM node WHERE kind='error'").get().c; R.seconds = Math.round((Date.now() - T0) / 1000);
console.log(JSON.stringify(R, null, 1));
