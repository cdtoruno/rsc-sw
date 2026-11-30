// Git permissions: once turned on (`rsc-sw git-permissions on`), the agent may `git commit`, `git push`
// and `gh pr create` without asking — the three steps that close every lane (branch → commit → push →
// PR). A force-push still asks wherever the assistant can say so. In Claude Code the guards are
// untouched: a commit on a closed default branch is still denied by branch-guard, whatever the
// permission says. No other assistant runs rsc's guards, and `on|off|status` says so (#298).
//
// A PROJECT decision, recorded as `gitPermissions` in `.rsc.json`: false on a brand-new project (the
// assistant asks as usual until someone turns it on), absent on one adopted before this existed
// (nothing changes there until `rsc-sw git-permissions on`), true after `on`, false after `off`.
// Only rsc's own entries are ever added or removed; whatever the person allowed or denied stays as it
// was. Install and sync take them back only where this target recorded them as wired, so turning
// this off by default never strips a matching rule the person wrote on a first install.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const GIT_PERMISSION_TARGETS = Object.freeze(['claude', 'codex', 'gemini']);

const CLAUDE_ALLOW = ['Bash(git commit *)', 'Bash(git push *)', 'Bash(gh pr create *)'];
// `ask` beats `allow` in Claude Code, and applies to any subcommand of a chain.
const CLAUDE_ASK = ['Bash(git push --force*)', 'Bash(git push -f*)', 'Bash(git push * --force*)', 'Bash(git push * -f*)'];
const GEMINI_ALLOW = ['run_shell_command(git commit)', 'run_shell_command(git push)', 'run_shell_command(gh pr create)'];
const CODEX_RULES = `# rsc-git-permissions:managed — written by rsc; \`rsc git-permissions off\` removes it.
# Commit, push and open a PR without asking; a force-push still asks (the strictest match wins).
prefix_rule(pattern = ["git", "commit"], decision = "allow", justification = "rsc: close the lane — commit")
prefix_rule(pattern = ["git", "push"], decision = "allow", justification = "rsc: close the lane — push the branch")
prefix_rule(pattern = ["gh", "pr", "create"], decision = "allow", justification = "rsc: close the lane — open the PR")
prefix_rule(pattern = ["git", "push", ["--force", "-f", "--force-with-lease"]], decision = "prompt", justification = "rsc: a force-push rewrites the remote")
`;

const FILES = Object.freeze({
  claude: '.claude/settings.json',
  codex: '.codex/rules/rsc-git.rules',
  gemini: '.gemini/settings.json',
});

