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
// Seed from real sources: Claude memory notes + git history of the current repo. Usage: node scripts/seed.mjs [memdir] [repo]
// Project routing comes from the local port config (~/.claude/ctxgraph/port.config.json, see lib/portconfig.mjs); without one everything goes to the repo's own project.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as g from '../lib/graph.mjs';
import { loadPortConfig, re as mkRe, encodeCwd } from '../lib/portconfig.mjs';
import { detectProject } from '../lib/project.mjs';
const CONF = loadPortConfig();
const flags = process.argv.slice(2).filter((x) => !x.startsWith('--'));
const repo = flags[1] || (() => { try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return process.cwd(); } })();
const mem = flags[0] || [process.cwd(), repo].map((d) => join(homedir(), '.claude', 'projects', encodeCwd(d), 'memory')).find((d) => existsSync(d)) || join(homedir(), '.claude', 'projects', encodeCwd(repo), 'memory');
const own = detectProject(repo); // fallback project for anything the local classifiers do not claim
const rules = (l) => (Array.isArray(l) ? l : []).map((c) => ({ project: c.project, re: mkRe(c.match) })).filter((c) => c.project && c.re);
const fileRules = rules(CONF.cfg.classifiers), commitRules = rules(CONF.cfg.commitClassifiers);
const proj = (f) => fileRules.find((c) => c.re.test(f))?.project || own;
const kind = (f, fm) => f.startsWith('feedback_') ? 'owner_rule' : /rootcause|fix|bug|trap|corrupt|mismatch|outage|leak|malware|lessons/.test(f) ? 'finding' : 'learning';
let n = 0; const ensured = new Set();
const ensureProject = (p) => { if (ensured.has(p)) return; g.addNode({ kind: 'project', slug: p, project: p, title: p, body: `Project ${p}` }); ensured.add(p); };
if (!existsSync(mem)) console.error(`memory dir not found: ${mem} (skipping memory notes)`);
for (const f of (existsSync(mem) ? readdirSync(mem) : []).filter((x) => x.endsWith('.md') && x !== 'MEMORY.md')) {
  const raw = readFileSync(join(mem, f), 'utf8');
  const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  const body = m ? m[2].trim() : raw; const name = m?.[1].match(/name:\s*(.+)/)?.[1] || f.replace(/\.md$/, '');
  const p = proj(f); ensureProject(p);
  const r = g.addNode({ kind: kind(f), slug: f.replace(/\.md$/, ''), project: p, title: name, body, source: 'memory/' + f });
  g.addEdge(r.id, `project:${p}`, 'in_project'); n++;
}
const log = execFileSync('git', ['-C', repo, 'log', '-80', '--pretty=%H%x1f%s%x1f%b%x1e'], { encoding: 'utf8', maxBuffer: 1 << 26 });
for (const rec of log.split('\x1e').map((s) => s.trim()).filter(Boolean)) {
  const [h, s, b] = rec.split('\x1f'); if (/^auto:/.test(s)) continue;
  const p = commitRules.find((c) => c.re.test(s))?.project || own; ensureProject(p);
  const r = g.addNode({ kind: /fix/i.test(s) ? 'fix' : 'decision', slug: 'commit-' + h.slice(0, 9), project: p, title: s, body: (b || s).trim(), source: 'git:' + h.slice(0, 9) });
  g.addEdge(r.id, `project:${p}`, 'in_project'); n++;
}
console.log(JSON.stringify({ ingested: n, config: { state: CONF.state, path: CONF.path } }));
