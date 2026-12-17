// Local, owner-specific tuning for the importers (bin/port.mjs, scripts/seed.mjs, scripts/normalize-projects.mjs).
// The repo ships NO personal values: everything below is a generic default, overridden by a local JSON file.
//   path: $CTXGRAPH_PORT_CONFIG or ~/.claude/ctxgraph/port.config.json   (absent file = named state 'absent', not an error)
// Shape (all keys optional; regex strings are compiled with flag 'i'):
//   {
//     "defaultAll": false,                         // true: transcripts import every Claude project dir without --all
//     "automatedPrompts": ["-wt-", "cron"],        // regexes on the Claude project dir name; matching sessions are flagged automated (no per-prompt nodes)
//     "projectStrip": ["^k-"],                     // regexes removed from a project dir name after the encoded $HOME prefix
//     "classifiers": [{"project":"x","match":"regex on memory file name"}],  // seed.mjs: memory file -> project
//     "commitClassifiers": [{"project":"x","match":"regex on commit subject"}], // seed.mjs: commit -> project
//     "worktreePatterns": [{"match":"^-some-prefix-(.+)$","group":1}],        // normalize-projects: gone-worktree dir name -> repo key
//     "claudeGuardPath": "~/path/to/claudeguard.mjs",                          // ctxgraph-doctor: usage-ceiling guard to probe (omit = check skipped)
//     "cwdRules": [{"match":"/some/headless/work/","project":"repo-key"}],      // recall hook: regex on the FULL incoming cwd -> existing project key (headless/temp dirs whose git tree is gone)
//     "standingOrders": {"path":"~/notes/ORDERS.md","project":"name"},        // port.mjs 'standing' source
//     "scanRoots": ["~/code"],                     // port.mjs: children of these dirs are scanned for graphify reports + git history
//     "extraDirs": ["~"]                           // port.mjs: extra single dirs scanned for graphify reports
//   }
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = os.homedir();
export const configPath = () => process.env.CTXGRAPH_PORT_CONFIG || path.join(HOME, '.claude', 'ctxgraph', 'port.config.json');
export const expand = (p) => (typeof p === 'string' ? p.replace(/^~(?=$|\/)/, HOME) : p);
export const re = (s) => { try { return new RegExp(s, 'i'); } catch { return null; } };
/** Claude Code's project-dir encoding: every non-alphanumeric char of the cwd becomes '-'. */
export const encodeCwd = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, '-');

export function loadPortConfig() {
  const p = configPath();
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return { state: 'absent', path: p, cfg: {} }; }
  try {
    const cfg = JSON.parse(raw);
    return { state: 'loaded', path: p, cfg: cfg && typeof cfg === 'object' ? cfg : {} };
  } catch (e) { return { state: 'invalid-json (using generic defaults)', path: p, cfg: {}, error: e.message }; }
}
/** compile a list of regex strings into one alternation regex; null when empty */
export function anyOf(list) {
  const parts = (Array.isArray(list) ? list : []).filter((s) => typeof s === 'string' && re(s));
  return parts.length ? new RegExp(parts.map((s) => `(?:${s})`).join('|'), 'i') : null;
}
