import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from './helpers/scratch.js';
import { applyInstall } from '../scripts/install-apply.js';

const text = (root, p) => readFileSync(join(root, p), 'utf8');
test('operational instructions always name rsc-sw, installed or not; user permissions survive', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rsc-local-cli-'));
  const bin = join(root, 'bin'); mkdirSync(bin);
  const exe = join(bin, process.platform === 'win32' ? 'rsc-sw.cmd' : 'rsc-sw');
  writeFileSync(exe, '#!/bin/sh\nexit 99\n'); chmodSync(exe, 0o755);
  const old = process.env.PATH;
  t.after(() => { process.env.PATH = old; rmSync(root, { recursive: true, force: true }); });
  process.env.PATH = bin;
  writeFileSync(join(root, '.rsc.json'), JSON.stringify({ version: 1, targets: ['claude'], skills: [], gitPermissions: false }));
  mkdirSync(join(root, '.claude'));
  const permissions = { allow: ['Bash(git status)'], ask: ['Bash(rsc purge)'] };
  writeFileSync(join(root, '.claude/settings.json'), JSON.stringify({ permissions }));
  const options = { cwd: root, target: 'claude', skillIds: ['suggest', 'implement'], policy: { baseAgents: false, memory: false, codeHooks: false } };
  await applyInstall(options);
  assert.match(text(root, '.rsc/skills/implement/SKILL.md'), /`rsc-sw risk/);
  assert.doesNotMatch(text(root, '.rsc/skills/implement/SKILL.md'), /@ericrisco\/rsc|`rsc risk/);
  assert.match(text(root, '.rsc/skills/suggest/SKILL.md'), /`rsc-sw doctor`/);
  assert.doesNotMatch(text(root, '.rsc/skills/suggest/SKILL.md'), /@ericrisco\/rsc/);
  assert.match(text(root, '.rsc/skills/suggest/SKILL.md'), /\*\*Installed CLI\.\*\* `rsc-sw` is on PATH here/);
  assert.deepEqual(JSON.parse(text(root, '.claude/settings.json')).permissions, permissions);
  // Same-version sync notices the CLI disappeared: the note goes, and the instructions still never
  // fall back to npx (rsc-sw is not published).
  rmSync(exe);
  await applyInstall(options);
  assert.match(text(root, '.rsc/skills/implement/SKILL.md'), /`rsc-sw risk/);
  assert.doesNotMatch(text(root, '.rsc/skills/implement/SKILL.md'), /@ericrisco\/rsc/);
  assert.doesNotMatch(text(root, '.rsc/skills/suggest/SKILL.md'), /Installed CLI/);
  assert.deepEqual(JSON.parse(text(root, '.claude/settings.json')).permissions, permissions);
});

import { installedCli, cliInstructions } from '../scripts/lib/cli-invocation.js';
import { reconcileCommands, resolveCommands } from '../targets/commands.js';

test('discovery ignores relative PATH entries and non-executable files; never runs the candidate', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rsc-cli-discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'rsc-sw');
  writeFileSync(file, 'This is deliberately not an executable program.');
  assert.equal(installedCli({ env: { PATH: '.:relative' }, platform: 'linux' }), false);
  assert.equal(installedCli({ env: { PATH: root }, platform: 'linux' }), false);
  chmodSync(file, 0o755);
  assert.equal(installedCli({ env: { PATH: root }, platform: 'linux' }), true);
  writeFileSync(join(root, 'rsc-sw.cmd'), 'not executed');
  assert.equal(installedCli({ env: { PATH: root }, platform: 'win32' }), true);
  // An upstream `rsc` on PATH is not the fork's CLI.
  const upstream = mkdtempSync(join(tmpdir(), 'rsc-cli-upstream-'));
  t.after(() => rmSync(upstream, { recursive: true, force: true }));
  writeFileSync(join(upstream, 'rsc'), 'not executed'); chmodSync(join(upstream, 'rsc'), 0o755);
  assert.equal(installedCli({ env: { PATH: upstream }, platform: 'linux' }), false);
});

test('rewriting turns every upstream npx form into rsc-sw and leaves other packages and prose exact', () => {
  const source = '`npx @ericrisco/rsc risk`\nnpx -y @ericrisco/rsc doctor\nnpx @ericrisco/rsc@4.1.1 sync\nnpx @ericrisco/rsc@latest upgrade\n'
    + 'npx -y "@ericrisco/rsc@$v" sync\nnpx \'@ericrisco/rsc\' audit\n`npx @ericrisco/rsc@<catalogVersion in .rsc.json> sync`\nnpx @other/rsc risk';
  const expected = '`rsc-sw risk`\nrsc-sw doctor\nrsc-sw sync\nrsc-sw upgrade\nrsc-sw sync\nrsc-sw audit\n`rsc-sw sync`\nnpx @other/rsc risk';
  assert.equal(cliInstructions(source), expected);
  assert.equal(cliInstructions(source, false), expected, 'installed or not');
  // The short form names a subcommand of a binary the fork does not ship; prose and paths stay.
  const short = 'Run `rsc risk`, see `rsc-harness`, `.rsc/` and `rsc`.\n```bash\nrsc sync\n$ rsc doctor\nrsc custom fields\n```\nrsc sync in prose';
  assert.equal(cliInstructions(short), 'Run `rsc-sw risk`, see `rsc-harness`, `.rsc/` and `rsc`.\n```bash\nrsc-sw sync\n$ rsc-sw doctor\nrsc custom fields\n```\nrsc sync in prose');
});

test('slash commands name rsc-sw and keep user command collisions', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rsc-command-local-'));
  const bin = join(root, 'bin'); mkdirSync(bin);
  const file = join(bin, process.platform === 'win32' ? 'rsc-sw.cmd' : 'rsc-sw');
  writeFileSync(file, 'not executed'); chmodSync(file, 0o755);
  const old = process.env.PATH; process.env.PATH = bin;
  t.after(() => { process.env.PATH = old; rmSync(root, { recursive: true, force: true }); });
  const commands = resolveCommands({ target: 'claude', skills: [], agents: [], memoryMode: 'full' });
  const result = reconcileCommands('claude', root, [], commands);
  assert.ok(result.written.length);
  const bodies = result.written.map((p) => readFileSync(p, 'utf8')).join('\n');
  assert.doesNotMatch(bodies, /@ericrisco\/rsc/);
  assert.match(bodies, /rsc-sw memory/);
  const custom = result.written[0]; writeFileSync(custom, 'My command');
  reconcileCommands('claude', root, [], commands);
  assert.equal(readFileSync(custom, 'utf8'), 'My command');
});

test('npx and npm-injected package bins are not persistent PATH installations', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rsc-ephemeral-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const suffix of ['_npx/cache/node_modules/.bin', 'project/node_modules/.bin']) {
    const bin = join(root, suffix); mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'rsc-sw'), 'not executed'); chmodSync(join(bin, 'rsc-sw'), 0o755);
    assert.equal(installedCli({ env: { PATH: bin }, platform: 'linux' }), false);
  }
});
