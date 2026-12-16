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
// Project slug resolution shared by the recall hook, MCP server and normalize script. Builtins only.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';

// Same slugifier as bin/port.mjs (which wrote the DB keys). The old hook norm() also stripped trailing digits, so 'my app 3' -> 'my-app' never matched stored 'my-app-3'.
export const norm = (n) => String(n).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'x';
const GIT_MS = parseInt(process.env.CTXGRAPH_GIT_TIMEOUT_MS || '250', 10);
const cache = new Map();

/** Canonical repo dir for a git working dir via --git-common-dir (worktrees -> MAIN repo). null on any failure/ambiguity. */
// Spawn-free equivalent for linked worktrees: <wt>/.git is a file 'gitdir: <main>/.git/worktrees/<n>' whose 'commondir' file points at <main>/.git.
function commonFromGitFile(dir) {
  try {
    const g = join(dir, '.git'); if (!statSync(g).isFile()) return null;
    const m = readFileSync(g, 'utf8').match(/^gitdir:\s*(.+)$/m); if (!m) return null;
    const gd = resolve(dir, m[1].trim());
    return resolve(gd, readFileSync(join(gd, 'commondir'), 'utf8').trim());
  } catch { return null; }
}

export function canonicalRepoDir(dir, timeout = GIT_MS) {
  try {
    const f = commonFromGitFile(dir);
    if (f) return basename(f) === '.git' ? dirname(f) : null;
    const out = execFileSync('git', ['-C', dir, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!out) return null;
    const common = resolve(dir, out);
    return basename(common) === '.git' ? dirname(common) : null; // bare repos / submodule gitdirs: not resolvable -> caller falls back
  } catch { return null; }
}

/** cwd -> project slug. Git worktrees resolve to the main repo name; any git failure falls back to the cwd-derived slug (never 'unknown'). */
export function detectProject(cwd) {
  const start = cwd || process.cwd();
  if (cache.has(start)) return cache.get(start);
  let slug = null, d = start;
  for (let i = 0; i < 12; i++) {
    const g = join(d, '.git');
    if (existsSync(g)) {
      const main = canonicalRepoDir(d); // one bounded git call; failure => null => old behaviour
      slug = norm(basename(main || d));
      break;
    }
    const p = dirname(d); if (p === d) break; d = p;
  }
  if (!slug) slug = norm(basename(start));
  cache.set(start, slug);
  return slug;
}
