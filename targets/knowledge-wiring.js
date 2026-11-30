import { ensureClaudeBootstrap, claudeLifecycleCommand, pruneClaudeBootstrap } from './claude-lifecycle.js';
// Wiring for knowledge sync (`knowledge-sync.mjs`): two lifecycle events per assistant — the person
// sends a message, the agent finishes — in the same project-local config files the session memory
// uses, under a needle of its own so either can be wired or removed without touching the other.
//
// Kept apart from `memory.js` on purpose. The memory's promise is that it makes no network request,
// and a test holds every file it wires to that; knowledge sync exists to talk to `origin`. Riding
// inside the memory would have broken the promise and tied the two switches together.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const NEEDLE = '.rsc/knowledge-sync.mjs';

/** Same files as the memory: project-local, untracked, the assistant's own hook config. */
const CONFIG = Object.freeze({
  claude: '.claude/settings.local.json',
  codex: '.codex/hooks.json',
  gemini: '.gemini/settings.json',
});

const EVENTS = Object.freeze({
  claude: [['UserPromptSubmit', 'request'], ['Stop', 'turn']],
  codex: [['UserPromptSubmit', 'request'], ['Stop', 'turn']],
  gemini: [['BeforeAgent', 'request'], ['AfterAgent', 'turn']],
});

export const KNOWLEDGE_TARGETS = Object.freeze(Object.keys(CONFIG));

const git = (cwd, args) => {
  try { return execFileSync('git', args, { windowsHide: true, cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
};
const rel = (cwd, path) => relative(cwd, path).split(sep).join('/');
const tracked = (cwd, path) => Boolean(git(cwd, ['ls-files', '--', rel(cwd, path)]));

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

const validHookConfig = (c) => Boolean(c) && typeof c === 'object' && !Array.isArray(c)
  && (!Object.hasOwn(c, 'hooks') || (c.hooks && typeof c.hooks === 'object' && !Array.isArray(c.hooks) && Object.values(c.hooks).every(Array.isArray)));

function handler(target, event) {
  const script = target === 'claude'
    ? '"${CLAUDE_PROJECT_DIR}/.rsc/knowledge-sync.mjs"'
    : target === 'codex'
      ? '"$(git rev-parse --show-toplevel)/.rsc/knowledge-sync.mjs"'
      : '".rsc/knowledge-sync.mjs"';
  const value = { type: 'command', command: `node ${script} hook ${target} ${event}`, timeout: target === 'gemini' ? 10000 : 10 };
  if (target === 'claude') value.command = claudeLifecycleCommand('knowledge-sync.mjs', 'hook', target, event);
  if (target === 'codex') value.commandWindows = `node "$((git rev-parse --show-toplevel).Trim())/.rsc/knowledge-sync.mjs" hook ${target} ${event}`;
  if (target === 'gemini') value.name = `rsc-knowledge-${event}`;
  return value;
}

function strip(config) {
  if (!validHookConfig(config) || !config.hooks) return config;
  for (const event of Object.keys(config.hooks)) {
    config.hooks[event] = config.hooks[event].filter((e) => !JSON.stringify(e).replaceAll('\\\\', '/').includes(NEEDLE));
    if (!config.hooks[event].length) delete config.hooks[event];
  }
  if (!Object.keys(config.hooks).length) delete config.hooks;
  return config;
}

export function knowledgeManagedPaths(target, cwd = process.cwd()) {
  if (!CONFIG[target]) return [];
  return [join(cwd, '.rsc', 'knowledge-sync.mjs'), join(cwd, '.rsc', 'trunk-policy.mjs'), join(cwd, ...CONFIG[target].split('/'))];
}

/** Wire it. Always, when the assistant supports it: being off is the runtime's `.no-knowledge-sync`. */
export function wireKnowledge(target, cwd = process.cwd()) {
  if (!CONFIG[target]) return { mode: 'unsupported', paths: [] };
  const configPath = join(cwd, ...CONFIG[target].split('/'));
  if (tracked(cwd, configPath)) return { mode: 'degraded', reason: 'config-tracked', paths: [] };
  const config = readConfig(configPath);
  if (!validHookConfig(config)) return { mode: 'degraded', reason: 'config-invalid', paths: [] };

  if (target === 'claude') ensureClaudeBootstrap(cwd);

  const script = join(cwd, '.rsc', 'knowledge-sync.mjs');
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(join(HERE, 'knowledge-sync.mjs'), script);
  // Its sibling import: whether the default branch is closed decides if sync may commit there.
  copyFileSync(join(HERE, 'trunk-policy.mjs'), join(cwd, '.rsc', 'trunk-policy.mjs'));
  mkdirSync(dirname(configPath), { recursive: true });
  strip(config);
  config.hooks ||= {};
  for (const [event, op] of EVENTS[target]) {
    config.hooks[event] ||= [];
    config.hooks[event].push({ hooks: [handler(target, op)] });
  }
  // A fixed event order. The memory rewires by stripping and re-appending its own events, which
  // moves them behind ours; without this, install and re-install write the same hooks in a
  // different order and the onboarding receipt reads it as drift ("governed content differs").
  config.hooks = Object.fromEntries(Object.keys(config.hooks).sort().map((k) => [k, config.hooks[k]]));
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const paths = knowledgeManagedPaths(target, cwd);
  for (const path of paths) exclude(cwd, path);
  return { mode: 'wired', paths };
}

export function unwireKnowledge(target, cwd = process.cwd()) {
  if (!CONFIG[target]) return [];
  const path = join(cwd, ...CONFIG[target].split('/'));
  const touched = [];
  if (existsSync(path) && readFileSync(path, 'utf8').replaceAll('\\\\', '/').includes(NEEDLE)) {
    const config = readConfig(path);
    if (config) { strip(config); writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`); touched.push(path); }
  }
  if (target === 'claude') pruneClaudeBootstrap(cwd);
  return touched;
}

export function knowledgeArtifactsPresent(target, cwd = process.cwd()) {
  if (!CONFIG[target]) return [];
  const out = [join(cwd, '.rsc', 'knowledge-sync.mjs')].filter(existsSync);
  const path = join(cwd, ...CONFIG[target].split('/'));
  if (existsSync(path)) {
    const body = readFileSync(path, 'utf8').replaceAll('\\\\', '/');
    if (body.includes(NEEDLE)) out.push(path);
  }
  return out;
}
