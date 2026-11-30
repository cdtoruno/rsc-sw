import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';

let adapters = {};
try { adapters = await import('../targets/memory.js'); } catch { /* RED: adapter absent */ }

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
function repo() {
  const cwd = mkdtempSync(join(tmpdir(), 'rsc-memory-wiring-'));
  git(cwd, ['init', '-q']);
  git(cwd, ['config', 'user.name', 'Test']);
  git(cwd, ['config', 'user.email', 'test@example.test']);
  writeFileSync(join(cwd, 'README.md'), 'base\n');
  git(cwd, ['add', 'README.md']);
  git(cwd, ['commit', '-qm', 'initial']);
  return cwd;
}

test('memory support is explicit: the three assistants with a lifecycle, and none for antigravity', () => {
  assert.deepEqual(adapters.MEMORY_TARGETS, { claude: 'full', codex: 'full', gemini: 'full' });
  assert.equal(adapters.memoryModeFor('antigravity'), 'unsupported');
});

test('each supported target wires only ignored project-local files with no network code', () => {
  for (const target of Object.keys(adapters.MEMORY_TARGETS)) {
    const cwd = repo();
    const result = adapters.wireMemory(target, cwd);
    assert.equal(result.mode, adapters.MEMORY_TARGETS[target], target);
    for (const path of result.paths) {
      assert.ok(existsSync(path), `${target}: ${path}`);
      assert.equal(git(cwd, ['ls-files', '--', relative(cwd, path)]), '', `${target}: untracked`);
      assert.equal(git(cwd, ['check-ignore', relative(cwd, path)]), relative(cwd, path), `${target}: ignored`);
    }
    const source = result.paths.filter((path) => /\.(?:mjs|js)$/u.test(path)).map((path) => readFileSync(path, 'utf8')).join('\n');
    assert.doesNotMatch(source, /\b(?:fetch|https?:|node:(?:http|https|net|tls))\b/u, `${target}: local only`);
  }
});

test('tracked or user-owned config is never overwritten to pretend local-only support', () => {
  const cwd = repo();
  mkdirSync(join(cwd, '.gemini'), { recursive: true });
  const config = join(cwd, '.gemini', 'settings.json');
  writeFileSync(config, '{"theme":"user"}\n');
  git(cwd, ['add', '.gemini/settings.json']);
  git(cwd, ['commit', '-qm', 'user config']);
  const before = readFileSync(config, 'utf8');
  const result = adapters.wireMemory('gemini', cwd);
  assert.equal(result.mode, 'degraded');
  assert.equal(result.reason, 'config-tracked');
  assert.equal(readFileSync(config, 'utf8'), before);
});

test('a JSON config with a non-list hook event degrades without throwing or rewriting', () => {
  const cwd = repo();
  const config = join(cwd, '.gemini', 'settings.json');
  mkdirSync(join(cwd, '.gemini'), { recursive: true });
  writeFileSync(config, '{"hooks":{"SessionStart":{"command":"echo mine"}}}\n');
  const before = readFileSync(config, 'utf8');
  const result = adapters.wireMemory('gemini', cwd);
  assert.equal(result.mode, 'degraded');
  assert.equal(result.reason, 'config-invalid');
  assert.equal(readFileSync(config, 'utf8'), before);
});

test('unwire removes only rsc entries and preserves a neighboring user hook', () => {
  const cwd = repo();
  mkdirSync(join(cwd, '.codex'), { recursive: true });
  const config = join(cwd, '.codex', 'hooks.json');
  writeFileSync(config, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node user-hook.mjs' }] }] } }, null, 2));
  adapters.wireMemory('codex', cwd);
  adapters.unwireMemory('codex', cwd);
  const body = readFileSync(config, 'utf8');
  assert.match(body, /user-hook\.mjs/);
  assert.doesNotMatch(body, /session-memory-adapter/);
});
