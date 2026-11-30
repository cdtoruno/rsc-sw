// A script started directly must run. The old guard compared `import.meta.url` with
// `file://${argv[1]}`: under a path with a space (`RSC%20Fork`) or through a symlink (npm's bin
// links) the two strings differ and the script exited 0 having done nothing, which looks exactly
// like a clean pass. Each entry point is started through a symlink placed in a directory whose
// name has a space, and has to print what only a real run prints.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const spaced = mkdtempSync(join(tmpdir(), 'dir con espacios '));

function linked(name) {
  const link = join(spaced, name);
  if (!existsSync(link)) symlinkSync(join(ROOT, 'scripts', name), link);
  return link;
}
function run(name, args, cwd = ROOT, env = {}) {
  return spawnSync(process.execPath, [linked(name), ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 120000,
  });
}

test('build-manifest --check runs through a symlink in a path with a space', () => {
  const r = run('build-manifest.js', ['--check']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /manifest OK \(/);
});

test('build-manifest --validate runs through a symlink in a path with a space', () => {
  const r = run('build-manifest.js', ['--validate']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /frontmatter OK/);
});

test('originality-check runs through a symlink in a path with a space', () => {
  const r = run('originality-check.js', []);
  assert.match(`${r.stdout}${r.stderr}`, /originality|fingerprint/);
});

test('routing-audit runs through a symlink in a path with a space', () => {
  const r = run('routing-audit.js', []);
  assert.match(r.stdout, /routing-audit: \d+ skills/);
});

test('design-upstream --sync on a missing checkout fails loudly instead of exiting 0', () => {
  const r = run('design-upstream.js', ['--sync', '/nope']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not a taste-skill checkout/);
});

test('rsc-install installs a known skill through a symlink in a path with a space', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'rsc-install ok '));
  const home = join(cwd, 'home'); mkdirSync(home);
  const r = run('install-apply.js', ['orient'], cwd, { HOME: home, USERPROFILE: home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /installed orient/);
  assert.ok(existsSync(join(cwd, '.rsc', 'skills', 'orient', 'SKILL.md')));
});

test('rsc-install refuses an unknown id before touching the disk', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'rsc-install unknown '));
  const home = join(cwd, 'home'); mkdirSync(home);
  for (const args of [['nope-x'], ['orient', 'nope-x'], ['../orient']]) {
    const r = run('install-apply.js', args, cwd, { HOME: home, USERPROFILE: home });
    assert.equal(r.status, 2, `${args}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /RSC_UNKNOWN_SKILL/);
    assert.deepEqual(readdirSync(cwd), ['home'], 'neither .rsc nor .claude was created');
  }
  const none = run('install-apply.js', [], cwd, { HOME: home, USERPROFILE: home });
  assert.equal(none.status, 2);
  assert.match(none.stderr, /usage: /);
  assert.deepEqual(readdirSync(cwd), ['home']);
});

test('importing the five entry modules runs none of them', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'rsc-import '));
  const imports = ['build-manifest', 'originality-check', 'routing-audit', 'design-upstream', 'install-apply']
    .map((name) => `await import(${JSON.stringify(pathToFileURL(join(ROOT, 'scripts', `${name}.js`)).href)});`).join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', imports], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.deepEqual(readdirSync(cwd), []);
});
