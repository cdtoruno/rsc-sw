import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from './helpers/scratch.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wireHook, unwireHook } from '../targets/claude.js';

// 4.0.5. The 4.0.4 run left two things to the agent's memory: Claude Code's default Co-Authored-By
// trailer (the agent rebased it out by hand), and a headless run that ended on "¿Sigo así?" while
// its reviewers ran in the background, then read the "sí, sigue" as approval for a tier-2 push.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// rsc-sw D3: the assistant's own trailer is KEPT by default; only `.rsc/.no-ai-attribution` hides it.
function optOut(root) {
  mkdirSync(join(root, '.rsc'), { recursive: true });
  writeFileSync(join(root, '.rsc', '.no-ai-attribution'), '');
}

function wired(settings, { noAiAttribution = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rsc-405-'));
  const hookTarget = join(root, '.claude', 'settings.json');
  if (settings) {
    mkdirSync(dirname(hookTarget), { recursive: true });
    writeFileSync(hookTarget, JSON.stringify(settings, null, 2) + '\n');
  }
  if (noAiAttribution) optOut(root);
  wireHook({ projectRoot: root, hookTarget, skillDir: (id) => join(root, '.claude', 'skills', id) });
  const out = JSON.parse(readFileSync(hookTarget, 'utf8'));
  Object.defineProperty(out, 'root', { value: root, enumerable: false });
  return out;
}

test('by default a fresh install keeps the assistant trailer: no attribution written, no marker', () => {
  const s = wired();
  assert.equal(s.attribution, undefined);
  assert.equal(existsSync(join(s.root, '.rsc', 'attribution-default')), false);
});

test('with .rsc/.no-ai-attribution a fresh install hides the AI commit trailer and PR footer', () => {
  const s = wired(undefined, { noAiAttribution: true });
  assert.deepEqual(s.attribution, { commit: '', pr: '' });
  assert.equal(existsSync(join(s.root, '.rsc', 'attribution-default')), true);
});

test('a reinstall with the opt-out keeps it hidden and does not duplicate it', () => {
  const root = mkdtempSync(join(tmpdir(), 'rsc-405-'));
  optOut(root);
  const hookTarget = join(root, '.claude', 'settings.json');
  const paths = { projectRoot: root, hookTarget, skillDir: (id) => join(root, '.claude', 'skills', id) };
  wireHook(paths);
  wireHook(paths);
  assert.deepEqual(JSON.parse(readFileSync(hookTarget, 'utf8')).attribution, { commit: '', pr: '' });
});

test('an attribution the person already chose is left as it is, with or without the opt-out', () => {
  const mine = { commit: 'Reviewed-by: bot', pr: '' };
  assert.deepEqual(wired({ attribution: mine }).attribution, mine);
  assert.deepEqual(wired({ attribution: mine }, { noAiAttribution: true }).attribution, mine);
});

test('the deprecated includeCoAuthoredBy counts as a choice too', () => {
  const s = wired({ includeCoAuthoredBy: true }, { noAiAttribution: true });
  assert.equal(s.attribution, undefined);
  assert.equal(s.includeCoAuthoredBy, true);
  assert.equal(existsSync(join(s.root, '.rsc', 'attribution-default')), false);
});

test('asdd forbids handing the turn back mid-run and separates "continue" from tier-2 approval', () => {
  const asdd = read('skills/asdd/SKILL.md');
  assert.match(asdd, /Never hand the turn back mid-run/);
  assert.match(asdd, /Background reviewers are waited for/);
  assert.match(asdd, /not\*\* approval for a tier-2 merge/);
  assert.match(asdd, /in exactly this form/);
  assert.match(read('skills/implement/SKILL.md'), /Wait for every reviewer inside the turn/);
});

function workspace(settings, { noAiAttribution = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rsc-405-'));
  if (noAiAttribution) optOut(root);
  const hookTarget = join(root, '.claude', 'settings.json');
  if (settings) {
    mkdirSync(dirname(hookTarget), { recursive: true });
    writeFileSync(hookTarget, JSON.stringify(settings, null, 2) + '\n');
  }
  const paths = { projectRoot: root, hookTarget, skillDir: (id) => join(root, '.claude', 'skills', id) };
  return { paths, read: () => JSON.parse(readFileSync(hookTarget, 'utf8')) };
}

test('uninstall takes back the default it wrote', () => {
  const ws = workspace();
  wireHook(ws.paths);
  unwireHook(ws.paths);
  assert.equal(ws.read().attribution, undefined);
});

test('uninstall keeps the same value when the person set it before rsc', () => {
  const ws = workspace({ attribution: { commit: '', pr: '' } });
  wireHook(ws.paths);
  unwireHook(ws.paths);
  assert.deepEqual(ws.read().attribution, { commit: '', pr: '' });
});

test('uninstall keeps a value the person changed after install', () => {
  const ws = workspace();
  wireHook(ws.paths);
  const s = ws.read();
  s.attribution.commit = 'Reviewed-by: me';
  writeFileSync(ws.paths.hookTarget, JSON.stringify(s));
  unwireHook(ws.paths);
  assert.deepEqual(ws.read().attribution, { commit: 'Reviewed-by: me', pr: '' });
});

// NC6 — without the opt-out rsc owns nothing about attribution: the empty default it wrote (marker and
// untouched value) goes back out on the next wire; anything the person chose stays.
test('dropping the opt-out takes back the owned empty default and its marker on the next wire', () => {
  const ws = workspace();
  wireHook(ws.paths);
  assert.deepEqual(ws.read().attribution, { commit: '', pr: '' });
  rmSync(join(ws.paths.projectRoot, '.rsc', '.no-ai-attribution'));
  wireHook(ws.paths);
  assert.equal(ws.read().attribution, undefined);
  assert.equal(existsSync(join(ws.paths.projectRoot, '.rsc', 'attribution-default')), false);
  wireHook(ws.paths);
  assert.equal(ws.read().attribution, undefined, 'idempotent');
});

test('an upstream install (empty default + marker, no opt-out) gets the trailer back on sync', () => {
  const ws = workspace({ attribution: { commit: '', pr: '' } }, { noAiAttribution: false });
  mkdirSync(join(ws.paths.projectRoot, '.rsc'), { recursive: true });
  writeFileSync(join(ws.paths.projectRoot, '.rsc', 'attribution-default'), '');
  wireHook(ws.paths);
  assert.equal(ws.read().attribution, undefined);
});

test('without the opt-out an empty value the person wrote (no marker) is theirs and stays', () => {
  const ws = workspace({ attribution: { commit: '', pr: '' } }, { noAiAttribution: false });
  wireHook(ws.paths);
  assert.deepEqual(ws.read().attribution, { commit: '', pr: '' });
});

test('without the opt-out a value the person changed after an opt-out install stays', () => {
  const ws = workspace();
  wireHook(ws.paths);
  const s = ws.read();
  s.attribution.commit = 'Reviewed-by: me';
  writeFileSync(ws.paths.hookTarget, JSON.stringify(s));
  rmSync(join(ws.paths.projectRoot, '.rsc', '.no-ai-attribution'));
  wireHook(ws.paths);
  assert.deepEqual(ws.read().attribution, { commit: 'Reviewed-by: me', pr: '' });
});
