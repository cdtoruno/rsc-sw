import { ensureClaudeBootstrap, claudeLifecycleCommand, pruneClaudeBootstrap } from './claude-lifecycle.js';
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
export { handleLifecycle, contextFromNativeOutput } from './session-memory-adapter.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const NEEDLE = '.rsc/session-memory-adapter.mjs';

export const MEMORY_TARGETS = Object.freeze({
  claude: 'full',
  codex: 'full',
  gemini: 'full',
});

const CONFIG = Object.freeze({
  claude: '.claude/settings.local.json',
  codex: '.codex/hooks.json',
  gemini: '.gemini/settings.json',
});

export const memoryModeFor = (target) => MEMORY_TARGETS[target] || 'unsupported';

export function memoryEnabledForProject(cwd = process.cwd()) {
  try { return JSON.parse(readFileSync(join(cwd, '.rsc.json'), 'utf8')).memory !== false; } catch { return true; }
}

function git(cwd, args) {
  try { return execFileSync('git', args, { windowsHide: true, cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

function rel(cwd, path) {
  return relative(cwd, path).split(sep).join('/');
}

function tracked(cwd, path) {
  const output = git(cwd, ['ls-files', '--', rel(cwd, path)]);
  return Boolean(output);
}

function exclude(cwd, path) {
  if (git(cwd, ['rev-parse', '--is-inside-work-tree']) !== 'true') return;
  const value = git(cwd, ['rev-parse', '--git-path', 'info/exclude']);
  if (!value) return;
  const file = isAbsolute(value) ? value : resolve(cwd, value);
  const pattern = `/${rel(cwd, path)}`;
  mkdirSync(dirname(file), { recursive: true });
  const body = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (!body.split('\n').includes(pattern)) appendFileSync(file, `${body && !body.endsWith('\n') ? '\n' : ''}${pattern}\n`);
}

function readConfig(path) {
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function validHookConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  if (!Object.hasOwn(config, 'hooks')) return true;
  if (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)) return false;
  return Object.values(config.hooks).every(Array.isArray);
}

function handler(target, event) {
  const unixScript = target === 'claude'
    ? '"${CLAUDE_PROJECT_DIR}/.rsc/session-memory-adapter.mjs"'
    : target === 'codex'
      ? '"$(git rev-parse --show-toplevel)/.rsc/session-memory-adapter.mjs"'
      : '".rsc/session-memory-adapter.mjs"';
  const value = {
    type: 'command',
    command: `node ${unixScript} ${target} ${event}`,
    timeout: target === 'gemini' ? 5000 : event === 'end' && target === 'codex' ? 3 : 5,
  };
  if (target === 'claude') value.command = claudeLifecycleCommand('session-memory-adapter.mjs', target, event);
  if (target === 'codex') {
    value.commandWindows = `node \"$((git rev-parse --show-toplevel).Trim())/.rsc/session-memory-adapter.mjs\" ${target} ${event}`;
    value.additionalContextLimit = 1400;
  }
  if (target === 'gemini') value.name = `rsc-memory-${event}`;
  return value;
}

const nestedEvents = {
  claude: [
    ['SessionStart', 'start'], ['UserPromptSubmit', 'request'], ['PostToolUse', 'edit', 'Edit|Write|NotebookEdit'],
    ['PostToolUse', 'boundary', 'Bash'], ['Stop', 'turn'], ['PreCompact', 'compact'], ['SessionEnd', 'end'],
  ],
  codex: [
    ['SessionStart', 'start', 'startup|resume|clear|compact'], ['UserPromptSubmit', 'request'],
    ['PostToolUse', 'edit', 'apply_patch|Edit|Write'], ['PostToolUse', 'boundary', 'Bash'],
    ['Stop', 'turn'], ['PreCompact', 'compact'], ['SessionEnd', 'end'],
  ],
  gemini: [
    ['SessionStart', 'start'], ['BeforeAgent', 'request'], ['AfterTool', 'edit', 'write_file|replace'],
    ['AfterTool', 'boundary', 'run_shell_command'], ['AfterAgent', 'turn'], ['PreCompress', 'compact'], ['SessionEnd', 'end'],
  ],
};

function stripManaged(config) {
  if (!validHookConfig(config) || !config.hooks) return config;
  for (const event of Object.keys(config.hooks)) {
    config.hooks[event] = (config.hooks[event] || []).filter((entry) => !JSON.stringify(entry).replaceAll('\\\\', '/').includes(NEEDLE));
    if (!config.hooks[event].length) delete config.hooks[event];
  }
  if (!Object.keys(config.hooks).length) delete config.hooks;
  return config;
}

function writeJsonWiring(target, path, config) {
  stripManaged(config);
  config.hooks ||= {};
  for (const [event, operation, matcher] of nestedEvents[target]) {
    config.hooks[event] ||= [];
    config.hooks[event].push({ ...(matcher ? { matcher } : {}), hooks: [handler(target, operation)] });
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

function commonPaths(cwd) {
  return [
    join(cwd, '.rsc', 'session-memory-core.mjs'),
    join(cwd, '.rsc', 'session-memory-adapter.mjs'),
    join(cwd, '.rsc', 'session-memory.mjs'),
  ];
}

export function memoryManagedPaths(target, cwd = process.cwd()) {
  if (!MEMORY_TARGETS[target]) return [];
  return [...commonPaths(cwd), join(cwd, ...CONFIG[target].split('/'))];
}

export function wireMemory(target, cwd = process.cwd()) {
  const mode = memoryModeFor(target);
  if (mode === 'unsupported') return { mode, reason: 'no-local-lifecycle', paths: [] };
  if (!memoryEnabledForProject(cwd)) {
    unwireMemory(target, cwd);
    return { mode: 'disabled', reason: 'project-disabled', paths: [] };
  }
  const configPath = join(cwd, ...CONFIG[target].split('/'));
  if (tracked(cwd, configPath)) return { mode: 'degraded', reason: 'config-tracked', paths: [] };
  const config = readConfig(configPath);
  if (!validHookConfig(config)) return { mode: 'degraded', reason: 'config-invalid', paths: [] };

  if (target === 'claude') ensureClaudeBootstrap(cwd);

  const [core, adapter, cli] = commonPaths(cwd);
  mkdirSync(dirname(core), { recursive: true });
  copyFileSync(join(HERE, 'session-memory-core.mjs'), core);
  copyFileSync(join(HERE, 'session-memory-adapter.mjs'), adapter);
  copyFileSync(join(HERE, 'session-memory.mjs'), cli);
  writeJsonWiring(target, configPath, config);
  const paths = memoryManagedPaths(target, cwd);
  for (const path of paths) exclude(cwd, path);
  return {
    mode,
    reason: target === 'codex' ? 'hook-trust-required' : 'wired',
    paths,
  };
}

export function inspectMemoryWiring(target, cwd = process.cwd(), recorded = null, installed = false) {
  const supportedMode = memoryModeFor(target);
  if (supportedMode === 'unsupported') return { supportedMode, mode: 'unsupported', status: 'unsupported', reason: 'no-local-lifecycle', missing: [], tracked: [] };
  const mode = recorded?.mode || 'not-installed';
  if (mode === 'disabled' || !memoryEnabledForProject(cwd)) {
    return { supportedMode, mode: 'disabled', status: 'disabled', reason: 'project-disabled', missing: [], tracked: [] };
  }
  // A capability that has never been installed is absent, not broken. Keep the
  // degraded state for pre-memory installs so `sync` can repair those projects.
  if (!recorded && !installed) {
    return { supportedMode, mode, status: 'not-installed', reason: 'not-wired', missing: [], tracked: [] };
  }
  const paths = recorded?.paths?.length ? recorded.paths : memoryManagedPaths(target, cwd);
  const configPath = join(cwd, ...CONFIG[target].split('/'));
  const missing = paths.filter((path) => {
    if (!existsSync(path)) return true;
    if (path === configPath) return !readFileSync(path, 'utf8').replaceAll('\\', '/').includes(NEEDLE);
    return false;
  });
  const trackedPaths = paths.filter((path) => tracked(cwd, path));
  const status = mode === 'degraded' || mode === 'not-installed' || missing.length || trackedPaths.length ? 'degraded' : 'ready';
  return {
    supportedMode,
    mode,
    status,
    reason: mode === 'degraded' ? (recorded?.reason || 'adapter-degraded')
      : trackedPaths.length ? 'memory-path-tracked'
        : missing.length ? 'memory-path-missing'
          : recorded?.reason || 'wired',
    missing,
    tracked: trackedPaths,
    action: status === 'degraded' ? 'Run `rsc-sw sync`; if a config is tracked, move memory hooks to an untracked local config first.' : null,
    trustRequired: target === 'codex' && status === 'ready',
  };
}

export function unwireMemory(target, cwd = process.cwd()) {
  if (!MEMORY_TARGETS[target]) return [];
  const path = join(cwd, ...CONFIG[target].split('/'));
  const touched = [];
  const raw = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const config = raw.replaceAll('\\\\', '/').includes(NEEDLE) ? readConfig(path) : null;
  if (config) { stripManaged(config); writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`); touched.push(path); }
  if (target === 'claude') pruneClaudeBootstrap(cwd);
  return touched;
}

export function memoryArtifactsPresent(target, cwd = process.cwd()) {
  if (!MEMORY_TARGETS[target]) return [];
  const out = commonPaths(cwd).filter(existsSync);
  const config = join(cwd, ...CONFIG[target].split('/'));
  if (existsSync(config)) {
    const body = readFileSync(config, 'utf8').replaceAll('\\\\', '/');
    if (body.includes(NEEDLE)) out.push(config);
  }
  return out;
}
