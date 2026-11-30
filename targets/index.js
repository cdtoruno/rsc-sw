import { existsSync, lstatSync, statSync, mkdirSync, rmSync, symlinkSync, cpSync, readFileSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { homedir } from 'node:os';
import * as claudeAdapter from './claude.js';
import * as mdAdapter from './_md-block.js';
import { readManifest } from '../scripts/lib/manifest-file.js';

// Project-local single source of truth. Real skill files live here exactly once;
// every assistant gets a lightweight pointer (symlink) back to it — no duplication.
export function baseDir(id, cwd = process.cwd()) {
  return join(cwd, '.rsc', 'skills', id);
}

// Point an assistant's skill folder at the shared base. On macOS/Linux a relative
// symlink avoids duplication. On Windows we copy real files: relative `dir`
// symlinks require Developer Mode/admin and are not reliably followed by skill
// discovery, so correctness wins over de-duplication. Idempotent: replaces any
// existing link/dir at toPath.
export function linkOrCopy(fromDir, toPath) {
  mkdirSync(dirname(toPath), { recursive: true });
  try { lstatSync(toPath); rmSync(toPath, { recursive: true, force: true }); } catch { /* nothing there */ }
  if (process.platform === 'win32') {
    cpSync(fromDir, toPath, { recursive: true });
  } else {
    try {
      symlinkSync(relative(dirname(toPath), fromDir), toPath, 'dir');
    } catch {
      cpSync(fromDir, toPath, { recursive: true });
    }
  }
  return [toPath];
}

// One row per assistant. `root` is where its skill folder lives (relative to the
// project), `hook` is the file that gets the always-on suggest block, `adapter`
// picks how skills + hook are written. rsc-sw supports four assistants only.
const SPEC = {
  // JSON-hook + linked skill dirs
  claude: { root: '.claude/skills', hook: '.claude/settings.json', adapter: 'claude' },
  // AGENTS.md
  codex: { root: '.codex/rsc', hook: 'AGENTS.md', adapter: 'md' },
  // Own markdown instructions/rules file
  gemini: { root: '.gemini/rsc', hook: 'GEMINI.md', adapter: 'md' },
  // Antigravity (`agy`) discovers workspace skills in .agents/skills/ and reads GEMINI.md.
  antigravity: { root: '.agents/skills', hook: 'GEMINI.md', adapter: 'md' },
};

const ADAPTER = { claude: claudeAdapter, md: mdAdapter };

// Wizard multi-select list, in "most famous first" order. label/hint are display
// only; detectTarget just pre-marks the one found in the folder.
export const TARGETS = [
  { id: 'claude', label: 'Claude Code', hint: '.claude/skills/' },
  { id: 'codex', label: 'Codex CLI', hint: 'AGENTS.md' },
  { id: 'gemini', label: 'Gemini CLI', hint: 'GEMINI.md' },
  { id: 'antigravity', label: 'Antigravity', hint: '.agents/skills/ + GEMINI.md' },
];

// Which assistants are actually installed here, read from the state file each one
// writes. This is evidence: only an install of ours writes it. Everything below
// (detectTarget) is inference from files a human — or our own `harness` skill —
// may have written for unrelated reasons. Order follows SPEC so the ambiguity
// message is deterministic. A missing, empty or unreadable state means "not
// installed", never an error: a half-written file must not break resolution.
export function installedTargets(cwd = process.cwd()) {
  return TARGET_IDS.filter((id) => {
    try {
      const state = JSON.parse(readFileSync(targetPaths(id, undefined, cwd).stateFile, 'utf8'));
      return Object.keys(state.skills || {}).length > 0;
    } catch { return false; }
  });
}

// Inference, used only when there is no evidence. Unique config dirs win.
//
// Two rules here are scar tissue from issue #249. Claude Code had NO signal at
// all — it was merely the final fallthrough — so any repo with a root AGENTS.md
// resolved to codex even with .claude/ full of skills. And AGENTS.md is the
// weakest signal on purpose: our own `harness` skill writes one into every repo
// it equips, so treating it as a strong hint made the harness poison its own
// detection the moment it ran once.
export function detectTarget(cwd = process.cwd()) {
  const has = (p) => existsSync(join(cwd, p));
  if (has('.antigravity')) return 'antigravity';
  if (has('.claude') || has('CLAUDE.md')) return 'claude';
  if (has('.codex')) return 'codex';
  // After codex: Codex also reads .agents/skills, and its own .codex/ is the stronger signal.
  if (has('.agents')) return 'antigravity';
  if (has('.gemini') || has('GEMINI.md')) return 'gemini';
  if (has('AGENTS.md')) return 'codex';       // weakest: our own harness writes this
  return 'claude';
}

// The single point of truth for "which assistant are we acting on". Every command
// goes through here — including doctor, which used to resolve on its own and so
// could report a different target than the one just installed into.
//
// Ambiguity is a distinct outcome, not a value the caller might mistake for an id:
// returning a sentinel string would let a forgetful caller pass it to targetPaths()
// and die with `unknown target`. `ids` empty + `ambiguous` set cannot be used by
// accident.
export function resolveTargets({ cwd = process.cwd(), flagValue } = {}) {
  if (typeof flagValue === 'string' && flagValue.trim()) {
    const ids = flagValue.split(',').map((s) => s.trim()).filter(Boolean);
    return { ids, ambiguous: null, source: 'flag' };
  }
  // The committed manifest is what the team decided, so it outranks what happens to be
  // on this machine. Two targets here is not ambiguity — it is the team saying "both".
  const declared = readManifest(cwd)?.targets || [];
  if (declared.length) return { ids: declared, ambiguous: null, source: 'manifest' };
  const found = installedTargets(cwd);
  if (found.length === 1) return { ids: found, ambiguous: null, source: 'evidence' };
  if (found.length > 1) return { ids: [], ambiguous: found, source: 'evidence' };
  return { ids: [detectTarget(cwd)], ambiguous: null, source: 'heuristic' };
}

// Two targets can share one hook file (gemini and antigravity both write GEMINI.md); identity, not
// spelling, says whether they do.
function fileIdentity(file) {
  try { const { dev, ino } = statSync(file); return `${dev}:${ino}`; }
  catch { return file; }
}

export function targetPaths(target, home = homedir(), cwd = process.cwd()) {
  const s = SPEC[target];
  if (!s) throw new Error(`unknown target ${target}: rsc-sw supports ${Object.keys(SPEC).join(', ')}`);
  const rootAbs = join(cwd, ...s.root.split('/'));
  return {
    root: rootAbs,
    projectRoot: cwd,
    skillDir: (id) => join(rootAbs, id),
    stateFile: join(rootAbs, '.rsc-state.json'),
    hookTarget: join(cwd, ...s.hook.split('/')),
  };
}

export function writeSkill(target, id, fromDir, toPath) {
  return ADAPTER[SPEC[target].adapter].writeSkill(id, fromDir, toPath);
}

export function wireHook(target, paths, sourceMd, policy) {
  return ADAPTER[SPEC[target].adapter].wireHook(paths, sourceMd, policy);
}

function sharedHookFiles(target, cwd) {
  return new Set(installedTargets(cwd).filter((other) => other !== target)
    .map((other) => fileIdentity(targetPaths(other, undefined, cwd).hookTarget)));
}

// Inverse of wireHook — remove rsc's always-on surface for a target (settings.json
// hook entries / AGENTS-block). Returns the paths it touched.
export function unwireHook(target, paths) {
  // A hook file can be shared (GEMINI.md: gemini and antigravity). Removing one install must not remove
  // the always-on instructions of another install that still reads this file.
  const shared = sharedHookFiles(target, paths.projectRoot);
  const adapter = ADAPTER[SPEC[target].adapter];
  const files = [paths.hookTarget];
  return files.filter((file) => !shared.has(fileIdentity(file))).flatMap((file) =>
    adapter.unwireHook ? adapter.unwireHook({ ...paths, hookTarget: file }) : []);
}

// Every known target id — used by `purge` to sweep all assistants, installed or not.
export const TARGET_IDS = Object.keys(SPEC);
