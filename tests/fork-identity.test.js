// rsc-sw is a fork of ericrisco/rsc-harness: its own name and bin, never published, and the
// upstream licence and author left exactly as they are.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));
const FORK = 'https://github.com/cdtoruno/rsc-sw';

test('package.json names the fork, its bin and its repository', () => {
  assert.equal(pkg.name, '@cdtoruno/rsc-sw');
  assert.deepEqual(pkg.bin, { 'rsc-sw': 'scripts/rsc.js', 'rsc-sw-install': 'scripts/install-apply.js' });
  assert.equal(pkg.homepage, `${FORK}#readme`);
  assert.deepEqual(pkg.repository, { type: 'git', url: `git+${FORK}.git` });
  assert.deepEqual(pkg.bugs, { url: `${FORK}/issues` });
});

test('the fork cannot be published to npm', () => {
  assert.equal(pkg.private, true);
  assert.equal(Object.hasOwn(pkg, 'publishConfig'), false);
});

test('upstream version, author and licence are kept', () => {
  assert.equal(pkg.version, '4.2.1');
  assert.equal(pkg.author, 'Eric Risco');
  assert.equal(pkg.license, 'MIT');
  const licence = read('LICENSE');
  assert.match(licence, /^MIT License\n/);
  assert.match(licence, /^Copyright \(c\) 2026 Eric Risco$/m);
});

test('package-lock.json agrees with package.json', () => {
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].name, pkg.name);
  assert.deepEqual(lock.packages[''].bin, pkg.bin);
});

test('the README credits upstream once and drops the upstream npm badges', () => {
  const readme = read('README.md');
  assert.match(readme, /`rsc-sw` \(`@cdtoruno\/rsc-sw`\) is a personal fork of \[ericrisco\/rsc-harness\]\(https:\/\/github\.com\/ericrisco\/rsc-harness\), MIT licensed\./);
  assert.equal(readme.match(/Andorra/g)?.length ?? 0, 1);
  assert.doesNotMatch(readme, /img\.shields\.io\/npm\/|npmjs\.com\/package\/@ericrisco/);
  assert.match(readme, /git clone https:\/\/github\.com\/cdtoruno\/rsc-sw\.git/);
});
