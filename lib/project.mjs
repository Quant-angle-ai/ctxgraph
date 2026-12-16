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
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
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

/** Claude encodes every non-alphanumeric char of the cwd as '-', so decoding is ambiguous: match real directory entries by their encoding
 *  (one readdir per level, cached) and return a path only if it actually exists on disk. */
const lsCache = new Map();
const ls = (d) => { if (!lsCache.has(d)) { let r = []; try { r = readdirSync(d).map((e) => [e, e.replace(/[^A-Za-z0-9]/g, '-')]); } catch { /* not a dir */ } lsCache.set(d, r); } return lsCache.get(d); };
export function decodeExistingDir(enc) {
  const walk = (base, rest) => {
    if (!rest) return base;
    const cands = ls(base).filter(([, en]) => rest === en || rest.startsWith(en + '-')).sort((a, b) => b[1].length - a[1].length);
    for (const [e, en] of cands) { const r = walk(join(base, e), rest.slice(en.length + 1)); if (r) return r; }
    return null;
  };
  return walk('/', String(enc).replace(/^-/, ''));
}

/**
 * Canonical project key for a Claude transcript dir name (the encoded cwd). Worktrees must collapse to their repo.
 * Order: (1) git --git-common-dir if the dir still exists, (2) owner worktreePatterns (regex on the lowercased encoded name,
 * captured group = repo), (3) exact match of the raw slug against an existing key. Else { key: raw, how: 'unresolved' } -
 * the caller must surface that, never swallow it.
 * @param {string} enc encoded dir name  @param {string} raw fallback slug  @param {{patterns?:{re:RegExp,group:number}[], known?:Set<string>}} o
 */
export function canonicalProjectForDir(enc, raw, { patterns = [], known = new Set() } = {}) {
  const d = decodeExistingDir(enc);
  if (d && existsSync(join(d, '.git'))) { const main = canonicalRepoDir(d, 2000); if (main) return { key: norm(basename(main)), how: 'git-common-dir' }; }
  for (const w of patterns) { const m = String(enc).toLowerCase().match(w.re); const t = m && m[w.group] && norm(m[w.group]); if (t) return { key: t, how: 'worktree-pattern' }; }
  if (known.has(norm(raw))) return { key: norm(raw), how: 'existing-key' };
  return { key: norm(raw), how: 'unresolved' };
}
