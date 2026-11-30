// The fork's own documentation: what rsc-sw changes against upstream v4.2.1, the three-role layer,
// and CHANGELOG-FORK.md, kept apart from upstream's history so a cherry-pick never meets it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const README = read('README.md');
const section = (body, heading) => {
  const start = body.indexOf(heading);
  assert.ok(start >= 0, `missing section: ${heading}`);
  const next = body.indexOf('\n## ', start + heading.length);
  return body.slice(start, next < 0 ? undefined : next);
};

test('the README says what the fork changes against upstream v4.2.1', () => {
  const fork = section(README, '## What this fork changes');
  for (const re of [
    /`ericrisco\/rsc-harness` v4\.2\.1/, /`@cdtoruno\/rsc-sw`/, /`rsc-sw`/, /github\.com\/cdtoruno\/rsc-sw/,
    /installed from git/, /No auto-update/, /`\.agents\/skills\/`/, /`GEMINI\.md`/,
    /`gitPermissions` off by default/, /`Co-Authored-By`[^|]*kept by default/, /`--emoji` and `--gitmoji`[^|]*off by default/,
    /`claude`, `codex`, `antigravity`, `gemini`/, /Software projects only/, /paths with spaces/, /GNOME[^|]*`orca`/,
    /MIT/, /\[CHANGELOG-FORK\.md\]\(CHANGELOG-FORK\.md\)/,
  ]) assert.match(fork, re);
  assert.doesNotMatch(README, /19 assistant targets/, 'the fork has four assistants');
});

test('the README documents the three-role layer, its CLI, doctor and its v1 scope', () => {
  const roles = section(README, '### Three roles: Gemini orchestrates, Claude executes, Codex reviews');
  assert.match(roles, /rsc-sw onboard --roles gemini:orquesta,claude:ejecuta,codex:revisa/);
  for (const sub of ['nueva', 'plan', 'ejecutar', 'precheck', 'revisar', 'estado', 'verificar-sello']) {
    assert.match(roles, new RegExp(`rsc-sw roles ${sub} <id>`), `roles ${sub} is documented`);
  }
  assert.match(roles, /`rsc-sw doctor` adds a `roles` section/);
  assert.match(roles, /per project/);
  assert.match(roles, /Verificador and a Coach/);
});

test('CHANGELOG-FORK.md records the v1 phases on the pinned upstream base and the cherry-pick path', () => {
  assert.ok(existsSync(join(ROOT, 'CHANGELOG-FORK.md')));
  const log = read('CHANGELOG-FORK.md');
  assert.match(log, /v4\.2\.1/);
  assert.match(log, /0ecba21e5f91ef622a50507af30384f49473a2a6/);
  for (const phase of ['F1', 'F2', 'F3', 'F4', 'F5']) assert.match(log, new RegExp(`### ${phase} `));
  assert.match(log, /R19/);
  assert.match(log, /git fetch upstream\ngit cherry-pick <sha>/);
});