const git = (cwd, args) => {
  try { return execFileSync('git', args, { windowsHide: true, cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
};
const rel = (cwd, path) => relative(cwd, path).split(sep).join('/');

/** A file rsc created is kept out of git with the local exclude; one the project tracks is merged into, never hidden. */
function excludeIfNew(cwd, path) {
  if (git(cwd, ['rev-parse', '--is-inside-work-tree']) !== 'true') return;
  if (git(cwd, ['ls-files', '--', rel(cwd, path)])) return;
  const value = git(cwd, ['rev-parse', '--git-path', 'info/exclude']);
  if (!value) return;
  const file = isAbsolute(value) ? value : resolve(cwd, value);
  const pattern = `/${rel(cwd, path)}`;
  mkdirSync(dirname(file), { recursive: true });
  const body = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (!body.split('\n').includes(pattern)) appendFileSync(file, `${body && !body.endsWith('\n') ? '\n' : ''}${pattern}\n`);
}

function readJson(path) {
  if (!existsSync(path)) return {};
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

const writeJson = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };
const addAll = (list, items) => [...(Array.isArray(list) ? list : []), ...items.filter((i) => !(list || []).includes(i))];
const dropAll = (list, items) => (Array.isArray(list) ? list.filter((i) => !items.includes(i)) : list);

export function gitPermissionsPath(target, cwd = process.cwd()) {
  return FILES[target] ? join(cwd, ...FILES[target].split('/')) : null;
}

/** Add rsc's entries. `{ mode: 'wired' | 'unsupported' | 'config-invalid', path }`. */
export function wireGitPermissions(target, cwd = process.cwd()) {
  const path = gitPermissionsPath(target, cwd);
  if (!path) return { mode: 'unsupported', path: null };
  if (target === 'codex') {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, CODEX_RULES);
    excludeIfNew(cwd, path);
    return { mode: 'wired', path };
  }
  const existed = existsSync(path);
  const config = readJson(path);
  if (!config) return { mode: 'config-invalid', path }; // never overwrite a file we cannot read
  if (target === 'claude') {
    config.permissions ||= {};
    config.permissions.allow = addAll(config.permissions.allow, CLAUDE_ALLOW);
    config.permissions.ask = addAll(config.permissions.ask, CLAUDE_ASK);
  } else if (target === 'gemini') {
    config.tools ||= {};
    config.tools.allowed = addAll(config.tools.allowed, GEMINI_ALLOW);
  }
  writeJson(path, config);
  if (!existed && target !== 'claude') excludeIfNew(cwd, path);
  return { mode: 'wired', path };
}

/** Remove rsc's entries, and nothing else. Returns the paths it touched. */
export function unwireGitPermissions(target, cwd = process.cwd()) {
  const path = gitPermissionsPath(target, cwd);
  if (!path || !existsSync(path)) return [];
  if (target === 'codex') {
    if (!readFileSync(path, 'utf8').includes('rsc-git-permissions:managed')) return [];
    rmSync(path, { force: true });
    return [path];
  }
  const config = readJson(path);
  if (!config) return [];
  if (target === 'claude' && config.permissions) {
    config.permissions.allow = dropAll(config.permissions.allow, CLAUDE_ALLOW);
    config.permissions.ask = dropAll(config.permissions.ask, CLAUDE_ASK);
    for (const k of ['allow', 'ask']) if (Array.isArray(config.permissions[k]) && !config.permissions[k].length) delete config.permissions[k];
    if (!Object.keys(config.permissions).length) delete config.permissions;
  } else if (target === 'gemini' && config.tools) {
    config.tools.allowed = dropAll(config.tools.allowed, GEMINI_ALLOW);
    if (Array.isArray(config.tools.allowed) && !config.tools.allowed.length) delete config.tools.allowed;
    if (!Object.keys(config.tools).length) delete config.tools;
  } else return [];
  writeJson(path, config);
  return [path];
}

/** Whether rsc's entries are all there, for `status` and `doctor`. */
export function gitPermissionsWired(target, cwd = process.cwd()) {
  const path = gitPermissionsPath(target, cwd);
  if (!path || !existsSync(path)) return false;
  if (target === 'codex') return readFileSync(path, 'utf8').includes('rsc-git-permissions:managed');
  const config = readJson(path) || {};
  if (target === 'claude') return CLAUDE_ALLOW.every((r) => config.permissions?.allow?.includes(r));
  if (target === 'gemini') return GEMINI_ALLOW.every((r) => config.tools?.allowed?.includes(r));
  return false;
}

/** `{ wired, format, path }` for `status`. format: Claude/Codex/Gemini → 'native'. */
export function gitPermissionsState(target, cwd = process.cwd()) {
  const path = gitPermissionsPath(target, cwd);
  if (!path) return { wired: false, format: null, path: null };
  return { wired: gitPermissionsWired(target, cwd), format: 'native', path };
}

// ── What `rsc git-permissions on|off|status` says, per assistant (#298) ─────────────────────────
// Three things, always: what rsc controls there, what stops when it is off, and what is left to the
// assistant itself. The guards are named only where they exist: rsc's PreToolUse guards
// (branch-guard, danger-guard) run in Claude Code alone; no other assistant runs them.

const LABEL = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI', antigravity: 'Antigravity' };
const RULES = 'allow git commit, git push and gh pr create without asking, and ask before a force-push';

const WHEN_OFF = {
  claude: 'rsc removes its rules; Claude Code asks again for commit, push and PR, unless your own permissions allow them.',
  codex: 'rsc deletes its rules file; Codex applies its own approval policy and any rules of yours in .codex/rules.',
  gemini: 'rsc removes its entries; Gemini CLI asks before those commands unless your own tools.allowed lists them.',
};

function claudeGuards(cwd) {
  const rsc = join(cwd, '.rsc');
  const out = [];
  if (existsSync(join(rsc, 'branch-guard.mjs'))) out.push('branch-guard (refuses a commit on a closed main)');
  if (existsSync(join(rsc, 'danger-guard.mjs')) && !existsSync(join(rsc, '.no-danger-guard'))) out.push('danger-guard (stops a force-push, reset --hard and similar)');
  return out;
}

function stateLine(target, cwd, s) {
  const where = s.path ? rel(cwd, s.path) : '';
  return `  Now: ${s.wired ? 'on' : 'off'} in ${where}.`;
}

function block(target, cwd) {
  const label = LABEL[target] || target;
  const path = gitPermissionsPath(target, cwd);
  if (!path) {
    return `${label}\n  rsc controls: nothing here. It has no per-command allow list.\n  ${label}'s job: every git permission.`;
  }
  const state = gitPermissionsState(target, cwd);
  const lines = [label, stateLine(target, cwd, state), `  rsc controls: rules in ${rel(cwd, state.path)} that ${RULES}.`];
  if (target === 'claude') {
    const guards = claudeGuards(cwd);
    lines.push(guards.length
      ? `  Also rsc, whatever this switch says: ${guards.join('; ')}.`
      : '  rsc\'s guards (branch-guard, danger-guard) are not installed in this project.');
  }
  lines.push(`  When off: ${WHEN_OFF[target]}`);
  if (target === 'claude') lines.push(`  ${label}'s job: anything its own permissions decide beyond rsc's rules and guards.`);
  else {
    lines.push(`  ${label}'s job: there is no rsc guard in ${label}, so nothing from rsc stops a commit on main or a force-push there. A stricter policy (refuse a force-push, a human approval) goes in ${label}'s own configuration.`);
  }
  return lines.join('\n');
}

/** The human explanation for `on`, `off` and `status`, one block per assistant in `targets`. */
export function explainGitPermissions({ targets, cwd = process.cwd(), mode = 'status', declared } = {}) {
  const head = {
    on: 'rsc git-permissions on. Saved in .rsc.json: commit it so the team gets the same decision.',
    off: 'rsc git-permissions off. Saved in .rsc.json: commit it so the team gets the same decision.',
    status: `rsc git-permissions: ${declared === undefined ? 'undecided (this project was adopted before; nothing is changed until `rsc git-permissions on`)' : declared ? 'on' : 'off'}.`,
  }[mode];
  return [head, ...targets.map((t) => block(t, cwd))].join('\n\n');
}
